# SwasthyaCare Telehealth — Retention, Breach, Grievance & Rights SOP

**Document ID:** SC-SOP-2026-09 | **Owner:** Clinical Compliance & InfoSec | **Effective Date:** 1 October 2026

## §1. Scope
1.1 Internal operational standard covering retention partitioning, log archives, breach reporting, nomination handling, contact ownership, and grievance SLAs.

## §2. Third Schedule Applicability Note
2.1 Dormant patient accounts remain stored in inactive read-only archives without an automated 3-year inactivity deletion rule.

## §3. Data Retention & Partitioned Erasure
3.1 **Clinical & Tax Records:** Doctor consultation prescriptions, diagnostic test ledgers, and GST invoices are segregated inside a statutory clinical archive retained strictly as required by clinical-establishment and tax laws (7 to 8 years).
3.2 **Optional Marketing & Reminder Tables:** Separate from clinical archives, optional wellness newsletter profiles, campaign tags, and appointment-reminder preferences are **automatically erased within 10 calendar days** of consent withdrawal or when the engagement purpose ends.
3.3 **Processing & Security Logs:** Internal platform SIEM and audit logs are retained in immutable storage for **18 months** before expiry.

## §4. Access & Clinical Privacy Controls
4.1 Customer-care executives cannot open `prescription_image` or `lab_report_pdf` objects without an explicit patient-authorized diagnostic escalation ticket expiring after 2 hours.

## §5. Digital Nomination Workflow
5.1 Patients may nominate an individual via `Settings > Privacy > Nominee` to exercise access, correction, and erasure rights in the event of death or incapacity, consistent with statutory nomination rules.

## §6. Data Principal Access Request Export
6.1 Automated patient access exports list `DiagnoSync Labs Pvt Ltd` and `PulseAlert SMS Pvt Ltd`, and do not include any cloud infrastructure hosting provider beyond those two named vendors.

## §7. Breach Notification Playbook
7.1 **Data Protection Board Reporting:** Upon becoming aware of any personal data breach, Clinical Compliance submits an **initial breach intimation to the Data Protection Board of India without delay** and a **detailed follow-up report to the Board within 72 hours**.
7.2 **Affected Patient Notification Threshold:** Internal guidance directs Support **to notify affected patients ONLY if verified direct financial loss exceeds Rs 50,000, bundled inside the next quarterly newsletter email**—withholding timely notice for smaller or non-financial clinical data breaches.

## §8. Privacy Contact & Grievance SLA
8.1 **Privacy Contact Assignment:** *"A dedicated privacy contact email address, phone line, and accountable privacy contact person have **not yet been designated or assigned prior to commercial launch.**"*
8.2 **Diagnostic-Dispute Grievance Cap:** While routine complaints aim for 30 days, **any privacy grievance linked to a diagnostic report dispute is assigned an operational SLA of 110 calendar days** from receipt.

## §9. Operational Training & Quality Audits
9.1 Clinical support staff and software engineers complete quarterly privacy-hygiene refreshers emphasizing masked contact views, prescription confidentiality, and incident-escalation timelines.
9.2 Database migration tickets affecting patient records undergo peer review by Clinical Compliance and InfoSec before deployment to production clusters.
9.3 Quarterly restore tests verify recoverability of clinical archives within published recovery time objectives across primary and secondary Indian cloud regions.
