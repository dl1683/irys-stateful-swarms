import type { Blackboard, Entry, Signal } from "./types.js";
import { genEntryId, genSignalId } from "./store.js";

// ── Public Types ──────────────────────────────────────────────────────

export type AuditSeverity = "error" | "warning" | "info";

export type AuditCategory =
  | "entity_variance"
  | "provenance_gap"
  | "broken_reference"
  | "orphaned_signal";

export interface AuditFinding {
  id: string;
  severity: AuditSeverity;
  category: AuditCategory;
  title: string;
  detail: string;
  entry_ids: string[];
  signal_ids: string[];
  documents: string[];
  suggested_action: string;
  variants?: string[];
  similarity?: number;
}

export interface AuditSummary {
  total_entries: number;
  audited_entries: number;
  total_findings: number;
  errors: number;
  warnings: number;
  info: number;
  by_category: Record<AuditCategory, number>;
  entity_clusters_checked: number;
}

export interface AuditReport {
  blackboard_id: string;
  pass_gate: boolean;
  strict: boolean;
  runtime_ms: number;
  summary: AuditSummary;
  findings: AuditFinding[];
}

export interface AuditOptions {
  /** If true, warnings also fail `pass_gate`. Default: false (only errors fail). */
  strict?: boolean;
  /** Cap total findings returned per category (0 = unlimited). Default: 100. */
  maxPerCategory?: number;
  /** Similarity threshold for entity variant detection (0..1). Default: 0.78. */
  entitySimilarityThreshold?: number;
}

// ── Legal Suffixes & Stopwords ────────────────────────────────────────

const LEGAL_SUFFIX_RE =
  /(?:,?\s+(?:inc\.?|incorporated|llc|l\.l\.c\.|ltd\.?|limited|corp\.?|corporation|co\.?|company|llp|l\.l\.p\.|lp|l\.p\.|fze|fzc|ag|gmbh|pvt\.?|private|plc|p\.l\.c\.|s\.a\.|s\.r\.l\.|b\.v\.|n\.v\.|pty\.?|holdings?|group))+$/i;

const GENERIC_FIRST_TOKENS = new Set([
  "the", "this", "that", "these", "those", "section", "article", "clause",
  "schedule", "exhibit", "annex", "appendix", "table", "page", "item", "part",
  "chapter", "rule", "form", "notice", "order", "certificate", "agreement",
  "contract", "amendment", "continuation", "statement", "report", "summary",
  "analysis", "total", "debt", "lien", "filing", "file", "date", "status",
  "value", "amount", "note", "notes", "january", "february", "march", "april",
  "may", "june", "july", "august", "september", "october", "november", "december",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "united", "national", "federal", "state", "general", "first", "second", "third",
  "new", "old", "clear", "open", "high", "low", "no", "all", "any", "per",
  "completeness", "criterion", "risk", "key", "missing", "potential", "critical",
  "debtor", "creditor", "seller", "buyer", "exporter", "importer", "borrower",
  "lender", "beneficiary", "applicant", "entity", "subject", "party", "parties",
  "company", "organization", "name", "address", "location", "owner", "ubo",
  "bank", "source", "document", "draft", "final", "active", "inactive", "pending",
  "ohio", "texas", "delaware", "california", "florida", "illinois", "york",
  "dubai", "london", "india", "swiss", "french", "american", "british", "european",
  "ucc", "ofac", "sdn", "pep", "kyc", "aml", "fincen", "irs", "sec", "sofr", "ebitda",
  "collateral", "equipment", "inventory", "accounts", "proceeds", "security",
  "financing", "credit", "loan", "term", "facility", "interest", "principal",
  "maturity", "compliance", "sanctions", "screening", "match", "possible", "fuzzy",
  "confirmation", "verification", "transaction", "commercial", "invoice", "letter",
  "wire", "payment", "transfer", "currency", "usd", "eur", "inr", "gbp",
  "however", "although", "because", "while", "where", "when", "after", "before",
  "under", "between", "against", "within", "without", "through", "during",
  "based", "according", "pursuant", "subject", "regarding", "including",
  "executive", "corporate", "senior", "junior", "primary", "secondary", "proposed",
  "existing", "prior", "current", "annual", "monthly", "initial", "additional",
  "minimum", "maximum", "average", "standard", "special", "direct", "indirect",
]);

const SIGNAL_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "have", "has", "had", "not", "but", "what", "which", "when", "where", "who",
  "whom", "whose", "how", "why", "will", "would", "could", "should", "shall",
  "may", "might", "can", "does", "did", "been", "being", "about", "into",
  "onto", "upon", "over", "under", "between", "among", "through", "during",
  "before", "after", "above", "below", "also", "more", "most", "some", "such",
  "than", "then", "there", "these", "those", "their", "they", "them", "only",
  "other", "each", "both", "any", "all", "its", "per", "via", "whether",
  "required", "need", "needs", "needed", "exist", "exists", "found", "check",
  "verify", "confirm", "determine", "identify", "provide", "exact", "specific",
  "document", "documents", "source", "sources", "entry", "entries", "blackboard",
  "filing", "filings", "data", "information", "details", "status", "date", "dates",
]);

const REGION_TOKENS = new Set([
  "uk", "uae", "us", "usa", "eu", "apac", "emea", "latam", "de", "fr", "nl",
  "sg", "in", "jp", "au", "ca", "ie", "ch", "hk", "nz", "br", "mx", "se",
  "no", "dk", "fi", "it", "es", "pl", "kr", "cn", "il", "sa",
]);

function differsOnlyByRegionToken(tokensA: string[], tokensB: string[]): boolean {
  if (tokensA.length !== tokensB.length) return false;
  let diffs = 0;
  for (let i = 0; i < tokensA.length; i++) {
    if (tokensA[i] !== tokensB[i]) {
      if (!REGION_TOKENS.has(tokensA[i]) || !REGION_TOKENS.has(tokensB[i])) return false;
      diffs++;
    }
  }
  return diffs > 0;
}

const LEGAL_SUFFIX_HINT_RE =
  /\b(?:Inc\.?|Incorporated|LLC|L\.L\.C\.|Ltd\.?|Limited|Corp\.?|Corporation|Co\.?|Company|LLP|LP|FZE|FZC|AG|GmbH|Pvt\.?|PLC|S\.A\.|B\.V\.|N\.V\.|Pty\.?)\b/i;

// Matches capitalized multi-word entity phrases with optional legal suffix (up to 6 words)
const ENTITY_PHRASE_RE =
  /\b([A-Z][A-Za-z0-9&'-]+(?:\s+(?:&|and|of|[A-Z][A-Za-z0-9&'-]+)){1,5})(?:,?\s+(Inc\.?|Incorporated|LLC|L\.L\.C\.|Ltd\.?|Limited|Corp\.?|Corporation|LLP|L\.L\.P\.|LP|FZE|FZC|AG|GmbH|Pvt\.?\s+Ltd\.?|PLC|S\.A\.|B\.V\.|N\.V\.|Pty\.?\s+Ltd\.?))?(?![A-Za-z0-9])/g;

const TRAILING_NOISE_RE =
  /\s+(?:is|are|was|were|has|have|had|for|in|on|at|to|of|by|as|with|from|and|or|under|into|onto|dated|filed|located|organized|registered|down|active|inactive|pending|fuzzy|possible|exact|no|yes|beneficiary|debtor|seller|buyer|plot|suite|street|blvd|boulevard|road|ave|avenue|uae|usa|uk|ohio|texas|delaware|california|akron|cleveland|dubai|bvi|british|ucc|ucc-1|ucc-3|pmsi|ubo|sdn|pep|ofac|kyc|aml|sos|lien|filing)$/i;

const LEADING_NOISE_RE =
  /^(?:The|Debtor|Creditor|Borrower|Lender|Seller|Buyer|Exporter|Importer|Beneficiary|Applicant|Entity|Party|Subject|Against|For|From|With|Between|In|On|At|To|Of|By|As|See|Per|Re|No|Compare|Confirm|Verify|Check|Identify)\s+/i;

// ── String Helpers ────────────────────────────────────────────────────

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

function similarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

// Also trim anything trailing after a legal suffix when followed by filler/connector words ("LLC and Midwest", "LP UCC-1")
const POST_SUFFIX_JUNK_RE =
  /(\b(?:Inc\.?|Incorporated|LLC|L\.L\.C\.|Ltd\.?|Limited|Corp\.?|Corporation|LLP|L\.L\.P\.|LP|FZE|FZC|AG|GmbH|PLC|S\.A\.|B\.V\.|N\.V\.))\s+(?:and|or|of|for|in|on|at|by|to|with|from|as|ucc(?:-\d+)?|pmsi|ubo|sdn|pep)\b.*$/i;

function normalizeRawEntity(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(/['’]s\b/gi, "")
    .replace(/[.,;:!?)'"\]]+$/g, "")
    .replace(/^[('"\[]+/g, "")
    .trim();
}

function stripLegalSuffix(raw: string): string {
  let s = normalizeRawEntity(raw);
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s.replace(LEGAL_SUFFIX_RE, "").replace(/[.,;:]+$/g, "").trim();
  }
  return s.toLowerCase().replace(/[^a-z0-9&\s]/g, "").replace(/\s+/g, " ").trim();
}

function cleanEntityPhrase(candidate: string): string | null {
  let s = normalizeRawEntity(candidate);
  // Cut trailing junk after a legal suffix (e.g., "Ironworks Mezzanine Fund II LP UCC-1")
  s = s.replace(POST_SUFFIX_JUNK_RE, "$1");
  // Trim trailing lowercase prose connectors / noise words
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s.replace(TRAILING_NOISE_RE, "").replace(/[.,;:]+$/g, "").trim();
  }
  // Remove leading label words iteratively
  let leadPrev = "";
  while (s !== leadPrev) {
    leadPrev = s;
    s = s.replace(LEADING_NOISE_RE, "").trim();
  }
  // Final strip of possessive or punctuation exposed after trimming
  s = normalizeRawEntity(s);
  if (s.length < 6 || s.length > 75) return null;
  const words = s.split(/\s+/);
  if (words.length < 2) return null;
  const firstWord = words[0].toLowerCase().replace(/[^a-z0-9]/g, "");
  if (firstWord.length < 3 || GENERIC_FIRST_TOKENS.has(firstWord)) return null;
  // Reject phrases where too many words are lowercase prose (not proper nouns)
  const capWords = words.filter(w => /^[A-Z]/.test(w) || w === "&" || w === "of" || w === "and").length;
  if (capWords / words.length < 0.75) return null;
  // Allow bare 2+ strong-cap phrases so suffix-mismatch (e.g., "Meridian Logistics" vs "Meridian Logistics, Inc.")
  // is caught when a suffix-bearing counterpart exists in the same bucket.
  const hasSuffix = LEGAL_SUFFIX_HINT_RE.test(s);
  const strongCaps = words.filter(w => /^[A-Z][a-z]{2,}/.test(w)).length;
  if (!hasSuffix && strongCaps < 2) return null;
  return s;
}

// ── Entity Variance Detection ─────────────────────────────────────────

interface EntityOccurrence {
  raw: string;
  core: string;
  hasSuffix: boolean;
  entryIds: Set<string>;
  documents: Set<string>;
}

function areEntriesLinked(aIds: Set<string>, bIds: Set<string>, linkedPairs: Set<string>): boolean {
  for (const a of aIds) {
    for (const b of bIds) {
      if (a === b) continue;
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (linkedPairs.has(key)) return true;
    }
  }
  return false;
}

function detectEntityVariances(
  entries: Entry[],
  threshold: number,
  maxFindings: number,
): { findings: AuditFinding[]; clustersChecked: number } {
  const occurrences = new Map<string, EntityOccurrence>();
  const linkedPairs = new Set<string>();

  for (const e of entries) {
    for (const target of [...e.contradicts_entries, ...e.supersedes_entries]) {
      const key = e.id < target ? `${e.id}|${target}` : `${target}|${e.id}`;
      linkedPairs.add(key);
    }

    const text = e.content;
    ENTITY_PHRASE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ENTITY_PHRASE_RE.exec(text)) !== null) {
      const cleaned = cleanEntityPhrase(m[0]);
      if (!cleaned) continue;
      const core = stripLegalSuffix(cleaned);
      if (core.length < 6 || core.split(" ").length < 2) continue;

      const rawKey = cleaned.toLowerCase().replace(/[.,]/g, "").replace(/\s+/g, " ").trim();
      let occ = occurrences.get(rawKey);
      if (!occ) {
        occ = {
          raw: cleaned,
          core,
          hasSuffix: LEGAL_SUFFIX_HINT_RE.test(cleaned),
          entryIds: new Set(),
          documents: new Set(),
        };
        occurrences.set(rawKey, occ);
      } else if (cleaned.length > occ.raw.length && /[.,]/.test(cleaned)) {
        // Prefer punctuated legal spelling as canonical display form
        occ.raw = cleaned;
      }
      occ.entryIds.add(e.id);
      if (e.source?.document) occ.documents.add(e.source.document);
    }
  }

  // Bucket by first token of core name for fast O(k) comparisons
  const buckets = new Map<string, EntityOccurrence[]>();
  for (const occ of occurrences.values()) {
    const firstTok = occ.core.split(" ")[0];
    if (!firstTok || firstTok.length < 3) continue;
    let list = buckets.get(firstTok);
    if (!list) {
      list = [];
      buckets.set(firstTok, list);
    }
    list.push(occ);
  }

  const findings: AuditFinding[] = [];
  const seenPairs = new Set<string>();
  let clustersChecked = 0;

  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    clustersChecked++;
    // Sort: suffix-bearing and higher-frequency entries first for cleaner titles
    bucket.sort((a, b) => (b.entryIds.size - a.entryIds.size) || (b.raw.length - a.raw.length));

    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const a = bucket[i];
        const b = bucket[j];

        // Require at least one legal-suffix-bearing entity in the pair to eliminate generic capitalized-phrase noise
        if (!a.hasSuffix && !b.hasSuffix) continue;

        // Ignore trivial punctuation/case-only differences on exact same legal suffix
        const normA = a.raw.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
        const normB = b.raw.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
        if (normA === normB) continue;

        const sameCore = a.core === b.core;
        const coreTokensA = a.core.split(" ");
        const coreTokensB = b.core.split(" ");
        const sim = sameCore ? 1 : similarity(a.core, b.core);

        let isVariant = false;
        let variantKind: "suffix_mismatch" | "name_typo_or_variant" = "name_typo_or_variant";

        if (sameCore && a.hasSuffix !== b.hasSuffix) {
          // e.g., "Pinnacle Industrial Solutions, Inc." vs "Pinnacle Industrial Solutions"
          isVariant = true;
          variantKind = "suffix_mismatch";
        } else if (sameCore && a.hasSuffix && b.hasSuffix) {
          // e.g., "Acme Corp" vs "Acme LLC" — legal form conflict!
          isVariant = true;
          variantKind = "suffix_mismatch";
        } else if (!sameCore && coreTokensA.length >= 2 && coreTokensB.length >= 2) {
          // Skip distinct regional subsidiaries (e.g., "Datadog UK Ltd" vs "Datadog UAE Limited")
          if (differsOnlyByRegionToken(coreTokensA, coreTokensB)) continue;
          const sameLeadAndTail =
            coreTokensA[0] === coreTokensB[0] &&
            coreTokensA[coreTokensA.length - 1] === coreTokensB[coreTokensB.length - 1];
          const minSim = sameLeadAndTail ? Math.min(threshold, 0.72) : threshold;
          if (sim >= minSim && sim < 1) {
            // Require at least one legal-suffix form so unrelated phrases don't spam
            if (a.hasSuffix || b.hasSuffix) {
              // Avoid flagging pure prefix expansions like "Pinnacle Industrial" vs "Pinnacle Industrial Solutions"
              // unless both share >= 2 tokens and differ by an edit or legal suffix.
              const shorter = a.core.length < b.core.length ? a.core : b.core;
              const longer = a.core.length < b.core.length ? b.core : a.core;
              const isShortPrefixOnly =
                longer.startsWith(shorter + " ") && !a.hasSuffix && !b.hasSuffix;
              if (!isShortPrefixOnly) {
                isVariant = true;
                variantKind = "name_typo_or_variant";
              }
            }
          }
        }

        if (!isVariant) continue;

        const pairKey = a.raw < b.raw ? `${a.raw}||${b.raw}` : `${b.raw}||${a.raw}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        const combinedEntryIds = [...new Set([...a.entryIds, ...b.entryIds])].slice(0, 20);
        const combinedDocs = [...new Set([...a.documents, ...b.documents])];
        const alreadyLinked = areEntriesLinked(a.entryIds, b.entryIds, linkedPairs);
        const crossDoc = combinedDocs.length > 1;

        const severity: AuditSeverity = alreadyLinked
          ? "info"
          : variantKind === "name_typo_or_variant" && crossDoc
            ? "error"
            : variantKind === "suffix_mismatch" && crossDoc
              ? "warning"
              : "warning";

        const title =
          variantKind === "suffix_mismatch"
            ? `Legal suffix mismatch: "${a.raw}" vs "${b.raw}"`
            : `Entity name variance: "${a.raw}" vs "${b.raw}"`;

        const detail =
          variantKind === "suffix_mismatch"
            ? `Normalized core "${a.core}" appears in ${a.entryIds.size + b.entryIds.size} entries with inconsistent legal suffix/entity form across ${combinedDocs.length || 1} document(s).${alreadyLinked ? " Already linked via contradicts/supersedes edge." : ""}`
            : `Entity names share similarity ${(sim * 100).toFixed(1)}% (core "${a.core}" vs "${b.core}") across ${combinedDocs.length || 1} document(s) without an explicit reconciliation link.`;

        findings.push({
          id: `aud_${findings.length + 1}`,
          severity,
          category: "entity_variance",
          title,
          detail,
          entry_ids: combinedEntryIds,
          signal_ids: [],
          documents: combinedDocs,
          suggested_action: alreadyLinked
            ? "Confirm final synthesis explicitly reflects this flagged entity discrepancy."
            : `Verify whether "${a.raw}" and "${b.raw}" are the same legal entity or distinct parties, then link via contradicts_entries or tag canonical entity ID.`,
          variants: [a.raw, b.raw],
          similarity: Number(sim.toFixed(3)),
        });

        if (maxFindings > 0 && findings.length >= maxFindings) {
          return { findings, clustersChecked };
        }
      }
    }
  }

  return { findings, clustersChecked };
}

// ── Provenance & Reference Integrity ──────────────────────────────────

function detectProvenanceAndRefs(
  entries: Entry[],
  maxFindings: number,
  idOffset: number,
): { provFindings: AuditFinding[]; refFindings: AuditFinding[] } {
  const byId = new Map<string, Entry>();
  for (const e of entries) byId.set(e.id, e);

  const provFindings: AuditFinding[] = [];
  const refFindings: AuditFinding[] = [];

  for (const e of entries) {
    if (e.status === "superseded" || e.status === "retracted") continue;

    // Provenance check on factual / analytical entries
    if (
      (e.type === "observation" || e.type === "analysis" || e.type === "calculation") &&
      (maxFindings === 0 || provFindings.length < maxFindings)
    ) {
      const missingDoc = !e.source?.document?.trim();
      const missingSection = !e.source?.section?.trim();
      const missingEvidence = !e.source?.evidence?.trim();

      if (missingDoc) {
        const derivedFromSupport = e.type === "analysis" && e.supports_entries.length > 0;
        provFindings.push({
          id: `aud_${idOffset + provFindings.length + 1}`,
          severity: derivedFromSupport ? "info" : e.type === "observation" ? "error" : "warning",
          category: "provenance_gap",
          title: `Missing source document on ${e.type} [${e.id}]`,
          detail: derivedFromSupport
            ? `Analysis entry [${e.id}] omits source.document but cites ${e.supports_entries.length} supporting entry ID(s).`
            : `Entry [${e.id}] (${e.type}) has no source.document locator: "${e.content.slice(0, 90)}"`,
          entry_ids: [e.id],
          signal_ids: [],
          documents: [],
          suggested_action: derivedFromSupport
            ? "Attach primary source document or confirm all referenced supports carry exact quotes."
            : "Populate source.document, source.section, and verbatim source.evidence before convergence.",
        });
      } else if (missingSection || missingEvidence) {
        const missingParts: string[] = [];
        if (missingSection) missingParts.push("section");
        if (missingEvidence) missingParts.push("evidence");
        provFindings.push({
          id: `aud_${idOffset + provFindings.length + 1}`,
          severity: missingEvidence && e.type === "observation" ? "warning" : "info",
          category: "provenance_gap",
          title: `Incomplete citation (${missingParts.join(", ")}) on [${e.id}]`,
          detail: `Entry [${e.id}] references "${e.source?.document}" but is missing ${missingParts.join(" and ")}.`,
          entry_ids: [e.id],
          signal_ids: [],
          documents: e.source?.document ? [e.source.document] : [],
          suggested_action: `Add exact source.${missingParts[0]} snippet so reviewers can verify the claim deterministically.`,
        });
      }
    }

    // Broken / weak supports & cross-reference integrity
    if (maxFindings === 0 || refFindings.length < maxFindings) {
      const refEdges: Array<{ kind: string; targetId: string }> = [
        ...e.supports_entries.map(t => ({ kind: "supports_entries", targetId: t })),
        ...e.contradicts_entries.map(t => ({ kind: "contradicts_entries", targetId: t })),
        ...e.supersedes_entries.map(t => ({ kind: "supersedes_entries", targetId: t })),
      ];

      for (const edge of refEdges) {
        if (maxFindings > 0 && refFindings.length >= maxFindings) break;
        const target = byId.get(edge.targetId);
        if (!target) {
          refFindings.push({
            id: `aud_${idOffset + maxFindings + refFindings.length + 1}`,
            severity: "error",
            category: "broken_reference",
            title: `Dangling ${edge.kind} link: [${e.id}] -> [${edge.targetId}]`,
            detail: `Entry [${e.id}] references "${edge.targetId}" via ${edge.kind}, but no such entry exists in the blackboard.`,
            entry_ids: [e.id],
            signal_ids: [],
            documents: e.source?.document ? [e.source.document] : [],
            suggested_action: `Remove or fix dangling ID "${edge.targetId}" on entry [${e.id}].`,
          });
        } else if (edge.kind === "supports_entries") {
          if (target.status === "disputed" || target.status === "retracted") {
            refFindings.push({
              id: `aud_${idOffset + maxFindings + refFindings.length + 1}`,
              severity: "warning",
              category: "broken_reference",
              title: `[${e.id}] relies on ${target.status} entry [${target.id}]`,
              detail: `Entry [${e.id}] cites [${target.id}] in supports_entries, but [${target.id}] is currently marked "${target.status}".`,
              entry_ids: [e.id, target.id],
              signal_ids: [],
              documents: [...new Set([e.source?.document, target.source?.document].filter((d): d is string => Boolean(d)))],
              suggested_action: `Re-evaluate [${e.id}] after resolving or replacing ${target.status} evidence [${target.id}].`,
            });
          } else if (target.confidence < 0.5) {
            refFindings.push({
              id: `aud_${idOffset + maxFindings + refFindings.length + 1}`,
              severity: "warning",
              category: "broken_reference",
              title: `[${e.id}] relies on low-confidence [${target.id}] (${Math.round(target.confidence * 100)}%)`,
              detail: `Supporting entry [${target.id}] has confidence ${target.confidence.toFixed(2)}, below the 0.50 reliability floor.`,
              entry_ids: [e.id, target.id],
              signal_ids: [],
              documents: [...new Set([e.source?.document, target.source?.document].filter((d): d is string => Boolean(d)))],
              suggested_action: `Corroborate [${target.id}] from a second source or downgrade [${e.id}] confidence.`,
            });
          }
        }
      }
    }
  }

  return { provFindings, refFindings };
}

// ── Orphaned Signal Matcher ───────────────────────────────────────────

function meaningfulTokens(text: string): Set<string> {
  const out = new Set<string>();
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/);
  for (const w of words) {
    if (w.length >= 4 && !SIGNAL_STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

function detectOrphanedSignals(
  entries: Entry[],
  signals: Signal[],
  maxFindings: number,
  idOffset: number,
): AuditFinding[] {
  const activeEntries = entries.filter(e => e.status === "active" || e.status === "disputed");
  const entryTokens = activeEntries.map(e => ({
    entry: e,
    tokens: meaningfulTokens(`${e.label} ${e.content}`),
    addressed: new Set(e.addresses_signals),
  }));

  const findings: AuditFinding[] = [];
  for (const sig of signals) {
    if (sig.status !== "open" && sig.status !== "expired") continue;
    if (sig.priority !== "high" && sig.priority !== "critical") continue;
    if (maxFindings > 0 && findings.length >= maxFindings) break;

    const sigTokens = meaningfulTokens(sig.content);
    if (sigTokens.size < 2) continue;

    const candidates: Array<{ entry: Entry; overlap: number; shared: string[] }> = [];
    for (const item of entryTokens) {
      if (item.addressed.has(sig.id) || item.entry.id === sig.origin_entry) continue;
      const shared: string[] = [];
      for (const tok of sigTokens) {
        if (item.tokens.has(tok)) shared.push(tok);
      }
      const overlap = shared.length / sigTokens.size;
      if (shared.length >= 3 && overlap >= 0.35) {
        candidates.push({ entry: item.entry, overlap, shared });
      }
    }

    if (candidates.length === 0) continue;
    candidates.sort((a, b) => b.overlap - a.overlap || b.entry.confidence - a.entry.confidence);
    const top = candidates.slice(0, 3);

    findings.push({
      id: `aud_${idOffset + findings.length + 1}`,
      severity: sig.priority === "critical" ? "warning" : "info",
      category: "orphaned_signal",
      title: `Unlinked ${sig.priority} signal [${sig.id}] may already be answered`,
      detail: `Signal "${sig.content.slice(0, 110)}" (${sig.status}) shares key terms (${top[0].shared.slice(0, 5).join(", ")}) with ${candidates.length} unlinked entry/entries. Top match: [${top[0].entry.id}] (${Math.round(top[0].overlap * 100)}% overlap).`,
      entry_ids: top.map(c => c.entry.id),
      signal_ids: [sig.id],
      documents: [...new Set(top.map(c => c.entry.source?.document).filter((d): d is string => Boolean(d)))],
      suggested_action: `Review [${top.map(c => c.entry.id).join(", ")}] and link via addresses_signals: ["${sig.id}"] if resolved.`,
      similarity: Number(top[0].overlap.toFixed(3)),
    });
  }

  return findings;
}

// ── Main Deterministic Audit Gate ─────────────────────────────────────

const SEVERITY_RANK: Record<AuditSeverity, number> = { error: 0, warning: 1, info: 2 };

export function auditBlackboard(bb: Blackboard, options: AuditOptions = {}): AuditReport {
  const t0 = performance.now();
  const strict = options.strict ?? false;
  const maxPerCategory = options.maxPerCategory ?? 100;
  const threshold = options.entitySimilarityThreshold ?? 0.78;

  const activeForAudit = bb.entries.filter(e => e.status !== "superseded" && e.status !== "retracted");

  // Collect uncapped findings so summary counts (and topbar chip vs timeline delta bar)
  // are always exact; apply maxPerCategory only to the returned findings[] payload.
  const { findings: entityFindings, clustersChecked } = detectEntityVariances(
    activeForAudit,
    threshold,
    0,
  );
  const { provFindings, refFindings } = detectProvenanceAndRefs(
    bb.entries,
    0,
    entityFindings.length,
  );
  const orphanFindings = detectOrphanedSignals(
    bb.entries,
    bb.signals,
    0,
    entityFindings.length + provFindings.length + refFindings.length,
  );

  const bySev = (arr: AuditFinding[]) => [...arr].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  const allFindings = [
    ...entityFindings,
    ...provFindings,
    ...refFindings,
    ...orphanFindings,
  ].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  const errors = allFindings.filter(f => f.severity === "error").length;
  const warnings = allFindings.filter(f => f.severity === "warning").length;
  const info = allFindings.filter(f => f.severity === "info").length;

  const returnedFindings = (maxPerCategory > 0
    ? [
        ...bySev(entityFindings).slice(0, maxPerCategory),
        ...bySev(provFindings).slice(0, maxPerCategory),
        ...bySev(refFindings).slice(0, maxPerCategory),
        ...bySev(orphanFindings).slice(0, maxPerCategory),
      ]
    : [...allFindings]
  ).sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  // Re-index IDs cleanly after severity sort for deterministic output
  returnedFindings.forEach((f, idx) => { f.id = `aud_${idx + 1}`; });

  const passGate = strict ? errors === 0 && warnings === 0 : errors === 0;
  const runtimeMs = Number((performance.now() - t0).toFixed(2));

  return {
    blackboard_id: bb.id,
    pass_gate: passGate,
    strict,
    runtime_ms: runtimeMs,
    summary: {
      total_entries: bb.entries.length,
      audited_entries: activeForAudit.length,
      total_findings: allFindings.length,
      errors,
      warnings,
      info,
      by_category: {
        entity_variance: entityFindings.length,
        provenance_gap: provFindings.length,
        broken_reference: refFindings.length,
        orphaned_signal: orphanFindings.length,
      },
      entity_clusters_checked: clustersChecked,
    },
    findings: returnedFindings,
  };
}

/**
 * Optionally persist `error` and `warning` audit findings back into the blackboard
 * as idempotent gap entries & signals so agents must resolve them before converging.
 */
export function writeAuditFindingsToBb(
  bb: Blackboard,
  report: AuditReport,
): { addedEntries: Entry[]; addedSignals: Signal[] } {
  const addedEntries: Entry[] = [];
  const addedSignals: Signal[] = [];

  for (const f of report.findings) {
    if (f.severity === "info") continue;
    const tag = `audit:${f.category}`;
    const alreadyExists = bb.entries.some(
      e => e.status === "active" && e.tags.includes(tag) && e.content === `${f.title}: ${f.detail}`,
    );
    if (alreadyExists) continue;

    const entry: Entry = {
      id: genEntryId(),
      type: "gap",
      label: f.title.slice(0, 60),
      content: `${f.title}: ${f.detail}`,
      source: f.documents[0] ? { document: f.documents[0], section: "bb_audit", evidence: f.suggested_action } : null,
      confidence: 1.0,
      status: "active",
      tags: ["bb_audit", tag, `severity:${f.severity}`],
      created_by: "bb_audit",
      iteration: bb.iteration,
      opens_questions: [],
      supports_entries: [...f.entry_ids],
      contradicts_entries: [],
      supersedes_entries: [],
      addresses_signals: [],
    };
    bb.entries.push(entry);
    addedEntries.push(entry);

    if (f.severity === "error") {
      const sigContent = `[bb_audit] ${f.title} — ${f.suggested_action}`;
      const sigExists = bb.signals.some(
        s => s.status === "open" && s.content.toLowerCase() === sigContent.toLowerCase(),
      );
      if (!sigExists) {
        const sig: Signal = {
          id: genSignalId(),
          type: f.category === "entity_variance" ? "contradiction_resolution" : "convergence_gap",
          content: sigContent,
          origin_entry: entry.id,
          priority: "critical",
          status: "open",
          addressed_by: null,
          iteration_created: bb.iteration,
        };
        bb.signals.push(sig);
        addedSignals.push(sig);
      }
    }
  }

  return { addedEntries, addedSignals };
}
