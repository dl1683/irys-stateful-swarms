# DPDP Multi-Document Compliance Benchmark (`benchmarks/dpdp/`)

A **multi-document, cross-referenced benchmark** for India's **Digital Personal Data Protection Act, 2023 (No. 22 of 2023)** and **DPDP Rules, 2025 (G.S.R. 846(E), notified 13 November 2025)**, wired cleanly into `src.evals.EvalAdapter` (`LocalEvalAdapter`) with **zero `src/` modifications** and strict generation-vs-eval custody separation.

## Overview
- **6 synthetic enterprise matters × 5 cross-linked documents = 30 documents** (~16,361 words total; 2,400–3,828 words per matter; 414–869 words per document)
- **90 bespoke binary criteria** (15 unique criteria per matter — no repeated 13-item checklist)
- **100% synthetic data** (zero real company names, zero real PII, `.example` domains only)
- **Strict multi-document grounding:** 74/90 criteria (82.2%) require synthesizing 2+ documents; zero spoiler notes or filename hints inside source documents
- **Balanced ground truth:** 48 YES (53.3%) / 42 NO (46.7%); all 9 check families contain both YES and NO cases

## Document Bundle per Matter
Each matter under `tasks/<matter_id>/source_documents/` contains 5 realistic enterprise documents:
1. `01_privacy_notice.md` — Public-facing Privacy Notice
2. `02_terms_of_service.md` — Terms of Service / Platform Profile & Indian Registered User Scale
3. `03_consent_flow_transcript.md` — In-App / Web Onboarding, Consent & Settings UI Transcript
4. `04_vendor_dpa_schedule.md` — Master Data Processor Agreement & Sub-Processor Schedule
5. `05_retention_rights_sop.md` — Internal Retention, Breach, Grievance & Rights SOP

## Matters Summary
| Matter ID | Sector & Scale | Docs | Words | Primary Cross-Doc Findings |
| --- | --- | ---: | ---: | --- |
| `M01-quickkart-retail` | E-commerce (`2.4 Cr` users, non-SDF) | 5 | 3,819 | Pre-consent `AdPulse` SDK & pre-ticked box vs notice; ToS deemed consent; `5-yr`/no-warning vs Third Schedule `3-yr`/48h; `180d` log purge; omitted `PulseGrid` processor |
| `M02-paisasaathi-wealth` | Digital wealth fintech (`18 lakh`, non-SDF) | 5 | 2,718 | Unmapped `IMEI`/`contact list hash`; 1-tap opt-in vs signed PDF withdrawal; blanket `8-yr` hold on optional tables; `7-bd` DPA breach SLA vs `72h` Board report; `90d` processor logs |
| `M03-padhaiplus-edtech` | K-12 EdTech (`12 lakh`, minors <18, non-SDF) | 5 | 2,558 | Vague non-itemized notice; self-declared minor tickbox; `EduBoost` tracking Grade 8–12; indefinite model-training retention; school-admin gate on erasure; missing `r. 7(1)` notice |
| `M04-swasthyacare-health` | Telehealth (`9 lakh`, non-SDF) | 5 | 2,427 | 1-tap UI toggle vs registered-post notice; ToS extinguishing rights on death vs nomination SOP; `Rs 50k`/quarterly breach notice; unassigned privacy contact; omitted `MedRelay` |
| `M05-ludokhel-gaming` | Online gaming (`65 lakh`, non-SDF) | 5 | 2,418 | Misapplied `2 Cr` threshold (gaming is `50 lakh`); `120d` escalated grievance SLA; unsigned `ShieldCheck` DPA; English-only consent UI; `14–17` free-play ads; valid `s. 8(9)` contact |
| `M06-kisanbazaar-b2b` | Mostly-compliant B2B agri (`85,000`, non-SDF) | 5 | 2,421 | Anti-bias control (13 YES / 2 NO): proper `s. 7(i)` HR scope & bifurcated erasure, plus 2 subtle gaps (`s. 11(1)` processor-name NDA block & annual-March `AgriCloud` cold-archive purge) |

## Custody Separation & Directory Layout
```text
benchmarks/dpdp/
  adapter.py               # DPDPEvalAdapter(LocalEvalAdapter) entry point
  baseline_heuristic.py    # Single-doc keyword baseline (headroom check)
  manifest.json            # Standard irys manifest referencing LocalEvalAdapter
  eval/                    # Eval-only artifacts (never exposed to generation)
    gold_labels.json       # Gold verdicts, required_docs, statutory anchors, verbatim quotes
    rubric_spec.md         # 3-part verbatim-quote + statutory-citation pass gate
  tasks/<matter_id>/
    task.json              # Instructions, deliverables, scorer="llm_judge", 15 criteria
    source_documents/      # Strictly the 5 raw enterprise documents (01..05)
```

## Running with `EvalAdapter` / CLI
```bash
# Via standardized EvalAdapter CLI (local adapter):
irys eval local --root benchmarks/dpdp --output results/dpdp --worker-model <model> --score --judge-model <judge>

# Via deterministic verification suite:
python -m pytest tests/test_dpdp_benchmark.py -v

# Check single-document heuristic headroom:
python benchmarks/dpdp/baseline_heuristic.py
```

## Statutory Grounding Policy
Every criterion description enforces a 3-part pass gate:
1. Accurate binary compliance verdict (`YES`/`NO`).
2. Verbatim quote fidelity from every implicated document (or verified absence without fabricated quotes).
3. Exact `DPDP Act, 2023` / `DPDP Rules, 2025 (G.S.R. 846(E))` section/rule citation and threshold application.
