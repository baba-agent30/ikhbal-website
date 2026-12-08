/* ScanLaporan — Aplikasi PWA Pemindai Dokumen PT Procon Water
 * 100% client-side: olah gambar via Canvas 2D + export PDF via jsPDF lokal.
 */
(() => {
  'use strict';

  const MAX_WORKING_EDGE = 1800; // Batas sisi terpanjang agar hemat RAM di HP
  const MAX_WARP_EDGE = 1600;    // Batas hasil crop perspektif agar cepat & tajam
  const MAX_DETECT_EDGE = 360;   // Batas downscale deteksi tepi dokumen agar cepat di HP
  const STAGE_PAD = 24;          // Padding area canvas editor agar sudut mudah digeser

  // Preset kompresi PDF (sisi terpanjang piksel & kualitas JPEG)
  const PDF_COMPRESSION_PRESETS = {
    high: { id: 'high', label: 'Tinggi', maxEdge: 1800, quality: 0.92 },
    medium: { id: 'medium', label: 'Sedang', maxEdge: 1400, quality: 0.80 },
    low: { id: 'low', label: 'Hemat', maxEdge: 1000, quality: 0.65 }
  };
  const DEFAULT_COMPRESSION_PRESET = 'medium';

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
    compressionPreset: DEFAULT_COMPRESSION_PRESET,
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
    compressionButtons: Array.from(document.querySelectorAll('.compress-btn')),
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
    syncCompressionUI();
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
        saveSessionMetaToStorage();
      }, 250);
    });
    els.pdfFilename.addEventListener('change', () => {
      clearTimeout(filenameSaveTimer);
      saveSessionMetaToStorage();
    });

    // Pilihan kompresi PDF (Tinggi / Sedang / Hemat)
    els.compressionButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const presetId = btn.dataset.preset;
        if (!PDF_COMPRESSION_PRESETS[presetId]) return;
        state.compressionPreset = presetId;
        syncCompressionUI();
        saveSessionMetaToStorage();
      });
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

  function nextFrame() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => setTimeout(resolve, 0));
    });
  }

  function syncCompressionUI() {
    els.compressionButtons.forEach((btn) => {
      const active = btn.dataset.preset === state.compressionPreset;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  function formatFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 KB';
    if (bytes >= 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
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
    let autoCroppedCount = 0;
    const failedNames = [];

    try {
      for (let i = 0; i < validFiles.length; i++) {
        setLoading(true, `Memuat foto ${i + 1} dari ${validFiles.length}...`);
        await nextFrame();
        try {
          const canvas = await loadFileToNormalizedCanvas(validFiles[i]);
          setLoading(true, `Mendeteksi tepi dokumen (${i + 1}/${validFiles.length})...`);
          await nextFrame();
          const page = createPageFromCanvas(canvas);
          if (page.autoCrop) autoCroppedCount++;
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
      const msg =
        autoCroppedCount === addedCount
          ? `${addedCount} halaman ditambahkan dengan Crop Otomatis & Scan Otomatis. Ketuk halaman untuk koreksi manual.`
          : autoCroppedCount > 0
            ? `${addedCount} halaman ditambahkan (${autoCroppedCount} di-crop otomatis). Ketuk halaman untuk koreksi manual.`
            : `${addedCount} halaman ditambahkan dengan Scan Otomatis. Ketuk halaman jika ingin crop atau ubah filter.`;
      showBanner(msg, 'success', 4200);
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

  /**
   * Siapkan kandidat quad untuk warp. Bila quad melewati batas frame (kertas keluar frame /
   * kotak sejajar garis dokumen miring), kanvas sumber diberi padding putih seperlunya agar
   * semua sudut berada di dalam [0..1] (editor manual tetap bekerja normal).
   */
  /**
   * Putihkan piksel di luar kertas (kain/meja) pada hasil warp memakai masker kertas.
   * Aman: dilasi masker 3px, dilewati bila area non-kertas > 25% (masker tak dapat dipercaya).
   */
  function whitenNonPaper(warped, corners, info, padL, padT, baseW, baseH) {
    const { w, h, sw, paper } = info;
    const f = w / sw;
    const dil = morphBox(paper, w, h, 3, false);
    const mw = Math.max(8, Math.round(baseW * f));
    const mh = Math.max(8, Math.round(baseH * f));
    const maskBase = document.createElement('canvas');
    maskBase.width = mw;
    maskBase.height = mh;
    const mctx = maskBase.getContext('2d');
    mctx.fillStyle = '#FFFFFF';
    mctx.fillRect(0, 0, mw, mh);
    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    const sctx = small.getContext('2d');
    const img = sctx.createImageData(w, h);
    for (let i = 0, p = 0; i < w * h; i++, p += 4) {
      const v = dil[i] ? 255 : 0;
      img.data[p] = v;
      img.data[p + 1] = v;
      img.data[p + 2] = v;
      img.data[p + 3] = 255;
    }
    sctx.putImageData(img, 0, 0);
    mctx.drawImage(small, Math.round(padL * f), Math.round(padT * f), w, h);

    const maskWarped = warpPerspectiveQuad(maskBase, corners);
    const up = document.createElement('canvas');
    up.width = warped.width;
    up.height = warped.height;
    const uctx = up.getContext('2d');
    uctx.drawImage(maskWarped, 0, 0, warped.width, warped.height);
    const md = uctx.getImageData(0, 0, up.width, up.height).data;

    let dark = 0;
    const total = up.width * up.height;
    for (let i = 0, p = 0; i < total; i++, p += 4) {
      if (md[p] < 128) dark++;
    }
    if (dark / total > 0.25) return false;

    const wctx = warped.getContext('2d');
    const wd = wctx.getImageData(0, 0, warped.width, warped.height);
    const d = wd.data;
    for (let i = 0, p = 0; i < total; i++, p += 4) {
      const m = md[p];
      if (m >= 175) continue;
      const a = m <= 80 ? 0 : (m - 80) / 95;
      d[p] = d[p] * a + 255 * (1 - a);
      d[p + 1] = d[p + 1] * a + 255 * (1 - a);
      d[p + 2] = d[p + 2] * a + 255 * (1 - a);
    }
    wctx.putImageData(wd, 0, 0);
    return true;
  }

  function prepareQuadForWarp(canvas, corners, paperInfo) {
    const sw = canvas.width;
    const sh = canvas.height;
    const px = corners.map((c) => ({ x: c.x * (sw - 1), y: c.y * (sh - 1) }));
    let padL = 0, padT = 0, padR = 0, padB = 0;
    for (const p of px) {
      padL = Math.max(padL, -p.x);
      padT = Math.max(padT, -p.y);
      padR = Math.max(padR, p.x - (sw - 1));
      padB = Math.max(padB, p.y - (sh - 1));
    }
    padL = padL > 0 ? Math.ceil(padL) + 2 : 0;
    padT = padT > 0 ? Math.ceil(padT) + 2 : 0;
    padR = padR > 0 ? Math.ceil(padR) + 2 : 0;
    padB = padB > 0 ? Math.ceil(padB) + 2 : 0;
    if (Math.max(padL, padR) > sw * 0.4 || Math.max(padT, padB) > sh * 0.4) return null;

    let base = canvas;
    let outCorners;
    if (padL || padT || padR || padB) {
      base = document.createElement('canvas');
      base.width = sw + padL + padR;
      base.height = sh + padT + padB;
      const bctx = base.getContext('2d');
      bctx.fillStyle = '#FFFFFF';
      bctx.fillRect(0, 0, base.width, base.height);
      bctx.drawImage(canvas, padL, padT);
      outCorners = px.map((p) => ({
        x: clamp((p.x + padL) / (base.width - 1), 0, 1),
        y: clamp((p.y + padT) / (base.height - 1), 0, 1)
      }));
    } else {
      outCorners = corners.map((c) => ({ x: clamp(c.x, 0, 1), y: clamp(c.y, 0, 1) }));
    }
    if (isFullCrop(outCorners)) return null;
    const warped = warpPerspectiveQuad(base, outCorners);
    if (paperInfo) {
      try {
        whitenNonPaper(warped, outCorners, paperInfo, padL, padT, base.width, base.height);
      } catch {
        /* abaikan: hasil warp tetap dipakai apa adanya */
      }
    }
    return { base, corners: outCorners, warped };
  }


  /**
   * Koreksi perspektif dari garis-garis tabel/form (titik hilang / vanishing point).
   * Dipakai saat tepi kertas tidak terlihat (kertas memenuhi frame) sehingga kotak biasa
   * hanya bisa memutar, tidak bisa meluruskan foto yang diambil dari sudut miring.
   * Mengembalikan 4 sudut normalisasi [KiAt, KaAt, KaBw, KiBw] atau null bila tidak yakin.
   */
  function refineQuadByRulings(srcCanvas) {
    try {
      const EDGE = 800;
      const sc = Math.min(1, EDGE / Math.max(srcCanvas.width, srcCanvas.height));
      const w = Math.max(64, Math.round(srcCanvas.width * sc));
      const h = Math.max(64, Math.round(srcCanvas.height * sc));
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const cctx = cv.getContext('2d', { willReadFrequently: true });
      cctx.drawImage(srcCanvas, 0, 0, w, h);
      const rgba = cctx.getImageData(0, 0, w, h).data;
      const gray = new Float32Array(w * h);
      for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
        gray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      }
      const g = gaussianBlur3x3(gray, w, h);

      // Gradien Sobel + ambang 7% teratas
      const gxA = new Float32Array(w * h);
      const gyA = new Float32Array(w * h);
      const mag = new Float32Array(w * h);
      const hist = new Uint32Array(256);
      let cnt = 0;
      for (let y = 1; y < h - 1; y++) {
        const row = y * w;
        for (let x = 1; x < w - 1; x++) {
          const tl = g[row - w + x - 1], tc = g[row - w + x], tr = g[row - w + x + 1];
          const ml = g[row + x - 1], mr = g[row + x + 1];
          const bl = g[row + w + x - 1], bc = g[row + w + x], br = g[row + w + x + 1];
          const gx = (-tl + tr - 2 * ml + 2 * mr - bl + br) * 0.25;
          const gy = (-tl - 2 * tc - tr + bl + 2 * bc + br) * 0.25;
          const m = Math.hypot(gx, gy);
          gxA[row + x] = gx;
          gyA[row + x] = gy;
          mag[row + x] = m;
          hist[m >= 255 ? 255 : m | 0]++;
          cnt++;
        }
      }
      let th = 255;
      for (let acc = 0, b = 255; b >= 0; b--) {
        acc += hist[b];
        if (acc >= cnt * 0.07) { th = b; break; }
      }
      th = Math.max(th, 6);

      const hx = [], hy = [], vx = [], vy = [];
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          if (mag[i] < th) continue;
          const ax = Math.abs(gxA[i]);
          const ay = Math.abs(gyA[i]);
          if (ay > 1.4 * ax) { hx.push(x); hy.push(y); }
          else if (ax > 1.4 * ay) { vx.push(x); vy.push(y); }
        }
      }
      if (hx.length < 400 || vx.length < 400) return null;

      const S = Math.max(w, h);
      const DEG = Math.PI / 180;

      // Cari sudut garis terbaik dalam satu strip; kembalikan { t: tan(sudut), wgt } atau null
      function bestAngle(px, py, idxs, isHoriz, loDeg, hiDeg, stepDeg) {
        const bin = 1.5;
        const off = S;
        const nb = Math.ceil((S * 2.2) / bin) + 4;
        const hh = new Float32Array(nb);
        let best = -1, bestAng = 0, sum = 0, nAng = 0;
        for (let a = loDeg; a <= hiDeg + 1e-9; a += stepDeg) {
          const t = a * DEG;
          const c = Math.cos(t), s2 = Math.sin(t);
          hh.fill(0);
          for (let k = 0; k < idxs.length; k++) {
            const j = idxs[k];
            const v = isHoriz ? py[j] * c - px[j] * s2 : px[j] * c - py[j] * s2;
            hh[((v + off) / bin) | 0]++;
          }
          let sc2 = 0;
          for (let b = 0; b < nb; b++) sc2 += hh[b] * hh[b];
          sum += sc2;
          nAng++;
          if (sc2 > best) { best = sc2; bestAng = a; }
        }
        return { ang: bestAng, peak: best / (sum / nAng) };
      }

      // Strip-strip sepanjang sumbu: hasilkan sampel (posisi ternormalisasi, tan sudut, bobot)
      function familySamples(px, py, isHoriz) {
        const L = isHoriz ? h : w;
        const O = isHoriz ? w : h;
        const out = [];
        for (let k = 0; k < 7; k++) {
          const center = L * (0.14 + 0.12 * k);
          const lo = center - L * 0.14;
          const hi = center + L * 0.14;
          let idxs = [];
          for (let j = 0; j < px.length; j++) {
            const ax = isHoriz ? py[j] : px[j];
            const ot = isHoriz ? px[j] : py[j];
            if (ax >= lo && ax <= hi && ot >= O * 0.04 && ot <= O * 0.96) idxs.push(j);
          }
          if (idxs.length < 150) continue;
          if (idxs.length > 7000) {
            const stride = Math.ceil(idxs.length / 7000);
            idxs = idxs.filter((_, q) => q % stride === 0);
          }
          const coarse = bestAngle(px, py, idxs, isHoriz, -10, 10, 0.25);
          if (!coarse || coarse.peak < 1.5) continue;
          const fine = bestAngle(px, py, idxs, isHoriz, coarse.ang - 0.4, coarse.ang + 0.4, 0.05);
          out.push({
            pos: (center - L / 2) / S,
            t: Math.tan(fine.ang * DEG),
            wgt: Math.min(coarse.peak, 12)
          });
        }
        return out;
      }

      // Regresi linear berbobot t = a + b * pos
      function fitLine(samples) {
        if (samples.length < 3) return null;
        let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
        for (const q of samples) {
          sw += q.wgt; sx += q.wgt * q.pos; sy += q.wgt * q.t;
          sxx += q.wgt * q.pos * q.pos; sxy += q.wgt * q.pos * q.t;
        }
        const den = sw * sxx - sx * sx;
        if (Math.abs(den) < 1e-9) return null;
        const b = (sw * sxy - sx * sy) / den;
        const a = (sy - b * sx) / sw;
        let err = 0;
        for (const q of samples) err += q.wgt * Math.pow(q.t - (a + b * q.pos), 2);
        return { a, b, rms: Math.sqrt(err / sw) };
      }

      const fh = fitLine(familySamples(hx, hy, true));
      const fv = fitLine(familySamples(vx, vy, false));
      if (!fh || !fv) return null;
      if (fh.rms > 0.03 || fv.rms > 0.03) return null;
      if (Math.abs(fh.b) > 1.5 || Math.abs(fv.b) > 1.5) return null;
      if (Math.abs(fh.a) > 0.25 || Math.abs(fv.a) > 0.25) return null;

      // Titik hilang homogen (koordinat berpusat di tengah, dinormalisasi oleh S)
      const vh = [-1, -fh.a, fh.b];
      const vvp = [-fv.a, -1, fv.b];
      const l = [
        vh[1] * vvp[2] - vh[2] * vvp[1],
        vh[2] * vvp[0] - vh[0] * vvp[2],
        vh[0] * vvp[1] - vh[1] * vvp[0]
      ];
      if (Math.abs(l[2]) < 1e-4) return null;
      const p = l[0] / l[2];
      const q = l[1] / l[2];

      let dh = [vh[0], vh[1]];
      let dv = [vvp[0], vvp[1]];
      const nh = Math.hypot(dh[0], dh[1]);
      const nv = Math.hypot(dv[0], dv[1]);
      dh = [dh[0] / nh, dh[1] / nh];
      dv = [dv[0] / nv, dv[1] / nv];
      if (dh[0] < 0) dh = [-dh[0], -dh[1]];
      if (dv[1] < 0) dv = [-dv[0], -dv[1]];
      if (Math.abs(dh[0] * dv[0] + dh[1] * dv[1]) > 0.35) return null;
      const det = dh[0] * dv[1] - dv[0] * dh[1];
      if (det < 0.5) return null;
      const A00 = dv[1] / det, A01 = -dv[0] / det;
      const A10 = -dh[1] / det, A11 = dh[0] / det;

      const mapPt = (u, v) => {
        const W = p * u + q * v + 1;
        return { x: (A00 * u + A01 * v) / W, y: (A10 * u + A11 * v) / W, W };
      };
      const hw = w / 2 / S, hhf = h / 2 / S;
      const TL = mapPt(-hw, -hhf), TR = mapPt(hw, -hhf), BR = mapPt(hw, hhf), BL = mapPt(-hw, hhf);
      if ([TL, TR, BR, BL].some((c) => c.W < 0.25)) return null;

      // Crop mengikuti isi (titik tepi kuat) di ruang hasil koreksi, bukan kotak terdalam frame,
      // supaya kolom pinggir tidak terpotong dan margin kosong tidak berlebihan.
      const ex = [], ey = [];
      const strideAll = Math.max(1, Math.ceil((hx.length + vx.length) / 20000));
      const addPts = (px, py) => {
        for (let j = 0; j < px.length; j += strideAll) {
          const r = mapPt((px[j] - w / 2) / S, (py[j] - h / 2) / S);
          if (r.W > 0.25) { ex.push(r.x); ey.push(r.y); }
        }
      };
      addPts(hx, hy);
      addPts(vx, vy);
      if (ex.length < 400) return null;
      ex.sort((a, b) => a - b);
      ey.sort((a, b) => a - b);
      const at = (arr, f) => arr[Math.min(arr.length - 1, Math.floor(arr.length * f))];
      let left = at(ex, 0.01), right = at(ex, 0.99);
      let top = at(ey, 0.035), bottom = at(ey, 0.99);
      const mx = (right - left) * 0.03, my = (bottom - top) * 0.03;
      left -= mx; right += mx; top -= my; bottom += my;
      left = Math.max(left, Math.min(TL.x, BL.x));
      right = Math.min(right, Math.max(TR.x, BR.x));
      top = Math.max(top, Math.min(TL.y, TR.y));
      bottom = Math.min(bottom, Math.max(BL.y, BR.y));
      if (right - left < 0.2 || bottom - top < 0.2) return null;

      // Invers H = [[A00,A01,0],[A10,A11,0],[p,q,1]]
      const m = [A00, A01, 0, A10, A11, 0, p, q, 1];
      const d =
        m[0] * (m[4] * m[8] - m[5] * m[7]) -
        m[1] * (m[3] * m[8] - m[5] * m[6]) +
        m[2] * (m[3] * m[7] - m[4] * m[6]);
      if (Math.abs(d) < 1e-9) return null;
      const inv = [
        (m[4] * m[8] - m[5] * m[7]) / d, (m[2] * m[7] - m[1] * m[8]) / d, (m[1] * m[5] - m[2] * m[4]) / d,
        (m[5] * m[6] - m[3] * m[8]) / d, (m[0] * m[8] - m[2] * m[6]) / d, (m[2] * m[3] - m[0] * m[5]) / d,
        (m[3] * m[7] - m[4] * m[6]) / d, (m[1] * m[6] - m[0] * m[7]) / d, (m[0] * m[4] - m[1] * m[3]) / d
      ];
      const back = (X, Y) => {
        const W = inv[6] * X + inv[7] * Y + inv[8];
        const u = (inv[0] * X + inv[1] * Y + inv[2]) / W;
        const v = (inv[3] * X + inv[4] * Y + inv[5]) / W;
        return { x: (u * S + w / 2) / w, y: (v * S + h / 2) / h };
      };
      const quad = [back(left, top), back(right, top), back(right, bottom), back(left, bottom)];
      if (!isConvexQuad(quad)) return null;
      return quad;
    } catch (err) {
      return null;
    }
  }

  function createPageFromCanvas(canvas) {
    const detection = detectDocumentQuad(canvas);
    let corners = defaultCorners();
    let autoCrop = false;
    let detectedCorners = null;
    let processedCanvas = null;
    let baseCanvas = canvas;

    // Kandidat yang sudah lolos validasi pra-warp dicoba berurutan; masing-masing masih harus
    // lolos validasi PASCA-warp (kemiringan garis pada hasil). Bila semua gagal -> full-frame.
    const candidates = Array.isArray(detection.candidates) ? detection.candidates.slice() : [];
    // Tepi kertas tidak terlihat (kertas memenuhi frame): kotak lurus saja tidak cukup untuk foto
    // miring, jadi coba koreksi perspektif dari garis tabel lebih dulu.
    const dSides = detection.info && detection.info.D && detection.info.D.sides;
    const noPaperEdges =
      candidates.length === 0 ||
      (candidates[0].source === 'D' && dSides && !dSides.top && !dSides.bottom && !dSides.left && !dSides.right);
    if (noPaperEdges) {
      const rq = refineQuadByRulings(canvas);
      if (rq) candidates.unshift({ source: 'R', corners: rq, score: 20 });
    }
    for (const cand of candidates) {
      let prepared = null;
      try {
        prepared = prepareQuadForWarp(canvas, cand.corners, cand.source === 'R' ? null : detection.paperInfo);
      } catch {
        prepared = null;
      }
      if (!prepared) continue;
      let check = { ok: true };
      try {
        check = checkWarpedTilt(prepared.warped);
      } catch {
        check = { ok: true };
      }
      if (!check.ok) continue;
      corners = cloneCorners(prepared.corners);
      autoCrop = true;
      baseCanvas = prepared.base;
      processedCanvas = prepared.warped;
      break;
    }

    if (!processedCanvas) {
      // Lebih baik tidak crop (full-frame + koreksi manual) daripada warp yang salah.
      if (detection.corners) {
        const hintCorners = detection.corners.map((p) => ({ x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) }));
        if (isConvexQuad(hintCorners) && !isFullCrop(hintCorners)) {
          detectedCorners = hintCorners;
        }
      }
      processedCanvas = document.createElement('canvas');
      processedCanvas.width = canvas.width;
      processedCanvas.height = canvas.height;
      const ctx = processedCanvas.getContext('2d');
      ctx.drawImage(canvas, 0, 0);
    }

    applyImageAdjustments(processedCanvas, 'auto', 0, 0);

    return {
      id: `pg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      originalCanvas: baseCanvas,
      rotation: 0,
      corners,
      autoCrop,
      detectedCorners,
      filter: 'auto',
      brightness: 0,
      contrast: 0,
      processedDataUrl: processedCanvas.toDataURL('image/jpeg', 0.88),
      width: processedCanvas.width,
      height: processedCanvas.height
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
      const croppedNote = page.autoCrop
        ? ' • Crop Otomatis'
        : isFullCrop(page.corners)
          ? ''
          : ' • Di-crop';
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
    if (
      isFullCrop(page.corners) &&
      Array.isArray(page.detectedCorners) &&
      page.detectedCorners.length === 4
    ) {
      state.editor.corners = rotateCornersClockwise(page.detectedCorners, page.rotation);
    } else {
      state.editor.corners = cloneCorners(page.corners);
    }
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

        const keepAutoCrop =
          Boolean(page.autoCrop) &&
          !isFullCrop(ed.corners) &&
          page.rotation === ed.rotation &&
          cornersAlmostEqual(page.corners, ed.corners);

        page.rotation = ed.rotation;
        page.corners = cloneCorners(ed.corners);
        page.autoCrop = keepAutoCrop;
        page.detectedCorners = null;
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

  function cornersAlmostEqual(a, b, eps = 0.003) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return false;
    for (let i = 0; i < 4; i++) {
      if (Math.abs(a[i].x - b[i].x) > eps || Math.abs(a[i].y - b[i].y) > eps) return false;
    }
    return true;
  }

  function rotateCornersClockwise(corners, rotationDeg) {
    const steps = ((((rotationDeg || 0) % 360) + 360) % 360) / 90;
    let pts = cloneCorners(corners);
    for (let s = 0; s < steps; s++) {
      const rotated = pts.map((p) => ({ x: 1 - p.y, y: p.x }));
      pts = [rotated[3], rotated[0], rotated[1], rotated[2]];
    }
    return pts;
  }

  /* =========================================================================
   * Deteksi Tepi Dokumen Otomatis (Pure Canvas 2D: Downscale, Blur, Sobel,
   * Komponen Terhubung, Convex Hull -> Quad, & Confidence Gate)
   * ========================================================================= */
  function quadArea(pts) {
    let area2 = 0;
    for (let i = 0; i < 4; i++) {
      const p0 = pts[i];
      const p1 = pts[(i + 1) % 4];
      area2 += p0.x * p1.y - p1.x * p0.y;
    }
    return Math.abs(area2) * 0.5;
  }

  function orderQuadCorners(pts) {
    if (!pts || pts.length !== 4) return null;
    const sortedSum = [...pts].sort((a, b) => a.x + a.y - (b.x + b.y));
    const tl = sortedSum[0];
    const br = sortedSum[3];
    const rem = [sortedSum[1], sortedSum[2]];
    rem.sort((a, b) => a.y - a.x - (b.y - b.x));
    const tr = rem[0];
    const bl = rem[1];
    const ordered = [tl, tr, br, bl];
    let signed2 = 0;
    for (let i = 0; i < 4; i++) {
      const p0 = ordered[i];
      const p1 = ordered[(i + 1) % 4];
      signed2 += p0.x * p1.y - p1.x * p0.y;
    }
    if (signed2 < 0) return [tl, bl, br, tr];
    return ordered;
  }

  function convexHull(points) {
    if (points.length <= 3) return points.slice();
    const pts = points.slice().sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower = [];
    for (const p of pts) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
        lower.pop();
      }
      lower.push(p);
    }
    const upper = [];
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
        upper.pop();
      }
      upper.push(p);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  function simplifyHullToQuad(hull) {
    if (hull.length < 4) return null;
    const pts = hull.slice();
    while (pts.length > 4) {
      let minArea = Infinity;
      let minIdx = -1;
      const n = pts.length;
      for (let i = 0; i < n; i++) {
        const prev = pts[(i - 1 + n) % n];
        const curr = pts[i];
        const next = pts[(i + 1) % n];
        const area = Math.abs(
          (curr.x - prev.x) * (next.y - prev.y) - (curr.y - prev.y) * (next.x - prev.x)
        );
        if (area < minArea) {
          minArea = area;
          minIdx = i;
        }
      }
      if (minIdx === -1) break;
      pts.splice(minIdx, 1);
    }
    return pts.length === 4 ? pts : null;
  }

  function gaussianBlur3x3(gray, w, h) {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const xm1 = x > 0 ? x - 1 : 0;
        const xp1 = x + 1 < w ? x + 1 : w - 1;
        tmp[row + x] = (gray[row + xm1] + 2 * gray[row + x] + gray[row + xp1]) * 0.25;
      }
    }
    for (let y = 0; y < h; y++) {
      const ym1 = (y > 0 ? y - 1 : 0) * w;
      const y0 = y * w;
      const yp1 = (y + 1 < h ? y + 1 : h - 1) * w;
      for (let x = 0; x < w; x++) {
        out[y0 + x] = (tmp[ym1 + x] + 2 * tmp[y0 + x] + tmp[yp1 + x]) * 0.25;
      }
    }
    return out;
  }

  function computeOtsuThreshold(gray) {
    const hist = new Uint32Array(256);
    const total = gray.length;
    for (let i = 0; i < total; i++) {
      const v = gray[i] < 0 ? 0 : gray[i] > 255 ? 255 : gray[i] | 0;
      hist[v]++;
    }
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0;
    let wB = 0;
    let maxVar = -1;
    let bestT = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = total - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) {
        maxVar = between;
        bestT = t;
      }
    }
    return bestT;
  }

  function dilate3x3(mask, w, h) {
    const out = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        if (
          mask[row + x] ||
          mask[row + x - 1] ||
          mask[row + x + 1] ||
          mask[row - w + x] ||
          mask[row + w + x] ||
          mask[row - w + x - 1] ||
          mask[row - w + x + 1] ||
          mask[row + w + x - 1] ||
          mask[row + w + x + 1]
        ) {
          out[row + x] = 1;
        }
      }
    }
    return out;
  }

  function extractQuadsFromBinaryMask(mask, w, h, maxComponents = 3) {
    const visited = new Uint8Array(w * h);
    const stack = new Int32Array(w * h);
    const comps = [];
    const minXRow = new Int32Array(h);
    const maxXRow = new Int32Array(h);

    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const start = y * w + x;
        if (!mask[start] || visited[start]) continue;

        let top = 0;
        stack[top++] = start;
        visited[start] = 1;

        let count = 0;
        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;
        const touchedRows = [];

        while (top > 0) {
          const idx = stack[--top];
          const cy = (idx / w) | 0;
          const cx = idx - cy * w;
          count++;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          if (minXRow[cy] === 0 && maxXRow[cy] === 0) {
            minXRow[cy] = cx + 1;
            maxXRow[cy] = cx + 1;
            touchedRows.push(cy);
          } else {
            if (cx + 1 < minXRow[cy]) minXRow[cy] = cx + 1;
            if (cx + 1 > maxXRow[cy]) maxXRow[cy] = cx + 1;
          }

          for (let dy = -1; dy <= 1; dy++) {
            const ny = cy + dy;
            if (ny <= 0 || ny >= h - 1) continue;
            const nRow = ny * w;
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = cx + dx;
              if (nx <= 0 || nx >= w - 1) continue;
              const nIdx = nRow + nx;
              if (mask[nIdx] && !visited[nIdx]) {
                visited[nIdx] = 1;
                stack[top++] = nIdx;
              }
            }
          }
        }

        const bboxArea = (maxX - minX + 1) * (maxY - minY + 1);
        if (count >= 40 && bboxArea >= w * h * 0.12) {
          const pts = [];
          for (let i = 0; i < touchedRows.length; i++) {
            const ry = touchedRows[i];
            const lx = minXRow[ry] - 1;
            const rx = maxXRow[ry] - 1;
            pts.push({ x: lx, y: ry });
            if (rx !== lx) pts.push({ x: rx, y: ry });
          }
          comps.push({ bboxArea, count, pts });
        }

        for (let i = 0; i < touchedRows.length; i++) {
          const ry = touchedRows[i];
          minXRow[ry] = 0;
          maxXRow[ry] = 0;
        }
      }
    }

    comps.sort((a, b) => b.bboxArea - a.bboxArea);
    const quads = [];
    for (let i = 0; i < Math.min(maxComponents, comps.length); i++) {
      const hull = convexHull(comps[i].pts);
      const quad = simplifyHullToQuad(hull);
      if (quad) {
        const ordered = orderQuadCorners(quad);
        if (ordered) quads.push(ordered);
      }
    }
    return quads;
  }

  /**
   * Perpotongan garis hampir-horizontal y = hy0 + hSlope * (x - w/2)
   * dan garis hampir-vertikal x = vx0 + vSlope * (y - h/2).
   */
  function intersectHVLines(hLine, vLine, w, h) {
    const denom = 1 - hLine.slope * vLine.slope;
    if (Math.abs(denom) < 1e-6) return null;
    const dy = (hLine.rho - h * 0.5 + hLine.slope * (vLine.rho - w * 0.5)) / denom;
    return {
      x: vLine.rho + vLine.slope * dy,
      y: h * 0.5 + dy
    };
  }

  /**
   * Fit garis linear x = x0 + slope * (y - cyMid) secara robust (2-pass trimmed LS).
   */
  function fitTrimmedVerticalLine(pts, cyMid) {
    function ols(arr) {
      let sw = 0, sy = 0, sx = 0, syy = 0, syx = 0;
      for (let i = 0; i < arr.length; i++) {
        const y = arr[i].y - cyMid;
        const x = arr[i].x;
        sw += 1;
        sy += y;
        sx += x;
        syy += y * y;
        syx += y * x;
      }
      const denom = sw * syy - sy * sy;
      if (Math.abs(denom) < 1e-6) return { rho: sx / Math.max(1, sw), slope: 0 };
      const slope = (sw * syx - sy * sx) / denom;
      const rho = (sx - slope * sy) / sw;
      return { rho, slope };
    }
    let fit = ols(pts);
    const residuals = pts.map((p) => Math.abs(p.x - (fit.rho + fit.slope * (p.y - cyMid))));
    const sortedRes = residuals.slice().sort((a, b) => a - b);
    const cutoff = Math.max(4, sortedRes[Math.floor(sortedRes.length * 0.7)] || 4);
    const inliers = pts.filter((_, i) => residuals[i] <= cutoff);
    if (inliers.length >= 3) {
      fit = ols(inliers);
    }
    return fit;
  }

  /**
   * Strategi C: Deteksi dokumen/formulir berbasis garis lurus terarah
   * (Directional Sobel NMS + Narrow-Angle Hough + Weighted Least Squares).
   * Sangat tahan terhadap kertas hampir-penuh-frame, latar seputih kertas,
   * garis tabel tipis terputus, dan variasi downscale antar perangkat.
   */
  function detectLineGridQuad(blurred, absGx, absGy, mag, meanMag, w, h) {
    if (meanMag < 1.5) return null;

    const thH = Math.max(4.0, meanMag * 0.65);
    const thV = Math.max(3.5, meanMag * 0.55);

    const hEdge = new Uint8Array(w * h);
    const vEdge = new Uint8Array(w * h);
    const hPts = [];
    const vPts = [];

    for (let y = 2; y < h - 2; y++) {
      const row = y * w;
      for (let x = 2; x < w - 2; x++) {
        const idx = row + x;
        const gx = absGx[idx];
        const gy = absGy[idx];
        if (gy >= thH && gy > 1.8 * gx && gy >= absGy[idx - w] && gy >= absGy[idx + w]) {
          hEdge[idx] = 1;
          hPts.push(x, y);
        }
        if (gx >= thV && gx > 1.8 * gy && gx >= absGx[idx - 1] && gx >= absGx[idx + 1]) {
          vEdge[idx] = 1;
          vPts.push(x, y);
        }
      }
    }

    const innerArea = Math.max(1, (w - 4) * (h - 4));
    const hCount = hPts.length >> 1;
    const vCount = vPts.length >> 1;
    const hDensity = hCount / innerArea;
    const vDensity = vCount / innerArea;
    // Tolak noise acak / tekstur terlalu padat
    if (hCount < 30 || vCount < 30 || hDensity > 0.16 || vDensity > 0.16) return null;

    const numSlopes = 45;
    const slopes = new Float32Array(numSlopes);
    for (let i = 0; i < numSlopes; i++) {
      slopes[i] = -0.22 + (0.44 * i) / (numSlopes - 1);
    }
    const cxMid = w * 0.5;
    const cyMid = h * 0.5;

    function findLines(pts, gradMap, th, density, isHoriz, minVoteFrac, minSpan, minCov) {
      const dimPerp = isHoriz ? h : w;
      const dimPar = isHoriz ? w : h;
      const midPar = isHoriz ? cxMid : cyMid;
      const rhoPad = Math.floor(dimPerp * 0.25);
      const nRho = dimPerp + 2 * rhoPad;
      const acc = new Int32Array(numSlopes * nRho);

      const nPts = pts.length >> 1;
      for (let si = 0; si < numSlopes; si++) {
        const sl = slopes[si];
        const accOff = si * nRho;
        for (let i = 0; i < nPts; i++) {
          const px = pts[i * 2];
          const py = pts[i * 2 + 1];
          const parOff = (isHoriz ? px : py) - midPar;
          const perp = isHoriz ? py : px;
          const rIdx = Math.round(perp - parOff * sl) + rhoPad;
          if (rIdx >= 0 && rIdx < nRho) {
            acc[accOff + rIdx]++;
          }
        }
      }

      const bestVal = new Int32Array(nRho);
      const bestSi = new Int16Array(nRho);
      for (let r = 0; r < nRho; r++) {
        let bv = 0;
        let bs = 0;
        for (let si = 0; si < numSlopes; si++) {
          const val = acc[si * nRho + r];
          if (val > bv) {
            bv = val;
            bs = si;
          }
        }
        bestVal[r] = bv;
        bestSi[r] = bs;
      }

      const minVotes = Math.max(20, Math.floor(dimPar * minVoteFrac), Math.floor(density * dimPar * 2.8));
      const lines = [];

      for (let r = 0; r < nRho; r++) {
        const v = bestVal[r];
        if (v < minVotes) continue;
        let isLocalMax = true;
        const lo = Math.max(0, r - 4);
        const hi = Math.min(nRho - 1, r + 4);
        for (let k = lo; k <= hi; k++) {
          if (bestVal[k] > v) {
            isLocalMax = false;
            break;
          }
        }
        if (!isLocalMax) continue;

        const rho0 = r - rhoPad;
        const sl0 = slopes[bestSi[r]];
        let sumW = 0, sumP = 0, sumQ = 0, sumPP = 0, sumPQ = 0;
        let hits = 0;
        let firstP = -1;
        let lastP = -1;

        for (let p = 2; p < dimPar - 2; p++) {
          const qi = Math.round(rho0 + (p - midPar) * sl0);
          let bestG = 0;
          let bestQ = -1;
          for (let dq = -2; dq <= 2; dq++) {
            const qq = qi + dq;
            if (qq >= 1 && qq < dimPerp - 1) {
              const gval = isHoriz ? gradMap[qq * w + p] : gradMap[p * w + qq];
              if (gval >= th && gval > bestG) {
                bestG = gval;
                bestQ = qq;
              }
            }
          }
          if (bestQ >= 0) {
            hits++;
            if (firstP < 0) firstP = p;
            lastP = p;
            const dp = p - midPar;
            sumW += bestG;
            sumP += bestG * dp;
            sumQ += bestG * bestQ;
            sumPP += bestG * dp * dp;
            sumPQ += bestG * dp * bestQ;
          }
        }

        if (firstP < 0) continue;
        const span = (lastP - firstP) / dimPar;
        const cov = hits / Math.max(1, lastP - firstP + 1);
        if (span >= minSpan && cov >= minCov) {
          const denom = sumW * sumPP - sumP * sumP;
          let slFit = sl0;
          let rhoFit = rho0;
          if (Math.abs(denom) > 1e-6) {
            slFit = (sumW * sumPQ - sumP * sumQ) / denom;
            rhoFit = (sumQ - slFit * sumP) / sumW;
          }
          if (Math.abs(slFit) <= 0.25) {
            lines.push({ rho: rhoFit, slope: slFit, span, cov, p0: firstP, p1: lastP });
          }
        }
      }
      return lines;
    }

    const hLines = findLines(hPts, absGy, thH, hDensity, true, 0.22, 0.45, 0.50);
    const vLines = findLines(vPts, absGx, thV, vDensity, false, 0.16, 0.35, 0.45);
    if (hLines.length < 3 || vLines.length < 2) return null;

    hLines.sort((a, b) => a.rho - b.rho);
    vLines.sort((a, b) => a.rho - b.rho);

    // Abaikan garis tepi ekstrim bingkai (< 3.5% atau > 96.5%) jika garis tabel interior kuat tersedia
    let strongH = hLines.filter(
      (d) => d.span >= 0.60 && d.cov >= 0.55 && d.rho >= 0.035 * h && d.rho <= 0.965 * h
    );
    if (strongH.length < 3) {
      strongH = hLines.filter((d) => d.rho >= 0.035 * h && d.rho <= 0.965 * h);
    }
    if (strongH.length < 2) return null;

    const topH = strongH[0];
    const botH = strongH[strongH.length - 1];
    if ((botH.rho - topH.rho) / h < 0.35) return null;

    let leftV = vLines[0];
    let rightV = vLines[vLines.length - 1];

    // Jika garis horizontal memanjang melampaui garis vertikal terluar (tepi kanan/kiri sangat dekat frame),
    // fit garis batas dari ujung garis-garis horizontal tersebut
    const hRightPts = strongH.map((hl) => ({
      x: hl.p1,
      y: hl.rho + (hl.p1 - cxMid) * hl.slope
    }));
    const hLeftPts = strongH.map((hl) => ({
      x: hl.p0,
      y: hl.rho + (hl.p0 - cxMid) * hl.slope
    }));

    const medRight = hRightPts.map((p) => p.x).sort((a, b) => a - b)[hRightPts.length >> 1];
    const medLeft = hLeftPts.map((p) => p.x).sort((a, b) => a - b)[hLeftPts.length >> 1];

    if (medRight - rightV.rho > w * 0.04 && hRightPts.length >= 4) {
      const fittedR = fitTrimmedVerticalLine(hRightPts, cyMid);
      if (Math.abs(fittedR.slope) <= 0.25) rightV = fittedR;
    }
    if (leftV.rho - medLeft > w * 0.04 && hLeftPts.length >= 4) {
      const fittedL = fitTrimmedVerticalLine(hLeftPts, cyMid);
      if (Math.abs(fittedL.slope) <= 0.25) leftV = fittedL;
    }

    if ((rightV.rho - leftV.rho) / w < 0.40) return null;

    const tlPx = intersectHVLines(topH, leftV, w, h);
    const trPx = intersectHVLines(topH, rightV, w, h);
    const brPx = intersectHVLines(botH, rightV, w, h);
    const blPx = intersectHVLines(botH, leftV, w, h);
    if (!tlPx || !trPx || !brPx || !blPx) return null;

    const rawNorm = [tlPx, trPx, brPx, blPx].map((p) => ({
      x: p.x / (w - 1),
      y: p.y / (h - 1)
    }));

    function lerpQuad(u, v) {
      const tx = rawNorm[0].x + (rawNorm[1].x - rawNorm[0].x) * u;
      const ty = rawNorm[0].y + (rawNorm[1].y - rawNorm[0].y) * u;
      const bx = rawNorm[3].x + (rawNorm[2].x - rawNorm[3].x) * u;
      const by = rawNorm[3].y + (rawNorm[2].y - rawNorm[3].y) * u;
      return { x: tx + (bx - tx) * v, y: ty + (by - ty) * v };
    }

    // Verifikasi interior didominasi kertas terang & cukup mulus (tolak non-dokumen gelap/noise)
    const interiorLuma = [];
    let smoothCount = 0;
    const smoothThresh = Math.max(12, meanMag * 1.15);
    for (let iu = 1; iu <= 9; iu++) {
      for (let iv = 1; iv <= 9; iv++) {
        const pt = lerpQuad(iu / 10, iv / 10);
        const ix = Math.round(pt.x * (w - 1));
        const iy = Math.round(pt.y * (h - 1));
        if (ix >= 0 && ix < w && iy >= 0 && iy < h) {
          interiorLuma.push(blurred[iy * w + ix]);
          if (mag[iy * w + ix] < smoothThresh) smoothCount++;
        }
      }
    }
    if (interiorLuma.length < 25) return null;
    interiorLuma.sort((a, b) => a - b);
    const p70Luma = interiorLuma[Math.floor(interiorLuma.length * 0.7)];
    if (p70Luma < 110 || smoothCount / interiorLuma.length < 0.40) return null;

    // Estimasi kecerahan kertas di atas tepi atas tabel untuk mencari teks judul/header
    const paperSamples = [];
    for (let s = 1; s < 20; s++) {
      const pt = lerpQuad(s / 20, -0.04);
      const ix = Math.round(pt.x * (w - 1));
      const iy = Math.round(pt.y * (h - 1));
      if (ix >= 1 && ix < w - 1 && iy >= 1 && iy < h - 1) {
        paperSamples.push(blurred[iy * w + ix]);
      }
    }
    paperSamples.sort((a, b) => a - b);
    const paperWhite =
      paperSamples.length > 0
        ? paperSamples[Math.floor(paperSamples.length * 0.8)]
        : p70Luma;

    // Pindai ke atas mengikuti perspektif tabel untuk mencakup judul & identitas laporan
    const edgeThHdr = Math.max(8.0, meanMag * 1.1);
    let lastInkStep = 0;
    let blankStreak = 0;
    for (let step = 2; step <= 34; step++) {
      const v = -step * 0.01;
      const pL = lerpQuad(0.10, v);
      const pR = lerpQuad(0.90, v);
      if (Math.min(pL.y, pR.y) < 0.03) break;
      let inkHits = 0;
      for (let s = 2; s <= 23; s++) {
        const pt = lerpQuad(s / 25, v);
        const ix = Math.round(pt.x * (w - 1));
        const iy = Math.round(pt.y * (h - 1));
        if (ix >= 2 && ix < w - 2 && iy >= 2 && iy < h - 2) {
          if (paperWhite - blurred[iy * w + ix] >= 24 || mag[iy * w + ix] >= edgeThHdr) {
            inkHits++;
          }
        }
      }
      if (inkHits >= 2) {
        lastInkStep = step;
        blankStreak = 0;
      } else if (lastInkStep > 0) {
        blankStreak++;
        if (blankStreak >= 5) break;
      }
    }

    let topPad = lastInkStep > 0 ? lastInkStep * 0.01 + 0.045 : 0.04;
    const dyL = rawNorm[3].y - rawNorm[0].y;
    const dyR = rawNorm[2].y - rawNorm[1].y;
    // Batasi topPad secara seragam agar kemiringan tepi atas tidak terdistorsi oleh clamp
    const maxTopL = (rawNorm[0].y - 0.012) / Math.max(0.1, dyL);
    const maxTopR = (rawNorm[1].y - 0.012) / Math.max(0.1, dyR);
    topPad = Math.max(0, Math.min(topPad, maxTopL, maxTopR, 0.28));

    const leftPad = 0.025;
    const rightPad = 0.025;
    let botPad = 0.035;
    const maxBotL = (0.992 - rawNorm[3].y) / Math.max(0.1, dyL);
    const maxBotR = (0.992 - rawNorm[2].y) / Math.max(0.1, dyR);
    botPad = Math.max(0, Math.min(botPad, maxBotL, maxBotR, 0.05));

    const expanded = [
      lerpQuad(-leftPad, -topPad),
      lerpQuad(1 + rightPad, -topPad),
      lerpQuad(1 + rightPad, 1 + botPad),
      lerpQuad(-leftPad, 1 + botPad)
    ].map((p) => ({ x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) }));

    if (!isConvexQuad(expanded)) return null;
    const expArea = quadArea(expanded);
    if (expArea < 0.45 || expArea > 0.995) return null;
    return expanded;
  }

  /* =========================================================================
   * Strategi D — Orientasi garis/teks + kotak kertas (ronde 4)
   * Tahan kertas miring besar (hingga ~35 deg), tepi kertas keluar frame,
   * dan kertas hampir-penuh-frame. Hasilnya SELALU dinilai oleh
   * validateQuadForWarp() yang sama dengan strategi A/B/C (tanpa bypass).
   * ========================================================================= */
  const DOC_MAX_EDGE = 640;          // Resolusi analisis dokumen (sisi terpanjang)
  const QUAD_TILT_TOL_DEG = 2.5;     // Maks selisih sudut tepi quad vs garis dokumen
  const QUAD_SKEW_TOL_DEG = 3.5;     // Maks selisih sudut tepi vertikal vs garis vertikal dokumen
  const QUAD_MAX_CUT_RATIO = 0.004;  // Maks 0,4% tinta terpotong di luar quad
  const QUAD_MIN_SIDE_SUPPORT = 0.40;// Dukungan gradien minimum per sisi (sisi yang bukan tepi frame)
  const QUAD_MIN_SIDE_CONTRAST = 12; // Kontras dalam-vs-luar minimum per sisi

  function integralOf(src, w, h) {
    const w1 = w + 1;
    const out = new Float64Array(w1 * (h + 1));
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        rowSum += src[row + x];
        out[(y + 1) * w1 + x + 1] = out[y * w1 + x + 1] + rowSum;
      }
    }
    return out;
  }

  function integralWindow(integral, w, h, x0, y0, x1, y1) {
    x0 = x0 < 0 ? 0 : x0;
    y0 = y0 < 0 ? 0 : y0;
    x1 = x1 > w - 1 ? w - 1 : x1;
    y1 = y1 > h - 1 ? h - 1 : y1;
    const w1 = w + 1;
    return (
      integral[(y1 + 1) * w1 + x1 + 1] -
      integral[y0 * w1 + x1 + 1] -
      integral[(y1 + 1) * w1 + x0] +
      integral[y0 * w1 + x0]
    );
  }

  /** Dilasi/erosi kotak (2r+1)^2. Erosi memperlakukan luar frame sebagai terisi. */
  function morphBox(mask, w, h, r, erode) {
    const integral = integralOf(mask, w, h);
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = y - r < 0 ? 0 : y - r;
      const y1 = y + r > h - 1 ? h - 1 : y + r;
      for (let x = 0; x < w; x++) {
        const x0 = x - r < 0 ? 0 : x - r;
        const x1 = x + r > w - 1 ? w - 1 : x + r;
        const s = integralWindow(integral, w, h, x0, y0, x1, y1);
        if (erode) {
          out[y * w + x] = s >= (x1 - x0 + 1) * (y1 - y0 + 1) ? 1 : 0;
        } else {
          out[y * w + x] = s > 0 ? 1 : 0;
        }
      }
    }
    return out;
  }

  /** Pertahankan komponen terhubung yang paling menutupi area tengah frame. */
  function keepCenterComponent(mask, w, h) {
    const n = w * h;
    const labels = new Int32Array(n);
    const stack = new Int32Array(n);
    const cx0 = Math.floor(w * 0.3);
    const cx1 = Math.ceil(w * 0.7);
    const cy0 = Math.floor(h * 0.3);
    const cy1 = Math.ceil(h * 0.7);
    let bestLabel = 0;
    let bestCenter = -1;
    let bestArea = -1;
    let label = 0;
    for (let start = 0; start < n; start++) {
      if (!mask[start] || labels[start]) continue;
      label++;
      let sp = 0;
      stack[sp++] = start;
      labels[start] = label;
      let area = 0;
      let center = 0;
      while (sp > 0) {
        const idx = stack[--sp];
        area++;
        const x = idx % w;
        const y = (idx - x) / w;
        if (x >= cx0 && x < cx1 && y >= cy0 && y < cy1) center++;
        if (x > 0 && mask[idx - 1] && !labels[idx - 1]) { labels[idx - 1] = label; stack[sp++] = idx - 1; }
        if (x < w - 1 && mask[idx + 1] && !labels[idx + 1]) { labels[idx + 1] = label; stack[sp++] = idx + 1; }
        if (y > 0 && mask[idx - w] && !labels[idx - w]) { labels[idx - w] = label; stack[sp++] = idx - w; }
        if (y < h - 1 && mask[idx + w] && !labels[idx + w]) { labels[idx + w] = label; stack[sp++] = idx + w; }
      }
      if (center > bestCenter || (center === bestCenter && area > bestArea)) {
        bestCenter = center;
        bestArea = area;
        bestLabel = label;
      }
    }
    const out = new Uint8Array(n);
    if (bestLabel === 0) return out;
    for (let i = 0; i < n; i++) out[i] = labels[i] === bestLabel ? 1 : 0;
    return out;
  }

  /** Isi lubang tertutup (teks/tabel gelap) di dalam kertas. */
  function fillMaskHoles(mask, w, h) {
    const n = w * h;
    const reach = new Uint8Array(n);
    const stack = new Int32Array(n);
    let sp = 0;
    function seed(idx) {
      if (!mask[idx] && !reach[idx]) {
        reach[idx] = 1;
        stack[sp++] = idx;
      }
    }
    for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
    while (sp > 0) {
      const idx = stack[--sp];
      const x = idx % w;
      const y = (idx - x) / w;
      if (x > 0) seed(idx - 1);
      if (x < w - 1) seed(idx + 1);
      if (y > 0) seed(idx - w);
      if (y < h - 1) seed(idx + w);
    }
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = mask[i] || !reach[i] ? 1 : 0;
    return out;
  }

  function sortedCopy(arr) {
    const c = Float32Array.from(arr);
    c.sort();
    return c;
  }

  /** Skor energi proyeksi untuk daftar sudut (garis horizontal: isHoriz=true, vertikal: false). */
  function projectionScores(xs, ys, n, angles, isHoriz, w, h) {
    const size = w + h + 8;
    const hist = new Int32Array(size);
    const scores = new Float64Array(angles.length);
    for (let a = 0; a < angles.length; a++) {
      const t = angles[a];
      const c = Math.cos(t);
      const s = Math.sin(t);
      hist.fill(0);
      if (isHoriz) {
        for (let i = 0; i < n; i++) hist[(-xs[i] * s + ys[i] * c + w + 0.5) | 0]++;
      } else {
        for (let i = 0; i < n; i++) hist[(xs[i] * c + ys[i] * s + h + 0.5) | 0]++;
      }
      let e = 0;
      for (let k = 0; k < size; k++) e += hist[k] * hist[k];
      scores[a] = e;
    }
    return scores;
  }

  /** Cari sudut (radian) dengan energi proyeksi maksimum: kasar lalu halus. */
  function searchAngle(xs, ys, n, isHoriz, w, h, loDeg, hiDeg, stepDeg) {
    if (n < 60) return null;
    const rad = Math.PI / 180;
    const angles = [];
    for (let d = loDeg; d <= hiDeg + 1e-6; d += stepDeg) angles.push(d * rad);
    const scores = projectionScores(xs, ys, n, angles, isHoriz, w, h);
    let bi = 0;
    let sum = 0;
    for (let i = 0; i < scores.length; i++) {
      sum += scores[i];
      if (scores[i] > scores[bi]) bi = i;
    }
    const mean = sum / scores.length;
    // Halus: +-1 langkah kasar, langkah 0,05 deg
    const fine = [];
    for (let d = angles[bi] / rad - stepDeg; d <= angles[bi] / rad + stepDeg + 1e-6; d += 0.05) fine.push(d * rad);
    const fScores = projectionScores(xs, ys, n, fine, isHoriz, w, h);
    let fi = 0;
    for (let i = 0; i < fScores.length; i++) if (fScores[i] > fScores[fi]) fi = i;
    // Sudut kedua terbaik yang berjarak > 4 deg (ukuran ketidakambiguan)
    let second = 0;
    for (let i = 0; i < scores.length; i++) {
      if (Math.abs(angles[i] - angles[bi]) > 4 * rad && scores[i] > second) second = scores[i];
    }
    return {
      angle: fine[fi],
      score: fScores[fi],
      peak: fScores[fi] / Math.max(1, mean),
      margin: fScores[fi] / Math.max(1, second)
    };
  }

  function subsetPoints(xs, ys, n, pick) {
    const ox = [];
    const oy = [];
    for (let i = 0; i < n; i++) {
      if (pick(i)) {
        ox.push(xs[i]);
        oy.push(ys[i]);
      }
    }
    return { xs: Float32Array.from(ox), ys: Float32Array.from(oy), n: ox.length };
  }

  /**
   * Analisis dokumen pada resolusi ~640px: masker kertas, titik tinta, orientasi garis.
   */
  function analyzeDocument(srcCanvas) {
    const sw = srcCanvas.width;
    const sh = srcCanvas.height;
    const scale = Math.min(1, DOC_MAX_EDGE / Math.max(sw, sh));
    const w = Math.max(48, Math.round(sw * scale));
    const h = Math.max(48, Math.round(sh * scale));

    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    const sctx = small.getContext('2d');
    sctx.drawImage(srcCanvas, 0, 0, w, h);
    const rgba = sctx.getImageData(0, 0, w, h).data;

    const n = w * h;
    const gray = new Float32Array(n);
    const satRaw = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      satRaw[i] = Math.max(r, g, b) - Math.min(r, g, b);
    }
    const g = gaussianBlur3x3(gray, w, h);
    const satInt = integralOf(satRaw, w, h);
    const sat = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const x0 = x - 2, x1 = x + 2, y0 = y - 2, y1 = y + 2;
        const cw = Math.min(w - 1, x1) - Math.max(0, x0) + 1;
        const ch = Math.min(h - 1, y1) - Math.max(0, y0) + 1;
        sat[y * w + x] = integralWindow(satInt, w, h, x0, y0, x1, y1) / (cw * ch);
      }
    }

    // Statistik kertas dari area tengah (kertas hampir pasti di sini)
    const lumC = [];
    const satC = [];
    for (let y = Math.floor(h * 0.3); y < Math.ceil(h * 0.7); y++) {
      for (let x = Math.floor(w * 0.3); x < Math.ceil(w * 0.7); x++) {
        lumC.push(g[y * w + x]);
        satC.push(sat[y * w + x]);
      }
    }
    const lumSorted = sortedCopy(lumC);
    const satSorted = sortedCopy(satC);
    const paperLum = lumSorted[Math.floor(lumSorted.length * 0.65)];
    const paperSat = satSorted[Math.floor(satSorted.length * 0.5)];
    const lumTh = paperLum * 0.72;
    const satTh = Math.max(40, paperSat + 30);

    const rawPaper = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      rawPaper[i] = g[i] >= lumTh && sat[i] <= satTh ? 1 : 0;
    }
    const closed = morphBox(morphBox(rawPaper, w, h, 4, false), w, h, 4, true);
    const comp = keepCenterComponent(closed, w, h);
    const filled = fillMaskHoles(comp, w, h);
    const paper = morphBox(morphBox(filled, w, h, 5, true), w, h, 5, false);
    const paperCore = morphBox(paper, w, h, 3, true);

    let paperCount = 0;
    for (let i = 0; i < n; i++) paperCount += paper[i];

    // Tinta: lebih gelap dari rerata lokal (garis tabel, teks, tulisan tangan)
    const gInt = integralOf(g, w, h);
    const inkXs = [];
    const inkYs = [];
    const R = 8;
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const idx = y * w + x;
        if (!paperCore[idx]) continue;
        const x0 = x - R, x1 = x + R, y0 = y - R, y1 = y + R;
        const cw = Math.min(w - 1, x1) - Math.max(0, x0) + 1;
        const ch = Math.min(h - 1, y1) - Math.max(0, y0) + 1;
        const mean = integralWindow(gInt, w, h, x0, y0, x1, y1) / (cw * ch);
        if (g[idx] < mean - 18) {
          inkXs.push(x);
          inkYs.push(y);
        }
      }
    }
    let nInk = inkXs.length;
    let xs = Float32Array.from(inkXs);
    let ys = Float32Array.from(inkYs);
    // Subsampel agar proyeksi tetap cepat di HP
    if (nInk > 30000) {
      const stride = Math.ceil(nInk / 30000);
      const sx = [];
      const sy = [];
      for (let i = 0; i < nInk; i += stride) {
        sx.push(xs[i]);
        sy.push(ys[i]);
      }
      xs = Float32Array.from(sx);
      ys = Float32Array.from(sy);
      nInk = xs.length;
    }
    // Tinta "dalam": jauh dari tepi kertas (bukan bayangan/lipatan di rim kertas) = isi dokumen
    const paperDeep = morphBox(paper, w, h, 12, true);
    const inkDeep = new Uint8Array(nInk);
    for (let i = 0; i < nInk; i++) inkDeep[i] = paperDeep[ys[i] * w + xs[i]];

    // Gradien Sobel (dukungan tepi per sisi quad)
    const mag = new Float32Array(n);
    let sumMag = 0;
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const gx = (-g[row - w + x - 1] + g[row - w + x + 1] - 2 * g[row + x - 1] + 2 * g[row + x + 1] - g[row + w + x - 1] + g[row + w + x + 1]) * 0.25;
        const gy = (-g[row - w + x - 1] - 2 * g[row - w + x] - g[row - w + x + 1] + g[row + w + x - 1] + 2 * g[row + w + x] + g[row + w + x + 1]) * 0.25;
        const m = Math.hypot(gx, gy);
        mag[row + x] = m;
        sumMag += m;
      }
    }
    const meanMag = sumMag / Math.max(1, (w - 2) * (h - 2));

    const doc = {
      sw, sh, w, h, g, mag, meanMag, paper, paperCore,
      paperRatio: paperCount / n,
      paperLum, paperSat, xs, ys, nInk, inkDeep,
      orient: null
    };
    doc.orient = estimateOrientation(doc);
    return doc;
  }

  /**
   * Estimasi sudut garis horizontal/vertikal dokumen (global + atas/bawah + kiri/kanan).
   * Semua sudut dalam derajat. Horizontal: arah (cos a, sin a). Vertikal: arah (-sin b, cos b).
   */
  function estimateOrientation(doc) {
    const { xs, ys, nInk, w, h } = doc;
    const deg = 180 / Math.PI;
    if (nInk < 400) return { ok: false, reason: 'tinta-sedikit' };
    const hr = searchAngle(xs, ys, nInk, true, w, h, -35, 35, 0.5);
    if (!hr) return { ok: false, reason: 'tinta-sedikit' };
    const alpha = hr.angle * deg;

    // Bagi tinta menurut posisi tegak lurus garis (v) menjadi atas/bawah
    const ca = Math.cos(hr.angle);
    const sa = Math.sin(hr.angle);
    const vs = new Float32Array(nInk);
    for (let i = 0; i < nInk; i++) vs[i] = -xs[i] * sa + ys[i] * ca;
    const vSorted = sortedCopy(vs);
    const v10 = vSorted[Math.floor(nInk * 0.1)];
    const v90 = vSorted[Math.floor(nInk * 0.9)];
    const topCut = v10 + (v90 - v10) * 0.4;
    const botCut = v10 + (v90 - v10) * 0.6;
    const top = subsetPoints(xs, ys, nInk, (i) => vs[i] <= topCut);
    const bot = subsetPoints(xs, ys, nInk, (i) => vs[i] >= botCut);
    const topR = searchAngle(top.xs, top.ys, top.n, true, w, h, alpha - 8, alpha + 8, 0.5);
    const botR = searchAngle(bot.xs, bot.ys, bot.n, true, w, h, alpha - 8, alpha + 8, 0.5);

    // Garis vertikal: cari di sekitar alpha (+-20 deg)
    const vr = searchAngle(xs, ys, nInk, false, w, h, alpha - 20, alpha + 20, 0.5);
    let beta = alpha;
    let betaLeft = null;
    let betaRight = null;
    let vConf = false;
    if (vr) {
      beta = vr.angle * deg;
      vConf = vr.peak >= 1.8 && vr.margin >= 1.02;
      const cb = Math.cos(vr.angle);
      const sb = Math.sin(vr.angle);
      const us = new Float32Array(nInk);
      for (let i = 0; i < nInk; i++) us[i] = xs[i] * cb + ys[i] * sb;
      const uSorted = sortedCopy(us);
      const u10 = uSorted[Math.floor(nInk * 0.1)];
      const u90 = uSorted[Math.floor(nInk * 0.9)];
      const leftCut = u10 + (u90 - u10) * 0.4;
      const rightCut = u10 + (u90 - u10) * 0.6;
      const left = subsetPoints(xs, ys, nInk, (i) => us[i] <= leftCut);
      const right = subsetPoints(xs, ys, nInk, (i) => us[i] >= rightCut);
      const lR = searchAngle(left.xs, left.ys, left.n, false, w, h, beta - 8, beta + 8, 0.5);
      const rR = searchAngle(right.xs, right.ys, right.n, false, w, h, beta - 8, beta + 8, 0.5);
      betaLeft = lR ? lR.angle * deg : null;
      betaRight = rR ? rR.angle * deg : null;
    }

    return {
      ok: hr.peak >= 1.5 && hr.margin >= 1.03,
      reason: hr.peak >= 1.5 && hr.margin >= 1.03 ? '' : 'garis-lemah',
      alpha,
      alphaTop: topR ? topR.angle * deg : alpha,
      alphaBot: botR ? botR.angle * deg : alpha,
      beta,
      betaLeft,
      betaRight,
      vConf,
      peak: hr.peak,
      margin: hr.margin,
      vPeak: vr ? vr.peak : 0
    };
  }

  /**
   * Bangun quad (kotak sejajar garis dokumen) dari masker kertas + titik tinta.
   * Sisi yang tepinya tidak terlihat (kertas keluar frame) ditempatkan di luar tinta
   * dengan margin, dan boleh melewati batas frame (diisi putih saat dipotong).
   * Mengembalikan { quad: [4 titik px analisis], vis:{top,bottom,left,right}, ... } atau null.
   */
  function buildOrientedQuad(doc) {
    const o = doc.orient;
    if (!o || !o.ok) return null;
    const { w, h, paper, xs, ys, nInk } = doc;
    const rad = Math.PI / 180;
    // Rotasi murni dengan sudut gabungan horizontal; vertikal ikut bila konsisten & yakin
    const alpha = o.alpha * rad;
    // Estimasi garis vertikal kurang stabil (tabel pendek-pendek) -> rotasi murni dengan sudut garis horizontal
    const betaDeg = o.alpha;
    const beta = betaDeg * rad;
    const ca = Math.cos(alpha), sa = Math.sin(alpha);
    const cb = Math.cos(beta), sb = Math.sin(beta);
    const det = cb * ca + sb * sa;
    if (Math.abs(det) < 0.5) return null;
    const cx = (w - 1) / 2;
    const cy = (h - 1) / 2;
    // (u, v) = (x' cb + y' sb, -x' sa + y' ca); invers:
    function toXY(u, v) {
      return { x: (ca * u - sb * v) / det + cx, y: (sa * u + cb * v) / det + cy };
    }
    function toUV(x, y) {
      const xc = x - cx, yc = y - cy;
      return { u: xc * cb + yc * sb, v: -xc * sa + yc * ca };
    }

    // Batas grid (u,v) dari keempat sudut frame
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    for (const [px, py] of [[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]]) {
      const p = toUV(px, py);
      if (p.u < uMin) uMin = p.u;
      if (p.u > uMax) uMax = p.u;
      if (p.v < vMin) vMin = p.v;
      if (p.v > vMax) vMax = p.v;
    }
    uMin = Math.floor(uMin);
    vMin = Math.floor(vMin);
    const gw = Math.ceil(uMax - uMin) + 1;
    const gh = Math.ceil(vMax - vMin) + 1;
    const Pg = new Uint8Array(gw * gh);
    const Fg = new Uint8Array(gw * gh);
    for (let gv = 0; gv < gh; gv++) {
      for (let gu = 0; gu < gw; gu++) {
        const p = toXY(uMin + gu, vMin + gv);
        const xi = Math.round(p.x);
        const yi = Math.round(p.y);
        if (xi >= 0 && xi < w && yi >= 0 && yi < h) {
          const i = gv * gw + gu;
          Fg[i] = 1;
          Pg[i] = paper[yi * w + xi];
        }
      }
    }

    // Profil tepi kertas pada tiap kolom (atas/bawah) dan baris (kiri/kanan)
    function scanProfile(count, length, at, fromStart) {
      const visible = [];
      const list = [];
      let total = 0;
      let extreme = fromStart ? Infinity : -Infinity;
      for (let k = 0; k < count; k++) {
        let found = -1;
        if (fromStart) {
          for (let t = 0; t < length - 4; t++) {
            if (at(k, t) && at(k, t + 1) && at(k, t + 2) && at(k, t + 3)) { found = t; break; }
          }
        } else {
          for (let t = length - 1; t >= 4; t--) {
            if (at(k, t) && at(k, t - 1) && at(k, t - 2) && at(k, t - 3)) { found = t; break; }
          }
        }
        if (found < 0) continue;
        total++;
        if (fromStart ? found < extreme : found > extreme) extreme = found;
        const probe = fromStart ? found - 3 : found + 3;
        const outsideFrame = probe < 0 || probe >= length || !at(k, probe, true);
        if (!outsideFrame) {
          visible.push(found);
          list.push(k, found);
        }
      }
      return { visible, total, extreme, list };
    }
    const atP = (gu, gv, frameOnly) => (frameOnly ? Fg[gv * gw + gu] === 1 : Pg[gv * gw + gu] === 1);
    const atPT = (gv, gu, frameOnly) => (frameOnly ? Fg[gv * gw + gu] === 1 : Pg[gv * gw + gu] === 1);
    const topP = scanProfile(gw, gh, atP, true);
    const botP = scanProfile(gw, gh, atP, false);
    const leftP = scanProfile(gh, gw, atPT, true);
    const rightP = scanProfile(gh, gw, atPT, false);
    if (topP.total < 20 || leftP.total < 20) return null;

    // Ekstensi tinta pada sumbu (u, v)
    const us = new Float32Array(nInk);
    const vs = new Float32Array(nInk);
    for (let i = 0; i < nInk; i++) {
      const p = toUV(xs[i], ys[i]);
      us[i] = p.u;
      vs[i] = p.v;
    }
    const uSorted = sortedCopy(us);
    const vSorted = sortedCopy(vs);
    const lo = Math.floor(nInk * 0.001);
    const hi = Math.min(nInk - 1, Math.ceil(nInk * 0.999));
    const inkL = uSorted[lo], inkR = uSorted[hi], inkT = vSorted[lo], inkB = vSorted[hi];
    const spanU = inkR - inkL;
    const spanV = inkB - inkT;
    if (spanU < w * 0.15 || spanV < h * 0.15) return null;
    const mU = Math.max(4, spanU * 0.025);
    const mV = Math.max(4, spanV * 0.025);

    function pctOf(arr, p) {
      const s = Float32Array.from(arr).sort();
      return s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * p)))];
    }
    const inset = 3;
    const gSample = (u, v) => {
      const p = toXY(u, v);
      const xi = Math.round(p.x);
      const yi = Math.round(p.y);
      return xi >= 0 && xi < w && yi >= 0 && yi < h ? doc.g[yi * w + xi] : null;
    };
    // Kontras rata-rata di seberang tepi kertas terlihat (dalam vs luar) sebagai dukungan tepi
    function visibleSideContrast(prof, isHorizSide, fromStart, base0) {
      const cnt = prof.list.length >> 1;
      if (cnt === 0) return 0;
      const step = Math.max(1, Math.floor(cnt / 60));
      let sum = 0;
      let num = 0;
      for (let i = 0; i < cnt; i += step) {
        const k = prof.list[i * 2];
        const found = prof.list[i * 2 + 1];
        const dirIn = fromStart ? 1 : -1;
        let inside = 0, outside = 0, ni = 0, no = 0;
        for (let d = 4; d <= 9; d += 2) {
          const a = isHorizSide ? gSample(uMin + k, vMin + found + dirIn * d) : gSample(uMin + found + dirIn * d, vMin + k);
          const b = isHorizSide ? gSample(uMin + k, vMin + found - dirIn * d) : gSample(uMin + found - dirIn * d, vMin + k);
          if (a !== null) { inside += a; ni++; }
          if (b !== null) { outside += b; no++; }
        }
        if (ni && no) {
          sum += Math.abs(inside / ni - outside / no);
          num++;
        }
      }
      void base0;
      return num ? sum / num : 0;
    }
    const minVisible = (prof, dim, isHorizSide, fromStart) =>
      prof.visible.length >= Math.max(20, dim * 0.12) &&
      prof.visible.length >= prof.total * 0.25 &&
      visibleSideContrast(prof, isHorizSide, fromStart, 0) >= 10;

    const sides = {};
    // ATAS
    sides.top = { visible: minVisible(topP, gw, true, true) };
    if (sides.top.visible) {
      const inner = vMin + pctOf(topP.visible, 0.75) + inset;
      const outer = vMin + pctOf(topP.visible, 0.05);
      sides.top.pos = Math.max(outer, Math.min(inner, inkT - mV));
    } else {
      sides.top.pos = Math.max(vMin + topP.extreme, inkT - mV * 1.6);
    }
    // BAWAH
    sides.bottom = { visible: minVisible(botP, gw, true, false) };
    if (sides.bottom.visible) {
      const inner = vMin + pctOf(botP.visible, 0.25) - inset;
      const outer = vMin + pctOf(botP.visible, 0.95);
      sides.bottom.pos = Math.min(outer, Math.max(inner, inkB + mV));
    } else {
      sides.bottom.pos = Math.min(vMin + botP.extreme, inkB + mV * 1.6);
    }
    // KIRI
    sides.left = { visible: minVisible(leftP, gh, false, true) };
    if (sides.left.visible) {
      const inner = uMin + pctOf(leftP.visible, 0.75) + inset;
      const outer = uMin + pctOf(leftP.visible, 0.05);
      sides.left.pos = Math.max(outer, Math.min(inner, inkL - mU));
    } else {
      sides.left.pos = Math.max(uMin + leftP.extreme, inkL - mU * 1.6);
    }
    // KANAN
    sides.right = { visible: minVisible(rightP, gh, false, false) };
    if (sides.right.visible) {
      const inner = uMin + pctOf(rightP.visible, 0.25) - inset;
      const outer = uMin + pctOf(rightP.visible, 0.95);
      sides.right.pos = Math.min(outer, Math.max(inner, inkR + mU));
    } else {
      sides.right.pos = Math.min(uMin + rightP.extreme, inkR + mU * 1.6);
    }

    const uL = sides.left.pos, uR = sides.right.pos, vT = sides.top.pos, vB = sides.bottom.pos;
    if (uR - uL < w * 0.25 || vB - vT < h * 0.25) return null;
    const quad = [toXY(uL, vT), toXY(uR, vT), toXY(uR, vB), toXY(uL, vB)];
    return { quad, sides, uL, uR, vT, vB, betaDeg, alphaDeg: o.alpha, toXY, toUV, inkBox: { inkL, inkR, inkT, inkB } };
  }


  /* =========================================================================
   * Validasi quad ketat (gerbang terakhir SEBELUM warp, berlaku untuk A/B/C/D)
   * ========================================================================= */
  function pointInConvexQuad(px, py, q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i];
      const b = q[(i + 1) % 4];
      const cross = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
      if (cross !== 0) {
        const s = cross > 0 ? 1 : -1;
        if (sign === 0) sign = s;
        else if (s !== sign) return false;
      }
    }
    return true;
  }

  function normToDocPx(c, doc) {
    return { x: c.x * (doc.w - 1), y: c.y * (doc.h - 1) };
  }

  function docPxToNorm(p, doc) {
    // Pusat piksel analisis -> koordinat piksel sumber -> normalisasi [0..1] (boleh di luar frame)
    const sx = ((p.x + 0.5) * doc.sw) / doc.w - 0.5;
    const sy = ((p.y + 0.5) * doc.sh) / doc.h - 0.5;
    return { x: sx / (doc.sw - 1), y: sy / (doc.sh - 1) };
  }

  /**
   * Menilai quad (4 titik px analisis, urutan TL,TR,BR,BL; boleh melewati frame).
   * Aturan (semua WAJIB lolos):
   *  1. Kemiringan: sudut tepi atas/bawah vs garis dokumen (atas/bawah) <= QUAD_TILT_TOL_DEG,
   *     skew tepi kiri/kanan vs garis vertikal <= QUAD_SKEW_TOL_DEG (atau 6 deg bila tak terukur).
   *  2. Isi tidak terpotong: tinta di luar quad <= QUAD_MAX_CUT_RATIO.
   *  3. Dukungan tepi per sisi (sisi yang ada di dalam frame & bukan tepi kertas terdeteksi mask).
   *  4. Geometri: cembung, luas cukup, bagian di luar frame <= 30%.
   */
  function validateQuadForWarp(quad, doc, opts) {
    const o = opts || {};
    const m = { tiltTop: null, tiltBot: null, skewL: null, skewR: null, cut: 0, sideSupport: [], sideContrast: [], outside: 0 };
    const fail = (reason) => ({ ok: false, reason, metrics: m });
    const { w, h } = doc;
    if (!isConvexQuad(quad.map((p) => ({ x: p.x / w, y: p.y / h })))) return fail('tidak-cembung');
    let area = 0;
    for (let i = 0; i < 4; i++) {
      const a = quad[i];
      const b = quad[(i + 1) % 4];
      area += a.x * b.y - b.x * a.y;
    }
    area = Math.abs(area) / 2;
    if (area < w * h * 0.2) return fail('luas-kecil');

    // Bagian quad di luar frame
    let outCnt = 0;
    const G = 24;
    for (let iy = 0; iy < G; iy++) {
      for (let ix = 0; ix < G; ix++) {
        const u = (ix + 0.5) / G;
        const v = (iy + 0.5) / G;
        const tx = quad[0].x + (quad[1].x - quad[0].x) * u;
        const ty = quad[0].y + (quad[1].y - quad[0].y) * u;
        const bx = quad[3].x + (quad[2].x - quad[3].x) * u;
        const by = quad[3].y + (quad[2].y - quad[3].y) * u;
        const x = tx + (bx - tx) * v;
        const y = ty + (by - ty) * v;
        if (x < 0 || x > w - 1 || y < 0 || y > h - 1) outCnt++;
      }
    }
    m.outside = outCnt / (G * G);
    if (m.outside > 0.3) return fail('terlalu-banyak-di-luar-frame');

    // 1. Kemiringan hasil warp
    const deg = 180 / Math.PI;
    const aTop = Math.atan2(quad[1].y - quad[0].y, quad[1].x - quad[0].x) * deg;
    const aBot = Math.atan2(quad[2].y - quad[3].y, quad[2].x - quad[3].x) * deg;
    const bLeft = Math.atan2(-(quad[3].x - quad[0].x), quad[3].y - quad[0].y) * deg;
    const bRight = Math.atan2(-(quad[2].x - quad[1].x), quad[2].y - quad[1].y) * deg;
    const ori = doc.orient;
    if (ori && ori.ok) {
      m.tiltTop = Math.abs(aTop - ori.alphaTop);
      m.tiltBot = Math.abs(aBot - ori.alphaBot);
      if (m.tiltTop > QUAD_TILT_TOL_DEG || m.tiltBot > QUAD_TILT_TOL_DEG) return fail('miring-melebihi-batas');
      const refL = ori.vConf && ori.betaLeft !== null ? ori.betaLeft : ori.alpha;
      const refR = ori.vConf && ori.betaRight !== null ? ori.betaRight : ori.alpha;
      const tolV = ori.vConf ? QUAD_SKEW_TOL_DEG : 6;
      m.skewL = Math.abs(bLeft - refL);
      m.skewR = Math.abs(bRight - refR);
      if (m.skewL > tolV || m.skewR > tolV) return fail('skew-melebihi-batas');
    } else {
      // Tanpa garis dokumen yang terukur: minimal kedua sisi horizontal & vertikal harus saling sejajar
      m.tiltTop = Math.abs(aTop - aBot);
      m.skewL = Math.abs(bLeft - bRight);
      if (m.tiltTop > QUAD_TILT_TOL_DEG * 1.2 || m.skewL > QUAD_SKEW_TOL_DEG * 1.4) return fail('tepi-tidak-sejajar');
      if (Math.abs(aTop) > 20) return fail('miring-tanpa-acuan');
    }

    // 2. Isi tidak terpotong
    if (doc.nInk >= 200) {
      let outside = 0;
      let deepTotal = 0;
      for (let i = 0; i < doc.nInk; i++) {
        if (!doc.inkDeep[i]) continue;
        deepTotal++;
        if (!pointInConvexQuad(doc.xs[i], doc.ys[i], quad)) outside++;
      }
      m.cut = deepTotal ? outside / deepTotal : 0;
      if (m.cut > QUAD_MAX_CUT_RATIO) return fail('isi-terpotong');
    }

    // 3. Dukungan tepi per sisi (gradien + kontras dalam-vs-luar)
    const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4;
    const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4;
    const sideNames = ['top', 'right', 'bottom', 'left'];
    const supportTh = Math.max(10, doc.meanMag * 1.35);
    for (let i = 0; i < 4; i++) {
      const name = sideNames[i];
      if (o.skipSides && o.skipSides[name]) {
        m.sideSupport.push(null);
        m.sideContrast.push(null);
        continue;
      }
      const a = quad[i];
      const b = quad[(i + 1) % 4];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      let nx = -dy / len;
      let ny = dx / len;
      if ((cx - (a.x + b.x) / 2) * nx + (cy - (a.y + b.y) / 2) * ny < 0) {
        nx = -nx;
        ny = -ny;
      }
      let hits = 0;
      let used = 0;
      let borderSamples = 0;
      let contrastSum = 0;
      let contrastN = 0;
      const S = 30;
      for (let s = 1; s <= S; s++) {
        const t = 0.08 + (0.84 * s) / (S + 1);
        const sx = a.x + dx * t;
        const sy = a.y + dy * t;
        // Sampel di luar/dekat batas frame = tepi frame/kertas keluar frame (tidak dinilai)
        if (sx < 4 || sx > w - 5 || sy < 4 || sy > h - 5) {
          borderSamples++;
          continue;
        }
        used++;
        let maxLocal = 0;
        for (let k = -4; k <= 4; k++) {
          const px = Math.round(sx + nx * k);
          const py = Math.round(sy + ny * k);
          if (px >= 1 && px < w - 1 && py >= 1 && py < h - 1) {
            const mg = doc.mag[py * w + px];
            if (mg > maxLocal) maxLocal = mg;
          }
        }
        if (maxLocal >= supportTh) hits++;
        const ix = Math.round(sx + nx * 8);
        const iy = Math.round(sy + ny * 8);
        const ox = Math.round(sx - nx * 8);
        const oy = Math.round(sy - ny * 8);
        if (ix >= 0 && ix < w && iy >= 0 && iy < h && ox >= 0 && ox < w && oy >= 0 && oy < h) {
          contrastSum += Math.abs(doc.g[iy * w + ix] - doc.g[oy * w + ox]);
          contrastN++;
        }
      }
      if (used < 6) {
        // Sisi hampir seluruhnya di luar/pada tepi frame: tidak ada tepi yang bisa dinilai,
        // quad tidak memotong apa pun di sana (isi diuji pada aturan 2).
        m.sideSupport.push(null);
        m.sideContrast.push(null);
        continue;
      }
      const ratio = hits / used;
      const contrast = contrastN ? contrastSum / contrastN : 0;
      m.sideSupport.push(Number(ratio.toFixed(2)));
      m.sideContrast.push(Number(contrast.toFixed(1)));
      if (ratio < QUAD_MIN_SIDE_SUPPORT) return fail(`dukungan-tepi-lemah-${name}`);
      if (contrast < QUAD_MIN_SIDE_CONTRAST) return fail(`kontras-tepi-lemah-${name}`);
    }
    return { ok: true, reason: '', metrics: m };
  }

  /**
   * Validasi pasca-warp: ukur sisa kemiringan garis pada HASIL warp (bukan pada quad).
   * Mengembalikan { ok, residual: { all, top, bottom } } dalam derajat.
   */
  function checkWarpedTilt(canvas) {
    const scale = Math.min(1, DOC_MAX_EDGE / Math.max(canvas.width, canvas.height));
    const w = Math.max(48, Math.round(canvas.width * scale));
    const h = Math.max(48, Math.round(canvas.height * scale));
    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    const sctx = small.getContext('2d');
    sctx.drawImage(canvas, 0, 0, w, h);
    const rgba = sctx.getImageData(0, 0, w, h).data;
    const gray = new Float32Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    }
    const g = gaussianBlur3x3(gray, w, h);
    const gInt = integralOf(g, w, h);
    const px = [];
    const py = [];
    const R = 8;
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const x0 = x - R, x1 = x + R, y0 = y - R, y1 = y + R;
        const cw = Math.min(w - 1, x1) - Math.max(0, x0) + 1;
        const ch = Math.min(h - 1, y1) - Math.max(0, y0) + 1;
        const mean = integralWindow(gInt, w, h, x0, y0, x1, y1) / (cw * ch);
        // Tinta: gelap terhadap lingkungan DAN bukan area latar gelap/pinggir hasil warp
        if (g[y * w + x] < mean - 18 && g[y * w + x] > 20) {
          px.push(x);
          py.push(y);
        }
      }
    }
    let n = px.length;
    if (n < 400) return { ok: true, measured: false, residual: null };
    let xs = Float32Array.from(px);
    let ys = Float32Array.from(py);
    if (n > 30000) {
      const stride = Math.ceil(n / 30000);
      const sx = [];
      const sy = [];
      for (let i = 0; i < n; i += stride) { sx.push(xs[i]); sy.push(ys[i]); }
      xs = Float32Array.from(sx);
      ys = Float32Array.from(sy);
      n = xs.length;
    }
    const deg = 180 / Math.PI;
    const all = searchAngle(xs, ys, n, true, w, h, -10, 10, 0.25);
    if (!all || all.peak < 1.4) return { ok: true, measured: false, residual: null };
    const top = subsetPoints(xs, ys, n, (i) => ys[i] < h * 0.45);
    const bot = subsetPoints(xs, ys, n, (i) => ys[i] > h * 0.55);
    const tr = searchAngle(top.xs, top.ys, top.n, true, w, h, -10, 10, 0.25);
    const br = searchAngle(bot.xs, bot.ys, bot.n, true, w, h, -10, 10, 0.25);
    const residual = {
      all: all.angle * deg,
      top: tr ? tr.angle * deg : all.angle * deg,
      bottom: br ? br.angle * deg : all.angle * deg
    };
    const ok = Math.abs(residual.all) <= 2.5 && Math.abs(residual.top) <= 3 && Math.abs(residual.bottom) <= 3;
    return { ok, measured: true, residual };
  }

  /**
   * Mendeteksi 4 sudut dokumen dari canvas secara ringan (downscale ~360px).
   * Mengembalikan { confident: boolean, corners: [{x,y}..4] | null } dalam koordinat normalisasi [0..1].
   */
  function detectDocumentQuad(srcCanvas) {
    try {
      const scale = Math.min(1, MAX_DETECT_EDGE / Math.max(srcCanvas.width, srcCanvas.height));
      const w = Math.max(32, Math.round(srcCanvas.width * scale));
      const h = Math.max(32, Math.round(srcCanvas.height * scale));

      const small = document.createElement('canvas');
      small.width = w;
      small.height = h;
      const sctx = small.getContext('2d');
      sctx.drawImage(srcCanvas, 0, 0, w, h);
      const rgba = sctx.getImageData(0, 0, w, h).data;

      const gray = new Float32Array(w * h);
      for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
        gray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      }

      const blurred = gaussianBlur3x3(gray, w, h);

      // Gradien Sobel 3x3 (simpan |gx|, |gy|, dan magnitudo)
      const mag = new Float32Array(w * h);
      const absGx = new Float32Array(w * h);
      const absGy = new Float32Array(w * h);
      let sumMag = 0;
      const magHist = new Uint32Array(256);
      for (let y = 1; y < h - 1; y++) {
        const row = y * w;
        for (let x = 1; x < w - 1; x++) {
          const tl = blurred[row - w + x - 1];
          const tc = blurred[row - w + x];
          const tr = blurred[row - w + x + 1];
          const ml = blurred[row + x - 1];
          const mr = blurred[row + x + 1];
          const bl = blurred[row + w + x - 1];
          const bc = blurred[row + w + x];
          const br = blurred[row + w + x + 1];
          const gx = (-tl + tr - 2 * ml + 2 * mr - bl + br) * 0.25;
          const gy = (-tl - 2 * tc - tr + bl + 2 * bc + br) * 0.25;
          const m = Math.hypot(gx, gy);
          const idx = row + x;
          absGx[idx] = Math.abs(gx);
          absGy[idx] = Math.abs(gy);
          mag[idx] = m;
          sumMag += m;
          magHist[m >= 255 ? 255 : m | 0]++;
        }
      }

      const innerCount = Math.max(1, (w - 2) * (h - 2));
      const meanMag = sumMag / innerCount;

      function percentileThresh(topFraction) {
        const target = Math.floor(innerCount * topFraction);
        let acc = 0;
        for (let b = 255; b >= 0; b--) {
          acc += magHist[b];
          if (acc >= target) return b;
        }
        return 18;
      }

      const candidates = [];

      // Strategi A: Peta tepi Sobel pada 3 ambang adaptif + dilasi 3x3
      const edgeThresholds = [
        Math.max(14, percentileThresh(0.08), meanMag * 1.8),
        Math.max(10, percentileThresh(0.15), meanMag * 1.3),
        Math.max(5, percentileThresh(0.28), meanMag * 0.8)
      ];
      for (const th of edgeThresholds) {
        const mask = new Uint8Array(w * h);
        for (let y = 2; y < h - 2; y++) {
          const row = y * w;
          for (let x = 2; x < w - 2; x++) {
            if (mag[row + x] >= th) mask[row + x] = 1;
          }
        }
        const dilated = dilate3x3(mask, w, h);
        candidates.push(...extractQuadsFromBinaryMask(dilated, w, h, 3));
      }

      // Strategi B: Masker area terang Otsu (dokumen terang di atas meja/latar lebih gelap)
      const otsuT = computeOtsuThreshold(blurred);
      const brightMask = new Uint8Array(w * h);
      let borderBright = 0;
      let borderTotal = 0;
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const isBright = blurred[row + x] >= otsuT ? 1 : 0;
          if (x === 0 || x === w - 1 || y === 0 || y === h - 1) {
            borderTotal++;
            if (isBright) borderBright++;
          } else {
            brightMask[row + x] = isBright;
          }
        }
      }
      if (borderBright / Math.max(1, borderTotal) < 0.7) {
        candidates.push(...extractQuadsFromBinaryMask(brightMask, w, h, 2));
      }

      // Evaluasi kandidat dengan Confidence Gate
      const minEdgeLen = Math.min(w, h) * 0.18;
      const edgeSupportThresh = Math.max(10, meanMag * 1.35);

      const confidentList = [];
      let bestFallback = null;

      function evaluateCandidate(pxQuad, source) {
        const normQuad = pxQuad.map((p) => ({
          x: clamp(p.x / (w - 1), 0, 1),
          y: clamp(p.y / (h - 1), 0, 1)
        }));

        if (!isConvexQuad(normQuad)) return;
        const areaRatio = quadArea(normQuad);

        const sides = [];
        for (let i = 0; i < 4; i++) {
          const a = pxQuad[i];
          const b = pxQuad[(i + 1) % 4];
          sides.push(Math.hypot(b.x - a.x, b.y - a.y));
        }
        const minSide = Math.min(...sides);
        const oppRatio1 = Math.min(sides[0], sides[2]) / Math.max(1, Math.max(sides[0], sides[2]));
        const oppRatio2 = Math.min(sides[1], sides[3]) / Math.max(1, Math.max(sides[1], sides[3]));

        let minAngleDeg = 180;
        let maxAngleDeg = 0;
        for (let i = 0; i < 4; i++) {
          const prev = pxQuad[(i + 3) % 4];
          const curr = pxQuad[i];
          const next = pxQuad[(i + 1) % 4];
          const v1x = prev.x - curr.x;
          const v1y = prev.y - curr.y;
          const v2x = next.x - curr.x;
          const v2y = next.y - curr.y;
          const dot = v1x * v2x + v1y * v2y;
          const den = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) || 1;
          const deg = Math.acos(clamp(dot / den, -1, 1)) * (180 / Math.PI);
          if (deg < minAngleDeg) minAngleDeg = deg;
          if (deg > maxAngleDeg) maxAngleDeg = deg;
        }

        // Cek dukungan gradien tepi & kontras dalam-vs-luar di keempat sisi quad
        const cx = (pxQuad[0].x + pxQuad[1].x + pxQuad[2].x + pxQuad[3].x) * 0.25;
        const cy = (pxQuad[0].y + pxQuad[1].y + pxQuad[2].y + pxQuad[3].y) * 0.25;
        const samplesPerSide = 20;
        let strongSides = 0;
        let totalSupport = 0;
        let totalContrast = 0;
        let contrastSamples = 0;

        for (let i = 0; i < 4; i++) {
          const a = pxQuad[i];
          const b = pxQuad[(i + 1) % 4];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy) || 1;
          let nx = -dy / len;
          let ny = dx / len;
          const mx = (a.x + b.x) * 0.5;
          const my = (a.y + b.y) * 0.5;
          if ((cx - mx) * nx + (cy - my) * ny < 0) {
            nx = -nx;
            ny = -ny;
          }

          let sideHits = 0;
          for (let s = 1; s <= samplesPerSide; s++) {
            const t = 0.08 + (0.84 * s) / (samplesPerSide + 1);
            const sx = a.x + dx * t;
            const sy = a.y + dy * t;
            let maxLocal = 0;
            for (let k = -2; k <= 2; k++) {
              const px = Math.round(sx + nx * k);
              const py = Math.round(sy + ny * k);
              if (px >= 1 && px < w - 1 && py >= 1 && py < h - 1) {
                const m = mag[py * w + px];
                if (m > maxLocal) maxLocal = m;
              }
            }
            if (maxLocal >= edgeSupportThresh) sideHits++;

            const ix = Math.round(sx + nx * 6);
            const iy = Math.round(sy + ny * 6);
            const ox = Math.round(sx - nx * 6);
            const oy = Math.round(sy - ny * 6);
            if (ix >= 0 && ix < w && iy >= 0 && iy < h && ox >= 0 && ox < w && oy >= 0 && oy < h) {
              totalContrast += Math.abs(blurred[iy * w + ix] - blurred[oy * w + ox]);
              contrastSamples++;
            }
          }
          const sideRatio = sideHits / samplesPerSide;
          totalSupport += sideRatio;
          if (sideRatio >= 0.45) strongSides++;
        }

        const avgSupport = totalSupport / 4;
        const avgContrast = contrastSamples ? totalContrast / contrastSamples : 0;
        const score =
          avgSupport * 0.5 +
          Math.min(1, avgContrast / 60) * 0.3 +
          Math.min(1, areaRatio / 0.8) * 0.2;

        // Kandidat fallback (disimpan untuk posisi awal crop manual di editor)
        if (
          areaRatio >= 0.08 &&
          areaRatio <= 0.98 &&
          minAngleDeg >= 35 &&
          maxAngleDeg <= 145 &&
          avgSupport >= 0.35 &&
          avgContrast >= 12
        ) {
          if (!bestFallback || score > bestFallback.score) {
            bestFallback = { corners: normQuad, score };
          }
        }

        // Pass 1: Confidence gate kertas di atas latar kontras
        const isConfident =
          areaRatio >= 0.25 &&
          areaRatio <= 0.98 &&
          minSide >= minEdgeLen &&
          oppRatio1 >= 0.38 &&
          oppRatio2 >= 0.38 &&
          minAngleDeg >= 50 &&
          maxAngleDeg <= 130 &&
          strongSides >= 3 &&
          avgSupport >= 0.55 &&
          avgContrast >= 18;

        if (isConfident) {
          confidentList.push({ corners: normQuad, score, source });
        }
      }

      for (const pxQuad of candidates) evaluateCandidate(pxQuad, 'A/B');

      // ---- Gerbang akhir: SEMUA strategi (D, A, B, C) wajib lolos validateQuadForWarp ----
      const accepted = [];
      const rejected = [];
      let hint = null;
      const info = {};
      let doc = null;
      try {
        doc = analyzeDocument(srcCanvas);
      } catch {
        doc = null;
      }

      const clampHint = (corners) => {
        const c = corners.map((p) => ({ x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) }));
        return isConvexQuad(c) && !isFullCrop(c) ? c : null;
      };

      function tryAccept(source, normCorners, score, opts) {
        if (!doc) return false;
        const docQuad = normCorners.map((p) => normToDocPx(p, doc));
        const res = validateQuadForWarp(docQuad, doc, opts);
        info[source] = { ok: res.ok, reason: res.reason, metrics: res.metrics };
        if (res.ok) {
          accepted.push({ source, corners: normCorners, score });
          return true;
        }
        rejected.push({ source, corners: normCorners, score });
        return false;
      }

      if (doc) {
        // Strategi D: kotak sejajar garis dokumen (tahan miring besar & tepi keluar frame)
        try {
          const dq = buildOrientedQuad(doc);
          if (dq) {
            const normCorners = dq.quad.map((p) => docPxToNorm(p, doc));
            const ok = tryAccept('D', normCorners, 10, {
              skipSides: { top: true, right: true, bottom: true, left: true }
            });
            info.D.sides = Object.fromEntries(Object.entries(dq.sides).map(([k, v]) => [k, v.visible]));
            if (!ok) hint = clampHint(normCorners);
          } else {
            info.D = { ok: false, reason: doc.orient && doc.orient.ok ? 'kotak-tidak-terbentuk' : 'orientasi-tidak-yakin' };
          }
        } catch {
          info.D = { ok: false, reason: 'error' };
        }
        info.orient = doc.orient;

        // Strategi A/B: tepi kertas di atas latar kontras (setelah lolos gate Pass 1)
        confidentList.sort((a, b) => b.score - a.score);
        for (const cand of confidentList.slice(0, 3)) {
          tryAccept(cand.source || 'A/B', cand.corners, cand.score, {});
        }

        // Pass 2: Strategi C — garis lurus terarah. TIDAK lagi bypass: harus lolos gate Pass 1
        // yang sama + validateQuadForWarp seperti strategi lain.
        if (accepted.length === 0) {
          const gridQuad = detectLineGridQuad(blurred, absGx, absGy, mag, meanMag, w, h);
          if (gridQuad) {
            const before = confidentList.length;
            const gPx = gridQuad.map((p) => ({ x: p.x * (w - 1), y: p.y * (h - 1) }));
            evaluateCandidate(gPx, 'C');
            if (confidentList.length > before) {
              tryAccept('C', gridQuad, 1, {});
            } else {
              info.C = { ok: false, reason: 'gagal-gate-kepercayaan' };
              if (!hint) hint = clampHint(gridQuad);
            }
          }
        }
      }

      const paperInfo = doc ? { paper: doc.paper, w: doc.w, h: doc.h, sw: doc.sw, sh: doc.sh } : null;
      if (accepted.length > 0) {
        accepted.sort((a, b) => b.score - a.score);
        return { confident: true, corners: accepted[0].corners, candidates: accepted, paperInfo, info };
      }
      if (!hint && bestFallback) hint = bestFallback.corners;
      if (!hint && rejected.length > 0) hint = clampHint(rejected[0].corners);
      return { confident: false, corners: hint, candidates: [], info };
    } catch {
      return { confident: false, corners: null, candidates: [] };
    }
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
   * Normalisasi pencahayaan lokal untuk mode Scan Otomatis:
   * mengestimasi warna kertas lokal pada grid kecil (~48px) dengan max-filter 5x5 + rata-rata 3x3,
   * lalu membagi tiap piksel terhadap latar lokal agar bayangan menghilang menjadi putih bersih,
   * tulisan tetap tajam, dan warna penting (seperti header kuning) tetap terbaca.
   */
  function applyAutoScanIllumination(canvas, brightness, contrast) {
    const w = canvas.width;
    const h = canvas.height;
    const ctx = canvas.getContext('2d');
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;

    const bgScale = Math.min(1, 48 / Math.max(w, h));
    const bw = Math.max(8, Math.round(w * bgScale));
    const bh = Math.max(8, Math.round(h * bgScale));
    const bgCanvas = document.createElement('canvas');
    bgCanvas.width = bw;
    bgCanvas.height = bh;
    const bgCtx = bgCanvas.getContext('2d');
    bgCtx.drawImage(canvas, 0, 0, bw, bh);
    const bgRaw = bgCtx.getImageData(0, 0, bw, bh).data;

    const maxR = new Float32Array(bw * bh);
    const maxG = new Float32Array(bw * bh);
    const maxB = new Float32Array(bw * bh);
    const rad = 2;
    for (let y = 0; y < bh; y++) {
      const y0 = Math.max(0, y - rad);
      const y1 = Math.min(bh - 1, y + rad);
      for (let x = 0; x < bw; x++) {
        const x0 = Math.max(0, x - rad);
        const x1 = Math.min(bw - 1, x + rad);
        let mr = 0;
        let mg = 0;
        let mb = 0;
        for (let yy = y0; yy <= y1; yy++) {
          for (let xx = x0; xx <= x1; xx++) {
            const p = (yy * bw + xx) * 4;
            if (bgRaw[p] > mr) mr = bgRaw[p];
            if (bgRaw[p + 1] > mg) mg = bgRaw[p + 1];
            if (bgRaw[p + 2] > mb) mb = bgRaw[p + 2];
          }
        }
        const idx = y * bw + x;
        maxR[idx] = Math.max(60, mr);
        maxG[idx] = Math.max(60, mg);
        maxB[idx] = Math.max(60, mb);
      }
    }

    const bgR = new Float32Array(bw * bh);
    const bgG = new Float32Array(bw * bh);
    const bgB = new Float32Array(bw * bh);
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= bh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= bw) continue;
            const idx = yy * bw + xx;
            sr += maxR[idx];
            sg += maxG[idx];
            sb += maxB[idx];
            cnt++;
          }
        }
        const idx = y * bw + x;
        bgR[idx] = sr / cnt;
        bgG[idx] = sg / cnt;
        bgB[idx] = sb / cnt;
      }
    }

    const scaleX = (bw - 1) / Math.max(1, w - 1);
    const scaleY = (bh - 1) / Math.max(1, h - 1);
    const userBright = brightness * 2.2;
    const cVal = clamp(contrast, -90, 95) * 2.55;
    const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));
    const hasUserAdj = brightness !== 0 || contrast !== 0;

    for (let y = 0; y < h; y++) {
      const gy = y * scaleY;
      const gy0 = Math.floor(gy);
      const gy1 = gy0 + 1 < bh ? gy0 + 1 : bh - 1;
      const fy = gy - gy0;
      const rowOff = y * w * 4;
      const r0 = gy0 * bw;
      const r1 = gy1 * bw;

      for (let x = 0; x < w; x++) {
        const gx = x * scaleX;
        const gx0 = Math.floor(gx);
        const gx1 = gx0 + 1 < bw ? gx0 + 1 : bw - 1;
        const fx = gx - gx0;

        const i00 = r0 + gx0;
        const i10 = r0 + gx1;
        const i01 = r1 + gx0;
        const i11 = r1 + gx1;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;

        const lr = bgR[i00] * w00 + bgR[i10] * w10 + bgR[i01] * w01 + bgR[i11] * w11;
        const lg = bgG[i00] * w00 + bgG[i10] * w10 + bgG[i01] * w01 + bgG[i11] * w11;
        const lb = bgB[i00] * w00 + bgB[i10] * w10 + bgB[i01] * w01 + bgB[i11] * w11;

        const p = rowOff + x * 4;
        let r = (d[p] / lr) * 255;
        let g = (d[p + 1] / lg) * 255;
        let b = (d[p + 2] / lb) * 255;

        // Tarik white-point (228 -> 255) & black-point (22 -> 0) agar latar putih bersih
        r = clamp(((r - 22) / (228 - 22)) * 255, 0, 255);
        g = clamp(((g - 22) / (228 - 22)) * 255, 0, 255);
        b = clamp(((b - 22) / (228 - 22)) * 255, 0, 255);

        // Pertegas tinta/garis gelap tanpa memudarkan warna terang seperti header kuning
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum < 210) {
          const darkFactor = 0.88 + 0.12 * (lum / 210);
          r *= darkFactor;
          g *= darkFactor;
          b *= darkFactor;
        }

        if (hasUserAdj) {
          r = cFactor * (r + userBright - 128) + 128;
          g = cFactor * (g + userBright - 128) + 128;
          b = cFactor * (b + userBright - 128) + 128;
        }

        d[p] = clamp(r, 0, 255);
        d[p + 1] = clamp(g, 0, 255);
        d[p + 2] = clamp(b, 0, 255);
      }
    }

    ctx.putImageData(imgData, 0, 0);
  }

  /**
   * Terapkan filter warna (Scan Otomatis / Asli / Grayscale / Hitam-Putih / Kontras Tinggi)
   * serta slider kecerahan & kontras langsung pada piksel canvas.
   */
  function applyImageAdjustments(canvas, filter, brightness, contrast) {
    if (filter === 'original' && brightness === 0 && contrast === 0) return;
    if (filter === 'auto') {
      applyAutoScanIllumination(canvas, brightness, contrast);
      return;
    }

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
      autoCrop: Boolean(page.autoCrop),
      detectedCorners: Array.isArray(page.detectedCorners) && page.detectedCorners.length === 4
        ? cloneCorners(page.detectedCorners)
        : null,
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

  async function saveSessionMetaToStorage() {
    const db = await openDatabase();
    if (!db) return;
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_META], 'readwrite');
        tx.objectStore(STORE_META).put({
          key: META_SESSION_KEY,
          filename: String(els.pdfFilename.value || ''),
          compressionPreset: state.compressionPreset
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
      if (savedMeta && savedMeta.compressionPreset && PDF_COMPRESSION_PRESETS[savedMeta.compressionPreset]) {
        state.compressionPreset = savedMeta.compressionPreset;
        syncCompressionUI();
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
            autoCrop: Boolean(rec.autoCrop),
            detectedCorners: Array.isArray(rec.detectedCorners) && rec.detectedCorners.length === 4
              ? cloneCorners(rec.detectedCorners)
              : null,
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

  function renderPageForPdfExport(dataUrl, maxEdge, quality) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const srcW = img.naturalWidth || img.width;
        const srcH = img.naturalHeight || img.height;
        if (!srcW || !srcH) {
          reject(new Error('Dimensi gambar halaman tidak valid'));
          return;
        }
        const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
        const outW = Math.max(1, Math.round(srcW * scale));
        const outH = Math.max(1, Math.round(srcH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, outW, outH);
        ctx.drawImage(img, 0, 0, outW, outH);

        resolve({
          dataUrl: canvas.toDataURL('image/jpeg', quality),
          width: outW,
          height: outH
        });
      };
      img.onerror = () => reject(new Error('Gagal memuat gambar halaman untuk export PDF'));
      img.src = dataUrl;
    });
  }

  function downloadBlob(blob, filename) {
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 4000);
  }

  async function handleExportPdf() {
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

    const preset =
      PDF_COMPRESSION_PRESETS[state.compressionPreset] ||
      PDF_COMPRESSION_PRESETS[DEFAULT_COMPRESSION_PRESET];

    const baseName = sanitizeFilename(els.pdfFilename.value);
    const finalName = `${baseName}.pdf`;
    els.pdfFilename.value = baseName;
    saveSessionMetaToStorage();

    setLoading(true, `Membuat PDF (${state.pages.length} halaman)...`);
    els.btnExportPdf.disabled = true;

    try {
      await nextFrame();
      const { jsPDF } = window.jspdf;
      let doc = null;
      const margin = 5;

      for (let idx = 0; idx < state.pages.length; idx++) {
        setLoading(
          true,
          `Mengompresi & menyusun PDF (${idx + 1}/${state.pages.length})...`
        );
        await nextFrame();

        const page = state.pages[idx];
        const rendered = await renderPageForPdfExport(
          page.processedDataUrl,
          preset.maxEdge,
          preset.quality
        );

        const orientation = rendered.width > rendered.height ? 'landscape' : 'portrait';
        if (!doc) {
          doc = new jsPDF({
            orientation,
            unit: 'mm',
            format: 'a4',
            compress: true
          });
        } else {
          doc.addPage('a4', orientation);
        }

        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        const maxW = pageW - margin * 2;
        const maxH = pageH - margin * 2;

        const imgRatio = rendered.width / rendered.height;
        let drawW = maxW;
        let drawH = drawW / imgRatio;

        if (drawH > maxH) {
          drawH = maxH;
          drawW = drawH * imgRatio;
        }

        const x = (pageW - drawW) / 2;
        const y = (pageH - drawH) / 2;
        doc.addImage(rendered.dataUrl, 'JPEG', x, y, drawW, drawH, undefined, 'FAST');
      }

      const pdfBlob = doc.output('blob');
      const sizeLabel = formatFileSize(pdfBlob.size);
      downloadBlob(pdfBlob, finalName);

      showBanner(
        `PDF berhasil dibuat dan diunduh: ${finalName} (${sizeLabel})`,
        'success',
        6000
      );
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
  }

  init();
})();
