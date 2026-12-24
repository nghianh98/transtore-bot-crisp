// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
/* Ô search của help center, tìm theo NGHĨA: GET /search?q=câu khách gõ
   → { results: [{ url, title, heading, text, score }] }, bài sát câu hỏi nhất trước, kèm mục (heading) và đoạn chữ khớp nhất.
   Gõ "money" ra bài currency, gõ cả câu hỏi hay gõ tiếng Việt vẫn ra bài tiếng Anh.

   Hai bước, đều dùng Workers AI của Cloudflare (binding AI trong wrangler.jsonc, hạn mức miễn phí theo ngày):
   1. Tìm ứng viên: model embedding đổi chữ thành dãy số ("vector"); hai đoạn gần nghĩa thì vector gần nhau.
      Mỗi bài được cắt theo từng mục (heading) và tạo vector sẵn sau mỗi lần sync (stepVectors, cron chạy dần).
      Lúc search chỉ đổi câu khách gõ thành vector rồi so với vector các mục: rất nhẹ.
   2. Chấm lại: model reranker đọc câu hỏi cùng từng đoạn ứng viên và cho điểm "đoạn này có trả lời câu hỏi không".
      Bước này mới tách rõ bài đúng với bài chỉ na ná. Model này chỉ giỏi tiếng Anh, nên câu có chữ ngoài bảng chữ cái
      tiếng Anh (tiếng Việt có dấu…) thì bỏ qua bước 2, xếp theo bước 1.
   File này không đụng tới phần trả lời chat. Thiếu binding AI thì /search báo 503 và bot vẫn chạy như cũ. */
import { cfg, withConfig } from "./config.js";
import { splitArticles } from "./retrieval.js";
import { clip, getJSON, json } from "./util.js";

export const EMBED_MODEL = "@cf/baai/bge-m3"; // hiểu nhiều ngôn ngữ
export const RERANK_MODEL = "@cf/baai/bge-reranker-base";
export const VEC_V = 2; // đổi model hoặc cách cắt bài thì tăng số này: mọi bài được tạo vector lại
/* Một key duy nhất chứa mọi thứ: [4 byte: độ dài phần đầu][phần đầu JSON][vector Int8 của mọi đoạn][chữ của mọi đoạn, UTF-8].
   Phần đầu: { v, dim, rows: [{ id, u, t, s, c: [[heading, số byte chữ], …] }] }, đoạn nào trước thì vector và chữ của nó nằm trước.
   KV có thể trả về bản cũ trong ~1 phút sau khi ghi; để chung 1 key thì danh sách, vector và chữ không bao giờ lệch nhau. */
export const VEC_KEY = "kb:vectors";
export const VEC_TODO = "kb:vec:todo"; // knowledge.js đặt sau mỗi lần sync có thay đổi; xong thì xoá

const DOCS_PER_RUN = 16; // số bài tạo vector mỗi lần chạy (worker.js gọi 2 phút một lần, để lần sau đọc được đúng bản vừa ghi)
const EMBED_BATCH = 50; // số đoạn mỗi lần gọi model
const CHUNK_CHARS = 1200; // mục dài hơn thì cắt thành nhiều đoạn cỡ này
const CHUNKS_PER_DOC = 10;
const SMALL_SECTION = 120; // mục ngắn hơn (vd "Need help?" cuối mỗi bài) gộp vào mục trước, không đứng riêng
const CANDIDATES = 12; // số bài đưa cho reranker chấm lại
const MAX_RESULTS = 6;
const SNIPPET_CHARS = 200;
/* Ngưỡng (0 → 1, càng cao càng sát câu hỏi). Xem điểm thật để chỉnh: mở /search?q=...&debug=1
   rel = điểm reranker, cos = điểm vector. Có điểm reranker thì lấy bài rel ≥ MIN_REL; không bài nào đạt (hoặc câu không
   phải tiếng Anh) thì lấy theo cos: ≥ MIN_COS và không kém bài đầu quá COS_SPREAD. */
const MIN_REL = 0.2;
const MIN_COS = 0.52;
const COS_SPREAD = 0.04;
const COS_AFTER_RERANK = 0.6; // reranker đã chê hết thì chỉ tin vector khi điểm rất cao
const PER_MINUTE = 40; // mỗi IP tối đa chừng này lượt mỗi phút (đếm trong bộ nhớ, chỉ để chặn bớt spam)
const MEMORY_MS = 5 * 60 * 1000;

/** Chữ của một bài (knowledge.js → extractPage: "# Tên bài", "## Mục", "- gạch đầu dòng"…) → các đoạn { heading, text } theo từng mục */
export function sections(body) {
  const parts = [];
  let cur = { heading: "", text: "" };
  for (const line of String(body || "").split("\n")) {
    const h = line.match(/^#{1,3} (.+)$/);
    if (!h) {
      cur.text += line + "\n";
    } else if (!parts.length && !cur.heading && !cur.text.trim() && line.startsWith("# ")) {
      // tên bài ở đầu: không phải một mục
    } else {
      parts.push(cur);
      cur = { heading: h[1].trim(), text: "" };
    }
  }
  parts.push(cur);
  const out = [];
  for (const p of parts) {
    const text = p.text.replace(/\n{3,}/g, "\n\n").trim();
    if (!text && !p.heading) continue;
    const last = out[out.length - 1];
    if (last && text.length < SMALL_SECTION && last.text.length < CHUNK_CHARS) {
      last.text = `${last.text}\n${p.heading}\n${text}`.trim();
      continue;
    }
    // Mục dài: cắt ở chỗ xuống dòng thành các đoạn cùng heading
    let piece = "";
    for (const line of text.split("\n")) {
      if (piece && piece.length + line.length > CHUNK_CHARS) {
        out.push({ heading: p.heading, text: piece.trim() });
        piece = "";
      }
      piece += line + "\n";
    }
    out.push({ heading: p.heading, text: piece.trim().slice(0, CHUNK_CHARS * 2) });
  }
  if (!out.length) out.push({ heading: "", text: "" });
  return out.slice(0, CHUNKS_PER_DOC);
}

/** Gọi model embedding: mảng đoạn chữ → mảng vector */
export async function embed(env, texts) {
  const r = await env.AI.run(EMBED_MODEL, { text: texts });
  const data = r?.data;
  if (!Array.isArray(data) || data.length !== texts.length) throw new Error("embedding model returned no vectors");
  return data;
}

/** Gọi reranker: câu hỏi + các đoạn → điểm 0..1 của từng đoạn (cùng thứ tự) */
export async function rerank(env, query, passages) {
  const r = await env.AI.run(RERANK_MODEL, { query, contexts: passages.map((text) => ({ text })) });
  if (!Array.isArray(r?.response)) throw new Error("reranker returned no scores");
  const raw = passages.map(() => null);
  for (const x of r.response) if (Number.isInteger(x?.id) && x.id >= 0 && x.id < raw.length) raw[x.id] = Number(x.score);
  // Model trả điểm thô (số âm = không liên quan); đổi về 0..1. Đã là 0..1 thì giữ nguyên.
  const isRaw = raw.some((s) => s !== null && (s < 0 || s > 1));
  return raw.map((s) => (s === null || Number.isNaN(s) ? 0 : isRaw ? 1 / (1 + Math.exp(-s)) : s));
}

/** Vector số thực → Int8 đã chuẩn hoá độ dài (nhỏ gấp 4, so sánh vẫn đúng) */
export function pack(vec) {
  let norm = 0;
  for (const x of vec) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return Int8Array.from(vec, (x) => Math.round((x / norm) * 127));
}

const none = () => ({ dim: 0, rows: [], data: new Int8Array(0), text: new Uint8Array(0) });
const textBytes = (row) => row.c.reduce((n, c) => n + c[1], 0);

export async function readVectors(env) {
  const buf = await env.KB.get(VEC_KEY, "arrayBuffer");
  if (!buf || buf.byteLength < 4) return none();
  try {
    const headLen = new DataView(buf).getUint32(0, true);
    const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, headLen)));
    if (head.v !== VEC_V || !Array.isArray(head.rows)) return none();
    const vecLen = head.rows.reduce((n, r) => n + r.c.length, 0) * head.dim;
    const text = new Uint8Array(buf, 4 + headLen + vecLen);
    if (text.length !== head.rows.reduce((n, r) => n + textBytes(r), 0)) return none();
    return { dim: head.dim, rows: head.rows, data: new Int8Array(buf, 4 + headLen, vecLen), text };
  } catch {
    return none();
  }
}

function writeVectors(env, dim, rows, vectors, texts) {
  const head = new TextEncoder().encode(JSON.stringify({ v: VEC_V, dim, rows, at: Date.now() }));
  const size = (list) => list.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(4 + head.length + size(vectors) + size(texts));
  new DataView(out.buffer).setUint32(0, head.length, true);
  out.set(head, 4);
  let off = 4 + head.length;
  for (const p of [...vectors, ...texts]) {
    out.set(new Uint8Array(p.buffer, p.byteOffset, p.length), off);
    off += p.length;
  }
  return env.KB.put(VEC_KEY, out.buffer);
}

/** Cron: còn bài chưa có vector thì làm tiếp vài bài. Lúc rảnh chỉ tốn 1 lần đọc KV. → số bài còn lại, hoặc null khi không có việc */
export async function stepVectors(env) {
  if (!env.AI || !env.KB) return null;
  if (!(await env.KB.get(VEC_TODO))) return null;
  // Chỉ bài help center đang bật (trang website thêm tay và bài đã tắt trên trang Knowledge không vào ô search)
  const meta = await getJSON(env, "kb:meta");
  const docs = (meta?.articles || []).filter((a) => !a.off && a.src === "help" && a.id && a.url);
  const old = await readVectors(env);
  const have = new Map();
  let v = 0,
    t = 0;
  for (const r of old.rows) {
    have.set(r.id, { r, v, t });
    v += r.c.length * old.dim;
    t += textBytes(r);
  }
  const sig = (d) => `${d.chars}:${d.title}`; // bài đổi thì số ký tự hoặc tên đổi: khỏi phải đọc lại nội dung để so
  const fresh = (d) => have.get(d.id)?.r.s === sig(d);
  const pending = docs.filter((d) => !fresh(d));
  const batch = pending.slice(0, DOCS_PER_RUN);
  const made = new Map(); // id → { c, vectors, texts }
  if (batch.length) {
    const enc = new TextEncoder();
    const pages = await Promise.all(batch.map((d) => env.KB.get("page:" + d.id)));
    const parts = batch.map((d, i) => sections(splitArticles(pages[i] || "")[0]?.body));
    // Đoạn nào cũng kèm tên bài và tên mục, để vector mang đủ ngữ cảnh
    const inputs = parts.flatMap((p, i) => p.map((s) => [batch[i].title, s.heading, s.text].filter(Boolean).join("\n")));
    const vectors = [];
    for (let i = 0; i < inputs.length; i += EMBED_BATCH) vectors.push(...(await embed(env, inputs.slice(i, i + EMBED_BATCH))));
    let k = 0;
    batch.forEach((d, i) => {
      const texts = parts[i].map((s) => enc.encode(s.text));
      made.set(d.id, { c: parts[i].map((s, j) => [s.heading, texts[j].length]), vectors: vectors.slice(k, k + parts[i].length).map(pack), texts });
      k += parts[i].length;
    });
  }
  const dim = made.size ? [...made.values()][0].vectors[0].length : old.dim;
  const rows = [];
  const vectors = [];
  const texts = [];
  for (const d of docs) {
    const m = made.get(d.id);
    if (m) {
      rows.push({ id: d.id, u: d.url, t: d.title, s: sig(d), c: m.c });
      vectors.push(...m.vectors);
      texts.push(...m.texts);
    } else if (fresh(d) && dim === old.dim) {
      const h = have.get(d.id);
      rows.push(h.r);
      vectors.push(old.data.subarray(h.v, h.v + h.r.c.length * old.dim));
      texts.push(old.text.subarray(h.t, h.t + textBytes(h.r)));
    }
  }
  if (batch.length || rows.length !== old.rows.length) await writeVectors(env, dim, rows, vectors, texts);
  memory = null;
  const left = pending.length - batch.length;
  if (left <= 0) {
    await env.KB.delete(VEC_TODO);
    // Bản đầu tiên của tính năng này lưu ở 2 key khác: dọn đi
    await Promise.all(["kb:vec", "kb:vec:meta"].map((k) => env.KB.delete(k)));
  }
  return Math.max(0, left);
}

/** Mỗi bài lấy đoạn gần nghĩa nhất với vector câu hỏi → n bài điểm cao nhất: [{ url, title, heading, text, cos }] */
export function nearest({ dim, rows, data, text }, qvec, n) {
  let qn = 0;
  for (const x of qvec) qn += x * x;
  qn = Math.sqrt(qn) || 1;
  const best = [];
  let v = 0,
    t = 0;
  for (const r of rows) {
    let top = { cos: -1 };
    for (const [heading, bytes] of r.c) {
      let dot = 0;
      for (let i = 0; i < dim; i++) dot += data[v + i] * qvec[i];
      const cos = dot / (127 * qn);
      if (cos > top.cos) top = { cos, heading, from: t, bytes };
      v += dim;
      t += bytes;
    }
    best.push({ url: r.u, title: r.t, ...top });
  }
  const dec = new TextDecoder();
  return best
    .sort((a, b) => b.cos - a.cos)
    .slice(0, n)
    .map(({ url, title, heading, cos, from, bytes }) => ({
      url,
      title,
      heading,
      text: dec.decode(text.subarray(from, from + bytes)),
      cos: Math.round(cos * 1000) / 1000,
    }));
}

/** Bài nào đủ sát để trả về (xem các ngưỡng ở đầu file). rel chỉ có khi reranker đã chấm. */
export function choose(cands) {
  const judged = cands.some((c) => c.rel !== undefined);
  if (judged) {
    const good = cands.filter((c) => c.rel >= MIN_REL).sort((a, b) => b.rel - a.rel);
    if (good.length) return good.slice(0, MAX_RESULTS);
  }
  const byCos = [...cands].sort((a, b) => b.cos - a.cos);
  const floor = Math.max(judged ? COS_AFTER_RERANK : MIN_COS, (byCos[0]?.cos ?? 0) - COS_SPREAD);
  return byCos.filter((c) => c.cos >= floor).slice(0, MAX_RESULTS);
}

// Bộ nhớ tạm của từng máy chạy Worker (mất khi máy đó nghỉ): đỡ đọc KV và đỡ gọi model cho câu vừa hỏi
let memory = null; // { until, origin, vectors }
const answers = new Map(); // câu hỏi → các bài ứng viên đã chấm điểm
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

/** GET /search?q=... (thêm &debug=1 để xem điểm của mọi bài ứng viên, không lọc ngưỡng) */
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
      const vectors = env.KB ? await readVectors(env) : none();
      // Chưa có vector nào (vừa bật tính năng, hoặc vừa đổi cách tạo vector): nhờ cron tạo ngay, và hỏi lại sớm hơn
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

    const q = clip(url.searchParams.get("q"), 200);
    const debug = url.searchParams.get("debug") === "1";
    if (q.length < 3 || !memory.vectors.rows.length) return json({ results: [], articles: debug ? memory.vectors.rows.length : undefined }, 200, cors);
    const key = q.toLowerCase();
    let cands = answers.get(key);
    if (!cands) {
      const [qvec] = await embed(env, [key]);
      if (qvec.length !== memory.vectors.dim) return json({ results: [] }, 200, cors);
      cands = nearest(memory.vectors, qvec, CANDIDATES);
      // Reranker chỉ giỏi tiếng Anh: câu có chữ khác (tiếng Việt có dấu…) thì giữ thứ tự theo vector
      if (/^[\x20-\x7e]+$/.test(q) && cands.length > 1) {
        try {
          const rel = await rerank(
            env,
            q,
            cands.map((c) => [c.title, c.heading, c.text.slice(0, CHUNK_CHARS)].filter(Boolean).join("\n"))
          );
          cands.forEach((c, i) => (c.rel = Math.round(rel[i] * 1000) / 1000));
        } catch (e) {
          console.warn("[search] Reranker lỗi, xếp theo vector:", e?.message || e);
        }
      }
      if (answers.size > 300) answers.clear();
      answers.set(key, cands);
    }
    const snippet = (text) => clip(text, SNIPPET_CHARS);
    const show = (c) => ({
      url: c.url,
      title: c.title,
      heading: c.heading,
      text: snippet(c.text),
      score: c.rel ?? c.cos,
      ...(debug ? { cos: c.cos, rel: c.rel } : {}),
    });
    const chosen = choose(cands);
    const body = debug
      ? {
          results: chosen.map(show),
          candidates: cands.map(show),
          articles: memory.vectors.rows.length,
          sections: memory.vectors.rows.reduce((n, r) => n + r.c.length, 0),
        }
      : { results: chosen.map(show) };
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
