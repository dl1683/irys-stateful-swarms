# SwasthyaCare Mobile App v4.3 — Patient Onboarding & Consent UI Transcript

**Document ID:** SC-UX-2026-10 | **Build:** Android 4.3.1 / iOS 4.3.0 | **Audit Date:** 14 October 2026

## §1. Launch & Language Switcher
1.1 Language toggle on launch displays `English | हिन्दी (Hindi) | ಕನ್ನಡ (Kannada) | తెలుగు (Telugu)`. All registration forms, booking labels, and consent toggles update immediately on selection.

## §2. Step 1 — Account Registration Inputs
2.1 Exact fields captured during registration and first diagnostic booking:
- `full_name`
- `mobile` (OTP verified)
- `email`
- `dob`
- `prescription_image` (optional upload)
- `lab_report_pdf` (generated / uploaded)
- `delivery_address`
- `upi_token` (checkout payment frame)

2.2 No privacy email address, telephone helpline, or web contact form is displayed on any registration, footer, or Help screen—only the marketing social handle `@SwasthyaCareOfficial`.

## §3. Step 2 — Pediatric Checkup Booking Path
3.1 A prominent home-screen card labeled **"Pediatric Checkup Booking (Ages 0–17)"** allows any user—without leaving the standard sign-up flow—to enter a minor child's `full_name`, `dob` (e.g., 6 years old), and symptoms to book a consultation.
3.2 **Missing Parental Verification:** Booking completes immediately after tapping `Continue` with **zero verifiable parental consent, zero adult identity verification (no DigiLocker/adult token/KYC check), and zero confirmation that the booking individual is an identifiable parent or lawful guardian.**

## §4. Step 3 — Separate Affirmative Consent Toggles
4.1 All three consent toggles render **unchecked by default**:
- `[ ]` `Process my health details to connect with a consulting doctor.`
- `[ ]` `Share booking details with NABL lab partner for home sample pickup.`
- `[ ]` `Send optional wellness newsletters and seasonal health reminders.`

## §5. Settings — Working 1-Tap Withdrawal Toggle
5.1 Under `Settings > Privacy > Consent Controls`, optional wellness newsletter consent uses an **identical 1-tap toggle (`ON` → `OFF`)** matching the 1-tap grant, displaying confirmation *"Wellness newsletters disabled immediately."*

## §6. QA Telemetry Notes
6.1 Video-call audio fallback to PSTN triggered smoothly below 250 kbps. Prescription camera autofocus passed low-light scanning benchmarks across 12 Android models.

## §7. Appointment Tracker & Report Vault Screens
7.1 Live phlebotomist tracker displays assigned collector name, masked relay phone number, estimated arrival window, and sample-barcode confirmation upon collection.
7.2 Patient Health Locker categorizes historical lab PDFs chronologically with downloadable consolidated summaries and side-by-side reference-range indicators for common blood-panel markers.
7.3 Video-consultation waiting room runs automated microphone, camera, and bandwidth checks 60 seconds prior to scheduled doctor join time.

## §8. Accessibility & Localization Verification
8.1 Dynamic font scaling up to 150% rendered cleanly without clipping doctor specialty badges, fasting instructions, or prescription dosage tables across Android 12–15 test handsets.
8.2 Payment checkout frame completed UPI intent handoff and card fallback checks in under 3.2 seconds during staging load tests.
