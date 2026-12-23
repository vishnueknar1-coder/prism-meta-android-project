(function (global) {
  'use strict';

  const {
    textDecoder: dec, textEncoder: enc, concatUint8: concatU8,
    readAscii, writeUint16LE: u16le, writeUint32LE: u32le, isPlaceholderVal
  } = global.PrismUtils;
  const { extractXmpTags } = global.PrismXmp;

  const EXIF_DICT = {
    0x010e: { key: 'ImageDescription', cat: 'General', sensitive: false, editable: true },
    0x010f: { key: 'Make', cat: 'Camera', sensitive: true, editable: true },
    0x0110: { key: 'Model', cat: 'Camera', sensitive: true, editable: true },
    0x0112: { key: 'Orientation', cat: 'Camera', sensitive: false, editable: false },
    0x0131: { key: 'Software', cat: 'Software', sensitive: true, editable: true },
    0x0132: { key: 'DateTime', cat: 'Timestamps', sensitive: true, editable: true },
    0x013b: { key: 'Artist', cat: 'Identity', sensitive: true, editable: true },
    0x8298: { key: 'Copyright', cat: 'Identity', sensitive: true, editable: true },
    0x829a: { key: 'ExposureTime', cat: 'Camera', sensitive: false, editable: false },
    0x829d: { key: 'FNumber', cat: 'Camera', sensitive: false, editable: false },
    0x8827: { key: 'ISOSpeed', cat: 'Camera', sensitive: false, editable: false },
    0x9003: { key: 'DateTimeOriginal', cat: 'Timestamps', sensitive: true, editable: true },
    0x9004: { key: 'DateTimeDigitized', cat: 'Timestamps', sensitive: true, editable: true },
    0x9011: { key: 'OffsetTimeOriginal', cat: 'Timestamps', sensitive: true, editable: true },
    0x920a: { key: 'FocalLength', cat: 'Camera', sensitive: false, editable: false },
    0x9286: { key: 'UserComment', cat: 'General', sensitive: true, editable: true },
    0x9291: { key: 'SubSecTimeOriginal', cat: 'Timestamps', sensitive: false, editable: false },
    0xa002: { key: 'PixelWidth', cat: 'Camera', sensitive: false, editable: false },
    0xa003: { key: 'PixelHeight', cat: 'Camera', sensitive: false, editable: false },
    0xa430: { key: 'CameraOwnerName', cat: 'Identity', sensitive: true, editable: true },
    0xa431: { key: 'BodySerialNumber', cat: 'Camera', sensitive: true, editable: true },
    0xa433: { key: 'LensMake', cat: 'Camera', sensitive: false, editable: true },
    0xa434: { key: 'LensModel', cat: 'Camera', sensitive: false, editable: true }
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

  const READONLY_META_KEYS = new Set([
    'XMP Packet', 'ICC Color Profile', 'IPTC Metadata Block', 'MakerNote',
    'EmbeddedThumbnail', 'ExposureTime', 'FNumber', 'ISOSpeed', 'FocalLength',
    'SubSecTimeOriginal', 'PixelWidth', 'PixelHeight'
  ]);

  function extractJpegOrientation(tags) {
    if (!Array.isArray(tags)) return 1;
    const t = tags.find(x => x.key === 'Orientation');
    const n = t ? parseInt(t.value, 10) : 1;
    return (n >= 1 && n <= 8) ? n : 1;
  }

  function isEmptyCameraVal(tagId, value) {
    const v = String(value || '').trim();
    if (tagId === 0x0112 && v === '0') return true;
    if (tagId === 0x829a && v === '0s') return true;
    if (tagId === 0x829d && v === 'f/0') return true;
    if (tagId === 0x8827 && v === '0') return true;
    if (tagId === 0x920a && v === '0 mm') return true;
    return false;
  }

  function decodeUserComment(bytes, off, len) {
    if (len <= 0 || off + len > bytes.length) return '';
    const slice = bytes.slice(off, off + len);
    if (slice.length >= 8) {
      const prefix = readAscii(slice, 0, 8);
      if (prefix.startsWith('ASCII') || prefix.startsWith('UNICODE')) {
        return dec.decode(slice.slice(8)).replace(/\0/g, '').trim();
      }
    }
    return dec.decode(slice).replace(/\0/g, '').trim();
  }

  function parseExifBlock(bytes, tiffStart, tags) {
    if (tiffStart + 8 > bytes.length) return;
    const little = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
    const big = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
    if (!little && !big) return;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const get16 = (off) => view.getUint16(off, little);
    const get32 = (off) => view.getUint32(off, little);

    const ifd0Off = get32(tiffStart + 4);
    let exifIfdOff = null, gpsIfdOff = null, nextIfdOff = 0;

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
            id: 'exif_makernote_' + tags.length, key: 'MakerNote',
            value: `${num} bytes vendor binary data`, category: 'Camera',
            sensitive: true, editable: false, source: 'EXIF MakerNote'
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
          } else if (tagId === 0x829a && vals.length) {
            value = vals[0] > 0 && vals[0] < 1 ? `1/${Math.round(1 / vals[0])}s` : `${Number(vals[0].toFixed(3))}s`;
          } else if (tagId === 0x829d && vals.length) {
            value = `f/${Number(vals[0].toFixed(1))}`;
          } else if (tagId === 0x920a && vals.length) {
            value = `${Number(vals[0].toFixed(1))} mm`;
          } else {
            value = vals.map(v => Number(v.toFixed(4))).join(', ');
          }
        }

        if (kind === 'gps') {
          if (tagId === 1) gpsData.latRef = value;
          if (tagId === 3) gpsData.lonRef = value;
          if (tagId === 6 && gpsData[6] && gpsData[6].length) gpsData.alt = gpsData[6][0];
          if (tagId === 0x001d && value) gpsData.dateStamp = value;
        } else if (EXIF_DICT[tagId] && value !== '') {
          const info = EXIF_DICT[tagId];
          const empty = isPlaceholderVal(value) || isEmptyCameraVal(tagId, value);
          tags.push({
            id: `exif_${info.key}_${tags.length}`, key: info.key, value,
            category: info.cat, sensitive: info.sensitive && !empty,
            editable: info.editable, isUnset: empty,
            source: empty ? 'EXIF (empty/unset)' : 'EXIF'
          });
        }
      }

      if (kind === 'ifd0' && abs + 2 + count * 12 + 4 <= bytes.length) {
        nextIfdOff = get32(abs + 2 + count * 12);
      }
      if (kind === 'ifd1' && thumbOff > 0 && thumbLen > 0) {
        tags.push({
          id: 'exif_thumb_' + tags.length, key: 'EmbeddedThumbnail',
          value: `${thumbLen} bytes (EXIF IFD1 preview)`, category: 'Camera',
          sensitive: true, editable: false, source: 'EXIF IFD1'
        });
      }
      if (kind === 'gps') {
        const lat = (gpsData[2] && gpsData[2].length === 3) ? gpsData[2][0] + gpsData[2][1] / 60 + gpsData[2][2] / 3600 : null;
        const lon = (gpsData[4] && gpsData[4].length === 3) ? gpsData[4][0] + gpsData[4][1] / 60 + gpsData[4][2] / 3600 : null;
        const isZeroed = Boolean(gpsData.invalid) || ((lat === 0 || lat === null) && (lon === 0 || lon === null));
        if (lat !== null) {
          tags.push({
            id: 'gps_lat_' + tags.length, key: 'GPSLatitude',
            value: `${lat.toFixed(6)}° ${gpsData.latRef || 'N'}${isZeroed ? ' (empty/zeroed)' : ''}`,
            category: 'Location (GPS)', sensitive: !isZeroed, editable: false,
            isGps: true, isZeroedGps: isZeroed, source: isZeroed ? 'EXIF GPS (unset)' : 'EXIF GPS'
          });
        }
        if (lon !== null) {
          tags.push({
            id: 'gps_lon_' + tags.length, key: 'GPSLongitude',
            value: `${lon.toFixed(6)}° ${gpsData.lonRef || 'E'}${isZeroed ? ' (empty/zeroed)' : ''}`,
            category: 'Location (GPS)', sensitive: !isZeroed, editable: false,
            isGps: true, isZeroedGps: isZeroed, source: isZeroed ? 'EXIF GPS (unset)' : 'EXIF GPS'
          });
        }
        if (gpsData.alt !== undefined && gpsData.alt !== 0) {
          tags.push({
            id: 'gps_alt_' + tags.length, key: 'GPSAltitude', value: `${Number(gpsData.alt.toFixed(2))} m`,
            category: 'Location (GPS)', sensitive: true, editable: false, isGps: true, isZeroedGps: false, source: 'EXIF GPS'
          });
        }
        if (gpsData.dateStamp && !gpsData.dateStamp.startsWith('0000')) {
          tags.push({
            id: 'gps_date_' + tags.length, key: 'GPSDateStamp', value: gpsData.dateStamp,
            category: 'Location (GPS)', sensitive: true, editable: false, isGps: true, isZeroedGps: false, source: 'EXIF GPS'
          });
        }
      }
    }

    readIfd(ifd0Off, 'ifd0');
    if (exifIfdOff) readIfd(exifIfdOff, 'exif');
    if (gpsIfdOff) readIfd(gpsIfdOff, 'gps');
    if (nextIfdOff) readIfd(nextIfdOff, 'ifd1');
  }

  function parseJpeg(bytes) {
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
        if (readAscii(bytes, payloadStart, 6) === 'Exif') {
          segName = 'APP1 (EXIF)';
          parseExifBlock(bytes, payloadStart + 6, tags);
        } else {
          segName = 'APP1 (XMP)';
          const cnt = extractXmpTags(dec.decode(bytes.slice(payloadStart, segEnd)), tags, 'JPEG XMP', 'jxmp', false);
          if (cnt === 0) {
            tags.push({
              id: 'xmp_packet_' + tags.length, key: 'XMP Packet',
              value: `${len} bytes of embedded Adobe XMP XML`, category: 'Software',
              sensitive: true, editable: false, source: 'XMP'
            });
          }
        }
      } else if (marker === 0xe2) {
        segName = 'APP2 (ICC)'; isMeta = true;
        tags.push({ id: 'icc_' + tags.length, key: 'ICC Color Profile', value: `${len} bytes embedded`, category: 'Software', sensitive: false, editable: false, source: 'JPEG APP2' });
      } else if (marker === 0xed) {
        segName = 'APP13 (IPTC)'; isMeta = true;
        tags.push({ id: 'iptc_' + tags.length, key: 'IPTC Metadata Block', value: `${len} bytes embedded`, category: 'Identity', sensitive: true, editable: false, source: 'JPEG APP13' });
      } else if (marker === 0xfe) {
        segName = 'COM (Comment)'; isMeta = true;
        const comment = dec.decode(bytes.slice(payloadStart, segEnd)).replace(/\0/g, '').trim();
        if (comment) tags.push({ id: 'com_' + tags.length, key: 'Comment', value: comment, category: 'General', sensitive: false, editable: true, source: 'JPEG COM' });
      } else if (marker === 0xdb) segName = 'DQT';
      else if (marker === 0xc4) segName = 'DHT';
      else if (marker === 0xc0 || marker === 0xc2) segName = 'SOF (Frame)';

      segments.push({ name: segName, offset: segStart, size: segEnd - segStart, isMeta });
      pos = segEnd;
    }
    return { tags, segments };
  }

  function buildExifApp1(tags, keepOrientVal) {
    const ifd0Entries = [], exifEntries = [];
    for (const t of tags) {
      if (!t || t.value === '' || t.value === undefined) continue;
      if (IFD0_WRITE_MAP[t.key]) {
        const valBytes = concatU8([enc.encode(String(t.value)), new Uint8Array([0])]);
        ifd0Entries.push({ tagId: IFD0_WRITE_MAP[t.key], type: 2, count: valBytes.length, valBytes });
      } else if (EXIF_WRITE_MAP[t.key]) {
        const valBytes = t.key === 'UserComment'
          ? concatU8([new Uint8Array([0x41, 0x53, 0x43, 0x49, 0x49, 0, 0, 0]), enc.encode(String(t.value))])
          : concatU8([enc.encode(String(t.value)), new Uint8Array([0])]);
        exifEntries.push({ tagId: EXIF_WRITE_MAP[t.key], type: t.key === 'UserComment' ? 7 : 2, count: valBytes.length, valBytes });
      }
    }

    const explicitOrient = extractJpegOrientation(tags);
    const finalOrient = (keepOrientVal >= 2 && keepOrientVal <= 8) ? keepOrientVal : (explicitOrient >= 2 && explicitOrient <= 8 ? explicitOrient : 0);
    if (finalOrient >= 2 && finalOrient <= 8) {
      ifd0Entries.push({ tagId: 0x0112, type: 3, count: 1, inlineShort: finalOrient });
    }
    if (!ifd0Entries.length && !exifEntries.length) return null;
    if (exifEntries.length) ifd0Entries.push({ tagId: 0x8769, type: 4, count: 1, isExifPtr: true });

    ifd0Entries.sort((a, b) => a.tagId - b.tagId);
    exifEntries.sort((a, b) => a.tagId - b.tagId);

    let cursor = 8 + 2 + ifd0Entries.length * 12 + 4;
    const ifd0Extra = [];
    for (const e of ifd0Entries) {
      if (!e.isExifPtr && e.type !== 3 && e.valBytes.length > 4) {
        e._off = cursor; ifd0Extra.push(e.valBytes); cursor += e.valBytes.length;
        if (cursor % 2) { ifd0Extra.push(new Uint8Array([0])); cursor++; }
      }
    }
    const exifIfdOff = cursor;
    const ifd0Parts = [u16le(ifd0Entries.length)];
    for (const e of ifd0Entries) {
      ifd0Parts.push(u16le(e.tagId), u16le(e.type), u32le(e.count));
      if (e.isExifPtr) ifd0Parts.push(u32le(exifIfdOff));
      else if (e.type === 3) ifd0Parts.push(new Uint8Array([e.inlineShort & 0xff, (e.inlineShort >>> 8) & 0xff, 0, 0]));
      else if (e.valBytes.length <= 4) { const p = new Uint8Array(4); p.set(e.valBytes); ifd0Parts.push(p); }
      else ifd0Parts.push(u32le(e._off));
    }
    ifd0Parts.push(u32le(0));

    const exifParts = [], exifExtra = [];
    if (exifEntries.length) {
      let ec = exifIfdOff + 2 + exifEntries.length * 12 + 4;
      exifParts.push(u16le(exifEntries.length));
      for (const e of exifEntries) {
        exifParts.push(u16le(e.tagId), u16le(e.type), u32le(e.count));
        if (e.valBytes.length <= 4) { const p = new Uint8Array(4); p.set(e.valBytes); exifParts.push(p); }
        else { exifParts.push(u32le(ec)); exifExtra.push(e.valBytes); ec += e.valBytes.length; if (ec % 2) { exifExtra.push(new Uint8Array([0])); ec++; } }
      }
      exifParts.push(u32le(0));
    }

    const payload = concatU8([new Uint8Array([0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]), ...ifd0Parts, ...ifd0Extra, ...exifParts, ...exifExtra]);
    const len = payload.length + 2;
    if (len > 65535) return null;
    return concatU8([new Uint8Array([0xff, 0xe1, (len >>> 8) & 0xff, len & 0xff]), payload]);
  }

  function rebuildJpeg(origBytes, tags, keepOrientVal) {
    const chunks = [new Uint8Array([0xff, 0xd8])];
    const app1 = buildExifApp1(tags, keepOrientVal);
    if (app1) chunks.push(app1);

    const commentTag = tags.find(t => t.key === 'Comment' && String(t.value || '').trim());
    const customTags = tags.filter(t =>
      !IFD0_WRITE_MAP[t.key] && !EXIF_WRITE_MAP[t.key] && t.key !== 'Orientation' &&
      t.key !== 'Comment' && !t.isGps && !String(t.key).startsWith('XMP:') &&
      !READONLY_META_KEYS.has(t.key) && String(t.value || '').trim()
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

  global.PrismJpeg = { extractJpegOrientation, parseJpeg, rebuildJpeg };
})(window);
