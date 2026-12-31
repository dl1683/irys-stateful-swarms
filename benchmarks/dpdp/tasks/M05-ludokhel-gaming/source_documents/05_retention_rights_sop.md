# LudoKhel Interactive — Retention, Breach, Grievance & Rights SOP

**Document ID:** LK-SOP-2026-08 | **Owner:** Privacy Operations & Trust | **Effective Date:** 1 October 2026

## §1. Scope
1.1 Internal operational standard covering account dormancy, post-closure retention, log archives, breach reporting, grievance SLAs, access disclosures, and nomination support.

## §2. Privacy Contact Ownership
2.1 **Rohan Deshmukh**, Privacy Operations Lead (**privacy-desk@ludokhel.example**), owns escalated privacy inquiries and coordinates cross-team responses.

## §3. Retention & Inactivity Purge Schedules
3.1 **Inactive Account Retention:** *"Internal Legal notes state: **'The 3-year inactivity erasure rule only covers platforms above 2 crore registered users, so LudoKhel (65 lakh users) retains inactive player accounts indefinitely with no 48-hour prior warning notification.'**"*
3.2 **Post-Closure Chat & Matchmaking Logs:** Even after a player closes their account and gameplay purposes end, **in-game chat transcripts and matchmaking logs are retained for 4 years post-account-closure for internal product benchmarking, with no statutory or tax law requirement mandating retention.**
3.3 **Server Access, Fraud-Event & Traffic Logs:** Under platform security policy, LudoKhel retains server access logs, authentication events, fraud-event logs, and traffic metadata for **15 months** (`456 days`) prior to secure purge.

## §4. Escalated Grievance Resolution Cap
4.1 Routine account-unlock tickets close within 5 business days.
4.2 **Escalated Privacy Grievances:** For any escalated privacy grievance involving anti-fraud blocks or gameplay telemetry, **the operational SLA is set to 120 calendar days from receipt**.

## §5. Breach Notification Playbook
5.1 **Board Reporting Schedule:** This SOP **omits any requirement for an immediate initial intimation or 72-hour detailed update to the Data Protection Board of India**, stating only that Legal will *"submit a summary report to the Board within 15 days after technical remediation completes."*
5.2 **Player / Data Principal Notice:** For every confirmed personal data breach affecting player records, Trust & Safety dispatches **without-delay plain-language notices via both in-app alert and email to each affected player**, detailing nature, consequences, and protective steps.

## §6. Data Principal Access Output & Nomination
6.1 **Hardcoded Access Export Processor List:** Export packages generated for data-access requests disclose only `ByteArena Cloud Pvt Ltd` and `PaySprint Gaming Escrow Pvt Ltd` and include no additional risk-scoring API vendor.
6.2 **Nomination Workflow:** Verified player nominations registered under `Settings > Privacy > Nomination` are maintained in an encrypted ledger allowing the nominee to exercise Data Principal rights upon proof of death or incapacity.

## §7. Internal Governance & Training
7.1 Support, Trust & Safety, and Game Backend engineers complete semi-annual training on anti-fraud escalation, masked PII handling, and incident bridge coordination.
7.2 Automated lifecycle jobs emit daily completion metrics to InfoSec monitoring dashboards, alerting on-call engineers if any scheduled archive or deletion task fails consecutively.
7.3 Quarterly change-control audits verify that production table schemas align with registered retention classifications inside the internal Data Inventory.
7.4 Revision summaries, approval dates, and policy owners are recorded inside the Governance Repository after dual sign-off by Legal and Privacy Operations.
