/* ScanLaporan — Aplikasi PWA Pemindai Dokumen PT Procon Water
 * 100% client-side: olah gambar via Canvas 2D + export PDF via jsPDF lokal.
 */
(() => {
  'use strict';

  const MAX_WORKING_EDGE = 1800; // Batas sisi terpanjang agar hemat RAM di HP
  const MAX_WARP_EDGE = 1600;    // Batas hasil crop perspektif agar cepat & tajam
  const STAGE_PAD = 24;          // Padding area canvas editor agar sudut mudah digeser

  // Konfigurasi IndexedDB lokal (100% di perangkat, tanpa backend/cloud)
  const DB_NAME = 'ScanLaporanDB';
  const DB_VERSION = 1;
  const STORE_PAGES = 'pages';
  const STORE_META = 'meta';
  const META_SESSION_KEY = 'session';

  const FILTER_LABELS = {
    auto: 'Scan Otomatis',
    original: 'Asli',
    grayscale: 'Grayscale',
    bw: 'Hitam-Putih',
    highcontrast: 'Kontras Tinggi'
  };

  // State utama aplikasi
  const state = {
    pages: [],
    deferredInstallPrompt: null,
    db: null,
    dbUnavailable: false,
    dbErrorNotified: false,
    editor: {
      pageId: null,
      rotation: 0,
      corners: defaultCorners(),
      filter: 'auto',
      brightness: 0,
      contrast: 0,
      rotatedCanvas: null,
      filteredPreviewCanvas: null,
      drawRect: { x: 0, y: 0, w: 0, h: 0 },
      draggingIdx: -1
    }
  };

  // Referensi elemen DOM
  const els = {
    btnInstall: document.getElementById('btnInstall'),
    statusBanner: document.getElementById('statusBanner'),
    btnCamera: document.getElementById('btnCamera'),
    btnGallery: document.getElementById('btnGallery'),
    inputCamera: document.getElementById('inputCamera'),
    inputGallery: document.getElementById('inputGallery'),
    pageCountBadge: document.getElementById('pageCountBadge'),
    btnClearAll: document.getElementById('btnClearAll'),
    emptyState: document.getElementById('emptyState'),
    pagesList: document.getElementById('pagesList'),
    pdfFilename: document.getElementById('pdfFilename'),
    btnExportPdf: document.getElementById('btnExportPdf'),
    btnExportLabel: document.getElementById('btnExportLabel'),
    editorModal: document.getElementById('editorModal'),
    editorTitle: document.getElementById('editorTitle'),
    editorStage: document.getElementById('editorStage'),
    editorCanvas: document.getElementById('editorCanvas'),
    btnEditorCancel: document.getElementById('btnEditorCancel'),
    btnEditorApply: document.getElementById('btnEditorApply'),
    btnRotate: document.getElementById('btnRotate'),
    btnResetCrop: document.getElementById('btnResetCrop'),
    btnResetAll: document.getElementById('btnResetAll'),
    filterChips: Array.from(document.querySelectorAll('.filter-chip')),
    rangeBrightness: document.getElementById('rangeBrightness'),
    rangeContrast: document.getElementById('rangeContrast'),
    valBrightness: document.getElementById('valBrightness'),
    valContrast: document.getElementById('valContrast'),
    loadingOverlay: document.getElementById('loadingOverlay'),
    loadingText: document.getElementById('loadingText')
  };

  let bannerTimer = null;
  let filenameSaveTimer = null;

  /* =========================================================================
   * Inisialisasi Aplikasi & PWA
   * ========================================================================= */
  async function init() {
    els.pdfFilename.value = getDefaultFilename();
    bindEvents();
    renderPagesList();
    registerServiceWorker();
    await restoreFromStorage();
  }

  function getDefaultFilename() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `Laporan-${y}-${m}-${d}`;
  }

  function defaultCorners() {
    return [
      { x: 0, y: 0 }, // Kiri-Atas (TL)
      { x: 1, y: 0 }, // Kanan-Atas (TR)
      { x: 1, y: 1 }, // Kanan-Bawah (BR)
      { x: 0, y: 1 }  // Kiri-Bawah (BL)
    ];
  }

  function cloneCorners(corners) {
    return corners.map((pt) => ({ x: pt.x, y: pt.y }));
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {
          // Abaikan diam-diam jika dijalankan di protokol file://
        });
      });
    }
  }

  function bindEvents() {
    // PWA install prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      els.btnInstall.hidden = false;
    });

    els.btnInstall.addEventListener('click', async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      els.btnInstall.hidden = true;
    });

    // Tombol kamera & galeri
    els.btnCamera.addEventListener('click', () => els.inputCamera.click());
    els.btnGallery.addEventListener('click', () => els.inputGallery.click());

    els.inputCamera.addEventListener('change', (e) => handleFilesSelected(e.target));
    els.inputGallery.addEventListener('change', (e) => handleFilesSelected(e.target));

    // Hapus semua halaman (beserta data di IndexedDB)
    els.btnClearAll.addEventListener('click', async () => {
      if (state.pages.length === 0) return;
      if (window.confirm(`Hapus semua ${state.pages.length} halaman yang ada?`)) {
        state.pages = [];
        els.pdfFilename.value = getDefaultFilename();
        renderPagesList();
        const cleared = await clearAllStorage();
        if (cleared) {
          showBanner('Semua halaman dan data tersimpan berhasil dihapus.', 'info');
        } else {
          showBanner('Semua halaman di sesi ini dihapus.', 'info');
        }
      }
    });

    // Simpan otomatis nama file saat diubah
    els.pdfFilename.addEventListener('input', () => {
      clearTimeout(filenameSaveTimer);
      filenameSaveTimer = setTimeout(() => {
        saveFilenameToStorage(els.pdfFilename.value);
      }, 250);
    });
    els.pdfFilename.addEventListener('change', () => {
      clearTimeout(filenameSaveTimer);
      saveFilenameToStorage(els.pdfFilename.value);
    });

    // Export PDF
    els.btnExportPdf.addEventListener('click', handleExportPdf);

    // Kontrol Modal Editor
    els.btnEditorCancel.addEventListener('click', closeEditor);
    els.btnEditorApply.addEventListener('click', applyEditorChanges);

    els.btnRotate.addEventListener('click', () => {
      const ed = state.editor;
      ed.rotation = (ed.rotation + 90) % 360;
      // Putar koordinat 4 sudut 90° searah jarum jam agar crop tetap selaras
      const rotated = ed.corners.map((p) => ({ x: 1 - p.y, y: p.x }));
      ed.corners = [rotated[3], rotated[0], rotated[1], rotated[2]];
      rebuildEditorRotatedPreview();
    });

    els.btnResetCrop.addEventListener('click', () => {
      state.editor.corners = defaultCorners();
      drawEditorStage();
    });

    els.btnResetAll.addEventListener('click', () => {
      const ed = state.editor;
      ed.rotation = 0;
      ed.corners = defaultCorners();
      ed.filter = 'auto';
      ed.brightness = 0;
      ed.contrast = 0;
      syncEditorControlsUI();
      rebuildEditorRotatedPreview();
    });

    els.filterChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        state.editor.filter = chip.dataset.filter;
        syncEditorControlsUI();
        rebuildEditorFilteredPreview();
      });
    });

    els.rangeBrightness.addEventListener('input', () => {
      state.editor.brightness = Number(els.rangeBrightness.value);
      els.valBrightness.textContent = formatSigned(state.editor.brightness);
      rebuildEditorFilteredPreview();
    });

    els.rangeContrast.addEventListener('input', () => {
      state.editor.contrast = Number(els.rangeContrast.value);
      els.valContrast.textContent = formatSigned(state.editor.contrast);
      rebuildEditorFilteredPreview();
    });

    // Interaksi geser 4 sudut crop (PointerEvent: sentuh & mouse)
    els.editorCanvas.addEventListener('pointerdown', onCropPointerDown);
    els.editorCanvas.addEventListener('pointermove', onCropPointerMove);
    els.editorCanvas.addEventListener('pointerup', onCropPointerUp);
    els.editorCanvas.addEventListener('pointercancel', onCropPointerUp);

    window.addEventListener('resize', () => {
      if (!els.editorModal.hidden) {
        drawEditorStage();
      }
    });
  }

  /* =========================================================================
   * Notifikasi & Loading Overlay
   * ========================================================================= */
  function showBanner(message, type = 'info', durationMs = 4500) {
    clearTimeout(bannerTimer);
    els.statusBanner.textContent = message;
    els.statusBanner.className = `status-banner ${type}`;
    els.statusBanner.hidden = false;
    if (durationMs > 0) {
      bannerTimer = setTimeout(() => {
        els.statusBanner.hidden = true;
      }, durationMs);
    }
  }

  function setLoading(visible, text = 'Memproses...') {
    els.loadingText.textContent = text;
    els.loadingOverlay.hidden = !visible;
  }

  function formatSigned(val) {
    return val > 0 ? `+${val}` : String(val);
  }

  /* =========================================================================
   * Muat Foto dari Kamera / Galeri
   * ========================================================================= */
  async function handleFilesSelected(inputEl) {
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    if (files.length === 0) return;

    const validFiles = [];
    const rejectedNames = [];

    for (const file of files) {
      const isImageMime = file.type && file.type.startsWith('image/');
      const isImageExt = /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name);
      if (isImageMime || isImageExt) {
        validFiles.push(file);
      } else {
        rejectedNames.push(file.name);
      }
    }

    if (validFiles.length === 0) {
      showBanner(
        'File yang dipilih bukan gambar. Silakan pilih foto berformat JPG, PNG, atau WebP.',
        'error',
        6000
      );
      return;
    }

    setLoading(true, `Memuat ${validFiles.length} foto...`);
    let addedCount = 0;
    const failedNames = [];

    try {
      for (let i = 0; i < validFiles.length; i++) {
        setLoading(true, `Memuat foto ${i + 1} dari ${validFiles.length}...`);
        try {
          const canvas = await loadFileToNormalizedCanvas(validFiles[i]);
          const page = createPageFromCanvas(canvas);
          state.pages.push(page);
          addedCount++;
        } catch {
          failedNames.push(validFiles[i].name);
        }
      }
    } finally {
      setLoading(false);
    }

    renderPagesList();
    if (addedCount > 0) {
      await saveAllPagesToStorage();
    }

    if (rejectedNames.length > 0 || failedNames.length > 0) {
      const issues = [...rejectedNames, ...failedNames].slice(0, 3).join(', ');
      showBanner(
        `${addedCount} foto ditambahkan. File tidak valid / gagal dibaca: ${issues}.`,
        addedCount > 0 ? 'info' : 'error',
        6500
      );
    } else if (addedCount > 0) {
      showBanner(
        `${addedCount} halaman ditambahkan dengan Scan Otomatis. Ketuk halaman jika ingin crop atau ubah filter.`,
        'success',
        3800
      );
    }
  }

  function loadFileToNormalizedCanvas(file) {
    return new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(objectUrl);
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (!w || !h) {
          reject(new Error('Dimensi gambar tidak valid'));
          return;
        }
        const scale = Math.min(1, MAX_WORKING_EDGE / Math.max(w, h));
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));

        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas);
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Gagal membaca gambar'));
      };
      img.src = objectUrl;
    });
  }

  function createPageFromCanvas(canvas) {
    const processedCanvas = document.createElement('canvas');
    processedCanvas.width = canvas.width;
    processedCanvas.height = canvas.height;
    const ctx = processedCanvas.getContext('2d');
    ctx.drawImage(canvas, 0, 0);
    applyImageAdjustments(processedCanvas, 'auto', 0, 0);

    return {
      id: `pg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      originalCanvas: canvas,
      rotation: 0,
      corners: defaultCorners(),
      filter: 'auto',
      brightness: 0,
      contrast: 0,
      processedDataUrl: processedCanvas.toDataURL('image/jpeg', 0.88),
      width: canvas.width,
      height: canvas.height
    };
  }

  /* =========================================================================
   * Render Daftar Halaman & Aksi Urutan / Hapus
   * ========================================================================= */
  function renderPagesList() {
    const count = state.pages.length;
    els.pageCountBadge.textContent = `${count} halaman`;
    els.btnClearAll.hidden = count === 0;
    els.emptyState.hidden = count > 0;
    els.pagesList.hidden = count === 0;
    els.btnExportPdf.disabled = count === 0;

    els.pagesList.innerHTML = '';

    state.pages.forEach((page, idx) => {
      const li = document.createElement('li');
      li.className = 'page-card';

      const thumbBtn = document.createElement('button');
      thumbBtn.type = 'button';
      thumbBtn.className = 'page-thumb-btn';
      thumbBtn.setAttribute('aria-label', `Edit Halaman ${idx + 1}`);
      thumbBtn.addEventListener('click', () => openEditor(page.id));

      const img = document.createElement('img');
      img.src = page.processedDataUrl;
      img.alt = `Pratinjau Halaman ${idx + 1}`;
      thumbBtn.appendChild(img);

      const pill = document.createElement('span');
      pill.className = 'page-num-pill';
      pill.textContent = `Hal. ${idx + 1}`;
      thumbBtn.appendChild(pill);

      const info = document.createElement('div');
      info.className = 'page-info';

      const metaTop = document.createElement('div');
      metaTop.className = 'page-meta-top';

      const titleLabel = document.createElement('span');
      titleLabel.className = 'page-title-label';
      titleLabel.textContent = `Halaman ${idx + 1}`;

      const filterTag = document.createElement('span');
      filterTag.className = 'page-filter-tag';
      const croppedNote = isFullCrop(page.corners) ? '' : ' • Di-crop';
      const rotNote = page.rotation ? ` • ${page.rotation}°` : '';
      filterTag.textContent = `${FILTER_LABELS[page.filter] || 'Asli'}${croppedNote}${rotNote}`;

      metaTop.appendChild(titleLabel);
      metaTop.appendChild(filterTag);

      const actions = document.createElement('div');
      actions.className = 'page-actions';

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'page-btn page-btn-edit';
      btnEdit.textContent = 'Edit';
      btnEdit.addEventListener('click', () => openEditor(page.id));

      const btnUp = document.createElement('button');
      btnUp.type = 'button';
      btnUp.className = 'page-btn';
      btnUp.title = 'Naikkan urutan';
      btnUp.setAttribute('aria-label', `Naikkan Halaman ${idx + 1}`);
      btnUp.textContent = '↑';
      btnUp.disabled = idx === 0;
      btnUp.addEventListener('click', () => movePage(idx, idx - 1));

      const btnDown = document.createElement('button');
      btnDown.type = 'button';
      btnDown.className = 'page-btn';
      btnDown.title = 'Turunkan urutan';
      btnDown.setAttribute('aria-label', `Turunkan Halaman ${idx + 1}`);
      btnDown.textContent = '↓';
      btnDown.disabled = idx === count - 1;
      btnDown.addEventListener('click', () => movePage(idx, idx + 1));

      const btnDelete = document.createElement('button');
      btnDelete.type = 'button';
      btnDelete.className = 'page-btn page-btn-delete';
      btnDelete.title = 'Hapus halaman';
      btnDelete.setAttribute('aria-label', `Hapus Halaman ${idx + 1}`);
      btnDelete.textContent = '✕';
      btnDelete.addEventListener('click', () => deletePage(page.id));

      actions.append(btnEdit, btnUp, btnDown, btnDelete);
      info.append(metaTop, actions);
      li.append(thumbBtn, info);
      els.pagesList.appendChild(li);
    });
  }

  function movePage(fromIdx, toIdx) {
    if (toIdx < 0 || toIdx >= state.pages.length) return;
    const [moved] = state.pages.splice(fromIdx, 1);
    state.pages.splice(toIdx, 0, moved);
    renderPagesList();
    saveAllPagesToStorage();
  }

  function deletePage(pageId) {
    state.pages = state.pages.filter((p) => p.id !== pageId);
    renderPagesList();
    deletePageAndSyncOrder(pageId);
  }

  /* =========================================================================
   * Editor Halaman (Crop 4 Sudut, Putar 90°, Filter, Kecerahan & Kontras)
   * ========================================================================= */
  function openEditor(pageId) {
    const idx = state.pages.findIndex((p) => p.id === pageId);
    if (idx === -1) return;
    const page = state.pages[idx];

    state.editor.pageId = page.id;
    state.editor.rotation = page.rotation;
    state.editor.corners = cloneCorners(page.corners);
    state.editor.filter = page.filter;
    state.editor.brightness = page.brightness;
    state.editor.contrast = page.contrast;
    state.editor.draggingIdx = -1;

    els.editorTitle.textContent = `Edit Halaman ${idx + 1}`;
    syncEditorControlsUI();
    els.editorModal.hidden = false;
    document.body.style.overflow = 'hidden';

    // Tunggu layout modal terhitung sebelum menggambar canvas
    requestAnimationFrame(() => {
      rebuildEditorRotatedPreview();
    });
  }

  function closeEditor() {
    els.editorModal.hidden = true;
    document.body.style.overflow = '';
    state.editor.pageId = null;
    state.editor.rotatedCanvas = null;
    state.editor.filteredPreviewCanvas = null;
  }

  function syncEditorControlsUI() {
    const ed = state.editor;
    els.filterChips.forEach((chip) => {
      chip.classList.toggle('active', chip.dataset.filter === ed.filter);
    });
    els.rangeBrightness.value = ed.brightness;
    els.valBrightness.textContent = formatSigned(ed.brightness);
    els.rangeContrast.value = ed.contrast;
    els.valContrast.textContent = formatSigned(ed.contrast);
  }

  function rebuildEditorRotatedPreview() {
    const page = state.pages.find((p) => p.id === state.editor.pageId);
    if (!page) return;
    // Gunakan versi pratinjau max 900px agar slider & filter terasa instan
    state.editor.rotatedCanvas = createRotatedCanvas(page.originalCanvas, state.editor.rotation, 900);
    rebuildEditorFilteredPreview();
  }

  function rebuildEditorFilteredPreview() {
    const ed = state.editor;
    if (!ed.rotatedCanvas) return;
    const clone = document.createElement('canvas');
    clone.width = ed.rotatedCanvas.width;
    clone.height = ed.rotatedCanvas.height;
    const ctx = clone.getContext('2d');
    ctx.drawImage(ed.rotatedCanvas, 0, 0);
    applyImageAdjustments(clone, ed.filter, ed.brightness, ed.contrast);
    ed.filteredPreviewCanvas = clone;
    drawEditorStage();
  }

  function drawEditorStage() {
    const ed = state.editor;
    const preview = ed.filteredPreviewCanvas;
    if (!preview) return;

    const stageRect = els.editorStage.getBoundingClientRect();
    const availW = Math.max(200, stageRect.width - 24);
    const availH = Math.max(200, stageRect.height - 38);

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const imgScale = Math.min(
      (availW - STAGE_PAD * 2) / preview.width,
      (availH - STAGE_PAD * 2) / preview.height
    );
    const drawW = Math.round(preview.width * imgScale);
    const drawH = Math.round(preview.height * imgScale);
    const cssW = drawW + STAGE_PAD * 2;
    const cssH = drawH + STAGE_PAD * 2;

    const canvas = els.editorCanvas;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);

    ed.drawRect = { x: STAGE_PAD, y: STAGE_PAD, w: drawW, h: drawH };

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    // 1. Gambar pratinjau
    ctx.drawImage(preview, STAGE_PAD, STAGE_PAD, drawW, drawH);

    // Koordinat 4 sudut di ruang CSS canvas
    const pts = ed.corners.map((c) => ({
      x: STAGE_PAD + c.x * drawW,
      y: STAGE_PAD + c.y * drawH
    }));

    // 2. Gelapkan area di luar poligon crop (even-odd fill)
    ctx.save();
    ctx.beginPath();
    ctx.rect(STAGE_PAD, STAGE_PAD, drawW, drawH);
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(4, 22, 28, 0.52)';
    ctx.fill('evenodd');
    ctx.restore();

    // 3. Garis tepi area crop
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.closePath();
    ctx.strokeStyle = '#22D3EE';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.restore();

    // 4. Titik handle 4 sudut (besar & jelas untuk jempol)
    pts.forEach((pt, idx) => {
      const active = idx === ed.draggingIdx;
      ctx.save();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, active ? 15 : 12, 0, Math.PI * 2);
      ctx.fillStyle = active ? '#67E8F9' : '#FFFFFF';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#0B3B49';
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#06B6D4';
      ctx.fill();
      ctx.restore();
    });
  }

  function getPointerCanvasPos(e) {
    const rect = els.editorCanvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top
    };
  }

  function onCropPointerDown(e) {
    const ed = state.editor;
    const pos = getPointerCanvasPos(e);
    const { x, y, w, h } = ed.drawRect;

    let closestIdx = -1;
    let closestDist = 38; // Radius tangkap nyaman untuk jari

    ed.corners.forEach((c, idx) => {
      const cx = x + c.x * w;
      const cy = y + c.y * h;
      const d = Math.hypot(pos.x - cx, pos.y - cy);
      if (d < closestDist) {
        closestDist = d;
        closestIdx = idx;
      }
    });

    if (closestIdx !== -1) {
      ed.draggingIdx = closestIdx;
      els.editorCanvas.setPointerCapture(e.pointerId);
      drawEditorStage();
    }
  }

  function onCropPointerMove(e) {
    const ed = state.editor;
    if (ed.draggingIdx === -1) return;

    const pos = getPointerCanvasPos(e);
    const { x, y, w, h } = ed.drawRect;
    if (w <= 0 || h <= 0) return;

    const nx = clamp((pos.x - x) / w, 0, 1);
    const ny = clamp((pos.y - y) / h, 0, 1);

    const candidate = cloneCorners(ed.corners);
    candidate[ed.draggingIdx] = { x: nx, y: ny };

    // Pastikan poligon tetap cembung agar hasil warp perspektif tidak terlipat
    if (isConvexQuad(candidate)) {
      ed.corners = candidate;
      drawEditorStage();
    }
  }

  function onCropPointerUp(e) {
    if (state.editor.draggingIdx !== -1) {
      state.editor.draggingIdx = -1;
      try {
        els.editorCanvas.releasePointerCapture(e.pointerId);
      } catch {
        // Abaikan jika pointer capture sudah dilepas
      }
      drawEditorStage();
    }
  }

  function applyEditorChanges() {
    const ed = state.editor;
    const page = state.pages.find((p) => p.id === ed.pageId);
    if (!page) return;

    setLoading(true, 'Menerapkan perubahan...');
    // Beri jeda 1 frame agar overlay loading sempat muncul sebelum komputasi piksel
    setTimeout(() => {
      try {
        const rotatedFull = createRotatedCanvas(page.originalCanvas, ed.rotation, MAX_WORKING_EDGE);
        let resultCanvas;

        if (isFullCrop(ed.corners)) {
          resultCanvas = rotatedFull;
        } else {
          resultCanvas = warpPerspectiveQuad(rotatedFull, ed.corners);
        }

        applyImageAdjustments(resultCanvas, ed.filter, ed.brightness, ed.contrast);

        page.rotation = ed.rotation;
        page.corners = cloneCorners(ed.corners);
        page.filter = ed.filter;
        page.brightness = ed.brightness;
        page.contrast = ed.contrast;
        page.processedDataUrl = resultCanvas.toDataURL('image/jpeg', 0.88);
        page.width = resultCanvas.width;
        page.height = resultCanvas.height;

        closeEditor();
        renderPagesList();
        const pageIndex = state.pages.findIndex((p) => p.id === page.id);
        if (pageIndex !== -1) {
          savePageToStorage(page, pageIndex);
        }
        showBanner('Perubahan halaman berhasil diterapkan.', 'success', 2800);
      } catch {
        showBanner('Gagal menerapkan edit pada halaman ini. Silakan coba lagi.', 'error', 5000);
      } finally {
        setLoading(false);
      }
    }, 30);
  }

  /* =========================================================================
   * Olah Gambar Canvas 2D: Rotasi, Homografi Perspektif 4 Sudut, & Filter
   * ========================================================================= */
  function createRotatedCanvas(srcCanvas, rotationDeg, maxEdge) {
    const rot = ((rotationDeg % 360) + 360) % 360;
    const swap = rot === 90 || rot === 270;
    const rawW = swap ? srcCanvas.height : srcCanvas.width;
    const rawH = swap ? srcCanvas.width : srcCanvas.height;
    const scale = maxEdge ? Math.min(1, maxEdge / Math.max(rawW, rawH)) : 1;

    const outW = Math.max(1, Math.round(rawW * scale));
    const outH = Math.max(1, Math.round(rawH * scale));

    const out = document.createElement('canvas');
    out.width = outW;
    out.height = outH;
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);

    ctx.translate(outW / 2, outH / 2);
    ctx.rotate((rot * Math.PI) / 180);
    const drawW = swap ? outH : outW;
    const drawH = swap ? outW : outH;
    ctx.drawImage(srcCanvas, -drawW / 2, -drawH / 2, drawW, drawH);
    return out;
  }

  function isFullCrop(corners) {
    const eps = 0.005;
    return (
      Math.abs(corners[0].x) < eps &&
      Math.abs(corners[0].y) < eps &&
      Math.abs(corners[1].x - 1) < eps &&
      Math.abs(corners[1].y) < eps &&
      Math.abs(corners[2].x - 1) < eps &&
      Math.abs(corners[2].y - 1) < eps &&
      Math.abs(corners[3].x) < eps &&
      Math.abs(corners[3].y - 1) < eps
    );
  }

  function isConvexQuad(pts) {
    // Cek hasil kali silang keempat sudut harus searah (positif) & luas cukup besar
    let area2 = 0;
    for (let i = 0; i < 4; i++) {
      const p0 = pts[i];
      const p1 = pts[(i + 1) % 4];
      const p2 = pts[(i + 2) % 4];
      const cross = (p1.x - p0.x) * (p2.y - p1.y) - (p1.y - p0.y) * (p2.x - p1.x);
      if (cross <= 0.002) return false;
      area2 += p0.x * p1.y - p1.x * p0.y;
    }
    return Math.abs(area2) * 0.5 > 0.02;
  }

  /**
   * Transformasi perspektif (homografi 3x3) dari 4 sudut crop ke persegi panjang rapi.
   * Menggunakan inverse mapping + interpolasi bilinear di Canvas 2D tanpa OpenCV.
   */
  function warpPerspectiveQuad(srcCanvas, normCorners) {
    const sw = srcCanvas.width;
    const sh = srcCanvas.height;
    const srcPts = normCorners.map((c) => ({ x: c.x * (sw - 1), y: c.y * (sh - 1) }));

    const topW = Math.hypot(srcPts[1].x - srcPts[0].x, srcPts[1].y - srcPts[0].y);
    const botW = Math.hypot(srcPts[2].x - srcPts[3].x, srcPts[2].y - srcPts[3].y);
    const leftH = Math.hypot(srcPts[3].x - srcPts[0].x, srcPts[3].y - srcPts[0].y);
    const rightH = Math.hypot(srcPts[2].x - srcPts[1].x, srcPts[2].y - srcPts[1].y);

    let outW = Math.max(40, Math.round(Math.max(topW, botW)));
    let outH = Math.max(40, Math.round(Math.max(leftH, rightH)));

    const scale = Math.min(1, MAX_WARP_EDGE / Math.max(outW, outH));
    outW = Math.max(40, Math.round(outW * scale));
    outH = Math.max(40, Math.round(outH * scale));

    const dstPts = [
      { x: 0, y: 0 },
      { x: outW - 1, y: 0 },
      { x: outW - 1, y: outH - 1 },
      { x: 0, y: outH - 1 }
    ];

    // Matriks homografi H memetakan koordinat tujuan (u, v) -> sumber (x, y)
    const H = computeHomography(dstPts, srcPts);
    const srcCtx = srcCanvas.getContext('2d');
    const srcData = srcCtx.getImageData(0, 0, sw, sh).data;

    const outCanvas = document.createElement('canvas');
    outCanvas.width = outW;
    outCanvas.height = outH;
    const outCtx = outCanvas.getContext('2d');
    const outImg = outCtx.createImageData(outW, outH);
    const dstData = outImg.data;

    const h0 = H[0], h1 = H[1], h2 = H[2];
    const h3 = H[3], h4 = H[4], h5 = H[5];
    const h6 = H[6], h7 = H[7];

    for (let v = 0; v < outH; v++) {
      const rowOff = v * outW * 4;
      const numXBase = h1 * v + h2;
      const numYBase = h4 * v + h5;
      const denBase = h7 * v + 1;

      for (let u = 0; u < outW; u++) {
        const denom = h6 * u + denBase;
        const sx = (h0 * u + numXBase) / denom;
        const sy = (h3 * u + numYBase) / denom;

        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const dx = sx - x0;
        const dy = sy - y0;

        const cx0 = x0 < 0 ? 0 : x0 >= sw ? sw - 1 : x0;
        const cy0 = y0 < 0 ? 0 : y0 >= sh ? sh - 1 : y0;
        const cx1 = cx0 + 1 < sw ? cx0 + 1 : sw - 1;
        const cy1 = cy0 + 1 < sh ? cy0 + 1 : sh - 1;

        const i00 = (cy0 * sw + cx0) * 4;
        const i10 = (cy0 * sw + cx1) * 4;
        const i01 = (cy1 * sw + cx0) * 4;
        const i11 = (cy1 * sw + cx1) * 4;

        const w00 = (1 - dx) * (1 - dy);
        const w10 = dx * (1 - dy);
        const w01 = (1 - dx) * dy;
        const w11 = dx * dy;

        const outIdx = rowOff + u * 4;
        dstData[outIdx] = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
        dstData[outIdx + 1] = srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
        dstData[outIdx + 2] = srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
        dstData[outIdx + 3] = 255;
      }
    }

    outCtx.putImageData(outImg, 0, 0);
    return outCanvas;
  }

  /**
   * Menyelesaikan sistem linear 8x8 (eliminasi Gauss) untuk matriks homografi 3x3.
   */
  function computeHomography(fromPts, toPts) {
    const A = [];
    const b = [];
    for (let i = 0; i < 4; i++) {
      const u = fromPts[i].x;
      const v = fromPts[i].y;
      const x = toPts[i].x;
      const y = toPts[i].y;
      A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
      b.push(x);
      A.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
      b.push(y);
    }

    const n = 8;
    for (let col = 0; col < n; col++) {
      let pivot = col;
      for (let row = col + 1; row < n; row++) {
        if (Math.abs(A[row][col]) > Math.abs(A[pivot][col])) {
          pivot = row;
        }
      }
      [A[col], A[pivot]] = [A[pivot], A[col]];
      [b[col], b[pivot]] = [b[pivot], b[col]];

      const div = A[col][col] || 1e-12;
      for (let j = col; j < n; j++) A[col][j] /= div;
      b[col] /= div;

      for (let row = 0; row < n; row++) {
        if (row === col) continue;
        const factor = A[row][col];
        for (let j = col; j < n; j++) {
          A[row][j] -= factor * A[col][j];
        }
        b[row] -= factor * b[col];
      }
    }
    return b; // [h0..h7], dengan h8 = 1
  }

  /**
   * Terapkan filter warna (Scan Otomatis / Asli / Grayscale / Hitam-Putih / Kontras Tinggi)
   * serta slider kecerahan & kontras langsung pada piksel canvas.
   */
  function applyImageAdjustments(canvas, filter, brightness, contrast) {
    if (filter === 'original' && brightness === 0 && contrast === 0) return;

    const ctx = canvas.getContext('2d');
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = imgData.data;

    // Faktor kontras & offset kecerahan
    const extraBrightOffset = filter === 'auto' ? 14 : 0;
    const brightOffset = brightness * 2.2 + extraBrightOffset;
    const extraContrast =
      filter === 'highcontrast' ? 38 : filter === 'bw' ? 28 : filter === 'auto' ? 24 : 0;
    const totalContrast = clamp(contrast + extraContrast, -90, 95);
    const cVal = totalContrast * 2.55;
    const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));

    // Untuk Hitam-Putih: hitung rata-rata luminansi sebagai ambang adaptif sederhana
    let bwThreshold = 152;
    if (filter === 'bw') {
      let sumLum = 0;
      const step = 16; // sampling cepat
      let samples = 0;
      for (let i = 0; i < d.length; i += 4 * step) {
        sumLum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        samples++;
      }
      const avgLum = samples ? sumLum / samples : 160;
      // Geser ambang sedikit di bawah rata-rata agar kertas jadi putih bersih & teks hitam tegas
      bwThreshold = clamp(avgLum - 12 - brightness * 1.4, 70, 215);
    }

    for (let i = 0; i < d.length; i += 4) {
      let r = cFactor * (d[i] + brightOffset - 128) + 128;
      let g = cFactor * (d[i + 1] + brightOffset - 128) + 128;
      let b = cFactor * (d[i + 2] + brightOffset - 128) + 128;

      if (filter === 'auto') {
        r = clamp(r, 0, 255);
        g = clamp(g, 0, 255);
        b = clamp(b, 0, 255);
        // Kurangi saturasi 20% agar tampilan seperti hasil scan namun warna tetap terbaca
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        d[i] = clamp(lum + (r - lum) * 0.8, 0, 255);
        d[i + 1] = clamp(lum + (g - lum) * 0.8, 0, 255);
        d[i + 2] = clamp(lum + (b - lum) * 0.8, 0, 255);
      } else if (filter === 'grayscale') {
        const gray = clamp(0.299 * r + 0.587 * g + 0.114 * b, 0, 255);
        d[i] = d[i + 1] = d[i + 2] = gray;
      } else if (filter === 'bw') {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        const val = gray >= bwThreshold ? 255 : 0;
        d[i] = d[i + 1] = d[i + 2] = val;
      } else {
        d[i] = clamp(r, 0, 255);
        d[i + 1] = clamp(g, 0, 255);
        d[i + 2] = clamp(b, 0, 255);
      }
    }

    ctx.putImageData(imgData, 0, 0);
  }

  function clamp(val, min, max) {
    return val < min ? min : val > max ? max : val;
  }

  /* =========================================================================
   * Penyimpanan Lokal IndexedDB (100% di HP/Browser, tanpa backend/cloud)
   * ========================================================================= */
  function openDatabase() {
    if (state.db) return Promise.resolve(state.db);
    if (state.dbUnavailable) return Promise.resolve(null);

    if (typeof window.indexedDB === 'undefined') {
      state.dbUnavailable = true;
      notifyStorageError('Browser ini tidak mendukung penyimpanan lokal (IndexedDB). Aplikasi tetap bisa dipakai, tetapi halaman tidak tersimpan otomatis saat ditutup.');
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      try {
        const req = window.indexedDB.open(DB_NAME, DB_VERSION);

        req.onupgradeneeded = (event) => {
          const db = event.target.result;
          if (!db.objectStoreNames.contains(STORE_PAGES)) {
            const pageStore = db.createObjectStore(STORE_PAGES, { keyPath: 'id' });
            pageStore.createIndex('order', 'order', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_META)) {
            db.createObjectStore(STORE_META, { keyPath: 'key' });
          }
        };

        req.onsuccess = () => {
          state.db = req.result;
          state.db.onversionchange = () => {
            state.db.close();
            state.db = null;
          };
          resolve(state.db);
        };

        req.onerror = () => {
          state.dbUnavailable = true;
          notifyStorageError('Gagal membuka penyimpanan lokal di perangkat. Aplikasi tetap bisa dipakai dalam sesi ini.');
          resolve(null);
        };

        req.onblocked = () => {
          notifyStorageError('Penyimpanan lokal sedang digunakan tab lain. Tutup tab lain jika data tidak tersimpan.');
          resolve(null);
        };
      } catch {
        state.dbUnavailable = true;
        notifyStorageError('Penyimpanan lokal tidak tersedia (mis. mode privat). Aplikasi tetap bisa dipakai dalam sesi ini.');
        resolve(null);
      }
    });
  }

  function notifyStorageError(message, force = false) {
    if (!force && state.dbErrorNotified) return;
    state.dbErrorNotified = true;
    showBanner(message, 'error', 6500);
  }

  function handleStorageWriteError(err) {
    const name = err && err.name ? err.name : '';
    if (name === 'QuotaExceededError') {
      notifyStorageError(
        'Penyimpanan HP penuh sehingga halaman tidak dapat disimpan otomatis. Anda tetap dapat mengunduh PDF pada sesi ini.',
        true
      );
    } else {
      notifyStorageError(
        'Gagal menyimpan perubahan ke penyimpanan lokal. Aplikasi tetap bisa dipakai dalam sesi ini.'
      );
    }
  }

  function canvasToBlob(canvas, quality = 0.88) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Gagal mengonversi gambar ke Blob'));
        },
        'image/jpeg',
        quality
      );
    });
  }

  function dataUrlToBlob(dataUrl) {
    const parts = dataUrl.split(',');
    const mimeMatch = parts[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const binStr = atob(parts[1]);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Gagal membaca Blob'));
      reader.readAsDataURL(blob);
    });
  }

  function blobToCanvas(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        resolve(canvas);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Gagal memuat gambar dari penyimpanan lokal'));
      };
      img.src = url;
    });
  }

  async function serializePageRecord(page, order) {
    const originalBlob = await canvasToBlob(page.originalCanvas, 0.9);
    const processedBlob = dataUrlToBlob(page.processedDataUrl);
    return {
      id: page.id,
      order,
      originalBlob,
      processedBlob,
      rotation: page.rotation,
      corners: cloneCorners(page.corners),
      filter: page.filter,
      brightness: page.brightness,
      contrast: page.contrast,
      width: page.width,
      height: page.height
    };
  }

  async function savePageToStorage(page, order) {
    const db = await openDatabase();
    if (!db) return;
    try {
      const record = await serializePageRecord(page, order);
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_PAGES], 'readwrite');
        tx.objectStore(STORE_PAGES).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaksi dibatalkan'));
      });
    } catch (err) {
      handleStorageWriteError(err);
    }
  }

  async function saveAllPagesToStorage() {
    const db = await openDatabase();
    if (!db) return;
    try {
      const records = await Promise.all(
        state.pages.map((page, idx) => serializePageRecord(page, idx))
      );
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_PAGES], 'readwrite');
        const store = tx.objectStore(STORE_PAGES);
        store.clear();
        records.forEach((rec) => store.put(rec));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaksi dibatalkan'));
      });
    } catch (err) {
      handleStorageWriteError(err);
    }
  }

  async function deletePageAndSyncOrder(pageId) {
    const db = await openDatabase();
    if (!db) return;
    try {
      const records = await Promise.all(
        state.pages.map((page, idx) => serializePageRecord(page, idx))
      );
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_PAGES], 'readwrite');
        const store = tx.objectStore(STORE_PAGES);
        store.delete(pageId);
        records.forEach((rec) => store.put(rec));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaksi dibatalkan'));
      });
    } catch (err) {
      handleStorageWriteError(err);
    }
  }

  async function saveFilenameToStorage(filename) {
    const db = await openDatabase();
    if (!db) return;
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_META], 'readwrite');
        tx.objectStore(STORE_META).put({
          key: META_SESSION_KEY,
          filename: String(filename || '')
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaksi dibatalkan'));
      });
    } catch (err) {
      handleStorageWriteError(err);
    }
  }

  async function clearAllStorage() {
    const db = await openDatabase();
    if (!db) return false;
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_PAGES, STORE_META], 'readwrite');
        tx.objectStore(STORE_PAGES).clear();
        tx.objectStore(STORE_META).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaksi dibatalkan'));
      });
      return true;
    } catch (err) {
      handleStorageWriteError(err);
      return false;
    }
  }

  async function restoreFromStorage() {
    const db = await openDatabase();
    if (!db) return;

    try {
      const { savedPages, savedMeta } = await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_PAGES, STORE_META], 'readonly');
        const pagesReq = tx.objectStore(STORE_PAGES).getAll();
        const metaReq = tx.objectStore(STORE_META).get(META_SESSION_KEY);
        tx.oncomplete = () => {
          resolve({
            savedPages: pagesReq.result || [],
            savedMeta: metaReq.result || null
          });
        };
        tx.onerror = () => reject(tx.error);
      });

      if (savedMeta && typeof savedMeta.filename === 'string' && savedMeta.filename.trim() !== '') {
        els.pdfFilename.value = savedMeta.filename;
      }

      if (savedPages.length === 0) return;

      savedPages.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      setLoading(true, `Memulihkan ${savedPages.length} halaman tersimpan...`);

      const restored = [];
      for (const rec of savedPages) {
        try {
          const origBlob = rec.originalBlob || rec.processedBlob;
          const procBlob = rec.processedBlob || rec.originalBlob;
          if (!origBlob || !procBlob) continue;

          const [originalCanvas, processedDataUrl] = await Promise.all([
            blobToCanvas(origBlob),
            blobToDataUrl(procBlob)
          ]);

          restored.push({
            id: rec.id,
            originalCanvas,
            rotation: rec.rotation || 0,
            corners: Array.isArray(rec.corners) && rec.corners.length === 4
              ? cloneCorners(rec.corners)
              : defaultCorners(),
            filter: rec.filter || 'original',
            brightness: Number(rec.brightness) || 0,
            contrast: Number(rec.contrast) || 0,
            processedDataUrl,
            width: rec.width || originalCanvas.width,
            height: rec.height || originalCanvas.height
          });
        } catch {
          // Lewati record yang rusak agar halaman lain tetap bisa dipulihkan
        }
      }

      state.pages = restored;
      renderPagesList();

      if (restored.length > 0) {
        showBanner(
          `${restored.length} halaman terakhir dipulihkan dari penyimpanan lokal.`,
          'info',
          3200
        );
      }
    } catch {
      notifyStorageError(
        'Gagal memulihkan data dari penyimpanan lokal. Anda tetap bisa memulai scan baru di sesi ini.'
      );
    } finally {
      setLoading(false);
    }
  }

  /* =========================================================================
   * Export Multi-Halaman PDF via jsPDF Lokal (A4 Portrait)
   * ========================================================================= */
  function sanitizeFilename(raw) {
    const cleaned = (raw || '')
      .trim()
      .replace(/\.pdf$/i, '')
      .replace(/[\\/:*?"<>|]/g, '-')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned || getDefaultFilename();
  }

  function handleExportPdf() {
    if (state.pages.length === 0) {
      showBanner('Tambahkan minimal 1 halaman sebelum mengunduh PDF.', 'error');
      return;
    }

    if (!window.jspdf || typeof window.jspdf.jsPDF !== 'function') {
      showBanner(
        'Library PDF lokal gagal dimuat. Pastikan file vendor/jspdf.umd.min.js tersedia lalu muat ulang halaman.',
        'error',
        7000
      );
      return;
    }

    const baseName = sanitizeFilename(els.pdfFilename.value);
    const finalName = `${baseName}.pdf`;
    els.pdfFilename.value = baseName;
    saveFilenameToStorage(baseName);

    setLoading(true, `Membuat PDF (${state.pages.length} halaman)...`);
    els.btnExportPdf.disabled = true;

    setTimeout(() => {
      try {
        const { jsPDF } = window.jspdf;
        const doc = new jsPDF({
          orientation: 'portrait',
          unit: 'mm',
          format: 'a4',
          compress: true
        });

        const pageW = doc.internal.pageSize.getWidth();  // 210 mm
        const pageH = doc.internal.pageSize.getHeight(); // 297 mm
        const margin = 8;
        const maxW = pageW - margin * 2;
        const maxH = pageH - margin * 2;

        state.pages.forEach((page, idx) => {
          if (idx > 0) doc.addPage();

          const imgRatio = page.width / page.height;
          let drawW = maxW;
          let drawH = drawW / imgRatio;

          if (drawH > maxH) {
            drawH = maxH;
            drawW = drawH * imgRatio;
          }

          const x = (pageW - drawW) / 2;
          const y = (pageH - drawH) / 2;
          doc.addImage(page.processedDataUrl, 'JPEG', x, y, drawW, drawH, undefined, 'FAST');
        });

        doc.save(finalName);
        showBanner(`PDF berhasil dibuat dan diunduh: ${finalName}`, 'success', 5000);
      } catch (err) {
        console.error('Export PDF gagal:', err);
        showBanner(
          'Gagal membuat file PDF. Coba kurangi jumlah halaman atau muat ulang aplikasi.',
          'error',
          6500
        );
      } finally {
        setLoading(false);
        els.btnExportPdf.disabled = state.pages.length === 0;
      }
    }, 40);
  }

  init();
})();
