/**
 * Exact quote matching. Typography that carries no meaning is folded; letter case, words, numbers and
 * punctuation must match. A match may not start or end inside a word or number, so "30 days" is not
 * found in "130 days", nor "enforceable" in "unenforceable".
 */

export type QuoteMatch = "found" | "partial" | "absent";

const LIGATURES: Record<string, string> = {
  "\uFB00": "ff", "\uFB01": "fi", "\uFB02": "fl", "\uFB03": "ffi", "\uFB04": "ffl", "\uFB05": "st", "\uFB06": "st",
};
const LINE_BREAK_HYPHEN = /(\p{L})-[ \t]*\r?\n[ \t]*(?=\p{L})/gu;

/** NFC rather than NFKC, which would turn 10² into 102. */
function foldTypography(text: string): string {
  return text.normalize("NFC")
    .replace(/[\uFB00-\uFB06]/g, ligature => LIGATURES[ligature])
    .replace(/\u00AD(?:[ \t]*\r?\n[ \t]*)?|[\u200B\u2060\uFEFF]/g, "")
    .replace(/[\u2018\u2019\u201B]/g, "'")
    .replace(/[\u201C-\u201F]/g, '"')
    .replace(/[\u2010-\u2013\u2212]/g, "-")
    .replace(/\s*\u2014\s*/g, " - ");
}

const collapseWhitespace = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Readings of a text, compared pairwise. A hyphen at a line end is ambiguous, so it is read as written,
 * as a split word ("ter-/mination") and as a compound ("non-/exclusive").
 */
export function quoteReadings(text: string): string[] {
  const folded = foldTypography(text);
  const readings = [folded];
  if (folded.search(LINE_BREAK_HYPHEN) >= 0) {
    readings.push(folded.replace(LINE_BREAK_HYPHEN, "$1"), folded.replace(LINE_BREAK_HYPHEN, "$1-"));
  }
  return readings.map(collapseWhitespace);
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
    || /\p{L}$/u.test(left) && /^-\p{L}/u.test(right)
    || /\p{L}-$/u.test(left) && /^\p{L}/u.test(right)
    // -|5, but not 10-|20
    || /(?:^|[^\p{L}\p{N}])-$/u.test(left) && /^\p{Nd}/u.test(right)
    // can|'t
    || /n$/i.test(left) && /^'t(?!\p{L})/iu.test(right);
}

const CONTEXT = 8;

function matchReading(source: string, quote: string): QuoteMatch {
  if (!quote) return "absent";
  let result: QuoteMatch = "absent";
  for (let start = source.indexOf(quote); start >= 0; start = source.indexOf(quote, start + 1)) {
    const end = start + quote.length;
    const before = source.slice(Math.max(0, start - CONTEXT), start);
    const after = source.slice(end, end + CONTEXT);
    const startsInside = splitsToken(before, source.slice(start, start + CONTEXT));
    const endsInside = splitsToken(source.slice(Math.max(0, end - CONTEXT), end), after);
    if (!startsInside && !endsInside) return "found";
    result = "partial";
  }
  return result;
}

/** Looks for a quote in a source prepared by `quoteReadings`. */
export function matchQuote(source: string[], quote: string): QuoteMatch {
  const quotes = quoteReadings(quote);
  const count = Math.max(source.length, quotes.length);
  let result: QuoteMatch = "absent";
  for (let index = 0; index < count; index++) {
    // As written, a word split across lines looks like two; only a quote copied with its hyphen needs that reading.
    if (index === 0 && source.length > 1 && !quotes[0].includes("- ")) continue;
    const match = matchReading(source[index] ?? source[0], quotes[index] ?? quotes[0]);
    if (match === "found") return match;
    if (match === "partial") result = match;
  }
  return result;
}
