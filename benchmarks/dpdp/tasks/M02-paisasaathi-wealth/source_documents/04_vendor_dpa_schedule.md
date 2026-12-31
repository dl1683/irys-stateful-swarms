# PaisaSaathi Wealth Technologies — Vendor DPA & Sub-Processor Schedule

**Document ID:** PS-DPA-2026-02 | **Effective Date:** 1 February 2026 | **Owner:** Procurement & Legal

## §1. Covered Vendors
1.1 This Schedule catalogues all Data Processors authorized to process PaisaSaathi customer personal data:
- **VaultStack Cloud Pvt Ltd** (India) — core cloud infrastructure, database clusters, and KYC processing APIs.
- **FundBridge RTA Services Pvt Ltd** (India) — mutual-fund folio servicing and dividend reconciliation.

## §2. Commercial Terms & SLAs
2.1 Hosting uptime target is 99.95% monthly excluding scheduled maintenance windows notified 72 hours prior. Invoices settle Net-30 in INR against GST-compliant digital bills.

## §3. Confidentiality & Access
3.1 Vendor staff access customer environments strictly through VPN bastions for ticketed support incidents.

## §4. Sub-Contracting Rules
4.1 Vendors must notify PaisaSaathi before onboarding new downstream infrastructure sub-processors for production workloads.

## §5. Deletion on Contract Expiry
5.1 Upon contract termination, vendors export master databases within 15 days and certify decommissioning of live virtual volumes.

## §6. Audit Cooperation
6.1 PaisaSaathi receives annual ISO/IEC 27001 summary certificates where available from vendor trust portals.

## §7. Liability & Indemnity
7.1 Standard vendor liability is capped at 6 months' fees paid under the relevant Order Form.

## §8. Governing Law
8.1 Governed by Indian law with exclusive venue in Mumbai courts.

## §9. Core Cloud/KYC Processor (`VaultStack Cloud Pvt Ltd`) Addendum Clauses
9.1 **Security Language in VaultStack MSA:** The executed `VaultStack` Master Services Agreement states only that Provider shall exercise *"commercially reasonable hosting care"* and contains **no contractual provisions specifying encryption/tokenization, least-privilege access controls, breach-detection monitoring, or backup restoration obligations.**
9.2 **7-Business-Day Breach Notice SLA:** In the event of any confirmed security incident affecting PaisaSaathi workloads, `VaultStack` shall notify PaisaSaathi's engineering desk **within 7 business days** of becoming aware of the incident (`9 to 11 calendar days` across weekends).
9.3 Separate from `VaultStack`, `FundBridge RTA Services Pvt Ltd` operates under an executed addendum incorporating AES-256 encryption terms and a 24-hour incident-notice clause.
9.4 **90-Day Log Rotation:** Under `VaultStack` default telemetry policy, **processor API access logs, authentication logs, and security audit logs are permanently rotated and deleted every 90 days**, with no contractual requirement to maintain a 1-year log retention floor.

## Annex A — Active Data Processors
| Processor Legal Name | Role | Country | Data Residency |
| --- | --- | --- | --- |
| VaultStack Cloud Pvt Ltd | Core cloud & KYC workflow orchestration | India | Mumbai, IN |
| FundBridge RTA Services Pvt Ltd | Mutual-fund folio & dividend servicing | India | Mumbai, IN |

## Annex B — Offshore Disaster-Recovery Backup Partner
| Partner Entity | Location | Data Replicated | Cross-Border Restriction Assessment |
| --- | --- | --- | --- |
| **HeliosVault DR Pte Ltd** *(sub-processor of VaultStack)* | **Singapore (outside India)** | Encrypted nightly customer KYC & portfolio DB backups | None documented in MSA or addendum |

## §10. Escalation Contacts & Change Notifications
10.1 Each contracted vendor designates a Technical Account Manager reachable during business hours (09:00–19:00 IST) plus a 24x7 P1 incident hotline for outage coordination.
10.2 Planned API version deprecations require at least 90 calendar days' advance written notice to PaisaSaathi Platform Engineering accompanied by migration guides and sandbox endpoints.
10.3 Quarterly service reviews verify invoice accuracy, uptime credits, backup restoration test certificates, and active IP allowlists across staging and production virtual private clouds.
