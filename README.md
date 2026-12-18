# Support Bot (đang dùng cho Transtore)

Bot AI trả lời khách trên Crisp khi team offline, kiểu Intercom Fin. Chạy trên Cloudflare Workers, plugin Crisp riêng `urn:transtore.team:transtore-bot:0`.

| Worker | Dùng để | Admin | Dữ liệu (KV) |
|---|---|---|---|
| `transtore-bot-crisp` | Bot thật, deploy từ repo này | https://transtore-bot-crisp.transtore.workers.dev/admin | `transtore-bot-kb` |
| `transtore-bot` | Bot cũ, sửa trên dashboard. **Đã tắt** (không URL, không cron), giữ nguyên code, khoá và lịch sử. Không xoá. | | `transtore-bot-kb` |

Muốn thử code trước khi đưa lên: chạy ở máy (`npm run dev`) và dùng khung Test the bot.

Webhook Crisp gửi về `/crisp/hooks` của bot thật.

Code không chứa nội dung riêng của app nào: sản phẩm, help center, múi giờ, cách trả lời, khi nào chuyển người… đều điền trên admin. Muốn chạy bot cho app khác: xem [Dùng bot cho app khác](#dùng-bot-cho-app-khác).

Code gồm 2 phần: Worker (bot + API của admin) trong [src/](src/), và giao diện trang admin viết bằng React trong [admin-ui/](admin-ui/). Sơ đồ từng file: xem [src/README.txt](src/README.txt).

## Cài lần đầu

```bash
npm install
```

```bash
cp .dev.vars.example .dev.vars
```

Điền khoá vào `.dev.vars` (file này không lên git). Chỉ cần khi chạy bot ở máy.

## Chạy ở máy

```bash
npm run dev
```

Mở http://localhost:8787. KV ở máy là KV giả, trống, không đụng dữ liệu thật.
Cron mỗi phút không tự chạy ở máy.

Lệnh này tự build giao diện admin trước khi chạy, và build lại mỗi khi sửa file trong `src/` hoặc `admin-ui/` (tải lại trang để thấy).

Khi sửa giao diện nhiều, mở thêm một cửa sổ terminal và chạy:

```bash
npm run dev:ui
```

Đăng nhập ở http://localhost:8787/admin trước, rồi mở http://localhost:5173/admin/. Trang này tự cập nhật ngay khi lưu file, không cần tải lại. `npm run dev` vẫn phải chạy song song vì dữ liệu lấy từ đó.

## Bot trả lời như thế nào

1. Crisp gửi webhook → Worker kiểm chữ ký, rồi giao việc cho Durable Object của hội thoại đó (`src/conversation.js`).
2. Durable Object chờ vài giây để gộp các tin khách gửi liên tiếp, rồi trả lời. Nó không bị giới hạn 30 giây như webhook, nên AI được nghĩ kỹ (mức nghĩ chọn ở Settings → AI, có cả High).
3. Trước khi gọi AI, bot đọc cả cuộc chat (mọi trang tin nhắn của Crisp), ghi chú riêng của team, thông tin khách và ảnh khách gửi.
4. Help center lớn (trên khoảng 150.000 ký tự): một lượt AI ngắn viết lại câu hỏi cho đủ ý và chọn bài theo tên, rồi chỉ các bài sát nhất được đưa vào prompt (`src/retrieval.js`). Help center nhỏ thì đưa cả. Snippet luôn được đưa đủ.

Sau lần deploy đầu có các thay đổi này, bấm **Sync now** ở trang Knowledge một lần để tạo bảng tra bài.

### Luồng code (cho người mới đọc `src/`)

```
Crisp webhook → worker.js (onHook: kiểm chữ ký) → bot.js (handleEvent)
  message:send      → onVisitorMessage → Conversation (Durable Object, gộp tin) → respond()
  message:received  → onOperatorMessage (nhân viên vào: bot im)
  session:set_state → onResolved (bật lại bot, gắn tag)
respond(): đọc cả cuộc chat → kiểm có nên trả lời → ai.js (generateReply) → gửi tin, gắn segment, ghi nhật ký
cron mỗi phút → followup.js (nhắc khách, kết thúc ca) + knowledge.js (sync help center)
/admin, /api/* → admin/api.js (chia đường dẫn) → admin/api/*.js (mỗi trang admin một file)
```

Trạng thái của từng hội thoại nằm trong KV (`src/state.js`), tự hết hạn sau 14 ngày:

| Trạng thái | Nghĩa là | Ai đặt | Ai xoá |
|---|---|---|---|
| (trống) | Bot trả lời bình thường | | |
| `human` | Nhân viên đã nhắn: bot im hẳn | `onOperatorMessage` | `onResolved`; hoặc `respond()` khi thấy hội thoại đã Resolve trước tin mới của khách |
| `handoff` | Bot đã chuyển người: bot chỉ trấn an khách trong lúc chờ team | `respond()` khi AI chọn `handoff`, hoặc khi AI hỏng hai lần liền | `onResolved`; hoặc `respond()` khi khách im quá số giờ ở Escalation rồi nhắn lại (coi là chat mới) |
| `failed` | AI hỏng, bot đã gửi câu dự phòng: tin kế tiếp của khách bot thử trả lời lại | `respond()` khi AI lỗi | `respond()` khi lần sau AI trả lời được; `onResolved` |

Dọn code: `npm run format` (Prettier) và `npm run lint` (ESLint; `npm test` chạy lint trước).

## Kiểm tra trước khi đưa lên

```bash
npm test
```

Chạy test các hàm lõi (vài giây). `npm run check` và mọi lần build đều chạy test trước.


```bash
npm run check
```

Build giao diện và gói code giống lúc deploy nhưng không gửi lên đâu cả. Lỗi import, lỗi cú pháp trong giao diện hay thiếu file sẽ hiện ở đây.

## Đưa code lên Cloudflare

Một lệnh build giao diện, rồi đẩy hết file và config. Bản mới chạy ngay cho khách.

```bash
npm run deploy
```

Lưu ý:

- Local là bản gốc. Đừng sửa code trên dashboard Cloudflare: lần deploy sau từ local sẽ ghi đè, và giao diện admin trên đó là bản đã build nên không sửa được.
- Khoá bí mật (Crisp, `ADMIN_KEY`) nằm ở Settings → Variables and Secrets trên Cloudflare. Deploy không đụng tới. Khoá AI nhập trong admin → Settings → AI: bot dùng Claude hoặc OpenAI, mỗi bên có khoá và model riêng (cũng đặt được `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` trên Cloudflare).
- `vars`, KV `KB`, cron `* * * * *` khai trong [wrangler.jsonc](wrangler.jsonc). Đổi trên dashboard thì phải sửa cả ở đây, không thì lần deploy sau sẽ đè lại.
- Deploy nhầm: `npm run versions` để xem các bản, hoặc vào tab Deployments trên dashboard để quay lại bản trước.

### Tự deploy khi push lên GitHub

Repo GitHub `nghianh98/transtore-bot-crisp` được nối với worker `transtore-bot-crisp` (dashboard Cloudflare → Workers & Pages → `transtore-bot-crisp` → Settings → Builds). Mỗi lần push lên nhánh `main`, Cloudflare tự cài thư viện, build giao diện rồi chạy `npx wrangler deploy`: **bot thật đổi ngay**.

- Commit ở máy chưa đổi gì trên bot. Push lên `main` mới đổi, nên chỉ push những gì đã thử xong.
- Xem từng lần build chạy được hay lỗi: tab Deployments của worker. Build lỗi thì bot giữ nguyên bản đang chạy.
- `npm run deploy` từ máy vẫn dùng được, kết quả như nhau.
- Tạm dừng tự deploy: bật **Disable builds** trong Settings → Builds.
- Máy build của Cloudflare dùng Node 22, ghim trong file `.node-version`.
- Khoá bí mật không nằm trong repo. Chúng ở Settings → Variables and Secrets của worker, build không đụng tới.

## Khoá cho bot thật

Mỗi lệnh sẽ hỏi giá trị, gõ vào terminal. Khoá Crisp lấy ở Crisp Marketplace → plugin → Tokens (Production) và Settings → Events.

**Luôn đặt khoá dạng Secret, đừng đặt dạng Variable (Text).** Biến dạng Text đặt trên dashboard có thể bị `npm run deploy` xoá: `keep_vars` trong [wrangler.jsonc](wrangler.jsonc) chỉ giữ được biến của bản upload gần nhất. Secret thì deploy không bao giờ đụng tới. Khi deploy mà wrangler báo "local configuration … differs from the remote configuration", dừng lại xem trên dashboard vừa đổi gì trước khi chạy tiếp.

```bash
npx wrangler secret put ADMIN_KEY
```

```bash
npx wrangler secret put CRISP_IDENTIFIER
```

```bash
npx wrangler secret put CRISP_KEY
```

```bash
npx wrangler secret put CRISP_HOOK_SECRET
```

Rồi vào admin → Settings → AI chọn nhà cung cấp AI (Claude hoặc OpenAI), nhập khoá của bên đó và chọn model, và đổi webhook production trong Crisp Marketplace sang `https://transtore-bot-crisp.transtore.workers.dev/crisp/hooks`. Bot mode đang là Off: bật lại ở admin khi mọi thứ sẵn sàng.

## Xem log bot đang chạy

```bash
npm run logs
```

## Dùng bot cho app khác

Mỗi app là 1 worker riêng + 1 kho dữ liệu (KV) riêng + 1 plugin Crisp riêng. Code dùng chung, không phải sửa dòng nào.
Trong các lệnh dưới, thay `myapp` bằng tên app.

**1. Tạo kho dữ liệu.** Lệnh in ra một `id`, chép lại.

```bash
npx wrangler kv namespace create myapp-bot-kb
```

**2. Tạo file config.** Chép [wrangler.app.example.jsonc](wrangler.app.example.jsonc) thành `wrangler.myapp.jsonc`, sửa `name` (tên worker) và dán `id` vừa có vào `kv_namespaces`.

**3. Đưa code lên.**

```bash
npx wrangler deploy -c wrangler.myapp.jsonc
```

**4. Đặt khoá (dạng Secret).** Chạy lần lượt cho `ADMIN_KEY` (mật khẩu admin tự đặt), `CRISP_IDENTIFIER`, `CRISP_KEY`, `CRISP_HOOK_SECRET`:

```bash
npx wrangler secret put ADMIN_KEY -c wrangler.myapp.jsonc
```

**5. Plugin Crisp.** Trong Crisp Marketplace tạo plugin mới cho app này, cài vào website của app.
- Tokens (Production) → `CRISP_IDENTIFIER`, `CRISP_KEY`.
- Settings → Events → Production Web Hook: link `https://<worker>/crisp/hooks` (có sẵn để copy trong admin → Settings → Crisp connection), chọn 3 sự kiện `message:send`, `message:received`, `session:set_state`. Signing secret của hook này → `CRISP_HOOK_SECRET`.

**6. Điền admin** tại `https://<worker>/admin`:
- Settings: tên sản phẩm và mô tả, link help center, múi giờ và giờ làm việc, email hỗ trợ, nhà cung cấp AI (Claude hoặc OpenAI) với khoá và model của từng bên.
- Knowledge → Sync now. Help center không có sitemap thì dán link bài vào Settings → Help center pages.
- Escalation: thông tin cần hỏi khách, định nghĩa P1–P4, lý do chuyển người riêng của app.

**7. Đem cách làm việc từ bot cũ sang (tuỳ chọn).** Ở bot cũ: Settings → Download backup. Ở bot mới: Settings → Restore from file, tick mọi phần trừ **Product and knowledge sources** và **Snippets** để chỉ lấy guidance, văn phong, escalation. (Hộp Restore không tick sẵn phần nào: phần nào được tick sẽ ghi đè lên dữ liệu bot đang có.)

**8. Thử rồi bật.** Hỏi vài câu trong Test the bot, sau đó chọn Bot mode.

Lệnh ở bước 3 tự build giao diện admin trước khi đưa lên (cần đã chạy `npm install`). Cập nhật code cho app đó về sau: chạy lại lệnh ở bước 3. `npm run deploy` (không có `-c`) chỉ đưa lên bot trong [wrangler.jsonc](wrangler.jsonc).
