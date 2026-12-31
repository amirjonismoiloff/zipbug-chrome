import { t } from './core/i18n';
import type { Gap } from './core/gaps';
import { addConsole, addStep, clip, emptyJournal, LIMITS, parseStep } from './core/journal';
import { isAborted, isAsset } from './core/har';
import type { ConsoleEntry, Header, Journal, NetEntry, PanelState, Shot } from './core/types';

type Params = Record<string, any>;

const toHeaders = (h: Record<string, string> = {}): Header[] =>
  Object.entries(h).map(([name, value]) => ({ name, value: String(value) }));
const RETRY_MS = 500;
/** Файл из самого расширения, не из сети. */
const own = async (name: string) => (await fetch(chrome.runtime.getURL(name))).text();
const STEP_BINDING = '__zipbugStep';
const STEP_WORLD = 'zipbug';
/** Chrome не даёт отлаживать страницу, пока в ней есть iframe другого расширения. */
const isForeignFrame = (e: unknown) => String(e).includes('chrome-extension://');
const isText = (mime: string) => /^text\/|json|javascript|xml|x-www-form-urlencoded/i.test(mime);

/** Полная запись одной вкладки через chrome.debugger. */
export class DebugRecording {
  readonly entries: NetEntry[] = [];
  readonly journal: Journal = emptyJournal('');
  readonly notes: string[] = [
    t('noteHarFrames'),
  ];
  /** Промежутки, когда отладка была отключена не пользователем. */
  readonly gaps: Gap[] = [];
  readonly shots: Shot[] = [];
  readonly startedAt = Date.now();
  stoppedAt?: number;
  position: PanelState['position'] = null;
  private finished = false;
  // Пока есть несохранённая запись, Chrome не должен усыпить service worker.
  private keepAlive = setInterval(() => void chrome.runtime.getPlatformInfo(), 20_000);
  private byId = new Map<string, NetEntry>();
  private wallOffset = 0;
  private bodyBytes = 0;
  private ignoreBefore = Infinity;
  private lastLogTime = 0;
  private disposed = false;
  private retry?: ReturnType<typeof setTimeout>;
  private skippedBodies = 0;
  private skippedRequests = 0;
  private pending = new Set<Promise<void>>();

  /** Запросы, которые во время перерывов увидел скрипт на странице. */
  readonly pageRequests: NetEntry[] = [];

  constructor(readonly tabId: number, private onLimited: (limited: boolean) => void, private onError: () => void, private keepAssets = false) {}

  addPageRequest(entry: NetEntry) {
    const size = (entry.body?.length ?? 0) + (entry.postData?.length ?? 0);
    if (this.finished || this.pageRequests.length >= LIMITS.recordedRequests) return;
    if (this.bodyBytes + size > LIMITS.bodiesTotal) {
      entry.body = entry.postData = undefined;
      this.skippedBodies++;
    } else this.bodyBytes += size;
    this.pageRequests.push(entry);
  }

  addStep(raw: unknown) {
    const entry = parseStep(raw);
    // Действия до начала записи, например старая загрузка страницы, в отчёт не нужны.
    if (entry && !this.finished && entry.time >= this.startedAt) addStep(this.journal.steps, entry, LIMITS.recordedSteps);
  }

  private send(method: string, params?: Params) {
    return chrome.debugger.sendCommand({ tabId: this.tabId }, method, params) as Promise<Params>;
  }

  /** Отладка отключена, но запись продолжается: пробуем подключиться снова. */
  get limited() { return !this.stopped && this.gaps.length > 0 && this.gaps.at(-1)!.to === undefined; }

  async start() {
    if (!(await this.connectAtStart())) {
      this.ignoreBefore = Date.now();
      this.interrupt();
      return;
    }
    this.ignoreBefore = Date.now();
    await this.send('Page.reload').catch(async (e) => {
      await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
      throw e;
    });
  }

  /** Окно другого расширения уже открыто: перезагрузка его убирает, и запись начинается обычным путём. */
  private async connectAtStart(): Promise<boolean> {
    for (let attempt = 0; attempt < 10 && !this.disposed; attempt++) {
      try {
        await this.connect();
        return true;
      } catch (e) {
        if (!isForeignFrame(e)) throw e;
      }
      if (attempt === 0) await chrome.tabs.reload(this.tabId);
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }

  interrupt() {
    if (this.stopped || this.limited) return;
    this.gaps.push({ from: Date.now() });
    if (this.gaps.length === 1) this.notes.push(t('noteHarForeign'));
    this.onLimited(true);
    this.scheduleRetry();
  }

  private scheduleRetry() {
    this.retry = setTimeout(async () => {
      // Chrome повторит старые сообщения: берём только новые.
      if (this.lastLogTime) this.ignoreBefore = Math.max(this.ignoreBefore, this.lastLogTime + 0.001);
      const connected = await this.connect().then(() => true, () => false);
      if (this.disposed || this.stopped) {
        if (connected) await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
      } else if (connected) {
        this.gaps.at(-1)!.to = Date.now();
        this.onLimited(false);
      } else this.scheduleRetry();
    }, RETRY_MS);
  }

  private async connect() {
    await chrome.debugger.attach({ tabId: this.tabId }, '1.3');
    try {
      await this.send('Network.enable', { maxTotalBufferSize: 50_000_000, maxResourceBufferSize: 5_000_000 });
      await this.send('Runtime.enable');
      await this.send('Log.enable');
      // До скриптов страницы: иначе сайт мог бы сохранить себе исходный fetch. Без Page.enable скрипт не выполняется.
      await this.send('Page.enable');
      await this.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `window[Symbol.for('bug-report-recording')] = true;\n${await own('requests.js')}`,
      });
      // Действия записывает отдельный мир, невидимый странице. Так запись не прервётся при переходе на другой сайт.
      await this.send('Runtime.addBinding', { name: STEP_BINDING, executionContextName: STEP_WORLD });
      await this.send('Page.addScriptToEvaluateOnNewDocument', { source: await own('steps.js'), worldName: STEP_WORLD });
    } catch (e) {
      await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
      throw e;
    }
  }

  get stopped() { return this.stoppedAt !== undefined; }

  get panelState(): PanelState {
    const errors = this.journal.console.reduce((n, e) => n + (e.kind === 'warn' ? 0 : e.count), 0);
    return { startedAt: this.startedAt, stoppedAt: this.stoppedAt, limited: this.limited, errors, position: this.position };
  }

  /** Снимок через отладчик не требует разрешения на сайт, на который перешёл пользователь. */
  async screenshot(options: Params = { format: 'png' }): Promise<string> {
    return (await this.send('Page.captureScreenshot', options)).data;
  }

  private coverWorld?: number;
  /** Закрывает поля на сайте, на который у расширения нет доступа, например на странице оплаты. */
  async cover(on: boolean): Promise<boolean> {
    if (on) {
      const { frameTree } = await this.send('Page.getFrameTree');
      const world = await this.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'zipbug-cover' });
      this.coverWorld = world.executionContextId;
      await this.send('Runtime.evaluate', { expression: await own('cover.js'), contextId: this.coverWorld });
    }
    const { result } = await this.send('Runtime.evaluate', {
      expression: `__zipbugCover.${on ? 'on' : 'off'}()`, contextId: this.coverWorld, awaitPromise: true, returnByValue: true,
    });
    return result?.value === true;
  }

  dispose() {
    this.disposed = true;
    clearInterval(this.keepAlive);
    clearTimeout(this.retry);
  }

  async stop() {
    if (!this.stopped) {
      await Promise.race([Promise.allSettled([...this.pending]), new Promise((r) => setTimeout(r, 3000))]);
      const attached = !this.limited;
      this.stoppedAt = Date.now();
      clearTimeout(this.retry);
      if (attached) await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
    }
    if (this.finished) return;
    this.finished = true;
    if (this.skippedRequests) this.notes.push(t('noteHarRequests', { n: this.skippedRequests }));
    if (this.skippedBodies) {
      this.notes.push(t('noteHarBodies', { n: this.skippedBodies }));
    }
  }

  handle(method: string, p: Params) {
    switch (method) {
      case 'Network.requestWillBeSent': return this.onRequest(p);
      case 'Network.requestWillBeSentExtraInfo': {
        const entry = this.byId.get(p.requestId);
        if (entry) entry.requestHeaders = toHeaders(p.headers);
        return;
      }
      case 'Network.responseReceived': return this.onResponse(p.requestId, p.response);
      case 'Network.responseReceivedExtraInfo': {
        const entry = this.byId.get(p.requestId);
        if (entry) entry.responseHeaders = toHeaders(p.headers);
        return;
      }
      case 'Network.dataReceived': {
        const entry = this.byId.get(p.requestId);
        if (entry) entry.size = (entry.size ?? 0) + p.dataLength;
        return;
      }
      case 'Network.loadingFinished': return this.onFinished(p);
      case 'Network.loadingFailed': {
        const entry = this.byId.get(p.requestId);
        if (!entry) return;
        entry.end = p.timestamp * 1000 + this.wallOffset;
        entry.error = p.blockedReason ? `${p.errorText} (${p.blockedReason})` : p.errorText;
        if (this.matters(entry) && !isAborted(entry.error)) this.onError();
        return;
      }
      case 'Runtime.bindingCalled':
        if (p.name === STEP_BINDING) try { this.addStep(JSON.parse(p.payload)); } catch { /* не наш формат */ }
        return;
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails;
        return this.log('exception', d.exception?.description ?? d.text, p.timestamp,
          d.url ? `${d.url}:${d.lineNumber + 1}:${d.columnNumber + 1}` : undefined);
      }
      case 'Runtime.consoleAPICalled': {
        if (p.type !== 'error' && p.type !== 'warning') return;
        const text = p.args.map((a: Params) => a.value !== undefined
          ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value))
          : a.description ?? a.type).join(' ');
        const stack = p.stackTrace?.callFrames
          .filter((f: Params) => !f.url.startsWith(chrome.runtime.getURL('')))
          .map((f: Params) => `    at ${f.functionName || '<anonymous>'} (${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1})`)
          .join('\n');
        return this.log(p.type === 'error' ? 'error' : 'warn', text, p.timestamp, undefined, stack);
      }
      case 'Log.entryAdded':
        if (p.entry.level === 'error') this.log('browser', p.entry.text, p.entry.timestamp, p.entry.url);
    }
  }

  private log(kind: ConsoleEntry['kind'], message: string, time: number, source?: string, stack?: string) {
    // При подключении Chrome повторяет старые сообщения страницы: они относятся к прошлой загрузке.
    if (time < this.ignoreBefore) return;
    this.lastLogTime = Math.max(this.lastLogTime, time);
    addConsole(this.journal, { kind, message: clip(message), time, source, stack: stack && clip(stack), count: 1 });
    if (kind === 'error' || kind === 'exception') this.onError();
  }

  /** Пропавшая картинка или счётчик статистики снимка не стоят. */
  private matters(entry: NetEntry) { return /^(?:xhr|fetch|document)$/.test(entry.type); }

  private onRequest(p: Params) {
    this.wallOffset = (p.wallTime - p.timestamp) * 1000;
    const start = p.wallTime * 1000;
    const previous = this.byId.get(p.requestId);
    if (previous && p.redirectResponse) {
      this.onResponse(p.requestId, p.redirectResponse);
      previous.end = start;
      previous.redirectUrl = p.request.url;
    }
    if (p.request.url.startsWith('data:')) return;
    if (this.entries.length >= LIMITS.recordedRequests) {
      this.byId.delete(p.requestId);
      this.skippedRequests++;
      return;
    }
    const postData: string | undefined = this.bodyBytes < LIMITS.bodiesTotal ? p.request.postData : undefined;
    this.bodyBytes += Math.min(postData?.length ?? 0, LIMITS.body);
    const entry: NetEntry = {
      id: p.requestId, url: p.request.url + (p.request.urlFragment ?? ''), method: p.request.method,
      type: String(p.type ?? 'other').toLowerCase(), start, status: 0,
      requestHeaders: toHeaders(p.request.headers), responseHeaders: [],
      postData: postData === undefined ? undefined : clip(postData, LIMITS.body),
    };
    this.byId.set(p.requestId, entry);
    this.entries.push(entry);
  }

  private onResponse(id: string, r: Params) {
    const entry = this.byId.get(id);
    if (!entry) return;
    entry.status = r.status;
    entry.statusText = r.statusText;
    entry.protocol = r.protocol;
    entry.mimeType = r.mimeType;
    entry.ip = r.remoteIPAddress;
    if (!entry.responseHeaders.length) entry.responseHeaders = toHeaders(r.headers);
    if (r.fromDiskCache || r.fromServiceWorker) entry.comment = t('harCached');
    if (r.status >= 400 && this.matters(entry)) this.onError();
  }

  private onFinished(p: Params) {
    const entry = this.byId.get(p.requestId);
    if (!entry) return;
    entry.end = p.timestamp * 1000 + this.wallOffset;
    // В отчёт такое содержимое не войдёт: не тратим на него место.
    if (!this.keepAssets && isAsset(entry)) return;
    const max = entry.type === 'document' ? LIMITS.page : LIMITS.body;
    if (p.encodedDataLength > max || this.bodyBytes >= LIMITS.bodiesTotal) { this.skippedBodies++; return; }
    const job = this.send('Network.getResponseBody', { requestId: p.requestId }).then((r) => {
      let body: string = r.body;
      let base64: boolean = r.base64Encoded;
      // Текст в base64 раскодируем: иначе маскирование его не увидит.
      if (base64 && isText(entry.mimeType ?? '')) {
        body = new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0)));
        base64 = false;
      }
      if (body.length > max || this.bodyBytes + body.length > LIMITS.bodiesTotal) { this.skippedBodies++; return; }
      this.bodyBytes += body.length;
      entry.body = body;
      entry.bodyBase64 = base64;
      entry.size = base64 ? Math.floor(body.length * 0.75) : new TextEncoder().encode(body).length;
    }).catch(() => { this.skippedBodies++; });
    this.pending.add(job);
    void job.finally(() => this.pending.delete(job));
  }
}
