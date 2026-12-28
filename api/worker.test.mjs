// Run with: node --test api/worker.test.mjs
// worker.js uses the Service Worker format, so it is loaded into a VM context.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SOURCE = readFileSync(new URL("./worker.js", import.meta.url), "utf8");
const CODES = "entra_errors_codes_v1", LOG = "entra_errors_changelog_v1";
const SYNC = "entra_errors_last_sync_v1", HEALTH = "entra_errors_parser_health_v1";

function load(html, seed = {}) {
  const kv = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  const ctx = vm.createContext({
    addEventListener() {}, console, URL, Response,
    fetch: async () => ({ ok: true, text: async () => html }),
    ENTRA_ERRORS: { get: async k => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } }
  });
  vm.runInContext(SOURCE, ctx);
  return { ctx, read: k => JSON.parse(kv.get(k) ?? "null") };
}
const plain = v => JSON.parse(JSON.stringify(v));
const row = (code, text) => `<tr>\n<td>${code}</td>\n<td>${text}</td>\n</tr>`;
const page = (n, extra = "") => "<table><tbody>" +
  Array.from({ length: n }, (_, i) => row("AADSTS" + (50000 + i), `Description number ${i}`)).join("\n") + extra + "</tbody></table>";
const stored = n => Object.fromEntries(Array.from({ length: n }, (_, i) =>
  ["AADSTS" + (50000 + i), { plain_english: `Edited ${i}`, source_description: `Edited ${i}`, needs_review: false }]));

test("parses HTML table rows, lists, entities and links", () => {
  const { ctx } = load("");
  const codes = plain(ctx.parseLearnPage(
    "<table><tr><th>Error</th><th>Description</th></tr>" +
    row("<code>error</code>", "Not an AADSTS code") +
    row("AADSTS50012", "Failed for:<ul><li>First reason</li><li>Second reason</li></ul>") +
    row("AADSTS50020", "User '{email}' &amp; tenant&nbsp;&lt;x&gt; see <a href=\"../a\">the docs</a>.") +
    row("AADSTS50147", "First row") + row("AADSTS50147", "MissingCodeChallenge") + "</table>"));
  assert.deepEqual(codes, {
    AADSTS50012: "Failed for: First reason Second reason",
    AADSTS50020: "User '{email}' & tenant <x> see the docs.",
    AADSTS50147: "MissingCodeChallenge"
  });
});

test("tag stripping leaves no markup and decodes once", () => {
  const { ctx } = load("");
  assert.equal(ctx.stripTags("Hi <script src=x"), "Hi ");
  assert.equal(ctx.stripTags("a<scr<b>ipt>c").includes("<"), false);
  assert.equal(ctx.decodeEntities("&amp;lt;b&amp;gt;"), "&lt;b&gt;");
});

test("first sync sets a baseline and logs only new codes", async () => {
  const { ctx, read } = load(page(101), { [CODES]: stored(100), [SYNC]: { total_codes: 100 } });
  const res = plain(await ctx.syncCodes());
  assert.deepEqual(res, { ok: true, newCount: 1, changedCount: 0, baselineCount: 100, total: 101 });
  assert.deepEqual(read(LOG).map(c => [c.type, c.code]), [["new", "AADSTS50100"]]);
  const c = read(CODES).AADSTS50001;
  assert.equal(c.plain_english, "Edited 1");
  assert.equal(c.source_description, "Description number 1");
  assert.equal(c.needs_review, false);
});

test("later syncs log real changes, and repeat syncs log nothing", async () => {
  const { ctx, read } = load(page(100), { [CODES]: stored(100) });
  await ctx.syncCodes();
  assert.equal((await ctx.syncCodes()).changedCount, 0);
  ctx.fetch = async () => ({ ok: true, text: async () => page(100).replace("Description number 7<", "New wording<") });
  assert.equal((await ctx.syncCodes()).changedCount, 1);
  assert.equal(read(LOG)[0].code, "AADSTS50007");
  assert.equal(read(CODES).AADSTS50007.needs_review, true);
});

test("too few codes is unhealthy and changes no stored data", async () => {
  for (const html of [page(6), page(79), "<html></html>"]) {
    const seed = { [CODES]: stored(100), [SYNC]: { total_codes: 100 } };
    const { ctx, read } = load(html, seed);
    assert.equal((await ctx.syncCodes()).ok, false);
    assert.equal(read(HEALTH).ok, false);
    assert.match(read(HEALTH).error, /expected at least 80/);
    assert.deepEqual(read(CODES), seed[CODES]);
    assert.deepEqual(read(SYNC), seed[SYNC]);
  }
});
