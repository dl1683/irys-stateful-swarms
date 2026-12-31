# QuickKart Marketplace Private Limited — Retention, Breach, Grievance & Rights SOP

**Document ID:** QK-SOP-2026-07 | **Owner:** Privacy Operations & InfoSec | **Last Reviewed:** 28 October 2026
**Classification:** Internal Operational Procedure (Mandatory for Engineering, Support & Legal).

## §1. Purpose and Scope
1.1 This Standard Operating Procedure translates QuickKart's external privacy commitments into internal engineering retention schedules, breach response playbooks, grievance SLAs, and Data Principal request fulfillment templates.
1.2 All database tables tagged `customer_pii` must register a retention rule in the Data Inventory Catalog prior to production deployment.

## §2. Backup Operations & Disaster Recovery
2.1 Production databases run automated snapshots every 6 hours inside dual availability zones in Mumbai and Hyderabad. Recovery Time Objective (RTO) is 2 hours; Recovery Point Objective (RPO) is 15 minutes. Restore tests execute on the first Sunday of each quarter and are signed off by Infrastructure Engineering.

## §3. Data Retention & Purge Schedules
3.1 **Inactive Account Purge Rule:** Customer accounts with zero login, order, or affirmative engagement activity are purged automatically by the nightly lifecycle job **after 5 years (1,825 days) of continuous inactivity**. The lifecycle job sends **no prior email, SMS, or in-app warning notification to the account holder before deletion**.
3.2 **Post-Order Wishlists & Browsing Cohorts:** Even after an order is completed, refunded, or cancelled and no longer serves any fulfilment purpose, **promotional wishlists and browsing-cohort profiles are retained for an additional 36 months post-order solely for optional seasonal campaign analytics**, with no statutory or tax law mandate requiring that retention.
3.3 **Statutory Tax & GST Records:** Completed GST tax invoices, credit notes, and settlement ledgers are archived in read-only fiscal storage for **8 years** from the end of the financial year solely to satisfy GST and Income Tax Act audit obligations.
3.4 **Access, Traffic & Security Logs:** Due to cloud object-storage cost optimization approved in Q2 2026, **all API access logs, authentication logs, traffic metadata, and security audit logs containing personal identifiers are automatically purged after 180 days (6 months).**

## §4. Access Control & Internal Escalation Matrix
4.1 Support executives view masked mobile numbers (`XXXXXX4821`) and city/state only. Full delivery addresses are unmasked only for active shipments awaiting doorstep handover and expire 72 hours post-delivery.
4.2 Engineering production reads require time-bound break-glass tickets approved by an on-call Engineering Manager and expire automatically after 4 hours.

## §5. Vendor Governance Reviews
5.1 Annual vendor security reviews verify SOC 2 Type II or ISO 27001 validity, penetration-test closure summaries, and MFA enforcement across all active processors. Non-critical SLA credits are tracked quarterly by Vendor Management.

## §6. Breach Notification & Grievance Redressal Playbook
6.1 **Incident Intake:** Alerts received from internal SIEM tools or from a Data Processor under the 12-hour DPA alert SLA open a `SEV-1` Privacy Incident Bridge within 60 minutes.
6.2 **Data Protection Board Reporting:** Upon becoming aware of a personal data breach, Legal & InfoSec transmit an **initial breach intimation to the Data Protection Board of India without delay** (describing nature, extent, timing, and likely impact), followed by a **detailed updated report to the Board within 72 hours** of becoming aware of the breach.
6.3 **Customer / Data Principal Notification:** Affected customers are **notified within 30 calendar days inside a generic monthly service digest email** that summarizes resolved platform incidents alongside product updates.
6.4 **Privacy Contact Consistency:** All escalated privacy tickets route to **Priya Nair**, Privacy Contact Lead (**privacy@quickkart.example**), who oversees resolution coordination with Engineering and Legal.
6.5 **Grievance Resolution SLA:** Customer privacy grievances are logged with a unique ticket ID, acknowledged within 48 business hours, and resolved within **45 calendar days** of receipt. Tickets exceeding Day 35 auto-escalate to the General Counsel.

## §7. Data Principal Access Request (`s. 11`) Fulfillment Template
7.1 Automated export jobs compile the customer's stored profile fields, order summary, and active consent states within 7 business days of identity verification.
7.2 **Hardcoded Shared-Processor Disclosure Block in Export Template:**
> *"Your personal data has been shared with the following contracted Data Processors: (1) SwiftHaul Logistics Pvt Ltd (India) — delivery fulfilment; (2) CloudNest Hosting Pvt Ltd (India) — cloud hosting and backups."*

## §8. Document Control & Training Cadence
8.1 New Engineering, Support, and Marketing hires complete mandatory Privacy Operations onboarding within 15 business days of joining, followed by an annual refresher assessment requiring a minimum score of 85%.
8.2 Schema changes introducing new customer attributes require a Privacy Engineering review ticket before migrating into production databases. Revision history is archived in the internal Governance Wiki under quarterly change logs.
