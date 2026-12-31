import { isSensitiveName, maskText } from './mask';

export interface FieldInfo {
  type: string;
  autocomplete: string;
  /** name, id, подпись, placeholder: всё, по чему человек понимает, что это за поле. */
  hints: string[];
  value: string;
}

const PLAIN_TYPES = /^(?:hidden|checkbox|radio|button|submit|reset|image|range|color|file)$/;
const AUTOCOMPLETE = /(?:^|\s)(?:email|tel(?:-[\w-]+)?|username|name|(?:given|family|additional)-name|nickname|(?:current|new)-password|one-time-code|cc-[\w-]+|street-address|address-[\w-]+|postal-code|bday(?:-[\w-]+)?)(?:\s|$)/i;
const RU = /парол|пин-?код|e-?mail|почт|телефон|мобильн|логин|фамили|отчеств|(?<![а-яё])(?:фио|имя|инн|пинфл)(?![а-яё])|адрес|улиц|паспорт|снилс|номер карты|банковск|рожден/i;
const EN = /^(?:your|contact|cardholder|recipient)?_?name\*?$|^mobile|card_?holder/i;
const PHONE = /^\s*\+[\d\s()-]{9,}$/;
const CARD = /^\s*\d{4}([ -]?)\d{4}\1\d{4}\1\d{4}\s*$/;

/** Нужно ли закрыть это поле на снимке. Пустое поле оставляем: видно, что его не заполнили. */
export function isPersonalField({ type, autocomplete, hints, value }: FieldInfo): boolean {
  if (!value.trim() || PLAIN_TYPES.test(type)) return false;
  if (/^(?:password|email|tel)$/.test(type) || AUTOCOMPLETE.test(autocomplete)) return true;
  // «First name» и first_name — одно и то же. Одно слово name в разметке часто означает название товара.
  const [name = '', id = '', ...visible] = hints;
  if ([name, id, ...visible].some((h) => h && (RU.test(h) || isSensitiveName(h.trim().replace(/[\s-]+/g, '_'))))) return true;
  if (visible.some((h) => EN.test(h.trim().replace(/\s+/g, '_')))) return true;
  return PHONE.test(value) || CARD.test(value) || maskText(value) !== value;
}
