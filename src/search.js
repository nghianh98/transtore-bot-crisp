// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
/* Tìm bài help center THEO NGHĨA cho ô search của help center: GET /search?q=câu khách gõ
   → { results: [{ url, title, score }] }, bài gần nghĩa nhất trước. Gõ "money" ra bài currency dù bài không có chữ "money".

   Cách chạy: model embedding của Cloudflare Workers AI (binding AI trong wrangler.jsonc, dùng hạn mức miễn phí theo ngày)
   đổi một đoạn chữ thành một dãy số ("vector"); hai đoạn gần nghĩa thì vector gần nhau.
   - Sau mỗi lần sync help center, cron đổi dần các bài mới/đã sửa thành vector (stepVectors), lưu trong KV.
   - Mỗi lần search chỉ đổi câu khách gõ thành vector rồi so với vector các bài (rất nhẹ).
   File này không đụng tới phần trả lời chat. Thiếu binding AI thì /search báo 503 và bot vẫn chạy như cũ. */
import { cfg, withConfig } from "./config.js";
import { splitArticles } from "./retrieval.js";
import { clip, getJSON, json, putJSON } from "./util.js";

export const MODEL = "@cf/baai/bge-m3"; // hiểu nhiều ngôn ngữ (khách gõ tiếng Việt vẫn ra bài tiếng Anh)
export const VEC_V = 1; // đổi model hoặc cách cắt bài thì tăng số này: mọi bài được tạo vector lại
export const VEC_KEY = "kb:vec"; // vector của mọi đoạn, nối liền nhau (Int8)
export const VEC_META = "kb:vec:meta"; // { v, dim, rows: [{ id, u, t, s, n }] } theo đúng thứ tự trong VEC_KEY
export const VEC_TODO = "kb:vec:todo"; // knowledge.js đặt sau mỗi lần sync có thay đổi; xong thì xoá

const DOCS_PER_RUN = 6; // số bài tạo vector mỗi phút: giữ mỗi lần chạy thật nhẹ
const CHUNK_CHARS = 1200; // mỗi bài cắt thành vài đoạn cỡ này, đoạn nào cũng kèm tên bài
const CHUNKS_PER_DOC = 5;
const MAX_RESULTS = 5;
/* Ngưỡng điểm (0 → 1, càng cao càng gần nghĩa). Bài dưới MIN_SCORE, hoặc kém bài đầu quá SPREAD, thì không trả về.
   Xem điểm thật để chỉnh: mở /search?q=...&debug=1 */
const MIN_SCORE = 0.45;
const SPREAD = 0.08;
const PER_MINUTE = 40; // mỗi IP tối đa chừng này lượt mỗi phút (đếm trong bộ nhớ, chỉ để chặn bớt spam)
const MEMORY_MS = 5 * 60 * 1000;

/** Một bài → các đoạn để tạo vector */
export function chunks(title, body) {
  const out = [];
  let cur = "";
  for (const para of String(body || "").split(/\n{2,}|\n(?=#)/)) {
    if (cur && cur.length + para.length > CHUNK_CHARS) {
      out.push(cur);
      cur = "";
    }
    cur += (cur ? "\n" : "") + para.trim();
  }
  if (cur.trim()) out.push(cur);
  if (!out.length) out.push("");
  return out.slice(0, CHUNKS_PER_DOC).map((c) => `${title}\n${c.slice(0, CHUNK_CHARS * 2)}`.trim());
}

/** Gọi model: mảng đoạn chữ → mảng vector */
export async function embed(env, texts) {
  const r = await env.AI.run(MODEL, { text: texts });
  const data = r?.data;
  if (!Array.isArray(data) || data.length !== texts.length) throw new Error("embedding model returned no vectors");
  return data;
}

/** Vector số thực → Int8 đã chuẩn hoá độ dài (nhỏ gấp 4, so sánh vẫn đúng) */
export function pack(vec) {
  let norm = 0;
  for (const x of vec) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return Int8Array.from(vec, (x) => Math.round((x / norm) * 127));
}

// Dấu nhận biết bài đã đổi mà không phải đọc lại nội dung: số ký tự + số từ trong bảng tra (retrieval.js)
const sig = (d) => `${d.c}:${d.len}:${d.t}`;

async function readVectors(env) {
  const meta = await getJSON(env, VEC_META);
  if (!meta || meta.v !== VEC_V || !Array.isArray(meta.rows)) return { dim: 0, rows: [], data: new Int8Array(0) };
  const buf = await env.KB.get(VEC_KEY, "arrayBuffer");
  const data = buf ? new Int8Array(buf) : new Int8Array(0);
  const need = meta.rows.reduce((n, r) => n + r.n, 0) * meta.dim;
  return data.length === need ? { dim: meta.dim, rows: meta.rows, data } : { dim: 0, rows: [], data: new Int8Array(0) };
}

/** Cron (mỗi phút): còn bài chưa có vector thì làm tiếp vài bài. Lúc rảnh chỉ tốn 1 lần đọc KV. → số bài còn lại, hoặc null khi không có việc */
export async function stepVectors(env) {
  if (!env.AI || !env.KB) return null;
  if (!(await env.KB.get(VEC_TODO))) return null;
  const index = await getJSON(env, "kb:index");
  const docs = (index?.docs || []).filter((d) => d.id && d.u);
  const old = await readVectors(env);
  const have = new Map();
  let at = 0;
  for (const r of old.rows) {
    have.set(r.id, { r, at });
    at += r.n * old.dim;
  }
  const fresh = (d) => have.get(d.id)?.r.s === sig(d);
  const pending = docs.filter((d) => !fresh(d));
  const batch = pending.slice(0, DOCS_PER_RUN);
  const made = new Map(); // id → { n, vectors: Int8Array[] }
  if (batch.length) {
    const pages = await Promise.all(batch.map((d) => env.KB.get("page:" + d.id)));
    const parts = batch.map((d, i) => {
      const a = splitArticles(pages[i] || "")[0];
      return chunks(d.t, a?.body || "");
    });
    const vectors = await embed(env, parts.flat());
    let k = 0;
    batch.forEach((d, i) => {
      made.set(d.id, vectors.slice(k, k + parts[i].length).map(pack));
      k += parts[i].length;
    });
  }
  const dim = made.size ? [...made.values()][0][0].length : old.dim;
  const sameDim = dim === old.dim;
  const rows = [];
  const pieces = [];
  for (const d of docs) {
    if (made.has(d.id)) {
      const v = made.get(d.id);
      rows.push({ id: d.id, u: d.u, t: d.t, s: sig(d), n: v.length });
      pieces.push(...v);
    } else if (fresh(d) && sameDim) {
      const { r, at: from } = have.get(d.id);
      rows.push(r);
      pieces.push(old.data.subarray(from, from + r.n * old.dim));
    }
  }
  const data = new Int8Array(pieces.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of pieces) {
    data.set(p, off);
    off += p.length;
  }
  await env.KB.put(VEC_KEY, data.buffer);
  await putJSON(env, VEC_META, { v: VEC_V, dim, rows, at: Date.now() });
  memory = null;
  const left = pending.length - batch.length;
  if (left <= 0) await env.KB.delete(VEC_TODO);
  return Math.max(0, left);
}

/** Điểm từng bài với vector câu hỏi = đoạn gần nghĩa nhất của bài đó */
export function scoreDocs({ dim, rows, data }, qvec) {
  let qn = 0;
  for (const x of qvec) qn += x * x;
  qn = Math.sqrt(qn) || 1;
  const out = [];
  let off = 0;
  for (const r of rows) {
    let best = -1;
    for (let c = 0; c < r.n; c++, off += dim) {
      let dot = 0;
      for (let i = 0; i < dim; i++) dot += data[off + i] * qvec[i];
      const s = dot / (127 * qn);
      if (s > best) best = s;
    }
    out.push({ url: r.u, title: r.t, score: Math.round(best * 1000) / 1000 });
  }
  return out.sort((a, b) => b.score - a.score);
}

export const pickResults = (scored) => {
  const top = scored[0]?.score ?? 0;
  return scored.filter((r) => r.score >= MIN_SCORE && r.score >= top - SPREAD).slice(0, MAX_RESULTS);
};

// Bộ nhớ tạm của từng máy chạy Worker (mất khi máy đó nghỉ): đỡ đọc KV và đỡ gọi model cho câu vừa hỏi
let memory = null; // { until, origin, vectors }
const answers = new Map(); // câu hỏi → kết quả
const hits = new Map(); // ip → { n, until }
export const forget = () => {
  memory = null;
  answers.clear();
  hits.clear();
};

const isLocal = (origin) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

function overLimit(ip, now) {
  if (hits.size > 5000) hits.clear();
  const h = hits.get(ip);
  if (!h || now > h.until) {
    hits.set(ip, { n: 1, until: now + 60000 });
    return false;
  }
  return ++h.n > PER_MINUTE;
}

/** GET /search?q=... (thêm &debug=1 để xem điểm của 10 bài đầu, không lọc ngưỡng) */
export async function searchArticles(env, request, url) {
  const origin = request.headers.get("origin") || "";
  const now = Date.now();
  try {
    if (!memory || now > memory.until) {
      const e = await withConfig(env);
      let helpOrigin = "";
      try {
        helpOrigin = new URL(cfg(e, "HELP_CENTER_URL")).origin;
      } catch {}
      const vectors = env.KB ? await readVectors(env) : { dim: 0, rows: [], data: new Int8Array(0) };
      // Chưa có vector nào (vừa bật tính năng, chưa sync lần nào từ đó): nhờ cron tạo ngay, và hỏi lại sớm hơn
      if (!vectors.rows.length && env.KB && env.AI) await env.KB.put(VEC_TODO, "1");
      memory = { until: now + (vectors.rows.length ? MEMORY_MS : 30000), origin: helpOrigin, vectors };
      answers.clear();
    }
    // Trình duyệt chỉ được gọi từ chính help center của app (và localhost khi test ở máy)
    const allowed = !origin || origin === memory.origin || isLocal(origin);
    const cors = allowed && origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
    if (!allowed) return json({ error: "origin not allowed" }, 403);
    if (!env.AI) return json({ error: "search is not set up (AI binding missing)", results: [] }, 503, cors);
    if (overLimit(request.headers.get("cf-connecting-ip") || "?", now))
      return json({ error: "too many searches, try again in a minute", results: [] }, 429, cors);

    const q = clip(url.searchParams.get("q"), 200).toLowerCase();
    const debug = url.searchParams.get("debug") === "1";
    if (q.length < 3 || !memory.vectors.rows.length) return json({ results: [] }, 200, cors);
    let scored = answers.get(q);
    if (!scored) {
      const [qvec] = await embed(env, [q]);
      if (qvec.length !== memory.vectors.dim) return json({ results: [] }, 200, cors);
      scored = scoreDocs(memory.vectors, qvec).slice(0, 10);
      if (answers.size > 300) answers.clear();
      answers.set(q, scored);
    }
    const body = debug ? { results: scored, articles: memory.vectors.rows.length } : { results: pickResults(scored) };
    return json(body, 200, { ...cors, "cache-control": debug ? "no-store" : "public, max-age=300" });
  } catch (e) {
    console.warn("[search] Lỗi:", e?.message || e);
    return json(
      { error: "search failed", results: [] },
      500,
      origin && (isLocal(origin) || origin === memory?.origin) ? { "access-control-allow-origin": origin } : {}
    );
  }
}
