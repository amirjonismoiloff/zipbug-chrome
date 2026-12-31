// Работает в контексте страницы (MAIN world) до её скриптов. Не должен ломать или тормозить сайт.
(() => {
  const EVENT = '__bug_report_event__';
  const MAX = 10_000;
  const PER_SECOND = 50;
  const flag = Symbol.for('bug-report-recorder');
  const root = window as unknown as Record<symbol, boolean>;
  if (root[flag]) return;
  Object.defineProperty(root, flag, { value: true });

  const { stringify } = JSON;
  const dispatch = document.dispatchEvent.bind(document);
  const PageEvent = CustomEvent;
  let windowStart = 0;
  let sent = 0;

  /** Проверяется до сериализации: поток ошибок не должен тормозить страницу. */
  function allowed(): boolean {
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; sent = 0; }
    return ++sent <= PER_SECOND;
  }

  function send(kind: string, message: string, stack?: string, source?: string) {
    try {
      dispatch(new PageEvent(EVENT, {
        detail: stringify({
          time: Date.now(), kind, message: message.slice(0, MAX), stack: stack?.slice(0, MAX), source, page: location.href,
        }),
      }));
    } catch { /* отчёт не должен влиять на страницу */ }
  }

  /** Ограниченная сериализация: не вызывает геттеры и не обходит большие объекты целиком. */
  function show(value: unknown): string {
    let budget = 200;
    const seen = new Set<object>();
    const visit = (v: unknown, depth: number): string => {
      if (typeof v === 'string') return depth ? stringify(v.slice(0, MAX)) : v;
      if (typeof v === 'function') return '[function]';
      if (typeof v !== 'object' || v === null) return String(v);
      if (v instanceof Error) return v.stack?.includes(v.message) ? v.stack : `${v.name}: ${v.message}`;
      if (v instanceof Element) return `<${v.tagName.toLowerCase()}${v.id ? ` id="${v.id}"` : ''}>`;
      if (seen.has(v)) return '[circular]';
      if (depth > 3 || budget <= 0) return Array.isArray(v) ? '[…]' : '{…}';
      seen.add(v);
      const parts: string[] = [];
      const isArray = Array.isArray(v);
      for (const key in v) {
        if (budget-- <= 0) { parts.push('…'); break; }
        const own = Object.getOwnPropertyDescriptor(v, key);
        if (!own) continue;
        const text = 'value' in own ? visit(own.value, depth + 1) : '[getter]';
        parts.push(isArray ? text : `${stringify(key)}: ${text}`);
      }
      return isArray ? `[${parts.join(', ')}]` : `{${parts.join(', ')}}`;
    };
    try { return visit(value, 0); } catch { return '[unreadable]'; }
  }

  function format(args: unknown[]): string {
    const rest = [...args];
    let head = '';
    if (typeof rest[0] === 'string' && rest[0].includes('%')) {
      head = (rest.shift() as string).replace(/%([sdifoOc%])/g, (match, type) => {
        if (type === '%') return '%';
        if (!rest.length) return match;
        const value = rest.shift();
        return type === 'c' ? '' : show(value);
      });
    }
    return [head, ...rest.map(show)].filter(Boolean).join(' ');
  }

  for (const kind of ['error', 'warn'] as const) {
    const original = console[kind];
    console[kind] = function (this: unknown, ...args: unknown[]) {
      if (allowed()) try {
        const stack = new Error().stack?.split('\n').slice(2).join('\n');
        send(kind, format(args), stack);
      } catch { /* игнорируем */ }
      return Reflect.apply(original, this, args);
    };
  }

  addEventListener('error', (event: Event) => {
    if (!allowed()) return;
    if (event instanceof ErrorEvent) {
      const source = event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined;
      send('exception', event.message || show(event.error), event.error?.stack, source);
      return;
    }
    const target = event.target;
    if (target instanceof Element) {
      const url = (target as HTMLImageElement).src || (target as unknown as HTMLLinkElement).href || '';
      send('resource', `<${target.tagName.toLowerCase()}> ${String(url)}`);
    }
  }, true);

  addEventListener('unhandledrejection', (event) => {
    if (!allowed()) return;
    send('rejection', show(event.reason), event.reason instanceof Error ? event.reason.stack : undefined);
  });

  document.addEventListener('securitypolicyviolation', (event) => {
    if (!allowed()) return;
    send('csp', `${event.violatedDirective}: blocked ${event.blockedURI}`, undefined,
      event.sourceFile ? `${event.sourceFile}:${event.lineNumber}` : undefined);
  });
})();
