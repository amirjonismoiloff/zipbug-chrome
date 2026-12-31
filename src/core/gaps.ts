import { isAborted } from './har';
import { t } from './i18n';
import { clip, LIMITS } from './journal';
import type { ConsoleEntry, NetEntry } from './types';

/** Промежуток, когда отладчик был отключён. Без `to` он длится до конца записи. */
export interface Gap { from: number; to?: number }

const inside = (time: number, gaps: Gap[]) => gaps.some((g) => time >= g.from && time <= (g.to ?? Infinity));
const address = (url: string) => url.split('#')[0];

/** Время у отладчика и webRequest расходится на миллисекунды, а Performance API не знает метод. */
function sameRequest(a: NetEntry, b: NetEntry): boolean {
  return Math.abs(a.start - b.start) < 100 && address(a.url) === address(b.url)
    && (a.method === b.method || a.method === 'UNKNOWN' || b.method === 'UNKNOWN');
}

export function fillNetworkGaps(recorded: NetEntry[], light: NetEntry[], gaps: Gap[]): NetEntry[] {
  if (!gaps.length) return recorded;
  const completed = recorded.map((entry) => {
    if (entry.end !== undefined) return entry;
    const found = light.find((l) => l.end !== undefined && sameRequest(l, entry));
    if (!found) return entry;
    const { status, statusText, protocol, end, error, responseHeaders } = found;
    return { ...entry, status, statusText, protocol, end, error, responseHeaders, comment: t('harGap') };
  });
  const missed = light.filter((l) => inside(l.start, gaps) && !recorded.some((r) => sameRequest(r, l)));
  return [...completed, ...missed.map((e) => ({ ...e, comment: [e.comment, t('harGap')].filter(Boolean).join(' ') }))];
}

/** После переподключения Chrome повторяет часть сообщений, поэтому они могут быть в обоих журналах. */
export function fillConsoleGaps(recorded: ConsoleEntry[], light: ConsoleEntry[], gaps: Gap[]): ConsoleEntry[] {
  const missed = light.filter((l) => inside(l.time, gaps) && !recorded.some((r) => Math.abs(r.time - l.time) <= 5));
  return missed.length ? [...recorded, ...missed].sort((a, b) => a.time - b.time) : recorded;
}

/** Запрос, который увидел скрипт на странице. Страница может подделать событие, поэтому проверяем каждое поле. */
export function parsePageRequest(raw: unknown, maxBody = LIMITS.body): NetEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 8e15 ? v : undefined);
  const text = (v: unknown, max?: number) => (typeof v === 'string' ? clip(v, max) : undefined);
  const start = time(r.start);
  if (typeof r.url !== 'string' || !/^https?:/.test(r.url) || typeof r.method !== 'string' || start === undefined) return null;
  const pairs = Array.isArray(r.responseHeaders) ? r.responseHeaders.slice(0, 200) : [];
  return {
    id: `page-${start}`, url: clip(r.url), method: r.method.slice(0, 20).toUpperCase(), type: 'fetch', start, end: time(r.end),
    status: time(r.status) ?? 0, statusText: text(r.statusText), error: text(r.error), mimeType: text(r.mimeType),
    requestHeaders: [],
    responseHeaders: pairs
      .filter((p): p is [string, string] => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string')
      .map(([name, value]) => ({ name, value: clip(value) })),
    // Запас на пометку об обрезке, которую ставит сама страница.
    postData: text(r.postData, maxBody + 100), body: text(r.body, maxBody + 100), size: time(r.size),
  };
}

/**
 * Дополняет запросы телами со страницы. Каждый запрос страницы подходит только к одной записи, ближайшей по времени.
 * Запрос без пары добавляется, если лог в это время был неполным.
 */
export function addPageRequests(entries: NetEntry[], page: NetEntry[], gaps: Gap[], comment = t('harGap')): NetEntry[] {
  if (!page.length) return entries;
  const out = [...entries];
  const used = new Set<number>();
  for (const p of [...page].sort((a, b) => a.start - b.start)) {
    let best = -1;
    for (const [i, e] of out.entries()) {
      if (used.has(i) || address(e.url) !== address(p.url) || (e.method !== p.method && e.method !== 'UNKNOWN')) continue;
      const distance = Math.abs(e.start - p.start);
      if (distance < 1000 && (best < 0 || distance < Math.abs(out[best].start - p.start))) best = i;
    }
    if (best < 0) {
      if (!inside(p.start, gaps)) continue;
      out.push({ ...p, comment });
      used.add(out.length - 1);
      continue;
    }
    used.add(best);
    const e = out[best];
    out[best] = {
      ...e, method: p.method, status: e.status || p.status, statusText: e.statusText || p.statusText,
      end: e.end ?? p.end, // Браузер и таймаут, и отмену называет ERR_ABORTED: страница знает точнее.
      error: e.error && !isAborted(e.error) ? e.error : p.error ?? e.error, mimeType: e.mimeType ?? p.mimeType,
      responseHeaders: e.responseHeaders.length ? e.responseHeaders : p.responseHeaders,
      postData: e.postData ?? p.postData,
      ...(e.body === undefined ? { body: p.body, size: p.size ?? e.size } : {}),
    };
  }
  return out.sort((a, b) => a.start - b.start);
}
