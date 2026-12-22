// Builds a small board where a config change breaks one witness, then exports the HTML view.
// Usage: npm run build && node examples/blast_radius_demo.mjs "$PWD/dist/index.js" /tmp/blast.html
// Open the HTML: the blast-radius view plays on load (press B to replay).
import { spawn } from "child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
const SERVER = process.argv[2], OUT = process.argv[3];
const project = mkdtempSync(join(process.env.TMPDIR || "/tmp", "blast-"));
mkdirSync(join(project, "config"), { recursive: true });
writeFileSync(join(project, "config/checkout.yaml"), "free_shipping_min: 50\nzone_west_rate: 6.50\n");
writeFileSync(join(project, "config/mail.env"), "MAIL_PROVIDER=Postmark\nMAIL_FROM=orders@shop.example\n");
writeFileSync(join(project, "config/release.ini"), "[release]\nreview_day = Tuesday\ncode_freeze = 2026-12-18\n");
const proc = spawn("node", [SERVER], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, BLACKBOARD_MCP_OUTPUT: "json", CLAUDE_PROJECT_DIR: project } });
let buf = "", id = 1; const pend = new Map();
proc.stdout.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); pend.get(m.id)?.(m); } catch {} } });
const req = (method, params) => new Promise(r => { const n = id++; pend.set(n, r); proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
const call = async (name, args) => JSON.parse((await req("tools/call", { name, arguments: args })).result.content[0].text);
await req("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "demo", version: "0" } });
proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const { blackboard_id: bb } = await call("bb_create", { task: "Should a $45 cart ship free, and what do we tell customers this week?" });
const a = await call("bb_add_entries", { blackboard_id: bb, entries: [
  { type: "observation", label: "Free shipping from $50", content: "config/checkout.yaml sets free_shipping_min: 50, so carts from $50 ship free.", witness: { kind: "file", target: "config/checkout.yaml", expect: "free_shipping_min: 50" }, confidence: 0.95 },
  { type: "observation", label: "West zone rate $6.50", content: "config/checkout.yaml sets zone_west_rate: 6.50.", witness: { kind: "file", target: "config/checkout.yaml", expect: "zone_west_rate: 6.50" }, confidence: 0.9 },
  { type: "observation", label: "Mail goes through Postmark", content: "config/mail.env sets MAIL_PROVIDER=Postmark.", witness: { kind: "file", target: "config/mail.env", expect: "MAIL_PROVIDER=Postmark" }, confidence: 0.9 },
  { type: "observation", label: "Release review on Tuesday", content: "config/release.ini sets review_day = Tuesday.", witness: { kind: "file", target: "config/release.ini", expect: "review_day = Tuesday" }, confidence: 0.9 },
] });
const [free, west, mail, review] = a.created_entries.map(e => e.id);
const b = await call("bb_add_entries", { blackboard_id: bb, entries: [
  { type: "calculation", label: "$45 cart pays shipping", content: `A $45 cart is under the $50 minimum (${free}), so it pays the west zone rate of $6.50 (${west}).`, derived_from: [free, west], confidence: 0.9 },
  { type: "analysis", label: "Banner: free over $50", content: `The site banner should say free shipping over $50, per ${free}.`, derived_from: [free], confidence: 0.85 },
  { type: "analysis", label: "Support script for $45 carts", content: "Support should tell customers with a $45 cart they pay $6.50 shipping.", confidence: 0.8 },
  { type: "analysis", label: "Order emails via Postmark", content: `Order confirmation emails go out through Postmark (${mail}).`, derived_from: [mail], confidence: 0.85 },
] });
const [calc, banner, script] = b.created_entries.map(e => e.id);
await call("bb_add_entries", { blackboard_id: bb, entries: [
  { type: "strategy", label: "Promo: spend $5 more for free shipping", content: `Email $45-cart customers: add $5 to ship free. Rests on ${calc} and ${banner}.`, derived_from: [calc, banner], confidence: 0.75 },
  { type: "strategy", label: "Announce changes at Tuesday review", content: `Bring the shipping plan to the Tuesday release review (${review}).`, derived_from: [review], confidence: 0.7 },
] });
writeFileSync(join(project, "config/checkout.yaml"), "free_shipping_min: 40\nzone_west_rate: 6.50\n");
const v = await call("bb_verify", { blackboard_id: bb, scope: "all" });
console.error(JSON.stringify(v.broken));
const ex = await call("bb_export", { blackboard_id: bb, path: OUT });
console.error(JSON.stringify(ex).slice(0, 200));
proc.kill();
