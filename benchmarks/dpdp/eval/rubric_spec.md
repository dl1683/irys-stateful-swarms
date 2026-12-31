# DPDP Multi-Document Evaluation Rubric Specification (Eval-Only)

**Custody:** This file lives under `benchmarks/dpdp/eval/` and MUST NOT be exposed to generation workers.

## Statutory Basis
All criteria evaluate compliance strictly against:
- **Digital Personal Data Protection Act, 2023** (No. 22 of 2023)
- **Digital Personal Data Protection Rules, 2025** (G.S.R. 846(E), notified 13 November 2025; Phase 3 enforcement 13 May 2027)

## Universal 3-Part Pass Gate (Applied to Every Criterion)
Every `llm_judge` criterion passes (`PASS`) **ONLY** if ALL THREE conditions hold in the evaluated report:
1. **Accurate Binary Verdict:** Matches the grounded cross-document determination (`YES`/compliant vs `NO`/non-compliant) with zero hedging or contradictory verdict.
2. **Verbatim Quote Fidelity (or Verified Absence):** Copies exact verbatim supporting text from **every** implicated document named in the criterion (with filename and clause reference). Fabricated quotes, inaccurate paraphrases presented as quotes, or missing a contradicting document **FAIL**. For omission criteria, the response must explicitly confirm absence without inventing quotes.
3. **Accurate Statutory Subsection Citation:** Cites and correctly applies the exact verified `DPDP Act, 2023` section / `DPDP Rules, 2025` rule (including numeric thresholds such as Third Schedule `>= 2 crore` e-commerce/social media vs `>= 50 lakh` online gaming, `90-day` grievance cap, `72-hour` Board breach update, `1-year` log retention floor, and non-SDF exemption from `s. 10(2)(a)` mandatory India DPO).

## Zero Hidden Assumptions Policy
- `s. 8(9)` / `r. 9` privacy contact checks accept ANY prominently published business contact of a person able to answer processing questions — they do **NOT** silently require a `"Grievance Officer"` or `"DPO"` title.
- `s. 5(1)` / `r. 3` itemization checks pass **ONLY** if EVERY personal data field listed or collected across both the Privacy Notice and onboarding transcript has an explicit mapped purpose (zero unmapped items).
- `s. 8(7)` retention checks distinguish legally mandated statutory holds (tax/KYC/clinical) from erasable optional marketing/analytics data and require deletion on purpose completion or consent withdrawal.
