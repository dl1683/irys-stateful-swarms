# QuickKart Marketplace Private Limited — Master Data Processor Agreement & Sub-Processor Schedule

**Document ID:** QK-DPA-2026-03 | **Effective Date:** 1 April 2026 | **Contract Owner:** Legal & Procurement
**Status:** Fully Executed across all listed active processors.

## §1. Parties and Scope
1.1 This Master Data Processor Agreement ("DPA") governs processing of QuickKart customer personal data by each contracted vendor listed in Annex A and Annex B ("Data Processors") solely upon documented written instructions from QuickKart ("Data Fiduciary").
1.2 All Data Processors execute both this Master DPA and a vendor-specific Statement of Work before receiving production credentials.

## §2. Instruction Limitation and Confidentiality
2.1 Each Data Processor shall process personal data exclusively to perform the contracted services specified in Annex A/B and shall not disclose, sell, or repurpose personal data for independent commercial gain.
2.2 Personnel with production access sign individual confidentiality undertakings and complete annual security awareness training.

## §3. Mandatory Security Safeguards Flowdown
3.1 **Contractual Security Mandate:** Every Data Processor agrees in writing to implement and maintain reasonable security safeguards to prevent personal data breach, including:
- (a) AES-256 encryption at rest and TLS 1.3 encryption in transit, with tokenization or masking of payment and mobile identifiers;
- (b) Strict least-privilege access control with phishing-resistant MFA and quarterly privilege reviews;
- (c) Continuous automated log monitoring and anomaly alerting covering all reads, exports, and schema changes;
- (d) Geographically redundant encrypted daily backups with semi-annual restoration drills;
- (e) Retention of processing, security, and access logs in tamper-evident storage for at least 12 months unless instructed otherwise in writing by QuickKart.

## §4. Sub-Processor Approval
4.1 No Data Processor may engage a downstream sub-processor without QuickKart's prior written authorization and equivalent written flowdown of §3 security safeguards.

## §5. Assistance with Data Principal Rights
5.1 Each Data Processor shall support QuickKart within 5 business days in fulfilling customer access, correction, updating, and erasure requests, including confirming erasure from primary databases upon written instruction.

## §6. Audit and Compliance Rights
6.1 QuickKart may request annual SOC 2 Type II or ISO/IEC 27001 certification reports and conduct remote or on-site security audits upon 15 business days' written notice, or immediately following a suspected breach.

## §7. Governing Law and Liability
7.1 This DPA is governed by Indian law. Processor liability caps exclude willful misconduct, unauthorized resale of personal data, and breach of confidentiality obligations. Standard billing disputes are resolved under Net-45 payment terms with quarterly invoice reconciliation.

## §8. Personal Data Breach Notification SLA
8.1 **12-Hour Processor Alert:** Each Data Processor shall notify QuickKart's Security Operations Centre (`secops@quickkart.example`) **within 12 hours of detecting or confirming any actual or suspected personal data breach**, supplying affected table names, record counts, timestamps, root-cause indicators, and immediate containment actions taken.
8.2 Each Data Processor shall preserve forensic artifacts and cooperate with QuickKart's regulatory filings without delay.

## §9. Termination and Data Return
9.1 Upon termination of a Statement of Work, each Data Processor shall export customer records in structured JSON/CSV format to QuickKart and securely erase residual production copies within 30 calendar days, issuing a signed deletion certificate.

## Annex A — Infrastructure & Fulfilment Processors (Executed DPAs)
| Processor Legal Name | Country | Services Performed | Personal Data Shared | DPA Signed Date | Security Clause §3 |
| --- | --- | --- | --- | --- | --- |
| SwiftHaul Logistics Pvt Ltd | India | Parcel routing, doorstep delivery, reverse pickup | Full name, mobile number, delivery address | 18 Feb 2026 | Executed & Active |
| CloudNest Hosting Pvt Ltd | India | Primary database hosting, CDN, encrypted backups | Encrypted account, address, and order tables | 11 Jan 2026 | Executed & Active |

## Annex B — Marketing & Profiling Processor (Executed DPA)
| Processor Legal Name | Country | Services Performed | Personal Data Shared | DPA Signed Date | Security Clause §3 |
| --- | --- | --- | --- | --- | --- |
| **PulseGrid Marketing Pvt Ltd** | India | Ad-profiling, lookalike audience scoring, remarketing segment builds | **Mobile number (hashed/raw match), order history, SKU categories, device advertising ID** | 04 Mar 2026 | Executed & Active |

## §10. Service Credits & Change Control
10.1 Scheduled maintenance windows occur on alternate Sundays from 02:00 to 04:30 IST with 72 hours' prior email notification to QuickKart Infrastructure Operations. Emergency security patches require immediate post-deployment incident summaries.
10.2 Quarterly business reviews track uptime percentages, ticket turnaround times, and API error budgets. All commercial fee schedules and annual volume tiers remain confidential under the Master Services Agreement.
