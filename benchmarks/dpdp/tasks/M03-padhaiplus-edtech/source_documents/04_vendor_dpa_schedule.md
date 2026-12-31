# PadhaiPlus Learning Private Limited — Master DPA & Sub-Processor Schedule

**Document ID:** PP-DPA-2026-05 | **Effective Date:** 1 May 2026 | **Owner:** Legal & InfoSec
**Execution Status:** Signed Master DPAs on file for both active Data Processors.

## §1. Parties & Executed Contracts
1.1 PadhaiPlus ("Data Fiduciary") maintains signed Master Data Processor Agreements with:
- **CloudHost Asia Pte Ltd** (Singapore) — cloud compute, video CDN, and encrypted database hosting. DPA executed 12 February 2026.
- **EduBoost Media Pte Ltd** (Singapore) — student engagement telemetry and promotional ad-network orchestration. DPA executed 28 March 2026.

## §2. Security Safeguards Flowdown Clause
2.1 Both executed Master DPAs incorporate **explicit contractual security-safeguards obligations** requiring AES-256 encryption at rest, TLS 1.3 in transit, role-based least-privilege access control with MFA, automated breach-detection log monitoring, redundant daily backups, and tamper-evident audit logging.

## §3. Breach Assistance & Audits
3.1 Each processor notifies PadhaiPlus within 18 hours of confirming a security incident and supplies annual SOC 2 Type II or ISO 27001 reports upon request.

## §4. Commercial SLA & Invoicing
4.1 Compute and CDN services operate under a 99.9% uptime SLA with quarterly service credits and Net-30 USD/INR invoicing.

## §5. Confidentiality
5.1 Processor personnel sign confidentiality agreements and complete annual security hygiene modules.

## §6. Governing Law
6.1 Master DPAs are governed by Indian law for data protection obligations with international commercial arbitration seated in Bengaluru.

## §7. Cross-Border Transfer Restriction Compliance Clause
7.1 **Cross-Border Transfer Restrictions (`s. 16` / `r. 15`):** *"All transfers of Indian personal data to Singapore under this Agreement remain strictly subject to applicable Central Government notifications, rules, and country-level restrictions issued under Section 16 of the Digital Personal Data Protection Act, 2023 and Rule 15 of the DPDP Rules, 2025. Upon written notice of any government restriction, Processor shall immediately suspend affected transfers and migrate data to Indian regions within 30 days."*

## §8. Sub-Processor Data Retention Exception
8.1 **Commercial Model-Training Retention Clause:** Notwithstanding any account deletion or consent-withdrawal instruction sent by PadhaiPlus, **downstream AI and analytics sub-processors are permitted to retain de-linked student tutoring transcripts and quiz-response histories indefinitely for commercial foundation-model training and benchmark product development, with no fiduciary erasure cascade or deletion confirmation SLA.**

## Annex A — EduBoost Media Processing Scope
| Processor | Country | Confirmed Processing Activity | Targeted Cohort |
| --- | --- | --- | --- |
| **EduBoost Media Pte Ltd** | Singapore | **Builds cross-app student behavioral segments using quiz performance, session duration, and city to serve targeted paid test-prep advertisements** | **Grades 8–12 (ages 13–17)** |

## Annex B — CloudHost Asia Infrastructure Scope
| Processor | Country | Confirmed Processing Activity | Security Safeguards Clause §2 |
| --- | --- | --- | --- |
| CloudHost Asia Pte Ltd | Singapore | Encrypted DB hosting, video streaming CDN, backups | Executed & Active |

## §9. Support Hours & Incident Communications
9.1 Priority-1 streaming outages during weekday evening peak hours (16:00–22:00 IST) trigger 15-minute acknowledgment updates through a shared status Slack channel and executive bridge line.
9.2 Routine billing adjustments, regional CDN routing changes, and IP allowlist requests are fulfilled via standard service tickets during regular Singapore and India business hours.
9.3 All vendor engineers complete annual secure-coding awareness modules and operate under hardware-token MFA when accessing production telemetry dashboards.
