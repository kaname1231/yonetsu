import { NonoVrmStage } from '../vrm-stage.js';

let voices = [];
let diveMode = 'stayup'; // 'stayup'（夜更かし・作業用） | 'soine'（添い寝・睡眠用）
let renderMode = '3d';   // '3d'（VRM） | '2d'（ドアップ・クロスフェードスライドショー）
let vrmReady = false;
let voiceIdx = -1;
let heartCount = 1;
let sceneIdx = 0;
let vrmStage = null;

// 2Dクロスフェード・スライドショー制御
let activeSlideSlot = 'A';
let slide2dTimer = null;
let slide2dIdx = 0;
let stillLockUntil = 0;

// Web Audio API リップシンク用
let audioCtx = null;
let analyser = null;
let dataArray = null;
let activeAudio = null;
let mediaSourceNode = null;
let lipSyncRaf = null;

const scenes = [
  { key: 'moon', label: '満月の夜空', img: '../assets/images/bg-moon-sky.jpg', filterClass: 'dive-moon-filter' },
  { key: 'room', label: '夜更かしの部屋', img: '../assets/images/bg-room.jpg', filterClass: 'dive-room-filter' },
  { key: 'lounge', label: '静かな談話室', img: '../assets/images/bg-lounge.jpg', filterClass: 'dive-room-filter' },
  { key: 'sakura', label: '月夜の桜並木', img: '../assets/images/bg-sakura.jpg', filterClass: 'dive-room-filter' },
];

// 2Dモード用スライドショーリスト（夜更かし：あにゅ厳選8枚 / 添い寝：26-6-21 270度回転ドアップ10枚）
const SLIDESHOW_2D = {
  stayup: [
    '../assets/images/dive2d/stay-03-hair.webp',
    '../assets/images/dive2d/stay-01-think.webp',
    '../assets/images/dive2d/stay-04-clasp.webp',
    '../assets/images/dive2d/stay-02-glance.webp',
    '../assets/images/dive2d/stay-06-listen.webp',
    '../assets/images/dive2d/stay-05-lean.webp',
    '../assets/images/dive2d/stay-07-stretch.webp',
    '../assets/images/dive2d/stay-08-shy.webp',
  ],
  soine: [
    '../assets/images/dive2d/soine-01-open.webp',
    '../assets/images/dive2d/soine-02-smile.webp',
    '../assets/images/dive2d/soine-04-close.webp',
    '../assets/images/dive2d/soine-05-up-open.webp',
    '../assets/images/dive2d/soine-06-up-close.webp',
    '../assets/images/dive2d/soine-07-finger-wink.webp',
    '../assets/images/dive2d/soine-08-finger-open.webp',
    '../assets/images/dive2d/soine-09-finger-close.webp',
    '../assets/images/dive2d/soine-10-gaze-open.webp',
    '../assets/images/dive2d/soine-11-gaze-close.webp',
  ],
};

const sheetTitles = {
  sleep: '💤 おやすみボイス ＆ 添い寝ASMR',
  song: '🎵 歌ってみた ＆ 耐久歌枠',
  story: '📖 朗読 ＆ ノベルゲーム実況',
  sns: '🌕 深月DIVE - あにゅらす SNS',
};

// Modern Web Guidance 準拠: トップレイヤー開閉＆フォールバック
let supportsDisplayTransition;
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) return false;
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

async function closeTopLayer(dialog) {
  if (!dialog.open) return;
  if (!(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay())) {
    dialog.setAttribute('data-closing', '');
    const anims = dialog.getAnimations({ subtree: true });
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 450)),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  dialog.close();
}

function setupDialogFallbacks() {
  const dialogs = document.querySelectorAll('dialog[closedby="any"]');
  const outside = (e, d) => {
    const r = d.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of dialogs) {
    dialog.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      closeTopLayer(dialog);
    });
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) closeTopLayer(dialog);
      });
    }
  }
}

function updateClockHud() {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map((p) => [p.type, p.value]));
  document.getElementById('hudClock').textContent = `${parts.hour}:${parts.minute}`;
}

function getModeVoices() {
  const list = voices.filter((v) => v.mode === diveMode);
  return list.length > 0 ? list : voices;
}

function applySceneFilter() {
  const bgImg = document.getElementById('sceneImg');
  const sc = scenes[sceneIdx];
  bgImg.classList.remove('dive-moon-filter', 'dive-room-filter', 'dive-soine-filter');
  bgImg.classList.add(sc.filterClass);
  if (diveMode === 'soine') {
    bgImg.classList.add('dive-soine-filter');
  }
}

// ============================================================
// 2Dドアップ・クロスフェードスライドショー
// ============================================================
function crossfade2dStill(src, { immediate = false, lockMs = 0 } = {}) {
  if (!src) return;
  const slideA = document.getElementById('slide2dA');
  const slideB = document.getElementById('slide2dB');
  const imgA = document.getElementById('still2dImgA');
  const imgB = document.getElementById('still2dImgB');
  if (!slideA || !slideB || !imgA || !imgB) return;

  const currentImg = activeSlideSlot === 'A' ? imgA : imgB;
  if (currentImg.getAttribute('src') === src) {
    if (lockMs > 0) stillLockUntil = Date.now() + lockMs;
    return;
  }

  if (immediate) {
    currentImg.src = src;
    if (lockMs > 0) stillLockUntil = Date.now() + lockMs;
    return;
  }

  const nextSlot = activeSlideSlot === 'A' ? 'B' : 'A';
  const nextSlide = nextSlot === 'A' ? slideA : slideB;
  const prevSlide = activeSlideSlot === 'A' ? slideA : slideB;
  const nextImg = nextSlot === 'A' ? imgA : imgB;

  const swap = () => {
    nextSlide.classList.add('is-visible');
    prevSlide.classList.remove('is-visible');
    activeSlideSlot = nextSlot;
  };

  nextImg.src = src;
  if (nextImg.complete) {
    requestAnimationFrame(swap);
  } else {
    nextImg.onload = () => swap();
  }

  if (lockMs > 0) {
    stillLockUntil = Date.now() + lockMs;
  }
}

function pulse2dNod() {
  const stage2d = document.getElementById('stage2d');
  if (!stage2d) return;
  stage2d.classList.add('is-nod');
  setTimeout(() => stage2d.classList.remove('is-nod'), 300);
}

function start2dSlideshow() {
  clearInterval(slide2dTimer);
  if (renderMode !== '2d') return;

  const intervalMs = diveMode === 'soine' ? 4600 : 5600;
  slide2dTimer = setInterval(() => {
    if (renderMode !== '2d') return;
    if (Date.now() < stillLockUntil) return;
    const list = SLIDESHOW_2D[diveMode] || SLIDESHOW_2D.stayup;
    slide2dIdx = (slide2dIdx + 1) % list.length;
    crossfade2dStill(list[slide2dIdx]);
  }, intervalMs);
}

function sync2dStageVisual() {
  const stage2d = document.getElementById('stage2d');
  const vrmCanvas = document.getElementById('vrmCanvas');
  const btn = document.getElementById('renderModeBtn');

  stage2d.classList.toggle('is-soine', diveMode === 'soine');

  if (renderMode === '2d') {
    stage2d.classList.add('is-active');
    vrmCanvas.style.opacity = '0';
    vrmStage?.setActive(false);
    btn.textContent = '2D ⇄ 3D';
    btn.className = 'lp-hud h-11 px-3 rounded-2xl text-xs font-semibold text-white bg-teal-500/35 hover:bg-teal-500/50 transition cursor-pointer border-teal-200/60';
    stillLockUntil = 0;
    slide2dIdx = 0;
    const list = SLIDESHOW_2D[diveMode] || SLIDESHOW_2D.stayup;
    crossfade2dStill(list[0], { immediate: true });
    start2dSlideshow();
  } else {
    stage2d.classList.remove('is-active');
    clearInterval(slide2dTimer);
    vrmCanvas.style.opacity = '';
    vrmStage?.setActive(true);
    btn.textContent = vrmReady ? '3D ⇄ 2D' : '3D読込中…';
    btn.className = 'lp-hud h-11 px-3 rounded-2xl text-xs font-semibold text-teal-100 hover:bg-white/15 transition cursor-pointer border-teal-200/35';
  }
}

function toggleRenderMode(e) {
  e?.stopPropagation();
  renderMode = renderMode === '3d' ? '2d' : '3d';
  sync2dStageVisual();
}

function toggleDiveMode(e) {
  e?.stopPropagation();
  diveMode = diveMode === 'stayup' ? 'soine' : 'stayup';
  voiceIdx = -1;
  stillLockUntil = 0;

  if (activeAudio && !activeAudio.paused) {
    activeAudio.pause();
    vrmStage?.setMouthLevel(0);
    const wave = document.getElementById('voiceWave');
    wave.classList.add('hidden');
    wave.classList.remove('inline-flex');
    const hint = document.getElementById('voiceHint');
    if (hint) hint.textContent = '🔊';
  }

  const btn = document.getElementById('diveModeBtn');
  const card = document.getElementById('dialogueCard');

  if (diveMode === 'soine') {
    btn.textContent = '💤 添い寝モード ⇄';
    btn.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-indigo-500/40 hover:bg-indigo-500/55 border border-indigo-200/60 text-white transition cursor-pointer whitespace-nowrap';
    card.style.borderColor = 'rgba(165, 180, 252, 0.6)';
    document.getElementById('hudLoc').textContent = '添い寝・安眠モード';
    document.getElementById('hudTemp').textContent = '安眠 37.4℃';
    document.getElementById('dialogueText').textContent =
      '「ほら、もっとそばにおいで。……タップしたら添い寝ボイス囁いてあげるね💤」';
  } else {
    btn.textContent = '🌙 夜更かしモード ⇄';
    btn.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-teal-500/25 hover:bg-teal-500/40 border border-teal-200/45 text-teal-50 transition cursor-pointer whitespace-nowrap';
    card.style.borderColor = 'rgba(94, 234, 212, 0.35)';
    document.getElementById('hudLoc').textContent = scenes[sceneIdx].label;
    document.getElementById('hudTemp').textContent = '静寂 36.8℃';
    document.getElementById('dialogueText').textContent =
      '「おかえりなさい。今日も一日、おつあにゅ🌕（タップで声が聴けるよ）」';
  }

  applySceneFilter();
  vrmStage?.setDivePoseMode(diveMode);
  sync2dStageVisual();
}

function ensureAudioAnalyser(audioEl) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  if (!audioCtx) {
    audioCtx = new Ctx();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.65;
    dataArray = new Uint8Array(analyser.fftSize);
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  if (!mediaSourceNode) {
    mediaSourceNode = audioCtx.createMediaElementSource(audioEl);
    mediaSourceNode.connect(analyser);
    analyser.connect(audioCtx.destination);
  }
}

function startLipSyncLoop() {
  cancelAnimationFrame(lipSyncRaf);
  const tick = () => {
    if (!activeAudio || activeAudio.paused || activeAudio.ended) {
      vrmStage?.setMouthLevel(0);
      document.getElementById('voiceWave').classList.add('hidden');
      document.getElementById('voiceWave').classList.remove('inline-flex');
      return;
    }
    if (analyser && dataArray) {
      analyser.getByteTimeDomainData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) {
        const v = (dataArray[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / dataArray.length);
      const level = Math.min(1, Math.max(0, rms - 0.015) * 9.5);
      vrmStage?.setMouthLevel(level);
    }
    lipSyncRaf = requestAnimationFrame(tick);
  };
  lipSyncRaf = requestAnimationFrame(tick);
}

function talkToAnnulus(event) {
  const pool = getModeVoices();
  if (pool.length === 0) return;

  voiceIdx = (voiceIdx + 1) % pool.length;
  heartCount++;
  const item = pool[voiceIdx];

  document.getElementById('dialogueText').textContent = item.text;
  document.getElementById('hudTemp').textContent = item.temp || '静寂 36.8℃';
  document.getElementById('loveHeart').textContent = `${diveMode === 'soine' ? '💤' : '🌕'} × ${heartCount}`;
  vrmStage?.setExpression(item.expression || 'happy', 10000);

  if (renderMode === '2d') {
    if (item.still) {
      crossfade2dStill(item.still, { lockMs: 7500 });
    }
    pulse2dNod();
  }

  if (event && typeof event.clientX === 'number' && event.clientX > 0) {
    const canvas = document.getElementById('mobileCanvas');
    const rect = canvas.getBoundingClientRect();
    const el = document.createElement('span');
    el.className = 'tap-heart text-teal-200 text-lg font-bold';
    el.textContent = diveMode === 'soine' ? '💤' : '✨';
    el.style.left = `${event.clientX - rect.left}px`;
    el.style.top = `${event.clientY - rect.top}px`;
    canvas.appendChild(el);
    setTimeout(() => el.remove(), 1050);
  }

  if (item.file) {
    if (!activeAudio) {
      activeAudio = new Audio();
      activeAudio.crossOrigin = 'anonymous';
      activeAudio.addEventListener('ended', () => {
        vrmStage?.setMouthLevel(0);
        document.getElementById('voiceWave').classList.add('hidden');
        document.getElementById('voiceWave').classList.remove('inline-flex');
        const hint = document.getElementById('voiceHint');
        if (hint) hint.textContent = '🔊';
        if (renderMode === '2d') {
          stillLockUntil = 0;
        }
      });
    }
    try { ensureAudioAnalyser(activeAudio); } catch (_) {}
    activeAudio.pause();
    activeAudio.src = item.file;
    activeAudio.currentTime = 0;
    activeAudio.play().then(() => {
      const wave = document.getElementById('voiceWave');
      wave.classList.remove('hidden');
      wave.classList.add('inline-flex');
      const hint = document.getElementById('voiceHint');
      if (hint) hint.textContent = '再生中';
      startLipSyncLoop();
    }).catch(() => {});
  }
}

function initVrm() {
  const vrmCanvas = document.getElementById('vrmCanvas');
  const btn = document.getElementById('renderModeBtn');

  vrmStage = new NonoVrmStage(vrmCanvas, {
    onProgress: (pct) => {
      if (renderMode === '3d') btn.textContent = `3D ${pct}%`;
    },
    onReady: () => {
      vrmReady = true;
      vrmCanvas.classList.add('is-ready');
      if (renderMode === '3d') {
        btn.textContent = '3D ⇄ 2D';
      }
      if (diveMode === 'soine') {
        vrmStage.setDivePoseMode('soine');
      }
    },
    onError: () => {
      renderMode = '2d';
      sync2dStageVisual();
    },
  });

  vrmStage.load('../assets/vrm/annulus.vrm', {
    stayupPoseUrl: '../assets/poses/annulus-stayup.pose.json',
    poseUrl: '../assets/poses/annulus-summer.pose.json',
    initialMode: 'dive-stayup',
  }).catch(() => {});

  const mobileCanvas = document.getElementById('mobileCanvas');
  const updatePointer = (x, y) => {
    const r = mobileCanvas.getBoundingClientRect();
    vrmStage?.setPointerNormalized(((x - r.left) / r.width) * 2 - 1, -(((y - r.top) / r.height) * 2 - 1));
  };
  mobileCanvas.addEventListener('pointermove', (e) => updatePointer(e.clientX, e.clientY));
  mobileCanvas.addEventListener('pointerdown', (e) => updatePointer(e.clientX, e.clientY));
  mobileCanvas.addEventListener('pointerleave', () => vrmStage?.setPointerNormalized(0, 0));
}

async function loadNotice() {
  try {
    const res = await fetch('./data/notice.json');
    if (!res.ok) return;
    const n = await res.json();
    const el = document.getElementById('noticeBanner');
    if (n?.enabled && n?.text) {
      document.getElementById('noticeLabel').textContent = n.label || 'お知らせ';
      document.getElementById('noticeText').textContent = n.text;
      el.href = n.url || '#';
      el.classList.remove('hidden');
      el.classList.add('flex');
    }
  } catch (_) {}
}

function bindEvents() {
  const sheetDialog = document.getElementById('sheetDialog');

  document.querySelectorAll('[data-open-sheet]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.openSheet;
      document.querySelectorAll('.sheet-pane').forEach((p) => p.classList.add('hidden'));
      document.getElementById(`pane-${name}`)?.classList.remove('hidden');
      document.getElementById('sheetTitle').textContent = sheetTitles[name] || '深月DIVE';
      if (!sheetDialog.open) sheetDialog.showModal();
    });
  });

  document.getElementById('sheetCloseBtn').addEventListener('click', () => closeTopLayer(sheetDialog));
  document.getElementById('diveModeBtn').addEventListener('click', toggleDiveMode);
  document.getElementById('renderModeBtn').addEventListener('click', toggleRenderMode);

  document.getElementById('sceneCycleBtn').addEventListener('click', () => {
    sceneIdx = (sceneIdx + 1) % scenes.length;
    const sc = scenes[sceneIdx];
    document.getElementById('sceneImg').src = sc.img;
    document.getElementById('outerBlurBg').src = sc.img;
    applySceneFilter();
    if (diveMode === 'stayup') {
      document.getElementById('hudLoc').textContent = sc.label;
    }
  });

  const stage = document.getElementById('characterStage');
  const dlg = document.getElementById('dialogueCard');
  stage.addEventListener('click', talkToAnnulus);
  dlg.addEventListener('click', talkToAnnulus);
}

async function boot() {
  setupDialogFallbacks();
  bindEvents();
  updateClockHud();
  setInterval(updateClockHud, 15000);

  // スライドショー先頭カットを先読みしてクロスフェードを滑らかに
  [...SLIDESHOW_2D.stayup.slice(0, 3), ...SLIDESHOW_2D.soine.slice(0, 4)].forEach((src) => {
    const img = new Image();
    img.src = src;
  });

  try {
    const res = await fetch('./data/voices.json');
    if (res.ok) voices = await res.json();
  } catch (_) {}

  loadNotice();
  initVrm();
}

boot();
