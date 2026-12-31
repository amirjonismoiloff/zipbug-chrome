// Работает в контексте страницы (MAIN world) до её скриптов. Отдаёт расширению тела упавших fetch и XHR, а пока
// Chrome держит полную запись без отладки, то и всех остальных. Страница получает те же ответы и ошибки.
(() => {
  const EVENT = '__bug_report_request__';
  const SWITCH = '__bug_report_pause__';
  const MAX = 1_000_000;
  const MAX_FAILED = 64_000;
  const KEEP_MS = 5000;
  const KEEP_CHARS = 5_000_000;
  const flag = Symbol.for('bug-report-requests');
  const root = window as unknown as Record<symbol, boolean>;
  if (root[flag]) return;
  Object.defineProperty(root, flag, { value: true });

  interface Captured {
    url: string; method: string; start: number; end?: number; status: number; statusText?: string; error?: string;
    postData?: string; body?: string; mimeType?: string; size?: number; responseHeaders: string[][];
  }

  /** Флаг ставит отладчик: идёт полная запись, и паузе могут понадобиться последние успешные запросы. */
  const recording = Symbol.for('bug-report-recording');
  const { stringify } = JSON;
  const dispatch = document.dispatchEvent.bind(document);
  const PageEvent = CustomEvent;
  const isText = (mime: string) => /^text\/(?!event-stream)|json|javascript|xml|x-www-form-urlencoded/i.test(mime);
  const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}… [clipped, ${text.length} characters]` : text);
  const isFailed = (e: Captured) => e.status >= 400 || (Boolean(e.error) && !/^abort/i.test(e.error!));

  // ---------- Передача расширению ----------

  let active = false;
  let pausedUntil = 0;
  // Между отключением отладки и включением перехвата проходят доли секунды: последние запросы держим наготове.
  let recent: { entry: Captured; size: number }[] = [];

  function emit(entry: Captured) {
    dispatch(new PageEvent(EVENT, { detail: stringify(entry) }));
  }

  /** Нужны ли тела этого запроса. Успешный запрос вне полной записи забываем сразу. */
  const wanted = (entry: Captured) => active || root[recording] || entry.start <= pausedUntil || isFailed(entry);
  const limit = () => (active || root[recording] ? MAX : MAX_FAILED);

  function finish(entry: Captured) {
    try {
      entry.end ??= Date.now();
      if (isFailed(entry)) return emit(entry);
      // Запрос, начатый до возврата отладки, отладчик целиком не увидит.
      if (active || entry.start <= pausedUntil) return emit(entry);
      recent.push({ entry, size: (entry.body?.length ?? 0) + (entry.postData?.length ?? 0) });
      let total = recent.reduce((n, r) => n + r.size, 0);
      while (recent.length && (total > KEEP_CHARS || recent[0].entry.end! < Date.now() - KEEP_MS)) total -= recent.shift()!.size;
    } catch { /* запись не должна влиять на страницу */ }
  }

  document.addEventListener(SWITCH, (event) => {
    const next = (event as CustomEvent).detail === true;
    if (active && !next) pausedUntil = Date.now();
    active = next;
    if (!next) return;
    for (const { entry } of recent) if (entry.end! > Date.now() - KEEP_MS) emit(entry);
    recent = [];
  });

  // ---------- Чтение тел ----------

  const decode = (bytes: BufferSource) => {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return `[binary, ${bytes.byteLength} bytes]`; }
  };
  const describe = (file: Blob) => `[${file instanceof File ? file.name : 'blob'}, ${file.size} bytes]`;

  async function sentText(body: unknown): Promise<string | undefined> {
    if (body === undefined || body === null) return undefined;
    if (typeof body === 'string') return body;
    if (body instanceof URLSearchParams) return String(body);
    if (body instanceof FormData) {
      const fields: Record<string, string | string[]> = {};
      for (const name of new Set(body.keys())) {
        const values = body.getAll(name).map((v) => (typeof v === 'string' ? v : describe(v)));
        fields[name] = values.length > 1 ? values : values[0];
      }
      return stringify(fields);
    }
    if (body instanceof Blob) return isText(body.type) && body.size <= MAX ? body.text() : describe(body);
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      return body.byteLength <= MAX ? decode(body as BufferSource) : `[binary, ${body.byteLength} bytes]`;
    }
    if (body instanceof Document) return new XMLSerializer().serializeToString(body);
    return '[stream]';
  }

  /** Изменяемые тела читаются сразу, а сбой чтения не мешает запросу. */
  const readSent = (body: unknown) => sentText(body).then((v) => v && cut(v, limit()), () => undefined);

  /** Читает копию ответа и останавливается на лимите: огромный ответ не займёт память дважды. */
  async function readResponse(copy: Response, max: number): Promise<string> {
    const reader = copy.body?.getReader();
    if (!reader) return '';
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
      if (text.length > max) {
        void reader.cancel().catch(() => {});
        return `${text.slice(0, max)}… [clipped]`;
      }
    }
  }

  // ---------- fetch ----------

  async function captureFetch(entry: Captured, sent: Promise<string | undefined>, copy: Response | undefined) {
    try {
      entry.postData = await sent;
      if (copy) entry.body = await readResponse(copy, limit());
      entry.size = entry.body?.length;
    } catch { /* тело недоступно */ }
    finish(entry);
  }

  // Proxy сохраняет имя, длину и toString исходной функции.
  window.fetch = new Proxy(window.fetch, {
    apply(target, self, args: [RequestInfo | URL, RequestInit?]) {
      let entry: Captured | undefined;
      let sent: Promise<string | undefined> = Promise.resolve(undefined);
      try {
        const [input, init] = args;
        const request = input instanceof Request ? input : undefined;
        const url = new URL(request ? request.url : String(input), document.baseURI).href;
        if (/^https?:/.test(url)) {
          entry = { url, method: (init?.method ?? request?.method ?? 'GET').toUpperCase(), start: Date.now(), status: 0, responseHeaders: [] };
          if (init?.body !== undefined && init.body !== null) sent = readSent(init.body);
          else if (request?.body && !request.bodyUsed) sent = readResponse(new Response(request.clone().body), limit()).catch(() => undefined);
        }
      } catch { entry = undefined; }

      const result = Reflect.apply(target, self, args) as Promise<Response>;
      if (!entry) return result;
      const captured = entry;
      // Возвращаем производный промис: так необработанная ошибка остаётся необработанной ровно один раз.
      return result.then((response) => {
        try {
          captured.status = response.status;
          if (!wanted(captured)) return response;
          captured.statusText = response.statusText;
          captured.responseHeaders = [...response.headers];
          captured.mimeType = response.headers.get('content-type') ?? undefined;
          void captureFetch(captured, sent, isText(captured.mimeType ?? '') ? response.clone() : undefined);
        } catch { /* запись не должна влиять на страницу */ }
        return response;
      }, (error) => {
        const [input, init] = args;
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        captured.error = `${error?.name ?? 'Error'}: ${error?.message ?? error}`;
        // Отмена бывает с любой причиной, даже строкой. Если в ней нет слов о таймауте, это обычная отмена.
        if (signal?.aborted && !/time/i.test(captured.error)) captured.error = `AbortError: ${error?.message ?? error}`;
        if (wanted(captured)) void captureFetch(captured, sent, undefined);
        throw error;
      });
    },
  });

  // ---------- XHR ----------

  const opened = new WeakMap<XMLHttpRequest, { url: string; method: string }>();
  const proto = XMLHttpRequest.prototype;

  proto.open = new Proxy(proto.open, {
    apply(target, self: XMLHttpRequest, args: [string, string | URL]) {
      try {
        opened.set(self, { method: String(args[0]).toUpperCase(), url: new URL(String(args[1]), document.baseURI).href });
      } catch { opened.delete(self); }
      return Reflect.apply(target, self, args);
    },
  });

  async function captureXhr(xhr: XMLHttpRequest, entry: Captured, sent: Promise<string | undefined>) {
    let body: string | Promise<string> | undefined;
    try {
      entry.status = xhr.status;
      entry.statusText = xhr.statusText;
      entry.mimeType = xhr.getResponseHeader('content-type') ?? undefined;
      entry.responseHeaders = xhr.getAllResponseHeaders().split('\r\n').filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]);
      const text = isText(entry.mimeType ?? '');
      if (xhr.responseType === '' || xhr.responseType === 'text') body = xhr.responseText;
      else if (xhr.responseType === 'json') body = stringify(xhr.response);
      else if (text && xhr.response instanceof Blob && xhr.response.size <= MAX) body = xhr.response.text();
      else if (text && xhr.response instanceof ArrayBuffer && xhr.response.byteLength <= MAX) body = decode(xhr.response);
      entry.postData = await sent;
      body = await body;
      if (body !== undefined && !entry.error) { entry.size = body.length; entry.body = cut(body, limit()); }
    } catch { /* тело недоступно */ }
    finish(entry);
  }

  proto.send = new Proxy(proto.send, {
    apply(target, self: XMLHttpRequest, args: [unknown?]) {
      try {
        const info = opened.get(self);
        if (info && /^https?:/.test(info.url)) {
          const entry: Captured = { ...info, start: Date.now(), status: 0, responseHeaders: [] };
          const sent = readSent(args[0]);
          const events = ['load', 'error', 'timeout', 'abort'];
          const done = (event: Event) => {
            for (const name of events) self.removeEventListener(name, done);
            entry.end = Date.now();
            if (event.type !== 'load') entry.error = event.type;
            entry.status = self.status;
            if (!wanted(entry)) return;
            void captureXhr(self, entry, sent);
          };
          for (const name of events) self.addEventListener(name, done);
        }
      } catch { /* запись не должна влиять на страницу */ }
      return Reflect.apply(target, self, args);
    },
  });
})();
