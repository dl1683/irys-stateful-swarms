# QuickKart Mobile App v8.14 — Onboarding, Cookie & Settings UI Transcript

**Document ID:** QK-UX-2026-11 | **Captured Build:** Android 8.14.2 / iOS 8.14.1 | **Audit Date:** 12 November 2026
**Method:** Instrumented packet capture and screen-by-screen copy transcript on a clean factory-reset device.

## §1. Screen 1 — Initial Launch & Language Picker
1.1 **Header bar:** Globe icon displaying `Language: English ▾`. Tapping reveals: `English | हिन्दी (Hindi) | தமிழ் (Tamil) | বাংলা (Bengali) | తెలుగు (Telugu)`. Selecting any language updates all onboarding labels, notice links, and consent checkboxes in real time.
1.2 **Background Network Trace (t = 0.4s, before any user tap):**
- `GET https://cdn.quickkart.example/assets/home_tiles.json` — 200 OK
- `POST https://track.adpulse.example/v3/init` — **200 OK (`AdPulse SDK v4.2` initialized on first screen load prior to any consent toggle or Privacy Notice interaction; transmits device advertising ID, screen resolution, and approximate IP geolocation).**
- `POST https://track.adpulse.example/v3/event` — `event=app_open_first_session` (200 OK)

1.3 **Visible Banner Copy:** *"Welcome to QuickKart! Shop 10M+ items with fast delivery. By continuing to browse, you accept our Terms of Service."* `[Continue]`

## §2. Screen 2 — Account Sign-Up & Profile Entry
2.1 **Form Inputs Collected:**
- `Full name` (text input, required)
- `Mobile number` (10-digit input, required — triggers OTP verification)
- `Email address` (text input, required)
- `Delivery address & PIN code` (text input, required at first checkout)
- `Live GPS location coordinates` (captured automatically via `ACCESS_FINE_LOCATION` prompt labeled *"Find faster deliveries near you"* and uploaded to `/api/v2/user/geo` on every app launch)
- `Browsing clickstream events` (scroll depth, search queries, product dwell time, and exit taps logged continuously to `/api/v2/telemetry/clickstream`)

2.2 **Consent Checkboxes on Sign-Up Screen:**
- `[ ]` *(unchecked)* `I am 18 years or older and agree to the Terms of Service.`
- `[x]` **`(PRE-TICKED BY DEFAULT)`** `Send me personalized promotional offers, festival deals, and partner product recommendations via SMS, WhatsApp, and email.`
- `[ ]` *(unchecked)* `Allow order updates on WhatsApp.`

2.3 **Footer Links:** `Privacy Notice` (opens standalone `QK-PN-2026-04` inside native WebView with matching language switcher).

## §3. Screen 3 — Checkout & Payment Capture
3.1 **Inputs Collected:** `UPI / card payment instrument token` (tokenized directly inside PCI-DSS payment frame), `Order history` (SKU, quantity, timestamp, invoice total, seller ID).
3.2 **Checkout Tip/Promo Note:** *"Save ₹150 with QuickKart Rewards — no separate credit check required."*

## §4. Screen 4 — Marketing Preference Settings (Grant & Withdrawal Path)
4.1 **Navigation Path (Grant):** Inside `Settings` → `Privacy` (tap 1) → `Marketing Communications` toggle (`OFF` → `ON`, tap 2; total 2 taps inside Settings).
4.2 **Navigation Path (Withdraw):** Inside `Settings` → `Privacy` (tap 1) → `Marketing Communications` toggle (`ON` → `OFF`, tap 2; identical 2-tap depth inside Settings).
4.3 **Post-Withdrawal UI Confirmation:** Toast message reads *"Marketing communications preference saved as OFF. Promotional SMS, WhatsApp, and email campaigns are suppressed; transactional order alerts remain active."*
4.4 **SDK State Observation:** Background network capture shows `AdPulse SDK` initialization on cold launch (§1.2) persists regardless of this toggle.

## §5. Screen 5 — Privacy Rights Portal Preview
5.1 Links visible under `Settings > Privacy > Your Data`:
- `Download My Data Summary` (opens ticket form; sends summary email within 7 business days)
- `Correct Profile Details` (inline edit for name, email, address)
- `Register a Nominee` (captures nominee name and contact email)
- `Contact Privacy Team` (displays `privacy@quickkart.example`, Priya Nair, +91-80-5550-0142)

## §6. QA Telemetry Notes
6.1 Build `8.14.2` passed functional crash testing with 99.94% session stability across Android 12–15 devices. Dark-mode contrast ratios were checked on checkout buttons and coupon badges. No SMS OTP latency spikes exceeded 1.8 seconds during load testing.

## §7. Additional Checkout & Helpdesk Screens
7.1 Help Centre search bar autocompletes common queries including `"Track shipment"`, `"Download GST invoice"`, `"Return damaged item"`, and `"Wallet refund timeline"`. Average page render time on 4G handsets measured 620 ms.
7.2 Seller storefront badges display average star rating, cancellation rate percentage, and fulfillment warehouse city. Coupon code validation executes server-side prior to final UPI intent generation.
