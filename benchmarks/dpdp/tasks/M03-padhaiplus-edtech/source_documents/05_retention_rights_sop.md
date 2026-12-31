# PadhaiPlus Learning Private Limited — Retention, Breach, Rights & Grievance SOP

**Document ID:** PP-SOP-2026-06 | **Owner:** Compliance & Trust Team | **Effective Date:** 1 September 2026

## §1. Scope
1.1 This SOP defines PadhaiPlus's internal procedures for log retention, account deletion, Data Principal requests, breach reporting, nomination records, and grievance redressal.

## §2. Support Desk Operations
2.1 Classroom audio tickets are routed first to Academic Operations; technical streaming glitches go to Video Engineering within 2 hours during live school hours.

## §3. Third Schedule Assessment Note
3.1 Dormant student accounts remain archived without an automated 3-year inactivity deletion job while institutional or parent links remain open.

## §4. Privacy Contact & Grievance SLA
4.1 **Meera Iyer**, Compliance Manager (**privacy@padhaiplus.example**), manages escalated privacy questions and compliance coordination.
4.2 **Grievance Resolution Period:** All privacy grievances are tracked in Jira Privacy Desk and resolved within **30 calendar days** of receipt.

## §5. Student Record Deletion & Log Retention
5.1 **Student Record Deletion:** Upon consent withdrawal or student account closure, Engineering deletes the student's profile row and live-class attendance records from PadhaiPlus's primary PostgreSQL database within 10 business days. Downstream analytics handling remains governed by each vendor's executed Master DPA.
5.2 Financial tuition invoices are kept separately for 8 years under applicable tax statutes.
5.3 **Security & Processing Log Retention:** Authentication logs, API traffic metadata, teacher/admin access logs, and security audit logs are archived in immutable object storage for **14 months** before automated expiry.

## §6. Data Principal Rights (`s. 12`) Request Routing
6.1 **Erasure Request Routing:** Support Agents are instructed to **reject direct erasure requests submitted by individual parents or students and accept erasure requests ONLY when initiated by an authorized School Administrator account**, blocking direct parent/student exercise of erasure rights.
6.2 **Nomination Handling:** Validated nominations submitted via `Settings > Privacy > Nomination` are stored in an encrypted registry (`NOM-PP-XXXX`), enabling the verified nominee to invoke access, correction, updating, and erasure rights under the Act upon receipt of proof of death or incapacity.

## §7. Breach Notification Playbook
7.1 **Data Protection Board Reporting:** InfoSec and Legal transmit an initial breach intimation to the Data Protection Board of India without delay, followed by a detailed updated report to the Board within **72 hours** of becoming aware of a personal data breach.
7.2 **External User Communications:** Communications to external users following a security incident are decided ad hoc by executive management after full remediation closes; this SOP specifies no advance user-notification SLA or plain-language notice template.

## §8. Annual Policy Review & Training
8.1 All PadhaiPlus support specialists, academic coordinators, and backend engineers complete annual data-protection training covering ticket-redaction practices, MFA hygiene, and escalation routing.
8.2 Tabletop incident simulations are conducted semi-annually involving Legal, Video Engineering, and Academic Operations to confirm contact trees remain current.
8.3 Any new vendor SDK proposed for integration into Android or iOS builds requires an Architecture Review ticket and InfoSec sign-off prior to release branching.
