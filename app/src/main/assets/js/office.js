(function (global) {
  'use strict';

  const {
    textDecoder: dec, textEncoder: enc, concatUint8: concatU8,
    writeUint16LE: u16le, writeUint32LE: u32le, crc32, escapeXml, unescapeXml
  } = global.PrismUtils;

  const CORE_FIELDS = [
    { xml: 'dc:title', key: 'Title', cat: 'Document', sensitive: false },
    { xml: 'dc:creator', key: 'Author', cat: 'Identity', sensitive: true },
    { xml: 'dc:subject', key: 'Subject', cat: 'Document', sensitive: false },
    { xml: 'dc:description', key: 'Description', cat: 'Document', sensitive: false },
    { xml: 'cp:keywords', key: 'Keywords', cat: 'Document', sensitive: false },
    { xml: 'cp:lastModifiedBy', key: 'LastModifiedBy', cat: 'Identity', sensitive: true },
    { xml: 'cp:revision', key: 'Revision', cat: 'Document', sensitive: false },
    { xml: 'dcterms:created', key: 'CreatedDate', cat: 'Timestamps', sensitive: true },
    { xml: 'dcterms:modified', key: 'ModifiedDate', cat: 'Timestamps', sensitive: true }
  ];

  const APP_FIELDS = [
    { xml: 'Application', key: 'Application', cat: 'Software', sensitive: true },
    { xml: 'AppVersion', key: 'AppVersion', cat: 'Software', sensitive: true },
    { xml: 'Company', key: 'Company', cat: 'Identity', sensitive: true },
    { xml: 'Manager', key: 'Manager', cat: 'Identity', sensitive: true },
    { xml: 'Template', key: 'Template', cat: 'Software', sensitive: false },
    { xml: 'TotalTime', key: 'EditingMinutes', cat: 'Timestamps', sensitive: true }
  ];

  function detectOfficeFormat(bytes, fileName, mimeType) {
    if (!bytes || bytes.length < 22) return null;
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return null;
    const lower = (fileName || '').toLowerCase();
    const mime = (mimeType || '').toLowerCase();
    if (lower.endsWith('.docx') || mime.includes('wordprocessingml')) return 'DOCX';
    if (lower.endsWith('.pptx') || mime.includes('presentationml')) return 'PPTX';
    if (lower.endsWith('.xlsx') || mime.includes('spreadsheetml')) return 'XLSX';
    return null;
  }

  function readZipEntries(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocdPos = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocdPos = i; break; }
    }
    if (eocdPos === -1) return [];
    const cdCount = view.getUint16(eocdPos + 10, true);
    let pos = view.getUint32(eocdPos + 16, true);
    const entries = [];
    for (let i = 0; i < cdCount && pos + 46 <= bytes.length; i++) {
      if (view.getUint32(pos, true) !== 0x02014b50) break;
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const localOffset = view.getUint32(pos + 42, true);
      const compSize = view.getUint32(pos + 20, true);
      let compData = new Uint8Array(0);
      if (localOffset + 30 <= bytes.length && view.getUint32(localOffset, true) === 0x04034b50) {
        const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
        compData = bytes.slice(dataStart, Math.min(bytes.length, dataStart + compSize));
      }
      entries.push({
        name: dec.decode(bytes.slice(pos + 46, pos + 46 + nameLen)),
        versionMade: view.getUint16(pos + 4, true), versionNeed: view.getUint16(pos + 6, true),
        flags: view.getUint16(pos + 8, true) & ~0x0008, method: view.getUint16(pos + 10, true),
        modTime: view.getUint16(pos + 12, true), modDate: view.getUint16(pos + 14, true),
        crc: view.getUint32(pos + 16, true), compSize, uncompSize: view.getUint32(pos + 24, true),
        localOffset, compData
      });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function inflateEntry(entry) {
    if (entry.method === 0) return entry.compData;
    if (entry.method === 8 && typeof DecompressionStream === 'function') {
      const ds = new DecompressionStream('deflate-raw');
      return new Uint8Array(await new Response(new Blob([entry.compData]).stream().pipeThrough(ds)).arrayBuffer());
    }
    return null;
  }

  function writeZip(entries) {
    const localParts = [], cdParts = [];
    let offset = 0;
    for (const e of entries) {
      const nameBytes = enc.encode(e.name);
      const localHdr = concatU8([
        u32le(0x04034b50), u16le(e.versionNeed || 20), u16le(e.flags & ~0x0008),
        u16le(e.method), u16le(e.modTime), u16le(e.modDate), u32le(e.crc),
        u32le(e.compData.length), u32le(e.uncompSize), u16le(nameBytes.length), u16le(0), nameBytes
      ]);
      localParts.push(localHdr, e.compData);
      cdParts.push(concatU8([
        u32le(0x02014b50), u16le(e.versionMade || 20), u16le(e.versionNeed || 20),
        u16le(e.flags & ~0x0008), u16le(e.method), u16le(e.modTime), u16le(e.modDate),
        u32le(e.crc), u32le(e.compData.length), u32le(e.uncompSize), u16le(nameBytes.length),
        u16le(0), u16le(0), u16le(0), u16le(0), u32le(0), u32le(offset), nameBytes
      ]));
      offset += localHdr.length + e.compData.length;
    }
    const cdBlock = concatU8(cdParts);
    return concatU8([...localParts, cdBlock, concatU8([
      u32le(0x06054b50), u16le(0), u16le(0), u16le(entries.length),
      u16le(entries.length), u32le(cdBlock.length), u32le(offset), u16le(0)
    ])]);
  }

  function extractXmlTag(xml, tagName) {
    const esc = tagName.replace(':', '\\:');
    const m = xml.match(new RegExp(`<${esc}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${esc}>`, 'i'));
    return m ? unescapeXml(m[1]).trim() : '';
  }

  function rewriteXmlFields(xml, fields, tagMap) {
    let out = xml;
    for (const f of fields) {
      const esc = f.xml.replace(':', '\\:');
      const re = new RegExp(`<${esc}(\\s[^>]*)?>([\\s\\S]*?)<\\/${esc}>`, 'gi');
      const newVal = tagMap.has(f.key) ? String(tagMap.get(f.key)).trim() : '';
      if (!newVal) out = out.replace(re, '');
      else if (re.test(out)) out = out.replace(re, (_, attrs) => `<${f.xml}${attrs || ''}>${escapeXml(newVal)}</${f.xml}>`);
    }
    return out;
  }

  async function parseOffice(bytes, format) {
    const entries = readZipEntries(bytes);
    const tags = [];
    const segments = entries.slice(0, 24).map(e => ({
      name: e.name, offset: e.localOffset, size: e.compSize, isMeta: e.name.toLowerCase().startsWith('docprops/')
    }));
    for (const e of entries) {
      const lower = e.name.toLowerCase();
      if (lower === 'docprops/core.xml' || lower === 'docprops/app.xml') {
        const raw = await inflateEntry(e);
        if (!raw) continue;
        const xml = dec.decode(raw);
        const list = lower.endsWith('core.xml') ? CORE_FIELDS : APP_FIELDS;
        const src = `${format} ${lower.endsWith('core.xml') ? 'core.xml' : 'app.xml'}`;
        for (const f of list) {
          const val = extractXmlTag(xml, f.xml);
          if (val) tags.push({ id: `ooxml_${f.key}_${tags.length}`, key: f.key, value: val, category: f.cat, sensitive: f.sensitive, editable: true, source: src });
        }
      } else if (lower === 'docprops/custom.xml') {
        tags.push({ id: 'ooxml_custom', key: 'CustomProperties', value: `${e.uncompSize} bytes of custom properties`, category: 'Identity', sensitive: true, editable: false, source: `${format} custom.xml` });
      }
    }
    return { tags, segments };
  }

  async function rebuildOffice(origBytes, tags) {
    const entries = readZipEntries(origBytes);
    if (!entries.length) return origBytes;
    const tagMap = new Map(tags.map(t => [t.key, t.value]));
    for (const e of entries) {
      const lower = e.name.toLowerCase();
      if (lower === 'docprops/core.xml' || lower === 'docprops/app.xml') {
        const raw = await inflateEntry(e);
        if (!raw) continue;
        const list = lower.endsWith('core.xml') ? CORE_FIELDS : APP_FIELDS;
        const outBytes = enc.encode(rewriteXmlFields(dec.decode(raw), list, tagMap));
        e.method = 0; e.compData = outBytes; e.compSize = outBytes.length; e.uncompSize = outBytes.length; e.crc = crc32(outBytes);
      } else if (lower === 'docprops/custom.xml' && !tagMap.has('CustomProperties')) {
        const emptyXml = enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"/>');
        e.method = 0; e.compData = emptyXml; e.compSize = emptyXml.length; e.uncompSize = emptyXml.length; e.crc = crc32(emptyXml);
      }
    }
    return writeZip(entries);
  }

  global.PrismOffice = { detectOfficeFormat, parseOffice, rebuildOffice };
})(window);
