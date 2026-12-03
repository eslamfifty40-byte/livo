/**
 * Digit normalization helpers.
 *
 * Users type and paste numbers with Arabic-Indic digits (٠١٢٣٤٥٦٧٨٩, U+0660–U+0669)
 * or Extended Arabic-Indic digits (۰۱۲۳۴۵۶۷۸۹, U+06F0–U+06F9) from Arabic keyboards.
 * Every numeric / code entry field must accept BOTH scripts and normalize them to
 * Western digits (0-9) internally, instead of stripping them (which made pasted
 * values vanish) or rejecting them at parse time (parseInt -> NaN).
 */

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const EXTENDED_ARABIC_INDIC = '۰۱۲۳۴۵۶۷۸۹';

/** Convert Arabic-Indic / Extended Arabic-Indic digits to Western digits. */
export function normalizeDigits(val: string): string {
  if (!val) return val;
  return val
    .replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(EXTENDED_ARABIC_INDIC.indexOf(d)));
}

/**
 * Normalize digits first, then keep digits only.
 * Safe for paste: a pasted Arabic-digit value is converted, never erased.
 */
export function digitsOnly(val: string): string {
  return normalizeDigits(val).replace(/[^0-9]/g, '');
}
