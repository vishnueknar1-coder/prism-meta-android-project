(function (global) {
  'use strict';

  const { textDecoder: dec, bytesToLatin1 } = global.PrismUtils;
  const { extractXmpTags } = global.PrismXmp;

  const PDF_FIELDS = [
    { key: 'Title', cat: 'Document', sensitive: false },
    { key: 'Author', cat: 'Identity', sensitive: true },
    { key: 'Subject', cat: 'Document', sensitive: false },
    { key: 'Keywords', cat: 'Document', sensitive: false },
    { key: 'Creator', cat: 'Software', sensitive: true },
    { key: 'Producer', cat: 'Software', sensitive: true },
    { key: 'CreationDate', cat: 'Timestamps', sensitive: true },
    { key: 'ModDate', cat: 'Timestamps', sensitive: true },
    { key: 'Trapped', cat: 'Document', sensitive: false }
  ];

  function decodePdfLiteral(raw) {
    return raw
      .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
      .replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t')
      .replace(/\\\(/g, '(').replace(/\\\)/g, ')').replace(/\\\\/g, '\\').trim();
  }

  function decodePdfHex(hex) {
    const clean = hex.replace(/\s+/g, '');
    if (clean.length < 2) return '';
    const bytes = [];
    for (let i = 0; i + 1 < clean.length; i += 2) {
      const b = parseInt(clean.slice(i, i + 2), 16);
      if (!Number.isNaN(b)) bytes.push(b);
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      let s = '';
      for (let i = 2; i + 1 < bytes.length; i += 2) s += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
      return s.trim();
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      let s = '';
      for (let i = 2; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
      return s.trim();
    }
    return bytes.map(b => String.fromCharCode(b)).join('').trim();
  }

  function findPdfFieldRanges(latin1, fieldName) {
    const ranges = [];
    const needle = '/' + fieldName;
    let from = 0;
    while (from < latin1.length) {
      const idx = latin1.indexOf(needle, from);
      if (idx === -1) break;
      from = idx + needle.length;
      if (/[A-Za-z0-9_.\-]/.test(latin1[from] || '')) continue;
      let p = from;
      while (p < latin1.length && /[\s\0]/.test(latin1[p])) p++;
      if (latin1[p] === '(') {
        const start = p + 1;
        let depth = 1, q = start;
        while (q < latin1.length && depth > 0) {
          if (latin1[q] === '\\') { q += 2; continue; }
          if (latin1[q] === '(') depth++;
          else if (latin1[q] === ')') depth--;
          q++;
        }
        if (depth === 0) ranges.push({ kind: 'literal', start, end: q - 1 });
      } else if (latin1[p] === '<' && latin1[p + 1] !== '<') {
        const close = latin1.indexOf('>', p + 1);
        if (close !== -1 && close - (p + 1) < 4096) ranges.push({ kind: 'hex', start: p + 1, end: close });
      }
    }
    return ranges;
  }

  async function tryInflateStream(slice) {
    if (typeof DecompressionStream !== 'function') return null;
    for (const fmt of ['deflate', 'deflate-raw']) {
      try {
        const ds = new DecompressionStream(fmt);
        const buf = await new Response(new Blob([slice]).stream().pipeThrough(ds)).arrayBuffer();
        return new Uint8Array(buf);
      } catch (e) {}
    }
    return null;
  }

  async function parsePdf(bytes) {
    const latin1 = bytesToLatin1(bytes);
    const tags = [];
    const seenKeys = new Set();
    const segments = [{ name: 'PDF Header', offset: 0, size: 8, isMeta: false }];

    for (const f of PDF_FIELDS) {
      for (const r of findPdfFieldRanges(latin1, f.key)) {
        const raw = latin1.slice(r.start, r.end);
        const val = r.kind === 'hex' ? decodePdfHex(raw) : decodePdfLiteral(raw);
        if (val && !seenKeys.has(f.key)) {
          seenKeys.add(f.key);
          tags.push({
            id: 'pdf_' + f.key, key: f.key, value: val, category: f.cat,
            sensitive: f.sensitive, editable: true,
            source: r.kind === 'hex' ? 'PDF Info (hex)' : 'PDF Info'
          });
          segments.push({ name: `Info /${f.key}`, offset: r.start, size: r.end - r.start, isMeta: true });
        }
      }
    }

    const pktStart = latin1.indexOf('<?xpacket begin');
    const pktEnd = latin1.indexOf('<?xpacket end');
    const xmlFrom = pktStart !== -1 ? pktStart : latin1.indexOf('<x:xmpmeta');
    const xmlTo = pktEnd !== -1
      ? (latin1.indexOf('?>', pktEnd) + 2 || pktEnd + 20)
      : (latin1.indexOf('</x:xmpmeta>') !== -1 ? latin1.indexOf('</x:xmpmeta>') + 12 : -1);

    if (xmlFrom !== -1 && xmlTo > xmlFrom) {
      const xmlStr = dec.decode(bytes.slice(xmlFrom, Math.min(bytes.length, xmlTo)));
      segments.push({ name: 'XMP Metadata Stream', offset: xmlFrom, size: xmlTo - xmlFrom, isMeta: true });
      const xmpCnt = extractXmpTags(xmlStr, tags, 'PDF XMP', 'pxmp', false);
      tags.push({
        id: 'pdf_xmp', key: 'XMP Packet',
        value: xmpCnt > 0 ? `${xmlTo - xmlFrom} bytes (${xmpCnt} tags extracted)` : `${xmlTo - xmlFrom} bytes embedded XML`,
        category: 'Software', sensitive: true, editable: false, source: 'PDF XMP'
      });
    }

    let searchPos = 0, scanned = 0;
    while (scanned < 25 && searchPos < latin1.length) {
      const sIdx = latin1.indexOf('stream', searchPos);
      if (sIdx === -1) break;
      searchPos = sIdx + 6;
      const dictHead = latin1.slice(Math.max(0, sIdx - 320), sIdx);
      if (!/\/ObjStm|\/Subtype\s*\/XML|\/Type\s*\/Metadata/i.test(dictHead) || !/FlateDecode/i.test(dictHead)) continue;
      let dataStart = sIdx + 6;
      if (latin1[dataStart] === '\r' && latin1[dataStart + 1] === '\n') dataStart += 2;
      else if (latin1[dataStart] === '\n' || latin1[dataStart] === '\r') dataStart += 1;
      else continue;
      const eIdx = latin1.indexOf('endstream', dataStart);
      if (eIdx === -1 || eIdx - dataStart > 262144) continue;
      let dataEnd = eIdx;
      while (dataEnd > dataStart && (bytes[dataEnd - 1] === 0x0a || bytes[dataEnd - 1] === 0x0d)) dataEnd--;
      scanned++;
      const inflated = await tryInflateStream(bytes.slice(dataStart, dataEnd));
      if (!inflated) continue;
      const infLatin = bytesToLatin1(inflated);
      for (const f of PDF_FIELDS) {
        if (seenKeys.has(f.key)) continue;
        const ranges = findPdfFieldRanges(infLatin, f.key);
        if (ranges.length) {
          const r = ranges[0];
          const val = r.kind === 'hex' ? decodePdfHex(infLatin.slice(r.start, r.end)) : decodePdfLiteral(infLatin.slice(r.start, r.end));
          if (val) {
            seenKeys.add(f.key);
            tags.push({
              id: 'pdf_cmp_' + f.key, key: f.key, value: val, category: f.cat,
              sensitive: f.sensitive, editable: false, source: 'PDF ObjStm (compressed)'
            });
          }
        }
      }
      if (infLatin.includes('<x:xmpmeta') && !seenKeys.has('__cmp_xmp')) {
        seenKeys.add('__cmp_xmp');
        extractXmpTags(dec.decode(inflated), tags, 'PDF XMP (compressed)', 'pcxmp', false);
      }
    }

    segments.push({ name: 'Pages & Binary Streams', offset: 256, size: Math.max(64, bytes.length - 300), isMeta: false });
    return { tags, segments };
  }

  function encodePdfHexFit(str, maxChars) {
    let hex = '';
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) > 127) {
        hex = 'FEFF';
        for (let j = 0; j < str.length; j++) hex += str.charCodeAt(j).toString(16).toUpperCase().padStart(4, '0');
        break;
      }
      hex += str.charCodeAt(i).toString(16).toUpperCase().padStart(2, '0');
    }
    return hex.length <= maxChars ? hex : hex.slice(0, maxChars - (maxChars % 2));
  }

  function rebuildPdf(origBytes, tags) {
    const out = new Uint8Array(origBytes);
    const latin1 = bytesToLatin1(origBytes);
    const tagMap = new Map(tags.map(t => [t.key, String(t.value || '')]));

    for (const f of PDF_FIELDS) {
      for (const r of findPdfFieldRanges(latin1, f.key)) {
        const origLen = r.end - r.start;
        if (origLen <= 0) continue;
        const newVal = tagMap.has(f.key) ? tagMap.get(f.key) : '';
        if (r.kind === 'hex') {
          const hex = newVal ? encodePdfHexFit(newVal, origLen) : '';
          for (let i = 0; i < origLen; i++) out[r.start + i] = i < hex.length ? hex.charCodeAt(i) : 0x20;
        } else {
          const safe = newVal.replace(/[()\\]/g, ' ');
          for (let i = 0; i < origLen; i++) out[r.start + i] = i < safe.length ? (safe.charCodeAt(i) & 0x7f) : 0x20;
        }
      }
    }

    const hasXmpTag = tagMap.has('XMP Packet') || tags.some(t => String(t.key).startsWith('XMP:'));
    if (!hasXmpTag) {
      const pktStart = latin1.indexOf('<?xpacket begin');
      const pktEnd = latin1.indexOf('<?xpacket end');
      const xmpStart = pktStart !== -1 ? pktStart : latin1.indexOf('<x:xmpmeta');
      const xmpEnd = pktEnd !== -1
        ? (latin1.indexOf('?>', pktEnd) !== -1 ? latin1.indexOf('?>', pktEnd) + 2 : pktEnd + 20)
        : (latin1.indexOf('</x:xmpmeta>') !== -1 ? latin1.indexOf('</x:xmpmeta>') + 12 : -1);
      if (xmpStart !== -1 && xmpEnd > xmpStart) {
        for (let i = xmpStart; i < Math.min(out.length, xmpEnd); i++) out[i] = 0x20;
      }
    }
    return out;
  }

  global.PrismPdf = { parsePdf, rebuildPdf };
})(window);
