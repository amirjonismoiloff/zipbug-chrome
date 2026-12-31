import { t } from './core/i18n';
import type { PanelState } from './core/types';

// Панель записи на странице. Изолированный мир; внутренности закрыты от страницы (closed shadow root).
(() => {
  const TAG = 'zipbug-panel';
  const world = globalThis as { __zipbugPanel?: boolean };
  if (world.__zipbugPanel) return;
  world.__zipbugPanel = true;

  const host = document.createElement(TAG);
  const root = host.attachShadow({ mode: 'closed' });
  const css = new CSSStyleSheet();
  css.replaceSync(`
    .bar { display:flex; align-items:center; gap:12px; padding:8px 8px 8px 14px; border-radius:10px;
      background:#1d2023; color:#eceff1; border:1px solid #4a5157; box-shadow:0 6px 24px rgb(0 0 0 / .35);
      font:14px/1.3 system-ui,sans-serif; white-space:nowrap; cursor:grab; user-select:none; touch-action:none; }
    .bar:active { cursor:grabbing; }
    .dot { width:10px; height:10px; border-radius:50%; background:#ff5449; animation:pulse 1.4s infinite; }
    .stopped .dot { background:#a3adb7; animation:none; }
    .time { font-variant-numeric:tabular-nums; }
    button { font:inherit; cursor:pointer; border:0; border-radius:6px; padding:7px 12px; color:inherit; background:transparent; }
    .done { background:#b3261e; color:#fff; font-weight:600; }
    .cancel { padding:7px 9px; }
    .cancel:hover { background:#3c4248; }
    button:disabled { opacity:.6; cursor:default; }
    button:focus-visible { outline:2px solid #fff; outline-offset:2px; }
    @keyframes pulse { 50% { opacity:.35; } }
    @media (prefers-reduced-motion: reduce) { .dot { animation:none; } }`);
  root.adoptedStyleSheets = [css];

  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = '') => {
    const el = document.createElement(tag);
    el.className = cls;
    el.textContent = text;
    return el;
  };
  const bar = make('div', 'bar');
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', t('panelLabel'));
  const time = make('span', 'time', '00:00');
  const errors = make('span', 'errors');
  const done = make('button', 'done', t('panelDone'));
  const cancel = make('button', 'cancel', '✕');
  cancel.title = t('cancelRecording');
  cancel.setAttribute('aria-label', t('cancelRecording'));
  bar.append(make('span', 'dot'), time, errors, done, cancel);
  root.append(bar);

  let hidden = false;
  let faded = false;
  let unfade: ReturnType<typeof setTimeout> | undefined;
  let position: { x: number; y: number } | null = null;
  let dragging = false;

  function place() {
    // Стили страницы не должны ни спрятать, ни сдвинуть панель.
    const set = (rules: Record<string, string>) => {
      for (const [name, value] of Object.entries(rules)) host.style.setProperty(name, value, 'important');
    };
    host.style.cssText = '';
    set({ all: 'initial', display: 'block', position: 'fixed', 'z-index': '2147483647', opacity: faded ? '0' : '1' });
    if (!position) return set({ left: '50%', bottom: '20px', transform: 'translateX(-50%)' });
    // Размер верен только после применения базовых стилей.
    set({ left: '0', top: '0' });
    set({
      left: `${Math.max(0, Math.min(position.x, innerWidth - host.offsetWidth))}px`,
      top: `${Math.max(0, Math.min(position.y, innerHeight - host.offsetHeight))}px`,
    });
  }

  function dispose() {
    clearInterval(timer);
    host.remove();
    removeEventListener('resize', place);
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch { /* расширение перезагружено */ }
    world.__zipbugPanel = false;
  }

  async function tick() {
    let state: PanelState | null;
    try {
      state = await chrome.runtime.sendMessage({ type: 'panel-state' });
    } catch {
      return dispose();
    }
    if (!state) return dispose();
    if (hidden) return;
    if (!dragging && state.position) position = state.position;
    const seconds = Math.max(0, Math.floor(((state.stoppedAt ?? Date.now()) - state.startedAt) / 1000));
    const pad = (n: number) => String(n).padStart(2, '0');
    time.textContent = `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`;
    errors.textContent = state.stoppedAt ? t('panelStopped') : t('panelErrors', { n: state.errors });
    if (state.limited) errors.textContent += ` · ${t('panelLimited')}`;
    bar.title = state.limited ? t('panelLimitedHint') : '';
    bar.classList.toggle('stopped', Boolean(state.stoppedAt));
    if (!host.isConnected) {
      document.documentElement.append(host);
      place();
    }
  }

  async function act(event: MouseEvent, type: string) {
    // Скрипт страницы не должен управлять записью поддельными кликами.
    if (!event.isTrusted) return;
    done.disabled = cancel.disabled = true;
    try {
      await chrome.runtime.sendMessage({ type });
    } catch { /* tick уберёт панель */ }
    done.disabled = cancel.disabled = false;
    void tick();
  }
  done.addEventListener('click', (e) => void act(e, 'panel-stop'));
  cancel.addEventListener('click', (e) => void act(e, 'panel-cancel'));

  bar.addEventListener('pointerdown', (event) => {
    if ((event.target as Element).closest('button')) return;
    const rect = host.getBoundingClientRect();
    const dx = event.clientX - rect.x;
    const dy = event.clientY - rect.y;
    dragging = true;
    bar.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => { position = { x: e.clientX - dx, y: e.clientY - dy }; place(); };
    const end = () => {
      bar.removeEventListener('pointermove', move);
      dragging = false;
      if (position) chrome.runtime.sendMessage({ type: 'panel-move', position }).catch(() => {});
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('lostpointercapture', end, { once: true });
  });

  /** Ответ после перерисовки: только тогда панели точно нет на экране. */
  function afterPaint(reply: (r: unknown) => void) {
    const fallback = setTimeout(reply, 300, true);
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(fallback); reply(true); }));
  }

  function onMessage(message: { type?: string }, _sender: unknown, reply: (r: unknown) => void) {
    if (message?.type === 'panel-show') {
      hidden = false;
      void tick();
      return;
    }
    if (message?.type === 'panel-fade' || message?.type === 'panel-unfade') {
      // На время снимка панель прозрачна, но остаётся на месте: нажатие на неё не потеряется.
      faded = message.type === 'panel-fade';
      clearTimeout(unfade);
      if (faded) unfade = setTimeout(() => { faded = false; place(); }, 3000);
      place();
      if (!faded) return;
      afterPaint(reply);
      return true;
    }
    if (message?.type !== 'panel-hide') return;
    // Убираем из DOM, чтобы панель не попала ни на скриншот, ни в HTML и стили.
    hidden = true;
    host.remove();
    afterPaint(reply);
    return true;
  }
  chrome.runtime.onMessage.addListener(onMessage);
  addEventListener('resize', place);
  const timer = setInterval(() => void tick(), 1000);
  void tick();
})();
