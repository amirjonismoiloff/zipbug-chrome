import { maskHost } from './hosts';
import { isApi, isFailed } from './har';
import { getLanguage, t, type TextKey } from './i18n';
import { maskDeep, maskText } from './mask';
import type { ReportInput } from './report';
import { STEP_AREAS, STEP_TARGETS, type ConsoleEntry, type Header, type NetEntry, type StepEntry } from './types';

export interface ViewerRequest {
  url: string; method: string; type: string; start: number; end?: number; status: number; statusText?: string; error?: string;
  comment?: string; postData?: string; body?: string; requestHeaders: Header[]; responseHeaders: Header[];
  failed: boolean;
  api: boolean;
  /** Ответ не текстовый: он есть только в network.har. */
  binary: boolean;
  /** Тело обрезано или не поместилось: целиком оно в network.har. */
  shortened: boolean;
  /** Содержимое файла сайта не сохраняли. */
  omitted: boolean;
  size?: number;
}
export type ViewerError = ConsoleEntry;

export interface ViewerData {
  labels: Record<string, string>;
  title: string;
  description: string;
  address: string;
  host: string;
  time: number;
  /** Date.getTimezoneOffset() создателя отчёта. */
  offset: number;
  summary: string[];
  environment: [string, string][];
  requests: ViewerRequest[];
  errors: ViewerError[];
  steps: StepEntry[];
  logo: string;
  full: boolean;
  notes: string[];
  privacy: string;
  files: [string, string][];
  screenshot?: string;
  shots: { times: number[]; src: string }[];
}

/** Скрипт и стили просмотра: собираются отдельно и лежат в расширении. */
export interface Viewer { script: string; style: string; logo: Uint8Array }

export const VIEW_LIMITS = { body: 64_000, total: 5_000_000 };
/** Запас: секрет на границе обрезки должен попасть в маскирование целиком. */
const MARGIN = 2_000;

const LABELS = [
  'navigate', 'click', 'input', 'choose', 'submit', 'element', 'place', 'section', 'selector', 'noValue', 'steps', 'quoted', 'request', 'warning', 'error', 'url', 'status', 'started', 'duration', 'type', 'note', 'sent', 'sentMissing', 'received',
  'receivedMissing', 'lightMissing', 'binary', 'empty', 'shortened', 'requestHeaders', 'responseHeaders', 'unknown', 'stack',
  'details', 'repeated', 'source', 'page', 'environment', 'missing', 'privacy', 'files', 'filters', 'important', 'all',
  'requests', 'console', 'screenshot', 'shotError', 'shotEnd', 'zoom', 'about', 'nothing', 'apiOnly', 'apiHidden', 'search', 'notFound', 'foundHidden', 'size', 'omitted',
] as const;

function labels(): Record<string, string> {
  const kinds = ['error', 'warn', 'exception', 'rejection', 'resource', 'csp', 'browser'] as const;
  return Object.fromEntries([
    ...LABELS.map((k) => [k, t(`view_${k}`)]),
    ...kinds.map((k) => [`kind_${k}`, t(`kind_${k}`)]),
    ...STEP_TARGETS.map((k) => [`target_${k}`, t(`target_${k}`)]),
    ...STEP_AREAS.map((k) => [`area_${k}`, t(`area_${k}`)]),
  ]);
}

function image(bytes: Uint8Array, type = 'png'): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/${type};base64,${btoa(binary)}`;
}

/** Тела ограничены: место получают сначала упавшие запросы, потом самые новые. */
function prepareRequests(entries: NetEntry[], mask: boolean): ViewerRequest[] {
  let left = VIEW_LIMITS.total;
  const prepare = (e: NetEntry): ViewerRequest => {
    let shortened = false;
    const fit = (body: string | undefined) => {
      if (body === undefined) return undefined;
      const max = Math.min(VIEW_LIMITS.body, left);
      const part = body.slice(0, max + MARGIN);
      const text = mask ? maskText(part) : part;
      if (body.length > max) shortened = true;
      const out = body.length > max ? text.slice(0, max) : text;
      left = Math.max(0, left - out.length);
      return out || (body ? undefined : '');
    };
    const { url, method, type, start, end, status, statusText, error, comment, size, requestHeaders, responseHeaders } = e;
    const visible = { url, method, type, start, end, status, statusText, error, comment, size, requestHeaders, responseHeaders };
    const binary = Boolean(e.bodyBase64);
    return {
      ...(mask ? maskDeep(visible) : visible),
      failed: isFailed(e), api: isApi(e), omitted: Boolean(e.omitted), binary, postData: fit(e.postData), body: binary ? undefined : fit(e.body), shortened,
    };
  };
  return [...entries]
    .sort((a, b) => Number(isFailed(b)) - Number(isFailed(a)) || b.start - a.start)
    .map(prepare)
    .sort((a, b) => a.start - b.start);
}

function browserName(agent: string): string {
  const [, name, version] = /(Edg|OPR|YaBrowser|Chrome)\/(\d+)/.exec(agent.replace(/Chrome\/\S+(?=.*(?:Edg|OPR|YaBrowser)\/)/, '')) ?? [];
  return name ? `${{ Edg: 'Edge', OPR: 'Opera', YaBrowser: 'Yandex' }[name] ?? name} ${version}` : '';
}

export function buildHtml(input: ReportInput, files: string[], viewer: Viewer): string {
  const { settings: s, page } = input;
  const deep = <T>(v: T): T => (s.mask ? maskDeep(v) : v);
  const text = (v: string) => (s.mask ? maskText(v) : v);
  const env = s.environment ? page?.environment ?? {} : {};
  const get = (key: TextKey) => (env[t(key)] === undefined ? '' : String(env[t(key)]));

  const data: ViewerData = {
    labels: labels(),
    title: text(get('envTitle')) || t('reportTitle'),
    description: text(input.description),
    address: text(get('envUrl')),
    host: s.mask ? maskHost(input.host) : input.host,
    time: input.time.getTime(),
    offset: input.time.getTimezoneOffset(),
    summary: [browserName(get('envBrowser')), get('envOs'), get('envWindow')].filter(Boolean),
    environment: Object.entries(deep(env)).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]),
    requests: s.network || s.fullHar ? prepareRequests(input.network, s.mask) : [],
    errors: s.console ? deep(input.console) : [],
    steps: s.steps ? deep(input.steps) : [],
    full: input.fullNetwork,
    logo: image(viewer.logo),
    notes: [...input.notes, ...(page?.notes ?? [])].map(text),
    privacy: s.mask ? t('privacyMaskedReport') : t('privacyRawReport'),
    files: [...new Set(files.map((name) => name.replace(/^(screenshot-error-)\d+/, '$1*')))].map((name) => [name, t(`file_${name}` as TextKey)]),
    shots: s.screenshot ? input.shots.map(({ times, data }) => ({ times, src: `data:image/jpeg;base64,${data}` })) : [],
    ...(s.screenshot && input.screenshot ? { screenshot: input.preview ? image(input.preview, 'webp') : image(input.screenshot) } : {}),
  };

  // Данные чужой страницы не должны закрыть тег script, а CSP запрещает сеть и любой чужой код.
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const nonce = crypto.randomUUID();
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'`;
  return `<!DOCTYPE html>
<html lang="${getLanguage()}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${t('reportTitle')}</title>
<link rel="icon" href="${data.logo}">
<style nonce="${nonce}">${viewer.style}</style>
</head>
<body>
<script type="application/json" id="data">${json}</script>
<script nonce="${nonce}">${viewer.script.replace(/<\/script/gi, '<\\/script')}</script>
</body>
</html>
`;
}
