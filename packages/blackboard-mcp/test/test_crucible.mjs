// Multi-agent coordination + synthesis audit (pure logic, no server needed).
import assert from "assert/strict";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
const DIST = process.env.BB_DIST || join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const { addEntriesToBb, claimSignal, verifyEntry, verdict, auditDraft, nameVariants } = await import(join(DIST, "logic.js"));

const bb = { id: "t", task: "t", iteration: 0, entries: [], signals: [], documents: [], metadata: {}, created_at: "", updated_at: "" };

// Claude records findings; one opens a question.
const { newEntries: [fee, ben], newSignals: [q] } = addEntriesToBb(bb, [
  { content: "Agency fee is $50,000 per annum in Section 2.06.", confidence: 0.95, opens_questions: ["Does the commitment letter set a different fee?"] },
  { content: "Beneficiary: Zenith Petrochem Industries LLC, JAFZA License JAFZA-2019-08771.", confidence: 0.95 },
], "claude-1", "claude");
addEntriesToBb(bb, [{ content: "Letter of credit names Zenith Petrochemical Industries LLC as beneficiary.", confidence: 0.9 }], "gemini-1", "gemini");

// Claims: one holder at a time; others are refused and cannot resolve it.
assert.equal(claimSignal(bb, q.id, "gpt-1").claimed, true);
assert.equal(claimSignal(bb, q.id, "gemini-1").reason, "already_claimed");
const stolen = addEntriesToBb(bb, [{ content: "x", addresses_signals: [q.id] }], "gemini-1", "gemini");
assert.equal(stolen.rejected.length, 1);
assert.deepEqual(stolen.newEntries[0].addresses_signals, [], "a refused resolution is not persisted on the entry");
assert.equal(bb.signals[0].status, "open");
const done = addEntriesToBb(bb, [{ content: "Commitment letter fee is $150,000.", contradicts_entries: [], addresses_signals: [q.id] }], "gpt-1", "gpt");
assert.equal(done.rejected.length, 0);
assert.equal(bb.signals[0].status, "addressed");
assert.equal(bb.signals[0].claim, null);
assert.equal(claimSignal(bb, q.id, "gemini-1").reason, "not_open");
// Expired claims free the signal.
const { newSignals: [q2] } = addEntriesToBb(bb, [{ content: "y", opens_questions: ["Who is the UBO?"] }], "claude-1", "claude");
claimSignal(bb, q2.id, "gpt-1");
bb.signals.find(s => s.id === q2.id).claim.expires_at = new Date(Date.now() - 1).toISOString();
assert.equal(claimSignal(bb, q2.id, "gemini-1").claimed, true);

// Verification: needs a different family + evidence; derived verdict.
assert.match(verifyEntry(bb, fee.id, "claude-2", "claude", "§2.06").reason, /same model family/);
assert.match(verifyEntry(bb, fee.id, "claude-1", "gpt", "§2.06").reason, /self-verification/);
assert.match(verifyEntry(bb, fee.id, "gpt-1", "gpt", " ").reason, /evidence/);
assert.equal(verdict(bb, fee), "unverified");
assert.equal(verifyEntry(bb, fee.id, "gpt-1", "gpt", "Section 2.06: annual agency fee of $50,000").verified, true);
assert.equal(verdict(bb, fee), "verified");
assert.match(verifyEntry(bb, fee.id, "gpt-2", "gpt", "again").reason, /already verified/);
const { newEntries: [counter] } = addEntriesToBb(bb, [{ content: "Fee is actually $75,000 per amendment no. 1.", contradicts_entries: [fee.id] }], "gemini-1", "gemini");
assert.equal(verdict(bb, fee), "disputed");
assert.equal(verdict(bb, counter), "disputed", "contradiction disputes both sides");
// Superseding the wrong counter-claim restores the original entry everywhere, not just in verdict().
addEntriesToBb(bb, [{ content: "Amendment no. 1 does not change the fee.", supersedes_entries: [counter.id] }], "gpt-1", "gpt");
assert.equal(fee.status, "active");
counter.status = "retracted";
assert.equal(verdict(bb, fee), "verified", "dispute clears once the contradictor is retracted");
// Identity consistency + evidence must be in the registered source.
assert.match(verifyEntry(bb, ben.id, "gemini-1", "gpt", "x").reason, /different model family/);
bb.documents.push({ id: "doc_1", name: "lc.pdf", text: "59: Zenith Petrochem Industries LLC, Plot C-47", sections: [], sections_read: [], read_status: "fully_read" });
ben.source = { document: "doc_1", section: "59", evidence: "" };
assert.match(verifyEntry(bb, ben.id, "gpt-1", "gpt", "I checked it").reason, /not found in lc.pdf/);
const { newEntries: [unsourced] } = addEntriesToBb(bb, [{ content: "Trust me." }], "claude-1", "claude");
assert.match(verifyEntry(bb, unsourced.id, "gpt-1", "gpt", "ok").reason, /no registered document/);
assert.equal(verifyEntry(bb, ben.id, "gpt-1", "gpt", "Zenith Petrochem Industries LLC").verified, true);

// Audit: draft that drops the JAFZA licence and never flags the name variant.
const draft = "Beneficiary is Zenith Petrochem Industries LLC. Agency fee $50,000 (Section 2.06); commitment letter fee $150,000.";
const a = auditDraft(bb, draft);
assert.ok(a.dropped.some(d => d.entry_id === ben.id && d.missing.includes("JAFZA-2019-08771")), "dropped licence id is reported");
assert.ok(!a.dropped.some(d => d.entry_id === fee.id), "facts present in the draft are not reported");

// Ranked review queue (the e806 case from Irys's 40/40 credit-agreement run): the memo omits a fee
// deviation; it must outrank boilerplate drops even though boilerplate has more missing tokens.
{
  const q = { ...bb, entries: [], signals: [] };
  const { newEntries: [boiler1, boiler2, dev, money, dur] } = addEntriesToBb(q, [
    { content: "Exclusive jurisdiction: United States District Court for the Southern District of New York or the Supreme Court of the State of New York, New York County.", confidence: 0.95 },
    { content: "Collateral Agent notice address: Continental Trust Company, 1 North Wacker Drive, Suite 2400, Chicago, IL 60606.", confidence: 0.95 },
    { content: "Section 2.06 specifies an annual agency fee of $50,000, whereas the Commitment Letter requires $150,000 per annum.", confidence: 0.95 },
    { content: "Springing covenant trigger is 30% of Revolver commitments ($22,500,000).", confidence: 0.95 },
    { content: "M.10891 divestiture trustee period is 4 months.", confidence: 0.95 },
  ], "claude-1", "claude");
  addEntriesToBb(q, [{ type: "gap", content: `Fee schedule deviations need memo coverage (see ${dev.id}).` }], "claude-1", "claude");
  const memo = "Fees: minor discrepancies exist in the fee schedule. Springing trigger cut to 30% ($22.5M). M.10891 allowed twelve months.";
  const r = auditDraft(q, memo);
  assert.equal(r.dropped[0].entry_id, dev.id, "referenced deviation fact ranks first");
  assert.ok(["$50,000", "$150,000"].every(t => r.dropped[0].missing.includes(t)), "both fee amounts reported");
  assert.ok(!r.dropped.some(d => d.entry_id === money.id), "$22.5M in the draft matches $22,500,000 on the board");
  assert.ok(r.dropped.some(d => d.entry_id === dur.id && d.missing.includes("4 months")), "dropped duration is reported");
  assert.ok(!auditDraft(q, memo + " Trustee period: four (4) months.").dropped.some(d => d.entry_id === dur.id), "spelled-out duration matches");
  assert.equal(auditDraft(q, memo, 0.8, 1).dropped.length, 1, "limit caps the queue");
  assert.equal(auditDraft(q, memo, 0.8, 1).dropped_total, r.dropped_total, "dropped_total counts beyond the limit");
  assert.ok([boiler1.id, boiler2.id].every(id => r.dropped.findIndex(d => d.entry_id === id) > 0), "boilerplate ranks below the deviation");
}
// Name variants need both spellings in source quotes: a model's paraphrase is not a document discrepancy.
const qe = (id, content, evidence) => ({ id, status: "active", content, source: { document: "d", section: "s", evidence } });
assert.equal(nameVariants(bb).length, 0, "unquoted spellings are not reported");
const zen = nameVariants({ entries: [qe("e1", "Seller: Zenith Petrochem Industries LLC", "Seller/Exporter: Zenith Petrochem Industries LLC"),
  qe("e2", "LC beneficiary", "Beneficiary: Zenith Petrochemical Industries LLC (UAE)")] });
assert.ok(zen.some(p => [p.a, p.b].includes("Zenith Petrochem Industries LLC") && [p.a, p.b].includes("Zenith Petrochemical Industries LLC") && p.kind === "spelling differs"));
assert.equal(nameVariants({ entries: [qe("e1", "Pinnacle Industrial Solutions, Inc. and Pinnacle Industrial Solutions", "debtor: Pinnacle Industrial Solutions, Inc. and Pinnacle Industrial Solutions")] })[0].kind, "legal suffix missing");
assert.equal(nameVariants({ entries: [qe("e1", "Northbrook Capital Markets and NORTHBROOK CAPITAL MARKETS", "Northbrook Capital Markets / NORTHBROOK CAPITAL MARKETS")] }).length, 0, "case differences are not variants");
assert.equal(nameVariants({ entries: [qe("e1", "Ultimate Beneficial Owners and Ultimate Beneficial Owner", "Ultimate Beneficial Owners and Ultimate Beneficial Owner")] }).length, 0, "plurals are not variants");

// Unbacked figures & citations: invented numbers and case ids are flagged; derived ones are not.
{
  const { auditUnbacked } = await import(join(DIST, "logic.js"));
  const b = { entries: [qe("e1", "Term Loan B is $350,000,000 with a 2.00% upfront fee.", "Term Loan B: $350,000,000; Upfront Fee 2.00%"), qe("e2", "Precedent case M.10891 required a 12-month divestiture period.", "Case M.10891")] };
  const r = auditUnbacked(b, "The $350,000,000 TLB carries a 2.00% fee, i.e. $7,000,000 at closing. The Commission rejected this in M.10264 and M.10891. Market share is 55%.");
  assert.deepEqual(r.unbackedFigures.map(f => f.raw), ["55%"], "only the invented share is flagged");
  assert.ok(r.suppressedDerived.some(f => f.raw === "$7,000,000" && /\*/.test(f.derived)), "$350M × 2% is derived, not invented");
  assert.deepEqual(r.unbackedCitations.map(c => c.raw), ["M.10264"], "fabricated case flagged; board case passes");
  assert.equal(auditUnbacked(b, "See 15 U.S.C. § 18 and UCC § 9-506.").unbackedCitations.length, 0, "statutes are out of scope");
}

console.log("PASS: claim/lease, cross-family verification, verdicts, synthesis audit, name variants");
