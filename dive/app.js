import { NonoVrmStage } from '../vrm-stage.js';

let voices = [];
let diveMode = 'stayup'; // 'stayup'（夜更かし・作業用） | 'soine'（添い寝・睡眠用）
let renderMode = '3d';   // '3d'（VRM） | '2d'（透過立ち絵＋うとうとまばたき）
let vrmReady = false;
let voiceIdx = -1;
let heartCount = 1;
let sceneIdx = 0;
let vrmStage = null;

// 2D添い寝まばたき制御
let blink2dTimer = null;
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

const STILL_2D = {
  stayIdle: '../assets/images/dive2d/stay-idle.webp',
  soineOpen: '../assets/images/dive2d/soine-open.webp',
  soineHalf: '../assets/images/dive2d/soine-half.webp',
  soineClose: '../assets/images/dive2d/soine-close.webp',
  soineWink: '../assets/images/dive2d/soine-wink.webp',
  soineSmile: '../assets/images/dive2d/soine-smile.webp',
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
// 2D立ち絵モード（うとうとまばたき＆ポーズチェンジ）
// ============================================================
function set2dStill(src, lockMs = 0) {
  const img = document.getElementById('still2dImg');
  if (!img || !src) return;
  if (img.getAttribute('src') !== src) {
    img.src = src;
  }
  if (lockMs > 0) {
    stillLockUntil = Date.now() + lockMs;
  }
}

function pulse2dNod() {
  const stage2d = document.getElementById('stage2d');
  if (!stage2d) return;
  stage2d.classList.add('is-nod');
  setTimeout(() => stage2d.classList.remove('is-nod'), 260);
}

function schedule2dSoineBlink() {
  clearTimeout(blink2dTimer);
  if (renderMode !== '2d' || diveMode !== 'soine') return;

  const delay = 2600 + Math.random() * 2600;
  blink2dTimer = setTimeout(() => {
    if (renderMode !== '2d' || diveMode !== 'soine') return;
    if (Date.now() < stillLockUntil) {
      schedule2dSoineBlink();
      return;
    }
    // 目開け → 半目 → 目閉じ（うとうと） → 半目 → 目開け
    set2dStill(STILL_2D.soineHalf);
    setTimeout(() => {
      if (renderMode !== '2d' || diveMode !== 'soine' || Date.now() < stillLockUntil) return;
      set2dStill(STILL_2D.soineClose);
      setTimeout(() => {
        if (renderMode !== '2d' || diveMode !== 'soine' || Date.now() < stillLockUntil) return;
        set2dStill(STILL_2D.soineHalf);
        setTimeout(() => {
          if (renderMode !== '2d' || diveMode !== 'soine' || Date.now() < stillLockUntil) return;
          set2dStill(STILL_2D.soineOpen);
          schedule2dSoineBlink();
        }, 120);
      }, 340);
    }, 110);
  }, delay);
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
    set2dStill(diveMode === 'soine' ? STILL_2D.soineOpen : STILL_2D.stayIdle);
    if (diveMode === 'soine') {
      schedule2dSoineBlink();
    } else {
      clearTimeout(blink2dTimer);
    }
  } else {
    stage2d.classList.remove('is-active');
    clearTimeout(blink2dTimer);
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
      set2dStill(item.still, 10000);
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
        if (renderMode === '2d' && diveMode === 'soine') {
          stillLockUntil = 0;
          set2dStill(STILL_2D.soineOpen);
          schedule2dSoineBlink();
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
      // 3D非対応端末では自動で2Dモードにフォールバック！
      renderMode = '2d';
      sync2dStageVisual();
    },
  });

  // あにゅらす夏服ポーズ（HAPIHO Pose Studio形式）を添い寝モード用に読み込み！
  vrmStage.load('../assets/vrm/annulus.vrm', {
    poseUrl: '../assets/poses/annulus-summer.pose.json',
    initialMode: 'stayup',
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

  // 2D立ち絵を軽く裏読みしておき、3D⇄2D切替を一瞬にする
  Object.values(STILL_2D).forEach((src) => {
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
