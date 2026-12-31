# PaisaSaathi Wealth Technologies — Retention, Breach, Grievance & Rights SOP

**Document ID:** PS-SOP-2026-08 | **Owner:** Risk Operations & Legal | **Effective Date:** 1 October 2026

## §1. Governance Objective
1.1 This internal SOP governs PaisaSaathi's retention lifecycle, incident response SLAs, withdrawal workflow, grievance timelines, and access-request packaging.

## §2. Marketing Consent Withdrawal Handling
2.1 **Signed PDF Requirement:** Support agents are instructed **not to accept** in-app clicks, chat messages, or plain email replies to revoke optional marketing consent.
2.2 Agents may suppress promotional campaigns **only after receiving a manually signed and scanned PDF of Form PS-WD-09** sent to `withdraw@paisasaathi.example` and matching the signature against the customer's KYC file.

## §3. Access & Operational Hygiene
3.1 Internal admin dashboards require corporate SSO and hardware security keys. Quarterly access recertifications are archived in the Risk Ops tracker.

## §4. Retention & Statutory Hold Schedules
4.1 **KYC & Tax Records:** Core identity verification documents, signed mandates, PAN records, and contract notes are retained for **8 years** post-relationship closure pursuant to PMLA, SEBI, and Income Tax Act obligations.
4.2 **Blanket 8-Year Hold on Optional Marketing Tables:** Rather than partitioning statutory KYC tables from optional marketing data, the nightly database retention policy applies a **blanket 8-year statutory hold across ALL customer tables—explicitly including optional newsletter preferences, webinar attendance logs, and promotional cross-sell profiles**—even after a customer withdraws marketing consent or closes their account.
4.3 **Dormant Account Policy:** Dormant investment accounts with zero login activity remain archived in cold storage without an automated 3-year inactivity purge schedule.
4.4 **Internal Log Policy:** PaisaSaathi's internal SIEM retains application-layer audit logs for 12 months. Processor-hosted infrastructure logs remain governed by each respective processor's Master Services Agreement.

## §5. Grievance Redressal Timelines
5.1 Standard login or statement-format questions are answered within 5 business days by Tier-1 Care.
5.2 Escalated privacy grievances are coordinated by **Arjun Kulkarni** (`help.privacy@paisasaathi.example`).
5.3 **Third-Party Linked Grievance Cap:** For any privacy grievance involving data held or processed by a third-party vendor or RTA partner, **PaisaSaathi sets an operational resolution SLA of 105 calendar days** from the date the ticket is logged.

## §6. Breach Notification Playbook
6.1 **Board Reporting Target:** Upon becoming aware of a personal data breach, Legal pledges to transmit an initial intimation to the Data Protection Board of India without delay and a **detailed update to the Board within 72 hours** of breach awareness.
6.2 **Affected Data Principal Notification:** For every personal data breach, Compliance dispatches **without-delay plain-language notices via both email and SMS to each affected Data Principal**, explaining the nature, extent, timing, and location of the breach, likely consequences, mitigation steps taken, recommended protective measures for the user, and contact details for assistance.

## §7. Data Principal Access Request (`s. 11`) Fulfillment
7.1 Verified Data Principal access requests return a structured JSON/PDF summary containing processed personal data categories **plus the exact identities of both active Data Processors (`VaultStack Cloud Pvt Ltd` and `FundBridge RTA Services Pvt Ltd`)** with whom data has been shared, completing within 10 business days.

## §8. Internal Audit & Change Governance
8.1 Risk Operations runs quarterly tabletop readiness drills simulating cloud failover, vendor incident escalations, and high-volume customer access-export queues. Findings and remediation owners are tracked to closure inside the Governance Register.
8.2 Policy revisions require dual sign-off from the Head of Risk Operations and Corporate Legal prior to republication in the internal SOP repository.
8.3 All automated export scripts run inside isolated worker queues with signed checksums verifying archive completeness prior to delivery to verified customer email addresses.
