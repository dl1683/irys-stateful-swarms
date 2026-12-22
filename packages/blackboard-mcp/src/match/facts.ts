import { isCurrency, type Token } from "./text.js";

// The parts of a clause that change what someone is paid: amounts, durations,
// percentages, negations and scope words. Wording can change freely around them.

const NEGATORS = new Set(["no", "not", "without", "excluded", "never", "waived", "neither"]);
const SCOPE = new Set(["all", "any", "only", "except", "unless", "network", "each", "every", "provided", "may"]);
// "monthly" and "per month" are the same condition
const EVERY: Record<string, string> = { daily: "day", weekly: "week", monthly: "month", quarterly: "quarter", annual: "year" };
const PERIODS = new Set(["day", "week", "month", "quarter", "year"]);
const REFERENCE = new Set(["section", "clause", "definition", "excl", "code", "item", "annexure", "note", "page", "table"]);
const TO_MONTHS: Record<string, number> = { year: 12, month: 1 };

export interface Facts {
  values: Set<string>;
  negations: number;
  scope: Set<string>;
}

export function factsOf(tokens: Token[]): Facts {
  const values = new Set<string>();
  const scope = new Set<string>();
  let negations = 0;
  tokens.forEach((tk, i) => {
    const next = tokens[i + 1]?.t ?? "";
    const prev = tokens[i - 1]?.t ?? "";
    if (/^\d/.test(tk.t)) {
      if (REFERENCE.has(prev)) return;
      const n = Number(tk.t);
      // "thirty (30) days": the unit may follow a repeated number
      const unit = next === tk.t ? (tokens[i + 2]?.t ?? "") : next;
      if (unit === "pct") values.add(`${n}%`);
      else if (unit in TO_MONTHS) {
        // An age ("61 years of age", "aged 61 years") is not a duration.
        const near = tokens.slice(Math.max(0, i - 4), i + 5).map((x) => x.t);
        const isAge = near.some((x) => x === "age" || x === "aged" || x === "old");
        values.add(isAge ? `age ${n}` : `${n * TO_MONTHS[unit]!} months`);
      } else if (unit === "day" || unit === "hour") values.add(`${n} ${unit}s`);
      else if (unit === "week") values.add(`${n * 7} days`);
      else if (unit === "minute" || unit === "second") values.add(`${n} ${unit}s`);
      else if (isCurrency(prev) || isCurrency(unit)) values.add(`${(isCurrency(prev) ? prev : unit).replace("rs", "₹")}${n}`);
      else if (prev === "age" || prev === "aged") values.add(`age ${n}`);
      else if (i > 0) values.add(`#${n}`); // a leading bare number is a list marker
      return;
    }
    if (NEGATORS.has(tk.t)) {
      // "not exceeding / not more than" states a limit, it does not negate the cover
      if (tk.t === "not" && /^(exceed|exceeding|more|less|later)$/.test(next)) return;
      // "No Claim Bonus" is the name of a benefit.
      if (tk.t === "no" && next === "claim") return;
      negations++;
    }
    if (SCOPE.has(tk.t)) scope.add(tk.t);
    const period = EVERY[tk.t] ?? (prev === "per" && PERIODS.has(tk.t) ? tk.t : null);
    if (period) scope.add(`per ${period}`);
  });
  return { values, negations, scope };
}

/** Revisions often drop or add the currency sign in a table, so "₹50000" equals a bare "#50000", but never "$50000". */
function has(set: Set<string>, x: string): boolean {
  if (set.has(x)) return true;
  const n = x.slice(1);
  if (!/^\d{4,}$/.test(n)) return false;
  return x[0] === "#" ? ["₹", "$", "€", "£"].some((c) => set.has(c + n)) : set.has(`#${n}`);
}

export const minus = (a: Set<string>, b: Set<string>): string[] => [...a].filter((x) => !has(b, x));

/** "₹50000" -> "₹50,000", "#5" -> "5" */
export const showFact = (f: string): string => f.replace(/^#/, "").replace(/^([₹$€£])(\d+)$/, (_, c, n) => c + Number(n).toLocaleString(c === "₹" ? "en-IN" : "en-US"));
