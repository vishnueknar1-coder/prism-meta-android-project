(function (global) {
  'use strict';

  const textDecoder = new TextDecoder('utf-8', { fatal: false });
  const textEncoder = new TextEncoder();

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function escapeXml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  function unescapeXml(s) {
    return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  }

  async function sha256Hex(uint8) {
    try {
      if (window.crypto && window.crypto.subtle) {
        const digest = await crypto.subtle.digest('SHA-256', uint8);
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (e) {}
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < uint8.length; i++) {
      h1 = Math.imul(h1 ^ uint8[i], 2654435761);
      h2 = Math.imul(h2 ^ uint8[i], 1597334677);
    }
    return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')).repeat(4);
  }

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c ^= bytes[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function concatUint8(arrays) {
    let total = 0;
    for (const a of arrays) total += a.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const a of arrays) { out.set(a, off); off += a.length; }
    return out;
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

  function bytesToLatin1(bytes) {
    const parts = [];
    for (let i = 0; i < bytes.length; i += 16384) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + 16384))));
    }
    return parts.join('');
  }

  function writeUint32BE(val) {
    return new Uint8Array([(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff]);
  }
  function writeUint16LE(val) { return new Uint8Array([val & 0xff, (val >>> 8) & 0xff]); }
  function writeUint32LE(val) {
    return new Uint8Array([val & 0xff, (val >>> 8) & 0xff, (val >>> 16) & 0xff, (val >>> 24) & 0xff]);
  }

  function toHexDump(bytes, maxLen = 256) {
    const len = Math.min(bytes.length, maxLen);
    const lines = [];
    for (let i = 0; i < len; i += 16) {
      let hex = '', ascii = '';
      for (let j = 0; j < 16; j++) {
        if (i + j < len) {
          const b = bytes[i + j];
          hex += b.toString(16).padStart(2, '0') + ' ';
          ascii += (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.';
        } else hex += '   ';
      }
      lines.push(`${i.toString(16).padStart(6, '0')}  ${hex} |${ascii}|`);
    }
    return lines.join('\n');
  }

  function isPlaceholderVal(val) {
    const v = String(val || '').trim();
    return v === '' || v === '--' || v === '-' || v === 'N/A' || v === 'unknown' || v === 'null';
  }

  function showToast(msg, type = 'info') {
    const container = document.getElementById('toastContainer');
    if (!container) return;
    const el = document.createElement('div');
    const accent = type === 'success' ? 'text-emerald-300' : type === 'danger' ? 'text-rose-300' : 'text-sky-300';
    const iconName = type === 'success' ? 'check-circle-2' : type === 'danger' ? 'shield-off' : 'sparkles';
    el.className = 'liquid-glass rounded-2xl px-4 py-3 text-xs font-medium flex items-center gap-2.5 toast-enter pointer-events-auto';
    el.innerHTML = `<i data-lucide="${iconName}" class="w-4 h-4 shrink-0 ${accent}"></i><span>${escapeHtml(msg)}</span>`;
    container.appendChild(el);
    if (window.lucide) lucide.createIcons({ nodes: [el] });
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'all 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3000);
  }

  global.PrismUtils = {
    textDecoder, textEncoder, formatBytes, escapeHtml, escapeXml, unescapeXml,
    sha256Hex, crc32, concatUint8, readAscii, bytesToLatin1,
    writeUint32BE, writeUint16LE, writeUint32LE, toHexDump, isPlaceholderVal, showToast
  };
})(window);
