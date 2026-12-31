# KisanBazaar Agri-Trade — Master Data Processor Agreement & Schedule

**Document ID:** KB-DPA-2026-06 | **Effective Date:** 1 June 2026 | **Owner:** Legal & Procurement

## §1. Executed Data Processor Agreements
1.1 KisanBazaar holds signed, active Master Data Processor Agreements with both active processors:
- **AgriCloud Analytics Pvt Ltd** (India) — cloud hosting, warehouse analytics dashboards, and cold-archive backup storage.
- **MandiPay Escrow Pvt Ltd** (India) — B2B escrow ledger and supplier bank settlement payouts.

## §2. Security Safeguards Flowdown Clause
2.1 Both executed DPAs incorporate mandatory contractual security safeguards covering:
- (a) AES-256 encryption at rest, TLS 1.3 in transit, and tokenization of bank account identifiers;
- (b) Strict least-privilege access controls with hardware MFA;
- (c) Automated security monitoring, anomaly alerting, and encrypted daily backups.

## §3. Processing & Security Log Retention
3.1 Both processors contractually retain API access logs, authentication logs, traffic metadata, and security audit logs in tamper-evident storage for **15 months**.

## §4. Breach Notification SLA
4.1 Each Data Processor must notify KisanBazaar's Security Desk **within 24 hours** of becoming aware of any suspected or actual personal data breach, supplying forensic logs and containment actions to feed immediate principal notice and 72-hour Board reporting.

## §5. Cold-Archive Rollover Exception
5.1 **Annual Batch-Only Processor Purge:** *"Notwithstanding withdrawal-triggered erasure requests transmitted by KisanBazaar under internal SOP timelines, **residual optional analytics and backup copies stored at `AgriCloud Analytics Pvt Ltd` are purged ONLY during annual cold-archive rollover every March**, with no on-demand withdrawal-triggered erasure cascade within the same quarter."*

## Annex A — Active Data Processors
| Processor Legal Name | Role | Country | Executed DPA & Safeguards | Log Retention |
| --- | --- | --- | --- | --- |
| **AgriCloud Analytics Pvt Ltd** | Cloud hosting, analytics & cold archives | India | Executed & Active | 15 months |
| **MandiPay Escrow Pvt Ltd** | Escrow ledger & payout settlement | India | Executed & Active | 15 months |

## §6. Commercial Terms & Annual Assurance
6.1 Standard uptime commitment is 99.95% monthly excluding scheduled Sunday maintenance (02:00–04:00 IST) notified 72 hours prior. Invoices settle Net-30 in INR against digital GST bills.
6.2 Both contracted vendors supply annual SOC 2 Type II or ISO/IEC 27001 attestation reports and complete annual KisanBazaar security questionnaires covering encryption, MFA, and backup restore testing.
6.3 All contractual disputes are governed by Indian law with exclusive venue at Nashik, Maharashtra.

## §7. Change Control & Termination Assistance
7.1 Deprecated webhook schemas require 90 days' advance notice with backward-compatible payload guides. Upon contract termination, vendors deliver structured JSON/CSV exports within 30 calendar days and provide signed decommission certificates for live compute volumes.
7.2 Quarterly account reviews reconcile API throughput SLAs, billing credits, and active IP allowlists across production clusters.
