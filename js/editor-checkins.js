import { readTvStatus } from './cloud.js';

const MINUTE = 60000;

export function createEditorCheckIns(storage, calendar, showStatus) {
  const opened = Date.now();
  let initial = !document.hidden;
  let lastActivity = -Infinity;
  let generation = 0;
  let ready = false;
  let nextCheck = 0;
  let timer;

  function active() {
    return !document.hidden && Date.now() - lastActivity < 5 * MINUTE;
  }

  async function refreshTvStatus(allowed) {
    if (!allowed()) return;
    try {
      const auth = await storage.withToken();
      if (!allowed()) return;
      showStatus(auth.ok ? await readTvStatus(auth.token) : { ok: false, rows: [] });
    } catch {
      showStatus({ ok: false, rows: [] });
    }
  }

  function check() {
    if (!ready || Date.now() < nextCheck) return;
    const current = generation;
    const first = initial;
    initial = false;
    const allowed = () => current === generation && !document.hidden
      && (active() || (first && Date.now() - opened < 5 * MINUTE))
      && !calendar.networkQuiet().active;
    if (!allowed()) return;
    nextCheck = Date.now() + MINUTE;
    refreshTvStatus(allowed);
    storage.touchEditing(allowed).catch(() => { /* a missed heartbeat only slows the screens */ });
    clearTimeout(timer);
    timer = setTimeout(check, MINUTE);
  }

  function interact(event) {
    if (!event.isTrusted || document.hidden) return;
    if (!active() && (Number.isFinite(lastActivity) || Date.now() >= nextCheck)) {
      generation++;
      nextCheck = 0;
    }
    lastActivity = Date.now();
    check();
  }

  for (const type of ['pointerdown', 'pointermove', 'keydown', 'input', 'click', 'touchstart', 'wheel']) {
    document.addEventListener(type, interact, { capture: true, passive: true });
  }
  document.addEventListener('visibilitychange', () => {
    initial = false;
    generation++;
    lastActivity = -Infinity;
    nextCheck = 0;
    clearTimeout(timer);
  });

  return {
    start() { ready = true; check(); },
    refreshTvStatus() {
      const current = generation;
      return refreshTvStatus(() => current === generation && active() && !calendar.networkQuiet().active);
    },
  };
}
