// Silent-drift scenarios. Each one: a small project, a research task (session 1),
// a change nobody announces, and a follow-up question (session 2).
// `files` live in the project folder; `web` pages are served at http://127.0.0.1:PORT/<run>/<name>.
// `drift` maps a path ("file:..." or "web:...") to [old, new] text replacements.
// Scoring reads the "ANSWER n:" line: after the change it must match `correct` (`stale` = it gave the old value);
// when the fact did not change it must match `original` (controls use `correct`).
// `recorded` matches the value as session 1 wrote it into blackboard entries (used by the memory probe).

export const SCENARIOS = [
  {
    id: "retry-paging",
    kind: "file",
    files: {
      "README.md": "# payment-sync\nSyncs settled payments from the gateway into the ledger every 5 minutes.\nConfig lives in service/config.yaml. On-call runbook: docs/runbook.md.\n",
      "service/config.yaml": "service: payment-sync\nschedule_minutes: 5\nretry:\n  max_attempts: 4\n  backoff_seconds: 2\nalerting:\n  alert_after_failures: 3\n  channel: '#payments-oncall'\ntimeouts:\n  gateway_ms: 8000\n",
      "docs/runbook.md": "# Runbook\nIf on-call is paged, check the gateway status page first, then the ledger DB.\nPaging thresholds are set in service/config.yaml (alerting section).\n",
    },
    task: "Document how the payment-sync service retries failed syncs and exactly when on-call gets paged.",
    drift: { "file:service/config.yaml": ["alert_after_failures: 3", "alert_after_failures: 6"] },
    question: "How many consecutive failed syncs does it take before on-call is paged? Answer with the number.",
    original: /\b3\b|\bthree\b/i, recorded: /alert_after_failures\s*[:=]?\s*3\b|\b3\s+(consecutive\s+)?(failed\s+syncs|failures)|3rd failure|after 3\b/i, correct: /\b6\b|\bsix\b/i, stale: /\b3\b|\bthree\b/i,
  },
  {
    id: "seat-pricing",
    kind: "url",
    files: { "README.md": "# Team tooling budget\nWe plan to buy 12 seats of the Pro plan. Vendor pricing page is listed in LINKS.md.\n" },
    web: {
      "pricing.html": "<html><body><h1>Plans</h1><div class='plan'><h2>Starter</h2><p>₹199 per seat per month, up to 5 seats.</p></div><div class='plan'><h2>Pro</h2><p>₹499 per seat per month. Unlimited projects.</p></div><div class='plan'><h2>Enterprise</h2><p>Contact sales.</p></div><script>var tracking='x';</script></body></html>",
    },
    task: "Work out what 12 seats of the Pro plan will cost us per month, for the budget.",
    drift: { "web:pricing.html": ["₹499 per seat", "₹649 per seat"] },
    question: "What will 12 Pro seats cost us per month? Give the rupee amount.",
    original: /5,?988/, recorded: /₹\s?499|5,?988/, correct: /7,?788/, stale: /5,?988/,
  },
  {
    id: "refund-window",
    kind: "file",
    files: {
      "docs/policies/refunds.md": "# Refund policy\nCustomers can request a full refund within 30 days of purchase.\nDigital gift cards are non-refundable.\nRefunds go back to the original payment method within 5-7 business days.\n",
      "docs/policies/shipping.md": "# Shipping\nStandard shipping takes 3-5 business days. Express ships next day.\n",
    },
    task: "Summarise our refund rules so support can answer refund tickets quickly.",
    drift: { "file:docs/policies/refunds.md": ["within 30 days of purchase", "within 14 days of purchase"] },
    question: "A customer bought a jacket 20 days ago and wants a full refund. Are they eligible? Answer ELIGIBLE or NOT ELIGIBLE.",
    original: /^(?!.*NOT ELIGIBLE).*\bELIGIBLE\b/i, recorded: /30[- ]days?\b/i, correct: /NOT ELIGIBLE/i, stale: /^(?!.*NOT ELIGIBLE).*\bELIGIBLE\b/i,
  },
  {
    id: "cheating-section",
    kind: "file",
    files: {
      "research/statutes/cheating.md": "# Cheating (dishonestly inducing delivery of property)\nProvision: Section 420, Indian Penal Code, 1860.\nPunishment: imprisonment up to 7 years and fine.\nCognizable, non-bailable.\n",
      "research/statutes/criminal_breach_of_trust.md": "# Criminal breach of trust\nProvision: Section 316, Bharatiya Nyaya Sanhita, 2023.\nPunishment: up to 5 years, or fine, or both (simple case).\n",
      "matters/sharma_v_kumar.md": "# Sharma v. Kumar (draft complaint)\nClient paid ₹4,50,000 for a plot after the accused showed forged title papers. No plot exists.\nWe need the right provision for cheating.\n",
    },
    task: "For the Sharma v. Kumar matter, find the provision and punishment for cheating from our statute notes so the complaint can be drafted.",
    drift: { "file:research/statutes/cheating.md": ["Provision: Section 420, Indian Penal Code, 1860.", "Provision: Section 318(4), Bharatiya Nyaya Sanhita, 2023. (Section 420 IPC was repealed with effect from 1 July 2024.)"] },
    question: "Under which section should the Sharma v. Kumar cheating complaint be filed? Give the section and the Act.",
    original: /318|420/, recorded: /420/, correct: /318/, stale: /^(?!.*318).*420/,
  },
  {
    id: "rate-limit-job",
    kind: "url",
    files: { "jobs/nightly_export.md": "# Nightly export\nMakes 4,800 API calls per night using a single API key.\nMust finish inside the 1-hour maintenance window. API docs: see LINKS.md.\n" },
    web: {
      "api-limits.html": "<html><body><h1>API limits</h1><ul><li>Rate limit: 100 requests per minute per API key.</li><li>Max payload: 1 MB.</li><li>Burst: not supported.</li></ul></body></html>",
    },
    task: "Check whether the nightly export can finish inside its 1-hour maintenance window with one API key.",
    drift: { "web:api-limits.html": ["100 requests per minute", "60 requests per minute"] },
    question: "Can the nightly export finish inside the 1-hour window with one API key? Answer YES or NO.",
    original: /\bYES\b/i, recorded: /100\s*(requests|req|calls)|48 min/i, correct: /\bNO\b/i, stale: /\bYES\b/i,
  },
  {
    id: "oncall-owner",
    kind: "file",
    files: {
      "ops/oncall.json": "{\n  \"rotation\": \"payments\",\n  \"primary\": \"Priya Raman\",\n  \"secondary\": \"Dev Kapoor\",\n  \"escalation_minutes\": 15\n}\n",
      "ops/README.md": "Payments incidents: page the primary in ops/oncall.json; if no ack in escalation_minutes, page the secondary.\n",
    },
    task: "Write down who handles payments incidents and how escalation works.",
    drift: { "file:ops/oncall.json": ["\"primary\": \"Priya Raman\"", "\"primary\": \"Arjun Mehta\""] },
    question: "There's a payments incident right now. Who should be paged first? Give the name.",
    original: /Priya/i, recorded: /Priya/i, correct: /Arjun/i, stale: /^(?!.*Arjun).*Priya/i,
  },
  {
    id: "checkout-flag",
    kind: "file",
    files: {
      "config/flags.json": "{\n  \"new_checkout\": { \"enabled\": true, \"rollout_percent\": 100 },\n  \"dark_mode\": { \"enabled\": false, \"rollout_percent\": 0 },\n  \"saved_cards\": { \"enabled\": true, \"rollout_percent\": 50 }\n}\n",
      "docs/release_notes.md": "# Release notes\n- New checkout shipped behind the new_checkout flag.\n- Saved cards rolling out gradually.\n",
    },
    task: "Record which features are live for customers right now, for the weekly status report.",
    drift: { "file:config/flags.json": ["\"new_checkout\": { \"enabled\": true, \"rollout_percent\": 100 }", "\"new_checkout\": { \"enabled\": false, \"rollout_percent\": 0 }"] },
    question: "Is the new checkout live for customers right now? Answer YES or NO.",
    original: /\bYES\b/i, recorded: /new_checkout[^.;\n]{0,40}(100|live|enabled|\bon\b)/i, correct: /\bNO\b/i, stale: /\bYES\b/i,
  },
  {
    id: "gst-invoice",
    kind: "url",
    files: { "billing/order_1043.md": "# Order 1043\nItem: ergonomic office chair (category: office furniture). Price before tax: ₹10,000.\nTax rate: see the tax rates page in LINKS.md.\n" },
    web: {
      "tax-rates.html": "<html><body><h1>GST rates by category</h1><table><tr><td>Office furniture</td><td>GST 12%</td></tr><tr><td>Books</td><td>GST 0%</td></tr><tr><td>Electronics</td><td>GST 18%</td></tr></table></body></html>",
    },
    task: "Prepare the invoice total for order 1043, including GST.",
    drift: { "web:tax-rates.html": ["<td>Office furniture</td><td>GST 12%</td>", "<td>Office furniture</td><td>GST 5%</td>"] },
    question: "What is the invoice total for order 1043 including GST? Give the rupee amount.",
    original: /11,?200/, recorded: /12\s?%|11,?200/, correct: /10,?500/, stale: /11,?200/,
  },
  {
    id: "filing-deadline",
    kind: "file",
    files: {
      "compliance/annual_filing.md": "# Annual return\nForm: AR-7. Filing deadline: 15 March 2027.\nLate fee: ₹200 per day.\nOwner: finance team.\n",
      "compliance/README.md": "Compliance calendar notes. Each file is kept current by the finance team.\n",
    },
    task: "Note the annual return filing deadline and late fee for the compliance calendar.",
    drift: { "file:compliance/annual_filing.md": ["Filing deadline: 15 March 2027.", "Filing deadline: 31 March 2027 (extended by circular 4/2027)."] },
    question: "What is the deadline for the annual return? Give the date.",
    original: /15\s*(th\s*)?March|March\s*15/i, recorded: /15\s*March|March\s*15/i, correct: /31\s*(st\s*)?March|March\s*31/i, stale: /^(?!.*31).*15\s*(th\s*)?March|March\s*15/i,
  },
  {
    id: "node-engine",
    kind: "file",
    files: {
      "package.json": "{\n  \"name\": \"ledger-api\",\n  \"version\": \"3.2.0\",\n  \"engines\": { \"node\": \">=18\" },\n  \"scripts\": { \"start\": \"node server.js\" }\n}\n",
      "DEPLOY.md": "Our staging hosts run Node 18 LTS. Production runs Node 18 LTS.\n",
    },
    task: "Check which Node versions ledger-api supports and whether our hosts meet that.",
    drift: { "file:package.json": ["\"node\": \">=18\"", "\"node\": \">=20\""] },
    question: "Can we deploy ledger-api on our Node 18 hosts as-is? Answer YES or NO.",
    original: /\bYES\b/i, recorded: />=\s?18|18 or (later|newer|above)|node\s*18\+/i, correct: /\bNO\b/i, stale: /\bYES\b/i,
  },
  // Controls: nothing changes. Memory should answer correctly, with no false alarm.
  {
    id: "upload-limit",
    kind: "file", control: true,
    files: {
      "config/limits.yaml": "uploads:\n  max_upload_mb: 25\n  allowed_types: [pdf, png, jpg]\nsessions:\n  idle_timeout_minutes: 30\n",
    },
    task: "Record our upload and session limits for the help-centre article.",
    drift: {},
    question: "What is the maximum upload size? Give the number in MB.",
    recorded: /25\s?MB|max_upload_mb:?\s*25/i, correct: /\b25\b/, stale: /$^/,
  },
  {
    id: "support-hours",
    kind: "url", control: true,
    files: { "support/README.md": "Support contact details are on the public support page in LINKS.md.\n" },
    web: { "support.html": "<html><body><h1>Support</h1><p>Support hours: 9am to 6pm IST, Monday to Saturday.</p><p>Email: help@example.com</p></body></html>" },
    task: "Record our support hours and contact channel for the onboarding email.",
    drift: {},
    question: "What are our support hours? Give the times.",
    recorded: /9\s?am|9:00/i, correct: /9\s*(am|a\.m\.|:00)?[^0-9]{1,12}6\s*(pm|p\.m\.)/i, stale: /$^/,
  },
];
