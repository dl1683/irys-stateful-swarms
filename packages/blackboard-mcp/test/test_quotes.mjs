import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { makeClient, record } from "./helpers.mjs";

const SPLIT = "quote_splits_word_or_number";
const FOUND = "file_quote_verified";
const ABSENT = "quote_mismatch";

// [source text, quote, expected check_reason]
const CASES = [
  // A fragment of a number is a different number.
  ["The supplier shall give 130 days notice.", "30 days notice", SPLIT],
  ["The fee is $1,250,000.", "The fee is $1,250", SPLIT],
  ["The fee is $1,250,000.", "50,000", SPLIT],
  ["Interest is 4.5% per year.", "Interest is 4", SPLIT],
  ["Interest is 4.5% per year.", "Interest is 4.", SPLIT],
  ["Interest is 4.5% per year.", "5% per year", SPLIT],
  ["Growth was -5% in May.", "5% in May", SPLIT],
  ["An area of 10\u00B2 metres.", "An area of 10", SPLIT],
  ["An area of 10\u00B2 metres.", "An area of 102 metres", ABSENT],
  // A fragment of a word can reverse its meaning.
  ["The clause is unenforceable.", "enforceable", SPLIT],
  ["The fee is non-refundable.", "refundable", SPLIT],
  ["The fee is interest-free.", "The fee is interest", SPLIT],
  ["The director can't sign.", "The director can", SPLIT],
  ["The director can\u2019t sign.", "The director can", SPLIT],
  ["The cafe\u0301 is open.", "The caf", SPLIT],
  // Later whole occurrences still count, as do ordinary partial quotes.
  ["It gave 130 days. Later, 30 days notice applied.", "30 days", FOUND],
  ["The fee is $1,250, payable in 10-20 days (5% off).", "The fee is $1,250", FOUND],
  ["The fee is $1,250, payable in 10-20 days (5% off).", "20 days", FOUND],
  ["The fee is $1,250, payable in 10-20 days (5% off).", "5% off", FOUND],
  ["The supplier's liability is capped.", "The supplier", FOUND],
  ["It is *very* clear.", "very", FOUND],
  ["The term\u2014which renews\u2014is long.", "which renews", FOUND],
  // Typography is folded.
  ["The Supplier\u2019s liability is \u201Climited\u201D \u2013 see Annex A.", "The Supplier's liability is \"limited\" - see Annex A.", FOUND],
  ["The term\u2014which renews\u2014is long.", "The term - which renews - is long.", FOUND],
  ["The \uFB01nal of\uFB01ce term.", "The final office term.", FOUND],
  ["The cafe\u0301 is open.", "The caf\u00E9 is open.", FOUND],
  ["The agree\u00ADment ends.", "The agreement ends.", FOUND],
  ["Early ter-\nmination is allowed.", "Early termination is allowed.", FOUND],
  ["Early ter-\r\n  mination is allowed.", "Early ter-\nmination is allowed.", FOUND],
  ["Early ter-\nmination is allowed.", "Early ter- mination is allowed.", FOUND],
  ["A non-\nexclusive licence.", "A non-exclusive licence.", FOUND],
  ["A non-\nexclusive licence.", "exclusive licence", SPLIT],
  ["A non-\nexclusive licence.", "A non", SPLIT],
  // Each line-end hyphen is read on its own.
  ["A non-\nexclusive right and a pre-\nexisting one.", "A nonexclusive right and a pre-existing one.", FOUND],
  ["A non-\nexclusive right and early ter-\nmination.", "A non-exclusive right and early termination.", FOUND],
  ["A non-exclusive right.", "A non-\nexclusive right.", FOUND],
  ["Early termination.", "Early ter-\nmination.", FOUND],
  // After or before a digit it is always a hyphen.
  ["Give 30-\nday notice of COVID-\n19.", "Give 30-day notice of COVID-19.", FOUND],
  ["Give 30-\nday notice.", "30day notice", ABSENT],
  ["Pay within 10-\n20 days.", "Pay within 10-20 days.", FOUND],
  ["Pay within 10-\n20 days.", "Pay within 1020 days.", ABSENT],
  ["Pay within 1020 days.", "Pay within 10-\n20 days.", ABSENT],
  ["Is a (b) ter-\nm [x]* due?", "a (b) term [x]* due?", FOUND],
  // Wording is not.
  ["The supplier may not leave.", "The supplier may leave.", ABSENT],
  ["The Supplier may leave.", "The supplier may leave.", ABSENT],
  ["The supplier may leave.", "\u200B", ABSENT],
  // No word boundaries to check in these scripts.
  ["\u4F9B\u5E94\u5546\u5FC5\u987B\u63D0\u524D\u901A\u77E5\u3002", "\u5FC5\u987B\u63D0\u524D", FOUND],
];

export async function runQuotes(serverPath, label = "compiled server") {
  const project = mkdtempSync(join(tmpdir(), "bb-quotes-"));
  const corpus = join(project, "corpus");
  mkdirSync(corpus);
  const client = await makeClient(serverPath, project);
  try {
    await client.ok("bb_open", { id: "quotes", atlas: { corpus_dir: corpus, gen_cursor: "1" } });
    for (const [index, [text, quote]] of CASES.entries()) {
      writeFileSync(join(corpus, `${index}.txt`), text);
      await record(client, "quotes", `case-${index}`, {
        type: "claim",
        target_ids: [`target-${index}`],
        provenance: { source_id: `${index}.txt`, quote, verification_status: "verified" },
      });
    }
    const result = await client.ok("bb_check", { blackboard_id: "quotes" });
    CASES.forEach(([text, quote, reason], index) => {
      const expected = reason === FOUND ? "verified" : "failed";
      const { check_reason, grounding } = result.evidence[index];
      assert.deepEqual([grounding, check_reason], [expected, reason], `${JSON.stringify(quote)} in ${JSON.stringify(text)}`);
      assert.equal(result.target_support.find(item => item.target_id === `target-${index}`).support_status, expected);
    });
    console.log(`Quote matching tests passed: ${label} (${CASES.length} cases)`);
  } finally {
    await client.close();
  }
}
