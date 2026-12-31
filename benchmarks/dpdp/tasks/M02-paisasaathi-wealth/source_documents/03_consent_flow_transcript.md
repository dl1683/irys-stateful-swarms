# PaisaSaathi Mobile App v5.6 — Sign-Up, Consent & Settings UI Transcript

**Document ID:** PS-UX-2026-10 | **Build:** Android 5.6.0 / iOS 5.6.1 | **Audit Date:** 18 October 2026

## §1. Launch Screen & Language Selector
1.1 Top-right pill shows `EN ▾` with options: `English | हिन्दी (Hindi) | ગુજરાતી (Gujarati) | ಕನ್ನಡ (Kannada)`. Switching updates all onboarding copy, notice webview text, and consent labels immediately.
1.2 No third-party ad SDK initializes prior to sign-in. Network traffic on launch hits only `api.paisasaathi.example/config/flags` (200 OK).

## §2. Step 1–2 — Registration & KYC Inputs
2.1 Form fields collected: `Full legal name`, `PAN number`, `Mobile number` (OTP), `Email address`, and `Bank account number` (penny-drop verification).

## §3. Step 3 — Silent Device Telemetry & Contact Hash Upload
3.1 **Captured API Payload (`POST /v2/onboarding/device-signals`):** Immediately after OTP verification, the app reads and transmits **`device IMEI`** and a SHA-256 **`contact list hash`** array from the user's phonebook. No onboarding screen or tooltip explains why either field is collected or what feature uses it.

## §4. Step 4 — Optional Marketing Consent Checkboxes
4.1 All three optional engagement boxes render **unchecked by default**:
- `[ ]` `Send me monthly market-outlook newsletters by email.`
- `[ ]` `Notify me about upcoming educational webinars and live Q&A sessions.`
- `[ ]` `Share curated credit-card and insurance cross-sell offers from partner lenders.`

4.2 Users enable any optional preference with **1 single tap** on the checkbox followed by `Confirm`.

## §5. Settings Screen — Withdrawal Path Check
5.1 Navigating to `Profile > Preferences > Marketing` displays the three toggles as `ON` (grayed out / read-only lock icon). Tapping a locked toggle pops up a modal reading: *"To withdraw marketing consent, please download Form PS-WD-09, sign it, scan to PDF, and email withdraw@paisasaathi.example."*

## §6. Release QA Notes
6.1 Biometric unlock latency averaged 210 ms on Pixel and Galaxy test units. All SIP calculator rounding edge cases matched AMC PDF illustrations to two decimal places. Accessibility font scaling up to 150% passed layout clipping tests on registration cards.

## §7. Portfolio Dashboard & Tax Report Screens
7.1 Capital-gains report download offers `FY 2024-25` and `FY 2025-26` CSV/PDF exports showing realized short-term and long-term totals categorized by AMC folio number.
7.2 Goal-planner sliders calculate illustrative compounding projections using user-entered monthly SIP amount, expected horizon in years, and selectable return assumptions clearly marked as non-guaranteed simulations.
7.3 Mandate status screen lists active bank e-NACH references, maximum debit caps, and pause/skip options for upcoming SIP instalment dates at least three business days prior to debit.
7.4 Dark-mode visual checks confirmed contrast ratios above 4.5:1 across balance summaries, redemption warnings, and error banners on iOS and Android devices tested during release verification.
