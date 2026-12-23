(function (global) {
  'use strict';

  const dec = new TextDecoder('utf-8', { fatal: false });
  const enc = new TextEncoder();

  function u16le(v) { return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]); }
  function u32le(v) { return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]); }

  function concatU8(list) {
    let total = 0;
    for (const a of list) total += a.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const a of list) { out.set(a, off); off += a.length; }
    return out;
  }

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c ^= bytes[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function escapeXml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function unescapeXml(s) {
    return String(s)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  // -------------------------------------------------------------------------
  // 1. JPEG Orientation-Safe EXIF Builder
  // -------------------------------------------------------------------------
  function extractJpegOrientation(tags) {
    if (!Array.isArray(tags)) return 1;
    const t = tags.find(x => x.key === 'Orientation');
    const n = t ? parseInt(t.value, 10) : 1;
    return (n >= 1 && n <= 8) ? n : 1;
  }

  function buildExifApp1WithOrientation(tags, keyToTagMap, keepOrientVal) {
    const entries = [];
    for (const t of tags) {
      const tagId = keyToTagMap[t.key];
      if (tagId && t.value !== '') {
        const valBytes = concatU8([enc.encode(t.value), new Uint8Array([0])]);
        entries.push({ tagId, type: 2, count: valBytes.length, valBytes, inlineShort: null });
      }
    }

    const explicitOrient = extractJpegOrientation(tags);
    const finalOrient = (keepOrientVal >= 2 && keepOrientVal <= 8)
      ? keepOrientVal
      : (explicitOrient >= 2 && explicitOrient <= 8 ? explicitOrient : 0);

    if (finalOrient >= 2 && finalOrient <= 8) {
      entries.push({ tagId: 0x0112, type: 3, count: 1, valBytes: null, inlineShort: finalOrient });
    }

    if (entries.length === 0) return null;
    entries.sort((a, b) => a.tagId - b.tagId);

    const ifdOffset = 8;
    const ifdSize = 2 + entries.length * 12 + 4;
    let nextDataOff = ifdOffset + ifdSize;

    const dirParts = [u16le(entries.length)];
    const extraData = [];

    for (const e of entries) {
      dirParts.push(u16le(e.tagId), u16le(e.type), u32le(e.count));
      if (e.type === 3 && e.inlineShort !== null) {
        dirParts.push(new Uint8Array([e.inlineShort & 0xff, (e.inlineShort >>> 8) & 0xff, 0, 0]));
      } else if (e.valBytes.length <= 4) {
        const pad = new Uint8Array(4);
        pad.set(e.valBytes);
        dirParts.push(pad);
      } else {
        dirParts.push(u32le(nextDataOff));
        extraData.push(e.valBytes);
        nextDataOff += e.valBytes.length;
      }
    }
    dirParts.push(u32le(0));

    const tiffHeader = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const exifPrefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
    const payload = concatU8([exifPrefix, tiffHeader, ...dirParts, ...extraData]);
    const len = payload.length + 2;
    return concatU8([new Uint8Array([0xff, 0xe1, (len >>> 8) & 0xff, len & 0xff]), payload]);
  }

  // -------------------------------------------------------------------------
  // 2. Pure JS ZIP / OOXML (DOCX, PPTX, XLSX) Engine
  // -------------------------------------------------------------------------
  function detectOfficeFormat(bytes, fileName, mimeType) {
    if (!bytes || bytes.length < 22) return null;
    const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
    if (!isZip) return null;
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
    const minPos = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minPos; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos === -1) return [];

    const cdCount = view.getUint16(eocdPos + 10, true);
    const cdOffset = view.getUint32(eocdPos + 16, true);
    const entries = [];
    let pos = cdOffset;

    for (let i = 0; i < cdCount && pos + 46 <= bytes.length; i++) {
      if (view.getUint32(pos, true) !== 0x02014b50) break;
      const versionMade = view.getUint16(pos + 4, true);
      const versionNeed = view.getUint16(pos + 6, true);
      const flags = view.getUint16(pos + 8, true);
      const method = view.getUint16(pos + 10, true);
      const modTime = view.getUint16(pos + 12, true);
      const modDate = view.getUint16(pos + 14, true);
      const crc = view.getUint32(pos + 16, true);
      const compSize = view.getUint32(pos + 20, true);
      const uncompSize = view.getUint32(pos + 24, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const localOffset = view.getUint32(pos + 42, true);
      const name = dec.decode(bytes.slice(pos + 46, pos + 46 + nameLen));

      let compData = new Uint8Array(0);
      if (localOffset + 30 <= bytes.length && view.getUint32(localOffset, true) === 0x04034b50) {
        const lNameLen = view.getUint16(localOffset + 26, true);
        const lExtraLen = view.getUint16(localOffset + 28, true);
        const dataStart = localOffset + 30 + lNameLen + lExtraLen;
        compData = bytes.slice(dataStart, Math.min(bytes.length, dataStart + compSize));
      }

      entries.push({
        name, versionMade, versionNeed, flags: flags & ~0x0008,
        method, modTime, modDate, crc, compSize, uncompSize, localOffset, compData
      });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function inflateEntry(entry) {
    if (entry.method === 0) return entry.compData;
    if (entry.method === 8 && typeof DecompressionStream === 'function') {
      const ds = new DecompressionStream('deflate-raw');
      const stream = new Blob([entry.compData]).stream().pipeThrough(ds);
      const buf = await new Response(stream).arrayBuffer();
      return new Uint8Array(buf);
    }
    return null;
  }

  function writeZip(entries) {
    const localParts = [];
    const cdParts = [];
    let offset = 0;

    for (const e of entries) {
      const nameBytes = enc.encode(e.name);
      const localHdr = concatU8([
        u32le(0x04034b50),
        u16le(e.versionNeed || 20),
        u16le(e.flags & ~0x0008),
        u16le(e.method),
        u16le(e.modTime),
        u16le(e.modDate),
        u32le(e.crc),
        u32le(e.compData.length),
        u32le(e.uncompSize),
        u16le(nameBytes.length),
        u16le(0),
        nameBytes
      ]);
      localParts.push(localHdr, e.compData);

      const cdHdr = concatU8([
        u32le(0x02014b50),
        u16le(e.versionMade || 20),
        u16le(e.versionNeed || 20),
        u16le(e.flags & ~0x0008),
        u16le(e.method),
        u16le(e.modTime),
        u16le(e.modDate),
        u32le(e.crc),
        u32le(e.compData.length),
        u32le(e.uncompSize),
        u16le(nameBytes.length),
        u16le(0),
        u16le(0),
        u16le(0),
        u16le(0),
        u32le(0),
        u32le(offset),
        nameBytes
      ]);
      cdParts.push(cdHdr);
      offset += localHdr.length + e.compData.length;
    }

    const cdBlock = concatU8(cdParts);
    const eocd = concatU8([
      u32le(0x06054b50),
      u16le(0),
      u16le(0),
      u16le(entries.length),
      u16le(entries.length),
      u32le(cdBlock.length),
      u32le(offset),
      u16le(0)
    ]);

    return concatU8([...localParts, cdBlock, eocd]);
  }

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

  function extractXmlTag(xml, tagName) {
    const escaped = tagName.replace(':', '\\:');
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const m = xml.match(re);
    return m ? unescapeXml(m[1]).trim() : '';
  }

  function rewriteXmlFields(xml, fields, tagMap) {
    let out = xml;
    for (const f of fields) {
      const escaped = f.xml.replace(':', '\\:');
      const re = new RegExp(`<${escaped}(\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'gi');
      const newVal = tagMap.has(f.key) ? String(tagMap.get(f.key)).trim() : '';
      if (newVal === '') {
        out = out.replace(re, '');
      } else if (re.test(out)) {
        out = out.replace(re, (_, attrs) => `<${f.xml}${attrs || ''}>${escapeXml(newVal)}</${f.xml}>`);
      }
    }
    return out;
  }

  async function parseOffice(bytes, format) {
    const entries = readZipEntries(bytes);
    const tags = [];
    const segments = entries.slice(0, 24).map(e => ({
      name: e.name,
      offset: e.localOffset,
      size: e.compSize,
      isMeta: e.name.toLowerCase().startsWith('docprops/')
    }));

    for (const e of entries) {
      const lower = e.name.toLowerCase();
      if (lower === 'docprops/core.xml') {
        const raw = await inflateEntry(e);
        if (raw) {
          const xml = dec.decode(raw);
          for (const f of CORE_FIELDS) {
            const val = extractXmlTag(xml, f.xml);
            if (val) {
              tags.push({
                id: 'ooxml_core_' + f.key,
                key: f.key,
                value: val,
                category: f.cat,
                sensitive: f.sensitive,
                editable: true,
                source: `${format} core.xml`
              });
            }
          }
        }
      } else if (lower === 'docprops/app.xml') {
        const raw = await inflateEntry(e);
        if (raw) {
          const xml = dec.decode(raw);
          for (const f of APP_FIELDS) {
            const val = extractXmlTag(xml, f.xml);
            if (val) {
              tags.push({
                id: 'ooxml_app_' + f.key,
                key: f.key,
                value: val,
                category: f.cat,
                sensitive: f.sensitive,
                editable: true,
                source: `${format} app.xml`
              });
            }
          }
        }
      } else if (lower === 'docprops/custom.xml') {
        tags.push({
          id: 'ooxml_custom',
          key: 'CustomProperties',
          value: `${e.uncompSize} bytes of custom document properties`,
          category: 'Identity',
          sensitive: true,
          editable: false,
          source: `${format} custom.xml`
        });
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
      if (lower === 'docprops/core.xml') {
        const raw = await inflateEntry(e);
        if (raw) {
          const updated = rewriteXmlFields(dec.decode(raw), CORE_FIELDS, tagMap);
          const outBytes = enc.encode(updated);
          e.method = 0;
          e.compData = outBytes;
          e.compSize = outBytes.length;
          e.uncompSize = outBytes.length;
          e.crc = crc32(outBytes);
        }
      } else if (lower === 'docprops/app.xml') {
        const raw = await inflateEntry(e);
        if (raw) {
          const updated = rewriteXmlFields(dec.decode(raw), APP_FIELDS, tagMap);
          const outBytes = enc.encode(updated);
          e.method = 0;
          e.compData = outBytes;
          e.compSize = outBytes.length;
          e.uncompSize = outBytes.length;
          e.crc = crc32(outBytes);
        }
      } else if (lower === 'docprops/custom.xml' && !tagMap.has('CustomProperties')) {
        const emptyXml = enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"/>');
        e.method = 0;
        e.compData = emptyXml;
        e.compSize = emptyXml.length;
        e.uncompSize = emptyXml.length;
        e.crc = crc32(emptyXml);
      }
    }

    return writeZip(entries);
  }

  // -------------------------------------------------------------------------
  // 3. Large-File Chunked AndroidBridge (Save, Share Out, Share In)
  // -------------------------------------------------------------------------
  function u8ToBase64(u8) {
    const parts = [];
    const sliceLen = 8192;
    for (let i = 0; i < u8.length; i += sliceLen) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + sliceLen)));
    }
    return btoa(parts.join(''));
  }

  function base64ToU8(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function chunkedBridgeTransfer(uint8, filename, mimeType, mode) {
    const bridge = global.AndroidBridge;
    if (!bridge || typeof bridge.beginTransfer !== 'function') {
      return { usedBridge: false, ok: false };
    }
    const sid = bridge.beginTransfer(filename, mimeType || 'application/octet-stream', mode);
    if (!sid) return { usedBridge: true, ok: false, error: 'Could not start transfer' };

    const CHUNK = 192 * 1024;
    try {
      for (let off = 0; off < uint8.length; off += CHUNK) {
        const chunk = uint8.subarray(off, Math.min(uint8.length, off + CHUNK));
        const ok = bridge.appendTransferChunk(sid, u8ToBase64(chunk));
        if (!ok) {
          bridge.abortTransfer(sid);
          return { usedBridge: true, ok: false, error: 'Chunk write failed' };
        }
        await new Promise(r => setTimeout(r, 0));
      }
      const res = bridge.finishTransfer(sid);
      return { usedBridge: true, ok: String(res).startsWith('OK'), result: res };
    } catch (err) {
      bridge.abortTransfer(sid);
      return { usedBridge: true, ok: false, error: err.message };
    }
  }

  async function pullIncomingShares(onFileLoaded) {
    const bridge = global.AndroidBridge;
    if (!bridge || typeof bridge.consumePendingSharesJson !== 'function') return 0;
    const raw = bridge.consumePendingSharesJson();
    if (!raw || raw === '[]') return 0;

    let items = [];
    try { items = JSON.parse(raw); } catch (e) { return 0; }
    let count = 0;
    const CHUNK = 192 * 1024;

    for (const item of items) {
      try {
        const buf = new Uint8Array(item.size);
        let offset = 0;
        while (offset < item.size) {
          const b64 = bridge.readIncomingChunk(item.id, offset, CHUNK);
          if (!b64) break;
          const bytes = base64ToU8(b64);
          buf.set(bytes, offset);
          offset += bytes.length;
          await new Promise(r => setTimeout(r, 0));
        }
        bridge.releaseIncomingFile(item.id);
        await onFileLoaded(item.name, item.mime, buf.subarray(0, offset));
        count++;
      } catch (e) {
        bridge.releaseIncomingFile(item.id);
      }
    }
    return count;
  }

  global.PrismV102 = {
    extractJpegOrientation,
    buildExifApp1WithOrientation,
    detectOfficeFormat,
    parseOffice,
    rebuildOffice,
    chunkedBridgeTransfer,
    pullIncomingShares
  };
})(window);
