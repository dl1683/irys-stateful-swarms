# LudoKhel Interactive — Vendor DPA & Sub-Processor Schedule

**Document ID:** LK-DPA-2026-07 | **Effective Date:** 1 July 2026 | **Owner:** Legal & Engineering

## §1. Executed Cloud & Payment Processors
1.1 LudoKhel holds signed Master Data Processor Agreements with:
- **ByteArena Cloud Pvt Ltd** (India) — multiplayer game servers and encrypted databases. DPA executed with full encryption, MFA access control, monitoring, and backup safeguards clauses.
- **PaySprint Gaming Escrow Pvt Ltd** (India) — UPI payout escrow settlement. DPA executed with full security-safeguards clauses.

## §2. Uncontracted Anti-Fraud Vendor (`ShieldCheck Anti-Fraud API`)
2.1 **Free Click-Through Tier — No Executed DPA:** *"Although production app traffic transmits player `mobile_number` and `device_fingerprint` to **`ShieldCheck Anti-Fraud API`**, Engineering onboarded ShieldCheck on a **free click-through developer tier with NO executed Data Processor Agreement, NO documented data-processing instructions, and NO contractual security-safeguards flowdown clause.**"*

## §3. Security & Traffic Log Retention
3.1 **15-Month Processor Log Retention:** Both `ByteArena Cloud Pvt Ltd` and `PaySprint Gaming Escrow Pvt Ltd` contractually retain server access, authentication, fraud-event, and traffic logs for **15 months** in immutable storage.

## §4. Breach Alert Clauses
4.1 `ByteArena` and `PaySprint` notify LudoKhel within 24 hours of confirming a production security incident.

## §5. Commercial Terms
5.1 Monthly hosting invoices settle Net-30 in INR. Standard uptime target is 99.9%. Governed by Indian law with Pune jurisdiction.

## Annex A — Active Vendor Roster
| Vendor / Processor | Country | Personal Data Received | Executed DPA? | Environment |
| --- | --- | --- | --- | --- |
| ByteArena Cloud Pvt Ltd | India | Account, handle, gameplay state | Yes | Production |
| PaySprint Gaming Escrow Pvt Ltd | India | `pan_hash`, `upi_handle`, payout ledger | Yes | Production |
| **ShieldCheck Anti-Fraud API** | Foreign/Unspecified | **`mobile_number`, `device_fingerprint`** | No (free click-through tier) | Production |

## §6. Change Management & Disaster Recovery
6.1 Game-server infrastructure runs active-active clusters across Mumbai and Hyderabad zones with automated failover tested quarterly. Planned firmware upgrades occur during off-peak Tuesday mornings (04:00–05:30 IST).
6.2 Commercial volume tiers, committed-use discounts, and latency credits are documented in separate vendor Order Forms managed by Procurement.
6.3 Annual vendor reviews inspect SOC 2 Type II summaries, penetration-test remediation trackers, and least-privilege access recertification spreadsheets.

## §7. Confidentiality, Notices & Force Majeure
7.1 Pricing tables, benchmark traffic profiles, and architecture diagrams exchanged between LudoKhel and its contracted processors remain confidential for three years following contract expiration.
7.2 Neither party incurs SLA penalties during verified submarine-cable outages, regional power-grid failures, or statutory network suspensions outside its reasonable operational control.
7.3 Operational escalations route through dedicated vendor Slack channels and a 24x7 P1 engineering bridge line.
