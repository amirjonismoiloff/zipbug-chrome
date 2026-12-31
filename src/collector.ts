import type { Dictionary } from './core/i18n';
import type { PageData } from './core/types';

export interface CollectOptions { html: boolean; styles: boolean; storage: boolean; text: Dictionary }

/**
 * Выполняется на странице через chrome.scripting.executeScript({ func }).
 * Функция сериализуется, поэтому обязана быть самодостаточной: без импортов и внешних переменных.
 */
export function collectPage(options: CollectOptions): PageData {
  const { text } = options;
  const count = (template: string, n: number) => template.replace('{n}', String(n));
  const notes: string[] = [];
  const attempt = <T>(label: string, run: () => T): T | undefined => {
    try { return run(); } catch (e) { notes.push(`${label}: ${String(e)}`); return undefined; }
  };

  const nav = navigator;
  const environment: Record<string, unknown> = {
    [text.envUrl]: location.href,
    [text.envTitle]: document.title,
    [text.envReferrer]: document.referrer || text.none,
    [text.envWindow]: `${innerWidth}×${innerHeight}`,
    [text.envScreen]: `${screen.width}×${screen.height}`,
    [text.envDensity]: devicePixelRatio,
    [text.envScroll]: `${Math.round(scrollX)}, ${Math.round(scrollY)}`,
    [text.envBrowser]: nav.userAgent,
    [text.envLanguage]: nav.languages.join(', '),
    [text.envTimezone]: Intl.DateTimeFormat().resolvedOptions().timeZone,
    [text.envDark]: matchMedia('(prefers-color-scheme: dark)').matches ? text.yes : text.no,
    [text.envOnline]: nav.onLine ? text.online : text.offline,
    [text.envState]: document.readyState,
  };

  const resources = attempt(text.noteResources, () =>
    [...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')].map((entry) => {
      const r = entry as PerformanceResourceTiming;
      return {
        url: r.name, type: r.initiatorType, start: performance.timeOrigin + r.startTime,
        duration: r.duration, status: r.responseStatus ?? 0, size: r.decodedBodySize,
      };
    })) ?? [];

  const collectHtml = () => {
    const roots: ShadowRoot[] = [];
    const findRoots = (node: ParentNode) => {
      for (const el of node.querySelectorAll('*')) {
        if (el.shadowRoot) { roots.push(el.shadowRoot); findRoots(el.shadowRoot); }
      }
    };
    findRoots(document);
    const source = document.documentElement as HTMLElement & {
      getHTML(o: { shadowRoots: ShadowRoot[] }): string;
    };
    const copy = new DOMParser().parseFromString(
      `<!DOCTYPE html><html>${source.getHTML({ shadowRoots: roots })}</html>`, 'text/html');
    for (const { name, value } of source.attributes) attempt(text.noteAttribute, () => copy.documentElement.setAttribute(name, value));

    if (!copy.querySelector('base')) {
      const base = copy.createElement('base');
      base.href = document.baseURI;
      copy.head.prepend(base);
    }
    const frames = document.querySelectorAll('iframe').length;
    if (frames) notes.push(count(text.noteIframes, frames));
    return `<!DOCTYPE html>\n${copy.documentElement.outerHTML}`;
  };

  const collectStyles = () => {
    const MAX_ELEMENTS = 5000;
    const MAX_MS = 3000;
    const started = performance.now();
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden';
    document.documentElement.append(frame);
    try {
      const clean = frame.contentDocument!;
      const defaults = new Map<string, Map<string, string>>();
      // Размеры уже есть в rect, а логические свойства повторяют физические.
      const skip = /^(width|height|perspective-origin|transform-origin|(min-|max-)?(inline|block)-size)$|-(inline|block)(-|$)/;
      const defaultsFor = (el: Element) => {
        const key = `${el.namespaceURI} ${el.localName}`;
        let map = defaults.get(key);
        if (!map) {
          const sample = clean.createElementNS(el.namespaceURI, el.localName);
          clean.body.append(sample);
          const computed = frame.contentWindow!.getComputedStyle(sample);
          map = new Map();
          for (const prop of computed) if (!skip.test(prop)) map.set(prop, computed.getPropertyValue(prop));
          sample.remove();
          defaults.set(key, map);
        }
        return map;
      };

      const result: unknown[] = [];
      let truncated = false;
      const visit = (el: Element, path: string) => {
        if (el === frame || /^(script|style|link|meta|head|template|noscript)$/.test(el.localName)) return;
        if (result.length >= MAX_ELEMENTS || performance.now() - started > MAX_MS) { truncated = true; return; }
        const computed = getComputedStyle(el);
        const styles: Record<string, string> = {};
        for (const [prop, initial] of defaultsFor(el)) {
          const value = computed.getPropertyValue(prop);
          if (value !== initial) styles[prop] = value;
        }
        const r = el.getBoundingClientRect();
        const round = (n: number) => Math.round(n * 10) / 10;
        result.push({
          selector: path, class: el.getAttribute('class') ?? undefined,
          rect: { x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height) }, styles,
        });
        const walk = (children: HTMLCollection, prefix: string) => {
          let index = 0;
          for (const child of children) {
            index++;
            visit(child, child.id ? `${prefix.includes('>>>') ? prefix : ''}#${CSS.escape(child.id)}`
              : `${prefix}${child.localName}:nth-child(${index})`);
          }
        };
        if (el.shadowRoot) walk(el.shadowRoot.children, `${path} >>> `);
        walk(el.children, `${path} > `);
      };
      visit(document.documentElement, 'html');
      if (truncated) notes.push(count(text.noteStylesCut, result.length));
      return result;
    } finally {
      frame.remove();
    }
  };

  const collectCss = () => {
    const parts: string[] = [];
    let blocked = 0;
    for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) {
      try {
        const rules = [...sheet.cssRules].map((r) => r.cssText).join('\n');
        parts.push(`/* ${sheet.href ?? text.inlineStyles} */\n${rules}`);
      } catch {
        blocked++;
        parts.push(`/* ${sheet.href}: ${text.sheetBlocked} */`);
      }
    }
    if (blocked) notes.push(count(text.noteSheetsBlocked, blocked));
    return parts.join('\n\n');
  };

  const data: PageData = { environment, resources, notes };
  if (options.html) data.html = attempt('HTML', collectHtml);
  if (options.styles) {
    data.styles = attempt(text.noteStyles, collectStyles);
    data.css = attempt(text.noteSheets, collectCss);
  }
  if (options.storage) {
    data.storage = attempt(text.noteStorage, () => ({
      localStorage: { ...localStorage }, sessionStorage: { ...sessionStorage },
      cookies: document.cookie.split('; ').filter(Boolean).map((pair) => {
        const at = pair.indexOf('=');
        return at < 0 ? { name: pair, value: '' } : { name: pair.slice(0, at), value: pair.slice(at + 1) };
      }),
    }));
  }
  return data;
}
