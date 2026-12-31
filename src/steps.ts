import type { StepEntry } from './core/types';

// Записывает действия пользователя: что нажал и какое поле изменил, но никогда не сами значения полей.
// Изолированный мир. На включённых сайтах это content script, а при полной записи скрипт внедряет отладчик:
// там нет chrome.runtime, и события уходят через привязку __zipbugStep.
(() => {
  const world = globalThis as unknown as { __zipbugSteps?: boolean; __zipbugStep?: (json: string) => void };
  if (world.__zipbugSteps) return;
  world.__zipbugSteps = true;

  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,option,label,[role=button],[role=link],[role=tab],[role=option],'
    + '[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=combobox],[onclick]';
  const FIELD = 'input,select,textarea,[contenteditable=""],[contenteditable=true],[contenteditable=plaintext-only]';
  const BUTTON_INPUT = /^(?:button|submit|reset|image)$/;
  const TOGGLE = /^(?:checkbox|radio)$/;

  function send(entry: StepEntry) {
    try {
      if (globalThis.chrome?.runtime?.id) void chrome.runtime.sendMessage({ type: 'step', entry }).catch(() => {});
      else world.__zipbugStep?.(JSON.stringify(entry));
    } catch { /* расширение перезагружено или отладка отключена */ }
  }

  /** Время самого события: по нему расширение узнаёт одно действие, пришедшее двумя путями. */
  const timeOf = (event: Event) => performance.timeOrigin + event.timeStamp;
  const tidy = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const isField = (el: Element) => el.matches(FIELD) && !(el instanceof HTMLInputElement && BUTTON_INPUT.test(el.type));

  /** Видимый текст без содержимого полей: внутри label бывает и список, и введённый текст. */
  function textOf(el: Element): string {
    let out = '';
    const visit = (node: Node) => {
      if (out.length > 200) return;
      if (node instanceof Text) out += node.data;
      else if (node instanceof HTMLImageElement) out += ` ${node.alt} `;
      else if (node instanceof Element && !isField(node) && !/^(?:script|style)$/.test(node.localName)) {
        out += ' ';
        node.childNodes.forEach(visit);
      }
    };
    el.childNodes.forEach(visit);
    return tidy(out);
  }

  type Target = NonNullable<StepEntry['target']>;
  const ROLES: Record<string, Target> = {
    button: 'button', link: 'link', tab: 'tab', option: 'option', checkbox: 'checkbox', switch: 'checkbox', radio: 'radio', combobox: 'list',
    listbox: 'list', menuitem: 'menuitem', menuitemcheckbox: 'menuitem', menuitemradio: 'menuitem', textbox: 'field', searchbox: 'field', img: 'image',
  };
  const HEADING = 'h1,h2,h3,h4,h5,h6,legend,[role=heading]';
  const AREA = 'dialog,[role=dialog],[role=alertdialog],[aria-modal=true],form,[role=form],[role=search],nav,[role=navigation],header,footer,aside';
  const SECTION = 'section,article,fieldset,[role=region],[role=group],[role=tabpanel]';

  function targetOf(el: Element, clickable: boolean): Target {
    if (el instanceof HTMLInputElement) {
      if (BUTTON_INPUT.test(el.type)) return 'button';
      return el.type === 'checkbox' || el.type === 'radio' || el.type === 'file' ? el.type : 'field';
    }
    // Такая кнопка открывает список и показывает выбранное значение.
    if (el.getAttribute('aria-haspopup') === 'listbox') return 'list';
    const role = ROLES[el.getAttribute('role') ?? ''];
    if (role) return role;
    if (isField(el)) return el instanceof HTMLSelectElement ? 'list' : 'field';
    if (el.matches('button,summary')) return 'button';
    if (el.matches('a[href]')) return 'link';
    if (el.matches('option')) return 'option';
    if (el.matches('form')) return 'form';
    if (el.matches('img,picture,canvas,video')) return 'image';
    if (el.closest('svg') || (clickable && !textOf(el) && el.querySelector('svg,i,img'))) return 'icon';
    if (el.matches('tr')) return 'row';
    if (clickable) return 'element';
    if (el.closest(HEADING)) return 'heading';
    if (el.closest('tr')) return 'row';
    return [...el.childNodes].some((n) => n instanceof Text && n.data.trim()) ? 'text' : 'empty';
  }

  /** Подпись, которую видит человек, хотя в разметке она с полем не связана. */
  function looseLabel(el: Element): string {
    for (let node = el.parentElement, i = 0; node && i < 3; node = node.parentElement, i++) {
      if (node.querySelectorAll(FIELD).length > 1) break;
      const label = node.querySelector('label');
      if (label) return textOf(label);
    }
    return '';
  }

  /** У кнопки без подписи назначение часто видно по имени иконки. */
  function iconName(el: Element): string {
    const inside = [el, ...el.querySelectorAll('svg,use,i,img,[data-icon]')].slice(0, 10);
    for (const node of inside) {
      const title = node.localName === 'svg' ? node.querySelector('title')?.textContent : '';
      const link = /#([\w-]+)$/.exec(node.localName === 'use' ? node.getAttribute('href') ?? node.getAttribute('xlink:href') ?? '' : '')?.[1];
      const css = /(?:^|\s)((?:fa|bi|mdi|lucide|pi|ti|ri|icon)-[a-z][\w-]*)/.exec(node.getAttribute('class') ?? '')?.[1];
      const found = tidy(title) || tidy(node.getAttribute('alt')) || tidy(node.getAttribute('data-icon')) || link || css;
      if (found) return found;
    }
    return '';
  }

  function nameOf(el: Element, target: Target): string {
    const root = el.getRootNode() as Document | ShadowRoot;
    const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
    const labels = (el as HTMLInputElement).labels;
    const given = tidy(el.getAttribute('aria-label'))
      || tidy(ids.map((id) => { const l = root.getElementById(id); return l ? textOf(l) : ''; }).join(' '));
    if (given) return given;
    // Обычный текст и строки таблиц не записываем: в них бывают личные данные.
    if (target === 'text' || target === 'empty' || target === 'row') return tidy(el.getAttribute('title'));
    if (target === 'heading') return textOf(el.closest(HEADING) ?? el);
    const field = isField(el) || target === 'list' || target === 'field';
    if (target === 'element') {
      const heading = el.querySelector(HEADING);
      if (heading) return textOf(heading);
    }
    const shown = field ? '' : textOf(el);
    // Большой блок целиком — это уже содержимое страницы, а не подпись.
    const caption = target === 'element' && shown.length >= 80 ? '' : shown;
    return (labels?.length ? textOf(labels[0]) : '')
      || (el instanceof HTMLInputElement && BUTTON_INPUT.test(el.type) ? tidy(el.value || el.alt) : '')
      || (field ? looseLabel(el) : target === 'form' ? '' : caption)
      || tidy(el.getAttribute('title')) || tidy(el.getAttribute('placeholder'))
      || (field || target === 'form' ? '' : iconName(el))
      || tidy(el.getAttribute('name')) || tidy(el.getAttribute('data-testid') ?? el.getAttribute('data-test'))
      || (target === 'link' ? tidy((el as HTMLAnchorElement).pathname) : '')
      // id вида input-42 создаёт фреймворк, читателю он ничего не скажет
      || (/\d\d|:/.test(el.id) ? '' : tidy(el.id));
  }

  function placeOf(el: Element, path: Element[], target: Target): Pick<StepEntry, 'area' | 'place'> {
    const visible = (h: Element) => h !== el && !h.contains(el) && h.checkVisibility() && textOf(h);
    const around = path.slice(path.indexOf(el) + (target === 'empty' || target === 'form' ? 0 : 1));
    const frame = around.find((p) => p.matches(AREA));
    const area = !frame ? undefined
      : frame.matches('form,[role=form],[role=search]') ? 'form' as const
      : frame.matches('nav,[role=navigation]') ? 'nav' as const
      : frame.matches('header,footer,aside') ? frame.localName as 'header' | 'footer' | 'aside' : 'dialog' as const;
    for (const node of around) {
      const own = node.matches(`${AREA},${SECTION}`) ? tidy(node.getAttribute('aria-label')) : '';
      if (own) return { area, place: own };
      const headings = [...node.querySelectorAll(HEADING)];
      // Ближайший заголовок выше элемента, а у самого блока или формы первый внутри.
      const near = headings.findLast((h) => (h.compareDocumentPosition(el) & 5) === 4 && visible(h))
        ?? (node === frame || node === el ? headings.find(visible) : undefined);
      if (near) return { area, place: textOf(near) };
      if (node === frame && area !== 'form' && area !== 'dialog') break;
    }
    return { area };
  }

  function selectorOf(el: Element): string {
    const parts: string[] = [];
    for (let node: Element | null = el; node && parts.length < 4; node = node.parentElement) {
      if (node.id) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
      const tag = node.localName;
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.localName === tag) : [];
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
    }
    return parts.join(' > ').slice(0, 300);
  }

  function step(kind: StepEntry['kind'], event: Event, el: Element, path: Element[], clickable = true) {
    const target = targetOf(el, clickable);
    const name = nameOf(el, target);
    const { area, place } = placeOf(el, path, target);
    send({ kind, time: timeOf(event), name, target, area, place: place === name ? undefined : place, selector: selectorOf(el), page: location.href });
  }
  /** Самодельная кнопка из div: её выдаёт курсор-рука. Он наследуется, поэтому берём самый внешний элемент с ним. */
  function pointed(path: Element[]): Element | undefined {
    const end = path.findIndex((el) => getComputedStyle(el).cursor !== 'pointer');
    const el = path[(end < 0 ? path.length : end) - 1];
    return el?.matches('html,body') ? undefined : el;
  }
  const elements = (event: Event) => event.composedPath().filter((n): n is Element => n instanceof Element);
  /** Запись не должна влиять на страницу, а поддельные события скриптов — это не действия пользователя. */
  const listen = (type: string, run: (event: Event, path: Element[]) => void) => addEventListener(type, (event) => {
    try {
      const path = elements(event);
      if (event.isTrusted && path.length && !path.some((el) => el.localName === 'zipbug-panel')) run(event, path);
    } catch { /* пропускаем событие */ }
  }, true);

  let edited: Element | null = null;

  listen('click', (event, path) => {
    const active = path.find((p) => p.matches(INTERACTIVE)) ?? pointed(path);
    const el = active ?? path[0];
    // Поле запишет событие input, а щелчок по label браузер повторит на самом поле.
    if (isField(el) || (el instanceof HTMLLabelElement && el.control)) return;
    step('click', event, el, path, Boolean(active));
  });

  listen('input', (event, path) => {
    const el = path.find(isField);
    if (!el) return;
    const toggle = el instanceof HTMLInputElement && TOGGLE.test(el.type);
    if (!toggle && el === edited) return;
    edited = toggle ? null : el;
    step(toggle || el instanceof HTMLSelectElement ? 'choose' : 'input', event, el, path);
  });
  listen('focusout', () => { edited = null; });

  listen('submit', (event, path) => {
    // Отправка кнопкой уже записана как нажатие, в том числе когда браузер сам «нажал» её по Enter.
    if (!(event as SubmitEvent).submitter) step('submit', event, path[0], path);
  });

  // ---------- Переходы ----------

  if (window.top !== window) return;
  const visit = (time: number) => send({ kind: 'navigate', time, name: tidy(document.title), selector: '', page: location.href });
  // Заголовок появляется после разбора страницы, а со страницы могут уйти и раньше.
  let opened = false;
  const first = () => {
    if (opened) return;
    opened = true;
    visit(performance.timeOrigin);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', first);
  else first();
  addEventListener('pagehide', first);
  addEventListener('pageshow', (event) => { if (event.persisted) visit(timeOf(event)); });

  interface NavigationLike extends EventTarget { currentEntry: { url: string | null } | null }
  const { navigation } = window as unknown as { navigation?: NavigationLike };
  let address = location.href;
  navigation?.addEventListener('currententrychange', (event) => {
    const before = address;
    address = location.href;
    if (address === before) return;
    const { navigationType } = event as Event & { navigationType?: string };
    // replace часто только обновляет параметры в адресе: это не переход.
    if (navigationType === 'replace' && new URL(before).pathname === location.pathname) return;
    first();
    const time = timeOf(event);
    setTimeout(() => visit(time), 300);
  });
})();
