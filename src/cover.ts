import { isPersonalField } from './core/fields';

// Перед снимком экрана закрывает плашками поля с паролями и личными данными. Изолированный мир, все фреймы.
// Сами поля не меняются: страница не должна заметить снимок.
(() => {
  const TAG = 'zipbug-cover';
  const FIELD = 'input,textarea,select,[contenteditable=""],[contenteditable=true],[contenteditable=plaintext-only]';
  /** Чужой фрейм с оплатой или входом: заглянуть внутрь нельзя, поэтому закрываем целиком. */
  const FOREIGN = /pay|card|checkout|stripe|3ds|login|signin|auth|sso|passport/i;
  const MAX_MS = 10_000;
  const world = globalThis as { __zipbugCover?: { on(): Promise<boolean>; off(): boolean } };
  if (world.__zipbugCover) return;

  let host: HTMLElement | null = null;
  let covers = new Map<Element, HTMLElement>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function rootsOf(root: Document | ShadowRoot): (Document | ShadowRoot)[] {
    const out = [root];
    for (const el of root.querySelectorAll<HTMLElement>('*')) {
      if (!el.shadowRoot && !el.localName.includes('-')) continue;
      const inner = el.shadowRoot ?? globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el);
      if (inner) out.push(...rootsOf(inner));
    }
    return out;
  }

  const textOf = (el: Element | null | undefined) => (el?.textContent ?? '').slice(0, 100);

  function hintsOf(el: Element): string[] {
    const root = el.getRootNode() as Document | ShadowRoot;
    const hints = ['name', 'id', 'aria-label', 'placeholder', 'title', 'data-testid'].map((a) => el.getAttribute(a) ?? '');
    for (const id of (el.getAttribute('aria-labelledby') ?? '').split(/\s+/)) if (id) hints.push(textOf(root.getElementById(id)));
    const { labels } = el as HTMLInputElement;
    if (labels?.length) hints.push(...[...labels].map(textOf));
    else {
      // Подпись рядом, не связанная с полем в разметке.
      for (let node = el.parentElement, i = 0; node && i < 3; node = node.parentElement, i++) {
        if (node.querySelectorAll(FIELD).length > 1) break;
        const label = node.querySelector('label');
        if (label) { hints.push(textOf(label)); break; }
      }
    }
    return hints;
  }

  function valueOf(el: Element): string {
    if (el instanceof HTMLSelectElement) return [...el.selectedOptions].map((o) => o.text).join(' ');
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value.slice(0, 5000);
    return (el.textContent ?? '').slice(0, 5000);
  }

  function isForeign(frame: HTMLIFrameElement): boolean {
    try { if (frame.contentDocument) return false; } catch { /* чужой сайт */ }
    return /payment/.test(frame.allow) || FOREIGN.test(frame.src);
  }

  function collect(): Element[] {
    const out: Element[] = [];
    for (const root of rootsOf(document)) {
      for (const el of root.querySelectorAll(FIELD)) {
        if (isPersonalField({
          type: el instanceof HTMLInputElement ? el.type : '', autocomplete: el.getAttribute('autocomplete') ?? '', hints: hintsOf(el), value: valueOf(el),
        })) out.push(el);
      }
      for (const frame of root.querySelectorAll('iframe')) if (isForeign(frame)) out.push(frame);
    }
    return out;
  }

  const parentOf = (el: Element): Element | null => el.assignedSlot ?? el.parentElement ?? (el.getRootNode() as ShadowRoot).host ?? null;
  const opaque = (color: string) => !/transparent|\/|rgba\(/.test(color);

  /** Поле под непрозрачным окном не видно, и плашка поверх окна только помешала бы. Если есть сомнения, закрываем. */
  function buried(el: Element, x: number, y: number): boolean {
    const family = new Set<Element>();
    for (let node: Element | null = el; node; node = parentOf(node)) family.add(node);
    const stack = document.elementsFromPoint(x, y);
    const own = stack.findIndex((e) => family.has(e));
    return own > 0 && stack.slice(0, own).some((above) => {
      if (above.contains(el) || !opaque(getComputedStyle(above).backgroundColor)) return false;
      // Щелчок по полупрозрачному фону <dialog> тоже попадает в сам dialog, хотя точка вне его рамки.
      const box = above.getBoundingClientRect();
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) return false;
      for (let node: Element | null = above; node; node = parentOf(node)) if (Number(getComputedStyle(node).opacity) < 1) return false;
      return true;
    });
  }

  /** Видимая часть поля: оно может быть прокручено внутри блока. */
  function areaOf(el: Element): DOMRect | null {
    if (!el.isConnected || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null;
    const box = el.getBoundingClientRect();
    let [left, top, right, bottom] = [Math.max(box.left, 0), Math.max(box.top, 0), Math.min(box.right, innerWidth), Math.min(box.bottom, innerHeight)];
    let { position } = getComputedStyle(el);
    for (let node = parentOf(el); node && node !== document.documentElement && node !== document.body && position !== 'fixed'; node = parentOf(node)) {
      const style = getComputedStyle(node);
      if (position === 'absolute' && style.position === 'static') continue;
      if (/hidden|auto|scroll|clip/.test(style.overflow)) {
        const clip = node.getBoundingClientRect();
        [left, top, right, bottom] = [Math.max(left, clip.left), Math.max(top, clip.top), Math.min(right, clip.right), Math.min(bottom, clip.bottom)];
      }
      position = style.position;
    }
    if (right - left < 2 || bottom - top < 2) return null;
    const y = (top + bottom) / 2;
    if ([0.1, 0.3, 0.5, 0.7, 0.9].every((k) => buried(el, left + (right - left) * k, y))) return null;
    // Рамку оставляем: по ней видно, что поле подсвечено ошибкой.
    const edge = right - left > 12 && bottom - top > 12 ? 3 : 0;
    return new DOMRect(left + edge, top + edge, right - left - 2 * edge, bottom - top - 2 * edge);
  }

  function draw() {
    if (!host) return;
    for (const [el, cover] of covers) {
      const area = areaOf(el);
      cover.style.display = area ? 'block' : 'none';
      if (!area) continue;
      Object.assign(cover.style, { left: `${area.x}px`, top: `${area.y}px`, width: `${area.width}px`, height: `${area.height}px` });
    }
    requestAnimationFrame(draw);
  }

  function remove() {
    clearTimeout(timer);
    host?.remove();
    host = null;
  }

  world.__zipbugCover = {
    async on() {
      remove();
      const fields = collect();
      covers = new Map(fields.map((el) => [el, document.createElement('div')]));
      const current = document.createElement(TAG);
      host = current;
      const style = {
        all: 'initial', display: 'block', position: 'fixed', inset: '0', width: '100%', height: '100%', margin: '0', padding: '0', border: '0',
        background: 'none', overflow: 'visible', 'pointer-events': 'none', 'z-index': '2147483646',
      };
      for (const [name, value] of Object.entries(style)) host.style.setProperty(name, value, 'important');
      const root = host.attachShadow({ mode: 'closed' });
      for (const cover of covers.values()) {
        cover.style.cssText = 'position:fixed;border-radius:4px;background:#7c8794';
        root.append(cover);
      }
      timer = setTimeout(remove, MAX_MS);
      if (fields.length) {
        document.documentElement.append(host);
        // Верхний слой: иначе плашки окажутся под открытым <dialog>.
        try { host.popover = 'manual'; host.showPopover(); } catch { /* останется z-index */ }
        draw();
      }
      // Снимать можно только после перерисовки.
      return new Promise<boolean>((done) => {
        const late = setTimeout(done, 1000, false);
        requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(late); done(host === current); }));
      });
    },
    /** false: пока делался снимок, плашки пропали или появилось новое поле. Такой снимок брать нельзя. */
    off() {
      const safe = host !== null && (!covers.size || host.isConnected) && collect().every((el) => covers.has(el));
      remove();
      return safe;
    },
  };
})();
