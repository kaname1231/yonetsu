import { NonoVrmStage } from './vrm-stage.js';

// ============================================================
// 状態管理
// ============================================================
let videoId = 'rQP-kYv1acQ';
let episodes = [];
let voices = [];
let dailyVoices = { byDate: {}, byDay: {} }; // 日替わりボイス（daily-voices.json）
let currentDay = 12;
let liveDay = 12; // JST 23時基準の「今夜」

// 作者テスト用URLパラメータ（?day=15 / ?date=12-25）
const urlParams = new URLSearchParams(location.search);
const dayOverride = (() => {
  const n = Number(urlParams.get('day'));
  return Number.isInteger(n) && n >= 1 && n <= 25 ? n : null;
})();
const dateOverride = (() => {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(urlParams.get('date') || '');
  if (!m) return null;
  const mm = Number(m[1]);
  const dd = Number(m[2]);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  return { month: mm, day: dd, key: `${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}` };
})();
let currentFilter = 'all';
let sceneIdx = 0;
let voiceIdx = -1;
let loveCount = 1;
let vrmMode = '3d'; // '3d' | '2d'
let relMode = 'kouhai'; // 'kouhai' | 'girlfriend'
let vrmStage = null;

// Web Audio API リップシンク用
let audioCtx = null;
let analyser = null;
let dataArray = null;
let activeAudio = null;
let mediaSourceNode = null;
let lipSyncRaf = null;

const scenes = [
  { key: 'room', label: '先輩の部屋', img: './assets/images/bg-room.jpg', video: false, petals: false },
  { key: 'lounge', label: '夜の談話室', img: './assets/images/bg-lounge.jpg', video: false, petals: false },
  { key: 'sakura', label: '約束の夜桜', img: './assets/images/bg-sakura.jpg', video: false, petals: true },
  { key: 'hanabi', label: '夏の花火', img: '', video: true, petals: false },
];

const sheetTitles = {
  call: '📞 23時の通話ログ（全25話）',
  records: '💬 夏の記憶（夜熱ディスコード）',
  uraaka: '🔒 佐倉乃々｜@23時の記録帳（裏垢）',
  album: '🎬 映像・秘蔵パッケージ＆設定資料',
  dive: '🌕 乃々ちゃんのおすすめ：深月DIVE',
};

// ============================================================
// Modern Web Guidance 準拠: トップレイヤー開閉ヘルパー＆フォールバック
// ============================================================
let supportsDisplayTransition;
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

async function closeTopLayer(dialog) {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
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
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      closeTopLayer(dialog);
    });

    if (!('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) closeTopLayer(dialog);
      });
    }
  }
}

// prefers-reduced-motion の動画再生同期
function setupReducedMotionVideos() {
  const query = window.matchMedia('(prefers-reduced-motion: reduce)');
  const sync = (reduced) => {
    for (const v of document.querySelectorAll('video[autoplay]')) {
      if (reduced) {
        v.removeAttribute('autoplay');
        v.pause();
      }
    }
  };
  sync(query.matches);
  query.addEventListener('change', (e) => sync(e.matches));
}

// ============================================================
// JSTリアルタイム時計 ＆ 12/1〜12/25 自動話数判定
// ============================================================
function getJstNow() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  return {
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: parts.minute,
  };
}

function updateClockHud() {
  const jst = getJstNow();
  const hh = String(jst.hour).padStart(2, '0');
  document.getElementById('hudClock').textContent = `${hh}:${jst.minute}`;
  const isYonetsuHour = jst.hour === 23 || jst.hour < 3;
  const lamp = document.getElementById('liveLamp');
  lamp.className = isYonetsuHour
    ? 'w-2 h-2 rounded-full bg-rose-400 call-pulse'
    : 'w-1.5 h-1.5 rounded-full bg-amber-300';
}

function resolveInitialDay() {
  if (dayOverride) return dayOverride;
  if (dateOverride) {
    // ?date=12-25 のみ指定時は「その日の23時以降」として話数を決める
    if (dateOverride.month === 12) return Math.max(1, Math.min(25, dateOverride.day));
    return 12;
  }
  const jst = getJstNow();
  if (jst.month === 12) {
    // 毎晩23時更新に合わせて、0:00〜22:59は前日23時公開回を「最新の夜」として表示
    const activeDay = jst.hour >= 23 ? jst.day : jst.day - 1;
    if (activeDay >= 1 && activeDay <= 25) return activeDay;
    if (activeDay > 25) return 25;
    return 1;
  }
  return 12;
}

// ============================================================
// 話数リスト ＆ タイムスタンプ直通
// ============================================================
function ytUrl(sec) {
  return `https://youtu.be/${videoId}?t=${sec}`;
}

// 毎晩JST 23:00を跨いだら「今夜」を繰り上げる（スライダー操作中の別日表示は尊重）
function checkNightRollover() {
  if (dayOverride || dateOverride) return;
  const next = resolveInitialDay();
  if (next === liveDay) return;
  const wasOnLive = currentDay === liveDay;
  liveDay = next;
  if (wasOnLive) setDay(next);
}

function setDay(dayNum) {
  currentDay = Math.max(1, Math.min(25, Number(dayNum) || 12));
  // 日付が変わったら、その日の日替わりボイスが1タップ目で聴けるようにリセット
  voiceIdx = -1;
  setDailyBadge(null);
  const ep = episodes.find((e) => e.id === currentDay) || episodes[11];
  if (!ep) return;

  const rem = 25 - currentDay;
  document.getElementById('hudDate').textContent = `12/${currentDay}`;
  document.getElementById('hudCountdown').textContent = rem > 0 ? `あと${rem}夜` : '今夜完結！';
  document.getElementById('pillEpisode').textContent = `今夜：${ep.title}`;
  document.getElementById('callDayLabel').textContent = `12/${currentDay} 今夜の通話`;
  document.getElementById('callTsLabel').textContent = `${ep.ts}〜`;
  document.getElementById('callEpTitle').textContent = ep.title;
  document.getElementById('simDayRange').value = String(currentDay);
  document.getElementById('simDayVal').textContent = `12/${currentDay}`;

  const link = document.getElementById('callYtLink');
  link.href = ytUrl(ep.sec);
  link.textContent = `▶ YouTube本編（${ep.ts}〜）へ直通 ↗`;

  renderEpisodes();
}

function renderEpisodes() {
  const container = document.getElementById('epList');
  const items = currentFilter === 'all' ? episodes : episodes.filter((e) => e.chapter === currentFilter);
  container.innerHTML = items
    .map((ep) => {
      const isToday = ep.id === currentDay;
      return `
        <a href="${ytUrl(ep.sec)}" target="_blank" rel="noopener"
           class="flex items-center justify-between gap-2 p-2.5 rounded-xl border transition ${
             isToday ? 'bg-rose-500/25 border-rose-300/60' : 'bg-white/5 border-white/10 hover:bg-white/10'
           }">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 text-xs">
              ${isToday ? '<span class="px-1.5 py-0.5 rounded bg-rose-500 text-white text-[10px] font-bold">今夜</span>' : ''}
              <span class="font-mono text-rose-200">${ep.ts}</span>
              <span class="text-slate-400">作中 ${ep.storyDate}</span>
            </div>
            <p class="text-xs font-medium text-white truncate mt-0.5 mb-0">${ep.title}</p>
          </div>
          <span class="shrink-0 w-8 h-8 rounded-lg bg-rose-500/80 text-white flex items-center justify-center text-xs font-bold">▶</span>
        </a>
      `;
    })
    .join('');
}

// ============================================================
// シーン切替（先輩の部屋／談話室／夜桜／夏の花火アニメ）
// ============================================================
function applyScene() {
  const sc = scenes[sceneIdx];
  document.getElementById('hudLoc').textContent = sc.label;

  const sceneImg = document.getElementById('sceneImg');
  const hanabiVid = document.getElementById('sceneHanabiVideo');
  const outerBg = document.getElementById('outerBlurBg');
  const stageEl = document.getElementById('characterStage');

  if (sc.video) {
    sceneImg.classList.add('hidden');
    hanabiVid.classList.remove('hidden');
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      hanabiVid.play().catch(() => {});
    }
    stageEl.classList.add('opacity-0', 'pointer-events-none');
    vrmStage?.setActive(false);
    document.getElementById('dialogueText').textContent =
      '「浴衣だったのちょっと驚いてたでしょ？ 一瞬声止まってたの、知ってますよ🤭」';
  } else {
    hanabiVid.pause();
    hanabiVid.classList.add('hidden');
    sceneImg.classList.remove('hidden');
    sceneImg.src = sc.img;
    outerBg.src = sc.img;
    stageEl.classList.remove('opacity-0', 'pointer-events-none');
    if (vrmMode === '3d') vrmStage?.setActive(true);
  }

  const petalBox = document.getElementById('petalBox');
  if (sc.petals) {
    petalBox.classList.remove('hidden');
    if (!petalBox.hasChildNodes()) {
      for (let i = 0; i < 14; i++) {
        const p = document.createElement('div');
        p.className = 'petal';
        p.style.left = `${Math.random() * 100}%`;
        p.style.animationDuration = `${5 + Math.random() * 5}s`;
        p.style.animationDelay = `${-Math.random() * 6}s`;
        petalBox.appendChild(p);
      }
    }
  } else {
    petalBox.classList.add('hidden');
  }
}

// ============================================================
// ボイス再生 ＋ VRMリアルタイム口パク＆表情連動
// ============================================================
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
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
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
      const mouth = Math.min(1, rms * 6.5);
      vrmStage?.setMouthLevel(mouth);
    }
    lipSyncRaf = requestAnimationFrame(tick);
  };
  lipSyncRaf = requestAnimationFrame(tick);
}

// 日替わりボイス：byDate[今日のJST MM-DD] ＞ byDay[currentDay]
function getJstDateKey() {
  if (dateOverride) return dateOverride.key;
  const jst = getJstNow();
  return `${String(jst.month).padStart(2, '0')}-${String(jst.day).padStart(2, '0')}`;
}

function getDailyVoices() {
  const matchMode = (v) => {
    const m = v.mode || 'any';
    return m === 'any' || m === relMode;
  };
  const pick = (list) => (Array.isArray(list) ? list.filter((v) => v?.file && matchMode(v)) : []);

  // 実日付枠は「通常アクセスの今夜表示中」または ?date= 指定時のみ（?day= 指定時・スライダー別日時はその話数を優先）
  if (dateOverride || (!dayOverride && currentDay === liveDay)) {
    const byDate = pick(dailyVoices.byDate?.[getJstDateKey()]);
    if (byDate.length > 0) return byDate;
  }
  return pick(dailyVoices.byDay?.[String(currentDay)]);
}

function getModeVoices() {
  const filtered = voices.filter((v) => (v.mode || 'kouhai') === relMode);
  const base = filtered.length > 0 ? filtered : voices;
  const daily = getDailyVoices().map((v) => ({ ...v, isDaily: true }));
  // 日替わりボイスを先頭（1タップ目）に、2タップ目以降は常設ボイスへローテーション
  return [...daily, ...base];
}

function setDailyBadge(item) {
  const el = document.getElementById('dailyBadge');
  if (!el) return;
  if (item?.isDaily) {
    el.textContent = item.badge || '✨今夜のひとこと';
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

function toggleRelationshipMode(e) {
  e?.stopPropagation();
  relMode = relMode === 'kouhai' ? 'girlfriend' : 'kouhai';
  voiceIdx = -1;
  setDailyBadge(null);

  const btn = document.getElementById('relModeBtn');
  const card = document.getElementById('dialogueCard');
  if (relMode === 'girlfriend') {
    btn.textContent = '💗 彼女モード ⇄';
    btn.className = 'px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-500/40 hover:bg-rose-500/55 border border-pink-200/60 text-white transition cursor-pointer whitespace-nowrap';
    card.style.borderColor = 'rgba(244, 114, 182, 0.65)';
    document.getElementById('hudTemp').textContent = '38.0℃';
    document.getElementById('dialogueText').textContent =
      '「先輩、おつかれさま💗 ねぇ、もう少し近くでお話しよ？ 今夜もずっと一緒にいようね」';
  } else {
    btn.textContent = '🎀 後輩モード ⇄';
    btn.className = 'px-2 py-0.5 rounded-full text-[11px] font-semibold bg-white/10 hover:bg-rose-500/30 border border-rose-200/35 text-rose-100 transition cursor-pointer whitespace-nowrap';
    card.style.borderColor = '';
    document.getElementById('hudTemp').textContent = '37.2℃';
    document.getElementById('dialogueText').textContent =
      '「わ、ほんとに繋がったっ……先輩、起きてたんですね。今夜も23時、少しだけお話しましょ？」';
  }

  vrmStage?.setRelationshipMode(relMode);
}

function playNextVoice(event) {
  const pool = getModeVoices();
  if (pool.length === 0) return;

  voiceIdx = (voiceIdx + 1) % pool.length;
  loveCount++;
  const item = pool[voiceIdx];

  document.getElementById('dialogueText').textContent = item.text;
  setDailyBadge(item);
  document.getElementById('hudTemp').textContent = item.temp || (relMode === 'girlfriend' ? '38.1℃' : '37.4℃');
  document.getElementById('loveHeart').textContent = `♡ × ${loveCount}`;
  document.getElementById('voiceHint').textContent = '再生中…';
  document.getElementById('nono2dImg').src = item.fallbackImage || './assets/images/nono-normal.png';

  // VRMの表情連動
  vrmStage?.setExpression(item.expression || 'happy', 5500);

  // タップ位置に小さなハートエフェクト
  if (event && typeof event.clientX === 'number' && event.clientX > 0) {
    const canvas = document.getElementById('mobileCanvas');
    const rect = canvas.getBoundingClientRect();
    const el = document.createElement('span');
    el.className = 'tap-heart text-rose-300 text-lg font-bold';
    el.textContent = relMode === 'girlfriend' ? '💗' : (loveCount % 2 === 0 ? '♡' : '✨');
    el.style.left = `${event.clientX - rect.left}px`;
    el.style.top = `${event.clientY - rect.top}px`;
    canvas.appendChild(el);
    setTimeout(() => el.remove(), 1050);
  }

  // 音声再生＆リップシンク
  if (!activeAudio) {
    activeAudio = new Audio();
    activeAudio.crossOrigin = 'anonymous';
    activeAudio.addEventListener('ended', () => {
      vrmStage?.setMouthLevel(0);
      setDailyBadge(null);
      document.getElementById('voiceHint').textContent = '🔊';
      document.getElementById('voiceWave').classList.add('hidden');
      document.getElementById('voiceWave').classList.remove('inline-flex');
    });
  }

  try {
    ensureAudioAnalyser(activeAudio);
  } catch (_) {
    // AudioContext未対応時は音声のみ通常再生
  }

  activeAudio.pause();
  activeAudio.src = item.file;
  activeAudio.currentTime = 0;
  activeAudio
    .play()
    .then(() => {
      const wave = document.getElementById('voiceWave');
      wave.classList.remove('hidden');
      wave.classList.add('inline-flex');
      startLipSyncLoop();
    })
    .catch(() => {
      document.getElementById('voiceHint').textContent = '🔊';
    });
}

// ============================================================
// VRM 1.0 バックグラウンド初期化（0.1秒は2D即表示 → 完了で3Dへ切替）
// ============================================================
function initVrm() {
  const vrmCanvas = document.getElementById('vrmCanvas');
  const nono2dWrap = document.getElementById('nono2dWrap');
  const modeBtn = document.getElementById('vrmModeBtn');

  vrmStage = new NonoVrmStage(vrmCanvas, {
    onProgress: (pct) => {
      modeBtn.textContent = `3D ${pct}%`;
    },
    onReady: () => {
      vrmMode = '3d';
      vrmCanvas.classList.add('is-ready');
      nono2dWrap.style.opacity = '0';
      modeBtn.textContent = '3D表示中';
    },
    onError: () => {
      vrmMode = '2d';
      nono2dWrap.style.opacity = '1';
      modeBtn.textContent = '2Dモード';
    },
  });

  vrmStage.load('./assets/vrm/nono.vrm', {
    poseUrl: './assets/poses/nesoberi.pose.json',
  }).catch(() => {});

  // 3D / 2D 切替トグル
  modeBtn.addEventListener('click', () => {
    if (!vrmStage?.isLoaded) return;
    if (vrmMode === '3d') {
      vrmMode = '2d';
      vrmCanvas.classList.remove('is-ready');
      nono2dWrap.style.opacity = '1';
      vrmStage.setActive(false);
      modeBtn.textContent = '2D表示中';
    } else {
      vrmMode = '3d';
      vrmCanvas.classList.add('is-ready');
      nono2dWrap.style.opacity = '0';
      vrmStage.setActive(true);
      modeBtn.textContent = '3D表示中';
    }
  });

  // ポインター・指タッチで乃々ちゃんの視線が追従
  const mobileCanvas = document.getElementById('mobileCanvas');
  const updatePointer = (clientX, clientY) => {
    const r = mobileCanvas.getBoundingClientRect();
    const nx = ((clientX - r.left) / r.width) * 2 - 1;
    const ny = -(((clientY - r.top) / r.height) * 2 - 1);
    vrmStage?.setPointerNormalized(nx, ny);
  };
  mobileCanvas.addEventListener('pointermove', (e) => updatePointer(e.clientX, e.clientY));
  mobileCanvas.addEventListener('pointerdown', (e) => updatePointer(e.clientX, e.clientY));
  mobileCanvas.addEventListener('pointerleave', () => vrmStage?.setPointerNormalized(0, 0));
}

// ============================================================
// UIイベント結線
// ============================================================
function bindEvents() {
  const sheetDialog = document.getElementById('sheetDialog');
  const lbDialog = document.getElementById('lightboxDialog');

  // シートを開く
  document.querySelectorAll('[data-open-sheet]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.openSheet;
      document.querySelectorAll('.sheet-pane').forEach((p) => p.classList.add('hidden'));
      document.getElementById(`pane-${name}`)?.classList.remove('hidden');
      document.getElementById('sheetTitle').textContent = sheetTitles[name] || '夜熱';
      if (!sheetDialog.open) sheetDialog.showModal();
    });
  });

  document.getElementById('sheetCloseBtn').addEventListener('click', () => {
    const vid = document.getElementById('ep12ClipVideo');
    if (vid) vid.pause();
    closeTopLayer(sheetDialog);
  });

  // 切り抜き再生トグル
  document.getElementById('toggleClipBtn').addEventListener('click', () => {
    const wrap = document.getElementById('ep12ClipWrap');
    const vid = document.getElementById('ep12ClipVideo');
    const isHidden = wrap.classList.toggle('hidden');
    if (!isHidden) vid.play().catch(() => {});
    else vid.pause();
  });

  // 日付スライダー
  document.getElementById('simDayRange').addEventListener('input', (e) => setDay(e.target.value));

  // 章フィルタ
  document.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentFilter = btn.dataset.filter;
      document.querySelectorAll('[data-filter]').forEach((b) => {
        b.className = 'f-btn px-3 py-1.5 rounded-full bg-white/5 text-slate-300 border border-white/10 whitespace-nowrap cursor-pointer';
      });
      btn.className = 'f-btn px-3 py-1.5 rounded-full bg-rose-500/35 text-white border border-rose-300/50 whitespace-nowrap cursor-pointer';
      renderEpisodes();
    });
  });

  // 場所切替
  document.getElementById('sceneCycleBtn').addEventListener('click', () => {
    sceneIdx = (sceneIdx + 1) % scenes.length;
    applyScene();
  });

  document.getElementById('setHanabiBgBtn').addEventListener('click', () => {
    sceneIdx = scenes.findIndex((s) => s.key === 'hanabi');
    applyScene();
    closeTopLayer(sheetDialog);
  });

  // 後輩 / 彼女モード切替ボタン（親カードのボイス再生と衝突しないようstopPropagation）
  document.getElementById('relModeBtn').addEventListener('click', toggleRelationshipMode);

  // 乃々ちゃんタップ＆セリフ枠タップでボイス再生
  const stage = document.getElementById('characterStage');
  const dlg = document.getElementById('dialogueCard');
  stage.addEventListener('click', playNextVoice);
  dlg.addEventListener('click', playNextVoice);
  stage.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      playNextVoice();
    }
  });
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      playNextVoice();
    }
  });

  // 髪型アンケート再現
  document.querySelectorAll('[data-vote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const el = document.getElementById('vReply');
      el.classList.remove('hidden');
      if (btn.dataset.vote === 'bob') {
        document.getElementById('vBob').textContent = '25%';
        document.getElementById('vSemi').textContent = '75%';
        el.textContent = '乃々「えっ、ボブ派ですか先輩！？ ちょっと切ろうか迷っちゃいますね…」';
      } else {
        document.getElementById('vBob').textContent = '0%';
        document.getElementById('vSemi').textContent = '100%';
        el.textContent = '乃々「えへへ、先輩も今の長さがいいって言ってくれて嬉しいです💗」';
      }
    });
  });

  // ライトボックス
  document.querySelectorAll('[data-lightbox]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('lbImage').src = btn.dataset.lightbox;
      document.getElementById('lbCaption').textContent = btn.dataset.caption || '';
      if (!lbDialog.open) lbDialog.showModal();
    });
  });
  document.getElementById('lbCloseBtn').addEventListener('click', () => closeTopLayer(lbDialog));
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
      if (!n.url) el.removeAttribute('target');
      el.classList.remove('hidden');
      el.classList.add('flex');
    }
  } catch (_) {
    // 告知未設定時は綺麗な余白のまま
  }
}

// ============================================================
// 起動シーケンス
// ============================================================
async function boot() {
  setupDialogFallbacks();
  setupReducedMotionVideos();
  bindEvents();
  updateClockHud();
  setInterval(() => {
    updateClockHud();
    checkNightRollover();
  }, 15000);

  const [epRes, voiceRes, dailyRes] = await Promise.all([
    fetch('./data/episodes.json').then((r) => r.json()),
    fetch('./data/voices.json').then((r) => r.json()),
    // 日替わりボイスは読めなくても静かに常設ボイスのみで動作
    fetch('./data/daily-voices.json')
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
  ]);

  videoId = epRes.videoId || videoId;
  episodes = epRes.episodes || [];
  voices = voiceRes || [];
  if (dailyRes && typeof dailyRes === 'object') {
    dailyVoices = {
      byDate: dailyRes.byDate && typeof dailyRes.byDate === 'object' ? dailyRes.byDate : {},
      byDay: dailyRes.byDay && typeof dailyRes.byDay === 'object' ? dailyRes.byDay : {},
    };
  }

  liveDay = resolveInitialDay();
  setDay(liveDay);
  applyScene();
  loadNotice();
  initVrm();
}

boot();
