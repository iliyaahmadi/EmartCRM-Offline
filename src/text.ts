const PERSIAN_ZERO = 0x06f0;
const ARABIC_ZERO = 0x0660;

export const toPersianDigits = (s: string) => s.replace(/\d/g, (d) => String.fromCharCode(PERSIAN_ZERO + Number(d)));

export const toLatinDigits = (s: string) =>
  s.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - PERSIAN_ZERO)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - ARABIC_ZERO));

/** As `TextNormalizer.ForSearch` in EmartCRM-Core: Latin digits, Persian ی/ک, ZWNJ as space, single spaces, lower case. */
export function normalize(s: string | null | undefined): string {
  return toLatinDigits(s ?? '')
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/\u200c/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

/** A typed phone number the way the server keeps it (09…), or null when it can't be one. */
export function phoneOf(s: string | null | undefined): string | null {
  let d = toLatinDigits(s ?? '').replace(/\D/g, '');
  if (d.startsWith('98') && d.length === 12) d = `0${d.slice(2)}`;
  if (d.length === 10 && d.startsWith('9')) d = `0${d}`;
  return d.length >= 7 ? d : null;
}

/** Order of times and other plain texts. `localeCompare` is far slower on phones. */
export const compare = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
