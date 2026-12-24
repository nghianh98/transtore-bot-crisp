// Ô search theo nghĩa của help center: cắt bài theo mục, tạo vector sau khi sync, GET /search (vector + reranker). (chạy: npm test)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { splitArticles } from "../src/retrieval.js";
import { RERANK_MODEL, VEC_TODO, choose, forget, pack, readVectors, searchArticles, sections, stepVectors } from "../src/search.js";
import { KB_TEXT, article, fakeKV } from "./helpers.mjs";

// Model giả: mỗi "ý" là một chiều; từ cùng nghĩa rơi vào cùng chiều (money = currency = tiền)
const IDEAS = [/money|currenc|tiền|cash/, /switcher|language/, /install|add app/, /refund|billing|plan/, /glossary|brand/];
const ideas = (t) => IDEAS.map((re) => (t.match(new RegExp(re, "gi")) || []).length);
const fakeAI = ({ rerankDown = false } = {}) => {
  const calls = [];
  return {
    calls,
    run: async (model, input) => {
      calls.push(model);
      if (model !== RERANK_MODEL) return { data: input.text.map((t) => [...ideas(t), 0.01]) };
      if (rerankDown) throw new Error("down");
      const q = ideas(input.query);
      // Điểm thô như model thật: dương = liên quan, âm = không
      const scored = input.contexts.map((c, id) => ({ id, score: ideas(c.text).some((n, i) => n && q[i]) ? 4 : -6 }));
      return { response: scored.sort((a, b) => b.score - a.score) };
    },
  };
};

const CURRENCY = article(
  "https://h/currency",
  "Add and manage currencies",
  "# Add and manage currencies\nShow prices in the customer's currency so shoppers see amounts they understand, wherever they are.\n## Set rounding rules\nRound converted prices to clean numbers such as .99 or .00 so every currency looks natural to local shoppers. Set one rule for all, or one per currency."
);
function setup(extra = [], ai = fakeAI()) {
  const arts = [...splitArticles(KB_TEXT), ...extra.flatMap((x) => splitArticles(x))].map((a, i) => ({ ...a, id: "/p" + i }));
  const pages = Object.fromEntries(arts.map((a) => ["page:" + a.id, a.text]));
  const meta = { articles: arts.map((a) => ({ id: a.id, url: a.url, title: a.title, chars: a.text.length, off: false, src: "help" })) };
  return { KB: fakeKV({ "kb:meta": JSON.stringify(meta), [VEC_TODO]: "1", ...pages }), AI: ai, HELP_CENTER_URL: "https://h" };
}
const get = (env, q, headers = {}) => {
  const url = new URL("https://bot/search?" + q);
  return searchArticles(env, new Request(url, { headers }), url);
};
const ask = async (env, q, headers) => (await get(env, "q=" + encodeURIComponent(q), headers)).json();
const build = async (env) => {
  for (let i = 0; i < 10 && (await stepVectors(env)) !== null; i++);
};

test("sections: an article is cut at its headings; short sections join the one before, long ones are split", () => {
  const long = "A sentence that is long enough to stand on its own in a section of the article.\n".repeat(30);
  const s = sections(
    `# Title\nIntro of the article, long enough to be kept as its own piece of text for the search to find and show.\n## Step 1\n${long}\n### Need help?\nEmail us.`
  );
  assert.equal(s[0].heading, "");
  assert.match(s[0].text, /^Intro of the article/);
  assert.ok(s.length >= 3 && s.slice(1).every((x) => x.heading === "Step 1")); // the long section became several pieces
  assert.ok(s.every((x) => x.text.length <= 1300));
  assert.match(s.at(-1).text, /Need help\?\nEmail us\.$/); // too short to stand alone
  assert.deepEqual(sections(""), [{ heading: "", text: "" }]);
  assert.equal(sections("# T\n" + ("## H\n" + "A section with plenty of text of its own. ".repeat(4) + "\n").repeat(30)).length, 10);
  assert.equal(Math.max(...pack([3, 4])), 102); // 4/5 of 127
});

test("vectors are built a few articles per run; unchanged, switched-off and non help center pages are skipped", async () => {
  forget();
  const more = Array.from({ length: 15 }, (_, i) => article("https://h/a" + i, "A" + i, "x" + i));
  const env = setup([CURRENCY, ...more]);
  const meta = JSON.parse(env.KB.m.get("kb:meta"));
  meta.articles[0].off = true; // switched off on the Knowledge page
  meta.articles[1].src = "web"; // a website page, not a help center article
  env.KB.m.set("kb:meta", JSON.stringify(meta));
  assert.equal(await stepVectors(env), 2); // 18 articles left, 16 per run
  assert.equal(await stepVectors(env), 0);
  assert.equal(await stepVectors(env), null); // nothing left: the flag is gone
  assert.equal(env.KB.m.has(VEC_TODO), false);
  const built = await readVectors(env);
  assert.equal(built.rows.length, 18);
  assert.deepEqual(
    built.rows.find((r) => r.u === "https://h/currency").c.map((c) => c[0]),
    ["", "Set rounding rules"]
  );
  const before = env.AI.calls.length;
  await env.KB.put(VEC_TODO, "1"); // a sync that changed nothing the search can see
  assert.equal(await stepVectors(env), 0);
  assert.equal(env.AI.calls.length, before);
  // One article changed: only that one is embedded again, and the others keep their place
  meta.articles[2].chars++;
  env.KB.m.set("kb:meta", JSON.stringify(meta));
  await env.KB.put(VEC_TODO, "1");
  assert.equal(await stepVectors(env), 0);
  assert.equal(env.AI.calls.length, before + 1);
  assert.equal((await ask(env, "money")).results[0].url, "https://h/currency");
  // No AI binding: nothing happens, the bot is unaffected
  assert.equal(await stepVectors({ KB: env.KB }), null);
});

test("GET /search finds the article and its section by meaning, not by word", async () => {
  forget();
  const env = setup([CURRENCY]);
  await build(env);
  const res = await get(env, "q=" + encodeURIComponent("change the money shown to customers"), { origin: "https://h" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://h");
  const { results } = await res.json();
  assert.equal(results.length, 1); // the reranker sets the right article apart from the rest
  assert.deepEqual([results[0].url, results[0].title, results[0].heading], ["https://h/currency", "Add and manage currencies", ""]);
  assert.match(results[0].text, /^Show prices in the customer's currency/);
  assert.ok(results[0].score > 0.9);
  // Another language: the reranker is skipped, the vectors alone decide
  const rerankCalls = () => env.AI.calls.filter((m) => m === RERANK_MODEL).length;
  const n = rerankCalls();
  const vi = await ask(env, "đổi tiền tệ");
  assert.equal(vi.results[0].title, "Add and manage currencies");
  assert.equal(rerankCalls(), n);
  assert.deepEqual((await ask(env, "zzzzzz")).results, []);
  const debug = await (await get(env, "q=money&debug=1")).json();
  assert.deepEqual([debug.articles, debug.sections, debug.candidates.length], [5, 6, 5]);
  assert.ok(debug.candidates.every((c) => typeof c.cos === "number" && typeof c.rel === "number"));
});

test("choose: the reranker's verdict comes first, the vectors decide without it", () => {
  const c = (cos, rel) => ({ cos, rel });
  assert.deepEqual(
    choose([c(0.7, 0.1), c(0.6, 0.9), c(0.55, 0.3)]).map((x) => x.rel),
    [0.9, 0.3]
  );
  assert.deepEqual(choose([c(0.58, 0.01), c(0.5, 0.02)]), []); // judged and rejected, and the vectors are not sure either
  assert.equal(choose([c(0.7, 0.01), c(0.5, 0.02)]).length, 1); // rejected, but the vectors are very sure
  assert.deepEqual(
    choose([c(0.6), c(0.57), c(0.55), c(0.4)]).map((x) => x.cos),
    [0.6, 0.57]
  );
  assert.deepEqual(choose([c(0.5), c(0.4)]), []);
});

test("GET /search: other sites are refused; short queries, a missing AI binding and a failing model are handled", async () => {
  forget();
  const env = setup([CURRENCY]);
  await build(env);
  assert.equal((await get(env, "q=money", { origin: "https://evil.example" })).status, 403);
  assert.equal((await get(env, "q=money", { origin: "http://localhost:3001" })).status, 200);
  assert.deepEqual((await ask(env, "mo")).results, []);
  const calls = env.AI.calls.length;
  await get(env, "q=money");
  assert.equal(env.AI.calls.length, calls); // the same question is answered from memory
  forget();
  assert.equal((await get({ KB: env.KB, HELP_CENTER_URL: "https://h" }, "q=money")).status, 503);
  // The reranker is down: the vectors still answer
  forget();
  assert.equal((await ask({ ...env, AI: fakeAI({ rerankDown: true }) }, "cash")).results[0].url, "https://h/currency");
  // Everything is down: an error, never an exception out of the route
  forget();
  const broken = {
    ...env,
    AI: {
      run: async () => {
        throw new Error("down");
      },
    },
  };
  assert.equal((await get(broken, "q=cash")).status, 500);
});

test("GET /search: too many searches from one address are slowed down", async () => {
  forget();
  const env = setup([CURRENCY]);
  await build(env);
  let last;
  for (let i = 0; i < 45; i++) last = await get(env, "q=money", { "cf-connecting-ip": "1.2.3.4" });
  assert.equal(last.status, 429);
  assert.equal((await get(env, "q=money", { "cf-connecting-ip": "5.6.7.8" })).status, 200);
});

test("the worker routes /search, and a help center with no vectors yet asks the cron to build them", async () => {
  forget();
  // worker.js needs Cloudflare's runtime, so it cannot be loaded here: check that the route and the cron step are wired in
  const source = readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");
  assert.match(source, /p === "\/search"\) return searchArticles\(env, request, url\)/);
  assert.match(source, /stepVectors\(env\)/);
  const env = setup([CURRENCY]);
  env.KB.m.delete(VEC_TODO);
  assert.deepEqual((await ask(env, "money")).results, []);
  assert.equal(env.KB.m.get(VEC_TODO), "1");
});
