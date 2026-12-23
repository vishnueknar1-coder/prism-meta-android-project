(function (global) {
  'use strict';

  const {
    textDecoder, textEncoder, concatUint8, readAscii,
    writeUint32BE, writeUint32LE, crc32, escapeHtml
  } = global.PrismUtils;

  function parsePng(bytes) {
    const tags = [];
    const segments = [{ name: 'PNG Signature', offset: 0, size: 8, isMeta: false }];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 8;
    const metaChunks = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME', 'pHYs', 'iCCP']);

    while (pos + 12 <= bytes.length) {
      const len = view.getUint32(pos, false);
      const type = readAscii(bytes, pos + 4, 4);
      const totalSize = 12 + len;
      const dataStart = pos + 8;
      segments.push({ name: type, offset: pos, size: totalSize, isMeta: metaChunks.has(type) });

      if (type === 'tEXt' && dataStart + len <= bytes.length) {
        const chunk = bytes.slice(dataStart, dataStart + len);
        const nul = chunk.indexOf(0);
        if (nul > 0) {
          const key = textDecoder.decode(chunk.slice(0, nul));
          const value = textDecoder.decode(chunk.slice(nul + 1));
          const lk = key.toLowerCase();
          tags.push({
            id: `png_${key}_${tags.length}`, key, value,
            category: /time|date/.test(lk) ? 'Timestamps' : /software/.test(lk) ? 'Software' : /author|copyright/.test(lk) ? 'Identity' : 'General',
            sensitive: /author|creator|software|time|date|gps|location|copyright|source/.test(lk),
            editable: true, source: 'PNG tEXt'
          });
        }
      } else if (type === 'iTXt' && dataStart + len <= bytes.length) {
        const chunk = bytes.slice(dataStart, dataStart + len);
        const nul = chunk.indexOf(0);
        if (nul > 0) {
          tags.push({
            id: 'png_itxt_' + tags.length, key: textDecoder.decode(chunk.slice(0, nul)),
            value: textDecoder.decode(chunk.slice(nul + 5)).replace(/\0/g, ' ').trim(),
            category: 'General', sensitive: true, editable: true, source: 'PNG iTXt'
          });
        }
      } else if (type === 'eXIf') {
        tags.push({ id: 'png_exif_' + tags.length, key: 'Embedded EXIF Chunk', value: `${len} bytes`, category: 'Camera', sensitive: true, editable: false, source: 'PNG eXIf' });
      } else if (type === 'tIME' && len === 7) {
        const yr = view.getUint16(dataStart, false);
        tags.push({
          id: 'png_time_' + tags.length, key: 'ModificationTime',
          value: `${yr}-${String(bytes[dataStart + 2]).padStart(2, '0')}-${String(bytes[dataStart + 3]).padStart(2, '0')}`,
          category: 'Timestamps', sensitive: true, editable: true, source: 'PNG tIME'
        });
      }
      pos += totalSize;
      if (type === 'IEND') break;
    }
    return { tags, segments };
  }

  function makePngChunk(typeStr, dataBytes) {
    const typeBytes = textEncoder.encode(typeStr);
    const crc = crc32(concatUint8([typeBytes, dataBytes]));
    return concatUint8([writeUint32BE(dataBytes.length), typeBytes, dataBytes, writeUint32BE(crc)]);
  }

  function rebuildPng(origBytes, tags) {
    const view = new DataView(origBytes.buffer, origBytes.byteOffset, origBytes.byteLength);
    const critical = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
    const out = [origBytes.slice(0, 8)];
    let inserted = false, pos = 8;
    while (pos + 12 <= origBytes.length) {
      const len = view.getUint32(pos, false);
      const type = readAscii(origBytes, pos + 4, 4);
      const total = 12 + len;
      if (type === 'IDAT' && !inserted) {
        for (const t of tags) {
          if (!t.key.trim() || !t.value.trim() || t.key === 'Embedded EXIF Chunk') continue;
          out.push(makePngChunk('tEXt', concatUint8([textEncoder.encode(t.key.trim()), new Uint8Array([0]), textEncoder.encode(t.value.trim())])));
        }
        inserted = true;
      }
      if (critical.has(type)) out.push(origBytes.slice(pos, pos + total));
      pos += total;
      if (type === 'IEND') break;
    }
    return concatUint8(out);
  }

  const ID3_MAP = {
    TIT2: { key: 'Title', category: 'Media', sensitive: false },
    TPE1: { key: 'Artist', category: 'Identity', sensitive: true },
    TALB: { key: 'Album', category: 'Media', sensitive: false },
    TYER: { key: 'Year', category: 'Timestamps', sensitive: false },
    TDRC: { key: 'Year', category: 'Timestamps', sensitive: false },
    TCON: { key: 'Genre', category: 'Media', sensitive: false },
    TENC: { key: 'EncodedBy', category: 'Software', sensitive: true },
    TCOP: { key: 'Copyright', category: 'Identity', sensitive: true }
  };
  const ID3_KEY_TO_FRAME = { Title: 'TIT2', Artist: 'TPE1', Album: 'TALB', Year: 'TYER', Genre: 'TCON', EncodedBy: 'TENC', Copyright: 'TCOP' };

  function parseMp3(bytes) {
    const tags = [], segments = [];
    let audioStart = 0;
    if (bytes.length >= 10 && readAscii(bytes, 0, 3) === 'ID3') {
      const tagSize = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
      audioStart = Math.min(bytes.length, 10 + tagSize);
      segments.push({ name: `ID3v2.${bytes[3]} Header`, offset: 0, size: audioStart, isMeta: true });
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let pos = 10;
      while (pos + 10 <= audioStart) {
        const frameId = readAscii(bytes, pos, 4);
        if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
        const fs = bytes[3] === 4
          ? (((bytes[pos + 4] & 0x7f) << 21) | ((bytes[pos + 5] & 0x7f) << 14) | ((bytes[pos + 6] & 0x7f) << 7) | (bytes[pos + 7] & 0x7f))
          : view.getUint32(pos + 4, false);
        if (fs <= 0 || pos + 10 + fs > audioStart) break;
        const info = ID3_MAP[frameId];
        if (info) {
          const val = textDecoder.decode(bytes.slice(pos + 11, pos + 10 + fs)).replace(/\0/g, '').trim();
          if (val) tags.push({ id: 'id3_' + frameId, key: info.key, value: val, category: info.category, sensitive: info.sensitive, editable: true, source: `ID3 ${frameId}` });
        }
        pos += 10 + fs;
      }
    }
    segments.push({ name: 'MPEG Audio Frames', offset: audioStart, size: Math.max(0, bytes.length - audioStart), isMeta: false });
    return { tags, segments };
  }

  function rebuildMp3(origBytes, tags) {
    let audioStart = 0;
    if (origBytes.length >= 10 && readAscii(origBytes, 0, 3) === 'ID3') {
      const sz = ((origBytes[6] & 0x7f) << 21) | ((origBytes[7] & 0x7f) << 14) | ((origBytes[8] & 0x7f) << 7) | (origBytes[9] & 0x7f);
      audioStart = Math.min(origBytes.length, 10 + sz);
    }
    let audioEnd = origBytes.length;
    if (audioEnd - audioStart >= 128 && readAscii(origBytes, audioEnd - 128, 3) === 'TAG') audioEnd -= 128;
    const audioPayload = origBytes.slice(audioStart, audioEnd);

    const frames = [];
    for (const t of tags) {
      if (!t.value.trim()) continue;
      const fid = ID3_KEY_TO_FRAME[t.key] || 'TXXX';
      const tb = fid === 'TXXX'
        ? concatUint8([new Uint8Array([3]), textEncoder.encode(t.key.trim()), new Uint8Array([0]), textEncoder.encode(t.value.trim())])
        : concatUint8([new Uint8Array([3]), textEncoder.encode(t.value.trim())]);
      frames.push(concatUint8([textEncoder.encode(fid), writeUint32BE(tb.length), new Uint8Array([0, 0])]), tb);
    }
    if (!frames.length) return audioPayload;
    const body = concatUint8(frames);
    const s = body.length;
    return concatUint8([textEncoder.encode('ID3'), new Uint8Array([3, 0, 0, (s >>> 21) & 0x7f, (s >>> 14) & 0x7f, (s >>> 7) & 0x7f, s & 0x7f]), body, audioPayload]);
  }

  function parseSvg(bytes) {
    const text = textDecoder.decode(bytes);
    const tags = [], segments = [{ name: 'SVG Root', offset: 0, size: bytes.length, isMeta: false }];
    const tm = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (tm) tags.push({ id: 'svg_title', key: 'Title', value: tm[1].trim(), category: 'Document', sensitive: false, editable: true, source: 'SVG' });
    const dm = text.match(/<desc[^>]*>([\s\S]*?)<\/desc>/i);
    if (dm) tags.push({ id: 'svg_desc', key: 'Description', value: dm[1].trim(), category: 'Document', sensitive: false, editable: true, source: 'SVG' });
    const mm = text.match(/<metadata[^>]*>[\s\S]*?<\/metadata>/i);
    if (mm) {
      segments.push({ name: '<metadata> block', offset: mm.index || 0, size: mm[0].length, isMeta: true });
      tags.push({ id: 'svg_meta', key: 'XML Metadata Block', value: `${mm[0].length} chars`, category: 'Software', sensitive: true, editable: false, source: 'SVG' });
    }
    const cm = text.match(/<!--[\s\S]*?-->/g);
    if (cm && cm.length) tags.push({ id: 'svg_comments', key: 'Generator Comments', value: cm.join(' ').slice(0, 120), category: 'Software', sensitive: true, editable: false, source: 'SVG' });
    return { tags, segments };
  }

  function rebuildSvg(origBytes, tags) {
    let text = textDecoder.decode(origBytes)
      .replace(/<metadata[^>]*>[\s\S]*?<\/metadata>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<title[^>]*>[\s\S]*?<\/title>/gi, '')
      .replace(/<desc[^>]*>[\s\S]*?<\/desc>/gi, '');
    const ins = [];
    const tt = tags.find(t => t.key === 'Title' && t.value.trim());
    const dt = tags.find(t => t.key === 'Description' && t.value.trim());
    if (tt) ins.push(`<title>${escapeHtml(tt.value.trim())}</title>`);
    if (dt) ins.push(`<desc>${escapeHtml(dt.value.trim())}</desc>`);
    if (ins.length) text = text.replace(/(<svg[^>]*>)/i, `$1\n  ${ins.join('\n  ')}`);
    return textEncoder.encode(text);
  }

  function parseWebp(bytes) {
    const tags = [], segments = [{ name: 'RIFF/WEBP Header', offset: 0, size: 12, isMeta: false }];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 12;
    while (pos + 8 <= bytes.length) {
      const fcc = readAscii(bytes, pos, 4);
      const sz = view.getUint32(pos + 4, true);
      const padded = sz + (sz % 2);
      const isMeta = fcc === 'EXIF' || fcc === 'XMP ';
      segments.push({ name: fcc.trim(), offset: pos, size: 8 + padded, isMeta });
      if (isMeta) tags.push({ id: `webp_${fcc}_${pos}`, key: `WebP ${fcc.trim()} Chunk`, value: `${sz} bytes embedded`, category: fcc === 'EXIF' ? 'Camera' : 'Software', sensitive: true, editable: false, source: 'WebP' });
      pos += 8 + padded;
    }
    return { tags, segments };
  }

  function rebuildWebp(origBytes, tags) {
    const keepExif = tags.some(t => t.key.includes('EXIF'));
    const keepXmp = tags.some(t => t.key.includes('XMP'));
    const view = new DataView(origBytes.buffer, origBytes.byteOffset, origBytes.byteLength);
    const chunks = [];
    let pos = 12;
    while (pos + 8 <= origBytes.length) {
      const fcc = readAscii(origBytes, pos, 4);
      const sz = view.getUint32(pos + 4, true);
      const padded = sz + (sz % 2);
      if ((fcc === 'EXIF' && !keepExif) || (fcc === 'XMP ' && !keepXmp)) { pos += 8 + padded; continue; }
      const slice = new Uint8Array(origBytes.slice(pos, Math.min(origBytes.length, pos + 8 + padded)));
      if (fcc === 'VP8X' && slice.length >= 12) {
        if (!keepExif) slice[8] &= ~0x08;
        if (!keepXmp) slice[8] &= ~0x04;
      }
      chunks.push(slice);
      pos += 8 + padded;
    }
    const body = concatUint8(chunks);
    return concatUint8([textEncoder.encode('RIFF'), writeUint32LE(4 + body.length), textEncoder.encode('WEBP'), body]);
  }

  function parseUniversal(bytes, fileName, mimeType) {
    const tags = [], segments = [{ name: 'Binary Payload', offset: 0, size: bytes.length, isMeta: false }];
    const text = textDecoder.decode(bytes.slice(0, Math.min(bytes.length, 250000)));
    const xs = text.indexOf('<?xpacket begin'), xe = text.indexOf('<?xpacket end');
    if (xs !== -1 && xe !== -1) {
      segments.push({ name: 'Embedded XMP', offset: xs, size: (xe + 24) - xs, isMeta: true });
      tags.push({ id: 'bin_xmp', key: 'Embedded XMP Packet', value: `${(xe + 24) - xs} bytes detected`, category: 'Software', sensitive: true, editable: false, source: 'XMP Scan' });
    }
    if (fileName) tags.push({ id: 'bin_filename', key: 'OriginalFilename', value: fileName, category: 'General', sensitive: false, editable: true, source: 'File Info' });
    if (mimeType) tags.push({ id: 'bin_mime', key: 'DetectedMIME', value: mimeType, category: 'General', sensitive: false, editable: false, source: 'File Info' });
    return { tags, segments };
  }

  function rebuildUniversal(origBytes, tags) {
    const out = new Uint8Array(origBytes);
    if (!tags.some(t => t.id === 'bin_xmp')) {
      const text = textDecoder.decode(origBytes.slice(0, Math.min(origBytes.length, 250000)));
      const xs = text.indexOf('<?xpacket begin'), xe = text.indexOf('<?xpacket end');
      if (xs !== -1 && xe !== -1) {
        const ci = text.indexOf('?>', xe);
        for (let i = xs; i < Math.min(out.length, ci !== -1 ? ci + 2 : xe + 20); i++) out[i] = 0x20;
      }
    }
    return out;
  }

  global.PrismMedia = {
    parsePng, rebuildPng, parseMp3, rebuildMp3, parseSvg, rebuildSvg,
    parseWebp, rebuildWebp, parseUniversal, rebuildUniversal
  };
})(window);
