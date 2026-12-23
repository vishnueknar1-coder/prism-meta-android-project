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
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  function unescapeXml(s) {
    return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  }

  function readAscii(bytes, start, len) {
    let s = '';
    const end = Math.min(bytes.length, start + len);
    for (let i = start; i < end; i++) {
      if (bytes[i] === 0) break;
      s += String.fromCharCode(bytes[i]);
    }
    return s;
  }

  // Exact 1-to-1 byte <-> char mapping (no U+FFFD corruption)
  function bytesToLatin1(bytes) {
    const parts = [];
    const step = 16384;
    for (let i = 0; i < bytes.length; i += step) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + step))));
    }
    return parts.join('');
  }

  function isPlaceholderVal(val) {
    const v = String(val || '').trim();
    return v === '' || v === '--' || v === '-' || v === 'N/A' || v === 'unknown' || v === 'null';
  }

  // -------------------------------------------------------------------------
  // 1. Generic XMP XML extractor (shared by JPEG & PDF)
  // -------------------------------------------------------------------------
  const XMP_FIELDS = [
    { xml: 'dc:title', key: 'XMP:Title', cat: 'Document', sensitive: false },
    { xml: 'dc:creator', key: 'XMP:Author', cat: 'Identity', sensitive: true },
    { xml: 'dc:description', key: 'XMP:Description', cat: 'Document', sensitive: false },
    { xml: 'xmp:CreatorTool', key: 'XMP:CreatorTool', cat: 'Software', sensitive: true },
    { xml: 'xmp:CreateDate', key: 'XMP:CreateDate', cat: 'Timestamps', sensitive: true },
    { xml: 'xmp:ModifyDate', key: 'XMP:ModifyDate', cat: 'Timestamps', sensitive: true },
    { xml: 'xmp:MetadataDate', key: 'XMP:MetadataDate', cat: 'Timestamps', sensitive: true },
    { xml: 'photoshop:DateCreated', key: 'XMP:DateCreated', cat: 'Timestamps', sensitive: true },
    { xml: 'photoshop:City', key: 'XMP:City', cat: 'Location (GPS)', sensitive: true },
    { xml: 'photoshop:State', key: 'XMP:State', cat: 'Location (GPS)', sensitive: true },
    { xml: 'photoshop:Country', key: 'XMP:Country', cat: 'Location (GPS)', sensitive: true },
    { xml: 'tiff:Make', key: 'XMP:CameraMake', cat: 'Camera', sensitive: true },
    { xml: 'tiff:Model', key: 'XMP:CameraModel', cat: 'Camera', sensitive: true },
    { xml: 'pdf:Producer', key: 'XMP:PDFProducer', cat: 'Software', sensitive: true },
    { xml: 'pdf:Keywords', key: 'XMP:Keywords', cat: 'Document', sensitive: false },
    { xml: 'aux:Lens', key: 'XMP:Lens', cat: 'Camera', sensitive: false },
    { xml: 'aux:SerialNumber', key: 'XMP:SerialNumber', cat: 'Camera', sensitive: true }
  ];

  function extractXmpTags(xml, outTags, sourceLabel, idPrefix, editable) {
    let found = 0;
    for (const f of XMP_FIELDS) {
      const esc = f.xml.replace(':', '\\:');
      let val = '';
      const elemRe = new RegExp(`<${esc}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${esc}>`, 'i');
      const em = xml.match(elemRe);
      if (em) {
        const inner = em[1];
        const liMatch = inner.match(/<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/i);
        val = unescapeXml(liMatch ? liMatch[1] : inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      } else {
        const attrRe = new RegExp(`${esc}\\s*=\\s*["']([^"']+)["']`, 'i');
        const am = xml.match(attrRe);
        if (am) val = unescapeXml(am[1]).trim();
      }
      if (val) {
        outTags.push({
          id: `${idPrefix}_${f.xml.replace(':', '_')}_${outTags.length}`,
          key: f.key,
          value: val,
          category: f.cat,
          sensitive: f.sensitive && !isPlaceholderVal(val),
          editable: Boolean(editable),
          source: sourceLabel
        });
        found++;
      }
    }
    return found;
  }

  // -------------------------------------------------------------------------
  // 2. JPEG Pro Parser & Orientation + ExifIFD-Safe Rebuilder
  // -------------------------------------------------------------------------
  const EXIF_DICT = {
    0x010e: { key: 'ImageDescription', cat: 'General', sensitive: false, ifd: 'ifd0', editable: true },
    0x010f: { key: 'Make', cat: 'Camera', sensitive: true, ifd: 'ifd0', editable: true },
    0x0110: { key: 'Model', cat: 'Camera', sensitive: true, ifd: 'ifd0', editable: true },
    0x0112: { key: 'Orientation', cat: 'Camera', sensitive: false, ifd: 'ifd0', editable: false },
    0x0131: { key: 'Software', cat: 'Software', sensitive: true, ifd: 'ifd0', editable: true },
    0x0132: { key: 'DateTime', cat: 'Timestamps', sensitive: true, ifd: 'ifd0', editable: true },
    0x013b: { key: 'Artist', cat: 'Identity', sensitive: true, ifd: 'ifd0', editable: true },
    0x8298: { key: 'Copyright', cat: 'Identity', sensitive: true, ifd: 'ifd0', editable: true },
    0x829a: { key: 'ExposureTime', cat: 'Camera', sensitive: false, ifd: 'exif', editable: false },
    0x829d: { key: 'FNumber', cat: 'Camera', sensitive: false, ifd: 'exif', editable: false },
    0x8827: { key: 'ISOSpeed', cat: 'Camera', sensitive: false, ifd: 'exif', editable: false },
    0x9003: { key: 'DateTimeOriginal', cat: 'Timestamps', sensitive: true, ifd: 'exif', editable: true },
    0x9004: { key: 'DateTimeDigitized', cat: 'Timestamps', sensitive: true, ifd: 'exif', editable: true },
    0x9011: { key: 'OffsetTimeOriginal', cat: 'Timestamps', sensitive: true, ifd: 'exif', editable: true },
    0x920a: { key: 'FocalLength', cat: 'Camera', sensitive: false, ifd: 'exif', editable: false },
    0x9286: { key: 'UserComment', cat: 'General', sensitive: true, ifd: 'exif', editable: true },
    0x9291: { key: 'SubSecTimeOriginal', cat: 'Timestamps', sensitive: false, ifd: 'exif', editable: false },
    0xa002: { key: 'PixelWidth', cat: 'Camera', sensitive: false, ifd: 'exif', editable: false },
    0xa003: { key: 'PixelHeight', cat: 'Camera', sensitive: false, ifd: 'exif', editable: false },
    0xa430: { key: 'CameraOwnerName', cat: 'Identity', sensitive: true, ifd: 'exif', editable: true },
    0xa431: { key: 'BodySerialNumber', cat: 'Camera', sensitive: true, ifd: 'exif', editable: true },
    0xa433: { key: 'LensMake', cat: 'Camera', sensitive: false, ifd: 'exif', editable: true },
    0xa434: { key: 'LensModel', cat: 'Camera', sensitive: false, ifd: 'exif', editable: true }
  };

  const IFD0_WRITE_MAP = {
    ImageDescription: 0x010e, Make: 0x010f, Model: 0x0110,
    Software: 0x0131, DateTime: 0x0132, Artist: 0x013b, Copyright: 0x8298
  };

  const EXIF_WRITE_MAP = {
    DateTimeOriginal: 0x9003, DateTimeDigitized: 0x9004, OffsetTimeOriginal: 0x9011,
    UserComment: 0x9286, CameraOwnerName: 0xa430, BodySerialNumber: 0xa431,
    LensMake: 0xa433, LensModel: 0xa434
  };

  function extractJpegOrientation(tags) {
    if (!Array.isArray(tags)) return 1;
    const t = tags.find(x => x.key === 'Orientation');
    const n = t ? parseInt(t.value, 10) : 1;
    return (n >= 1 && n <= 8) ? n : 1;
  }

  function decodeUserComment(bytes, off, len) {
    if (len <= 0 || off + len > bytes.length) return '';
    const slice = bytes.slice(off, off + len);
    if (slice.length >= 8) {
      const prefix = readAscii(slice, 0, 8);
      if (prefix.startsWith('ASCII')) return dec.decode(slice.slice(8)).replace(/\0/g, '').trim();
      if (prefix.startsWith('UNICODE')) return dec.decode(slice.slice(8)).replace(/\0/g, '').trim();
    }
    return dec.decode(slice).replace(/\0/g, '').trim();
  }

  function parseExifBlockPro(bytes, tiffStart, tags) {
    if (tiffStart + 8 > bytes.length) return;
    const little = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
    const big = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
    if (!little && !big) return;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const get16 = (off) => view.getUint16(off, little);
    const get32 = (off) => view.getUint32(off, little);

    const ifd0Off = get32(tiffStart + 4);
    let exifIfdOff = null;
    let gpsIfdOff = null;
    let nextIfdOff = 0;

    function readIfd(dirOffset, kind) {
      const abs = tiffStart + dirOffset;
      if (abs + 2 > bytes.length) return;
      const count = get16(abs);
      if (count > 200) return;

      const gpsData = {};
      let thumbOff = 0, thumbLen = 0;

      for (let i = 0; i < count; i++) {
        const entry = abs + 2 + i * 12;
        if (entry + 12 > bytes.length) break;
        const tagId = get16(entry);
        const type = get16(entry + 2);
        const num = get32(entry + 4);
        const valField = entry + 8;

        if (kind === 'ifd0') {
          if (tagId === 0x8769) { exifIfdOff = get32(valField); continue; }
          if (tagId === 0x8825) { gpsIfdOff = get32(valField); continue; }
        }
        if (kind === 'ifd1') {
          if (tagId === 0x0201) thumbOff = get32(valField);
          if (tagId === 0x0202) thumbLen = get32(valField);
          continue;
        }
        if (kind === 'exif' && tagId === 0x927c && num > 0) {
          tags.push({
            id: 'exif_makernote_' + tags.length,
            key: 'MakerNote',
            value: `${num} bytes vendor binary data`,
            category: 'Camera',
            sensitive: true,
            editable: false,
            source: 'EXIF MakerNote'
          });
          continue;
        }

        let value = '';
        if (type === 2) {
          const dataOff = num <= 4 ? valField : (tiffStart + get32(valField));
          if (dataOff >= 0 && dataOff + num <= bytes.length) value = readAscii(bytes, dataOff, num).trim();
        } else if (type === 3 && num === 1) {
          value = String(get16(valField));
        } else if (type === 4 && num === 1) {
          value = String(get32(valField));
        } else if (type === 7 && tagId === 0x9286) {
          const dataOff = num <= 4 ? valField : (tiffStart + get32(valField));
          value = decodeUserComment(bytes, dataOff, num);
        } else if (type === 5 || type === 10) {
          const dataOff = tiffStart + get32(valField);
          const vals = [];
          let zeroDenom = false;
          for (let r = 0; r < Math.min(num, 3); r++) {
            if (dataOff + r * 8 + 8 <= bytes.length) {
              const n = type === 10 ? view.getInt32(dataOff + r * 8, little) : get32(dataOff + r * 8);
              const d = type === 10 ? view.getInt32(dataOff + r * 8 + 4, little) : get32(dataOff + r * 8 + 4);
              if (d === 0) { zeroDenom = true; vals.push(0); }
              else vals.push(n / d);
            }
          }
          if (kind === 'gps') {
            gpsData[tagId] = vals;
            if (zeroDenom) gpsData.invalid = true;
          } else {
            if (tagId === 0x829a && vals.length) value = vals[0] > 0 && vals[0] < 1 ? `1/${Math.round(1 / vals[0])}s` : `${Number(vals[0].toFixed(3))}s`;
            else if (tagId === 0x829d && vals.length) value = `f/${Number(vals[0].toFixed(1))}`;
            else if (tagId === 0x920a && vals.length) value = `${Number(vals[0].toFixed(1))} mm`;
            else value = vals.map(v => Number(v.toFixed(4))).join(', ');
          }
        }

        if (kind === 'gps') {
          if (tagId === 1) gpsData.latRef = value;
          if (tagId === 3) gpsData.lonRef = value;
          if (tagId === 6 && gpsData[6] && gpsData[6].length) {
            gpsData.alt = gpsData[6][0];
          }
          if (tagId === 0x001d && value) gpsData.dateStamp = value;
        } else if (EXIF_DICT[tagId] && value !== '') {
          const info = EXIF_DICT[tagId];
          const empty = isPlaceholderVal(value) || (tagId === 0x0112 && value === '0');
          tags.push({
            id: `exif_${info.key}_${tags.length}`,
            key: info.key,
            value,
            category: info.cat,
            sensitive: info.sensitive && !empty,
            editable: info.editable,
            source: empty ? 'EXIF (empty/unset)' : 'EXIF'
          });
        }
      }

      if (kind === 'ifd0') {
        const nextPtrPos = abs + 2 + count * 12;
        if (nextPtrPos + 4 <= bytes.length) nextIfdOff = get32(nextPtrPos);
      }

      if (kind === 'ifd1' && thumbOff > 0 && thumbLen > 0) {
        tags.push({
          id: 'exif_thumb_' + tags.length,
          key: 'EmbeddedThumbnail',
          value: `${thumbLen} bytes (EXIF IFD1 preview)`,
          category: 'Camera',
          sensitive: true,
          editable: false,
          source: 'EXIF IFD1'
        });
      }

      if (kind === 'gps') {
        let lat = null, lon = null;
        if (gpsData[2] && gpsData[2].length === 3) lat = gpsData[2][0] + gpsData[2][1] / 60 + gpsData[2][2] / 3600;
        if (gpsData[4] && gpsData[4].length === 3) lon = gpsData[4][0] + gpsData[4][1] / 60 + gpsData[4][2] / 3600;
        const isZeroed = gpsData.invalid || ((lat === 0 || lat === null) && (lon === 0 || lon === null));

        if (lat !== null) {
          tags.push({
            id: 'gps_lat_' + tags.length,
            key: 'GPSLatitude',
            value: `${lat.toFixed(6)}° ${gpsData.latRef || 'N'}${isZeroed ? ' (empty/zeroed)' : ''}`,
            category: 'Location (GPS)',
            sensitive: !isZeroed,
            editable: false,
            isGps: true,
            source: isZeroed ? 'EXIF GPS (unset)' : 'EXIF GPS'
          });
        }
        if (lon !== null) {
          tags.push({
            id: 'gps_lon_' + tags.length,
            key: 'GPSLongitude',
            value: `${lon.toFixed(6)}° ${gpsData.lonRef || 'E'}${isZeroed ? ' (empty/zeroed)' : ''}`,
            category: 'Location (GPS)',
            sensitive: !isZeroed,
            editable: false,
            isGps: true,
            source: isZeroed ? 'EXIF GPS (unset)' : 'EXIF GPS'
          });
        }
        if (gpsData.alt !== undefined && gpsData.alt !== 0) {
          tags.push({
            id: 'gps_alt_' + tags.length,
            key: 'GPSAltitude',
            value: `${Number(gpsData.alt.toFixed(2))} m`,
            category: 'Location (GPS)',
            sensitive: true,
            editable: false,
            isGps: true,
            source: 'EXIF GPS'
          });
        }
        if (gpsData.dateStamp && !gpsData.dateStamp.startsWith('0000')) {
          tags.push({
            id: 'gps_date_' + tags.length,
            key: 'GPSDateStamp',
            value: gpsData.dateStamp,
            category: 'Location (GPS)',
            sensitive: true,
            editable: false,
            isGps: true,
            source: 'EXIF GPS'
          });
        }
      }
    }

    readIfd(ifd0Off, 'ifd0');
    if (exifIfdOff) readIfd(exifIfdOff, 'exif');
    if (gpsIfdOff) readIfd(gpsIfdOff, 'gps');
    if (nextIfdOff) readIfd(nextIfdOff, 'ifd1');
  }

  function parseJpegPro(bytes) {
    const tags = [];
    const segments = [{ name: 'SOI', offset: 0, size: 2, isMeta: false }];
    let pos = 2;

    while (pos + 2 <= bytes.length) {
      if (bytes[pos] !== 0xff) break;
      const segStart = pos;
      while (pos < bytes.length && bytes[pos] === 0xff) pos++;
      if (pos >= bytes.length) break;
      const marker = bytes[pos++];
      if (marker === 0x00) continue;
      if (marker === 0xda) { segments.push({ name: 'SOS (Image Data)', offset: segStart, size: bytes.length - segStart, isMeta: false }); break; }
      if (marker === 0xd9) { segments.push({ name: 'EOI', offset: segStart, size: 2, isMeta: false }); break; }
      if (marker >= 0xd0 && marker <= 0xd8) continue;
      if (pos + 2 > bytes.length) break;

      const len = (bytes[pos] << 8) | bytes[pos + 1];
      const payloadStart = pos + 2;
      const segEnd = Math.min(bytes.length, pos + len);
      let segName = '0xFF' + marker.toString(16).toUpperCase();
      let isMeta = false;

      if (marker === 0xe0) segName = 'APP0 (JFIF)';
      else if (marker === 0xe1) {
        isMeta = true;
        const header = readAscii(bytes, payloadStart, 6);
        if (header === 'Exif') {
          segName = 'APP1 (EXIF)';
          parseExifBlockPro(bytes, payloadStart + 6, tags);
        } else {
          segName = 'APP1 (XMP)';
          const xmpStr = dec.decode(bytes.slice(payloadStart, segEnd));
          const cnt = extractXmpTags(xmpStr, tags, 'JPEG XMP', 'jxmp', false);
          if (cnt === 0) {
            tags.push({
              id: 'xmp_packet_' + tags.length,
              key: 'XMP Packet',
              value: `${len} bytes of embedded Adobe XMP XML`,
              category: 'Software',
              sensitive: true,
              editable: false,
              source: 'XMP'
            });
          }
        }
      } else if (marker === 0xe2) {
        segName = 'APP2 (ICC)';
        isMeta = true;
        tags.push({
          id: 'icc_' + tags.length,
          key: 'ICC Color Profile',
          value: `${len} bytes embedded`,
          category: 'Software',
          sensitive: false,
          editable: false,
          source: 'JPEG APP2'
        });
      } else if (marker === 0xed) {
        segName = 'APP13 (IPTC)';
        isMeta = true;
        tags.push({
          id: 'iptc_' + tags.length,
          key: 'IPTC Metadata Block',
          value: `${len} bytes embedded`,
          category: 'Identity',
          sensitive: true,
          editable: false,
          source: 'JPEG APP13'
        });
      } else if (marker === 0xfe) {
        segName = 'COM (Comment)';
        isMeta = true;
        const comment = dec.decode(bytes.slice(payloadStart, segEnd)).replace(/\0/g, '').trim();
        if (comment) {
          tags.push({
            id: 'com_' + tags.length,
            key: 'Comment',
            value: comment,
            category: 'General',
            sensitive: false,
            editable: true,
            source: 'JPEG COM'
          });
        }
      } else if (marker === 0xdb) segName = 'DQT';
      else if (marker === 0xc4) segName = 'DHT';
      else if (marker === 0xc0 || marker === 0xc2) segName = 'SOF (Frame)';

      segments.push({ name: segName, offset: segStart, size: segEnd - segStart, isMeta });
      pos = segEnd;
    }
    return { tags, segments };
  }

  function buildExifApp1WithOrientation(tags, _unusedMap, keepOrientVal) {
    const ifd0Entries = [];
    const exifEntries = [];

    for (const t of tags) {
      if (!t || t.value === '' || t.value === undefined) continue;
      if (IFD0_WRITE_MAP[t.key]) {
        const valBytes = concatU8([enc.encode(String(t.value)), new Uint8Array([0])]);
        ifd0Entries.push({ tagId: IFD0_WRITE_MAP[t.key], type: 2, count: valBytes.length, valBytes });
      } else if (EXIF_WRITE_MAP[t.key]) {
        if (t.key === 'UserComment') {
          const valBytes = concatU8([new Uint8Array([0x41, 0x53, 0x43, 0x49, 0x49, 0x00, 0x00, 0x00]), enc.encode(String(t.value))]);
          exifEntries.push({ tagId: 0x9286, type: 7, count: valBytes.length, valBytes });
        } else {
          const valBytes = concatU8([enc.encode(String(t.value)), new Uint8Array([0])]);
          exifEntries.push({ tagId: EXIF_WRITE_MAP[t.key], type: 2, count: valBytes.length, valBytes });
        }
      }
    }

    const explicitOrient = extractJpegOrientation(tags);
    const finalOrient = (keepOrientVal >= 2 && keepOrientVal <= 8)
      ? keepOrientVal
      : (explicitOrient >= 2 && explicitOrient <= 8 ? explicitOrient : 0);

    if (finalOrient >= 2 && finalOrient <= 8) {
      ifd0Entries.push({ tagId: 0x0112, type: 3, count: 1, valBytes: null, inlineShort: finalOrient });
    }

    if (ifd0Entries.length === 0 && exifEntries.length === 0) return null;

    if (exifEntries.length > 0) {
      ifd0Entries.push({ tagId: 0x8769, type: 4, count: 1, valBytes: null, isExifPtr: true });
    }
    ifd0Entries.sort((a, b) => a.tagId - b.tagId);
    exifEntries.sort((a, b) => a.tagId - b.tagId);

    const ifd0Size = 2 + ifd0Entries.length * 12 + 4;
    let dataCursor = 8 + ifd0Size;
    const ifd0Extra = [];
    for (const e of ifd0Entries) {
      if (!e.isExifPtr && e.type !== 3 && e.valBytes.length > 4) {
        e._offset = dataCursor;
        ifd0Extra.push(e.valBytes);
        dataCursor += e.valBytes.length;
        if (dataCursor % 2 === 1) { ifd0Extra.push(new Uint8Array([0])); dataCursor++; }
      }
    }

    const exifIfdOffset = dataCursor;
    const ifd0Parts = [u16le(ifd0Entries.length)];
    for (const e of ifd0Entries) {
      ifd0Parts.push(u16le(e.tagId), u16le(e.type), u32le(e.count));
      if (e.isExifPtr) {
        ifd0Parts.push(u32le(exifIfdOffset));
      } else if (e.type === 3) {
        ifd0Parts.push(new Uint8Array([e.inlineShort & 0xff, (e.inlineShort >>> 8) & 0xff, 0, 0]));
      } else if (e.valBytes.length <= 4) {
        const pad = new Uint8Array(4); pad.set(e.valBytes); ifd0Parts.push(pad);
      } else {
        ifd0Parts.push(u32le(e._offset));
      }
    }
    ifd0Parts.push(u32le(0));

    const exifParts = [];
    const exifExtra = [];
    if (exifEntries.length > 0) {
      const exifSize = 2 + exifEntries.length * 12 + 4;
      let exifCursor = exifIfdOffset + exifSize;
      exifParts.push(u16le(exifEntries.length));
      for (const e of exifEntries) {
        exifParts.push(u16le(e.tagId), u16le(e.type), u32le(e.count));
        if (e.valBytes.length <= 4) {
          const pad = new Uint8Array(4); pad.set(e.valBytes); exifParts.push(pad);
        } else {
          exifParts.push(u32le(exifCursor));
          exifExtra.push(e.valBytes);
          exifCursor += e.valBytes.length;
          if (exifCursor % 2 === 1) { exifExtra.push(new Uint8Array([0])); exifCursor++; }
        }
      }
      exifParts.push(u32le(0));
    }

    const tiffHeader = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const exifPrefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
    const payload = concatU8([exifPrefix, tiffHeader, ...ifd0Parts, ...ifd0Extra, ...exifParts, ...exifExtra]);
    const len = payload.length + 2;
    if (len > 65535) return null;
    return concatU8([new Uint8Array([0xff, 0xe1, (len >>> 8) & 0xff, len & 0xff]), payload]);
  }

  function rebuildJpegPro(origBytes, tags, keepOrientVal) {
    const chunks = [new Uint8Array([0xff, 0xd8])];
    const app1 = buildExifApp1WithOrientation(tags, null, keepOrientVal);
    if (app1) chunks.push(app1);

    const commentTag = tags.find(t => t.key === 'Comment' && String(t.value || '').trim());
    const customTags = tags.filter(t =>
      !IFD0_WRITE_MAP[t.key] && !EXIF_WRITE_MAP[t.key] &&
      t.key !== 'Orientation' && t.key !== 'Comment' &&
      !t.isGps && !String(t.key).startsWith('XMP:') &&
      !['XMP Packet', 'ICC Color Profile', 'IPTC Metadata Block', 'MakerNote', 'EmbeddedThumbnail', 'ExposureTime', 'FNumber', 'ISOSpeed', 'FocalLength', 'SubSecTimeOriginal', 'PixelWidth', 'PixelHeight'].includes(t.key) &&
      String(t.value || '').trim()
    );
    if (commentTag || customTags.length) {
      const lines = [];
      if (commentTag) lines.push(String(commentTag.value).trim());
      customTags.forEach(ct => lines.push(`${ct.key}: ${String(ct.value).trim()}`));
      const comBytes = enc.encode(lines.join(' | '));
      if (comBytes.length + 2 <= 65535) {
        const len = comBytes.length + 2;
        chunks.push(new Uint8Array([0xff, 0xfe, (len >>> 8) & 0xff, len & 0xff]), comBytes);
      }
    }

    let pos = 2;
    while (pos + 2 <= origBytes.length) {
      if (origBytes[pos] !== 0xff) { chunks.push(origBytes.slice(pos)); break; }
      const segStart = pos;
      while (pos < origBytes.length && origBytes[pos] === 0xff) pos++;
      if (pos >= origBytes.length) break;
      const marker = origBytes[pos++];
      if (marker === 0x00) continue;
      if (marker === 0xda) { chunks.push(origBytes.slice(segStart)); break; }
      if (marker === 0xd9) { chunks.push(origBytes.slice(segStart, segStart + 2)); break; }
      if (marker >= 0xd0 && marker <= 0xd8) { chunks.push(origBytes.slice(segStart, pos)); continue; }
      if (pos + 2 > origBytes.length) break;
      const len = (origBytes[pos] << 8) | origBytes[pos + 1];
      const segEnd = Math.min(origBytes.length, pos + len);
      if (marker !== 0xe1 && marker !== 0xe2 && marker !== 0xed && marker !== 0xfe) {
        chunks.push(origBytes.slice(segStart, segEnd));
      }
      pos = segEnd;
    }
    return concatU8(chunks);
  }

  // -------------------------------------------------------------------------
  // 3. PDF Pro Parser & Byte-Exact Rebuilder (Latin-1 + Hex/UTF-16BE + ObjStm)
  // -------------------------------------------------------------------------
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
      .replace(/\\\(/g, '(').replace(/\\\)/g, ')').replace(/\\\\/g, '\\')
      .trim();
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
      for (let i = 2; i + 1 < bytes.length; i += 2) {
        s += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
      }
      return s.trim();
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      let s = '';
      for (let i = 2; i + 1 < bytes.length; i += 2) {
        s += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
      }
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
      const nextChar = latin1[from] || '';
      if (/[A-Za-z0-9_.\-]/.test(nextChar)) continue;

      let p = from;
      while (p < latin1.length && /[\s\0]/.test(latin1[p])) p++;
      if (p >= latin1.length) break;

      if (latin1[p] === '(') {
        const start = p + 1;
        let depth = 1;
        let q = start;
        while (q < latin1.length && depth > 0) {
          const ch = latin1[q];
          if (ch === '\\') { q += 2; continue; }
          if (ch === '(') depth++;
          else if (ch === ')') depth--;
          q++;
        }
        if (depth === 0) {
          ranges.push({ kind: 'literal', start, end: q - 1 });
        }
      } else if (latin1[p] === '<' && latin1[p + 1] !== '<') {
        const start = p + 1;
        const close = latin1.indexOf('>', start);
        if (close !== -1 && close - start < 4096) {
          ranges.push({ kind: 'hex', start, end: close });
        }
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

  async function parsePdfPro(bytes) {
    const latin1 = bytesToLatin1(bytes);
    const tags = [];
    const seenKeys = new Set();
    const segments = [{ name: 'PDF Header', offset: 0, size: 8, isMeta: false }];

    // 1. Uncompressed /Info fields (literal + hex/UTF-16BE)
    for (const f of PDF_FIELDS) {
      const ranges = findPdfFieldRanges(latin1, f.key);
      for (const r of ranges) {
        const rawVal = latin1.slice(r.start, r.end);
        const val = r.kind === 'hex' ? decodePdfHex(rawVal) : decodePdfLiteral(rawVal);
        if (val && !seenKeys.has(f.key)) {
          seenKeys.add(f.key);
          tags.push({
            id: 'pdf_' + f.key,
            key: f.key,
            value: val,
            category: f.cat,
            sensitive: f.sensitive,
            editable: true,
            source: r.kind === 'hex' ? 'PDF Info (hex)' : 'PDF Info'
          });
          segments.push({ name: `Info /${f.key}`, offset: r.start, size: r.end - r.start, isMeta: true });
        }
      }
    }

    // 2. Uncompressed XMP metadata
    const xmpStart = latin1.indexOf('<x:xmpmeta');
    const xmpEndTag = latin1.indexOf('</x:xmpmeta>');
    const pktStart = latin1.indexOf('<?xpacket begin');
    const pktEnd = latin1.indexOf('<?xpacket end');
    const xmlFrom = pktStart !== -1 ? pktStart : xmpStart;
    const xmlTo = pktEnd !== -1 ? (latin1.indexOf('?>', pktEnd) + 2 || pktEnd + 20) : (xmpEndTag !== -1 ? xmpEndTag + 12 : -1);

    if (xmlFrom !== -1 && xmlTo > xmlFrom) {
      const xmlBytes = bytes.slice(xmlFrom, Math.min(bytes.length, xmlTo));
      const xmlStr = dec.decode(xmlBytes);
      segments.push({ name: 'XMP Metadata Stream', offset: xmlFrom, size: xmlTo - xmlFrom, isMeta: true });
      const xmpCnt = extractXmpTags(xmlStr, tags, 'PDF XMP', 'pxmp', false);
      tags.push({
        id: 'pdf_xmp',
        key: 'XMP Packet',
        value: xmpCnt > 0 ? `${xmlTo - xmlFrom} bytes (${xmpCnt} tags extracted)` : `${xmlTo - xmlFrom} bytes embedded XML`,
        category: 'Software',
        sensitive: true,
        editable: false,
        source: 'PDF XMP'
      });
    }

    // 3. Compressed /ObjStm & /Metadata FlateDecode streams (read-only inspection)
    let searchPos = 0;
    let scanned = 0;
    while (scanned < 25 && searchPos < latin1.length) {
      const sIdx = latin1.indexOf('stream', searchPos);
      if (sIdx === -1) break;
      searchPos = sIdx + 6;
      const dictHead = latin1.slice(Math.max(0, sIdx - 320), sIdx);
      if (!/\/ObjStm|\/Subtype\s*\/XML|\/Type\s*\/Metadata/i.test(dictHead)) continue;
      if (!/FlateDecode/i.test(dictHead)) continue;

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
              id: 'pdf_cmp_' + f.key,
              key: f.key,
              value: val,
              category: f.cat,
              sensitive: f.sensitive,
              editable: false,
              source: 'PDF ObjStm (compressed)'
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
      const code = str.charCodeAt(i);
      if (code > 127) {
        hex = 'FEFF';
        for (let j = 0; j < str.length; j++) {
          hex += str.charCodeAt(j).toString(16).toUpperCase().padStart(4, '0');
        }
        break;
      }
      hex += code.toString(16).toUpperCase().padStart(2, '0');
    }
    return hex.length <= maxChars ? hex : hex.slice(0, maxChars - (maxChars % 2));
  }

  function rebuildPdfPro(origBytes, tags) {
    const out = new Uint8Array(origBytes);
    const latin1 = bytesToLatin1(origBytes);
    const tagMap = new Map(tags.map(t => [t.key, String(t.value || '')]));

    // Byte-exact in-place rewrite preserving PDF xref table
    for (const f of PDF_FIELDS) {
      const ranges = findPdfFieldRanges(latin1, f.key);
      for (const r of ranges) {
        const origLen = r.end - r.start;
        if (origLen <= 0) continue;
        const newVal = tagMap.has(f.key) ? tagMap.get(f.key) : '';
        if (r.kind === 'hex') {
          const hex = newVal ? encodePdfHexFit(newVal, origLen) : '';
          for (let i = 0; i < origLen; i++) {
            out[r.start + i] = i < hex.length ? hex.charCodeAt(i) : 0x20;
          }
        } else {
          const safe = newVal.replace(/[()\\]/g, ' ');
          for (let i = 0; i < origLen; i++) {
            out[r.start + i] = i < safe.length ? (safe.charCodeAt(i) & 0x7f) : 0x20;
          }
        }
      }
    }

    // Blank out uncompressed XMP packet if removed
    const hasXmpTag = tagMap.has('XMP Packet') || tags.some(t => String(t.key).startsWith('XMP:'));
    if (!hasXmpTag) {
      const pktStart = latin1.indexOf('<?xpacket begin');
      const pktEnd = latin1.indexOf('<?xpacket end');
      const xmpStart = pktStart !== -1 ? pktStart : latin1.indexOf('<x:xmpmeta');
      const xmpEnd = pktEnd !== -1
        ? (latin1.indexOf('?>', pktEnd) !== -1 ? latin1.indexOf('?>', pktEnd) + 2 : pktEnd + 20)
        : (latin1.indexOf('</x:xmpmeta>') !== -1 ? latin1.indexOf('</x:xmpmeta>') + 12 : -1);
      if (xmpStart !== -1 && xmpEnd > xmpStart) {
        for (let i = xmpStart; i < Math.min(out.length, xmpEnd); i++) {
          out[i] = 0x20;
        }
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // 4. Pure JS ZIP / OOXML (DOCX, PPTX, XLSX) Engine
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
      if (view.getUint32(i, true) === 0x06054b50) { eocdPos = i; break; }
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
      entries.push({ name, versionMade, versionNeed, flags: flags & ~0x0008, method, modTime, modDate, crc, compSize, uncompSize, localOffset, compData });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function inflateEntry(entry) {
    if (entry.method === 0) return entry.compData;
    if (entry.method === 8 && typeof DecompressionStream === 'function') {
      const ds = new DecompressionStream('deflate-raw');
      const buf = await new Response(new Blob([entry.compData]).stream().pipeThrough(ds)).arrayBuffer();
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
        u32le(0x04034b50), u16le(e.versionNeed || 20), u16le(e.flags & ~0x0008),
        u16le(e.method), u16le(e.modTime), u16le(e.modDate), u32le(e.crc),
        u32le(e.compData.length), u32le(e.uncompSize), u16le(nameBytes.length), u16le(0), nameBytes
      ]);
      localParts.push(localHdr, e.compData);
      const cdHdr = concatU8([
        u32le(0x02014b50), u16le(e.versionMade || 20), u16le(e.versionNeed || 20),
        u16le(e.flags & ~0x0008), u16le(e.method), u16le(e.modTime), u16le(e.modDate),
        u32le(e.crc), u32le(e.compData.length), u32le(e.uncompSize), u16le(nameBytes.length),
        u16le(0), u16le(0), u16le(0), u16le(0), u32le(0), u32le(offset), nameBytes
      ]);
      cdParts.push(cdHdr);
      offset += localHdr.length + e.compData.length;
    }
    const cdBlock = concatU8(cdParts);
    const eocd = concatU8([
      u32le(0x06054b50), u16le(0), u16le(0), u16le(entries.length),
      u16le(entries.length), u32le(cdBlock.length), u32le(offset), u16le(0)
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
      if (newVal === '') out = out.replace(re, '');
      else if (re.test(out)) out = out.replace(re, (_, attrs) => `<${f.xml}${attrs || ''}>${escapeXml(newVal)}</${f.xml}>`);
    }
    return out;
  }

  async function parseOffice(bytes, format) {
    const entries = readZipEntries(bytes);
    const tags = [];
    const segments = entries.slice(0, 24).map(e => ({
      name: e.name, offset: e.localOffset, size: e.compSize,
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
            if (val) tags.push({ id: 'ooxml_core_' + f.key, key: f.key, value: val, category: f.cat, sensitive: f.sensitive, editable: true, source: `${format} core.xml` });
          }
        }
      } else if (lower === 'docprops/app.xml') {
        const raw = await inflateEntry(e);
        if (raw) {
          const xml = dec.decode(raw);
          for (const f of APP_FIELDS) {
            const val = extractXmlTag(xml, f.xml);
            if (val) tags.push({ id: 'ooxml_app_' + f.key, key: f.key, value: val, category: f.cat, sensitive: f.sensitive, editable: true, source: `${format} app.xml` });
          }
        }
      } else if (lower === 'docprops/custom.xml') {
        tags.push({ id: 'ooxml_custom', key: 'CustomProperties', value: `${e.uncompSize} bytes of custom document properties`, category: 'Identity', sensitive: true, editable: false, source: `${format} custom.xml` });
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
          const outBytes = enc.encode(rewriteXmlFields(dec.decode(raw), CORE_FIELDS, tagMap));
          e.method = 0; e.compData = outBytes; e.compSize = outBytes.length; e.uncompSize = outBytes.length; e.crc = crc32(outBytes);
        }
      } else if (lower === 'docprops/app.xml') {
        const raw = await inflateEntry(e);
        if (raw) {
          const outBytes = enc.encode(rewriteXmlFields(dec.decode(raw), APP_FIELDS, tagMap));
          e.method = 0; e.compData = outBytes; e.compSize = outBytes.length; e.uncompSize = outBytes.length; e.crc = crc32(outBytes);
        }
      } else if (lower === 'docprops/custom.xml' && !tagMap.has('CustomProperties')) {
        const emptyXml = enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"/>');
        e.method = 0; e.compData = emptyXml; e.compSize = emptyXml.length; e.uncompSize = emptyXml.length; e.crc = crc32(emptyXml);
      }
    }
    return writeZip(entries);
  }

  // -------------------------------------------------------------------------
  // 5. Large-File Chunked AndroidBridge (Save, Share Out, Share In)
  // -------------------------------------------------------------------------
  function u8ToBase64(u8) {
    const parts = [];
    for (let i = 0; i < u8.length; i += 8192) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + 8192)));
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
    if (!bridge || typeof bridge.beginTransfer !== 'function') return { usedBridge: false, ok: false };
    const sid = bridge.beginTransfer(filename, mimeType || 'application/octet-stream', mode);
    if (!sid) return { usedBridge: true, ok: false, error: 'Could not start transfer' };

    const CHUNK = 192 * 1024;
    try {
      for (let off = 0; off < uint8.length; off += CHUNK) {
        const chunk = uint8.subarray(off, Math.min(uint8.length, off + CHUNK));
        if (!bridge.appendTransferChunk(sid, u8ToBase64(chunk))) {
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
    parseJpegPro,
    rebuildJpegPro,
    parsePdfPro,
    rebuildPdfPro,
    detectOfficeFormat,
    parseOffice,
    rebuildOffice,
    chunkedBridgeTransfer,
    pullIncomingShares
  };
})(window);
