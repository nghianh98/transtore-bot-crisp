// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// API trang quản trị: Performance (số liệu tháng), Conversations (nhật ký) và Suggestions.
import { loadUsage } from "../../usage.js";
import { searchUsage } from "../../search.js";
import { callAI, productLine } from "../../ai.js";
import { unscheduleFollowups } from "../../followup.js";
import { crisp, isTeamReply } from "../../crisp.js";
import { asLog, forgetReplies, knownWebsite, logChange, normMonth, readLog } from "../../stats.js";
import { loadDoc, updateDoc } from "../../store.js";
import { localNow } from "../../time.js";
import { bad, clip } from "../../util.js";

export async function apiAnalytics(env, month) {
  const s = normMonth(await loadDoc(env, `stats:${month}`, {}));
  const customers = Object.keys(s.conv).length;
  const ids = Object.keys(s.botConv); // hội thoại bot có trả lời
  const person = (id) => !!s.human[id]; // một người trong team đã trả lời trong hội thoại này
  // Bot tự xử lý trọn vẹn: bot trả lời, không chuyển người, không ai trong team phải vào, khách không bỏ đi lúc bot hỏi thông tin
  const solvedBy = (id) => s.botConv[id] === "bot" && !person(id) && s.out[id] !== "abandoned";
  const handoff = ids.filter((id) => s.botConv[id] === "handoff").length;
  const confirmed = ids.filter((id) => solvedBy(id) && s.out[id] === "confirmed").length;
  const resolved = ids.filter(solvedBy).length;
  const abandoned = ids.filter((id) => s.botConv[id] === "bot" && !person(id) && s.out[id] === "abandoned").length;
  // Hội thoại của bot mà có người vào: sau khi bot chuyển người, hoặc người trong team tự vào
  const people = ids.filter(person).length;
  const peopleAfterHandoff = ids.filter((id) => person(id) && s.botConv[id] === "handoff").length;
  const waiting = handoff - peopleAfterHandoff; // bot đã chuyển người, team chưa trả lời
  // Hội thoại bot không trả lời: chỉ team trả lời, hoặc chưa ai trả lời
  const noBot = Object.keys(s.conv).filter((id) => !s.botConv[id]);
  const teamOnly = noBot.filter(person).length;
  const fbVals = Object.values(s.fb);
  const [y, m] = month.split("-").map(Number);
  const nDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const days = Array.from({ length: nDays }, (_, i) => ({ d: i + 1, customers: 0, involved: 0, answers: 0, handoffs: 0 }));
  for (const d of Object.values(s.conv)) if (days[+d - 1]) days[+d - 1].customers++;
  for (const [d, v] of Object.entries(s.days)) {
    const x = days[+d - 1];
    if (x) Object.assign(x, { answers: v.answers || 0, handoffs: v.handoffs || 0, involved: v.involved || 0 });
  }
  const topics = {};
  for (const [sid, c] of Object.entries({ ...s.cat, ...s.cls })) {
    const t = (topics[c] ||= { key: c, conv: 0, bot: 0, resolved: 0 });
    t.conv++;
    if (s.botConv[sid]) {
      t.bot++;
      if (solvedBy(sid)) t.resolved++;
    }
  }
  return {
    month,
    customers,
    involved: ids.length,
    resolved,
    confirmed,
    assumed: resolved - confirmed,
    handoff,
    abandoned,
    people,
    peopleAfterHandoff,
    waiting,
    teamOnly,
    noReply: noBot.length - teamOnly,
    // Hai nhóm cộng lại đúng bằng số hội thoại của bot: bot lo trọn (không chuyển người, không ai trong team vào),
    // và cần người (có người trả lời, hoặc bot đã chuyển người và đang chờ team)
    botAlone: ids.length - people - waiting,
    withPerson: people + waiting,
    // Số liệu của tháng có từ trước khi bot ghi nhận việc người trong team trả lời: trang admin gọi apiAnalyticsPeople để đếm lại
    peoplePending: !s.hb && customers + ids.length > 0,
    feedback: { up: fbVals.filter((x) => x === "up").length, down: fbVals.filter((x) => x === "down").length },
    bot: s.bot,
    days,
    classified: Object.keys(s.cls).length,
    topics: Object.values(topics).sort((a, b) => b.conv - a.conv),
    usage: await loadUsage(env, month), // AI đã dùng trong tháng (usage.js)
    search: await searchUsage(env, month), // trong đó, số lượt ô search của help center nhờ AI hiểu câu hỏi (search.js)
  };
}

/* Đếm lại "có người trong team trả lời" cho các hội thoại của một tháng được ghi TRƯỚC khi bot bắt đầu ghi nhận việc đó
   (số liệu chưa có cờ hb): đọc tin nhắn của từng hội thoại trên Crisp, mỗi lần gọi tối đa PEOPLE_BATCH hội thoại, mỗi hội thoại
   một request. Trang admin gọi lặp lại tới khi more = false. Hội thoại từ nay về sau thì bot tự ghi lúc nhân viên nhắn. */
const PEOPLE_BATCH = 25;
const sessionsOf = (s) => [...new Set([...Object.keys(s.conv), ...Object.keys(s.botConv)])];

export async function apiAnalyticsPeople(env, body) {
  if (!/^\d{4}-\d{2}$/.test(body.month || "")) bad("Choose a month");
  const key = `stats:${body.month}`;
  const s = normMonth(await loadDoc(env, key, {}));
  const todo = s.hb
    ? []
    : sessionsOf(s)
        .filter((id) => !s.human[id] && !s.hchk?.[id])
        .slice(0, PEOPLE_BATCH);
  const found = {}; // hội thoại đã xem → ngày người trong team trả lời lần đầu trong tháng (null = không có ai)
  let failed = false;
  const w = todo.length ? await knownWebsite(env) : null;
  for (const sid of todo) {
    if (!w) {
      found[sid] = null; // bot chưa biết website của Crisp: không đọc được, coi như không có ai
      continue;
    }
    try {
      const messages = (await crisp(env, "GET", `/website/${w}/conversation/${sid}/messages`)) || [];
      const first = messages.filter((x) => isTeamReply(env, x) && localNow(env, x.timestamp).month === body.month).sort((a, b) => a.timestamp - b.timestamp)[0];
      found[sid] = first ? localNow(env, first.timestamp).day : null;
    } catch (e) {
      // Hội thoại đã bị xoá trên Crisp: bỏ qua nó. Lỗi khác (Crisp bận, hết hạn mức): dừng, lần mở trang sau đếm tiếp.
      if (e?.status === 404) found[sid] = null;
      else {
        console.warn("[stats] Không đọc được hội thoại để đếm lại:", e?.message || e);
        failed = true;
        break;
      }
    }
  }
  if (!s.hb) {
    await updateDoc(env, key, (cur) => {
      const x = normMonth(cur);
      if (x.hb) return undefined;
      x.hchk ||= {};
      for (const [sid, day] of Object.entries(found)) {
        if (day) x.human[sid] ||= day;
        x.hchk[sid] = 1;
      }
      if (sessionsOf(x).every((id) => x.human[id] || x.hchk[id])) {
        x.hb = 1; // đã xem hết: từ đây số liệu tháng này đầy đủ
        delete x.hchk;
      }
      return x;
    });
  }
  const a = await apiAnalytics(env, body.month);
  return { ...a, more: a.peoplePending && !failed };
}

export async function apiLogUpdate(env, body, who = "") {
  const month = /^\d{4}-\d{2}$/.test(body.month || "") ? body.month : localNow(env).month;
  const ids = new Set([].concat(body.ids || [], body.id || []));
  await readLog(env, month); // gộp báo cáo cũ (gaps:YYYY-MM) vào nhật ký nếu chưa gộp
  // Bot có thể đang ghi câu trả lời mới vào nhật ký cùng lúc: sửa qua updateDoc để không đè mất dòng nào
  let hit = [];
  let left = new Set(); // các hội thoại vẫn còn câu trả lời trong nhật ký sau khi sửa
  await updateDoc(env, `log:${month}`, (raw) => {
    const log = asLog(raw);
    hit = log.items.filter((x) => ids.has(x.id));
    if (!hit.length) return undefined;
    if (body.remove === true) {
      log.items = log.items.filter((x) => !ids.has(x.id));
    } else if (body.del === true) {
      // Xoá hẳn khỏi trang Suggestions (không còn ở Open lẫn Handled). Câu trả lời của bot vẫn nằm ở trang Conversations,
      // chỉ bỏ dấu "thiếu kiến thức". Mục kiểu cũ (legacy) chỉ hiện ở Suggestions nên bỏ luôn khỏi nhật ký.
      log.items = log.items.filter((x) => !(ids.has(x.id) && x.legacy));
      for (const it of hit) {
        it.gap = false;
        delete it.st;
      }
    } else {
      for (const it of hit) {
        if (body.st === "fixed" || body.st === "dismissed") it.st = body.st;
        else delete it.st;
      }
    }
    left = new Set(log.items.map((x) => x.sid).filter(Boolean));
    return log;
  });
  if (!hit.length) bad("Conversation not found. Reload the page.");
  if (body.remove === true) {
    // Trang Conversations → Delete: xoá hẳn câu trả lời khỏi nhật ký (vd hội thoại team tự test). Nó biến mất ở
    // Conversations, Suggestions, Overview và được trừ khỏi số liệu tháng đó (stats.js → forgetReplies). Không hoàn tác được.
    await forgetReplies(env, month, hit, left);
    // Hội thoại bị xoá hết: bỏ luôn lời nhắc đang chờ gửi cho nó, để bot không nhắn thêm vào chat đó và không đếm lại.
    // (Trạng thái "đã chuyển người / nhân viên đang xử lý" của hội thoại thì giữ: nó quyết định bot có được trả lời không.)
    const gone = [...new Set(hit.map((x) => x.sid).filter((sid) => sid && !left.has(sid)))];
    const nudges = await unscheduleFollowups(env, gone);
    const convs = gone.length;
    await logChange(
      env,
      who,
      `Deleted ${hit.length} bot ${hit.length === 1 ? "reply" : "replies"} from Conversations${convs ? ` (${convs} whole conversation${convs === 1 ? "" : "s"})` : ""}`
    );
    return { removed: hit.map((x) => x.id), nudges };
  }
  return { items: hit };
}

export async function apiSuggest(env, body) {
  const month = /^\d{4}-\d{2}$/.test(body.month || "") ? body.month : localNow(env).month;
  const items = (await readLog(env, month)).items.filter((x) => x.gap && !x.st && x.q).slice(-80);
  if (items.length < 2) bad("Grouping needs at least 2 open questions.");
  const r = await callAI(env, {
    instructions:
      `You help the support team of ${productLine(env)} improve their support chatbot. ` +
      "Below is a numbered list of customer questions the bot could not answer with its knowledge. " +
      "Group questions about the same missing knowledge (at most 8 groups, biggest first; a question may stay alone in its group). " +
      'For each group give: "title": a short English description of the missing knowledge (max 12 words); ' +
      '"question": one clear English question that covers the group, to be used as a snippet title; "items": the numbers of the questions in the group.',
    input: [{ role: "user", content: items.map((x, i) => `${i + 1}. ${x.q.replace(/\s+/g, " ")}`).join("\n") }],
    schemaName: "gap_groups",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["groups"],
      properties: {
        groups: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["title", "question", "items"],
            properties: { title: { type: "string" }, question: { type: "string" }, items: { type: "array", items: { type: "integer" } } },
          },
        },
      },
    },
    maxTokens: 8000,
    timeoutMs: 60000, // người dùng admin chờ được lâu hơn khách trong chat
  });
  const groups = (r.groups || [])
    .slice(0, 8)
    .map((g) => ({
      title: clip(g.title, 120),
      question: clip(g.question, 300),
      ids: [...new Set((g.items || []).map((n) => items[n - 1]?.id).filter(Boolean))],
    }))
    .filter((g) => g.ids.length)
    .sort((a, b) => b.ids.length - a.ids.length);
  return { groups };
}
