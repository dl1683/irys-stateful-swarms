# LudoKhel Mobile App v9.1 — Sign-Up, Lobby & Consent UI Transcript

**Document ID:** LK-UX-2026-10 | **Build:** Android 9.1.0 / iOS 9.1.2 | **Audit Date:** 20 October 2026

## §1. Screen 1 — Language Lock Check
1.1 **Strict English-Only Consent Screen:** **the initial sign-up and consent screen is locked strictly to English-only with no language switcher button or localized resource pack anywhere in the onboarding flow.**

## §2. Screen 2 — Free-Play Age Selector & Targeted Ads
2.1 Age-band picker displays: `14–17 | 18–24 | 25–34 | 35+`. Selecting **`14–17`** admits the user straight into the free-play league lobby **with zero verifiable parental consent or adult identity verification** and initializes targeted in-lobby leaderboard advertisements for that minor player. *(Real-money cash tables remain locked until 18+ KYC.)*

## §3. Screen 3 — Sign-Up Inputs & Anti-Fraud API Call
3.1 Form and telemetry inputs captured during sign-up and gameplay:
- `player_handle`
- `mobile_number` (OTP verified)
- `email`
- `device_fingerprint`
- `pan_hash` (only when entering cash-prize payouts)
- `upi_handle` (only when withdrawing winnings)

3.2 **Live Anti-Fraud Outbound Call:** Immediately after OTP verification, the app transmits `mobile_number` and `device_fingerprint` to **`https://api.shieldcheck.example/v1/risk-score` (`ShieldCheck Anti-Fraud API`).**

## §4. Screen 4 — Bundled Tournament Ad-Profiling Button
4.1 No separate unchecked checkbox exists for optional tournament ad-profiling. Beneath fine print stating *"By tapping Play Now you also consent to personalized tournament ad-profiling and sponsor remarketing,"* the sole prominent action button is **`[Play Now]`**, bundling optional ad-profiling consent directly into launching the game.

## §5. Screen 5 — Optional Push Promotions (1-Tap Parity)
5.1 Separate from ad-profiling, optional push-notification discount alerts use a **1-tap toggle ON** (`Settings > Notifications > Discount Alerts`) and an **identical 1-tap toggle OFF** inside the exact same Settings screen.

## §6. QA Notes
6.1 Frame rates held steady at 60 fps across mid-tier Android handsets. Matchmaking queue latency averaged 1.2 seconds during simulated evening peak traffic.

## §7. Lobby, Wallet & Safety Screens
7.1 Main game lobby surfaces `Quick Match`, `Private Room`, `Tournament Bracket`, and `Practice Mode` tiles with live active-player counters and rule tooltips.
7.2 Wallet screen shows separated balances for `Deposit Cash`, `Winnings Cash`, and `Bonus Tickets`, displaying TDS deduction previews clearly before withdrawal confirmation.
7.3 Account Safety menu provides sliders for daily spend caps and hourly play-time alerts with immediate local persistence.

## §8. Network Diagnostics & Accessibility Checks
8.1 Simulated 4G-to-Wi-Fi handoff preserved active table state and turn timer synchronization within 350 ms across Android and iOS reference builds.
8.2 Sound effects, haptic dice vibrations, and table-theme brightness controls functioned cleanly inside `Settings > Audio & Display`. Screen-reader labels verified on navigation tabs and wallet withdrawal confirmation dialogs.
