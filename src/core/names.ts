import type { NetEntry, StepEntry } from './types';

const HIDDEN = '***';
const UP = '\\p{Lu}';
const WORD = `${UP}[\\p{L}'’-]+`;
const EDGE = '(?<![\\p{L}\\p{N}.])';
const END = '(?![\\p{L}\\p{N}])';
const INITIALS = `(?:${UP}\\.\\s?){1,2}`;
/**
 * «И. Иванов», «Иванов И. И.», возможно с буквами аватара впереди. В «Иванов И. Профиль» и «Меню И. Иванов»
 * фамилию по виду не отличить, поэтому скрываются оба слова.
 */
const SHORT_NAME = new RegExp(`${EDGE}(?:${UP}{1,3}\\s+)?(?:(?:${WORD}\\s)?${INITIALS}${WORD}${END}|${WORD}\\s${INITIALS}(?!\\p{L}))`, 'gu');
/** «ИИ Иван Иванов»: буквы аватара совпадают с началом слов за ними. */
const AVATAR = new RegExp(`${EDGE}(${UP})(${UP})\\s+(${WORD})\\s+(${WORD})${END}`, 'gu');
const NAME_FIELD = /"(?:(?:first|last|middle|full|given|family)[_-]?name|surname|patronymic)"\s*:\s*"((?:[^"\\]|\\.){2,200})"/gi;

/** displayName бывает и у списков, и у приложений. Человека выдаёт почта или логин в том же объекте. */
const PERSON = /\{[^{}]*"(?:mail|email|userPrincipalName|upn|givenName)"\s*:\s*"[^{}]*\}/gi;
const DISPLAY_NAME = /"(?:user)?display_?name"\s*:\s*"((?:[^"\\]|\\.){2,200})"/gi;

/** Слова из имён людей, которые встретились в запросах и ответах этого же отчёта. */
function knownNames(entries: NetEntry[]): Set<string> {
  const names = new Set<string>();
  for (const e of entries) {
    for (const text of [e.postData, e.bodyBase64 ? undefined : e.body]) {
      if (!text) continue;
      const people = [...text.matchAll(PERSON)].flatMap(([object]) => [...object.matchAll(DISPLAY_NAME)]);
      for (const [, raw] of [...text.matchAll(NAME_FIELD), ...people]) {
        let value = raw;
        try { value = JSON.parse(`"${raw}"`) as string; } catch { /* берём как есть */ }
        for (const word of value.split(/[^\p{L}'’-]+/u)) if (word.length > 2 && names.size < 2000) names.add(word.toLowerCase());
      }
    }
  }
  return names;
}

/** Подпись кнопки профиля или заголовок карточки клиента часто содержат имя человека. */
export function maskStepNames(steps: StepEntry[], entries: NetEntry[]): StepEntry[] {
  const known = knownNames(entries);
  const mask = (text: string) => text
    .replace(SHORT_NAME, HIDDEN)
    .replace(AVATAR, (all, a: string, b: string, one: string, two: string) => (
      (one[0] === a && two[0] === b) || (one[0] === b && two[0] === a) ? HIDDEN : all))
    .replace(/\p{L}[\p{L}'’-]*/gu, (word) => (known.has(word.toLowerCase()) && /^\p{Lu}/u.test(word) ? HIDDEN : word))
    .replace(/\*{3}(?:\s+\*{3})+/g, HIDDEN);
  return steps.map((s) => ({ ...s, name: mask(s.name), ...(s.place ? { place: mask(s.place) } : {}) }));
}
