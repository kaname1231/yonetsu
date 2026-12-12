import { NonoVrmStage } from '../vrm-stage.js';

let voices = [];
let diveMode = 'stayup'; // 'stayup'（夜更かし・作業用） | 'soine'（添い寝・睡眠用）
let voiceIdx = -1;
let heartCount = 1;
let sceneIdx = 0;
let vrmStage = null;

// Web Audio API リップシンク用（あとから音声mp3を追加した瞬間から自動口パク対応！）
let audioCtx = null;
let analyser = null;
let dataArray = null;
let activeAudio = null;
let mediaSourceNode = null;
let lipSyncRaf = null;

const scenes = [
  { key: 'room', label: '夜更かしの部屋', img: '../assets/images/bg-room.jpg' },
  { key: 'lounge', label: '静かな談話室', img: '../assets/images/bg-lounge.jpg' },
  { key: 'sakura', label: '月夜の桜並木', img: '../assets/images/bg-sakura.jpg' },
];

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

function toggleDiveMode(e) {
  e?.stopPropagation();
  diveMode = diveMode === 'stayup' ? 'soine' : 'stayup';
  voiceIdx = -1;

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
  const bgImg = document.getElementById('sceneImg');

  if (diveMode === 'soine') {
    btn.textContent = '💤 添い寝モード ⇄';
    btn.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-indigo-500/40 hover:bg-indigo-500/55 border border-indigo-200/60 text-white transition cursor-pointer whitespace-nowrap';
    card.style.borderColor = 'rgba(165, 180, 252, 0.6)';
    bgImg.classList.remove('dive-room-filter');
    bgImg.classList.add('dive-soine-filter');
    document.getElementById('hudLoc').textContent = '添い寝・安眠モード';
    document.getElementById('hudTemp').textContent = '安眠 37.4℃';
    document.getElementById('dialogueText').textContent =
      '「ほら、もっとそばにおいで。……タップしたら添い寝ボイス囁いてあげるね💤」';
  } else {
    btn.textContent = '🌙 夜更かしモード ⇄';
    btn.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-teal-500/25 hover:bg-teal-500/40 border border-teal-200/45 text-teal-50 transition cursor-pointer whitespace-nowrap';
    card.style.borderColor = 'rgba(94, 234, 212, 0.35)';
    bgImg.classList.remove('dive-soine-filter');
    bgImg.classList.add('dive-room-filter');
    document.getElementById('hudLoc').textContent = scenes[sceneIdx].label;
    document.getElementById('hudTemp').textContent = '静寂 36.8℃';
    document.getElementById('dialogueText').textContent =
      '「おかえりなさい。今日も一日、おつあにゅ🌕（タップで声が聴けるよ）」';
  }

  vrmStage?.setDivePoseMode(diveMode);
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

  // 音声ファイルが登録されていれば実再生＋リップシンク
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
  const statusPill = document.getElementById('vrmStatusPill');

  vrmStage = new NonoVrmStage(vrmCanvas, {
    onProgress: (pct) => { statusPill.textContent = `3D ${pct}%`; },
    onReady: () => {
      vrmCanvas.classList.add('is-ready');
      statusPill.textContent = '3D表示中';
    },
    onError: () => {
      statusPill.textContent = '読込エラー';
    },
  });

  // 最初は「夜更かしモード（作業見守りポーズ）」で起動し、添い寝切替時に寝そべりポーズへ変形！
  vrmStage.load('../assets/vrm/annulus.vrm', {
    poseUrl: '../assets/poses/nesoberi.pose.json',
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

  document.getElementById('sceneCycleBtn').addEventListener('click', () => {
    sceneIdx = (sceneIdx + 1) % scenes.length;
    const sc = scenes[sceneIdx];
    document.getElementById('sceneImg').src = sc.img;
    document.getElementById('outerBlurBg').src = sc.img;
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

  try {
    const res = await fetch('./data/voices.json');
    if (res.ok) voices = await res.json();
  } catch (_) {}

  loadNotice();
  initVrm();
}

boot();
