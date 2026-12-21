# HƯỚNG DẪN CHUẨN ĐỔI API KEY / TÀI KHOẢN BINANCE MỚI CHO `bot-new`

> Tài liệu này đối chiếu trực tiếp với mã nguồn thực tế của `bot-new` (`bot_new/index.js`, `binanceTrader.js`, `binanceStream.js`, `tradeMonitor.js`, `tradeStats.js`, `cooldownManager.js`, `directionalCircuitBreaker.js`, `fundingTracker.js`).
> Thực hiện **đúng thứ tự từng bước** để không làm mất cache thị trường, không ảnh hưởng `bot-h4`, và không bị `bot-new` ghi đè lại file lệnh của tài khoản cũ.

---

## BƯỚC 1: Cấu hình trên tài khoản Binance mới

Thực hiện trên Web/App Binance của **tài khoản mới** trước khi đụng tới VPS:

1. **Kích hoạt ví USDⓈ-M Futures & hoàn tất Quiz Futures** *(bắt buộc làm trước khi tạo API Key; nếu tạo key trước khi mở Futures sẽ không bật được quyền `Enable Futures` hoặc bị lỗi `-2015`)*.
2. **Kiểm tra cài đặt giao dịch USDⓈ-M Futures** (biểu tượng bánh răng ⚙️ trên giao diện Futures):
   - **Position Mode (Chế độ vị thế):** chọn **`One-Way Mode` (Một chiều)** — *bắt buộc, nếu để Hedge Mode sẽ bị Binance báo lỗi `-4061`*.
   - **Asset Mode (Chế độ tài sản):** chọn **`Single-Asset Mode` (Đơn tài sản)**.
   - **Lưu ý về Margin Mode (`Cross` vs `Isolated`):** Hiện tại `bot-new` chỉ gọi API đặt đòn bẩy (`/fapi/v1/leverage`), **không tự gọi `/fapi/v1/marginType`**, nên lệnh đặt lên tài khoản mới sẽ dùng Margin Mode mặc định của Binance (thường là **Cross**).
3. **Nạp sẵn USDT vào ví `USDⓈ-M Futures`** (chuyển từ ví Spot sang ví USDⓈ-M Futures).
4. **Tạo API Key mới** (`Profile` → `API Management` → `Create API` → `System generated`):
   - Lấy IP công khai của VPS bằng lệnh trên VPS:
     ```bash
     curl -s ifconfig.me && echo ""
     ```
   - Trong phần chỉnh sửa API Key trên Binance:
     - Chọn **`Restrict access to trusted IPs only`** và dán đúng IP VPS vào.
     - Tick bật **`Enable Reading`** và **`Enable Futures`**.
     - **KHÔNG** bật `Enable Withdrawals` hay các quyền không cần thiết.
   - Lưu lại cặp **`API Key`** và **`Secret Key`**.

---

## BƯỚC 2: Xác định đúng file `.env` và DỪNG `bot-new` trước khi dọn file

> **CẢNH BÁO QUAN TRỌNG:**
> - **Bắt buộc dừng `bot-new` TRƯỚC khi xóa/di chuyển `trades.json`**. Nếu vẫn để bot chạy mà di chuyển file, bộ nhớ RAM sẽ lập tức gọi `saveTrades()` ghi đè lại lệnh của tài khoản cũ vào đĩa.
> - `bot_new/index.js` nạp `.env` theo thư mục làm việc hiện tại (`process.cwd()`). Cần kiểm tra `exec cwd` của PM2 để chắc chắn sửa đúng file `.env` của `bot-new` (tránh sửa nhầm sang `.env` gốc của `bot-h4`).

Chạy trên VPS:

```bash
# 1. Kiểm tra tên process và thư mục làm việc (exec cwd) của bot-new
pm2 list
pm2 show bot-new | grep -E "script path|exec cwd"

# 2. Dừng bot-new hoàn toàn trước khi thao tác file (bot-h4 vẫn chạy bình thường)
pm2 stop bot-new
```

**Đối chiếu kết quả `exec cwd`:**
- Nếu `exec cwd` là `/path/to/369futures/bot_new` → file cấu hình là **`/path/to/369futures/bot_new/.env`** *(chuẩn tách riêng 2 bot)*.
- Nếu `exec cwd` là `/path/to/369futures` → `bot-new` đang đọc nhầm `.env` ở thư mục gốc chung với `bot-h4`. Khi đó **không sửa đè key của `bot-h4`** mà hãy khởi chạy lại `bot-new` với đúng thư mục `bot_new` (xem mục Khắc phục ở Bước 6).

---

## BƯỚC 3: Cập nhật API Key và thông số vốn trong `bot_new/.env`

Mở đúng file `.env` của `bot-new` (nên sao lưu `.env` cũ trước khi sửa):

```bash
cp /path/to/369futures/bot_new/.env /path/to/369futures/bot_new/.env.bak_$(date +%Y%m%d_%H%M%S)
nano /path/to/369futures/bot_new/.env
```

### Mẫu cấu hình `bot_new/.env` thực tế đang dùng *(các khóa bí mật đã được ẩn để an toàn Git)*

Chỉ cần thay **2 dòng đầu** (`BINANCE_API_KEY`, `BINANCE_API_SECRET`) bằng cặp key tài khoản mới và điều chỉnh nhóm vốn nếu số dư tài khoản mới khác — **giữ nguyên toàn bộ phần còn lại**:

```env
# =====================================================
# CẤU HÌNH CRYPTO NEWS BOT (bot-new)
# =====================================================

# ─── BINANCE AUTO TRADE (PHẦN CẦN THAY ĐỔI) ───────
BINANCE_API_KEY=<dan_api_key_moi_vao_day>
BINANCE_API_SECRET=<dan_api_secret_moi_vao_day>
TRADE_ENABLED=true
TRADE_SIZE_PCT=5          # % số dư USDT mỗi lệnh (khi số dư > BALANCE_THRESHOLD)
TRADE_MAX_USDT=200        # Trần margin tối đa mỗi lệnh (USDT)
TRADE_MIN_USDT=5          # Sàn margin tối thiểu mỗi lệnh (USDT)
BE_TRIGGER_TP_PCT=50      # Kéo SL về hòa vốn (BE) khi đạt 50% TP
BALANCE_THRESHOLD=0       # = 0 để luôn dùng TRADE_SIZE_PCT% (lãi kép)

# ─── AI & TELEGRAM (GIỮ NGUYÊN) ───────────────────
AI_PROVIDER=claude
ANTHROPIC_AUTH_TOKEN=<giu_nguyen_trong_env_cu>
ANTHROPIC_BASE_URL=https://gpt.teamsoclo.site
ANTHROPIC_MODEL=claude-sonnet-5
GEMINI_API_KEY=<giu_nguyen_trong_env_cu>

TELEGRAM_BOT_TOKEN=<giu_nguyen_trong_env_cu>
TELEGRAM_NEWS_BOT_TOKEN=
TELEGRAM_CHAT_ID=<giu_nguyen_trong_env_cu>

# ─── API KEY TUỲ CHỌN (GIỮ NGUYÊN) ────────────────
CRYPTOCOMPARE_API_KEY=<giu_nguyen_trong_env_cu>
WHALE_ALERT_API_KEY=
COINALYZE_API_KEY=<giu_nguyen_trong_env_cu>

# ─── LỊCH CHẠY & THÔNG SỐ (GIỮ NGUYÊN) ────────────
CRON_SCHEDULE=0 */4 * * *
TIMEZONE=Asia/Ho_Chi_Minh
SIGNAL_SCAN_CRON=*/5 * * * *
BTC_ALERT_USD=1000
BTC_ALERT_WINDOW=15
BTC_ALERT_COOLDOWN=30

# ─── PHÂN TÍCH COINS (GIỮ NGUYÊN) ─────────────────
FIXED_COINS=BTC,ETH,SOL,BNB,XRP,DOGE,ADA
TIER2_COINS=LTC,AVAX,LINK,ATOM,DOT,NEAR
MAX_EXTRA_COINS=10
MAX_GAINER_COINS=10
MAX_TA_COINS=20

# ─── TIN TỨC & PHÂN TÍCH AI (GIỮ NGUYÊN) ──────────
NEWS_ENABLED=true
AI_ANALYSIS_ENABLED=true
TELEGRAM_NEWS_CHAT_ID=

# ─── NGƯỠNG ĐIỂM CONFLUENCE (GIỮ NGUYÊN) ──────────
MIN_SCORE_SIGNAL=7
MIN_SCORE_TRADE=7
MIN_SCORE_EXTRA=8
MIN_SCORE_REVERSAL=9

# ─── BẢO VỆ LỆNH ACTIVE & CHẤT LƯỢNG (GIỮ NGUYÊN) ─
MIN_HOLD_HOURS_REVERSAL=8
MIN_TP_SL_UPDATE_PCT=1.5
ENTRY_EXPIRY_HOURS=4
TRADE_COOLDOWN_HOURS=6
MIN_SL_ATR_MULT=1.5
MIN_RR_RATIO=1.5

# ─── DASHBOARD (GIỮ NGUYÊN) ───────────────────────
DASHBOARD_HOST=0.0.0.0
DASHBOARD_PORT=3000
DASHBOARD_AUTH_TOKEN=<giu_nguyen_trong_env_cu>
```

> **Lưu ý nhanh với cấu hình `.env` hiện tại của anh:**
> - Với `TRADE_SIZE_PCT=5`, `BALANCE_THRESHOLD=0`, `TRADE_MIN_USDT=5`, `TRADE_MAX_USDT=200`: nếu ví mới nạp **\$100–\$150** thì mỗi lệnh tự động vào khoảng **\$5–\$7.5**; nếu nạp **\$500** thì mỗi lệnh **\$25** (tự động điều chỉnh theo số dư ví mới mà không cần đặt tay).
> - Không lưu key/secret thật vào file `.md` này để tránh rò rỉ nếu đẩy lên GitHub.

Lưu file (`Ctrl + O` → `Enter` → `Ctrl + X`).

---

## BƯỚC 4: Backup và dọn sạch file trạng thái của tài khoản cũ trong `bot_new/data/`

### Phân loại các file trong `bot_new/data/`

| Nhóm | Tên file chính xác | Hành động | Lý do |
|---|---|---|---|
| **Bắt buộc dọn** | `trades.json` | Di chuyển vào backup | Danh sách vị thế/lệnh Limit đang mở của tài khoản cũ |
| **Bắt buộc dọn** | `funding_trades.json` | Di chuyển vào backup | Danh sách vị thế funding của tài khoản cũ |
| **Bắt buộc dọn** | `sl_cooldown.json` | Di chuyển vào backup | Danh sách coin đang bị khóa cooldown 6h sau SL ở tài khoản cũ |
| **Bắt buộc dọn** | `directional_circuit_breaker.json` | Di chuyển vào backup | Trạng thái khóa chiều LONG/SHORT sau chuỗi SL của tài khoản cũ |
| **Tùy chọn reset về 0** | `trade_stats.json`, `trade_history.json` | Di chuyển nếu muốn Winrate/PnL tính lại từ `0W/0L` | Nếu bỏ sót `trade_stats.json`, bộ đếm `W/L` cũ vẫn giữ nguyên |
| **Tùy chọn reset về 0** | `funding_stats.json`, `funding_history.json` | Di chuyển nếu muốn lịch sử Funding tính lại từ 0 | Thống kê Funding của tài khoản cũ |
| **GIỮ NGUYÊN** | `h1_ref_cache.json`, `w1_history_cache.json`, `btc_major_level_state.json`, `shadow_positions.json`, `shadow_trades_history.jsonl`, `ip_circuit_breaker.json` | **KHÔNG xóa** | Cache thị trường, Mốc To BTC và dữ liệu Shadow chung không gắn tài khoản |

### Lệnh thực thi trên VPS

```bash
cd /path/to/369futures/bot_new/data
BACKUP_DIR="backup_old_account_$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_DIR"

# 1. BẮT BUỘC: dọn toàn bộ trạng thái lệnh / khóa bảo vệ của tài khoản cũ
mv trades.json funding_trades.json sl_cooldown.json directional_circuit_breaker.json "$BACKUP_DIR/" 2>/dev/null || true

# 2. TÙY CHỌN: bỏ dấu # ở dòng dưới nếu muốn reset Winrate / PnL / lịch sử về 0 cho tài khoản mới
# mv trade_stats.json trade_history.json funding_stats.json funding_history.json "$BACKUP_DIR/" 2>/dev/null || true

# Kiểm tra lại nội dung thư mục backup và thư mục data
ls -la "$BACKUP_DIR"
ls -la
```

*(Lưu ý: Không đụng tới thư mục `/path/to/369futures/data/` ở cấp gốc — đó là dữ liệu của `bot-h4` và cache nến/AI dùng chung cho cả 2 bot).*

---

## BƯỚC 5: Khởi động lại `bot-new` và xác minh đủ 4 tiêu chí

Chạy lệnh bật lại và theo dõi log khởi động:

```bash
pm2 start bot-new --update-env && pm2 logs bot-new --lines 50
```

### Checklist xác nhận thành công (phải đạt đủ cả 4 mục)

1. **`Binance WS: listenKey tạo thành công (...)`** — API Key hợp lệ, đã bật quyền `Enable Futures`, IP VPS được Binance chấp nhận.
2. **`Binance WS: kết nối thành công`** — Kết nối User Data Stream nhận sự kiện khớp lệnh real-time thành công.
3. **`syncManualPositions: hoàn thành | source=startup ... activeTrades=0`** *(hoặc đúng số lệnh đang mở thực tế trên tài khoản mới)*.
4. **Kiểm tra chéo số dư ví mới (BẮT BUỘC):**
   - Mở Dashboard của `bot-new` tại `http://<IP_VPS>:3000/?token=<DASHBOARD_AUTH_TOKEN>` hoặc nhắn lệnh **`/status`** vào Telegram của `bot-new`.
   - Xác nhận **số dư USDT hiển thị khớp đúng 100% với ví USDⓈ-M Futures của tài khoản mới** (bước này chứng minh chắc chắn bot đã đọc đúng file `.env` mới, không bị dính key cũ).

Sau khi ổn định, lưu lại trạng thái PM2:

```bash
pm2 save
```

---

## BƯỚC 6: Xử lý nhanh lỗi thường gặp & Cách hoàn tác (Rollback)

### Các lỗi thường gặp sau khi đổi key

| Triệu chứng / Mã lỗi | Nguyên nhân | Cách xử lý |
|---|---|---|
| `-2015: Invalid API-key, IP, or permissions for action` | Chưa kích hoạt Futures/Quiz, chưa tick `Enable Futures`, sai Secret, hoặc sai IP VPS trong Whitelist | Kiểm tra lại IP bằng `curl -s ifconfig.me`, bật đủ `Enable Reading` + `Enable Futures` trên Binance, đợi 30s rồi `pm2 restart bot-new` |
| `-4061: Order's position side does not match user's setting` | Tài khoản mới đang để **Hedge Mode** | Đổi về **One-Way Mode** trong cài đặt USDⓈ-M Futures trên Binance (phải đóng hết vị thế/lệnh mở trước khi đổi) |
| `-2019: Margin is insufficient` | Chưa chuyển USDT từ ví Spot sang ví USDⓈ-M Futures, hoặc `TRADE_MIN_USDT` lớn hơn số dư | Chuyển thêm USDT vào ví USDⓈ-M Futures và kiểm tra lại `TRADE_SIZE_PCT` / `TRADE_MIN_USDT` trong `.env` |
| 3 dòng log đều xanh nhưng `/status` vẫn hiện **số dư tài khoản cũ** | `pm2` đang chạy `bot-new` với `exec cwd` ở thư mục gốc `/369futures` nên đọc `.env` gốc thay vì `bot_new/.env` | Chạy lại process đúng thư mục:<br>`pm2 delete bot-new`<br>`cd /path/to/369futures/bot_new`<br>`pm2 start index.js --name bot-new --node-args="--max-old-space-size=320 --expose-gc" --max-memory-restart 380M`<br>`pm2 save` |
| Log báo `Binance WS: TRADE_ENABLED=false hoặc thiếu API key` | Quên đặt `TRADE_ENABLED=true` hoặc sai tên biến trong `.env` | Sửa đúng `BINANCE_API_KEY`, `BINANCE_API_SECRET`, `TRADE_ENABLED=true` rồi `pm2 restart bot-new --update-env` |

### Hoàn tác nhanh về tài khoản cũ (nếu cần)

```bash
pm2 stop bot-new
# Khôi phục lại file .env cũ từ bản sao lưu ở Bước 3 (thay đúng tên file .env.bak_...)
cp /path/to/369futures/bot_new/.env.bak_YYYYMMDD_HHMMSS /path/to/369futures/bot_new/.env
# Khôi phục các file trạng thái từ thư mục backup (thay tên thư mục backup tương ứng)
cp /path/to/369futures/bot_new/data/backup_old_account_YYYYMMDD_HHMMSS/* /path/to/369futures/bot_new/data/
pm2 start bot-new --update-env
```
