import { maskHost, maskHosts } from './hosts';

export const HIDDEN = '***';
const HOST_HEADER = /^(?::authority|host|x-forwarded-(?:host|server)|x-real-host|x-original-host)$/i;

/** Секреты скрываются целиком: даже несколько символов помогают их подобрать. */
const SECRET_NAME = new RegExp([
  'token', 'passw', 'pwd', 'secret', 'api[_-]?key', 'session', 'credential', 'private[_-]?key', 'csrf', 'xsrf',
  'authorization', 'cookie', 'signature', 'cvv', 'cvc',
  // Адрес и дата рождения: частичный показ либо бесполезен, либо выдаёт человека
  '^(?:home|postal|street|delivery|shipping|billing|user|customer|client|legal|actual|full)?[_-]?address(?:[_-]?(?:line)?[_-]?\\d)?$',
  '^street(?:[_-]?(?:name|line)?[_-]?\\d?)?$', 'birth[_-]?(?:date|day)', 'date[_-]?of[_-]?birth', '^dob$',
  '^(?:sid|jwt|auth|otp|pin|sig|pass|x-auth.*)$',
].join('|'), 'i');

const last = (value: string, min: number, keep: number) => {
  const plain = value.replace(/%[0-9a-f]{2}|[^a-z0-9]/gi, '');
  return plain.length >= min ? HIDDEN + plain.slice(-keep) : HIDDEN;
};
const first = (value: string) => {
  // Начало закодированной строки (%D0…, \\u0410) ничего не скажет читателю
  const chars = /[%\\]/.test(value) ? [] : [...value];
  return chars.length > 4 ? chars.slice(0, 2).join('') + HIDDEN : HIDDEN;
};

/** Личные данные показываются частично: видно, что это было, но не чьё. Поле name не трогаем: там часто название товара. */
const PERSONAL: [RegExp, (value: string) => string][] = [
  [/e-?mail/i, first],
  [/card[_-]?(?:num|no)|iban/i, (v) => last(v, 12, 4)],
  [/(?<!micro|head|ear|i)phone|passport/i, (v) => last(v, 7, 2)],
  // Одно слово здесь обычно название компонента или списка, а имя человека состоит из нескольких.
  [/display[_-]?name/i, (v) => (/\s|%20|\+|\\u0020/.test(v.trim()) ? first(v) : v)],
  [/login|user[_-]?name|^user$|(?:first|last|middle|full|given|family)[_-]?name|surname|patronymic/i, first],
];

const JWT = /\beyJ[\w-]{5,}\.[\w-]+(?:\.[\w-]*)?/g;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9+/_.~=-]{6,}/gi;
const KNOWN_KEYS =
  /\b(?:[spr]k[-_](?:live|test|proj|ant)[\w-]{10,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{15,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|xox[abprs]-[\w-]{10,})/g;
const URL_LOGIN = /(:\/\/)[^\s/:@"'<>]+:[^\s/@"'<>]+@/g;
const URL_ONE_TIME = /(\/(?:reset|verify|confirm|invite|activate|magic)[\w-]*\/)[\w.~-]{12,}/gi;
// Исключения: logo@2x.png, пакеты вида lib@1.2.3.js
const EMAIL = /(?<![\w.+%-])[\w.+%-]+(?:@|%40)(?:[a-z0-9-]+\.)+(?!(?:png|jpe?g|gif|svg|webp|avif|js|mjs|css|map)\b)[a-z]{2,}\b/gi;
const WHOLE_EMAIL = /^[\w.+%-]+(?:@|%40)(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;

const FIELD_TAG = /<(input|meta)\b(?:"[^"]*"|'[^']*'|[^"'<>]){0,3000}>/gi;
const PLAIN_INPUT = /\btype\s*=\s*[\\"']*(?:button|submit|reset|checkbox|radio|image|range|color)\b/i;
const META_NAME = /\b(?:name|property|id)\s*=\s*[\\"']*([\w.:-]+)/i;
const FIELD_VALUE = /(\s(?:value|content)\s*=\s*)(?:(\\*["'])[\s\S]*?\2|[^\s"'>]+)/gi;
const TEXTAREA = /(<textarea\b[^<>]*>)[^<]+/gi;
const MULTIPART = /(\bname=\\*"([^"\\]+)\\*"[^\r\n]*(?:\r?\n[^\r\n]+){0,10}\r?\n\r?\n)([\s\S]*?)(?=\r?\n--)/g;

export function isSensitiveName(name: string): boolean {
  const short = name.slice(0, 200);
  return SECRET_NAME.test(short) || PERSONAL.some(([re]) => re.test(short));
}

function maskEmail(email: string): string {
  const at = /@|%40/i.exec(email)!;
  const local = email.slice(0, at.index);
  return (local.length > 2 && !local.includes('%') ? local.slice(0, 2) : '') + HIDDEN + email.slice(at.index);
}

/** Значение под «чувствительным» именем. Повторный вызов ничего не меняет. */
export function maskValue(name: string, value: string): string {
  const short = name.slice(0, 200);
  if (SECRET_NAME.test(short)) return HIDDEN;
  if (/^.{0,2}\*{3}(?:[a-z0-9]{0,4}|(?:@|%40)[\w.-]+)$/iu.test(value)) return value;
  if (WHOLE_EMAIL.test(value)) return maskEmail(value);
  return PERSONAL.find(([re]) => re.test(short))?.[1](value) ?? HIDDEN;
}

/** Одноразовый код OAuth (?code=…). Короткие коды ошибок не трогаем. */
function isOneTimeCode(name: string, value: unknown): boolean {
  return name === 'code' && typeof value === 'string' && value.length >= 16;
}

export function maskText(text: string): string {
  const hidden = HIDDEN;
  let out = text;
  if (out.includes('<')) {
    out = out
      .replace(FIELD_TAG, (tag, kind: string) => {
        const hide = kind.toLowerCase() === 'input'
          ? !PLAIN_INPUT.test(tag)
          : isSensitiveName(META_NAME.exec(tag)?.[1] ?? '');
        return hide ? tag.replace(FIELD_VALUE, (_m, start, q = '"') => `${start}${q}${hidden}${q}`) : tag;
      })
      .replace(TEXTAREA, `$1${hidden}`);
  }
  if (out.includes('form-data;')) {
    out = out.replace(MULTIPART, (m, head, name, value) => (isSensitiveName(name) ? head + maskValue(name, value) : m));
  }
  out = out.replace(JWT, hidden).replace(AUTH_SCHEME, `$1 ${hidden}`).replace(KNOWN_KEYS, hidden);
  return maskHosts(maskPairs(out, hidden)
    .replace(URL_LOGIN, `$1${hidden}@`)
    .replace(URL_ONE_TIME, `$1${hidden}`)
    .replace(EMAIL, maskEmail));
}

/**
 * Ищет пары «имя: значение» и «имя=значение» в JSON (в том числе экранированном), коде, HTML и адресах.
 * Это проход за линейное время: одно большое регулярное выражение зависало на длинных строках.
 */
function maskPairs(text: string, hidden: string): string {
  const pair = /(?<![\w.-])([\w.-]+)((?:\\*["'])?)(\s*[:=](?![=>])\s*)/g;
  const array = /\[[^[\]{}]*\]/y;
  const number = /-?\d[\w.]*/y;
  const plain = /[^&\s"'`<>,;(){}\\]+/y;
  const at = (re: RegExp, index: number) => { re.lastIndex = index; return re.exec(text)?.[0]; };

  let out = '';
  let copied = 0;
  const hide = (from: number, to: number, replacement: string) => {
    out += text.slice(copied, from) + replacement;
    copied = to;
    pair.lastIndex = to;
  };

  for (let m = pair.exec(text); m; m = pair.exec(text)) {
    const [, name, quote, separator] = m;
    const start = pair.lastIndex;
    const assign = separator.includes('=');
    if (!isSensitiveName(name)) {
      if (assign && name === 'code' && /[?&#]/.test(text[m.index - 1] ?? '&')) {
        const value = at(plain, start);
        if (isOneTimeCode(name, value)) hide(start, start + value!.length, hidden);
      }
      continue;
    }

    let slashes = 0;
    while (text[start + slashes] === '\\') slashes++;
    const open = text[start + slashes];
    if (open === '"' || open === "'") {
      const from = start + slashes + 1;
      const end = closingQuote(text, from, open, slashes);
      if (end > from) hide(from, end, maskValue(name, text.slice(from, end)));
      else pair.lastIndex = from;
      continue;
    }
    if (assign) {
      const value = /\s/.test(separator) ? undefined : at(plain, start);
      if (value) hide(start, start + value.length, maskValue(name, value));
      continue;
    }
    if (quote) {
      const list = at(array, start);
      const value = at(number, start);
      if (list && list.length > 2) hide(start, start + list.length, `[${quote}${hidden}${quote}]`);
      else if (value) hide(start, start + value.length, `${quote}${maskValue(name, value)}${quote}`);
      continue;
    }
    // Обычный текст: «password: qwerty12». Без цифры это скорее слова или код.
    const value = /[ \t]$/.test(separator) ? at(plain, start) : undefined;
    if (value && value.length >= 6 && /\d/.test(value)) hide(start, start + value.length, maskValue(name, value));
  }
  return out + text.slice(copied);
}

/** Конец строки, открытой кавычкой с `slashes` обратными слешами. Если строка обрезана, скрываем до конца строки текста. */
function closingQuote(text: string, from: number, quote: string, slashes: number): number {
  for (let i = text.indexOf(quote, from); i >= 0; i = text.indexOf(quote, i + 1)) {
    let run = 0;
    while (i - run - 1 >= from && text[i - run - 1] === '\\') run++;
    if (run % (2 * (slashes + 1)) === slashes) return i - slashes;
  }
  const line = text.indexOf('\n', from);
  return line < 0 ? text.length : line;
}

/** Маскирует строки внутри структуры; значения под «секретными» именами скрывает целиком. */
export function maskDeep<T>(value: T): T {
  return walk(value) as T;
}

function walk(value: unknown): unknown {
  if (typeof value === 'string') return maskText(value);
  if (Array.isArray(value)) return value.map(walk);
  if (value === null || typeof value !== 'object') return value;

  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const { name } = source;
  const hidesValue = typeof name === 'string' && (isSensitiveName(name) || isOneTimeCode(name, source.value));
  for (const [key, item] of Object.entries(source)) {
    const primitive = typeof item === 'string' || typeof item === 'number';
    const hide = primitive && item !== '' && (isSensitiveName(key) || (hidesValue && key === 'value'));
    // Картинки и шрифты в base64: искать в них нечего.
    if (key === 'value' && typeof item === 'string' && HOST_HEADER.test(String(name))) { out[key] = maskHost(item); continue; }
    const binary = key === 'text' && source.encoding === 'base64';
    out[key] = hide ? maskValue(isSensitiveName(key) ? key : String(name), String(item)) : binary ? item : walk(item);
  }
  return out;
}
