# KisanBazaar Agri-Trade — Retention, Breach, Grievance & Rights SOP

**Document ID:** KB-SOP-2026-07 | **Owner:** Data Privacy Office & InfoSec | **Effective Date:** 1 October 2026

## §1. Scope
1.1 Internal operational standard covering retention partitioning, log archives, breach playbooks, privacy contact ownership, grievance SLAs, access requests, and nominations.

## §2. Third Schedule Applicability Note
2.1 Dormant commercial accounts remain stored in inactive archives without an automated 3-year inactivity deletion job.

## §3. Internal Employment Scope
3.1 HR processes employee payroll, PF numbers, and warehouse-badge access records strictly for legitimate employment purposes. Optional employee wellness surveys stay logically separated and require unchecked opt-in consent.

## §4. Retention, Erasure & Log Archives
4.1 **Withdrawal-Triggered Erasure Commitment:** Upon consent withdrawal or purpose completion, primary databases delete optional analytics and marketing bulletin profiles within **7 calendar days**, and SOP policy instructs downstream processors to erase matching copies promptly.
4.2 **Statutory GST Archives:** Completed GST tax invoices and escrow settlement ledgers are cleanly segregated in read-only fiscal storage for **8 years** solely to comply with tax legislation.
4.3 **Audit & Traffic Logs:** Platform SIEM, API access, traffic metadata, and security logs are retained in immutable storage for **15 months** (`456 days`), in automated archival storage.

## §5. Breach Notification Playbook
5.1 Alerts fed by the 24-hour processor SLA trigger immediate triage. Upon becoming aware of a personal data breach, Legal & InfoSec commit to:
- **Without-delay plain-language notices** via email and SMS to **each affected Data Principal** explaining breach nature, extent, timing, consequences, mitigation steps, and protective guidance; and
- **Without-delay initial intimation to the Data Protection Board of India** plus a **detailed follow-up report within 72 hours**.

## §6. Privacy Contact & Grievance SLA
6.1 **Kavita Rao**, Data Privacy Lead (**privacy@kisanbazaar.example**), coordinates privacy questions and escalations for internal tracking.
6.2 **Grievance Resolution SLA:** Privacy grievances are tracked and resolved within **45 calendar days** of receipt.

## §7. Data Principal Access Request & Nomination Procedures
7.1 **Data Summary & Correction:** Verified users receive a structured JSON/CSV summary of their personal data and may trigger inline correction or erasure requests.
7.2 **Confidentiality Block on Processor Identities:** *"To protect commercial vendor agreements, **Support staff must NEVER disclose the legal names of third-party Data Processors (such as `AgriCloud Analytics Pvt Ltd` or `MandiPay Escrow Pvt Ltd`) to users responding to data-access requests, citing vendor confidentiality.**"*
7.3 **Nomination Fulfillment:** Verified nominations (`NOM-KB-XXXX`) submitted in `Settings > Privacy > Nomination` remain active in an encrypted ledger allowing the nominee to invoke access, correction, and erasure rights upon death or incapacity.

## §8. Training, Audits & Change Control
8.1 All KisanBazaar operations, HR, support, and engineering personnel complete annual privacy-governance training covering employment data boundaries, breach escalation, and access-request handling.
8.2 Quarterly tabletop exercises test the 24-hour processor breach alert intake, Data Principal notice drafting, and 72-hour regulatory update template preparation.
8.3 Production schema additions require Privacy Office sign-off and updated catalog tagging prior to release deployment.

## §9. Incident Log Archiving & Escalation Contacts
9.1 Tabletop drill reports, corrective-action trackers, and quarterly restoration certificates are stored inside the internal Governance Repository for review during annual statutory compliance audits.
9.2 Escalation contact rosters for Finance, HR, Legal, and Infrastructure Engineering are verified prior to each quarterly readiness cycle.
