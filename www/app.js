// Track created Web Audio contexts so we can resume cleanly after tab/background return
const trackedAudioContexts = new Set();
const OrigAudioContext = window.AudioContext || window.webkitAudioContext;
if (OrigAudioContext) {
  class TrackedAudioContext extends OrigAudioContext {
    constructor(...args) {
      super(...args);
      trackedAudioContexts.add(this);
    }
  }
  window.AudioContext = TrackedAudioContext;
  if (window.webkitAudioContext) window.webkitAudioContext = TrackedAudioContext;
}

function resumeAllAudioContexts() {
  for (const ctx of [...trackedAudioContexts]) {
    if (ctx.state === 'closed') {
      trackedAudioContexts.delete(ctx);
      continue;
    }
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
  }
}

// Offline-first local vendor imports (zero external CDN requests)
let _nostalgistPromise = null;
async function getNostalgist() {
  if (!_nostalgistPromise) {
    _nostalgistPromise = import('./vendor/nostalgist.esm.js').then((m) => m.Nostalgist);
  }
  return _nostalgistPromise;
}

async function loadQrCode() {
  const mod = await import('./vendor/qrcode.esm.js');
  return mod.default || mod;
}

const getLocalHostPlugin = () => window.Capacitor?.Plugins?.LocalHost || null;
const isNativeAndroid = () =>
  window.Capacitor?.getPlatform?.() === 'android' || Boolean(getLocalHostPlugin());

function syncNativeImmersive(enabled = true) {
  const plugin = getLocalHostPlugin();
  if (plugin?.setImmersive) {
    plugin.setImmersive({ enabled: Boolean(enabled) }).catch(() => {});
  }
}

const $ = (id) => document.getElementById(id);

const VALID_BUTTONS = new Set(['up', 'down', 'left', 'right', 'select', 'start', 'a', 'b']);
const ROOM_PREFIX = 'nespocket-';
const MAX_PLAYERS = 4;

const CLASSIC_CHEAT_PACKS = [
  {
    id: 'contra',
    label: 'Contra',
    match: /contra|probotector/i,
    presets: [
      { desc: 'Contra: 30 Lives (P1/P2)', codes: ['IPVGZGZE'] },
      { desc: 'Contra: Infinite Lives', codes: ['SLAIUZ'] },
      { desc: 'Contra: Invincible', codes: ['SLTIYG'] },
      { desc: 'Contra: Start w/ Spread Gun', codes: ['LEIIXZ'] },
      { desc: 'Contra: Keep Weapons', codes: ['GXIIUX'] },
    ],
  },
  {
    id: 'smb',
    label: 'Super Mario Bros.',
    match: /super\s*mario|mario\s*bros/i,
    presets: [
      { desc: 'SMB: Start w/ 9 Lives', codes: ['AATOZE'] },
      { desc: 'SMB: Moon Jump', codes: ['AETLTK'] },
      { desc: 'SMB: Always Big/Fire', codes: ['OZTLLX', 'AATLGZ', 'SZLIVO'] },
      { desc: 'SMB: No Enemy Damage', codes: ['PAASNO'] },
      { desc: 'SMB: Unlimited Time', codes: ['VVAANY'] },
    ],
  },
  {
    id: 'battlecity',
    label: 'Battle City',
    match: /battle\s*city|tank/i,
    presets: [
      { desc: 'Battle City: Base Shield', codes: ['GXUTATSA'] },
      { desc: 'Battle City: Infinite Lives', codes: ['SLESSTVI'] },
      { desc: 'Battle City: Max Shot Power', codes: ['ATVTGLAA'] },
    ],
  },
  {
    id: 'megaman2',
    label: 'Mega Man 2',
    match: /mega\s*man\s*2|rockman\s*2/i,
    presets: [
      { desc: 'MM2: Infinite Lives', codes: ['SXUGTPVG'] },
      { desc: 'MM2: Infinite Energy', codes: ['SXXTPSSE'] },
      { desc: 'MM2: Power Jumps', codes: ['TANAOZGA'] },
    ],
  },
  {
    id: 'castlevania',
    label: 'Castlevania',
    match: /castlevania|akumajou/i,
    presets: [
      { desc: 'Castlevania: Infinite Lives', codes: ['OXNGLZVK'] },
      { desc: 'Castlevania: Infinite Time', codes: ['SXXXYAAX'] },
      { desc: 'Castlevania: 40 Hearts', codes: ['AXOGOPIE'] },
      { desc: 'Castlevania: Keep Sub-Weapon', codes: ['GZOGYUSE'] },
    ],
  },
];

let nostalgist = null;
let currentGame = null;
let isPaused = false;
let isMuted = false;
let isFastForward = false;
let isRewinding = false;
let isZapperMode = false;
let bootedWithZapper = false;
let isBooting = false;
let isAutoSaving = false;
let lastAutoSaveAt = 0;
let wasAutoPaused = false;
let isEditingControls = false;
let wasPausedBeforeEdit = false;
let isWide = localStorage.getItem('nes-pocket-wide') === '1';
let cheats = [];
let toastTimer = null;
let wakeLock = null;
let thumbUrls = [];
let fsIdleTimer = null;
let clearTouchInputs = () => {};
let stopRewindControls = () => {};
let lastBackPressAt = 0;
let lastAimSentAt = 0;
let aimX = 0.5;
let aimY = 0.5;
let isAimPadOpen = false;
let hostZapperBroadcast = false;
const ledTimers = { 1: null, 2: null, 3: null, 4: null };

// Display modes (Pixel / Lines / CRT / Game Boy Green)
const CRT_MODES = ['off', 'scanlines', 'crt', 'gameboy'];
const CRT_LABELS = { off: 'Pixel', scanlines: 'Lines', crt: 'CRT', gameboy: 'GB Green' };
let crtIndex = Math.max(0, CRT_MODES.indexOf(localStorage.getItem('nes-pocket-crt') || 'scanlines'));

// Local WebSocket Relay State (server.py or Android LocalHostPlugin)
let hasLocalWs = null;
let androidHostInfo = null;
let hostWs = null;
let hostWsReconnect = null;
const wsConnectedPlayers = new Set();
let ctrlWs = null;
let ctrlWsReconnect = null;
let ctrlWsOpenedOnce = false;
let ctrlServerBase = '';
const myClientId = Math.random().toString(36).slice(2, 10);

// Reserve P1 default: ON when hosting from Android APK, OFF on desktop laptop
const savedReserve = localStorage.getItem('nes-pocket-reserve-p1');
let reserveP1 = savedReserve !== null ? savedReserve === '1' : isNativeAndroid();

// PeerJS Fallback State (optional LAN/static fallback using local ./vendor/peerjs.min.js)
let hostPeer = null;
let hostRoomCode = '';
const hostClients = new Map();
let isControllerMode = false;
let ctrlPeer = null;
let ctrlConn = null;
let ctrlRoomCode = '';
let ctrlPlayerNum = 1;

// --- Helpers ---
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2300);
}

function normalizeServerUrl(raw) {
  let val = (raw || '').trim();
  if (!val) return '';
  if (!/^[a-z]+:\/\//i.test(val)) val = `http://${val}`;
  try {
    const u = new URL(val);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

async function checkLocalWs(baseUrl = '') {
  const normalized = normalizeServerUrl(baseUrl);
  if (!normalized && hasLocalWs !== null) return hasLocalWs;
  const endpoint = normalized ? `${normalized}/api/health` : '/api/health';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
    clearTimeout(timer);
    const data = res.ok ? await res.json() : null;
    const ok = Boolean(data?.ws);
    if (!normalized) hasLocalWs = ok;
    return ok;
  } catch {
    if (!normalized) hasLocalWs = false;
    return false;
  }
}

function wsUrl(params, baseUrl = '') {
  const normalized = normalizeServerUrl(baseUrl);
  if (normalized) {
    const u = new URL(normalized);
    const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${u.host}/ws?${new URLSearchParams(params)}`;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws?${new URLSearchParams(params)}`;
}

function getPeerCtor() {
  return window.Peer || window.peerjs?.Peer || null;
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 4; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function flashPlayerLed(player) {
  const p = Math.min(MAX_PLAYERS, Math.max(1, Number(player) || 1));
  const el = $(`p${p}-led`);
  if (!el) return;
  el.hidden = false;
  el.classList.add('flash');
  clearTimeout(ledTimers[p]);
  ledTimers[p] = setTimeout(() => el.classList.remove('flash'), 120);
}

function pressCore(player, button, down) {
  const p = Math.min(MAX_PLAYERS, Math.max(1, Number(player) || 1));
  if (!nostalgist || !VALID_BUTTONS.has(button)) return;
  if (down) flashPlayerLed(p);
  try {
    if (down) nostalgist.pressDown({ button, player: p });
    else nostalgist.pressUp({ button, player: p });
  } catch (err) {
    console.warn('Input error:', err);
  }
}

function releasePlayerButtons(player) {
  for (const btn of VALID_BUTTONS) pressCore(player, btn, false);
}

function releaseAllPlayers() {
  for (let p = 1; p <= MAX_PLAYERS; p++) releasePlayerButtons(p);
}

// --- Hold-to-Rewind (fires Backspace hotkey directly into RetroArch) ---
function updateRunningStatusUI() {
  if (!nostalgist) return;
  if (isPaused) {
    $('power-led').className = 'power-led paused';
    $('status-text').textContent = 'PAUSED';
  } else if (isRewinding) {
    $('power-led').className = 'power-led rewinding';
    $('status-text').textContent = 'REWINDING';
  } else if (isZapperMode) {
    $('power-led').className = 'power-led on';
    $('status-text').textContent = 'ZAPPER';
  } else if (isFastForward) {
    $('power-led').className = 'power-led on';
    $('status-text').textContent = '2X SPEED';
  } else {
    $('power-led').className = 'power-led on';
    $('status-text').textContent = 'PLAYING';
  }
  $('btn-rewind').classList.toggle('active', isRewinding);
}

function setRewinding(active, fireHotkey = true) {
  const next = Boolean(active) && Boolean(nostalgist) && !isPaused;
  if (next === isRewinding) return;
  isRewinding = next;
  if (fireHotkey && nostalgist) {
    try {
      const emu = nostalgist.getEmulator?.();
      if (emu?.fireKeyboardEvent) {
        emu.fireKeyboardEvent(next ? 'keydown' : 'keyup', 'Backspace');
      }
    } catch {}
  }
  if (next) flashPlayerLed(1);
  updateRunningStatusUI();
}

// --- Duck Hunt / Zapper Light Gun Mode ---
function getCanvasVideoRect(canvas) {
  const rect = canvas.getBoundingClientRect();
  if (document.body.classList.contains('wide-screen')) {
    return rect;
  }
  const targetRatio = 4 / 3;
  const viewRatio = rect.width / Math.max(1, rect.height);
  if (viewRatio > targetRatio) {
    const w = rect.height * targetRatio;
    return { left: rect.left + (rect.width - w) / 2, top: rect.top, width: w, height: rect.height };
  }
  const h = rect.width / targetRatio;
  return { left: rect.left, top: rect.top + (rect.height - h) / 2, width: rect.width, height: h };
}

function positionReticle(nx, ny) {
  const viewport = $('screen-viewport');
  const canvas = viewport.querySelector('canvas');
  const reticle = $('zapper-reticle');
  if (!canvas || !reticle) return null;
  const vRect = viewport.getBoundingClientRect();
  const cRect = getCanvasVideoRect(canvas);
  const cx = cRect.left + Math.min(1, Math.max(0, nx)) * cRect.width;
  const cy = cRect.top + Math.min(1, Math.max(0, ny)) * cRect.height;
  reticle.style.left = `${cx - vRect.left}px`;
  reticle.style.top = `${cy - vRect.top}px`;
  return { cx, cy, canvas, cRect };
}

function dispatchCanvasMouse(canvas, type, clientX, clientY) {
  try {
    const ev = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      button: 0,
      buttons: type === 'mousedown' ? 1 : 0,
    });
    canvas.dispatchEvent(ev);
  } catch {}
}

function handleZapperAim(nx, ny) {
  if (!isZapperMode) return;
  const info = positionReticle(nx, ny);
  if (!info) return;
  dispatchCanvasMouse(info.canvas, 'mousemove', info.cx, info.cy);
}

function handleZapperFire(nx, ny, down, offscreen = false, player = 1) {
  if (!nostalgist) return;
  const canvas = $('screen-viewport').querySelector('canvas');
  if (!canvas) return;
  const reticle = $('zapper-reticle');
  if (reticle) reticle.classList.toggle('fire', Boolean(down));
  if (down) flashPlayerLed(player);

  if (offscreen) {
    const cRect = canvas.getBoundingClientRect();
    const ox = cRect.left - 10;
    const oy = cRect.top - 10;
    dispatchCanvasMouse(canvas, 'mousemove', ox, oy);
    dispatchCanvasMouse(canvas, down ? 'mousedown' : 'mouseup', ox, oy);
    return;
  }

  const info = positionReticle(nx, ny);
  if (!info) return;
  dispatchCanvasMouse(info.canvas, 'mousemove', info.cx, info.cy);
  dispatchCanvasMouse(info.canvas, down ? 'mousedown' : 'mouseup', info.cx, info.cy);
}

function broadcastZapperMode() {
  if (hostWs?.readyState === WebSocket.OPEN) {
    hostWs.send(JSON.stringify({ t: 'zapper', v: isZapperMode }));
  }
  hostClients.forEach(({ conn }) => {
    if (conn.open) conn.send({ t: 'zapper', v: isZapperMode });
  });
}

async function setZapperMode(enabled) {
  if (!nostalgist || isBooting) return;
  const want = Boolean(enabled);

  if (want) {
    const p34Connected =
      wsConnectedPlayers.has(3) ||
      wsConnectedPlayers.has(4) ||
      [...hostClients.values()].some((c) => c.player >= 3);
    if (p34Connected) {
      showToast('Zapper uses Port 2 — P3/P4 disabled while Zapper is ON');
    }
  }

  if (want !== bootedWithZapper && currentGame) {
    const saved = await nostalgist.saveState().catch(() => null);
    await launchGame(currentGame, false, { zapper: want, restoreStateBlob: saved?.state || null });
    return;
  }

  isZapperMode = want;
  document.body.classList.toggle('zapper-active', isZapperMode);
  $('btn-zapper').classList.toggle('active', isZapperMode);
  $('qm-zapper')?.classList.toggle('active', isZapperMode);
  $('zapper-reticle').hidden = !isZapperMode;
  if (isZapperMode) positionReticle(0.5, 0.5);
  broadcastZapperMode();
  updateRunningStatusUI();
  syncQuickMenuUI();
  if (isZapperMode) showToast('Zapper ON — tap screen or use phone Aim Pad');
}

// --- IndexedDB (Cartridges & Save Slots + Auto-Save) ---
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('nes-pocket-v2', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('roms')) db.createObjectStore('roms', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('saves')) db.createObjectStore('saves');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGetAll(store) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readonly').objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function dbGet(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function dbPut(store, val, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    if (key !== undefined) tx.objectStore(store).put(val, key);
    else tx.objectStore(store).put(val);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function dbDelete(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// --- Auto-Save Helpers ---
function autosaveKey(gameId = currentGame?.id) {
  return `${gameId}:autosave`;
}

async function saveAutoState(force = false) {
  if (!nostalgist || !currentGame || isBooting || isAutoSaving) return;
  if (!force && Date.now() - lastAutoSaveAt < 1500) return;
  isAutoSaving = true;
  lastAutoSaveAt = Date.now();
  try {
    const { state, thumbnail } = await nostalgist.saveState();
    await dbPut('saves', { state, thumbnail, updatedAt: Date.now() }, autosaveKey());
  } catch {}
  finally {
    isAutoSaving = false;
  }
}

async function loadAutoState() {
  if (!nostalgist || !currentGame) return false;
  try {
    const data = await dbGet('saves', autosaveKey());
    if (!data?.state) return false;
    await nostalgist.loadState(data.state);
    $('saves-modal').hidden = true;
    if (isPaused) setPaused(false);
    showToast('Resumed auto-save');
    return true;
  } catch {
    return false;
  }
}

// --- Cartridge Library ---
function cleanGameName(fileName) {
  return fileName.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
}

async function addFilesToLibrary(fileList, autoLaunchFirst = true) {
  const files = [...fileList].filter((f) => /\.(nes|zip)$/i.test(f.name));
  if (!files.length) return showToast('Please choose a .nes or .zip game file');

  let firstSaved = null;
  for (const file of files) {
    const record = {
      id: `${file.name.toLowerCase()}-${file.size}`,
      fileName: file.name,
      title: cleanGameName(file.name),
      sizeKB: Math.round(file.size / 1024),
      blob: file,
      addedAt: Date.now(),
    };
    await dbPut('roms', record);
    if (!firstSaved) firstSaved = record;
  }

  await renderLibrary();
  if (autoLaunchFirst && firstSaved) await launchGame(firstSaved);
  else showToast(`Added ${files.length} cartridge(s)`);
}

async function renderLibrary() {
  const roms = (await dbGetAll('roms')).sort((a, b) => b.addedAt - a.addedAt);
  const grid = $('cartridge-grid');
  $('cartridge-section').hidden = roms.length === 0;
  $('library-view').classList.toggle('has-games', roms.length > 0);
  grid.innerHTML = '';

  const autosaves = await Promise.all(
    roms.map((rom) => dbGet('saves', autosaveKey(rom.id)).catch(() => null))
  );

  roms.forEach((rom, idx) => {
    const hasAuto = Boolean(autosaves[idx]?.state);
    const card = document.createElement('div');
    card.className = 'cart-card';
    card.innerHTML = `
      <button class="cart-del" title="Remove cartridge">×</button>
      <div class="cart-label">
        <div class="cart-name"></div>
        <div class="cart-meta">NES • ${rom.sizeKB} KB</div>
      </div>
      ${hasAuto ? '<button type="button" class="cart-resume">▶ Resume</button>' : ''}
      <div class="cart-grip"></div>
    `;
    card.querySelector('.cart-name').textContent = rom.title;
    card.onclick = () => launchGame(rom, false);
    const resumeBtn = card.querySelector('.cart-resume');
    if (resumeBtn) {
      resumeBtn.onclick = (e) => {
        e.stopPropagation();
        launchGame(rom, true);
      };
    }
    card.querySelector('.cart-del').onclick = async (e) => {
      e.stopPropagation();
      await dbDelete('roms', rom.id);
      await dbDelete('saves', autosaveKey(rom.id)).catch(() => {});
      await renderLibrary();
      showToast(`Removed ${rom.title}`);
    };
    grid.appendChild(card);
  });
}

// --- Console Running State ---
function setDeckRunning(running) {
  const on = Boolean(running);
  document.body.classList.toggle('game-running', on);
  ['btn-pause', 'btn-rewind', 'btn-reset', 'btn-menu', 'btn-saves', 'btn-cheats', 'btn-zapper', 'btn-ff', 'btn-mute'].forEach(
    (id) => ($(id).disabled = !on)
  );
  $('btn-fs-menu').disabled = !on;
  $('power-led').className = 'power-led' + (on ? ' on' : '');
  $('status-text').textContent = on ? 'PLAYING' : 'STANDBY';
  if (!on) {
    $('game-title').textContent = 'No Cartridge Inserted';
    $('cheat-badge').hidden = true;
    $('zapper-reticle').hidden = true;
    document.body.classList.remove('zapper-active');
    $('btn-pause').classList.remove('active');
    $('btn-rewind').classList.remove('active');
    $('btn-zapper').classList.remove('active');
    $('btn-ff').classList.remove('active');
    $('btn-mute').classList.remove('active');
  }
  applyActiveLayout();
  syncQuickMenuUI();
}

async function ejectGame() {
  if (isEditingControls) closeLayoutEditor();
  setRewinding(false);
  releaseAllPlayers();
  if (nostalgist && currentGame) {
    await saveAutoState(true);
  }
  isZapperMode = false;
  bootedWithZapper = false;
  wasAutoPaused = false;
  broadcastZapperMode();
  if (nostalgist) {
    try { await nostalgist.exit({ removeCanvas: true }); } catch {}
    nostalgist = null;
  }
  $('screen-viewport').querySelector('canvas')?.remove();
  $('pause-veil').hidden = true;
  $('library-view').hidden = false;
  currentGame = null;
  isPaused = false;
  isMuted = false;
  isFastForward = false;
  isRewinding = false;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  setDeckRunning(false);
  broadcastHostGameTitle();
  await renderLibrary();
}

async function launchGame(romRecord, loadAutoAfterBoot = false, opts = {}) {
  if (isBooting) return;
  isBooting = true;
  const useZapper = Boolean(opts.zapper);
  const restoreStateBlob = opts.restoreStateBlob || null;
  setRewinding(false);
  releaseAllPlayers();
  setDeckRunning(false);

  try {
    if (nostalgist) {
      try { await nostalgist.exit({ removeCanvas: true }); } catch {}
      nostalgist = null;
    }

    const viewport = $('screen-viewport');
    viewport.querySelector('canvas')?.remove();
    const canvas = document.createElement('canvas');
    viewport.prepend(canvas);

    $('library-view').hidden = true;
    $('pause-veil').hidden = true;
    currentGame = romRecord;
    isPaused = false;
    wasAutoPaused = false;
    isMuted = false;
    isFastForward = false;
    isRewinding = false;
    isZapperMode = useZapper;
    bootedWithZapper = useZapper;
    $('game-title').textContent = romRecord.title;
    $('status-text').textContent = 'BOOTING...';
    showToast(useZapper ? `Booting ${romRecord.title} (Zapper)...` : `Booting ${romRecord.title}...`);

    const Nostalgist = await getNostalgist();
    const romFile = new File([romRecord.blob], romRecord.fileName);

    const launchOpts = {
      rom: romFile,
      element: canvas,
      cache: true,
      respondToGlobalEvents: true,
      resolveCoreJs: () => './vendor/fceumm_libretro.js',
      resolveCoreWasm: () => './vendor/fceumm_libretro.wasm',
      style: { width: '100%', height: '100%', position: 'absolute', inset: '0' },
      retroarchConfig: {
        savestate_thumbnail_enable: true,
        pause_nonactive: false,
        pause_on_disconnect: false,
        // Hold-to-Rewind
        rewind_enable: true,
        rewind_granularity: 2,
        rewind_buffer_size: 20,
        input_rewind: 'backspace',
        // Explicit RetroPad devices & Zapper Port-2 guard (restore to 1 when Zapper is OFF)
        input_libretro_device_p1: 1,
        input_libretro_device_p2: useZapper ? 258 : 1,
        input_libretro_device_p3: useZapper ? 0 : 1,
        input_libretro_device_p4: useZapper ? 0 : 1,
        input_player1_joypad_index: 0,
        input_player2_joypad_index: 1,
        input_player3_joypad_index: 2,
        input_player4_joypad_index: 3,
        // Player 1 keyboard bindings
        input_player1_up: 'up',
        input_player1_down: 'down',
        input_player1_left: 'left',
        input_player1_right: 'right',
        input_player1_b: 'z',
        input_player1_a: 'x',
        input_player1_start: 'enter',
        input_player1_select: 'shift',
        // Player 2 keyboard bindings
        input_player2_up: 'i',
        input_player2_down: 'k',
        input_player2_left: 'j',
        input_player2_right: 'l',
        input_player2_b: 'u',
        input_player2_a: 'o',
        input_player2_start: 'y',
        input_player2_select: 'h',
        // Player 3 keyboard bindings (used by Phone 3 / Gamepad 3)
        input_player3_up: 'pageup',
        input_player3_down: 'pagedown',
        input_player3_left: 'home',
        input_player3_right: 'end',
        input_player3_b: 'insert',
        input_player3_a: 'del',
        input_player3_start: 'kp_enter',
        input_player3_select: 'kp_plus',
        // Player 4 keyboard bindings (used by Phone 4 / Gamepad 4)
        input_player4_up: 'leftbracket',
        input_player4_down: 'rightbracket',
        input_player4_left: 'semicolon',
        input_player4_right: 'quote',
        input_player4_b: 'comma',
        input_player4_a: 'period',
        input_player4_start: 'slash',
        input_player4_select: 'equals',
        // Disable conflicting hidden hotkeys
        input_pause_toggle: 'nul',
        input_exit_emulator: 'nul',
        input_menu_toggle: 'nul',
        input_toggle_fast_forward: 'nul',
        input_hold_fast_forward: 'nul',
        input_toggle_slowmotion: 'nul',
        input_hold_slowmotion: 'nul',
        input_frame_advance: 'nul',
        input_game_focus_toggle: 'nul',
        input_reset: 'nul',
        input_audio_mute: 'nul',
        input_save_state: 'nul',
        input_load_state: 'nul',
        input_screenshot: 'nul',
      },
      // FCEUmm quality boost + Zapper light gun support
      retroarchCoreConfig: {
        fceumm_nospritelimit: 'enabled',
        fceumm_overscan_h: 'enabled',
        fceumm_sndquality: 'High',
        fceumm_zapper_mode: 'touchscreen',
        fceumm_show_crosshair: 'enabled',
        fceumm_zapper_tolerance: '10',
      },
    };

    nostalgist = await Nostalgist.nes(launchOpts);

    setDeckRunning(true);
    document.body.classList.toggle('zapper-active', useZapper);
    $('btn-zapper').classList.toggle('active', useZapper);
    $('zapper-reticle').hidden = !useZapper;
    if (useZapper) positionReticle(0.5, 0.5);
    loadSavedCheats();
    syncCheatsToCore();
    broadcastHostGameTitle();
    broadcastZapperMode();
    updateRunningStatusUI();
    syncQuickMenuUI();
    syncNativeImmersive(true);

    if (restoreStateBlob) {
      try { await nostalgist.loadState(restoreStateBlob); } catch {}
    } else if (loadAutoAfterBoot) {
      await loadAutoState();
    }

    resumeAllAudioContexts();
    navigator.wakeLock?.request('screen').then((l) => (wakeLock = l)).catch(() => {});
    window.focus();
  } catch (err) {
    console.error(err);
    await ejectGame();
    showToast('Could not boot this file. Make sure it is a valid .nes ROM.');
  } finally {
    isBooting = false;
  }
}

async function powerCycleGame() {
  if (!currentGame || isBooting) return;
  showToast('Back to game menu...');
  await launchGame(currentGame, false);
}

function setPaused(paused) {
  if (!nostalgist) return;
  if (paused) setRewinding(false);
  isPaused = paused;
  if (paused) {
    releaseAllPlayers();
    nostalgist.pause();
  } else {
    wasAutoPaused = false;
    nostalgist.resume();
    resumeAllAudioContexts();
  }
  $('pause-veil').hidden = !paused;
  $('btn-pause').classList.toggle('active', paused);
  updateRunningStatusUI();
  syncQuickMenuUI();
}

function toggleMute() {
  if (!nostalgist) return;
  isMuted = !isMuted;
  nostalgist.sendCommand('MUTE');
  $('btn-mute').classList.toggle('active', isMuted);
  syncQuickMenuUI();
  showToast(isMuted ? 'Sound muted' : 'Sound on');
}

function toggleFastForward() {
  if (!nostalgist) return;
  isFastForward = !isFastForward;
  nostalgist.sendCommand('FAST_FORWARD');
  $('btn-ff').classList.toggle('active', isFastForward);
  updateRunningStatusUI();
  syncQuickMenuUI();
}

// --- Aspect Ratio (4:3 / Wide) & True Fullscreen ---
function applyAspectMode() {
  document.body.classList.toggle('wide-screen', isWide);
  const label = isWide ? 'Wide' : '4:3';
  $('aspect-label').textContent = label;
  $('btn-fs-aspect').textContent = label;
  $('qm-aspect-label').textContent = label;
  $('btn-aspect').classList.toggle('active', isWide);
  $('qm-aspect').classList.toggle('active', isWide);
}

function toggleAspect() {
  isWide = !isWide;
  localStorage.setItem('nes-pocket-wide', isWide ? '1' : '0');
  applyAspectMode();
  showToast(isWide ? 'Wide fill ON' : 'Original 4:3');
}

function wakeFsControls() {
  const bar = $('fs-controls');
  bar.classList.remove('idle');
  clearTimeout(fsIdleTimer);
  fsIdleTimer = setTimeout(() => {
    if (document.body.classList.contains('is-fullscreen')) bar.classList.add('idle');
  }, 2400);
}

function syncFullscreenClass() {
  const active = Boolean(document.fullscreenElement) || document.body.dataset.cssFs === '1';
  document.body.classList.toggle('is-fullscreen', active);
  if (active) {
    wakeFsControls();
    syncNativeImmersive(true);
  }
}

async function toggleFullscreen() {
  if (document.fullscreenElement) {
    delete document.body.dataset.cssFs;
    await document.exitFullscreen?.().catch(() => {});
    syncFullscreenClass();
    return;
  }
  if (document.body.dataset.cssFs === '1') {
    delete document.body.dataset.cssFs;
    syncFullscreenClass();
    return;
  }
  try {
    await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
  } catch {
    try { await document.documentElement.requestFullscreen(); }
    catch { document.body.dataset.cssFs = '1'; }
  }
  syncFullscreenClass();
}

document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) delete document.body.dataset.cssFs;
  syncFullscreenClass();
});
window.addEventListener('pointermove', () => {
  if (document.body.classList.contains('is-fullscreen')) wakeFsControls();
});

// --- 3 Visual Save Slots + Auto-Save Row ---
function slotKey(slot) {
  return `${currentGame.id}:slot:${slot}`;
}

async function saveToSlot(slot) {
  if (!nostalgist || !currentGame) return;
  const { state, thumbnail } = await nostalgist.saveState();
  await dbPut('saves', { state, thumbnail, updatedAt: Date.now() }, slotKey(slot));
  showToast(`Saved to Slot ${slot}`);
  if (!$('saves-modal').hidden) await renderSaveSlots();
}

async function loadFromSlot(slot) {
  if (!nostalgist || !currentGame) return;
  const data = await dbGet('saves', slotKey(slot));
  if (!data?.state) return showToast(`Slot ${slot} is empty`);
  await nostalgist.loadState(data.state);
  $('saves-modal').hidden = true;
  if (isPaused) setPaused(false);
  showToast(`Loaded Slot ${slot}`);
}

function revokeSaveThumbs() {
  thumbUrls.forEach((u) => URL.revokeObjectURL(u));
  thumbUrls = [];
}

async function renderSaveSlots() {
  revokeSaveThumbs();

  const auto = currentGame ? await dbGet('saves', autosaveKey()) : null;
  if (auto?.state) {
    $('autosave-row').hidden = false;
    $('autosave-time').textContent = new Date(auto.updatedAt).toLocaleString([], {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  } else {
    $('autosave-row').hidden = true;
  }

  const grid = $('slots-grid');
  grid.innerHTML = '';

  for (let slot = 1; slot <= 3; slot++) {
    const data = await dbGet('saves', slotKey(slot));
    const card = document.createElement('div');
    card.className = 'slot-card';
    let thumbHTML = 'EMPTY';
    let timeText = 'No save yet';
    if (data) {
      if (data.thumbnail) {
        const url = URL.createObjectURL(data.thumbnail);
        thumbUrls.push(url);
        thumbHTML = `<img src="${url}" alt="Slot ${slot}" />`;
      } else thumbHTML = 'SAVED';
      timeText = new Date(data.updatedAt).toLocaleString([], {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      });
    }
    card.innerHTML = `
      <div class="slot-thumb">${thumbHTML}</div>
      <div>
        <div class="slot-title">Slot ${slot}${slot === 1 ? ' (Quick)' : ''}</div>
        <div class="slot-time">${timeText}</div>
      </div>
      <div class="slot-actions">
        <button class="chip-btn btn-slot-save">Save</button>
        <button class="chip-btn btn-slot-load" ${data ? '' : 'disabled'}>Load</button>
      </div>
    `;
    card.querySelector('.btn-slot-save').onclick = () => saveToSlot(slot);
    card.querySelector('.btn-slot-load').onclick = () => loadFromSlot(slot);
    grid.appendChild(card);
  }
}

// --- Cheats + Built-In Classic Cheat Pack ---
function cheatStorageKey() {
  return `nes-pocket-cheats:${currentGame.id}`;
}

function loadSavedCheats() {
  try { cheats = JSON.parse(localStorage.getItem(cheatStorageKey()) || '[]'); }
  catch { cheats = []; }
  updateCheatBadge();
  renderCheats();
}

function persistCheats() {
  localStorage.setItem(cheatStorageKey(), JSON.stringify(cheats));
  updateCheatBadge();
}

function updateCheatBadge() {
  const n = cheats.filter((c) => c.enabled).length;
  $('cheat-badge').textContent = n;
  $('cheat-badge').hidden = n === 0;
}

function syncCheatsToCore() {
  if (!nostalgist) return;
  try {
    if (!cheats.length) return nostalgist.clearCheats?.();
    nostalgist.setCheats?.(
      cheats.map((c) => ({ code: c.code, description: c.desc || c.code, enabled: Boolean(c.enabled) }))
    );
  } catch (err) {
    console.error(err);
    showToast('Cheat could not be applied');
  }
}

function parseChtFile(text) {
  const found = {};
  text.split(/\r?\n/).forEach((line) => {
    const match = line.match(/^cheat(\d+)_(desc|code|enable)\s*=\s*"?([^"]*)"?/i);
    if (!match) return;
    const [, idx, field, val] = match;
    found[idx] ||= { desc: '', code: '', enabled: false };
    if (field === 'desc') found[idx].desc = val.trim();
    if (field === 'code') found[idx].code = val.trim();
    if (field === 'enable') found[idx].enabled = val.trim().toLowerCase() === 'true';
  });
  return Object.values(found).filter((c) => c.code);
}

function renderCheatPresetSelect() {
  const sel = $('cheat-preset-game');
  if (!sel.options.length) {
    CLASSIC_CHEAT_PACKS.forEach((pack) => {
      const opt = document.createElement('option');
      opt.value = pack.id;
      opt.textContent = pack.label;
      sel.appendChild(opt);
    });
  }
  if (currentGame?.title) {
    const matched = CLASSIC_CHEAT_PACKS.find((p) => p.match.test(currentGame.title));
    if (matched) sel.value = matched.id;
  }
  renderCheatPresetChips();
}

function renderCheatPresetChips() {
  const wrap = $('cheat-preset-chips');
  const pack = CLASSIC_CHEAT_PACKS.find((p) => p.id === $('cheat-preset-game').value) || CLASSIC_CHEAT_PACKS[0];
  wrap.innerHTML = '';

  pack.presets.forEach((preset) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    const allActive = preset.codes.every((code) => cheats.some((c) => c.code.toUpperCase() === code && c.enabled));
    btn.className = 'preset-chip' + (allActive ? ' applied' : '');
    btn.textContent = preset.desc.replace(/^[^:]+:\s*/, '');
    btn.title = preset.codes.join(' + ');
    btn.onclick = () => {
      preset.codes.forEach((rawCode, i) => {
        const code = rawCode.toUpperCase();
        const existing = cheats.find((c) => c.code.toUpperCase() === code);
        if (existing) {
          existing.enabled = true;
        } else {
          const suffix = preset.codes.length > 1 ? ` (${i + 1}/${preset.codes.length})` : '';
          cheats.push({ desc: `${preset.desc}${suffix}`, code, enabled: true });
        }
      });
      persistCheats();
      renderCheats();
      renderCheatPresetChips();
      syncCheatsToCore();
      showToast(`Enabled: ${preset.desc}`);
    };
    wrap.appendChild(btn);
  });
}

function renderCheats() {
  const list = $('cheat-list');
  list.innerHTML = '';
  if (!cheats.length) {
    list.innerHTML = '<li class="muted" style="text-align:center;padding:14px 0;">No cheats added yet. Pick a Quick Cheat above, enter a code, or import a .cht file.</li>';
    return;
  }
  cheats.forEach((c, idx) => {
    const li = document.createElement('li');
    li.className = 'cheat-item';
    li.innerHTML = `
      <div>
        <div class="cheat-name"></div>
        <div class="cheat-code"></div>
      </div>
      <div class="cheat-controls">
        <button class="toggle ${c.enabled ? 'on' : ''}">${c.enabled ? 'ON' : 'OFF'}</button>
        <button class="chip-btn del">×</button>
      </div>
    `;
    li.querySelector('.cheat-name').textContent = c.desc || c.code;
    li.querySelector('.cheat-code').textContent = c.code;
    li.querySelector('.toggle').onclick = () => {
      c.enabled = !c.enabled;
      persistCheats();
      renderCheats();
      renderCheatPresetChips();
      syncCheatsToCore();
    };
    li.querySelector('.del').onclick = () => {
      cheats.splice(idx, 1);
      persistCheats();
      renderCheats();
      renderCheatPresetChips();
      syncCheatsToCore();
    };
    list.appendChild(li);
  });
}

// ======================================================
// Phone Controller Skins & Button Size (per Player P1-P4)
// ======================================================
function padStyleKey(player) {
  const p = Math.min(MAX_PLAYERS, Math.max(1, Number(player) || 1));
  return `nes-pocket-pad-style:p${p}`;
}

function loadPadStyle(player) {
  try {
    const saved = JSON.parse(localStorage.getItem(padStyleKey(player)) || '{}');
    const skin = ['neon', 'nes', 'famicom', 'gameboy'].includes(saved.skin) ? saved.skin : 'neon';
    const size = Math.min(125, Math.max(80, Number(saved.size) || 100));
    return { skin, size };
  } catch {
    return { skin: 'neon', size: 100 };
  }
}

function applyPadStyle(player = isControllerMode ? ctrlPlayerNum : 1) {
  const p = Math.min(MAX_PLAYERS, Math.max(1, Number(player) || 1));
  const { skin, size } = loadPadStyle(p);
  document.body.dataset.padSkin = skin;
  document.documentElement.style.setProperty('--pad-scale', String(size / 100));
  $('pad-size-slider').value = String(size);
  $('pad-size-val').textContent = `${size}%`;
  $('pad-style-title').textContent = isControllerMode ? `P${p} Pad Style` : 'Pad Style';
  document.querySelectorAll('.skin-chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.skin === skin);
  });
}

function savePadStyle(patch) {
  const targetPlayer = isControllerMode ? ctrlPlayerNum : 1;
  const current = loadPadStyle(targetPlayer);
  const next = { ...current, ...patch };
  localStorage.setItem(padStyleKey(targetPlayer), JSON.stringify(next));
  applyPadStyle(targetPlayer);
}

// ======================================================
// Wireless Phone Controllers (Android LocalHost / Python WS / PeerJS)
// ======================================================
function getShareBaseUrl() {
  if (androidHostInfo?.url) return androidHostInfo.url;
  const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (!isLocal) return `${location.origin}${location.pathname}`;
  return (localStorage.getItem('nes-pocket-lan-url') || '').trim().replace(/\/$/, '');
}

async function drawQrForRoom() {
  const canvas = $('qr-canvas');
  const fallback = $('qr-fallback');
  const lanRow = $('lan-url-row');
  const apkRow = $('apk-host-row');

  const isApkHost = Boolean(getLocalHostPlugin());
  apkRow.hidden = !isApkHost;
  if (isApkHost) {
    $('apk-host-url').textContent = androidHostInfo?.url || 'Starting hotspot server...';
    lanRow.hidden = true;
  } else {
    const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    lanRow.hidden = !isLocal;
  }

  const base = getShareBaseUrl();
  if (!base || !hostRoomCode) {
    canvas.hidden = true;
    fallback.hidden = false;
    fallback.textContent = isApkHost
      ? 'Turn on Mobile Hotspot and tap ↻ IP'
      : 'Enter your Wi-Fi IP below to show QR';
    return;
  }

  const sep = base.includes('?') ? '&' : '?';
  const joinUrl = `${base}${sep}room=${hostRoomCode}`;
  try {
    const QRCode = await loadQrCode();
    await QRCode.toCanvas(canvas, joinUrl, {
      width: 168,
      margin: 2,
      color: { dark: '#0d0e11', light: '#ffffff' },
    });
    canvas.hidden = false;
    fallback.hidden = true;
  } catch {
    canvas.hidden = true;
    fallback.hidden = false;
    fallback.textContent = 'QR unavailable — use code on the right';
  }
}

function updateHostUI() {
  const peerPlayers = [...hostClients.values()].map((c) => c.player);
  const allPlayers = new Set([...wsConnectedPlayers, ...peerPlayers]);
  const active = Boolean(hostWs || hostPeer);

  $('chk-reserve-p1').checked = reserveP1;

  for (let p = 1; p <= MAX_PLAYERS; p++) {
    const connected = allPlayers.has(p);
    let label = 'Waiting...';
    if (connected) label = 'Phone ✓';
    else if (p === 1) label = reserveP1 ? 'Host device' : 'Keyboard / Pad';
    $(`p${p}-status`).textContent = label;
    $(`p${p}-led`).hidden = !connected && !(p === 1 && reserveP1 && active);
  }

  $('btn-swap-players').disabled = allPlayers.size === 0;
  $('mp-badge').textContent = allPlayers.size;
  $('mp-badge').hidden = allPlayers.size === 0;
  $('btn-mp').classList.toggle('active', active);
}

function broadcastHostGameTitle() {
  const title = currentGame ? currentGame.title : 'Pick a game on host';
  if (hostWs?.readyState === WebSocket.OPEN) {
    hostWs.send(JSON.stringify({ t: 'title', title }));
  }
  hostClients.forEach(({ conn }) => {
    if (conn.open) conn.send({ t: 'game', title });
  });
}

function setReserveP1(next) {
  reserveP1 = Boolean(next);
  localStorage.setItem('nes-pocket-reserve-p1', reserveP1 ? '1' : '0');
  if (hostWs?.readyState === WebSocket.OPEN) {
    hostWs.send(JSON.stringify({ t: 'reserveP1', v: reserveP1 }));
  }
  updateHostUI();
}

function handleRemoteCommand(cmd, down) {
  if (cmd === 'menu') powerCycleGame();
  else if (cmd === 'pause') setPaused(!isPaused);
  else if (cmd === 'rewind') setRewinding(Boolean(down));
}

function handleHostIncomingMessage(msg, fallbackPlayer = 1) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'sync') {
    wsConnectedPlayers.clear();
    (msg.players || []).forEach((p) => wsConnectedPlayers.add(p));
    if (typeof msg.reserveP1 === 'boolean') {
      reserveP1 = msg.reserveP1;
      localStorage.setItem('nes-pocket-reserve-p1', reserveP1 ? '1' : '0');
    }
    updateHostUI();
  } else if (msg.t === 'join') {
    wsConnectedPlayers.add(msg.p);
    updateHostUI();
    showToast(`Phone joined as Player ${msg.p}`);
  } else if (msg.t === 'leave') {
    wsConnectedPlayers.delete(msg.p);
    releasePlayerButtons(msg.p);
    if (msg.p === 1) setRewinding(false);
    updateHostUI();
    showToast(`Player ${msg.p} phone disconnected`);
  } else if (msg.t === 'btn' && VALID_BUTTONS.has(msg.b)) {
    const p = msg.p || fallbackPlayer;
    if (msg.d) {
      if (isPaused || !anyModalClosed()) return;
      pressCore(p, msg.b, true);
    } else {
      pressCore(p, msg.b, false);
    }
  } else if (msg.t === 'cmd') {
    handleRemoteCommand(msg.c, msg.d);
  } else if (msg.t === 'aim') {
    if (isPaused || !anyModalClosed()) return;
    handleZapperAim(msg.x, msg.y);
  } else if (msg.t === 'fire') {
    if (isPaused || !anyModalClosed()) return;
    handleZapperFire(msg.x, msg.y, msg.d, Boolean(msg.offscreen), msg.p || fallbackPlayer);
  }
}

function connectHostWs(baseUrl = '') {
  if (!hostRoomCode) return;
  clearTimeout(hostWsReconnect);

  const ws = new WebSocket(
    wsUrl({ role: 'host', room: hostRoomCode, reserveP1: reserveP1 ? '1' : '0' }, baseUrl)
  );
  hostWs = ws;

  ws.onopen = () => {
    $('mp-host-status').textContent = androidHostInfo
      ? 'Offline hotspot room live — scan QR!'
      : 'Room live (4P low-latency) — scan QR';
    broadcastHostGameTitle();
    broadcastZapperMode();
    updateHostUI();
  };

  ws.onmessage = (ev) => {
    try {
      handleHostIncomingMessage(JSON.parse(ev.data));
    } catch {}
  };

  ws.onclose = () => {
    if (hostWs !== ws) return;
    setRewinding(false);
    $('mp-host-status').textContent = 'Reconnecting room...';
    hostWsReconnect = setTimeout(() => {
      if (hostRoomCode) connectHostWs(baseUrl);
    }, 1000);
  };
}

async function startHostRoom() {
  if (hostWs || hostPeer) return drawQrForRoom();

  hostRoomCode = generateRoomCode();
  $('room-code-text').textContent = hostRoomCode;
  $('mp-host-status').textContent = 'Starting room...';
  updateHostUI();

  // 1. Embedded offline server inside Android APK
  const localHost = getLocalHostPlugin();
  if (localHost) {
    try {
      androidHostInfo = await localHost.startServer({ port: 8000 });
      await drawQrForRoom();
      connectHostWs(`http://127.0.0.1:${androidHostInfo.port}`);
      return;
    } catch (err) {
      console.error('LocalHost startServer failed:', err);
      $('mp-host-status').textContent = 'Could not start offline hotspot server';
      await drawQrForRoom();
      return;
    }
  }

  await drawQrForRoom();

  // 2. Laptop Python server.py WebSocket server
  if (await checkLocalWs()) {
    connectHostWs();
    return;
  }

  // 3. Fallback PeerJS (uses local ./vendor/peerjs.min.js)
  const PeerCtor = getPeerCtor();
  if (!PeerCtor) {
    $('mp-host-status').textContent = 'Run python server.py to enable phone controllers.';
    return;
  }

  hostPeer = new PeerCtor(`${ROOM_PREFIX}${hostRoomCode}`);

  hostPeer.on('open', () => {
    $('mp-host-status').textContent = 'Room ready — scan QR on your phone';
    updateHostUI();
  });

  hostPeer.on('connection', (conn) => {
    conn.on('open', () => {
      const used = new Set([...hostClients.values()].map((c) => c.player));
      const pool = reserveP1 ? [2, 3, 4] : [1, 2, 3, 4];
      const slot = pool.find((s) => !used.has(s)) || null;
      if (!slot) {
        conn.send({ t: 'full' });
        setTimeout(() => conn.close(), 200);
        return;
      }
      hostClients.set(conn.peer, { conn, player: slot, held: new Set() });
      conn.send({ t: 'assign', player: slot, title: currentGame ? currentGame.title : 'Waiting for game...', zapper: isZapperMode });
      updateHostUI();
      showToast(`Phone joined as Player ${slot}`);
    });

    conn.on('data', (msg) => {
      const entry = hostClients.get(conn.peer);
      if (!entry || !msg || typeof msg !== 'object') return;
      if (msg.t === 'btn' && VALID_BUTTONS.has(msg.b)) {
        if (msg.d) entry.held.add(msg.b);
        else entry.held.delete(msg.b);
      }
      if (msg.t === 'cmd' && entry.player !== 1) return;
      handleHostIncomingMessage(msg, entry.player);
    });

    const cleanup = () => {
      const entry = hostClients.get(conn.peer);
      if (!entry) return;
      entry.held.forEach((b) => pressCore(entry.player, b, false));
      const slot = entry.player;
      if (slot === 1) setRewinding(false);
      hostClients.delete(conn.peer);
      updateHostUI();
      showToast(`Player ${slot} phone disconnected`);
    };
    conn.on('close', cleanup);
    conn.on('error', cleanup);
  });
}

function stopHostRoom() {
  setRewinding(false);
  clearTimeout(hostWsReconnect);
  hostRoomCode = '';
  if (hostWs) {
    const old = hostWs;
    hostWs = null;
    try { old.close(); } catch {}
  }
  wsConnectedPlayers.clear();

  hostClients.forEach(({ conn, player, held }) => {
    held.forEach((b) => pressCore(player, b, false));
    try { conn.close(); } catch {}
  });
  hostClients.clear();
  if (hostPeer) {
    try { hostPeer.destroy(); } catch {}
    hostPeer = null;
  }

  const localHost = getLocalHostPlugin();
  if (localHost && androidHostInfo) {
    localHost.stopServer().catch(() => {});
    androidHostInfo = null;
  }

  $('room-code-text').textContent = '----';
  updateHostUI();
}

function swapHostPlayers() {
  setRewinding(false);
  releaseAllPlayers();

  if (hostWs?.readyState === WebSocket.OPEN) {
    hostWs.send(JSON.stringify({ t: 'rotate' }));
    showToast('Rotated players');
    return;
  }

  const entries = [...hostClients.values()].sort((a, b) => a.player - b.player);
  const pool = reserveP1 ? [2, 3, 4] : [1, 2, 3, 4];
  entries.forEach((e) => e.held.clear());
  if (entries.length === 1) {
    const idx = pool.indexOf(entries[0].player);
    entries[0].player = pool[(idx + 1) % pool.length];
  } else if (entries.length >= 2) {
    const oldSlots = entries.map((e) => e.player);
    entries.forEach((e, i) => { e.player = oldSlots[(i + 1) % oldSlots.length]; });
  }
  entries.forEach((e) => {
    if (e.conn.open) e.conn.send({ t: 'assign', player: e.player, title: currentGame?.title || 'Ready', zapper: isZapperMode });
  });
  updateHostUI();
  showToast('Rotated players');
}

// --- Phone Controller Mode ---
function setAimPadOpen(open) {
  isAimPadOpen = Boolean(open);
  $('aim-pad').hidden = !isAimPadOpen;
  $('btn-ctrl-aim').classList.toggle('active', isAimPadOpen);
}

function setCtrlPlayerTheme(player) {
  const p = Math.min(MAX_PLAYERS, Math.max(1, Number(player) || 1));
  ctrlPlayerNum = p;
  const tag = $('ctrl-player-tag');
  tag.textContent = `P${p}`;
  tag.className = `player-tag p${p}`;
  document.body.classList.remove('player-2', 'player-3', 'player-4');
  if (p >= 2) document.body.classList.add(`player-${p}`);
  // Only Player 1 gets Rewind, Menu & Pause couch buttons
  $('btn-ctrl-rewind').hidden = p !== 1;
  $('btn-ctrl-menu').hidden = p !== 1;
  $('btn-ctrl-pause').hidden = p !== 1;
  if (p !== 1) stopRewindControls();
  applyPadStyle(p);
}

function connectPadWs() {
  if (!isControllerMode || !ctrlRoomCode) return;
  clearTimeout(ctrlWsReconnect);
  ctrlWsOpenedOnce = false;

  const ws = new WebSocket(wsUrl({ role: 'pad', room: ctrlRoomCode, cid: myClientId }, ctrlServerBase));
  ctrlWs = ws;

  ws.onopen = () => {
    ctrlWsOpenedOnce = true;
    $('ctrl-status').textContent = `Connected as P${ctrlPlayerNum} ✓`;
  };

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.t === 'assign') {
        setCtrlPlayerTheme(msg.player);
        $('ctrl-status').textContent = `Connected as P${msg.player} ✓`;
        $('ctrl-game').textContent = `${msg.title || 'Ready'} • Room ${ctrlRoomCode}`;
        hostZapperBroadcast = Boolean(msg.zapper);
        $('btn-ctrl-aim').hidden = !hostZapperBroadcast && !isAimPadOpen;
        navigator.vibrate?.([20, 40, 20]);
      } else if (msg.t === 'game') {
        $('ctrl-game').textContent = `${msg.title} • Room ${ctrlRoomCode}`;
      } else if (msg.t === 'zapper') {
        hostZapperBroadcast = Boolean(msg.v);
        $('btn-ctrl-aim').hidden = !hostZapperBroadcast && !isAimPadOpen;
        if (hostZapperBroadcast) showToast('Zapper ON — tap 🎯 to aim!');
      } else if (msg.t === 'full') {
        $('ctrl-status').textContent = 'Room is full (4 players max)';
        ctrlRoomCode = '';
        ws.close();
      }
    } catch {}
  };

  ws.onclose = () => {
    if (ctrlWs !== ws || !isControllerMode || !ctrlRoomCode) return;
    $('ctrl-status').textContent = ctrlWsOpenedOnce
      ? 'Reconnecting...'
      : "Turn on Host's Mobile Hotspot & check IP";
    ctrlWsReconnect = setTimeout(connectPadWs, 1500);
  };
}

async function enterControllerMode(rawCode, rawServerUrl = '') {
  let code = (rawCode || '').trim().toUpperCase();
  let serverInput = (rawServerUrl || '').trim();

  // Support pasting a full QR URL like http://192.168.43.1:8000/?room=ABCD
  if (serverInput.includes('room=')) {
    try {
      const parsed = new URL(/^[a-z]+:\/\//i.test(serverInput) ? serverInput : `http://${serverInput}`);
      const urlCode = (parsed.searchParams.get('room') || '').trim().toUpperCase();
      if (urlCode.length === 4) code = urlCode;
      serverInput = `${parsed.protocol}//${parsed.host}`;
    } catch {}
  }

  if (code.length !== 4) {
    $('join-hint').textContent = 'Please enter the 4-letter Room Code shown on the host screen.';
    return showToast('Enter the 4-letter Room Code');
  }

  ctrlServerBase = normalizeServerUrl(serverInput);
  if (ctrlServerBase) localStorage.setItem('nes-pocket-server-url', ctrlServerBase);

  ctrlRoomCode = code;
  isControllerMode = true;
  document.body.classList.add('controller-mode');
  setAimPadOpen(false);
  setCtrlPlayerTheme(1);
  applyActiveLayout();
  $('ctrl-status').textContent = 'Connecting...';
  $('ctrl-game').textContent = `Room ${code}`;
  $('btn-ctrl-aim').hidden = true;
  $('join-modal').hidden = true;
  $('pad-style-popover').hidden = true;

  navigator.wakeLock?.request('screen').then((l) => (wakeLock = l)).catch(() => {});

  // In APK or when explicit host IP is given, connect straight via WebSocket
  if (ctrlServerBase || (await checkLocalWs(''))) {
    connectPadWs();
    return;
  }

  const PeerCtor = getPeerCtor();
  if (!PeerCtor) {
    $('ctrl-status').textContent = "Turn on Host's Mobile Hotspot and enter its IP";
    return;
  }

  ctrlPeer = new PeerCtor();
  ctrlPeer.on('open', () => {
    ctrlConn = ctrlPeer.connect(`${ROOM_PREFIX}${code}`, { reliable: true, serialization: 'json' });
    ctrlConn.on('open', () => { $('ctrl-status').textContent = `Connected as P${ctrlPlayerNum} ✓`; });
    ctrlConn.on('data', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'assign') {
        setCtrlPlayerTheme(msg.player);
        $('ctrl-status').textContent = `Connected as P${msg.player} ✓`;
        if (msg.title) $('ctrl-game').textContent = `${msg.title} • Room ${code}`;
        hostZapperBroadcast = Boolean(msg.zapper);
        $('btn-ctrl-aim').hidden = !hostZapperBroadcast && !isAimPadOpen;
        navigator.vibrate?.([20, 40, 20]);
      } else if (msg.t === 'game') {
        $('ctrl-game').textContent = `${msg.title} • Room ${code}`;
      } else if (msg.t === 'zapper') {
        hostZapperBroadcast = Boolean(msg.v);
        $('btn-ctrl-aim').hidden = !hostZapperBroadcast && !isAimPadOpen;
      } else if (msg.t === 'full') {
        $('ctrl-status').textContent = 'Room is full (4 players max)';
      }
    });
    ctrlConn.on('close', () => { $('ctrl-status').textContent = 'Disconnected'; });
  });

  ctrlPeer.on('error', (err) => {
    $('ctrl-status').textContent =
      err.type === 'peer-unavailable' ? 'Room not found' : "Turn on Host's Mobile Hotspot and connect to it first";
  });
}

function exitControllerMode() {
  clearTouchInputs();
  stopRewindControls();
  clearTimeout(ctrlWsReconnect);
  ctrlRoomCode = '';
  ctrlServerBase = '';
  hostZapperBroadcast = false;
  setAimPadOpen(false);

  if (ctrlWs) {
    const old = ctrlWs;
    ctrlWs = null;
    try {
      if (old.readyState === WebSocket.OPEN) old.send(JSON.stringify({ t: 'releaseAll' }));
      old.close();
    } catch {}
  }
  if (ctrlConn?.open) {
    try { ctrlConn.close(); } catch {}
  }
  ctrlConn = null;
  if (ctrlPeer) {
    try { ctrlPeer.destroy(); } catch {}
    ctrlPeer = null;
  }
  isControllerMode = false;
  if (isEditingControls) closeLayoutEditor();
  $('pad-style-popover').hidden = true;
  document.body.classList.remove('controller-mode', 'player-2', 'player-3', 'player-4');
  applyPadStyle(1);
  applyActiveLayout();
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  if (location.search.includes('room=')) {
    history.replaceState(null, '', location.pathname);
  }
}

function sendPadMessage(payload) {
  if (!isControllerMode) return;
  if (ctrlWs?.readyState === WebSocket.OPEN) {
    ctrlWs.send(JSON.stringify(payload));
  } else if (ctrlConn?.open) {
    ctrlConn.send(payload);
  }
}

function sendPadCommand(cmd, down) {
  if (!isControllerMode || ctrlPlayerNum !== 1) return;
  const payload = down === undefined ? { t: 'cmd', c: cmd } : { t: 'cmd', c: cmd, d: down ? 1 : 0 };
  sendPadMessage(payload);
  if (down === undefined || down) haptic(14);
}

function emitTouchButton(button, isDown) {
  if (!isControllerMode) {
    pressCore(1, button, isDown);
    return;
  }
  sendPadMessage({ t: 'btn', b: button, d: isDown ? 1 : 0 });
}

// --- Multi-Touch 8-Way D-Pad + Thumb-Roll A/B + Turbo + Rewind + Aim Pad ---
function haptic(ms = 12) {
  navigator.vibrate?.(ms);
}

function safeCapture(el, pointerId) {
  try { el.setPointerCapture(pointerId); } catch {}
}

function setupRewindButtons() {
  const stopFns = [];

  const bindHold = (el, onDown, onUp) => {
    const pointers = new Set();
    const release = (e) => {
      if (e) pointers.delete(e.pointerId);
      else pointers.clear();
      if (pointers.size === 0 && el.classList.contains('active')) {
        el.classList.remove('active');
        onUp();
      }
    };
    el.addEventListener('pointerdown', (e) => {
      if (el.disabled || el.hidden) return;
      e.preventDefault();
      safeCapture(el, e.pointerId);
      if (pointers.size === 0) {
        el.classList.add('active');
        onDown();
      }
      pointers.add(e.pointerId);
    });
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('lostpointercapture', release);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    stopFns.push(() => release());
  };

  bindHold($('btn-rewind'), () => setRewinding(true), () => setRewinding(false));
  bindHold($('btn-hud-rewind'), () => setRewinding(true), () => setRewinding(false));
  bindHold($('btn-ctrl-rewind'), () => sendPadCommand('rewind', true), () => sendPadCommand('rewind', false));

  stopRewindControls = () => {
    stopFns.forEach((fn) => fn());
    setRewinding(false);
  };
}

function setupZapperAimPad() {
  const surface = $('aim-surface');
  const dot = $('aim-dot');

  const updateLocalAim = (e) => {
    const rect = surface.getBoundingClientRect();
    aimX = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
    aimY = Math.min(1, Math.max(0, (e.clientY - rect.top) / Math.max(1, rect.height)));
    dot.style.left = `${aimX * 100}%`;
    dot.style.top = `${aimY * 100}%`;
  };

  surface.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    safeCapture(surface, e.pointerId);
    updateLocalAim(e);
    haptic(10);
    sendPadMessage({ t: 'fire', x: aimX, y: aimY, d: 1, offscreen: false });
  });
  surface.addEventListener('pointermove', (e) => {
    e.preventDefault();
    updateLocalAim(e);
    const now = performance.now();
    if (now - lastAimSentAt >= 24) {
      lastAimSentAt = now;
      sendPadMessage({ t: 'aim', x: aimX, y: aimY });
    }
  });
  const endSurface = () => {
    sendPadMessage({ t: 'fire', x: aimX, y: aimY, d: 0, offscreen: false });
  };
  surface.addEventListener('pointerup', endSurface);
  surface.addEventListener('pointercancel', endSurface);
  surface.addEventListener('contextmenu', (e) => e.preventDefault());

  const fireBtn = $('btn-aim-fire');
  fireBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    safeCapture(fireBtn, e.pointerId);
    haptic(14);
    sendPadMessage({ t: 'fire', x: aimX, y: aimY, d: 1, offscreen: false });
  });
  const endFire = () => sendPadMessage({ t: 'fire', x: aimX, y: aimY, d: 0, offscreen: false });
  fireBtn.addEventListener('pointerup', endFire);
  fireBtn.addEventListener('pointercancel', endFire);

  const reloadBtn = $('btn-aim-reload');
  reloadBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    safeCapture(reloadBtn, e.pointerId);
    haptic(12);
    sendPadMessage({ t: 'fire', x: 0, y: 0, d: 1, offscreen: true });
  });
  const endReload = () => sendPadMessage({ t: 'fire', x: 0, y: 0, d: 0, offscreen: true });
  reloadBtn.addEventListener('pointerup', endReload);
  reloadBtn.addEventListener('pointercancel', endReload);

  $('btn-aim-back').onclick = () => setAimPadOpen(false);
  $('btn-ctrl-aim').onclick = () => setAimPadOpen(!isAimPadOpen);

  // Local reticle tracking on the host screen when Zapper mode is ON
  const viewport = $('screen-viewport');
  viewport.addEventListener('pointermove', (e) => {
    if (!isZapperMode || !nostalgist) return;
    const canvas = viewport.querySelector('canvas');
    if (!canvas) return;
    const cRect = getCanvasVideoRect(canvas);
    const nx = (e.clientX - cRect.left) / Math.max(1, cRect.width);
    const ny = (e.clientY - cRect.top) / Math.max(1, cRect.height);
    positionReticle(nx, ny);
  });
  viewport.addEventListener('pointerdown', (e) => {
    if (!isZapperMode || !nostalgist) return;
    const canvas = viewport.querySelector('canvas');
    if (!canvas || e.target !== canvas) return;
    const cRect = getCanvasVideoRect(canvas);
    const nx = (e.clientX - cRect.left) / Math.max(1, cRect.width);
    const ny = (e.clientY - cRect.top) / Math.max(1, cRect.height);
    positionReticle(nx, ny);
    $('zapper-reticle').classList.add('fire');
  });
  viewport.addEventListener('pointerup', () => {
    $('zapper-reticle').classList.remove('fire');
  });
}

function setupTouchControls() {
  const cleanups = [];

  // Select & Start
  document.querySelectorAll('[data-btn]').forEach((btn) => {
    const key = btn.dataset.btn;
    const pointers = new Set();

    const release = (e) => {
      pointers.delete(e.pointerId);
      if (pointers.size === 0 && btn.classList.contains('active')) {
        btn.classList.remove('active');
        emitTouchButton(key, false);
      }
    };

    cleanups.push(() => {
      if (pointers.size || btn.classList.contains('active')) {
        pointers.clear();
        btn.classList.remove('active');
        emitTouchButton(key, false);
      }
    });

    btn.addEventListener('pointerdown', (e) => {
      if (isEditingControls) return;
      e.preventDefault();
      safeCapture(btn, e.pointerId);
      if (pointers.size === 0) haptic();
      pointers.add(e.pointerId);
      btn.classList.add('active');
      emitTouchButton(key, true);
    });
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('lostpointercapture', release);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  });

  // Turbo B & Turbo A (10 Hz / 50ms clean 3-frame pulse at 60fps NES)
  document.querySelectorAll('[data-turbo]').forEach((btn) => {
    const key = btn.dataset.turbo;
    const pointers = new Set();
    let timer = null;
    let pulseOn = false;

    const stopTurbo = () => {
      clearInterval(timer);
      timer = null;
      if (pulseOn) {
        pulseOn = false;
        emitTouchButton(key, false);
      }
      btn.classList.remove('active');
    };

    const startTurbo = () => {
      if (timer) return;
      btn.classList.add('active');
      pulseOn = true;
      emitTouchButton(key, true);
      timer = setInterval(() => {
        pulseOn = !pulseOn;
        emitTouchButton(key, pulseOn);
      }, 50);
    };

    cleanups.push(() => {
      pointers.clear();
      stopTurbo();
    });

    const release = (e) => {
      pointers.delete(e.pointerId);
      if (pointers.size === 0) stopTurbo();
    };

    btn.addEventListener('pointerdown', (e) => {
      if (isEditingControls) return;
      e.preventDefault();
      safeCapture(btn, e.pointerId);
      if (pointers.size === 0) haptic(14);
      pointers.add(e.pointerId);
      startTurbo();
    });
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('lostpointercapture', release);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  });

  // 8-Way Multi-Touch D-Pad
  const dpad = $('dpad');
  const arms = {
    up: dpad.querySelector('[data-dir="up"]'),
    down: dpad.querySelector('[data-dir="down"]'),
    left: dpad.querySelector('[data-dir="left"]'),
    right: dpad.querySelector('[data-dir="right"]'),
  };
  const diags = {
    ul: dpad.querySelector('[data-diag="ul"]'),
    ur: dpad.querySelector('[data-diag="ur"]'),
    dl: dpad.querySelector('[data-diag="dl"]'),
    dr: dpad.querySelector('[data-diag="dr"]'),
  };

  const dpadPointers = new Map();
  let seqCounter = 0;
  let activeDirs = new Set();

  function getDirsFromPoint(e) {
    const rect = dpad.getBoundingClientRect();
    const dx = e.clientX - (rect.left + rect.width / 2);
    const dy = e.clientY - (rect.top + rect.height / 2);
    const r = Math.hypot(dx, dy);
    if (r < rect.width * 0.11) return new Set();

    const deg = Math.atan2(dy, dx) * (180 / Math.PI);
    const out = new Set();
    if (deg >= -25 && deg <= 25) out.add('right');
    else if (deg > 25 && deg < 65) { out.add('down'); out.add('right'); }
    else if (deg >= 65 && deg <= 115) out.add('down');
    else if (deg > 115 && deg < 155) { out.add('down'); out.add('left'); }
    else if (deg >= 155 || deg <= -155) out.add('left');
    else if (deg > -155 && deg < -115) { out.add('up'); out.add('left'); }
    else if (deg >= -115 && deg <= -65) out.add('up');
    else if (deg > -65 && deg < -25) { out.add('up'); out.add('right'); }
    return out;
  }

  function syncDpad() {
    const latestSeq = { up: 0, down: 0, left: 0, right: 0 };
    dpadPointers.forEach(({ dirs, seq }) => {
      dirs.forEach((d) => { if (seq > latestSeq[d]) latestSeq[d] = seq; });
    });

    const next = new Set();
    for (const d of ['up', 'down', 'left', 'right']) {
      if (latestSeq[d] > 0) next.add(d);
    }
    if (next.has('left') && next.has('right')) {
      next.delete(latestSeq.left >= latestSeq.right ? 'right' : 'left');
    }
    if (next.has('up') && next.has('down')) {
      next.delete(latestSeq.up >= latestSeq.down ? 'down' : 'up');
    }

    let pressedNew = false;
    for (const d of ['up', 'down', 'left', 'right']) {
      const wasOn = activeDirs.has(d);
      const isOn = next.has(d);
      if (!wasOn && isOn) {
        arms[d].classList.add('active');
        emitTouchButton(d, true);
        pressedNew = true;
      } else if (wasOn && !isOn) {
        arms[d].classList.remove('active');
        emitTouchButton(d, false);
      }
    }

    diags.ul.classList.toggle('active', next.has('up') && next.has('left'));
    diags.ur.classList.toggle('active', next.has('up') && next.has('right'));
    diags.dl.classList.toggle('active', next.has('down') && next.has('left'));
    diags.dr.classList.toggle('active', next.has('down') && next.has('right'));

    if (pressedNew) haptic(10);
    activeDirs = next;
  }

  dpad.addEventListener('pointerdown', (e) => {
    if (isEditingControls) return;
    e.preventDefault();
    safeCapture(dpad, e.pointerId);
    dpadPointers.set(e.pointerId, { dirs: getDirsFromPoint(e), seq: ++seqCounter });
    syncDpad();
  });
  dpad.addEventListener('pointermove', (e) => {
    if (isEditingControls) return;
    const entry = dpadPointers.get(e.pointerId);
    if (!entry) return;
    e.preventDefault();
    const nextDirs = getDirsFromPoint(e);
    if (nextDirs.size !== entry.dirs.size || [...nextDirs].some((d) => !entry.dirs.has(d))) {
      entry.dirs = nextDirs;
      entry.seq = ++seqCounter;
      syncDpad();
    }
  });
  const endDpad = (e) => { if (dpadPointers.delete(e.pointerId)) syncDpad(); };
  dpad.addEventListener('pointerup', endDpad);
  dpad.addEventListener('pointercancel', endDpad);
  dpad.addEventListener('lostpointercapture', endDpad);
  dpad.addEventListener('contextmenu', (e) => e.preventDefault());

  // Independent B & A Multi-Touch Thumb-Roll (live circular hit-testing)
  const touchSurface = $('touch-controls');
  const abEls = {
    b: $('ctrl-btn-b'),
    a: $('ctrl-btn-a'),
  };
  const abPointers = new Map();
  let activeAb = new Set();

  function getAbFromPoint(e) {
    const hit = new Set();
    for (const key of ['b', 'a']) {
      const el = abEls[key];
      if (!el || el.classList.contains('layout-hidden')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) continue;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (Math.hypot(e.clientX - cx, e.clientY - cy) <= rect.width * 0.68) hit.add(key);
    }
    return hit;
  }

  function syncAb() {
    const next = new Set();
    abPointers.forEach((set) => set.forEach((k) => next.add(k)));

    let pressedNew = false;
    for (const k of ['b', 'a']) {
      const wasOn = activeAb.has(k);
      const isOn = next.has(k);
      if (!wasOn && isOn) {
        abEls[k].classList.add('active');
        emitTouchButton(k, true);
        pressedNew = true;
      } else if (wasOn && !isOn) {
        abEls[k].classList.remove('active');
        emitTouchButton(k, false);
      }
    }
    if (pressedNew) haptic(12);
    activeAb = next;
  }

  for (const key of ['b', 'a']) {
    const el = abEls[key];
    el.addEventListener('pointerdown', (e) => {
      if (isEditingControls) return;
      e.preventDefault();
      safeCapture(el, e.pointerId);
      const hits = getAbFromPoint(e);
      if (hits.size === 0) hits.add(key);
      abPointers.set(e.pointerId, hits);
      syncAb();
    });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  touchSurface.addEventListener('pointermove', (e) => {
    if (isEditingControls || !abPointers.has(e.pointerId)) return;
    e.preventDefault();
    abPointers.set(e.pointerId, getAbFromPoint(e));
    syncAb();
  });
  const endAb = (e) => {
    if (abPointers.delete(e.pointerId)) syncAb();
  };
  touchSurface.addEventListener('pointerup', endAb);
  touchSurface.addEventListener('pointercancel', endAb);
  touchSurface.addEventListener('lostpointercapture', endAb);

  clearTouchInputs = () => {
    dpadPointers.clear();
    syncDpad();
    abPointers.clear();
    syncAb();
    cleanups.forEach((fn) => fn());
  };
}

// ======================================================
// PPSSPP-Style Touch Control Layout Editor (4 Profiles)
// ======================================================
const LAYOUT_IDS = ['dpad', 'btn-b', 'btn-a', 'turbo-b', 'turbo-a', 'btn-select', 'btn-start'];
const DEFAULT_LAYOUTS = {
  'standalone-landscape': {
    opacity: 0.72,
    snap: true,
    items: {
      dpad:         { x: 16, y: 68, scale: 1, hidden: false },
      'btn-b':      { x: 78, y: 76, scale: 1, hidden: false },
      'btn-a':      { x: 89, y: 60, scale: 1, hidden: false },
      'turbo-b':    { x: 78, y: 50, scale: 1, hidden: false },
      'turbo-a':    { x: 89, y: 36, scale: 1, hidden: false },
      'btn-select': { x: 42, y: 90, scale: 1, hidden: false },
      'btn-start':  { x: 58, y: 90, scale: 1, hidden: false },
    },
  },
  'standalone-portrait': {
    opacity: 1,
    snap: true,
    items: {
      dpad:         { x: 24, y: 58, scale: 1, hidden: false },
      'btn-b':      { x: 70, y: 70, scale: 1, hidden: false },
      'btn-a':      { x: 87, y: 52, scale: 1, hidden: false },
      'turbo-b':    { x: 70, y: 34, scale: 1, hidden: false },
      'turbo-a':    { x: 87, y: 20, scale: 1, hidden: false },
      'btn-select': { x: 37, y: 14, scale: 1, hidden: false },
      'btn-start':  { x: 63, y: 14, scale: 1, hidden: false },
    },
  },
  'controller-landscape': {
    opacity: 1,
    snap: true,
    items: {
      dpad:         { x: 18, y: 56, scale: 1, hidden: false },
      'btn-b':      { x: 74, y: 68, scale: 1, hidden: false },
      'btn-a':      { x: 87, y: 48, scale: 1, hidden: false },
      'turbo-b':    { x: 74, y: 26, scale: 1, hidden: false },
      'turbo-a':    { x: 87, y: 16, scale: 1, hidden: false },
      'btn-select': { x: 42, y: 84, scale: 1, hidden: false },
      'btn-start':  { x: 58, y: 84, scale: 1, hidden: false },
    },
  },
  'controller-portrait': {
    opacity: 1,
    snap: true,
    items: {
      dpad:         { x: 26, y: 62, scale: 1, hidden: false },
      'btn-b':      { x: 68, y: 70, scale: 1, hidden: false },
      'btn-a':      { x: 85, y: 52, scale: 1, hidden: false },
      'turbo-b':    { x: 68, y: 34, scale: 1, hidden: false },
      'turbo-a':    { x: 85, y: 20, scale: 1, hidden: false },
      'btn-select': { x: 36, y: 14, scale: 1, hidden: false },
      'btn-start':  { x: 64, y: 14, scale: 1, hidden: false },
    },
  },
};

let editorMode = 'move';
let editorSelectedId = 'dpad';
let activeLayoutData = null;

function getCurrentLayoutProfile() {
  const mode = isControllerMode ? 'controller' : 'standalone';
  const orient = window.innerWidth >= window.innerHeight ? 'landscape' : 'portrait';
  return `${mode}-${orient}`;
}

function layoutStorageKey(profile) {
  return `nes-pocket-layout:${profile}`;
}

function cloneDefaultLayout(profile) {
  const base = DEFAULT_LAYOUTS[profile] || DEFAULT_LAYOUTS['standalone-landscape'];
  const items = {};
  for (const id of LAYOUT_IDS) {
    items[id] = { ...base.items[id] };
  }
  return { opacity: base.opacity, snap: base.snap, items };
}

function loadLayoutProfile(profile = getCurrentLayoutProfile()) {
  const def = cloneDefaultLayout(profile);
  try {
    const raw = JSON.parse(localStorage.getItem(layoutStorageKey(profile)) || 'null');
    if (!raw || typeof raw !== 'object') return def;
    const opacity = Math.min(1, Math.max(0.2, Number(raw.opacity) || def.opacity));
    const snap = typeof raw.snap === 'boolean' ? raw.snap : def.snap;
    const items = {};
    for (const id of LAYOUT_IDS) {
      const saved = raw.items?.[id] || {};
      items[id] = {
        x: Math.min(98, Math.max(2, Number.isFinite(Number(saved.x)) ? Number(saved.x) : def.items[id].x)),
        y: Math.min(98, Math.max(2, Number.isFinite(Number(saved.y)) ? Number(saved.y) : def.items[id].y)),
        scale: Math.min(1.6, Math.max(0.6, Number(saved.scale) || def.items[id].scale)),
        hidden: Boolean(saved.hidden),
      };
    }
    return { opacity, snap, items };
  } catch {
    return def;
  }
}

function saveLayoutProfile(profile, data) {
  localStorage.setItem(layoutStorageKey(profile), JSON.stringify(data));
}

function applyActiveLayout() {
  const profile = getCurrentLayoutProfile();
  activeLayoutData = loadLayoutProfile(profile);
  document.documentElement.style.setProperty('--pad-opacity', String(activeLayoutData.opacity));
  document.querySelectorAll('.pad-control').forEach((el) => {
    const id = el.dataset.layoutId;
    const cfg = activeLayoutData.items[id];
    if (!cfg) return;
    el.style.setProperty('--cx', String(cfg.x));
    el.style.setProperty('--cy', String(cfg.y));
    el.style.setProperty('--ctrl-scale', String(cfg.scale));
    el.classList.toggle('layout-hidden', Boolean(cfg.hidden));
  });
  if (isEditingControls) syncEditorToolbar();
}

function syncEditorToolbar() {
  if (!activeLayoutData) return;
  document.querySelectorAll('[data-ed-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.edMode === editorMode);
  });
  const el = document.querySelector(`.pad-control[data-layout-id="${editorSelectedId}"]`);
  const item = activeLayoutData.items[editorSelectedId] || { scale: 1, hidden: false };
  $('ed-selected-name').textContent = (el?.dataset.label || editorSelectedId) + (item.hidden ? ' (Hidden)' : '');
  const sizePct = Math.round(item.scale * 100);
  $('ed-size-slider').value = String(sizePct);
  $('ed-size-val').textContent = `${sizePct}%`;
  const opPct = Math.round(activeLayoutData.opacity * 100);
  $('ed-opacity-slider').value = String(opPct);
  $('ed-opacity-val').textContent = `${opPct}%`;
  $('btn-ed-snap').classList.toggle('active', Boolean(activeLayoutData.snap));
  document.querySelectorAll('.pad-control').forEach((c) => {
    c.classList.toggle('ed-selected', c.dataset.layoutId === editorSelectedId);
  });
}

function getSafeInsetsPx() {
  const cs = getComputedStyle(document.documentElement);
  return {
    top: parseFloat(cs.getPropertyValue('--sat')) || 0,
    right: parseFloat(cs.getPropertyValue('--sar')) || 0,
    bottom: parseFloat(cs.getPropertyValue('--sab')) || 0,
    left: parseFloat(cs.getPropertyValue('--sal')) || 0,
  };
}

function openLayoutEditor() {
  if (isEditingControls) return;
  clearTouchInputs();
  stopRewindControls();
  $('pad-style-popover').hidden = true;
  MODAL_IDS.forEach((id) => ($(id).hidden = true));
  wasPausedBeforeEdit = isPaused;
  if (nostalgist && !isPaused) setPaused(true);

  isEditingControls = true;
  editorMode = 'move';
  editorSelectedId = 'dpad';
  document.body.classList.add('editing-controls');
  $('layout-editor-bar').hidden = false;
  applyActiveLayout();
  syncEditorToolbar();
}

function closeLayoutEditor() {
  if (!isEditingControls) return;
  const profile = getCurrentLayoutProfile();
  if (activeLayoutData) saveLayoutProfile(profile, activeLayoutData);
  isEditingControls = false;
  document.body.classList.remove('editing-controls');
  $('layout-editor-bar').hidden = true;
  document.querySelectorAll('.pad-control.ed-selected').forEach((c) => c.classList.remove('ed-selected'));
  if (nostalgist && !wasPausedBeforeEdit) setPaused(false);
  showToast('Control layout saved');
}

function setupLayoutEditor() {
  const surface = $('touch-controls');
  let drag = null;

  document.querySelectorAll('.pad-control').forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      if (!isEditingControls) return;
      e.preventDefault();
      e.stopPropagation();
      const id = el.dataset.layoutId;
      editorSelectedId = id;
      const item = activeLayoutData.items[id];
      if (!item) return;

      if (editorMode === 'visibility') {
        item.hidden = !item.hidden;
        el.classList.toggle('layout-hidden', item.hidden);
        saveLayoutProfile(getCurrentLayoutProfile(), activeLayoutData);
        syncEditorToolbar();
        haptic(10);
        return;
      }

      safeCapture(el, e.pointerId);
      const sRect = surface.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      drag = {
        pointerId: e.pointerId,
        id,
        el,
        startX: e.clientX,
        startY: e.clientY,
        origX: item.x,
        origY: item.y,
        origScale: item.scale,
        sRect,
        halfW: eRect.width / 2,
        halfH: eRect.height / 2,
      };
      syncEditorToolbar();
    });

    el.addEventListener('pointermove', (e) => {
      if (!isEditingControls || !drag || drag.pointerId !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      const item = activeLayoutData.items[drag.id];
      if (!item) return;

      if (editorMode === 'move') {
        const w = Math.max(1, drag.sRect.width);
        const h = Math.max(1, drag.sRect.height);
        let nx = drag.origX + ((e.clientX - drag.startX) / w) * 100;
        let ny = drag.origY + ((e.clientY - drag.startY) / h) * 100;
        if (activeLayoutData.snap) {
          nx = Math.round(nx / 2) * 2;
          ny = Math.round(ny / 2) * 2;
        }
        const ins = getSafeInsetsPx();
        const minX = ((ins.left + Math.min(drag.halfW, w * 0.28)) / w) * 100;
        const maxX = 100 - ((ins.right + Math.min(drag.halfW, w * 0.28)) / w) * 100;
        const minY = ((Math.min(drag.halfH, h * 0.28)) / h) * 100;
        const maxY = 100 - ((ins.bottom + Math.min(drag.halfH, h * 0.28)) / h) * 100;
        item.x = Math.min(Math.max(minX, maxX), Math.max(minX, nx));
        item.y = Math.min(Math.max(minY, maxY), Math.max(minY, ny));
        drag.el.style.setProperty('--cx', String(item.x));
        drag.el.style.setProperty('--cy', String(item.y));
      } else if (editorMode === 'resize') {
        const delta = (drag.startY - e.clientY) / 140;
        item.scale = Math.min(1.6, Math.max(0.6, Math.round((drag.origScale + delta) * 20) / 20));
        drag.el.style.setProperty('--ctrl-scale', String(item.scale));
        syncEditorToolbar();
      }
    });

    const endDrag = (e) => {
      if (!drag || drag.pointerId !== e.pointerId) return;
      saveLayoutProfile(getCurrentLayoutProfile(), activeLayoutData);
      drag = null;
    };
    el.addEventListener('pointerup', endDrag);
    el.addEventListener('pointercancel', endDrag);
    el.addEventListener('lostpointercapture', endDrag);
  });

  document.querySelectorAll('[data-ed-mode]').forEach((btn) => {
    btn.onclick = () => {
      editorMode = btn.dataset.edMode;
      syncEditorToolbar();
    };
  });
  $('ed-size-slider').oninput = (e) => {
    const item = activeLayoutData?.items[editorSelectedId];
    if (!item) return;
    item.scale = Number(e.target.value) / 100;
    const el = document.querySelector(`.pad-control[data-layout-id="${editorSelectedId}"]`);
    el?.style.setProperty('--ctrl-scale', String(item.scale));
    $('ed-size-val').textContent = `${e.target.value}%`;
    saveLayoutProfile(getCurrentLayoutProfile(), activeLayoutData);
  };
  $('ed-opacity-slider').oninput = (e) => {
    if (!activeLayoutData) return;
    activeLayoutData.opacity = Number(e.target.value) / 100;
    document.documentElement.style.setProperty('--pad-opacity', String(activeLayoutData.opacity));
    $('ed-opacity-val').textContent = `${e.target.value}%`;
    saveLayoutProfile(getCurrentLayoutProfile(), activeLayoutData);
  };
  $('btn-ed-snap').onclick = () => {
    if (!activeLayoutData) return;
    activeLayoutData.snap = !activeLayoutData.snap;
    saveLayoutProfile(getCurrentLayoutProfile(), activeLayoutData);
    syncEditorToolbar();
  };
  $('btn-ed-flip').onclick = () => {
    $('layout-editor-bar').classList.toggle('pos-bottom');
  };
  $('btn-ed-reset').onclick = () => {
    const profile = getCurrentLayoutProfile();
    activeLayoutData = cloneDefaultLayout(profile);
    saveLayoutProfile(profile, activeLayoutData);
    applyActiveLayout();
    showToast('Reset layout to defaults');
  };
  $('btn-ed-done').onclick = closeLayoutEditor;

  window.addEventListener('resize', applyActiveLayout);
  window.addEventListener('orientationchange', applyActiveLayout);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTouchInputs();
    stopRewindControls();
    releaseAllPlayers();
    if (nostalgist && currentGame) {
      if (!isPaused) {
        wasAutoPaused = true;
        setPaused(true);
      }
      saveAutoState(false);
    }
  } else {
    resumeAllAudioContexts();
  }
});
window.addEventListener('pagehide', () => {
  clearTouchInputs();
  stopRewindControls();
  releaseAllPlayers();
  if (nostalgist && currentGame) saveAutoState(false);
});
window.addEventListener('blur', () => {
  clearTouchInputs();
  stopRewindControls();
  releaseAllPlayers();
});
window.addEventListener('pointerdown', () => {
  if (nostalgist && !isPaused) resumeAllAudioContexts();
}, { passive: true });
window.addEventListener('keydown', () => {
  if (nostalgist && !isPaused) resumeAllAudioContexts();
}, { passive: true });

// Bluetooth / USB Gamepad detection notification (supports 1-device 2P+)
window.addEventListener('gamepadconnected', (e) => {
  const idx = (e.gamepad?.index ?? 0) + 1;
  showToast(`Gamepad ${idx} ready (Player ${idx})`);
});

// --- Modal & UI Wiring ---
const MODAL_IDS = ['quick-menu-modal', 'saves-modal', 'cheats-modal', 'keys-modal', 'mp-modal', 'join-modal'];
function anyModalClosed() {
  return !isEditingControls && MODAL_IDS.every((id) => $(id).hidden);
}

function syncQuickMenuUI() {
  const running = Boolean(nostalgist);
  ['qm-resume', 'qm-menu', 'qm-reset', 'qm-saves', 'qm-cheats', 'qm-zapper', 'qm-ff', 'qm-mute'].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = !running;
  });
  $('qm-zapper')?.classList.toggle('active', isZapperMode);
  $('qm-ff')?.classList.toggle('active', isFastForward);
  $('qm-mute')?.classList.toggle('active', isMuted);
  $('qm-aspect')?.classList.toggle('active', isWide);
  const crtLabel = CRT_LABELS[CRT_MODES[crtIndex]];
  if ($('qm-crt-label')) $('qm-crt-label').textContent = crtLabel;
  if ($('qm-aspect-label')) $('qm-aspect-label').textContent = isWide ? 'Wide' : '4:3';
}

function openModal(id) {
  stopRewindControls();
  if (id === 'quick-menu-modal') syncQuickMenuUI();
  if (nostalgist && !isPaused) {
    releaseAllPlayers();
    nostalgist.pause();
  }
  $(id).hidden = false;
}

function closeModal(id) {
  $(id).hidden = true;
  if (id === 'saves-modal') revokeSaveThumbs();
  if (nostalgist && !isPaused && anyModalClosed()) {
    nostalgist.resume();
    resumeAllAudioContexts();
  }
  window.focus();
}

// Android hardware back button handler (called from MainActivity.java)
window.__nesHandleBack = function () {
  if (isEditingControls) {
    closeLayoutEditor();
    return true;
  }
  if (!$('pad-style-popover').hidden) {
    $('pad-style-popover').hidden = true;
    return true;
  }
  for (const id of MODAL_IDS) {
    if (!$(id).hidden) {
      closeModal(id);
      return true;
    }
  }
  if (isControllerMode) {
    const now = Date.now();
    if (now - lastBackPressAt < 2000) {
      lastBackPressAt = 0;
      exitControllerMode();
    } else {
      lastBackPressAt = now;
      showToast('Press back again to exit controller');
    }
    return true;
  }
  if (nostalgist) {
    const now = Date.now();
    if (now - lastBackPressAt < 2000) {
      lastBackPressAt = 0;
      ejectGame();
    } else {
      lastBackPressAt = now;
      showToast('Press back again to return to games');
    }
    return true;
  }
  return false;
};

document.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (btn && !btn.closest('.modal')) btn.blur();
});

// Android WebView file picker fix: remove strict accept filter so .nes/.zip/.cht are selectable
if (isNativeAndroid() || /Android/i.test(navigator.userAgent)) {
  $('rom-input').removeAttribute('accept');
  $('cht-input').removeAttribute('accept');
}

$('btn-add-roms').onclick = () => $('rom-input').click();
$('rom-input').onchange = (e) => {
  if (e.target.files.length) addFilesToLibrary(e.target.files, !nostalgist);
  e.target.value = '';
};

$('btn-library').onclick = () => (nostalgist ? ejectGame() : $('rom-input').click());
$('btn-pause').onclick = () => setPaused(!isPaused);
$('btn-resume-veil').onclick = () => setPaused(false);
$('btn-reset').onclick = () => {
  if (!nostalgist) return;
  setRewinding(false);
  nostalgist.restart();
  if (isPaused) setPaused(false);
  showToast('Console reset');
};
$('btn-menu').onclick = powerCycleGame;
$('btn-fs-menu').onclick = powerCycleGame;
$('btn-zapper').onclick = () => setZapperMode(!isZapperMode);
$('btn-mute').onclick = toggleMute;
$('btn-ff').onclick = toggleFastForward;

function applyCrtMode() {
  const mode = CRT_MODES[crtIndex];
  const label = CRT_LABELS[mode];
  $('crt-overlay').dataset.mode = mode;
  document.body.dataset.screenMode = mode;
  $('crt-label').textContent = label;
  $('btn-fs-crt').textContent = label;
  if ($('qm-crt-label')) $('qm-crt-label').textContent = label;
  $('btn-crt').classList.toggle('active', mode !== 'off');
  localStorage.setItem('nes-pocket-crt', mode);
}
function cycleCrtMode() {
  crtIndex = (crtIndex + 1) % CRT_MODES.length;
  applyCrtMode();
}
$('btn-crt').onclick = cycleCrtMode;
$('btn-fs-crt').onclick = cycleCrtMode;
applyCrtMode();

$('btn-aspect').onclick = toggleAspect;
$('btn-fs-aspect').onclick = toggleAspect;
applyAspectMode();

$('btn-fullscreen').onclick = toggleFullscreen;
$('btn-ctrl-fs').onclick = toggleFullscreen;
$('btn-fs-exit').onclick = toggleFullscreen;

$('btn-ctrl-menu').onclick = () => sendPadCommand('menu');
$('btn-ctrl-pause').onclick = () => sendPadCommand('pause');

// Controller Skin & Size Popover
$('btn-ctrl-style').onclick = () => {
  applyPadStyle(isControllerMode ? ctrlPlayerNum : 1);
  $('pad-style-popover').hidden = !$('pad-style-popover').hidden;
};
$('btn-ctrl-edit-layout').onclick = () => openLayoutEditor();
$('btn-close-style').onclick = () => {
  $('pad-style-popover').hidden = true;
};
document.querySelectorAll('.skin-chip').forEach((chip) => {
  chip.onclick = () => savePadStyle({ skin: chip.dataset.skin });
});
$('pad-size-slider').oninput = (e) => {
  savePadStyle({ size: Number(e.target.value) });
};

// Mobile Quick Menu & Floating HUD Pill
const openQuickMenu = () => openModal('quick-menu-modal');
const openMpModal = () => {
  $('lan-url-input').value = localStorage.getItem('nes-pocket-lan-url') || '';
  $('chk-reserve-p1').checked = reserveP1;
  openModal('mp-modal');
  startHostRoom();
};

$('btn-hud-menu').onclick = openQuickMenu;
$('btn-quick-menu').onclick = openQuickMenu;
$('btn-hud-fs').onclick = () => {
  if (isNativeAndroid()) {
    toggleAspect();
    syncNativeImmersive(true);
  } else {
    toggleFullscreen();
  }
};
$('btn-close-qm').onclick = () => closeModal('quick-menu-modal');
$('qm-resume').onclick = () => {
  closeModal('quick-menu-modal');
  if (isPaused) setPaused(false);
};
$('qm-edit-controls').onclick = () => {
  $('quick-menu-modal').hidden = true;
  openLayoutEditor();
};
$('qm-games').onclick = () => {
  $('quick-menu-modal').hidden = true;
  ejectGame();
};
$('qm-menu').onclick = () => {
  closeModal('quick-menu-modal');
  powerCycleGame();
};
$('qm-reset').onclick = () => {
  closeModal('quick-menu-modal');
  if (!nostalgist) return;
  setRewinding(false);
  nostalgist.restart();
  if (isPaused) setPaused(false);
  showToast('Console reset');
};
$('qm-saves').onclick = async () => {
  $('quick-menu-modal').hidden = true;
  openModal('saves-modal');
  await renderSaveSlots();
};
$('qm-cheats').onclick = () => {
  $('quick-menu-modal').hidden = true;
  renderCheatPresetSelect();
  openModal('cheats-modal');
};
$('qm-players').onclick = () => {
  $('quick-menu-modal').hidden = true;
  openMpModal();
};
$('qm-zapper').onclick = () => {
  closeModal('quick-menu-modal');
  setZapperMode(!isZapperMode);
};
$('qm-ff').onclick = () => toggleFastForward();
$('qm-mute').onclick = () => toggleMute();
$('qm-aspect').onclick = () => toggleAspect();
$('qm-crt').onclick = () => cycleCrtMode();
$('qm-skin').onclick = () => {
  closeModal('quick-menu-modal');
  applyPadStyle(1);
  $('pad-style-popover').hidden = false;
};

$('btn-saves').onclick = async () => { openModal('saves-modal'); await renderSaveSlots(); };
$('btn-load-autosave').onclick = () => loadAutoState();
$('btn-close-saves').onclick = () => closeModal('saves-modal');
$('btn-cheats').onclick = () => {
  renderCheatPresetSelect();
  openModal('cheats-modal');
};
$('btn-close-cheats').onclick = () => closeModal('cheats-modal');
$('cheat-preset-game').onchange = renderCheatPresetChips;
$('btn-keys').onclick = () => openModal('keys-modal');
$('btn-close-keys').onclick = () => closeModal('keys-modal');

$('btn-mp').onclick = openMpModal;
$('btn-header-mp').onclick = openMpModal;
$('chk-reserve-p1').onchange = (e) => setReserveP1(e.target.checked);
$('btn-refresh-ip').onclick = async () => {
  const localHost = getLocalHostPlugin();
  if (!localHost) return;
  try {
    androidHostInfo = await localHost.getServerInfo();
    await drawQrForRoom();
    showToast(`Server IP: ${androidHostInfo.url || 'Turn on Hotspot'}`);
  } catch {}
};
$('btn-close-mp').onclick = () => closeModal('mp-modal');
$('btn-swap-players').onclick = swapHostPlayers;
$('btn-stop-mp').onclick = () => {
  stopHostRoom();
  closeModal('mp-modal');
  showToast('Multiplayer room closed');
};
$('btn-save-lan').onclick = () => {
  const val = normalizeServerUrl($('lan-url-input').value);
  localStorage.setItem('nes-pocket-lan-url', val);
  $('lan-url-input').value = val;
  drawQrForRoom();
  showToast('QR code updated');
};

$('btn-join-pad').onclick = () => {
  $('join-server-input').value = localStorage.getItem('nes-pocket-server-url') || '';
  $('join-hint').textContent = '';
  openModal('join-modal');
};
document.querySelectorAll('[data-preset-url]').forEach((pill) => {
  pill.onclick = () => {
    $('join-server-input').value = pill.dataset.presetUrl;
  };
});
$('btn-close-join').onclick = () => closeModal('join-modal');
$('btn-confirm-join').onclick = () =>
  enterControllerMode($('join-code-input').value, $('join-server-input').value);
$('btn-exit-pad').onclick = exitControllerMode;

$('btn-add-cheat').onclick = () => {
  const code = $('cheat-code').value.trim().toUpperCase();
  const desc = $('cheat-desc').value.trim();
  if (!code) return showToast('Enter a cheat code first');
  cheats.push({ desc: desc || code, code, enabled: true });
  $('cheat-desc').value = '';
  $('cheat-code').value = '';
  persistCheats();
  renderCheats();
  renderCheatPresetChips();
  syncCheatsToCore();
  showToast('Cheat added & turned ON');
};
$('btn-import-cht').onclick = () => $('cht-input').click();
$('cht-input').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (!/\.(cht|txt)$/i.test(file.name)) {
    e.target.value = '';
    return showToast('Please choose a .cht or .txt file');
  }
  const imported = parseChtFile(await file.text());
  if (!imported.length) return showToast('No valid cheats found in file');
  cheats.push(...imported);
  persistCheats();
  renderCheats();
  renderCheatPresetChips();
  syncCheatsToCore();
  showToast(`Imported ${imported.length} cheats`);
  e.target.value = '';
};

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (isControllerMode) return;
  e.preventDefault();
  dragDepth++;
  $('drop-overlay').hidden = false;
});
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  if (--dragDepth <= 0) { dragDepth = 0; $('drop-overlay').hidden = true; }
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  if (isControllerMode) return;
  e.preventDefault();
  dragDepth = 0;
  $('drop-overlay').hidden = true;
  if (e.dataTransfer.files?.length) addFilesToLibrary(e.dataTransfer.files, true);
});

const EXTRA_KEYS = { Space: 'a', KeyW: 'up', KeyA: 'left', KeyS: 'down', KeyD: 'right' };

window.addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (isControllerMode) return;

  if (e.key.toLowerCase() === 'f') { e.preventDefault(); toggleFullscreen(); return; }
  if (e.key.toLowerCase() === 'v') { e.preventDefault(); toggleAspect(); return; }

  if (!nostalgist) return;

  if (e.code === 'Backspace' && !isPaused && anyModalClosed()) {
    e.preventDefault();
    if (!e.repeat) setRewinding(true, false);
    return;
  }

  if (e.shiftKey && e.key.toLowerCase() === 'r') { e.preventDefault(); powerCycleGame(); return; }
  if (e.key === 'F5') { e.preventDefault(); saveToSlot(1); return; }
  if (e.key === 'F8') { e.preventDefault(); loadFromSlot(1); return; }
  if (e.key.toLowerCase() === 'p') { e.preventDefault(); setPaused(!isPaused); return; }
  if (e.key.toLowerCase() === 'm') { e.preventDefault(); toggleMute(); return; }

  const btn = EXTRA_KEYS[e.code];
  if (btn && !e.repeat && !isPaused && anyModalClosed()) {
    e.preventDefault();
    pressCore(1, btn, true);
  }
});

window.addEventListener('keyup', (e) => {
  if (!nostalgist || isControllerMode) return;
  if (e.code === 'Backspace') {
    setRewinding(false, false);
    return;
  }
  const btn = EXTRA_KEYS[e.code];
  if (btn && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
    pressCore(1, btn, false);
  }
});

// Boot
applyPadStyle(1);
applyActiveLayout();
setupTouchControls();
setupLayoutEditor();
setupRewindButtons();
setupZapperAimPad();
renderLibrary();
if (isNativeAndroid()) syncNativeImmersive(true);

const urlRoom = new URLSearchParams(location.search).get('room');
if (urlRoom) {
  enterControllerMode(urlRoom);
}
