// Ô search theo nghĩa của help center: tạo vector sau khi sync, GET /search. (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildIndex, splitArticles } from "../src/retrieval.js";
import { VEC_META, VEC_TODO, chunks, forget, pack, searchArticles, stepVectors } from "../src/search.js";
import { readFileSync } from "node:fs";
import { KB_TEXT, article, fakeKV } from "./helpers.mjs";

// Model giả: mỗi "ý" là một chiều; từ cùng nghĩa rơi vào cùng chiều (money = currency, tiền)
const IDEAS = [/money|currenc|tiền|cash/i, /switcher|language/i, /install|add app/i, /refund|billing|plan/i, /glossary|brand/i];
const fakeAI = (calls = []) => ({
  calls,
  run: async (model, { text }) => {
    calls.push(text);
    return { data: text.map((t) => [...IDEAS.map((re) => (t.match(new RegExp(re, "gi")) || []).length), 0.01]) };
  },
});

function setup(extra = []) {
  const arts = [...splitArticles(KB_TEXT), ...extra].map((a, i) => ({ ...a, id: "/p" + i }));
  const pages = Object.fromEntries(arts.map((a) => ["page:" + a.id, a.text]));
  const KB = fakeKV({ "kb:index": JSON.stringify(buildIndex(arts)), [VEC_TODO]: "1", ...pages });
  return { KB, AI: fakeAI(), HELP_CENTER_URL: "https://h" };
}
const CURRENCY = splitArticles(article("https://h/currency", "Add and manage currencies", "Show prices in the customer's currency and set rounding rules."));
const get = (env, q, headers = {}) => {
  const url = new URL("https://bot/search?" + q);
  return searchArticles(env, new Request(url, { headers }), url);
};
const build = async (env) => {
  for (let i = 0; i < 10 && (await stepVectors(env)) !== null; i++);
};

test("chunks: every chunk carries the title, long articles are capped", () => {
  const c = chunks("Title", ("para ".repeat(100) + "\n\n").repeat(20));
  assert.equal(c.length, 5);
  assert.ok(c.every((x) => x.startsWith("Title\n")));
  assert.deepEqual(chunks("Only title", ""), ["Only title"]);
  assert.equal(Math.max(...pack([3, 4])), 102); // 4/5 of 127
});

test("vectors are built a few articles per run, and unchanged articles are not embedded again", async () => {
  forget();
  const env = setup([...CURRENCY, ...splitArticles(article("https://h/a", "A", "x")), ...splitArticles(article("https://h/b", "B", "y"))]);
  assert.equal(await stepVectors(env), 1); // 7 articles, 6 per run
  assert.equal(await stepVectors(env), 0);
  assert.equal(await stepVectors(env), null); // nothing left: the flag is gone
  assert.equal(env.KB.m.has(VEC_TODO), false);
  assert.equal(JSON.parse(env.KB.m.get(VEC_META)).rows.length, 7);
  const before = env.AI.calls.length;
  await env.KB.put(VEC_TODO, "1"); // a sync that changed nothing the search can see
  assert.equal(await stepVectors(env), 0);
  assert.equal(env.AI.calls.length, before);
  // No AI binding: nothing happens, the bot is unaffected
  assert.equal(await stepVectors({ KB: env.KB }), null);
});

test("GET /search finds the article by meaning, not by word", async () => {
  forget();
  const env = setup(CURRENCY);
  await build(env);
  const res = await get(env, "q=" + encodeURIComponent("change the money shown to customers"), { origin: "https://h" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://h");
  const { results } = await res.json();
  assert.equal(results[0].url, "https://h/currency");
  assert.equal(results.length, 1); // the other articles are far below the first one
  const vi = await (await get(env, "q=" + encodeURIComponent("đổi tiền tệ"))).json();
  assert.equal(vi.results[0].title, "Add and manage currencies");
  const none = await (await get(env, "q=zzzzzz")).json();
  assert.deepEqual(none.results, []);
  const debug = await (await get(env, "q=money&debug=1")).json();
  assert.equal(debug.articles, 5);
  assert.ok(debug.results.length > 1);
});

test("GET /search: other sites are refused, short queries and a missing AI binding are handled", async () => {
  forget();
  const env = setup(CURRENCY);
  await build(env);
  assert.equal((await get(env, "q=money", { origin: "https://evil.example" })).status, 403);
  assert.equal((await get(env, "q=money", { origin: "http://localhost:3001" })).status, 200);
  assert.deepEqual((await (await get(env, "q=mo")).json()).results, []);
  const calls = env.AI.calls.length;
  await get(env, "q=money");
  assert.equal(env.AI.calls.length, calls); // the same question is answered from memory
  forget();
  assert.equal((await get({ KB: env.KB, HELP_CENTER_URL: "https://h" }, "q=money")).status, 503);
  // A failing model never throws out of the route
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
  const env = setup(CURRENCY);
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
  const env = setup(CURRENCY);
  env.KB.m.delete(VEC_TODO);
  assert.deepEqual((await (await get(env, "q=money")).json()).results, []);
  assert.equal(env.KB.m.get(VEC_TODO), "1");
});
