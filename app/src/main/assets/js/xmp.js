(function (global) {
  'use strict';

  const { unescapeXml, isPlaceholderVal } = global.PrismUtils;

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
      const em = xml.match(new RegExp(`<${esc}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${esc}>`, 'i'));
      if (em) {
        const liMatch = em[1].match(/<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/i);
        val = unescapeXml(liMatch ? liMatch[1] : em[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      } else {
        const am = xml.match(new RegExp(`${esc}\\s*=\\s*["']([^"']+)["']`, 'i'));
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

  global.PrismXmp = { extractXmpTags };
})(window);
