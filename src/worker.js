// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
/**
 * Support Bot — AI chatbot hỗ trợ khách trên Crisp. Sản phẩm, help center và mọi cách ứng xử điền trên /admin, không nằm trong code.
 * Chạy trên Cloudflare Workers, dùng Claude hoặc OpenAI (chọn trên /admin). Kiến thức: help center + trang website + snippet do team viết.
 *
 * Trang quản trị: /admin (đăng nhập bằng ADMIN_KEY)
 *   Huấn luyện: kiến thức, hướng dẫn, văn phong, chuyển người, hỏi ý kiến & nhắc khách
 *   Phân tích: hiệu suất, hội thoại, gợi ý cải thiện
 *   Cài đặt: sản phẩm, help center, chế độ, giờ làm việc, email, nhà cung cấp AI + khoá + model, sao lưu, nhật ký thay đổi
 *
 * Cloudflare → Worker → Settings → Variables and Secrets (nên để kiểu Secret):
 *   CRISP_IDENTIFIER, CRISP_KEY, CRISP_HOOK_SECRET, ADMIN_KEY (OPENAI_API_KEY, ANTHROPIC_API_KEY: tuỳ chọn, nhập khoá trên /admin cũng được)
 * Bindings: KV namespace tên KB.   Triggers → Cron: * * * * *
 *
 * Code Worker chia nhiều file, không gộp: mỗi file trong src/ là 1 file trên Cloudflare.
 *   worker.js      cổng vào (file này)
 *   bot.js, ai.js, followup.js, knowledge.js, ...   phần bot
 *   search.js      GET /search: tìm bài theo nghĩa cho ô search của help center
 *   admin/         API và đăng nhập của trang quản trị
 * Giao diện trang quản trị (React) nằm ngoài src/, ở thư mục admin-ui/: xem admin/ui.js.
 */

import { api } from "./admin/api.js";
import { isAdmin, login, logout } from "./admin/auth.js";
import { loginPage, statusPage } from "./admin/pages.js";
import { adminPage, uiFile } from "./admin/ui.js";
import { handleEvent, respond } from "./bot.js";
import { cfg, withConfig } from "./config.js";
import { freshTimestamp, verifySignature } from "./crisp.js";
import { processFollowups } from "./followup.js";
import { cronSync } from "./knowledge.js";
import { searchArticles, stepVectors } from "./search.js";

// Durable Object lo việc trả lời từng hội thoại (không bị giới hạn 30 giây sau webhook): xem conversation.js
export { Conversation } from "./conversation.js";
// Durable Object giữ hàng đợi nhắc khách, số liệu và nhật ký (nhiều hội thoại cùng sửa mà không đè nhau): xem store.js
export { Store } from "./store-object.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (request.method === "POST" && p === "/crisp/hooks") return onHook(request, env, ctx);
    // Ô search của help center: tìm bài theo nghĩa (search.js). Không cần đăng nhập, chỉ đọc tên và link bài.
    if (request.method === "GET" && p === "/search") return searchArticles(env, request, url, ctx);
    if (p === "/login" && request.method === "POST") return login(env, url, request);
    if (p === "/logout") return logout(url);
    if (p === "/admin" || p === "/admin/") {
      // Link cũ /admin?key=... không còn đăng nhập được (mật khẩu trong đường dẫn dễ lọt vào log, lịch sử trình duyệt): bỏ key khỏi đường dẫn
      if (url.searchParams.has("key")) return Response.redirect(`${url.origin}/admin`, 302);
      if (!(await isAdmin(env, request))) return loginPage(env, "/admin");
      return adminPage(env, url);
    }
    if (p.startsWith("/admin/assets/")) {
      if (!(await isAdmin(env, request))) return new Response("Sign in at /admin first", { status: 401 });
      return uiFile(env, request);
    }
    if (p.startsWith("/api/")) return api(env, request, url);
    if (p === "/report") return Response.redirect(`${url.origin}/admin#performance`, 302);
    if (p === "/settings") return Response.redirect(`${url.origin}/admin#content`, 302);
    if (p === "/" || p === "/status") return statusPage(await withConfig(env), url);
    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    // Mỗi phút: tiếp tục / bắt đầu đồng bộ kiến thức khi tới hạn, và gửi lời nhắc khách tới hạn. Lúc rảnh chỉ tốn 1 lần đọc KV và 1 lần đọc hàng đợi.
    ctx.waitUntil(cronSync(env).catch((e) => console.error("[kb] Lỗi:", e?.stack || e)));
    ctx.waitUntil(processFollowups(env, { reply: respond }).catch((e) => console.error("[followup] Lỗi:", e?.stack || e)));
    // Sau mỗi lần sync có thay đổi: tạo dần vector cho ô search của help center (search.js), 2 phút một lần
    // (KV cần tới ~1 phút để mọi nơi thấy bản vừa ghi). Lúc rảnh tốn 1 lần đọc KV.
    if (new Date(event.scheduledTime || Date.now()).getUTCMinutes() % 2 === 0)
      ctx.waitUntil(stepVectors(env).catch((e) => console.error("[search] Lỗi:", e?.stack || e)));
  },
};

export async function onHook(request, env, ctx) {
  const raw = await request.text();
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  if (cfg(env, "VERIFY_HOOKS") !== "false") {
    const ts = request.headers.get("x-crisp-request-timestamp");
    const ok = await verifySignature(env.CRISP_HOOK_SECRET || "", raw, body, ts, request.headers.get("x-crisp-signature"));
    // Chữ ký đúng nhưng request quá cũ: có thể là request thật bị ai đó bắt được rồi gửi lại → bỏ qua
    if (ok && !freshTimestamp(ts)) {
      console.warn("[hook] Request quá cũ, bỏ qua", body?.event);
      return new Response("ok");
    }
    if (!ok) {
      // Không ghi secret hay chữ ký ra log; chỉ ghi đủ để biết lỗi nằm ở đâu
      console.warn(
        "[hook] Sai chữ ký, bỏ qua",
        body?.event,
        `(CRISP_HOOK_SECRET ${env.CRISP_HOOK_SECRET ? "có" : "THIẾU"}, có header chữ ký: ${!!request.headers.get("x-crisp-signature")})`
      );
      return new Response("ok");
    }
  }
  // Trả lời Crisp ngay, xử lý ở nền (tối đa 30 giây)
  ctx.waitUntil(
    withConfig(env)
      .then((e) => handleEvent(body, e))
      .catch((e) => console.error("[hook] Lỗi:", e?.stack || e))
  );
  return new Response("ok");
}
