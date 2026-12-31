import type { ViewerData, ViewerError, ViewerRequest } from './core/html';
import type { StepEntry } from './core/types';

// Выполняется внутри report.html у получателя отчёта. Все данные пришли с чужой страницы,
// поэтому попадают в документ только как текст: innerHTML и ссылок здесь быть не должно.
const data = JSON.parse(document.getElementById('data')!.textContent!) as ViewerData;
const { labels: l } = data;

type Row = {
  time: number; bad: boolean; warn: boolean; kind: string; text: string;
  request?: ViewerRequest; error?: ViewerError; step?: StepEntry;
};

function make<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
/** Время того, кто создал отчёт, а не того, кто его читает. */
function clock(time: number, exact = false): string {
  const d = new Date(time - data.offset * 60_000);
  const base = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return exact ? `${base}.${pad(d.getUTCMilliseconds(), 3)}` : base;
}
function day(time: number): string {
  const d = new Date(time - data.offset * 60_000);
  const zone = Math.abs(data.offset);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}, ${clock(time)} `
    + `(UTC${data.offset > 0 ? '−' : '+'}${pad(Math.floor(zone / 60))}:${pad(zone % 60)})`;
}

/** Без параметров: они есть в подробностях, а в списке из-за них не виден статус. Не через URL: он кодирует «[скрыто]». */
function shortUrl(url: string): string {
  const [, host, path] = /^\w+:\/\/([^/?#]*)([^?#]*)/.exec(url) ?? [];
  if (host === undefined) return url;
  return (host === ownHost ? '' : host) + (path || '/');
}
const ownHost = /^\w+:\/\/([^/?#]*)/.exec(data.address)?.[1] ?? data.host;

/** Chrome дублирует упавший запрос сообщением в консоли. Сам запрос рядом, поэтому в «Важное» оно не нужно. */
const repeatsRequest = (e: ViewerError) => data.requests.length > 0 && e.kind === 'browser' && e.message.startsWith('Failed to load resource');

const requestName = (r: ViewerRequest) => `${r.method === 'UNKNOWN' ? '' : `${r.method} `}${shortUrl(r.url)}`;
const quote = (text?: string) => (text ? l.quoted.replace('{x}', () => text) : '');
const words = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' ');
/** Приложения с адресами вида /#/cart: без этой части все страницы выглядят одинаково. */
const pagePath = (url: string) => shortUrl(url) + (/#!?\/[^?]*/.exec(url)?.[0] ?? '');
const stepTarget = (s: StepEntry) => words(s.target && l[`target_${s.target}`], quote(s.name));
const stepPlace = (s: StepEntry) => (s.target === 'form' && !s.place ? ''
  : words(s.area ? l[`area_${s.area}`] : s.place && l.section, quote(s.place)));
function stepText(s: StepEntry): string {
  if (s.kind === 'navigate') return [quote(s.name), pagePath(s.page)].filter(Boolean).join(' · ');
  // Без названия и места остаётся только селектор: по нему элемент найдёт хотя бы разработчик.
  return [stepTarget(s), stepPlace(s), s.name || s.place ? '' : s.selector].filter(Boolean).join(' · ');
}

const rows: Row[] = [
  ...data.steps.map((step): Row => ({ time: step.time, bad: false, warn: false, kind: l[step.kind], text: stepText(step), step })),
  ...data.requests.map((request): Row => ({
    time: request.start, bad: request.failed, warn: false, kind: l.request, request,
    text: `${requestName(request)} → ${request.status || request.error || '?'}`,
  })),
  ...data.errors.map((error): Row => ({
    time: error.time, bad: error.kind !== 'warn', warn: error.kind === 'warn', kind: error.kind === 'warn' ? l.warning : l.error, error,
    text: error.message.split('\n')[0] + (error.count > 1 ? ` ×${error.count}` : ''),
  })),
].sort((a, b) => a.time - b.time);

// ---------- Подробности ----------

const detail = make('div', '', 'detail');
detail.tabIndex = -1;

function table(pairs: [string, string | undefined][]): HTMLElement {
  const dl = make('dl');
  for (const [name, value] of pairs) if (value) dl.append(make('dt', name), make('dd', value));
  return dl;
}

function pretty(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}

function section(title: string, content: string | undefined, missing: string) {
  detail.append(make('h3', title), content === undefined ? make('p', missing, 'note')
    : content === '' ? make('p', l.empty, 'note') : make('pre', pretty(content)));
}

function fold(title: string, headers: { name: string; value: string }[]) {
  if (!headers.length) return;
  const el = make('details');
  el.append(make('summary', `${title} (${headers.length})`), table(headers.map((h) => [h.name, h.value || ' '])));
  detail.append(el);
}

/** Снимок делается чуть позже ошибки, поэтому берём ближайший после неё. */
function shotAt(time: number) {
  let best: { src: string; time: number } | undefined;
  for (const { times, src } of data.shots) {
    for (const at of times) if (at >= time - 50 && at <= time + 2500 && !(best && best.time <= at)) best = { src, time: at };
  }
  return best;
}
const failedAt = (row: Row) => row.request?.end ?? row.time;

function picture(src: string, alt: string): HTMLElement {
  const button = make('button', '', 'shot');
  const img = make('img');
  img.src = src;
  img.alt = alt;
  button.title = l.zoom;
  button.append(img);
  button.addEventListener('click', () => button.classList.toggle('big'));
  return button;
}

function showShot(time: number) {
  const shot = shotAt(time);
  if (shot) detail.append(make('h3', `${l.shotError}, ${clock(shot.time)}`), picture(shot.src, l.shotError));
}

function showScreenshots() {
  for (const { times, src } of data.shots) {
    const row = failures.findLast((r) => shotAt(failedAt(r))?.src === src);
    detail.append(make('h3', [clock(times[0]), row?.text ?? l.shotError].join(' · ')), picture(src, l.shotError));
  }
  if (!data.screenshot) return;
  if (data.shots.length) detail.append(make('h3', `${clock(data.time)} · ${l.shotEnd}`));
  const img = make('img');
  img.src = data.screenshot;
  img.alt = l.screenshot;
  detail.append(img);
}

function showRequest(r: ViewerRequest) {
  detail.append(make('h2', requestName(r)), table([
    [l.url, r.url],
    [l.status, [r.status || '', r.statusText, r.error].filter(Boolean).join(' ') || l.unknown],
    [l.started, clock(r.start, true)],
    [l.duration, r.end === undefined ? undefined : `${Math.round(r.end - r.start)} ms`],
    [l.type, r.type],
    [l.size, r.size ? `${(r.size / 1024).toFixed(r.size < 10_240 ? 1 : 0)} KB` : undefined],
    [l.note, r.comment],
  ]));
  if (r.postData !== undefined || !/^(GET|HEAD|OPTIONS)$/.test(r.method)) section(l.sent, r.postData, data.full || r.failed ? l.sentMissing : l.lightMissing);
  section(l.received, r.binary ? undefined : r.body, r.omitted ? l.omitted : r.binary ? l.binary : data.full || r.failed ? l.receivedMissing : l.lightMissing);
  if (r.shortened) detail.append(make('p', l.shortened, 'note'));
  if (r.failed) showShot(r.end ?? r.start);
  fold(l.requestHeaders, r.requestHeaders);
  fold(l.responseHeaders, r.responseHeaders);
}

function showError(e: ViewerError) {
  detail.append(make('h2', l[`kind_${e.kind}`] ?? e.kind), make('pre', e.message));
  if (e.stack && !e.message.includes(e.stack)) detail.append(make('h3', l.stack), make('pre', e.stack));
  if (e.kind !== 'warn') showShot(e.time);
  const info = table([
    [l.started, clock(e.time, true)], [l.repeated, e.count > 1 ? String(e.count) : undefined], [l.source, e.source], [l.page, e.page],
  ]);
  detail.append(make('h3', l.details), info);
}

function showStep(s: StepEntry) {
  detail.append(make('h2', `${l[s.kind]}: ${s.kind === 'navigate' ? quote(s.name) || pagePath(s.page) : stepTarget(s) || s.selector}`), table([
    [l.started, clock(s.time, true)], [l.place, stepPlace(s)], [l.page, s.page], [l.selector, s.selector],
  ]));
  if (s.kind === 'input' || s.kind === 'choose') detail.append(make('p', l.noValue, 'note'));
}

function showAbout() {
  if (data.environment.length) detail.append(make('h2', l.environment), table(data.environment));
  if (data.notes.length) {
    const list = make('ul');
    list.append(...data.notes.map((n) => make('li', n)));
    detail.append(make('h3', l.missing), list);
  }
  detail.append(make('h3', l.privacy), make('p', data.privacy, 'note'));
  if (data.files.length) detail.append(make('h3', l.files), table(data.files));
}

// ---------- Список и фильтры ----------

const list = make('div', '', 'list');
const filters = make('div', '', 'filters');
filters.setAttribute('role', 'group');
filters.setAttribute('aria-label', l.filters);

const failures = rows.filter((r) => r.bad && !(r.error && repeatsRequest(r.error)));
/** Стили, шрифты и прочие успешные запросы, которые при поиске ошибки чаще всего только мешают. */
const extra = new Set(rows.filter((r) => r.request && !r.request.api && !r.request.failed));
const apiOnly = make('input');
apiOnly.type = 'checkbox';
apiOnly.checked = true;
const search = make('input', '', 'search');
search.type = 'search';
search.placeholder = l.search;
search.setAttribute('aria-label', l.search);
search.spellcheck = false;
/** Адрес целиком: в списке свой домен и параметры не показаны, но искать по ним нужно. */
const haystack = new Map(rows.map((row) => [row, [
  row.kind, row.text, row.request?.url, row.request?.method, row.request?.status, row.request?.type,
  row.error?.message, row.error?.source, row.error?.page, row.step?.page,
].filter(Boolean).join('\n').toLowerCase()]));
/** Слова через пробел должны найтись все: «post partners». */
function matching(all: Row[]): Row[] {
  const terms = search.value.toLowerCase().split(/\s+/).filter(Boolean);
  return terms.length ? all.filter((row) => terms.every((term) => haystack.get(row)!.includes(term))) : all;
}
const visible = (all: Row[]) => matching(apiOnly.checked ? all.filter((r) => !extra.has(r)) : all);
const only = make('label', '', 'only');
const hiddenCount = make('span');
only.append(apiOnly, l.apiOnly, hiddenCount);
only.hidden = !extra.size;
const tools = make('div', '', 'tools');
tools.hidden = !rows.length;
tools.append(search, only);

const views: { id: string; label: string; rows?: Row[]; show?: () => void }[] = [
  { id: 'important', label: l.important, rows: rows.filter((r) => r.step || failures.includes(r)) },
  { id: 'all', label: l.all, rows },
  { id: 'steps', label: l.steps, rows: rows.filter((r) => r.step) },
  { id: 'requests', label: l.requests, rows: rows.filter((r) => r.request) },
  { id: 'console', label: l.console, rows: rows.filter((r) => r.error) },
  ...(data.screenshot || data.shots.length ? [{ id: 'screenshot', label: l.screenshot, show: showScreenshots }] : []),
  { id: 'about', label: l.about, show: showAbout },
].filter((v) => !('rows' in v) || v.rows!.length);

let selected: Row | undefined = failures.at(-1) ?? rows.at(-1);
const buttons = new Map<Row, HTMLButtonElement>();

function select(row: Row | undefined) {
  if (selected) buttons.get(selected)?.setAttribute('aria-current', 'false');
  selected = row;
  detail.replaceChildren();
  detail.scrollTop = 0;
  if (!row) return;
  buttons.get(row)?.setAttribute('aria-current', 'true');
  if (row.step) showStep(row.step);
  else if (row.request) showRequest(row.request);
  else showError(row.error!);
}

let current = '';
function open(id: string) {
  current = id;
  const view = views.find((v) => v.id === id)!;
  for (const b of filters.children) b.setAttribute('aria-pressed', String((b as HTMLElement).dataset.view === id));
  document.body.classList.toggle('wide', !view.rows);
  if (!view.rows) {
    detail.replaceChildren();
    view.show!();
    return;
  }
  const shown = visible(view.rows);
  buttons.clear();
  list.replaceChildren(...shown.map((row) => {
    const button = make('button', '', `row${row.bad ? ' bad' : row.warn ? ' warn' : ''}`);
    button.append(make('time', clock(row.time)), make('span', row.kind, 'kind'), make('span', row.text, 'text'));
    button.addEventListener('click', () => {
      select(row);
      if (matchMedia('(max-width: 820px)').matches) detail.scrollIntoView({ block: 'nearest' });
    });
    buttons.set(row, button);
    return button;
  }));
  if (!shown.length) {
    const hidden = matching(view.rows).length;
    list.replaceChildren(make('p', hidden ? l.foundHidden.replace('{n}', String(hidden)) : l.notFound, 'note'));
  }
  select(selected && buttons.has(selected) ? selected : shown.findLast((r) => r.bad) ?? shown.at(-1));
  if (selected) buttons.get(selected)?.scrollIntoView({ block: 'nearest' });
}

list.addEventListener('keydown', (event) => {
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  const all = [...list.children] as HTMLButtonElement[];
  const next = all[all.indexOf(document.activeElement as HTMLButtonElement) + step];
  if (!next) return;
  event.preventDefault();
  next.focus();
  next.click();
});

for (const view of views) {
  const button = make('button');
  button.dataset.view = view.id;
  button.addEventListener('click', () => open(view.id));
  filters.append(button);
}

function count() {
  for (const [i, view] of views.entries()) {
    filters.children[i].textContent = view.rows ? `${view.label} (${visible(view.rows).length})` : view.label;
  }
  hiddenCount.textContent = apiOnly.checked ? l.apiHidden.replace('{n}', String(extra.size)) : '';
}
const refresh = () => { count(); open(current); };
apiOnly.addEventListener('change', refresh);
search.addEventListener('input', refresh);
count();

// ---------- Страница ----------

const [first, ...rest] = data.description.trim().split('\n');
const brand = make('header', '', 'brand');
const logo = make('img', '', 'logo');
logo.src = data.logo;
logo.alt = '';
brand.append(logo, make('span', 'ZipBug'));
const split = make('main', '', 'split');
split.append(list, detail);
document.body.append(brand, make('h1', first || data.title));
if (rest.join('').trim()) document.body.append(make('p', rest.join('\n').trim(), 'more'));
document.body.append(make('p', [data.address, day(data.time), ...data.summary].filter(Boolean).join(' · '), 'meta'));
if (!rows.length) document.body.append(make('p', l.nothing, 'note'));
document.body.append(filters, tools, split);
open(views[0].id);
