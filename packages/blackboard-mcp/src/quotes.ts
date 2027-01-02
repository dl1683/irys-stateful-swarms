/**
 * Exact quote matching. Typography that carries no meaning is folded; letter case, words, numbers and
 * punctuation must match. A match may not start or end inside a word or number, so "30 days" is not
 * found in "130 days", nor "enforceable" in "unenforceable".
 */

export type QuoteMatch = "found" | "partial" | "absent";

const LIGATURES: Record<string, string> = {
  "\uFB00": "ff", "\uFB01": "fi", "\uFB02": "fl", "\uFB03": "ffi", "\uFB04": "ffl", "\uFB05": "st", "\uFB06": "st",
};
// A hyphen at a line end is ambiguous: "ter-/mination" is one word and "non-/exclusive" keeps its hyphen. Each one
// becomes this mark (a Unicode noncharacter), which a quote may spell either way.
const BREAK = "\uFDD0";
const LINE_BREAK_HYPHEN = /(?<=[\p{L}\p{M}\p{Nd}])-[ \t]*\r?\n[ \t]*(?=[\p{L}\p{Nd}])/gu;

/** NFC rather than NFKC, which would turn 10² into 102. */
function foldTypography(text: string): string {
  return text.normalize("NFC")
    .replace(/[\uFB00-\uFB06]/g, ligature => LIGATURES[ligature])
    .replace(/\u00AD(?:[ \t]*\r?\n[ \t]*)?|[\u200B\u2060\uFEFF\uFDD0]/g, "")
    .replace(/[\u2018\u2019\u201B]/g, "'")
    .replace(/[\u201C-\u201F]/g, '"')
    .replace(/[\u2010-\u2013\u2212]/g, "-")
    .replace(/\s*\u2014\s*/g, " - ");
}

/** Text as quotes are compared: typography folded, white space collapsed, line-end hyphens marked. */
export function foldText(text: string): string {
  return foldTypography(text).replace(LINE_BREAK_HYPHEN, BREAK).replace(/\s+/g, " ").trim();
}

// Scripts written without spaces between words, or with particles attached, have no boundary to check.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WORD_END = /[\p{L}\p{M}\p{Nd}]$/u;
const WORD_START = /^[\p{L}\p{M}\p{Nd}]/u;

/** Whether the boundary between two adjacent pieces of source text falls inside a word or number. */
function splitsToken(left: string, right: string): boolean {
  if (UNSPACED.test([...left].at(-1) || "") || UNSPACED.test([...right][0] || "")) return false;
  return WORD_END.test(left) && WORD_START.test(right)
    // 4|.5  4.|5  1|,250  10|²
    || /\p{Nd}$/u.test(left) && /^(?:[.,]\p{Nd}|\p{No})/u.test(right)
    || /\p{Nd}[.,]$/u.test(left) && /^\p{Nd}/u.test(right)
    // non|-refundable  non-|refundable
    || /\p{L}$/u.test(left) && /^[-\uFDD0]\p{L}/u.test(right)
    || /\p{L}[-\uFDD0]$/u.test(left) && /^\p{L}/u.test(right)
    // -|5, but not 10-|20
    || /(?:^|[^\p{L}\p{N}])-$/u.test(left) && /^\p{Nd}/u.test(right)
    // can|'t
    || /n$/i.test(left) && /^'t(?!\p{L})/iu.test(right);
}

const LETTER = /^[\p{L}\p{M}]$/u;

/** A pattern for a folded quote, in which each line-end hyphen of the source or the quote may be spelled either way. */
function spellings(quote: string): RegExp {
  const chars = [...quote];
  let pattern = "";
  for (let index = 0; index < chars.length; index++) {
    const [previous, char, next] = [chars[index - 1] ?? "", chars[index], chars[index + 1] ?? ""];
    const joinsLetters = LETTER.test(previous) && LETTER.test(next);
    if (char === BREAK) pattern += `(?:${BREAK}|- ?${joinsLetters ? "|" : ""})`; // never 1020 for 10-/20
    else if (char === "-" && next === " ") { pattern += `(?:- |${BREAK})`; index++; }
    else if (char === "-") pattern += `[-${BREAK}]`;
    else pattern += (LETTER.test(previous) && LETTER.test(char) ? `${BREAK}?` : "") + char.replace(/[\\^$.*+?()[\]{}|\/]/, "\\$&");
  }
  return new RegExp(pattern, "gu");
}

function* occurrences(source: string, quote: string): Generator<[number, number]> {
  if (!source.includes(BREAK) && !quote.includes(BREAK)) {
    for (let start = source.indexOf(quote); start >= 0; start = source.indexOf(quote, start + 1)) yield [start, start + quote.length];
    return;
  }
  const pattern = spellings(quote);
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    yield [match.index, match.index + match[0].length];
    pattern.lastIndex = match.index + 1;
  }
}

const CONTEXT = 8;
const isAsciiWord = (code: number): boolean => code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122;

function splitsAt(source: string, at: number): boolean {
  // The common case, decided without slicing: a long run of letters or digits can hold millions of occurrences.
  if (isAsciiWord(source.charCodeAt(at - 1)) && isAsciiWord(source.charCodeAt(at))) return true;
  return splitsToken(source.slice(Math.max(0, at - CONTEXT), at), source.slice(at, at + CONTEXT));
}

/** Looks for a quote in a source prepared by `foldText`. */
export function matchQuote(source: string, quote: string): QuoteMatch {
  const wanted = foldText(quote);
  if (!wanted) return "absent";
  let result: QuoteMatch = "absent";
  for (const [start, end] of occurrences(source, wanted)) {
    if (!splitsAt(source, start) && !splitsAt(source, end)) return "found";
    result = "partial";
  }
  return result;
}
