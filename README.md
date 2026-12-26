# Historical Event Analysis

A reproducible, JSON-backed TypeScript platform for analysing fixed-format historical events. It is designed for statistics, time-series exploration, algorithm benchmarking, and leakage-free rolling backtests — not production prediction.

## Quick start

```powershell
npm.cmd install
npm.cmd run check
npm.cmd run dev
```

The dashboard reads `data/cache.json`. Use `SynchronizationService` to ingest records; it validates against the configured `EventRules`, writes `history.json` as the single source of truth, and regenerates metadata plus cache.

To explore the dashboard without real data, create 120 deterministic, explicitly labelled demo events:

```powershell
npm.cmd run seed:demo
```

This command refuses to run when `history.json` already contains records, so it will not overwrite imported data.

## Architecture

```mermaid
flowchart LR
  E[Extract] --> T[Transform / Validate]
  T --> H[(history.json)]
  H --> S[Statistics]
  S --> C[(cache.json)]
  C --> D[React dashboard]
  H --> B[Rolling backtest]
```

`src/core` contains domain types and errors. `src/database` owns atomic JSON persistence and repositories. `src/sync` owns validation and orchestration. `src/statistics` is deterministic analysis. `src/backtest` holds independent algorithms and the rolling evaluator. `src/dashboard` is read-only and consumes cache.

## Event format

```json
{"drawId":"D-001","date":"2026-01-01","timestamp":"2026-01-01T12:00:00.000Z","mainNumbers":[1,2,3,4,5,6],"specialNumber":7,"validation":{"source":"import","validatedAt":"2026-01-01T12:01:00.000Z","schemaVersion":"1"}}
```

Adjust `defaultRules` in `src/sync/synchronization-service.ts` to match the target dataset. Invalid records (including duplicate draw IDs, repeated numbers, malformed dates, wrong count, or range violations) are rejected without corrupting history.

## Real Mega 6/45 historical data

`npm.cmd run crawl:mega645` backfills the historical Mega 6/45 results from the public [Minh Ngọc results archive](https://www.minhngoc.net.vn/ket-qua-xo-so/dien-toan-vietlott/mega-6x45.html), pauses between requests, deduplicates by draw ID, and refreshes the cache. The source URL is recorded in each event. Mega 6/45 has no bonus ball, so `specialNumber` is the documented sentinel `0`.

## Netlify deployment

Netlify uses `netlify.toml` to build `dist` and deploy the serverless functions under `netlify/functions/`:

- `/api/dashboard` (`netlify/functions/dashboard.ts`) merges `data/history.json` + Netlify Blobs persisted draws + the live Lottto 5/35 source, runs `StatisticsService` (including the 30-day `MetaLearningService`), auto-grades pending snapshots, and returns `Cache-Control: no-store`.
- `/api/automation` (`netlify/functions/automation.mts`) returns saved snapshots (`GET`) and supports manual `predict` / `check` / `test-telegram` triggers (`POST`, optionally protected with `AUTOMATION_SECRET` via the `x-automation-secret` header).

## Meta-Learning Advisor & Daily Telegram Automation (giờ Việt Nam UTC+7)

Tab mặc định **“🧠 Tự học & Chốt số”** tự động chạy walk-forward 30 ngày gần nhất (không nhìn trộm tương lai) cho toàn bộ 6 thuật toán rời rạc:

1. Hợp nhất Lịch × Ma trận (`hybrid`)
2. Phân tích Lịch (`calendar`)
3. Ma trận Bạc nhớ (`matrix`)
4. Số xanh Ensemble (`green-ensemble`)
5. Mẫu nóng 30 ngày (`recent-pattern`)
6. ĐB Chuyển tiếp & Quá hạn (`special-transition`)

Hệ thống tự điều chỉnh trọng số thích nghi (Hedge có suy giảm 14 kỳ + chống học vẹt về mốc cân bằng), tối ưu cân bằng giữa 5 số xanh (45%), số ĐB cam (30%) và 3 vé phủ (25%), đồng thời sinh **Sổ tay Lưu ý** tự động cho kỳ sắp tới.

### Lịch chạy tự động (Netlify Scheduled Functions)

| Giờ VN | Cron UTC | Function | Nhiệm vụ |
| --- | --- | --- | --- |
| 08:00 | `0 1 * * *` | `scheduled-predict-13h.mts` | Dự đoán kỳ **13h00**, lưu Snapshot vào Netlify Blobs, gửi Telegram |
| 13:10 | `10 6 * * *` | `scheduled-check-13h.mts` | Lấy kết quả kỳ **13h00**, đối chiếu đúng/sai từng số & từng tab, gửi Telegram |
| 17:00 | `0 10 * * *` | `scheduled-predict-21h.mts` | Dự đoán kỳ **21h00** (có thêm dữ liệu kỳ 13h), lưu Snapshot, gửi Telegram |
| 21:11 | `11 14 * * *` | `scheduled-check-21h.mts` | Lấy kết quả kỳ **21h00**, đối chiếu đúng/sai từng số & từng tab, gửi Telegram |

### Cài đặt Telegram Bot trên Netlify

1. Mở Telegram → nhắn `@BotFather` → gõ `/newbot` để tạo bot và lấy `TELEGRAM_BOT_TOKEN`.
2. Nhắn 1 tin bất kỳ cho bot vừa tạo, sau đó mở `https://api.telegram.org/bot<TOKEN>/getUpdates` để lấy `chat.id` → đó là `TELEGRAM_CHAT_ID`.
3. Vào **Netlify Site Settings → Environment variables** (chọn scope **Functions**):
   - `TELEGRAM_BOT_TOKEN` = token từ BotFather
   - `TELEGRAM_CHAT_ID` = ID chat/group nhận thông báo
   - *(Tùy chọn)* `AUTOMATION_SECRET` = mã bí mật nếu muốn khóa nút bấm gọi `POST /api/automation`
4. Redeploy site trên Netlify để biến môi trường và 4 Scheduled Functions được kích hoạt.

## Backtesting

`RollingBacktest` trains strictly on events before each evaluated event and never exposes future records. Register independent `Algorithm` factories in `AlgorithmRegistry`; the included frequency strategy demonstrates the contract.
