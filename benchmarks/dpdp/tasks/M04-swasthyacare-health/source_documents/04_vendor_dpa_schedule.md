# SwasthyaCare Telehealth — Master Data Processor Agreement & Schedule

**Document ID:** SC-DPA-2026-04 | **Effective Date:** 1 April 2026 | **Owner:** Legal & Clinical InfoSec

## §1. Executed Data Processor Agreements
1.1 SwasthyaCare maintains signed, active Master Data Processor Agreements with all three vendors listed in Annex A:
- **DiagnoSync Labs Pvt Ltd** (India) — home sample collection, laboratory testing, and PDF report creation.
- **MedRelay Cloud Pvt Ltd** (India) — EHR cloud hosting, encrypted database storage, and appointment scheduling engine.
- **PulseAlert SMS Pvt Ltd** (India) — transactional OTP and sample-pickup SMS dispatch.

## §2. Security Safeguards Flowdown Clause
2.1 Every executed DPA binds the processor in writing to implement:
- (a) AES-256 encryption at rest and TLS 1.3 encryption in transit with field-level tokenization for `mobile` and `upi_token`;
- (b) Strict role-based least-privilege access control with hardware MFA;
- (c) Continuous automated security log monitoring and alerting;
- (d) Encrypted geo-redundant daily backups with semi-annual recovery drills.

## §3. Security, Traffic & Audit Log Retention
3.1 **18-Month Log Retention Clause:** All three Data Processors are contractually required to retain API access logs, authentication logs, traffic metadata, and security audit logs in tamper-evident storage for **18 months** (`548 days`) prior to secure purge.

## §4. Incident Reporting SLA
4.1 Each processor notifies SwasthyaCare within 12 hours of confirming any suspected or actual personal data breach involving patient records.

## §5. Commercial & Legal Terms
5.1 Standard SLA uptime is 99.95% monthly. Invoices settle Net-30 in INR. Governed by Indian law with Bengaluru jurisdiction.

## Annex A — Active Data Processors
| Processor Legal Name | Role | Country | Executed DPA & §2 Safeguards | Log Retention |
| --- | --- | --- | --- | --- |
| DiagnoSync Labs Pvt Ltd | Lab testing & PDF report generation | India | Executed & Active | 18 months |
| **MedRelay Cloud Pvt Ltd** | **EHR & appointment DB cloud hosting** | India | Executed & Active | 18 months |
| PulseAlert SMS Pvt Ltd | Transactional OTP & pickup SMS | India | Executed & Active | 18 months |

## §6. Service Levels & Change Control
6.1 Scheduled database maintenance takes place during low-traffic Sunday windows (02:00–04:30 IST) with 72 hours' prior notice. Emergency security patches require immediate post-deployment verification reports.
6.2 Vendor support staff operate strictly over encrypted VPN bastions with time-limited session recordings retained for security audits.
6.3 Annual compliance reviews gather SOC 2 Type II or ISO 27001 attestation reports, NABL laboratory accreditation renewals, and penetration-test remediation confirmations.

## §7. Sub-Processor Notification & Insurance
7.1 Vendors maintain commercial cyber-liability coverage proportionate to diagnostic data volumes and notify SwasthyaCare in writing 30 days ahead of replacing any approved infrastructure sub-processor.
7.2 Quarterly service reviews track API latency budgets, courier lab-sample cold-chain compliance, and support escalation response averages.
