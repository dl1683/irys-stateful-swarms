# PadhaiPlus App v6.2 — Onboarding, Minor Consent & Settings UI Transcript

**Document ID:** PP-UX-2026-09 | **Build:** Android 6.2.4 / iOS 6.2.2 | **Audit Date:** 22 September 2026

## §1. Step 1 — Launch & Language Picker
1.1 Welcome header displays a globe switcher offering: `English | हिन्दी (Hindi) | मराठी (Marathi) | தமிழ் (Tamil) | മലയാളം (Malayalam)`. Selecting a language switches every screen label, quiz menu, and linked Privacy Notice text immediately.

## §2. Step 2 — Age Gate & Minor Consent Capture
2.1 Screen asks the user to select student Grade (`Grade 5` through `Grade 12`) and displays a single checkbox:
- `[ ]` **`"I confirm I am 13+ or have parent permission."`**

2.2 **Verification Trace:** Tapping the checkbox immediately activates the student account and unlocks full live-class and quiz access. **No parent mobile OTP, government/DigiLocker adult token, payment-card micro-charge, or verifiable adult-identity check is triggered anywhere in onboarding**—even when `Grade 5` (age 10) is selected.

## §3. Step 3 — Optional Study-Reminder Push Promotions
3.1 A banner offers: *"Boost your scores with daily exam-bootcamp offers & reminder pushes!"* with a single **`[Enable]` (1 click)** button.
3.2 The corresponding in-app Settings page shows **no Disable toggle**; tapping `"Manage promotional pushes"` displays text directing users to phone `+91-80-5550-0311` (weekday IVR, 10:00–17:00 IST) and await a manual callback.

## §4. Step 4 — Grade 8–12 SDK Initialization & Ad Tracking Trace
4.1 **Instrumented Packet Capture (logged immediately after `Grade 10` account creation):**
- `POST https://ads.eduboost.example/v2/profile/init` — **`EduBoost AdTracker SDK` initializes automatically for all Grade 8–12 student accounts (ages 13–17).**
- Payload contains persistent `student_install_id`, `grade=10`, `subject_weaknesses=["calculus","organic_chemistry"]`, `app_session_minutes`, and `city`.
- Subsequent event `GET https://ads.eduboost.example/v2/banner?slot=home_feed` returns targeted paid test-prep advertisements tailored to the student's weak chapters.

## §5. Step 5 — Profile Correction & Dashboard View
5.1 Students and parents see a read-only `Account Data` card noting *"For account deletion or roster edits, please ask your registered School Administrator to submit a request via the institution portal."*

## §6. Step 6 — Nomination Workflow
5.1 Under `Settings > Privacy > Nomination`, a working interactive form allows entering `Nominee Full Name`, `Relationship`, and `Verified Email/Mobile`, storing the nomination record immediately and returning a confirmation receipt ID (`NOM-PP-XXXX`).

## §7. QA Summary
7.1 Video adaptive bitrate switching stayed smooth from 360p to 1080p across simulated 3G throttling. Whiteboard stylus lag measured under 24 ms on test tablets. Offline worksheet downloads synced cleanly after reconnecting.

## §8. Video Classroom & Quiz UI Notes
8.1 Live classroom toolbar provides `Raise Hand`, `Audio Mute`, `Playback Speed (1x/1.25x/1.5x/2x)`, and `Download PDF Notes`. Closed captions auto-sync with English and Hindi lecture transcripts.
8.2 Quiz submission summaries display time spent per question, accuracy percentage, topic-wise difficulty tags, and worked step-by-step video solutions available immediately after finishing timed mocks.
8.3 Offline workbook sync checks free device storage before downloading high-resolution diagram packs and automatically retries interrupted transfers once Wi-Fi connectivity resumes.
