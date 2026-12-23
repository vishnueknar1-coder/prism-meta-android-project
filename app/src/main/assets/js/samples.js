(function (global) {
  'use strict';

  const { textEncoder, concatUint8, writeUint16LE, writeUint32LE } = global.PrismUtils;
  const { rebuildPng, rebuildMp3 } = global.PrismMedia;

  function createSampleCanvasDataUrl(type) {
    const c = document.createElement('canvas');
    c.width = 480; c.height = 300;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 480, 300);
    if (type === 'jpeg') {
      g.addColorStop(0, '#0f172a'); g.addColorStop(0.5, '#312e81'); g.addColorStop(1, '#db2777');
    } else {
      g.addColorStop(0, '#0284c7'); g.addColorStop(0.55, '#6366f1'); g.addColorStop(1, '#2dd4bf');
    }
    ctx.fillStyle = g; ctx.fillRect(0, 0, 480, 300);
    ctx.fillStyle = 'rgba(255,255,255,0.18)'; ctx.beginPath(); ctx.arc(130, 110, 72, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(56,189,248,0.28)'; ctx.beginPath(); ctx.arc(340, 190, 95, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.92)'; ctx.font = '600 22px Inter, sans-serif';
    ctx.fillText(type === 'jpeg' ? 'TOKYO NIGHT • SAMPLE JPEG' : 'LIQUID UI • SAMPLE PNG', 44, 154);
    ctx.fillStyle = 'rgba(255,255,255,0.72)'; ctx.font = '400 13px Inter, sans-serif';
    ctx.fillText(type === 'jpeg' ? 'Real binary EXIF + GPS metadata embedded' : 'Real binary PNG tEXt metadata chunks embedded', 44, 180);
    return c.toDataURL(type === 'jpeg' ? 'image/jpeg' : 'image/png', 0.88);
  }

  function dataUrlToUint8(dataUrl) {
    const bin = atob(dataUrl.split(',')[1]);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function buildSampleJpegWithGps() {
    const baseJpeg = dataUrlToUint8(createSampleCanvasDataUrl('jpeg'));
    const strings = [
      { tag: 0x010e, val: 'Shibuya Crossing neon reflections\0' },
      { tag: 0x010f, val: 'Apple\0' },
      { tag: 0x0110, val: 'iPhone 16 Pro\0' },
      { tag: 0x0131, val: 'iOS 18.2 Camera\0' },
      { tag: 0x0132, val: '2026:10:14 21:18:04\0' },
      { tag: 0x013b, val: 'Alex Rivera\0' },
      { tag: 0x8298, val: 'Copyright 2026 Alex Rivera\0' }
    ];
    let dataCursor = 8 + 2 + (strings.length + 1) * 12 + 4;
    const ifd0Parts = [writeUint16LE(strings.length + 1)], strPayloads = [];
    for (const s of strings) {
      const b = textEncoder.encode(s.val);
      ifd0Parts.push(writeUint16LE(s.tag), writeUint16LE(2), writeUint32LE(b.length));
      if (b.length <= 4) { const p = new Uint8Array(4); p.set(b); ifd0Parts.push(p); }
      else { ifd0Parts.push(writeUint32LE(dataCursor)); strPayloads.push(b); dataCursor += b.length; }
    }
    const gpsOff = dataCursor;
    ifd0Parts.push(writeUint16LE(0x8825), writeUint16LE(4), writeUint32LE(1), writeUint32LE(gpsOff), writeUint32LE(0));
    const latOff = gpsOff + 2 + 4 * 12 + 4;
    const lonOff = latOff + 24;
    const gpsParts = [
      writeUint16LE(4),
      writeUint16LE(1), writeUint16LE(2), writeUint32LE(2), new Uint8Array([0x4e, 0, 0, 0]),
      writeUint16LE(2), writeUint16LE(5), writeUint32LE(3), writeUint32LE(latOff),
      writeUint16LE(3), writeUint16LE(2), writeUint32LE(2), new Uint8Array([0x45, 0, 0, 0]),
      writeUint16LE(4), writeUint16LE(5), writeUint32LE(3), writeUint32LE(lonOff),
      writeUint32LE(0),
      writeUint32LE(35), writeUint32LE(1), writeUint32LE(40), writeUint32LE(1), writeUint32LE(3432), writeUint32LE(100),
      writeUint32LE(139), writeUint32LE(1), writeUint32LE(39), writeUint32LE(1), writeUint32LE(108), writeUint32LE(100)
    ];
    const body = concatUint8([new Uint8Array([0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]), ...ifd0Parts, ...strPayloads, ...gpsParts]);
    const len = body.length + 2;
    return concatUint8([baseJpeg.slice(0, 2), new Uint8Array([0xff, 0xe1, (len >>> 8) & 0xff, len & 0xff]), body, baseJpeg.slice(2)]);
  }

  function buildSamplePng() {
    return rebuildPng(dataUrlToUint8(createSampleCanvasDataUrl('png')), [
      { key: 'Title', value: 'Liquid Glass UI Concept' },
      { key: 'Author', value: 'Maya Lin (Design Systems)' },
      { key: 'Software', value: 'Figma Desktop 124.2' },
      { key: 'Creation Time', value: '2026-11-08 14:22:10 UTC' },
      { key: 'Copyright', value: '© 2026 Prism Studio' }
    ]);
  }

  function buildSamplePdf() {
    return textEncoder.encode(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj
4 0 obj << /Length 44 >> stream
BT /F1 18 Tf 72 720 Td (Confidential Brief) Tj ET
endstream endobj
5 0 obj <<
  /Title (Q4 Product Strategy Brief)
  /Author (Jordan Patel)
  /Subject (Internal Roadmap & Launch Plan)
  /Keywords (confidential, roadmap, launch, 2026)
  /Creator (Microsoft Word for Mac 16.89)
  /Producer (macOS Quartz PDFContext)
  /CreationDate (D:20261119101500Z)
>> endobj
6 0 obj << /Type /Metadata /Subtype /XML /Length 124 >> stream
<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta><rdf:RDF>Internal Workstation ID: WS-442</rdf:RDF></x:xmpmeta><?xpacket end="w"?>
endstream endobj
trailer << /Root 1 0 R /Info 5 0 R >>
%%EOF`);
  }

  function buildSampleMp3() {
    const sf = new Uint8Array(417);
    sf[0] = 0xff; sf[1] = 0xfb; sf[2] = 0x90; sf[3] = 0x64;
    return rebuildMp3(concatUint8([sf, sf, sf, sf]), [
      { key: 'Title', value: 'Midnight Glass (Demo)' },
      { key: 'Artist', value: 'Nova Synth' },
      { key: 'Album', value: 'Refraction EP' },
      { key: 'Year', value: '2026' },
      { key: 'Genre', value: 'Ambient Electronic' },
      { key: 'EncodedBy', value: 'Logic Pro 11.1 (MacBookPro-Studio)' }
    ]);
  }

  global.PrismSamples = { buildSampleJpegWithGps, buildSamplePng, buildSamplePdf, buildSampleMp3 };
})(window);
