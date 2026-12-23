(function () {
  'use strict';

  const { textDecoder, textEncoder, formatBytes, escapeHtml, sha256Hex, readAscii, toHexDump, showToast } = window.PrismUtils;
  const { extractJpegOrientation, parseJpeg, rebuildJpeg } = window.PrismJpeg;
  const { parsePdf, rebuildPdf } = window.PrismPdf;
  const { detectOfficeFormat, parseOffice, rebuildOffice } = window.PrismOffice;
  const { parsePng, rebuildPng, parseMp3, rebuildMp3, parseSvg, rebuildSvg, parseWebp, rebuildWebp, parseUniversal, rebuildUniversal } = window.PrismMedia;
  const { buildSampleJpegWithGps, buildSamplePng, buildSamplePdf, buildSampleMp3 } = window.PrismSamples;
  const { pullIncomingShares, triggerFileDownload } = window.PrismBridge;

  const state = { files: [], activeId: null, activeTab: 'editor', searchQuery: '', categoryFilter: 'All', theme: 'dark', glassDepth: 'vivid' };
  const getActiveFile = () => state.files.find(f => f.id === state.activeId) || null;
  const makeCleanFilename = (name) => {
    const dot = name.lastIndexOf('.');
    return dot <= 0 ? name + '_clean' : name.slice(0, dot) + '_clean' + name.slice(dot);
  };

  function detectFormat(bytes, fileName, mimeType) {
    const lower = (fileName || '').toLowerCase();
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'JPEG';
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'PNG';
    if (bytes.length >= 4 && readAscii(bytes, 0, 4) === '%PDF') return 'PDF';
    if (bytes.length >= 12 && readAscii(bytes, 0, 4) === 'RIFF' && readAscii(bytes, 8, 4) === 'WEBP') return 'WEBP';
    if ((bytes.length >= 3 && readAscii(bytes, 0, 3) === 'ID3') || lower.endsWith('.mp3') || mimeType === 'audio/mpeg') return 'MP3';
    if (lower.endsWith('.svg') || textDecoder.decode(bytes.slice(0, 512)).includes('<svg')) return 'SVG';
    return detectOfficeFormat(bytes, fileName, mimeType) || 'BINARY';
  }

  async function parseFileBinary(bytes, fileName, mimeType) {
    const format = detectFormat(bytes, fileName, mimeType);
    let parsed;
    if (format === 'JPEG') parsed = parseJpeg(bytes);
    else if (format === 'PNG') parsed = parsePng(bytes);
    else if (format === 'PDF') parsed = await parsePdf(bytes);
    else if (format === 'MP3') parsed = parseMp3(bytes);
    else if (format === 'SVG') parsed = parseSvg(bytes);
    else if (format === 'WEBP') parsed = parseWebp(bytes);
    else if (format === 'DOCX' || format === 'PPTX' || format === 'XLSX') parsed = await parseOffice(bytes, format);
    else parsed = parseUniversal(bytes, fileName, mimeType);
    return { format, ...parsed };
  }

  async function buildProcessedBinary(item) {
    if (item.format === 'JPEG') {
      const chk = document.getElementById('chkKeepOrientation');
      return rebuildJpeg(item.origBytes, item.tags, (chk && chk.checked && item.origOrientation > 1) ? item.origOrientation : 0);
    }
    if (item.format === 'PNG') return rebuildPng(item.origBytes, item.tags);
    if (item.format === 'PDF') return rebuildPdf(item.origBytes, item.tags);
    if (item.format === 'MP3') return rebuildMp3(item.origBytes, item.tags);
    if (item.format === 'SVG') return rebuildSvg(item.origBytes, item.tags);
    if (item.format === 'WEBP') return rebuildWebp(item.origBytes, item.tags);
    if (item.format === 'DOCX' || item.format === 'PPTX' || item.format === 'XLSX') return await rebuildOffice(item.origBytes, item.tags);
    return rebuildUniversal(item.origBytes, item.tags);
  }

  async function addFileRecord(name, mimeType, uint8Bytes) {
    const parsed = await parseFileBinary(uint8Bytes, name, mimeType);
    const id = 'f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const origSha = await sha256Hex(uint8Bytes);
    const previewUrl = ['JPEG', 'PNG', 'WEBP', 'SVG'].includes(parsed.format)
      ? URL.createObjectURL(new Blob([uint8Bytes], { type: mimeType || 'image/jpeg' })) : null;
    state.files.push({
      id, name, mimeType: mimeType || 'application/octet-stream', format: parsed.format,
      origOrientation: extractJpegOrientation(parsed.tags), origBytes: uint8Bytes,
      origTags: JSON.parse(JSON.stringify(parsed.tags)), tags: JSON.parse(JSON.stringify(parsed.tags)),
      segments: parsed.segments, origSha, newSha: origSha, processedBytes: uint8Bytes,
      dirty: false, exportName: makeCleanFilename(name), previewUrl
    });
    state.activeId = id; state.categoryFilter = 'All';
    renderAll();
  }

  async function recomputeProcessed(item) {
    item.processedBytes = await buildProcessedBinary(item);
    item.dirty = true;
    item.newSha = await sha256Hex(item.processedBytes);
    item.segments = (await parseFileBinary(item.processedBytes, item.name, item.mimeType)).segments;
  }

  function isRealGpsTag(t) {
    return (t.isGps || /gps|location/i.test(t.key)) && t.sensitive && !t.isZeroedGps && !/empty\/zeroed|unset/i.test(t.value + ' ' + t.source);
  }

  function computePrivacyRisk(item) {
    const hasRealGps = item.tags.some(isRealGpsTag);
    const hasUnsetGps = item.tags.some(t => t.isGps && !isRealGpsTag(t));
    const hasUnsetExif = item.tags.some(t => t.isUnset);
    const sensitiveCount = item.tags.filter(t => t.sensitive).length;
    const hint = (item.format === 'JPEG' && (hasUnsetGps || hasUnsetExif))
      ? 'Zeroed/placeholder EXIF detected (e.g. 0.000000° GPS, "--", or 0s). Gallery Share or Photo Picker may strip original tags — use Choose Files → File Manager → DCIM/Camera for the untouched file.'
      : '';

    if (item.tags.length === 0) return { level: 'Clean', pct: 4, colorClass: 'bg-emerald-500/20 text-emerald-300', barClass: 'from-emerald-400 to-teal-300', text: 'Zero embedded metadata detected. Safe to share.', hint: '' };
    if (hasRealGps) return { level: 'High', pct: 90, colorClass: 'bg-rose-500/25 text-rose-300', barClass: 'from-amber-400 to-rose-500', text: 'Exposes real GPS coordinates plus identifying tags.', hint };
    if (sensitiveCount >= 4) return { level: 'High', pct: 74, colorClass: 'bg-rose-500/25 text-rose-300', barClass: 'from-amber-400 to-rose-500', text: `Exposes ${sensitiveCount} sensitive tags (timestamps, software, thumbnail, or device note).${hasUnsetGps ? ' GPS is empty/zeroed.' : ''}`, hint };
    if (sensitiveCount >= 1) return { level: 'Moderate', pct: 50, colorClass: 'bg-amber-500/25 text-amber-300', barClass: 'from-sky-400 to-amber-400', text: `Contains ${sensitiveCount} identifying tag(s).${hasUnsetGps ? ' GPS is empty/zeroed.' : ''}`, hint };
    return { level: 'Low', pct: 20, colorClass: 'bg-sky-500/25 text-sky-300', barClass: 'from-emerald-400 to-sky-400', text: `Only general or unset placeholder tags found; no real GPS or personal IDs.`, hint };
  }

  function renderQueue() {
    const qSec = document.getElementById('queueSection');
    document.getElementById('queueCount').textContent = String(state.files.length);
    if (state.files.length <= 1) { qSec.classList.add('hidden'); return; }
    qSec.classList.remove('hidden');
    document.getElementById('queueList').innerHTML = state.files.map(f => `
      <button type="button" data-select-file="${f.id}" class="queue-item liquid-pill rounded-2xl px-3.5 py-2 text-left shrink-0 flex items-center gap-2.5 ${f.id === state.activeId ? 'tab-active ring-1 ring-sky-300/60' : ''}">
        <span class="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-white/15">${escapeHtml(f.format)}</span>
        <span class="text-xs font-medium max-w-[140px] truncate">${escapeHtml(f.name)}</span>
        <span class="text-[10px] font-mono-code ${f.tags.length === 0 ? 'text-emerald-300' : 'text-sec'}">${f.tags.length} tags</span>
      </button>`).join('');
  }

  function renderLeftPanel(item) {
    if (!item) return;
    document.getElementById('fileFormatBadge').textContent = item.format;
    document.getElementById('activeFileName').textContent = item.name;
    document.getElementById('activeFileMetaLine').textContent = `${item.mimeType} • ${formatBytes(item.origBytes.length)}`;
    document.getElementById('fileDirtyBadge').classList.toggle('hidden', !item.dirty);

    const img = document.getElementById('previewImg'), fb = document.getElementById('previewFallback');
    if (item.previewUrl) { img.src = item.previewUrl; img.classList.remove('hidden'); fb.classList.add('hidden'); }
    else { img.classList.add('hidden'); fb.classList.remove('hidden'); document.getElementById('previewFallbackText').textContent = `${item.format} File • ${formatBytes(item.origBytes.length)}`; }

    const risk = computePrivacyRisk(item);
    const riskBadge = document.getElementById('riskBadge');
    riskBadge.textContent = risk.level;
    riskBadge.className = `text-xs font-semibold px-2.5 py-0.5 rounded-full ${risk.colorClass}`;
    const riskBar = document.getElementById('riskBar');
    riskBar.style.width = risk.pct + '%';
    riskBar.className = `h-full rounded-full transition-all duration-500 bg-gradient-to-r ${risk.barClass}`;
    document.getElementById('riskSummary').textContent = risk.text;

    const hintEl = document.getElementById('metaHintBanner');
    if (hintEl) {
      if (risk.hint) {
        hintEl.innerHTML = `<div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2"><span>${escapeHtml(risk.hint)}</span><button type="button" id="btnPickOrigFallback" class="liquid-pill rounded-full px-3 py-1 text-[11px] font-semibold text-sky-300 shrink-0">Pick Original File</button></div>`;
        const fbBtn = document.getElementById('btnPickOrigFallback');
        if (fbBtn) fbBtn.addEventListener('click', () => document.getElementById('fileInput').click());
      } else {
        hintEl.innerHTML = '';
      }
      hintEl.classList.toggle('hidden', !risk.hint);
    }

    const orientWrap = document.getElementById('keepOrientationWrap');
    if (orientWrap) orientWrap.classList.toggle('hidden', item.format !== 'JPEG');
    const hasGps = item.tags.some(t => t.isGps || /gps/i.test(t.key));
    const btnGps = document.getElementById('btnScrubGps');
    btnGps.disabled = !hasGps; btnGps.classList.toggle('opacity-45', !hasGps);

    const expInput = document.getElementById('exportFilenameInput');
    if (expInput.value !== item.exportName) expInput.value = item.exportName;
    document.getElementById('origSizeStat').textContent = formatBytes(item.origBytes.length);
    const diff = item.origBytes.length - item.processedBytes.length;
    document.getElementById('newSizeStat').textContent = formatBytes(item.processedBytes.length) + (diff > 0 ? ` (-${formatBytes(diff)})` : diff < 0 ? ` (+${formatBytes(-diff)})` : '');
  }

  function renderEditor(item) {
    if (!item) return;
    document.getElementById('tagCountBadge').textContent = String(item.tags.length);
    const cats = ['All', ...Array.from(new Set(item.tags.map(t => t.category)))];
    if (!cats.includes(state.categoryFilter)) state.categoryFilter = 'All';
    document.getElementById('categoryFilterRow').innerHTML = cats.map(c =>
      `<button type="button" data-cat="${escapeHtml(c)}" class="cat-pill rounded-full px-3 py-1 text-xs font-medium transition-all ${c === state.categoryFilter ? 'tab-active' : 'liquid-pill text-sec'}">${escapeHtml(c)}</button>`
    ).join('');

    const q = state.searchQuery.trim().toLowerCase();
    const filtered = item.tags.filter(t => (state.categoryFilter === 'All' || t.category === state.categoryFilter) && (!q || t.key.toLowerCase().includes(q) || t.value.toLowerCase().includes(q) || t.category.toLowerCase().includes(q)));
    const listEl = document.getElementById('metadataList'), emptyEl = document.getElementById('emptyMetadataState');
    if (!item.tags.length) { listEl.innerHTML = ''; emptyEl.classList.remove('hidden'); return; }
    emptyEl.classList.add('hidden');
    if (!filtered.length) { listEl.innerHTML = `<div class="py-10 text-center text-xs text-sec">No metadata tags match "${escapeHtml(state.searchQuery)}".</div>`; return; }

    listEl.innerHTML = filtered.map(t => {
      const badge = t.sensitive
        ? `<span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-400/30">Sensitive</span>`
        : `<span class="text-[10px] font-medium px-2 py-0.5 rounded-full bg-white/10 text-sec">${escapeHtml(t.category)}</span>`;
      return `
        <div class="rounded-2xl p-3 bg-white/5 border border-white/15 hover:border-white/30 transition-all flex flex-col sm:flex-row sm:items-center gap-2.5">
          <div class="sm:w-48 shrink-0">
            <div class="flex items-center gap-1.5 flex-wrap"><span class="text-xs font-semibold break-all">${escapeHtml(t.key)}</span>${badge}</div>
            <div class="text-[10px] text-mut mt-0.5 font-mono-code">${escapeHtml(t.source)}</div>
          </div>
          <div class="flex-1 flex items-center gap-2">
            <input type="text" data-tag-input="${escapeHtml(t.id)}" value="${escapeHtml(t.value)}" ${t.editable ? '' : 'readonly'} class="glass-input w-full rounded-xl px-3 py-2 text-xs font-mono-code ${t.editable ? '' : 'opacity-75 cursor-not-allowed'}" />
            <button type="button" data-delete-tag="${escapeHtml(t.id)}" title="Remove tag" class="liquid-pill rounded-xl p-2 text-rose-300 hover:bg-rose-500/20 shrink-0"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>
          </div>
        </div>`;
    }).join('');
  }

  function renderStructure(item) {
    if (!item) return;
    document.getElementById('segmentCountLabel').textContent = `${item.segments.length} blocks`;
    document.getElementById('segmentMap').innerHTML = item.segments.map(s =>
      `<div class="rounded-2xl px-3 py-2 border text-xs flex items-center gap-2 ${s.isMeta ? 'bg-amber-500/20 border-amber-300/40 text-amber-200' : 'bg-white/10 border-white/20 text-sec'}"><span class="font-semibold">${escapeHtml(s.name)}</span><span class="text-[10px] font-mono-code opacity-80">${formatBytes(s.size)}</span></div>`
    ).join('');
    document.getElementById('origSha256').textContent = item.origSha;
    document.getElementById('newSha256').textContent = item.newSha;
    document.getElementById('hexDumpBox').textContent = toHexDump(item.processedBytes, 256);
  }

  function renderAll() {
    const item = getActiveFile();
    renderQueue(); renderLeftPanel(item); renderEditor(item); renderStructure(item);
    const isEd = state.activeTab === 'editor';
    document.getElementById('viewEditor').classList.toggle('hidden', !isEd);
    document.getElementById('viewStructure').classList.toggle('hidden', isEd);
    document.getElementById('editorToolbar').classList.toggle('hidden', !isEd);
    document.getElementById('tabEditor').classList.toggle('tab-active', isEd);
    document.getElementById('tabEditor').classList.toggle('text-sec', !isEd);
    document.getElementById('tabStructure').classList.toggle('tab-active', !isEd);
    document.getElementById('tabStructure').classList.toggle('text-sec', isEd);
    if (window.lucide) lucide.createIcons();
  }

  // Events
  document.getElementById('btnThemeToggle').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    document.body.classList.toggle('theme-light', state.theme === 'light');
    document.getElementById('themeLabel').textContent = state.theme === 'light' ? 'Daylight' : 'Aurora';
    document.getElementById('themeIcon').setAttribute('data-lucide', state.theme === 'light' ? 'moon' : 'sun');
    try { localStorage.setItem('prismmeta_theme', state.theme); } catch (e) {}
    if (window.lucide) lucide.createIcons();
  });
  document.getElementById('btnGlassDepth').addEventListener('click', () => {
    state.glassDepth = state.glassDepth === 'vivid' ? 'subtle' : 'vivid';
    document.body.classList.toggle('glass-subtle', state.glassDepth === 'subtle');
    document.getElementById('glassDepthLabel').textContent = state.glassDepth === 'vivid' ? 'Vivid Glass' : 'Subtle Glass';
  });
  document.getElementById('tabEditor').addEventListener('click', () => { state.activeTab = 'editor'; renderAll(); });
  document.getElementById('tabStructure').addEventListener('click', () => { state.activeTab = 'structure'; renderAll(); });

  const fileInput = document.getElementById('fileInput'), dropZone = document.getElementById('dropZone');
  document.getElementById('btnPickFile').addEventListener('click', () => fileInput.click());
  async function handleFileList(list) {
    if (!list || !list.length) return;
    for (const f of Array.from(list)) await addFileRecord(f.name, f.type || 'application/octet-stream', new Uint8Array(await f.arrayBuffer()));
    showToast(`Loaded ${list.length} file${list.length > 1 ? 's' : ''}`, 'success');
  }
  fileInput.addEventListener('change', (e) => { handleFileList(e.target.files); fileInput.value = ''; });
  ['dragenter', 'dragover'].forEach(ev => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add('dropzone-active'); }));
  ['dragleave', 'drop'].forEach(ev => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.remove('dropzone-active'); }));
  dropZone.addEventListener('drop', (e) => handleFileList(e.dataTransfer.files));

  document.querySelectorAll('.sample-btn').forEach(btn => btn.addEventListener('click', async () => {
    const t = btn.getAttribute('data-sample');
    if (t === 'jpeg') await addFileRecord('tokyo_night_photo.jpg', 'image/jpeg', buildSampleJpegWithGps());
    else if (t === 'png') await addFileRecord('design_mockup.png', 'image/png', buildSamplePng());
    else if (t === 'pdf') await addFileRecord('confidential_brief.pdf', 'application/pdf', buildSamplePdf());
    else if (t === 'mp3') await addFileRecord('demo_track.mp3', 'audio/mpeg', buildSampleMp3());
    showToast(`Loaded sample ${t.toUpperCase()}`, 'info');
  }));

  document.getElementById('queueList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-select-file]');
    if (btn) { state.activeId = btn.getAttribute('data-select-file'); renderAll(); }
  });
  document.getElementById('btnBatchScrub').addEventListener('click', async () => {
    for (const f of state.files) { f.tags = []; await recomputeProcessed(f); }
    renderAll(); showToast(`Scrubbed metadata from ${state.files.length} files`, 'success');
  });
  document.getElementById('btnClearQueue').addEventListener('click', async () => {
    state.files.forEach(f => { if (f.previewUrl) URL.revokeObjectURL(f.previewUrl); });
    state.files = [];
    await addFileRecord('tokyo_night_photo.jpg', 'image/jpeg', buildSampleJpegWithGps());
    showToast('Queue cleared', 'info');
  });

  document.getElementById('btnScrubAll').addEventListener('click', async () => {
    const item = getActiveFile(); if (!item) return;
    item.tags = []; await recomputeProcessed(item); renderAll();
    showToast('All embedded metadata removed', 'success');
  });
  document.getElementById('btnScrubGps').addEventListener('click', async () => {
    const item = getActiveFile(); if (!item) return;
    const before = item.tags.length;
    item.tags = item.tags.filter(t => !t.isGps && !/gps/i.test(t.key));
    if (item.tags.length < before) { await recomputeProcessed(item); renderAll(); showToast('GPS tags stripped', 'success'); }
  });
  document.getElementById('btnResetFile').addEventListener('click', async () => {
    const item = getActiveFile(); if (!item) return;
    item.tags = JSON.parse(JSON.stringify(item.origTags));
    item.processedBytes = item.origBytes; item.newSha = item.origSha; item.dirty = false;
    item.segments = (await parseFileBinary(item.origBytes, item.name, item.mimeType)).segments;
    renderAll(); showToast('Reverted to original', 'info');
  });

  document.getElementById('searchTagInput').addEventListener('input', (e) => { state.searchQuery = e.target.value; renderEditor(getActiveFile()); if (window.lucide) lucide.createIcons(); });
  document.getElementById('categoryFilterRow').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cat]');
    if (btn) { state.categoryFilter = btn.getAttribute('data-cat'); renderEditor(getActiveFile()); if (window.lucide) lucide.createIcons(); }
  });

  let editTimer = null;
  const listEl = document.getElementById('metadataList');
  listEl.addEventListener('input', (e) => {
    const input = e.target.closest('[data-tag-input]');
    const item = getActiveFile(); if (!input || !item) return;
    const tag = item.tags.find(t => t.id === input.getAttribute('data-tag-input')); if (!tag) return;
    tag.value = input.value;
    clearTimeout(editTimer);
    editTimer = setTimeout(async () => { await recomputeProcessed(item); renderLeftPanel(item); renderStructure(item); }, 250);
  });
  listEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-delete-tag]');
    const item = getActiveFile(); if (!btn || !item) return;
    item.tags = item.tags.filter(t => t.id !== btn.getAttribute('data-delete-tag'));
    await recomputeProcessed(item); renderAll(); showToast('Removed tag', 'info');
  });

  const addPanel = document.getElementById('addTagPanel');
  document.getElementById('btnAddFieldToggle').addEventListener('click', () => { addPanel.classList.toggle('hidden'); if (!addPanel.classList.contains('hidden')) document.getElementById('newTagKey').focus(); });
  document.getElementById('btnCloseAddTag').addEventListener('click', () => addPanel.classList.add('hidden'));
  document.getElementById('btnConfirmAddTag').addEventListener('click', async () => {
    const item = getActiveFile(); if (!item) return;
    const key = document.getElementById('newTagKey').value.trim(), value = document.getElementById('newTagValue').value.trim();
    if (!key || !value) { showToast('Enter tag name and value', 'danger'); return; }
    item.tags.unshift({ id: 'custom_' + Date.now(), key, value, category: 'General', sensitive: /author|artist|gps|serial|software/i.test(key), editable: true, source: 'Custom' });
    document.getElementById('newTagKey').value = ''; document.getElementById('newTagValue').value = '';
    addPanel.classList.add('hidden'); await recomputeProcessed(item); renderAll(); showToast(`Added "${key}"`, 'success');
  });

  document.getElementById('exportFilenameInput').addEventListener('input', (e) => { const item = getActiveFile(); if (item) item.exportName = e.target.value; });
  document.getElementById('btnDownloadClean').addEventListener('click', async () => {
    const item = getActiveFile(); if (!item) return;
    await triggerFileDownload(item.processedBytes, (item.exportName || makeCleanFilename(item.name)).trim(), item.mimeType, 'download');
  });
  document.getElementById('btnShareClean').addEventListener('click', async () => {
    const item = getActiveFile(); if (!item) return;
    await triggerFileDownload(item.processedBytes, (item.exportName || makeCleanFilename(item.name)).trim(), item.mimeType, 'share');
  });
  document.getElementById('btnExportJson').addEventListener('click', async () => {
    const item = getActiveFile(); if (!item) return;
    const report = {
      fileName: item.name, format: item.format, mimeType: item.mimeType,
      originalBytes: item.origBytes.length, processedBytes: item.processedBytes.length,
      originalSha256: item.origSha, processedSha256: item.newSha,
      originalTags: item.origTags.map(t => ({ key: t.key, value: t.value, category: t.category, source: t.source })),
      currentTags: item.tags.map(t => ({ key: t.key, value: t.value, category: t.category, source: t.source }))
    };
    await triggerFileDownload(textEncoder.encode(JSON.stringify(report, null, 2)), item.name + '_metadata_audit.json', 'application/json', 'download');
  });

  document.getElementById('btnCopyHex').addEventListener('click', () => {
    const hex = document.getElementById('hexDumpBox').textContent;
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(hex).then(() => showToast('Header hex copied', 'success')).catch(() => {});
  });

  const chkOrient = document.getElementById('chkKeepOrientation');
  if (chkOrient) chkOrient.addEventListener('change', async () => {
    const item = getActiveFile();
    if (item && item.format === 'JPEG' && item.dirty) { await recomputeProcessed(item); renderLeftPanel(item); renderStructure(item); }
  });

  window.__prismPullPendingShares = async function () {
    let recoveredCount = 0;
    const loaded = await pullIncomingShares(async (name, mime, bytes, recovered) => {
      if (recovered) recoveredCount++;
      if (state.files.length === 1 && state.files[0].name === 'tokyo_night_photo.jpg' && !state.files[0].dirty) {
        if (state.files[0].previewUrl) URL.revokeObjectURL(state.files[0].previewUrl);
        state.files = [];
      }
      await addFileRecord(name, mime, bytes);
    });
    if (loaded > 0) {
      const note = recoveredCount > 0 ? ' (original EXIF recovered)' : '';
      showToast(`Loaded ${loaded} shared file${loaded > 1 ? 's' : ''}${note}`, 'success');
    }
  };

  try {
    if (localStorage.getItem('prismmeta_theme') === 'light') {
      state.theme = 'light'; document.body.classList.add('theme-light');
      document.getElementById('themeLabel').textContent = 'Daylight';
      document.getElementById('themeIcon').setAttribute('data-lucide', 'moon');
    }
  } catch (e) {}

  (async () => {
    await addFileRecord('tokyo_night_photo.jpg', 'image/jpeg', buildSampleJpegWithGps());
    await window.__prismPullPendingShares();
  })();
})();
