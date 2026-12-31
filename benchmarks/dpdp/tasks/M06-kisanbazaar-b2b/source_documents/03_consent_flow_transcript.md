# KisanBazaar Web & App v3.8 — Onboarding, HR Survey & Settings UI Transcript

**Document ID:** KB-UX-2026-10 | **Build:** Web 3.8.2 / Android 3.8.0 | **Audit Date:** 16 October 2026

## §1. Launch Screen & Eighth Schedule Language Picker
1.1 Header displays `English | हिन्दी (Hindi) | मराठी (Marathi) | தமிழ் (Tamil)` identically across public notice pages, registration forms, and Settings screens. Selecting any language translates every label and consent prompt immediately.
1.2 Zero advertising or third-party tracking SDKs load prior to user sign-in and explicit choice.

## §2. Step 1–2 — B2B Marketplace Onboarding Inputs
2.1 Exact fields collected during B2B marketplace onboarding:
- `contact_name`
- `mobile_number` (OTP verified)
- `email`
- `gstin`
- `warehouse_address`
- `bank_account_token`

## §3. Step 3 — Separate Affirmative Consent Checkboxes
3.1 Both optional choices render **unchecked by default** with zero pre-ticked boxes and clear affirmative opt-in:
- `[ ]` `Send weekly mandi crop-price bulletins by email.`
- `[ ]` `Invite me to annual agri-tech trade exhibitions.`

3.2 Navigating to `Settings > Preferences > Bulletins` provides an **identical 1-tap toggle ON** and **1-tap toggle OFF** matching the 1-tap onboarding choice.

## §4. Internal Employee Portal — Wellness Survey Toggle
4.1 Core payroll, PF, and warehouse-badge onboarding screens contain zero marketing bundles. On the separate **Annual Wellness Survey** card, an **unchecked opt-in toggle** explicitly states: *"Participation in this optional wellness survey is voluntary and separate from employment duties."*

## §5. Settings — Nomination Form
5.1 Under `Settings > Privacy > Nomination`, users enter `Nominee Name`, `Relationship`, and `Contact Email/Mobile`, receiving immediate confirmation ID `NOM-KB-XXXX`.

## §6. QA Notes
6.1 Bulk lot CSV upload parsed 5,000 mandi SKU rows in 1.4 seconds. Invoice PDF Unicode font shaping passed Devanagari and Tamil glyph rendering checks.

## §7. Marketplace Trade & Invoice Screens
7.1 Lot listing wizard validates commodity category, moisture percentage, quintal quantity, mandi yard code, and expected dispatch window before publishing offers to verified wholesale buyers.
7.2 Settlement dashboard reconciles gross trade value, 1.2% platform facilitation fee, freight advances, and net escrow payout reference IDs downloadable as CSV or GST-compliant PDF statements.
7.3 Notification center displays delivery alerts, payment confirmations, and grievance ticket tracking IDs in chronological order.

## §8. Offline Resilience & Accessibility Verification
8.1 Low-bandwidth mode cached active lot drafts locally in rural 3G test conditions and synchronized cleanly upon signal recovery without duplicating bids or invoices.
8.2 Button contrast, keyboard tab order, and screen-reader labels were checked across login, lot-creation, and nomination forms prior to release sign-off.
