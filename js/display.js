import { anonymousToken, boardHasLayout, pingTv, readBoard, readWatch } from './cloud.js';
import { applyTheme } from './themes.js';
import { createCalendar, zoneParts } from './calendar.js';
import { inDateRange } from './events.js';
import { frameSize, normalizeConfig, pickTv } from './model.js';
import { createStorage } from './storage.js';
import { mountWidget, renderTakeover, takeoverActive } from './widgets.js';

const stage = document.getElementById('stage');
const frame = document.getElementById('frame');
const slot = document.getElementById('takeover');
const storage = createStorage();

let calendar;
try {
  calendar = createCalendar(globalThis.hebcal);
} catch (error) {
  stage.innerHTML = '<div class="boot-error">The calendar library did not load. Check the connection once, then this screen can keep running.</div>';
  console.error(error);
}

let source = storage.getSource();
let config = null;
let loadedKey = '';
let currentKey = '';
let token = 0;
let disposers = [];

const params = new URLSearchParams(location.search);
const forcedSource = params.get('source');
const publicMode = document.body.dataset.public === '1';

function board() {
  return pickTv(config, params.get('tv'));
}

function rotationOf(tv) {
  const raw = params.get('rotate');
  if (raw != null && raw !== '') {
    const query = Number(raw);
    if (query === 0 || query === 90 || query === 180 || query === 270) return query;
  }
  // A public link is for phones and computers. The sideways turn is only for
  // the physical screen, unless the link itself asks for a turn.
  if (publicMode) return 0;
  const saved = Number(tv?.rotation);
  return saved === 90 || saved === 180 || saved === 270 ? saved : 0;
}

function fitFrame() {
  if (!frame || !config) return;
  const current = board();
  if (!current) return;
  const bezel = frame.parentElement;
  const orientation = params.get('orientation') || current.orientation || 'landscape';
  const box = frameSize(bezel.clientWidth, bezel.clientHeight, orientation, rotationOf(current));
  frame.style.width = `${box.width}px`;
  frame.style.height = `${box.height}px`;
  frame.style.transform = `translate(-50%, -50%) rotate(${box.rotate}deg)`;
}

function shabbosSettingsOf(tv) {
  for (const screen of tv?.screens || []) {
    const found = (screen.widgets || []).find((widget) => widget.type === 'shabbos');
    if (found) return found.settings;
  }
  return {};
}

// Which screen is up now. Shabbos mode, when an editor turned it on, wins
// from shortly before candle lighting until shortly after havdalah.
function pickScreen(now) {
  const current = board();
  const screens = current?.screens || [];
  const mode = current?.shabbosMode;
  const restScreen = mode?.enabled ? screens.find((screen) => screen.id === mode.screenId && !screen.draft) : null;
  if (restScreen && calendar) {
    const rest = calendar.restWindow(now, shabbosSettingsOf(current), mode);
    if (rest?.active) return { screen: restScreen, index: screens.indexOf(restScreen), rest: true };
  }
  let pool = screens.map((screen, index) => ({ screen, index }));
  // Draft screens are saved but never shown. If every screen is a draft, show the first.
  const finished = pool.filter((item) => !item.screen.draft);
  if (finished.length) pool = finished;
  if (restScreen && pool.length > 1) pool = pool.filter((item) => item.screen !== restScreen);
  if (pool.length < 2 || !current.cycleScreens) {
    const pick = pool.find((item) => item.screen.id === current.liveScreen) || pool[0];
    return pick ? { ...pick, rest: false } : { screen: { widgets: [] }, index: 0, rest: false };
  }
  const durations = pool.map((item) => Math.max(5, Number(item.screen.duration) || 20));
  const total = durations.reduce((sum, value) => sum + value, 0);
  let cursor = Math.floor(now.getTime() / 1000) % total;
  for (let i = 0; i < pool.length; i += 1) {
    cursor -= durations[i];
    if (cursor < 0) return { ...pool[i], rest: false };
  }
  return { ...pool[0], rest: false };
}

function makeCtx(screen) {
  const shabbos = (screen?.widgets || []).find((widget) => widget.type === 'shabbos');
  return {
    calendar,
    shabbosSettings: shabbos?.settings || null,
    now: () => new Date(),
    resolveAsset: async (id) => {
      const embedded = config.assets?.[id]?.dataUrl;
      if (embedded) return embedded;
      return storage.assetURL(id);
    },
    assetBuffer: async (id) => {
      const embedded = config.assets?.[id]?.dataUrl;
      if (embedded) {
        const response = await fetch(embedded);
        return response.arrayBuffer();
      }
      return storage.assetBuffer(id);
    },
  };
}

function placeOf(widget, orientation) {
  return widget.place?.[orientation] || widget.place?.landscape || widget.place?.portrait || { x: 4, y: 4, w: 30, h: 20 };
}

let layer = null;

function publicPhone() {
  return publicMode && window.matchMedia('(max-width: 640px)').matches;
}

function buildShells(host, widgets, orientation) {
  const shells = [];
  const ordered = publicPhone()
    ? [...widgets].sort((a, b) => {
      const pa = placeOf(a, 'portrait');
      const pb = placeOf(b, 'portrait');
      return pa.y - pb.y || pa.x - pb.x;
    })
    : widgets;
  for (const widget of ordered) {
    const shell = document.createElement('div');
    const place = placeOf(widget, orientation);
    shell.className = `widget tone-${widget.settings?.tone || 'ivory'}`;
    shell.style.left = `${place.x}%`;
    shell.style.top = `${place.y}%`;
    shell.style.width = `${place.w}%`;
    shell.style.height = `${place.h}%`;
    const body = document.createElement('div');
    body.className = 'widget-body';
    shell.append(body);
    host.append(shell);
    shells.push({ shell, body, widget });
  }
  return shells;
}

// The next screen is drawn on a hidden layer above the old one, then faded in,
// so the TV never flashes an empty frame between screens.
function swapLayer(next, nextDisposers, transition) {
  const oldLayer = layer;
  const oldDisposers = disposers;
  layer = next;
  disposers = nextDisposers;
  stage.dataset.move = transition;
  const finish = () => {
    oldDisposers.forEach((fn) => {
      try { fn(); } catch { /* already gone */ }
    });
    if (oldLayer) oldLayer.remove();
  };
  if (transition === 'none' || !oldLayer) {
    next.classList.remove('entering');
    finish();
    return;
  }
  requestAnimationFrame(() => requestAnimationFrame(() => {
    next.classList.remove('entering');
    oldLayer.classList.add('leaving');
  }));
  setTimeout(finish, 1300);
}

async function paint() {
  if (!calendar || !config) return;
  const now = new Date();
  const current = board();
  if (!current) return;
  const orientation = params.get('orientation') || current.orientation || 'landscape';
  const force = params.get('takeover');
  applyTheme(document.querySelector('.bezel'), current.theme);
  fitFrame();
  const showTakeover = takeoverActive(current.takeover, now, force);
  const picked = pickScreen(now);
  const screen = picked.screen;
  const widgets = (screen.widgets || []).filter((widget) => inDateRange(widget, now));
  const key = JSON.stringify({
    tv: current.id,
    showTakeover,
    index: picked.index,
    orientation,
    widgets,
    takeover: showTakeover ? current.takeover : null,
    force,
  });
  if (key === currentKey) return;
  currentKey = key;
  currentScreenName = screen.name || '';
  const my = ++token;
  const next = document.createElement('div');
  next.className = 'stage-layer entering';
  stage.append(next);
  const nextDisposers = [];
  const abandon = () => {
    nextDisposers.forEach((fn) => {
      try { fn(); } catch { /* ignore */ }
    });
    next.remove();
  };
  const ctx = makeCtx(screen);
  if (showTakeover) {
    const dispose = await renderTakeover(next, current.takeover || {}, ctx);
    nextDisposers.push(dispose);
  } else {
    const shells = buildShells(next, widgets, orientation);
    for (const item of shells) {
      if (my !== token) {
        abandon();
        return;
      }
      nextDisposers.push(await mountWidget(item.body, item.widget, ctx));
    }
  }
  if (my !== token) {
    abandon();
    return;
  }
  stage.querySelectorAll('.boot-error').forEach((node) => node.remove());
  swapLayer(next, nextDisposers, current.transition || 'fade');
  paintSwitcher();
  reportEmbedHeight();
  window.__ready = true;
}

function reportEmbedHeight() {
  if (!publicMode || params.get('embed') !== '1' || window.parent === window) return;
  const height = Math.ceil(document.documentElement.scrollHeight);
  try {
    parent.postMessage({ source: 'shul-display', type: 'shul-display-height', height }, '*');
  } catch {
    // A parent that cannot be reached simply ignores the size.
  }
}

function usingLocal() {
  if (forcedSource === 'published') return false;
  if (forcedSource === 'local') return true;
  if (source === 'published') return false;
  if (source === 'local') return true;
  return storage.loadLocal() != null;
}

let cloudStamp = '';

function applyRaw(raw) {
  config = normalizeConfig(raw);
  const nextKey = JSON.stringify(config);
  if (nextKey === loadedKey && currentKey) return;
  loadedKey = nextKey;
  currentKey = '';
  return paint();
}

function cloudOn() {
  if (publicMode) return true;
  if (forcedSource === 'local' || forcedSource === 'published') return false;
  if (source === 'local' || source === 'published') return false;
  return true;
}

function paintSwitcher() {
  const host = document.getElementById('tv-switch');
  if (!host || !publicMode || !config) return;
  const tvs = config.tvs || [];
  const current = board();
  host.hidden = tvs.length < 2;
  const signature = `${tvs.map((tv) => `${tv.id}:${tv.name || ''}`).join('|')}>${current?.id || ''}`;
  if (host.dataset.sig === signature) return;
  host.dataset.sig = signature;
  host.replaceChildren();
  tvs.forEach((tv) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `live-pill${tv.id === current?.id ? ' on' : ''}`;
    button.textContent = tv.name || tv.id;
    button.setAttribute('aria-pressed', tv.id === current?.id ? 'true' : 'false');
    button.addEventListener('click', () => {
      params.set('tv', tv.id);
      const url = new URL(location.href);
      url.searchParams.set('tv', tv.id);
      history.replaceState(null, '', url);
      currentKey = '';
      paint();
    });
    host.append(button);
  });
}

const SHOWN_KEY = 'shul-display-shown-v1';
const REFRESH_KEY = 'shul-display-refresh-at';
const FAST_MS = 6000;
const IDLE_MS = 45 * 60 * 1000;
const EDIT_FRESH_MS = 2 * 60 * 1000;

function rememberShown(raw) {
  try { localStorage.setItem(SHOWN_KEY, JSON.stringify(raw)); } catch { /* ignore */ }
}

function recallShown() {
  try {
    const raw = localStorage.getItem(SHOWN_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function notedRefresh() {
  try { return sessionStorage.getItem(REFRESH_KEY) || ''; } catch { return ''; }
}

function noteRefresh(value) {
  try { sessionStorage.setItem(REFRESH_KEY, value || ''); } catch { /* ignore */ }
}

function quietNow(now = new Date()) {
  if (!calendar?.networkQuiet) return { active: false, start: null, end: null };
  return calendar.networkQuiet(now);
}

async function loadQuiet() {
  const remembered = recallShown() || storage.loadLocal();
  if (boardHasLayout(remembered)) {
    await applyRaw(remembered);
    if (publicMode) paintSwitcher();
    return;
  }
  if ('caches' in window) {
    try {
      const cached = await caches.match('./config.json');
      if (cached) {
        await applyRaw(await cached.json());
        if (publicMode) paintSwitcher();
      }
    } catch { /* keep the last picture, or the empty note below */ }
  }
  if (!config) {
    stage.innerHTML = '<div class="boot-error">This screen is keeping Shabbos quiet and has no saved layout yet.</div>';
  }
}

async function loadPublic() {
  if (!calendar) return;
  if (quietNow().active) {
    await loadQuiet();
    return;
  }
  try {
    const pass = await anonymousToken();
    const row = await readBoard(pass);
    if (row) cloudStamp = row.updated_at || '';
    if (boardHasLayout(row?.config)) {
      rememberShown(row.config);
      await applyRaw(row.config);
      paintSwitcher();
      return;
    }
  } catch {
    // The public page waits for the live board. It does not use a local draft.
  }
  if (!config) {
    stage.innerHTML = '<div class="boot-error">The live board could not be read. Check the connection and try again.</div>';
  }
}

async function load() {
  if (publicMode) {
    await loadPublic();
    return;
  }
  if (!calendar) return;
  if (quietNow().active) {
    await loadQuiet();
    return;
  }
  const local = storage.loadLocal();
  if (!cloudOn()) {
    if ((forcedSource === 'local' || source === 'local') && local) {
      await applyRaw(local);
      return;
    }
    try {
      const published = await storage.loadPublished();
      if (published) await applyRaw(published);
    } catch { /* ignore */ }
    if (!config) stage.innerHTML = '<div class="boot-error">The published file could not be read.</div>';
    return;
  }
  if (boardHasLayout(local)) await applyRaw(local);
  try {
    const token = await anonymousToken();
    const row = await readBoard(token);
    if (row) cloudStamp = row.updated_at || '';
    if (boardHasLayout(row?.config)) {
      storage.saveLocal(row.config);
      rememberShown(row.config);
      await applyRaw(row.config);
      return;
    }
  } catch {
    // The last copy on this television stays up.
  }
  if (config) return;
  try {
    const published = await storage.loadPublished();
    if (published) await applyRaw(published);
  } catch { /* ignore */ }
  if (!config) {
    stage.innerHTML = '<div class="boot-error">No layout is saved on this computer, and the online board could not be read.</div>';
  }
}

async function pollCloud() {
  if (!calendar || !cloudOn()) return;
  try {
    const token = await anonymousToken();
    const stamp = await readBoard(token, { stampOnly: true });
    if (!stamp?.updated_at || stamp.updated_at === cloudStamp) return;
    const row = await readBoard(token);
    cloudStamp = row?.updated_at || stamp.updated_at;
    if (!boardHasLayout(row?.config)) return;
    if (!publicMode) storage.saveLocal(row.config);
    rememberShown(row.config);
    await applyRaw(row.config);
    paintSwitcher();
  } catch {
    // Keep the picture that is already on screen.
  }
}

storage.subscribe((message) => {
  if (publicMode) return;
  if (message.type === 'source' && !forcedSource) {
    source = message.source;
    load();
    return;
  }
  if (message.type === 'save' && message.config && usingLocal()) {
    config = normalizeConfig(message.config);
    currentKey = '';
    paint();
  }
});

let cursorTimer;
function showCursor() {
  document.body.classList.add('show-cursor');
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => document.body.classList.remove('show-cursor'), 2500);
}
if (!publicMode) {
  document.addEventListener('mousemove', showCursor);
  showCursor();
}

document.getElementById('fullscreen')?.addEventListener('click', () => {
  if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
  else document.exitFullscreen();
});

const liveFull = document.getElementById('live-full');
if (liveFull) {
  if (typeof document.documentElement.requestFullscreen !== 'function') liveFull.hidden = true;
  else {
    liveFull.addEventListener('click', () => {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
      else document.exitFullscreen();
    });
  }
}

let currentScreenName = '';
const startedAt = new Date();

async function heartbeat() {
  const current = board();
  if (!current || !navigator.onLine) return;
  try {
    const pass = await anonymousToken();
    await pingTv(pass, current.id, {
      screen: currentScreenName,
      width: String(window.screen?.width || window.innerWidth || ''),
      height: String(window.screen?.height || window.innerHeight || ''),
      source: forcedSource || source,
      started: startedAt.toISOString(),
    });
  } catch {
    // The status table may not exist yet. The board does not depend on it.
  }
}

let refreshBusy = false;
async function refreshInPlace() {
  if (refreshBusy) return;
  refreshBusy = true;
  try {
    loadedKey = '';
    currentKey = '';
    await load();
    if (!currentKey) await paint();
  } catch (error) {
    console.warn('Display refresh failed', error);
  } finally {
    refreshBusy = false;
  }
}

let lastNightlyRefreshAt = startedAt.getTime();
function nightlyRefresh() {
  if (params.get('noreload') === '1') return;
  if (quietNow().active) return;
  const uptime = Date.now() - lastNightlyRefreshAt;
  const akron = zoneParts(new Date());
  if (akron.hour === 3 && akron.minute < 15 && uptime > 2 * 60 * 60 * 1000) {
    lastNightlyRefreshAt = Date.now();
    refreshInPlace();
  }
}

window.addEventListener('resize', () => fitFrame());
if (frame?.parentElement && 'ResizeObserver' in window) {
  const watcher = new ResizeObserver(() => fitFrame());
  watcher.observe(frame.parentElement);
}
let watchTimer = 0;
let watchBusy = false;
let watchPrimed = false;

function editingFresh(stamp) {
  const time = Date.parse(stamp || '');
  return Number.isFinite(time) && Date.now() - time < EDIT_FRESH_MS;
}

function sameStamp(a, b) {
  const left = Date.parse(a || '');
  const right = Date.parse(b || '');
  if (Number.isFinite(left) && Number.isFinite(right)) return left === right;
  return (a || '') === (b || '');
}

function scheduleWatch(delay) {
  clearTimeout(watchTimer);
  watchTimer = setTimeout(() => {
    watchTimer = 0;
    checkWatch();
  }, delay);
}

async function checkWatch() {
  if (!calendar || !cloudOn() || watchBusy) return;
  watchBusy = true;
  let delay = IDLE_MS;
  try {
    const quiet = quietNow();
    if (quiet.active && quiet.end) {
      delay = Math.max(1000, quiet.end.getTime() - Date.now() + 2000);
      return;
    }
    const token = await anonymousToken();
    const watch = await readWatch(token);
    if (!watch) {
      await pollCloud();
      return;
    }
    const refresh = watch.refresh_at || '';
    if (!watchPrimed) {
      watchPrimed = true;
      noteRefresh(refresh);
    } else if (refresh !== notedRefresh()) {
      noteRefresh(refresh);
      await refreshInPlace();
      delay = editingFresh(watch.editing_at) ? FAST_MS : IDLE_MS;
      return;
    }
    const fast = editingFresh(watch.editing_at);
    delay = fast ? FAST_MS : IDLE_MS;
    if (watch.updated_at && !sameStamp(watch.updated_at, cloudStamp)) {
      const row = await readBoard(token);
      cloudStamp = row?.updated_at || watch.updated_at;
      if (boardHasLayout(row?.config)) {
        if (!publicMode) storage.saveLocal(row.config);
        rememberShown(row.config);
        await applyRaw(row.config);
        paintSwitcher();
      }
    } else if (watch.updated_at) {
      cloudStamp = watch.updated_at;
    }
    if (!publicMode && !fast) await heartbeat();
  } catch {
    delay = IDLE_MS;
  } finally {
    watchBusy = false;
    const upcoming = quietNow();
    if (!upcoming.active && upcoming.start) {
      const until = upcoming.start.getTime() - Date.now();
      if (until > 0 && until < delay) delay = until;
    }
    scheduleWatch(delay);
  }
}

if (!publicMode) setInterval(nightlyRefresh, 60000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !watchTimer) checkWatch();
});
if (publicMode) {
  const layout = window.matchMedia('(max-width: 640px)');
  layout.addEventListener?.('change', () => {
    currentKey = '';
    paint();
  });
  if (params.get('embed') === '1') {
    window.addEventListener('load', () => reportEmbedHeight());
    setTimeout(() => reportEmbedHeight(), 600);
    setTimeout(() => reportEmbedHeight(), 2000);
  }
}
setInterval(() => { paint(); }, 1000);
load().finally(() => { checkWatch(); });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
