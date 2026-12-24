// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
/* Ô search của help center, tìm theo NGHĨA: GET /search?q=câu khách gõ
   → { results: [{ url, title, heading, text, score }] }, bài sát câu hỏi nhất trước, kèm mục (heading) và đoạn chữ khớp nhất.
   Khách không cần gõ đúng từ trong bài: gõ từ gần nghĩa, cả câu hỏi hay tiếng Việt cũng tìm được bài tiếng Anh.
   File này dùng chung cho mọi app: không ghi tên tính năng hay từ khoá riêng của app nào ở đây.

   Hai bước, đều dùng Workers AI của Cloudflare (binding AI trong wrangler.jsonc, hạn mức miễn phí theo ngày):
   1. Tìm ứng viên: model embedding đổi chữ thành dãy số ("vector"); hai đoạn gần nghĩa thì vector gần nhau.
      Mỗi bài được cắt theo từng mục (heading) và tạo vector sẵn sau mỗi lần sync (stepVectors, cron chạy dần).
      Lúc search chỉ đổi câu khách gõ thành vector rồi so với vector các mục, lấy các đoạn gần nhất (mỗi bài vài đoạn).
   2. Đọc lại: model reranker đọc câu hỏi cùng từng đoạn ứng viên và cho điểm "đoạn này có trả lời câu hỏi không".
      Đoạn nào được chấm cao thì cộng thêm điểm, nên bài có đoạn trả lời đúng câu hỏi vượt lên trên bài chỉ na ná.
      Model này chỉ giỏi tiếng Anh, nên câu có chữ ngoài bảng chữ cái tiếng Anh (tiếng Việt có dấu…) thì bỏ qua bước 2.
   File này không đụng tới phần trả lời chat. Thiếu binding AI thì /search báo 503 và bot vẫn chạy như cũ. */
import { cfg, withConfig } from "./config.js";
import { splitArticles } from "./retrieval.js";
import { clip, getJSON, json } from "./util.js";

export const EMBED_MODEL = "@cf/baai/bge-m3"; // model đa dụng: khách gõ tiếng gì cũng so được
export const RERANK_MODEL = "@cf/baai/bge-reranker-base";
export const VEC_V = 3; // đổi model hoặc cách cắt bài thì tăng số này: mọi bài được tạo vector lại
/* Một key duy nhất chứa mọi thứ: [4 byte: độ dài phần đầu][phần đầu JSON][vector Int8 của mọi đoạn][chữ của mọi đoạn, UTF-8].
   Phần đầu: { v, dim, rows: [{ id, u, t, s, c: [[heading, số byte chữ], …] }] }, đoạn nào trước thì vector và chữ của nó nằm trước.
   KV có thể trả về bản cũ trong ~1 phút sau khi ghi; để chung 1 key thì danh sách, vector và chữ không bao giờ lệch nhau. */
export const VEC_KEY = "kb:vectors";
export const VEC_TODO = "kb:vec:todo"; // knowledge.js đặt sau mỗi lần sync có thay đổi; xong thì xoá

const DOCS_PER_RUN = 16; // số bài tạo vector mỗi lần chạy (worker.js gọi 2 phút một lần, để lần sau đọc được đúng bản vừa ghi)
const EMBED_BATCH = 50; // số đoạn mỗi lần gọi model
const CHUNK_CHARS = 1200; // mục dài hơn thì cắt thành nhiều đoạn cỡ này
const CHUNKS_PER_DOC = 24;
const CAPTION_CHARS = 300; // phần chú thích ảnh đưa vào vector của mỗi đoạn
const SMALL_SECTION = 120; // mục ngắn hơn (vd một dòng ghi chú) gộp vào mục trước, không đứng riêng
const CONTACT_SECTION = 400; // mục ngắn hơn chừng này mà có địa chỉ email: lời mời liên hệ support, cũng gộp vào mục trước
const CANDIDATES = 24; // số đoạn gần nghĩa nhất đưa cho reranker đọc
const RERANK_BATCH = 12; // số đoạn mỗi lần gọi reranker (các lô gọi cùng lúc)
const PER_ARTICLE = 3; // trong đó mỗi bài tối đa chừng này đoạn, để reranker được đọc đúng mục trả lời câu hỏi
const MAX_RESULTS = 5;
const SNIPPET_CHARS = 200;
/* Điểm của một đoạn = cos + REL_BONUS × rel. Xem điểm thật để chỉnh: mở /search?q=...&debug=1
   cos = độ gần nghĩa của vector (bài liên quan thường 0.5 → 0.7, câu không liên quan gì tới help center dưới 0.45).
   rel = điểm reranker, 0 → 1. Reranker khắt khe: chấm cao thì đoạn đó gần như chắc chắn nói đúng chuyện khách hỏi,
   nhưng nó hay chấm 0 cho đoạn đúng khi khách gõ ngắn hoặc dùng từ khác với bài. Vì vậy chỉ dùng nó để CỘNG điểm. */
const REL_BONUS = 0.1;
const MIN_SCORE = 0.45; // bài đầu bảng thấp hơn mức này: coi như help center không có bài nào về câu khách gõ
const SPREAD = 0.05; // chỉ trả về bài không kém bài đầu bảng quá chừng này
const SAME_ARTICLE = 0.02; // các mục của MỘT bài điểm sát nhau cỡ này: coi như cả bài khớp, lấy mục đứng trước trong bài
const PER_MINUTE = 40; // mỗi IP tối đa chừng này lượt mỗi phút (đếm trong bộ nhớ, chỉ để chặn bớt spam)
const MEMORY_MS = 5 * 60 * 1000;

// Ảnh nằm trong chữ của bài dưới dạng "[Image: chú thích]", theo sau là chữ AI đọc được trong ảnh rồi dòng "[/Image]"
// (knowledge.js → withImages; ảnh chưa đọc hoặc không có gì để đọc thì chỉ có dòng đầu)
const IMAGE = /^\[Image(?:: (.*))?\]$/;
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;

/** Chữ của một bài (knowledge.js → extractPage: "# Tên bài", "## Mục", "- gạch đầu dòng"…) → các đoạn theo từng mục:
    { heading, text: chữ của bài (để hiện và để reranker đọc), seen: chú thích các ảnh trong mục đó (chỉ dùng khi tạo vector) }
    Chữ AI đọc trong ảnh (tên nút, menu, bảng…) cần cho bot trả lời chat, nhưng đưa vào đây thì làm loãng nghĩa của đoạn: bỏ. */
export function sections(body) {
  const lines = String(body || "").split("\n");
  const parts = [];
  let cur = { heading: "", text: "", seen: "" };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const image = line.match(IMAGE);
    if (image) {
      if (image[1]) cur.seen += image[1] + "\n";
      let end = i + 1;
      while (end < lines.length && lines[end] !== "[/Image]" && !IMAGE.test(lines[end])) end++;
      if (lines[end] === "[/Image]") i = end;
      continue;
    }
    const h = line.match(/^#{1,3} (.+)$/);
    if (!h) {
      cur.text += line + "\n";
    } else if (!parts.length && !cur.heading && !cur.text.trim() && line.startsWith("# ")) {
      // tên bài ở đầu: không phải một mục
    } else {
      parts.push(cur);
      cur = { heading: h[1].trim(), text: "", seen: "" };
    }
  }
  parts.push(cur);
  const out = [];
  for (const p of parts) {
    const text = p.text.replace(/\n{3,}/g, "\n\n").trim();
    const seen = p.seen.trim();
    if (!text && !seen && !p.heading) continue;
    const last = out[out.length - 1];
    // Lời mời liên hệ support ở cuối bài ("Need help?", "Still not working?" + email) mà đứng riêng thì đoạn đó chỉ còn
    // tên bài + "liên hệ support": câu chào hỏi hay nhờ giúp nào cũng khớp, và nó tranh chỗ của mục có nội dung thật.
    const contact = text.length < CONTACT_SECTION && EMAIL.test(text);
    if (last && (contact || (text.length < SMALL_SECTION && last.text.length < CHUNK_CHARS))) {
      last.text = `${last.text}\n${p.heading}\n${text}`.trim();
      last.seen = `${last.seen}\n${seen}`.trim();
      continue;
    }
    // Mục dài: cắt ở chỗ xuống dòng thành các đoạn cùng heading
    let piece = "";
    for (const line of text.split("\n")) {
      if (piece && piece.length + line.length > CHUNK_CHARS) {
        out.push({ heading: p.heading, text: piece.trim(), seen });
        piece = "";
      }
      piece += line + "\n";
    }
    out.push({ heading: p.heading, text: piece.trim().slice(0, CHUNK_CHARS * 2), seen });
  }
  if (!out.length) out.push({ heading: "", text: "", seen: "" });
  return out.slice(0, CHUNKS_PER_DOC);
}

/** Trang mục lục của help center (Docusaurus: danh sách thẻ 📄️ bài / 🗃️ nhóm) không phải bài: không đưa vào ô search */
export function isIndexPage(body) {
  const heads = String(body || "")
    .split("\n")
    .filter((line) => /^#{2,3} /.test(line));
  return heads.length > 0 && heads.every((line) => /^#{2,3} (\u{1F4C4}|\u{1F5C3})/u.test(line));
}

/** Gọi model embedding: mảng đoạn chữ → mảng vector */
export async function embed(env, texts) {
  const r = await env.AI.run(EMBED_MODEL, { text: texts });
  const data = r?.data;
  if (!Array.isArray(data) || data.length !== texts.length) throw new Error("embedding model returned no vectors");
  return data;
}

/** Gọi reranker: câu hỏi + các đoạn → điểm 0..1 của từng đoạn (cùng thứ tự). Model chấm từng đoạn riêng, nên chia lô không đổi điểm. */
export async function rerank(env, query, passages) {
  const raw = passages.map(() => null);
  const lots = [];
  for (let from = 0; from < passages.length; from += RERANK_BATCH) lots.push(from);
  await Promise.all(
    lots.map(async (from) => {
      const contexts = passages.slice(from, from + RERANK_BATCH).map((text) => ({ text }));
      const r = await env.AI.run(RERANK_MODEL, { query, contexts });
      if (!Array.isArray(r?.response)) throw new Error("reranker returned no scores");
      for (const x of r.response) if (Number.isInteger(x?.id) && x.id >= 0 && x.id < contexts.length) raw[from + x.id] = Number(x.score);
    })
  );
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
  let newDim = 0;
  if (batch.length) {
    const enc = new TextEncoder();
    const pages = await Promise.all(batch.map((d) => env.KB.get("page:" + d.id)));
    const parts = batch.map((d, i) => {
      const body = splitArticles(pages[i] || "")[0]?.body;
      return isIndexPage(body) ? [] : sections(body); // trang mục lục: giữ tên trong danh sách (khỏi xét lại) nhưng không có đoạn nào
    });
    // Đoạn nào cũng kèm tên bài và tên mục, để vector mang đủ ngữ cảnh; chú thích ảnh cũng nói đoạn đó về chuyện gì
    const inputs = parts.flatMap((p, i) => p.map((s) => [batch[i].title, s.heading, s.text, s.seen.slice(0, CAPTION_CHARS)].filter(Boolean).join("\n")));
    const vectors = [];
    for (let i = 0; i < inputs.length; i += EMBED_BATCH) vectors.push(...(await embed(env, inputs.slice(i, i + EMBED_BATCH))));
    if (vectors.length) newDim = vectors[0].length;
    let k = 0;
    batch.forEach((d, i) => {
      const texts = parts[i].map((s) => enc.encode(s.text));
      made.set(d.id, { c: parts[i].map((s, j) => [s.heading, texts[j].length]), vectors: vectors.slice(k, k + parts[i].length).map(pack), texts });
      k += parts[i].length;
    });
  }
  const dim = newDim || old.dim;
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

/** n đoạn gần nghĩa nhất với vector câu hỏi, mỗi bài tối đa perArticle đoạn:
    [{ url, title, heading, text, cos, at: thứ tự của đoạn trong bài }] */
export function nearest({ dim, rows, data, text }, qvec, n, perArticle) {
  let qn = 0;
  for (const x of qvec) qn += x * x;
  qn = Math.sqrt(qn) || 1;
  const all = [];
  let v = 0,
    t = 0;
  for (const r of rows) {
    r.c.forEach(([heading, bytes], at) => {
      let dot = 0;
      for (let i = 0; i < dim; i++) dot += data[v + i] * qvec[i];
      all.push({ r, at, heading, cos: dot / (127 * qn), from: t, bytes });
      v += dim;
      t += bytes;
    });
  }
  all.sort((a, b) => b.cos - a.cos);
  const taken = new Map();
  const out = [];
  for (const c of all) {
    const k = taken.get(c.r) || 0;
    if (k >= perArticle) continue;
    taken.set(c.r, k + 1);
    out.push(c);
    if (out.length >= n) break;
  }
  const dec = new TextDecoder();
  return out.map((c) => ({
    url: c.r.u,
    title: c.r.t,
    heading: c.heading,
    text: dec.decode(text.subarray(c.from, c.from + c.bytes)),
    cos: round(c.cos),
    at: c.at,
  }));
}

const round = (x) => Math.round(x * 1000) / 1000;

/** Các đoạn ứng viên (có cos, và rel nếu reranker đã đọc) → các bài trả về, bài sát câu hỏi nhất trước.
    Mỗi bài một dòng: điểm của bài là điểm đoạn cao nhất của nó (xem các ngưỡng ở đầu file). */
export function choose(cands) {
  const articles = new Map(); // url → { best, parts }
  for (const c of cands) {
    c.score = round(c.cos + REL_BONUS * (c.rel ?? 0));
    const a = articles.get(c.url) || { best: 0, parts: [] };
    a.best = Math.max(a.best, c.score);
    a.parts.push(c);
    articles.set(c.url, a);
  }
  const ranked = [...articles.values()].sort((a, b) => b.best - a.best);
  const floor = Math.max(MIN_SCORE, (ranked[0]?.best ?? 0) - SPREAD);
  return ranked
    .filter((a) => a.best >= floor)
    .slice(0, MAX_RESULTS)
    .map((a) => {
      const close = a.parts.filter((c) => c.score >= a.best - SAME_ARTICLE).sort((x, y) => x.at - y.at);
      return { ...close[0], score: a.best };
    });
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

/** GET /search?q=...
    Thêm &debug=1 để xem điểm của mọi đoạn ứng viên (cos, rel, score), không lọc ngưỡng;
    thêm &rerank=1 nữa để ép reranker đọc cả câu không phải tiếng Anh (chỉ để đo thử, khách không dùng tới). */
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
    const asked = q.toLowerCase();
    // Reranker chỉ giỏi tiếng Anh: câu có chữ khác (tiếng Việt có dấu…) thì chỉ xếp theo vector
    const english = /^[\x20-\x7e]+$/.test(q);
    const forced = !english && debug && url.searchParams.get("rerank") === "1";
    const key = forced ? asked + "\u0000rerank" : asked;
    let cands = answers.get(key);
    if (!cands) {
      const [qvec] = await embed(env, [asked]);
      if (qvec.length !== memory.vectors.dim) return json({ results: [] }, 200, cors);
      cands = nearest(memory.vectors, qvec, CANDIDATES, PER_ARTICLE);
      if ((english || forced) && cands.length > 1) {
        try {
          const passages = cands.map((c) => [c.title, c.heading, c.text.slice(0, CHUNK_CHARS)].filter(Boolean).join("\n") || c.url);
          const rel = await rerank(env, q, passages);
          cands.forEach((c, i) => (c.rel = round(rel[i])));
        } catch (e) {
          console.warn("[search] Reranker lỗi, xếp theo vector:", e?.message || e);
        }
      }
      if (answers.size > 300) answers.clear();
      answers.set(key, cands);
    }
    const show = (c) => ({
      url: c.url,
      title: c.title,
      heading: c.heading,
      text: clip(c.text, SNIPPET_CHARS),
      score: c.score,
      ...(debug ? { cos: c.cos, rel: c.rel, at: c.at } : {}),
    });
    const chosen = choose(cands);
    const body = debug
      ? {
          results: chosen.map(show),
          candidates: [...cands].sort((a, b) => b.score - a.score).map(show),
          articles: memory.vectors.rows.filter((r) => r.c.length).length,
          sections: memory.vectors.rows.reduce((n, r) => n + r.c.length, 0),
          version: VEC_V,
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
