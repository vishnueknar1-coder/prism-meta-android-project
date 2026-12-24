(function (global) {
  'use strict';

  const { showToast } = global.PrismUtils;

  function isTauriDesktop() {
    return Boolean(global.__TAURI__ && global.__TAURI__.core && typeof global.__TAURI__.core.invoke === 'function');
  }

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

  async function saveViaTauriDesktop(uint8, filename) {
    const invoke = global.__TAURI__.core.invoke;
    try {
      const savePath = await invoke('desktop_pick_save_path', { defaultName: filename || 'cleaned_file' });
      if (!savePath) {
        showToast('Save cancelled', 'info');
        return;
      }
      showToast(`Saving ${filename}...`, 'info');
      const CHUNK = 256 * 1024;
      for (let off = 0; off < uint8.length; off += CHUNK) {
        const chunk = uint8.subarray(off, Math.min(uint8.length, off + CHUNK));
        await invoke('desktop_write_chunk', {
          path: savePath,
          base64Chunk: u8ToBase64(chunk),
          append: off > 0
        });
        await new Promise(r => setTimeout(r, 0));
      }
      showToast(`Saved: ${savePath}`, 'success');
    } catch (err) {
      showToast(`Save failed: ${err && err.message ? err.message : err}`, 'danger');
    }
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
        await onFileLoaded(item.name, item.mime, buf.subarray(0, offset), Boolean(item.recovered));
        count++;
      } catch (e) {
        bridge.releaseIncomingFile(item.id);
      }
    }
    return count;
  }

  async function triggerFileDownload(uint8, filename, mimeType, mode = 'download') {
    if (isTauriDesktop()) {
      await saveViaTauriDesktop(uint8, filename);
      return;
    }
    if (global.AndroidBridge && typeof global.AndroidBridge.beginTransfer === 'function') {
      showToast(mode === 'share' ? `Preparing ${filename} to share...` : `Saving ${filename}...`, 'info');
      const res = await chunkedBridgeTransfer(uint8, filename, mimeType, mode);
      if (res.ok) showToast(mode === 'share' ? `Opened share sheet for ${filename}` : `Saved ${filename} to Downloads`, 'success');
      else showToast(`Transfer failed: ${res.error || res.result || 'unknown error'}`, 'danger');
      return;
    }
    if (mode === 'share' && navigator.share) {
      const file = new File([uint8], filename, { type: mimeType || 'application/octet-stream' });
      if (!navigator.canShare || navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        return;
      }
    }
    const url = URL.createObjectURL(new Blob([uint8], { type: mimeType }));
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast(`Downloaded ${filename}`, 'success');
  }

  if (isTauriDesktop()) {
    document.addEventListener('DOMContentLoaded', () => {
      const shareBtn = document.getElementById('btnShareClean');
      if (shareBtn) shareBtn.classList.add('hidden');
    });
  }

  global.PrismBridge = { isTauriDesktop, chunkedBridgeTransfer, pullIncomingShares, triggerFileDownload };
})(window);
