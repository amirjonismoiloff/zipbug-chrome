const HIDDEN = '***';

// Внутренние адреса компании. localhost и 127.0.0.1 не трогаем: они ничего не раскрывают.
const INNER_END = /\.(?:internal|local|localdomain|lan|corp|intranet|intra|private|home|svc|consul|home\.arpa)$/i;
const INNER_PART = /^(?:.*\.)?(?:internal|intranet|corp|intra|lan)\.((?:[\w-]+\.)*[\w-]+\.[a-z]{2,})$/i;

/** Начало слова, в том числе после %2F в адресе и после \n внутри JSON. */
const START = String.raw`(?:(?<=%[0-9a-f]{2}|\\[nrt])|(?<![\w.%\\-]))`;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const PRIVATE_IP = new RegExp(
  `${START}(10|192\\.168|169\\.254|172\\.(?:1[6-9]|2\\d|3[01])|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7]))((?:\\.${OCTET}){2,3})(?![\\d.]*\\d)`, 'gi');
const PRIVATE_IP6 = /(?<![\w:.])\[?(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f])(?::[0-9a-f]{0,4}){2,7}(?:%[\w.]+)?(?:\]|(?![\w:]))/gi;
const DOTTED = new RegExp(`${START}([a-z0-9_][\\w-]*(?:\\.[\\w-]+)+)`, 'gi');
const SCHEME = String.raw`(?::|%3A)(?:\\*/|%2F){2}(?:\*{3}@)?`;
/** http://backend:8080: имя без точки работает только внутри сети. */
const SHORT = new RegExp(`(\\b(?:https?|wss?)${SCHEME})([a-z0-9_][\\w-]*)(?![\\w.*-])`, 'gi');
const AFTER_SCHEME = new RegExp(`${SCHEME}$`, 'i');

const isShortInner = (host: string) => /^[\w-]*[a-z][\w-]*$/i.test(host) && !/^localhost$/i.test(host);

function maskDotted(host: string): string {
  const end = INNER_END.exec(host)?.[0];
  if (end) return HIDDEN + end;
  const rest = INNER_PART.exec(host)?.[1];
  return rest ? `${HIDDEN}.${rest}` : host;
}

/** В коде бывает `state.internal`, поэтому имя должно и стоять там, где бывает адрес. */
function looksLikeHost(text: string, from: number, host: string): boolean {
  const before = text.slice(Math.max(0, from - 24), from);
  const after = text.slice(from + host.length, from + host.length + 8);
  return host.includes('-') || /^:\d{2,5}(?!\d)/.test(after) || AFTER_SCHEME.test(before) || before.endsWith('@')
    || (/["'`]$/.test(before) && /^\\*["'`]/.test(after)) || (from === 0 && !after)
    || /(?:ENOTFOUND|EAI_AGAIN|\bhost(?:name)?["']?)[\s:=]{1,3}$/i.test(before);
}

const maskIps = (text: string) => text
  .replace(PRIVATE_IP, (all, net: string, rest: string) => (`${net}${rest}`.split('.').length === 4 ? `${net}.${HIDDEN}` : all))
  .replace(PRIVATE_IP6, HIDDEN);

/** Скрывает внутренние имена серверов и частные IP. Повторный вызов ничего не меняет. */
export function maskHosts(text: string): string {
  return maskIps(text)
    .replace(SHORT, (all, scheme: string, host: string) => (isShortInner(host) ? scheme + HIDDEN : all))
    .replace(DOTTED, (host: string, _g, at: number, whole: string) => {
      const masked = maskDotted(host);
      return masked !== host && looksLikeHost(whole, at, host) ? masked : host;
    });
}

/** Значение, про которое точно известно, что это адрес сервера, возможно с портом. */
export function maskHost(value: string): string {
  const [, host, port] = /^([\w.-]+)(:\d+)?$/.exec(value) ?? [];
  if (!host) return maskHosts(value);
  return (isShortInner(host) ? HIDDEN : maskDotted(maskIps(host))) + (port ?? '');
}
