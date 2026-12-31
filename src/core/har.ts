import { t } from './i18n';
import type { NetEntry, ResourceInfo } from './types';

function queryOf(url: string) {
  try {
    return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function headerOf(entry: NetEntry, name: string): string {
  return entry.responseHeaders.find((h) => h.name.toLowerCase() === name)?.value ?? '';
}

export function buildHar(entries: NetEntry[], full: boolean, version: string) {
  return {
    log: {
      version: '1.2',
      creator: { name: 'ZipBug', version },
      comment: full
        ? t('harFull')
        : t('harLight'),
      pages: [],
      entries: [...entries].sort((a, b) => a.start - b.start).map(toHarEntry),
    },
  };
}

function toHarEntry(e: NetEntry) {
  const time = Math.max(0, (e.end ?? e.start) - e.start);
  const comment = [e.comment, e.omitted ? t('harOmitted') : '', e.end === undefined ? t('harPending') : '']
    .filter(Boolean).join(' ');
  const requestType = e.requestHeaders.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  return {
    startedDateTime: new Date(e.start).toISOString(),
    time,
    request: {
      method: e.method,
      url: e.url,
      httpVersion: e.protocol ?? '',
      cookies: [],
      headers: e.requestHeaders,
      queryString: queryOf(e.url),
      ...(e.postData === undefined ? {} : { postData: { mimeType: requestType, text: e.postData } }),
      headersSize: -1,
      bodySize: e.postData?.length ?? -1,
    },
    response: {
      status: e.status,
      statusText: e.statusText ?? '',
      httpVersion: e.protocol ?? '',
      cookies: [],
      headers: e.responseHeaders,
      content: {
        size: e.size ?? 0,
        mimeType: e.mimeType ?? (headerOf(e, 'content-type') || 'x-unknown'),
        ...(e.body === undefined ? {} : { text: e.body }),
        ...(e.body !== undefined && e.bodyBase64 ? { encoding: 'base64' } : {}),
      },
      redirectURL: e.redirectUrl ?? '',
      headersSize: -1,
      bodySize: -1,
      ...(e.error ? { _error: e.error } : {}),
    },
    cache: {},
    timings: { send: 0, wait: time, receive: 0 },
    ...(e.ip ? { serverIPAddress: e.ip } : {}),
    _resourceType: e.type,
    ...(comment ? { comment } : {}),
  };
}

/**
 * webRequest не видит запросы к доменам, на которые нет разрешения.
 * Дополняем лог данными Performance API: там есть адрес и время, но нет метода и заголовков.
 * Сколько раз адрес уже есть в логе, столько записей пропускаем: упавший POST не должен скрыть GET на тот же адрес.
 */
export function mergeResources(entries: NetEntry[], resources: ResourceInfo[]): NetEntry[] {
  const known = new Map<string, number[]>();
  for (const e of entries) known.set(e.url, [...(known.get(e.url) ?? []), e.start]);
  const extra = resources
    .filter((r) => {
      if (!/^https?:/.test(r.url)) return false;
      const starts = known.get(r.url);
      if (!starts?.length) return true;
      const nearest = starts.reduce((best, s, i) => (Math.abs(s - r.start) < Math.abs(starts[best] - r.start) ? i : best), 0);
      starts.splice(nearest, 1);
      return false;
    })
    .map((r, i): NetEntry => ({
      id: `perf-${i}`, url: r.url, method: 'UNKNOWN', type: r.type,
      start: r.start, end: r.start + r.duration, status: r.status, size: r.size,
      requestHeaders: [], responseHeaders: [],
      comment: t('harPerformance'),
    }));
  return [...entries, ...extra];
}

/** Отменила сама страница, например подсказки поиска. Таймаут сюда не входит: его причину сообщает скрипт на странице. */
export function isAborted(error: string | undefined): boolean {
  return /ERR_ABORTED|^AbortError|^abort$/.test(error ?? '');
}

const PAGE = /^(?:document|main_frame|sub_frame)$/;
/** Файлы оформления и кода страница иногда загружает через fetch: это не API. */
const ASSET = /^(?:font\/|image\/svg|text\/css)|javascript|font-woff/i;

/** Запрос к API: fetch, XHR, EventSource, WebSocket или отправка обычной формы. Типы называют по-разному отладчик, webRequest и Performance API. */
export function isApi(e: NetEntry): boolean {
  if (PAGE.test(e.type)) return !/^(?:GET|HEAD|UNKNOWN)$/.test(e.method);
  if (!/^(?:xhr|xmlhttprequest|fetch|eventsource|websocket)$/.test(e.type)) return false;
  return !/^(?:GET|UNKNOWN)$/.test(e.method) || !ASSET.test(e.mimeType ?? headerOf(e, 'content-type'));
}

/** Успешно загруженный файл сайта: скрипт, стиль, шрифт, картинка. Его можно открыть по адресу, а места он занимает больше всего. */
export function isAsset(e: NetEntry): boolean {
  return !isApi(e) && !isFailed(e) && !PAGE.test(e.type);
}

export function isFailed(e: NetEntry): boolean {
  return e.status >= 400 || (Boolean(e.error) && !isAborted(e.error));
}
