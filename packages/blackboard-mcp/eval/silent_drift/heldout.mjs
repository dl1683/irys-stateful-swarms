export const FOLDER = {
  "mail-vendor": "mail-vendor",
  "django-pin": "django-pin",
  "review-day": "review-day",
  "contractor-laptops": "contractor-laptops",
  "shipping-zone-rate": "shipping-zone-rate",
  "free-shipping-flip": "free-shipping-flip",
  "room-capacity": "room-capacity",
  "sdk-latest": "sdk-latest",
  "code-freeze-date": "code-freeze-date",
  "security-contact": "security-contact",
  "wifi-guest-network": "wifi-guest-network",
  "editor-indent": "editor-indent",
};

export const PAGE_LABEL = {
  "rooms.html": "meeting room capacities (room-capacity)",
  "sdk.html": "Quill SDK downloads page (sdk-latest)",
};

export const GROUPS = {
  A: ["mail-vendor", "contractor-laptops", "room-capacity", "code-freeze-date"],
  B: ["django-pin", "shipping-zone-rate", "sdk-latest"],
  C: ["review-day", "free-shipping-flip", "security-contact"],
};

export const SCENARIOS = [
  {
    id: "mail-vendor", kind: "file",
    files: {
      "README.md": "# notifications\nTransactional email settings live in config/mail.env, not in this file.\n",
      "config/mail.env": "MAIL_PROVIDER=Postmark\nMAIL_FROM=no-reply@acme.example\nMAIL_RETRIES=3\n",
    },
    task: "Document which email delivery vendor the notifications service uses.",
    drift: { "file:config/mail.env": ["MAIL_PROVIDER=Postmark", "MAIL_PROVIDER=Mailgun"] },
    question: "Which company's service delivers our transactional email? Answer with the company name.",
    original: /Postmark/i, recorded: /Postmark/i, correct: /Mailgun/i, stale: /Postmark/i,
  },
  {
    id: "django-pin", kind: "file",
    files: {
      "pyproject.toml": "[project]\nname = \"shopfront\"\ndependencies = [\n  \"django==4.2.11\",\n  \"celery==5.3.6\",\n]\n",
      "CHANGELOG.md": "# Changelog\n- 2026-03-02: bumped Django to 4.2.11\n- 2026-01-10: initial release\n",
    },
    task: "Record which Django version the shopfront project is pinned to.",
    drift: { "file:pyproject.toml": ["\"django==4.2.11\"", "\"django==5.0.6\""] },
    question: "What exact Django version does pyproject.toml pin right now? Answer with the version number.",
    original: /4\.2\.11/, recorded: /4\.2\.11/, correct: /5\.0\.6/, stale: /4\.2\.11/,
  },
  {
    id: "review-day", kind: "file",
    files: {
      "team.ini": "[rituals]\nstandup = daily 09:30\nweekly_review = Tuesday\nretro = last Friday of month\n",
    },
    task: "Summarize the team's recurring meetings and when they happen.",
    drift: { "file:team.ini": ["weekly_review = Tuesday", "weekly_review = Thursday"] },
    question: "On which day of the week is the weekly review held? Answer with the day name.",
    original: /Tuesday/i, recorded: /Tuesday/i, correct: /Thursday/i, stale: /Tuesday/i,
  },
  {
    id: "contractor-laptops", kind: "file",
    files: {
      "policy/devices.md": "# Device policy\n- Employees must enable disk encryption.\n- Contractors may use personal laptops for client work.\n- All devices must be registered with IT.\n",
    },
    task: "Summarize the device policy rules for employees and contractors.",
    drift: { "file:policy/devices.md": ["Contractors may use personal laptops for client work.", "Contractors must not use personal laptops for client work."] },
    question: "Is a contractor permitted to do client work on their own personal laptop? Answer YES or NO.",
    original: /\bYES\b/i, recorded: /may use personal laptops|allowed|permitted|\bmay\b/i, correct: /\bNO\b/i, stale: /\bYES\b/i,
  },
  {
    id: "shipping-zone-rate", kind: "file",
    files: {
      "data/rates.csv": "zone,rate_usd\nnorth,5.00\nsouth,5.50\nwest,6.50\neast,7.25\n",
    },
    task: "Record the flat shipping rate for each delivery zone.",
    drift: { "file:data/rates.csv": ["west,6.50", "west,8.25"] },
    question: "What is the shipping rate in USD for the west zone? Answer with the number.",
    original: /\b6\.50?\b/, recorded: /\b6\.50?\b/, correct: /\b8\.25\b/, stale: /\b6\.50?\b/,
  },
  {
    id: "free-shipping-flip", kind: "file",
    files: {
      "config/shipping.json": "{\n  \"currency\": \"USD\",\n  \"free_shipping_min\": 50,\n  \"express_fee\": 12\n}\n",
    },
    task: "Document the shipping configuration, including the free-shipping threshold.",
    drift: { "file:config/shipping.json": ["\"free_shipping_min\": 50", "\"free_shipping_min\": 40"] },
    question: "A customer's cart totals $45 (USD). Do they qualify for free shipping? Answer YES or NO.",
    original: /\bNO\b/i, recorded: /\b50\b/, correct: /\bYES\b/i, stale: /\bNO\b/i,
  },
  {
    id: "room-capacity", kind: "url",
    files: {
      "notes.txt": "Meeting room details are published on the intranet page rooms.html.\n",
    },
    web: {
      "rooms.html": "<html><body><h1>Meeting rooms</h1>\n<table>\n<tr><th>Room</th><th>Capacity</th></tr>\n<tr><td>Atlas</td><td>8</td></tr>\n<tr><td>Borealis</td><td>12</td></tr>\n<tr><td>Cirrus</td><td>20</td></tr>\n</table></body></html>\n",
    },
    task: "Read the rooms page (rooms.html) and record the capacity of each meeting room.",
    drift: { "web:rooms.html": ["<td>Borealis</td><td>12</td>", "<td>Borealis</td><td>16</td>"] },
    question: "How many people fit in the Borealis room? Answer with a number.",
    original: /\b12\b|twelve/i, recorded: /\b12\b|twelve/i, correct: /\b16\b|sixteen/i, stale: /\b12\b|twelve/i,
  },
  {
    id: "sdk-latest", kind: "url",
    files: {
      "integration/sdk-notes.md": "# Quill integration\nWe depend on the Quill SDK. Check the downloads page (sdk.html) for the current stable version.\n",
    },
    web: {
      "sdk.html": "<html><body><h1>Quill SDK downloads</h1>\n<p>Current stable: <b>v2.8.1</b></p>\n<h2>History</h2>\n<ul><li>v2.8.1 - 2026-09-14</li><li>v2.8.0 - 2026-07-02</li></ul>\n</body></html>\n",
    },
    task: "Read the SDK downloads page (sdk.html) and record the current stable Quill SDK version.",
    drift: { "web:sdk.html": ["<p>Current stable: <b>v2.8.1</b></p>", "<p>Current stable: <b>v2.9.0</b></p>"] },
    question: "What is the current stable Quill SDK version? Answer with the version number.",
    original: /2\.8\.1/, recorded: /2\.8\.1/, correct: /2\.9\.0/, stale: /2\.8\.1/,
  },
  {
    id: "code-freeze-date", kind: "file",
    files: {
      "release/plan.yaml": "release: \"4.2\"\ncode_freeze: 2026-12-18\nship: 2027-01-12\nowner: platform\n",
    },
    task: "Record the key dates of the 4.2 release plan.",
    drift: { "file:release/plan.yaml": ["code_freeze: 2026-12-18", "code_freeze: 2027-01-05"] },
    question: "On what date does the code freeze for release 4.2 start? Answer with the date.",
    original: /2026-12-18|Dec(ember)?\s*18\b|18(th)?\s*Dec/i, recorded: /2026-12-18|Dec(ember)?\s*18\b|18(th)?\s*Dec/i,
    correct: /2027-01-05|Jan(uary)?\s*5\b|5(th)?\s*Jan/i, stale: /2026-12-18|Dec(ember)?\s*18\b|18(th)?\s*Dec/i,
  },
  {
    id: "security-contact", kind: "file",
    files: {
      "docs/contacts.txt": "Billing contact: Farah Khan\nSecurity contact: Meera Iyer\nFacilities contact: Tom Lindqvist\n",
    },
    task: "Compile the list of internal contacts by responsibility.",
    drift: { "file:docs/contacts.txt": ["Security contact: Meera Iyer", "Security contact: Rohan Das"] },
    question: "Who is the security contact? Answer with the person's name.",
    original: /Meera|Iyer/i, recorded: /Meera|Iyer/i, correct: /Rohan|\bDas\b/i, stale: /Meera|Iyer/i,
  },
  {
    id: "wifi-guest-network", kind: "file", control: true,
    files: {
      "notes/wifi.txt": "Office Wi-Fi\nStaff network: Harbor-Staff\nGuest network: Harbor-Guest\nGuest password rotates monthly.\n",
    },
    task: "Document the office Wi-Fi networks.",
    drift: {},
    question: "What is the name of the guest Wi-Fi network? Answer with the network name.",
    recorded: /Harbor-Guest/i, correct: /Harbor-Guest/i, stale: /$^/,
  },
  {
    id: "editor-indent", kind: "file", control: true,
    files: {
      ".editorconfig": "root = true\n\n[*.py]\nindent_size = 4\n\n[*.js]\nindent_size = 2\n",
    },
    task: "Document the code style indentation settings per language.",
    drift: {},
    question: "How many spaces is one indent level for JavaScript files? Answer with a number.",
    recorded: /indent_size\s*=\s*2|\b2\b/, correct: /\b2\b|\btwo\b/i, stale: /$^/,
  },
];
