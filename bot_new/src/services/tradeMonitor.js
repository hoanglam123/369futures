'use strict';

/**
 * Theo dõi lệnh giao dịch được AI khuyến nghị.
 * Kiểm tra giá mỗi 5 phút, gửi alert khi chạm TP hoặc SL.
 * Lưu trạng thái vào file JSON để khôi phục sau khi restart.
 */

const fs        = require('fs');
const path      = require('path');
const axios     = require('axios');
const WebSocket = require('ws');
const { sendMessages } = require('./telegram');
const { log } = require('./logger');
const { recordTradeResult, updateReversedResult } = require('./tradeStats');
const binanceTrader  = require('./binanceTrader');
const binanceStream  = require('./binanceStream');
const bracketManager = require('./bracketManager');
const btcWaveHarvest = require('./btcWaveHarvest');
const { isIpBanned } = require('./rateLimitGuard');
const { fetchH1Recent, fetchM15Recent, fetchM5Recent, getRecentFractalSwing, getRecentFastFractalSwing } = require('./candleCache');

const ENABLE_FRACTAL_TRAILING = process.env.ENABLE_FRACTAL_TRAILING !== 'false';
const FRACTAL_CHECK_INTERVAL_MS = 20_000; // Quét lại tối đa mỗi 20s/vị thế (đồng bộ bot-h4)
const FRACTAL_SWING_BUFFER_PCT  = 0.0015; // Đệm 0.15% sau râu nến Williams Fractal
const FAST_FRACTAL_MARK_GAP_PCT = 0.005;  // Khoảng thở tối thiểu 0.5% so với giá hiện tại cho M15 3-nến / M5 / Sàn mềm (chống quét râu non)
const SOFT_PROFIT_FLOOR_TRIGGER_PCT = 85; // >= 85% TP: bật sàn khóa lãi mềm dự phòng khi sóng chạy dựng đứng
const SOFT_PROFIT_FLOOR_LOCK_RATIO  = 0.35; // Khóa tối thiểu +35% quãng đường TP (chỉ kích hoạt nếu cách mark >= 0.5%)
const BE_TRIGGER_MAX_R          = Math.max(0.5, Math.min(1.5, parseFloat(process.env.BE_TRIGGER_MAX_R || '0.75'))); // Trần BE theo R-multiple: min(50% TP, 0.75R)
const FRACTAL_M15_TRIGGER_R     = Math.max(0.8, Math.min(2.0, parseFloat(process.env.FRACTAL_M15_TRIGGER_R || '1.0'))); // Bật sớm Fractal M15 5-nến khi lãi >= 1.0R trên lệnh TP xa

const NEWS_CHAT_ID = process.env.TELEGRAM_NEWS_CHAT_ID || null;

const HEADERS            = { 'User-Agent': 'crypto-news-bot/1.0' };
const TIMEZONE           = process.env.TIMEZONE || 'Asia/Ho_Chi_Minh';
const TAKER_FEE          = 0.0004;  // Binance USDT Perpetual taker fee: 0.04% mỗi chiều
const MAINTENANCE_MARGIN = 0.005;   // ~0.5% dùng để tính giá thanh lý gần đúng

// Signal protection: tránh flip-flop liên tục
// MIN_HOLD_HOURS_REVERSAL: số giờ tối thiểu phải giữ lệnh trước khi AI được phép đảo chiều
const MIN_HOLD_BEFORE_REVERSAL_MS  = parseInt(process.env.MIN_HOLD_HOURS_REVERSAL || '8', 10) * 3_600_000;
// MIN_TP_SL_UPDATE_PCT: % thay đổi tối thiểu để chấp nhận cập nhật TP/SL từ AI (tránh update vụn vặt)
const MIN_PRICE_CHANGE_TO_UPDATE   = parseFloat(process.env.MIN_TP_SL_UPDATE_PCT || '1.5');
// Bỏ cơ chế hủy LIMIT theo thời gian cứng (15p LIMIT_TIMEOUT / 1.5h ENTRY_EXPIRY) mặc định.
// Chỉ bật lại nếu chủ động đặt ENABLE_LEGACY_ENTRY_EXPIRY=true / ENABLE_LEGACY_LIMIT_TIMEOUT=true.
// Thay thế bằng tái chấm điểm Confluence + AI Reviewer mỗi 2H (PENDING_LIMIT_REEVAL_HOURS=2).
const ENTRY_EXPIRY_MS              = parseFloat(process.env.ENTRY_EXPIRY_HOURS || '1.5') * 3_600_000;
function getPendingLimitReevalMs() {
  const h = parseFloat(process.env.PENDING_LIMIT_REEVAL_HOURS || '2');
  const safeH = (Number.isFinite(h) && h > 0) ? h : 2;
  return Math.max(0.25, safeH) * 3_600_000;
}
let _pendingLimitReevalHandler = null;
const _pendingReevalInFlight = new Set();
const _preFillScanInFlight = new Set();
const _m15PanicEscapeInFlight = new Set();
const BTC_FLASH_M15_POLL_MS = 60_000; // Nạp BTC M15 cho ATR14 + M15 Macro Flash tối đa 1 lần/phút (0 duplicate với WaveHarvest)
function setPendingLimitReevalHandler(fn) {
  _pendingLimitReevalHandler = typeof fn === 'function' ? fn : null;
}
// WS_FILL_FALLBACK_MINUTES: khoảng cách giữa các lần poll REST để phát hiện WS fill event bị miss (mặc định 5 phút để tiết kiệm API weight)
const WS_FILL_FALLBACK_MS          = parseInt(process.env.WS_FILL_FALLBACK_MINUTES || '5', 10) * 60_000;
// TRADE_COOLDOWN_HOURS: hồi chiêu SL cùng chiều (mặc định 6h, quản lý qua cooldownManager)
const TRADE_COOLDOWN_MS            = parseInt(process.env.TRADE_COOLDOWN_HOURS || '6', 10) * 3_600_000;
// TP_SAME_DIR_COOLDOWN_MINUTES: chống mở trùng cùng chiều ngay trên cùng cây nến sau khi chốt TP/BE/Manual (mặc định 20p; chiều ngược lại = 0p)
const TP_SAME_DIR_GUARD_MS         = parseInt(process.env.TP_SAME_DIR_COOLDOWN_MINUTES || '20', 10) * 60_000;

/**
 * Đánh giá cooldown sau khi đóng lệnh trong addTrades() (tách rõ TP/BE vs Reversed vs SL thật):
 * - Lệnh 'canceled' (chưa khớp): không khóa.
 * - Lệnh 'reversed': giữ nguyên cơ chế pendingReversalEntry trong TRADE_COOLDOWN_MS.
 * - Lệnh SL thật (lỗ âm, chưa kéo BE/Fractal): ủy quyền hoàn toàn cho cooldownManager (6h cùng chiều / 2h ngược chiều / 2.5h BTC Flash, hỗ trợ Clear Cooldown từ Dashboard).
 * - Lệnh chốt TP / Manual Close / SL hòa vốn BE & Trailing dương:
 *   + Chiều NGƯỢC lại: 0 phút (cho phép ăn vòng đảo chiều 369 ngay tại mốc TP như bot-h4).
 *   + Cùng CHIỀU cũ: chỉ chống spam 20 phút ngay cây nến vừa chốt.
 */
function evaluatePostCloseCooldown(closedTrade, newDirection, nowMs = Date.now()) {
  if (!closedTrade || closedTrade.status === 'active' || closedTrade.status === 'canceled' || !closedTrade.closedAt) {
    return { skip: false };
  }
  const closedAtMs = new Date(closedTrade.closedAt).getTime();
  if (!Number.isFinite(closedAtMs)) return { skip: false };
  const elapsedMs = nowMs - closedAtMs;
  if (elapsedMs < 0) return { skip: false };

  const sameDir = String(closedTrade.direction || '').toUpperCase() === String(newDirection || '').toUpperCase();

  if (closedTrade.status === 'reversed') {
    if (elapsedMs < TRADE_COOLDOWN_MS) {
      return { skip: true, kind: 'REVERSED', elapsedMs, limitMs: TRADE_COOLDOWN_MS };
    }
    return { skip: false };
  }

  // Lệnh SL thật (chưa kéo BE / Fractal) được quản lý bởi cooldownManager (hỗ trợ 6h/2h/2.5h & Clear Cooldown)
  const isProtectedBeOrTrailing = Boolean(closedTrade.slMovedToBreakeven || closedTrade.fractalTrailingActive);
  if (closedTrade.status === 'sl_hit' && !isProtectedBeOrTrailing) {
    return { skip: false, delegatedToSlCooldown: true };
  }

  // TP / Manual Close / BE / Trailing SL dương: chiều ngược lại KHÔNG khóa; cùng chiều chỉ chống trùng 20 phút
  if (!sameDir) {
    return { skip: false };
  }
  if (elapsedMs < TP_SAME_DIR_GUARD_MS) {
    return { skip: true, kind: 'TP_BE_SAME_DIR_GUARD', elapsedMs, limitMs: TP_SAME_DIR_GUARD_MS };
  }
  return { skip: false };
}
// MIN_SL_ATR_MULT: SL tối thiểu phải cách entry X lần ATR (tránh stop-hunt trong vùng noise)
const MIN_SL_ATR_MULT              = parseFloat(process.env.MIN_SL_ATR_MULT || '1.5');
// MIN_RR_RATIO: R:R tối thiểu (TP%/SL%) — đồng bộ 1.48 với tierSLTP & bracketManager
const MIN_RR_RATIO                 = parseFloat(process.env.MIN_RR_RATIO || '1.48');

const DATA_DIR   = path.join(__dirname, '..', '..', 'data');
const TRADES_FILE   = path.join(DATA_DIR, 'trades.json');
const HISTORY_FILE  = path.join(DATA_DIR, 'trade_history.json');

// Track thời điểm thử recovery SL/TP gần nhất (cooldown 5 phút/lần thay vì khóa vĩnh viễn)
const _slTpRecoveryAt = new Map();
const SL_TP_RECOVERY_COOLDOWN_MS = 5 * 60 * 1000;
function _canRunRecovery(key) {
  const last = _slTpRecoveryAt.get(key) || 0;
  return (Date.now() - last) >= SL_TP_RECOVERY_COOLDOWN_MS;
}
// Track thời điểm lần cuối poll REST order status cho từng trade (WS fill fallback)
const _fillCheckMs = new Map();

// Flag: syncManualPositions phát hiện position thiếu TP/SL data → yêu cầu chạy signal scan
let _pendingSignalScan = false;

// Mutex: ngăn syncManualPositions chạy đồng thời (cron + API + WS event cùng lúc)
let _syncRunning = false;

// Safety brake: chặn mass-close bất thường trong reverse-check
let _massCloseWarningAt = 0;
let _forceSyncBrake = false;
function consumeSignalScanFlag() {
  const v = _pendingSignalScan;
  _pendingSignalScan = false;
  return v;
}

// Mark price WebSocket connections: symbol → WebSocket
let _combinedMpWs = null;       // single combined mark price WS for all active symbols
const _combinedMpSymbols = new Set();
let _combinedMpRebuildTimer = null;
// Latest mark price per symbol — dùng để broadcast tất cả trades mỗi tick
const _lastMarkPrices = {};

// Dashboard WebSocket push — registered by server.js via onWsPush()
const _wsPushFns = [];
function onWsPush(fn) { _wsPushFns.push(fn); }
function _wsBroadcast(type, data) {
  if (!_wsPushFns.length) return;
  for (const fn of _wsPushFns) { try { fn(type, data); } catch {} }
}

// ─── Persistence ──────────────────────────────────────────────────────────────

function loadTrades() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(TRADES_FILE)) return [];
    const rawTrades = JSON.parse(fs.readFileSync(TRADES_FILE, 'utf8'));
    const trades = rawTrades;
    const active = trades
      .map(t => ({
        ...t,
        recommendedAt: new Date(t.recommendedAt),
        closedAt: t.closedAt ? new Date(t.closedAt) : undefined,
      }))
      .filter(t => t.status === 'active');

    // Loại bỏ conflict: mỗi coin chỉ được phép 1 chiều active (giữ lệnh mới nhất)
    const seen = new Map();
    for (const t of active) {
      const existing = seen.get(t.symbol);
      if (!existing || t.recommendedAt > existing.recommendedAt) {
        if (existing) {
          log.warn(`LOAD CONFLICT: ${t.symbol} có cả 2 chiều active → giữ ${t.direction} (mới hơn), bỏ ${existing.direction}`);
        }
        seen.set(t.symbol, t);
      }
    }
    return Array.from(seen.values());
  } catch (e) {
    log.warn('Không thể load trades', { error: e.message });
    return [];
  }
}

function saveTrades() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    // Giữ lại các bản ghi closed trong 24h gần nhất để recovery block đọc được sau restart
    let recentClosed = [];
    try {
      if (fs.existsSync(TRADES_FILE)) {
        const existing = JSON.parse(fs.readFileSync(TRADES_FILE, 'utf8'));
        const activeIds = new Set(activeTrades.map(t => t.id));
        const cutoff = Date.now() - 24 * 3_600_000;
        recentClosed = existing.filter(t =>
          !activeIds.has(t.id) &&
          t.status !== 'active' &&
          t.closedAt &&
          new Date(t.closedAt).getTime() > cutoff
        );
      }
    } catch {}
    fs.writeFileSync(TRADES_FILE, JSON.stringify([...activeTrades, ...recentClosed], null, 2), 'utf8');
    _wsBroadcast('trades', activeTrades.filter(t => t.status === 'active'));
  } catch (e) {
    log.warn('Không thể lưu trades', { error: e.message });
  }
}

// Khởi tạo từ file — khôi phục lệnh còn active sau khi restart
const activeTrades = loadTrades();
if (activeTrades.length > 0) {
  log.system(`Khôi phục ${activeTrades.length} lệnh đang theo dõi từ file`);
  // Kết nối mark price WS cho toàn bộ lệnh active (cả filled lẫn pending limit)
  setTimeout(() => {
    for (const t of activeTrades) {
      if (t.status === 'active') {
        ensureMarkPriceWS(t.symbol);
        if (!t.entryFilled) {
          try { require('./bounceCancel').trackPendingLimit(t); } catch (_) {}
        }
      }
    }
  }, 0);
}

// ─── Price fetch — Binance trước, OKX fallback ───────────────────────────────

// ─── REST price broadcast for dashboard (fallback khi WS Binance không hoạt động) ──
// Poll Binance REST mỗi 5s, cập nhật _lastMarkPrices và broadcast lên dashboard WS.
setTimeout(function _scheduleDashboardPoll() {
  (async () => {
    if (!_wsPushFns.length) return;
    const filled = activeTrades.filter(t => t.status === 'active' && t.entryFilled);
    if (!filled.length) return;
    const symSet = new Set(filled.map(t => t.symbol + 'USDT'));
    try {
      const { data } = await axios.get('https://fapi.binance.com/fapi/v1/premiumIndex', {
        headers: HEADERS, timeout: 2500,
      });
      for (const item of (Array.isArray(data) ? data : [data])) {
        if (symSet.has(item.symbol)) {
          _lastMarkPrices[item.symbol.replace(/USDT$/, '')] = parseFloat(item.markPrice);
        }
      }
    } catch {}
    const items = filled.map(t => {
      const mp = _lastMarkPrices[t.symbol];
      if (mp == null) return null;
      const isLong = t.direction === 'LONG';
      const rawPct = t.entryPrice
        ? (isLong ? (mp - t.entryPrice) / t.entryPrice * 100
                  : (t.entryPrice - mp) / t.entryPrice * 100) : null;
      const range = (t.targetPct ?? 0) + (t.slPct ?? 0);
      const progress = rawPct != null && range > 0
        ? Math.max(0, Math.min(100, (rawPct + (t.slPct ?? 0)) / range * 100)) : 50;
      return {
        id: t.id, currentPrice: mp,
        unrealizedPct: rawPct != null ? parseFloat(rawPct.toFixed(3)) : null,
        progress: parseFloat(progress.toFixed(1)),
      };
    }).filter(Boolean);
    if (items.length) _wsBroadcast('price', items);
  })().finally(() => setTimeout(_scheduleDashboardPoll, 5000));
}, 5000);


async function getPrices(symbols) {
  if (!symbols.length) return {};
  const symSet = new Set(symbols.map(s => s.toUpperCase()));
  const map = {};

  // 1. Binance Futures mark price (ưu tiên — timeout 5000ms tránh fallback OKX oan khi Binance lag nhẹ 2-3s)
  try {
    const { data } = await axios.get('https://fapi.binance.com/fapi/v1/premiumIndex', {
      headers: HEADERS, timeout: 5000,
    });
    for (const item of (Array.isArray(data) ? data : [data])) {
      const sym = item.symbol?.replace(/USDT$/, '');
      if (sym && symSet.has(sym)) map[sym] = parseFloat(item.markPrice);
    }
  } catch (err) {
    log.warn(`Mark price: Binance thất bại cho [${symbols.join(',')}] — thử OKX fallback`, { error: err.message });
  }

  // 2. OKX fallback — chỉ cho các coin không có trên Binance (không all-or-nothing)
  const missing = symbols.filter(s => map[s] == null);
  if (missing.length > 0) {
    try {
      const missingSet = new Set(missing);
      const { data } = await axios.get('https://www.okx.com/api/v5/public/mark-price', {
        headers: HEADERS, timeout: 10000, params: { instType: 'SWAP' },
      });
      for (const item of data.data ?? []) {
        if (!item.instId.endsWith('-USDT-SWAP')) continue;
        const base = item.instId.slice(0, -'-USDT-SWAP'.length);
        if (missingSet.has(base)) map[base] = parseFloat(item.markPx);
      }
      const filled = missing.filter(s => map[s] != null);
      if (filled.length > 0) {
        log.price(`Mark price: OKX bổ sung ${filled.length} coin (${filled.join(',')})`);
      }
      const stillMissing = missing.filter(s => map[s] == null);
      if (stillMissing.length > 0) {
        log.warn(`Mark price: ${stillMissing.join(',')} không có trên Binance + OKX — bỏ qua trong lần check này`);
      }
    } catch (err) {
      log.warn('Mark price: OKX fallback thất bại', { error: err.message });
    }
  }

  log.price(`Mark price: ${Object.keys(map).length}/${symbols.length} coin (Binance+OKX)`);
  return map;
}

// ─── Finance helpers ──────────────────────────────────────────────────────────

/**
 * Raw price move % cần thiết để lãi ròng trên vốn đúng bằng 10% sau đòn bẩy và phí.
 *   netPct = rawPct × lev − lev × fee × 2
 *   10     = rawPct × lev − lev × 0.08
 *   rawPct = 10 / lev + 0.08
 * Không leverage (lev=1): rawPct ≈ 10.08% ≈ 10% giá.
 */
function calcTp2RawPct(leverage) {
  const lev = leverage && leverage > 1 ? leverage : 1;
  return 10 / lev + TAKER_FEE * 2 * 100;
}

/**
 * Giá thanh lý gần đúng (isolated margin).
 * LONG:  entry × (1 − 1/lev + maintenanceMargin)
 * SHORT: entry × (1 + 1/lev − maintenanceMargin)
 */
function calcLiqPrice(entryPrice, direction, leverage) {
  if (!leverage || leverage <= 1) return null;
  return direction === 'LONG'
    ? entryPrice * (1 - 1 / leverage + MAINTENANCE_MARGIN)
    : entryPrice * (1 + 1 / leverage - MAINTENANCE_MARGIN);
}

/**
 * P&L thực tế:
 * - rawPct:       biến động giá (%)
 * - feeImpactPct: phí 2 chiều tính trên vốn = leverage × fee × 2 × 100
 * - netPct:       lãi/lỗ vốn sau phí = rawPct × leverage − feeImpactPct
 */
function calcPnl(entryPrice, closePrice, direction, leverage) {
  const isLong = direction === 'LONG';
  const rawPct = isLong
    ? (closePrice - entryPrice) / entryPrice * 100
    : (entryPrice - closePrice) / entryPrice * 100;
  const lev = leverage || 1;
  const feeImpactPct = lev * TAKER_FEE * 2 * 100;
  const netPct = rawPct * lev - feeImpactPct;
  return { rawPct, netPct, feeImpactPct };
}

// ─── Parse AI output ──────────────────────────────────────────────────────────

/**
 * Trích xuất lệnh từ phản hồi AI:
 * Ưu tiên 1: Parse khối JSON có cấu trúc (Structured Output - deterministic & zero-hallucination).
 * Ưu tiên 2: Fallback sang Regex bóc tách text (hỗ trợ backward-compatible với format legacy).
 * Bước cuối: Sanity check số học cứng (Price Geometry + tự tính 100% tỷ lệ % targetPct và slPct).
 */
function parseTrades(aiText) {
  if (!aiText) return [];

  const rawTrades = [];

  // ── Ưu tiên 1: Parse từ khối JSON có cấu trúc ──────────────────────────────
  try {
    let jsonStr = null;
    const jsonBlockM = aiText.match(/```(?:json)?\s*(\{[\s\S]*?"trades"[\s\S]*?\})\s*```/i);
    if (jsonBlockM) {
      jsonStr = jsonBlockM[1];
    } else {
      const rawObjM = aiText.match(/\{\s*"trades"\s*:\s*\[[\s\S]*?\]\s*\}/);
      if (rawObjM) {
        jsonStr = rawObjM[0];
      }
    }

    if (jsonStr) {
      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed.trades) && parsed.trades.length > 0) {
        for (const item of parsed.trades) {
          const symbol    = item.symbol ? String(item.symbol).toUpperCase().replace(/[^A-Z0-9]/g, '') : null;
          const direction = item.direction ? String(item.direction).toUpperCase().trim() : null;
          const entry     = parseFloat(item.entryPrice ?? item.entry);
          const target    = parseFloat(item.targetPrice ?? item.tp ?? item.target);
          const sl        = parseFloat(item.slPrice ?? item.sl);
          const leverage  = item.leverage ? parseInt(item.leverage, 10) : null;
          const score     = item.confluenceScore != null ? parseInt(item.confluenceScore, 10) : (item.score != null ? parseInt(item.score, 10) : null);
          const conf      = item.confidence != null ? parseInt(item.confidence, 10) : null;
          const reason    = item.reason ? String(item.reason).slice(0, 250).trim() : null;

          if (!symbol || !direction || isNaN(entry) || isNaN(target) || isNaN(sl)) continue;
          if (direction !== 'LONG' && direction !== 'SHORT') continue;

          rawTrades.push({
            id:              `${symbol}_${direction}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            symbol,
            direction,
            entryPrice:      entry,
            targetPrice:     target,
            slPrice:         sl,
            leverage,
            confluenceScore: score,
            confidence:      conf,
            reason,
            entryFilled:     false,
            recommendedAt:   new Date(),
            status:          'active',
            source:          'json',
          });
        }
        if (rawTrades.length > 0) {
          log.ai(`parseTrades: trích xuất thành công ${rawTrades.length} lệnh từ khối JSON có cấu trúc`);
        }
      }
    }
  } catch (jsonErr) {
    log.warn(`parseTrades: không parse được JSON block (${jsonErr.message}) — fallback sang Regex`);
  }

  // ── Ưu tiên 2: Fallback sang Regex bóc tách text ───────────────────────────
  if (rawTrades.length === 0) {
    const plain = aiText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    // Regex hỗ trợ: Vào:, Vao:, Entry:, Giá vào:, dấu $ tuỳ chọn, dấu ngoặc % tuỳ chọn
    const regex = /(\w+)\s*\|\s*(LONG|SHORT)\s*\|\s*(?:V[àa]o|Entry|Gi[áa]\s*v[àa]o):\s*\$?([0-9,\.]+)\s*\|\s*Target:\s*\$?([0-9,\.]+)(?:\s*\(\+?([0-9\.]+)%\))?\s*\|\s*SL:\s*\$?([0-9,\.]+)(?:\s*\(-?([0-9\.]+)%\))?(?:\s*\|\s*Đòn bẩy:\s*([0-9]+)x)?/gi;
    let match;
    while ((match = regex.exec(plain)) !== null) {
      const entry  = parseFloat(match[3].replace(/,/g, ''));
      const target = parseFloat(match[4].replace(/,/g, ''));
      const sl     = parseFloat(match[6].replace(/,/g, ''));
      if (!entry || !target || !sl) continue;
      const leverage = match[8] ? parseInt(match[8], 10) : null;

      // Tìm confluence score + confidence trong 300 ký tự TRƯỚC dòng lệnh
      const before = plain.slice(Math.max(0, match.index - 300), match.index);
      const confM  = before.match(/Confluence:\s*(\d+)\s*[đd]\s*[\|·]\s*Tin\s*c[aậ]y:\s*(\d+)%/i);
      const confluenceScore = confM ? parseInt(confM[1], 10) : null;
      const confidence      = confM ? parseInt(confM[2], 10) : null;

      // Tìm "Lý do:" trong 600 ký tự SAU dòng lệnh (trước setup tiếp theo hoặc ⛔)
      const after  = plain.slice(match.index + match[0].length, match.index + match[0].length + 600);
      const reasonM = after.match(/L[yý]\s*do[:\s]+([^▸⛔🎯✅\n]{10,})/i);
      const rawReason = reasonM ? reasonM[1].replace(/\s+/g, ' ').trim() : null;
      const reason = rawReason
        ? (rawReason.length <= 200 ? rawReason : rawReason.slice(0, 200).replace(/\s\S*$/, '') + '…')
        : null;

      rawTrades.push({
        id:            `${match[1].toUpperCase()}_${match[2].toUpperCase()}_${Date.now()}`,
        symbol:        match[1].toUpperCase(),
        direction:     match[2].toUpperCase(),
        entryPrice:    entry,
        targetPrice:   target,
        slPrice:       sl,
        leverage,
        confluenceScore,
        confidence,
        reason,
        entryFilled:   false,
        recommendedAt: new Date(),
        status:        'active',
        source:        'regex',
      });
    }
  }

  // ── Bước 3: Sanity check số học cứng (Price Geometry & Deterministic Math) ──
  const validTrades = [];
  for (const t of rawTrades) {
    if (t.entryPrice <= 0 || t.targetPrice <= 0 || t.slPrice <= 0) {
      log.warn(`[REJECT_TRADE] ${t.symbol} ${t.direction}: Mức giá phải > 0 (Entry: ${t.entryPrice}, TP: ${t.targetPrice}, SL: ${t.slPrice})`);
      continue;
    }

    // Kiểm tra tính hợp lệ hình học (Price Geometry) để chặn đứng ảo giác nghịch đảo của LLM
    if (t.direction === 'LONG') {
      if (t.slPrice >= t.entryPrice) {
        log.warn(`[CRITICAL_AI_HALLUCINATION] ${t.symbol} LONG bị ngược SL: SL (${t.slPrice}) >= Entry (${t.entryPrice}) → HỦY LỆNH`);
        continue;
      }
      if (t.targetPrice <= t.entryPrice) {
        log.warn(`[CRITICAL_AI_HALLUCINATION] ${t.symbol} LONG bị ngược TP: TP (${t.targetPrice}) <= Entry (${t.entryPrice}) → HỦY LỆNH`);
        continue;
      }
    } else if (t.direction === 'SHORT') {
      if (t.slPrice <= t.entryPrice) {
        log.warn(`[CRITICAL_AI_HALLUCINATION] ${t.symbol} SHORT bị ngược SL: SL (${t.slPrice}) <= Entry (${t.entryPrice}) → HỦY LỆNH`);
        continue;
      }
      if (t.targetPrice >= t.entryPrice) {
        log.warn(`[CRITICAL_AI_HALLUCINATION] ${t.symbol} SHORT bị ngược TP: TP (${t.targetPrice}) >= Entry (${t.entryPrice}) → HỦY LỆNH`);
        continue;
      }
    }

    // Tự tính toán lại 100% phần trăm biến động toán học thực tế (không tin text AI sinh ra)
    t.targetPct = parseFloat(((Math.abs(t.targetPrice - t.entryPrice) / t.entryPrice) * 100).toFixed(2));
    t.slPct     = parseFloat(((Math.abs(t.entryPrice - t.slPrice) / t.entryPrice) * 100).toFixed(2));

    validTrades.push(t);
  }

  log.ai(`parseTrades: tìm thấy ${validTrades.length} lệnh hợp lệ (nguồn: ${validTrades.map(t => `${t.symbol}:${t.source}`).join(', ') || 'none'})`, validTrades.map(t => ({
    symbol: t.symbol, direction: t.direction,
    entry: t.entryPrice, tp: t.targetPrice, sl: t.slPrice, leverage: t.leverage,
    score: t.confluenceScore, source: t.source, reason: t.reason?.slice(0, 60),
  })));

  return validTrades;
}

// ─── Trade management ─────────────────────────────────────────────────────────

function addTrades(trades, taMap = {}) {
  let changed = 0;
  for (const t of trades) {
    // Đảm bảo trade luôn có status='active' và entryFilled=false nếu chưa xác định
    t.status = t.status || 'active';
    if (t.entryFilled === undefined) t.entryFilled = false;

    // Chuẩn hóa recommendedAt thành Date object ngay từ đầu (tránh crash .getTime()/.toLocaleString())
    t.recommendedAt = t.recommendedAt instanceof Date ? t.recommendedAt : new Date(t.recommendedAt || Date.now());

    // Cùng coin, cùng chiều → cập nhật TP/SL chỉ khi thay đổi đủ lớn (tránh micro-adjustment)
    const sameDir = activeTrades.find(a => a.symbol === t.symbol && a.direction === t.direction && a.status === 'active');
    if (sameDir) {
      const tpChangePct = Math.abs(t.targetPrice - sameDir.targetPrice) / sameDir.targetPrice * 100;
      const slChangePct = Math.abs(t.slPrice - sameDir.slPrice) / sameDir.slPrice * 100;
      if (tpChangePct < MIN_PRICE_CHANGE_TO_UPDATE && slChangePct < MIN_PRICE_CHANGE_TO_UPDATE) {
        log.trade(`SKIP UPDATE ${t.symbol} ${t.direction}: thay đổi TP/SL không đáng kể (TP Δ${tpChangePct.toFixed(2)}%, SL Δ${slChangePct.toFixed(2)}%) — giữ nguyên`);
        continue;
      }
      const prev = { entry: sameDir.entryPrice, tp: sameDir.targetPrice, sl: sameDir.slPrice, leverage: sameDir.leverage };
      // TUYỆT ĐỐI KHÔNG ghi đè entryPrice nếu lệnh đã khớp (tránh hỏng tính toán PnL/BE/Liq)
      if (!sameDir.entryFilled) {
        sameDir.entryPrice = t.entryPrice;
        sameDir.recommendedAt = t.recommendedAt;
      }
      sameDir.targetPrice   = t.targetPrice;
      sameDir.targetPct     = t.targetPct;
      // Chỉ cập nhật SL nếu chưa khóa hòa vốn / chưa chạy Fractal Trailing SL
      const canUpdateSl = !sameDir.slMovedToBreakeven && !sameDir.fractalTrailingActive;
      if (canUpdateSl) {
        sameDir.slPrice = t.slPrice;
        sameDir.slPct   = t.slPct;
      }
      sameDir.leverage      = t.leverage ?? sameDir.leverage;
      if (t.beTriggerPrice) sameDir.beTriggerPrice = t.beTriggerPrice;
      changed++;
      log.trade(`UPDATE ${t.symbol} ${t.direction}`, {
        prev, new: { entry: sameDir.entryPrice, tp: t.targetPrice, sl: sameDir.slPrice, leverage: sameDir.leverage },
      });

      // On-Exchange Dynamic Ratchet: Dịch TP / SL an toàn có rollback (KHÔNG dùng moveSLToBreakeven cho SL thường)
      if (sameDir.entryFilled && binanceTrader.isEnabled()) {
        (async () => {
          if (t.targetPrice && t.targetPrice !== prev.tp) {
            await binanceTrader.replaceTPOrder(sameDir, t.targetPrice).catch(e => {
              log.warn(`UPDATE: Dịch TP sàn thất bại ${t.symbol}`, { error: e.message });
            });
          }
          if (canUpdateSl && t.slPrice && t.slPrice !== prev.sl) {
            await bracketManager.replaceSLOrder({
              client: binanceTrader,
              sym: sameDir.symbol,
              meta: sameDir,
              newSlPrice: t.slPrice,
            }).catch(e => {
              log.warn(`UPDATE: Dịch SL sàn thất bại ${t.symbol}`, { error: e.message });
            });
          }
          saveTrades();
        })();
      }
      const liqPriceUpd = calcLiqPrice(sameDir.entryPrice, t.direction, sameDir.leverage);
      sendMessages([
        `🔄 <b>CẬP NHẬT LỆNH — ${t.symbol} ${t.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT'}${sameDir.leverage ? ` ⚡x${sameDir.leverage}` : ''}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Vào lệnh:  <code>${fmtPrice(sameDir.entryPrice)}</code>\n` +
        `🎯 TP mới:    <code>${fmtPrice(t.targetPrice)}</code>  (+${t.targetPct}%)\n` +
        `🛑 SL mới:    <code>${fmtPrice(sameDir.slPrice)}</code>  (-${sameDir.slPct}%)\n` +
        (liqPriceUpd ? `💀 Thanh lý:  <code>${fmtPrice(liqPriceUpd)}</code>\n` : '') +
        `━━━━━━━━━━━━━━━━\n` +
        `<i>🌊 Quản trị SL theo cơ chế bot-h4 (BE @ ${process.env.BE_TRIGGER_TP_PCT || 50}% TP + Williams Fractal H1/M15)</i>`,
      ]).catch(() => {});

      // Đóng lệnh ngược chiều nếu đang tồn tại (defensive: không nên xảy ra nhưng phòng hờ)
      const conflict = activeTrades.find(a => a.symbol === t.symbol && a.direction !== t.direction && a.status === 'active');
      if (conflict) {
        conflict.status   = 'reversed';
        conflict.closedAt = new Date();
        const { rawPct: conflictRaw } = calcPnl(conflict.entryPrice, t.entryPrice, conflict.direction, conflict.leverage);
        recordTradeResult({ trade: conflict, exitReason: 'reversed', result: conflictRaw > 0 ? 'win' : conflictRaw < 0 ? 'loss' : 'breakeven', closePrice: t.entryPrice, pnlPct: conflictRaw });
        log.warn(`CONFLICT: ${t.symbol} có cả ${t.direction} lẫn ${conflict.direction} active → đóng ${conflict.direction} (PnL ~${conflictRaw.toFixed(2)}%)`);
      }
      continue;
    }

    // Cùng coin, khác chiều → nếu lệnh cũ chưa khớp thì hủy sạch lệnh pending ngay; nếu đã khớp thì giữ min 8h
    const oppDir = activeTrades.find(a => a.symbol === t.symbol && a.direction !== t.direction && a.status === 'active');
    if (oppDir) {
      if (!oppDir.entryFilled) {
        if (binanceTrader.isEnabled() && oppDir.binanceEntryOrderId) {
          binanceTrader.cancelEntryOrder(oppDir).catch(() => {});
        }
        try { require('./bounceCancel').untrackLimit(oppDir.symbol, oppDir.targetLevel || oppDir.entryPrice); } catch (_) {}
        oppDir.status = 'canceled';
        oppDir.canceledReason = 'OPPOSITE_SIGNAL_REPLACED';
        oppDir.closedAt = new Date();
        changed++;
        log.trade(`CANCEL PENDING OPPOSITE ${oppDir.symbol} ${oppDir.direction} (chưa khớp) → chuyển sang tín hiệu mới ${t.direction}`);
      } else {
        const heldMs = Date.now() - new Date(oppDir.recommendedAt).getTime();
        if (heldMs < MIN_HOLD_BEFORE_REVERSAL_MS) {
          const heldH = (heldMs / 3600000).toFixed(1);
          log.trade(`SKIP REVERSAL ${t.symbol}: lệnh ${oppDir.direction} chỉ mới ${heldH}h (min ${MIN_HOLD_BEFORE_REVERSAL_MS / 3600000}h) — bỏ qua tín hiệu đảo chiều`);
          continue;
        }
        oppDir.status   = 'reversed';
        oppDir.closedAt = new Date();
        const { rawPct: revRaw, netPct: revNet } = calcPnl(oppDir.entryPrice, t.entryPrice, oppDir.direction, oppDir.leverage);
        recordTradeResult({ trade: oppDir, exitReason: 'reversed', result: revRaw > 0 ? 'win' : revRaw < 0 ? 'loss' : 'breakeven', closePrice: t.entryPrice, pnlPct: revRaw });
        log.trade(`REVERSED ${oppDir.symbol}: ${oppDir.direction} → ${t.direction} (PnL ~${revRaw.toFixed(2)}%)`, {
          closedEntry: oppDir.entryPrice, closePrice: t.entryPrice,
        });
        const revIcon   = revRaw >= 0 ? '✅' : '❌';
        const revPnlStr = `${revRaw >= 0 ? '+' : ''}${revRaw.toFixed(2)}%`;
        const revNetStr = oppDir.leverage ? `  (thực ~${revNet >= 0 ? '+' : ''}${revNet.toFixed(1)}%)` : '';
        const closeLev  = oppDir.leverage ? ` ⚡x${oppDir.leverage}` : '';
        sendMessages([
          `🔁 <b>ĐẢO CHIỀU — ${t.symbol}</b>\n` +
          `━━━━━━━━━━━━━━━━\n` +
          `📤 Đóng: ${oppDir.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT'}${closeLev}  entry: <code>${fmtPrice(oppDir.entryPrice)}</code>\n` +
          `   ${revIcon} P&L ước tính: <b>${revPnlStr}</b>${revNetStr}  (giá ~<code>${fmtPrice(t.entryPrice)}</code>)\n` +
          `⏳ Chờ đóng lệnh cũ để mở: ${t.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT'} <code>${fmtPrice(t.entryPrice)}</code>\n` +
          `━━━━━━━━━━━━━━━━\n` +
          `<i>⚠️ Nếu đang giữ lệnh ${oppDir.direction} trên sàn, hãy tự quyết định đóng hay giữ.</i>`,
        ]).catch(() => {});
      }
    }

    // ── Cooldown sau khi đóng lệnh (phân tách rõ SL thật vs TP/BE/Manual) ──
    // 1. SL Cooldown phân tách theo chiều (6h cùng chiều / 2h ngược chiều / 2.5h BTC Flash) qua cooldownManager
    let cdMgrAdd = null;
    try { cdMgrAdd = require('./cooldownManager'); } catch (_) {}
    if (cdMgrAdd && typeof cdMgrAdd.isSymbolInCooldown === 'function' && cdMgrAdd.isSymbolInCooldown(t.symbol, t.direction)) {
      const remH = typeof cdMgrAdd.getRemainingCooldownHours === 'function'
        ? cdMgrAdd.getRemainingCooldownHours(t.symbol, t.direction)
        : 0;
      log.trade(`SKIP COOLDOWN ${t.symbol} ${t.direction}: đang trong SL Cooldown (còn ${remH}h) — bỏ lệnh mới`);
      continue;
    }

    // 2. TP / BE / Manual Close: ngược chiều = 0p; cùng chiều chỉ chống trùng 20p. Reversed: giữ cơ chế pendingReversalEntry.
    const nowAddMs = Date.now();
    let skipPostClose = null;
    let recentlyClosed = null;
    for (const a of activeTrades) {
      if (a.symbol !== t.symbol) continue;
      const evalCd = evaluatePostCloseCooldown(a, t.direction, nowAddMs);
      if (evalCd.skip) {
        skipPostClose = evalCd;
        recentlyClosed = a;
        break;
      }
    }
    if (skipPostClose && recentlyClosed) {
      const minsAgo = (skipPostClose.elapsedMs / 60000).toFixed(0);
      const limitMins = Math.round(skipPostClose.limitMs / 60000);
      log.trade(`SKIP COOLDOWN ${t.symbol} ${t.direction}: ${recentlyClosed.status} ${minsAgo}p trước (${skipPostClose.kind}, chờ ${limitMins}p) — bỏ lệnh mới`);
      // Lưu khuyến nghị đảo chiều để tự vào sau khi lệnh reversed đóng thủ công.
      // Chỉ lưu khi: lệnh cũ đang ở trạng thái 'reversed' VÀ chiều mới ngược lại.
      if (recentlyClosed.status === 'reversed' && recentlyClosed.direction !== t.direction) {
        recentlyClosed.pendingReversalEntry = {
          symbol:      t.symbol,
          direction:   t.direction,
          entryPrice:  t.entryPrice,
          targetPrice: t.targetPrice,
          targetPct:   t.targetPct,
          slPrice:     t.slPrice,
          slPct:       t.slPct,
          leverage:    t.leverage,
          score:       t.confluenceScore,
          reason:      t.reason,
          savedAt:     new Date().toISOString(),
        };
        saveTrades();
        log.trade(`SAVE REVERSAL PENDING ${t.symbol} ${t.direction}: entry=${fmtPrice(t.entryPrice)} tp=${fmtPrice(t.targetPrice)} sl=${fmtPrice(t.slPrice)} — chờ đóng reversed ${recentlyClosed.direction}`);
      }
      continue;
    }

    // Reversed trade cùng symbol ngược chiều chưa được đóng thủ công → chờ user đóng
    // Không được đặt lệnh mới vì trong ONE-WAY mode Binance sẽ NET và đóng lệnh cũ ngầm
    const pendingReversed = activeTrades.find(a =>
      a.symbol === t.symbol && a.status === 'reversed' && a.direction !== t.direction
    );
    if (pendingReversed) {
      pendingReversed.pendingReversalEntry = {
        symbol:      t.symbol,
        direction:   t.direction,
        entryPrice:  t.entryPrice,
        targetPrice: t.targetPrice,
        targetPct:   t.targetPct,
        slPrice:     t.slPrice,
        slPct:       t.slPct,
        leverage:    t.leverage,
        score:       t.confluenceScore,
        reason:      t.reason,
        savedAt:     new Date().toISOString(),
      };
      saveTrades();
      log.trade(`SAVE REVERSAL PENDING ${t.symbol} ${t.direction}: entry=${fmtPrice(t.entryPrice)} tp=${fmtPrice(t.targetPrice)} sl=${fmtPrice(t.slPrice)} — reversed ${pendingReversed.direction} chưa đóng, chờ tiếp`);
      continue;
    }

    // Sau restart: reversed trade không load vào activeTrades (loadTrades chỉ load status='active').
    // Đọc trade_history.json để chặn — exitReason='reversed' tự đổi sang 'manual_close' khi user đóng
    // → guard tự nhả khi user đóng lệnh, không cần entry price check.
    try {
      if (fs.existsSync(HISTORY_FILE)) {
        const _histRaw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
        const _pendingReversedInHist = _histRaw.some(h =>
          h.exitReason === 'reversed' &&
          h.symbol     === t.symbol   &&
          h.direction  !== t.direction
        );
        if (_pendingReversedInHist) {
          log.trade(`SKIP REVERSED PENDING ${t.symbol} ${t.direction}: reversed position ngược chiều đang chờ đóng thủ công (detected via history, sau restart) — không đặt lệnh mới`);
          continue;
        }
      }
    } catch (_e) {
      log.warn(`addTrades: không đọc được history để check reversed pending ${t.symbol}`, { error: _e.message });
    }

    const isLongNew = t.direction === 'LONG';

    // ── R:R ban đầu: bắt lỗi AI đặt ngược TP < SL (như ZEC: R:R=0.44) ─────────
    // Với lệnh định lượng (tierSLTP đã duyệt >= 1.48 sau làm tròn tickSize), dùng trần tối đa 1.48 + epsilon 1e-6
    // để tránh lỗi dấu phẩy động IEEE 754 (VD AKE: 9.12 / 6.08 = 1.4999999999999998 < 1.5 bị SKIP R:R oan!)
    if (!t.slPct || t.slPct <= 0 || !t.targetPct || t.targetPct <= 0) {
      log.trade(`SKIP INVALID ${t.symbol} ${t.direction}: targetPct=${t.targetPct} slPct=${t.slPct} — dữ liệu lệnh không hợp lệ`);
      continue;
    }
    const isQuantTrade = t.source === 'quantitative_deterministic' || t.source === 'shadow_reeval_30m';
    const effMinRr = isQuantTrade ? Math.min(MIN_RR_RATIO, 1.48) : MIN_RR_RATIO;
    const rrInitial = t.targetPct / t.slPct;
    if (rrInitial + 1e-6 < effMinRr) {
      log.trade(`SKIP R:R ${t.symbol} ${t.direction}: R:R ${rrInitial.toFixed(2)} < ${effMinRr} (TP+${t.targetPct}% / SL-${t.slPct}%) — AI đặt TP quá hẹp hoặc SL quá rộng`);
      sendMessages([
        `⚠️ <b>Lọc lệnh R:R — ${t.symbol} ${isLongNew ? '🟢 LONG' : '🔴 SHORT'}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `Entry: <code>${fmtPrice(t.entryPrice)}</code>\n` +
        `TP: <code>${fmtPrice(t.targetPrice)}</code> <b>+${t.targetPct}%</b>\n` +
        `SL: <code>${fmtPrice(t.slPrice)}</code> <b>-${t.slPct}%</b>\n` +
        `R:R = <b>${rrInitial.toFixed(2)}</b> < ${effMinRr} → <b>BỎ LỆNH</b>\n` +
        `<i>SL quá rộng hoặc TP quá hẹp — AI đặt setup không đủ lợi thế</i>`,
      ]).catch(() => {});
      continue;
    }

    // ── SL auto-adjust: chỉ áp dụng cho lệnh AI cũ, các lệnh định lượng toán học (tierSLTP) đã tính chuẩn 3 tầng ──
    if (!isQuantTrade) {
      const atrAbs = taMap[t.symbol]?.atr ?? null;
      if (atrAbs && atrAbs > 0) {
        const actualSlDist = Math.abs(t.entryPrice - t.slPrice);
        const minSlDist    = atrAbs * MIN_SL_ATR_MULT;
        if (actualSlDist < minSlDist) {
          const adjusted = parseFloat((isLongNew
            ? t.entryPrice - minSlDist
            : t.entryPrice + minSlDist).toFixed(t.entryPrice >= 1 ? 2 : 6));
          log.trade(`SL AUTO-ADJUST ${t.symbol}: AI ${((actualSlDist / t.entryPrice) * 100).toFixed(2)}% < ${MIN_SL_ATR_MULT}×ATR ${((minSlDist / t.entryPrice) * 100).toFixed(2)}% → ${fmtPrice(adjusted)}`);
          t.slPrice = adjusted;
          t.slPct   = parseFloat((Math.abs(t.entryPrice - t.slPrice) / t.entryPrice * 100).toFixed(2));
        }
      }
    }

    // ── R:R sau khi SL được mở rộng: nếu vẫn < ngưỡng → bỏ lệnh ──────────────
    const rrFinal = t.slPct > 0 ? t.targetPct / t.slPct : 0;
    if (rrFinal + 1e-6 < effMinRr) {
      log.trade(`SKIP R:R (post-widen) ${t.symbol} ${t.direction}: R:R ${rrFinal.toFixed(2)} < ${effMinRr} sau khi mở SL về ${MIN_SL_ATR_MULT}×ATR — ATR quá cao so với khoảng cách TP`);
      sendMessages([
        `⚠️ <b>Lọc lệnh (SL widen) — ${t.symbol} ${isLongNew ? '🟢 LONG' : '🔴 SHORT'}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `SL đã mở rộng về ${MIN_SL_ATR_MULT}×ATR → R:R = <b>${rrFinal.toFixed(2)}</b> < ${effMinRr}\n` +
        `TP <b>+${t.targetPct}%</b> / SL <b>-${t.slPct}%</b> → <b>BỎ LỆNH</b>\n` +
        `<i>ATR quá cao, không đủ room giữa SL an toàn và TP</i>`,
      ]).catch(() => {});
      continue;
    }

    // Đồng bộ 100% cơ chế bot-h4: BỎ TP1/TP2 cũ — dùng 1 TP mục tiêu + BE Trigger 50% TP (BE_TRIGGER_TP_PCT) + Williams Fractal H1/M15 Trailing SL
    const tpDistNew = Math.abs(t.targetPrice - t.entryPrice);
    const beTriggerRatioNew = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
    if (!t.beTriggerPrice && tpDistNew > 0) {
      const beDec = t.entryPrice >= 100 ? 2 : (t.entryPrice >= 1 ? 4 : 6);
      t.beTriggerPrice = parseFloat((isLongNew ? t.entryPrice + tpDistNew * beTriggerRatioNew : t.entryPrice - tpDistNew * beTriggerRatioNew).toFixed(beDec));
    }
    t.tp1Price = null;
    t.tp1Pct   = null;
    t.tp2Price = null;
    t.tp2Pct   = null;

    t.ta = taMap[t.symbol] ?? null;
    if (binanceTrader.isEnabled()) t._placingEntry = true;
    activeTrades.push(t);
    changed++;
    log.trade(`ADD ${t.symbol} ${t.direction}`, {
      entry: t.entryPrice, beTrigger: t.beTriggerPrice, tp: t.targetPrice, sl: t.slPrice,
      tpPct: t.targetPct, slPct: t.slPct, leverage: t.leverage,
    });

    const liqPriceNew = calcLiqPrice(t.entryPrice, t.direction, t.leverage);
    const rr       = t.slPct > 0 ? (t.targetPct / t.slPct).toFixed(1) : '—';
    const netTpPct = t.leverage
      ? (t.targetPct * t.leverage - t.leverage * TAKER_FEE * 2 * 100).toFixed(1)
      : null;
    const netSlPct = t.leverage
      ? (t.slPct * t.leverage + t.leverage * TAKER_FEE * 2 * 100).toFixed(1)
      : null;

    // Dòng lý do + điểm confluence (nếu có)
    let reasonLine = '';
    if (t.reason || t.confluenceScore) {
      const scoreStr = t.confluenceScore
        ? `<b>${t.confluenceScore}đ</b>${t.confidence ? ` · <b>${t.confidence}%</b>` : ''}  `
        : '';
      const reasonStr = t.reason
        ? `<i>${t.reason}</i>`
        : '';
      reasonLine = `━━━━━━━━━━━━━━━━\n🧠 ${scoreStr}${reasonStr}\n`;
    }

    const textMsg =
      `🔔 <b>LỆNH MỚI — ${t.symbol} ${isLongNew ? '🟢 LONG' : '🔴 SHORT'}${t.leverage ? ` ⚡x${t.leverage}` : ''}</b>\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `💰 Vào lệnh:   <code>${fmtPrice(t.entryPrice)}</code>\n` +
      `🎯 Chốt lời:   <code>${fmtPrice(t.targetPrice)}</code>  <b>+${t.targetPct}%</b>${netTpPct ? `  <i>(vốn +${netTpPct}%)</i>` : ''}\n` +
      `🛑 Cắt lỗ:     <code>${fmtPrice(t.slPrice)}</code>  <b>-${t.slPct}%</b>${netSlPct ? `  <i>(vốn -${netSlPct}%)</i>` : ''}\n` +
      (t.beTriggerPrice ? `🌊 Fractal BE: <code>${fmtPrice(t.beTriggerPrice)}</code>  <i>(${Math.round(beTriggerRatioNew * 100)}% TP → Khóa hòa vốn + Trailing H1/M15)</i>\n` : '') +
      (liqPriceNew ? `💀 Thanh lý:   <code>${fmtPrice(liqPriceNew)}</code>\n` : '') +
      `\n⚖️ R:R = <b>1 : ${rr}</b>\n` +
      reasonLine +
      `━━━━━━━━━━━━━━━━\n` +
      `<i>🤖 Cơ chế bot-h4: Dual Bracket TP/SL + Fractal Trailing SL H1/M15</i>`;

    sendMessages([textMsg]).catch(() => {});

    // Auto-trade: đặt lệnh thực lên Binance Futures nếu TRADE_ENABLED=true
    if (binanceTrader.isEnabled()) {
      const tradeRef = t;
      const dirLabel = tradeRef.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
      setImmediate(async () => {
        let result = null;
        try {
          result = await binanceTrader.placeNewTrade(tradeRef);
        } finally {
          tradeRef._placingEntry = false;
        }
        if (result?.agreementRequired) {
          tradeRef.marketEntryFailed = true;
          saveTrades();
          sendMessages([
            `⚠️ <b>AUTO TRADE — Cần ký TradFi-Perps Agreement</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `${dirLabel} <b>${tradeRef.symbol}</b> yêu cầu ký hợp đồng TradFi Perpetuals trên Binance\n\n` +
            `<b>Cách xử lý:</b>\n` +
            `1. Vào Binance Futures → tìm ${tradeRef.symbol}USDT\n` +
            `2. Ký TradFi-Perps Agreement khi được yêu cầu\n` +
            `3. Sau khi ký, reset flag trên bot để retry\n\n` +
            `<i>Bot đã dừng retry ${tradeRef.symbol} cho đến khi reset thủ công.</i>`,
          ], 1500, NEWS_CHAT_ID).catch(() => {});
        } else if (result?.symbolNotSupported) {
          tradeRef.marketEntryFailed = true;
          saveTrades();
          sendMessages([
            `⚠️ <b>AUTO TRADE — Symbol không hỗ trợ</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `${dirLabel} <b>${tradeRef.symbol}</b> không tồn tại trên Binance Futures\n` +
            `<i>(có thể đã bị hủy niêm yết)</i>\n\n` +
            `<i>Bot vẫn theo dõi tín hiệu này nhưng KHÔNG đặt lệnh tự động.</i>`,
          ], 1500, NEWS_CHAT_ID).catch(() => {});
        } else if (result?.insufficientBalance) {
          sendMessages([
            `⚠️ <b>AUTO TRADE — Không đủ balance</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `${dirLabel} <b>${tradeRef.symbol}</b> ⚡x${tradeRef.leverage || 10} — lệnh KHÔNG được đặt lên Binance\n\n` +
            `💵 Balance hiện tại: <b>${result.balance.toFixed(2)} USDT</b>\n` +
            `📉 ${process.env.TRADE_SIZE_PCT || 20}% balance = <b>$${result.sizeUsdt.toFixed(2)}</b> — dưới mức tối thiểu <b>$10/lệnh</b>\n\n` +
            `<i>Bot vẫn theo dõi TP/SL tín hiệu này. Nạp thêm USDT để auto trade hoạt động.</i>`,
          ], 1500, NEWS_CHAT_ID).catch(() => {});
        } else if (result) {
          ensureMarkPriceWS(tradeRef.symbol);
          try { require('./bounceCancel').trackPendingLimit(tradeRef); } catch (_) {}
          try { require('./shadowTracker').removeShadowBySymbolDirection(tradeRef.symbol, tradeRef.direction); } catch (_) {}
          saveTrades();
          sendMessages([
            `🤖 <b>AUTO TRADE BINANCE — ${tradeRef.symbol} ${dirLabel} ⚡x${tradeRef.leverage || 10}</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `✅ Entry LIMIT:  <code>#${result.entryOrderId}</code>\n` +
            `   Qty: <b>${result.qty}</b>  (~${result.sizeUsdt.toFixed(1)} USDT)\n` +
            `💵 Balance còn: <b>${result.balance.toFixed(2)} USDT</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `<i>🛑 SL + 🎯 TP sẽ tự động đặt ngay khi entry fill (WebSocket)</i>`,
          ], 1500, NEWS_CHAT_ID).catch(() => {});
        } else {
          sendMessages([
            `❌ <b>AUTO TRADE LỖI — ${tradeRef.symbol} ${dirLabel}</b>\n` +
            `Không thể đặt lệnh trên Binance (API error). Kiểm tra logs.\n` +
            `<i>Bot vẫn theo dõi tín hiệu này.</i>`,
          ], 1500, NEWS_CHAT_ID).catch(() => {});
        }
      });
    }
  }
  if (changed > 0) saveTrades();
}

/**
 * Đăng ký trực tiếp lệnh đã đặt thành công lên Binance từ nút "⚡ Đẩy Limit" (Shadow -> Live).
 * Bỏ qua bộ lọc Cooldown 6h / R:R của addTrades() và KHÔNG gọi placeNewTrade() trùng lặp,
 * đồng thời kích hoạt đầy đủ WebSocket giá, BounceCancel, TP/SL khi fill, BE 50% TP & Fractal Trailing SL.
 */
function registerPromotedTrade(t, opts = {}) {
  if (!t || !t.symbol) return null;
  const isLong = t.direction === 'LONG' || t.direction === 'BUY';
  t.direction = isLong ? 'LONG' : 'SHORT';
  t.status = 'active';
  t.entryFilled = false;
  t.recommendedAt = t.recommendedAt instanceof Date ? t.recommendedAt : new Date(t.recommendedAt || Date.now());
  t.tp1Price = null;
  t.tp1Pct = null;
  t.tp2Price = null;
  t.tp2Pct = null;

  const tpDist = t.targetPrice && t.entryPrice ? Math.abs(t.targetPrice - t.entryPrice) : 0;
  const beRatio = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
  if (!t.beTriggerPrice && tpDist > 0) {
    const beDec = t.entryPrice >= 100 ? 2 : (t.entryPrice >= 1 ? 4 : 6);
    t.beTriggerPrice = parseFloat((isLong ? t.entryPrice + tpDist * beRatio : t.entryPrice - tpDist * beRatio).toFixed(beDec));
  }
  if (!t.beSlPrice && t.entryPrice > 0) {
    const beDec = t.entryPrice >= 100 ? 2 : (t.entryPrice >= 1 ? 4 : 6);
    t.beSlPrice = parseFloat((isLong ? t.entryPrice * 1.0014 : t.entryPrice * 0.9986).toFixed(beDec));
  }

  activeTrades.push(t);
  saveTrades();
  ensureMarkPriceWS(t.symbol);
  try { require('./bounceCancel').trackPendingLimit(t); } catch (_) {}
  try { _wsBroadcast('trades', getActiveTrades()); } catch (_) {}

  const logTag = t.source === 'shadow_reeval_30m' ? 'Shadow Re-Eval 30m' : 'Manual Shadow Promote';
  log.trade(`[${logTag}] ✓ Đăng ký theo dõi lệnh thật ${t.symbol} ${t.direction}`, {
    orderId: t.binanceEntryOrderId,
    qty: t.binanceQty,
    entry: t.entryPrice,
    tp: t.targetPrice,
    sl: t.slPrice,
    be: t.beTriggerPrice,
    leverage: t.leverage,
    margin: t.margin,
  });

  if (!opts.silentTelegram) {
    const dirLabel = isLong ? '🟢 LONG' : '🔴 SHORT';
    sendMessages([
      `⚡ <b>ĐẨY LIMIT TỪ SHADOW — ${t.symbol} ${dirLabel} ⚡x${t.leverage || 3}</b>\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `✅ Entry LIMIT: <code>#${t.binanceEntryOrderId || 'OK'}</code> @ <code>${fmtPrice(t.entryPrice)}</code>\n` +
      `   Qty: <b>${t.binanceQty || '—'}</b> | Margin (.env): <b>$${t.margin ?? '—'} USDT</b>\n` +
      `🎯 TP: <code>${fmtPrice(t.targetPrice)}</code> | 🛑 SL: <code>${fmtPrice(t.slPrice)}</code>\n` +
      (t.beTriggerPrice ? `🌊 BE ${Math.round(beRatio * 100)}%: <code>${fmtPrice(t.beTriggerPrice)}</code>\n` : '') +
      `━━━━━━━━━━━━━━━━\n` +
      `<i>🤖 Bot-New sẽ tự treo TP/SL khi khớp + kéo BE &amp; Fractal Trailing SL H1/M15</i>`,
    ], 1500, NEWS_CHAT_ID).catch(() => {});
  }

  return t;
}

// ─── Format helpers ───────────────────────────────────────────────────────────

function fmtDuration(ms) {
  const d = Math.floor(ms / 86400000);
  const h = Math.floor((ms % 86400000) / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (d > 0) return `${d} ngày ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m} phút`;
}

function fmtPrice(n) {
  if (n == null) return 'N/A';
  if (n >= 10000) return `$${Math.round(n).toLocaleString('en-US')}`;
  if (n >= 1)     return `$${n.toLocaleString('en-US', { maximumFractionDigits: 4 })}`;
  return `$${String(parseFloat(n.toFixed(6)))}`;
}

// ─── Auto market entry khi balance mới có ────────────────────────────────────

/**
 * Khi có balance mới (chốt lời / cắt lỗ / nạp thêm), tự vào MARKET cho lệnh
 * pending chưa có Binance entry. Tiêu chí: giá hiện tại gần SL nhất (risk nhỏ nhất).
 */
async function checkPendingAutoEntry(prices) {
  const pending = activeTrades.filter(t =>
    t.status === 'active' &&
    !t.entryFilled &&
    !t._placingEntry &&
    !t.binanceEntryOrderId &&
    !t.marketEntryFailed
  );
  if (!pending.length) return;

  let balance;
  try {
    balance = await binanceTrader.getUsdtBalance();
  } catch (e) {
    log.warn('Auto-entry: không lấy được balance Binance', { error: e.message });
    return;
  }
  if (balance < 10) return;

  // Tìm lệnh hợp lệ tốt nhất: GẦN VÙNG ENTRY NHẤT (<= 0.5%), CÒN >= 50% KHOẢNG CÁCH TỚI SL
  // (tuyệt đối KHÔNG bắt dao rơi bằng cách chọn coin sát SL nhất, và kiểm tra đầy đủ chốt chặn rủi ro)
  let best = null;
  let bestDistPct = Infinity;

  let isDirectionLocked = null, isSymbolInCooldown = null, checkBtcFlashStatus = null, isLevelBounceCooldown = null;
  try { isDirectionLocked = require('./directionalCircuitBreaker').isDirectionLocked; } catch {}
  try { isSymbolInCooldown = require('./cooldownManager').isSymbolInCooldown; } catch {}
  try { checkBtcFlashStatus = require('./btcFlashGuard').checkBtcFlashStatus; } catch {}
  try { isLevelBounceCooldown = require('./bounceCancel').isLevelBounceCooldown; } catch {}

  const flashStatus = checkBtcFlashStatus ? checkBtcFlashStatus() : null;

  for (const t of pending) {
    const price = prices[t.symbol];
    if (price == null || !t.entryPrice || !t.slPrice) continue;
    const isLong = t.direction === 'LONG';

    // Chốt chặn rủi ro đầy đủ trước khi bắn MARKET
    const cleanSym = String(t.symbol || '').toUpperCase().replace(/USDT$/i, '');
    const isCommodityExempt = cleanSym === 'PAXG' || cleanSym === 'XAU' || cleanSym === 'XAG';
    if (isDirectionLocked && isDirectionLocked(t.direction)?.isLocked) continue;
    const cdRes = isSymbolInCooldown ? isSymbolInCooldown(t.symbol, t.direction) : false;
    if (cdRes === true || cdRes?.inCooldown) continue;
    if (isLevelBounceCooldown && isLevelBounceCooldown(t.symbol, t.targetLevel || t.entryPrice)) continue;
    if (btcWaveHarvest.checkWhipsawEntryFreeze(t.symbol)?.blocked) continue;
    try { if (require('./btcMajorLevelGuard').getMajorLevelTradePolicy(t.symbol, t.direction)?.blockToShadow) continue; } catch (_) {}
    if (!isCommodityExempt && flashStatus?.activeFlash) {
      if (isLong && flashStatus.activeFlash === 'FLASH_DUMP') continue;
      if (!isLong && flashStatus.activeFlash === 'FLASH_PUMP') continue;
    }

    // Điều kiện 1: giá không được xấu hơn entry khuyến nghị
    if (isLong  && price > t.entryPrice) continue;
    if (!isLong && price < t.entryPrice) continue;

    // Điều kiện 2: giá phải còn nằm sát vùng entry (<= 0.50%), KHÔNG đuổi dao rơi
    const distFromEntryPct = Math.abs(price - t.entryPrice) / t.entryPrice * 100;
    if (distFromEntryPct > 0.50) continue;

    // Điều kiện 3: phải còn tối thiểu >= 50% khoảng cách tới SL (chống vào sát SL ăn stop ngay lập tức)
    const origSlDist = Math.abs(t.entryPrice - t.slPrice);
    const remSlDist  = isLong ? (price - t.slPrice) : (t.slPrice - price);
    if (origSlDist <= 0 || remSlDist < origSlDist * 0.50) continue;

    if (distFromEntryPct < bestDistPct) {
      bestDistPct = distFromEntryPct;
      best = { trade: t, price };
    }
  }
  if (!best) return;

  const { trade, price } = best;
  const dirLabel = trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
  const improveLabel = bestDistPct > 0
    ? `sát vùng entry (lệch ${bestDistPct.toFixed(2)}%)`
    : `giá đúng vùng entry`;
  log.trade(`AUTO MARKET ENTRY: chọn ${trade.symbol} ${trade.direction} — ${improveLabel} (giá ${fmtPrice(price)} / entry ${fmtPrice(trade.entryPrice)} / SL ${fmtPrice(trade.slPrice)})`);

  const result = await binanceTrader.placeMarketTrade(trade, price);
  if (result?.insufficientBalance) return;

  if (result?.agreementRequired) {
    trade.marketEntryFailed = true;
    saveTrades();
    log.warn(`AUTO MARKET ENTRY: ${trade.symbol} yêu cầu ký TradFi-Perps Agreement — dừng retry`);
    sendMessages([
      `⚠️ <b>AUTO MARKET ENTRY — Cần ký TradFi-Perps Agreement</b>\n` +
      `${dirLabel} <b>${trade.symbol}</b> yêu cầu ký hợp đồng TradFi Perpetuals\n\n` +
      `Vào Binance Futures → ${trade.symbol}USDT → ký Agreement → reset flag trên bot`,
    ], 1500, NEWS_CHAT_ID).catch(() => {});
    return;
  }

  if (result?.symbolNotSupported) {
    trade.marketEntryFailed = true;
    saveTrades();
    log.warn(`AUTO MARKET ENTRY: ${trade.symbol} không được hỗ trợ trên Binance Futures — bỏ qua`);
    sendMessages([
      `⚠️ <b>AUTO MARKET ENTRY — Symbol không hỗ trợ</b>\n` +
      `${dirLabel} <b>${trade.symbol}</b> không tồn tại trên Binance Futures\n` +
      `<i>(có thể đã bị hủy niêm yết — bot bỏ qua lệnh này)</i>`,
    ], 1500, NEWS_CHAT_ID).catch(() => {});
    return;
  }

  if (result) {
    if (result.slOrderId) trade.binanceSlOrderId = result.slOrderId;
    saveTrades();
    const slLine = trade.binanceSlOrderId
      ? `🛑 SL:  <code>#${trade.binanceSlOrderId}</code>  tại  <code>${fmtPrice(trade.slPrice)}</code>  <i>(STOP_MARKET trên Binance)</i>\n`
      : `🛡️ SL:  bot theo dõi tại  <code>${fmtPrice(trade.slPrice)}</code>  <i>(client-side)</i>\n`;
    sendMessages([
      `🚀 <b>AUTO MARKET ENTRY — ${trade.symbol} ${dirLabel} ⚡x${trade.leverage || 10}</b>\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `💹 Vào MARKET: <code>~${fmtPrice(price)}</code>  Qty: <b>${result.qty}</b>  (~${result.sizeUsdt.toFixed(1)} USDT)\n` +
      `🏳️ TP1: bot theo dõi tại  <code>${fmtPrice(trade.tp1Price)}</code>  <i>(+10% vốn → dời SL)</i>\n` +
      `🥈 TP2: bot theo dõi tại  <code>${fmtPrice(trade.tp2Price)}</code>  <i>(1:1 R:R ban đầu)</i>\n` +
      `🎯 TP:  <code>#${result.tpOrderId}</code>  tại  <code>${fmtPrice(trade.targetPrice)}</code>  <i>(đặt trên Binance)</i>\n` +
      slLine +
      `💵 Balance còn: <b>${result.balance.toFixed(2)} USDT</b>\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `<i>${bestDistPct > 0 ? `Giá tốt hơn entry ${bestDistPct.toFixed(2)}%` : `Giá đúng vùng entry`} — vào MARKET thay lệnh chờ (Dual Bracket on-exchange)</i>`,
    ], 1500, NEWS_CHAT_ID).catch(() => {});
  } else {
    // Lỗi API tạm thời (network, timeout...) → KHÔNG set marketEntryFailed, sẽ retry lần sau
    trade.marketEntryRetries = (trade.marketEntryRetries || 0) + 1;
    saveTrades();
    log.warn(`AUTO MARKET ENTRY: thất bại ${trade.symbol} lần ${trade.marketEntryRetries} (lỗi API tạm thời) — sẽ retry phút sau`);
  }
}

// ─── Đồng bộ vị thế thủ công từ Binance ──────────────────────────────────────

/**
 * Quét toàn bộ positions đang mở trên Binance Futures.
 * Nếu phát hiện vị thế không có trong bot → thêm vào theo dõi tự động.
 * Gọi khi khởi động và khi nhận WS fill của lệnh mở mới (không phải bot).
 */
async function syncManualPositions(source = 'internal') {
  if (_syncRunning) {
    log.warn(`syncManualPositions: đang chạy (source=${source}), bỏ qua lần gọi này`);
    return;
  }
  if (!binanceTrader.isEnabled()) return;
  if (source === 'cron' && isIpBanned()) return;

  _syncRunning = true;
  const _t0 = Date.now();
  if (source !== 'cron') {
    log.trade(`syncManualPositions: bắt đầu quét vị thế Binance | source=${source}`);
  }

  try {
    let positions;
    try { positions = await binanceTrader.getAllPositions(); }
    catch (e) {
      log.error('syncManualPositions: HUỶ — không lấy được positions từ Binance, bỏ qua toàn bộ sync để tránh đóng nhầm lệnh đang theo dõi', { source, error: e.message });
      return;
    }

    // Lấy toàn bộ openOrders (LIMIT TP) và openAlgoOrders (Hard STOP_MARKET SL) 1 lần để đối chiếu Auto-Heal TP/SL thật trên sàn
    const [allOpenOrders, allOpenAlgos] = await Promise.all([
      binanceTrader.getOpenOrders().catch(() => null),
      binanceTrader.getOpenAlgoOrders().catch(() => null),
    ]);

    for (const pos of positions) {
      const symbol    = pos.symbol.replace(/USDT$/, '');
      const posAmt    = parseFloat(pos.positionAmt);
      const direction = posAmt > 0 ? 'LONG' : 'SHORT';
      const isLongPos = direction === 'LONG';
      const closingSidePos = isLongPos ? 'SELL' : 'BUY';
      const posMarkPrice = parseFloat(pos.markPrice) || _lastMarkPrices[symbol] || null;
      const symPair = `${symbol}USDT`;

      // 🛡️ Đồng bộ vị thế như bot-h4:
      // Nếu trade đã có trong activeTrades với trạng thái pending (!entryFilled)
      // mà trên sàn đã xuất hiện vị thế posAmt != 0 -> xác nhận lệnh LIMIT đã khớp!
      const existingPending = activeTrades.find(t =>
        t.symbol === symbol &&
        t.direction === direction &&
        t.status === 'active' &&
        !t.entryFilled
      );
      if (existingPending) {
        log.system(`[TradeMonitor] ✓ Đồng bộ vị thế sàn: Lệnh LIMIT ${symbol} ${direction} đã khớp (posAmt=${posAmt}, entry=${pos.entryPrice})`);
        existingPending.entryFilled = true;
        if (!existingPending.filledAt) existingPending.filledAt = Date.now();
        existingPending.binanceQty = Math.abs(posAmt);
        if (parseFloat(pos.entryPrice) > 0) existingPending.entryPrice = parseFloat(pos.entryPrice);
        saveTrades();
        ensureMarkPriceWS(symbol);

        // Đặt TP & SL On-Exchange nếu chưa có (Dual Bracket)
        if (!existingPending.binanceTpOrderId && existingPending.targetPrice) {
          await binanceTrader.placeTPAfterEntry(existingPending).catch(e => log.warn(`[Sync] Đặt TP ${symbol} thất bại: ${e.message}`));
        }
        if (!existingPending.binanceSlOrderId && existingPending.slPrice) {
          await binanceTrader.placeSLAfterFill(existingPending).catch(e => log.warn(`[Sync] Đặt SL ${symbol} thất bại: ${e.message}`));
        }
        saveTrades();
        continue;
      }

      // ─── ON-EXCHANGE TP/SL AUDIT & AUTO-HEAL (ĐỒNG BỘ CƠ CHẾ BOT-H4) ────────
      // Đối chiếu trực tiếp vị thế đang mở với openOrders & openAlgoOrders thật trên Binance.
      // Nếu phát hiện thiếu TP hoặc mất Hard SL (vd lỗi Order would immediately trigger / ReduceOnly / 429) -> Tự động đặt bù ngay!
      const trackedActive = activeTrades.find(t =>
        t.symbol === symbol &&
        t.direction === direction &&
        t.status === 'active' &&
        t.entryFilled
      );
      if (trackedActive) {
        if (trackedActive._placingBracket) continue; // Đang đặt Dual Bracket từ WS fill -> tránh đặt trùng
        let healed = false;
        trackedActive.binanceQty = Math.abs(posAmt);
        try { require('./shadowTracker').removeShadowBySymbolDirection(symbol, direction); } catch (_) {}

        // 1. Audit TP LIMIT trên sàn
        if (Array.isArray(allOpenOrders)) {
          const realTp = allOpenOrders.find(o =>
            o.symbol === symPair &&
            o.side === closingSidePos &&
            o.type === 'LIMIT'
          );
          if (realTp) {
            if (String(trackedActive.binanceTpOrderId || '') !== String(realTp.orderId)) {
              trackedActive.binanceTpOrderId = String(realTp.orderId);
              healed = true;
            }
          } else if (trackedActive.targetPrice && trackedActive.targetPrice > 0) {
            // Trên sàn KHÔNG có lệnh TP LIMIT → xóa ID ảo cũ và tự động đặt bù nếu giá chưa vượt TP
            const tpValidSide = !posMarkPrice || (isLongPos
              ? trackedActive.targetPrice > posMarkPrice * 1.0005
              : trackedActive.targetPrice < posMarkPrice * 0.9995);
            if (tpValidSide) {
              log.warn(`[AutoHeal TP/SL] 🎯 Vị thế ${symbol} ${direction} đang mở trên sàn nhưng THIẾU TP LIMIT → Tự động đặt bù @ $${trackedActive.targetPrice}`);
              trackedActive.binanceTpOrderId = null;
              const newTpId = await binanceTrader.placeTPAfterEntry(trackedActive).catch(e => {
                log.error(`[AutoHeal TP/SL] Đặt bù TP ${symbol} thất bại`, { error: e.message });
                return null;
              });
              if (newTpId) {
                log.trade(`[AutoHeal TP/SL] ✓ Đã đặt bù TP LIMIT ${symbol} thành công: #${newTpId} @ $${trackedActive.targetPrice}`);
                healed = true;
              }
            }
          }
        }

        // 2. Audit Hard STOP_MARKET SL trên sàn (kiểm tra cả AlgoOrders và OpenOrders)
        if (Array.isArray(allOpenAlgos) && Array.isArray(allOpenOrders)) {
          const realSlAlgo = allOpenAlgos.find(a =>
            a.symbol === symPair &&
            a.side === closingSidePos &&
            ['STOP_MARKET', 'STOP'].includes(a.type || a.orderType)
          );
          const realSlStd = allOpenOrders.find(o =>
            o.symbol === symPair &&
            o.side === closingSidePos &&
            ['STOP_MARKET', 'STOP'].includes(o.type)
          );
          const realSl = realSlAlgo || realSlStd;
          if (realSl) {
            const realSlId = String(realSl.algoId || realSl.orderId);
            if (String(trackedActive.binanceSlOrderId || '') !== realSlId) {
              trackedActive.binanceSlOrderId = realSlId;
              healed = true;
            }
          } else if (trackedActive.slPrice && trackedActive.slPrice > 0) {
            // Trên sàn KHÔNG có Hard SL → tính mốc SL an toàn tránh "Order would immediately trigger" và đặt bù ngay!
            trackedActive.binanceSlOrderId = null;
            let healSlPrice = trackedActive.slPrice;
            if (posMarkPrice && posMarkPrice > 0) {
              if (isLongPos && healSlPrice >= posMarkPrice * 0.998) {
                // Nếu SL cũ đang >= giá hiện tại: ưu tiên về BE an toàn nếu đang có lãi, ngược lại đặt bảo vệ -3%
                const entryP = trackedActive.entryPrice || parseFloat(pos.entryPrice) || posMarkPrice;
                healSlPrice = (entryP < posMarkPrice * 0.996)
                  ? parseFloat((entryP * 1.001).toFixed(entryP >= 1 ? 2 : 6))
                  : parseFloat((posMarkPrice * 0.97).toFixed(posMarkPrice >= 1 ? 2 : 6));
                log.warn(`[AutoHeal TP/SL] SL cũ ${symbol} LONG ($${trackedActive.slPrice}) >= giá hiện tại ($${posMarkPrice}) → điều chỉnh SL bù an toàn về $${healSlPrice}`);
                trackedActive.slPrice = healSlPrice;
              } else if (!isLongPos && healSlPrice <= posMarkPrice * 1.002) {
                const entryP = trackedActive.entryPrice || parseFloat(pos.entryPrice) || posMarkPrice;
                healSlPrice = (entryP > posMarkPrice * 1.004)
                  ? parseFloat((entryP * 0.999).toFixed(entryP >= 1 ? 2 : 6))
                  : parseFloat((posMarkPrice * 1.03).toFixed(posMarkPrice >= 1 ? 2 : 6));
                log.warn(`[AutoHeal TP/SL] SL cũ ${symbol} SHORT ($${trackedActive.slPrice}) <= giá hiện tại ($${posMarkPrice}) → điều chỉnh SL bù an toàn về $${healSlPrice}`);
                trackedActive.slPrice = healSlPrice;
              }
            }

            log.warn(`[AutoHeal TP/SL] 🛡️ Vị thế ${symbol} ${direction} đang mở trên sàn nhưng THIẾU Hard SL → Tự động đặt bù STOP_MARKET @ $${healSlPrice}`);
            const newSlId = await binanceTrader.placeSLAfterFill(trackedActive).catch(e => {
              log.error(`[AutoHeal TP/SL] Đặt bù Hard SL ${symbol} thất bại`, { error: e.message });
              return null;
            });
            if (newSlId) {
              log.trade(`[AutoHeal TP/SL] ✓ Đã đặt bù Hard STOP_MARKET SL ${symbol} thành công: #${newSlId} @ $${healSlPrice}`);
              healed = true;
            }
          }
        }

        if (healed) saveTrades();
        continue;
      }

      // Đã theo dõi vị thế này rồi (reversed / vừa đóng < 30p) → bỏ qua
      const tracked = activeTrades.some(t => {
        if (t.symbol !== symbol || t.direction !== direction) return false;
        if (t.status === 'active') return true;
        if (t.status === 'reversed') return true;
        if (t.closedAt && Date.now() - new Date(t.closedAt).getTime() < 30 * 60_000) return true;
        return false;
      });
      if (tracked) continue;

      const entryPrice = parseFloat(pos.entryPrice);

      // Kiểm tra thêm sau restart: reversed position chưa đóng thủ công.
      // reversed trade không được load vào activeTrades sau restart (loadTrades chỉ load status='active'),
      // nên cần đọc trade_history.json. exitReason='reversed' tự đổi sang 'manual_close' khi user đóng
      // → không cần match theo entry price, chỉ cần symbol+direction là đủ.
      try {
        if (fs.existsSync(HISTORY_FILE)) {
          const histRaw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
          const isReversedPending = histRaw.some(h =>
            h.exitReason === 'reversed' &&
            h.symbol    === symbol &&
            h.direction === direction
          );
          if (isReversedPending) {
            log.trade(`syncManualPositions: SKIP ${symbol} ${direction} — reversed position đang chờ đóng thủ công (entry≈${fmtPrice(entryPrice)})`);
            continue;
          }
        }
      } catch (e) {
        log.warn(`syncManualPositions: không đọc được history để check reversed pending`, { error: e.message });
      }
      const qty        = Math.abs(posAmt);
      const leverage   = parseInt(pos.leverage) || 10;
      const liqPrice   = parseFloat(pos.liquidationPrice) || null;

      // Tìm TP / SL order đang treo cho symbol này (tái sử dụng allOpenOrders + allOpenAlgos tránh gọi thừa & tránh đặt trùng Hard SL)
      let _openOrdersFailed = false;
      const symPairNew = `${symbol}USDT`;
      const openOrders = Array.isArray(allOpenOrders)
        ? allOpenOrders.filter(o => o.symbol === symPairNew)
        : await binanceTrader.getOpenOrders(symbol).catch(() => {
            _openOrdersFailed = true;
            return [];
          });
      const openAlgosSym = Array.isArray(allOpenAlgos)
        ? allOpenAlgos.filter(a => a.symbol === symPairNew)
        : [];
      const closingSide = direction === 'LONG' ? 'SELL' : 'BUY';
      let tpOrder = null, slOrder = null;
      for (const o of openOrders) {
        if (o.side !== closingSide) continue;
        const ot = o.type;
        if (!tpOrder && ot === 'LIMIT')                          tpOrder = o;
        if (!slOrder && (ot === 'STOP_MARKET' || ot === 'STOP')) slOrder = o;
      }
      if (!slOrder) {
        const algoSl = openAlgosSym.find(a =>
          a.side === closingSide && ((a.type || a.orderType) === 'STOP_MARKET' || (a.type || a.orderType) === 'STOP')
        );
        if (algoSl) {
          slOrder = {
            orderId: String(algoSl.algoId ?? algoSl.orderId),
            stopPrice: algoSl.triggerPrice || algoSl.stopPrice,
            price: algoSl.triggerPrice || algoSl.stopPrice,
          };
        }
      }

      const tpPrice = tpOrder ? parseFloat(tpOrder.price)                       : null;
      const slPrice = slOrder ? parseFloat(slOrder.stopPrice || slOrder.price)
                   : calcLiqPrice(entryPrice, direction, leverage);
      // true khi không có SL order thật — dùng calcLiqPrice fallback (isolated margin) → cho phép origin override
      const _slFromLiqFallback = !slOrder;

      // Tìm lại TP/SL từ trade gốc (nếu bị expire do WS miss)
      // Ưu tiên: trades.json (24h) → trade_history.json (bot-placed, binanceEntryOrderId != null)
      let recoveredTp = tpPrice, recoveredSl = slPrice, recoveredTp1 = null, recoveredTp2 = null;
      let recoveredTargetPct = null, recoveredSlPct = null, recoveredReason = null;
      let wasExpiredBot = false;
      try {
        let origin = null;
        if (fs.existsSync(TRADES_FILE)) {
          const rawAll = JSON.parse(fs.readFileSync(TRADES_FILE, 'utf8'));
          const cutoff = Date.now() - 24 * 3_600_000;
          origin = rawAll.find(t =>
            t.symbol === symbol && t.direction === direction &&
            t.status !== 'active' &&
            t.closedAt && new Date(t.closedAt).getTime() > cutoff &&
            t.targetPrice && t.slPrice
          );
        }
        // Fallback: tìm trong trade_history.json — chỉ dùng trade bot đặt (binanceEntryOrderId != null)
        // để tránh pick lại record re-detected có SL từ liqPrice fallback
        if (!origin && fs.existsSync(HISTORY_FILE)) {
          const rawHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
          origin = rawHistory.findLast(t =>
            t.symbol === symbol && t.direction === direction &&
            t.binanceEntryOrderId &&
            t.targetPrice && t.slPrice
          );
        }
        if (origin) {
          wasExpiredBot = true;
          const _isLong = direction === 'LONG';
          const _originSlValid = origin.slPrice != null && (_isLong ? origin.slPrice < entryPrice : origin.slPrice > entryPrice);
          if (!recoveredTp  && origin.targetPrice)                      recoveredTp = origin.targetPrice;
          if ((!recoveredSl || _slFromLiqFallback) && origin.slPrice) {
            if (_originSlValid) {
              recoveredSl    = origin.slPrice;
              if (origin.slPct) recoveredSlPct = origin.slPct;
            } else {
              log.warn(`syncManualPositions: bỏ qua SL từ trade gốc ${symbol} — SL=${fmtPrice(origin.slPrice)} không hợp lệ cho entry mới ${fmtPrice(entryPrice)} (${direction}), giữ liqPrice fallback`);
            }
          }
          if (!recoveredTp1 && origin.tp1Price)   recoveredTp1 = origin.tp1Price;
          if (!recoveredTp2 && origin.tp2Price)   recoveredTp2 = origin.tp2Price;
          if (origin.targetPct) recoveredTargetPct = origin.targetPct;
          if (origin.reason)    recoveredReason    = origin.reason;
          log.trade(`syncManualPositions: phục hồi TP/SL từ trade gốc ${symbol} (${origin.status}) — TP=${fmtPrice(recoveredTp)} SL=${fmtPrice(recoveredSl)}`);
        } else if (_openOrdersFailed) {
          log.warn(`syncManualPositions: ${symbol} getOpenOrders lỗi và không tìm được origin — SL từ liqPrice fallback`);
        }
      } catch (e) {
        log.warn(`syncManualPositions: không đọc được file để phục hồi TP/SL`, { error: e.message });
      }

      const trade = {
        id:                   `manual_${symbol}_${Date.now()}`,
        symbol,
        direction,
        entryPrice,
        targetPrice:          recoveredTp,
        targetPct:            recoveredTargetPct,
        slPrice:              recoveredSl,
        slPct:                recoveredSlPct,
        tp1Price:             recoveredTp1,
        tp2Price:             recoveredTp2,
        reason:               recoveredReason,
        status:               'active',
        entryFilled:          true,
        manualEntry:          true,
        binanceEntryOrderId:  null,
        binanceTpOrderId:     tpOrder  ? tpOrder.orderId  : null,
        binanceSlOrderId:     slOrder  ? slOrder.orderId  : null,
        binanceQty:           qty,
        leverage,
        recommendedAt:        new Date(),
      };

      activeTrades.push(trade);
      saveTrades();
      try { require('./shadowTracker').removeShadowBySymbolDirection(symbol, direction); } catch (_) {}
      ensureMarkPriceWS(symbol);

      log.trade(`syncManualPositions: phát hiện vị thế ${wasExpiredBot ? '(bot gốc đã expire)' : 'thủ công'} ${symbol} ${direction} @ ${fmtPrice(entryPrice)}`);

      // Auto-place TP LIMIT trên Binance nếu biết targetPrice và chưa có order
      if (!tpOrder && recoveredTp) {
        setImmediate(async () => {
          const tpId = await binanceTrader.placeTPAfterEntry(trade).catch(e => {
            log.error(`syncManualPositions: đặt TP thất bại ${symbol}`, { error: e.message });
            return null;
          });
          if (tpId) saveTrades();
          const dirLabel2 = direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
          sendMessages([
            tpId
              ? `🎯 <b>TP ĐÃ ĐẶT LẠI — ${symbol} ${dirLabel2}</b>\n` +
                `TP LIMIT:  <code>#${tpId}</code>  tại  <code>${fmtPrice(recoveredTp)}</code>\n` +
                `<i>Phục hồi từ trade gốc bị expire do WS miss</i>`
              : `⚠️ <b>TP thất bại — ${symbol} ${dirLabel2}</b>\nKiểm tra và đặt TP thủ công trên Binance!`,
          ], 1500, NEWS_CHAT_ID).catch(() => {});
        });
      }

      // Auto-place Hard STOP_MARKET SL trên Binance nếu biết slPrice và chưa có order
      if (!slOrder && recoveredSl) {
        setImmediate(async () => {
          const slId = await binanceTrader.placeSLAfterFill(trade).catch(e => {
            log.error(`syncManualPositions: đặt Hard STOP_MARKET SL thất bại ${symbol}`, { error: e.message });
            return null;
          });
          if (slId) saveTrades();
        });
      }

      const dirLabel = direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
      const tpLine   = recoveredTp  ? `🎯 TP:   <code>${fmtPrice(recoveredTp)}</code>${tpOrder ? `  (order #${tpOrder.orderId})` : wasExpiredBot ? '  <i>(phục hồi từ AI gốc — sẽ đặt tự động)</i>' : ''}\n` : '';
      const slLine   = recoveredSl  ? `🛑 SL:   <code>${fmtPrice(recoveredSl)}</code>${slOrder ? `  (order #${slOrder.orderId})` : '  (client-side)'}\n` : '';
      sendMessages([
        `📡 <b>PHÁT HIỆN VỊ THẾ — ${symbol} ${dirLabel} ⚡x${leverage}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Entry:  <code>${fmtPrice(entryPrice)}</code>   Qty: <b>${qty}</b>\n` +
        tpLine + slLine +
        (liqPrice ? `⚠️ Giá TL:  <code>${fmtPrice(liqPrice)}</code>\n` : '') +
        `<i>Bot bắt đầu theo dõi vị thế này</i>`,
      ], 1500, NEWS_CHAT_ID).catch(() => {});
    }

    // ─── Reverse check: phát hiện vị thế đã đóng mà WS event bị miss ──────────
    if (binanceTrader.isEnabled()) {
      const openPosSet = new Set(
        positions
          .filter(p => Math.abs(parseFloat(p.positionAmt)) > 0)
          .map(p => `${p.symbol.replace(/USDT$/, '')}_${parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT'}`)
      );

      // ─── 0. Đồng bộ LỆNH LIMIT PENDING (chưa fill) với Binance openOrders (tái sử dụng allOpenOrders, tiết kiệm 40 weight) ───
      try {
        const openOrders = Array.isArray(allOpenOrders)
          ? allOpenOrders
          : await binanceTrader.getOpenOrders().catch(() => null);
        if (Array.isArray(openOrders)) {
          const openOrderIds = new Set(openOrders.map(o => String(o.orderId)));
          const openPosSymbols = new Set(
            positions
              .filter(p => Math.abs(parseFloat(p.positionAmt)) > 0)
              .map(p => p.symbol.replace(/USDT$/, ''))
          );

          for (const trade of [...activeTrades]) {
            if (trade.status !== 'active' || trade.entryFilled) continue;

            if (trade.binanceEntryOrderId) {
              const orderIdStr = String(trade.binanceEntryOrderId);
              const isOrderOpen = openOrderIds.has(orderIdStr);
              const hasPosition = openPosSymbols.has(trade.symbol);

              if (!isOrderOpen && !hasPosition) {
                log.warn(`syncManualPositions: Lệnh limit pending #${orderIdStr} (${trade.symbol}) không còn trên Binance & không có vị thế → Đã bị hủy hoặc không tồn tại → Gỡ khỏi activeTrades`);
                trade.status = 'canceled';
                trade.closedAt = new Date();
                trade.cancelReason = 'binance_order_not_found';

                if (trade.binanceTpOrderId) binanceTrader.cancelOrderById(trade.symbol, trade.binanceTpOrderId).catch(() => {});
                if (trade.binanceSlOrderId) binanceTrader.cancelAlgoOrderById(trade.symbol, trade.binanceSlOrderId).catch(() => {});

                saveTrades();
                _wsBroadcast('trades', activeTrades.filter(t => t.status === 'active'));
              }
            }
          }
        }
      } catch (err) {
        log.warn('syncManualPositions: lỗi đồng bộ open orders pending', { error: err.message });
      }

      // ─── Safety brake ──────────────────────────────────────────────────────
      // Chặn mass-close khi Binance trả về ít positions bất thường so với bot đang theo dõi.
      // Scenario A: positions.length === 0 nhưng bot đang theo dõi ≥2 lệnh filled (tránh khóa cứng khi 1 lệnh đơn đóng bình thường)
      // Scenario B: ≥3 lệnh đang theo dõi, >60% sẽ bị đóng cùng lúc
      // Cả hai có thể là dấu hiệu API glitch. Dùng /forcesync hoặc nút Đồng bộ UI để override thủ công.
      const _eligibleTrades = activeTrades.filter(t => t.status === 'active' && t.entryFilled);
      const _wouldClose     = _eligibleTrades.filter(t => !openPosSet.has(`${t.symbol}_${t.direction}`));
      const _massCloseA     = _eligibleTrades.length >= 2 && positions.length === 0;
      const _massCloseB     = _eligibleTrades.length >= 3 && _wouldClose.length >= Math.ceil(_eligibleTrades.length * 0.6);

      const isManualSync = source === 'api' || source === 'forcesync' || source === 'manual';
      if ((_massCloseA || _massCloseB) && !_forceSyncBrake && !isManualSync) {
        const nowWarn = Date.now();
        const shouldAlert = !(_massCloseWarningAt && (nowWarn - _massCloseWarningAt) < 5 * 60_000);
        if (shouldAlert) _massCloseWarningAt = nowWarn;
        const _reason = _massCloseA
          ? `Binance trả về 0 positions nhưng bot đang theo dõi ${_eligibleTrades.length} lệnh filled`
          : `${_wouldClose.length}/${_eligibleTrades.length} lệnh (${Math.round(_wouldClose.length / _eligibleTrades.length * 100)}%) sẽ bị đóng cùng lúc`;
        log.error(`syncManualPositions: SAFETY BRAKE — ${_reason} | binancePositions=${positions.length} source=${source} — dùng /forcesync để override`);
        if (shouldAlert) {
          sendMessages([
            `🚨 <b>SAFETY BRAKE — Sync bị huỷ</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `<b>${_reason}</b>\n\n` +
            `Có thể do Binance API glitch hoặc mất kết nối tạm thời.\n` +
            `Bot <b>không đóng lệnh nào</b> và sẽ thử lại lần sau.\n\n` +
            `Dùng <code>/forcesync</code> để xác nhận đồng bộ thủ công nếu chắc chắn muốn tiếp tục.`,
          ], 0, NEWS_CHAT_ID).catch(() => {});
        }
        return;
      }
      _forceSyncBrake = false; // consume override flag sau khi bypass thành công
      // ─── End safety brake ──────────────────────────────────────────────────

      for (const trade of [...activeTrades]) {
        if (trade.status !== 'active' || !trade.entryFilled) continue;
        if (openPosSet.has(`${trade.symbol}_${trade.direction}`)) continue;

        log.warn(`syncManualPositions: ${trade.symbol} ${trade.direction} không còn position trên Binance → kiểm tra kết quả (source=${source})`);

        // Bước 1: thử xác định TP qua order status
        let hit = null;
        let closePrice = null;
        if (trade.binanceTpOrderId) {
          const tpOrder = await binanceTrader.getOrderStatus(trade.symbol, trade.binanceTpOrderId).catch(() => null);
          if (tpOrder && tpOrder.status === 'FILLED') {
            hit = 'TP';
            closePrice = parseFloat(tpOrder.avgPrice) > 0 ? parseFloat(tpOrder.avgPrice) : trade.targetPrice;
          }
        }

        // Bước 2: fallback — so sánh mark price với vùng TP/SL (buffer ±0.5%)
        if (!hit) {
          const markPrice = _lastMarkPrices[trade.symbol] || null;
          const isLongT   = trade.direction === 'LONG';
          if (markPrice && trade.targetPrice && trade.slPrice) {
            if (isLongT ? markPrice >= trade.targetPrice * 0.995 : markPrice <= trade.targetPrice * 1.005) {
              hit = 'TP'; closePrice = trade.targetPrice;
            } else if (isLongT ? markPrice <= trade.slPrice * 1.005 : markPrice >= trade.slPrice * 0.995) {
              hit = 'SL'; closePrice = trade.slPrice;
            }
          }
        }

        // Bước 2b: Nếu markPrice đã giật ngược sau khi quét râu TP/SL (vd Fractal Trailing SL khớp rồi giá bật lại),
        // truy vấn giá khớp đóng thực tế từ Binance userTrades TRƯỚC khi kết luận manual_close!
        let closeDataPreFetched = null;
        if (!hit) {
          const sinceMsPre = trade.recommendedAt instanceof Date
            ? trade.recommendedAt.getTime()
            : new Date(trade.recommendedAt || Date.now()).getTime();
          closeDataPreFetched = await binanceTrader.getRecentClosingTrades(
            trade.symbol, trade.direction, sinceMsPre, trade.binanceQty
          ).catch(e => {
            log.warn(`syncManualPositions: getRecentClosingTrades thất bại ${trade.symbol}`, { error: e.message });
            return null;
          });
          if (closeDataPreFetched && closeDataPreFetched.avgPrice > 0) {
            const matchedHit = classifySyncCloseByFillPrice(trade, closeDataPreFetched.avgPrice);
            if (matchedHit) {
              hit = matchedHit;
              closePrice = closeDataPreFetched.avgPrice;
            }
          }
        }

        // Guard: WS có thể đã đóng lệnh trong lúc await getOrderStatus / getRecentClosingTrades
        if (trade.status !== 'active') continue;

        const dirLabel = trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
        const lev      = trade.leverage ? ` ⚡x${trade.leverage}` : '';

        if (hit === 'TP' || hit === 'SL') {
          trade.status   = hit === 'TP' ? 'tp_hit' : 'sl_hit';
          trade.closedAt = new Date();
          saveTrades();
          // Dọn sạch lệnh đối ứng còn sót trên Binance (TP LIMIT nếu SL khớp, SL Algo nếu TP khớp)
          if (binanceTrader.isEnabled()) {
            await bracketManager.autoCleanOppositeOrder({ client: binanceTrader, sym: trade.symbol, filledType: hit, meta: trade }).catch(() => {});
          }
          const { rawPct, netPct, feeImpactPct } = calcPnl(trade.entryPrice, closePrice, trade.direction, trade.leverage);
          const isProtectedExit = hit === 'SL' && (trade.slMovedToBreakeven || trade.fractalTrailingActive) && rawPct >= -0.35;
          const syncResult = isProtectedExit
            ? (rawPct > 0.15 ? 'win' : 'breakeven')
            : (rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven');
          recordTradeResult({ trade, exitReason: hit === 'TP' ? 'tp' : 'sl', result: syncResult, closePrice, pnlPct: rawPct });
          const netSign = netPct >= 0 ? '+' : '';
          log.trade(`syncManualPositions: ${hit} ${trade.symbol} ${trade.direction} closePrice=${fmtPrice(closePrice)} rawPct=${rawPct.toFixed(2)}%`);
          sendMessages([
            isProtectedExit
              ? `🌊 <b>${rawPct > 0.15 ? 'CHỐT LÃI TRAILING SL' : 'HÒA VỐN BREAKEVEN'} — ${trade.symbol} ${dirLabel}${lev}</b>\n` +
                `━━━━━━━━━━━━━━━━\n` +
                `💰 Entry:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
                `🔒 Đóng SL:  <code>${fmtPrice(closePrice)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
                (trade.leverage ? `⚡ x${trade.leverage} → vốn: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n` : '') +
                `━━━━━━━━━━━━━━━━\n` +
                `<i>⚠️ Phát hiện qua sync định kỳ — WS event bị miss</i>`
              : `${hit === 'TP' ? '🎯' : '🛑'} <b>${hit === 'TP' ? 'CHỐT LỜI' : 'CẮT LỖ'} — ${trade.symbol} ${dirLabel}${lev}</b>\n` +
                `━━━━━━━━━━━━━━━━\n` +
                `💰 Entry:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
                `${hit === 'TP' ? '🎯' : '🛑'} Đóng:   <code>${fmtPrice(closePrice)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
                (trade.leverage ? `⚡ x${trade.leverage} → vốn: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n` : '') +
                `━━━━━━━━━━━━━━━━\n` +
                `<i>⚠️ Phát hiện qua sync định kỳ — WS event bị miss</i>`,
          ]).catch(() => {});
        } else {
          // Bước 3: Manual close thật sự (giá đóng nằm ngoài vùng TP/SL hoặc không có closeData)
          trade.status   = 'manual_close';
          trade.closedAt = new Date();
          saveTrades();
          if (binanceTrader.isEnabled()) {
            await bracketManager.autoCleanOppositeOrder({ client: binanceTrader, sym: trade.symbol, filledType: 'MANUAL', meta: trade }).catch(() => {});
          }
          log.warn(`syncManualPositions: manual_close ${trade.symbol} ${trade.direction} — giá đóng không khớp TP/SL`);

          const closeData = closeDataPreFetched;

          let manualClosePrice = null, manualRawPct = null, manualResult = null;
          if (closeData) {
            manualClosePrice = closeData.avgPrice;
            const { rawPct, netPct, feeImpactPct } = calcPnl(trade.entryPrice, closeData.avgPrice, trade.direction, trade.leverage);
            manualRawPct = rawPct;
            manualResult = rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven';
            const netSign = netPct >= 0 ? '+' : '';
            log.trade(`syncManualPositions: manual_close ${trade.symbol} ${trade.direction} closePrice=${fmtPrice(manualClosePrice)} rawPct=${rawPct.toFixed(2)}% result=${manualResult}`);
            sendMessages([
              `✋ <b>ĐÓNG THỦ CÔNG — ${trade.symbol} ${dirLabel}${lev}</b>\n` +
              `━━━━━━━━━━━━━━━━\n` +
              `💰 Entry:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
              `✋ Đóng:   <code>${fmtPrice(manualClosePrice)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
              (trade.leverage ? `⚡ x${trade.leverage} → vốn: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n` : '') +
              `━━━━━━━━━━━━━━━━\n` +
              `<i>Đóng thủ công (không qua TP/SL bot) — đã ghi nhận vào lịch sử</i>`,
            ]).catch(() => {});
          } else {
            log.warn(`syncManualPositions: ${trade.symbol} manual_close — không lấy được close price, ghi history không PnL`);
            sendMessages([
              `✋ <b>ĐÓNG THỦ CÔNG — ${trade.symbol} ${dirLabel}${lev}</b>\n` +
              `━━━━━━━━━━━━━━━━\n` +
              `Position không còn trên Binance — đã đóng thủ công.\n` +
              `⚠️ Không xác định được giá đóng — ghi history nhưng chưa tính vào thống kê.\n` +
              `<i>Kiểm tra Binance app để xác nhận PnL.</i>`,
            ], 1500, NEWS_CHAT_ID).catch(() => {});
          }

          recordTradeResult({
            trade,
            exitReason: 'manual_close',
            result: manualResult,
            closePrice: manualClosePrice,
            pnlPct: manualRawPct,
          });
        }
      }

      // ─── Detect reversed positions user đã đóng thủ công trên Binance ────────────
      // Bot mark reversed → không theo dõi tiếp (status='reversed' bị skip ở reverse-check).
      // Khi user đóng → position biến khỏi openPosSet → cập nhật history với giá thực tế.
      // exitReason đổi 'reversed' → 'manual_close' để không bị re-process lần sau.
      try {
        const histRaw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
        const pendingReversals = histRaw.filter(h =>
          h.exitReason === 'reversed' &&
          !openPosSet.has(`${h.symbol}_${h.direction}`)
        );
        for (const revEntry of pendingReversals) {
          log.trade(`syncManualPositions: reversed ${revEntry.symbol} ${revEntry.direction} không còn trên Binance → query close price`);
          const sinceMs = new Date(revEntry.closedAt).getTime();
          const closeData = await binanceTrader.getRecentClosingTrades(
            revEntry.symbol, revEntry.direction, sinceMs, null
          ).catch(e => {
            log.warn(`syncManualPositions: getRecentClosingTrades thất bại cho reversed ${revEntry.symbol}`, { error: e.message });
            return null;
          });
          if (!closeData) {
            log.warn(`syncManualPositions: reversed ${revEntry.symbol} ${revEntry.direction} — không lấy được close price, giữ nguyên ước tính`);
            continue;
          }
          const { rawPct, netPct, feeImpactPct } = calcPnl(revEntry.entryPrice, closeData.avgPrice, revEntry.direction, revEntry.leverage ?? null);
          const actualResult = rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven';
          const updated = updateReversedResult({
            symbol:           revEntry.symbol,
            direction:        revEntry.direction,
            entryPrice:       revEntry.entryPrice,
            actualClosePrice: closeData.avgPrice,
            actualPnlPct:     rawPct,
            actualResult,
            actualClosedAt:   closeData.time ? new Date(closeData.time).toISOString() : new Date().toISOString(),
          });
          if (!updated) continue;

          // Nếu lúc đảo chiều có lưu pendingReversalEntry → thêm vào activeTrades (pending).
          // checkPendingAutoEntry sẽ tự vào lệnh khi giá về vùng entry và balance có.
          const activeRevTrade = activeTrades.find(a =>
            a.symbol === revEntry.symbol && a.direction === revEntry.direction
          );
          const pendingRec = activeRevTrade?.pendingReversalEntry;
          if (pendingRec) {
            const alreadyActive = activeTrades.find(a =>
              a.symbol === pendingRec.symbol && a.direction === pendingRec.direction && a.status === 'active'
            );
            if (!alreadyActive) {
              const lev2       = pendingRec.leverage || 10;
              const isLongRev  = pendingRec.direction === 'LONG';
              const tp1RawPct2 = calcTp2RawPct(lev2);
              const prec2      = pendingRec.entryPrice >= 1 ? 2 : 6;
              const tp1P       = parseFloat((isLongRev
                ? pendingRec.entryPrice * (1 + tp1RawPct2 / 100)
                : pendingRec.entryPrice * (1 - tp1RawPct2 / 100)).toFixed(prec2));
              const riskDist2  = Math.abs(pendingRec.entryPrice - pendingRec.slPrice);
              const tp2P       = parseFloat((isLongRev
                ? pendingRec.entryPrice + riskDist2
                : pendingRec.entryPrice - riskDist2).toFixed(prec2));
              const newPendingTrade = {
                id:                  `${pendingRec.symbol}_${pendingRec.direction}_${Date.now()}`,
                symbol:              pendingRec.symbol,
                direction:           pendingRec.direction,
                entryPrice:          pendingRec.entryPrice,
                targetPrice:         pendingRec.targetPrice,
                targetPct:           pendingRec.targetPct,
                slPrice:             pendingRec.slPrice,
                slPct:               pendingRec.slPct,
                tp1Price:            tp1P,
                tp1Pct:              parseFloat(tp1RawPct2.toFixed(2)),
                tp2Price:            tp2P,
                tp2Pct:              parseFloat((riskDist2 / pendingRec.entryPrice * 100).toFixed(2)),
                leverage:            lev2,
                score:               pendingRec.score,
                reason:              pendingRec.reason,
                status:              'active',
                entryFilled:         false,
                manualEntry:         false,
                binanceEntryOrderId: null,
                binanceTpOrderId:    null,
                binanceQty:          null,
                recommendedAt:       pendingRec.savedAt,
              };
              activeTrades.push(newPendingTrade);
              delete activeRevTrade.pendingReversalEntry;
              saveTrades();
              log.trade(`ADD REVERSAL PENDING ${newPendingTrade.symbol} ${newPendingTrade.direction}: entry=${fmtPrice(newPendingTrade.entryPrice)} tp=${fmtPrice(newPendingTrade.targetPrice)} sl=${fmtPrice(newPendingTrade.slPrice)} — chờ checkPendingAutoEntry`);
              const dirLabelPend = newPendingTrade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
              const levPend      = newPendingTrade.leverage ? ` ⚡x${newPendingTrade.leverage}` : '';
              sendMessages([
                `⏳ <b>ĐẢO CHIỀU — CHỜ VÀO LỆNH — ${newPendingTrade.symbol} ${dirLabelPend}${levPend}</b>\n` +
                `━━━━━━━━━━━━━━━━\n` +
                `💰 Entry:  <code>${fmtPrice(newPendingTrade.entryPrice)}</code>\n` +
                `🏳️ TP1:    <code>${fmtPrice(tp1P)}</code>  (+${newPendingTrade.tp1Pct}% giá)\n` +
                `🎯 TP:     <code>${fmtPrice(newPendingTrade.targetPrice)}</code>  (+${newPendingTrade.targetPct}%)\n` +
                `🛑 SL:     <code>${fmtPrice(newPendingTrade.slPrice)}</code>  (-${newPendingTrade.slPct}%)\n` +
                `━━━━━━━━━━━━━━━━\n` +
                `<i>Bot tự vào lệnh khi giá về vùng entry (tìm điểm tốt nhất)</i>`,
              ], 1500, NEWS_CHAT_ID).catch(() => {});
            } else {
              log.trade(`SKIP ADD REVERSAL PENDING ${pendingRec.symbol} ${pendingRec.direction}: đã có lệnh active cùng chiều`);
              delete activeRevTrade.pendingReversalEntry;
              saveTrades();
            }
          }

          const dirLabel = revEntry.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
          const lev      = revEntry.leverage ? ` ⚡x${revEntry.leverage}` : '';
          const netSign  = netPct >= 0 ? '+' : '';
          sendMessages([
            `✋ <b>ĐÓNG THỦ CÔNG (reversed) — ${revEntry.symbol} ${dirLabel}${lev}</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `💰 Entry:  <code>${fmtPrice(revEntry.entryPrice)}</code>\n` +
            `✋ Đóng:   <code>${fmtPrice(closeData.avgPrice)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
            (revEntry.leverage ? `⚡ x${revEntry.leverage} → vốn: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n` : '') +
            `━━━━━━━━━━━━━━━━\n` +
            `<i>Reversed position đóng thủ công — lịch sử đã cập nhật giá thực tế</i>`,
          ]).catch(() => {});
        }
      } catch (e) {
        log.warn(`syncManualPositions: lỗi khi detect reversed close`, { error: e.message });
      }
    }

    if (source !== 'cron') {
      log.trade(`syncManualPositions: hoàn thành | source=${source} durationMs=${Date.now() - _t0} activeTrades=${activeTrades.filter(t => t.status === 'active').length}`);
    }
  } finally {
    _syncRunning = false;
  }
}

// ─── Price check loop ─────────────────────────────────────────────────────────

let _isCheckingActiveTrades = false;

async function checkActiveTrades() {
  if (isIpBanned() || _isCheckingActiveTrades) return;
  _isCheckingActiveTrades = true;
  try {
  // Cập nhật BTC ATR14 M15 + Tầng M15 Macro Flash Guard định kỳ mỗi 60s (chạy kể cả khi chưa có lệnh active để bảo vệ kèo mới)
  await refreshBtcM15FlashGuard().catch(e =>
    log.warn(`[BTC Flash M15] Lỗi cập nhật định kỳ: ${e.message}`)
  );

  const active = activeTrades.filter(t => t.status === 'active');
  if (!active.length) return;

  const symbols = [...new Set(active.map(t => t.symbol))];
  let prices;
  try {
    prices = await getPrices(symbols);
    log.price(`Giá OK: ${Object.entries(prices).map(([s, p]) => `${s}=$${p}`).join(', ')}`);
  } catch (e) {
    log.warn('Trade Monitor: lỗi lấy giá (Binance + OKX đều thất bại)', { error: e.message });
    return;
  }

  // Tự vào market nếu có lệnh pending chưa được đặt và balance vừa có thêm
  if (binanceTrader.isEnabled()) await checkPendingAutoEntry(prices);

  for (const trade of active) {
    const price = prices[trade.symbol];
    if (price == null) {
      log.warn(`Trade monitor: bỏ qua ${trade.symbol} — không lấy được mark price (Binance+OKX đều thất bại)`);
      continue;
    }

    // Kiểm tra entry có được fill chưa (giá phải chạm vùng entry ±0.3%)
    const isLong = trade.direction === 'LONG';
    if (!trade.entryFilled) {
      // Entry expiry cũ (1.5h): đã tắt mặc định để nhường cho cơ chế Chấm lại Confluence + AI Reviewer mỗi 2H.
      // Chỉ chạy nếu người dùng chủ động đặt ENABLE_LEGACY_ENTRY_EXPIRY=true trong .env.
      const pendingMs = Date.now() - new Date(trade.recommendedAt).getTime();
      if (process.env.ENABLE_LEGACY_ENTRY_EXPIRY === 'true' && pendingMs > ENTRY_EXPIRY_MS) {
        // Trước khi expire: kiểm tra xem position có thực tế trên Binance không.
        // WS fill event có thể bị miss khi kết nối tạm ngắt → entryFilled=false dù lệnh đã fill.
        if (binanceTrader.isEnabled() && trade.binanceEntryOrderId) {
          try {
            const posAmt = await binanceTrader.getPositionAmt(trade.symbol);
            const expectedSign = isLong ? 1 : -1;
            if (posAmt !== null && Math.sign(posAmt) === expectedSign && Math.abs(posAmt) > 0) {
              // Position thực tế tồn tại — WS fill event bị miss, recover thay vì expire
              const pendingH = (pendingMs / 3_600_000).toFixed(1);
              log.warn(`EXPIRY RECOVERY: ${trade.symbol} ${trade.direction} — position tồn tại trên Binance sau ${pendingH}h, WS fill event bị miss → recover`);
              trade.entryFilled = true;
              saveTrades();
              ensureMarkPriceWS(trade.symbol);
              _fillCheckMs.delete(trade.id);
              const erTpOrderId = await binanceTrader.placeTPAfterEntry(trade).catch(e => {
                log.warn(`EXPIRY RECOVERY: đặt TP thất bại ${trade.symbol}`, { error: e.message });
                return null;
              });
              if (!trade.binanceSlOrderId && trade.slPrice) {
                await binanceTrader.placeSLAfterFill(trade).catch(e => {
                  log.warn(`EXPIRY RECOVERY: đặt Hard STOP_MARKET SL thất bại ${trade.symbol}`, { error: e.message });
                  return null;
                });
              }
              saveTrades();
              const slLine = trade.binanceSlOrderId
                ? `🛑 SL sàn đã đặt:  <code>#${trade.binanceSlOrderId}</code>  tại  <code>${fmtPrice(trade.slPrice)}</code>\n`
                : `🛡️ Bot tiếp tục theo dõi TP/SL\n`;
              sendMessages([
                `⚠️ <b>PHỤC HỒI LỆNH — ${trade.symbol} ${isLong ? '🟢 LONG' : '🔴 SHORT'}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}</b>\n` +
                `━━━━━━━━━━━━━━━━\n` +
                `Bot phát hiện lệnh đã fill trên Binance nhưng WS event bị mất (${pendingH}h)\n` +
                `💰 Entry:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
                (erTpOrderId ? `🎯 TP đã đặt:  <code>#${erTpOrderId}</code>  tại  <code>${fmtPrice(trade.targetPrice)}</code>\n` : `⚠️ TP đặt thất bại — kiểm tra ngay!\n`) +
                slLine,
              ], 1500, NEWS_CHAT_ID).catch(() => {});
              continue;
            }
          } catch (e) {
            log.warn(`EXPIRY CHECK: không lấy được positionAmt ${trade.symbol} — tiến hành expire bình thường`, { error: e.message });
          }
        }

        // Không có position thực tế → expire bình thường
        if (binanceTrader.isEnabled()) {
          binanceTrader.cancelEntryOrder(trade).catch(() => {});
          if (trade.binanceSlOrderId) binanceTrader.cancelAlgoOrderById(trade.symbol, trade.binanceSlOrderId).catch(() => {});
          if (trade.binanceTpOrderId) binanceTrader.cancelOrderById(trade.symbol, trade.binanceTpOrderId).catch(() => {});
        }
        trade.status   = 'expired';
        trade.closedAt = new Date();
        saveTrades();
        const pendingH = (pendingMs / 3_600_000).toFixed(1);
        log.trade(`ENTRY EXPIRED: ${trade.symbol} ${trade.direction} sau ${pendingH}h chờ — tự hủy`);
        sendMessages([
          `⏰ <b>HẾT HẠN ENTRY — ${trade.symbol} ${isLong ? '🟢 LONG' : '🔴 SHORT'}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}</b>\n` +
          `━━━━━━━━━━━━━━━━\n` +
          `💰 Entry:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
          `⌛ Đã chờ: <b>${pendingH}h</b> — giá không về vùng vào lệnh\n` +
          `━━━━━━━━━━━━━━━━\n` +
          `<i>🤖 Bot tự hủy lệnh này. Thị trường đã thay đổi, không nên vào muộn.</i>`,
        ], 1500, NEWS_CHAT_ID).catch(() => {});
        continue;
      }

      // Cơ chế đồng bộ vị thế chuẩn bot-h4:
      // Lệnh LIMIT đang treo trên sàn Binance chờ giá khớp.
      // - Khớp lệnh được bắt tức thì qua WebSocket User Data Stream (ORDER_TRADE_UPDATE)
      // - Dự phòng rớt mạng WebSocket qua chu kỳ syncManualPositions() (getAllPositions)
      // - Hủy lệnh tự động nếu giá bật nảy ra xa (checkBounceCancel >= 1.5%) hoặc timeout chạm entry (10p) / timeout chờ (15p)
      if (trade.binanceEntryOrderId) {
        ensureMarkPriceWS(trade.symbol);

        // 1. Nhận diện áp sát mốc Entry (chuẩn bot-h4)
        const rawTouchedMin = parseInt(process.env.LIMIT_TOUCHED_TIMEOUT_MINUTES ?? '15', 10);
        const limitTouchedTimeoutMinutes = (Number.isFinite(rawTouchedMin) && rawTouchedMin > 0) ? rawTouchedMin : 0;
        const limitTouchedTimeoutMs = limitTouchedTimeoutMinutes * 60_000;
        const isTouch = isLong
          ? price <= trade.entryPrice * 1.0015
          : price >= trade.entryPrice * 0.9985;
        if (isTouch) {
          if (!trade.hasTouchedEntry) {
            trade.hasTouchedEntry = true;
            trade.touchedTime = Date.now();
            saveTrades();
            if (limitTouchedTimeoutMinutes > 0) {
              log.trade(`[TradeMonitor] ${trade.symbol} ${trade.direction}: Đã áp sát mốc Entry (${fmtPrice(trade.entryPrice)}, ±0.15%) — kích hoạt bộ đếm timeout ${limitTouchedTimeoutMinutes}p`);
            }
          }
        } else if (trade.hasTouchedEntry) {
          const farFromEntry = isLong
            ? price > trade.entryPrice * 1.015
            : price < trade.entryPrice * 0.985;
          if (farFromEntry) {
            trade.hasTouchedEntry = false;
            trade.touchedTime = null;
            saveTrades();
          }
        }

        // 1b. AI Pre-Fill Cancel (2-Strike Confirmation — đồng bộ bot-h4):
        // Kiểm tra vi cấu trúc L2 + dòng tiền Taker khi giá áp sát Entry (<= 0.35% hoặc đã chạm Entry)
        try {
          const preFillRes = await checkAndRunPreFillCancel(trade, price);
          if (preFillRes?.action === 'canceled') {
            continue;
          }
        } catch (_) {}

        // 2. Kiểm tra Bounce Cancel (Giá chạm/tiệm cận mốc rồi bật nảy >= 1.5% ra xa)
        try {
          const { checkBounceCancel } = require('./bounceCancel');
          const { shouldCancel, reason } = checkBounceCancel(trade, price);
          if (shouldCancel) {
            log.system(`[AutoTrade] [BounceCancel] ${trade.symbol} ${trade.direction}: ${reason} → Hủy LIMIT ngay lập tức`);
            await binanceTrader.cancelEntryOrder(trade).catch(() => {});
            trade.status = 'canceled';
            trade.closedAt = new Date();
            trade.cancelReason = 'bounce_cancel';
            saveTrades();
            _wsBroadcast('trades', activeTrades.filter(t => t.status === 'active'));
            sendMessages([
              `🔄 <b>[AutoTrade] Hủy LIMIT (Bounce Cancel)</b>\n` +
              `━━━━━━━━━━━━━━━━\n` +
              `• Coin: <b>${trade.symbol} ${isLong ? '🟢 LONG' : '🔴 SHORT'}</b>\n` +
              `• Entry: <code>${fmtPrice(trade.entryPrice)}</code> | Giá hiện tại: <code>${fmtPrice(price)}</code>\n` +
              `• <b>Giá đã nảy ≥ 1.5% ra xa mốc sau khi chạm entry → Hủy lệnh bảo vệ vốn!</b>\n` +
              `<i>🤖 Tránh rủi ro khi giá quay lại test lần 2 (dễ thủng cản).</i>`
            ], 1500, NEWS_CHAT_ID).catch(() => {});
            continue;
          }
        } catch (_) {}

        // 3. Timeout áp sát Entry (15p, đặt 0 để tắt) + Legacy Timeout (tắt mặc định, thay bằng chấm lại mỗi 2H):
        // - LIMIT_TOUCHED_TIMEOUT: Đã áp sát Entry (±0.15%) quá 15 phút không khớp -> Hủy & khóa mốc 30p
        // - LIMIT_TIMEOUT (15p): Tắt mặc định (chỉ bật nếu ENABLE_LEGACY_LIMIT_TIMEOUT=true)
        const now = Date.now();
        const enableLegacyLimitTimeout = process.env.ENABLE_LEGACY_LIMIT_TIMEOUT === 'true';
        const limitTimeoutMs = parseInt(process.env.LIMIT_TIMEOUT_MINUTES || '15', 10) * 60_000;
        const isTouchedTimeout = limitTouchedTimeoutMinutes > 0 && trade.hasTouchedEntry === true && (now - trade.touchedTime > limitTouchedTimeoutMs);
        const isNormalTimeout  = enableLegacyLimitTimeout && !trade.hasTouchedEntry && limitTimeoutMs > 0 && (now - new Date(trade.recommendedAt).getTime() > limitTimeoutMs);

        if (isTouchedTimeout || isNormalTimeout) {
          const typeLabel = isTouchedTimeout
            ? `đã áp sát Entry (${fmtPrice(trade.entryPrice)}, ±0.15%) quá ${limitTouchedTimeoutMinutes} phút không khớp`
            : `chờ quá ${Math.round(limitTimeoutMs / 60000)} phút giá không về vùng Entry`;
          log.system(`[TradeMonitor] Lệnh LIMIT của ${trade.symbol} ${typeLabel} → Tiến hành hủy...`);
          await binanceTrader.cancelEntryOrder(trade).catch(() => {});
          // Khóa mốc 30 phút sau khi hủy LIMIT Timeout để tránh vòng lặp đặt lại đúng lệnh đó sau 30 giây
          try { require('./bounceCancel').addLevelCooldown(trade.symbol, trade.targetLevel || trade.entryPrice, 30 * 60 * 1000); } catch {}
          trade.status = 'canceled';
          trade.closedAt = new Date();
          trade.cancelReason = isTouchedTimeout ? 'limit_touched_timeout' : 'limit_timeout';
          saveTrades();
          _wsBroadcast('trades', activeTrades.filter(t => t.status === 'active'));
          sendMessages([
            `⏰ <b>HỦY LỆNH LIMIT (${isTouchedTimeout ? 'TOUCH TIMEOUT' : 'TIMEOUT'})</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `• Coin: <b>${trade.symbol} ${isLong ? '🟢 LONG' : '🔴 SHORT'}</b>\n` +
            `• Entry: <code>${fmtPrice(trade.entryPrice)}</code>\n` +
            `• Lý do: <b>${typeLabel}</b>\n` +
            `<i>🤖 Tự động hủy lệnh để giải phóng vốn và loại bỏ rủi ro khớp muộn.</i>`
          ], 1500, NEWS_CHAT_ID).catch(() => {});
          continue;
        }

        // 4. Tái chấm điểm Confluence + AI Reviewer định kỳ mỗi 2H cho lệnh LIMIT đang chờ khớp
        const reevalRes = await runPendingLimitReevalIfDue(trade, price, now, pendingMs);
        if (reevalRes.action === 'recovered' || reevalRes.action === 'canceled') {
          continue;
        }

        log.price(`${trade.symbol} ${trade.direction}: chờ Binance LIMIT #${trade.binanceEntryOrderId} fill...`);
        continue;
      }

      // TRADE_ENABLED nhưng chưa có orderId → lần đặt lệnh đầu bị lỗi API, chờ checkPendingAutoEntry retry.
      // Không set entryFilled=true qua giá vì không có vị thế thực trên Binance.
      if (binanceTrader.isEnabled() && !trade.manualEntry) {
        if (trade.marketEntryFailed) {
          log.price(`${trade.symbol} ${trade.direction}: entry thất bại vĩnh viễn (symbol không hỗ trợ hoặc API lỗi liên tục) — không retry`);
        } else {
          log.price(`${trade.symbol} ${trade.direction}: chờ Binance order (API lỗi lần trước, sẽ retry khi giá về vùng entry)...`);
        }
        continue;
      }

      const entryReached = isLong
        ? price <= trade.entryPrice * 1.003
        : price >= trade.entryPrice * 0.997;

      // Gap scenario: giá nhảy qua entry lẫn TP giữa 2 lần check (1 phút) — coi như đã fill
      const gapPastTP = isLong ? price >= trade.targetPrice : price <= trade.targetPrice;

      if (!entryReached && !gapPastTP) {
        log.price(`${trade.symbol} ${trade.direction}: chờ entry ${fmtPrice(trade.entryPrice)}, hiện ${fmtPrice(price)}`);
        continue;
      }
      trade.entryFilled = true;
      saveTrades();
      ensureMarkPriceWS(trade.symbol);
      // Auto: đặt On-Exchange Dual Bracket (LIMIT TP & Hard STOP_MARKET SL) trên Binance ngay khi entry fill
      if (binanceTrader.isEnabled() && trade.binanceEntryOrderId && (!trade.binanceTpOrderId || !trade.binanceSlOrderId)) {
        (async () => {
          await bracketManager.placeDualBracket({
            client: binanceTrader,
            sym: trade.symbol,
            side: trade.direction === 'LONG' ? 'BUY' : 'SELL',
            qty: trade.binanceQty,
            entryPrice: trade.entryPrice,
            targetPrice: trade.targetPrice,
            slPrice: trade.slPrice,
            meta: trade,
          }).catch(e => {
            log.error(`Polling: đặt Dual Bracket thất bại ${trade.symbol}`, { error: e.message });
            return null;
          });
          saveTrades();
          const dirLabel = trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
          const tpStr = trade.binanceTpOrderId ? `🎯 TP sàn đã đặt:  <code>#${trade.binanceTpOrderId}</code>  tại  <code>${fmtPrice(trade.targetPrice)}</code>\n` : `⚠️ TP đặt thất bại — kiểm tra ngay!\n`;
          const slStr = trade.binanceSlOrderId ? `🛑 SL sàn đã đặt:  <code>#${trade.binanceSlOrderId}</code>  tại  <code>${fmtPrice(trade.slPrice)}</code>\n` : `⚠️ SL đặt thất bại — kiểm tra ngay!\n`;
          sendMessages([
            `🎯 <b>ENTRY FILL (Dual Bracket) — ${trade.symbol} ${dirLabel} ⚡x${trade.leverage || 10}</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            tpStr + slStr +
            `<i>⚡ Cặp lệnh TP/SL đã treo trực tiếp trên Binance (bảo vệ thảm họa 100%)</i>`,
          ], 1500, NEWS_CHAT_ID).catch(() => {});
        })();
      }
      if (gapPastTP && !entryReached) {
        log.trade(`Entry gap-filled: ${trade.symbol} ${trade.direction} — giá nhảy qua entry+TP, coi như fill tại ${fmtPrice(trade.entryPrice)}`);
      } else {
        log.trade(`Entry filled: ${trade.symbol} ${trade.direction} tại ${fmtPrice(price)}`);
      }
    }

    // Recovery: nếu entry đã fill nhưng TP hoặc SL vẫn chưa được đặt (e.g., API lỗi khi fill hoặc WS miss),
    // Kiểm tra position thực tế trước, tự retry sau mỗi 5 phút cooldown thay vì khóa vĩnh viễn.
    if (trade.entryFilled && !trade._placingBracket && trade.binanceEntryOrderId && binanceTrader.isEnabled()) {
      const tradeKey = String(trade.binanceEntryOrderId);
      const needTP = !trade.binanceTpOrderId;
      const needSL = !trade.binanceSlOrderId;
      if ((needTP || needSL) && _canRunRecovery(tradeKey)) {
        _slTpRecoveryAt.set(tradeKey, Date.now());
        log.warn(`Recovery: ${trade.symbol} ${trade.direction} — thiếu ${needTP ? 'TP' : ''}${needTP && needSL ? ' & ' : ''}${needSL ? 'SL' : ''}, kiểm tra position...`);
        (async () => {
          // Bước 1: kiểm tra position thực tế — tránh báo nhầm khi vị thế đã đóng
          const posAmt = await binanceTrader.getPositionAmt(trade.symbol).catch(() => null);
          if (posAmt !== null) {
            const expectedSign = trade.direction === 'LONG' ? 1 : -1;
            const hasPosition  = Math.sign(posAmt) === expectedSign && Math.abs(posAmt) > 0;
            if (!hasPosition) {
              log.warn(`Recovery: ${trade.symbol} — không có position trên Binance (posAmt=${posAmt}), đóng trade`);
              trade.status   = 'manual_close';
              trade.closedAt = new Date();
              saveTrades();

              const recSinceMs = trade.recommendedAt instanceof Date
                ? trade.recommendedAt.getTime()
                : new Date(trade.recommendedAt).getTime();
              const recCloseData = await binanceTrader.getRecentClosingTrades(
                trade.symbol, trade.direction, recSinceMs, trade.binanceQty
              ).catch(() => null);

              let recClosePrice = null, recRawPct = null, recResult = null;
              if (recCloseData) {
                recClosePrice = recCloseData.avgPrice;
                const { rawPct } = calcPnl(trade.entryPrice, recCloseData.avgPrice, trade.direction, trade.leverage);
                recRawPct = rawPct;
                recResult = rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven';
              }

              recordTradeResult({
                trade,
                exitReason: 'manual_close',
                result: recResult,
                closePrice: recClosePrice,
                pnlPct: recRawPct,
              });

              const dirLabel = trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
              sendMessages([
                recCloseData
                  ? `✋ <b>ĐÓNG THỦ CÔNG — ${trade.symbol} ${dirLabel} ⚡x${trade.leverage || 10}</b>\n` +
                    `━━━━━━━━━━━━━━━━\n` +
                    `Không có position trên Binance — đã đóng thủ công.\n` +
                    `💰 Giá đóng: <code>${fmtPrice(recClosePrice)}</code>  PnL: <b>${recRawPct >= 0 ? '+' : ''}${recRawPct.toFixed(2)}%</b>\n` +
                    `<i>Đã ghi nhận vào lịch sử</i>`
                  : `ℹ️ <b>ĐÓNG TỰ ĐỘNG — ${trade.symbol} ${dirLabel} ⚡x${trade.leverage || 10}</b>\n` +
                    `━━━━━━━━━━━━━━━━\n` +
                    `Không tìm thấy position trên Binance — có thể đã đóng thủ công.\n` +
                    `⚠️ Không xác định được giá đóng — ghi history không PnL.`,
              ], 1500, NEWS_CHAT_ID).catch(() => {});
              return;
            }
          }

          // Bước 2: có position → đặt Dual Bracket nếu thiếu cả 2, hoặc bù lệnh thiếu
          if (needTP && needSL) {
            await bracketManager.placeDualBracket({
              client: binanceTrader,
              sym: trade.symbol,
              side: trade.direction === 'LONG' ? 'BUY' : 'SELL',
              qty: trade.binanceQty,
              entryPrice: trade.entryPrice,
              targetPrice: trade.targetPrice,
              slPrice: trade.slPrice,
              meta: trade,
            }).catch(e => {
              log.error(`Recovery: đặt Dual Bracket thất bại ${trade.symbol}`, { error: e.message });
              return null;
            });
          } else {
            if (needTP) {
              await binanceTrader.placeTPAfterEntry(trade).catch(e => {
                log.error(`Recovery: đặt TP thất bại ${trade.symbol}`, { error: e.message });
                return null;
              });
            }
            if (needSL) {
              await binanceTrader.placeSLAfterFill(trade).catch(e => {
                log.error(`Recovery: đặt Hard STOP_MARKET SL thất bại ${trade.symbol}`, { error: e.message });
                return null;
              });
            }
          }

          saveTrades();
          const dirLabel = trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
          const tpStr = trade.binanceTpOrderId ? `🎯 TP sàn đã đặt:  <code>#${trade.binanceTpOrderId}</code>  tại  <code>${fmtPrice(trade.targetPrice)}</code>\n` : `⚠️ TP đặt thất bại — kiểm tra ngay!\n`;
          const slStr = trade.binanceSlOrderId ? `🛑 SL sàn đã đặt:  <code>#${trade.binanceSlOrderId}</code>  tại  <code>${fmtPrice(trade.slPrice)}</code>\n` : `⚠️ SL đặt thất bại — kiểm tra ngay!\n`;
          sendMessages([
            `🔄 <b>RECOVERY DUAL BRACKET — ${trade.symbol} ${dirLabel} ⚡x${trade.leverage || 10}</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            tpStr + slStr +
            `<i>⚡ Cặp lệnh TP/SL đã tự động đặt lại sau khi phát hiện thiếu trên Binance</i>`,
          ], 1500, NEWS_CHAT_ID).catch(() => {});
        })();
      }
    }

    // Recovery: manualEntry có binanceQty nhưng thiếu TP hoặc thiếu SL.
    // Thử phục hồi targetPrice từ trades.json (expired trade) rồi đặt TP/SL — retry sau mỗi 5 phút cooldown.
    if (trade.entryFilled && trade.manualEntry && trade.binanceQty && binanceTrader.isEnabled()) {
      const needTpPlace = !trade.binanceTpOrderId;
      const needTpPrice = !trade.targetPrice;
      const needSlPlace = !trade.binanceSlOrderId && !!trade.slPrice;
      const recKey = `manual_tp_${trade.id}`;
      if ((needTpPlace || needTpPrice || needSlPlace) && _canRunRecovery(recKey)) {
        _slTpRecoveryAt.set(recKey, Date.now());
        (async () => {
          // Bước 1: phục hồi targetPrice & slPrice cho lệnh mở tay / mất record
          // Ưu tiên: trades.json (24h) → trade_history.json → shadow_positions.json → tự tính bằng tierSLTP (hoặc fallback -3% SL / +5% TP)
          if (needTpPrice) {
            try {
              const _isLongR = trade.direction === 'LONG';
              const _precR = trade.entryPrice >= 100 ? 2 : (trade.entryPrice >= 1 ? 4 : 6);
              const _beRatioR = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
              let origin = null;
              let originSource = null;

              if (fs.existsSync(TRADES_FILE)) {
                const rawAll = JSON.parse(fs.readFileSync(TRADES_FILE, 'utf8'));
                const cutoff = Date.now() - 24 * 3_600_000;
                origin = rawAll.find(t =>
                  t.symbol === trade.symbol && t.direction === trade.direction &&
                  t.status !== 'active' &&
                  t.closedAt && new Date(t.closedAt).getTime() > cutoff &&
                  t.targetPrice && t.slPrice
                );
                if (origin) originSource = 'expired trade';
              }
              if (!origin && fs.existsSync(HISTORY_FILE)) {
                const rawHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
                origin = rawHistory.findLast(t =>
                  t.symbol === trade.symbol && t.direction === trade.direction &&
                  t.binanceEntryOrderId &&
                  t.targetPrice && t.slPrice
                );
                if (origin) originSource = 'trade_history';
              }
              // Kiểm tra thêm vị thế Shadow đang chạy cùng coin/chiều (user mở tay theo kèo Shadow)
              if (!origin) {
                try {
                  const shMod = require('./shadowTracker');
                  const activeSh = Object.values(shMod.getActiveShadowPositions() || {});
                  const matchedSh = activeSh.find(s =>
                    s && s.symbol === trade.symbol && s.direction === trade.direction &&
                    (s.tpPrice || s.tierTpPrice) && (s.slPrice || s.tierSlPrice)
                  );
                  if (matchedSh) {
                    origin = {
                      targetPrice: matchedSh.tpPrice || matchedSh.tierTpPrice,
                      slPrice: matchedSh.slPrice || matchedSh.tierSlPrice,
                      targetPct: matchedSh.tpPct,
                      slPct: matchedSh.slPct,
                    };
                    originSource = 'Shadow AI';
                    shMod.removeShadowBySymbolDirection(trade.symbol, trade.direction);
                  }
                } catch (_) {}
              }

              if (origin) {
                trade.targetPrice = origin.targetPrice;
                trade.targetPct   = origin.targetPct ?? parseFloat((Math.abs(origin.targetPrice - trade.entryPrice) / trade.entryPrice * 100).toFixed(2));
                const _originSlValidR = origin.slPrice != null && (_isLongR ? origin.slPrice < trade.entryPrice : origin.slPrice > trade.entryPrice);
                if (_originSlValidR && !trade.binanceSlOrderId) {
                  trade.slPrice = origin.slPrice;
                  trade.slPct   = origin.slPct ?? parseFloat((Math.abs(origin.slPrice - trade.entryPrice) / trade.entryPrice * 100).toFixed(2));
                }
                log.trade(`Recovery manual: ${trade.symbol} ${trade.direction} — phục hồi TP/SL từ ${originSource} (TP=${fmtPrice(trade.targetPrice)} SL=${fmtPrice(trade.slPrice)})`);
              } else {
                // Lệnh mở tay hoàn toàn mới → tự động tính TP/SL chuẩn 369 (tierSLTP), fallback -3% SL / +5% TP
                let calcTp = null, calcSl = null, calcSource = 'Default 369 (SL 3% / TP 5%)';
                try {
                  const tierSLTP = require('./tierSLTP');
                  let h4Ref = null;
                  try {
                    const h1RefCache = require('./h1RefCache');
                    const map = typeof h1RefCache.getH1RefCache === 'function' ? h1RefCache.getH1RefCache() : {};
                    if (map && map[trade.symbol]) h4Ref = map[trade.symbol];
                  } catch (_) {}
                  const symInfo = await binanceTrader.getSymbolInfo(trade.symbol).catch(() => null);
                  const tierRes = await tierSLTP.calculateTierSLTP(
                    trade.symbol,
                    trade.direction,
                    trade.entryPrice,
                    h4Ref,
                    symInfo?.tickSize || null,
                    trade.leverage || 5,
                    3.0,
                    1.5
                  );
                  if (tierRes && tierRes.valid && tierRes.tpPrice > 0 && tierRes.slPrice > 0) {
                    calcTp = tierRes.tpPrice;
                    calcSl = tierRes.slPrice;
                    calcSource = `TierSLTP (${tierRes.slTier || 'ATR/Swing'}, R:R=${tierRes.rrRatio || '1.5'})`;
                  }
                } catch (tierErr) {
                  log.warn(`Recovery manual: tierSLTP fallback cho ${trade.symbol}`, { error: tierErr.message });
                }

                if (!calcTp || !calcSl) {
                  const levSafe = Math.max(1, parseFloat(trade.leverage) || 5);
                  const defSlPct = Math.min(3.0, Math.max(1.5, (100 / levSafe) * 0.25));
                  const defTpPct = parseFloat((defSlPct * 1.67).toFixed(2));
                  calcSl = parseFloat((_isLongR ? trade.entryPrice * (1 - defSlPct / 100) : trade.entryPrice * (1 + defSlPct / 100)).toFixed(_precR));
                  calcTp = parseFloat((_isLongR ? trade.entryPrice * (1 + defTpPct / 100) : trade.entryPrice * (1 - defTpPct / 100)).toFixed(_precR));
                  calcSource = `Fallback an toàn (SL ${defSlPct.toFixed(1)}% / TP ${defTpPct.toFixed(1)}%)`;
                }

                // Chống lỗi -2021 (Order would immediately trigger) nếu giá mark hiện tại đã chạy lệch khỏi entry
                const liveMark = _lastMarkPrices[trade.symbol] || price || trade.entryPrice;
                if (liveMark > 0) {
                  if (_isLongR) {
                    if (calcSl >= liveMark * 0.997) {
                      calcSl = (trade.entryPrice < liveMark * 0.995)
                        ? parseFloat((trade.entryPrice * 1.0014).toFixed(_precR))
                        : parseFloat((liveMark * 0.97).toFixed(_precR));
                    }
                    if (calcTp <= liveMark * 1.003) {
                      calcTp = parseFloat((liveMark * 1.03).toFixed(_precR));
                    }
                  } else {
                    if (calcSl <= liveMark * 1.003) {
                      calcSl = (trade.entryPrice > liveMark * 1.005)
                        ? parseFloat((trade.entryPrice * 0.9986).toFixed(_precR))
                        : parseFloat((liveMark * 1.03).toFixed(_precR));
                    }
                    if (calcTp >= liveMark * 0.997) {
                      calcTp = parseFloat((liveMark * 0.97).toFixed(_precR));
                    }
                  }
                }

                trade.targetPrice = calcTp;
                trade.targetPct   = parseFloat((Math.abs(calcTp - trade.entryPrice) / trade.entryPrice * 100).toFixed(2));
                // Ghi đè SL nếu chưa có Hard SL order thật trên sàn (thay thế SL giá thanh lý cũ)
                if (!trade.binanceSlOrderId) {
                  trade.slPrice = calcSl;
                  trade.slPct   = parseFloat((Math.abs(calcSl - trade.entryPrice) / trade.entryPrice * 100).toFixed(2));
                }
                log.trade(`Recovery manual: ${trade.symbol} ${trade.direction} — tự tính TP/SL [${calcSource}] (TP=${fmtPrice(trade.targetPrice)} SL=${fmtPrice(trade.slPrice)})`);
              }

              if (trade.targetPrice && trade.entryPrice) {
                const _beDist = Math.abs(trade.targetPrice - trade.entryPrice) * _beRatioR;
                trade.beTriggerPrice = parseFloat((_isLongR ? trade.entryPrice + _beDist : trade.entryPrice - _beDist).toFixed(_precR));
                trade.beSlPrice = parseFloat((_isLongR ? trade.entryPrice * 1.0014 : trade.entryPrice * 0.9986).toFixed(_precR));
              }
              saveTrades();
            } catch (e) {
              log.warn(`Recovery manual: lỗi khôi phục TP/SL cho ${trade.symbol}`, { error: e.message });
              return;
            }
          }
          // Bước 2: đặt TP nếu chưa có order
          if (!trade.binanceTpOrderId && trade.targetPrice) {
            const tpId = await binanceTrader.placeTPAfterEntry(trade).catch(e => {
              log.error(`Recovery manual TP: thất bại ${trade.symbol}`, { error: e.message });
              return null;
            });
            if (tpId) saveTrades();
            const dirLabel = trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
            sendMessages([
              tpId
                ? `🎯 <b>TP ĐÃ ĐẶT LẠI — ${trade.symbol} ${dirLabel}</b>\n` +
                  `TP LIMIT:  <code>#${tpId}</code>  tại  <code>${fmtPrice(trade.targetPrice)}</code>\n` +
                  `🛡️ SL:  <code>${fmtPrice(trade.slPrice)}</code>\n` +
                  `<i>Phục hồi tự động sau khi bot restart</i>`
                : `⚠️ <b>TP thất bại — ${trade.symbol} ${dirLabel}</b>\nKiểm tra và đặt TP thủ công trên Binance!`,
            ], 1500, NEWS_CHAT_ID).catch(() => {});
          }
          // Bước 3: đặt Hard STOP_MARKET SL nếu chưa có order
          if (!trade.binanceSlOrderId && trade.slPrice) {
            const slId = await binanceTrader.placeSLAfterFill(trade).catch(e => {
              log.error(`Recovery manual SL: thất bại ${trade.symbol}`, { error: e.message });
              return null;
            });
            if (slId) saveTrades();
          }
        })();
      }
    }

    // Guard: WS handler có thể đóng lệnh trước đó → skip để tránh double-record
    if (trade.status !== 'active') continue;

    let hit = null;
    if (isLong) {
      if (trade.targetPrice != null && price >= trade.targetPrice) hit = 'TP';
      else if (trade.slPrice != null && price <= trade.slPrice) hit = 'SL';
    } else {
      if (trade.targetPrice != null && price <= trade.targetPrice) hit = 'TP';
      else if (trade.slPrice != null && price >= trade.slPrice) hit = 'SL';
    }

    if (!hit) {
      // ── Cơ chế đồng bộ bot-h4: Risk-Free Breakeven @ 50% TP + Williams Fractal H1/M15 Trailing SL ──
      // Chỉ chạy khi giá chưa chạm TP/SL để tránh gọi dời SL sau khi vị thế đã khớp TP trên sàn (-4509)
      await checkAndApplyFractalTrailingSL(trade, price).catch(e =>
        log.warn(`[FractalTrailing] Lỗi kiểm tra ${trade.symbol}: ${e.message}`)
      );
      // ── Cơ chế đồng bộ bot-h4: M15 Panic Escape (Vol >= 2.5x + lún >= 60% SL + đóng ngược chiều -> Dời TP về Entry hòa vốn) ──
      await checkAndApplyM15PanicEscape(trade, price).catch(e =>
        log.warn(`[M15 Panic Escape] Lỗi kiểm tra ${trade.symbol}: ${e.message}`)
      );
      continue;
    }

    trade.status   = hit === 'TP' ? 'tp_hit' : 'sl_hit';
    trade.closedAt = new Date();
    saveTrades();

    // Client-side SL fallback: đặt MARKET close nếu giá chạm SL
    if (hit === 'SL' && binanceTrader.isEnabled() && trade.binanceQty) {
      binanceTrader.placeMarketClose(trade).catch(e => {
        log.error(`SL hit: MARKET close thất bại ${trade.symbol}`, { error: e.message });
      });
    }

    // Tự động dọn dẹp sạch lệnh đối ứng trên Binance (SL algo nếu TP hit, TP LIMIT nếu SL hit)
    if (binanceTrader.isEnabled()) {
      await bracketManager.autoCleanOppositeOrder({ client: binanceTrader, sym: trade.symbol, filledType: hit, meta: trade });
    }

    const closePrice = hit === 'TP' ? trade.targetPrice : trade.slPrice;
    const { rawPct, netPct, feeImpactPct } = calcPnl(trade.entryPrice, closePrice, trade.direction, trade.leverage);
    const isProtectedTrailingExit = hit === 'SL' && (trade.slMovedToBreakeven || trade.fractalTrailingActive) && rawPct >= -0.35;
    const isPanicEscapeBeExit = hit === 'TP' && trade.isPanicEscape && Math.abs(rawPct) <= 0.25;
    const tradeResult = isPanicEscapeBeExit
      ? 'breakeven'
      : isProtectedTrailingExit
        ? (rawPct > 0.15 ? 'win' : 'breakeven')
        : (rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven');
    const isWin   = hit === 'TP' && !isPanicEscapeBeExit;
    const netSign = netPct >= 0 ? '+' : '';

    recordTradeResult({ trade, exitReason: isPanicEscapeBeExit ? 'panic_escape_be' : (hit === 'TP' ? 'tp' : 'sl'), result: tradeResult, closePrice, pnlPct: rawPct });

    const recDate  = trade.recommendedAt instanceof Date ? trade.recommendedAt : new Date(trade.recommendedAt || Date.now());
    const duration = Math.max(0, trade.closedAt - recDate);
    log.trade(`${hit} ${trade.symbol} ${trade.direction}`, {
      entry: trade.entryPrice, closePrice, rawPct: rawPct.toFixed(2), netPct: netPct.toFixed(2),
      leverage: trade.leverage, durationMs: duration,
    });

    const startStr = recDate.toLocaleString('vi-VN', {
      timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
    });
    const endStr = trade.closedAt.toLocaleString('vi-VN', {
      timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
    });

    const leverageLine = trade.leverage
      ? `⚡ x${trade.leverage} → vốn thực: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n`
      : '';
    const mfeLine = (!isWin && !isProtectedTrailingExit && (trade.mfePct || 0) > 0.05)
      ? `📈 Cao nhất: <code>${fmtPrice(trade.mfePrice)}</code>  <b>+${trade.mfePct.toFixed(2)}%</b>\n`
      : '';

    const manualTag = trade.manualEntry ? `  <i>(thủ công)</i>` : '';
    const msg = isProtectedTrailingExit
      ? `🌊 <b>${rawPct > 0.15 ? 'CHỐT LÃI TRAILING SL' : 'HÒA VỐN BREAKEVEN'} — ${trade.symbol} ${trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT'}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}${manualTag}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Vào lệnh:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
        `🔒 Đóng SL:   <code>${fmtPrice(closePrice)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
        leverageLine +
        `\n` +
        `⌛ Giữ lệnh:  <b>${fmtDuration(duration)}</b>\n` +
        `📅 <i>${startStr} → ${endStr}</i>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `<i>✅ Bảo vệ bởi ${trade.fractalTf || `BE ${process.env.BE_TRIGGER_TP_PCT || 50}% TP`} Trailing SL</i>`
      : `${isWin ? '🏆' : '💥'} <b>${isWin ? 'CHỐT LỜI' : 'DÍNH SL'} — ${trade.symbol} ${trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT'}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}${manualTag}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Vào lệnh:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
        `${isWin ? '🎯 Chốt lời' : '🛑 Cắt lỗ'}:  <code>${fmtPrice(closePrice)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
        leverageLine +
        mfeLine +
        `\n` +
        `⌛ Giữ lệnh:  <b>${fmtDuration(duration)}</b>\n` +
        `📅 <i>${startStr} → ${endStr}</i>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `<i>⚠️ Tham khảo mark price Futures</i>`;

    try {
      await sendMessages([msg]);
      log.telegram(`Gửi alert ${hit} ${trade.symbol} thành công`);
    } catch (e) {
      log.error(`Trade alert lỗi`, { error: e.message });
    }
  }

  // Dọn dẹp lệnh đã đóng > 24h
  const cutoff = Date.now() - 86400000;
  for (let i = activeTrades.length - 1; i >= 0; i--) {
    const t = activeTrades[i];
    if (t.status !== 'active' && t.closedAt && new Date(t.closedAt).getTime() < cutoff) {
      log.trade(`CLEANUP ${t.symbol} ${t.direction} (${t.status})`);
      activeTrades.splice(i, 1);
    }
  }

  // 🌊 Tầng 1 + Tầng 2: Kiểm tra đảo chiều Sóng Lớn BTC (CHỈ chạy khi có lệnh active & chỉ kích hoạt khi có Sóng Lớn BTC)
  if (activeTrades.some(t => t.status === 'active')) {
    await checkAndRunBigBtcWaveHarvest({ priceMap: prices }).catch(e =>
      log.warn(`[WaveHarvest] Lỗi kiểm tra định kỳ: ${e.message}`)
    );
  }
  } finally {
    _isCheckingActiveTrades = false;
  }
}

// ─── Exports ──────────────────────────────────────────────────────────────────

function getActiveTrades() {
  return activeTrades.filter(t => t.status === 'active');
}

async function sendActiveTradesSummary(chatId = null) {
  const active = activeTrades.filter(t => t.status === 'active');
  if (!active.length) return;

  const lines = [
    `📋 <b>ĐANG THEO DÕI ${active.length} LỆNH</b>`,
    `━━━━━━━━━━━━━━━━`,
    '',
  ];

  for (const t of active) {
    const recDate = t.recommendedAt instanceof Date ? t.recommendedAt : new Date(t.recommendedAt || Date.now());
    const s = recDate.toLocaleString('sv-SE', { timeZone: TIMEZONE });
    const [date, time = '00:00'] = s.split(' ');
    const [, mm = '01', dd = '01'] = date.split('-');
    const sinceStr = `${time.slice(0, 5)} ${dd}-${mm}`;
    const duration = fmtDuration(Math.max(0, Date.now() - recDate.getTime()));
    const liqPrice = calcLiqPrice(t.entryPrice, t.direction, t.leverage);
    const dirLabel = t.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
    lines.push(`${dirLabel}${t.leverage ? ` ⚡x${t.leverage}` : ''} — <b>${t.symbol}</b>${t.entryFilled ? '' : '  <i>(chờ entry)</i>'}${t.manualEntry ? '  <i>(thủ công)</i>' : ''}`);
    lines.push(`  💰 Entry:  <code>${fmtPrice(t.entryPrice)}</code>`);
    lines.push(`  🎯 TP:  <code>${fmtPrice(t.targetPrice)}</code>  (+${t.targetPct ?? '—'}%)`);
    const slSuffix = t.fractalTf ? `  <i>(${t.fractalTf})</i>` : (t.slMovedToBreakeven ? `  <i>(Risk-Free BE)</i>` : `  (-${t.slPct ?? '—'}%)`);
    lines.push(`  🛑 SL:  <code>${fmtPrice(t.slPrice)}</code>${slSuffix}`);
    if (t.beTriggerPrice) lines.push(`  🌊 BE ${process.env.BE_TRIGGER_TP_PCT || 50}%: <code>${fmtPrice(t.beTriggerPrice)}</code>${t.slMovedToBreakeven ? '  ✅' : ''}`);
    if (liqPrice) lines.push(`  💀 Thanh lý:  <code>${fmtPrice(liqPrice)}</code>`);
    lines.push(` ⌛ <b>${duration}</b> (từ ${sinceStr})`);
    lines.push('');
  }

  lines.push(`━━━━━━━━━━━━━━━━`);
  lines.push(`<i>🤖 Bot tự động alert khi chạm TP/SL</i>`);

  try {
    await sendMessages([lines.join('\n')], 1500, chatId);
    log.telegram(`Gửi trade summary (${active.length} lệnh) thành công`);
  } catch (e) {
    log.error('Không thể gửi trade summary', { error: e.message });
  }
}

// ─── Backtest: klines 15m — Binance trước, OKX fallback ──────────────────────

/**
 * Tải nến lịch sử 15m cho backtest. Binance ưu tiên, OKX fallback.
 * Trả về mảng candle: [ts, open, high, low, close, ...] — tăng dần theo thời gian.
 */
async function fetchKlines(symbol, startMs, endMs) {
  // 1. Binance Futures mark price klines (ưu tiên, hỗ trợ startTime)
  try {
    const candles = [];
    let curStart = startMs;
    while (curStart < endMs) {
      const { data } = await axios.get('https://fapi.binance.com/fapi/v1/markPriceKlines', {
        headers: HEADERS, timeout: 15000,
        params: { symbol: `${symbol}USDT`, interval: '15m', startTime: curStart, limit: 1000 },
      });
      if (!Array.isArray(data) || !data.length) break;
      for (const k of data) {
        if (k[0] <= endMs) candles.push(k); // [openTime, o, h, l, c, ...]
      }
      const lastTs = data[data.length - 1][0];
      if (lastTs >= endMs || data.length < 1000) break;
      curStart = lastTs + 1;
    }
    if (candles.length > 0) {
      log.system(`Backtest ${symbol}: ${candles.length} nến 15m (Binance)`);
      return candles; // Binance đã tăng dần
    }
  } catch (err) {
    log.warn(`Backtest ${symbol}: Binance thất bại, thử OKX`, { error: err.message });
  }

  // 2. OKX fallback — mark price history candles với pagination
  const candles = [];
  const intervalMs = 15 * 60 * 1000;
  const instId = `${symbol}-USDT-SWAP`;
  let afterTs = endMs + intervalMs;

  while (true) {
    const { data } = await axios.get('https://www.okx.com/api/v5/market/history-mark-price-candles', {
      headers: HEADERS, timeout: 15000,
      params: { instId, bar: '15m', after: String(afterTs), limit: 100 },
    });
    const list = data.data;
    if (!list?.length) break;
    for (const c of list) {
      if (parseInt(c[0]) >= startMs) candles.push(c);
    }
    const oldestTs = parseInt(list[list.length - 1][0]);
    if (oldestTs <= startMs || list.length < 100) break;
    afterTs = oldestTs;
  }

  candles.reverse(); // OKX trả về giảm dần → đảo lại
  log.system(`Backtest ${symbol}: ${candles.length} nến 15m (OKX fallback)`);
  return candles;
}

/**
 * Quét candles để tìm nến đầu tiên chạm TP hoặc SL.
 * Bỏ qua candles cho đến khi giá chạm vùng entry trước.
 * Khi cả TP và SL cùng trong 1 nến → ưu tiên SL (thận trọng hơn).
 */
function scanForHit(trade, candles) {
  const isLong = trade.direction === 'LONG';
  let entryFilled = !!trade.entryFilled;

  for (const c of candles) {
    const high = parseFloat(c[2]);
    const low  = parseFloat(c[3]);

    if (!entryFilled) {
      const entryReached = isLong
        ? low <= trade.entryPrice * 1.003
        : high >= trade.entryPrice * 0.997;
      if (!entryReached) continue;
      entryFilled = true;
    }

    const tpHit = isLong ? high >= trade.targetPrice : low  <= trade.targetPrice;
    const slHit = isLong ? low  <= trade.slPrice     : high >= trade.slPrice;
    if (slHit) return { hit: 'SL', hitAt: new Date(c[0]), hitPrice: trade.slPrice };
    if (tpHit) return { hit: 'TP', hitAt: new Date(c[0]), hitPrice: trade.targetPrice };
  }
  return null;
}

/**
 * Chạy backtest cho tất cả lệnh đang active:
 * - Tải klines từ lúc AI khuyến nghị đến giờ
 * - Tìm TP/SL đã chạm chưa, ghi kết quả, gửi Telegram alert
 * - Trả về số lệnh đã xử lý
 */
async function runBacktest() {
  const pending = activeTrades.filter(t => t.status === 'active');
  if (!pending.length) {
    log.system('Backtest: không có lệnh active cần kiểm tra');
    return { checked: 0, closed: 0 };
  }

  log.system(`Backtest bắt đầu: ${pending.length} lệnh active cần kiểm tra`);
  let closed = 0;

  for (const trade of pending) {
    const fromMs = new Date(trade.recommendedAt).getTime();
    const toMs   = Date.now();
    const hoursAgo = ((toMs - fromMs) / 3600000).toFixed(1);

    log.system(`Backtest ${trade.symbol} ${trade.direction}: fetch klines (~${hoursAgo}h)`);

    let candles;
    try {
      candles = await fetchKlines(trade.symbol, fromMs, toMs);
      log.system(`Backtest ${trade.symbol}: ${candles.length} nến 15m`);
    } catch (e) {
      log.warn(`Backtest: lỗi fetch klines ${trade.symbol}`, { error: e.message });
      continue;
    }

    const result = scanForHit(trade, candles);
    if (!result) {
      log.system(`Backtest ${trade.symbol}: chưa chạm TP/SL — vẫn đang active`);
      continue;
    }

    closed++;
    trade.status   = result.hit === 'TP' ? 'tp_hit' : 'sl_hit';
    trade.closedAt = result.hitAt;
    saveTrades();

    const { rawPct, netPct, feeImpactPct } = calcPnl(trade.entryPrice, result.hitPrice, trade.direction, trade.leverage);
    const isWin   = result.hit === 'TP';
    const netSign = netPct >= 0 ? '+' : '';
    recordTradeResult({ trade, exitReason: result.hit === 'TP' ? 'tp' : 'sl', result: rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven', closePrice: result.hitPrice, pnlPct: rawPct });
    const duration = result.hitAt - new Date(trade.recommendedAt);
    const levLine  = trade.leverage
      ? `⚡ x${trade.leverage} → vốn thực: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n`
      : '';
    const recStr  = new Date(trade.recommendedAt).toLocaleString('vi-VN', {
      timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
    });
    const hitStr  = result.hitAt.toLocaleString('vi-VN', {
      timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
    });

    log.trade(`[BACKTEST] ${result.hit} ${trade.symbol} ${trade.direction}`, {
      rawPct: rawPct.toFixed(2), netPct: netPct.toFixed(2), hitPrice: result.hitPrice, durationMs: duration,
    });

    await sendMessages([
      `${isWin ? '🏆' : '💥'} <b>[BACKTEST] ${isWin ? 'CHỐT LỜI' : 'DÍNH SL'} — ${trade.symbol} ${trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT'}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}</b>\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `💰 Vào lệnh:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
      `${isWin ? '🎯 Chốt lời' : '🛑 Cắt lỗ'}:  <code>${fmtPrice(result.hitPrice)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
      levLine +
      `\n⌛ Giữ lệnh:  <b>${fmtDuration(duration)}</b>\n` +
      `📅 <i>${recStr} → ${hitStr}</i>\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `<i>📊 Dữ liệu nến 15m từ Binance Futures</i>`,
    ]).catch(e => log.error('Backtest alert lỗi', { error: e.message }));
  }

  log.system(`Backtest hoàn thành: ${pending.length} kiểm tra, ${closed} lệnh đã đóng, ${pending.length - closed} còn active`);
  return { checked: pending.length, closed };
}

// ─── Mark price WebSocket — real-time SL monitor ─────────────────────────────

/**
 * Mở WebSocket mark price cho symbol. Check TP1/TP2/SL real-time (~3s).
 * TP final không check ở đây — do Binance LIMIT order + user data stream xử lý.
 * Tự reconnect nếu mất kết nối và vẫn còn lệnh active.
 */
function _doRebuildCombinedMpWs() {
  if (_combinedMpWs) {
    const oldWs = _combinedMpWs;
    _combinedMpWs = null;
    try { oldWs.removeAllListeners(); oldWs.terminate(); } catch {}
  }

  const symbols = [..._combinedMpSymbols];
  if (!symbols.length) return;

  const streams = symbols.map(s => `${s.toLowerCase()}usdt@markPrice`).join('/');
  // Binance Futures public market streams dùng endpoint /market/stream (đồng bộ pp369/stream.js; /stream cũ mở im lặng không trả dữ liệu)
  const ws = new WebSocket(`wss://fstream.binance.com/market/stream?streams=${streams}`);
  _combinedMpWs = ws;
  log.system(`Mark price WS: combined stream [${symbols.join(',')}]`);

  ws.on('message', async (raw) => {
    let streamData;
    try { const d = JSON.parse(raw.toString()); streamData = d.data || d; } catch { return; }
    const rawSym    = (streamData.s || '').toUpperCase();
    const symbol    = rawSym.endsWith('USDT') ? rawSym.slice(0, -4) : rawSym;
    const markPrice = parseFloat(streamData.p);
    if (!symbol || !markPrice || isNaN(markPrice)) return;

    _lastMarkPrices[symbol] = markPrice;

    // ─── Tích hợp Phase 4: Real-time BTC Flash Guard 0ms ───────────────
    if (symbol === 'BTC') {
      try {
        const btcFlashGuard = require('./btcFlashGuard');
        btcFlashGuard.processBtcTick(markPrice);
      } catch (_) {}
    }

    // ─── Tích hợp AI Pre-Fill Cancel (2-Strike, real-time ~3s) & Bounce Cancel cho pending Limit orders ─────────
    try {
      const { checkBounceCancel } = require('./bounceCancel');
      const pendingLimits = activeTrades.filter(t => t.status === 'active' && !t.entryFilled && t.symbol === symbol);
      for (const pTrade of pendingLimits) {
        if (pTrade.binanceEntryOrderId) {
          checkAndRunPreFillCancel(pTrade, markPrice).catch(e =>
            log.warn(`[WS PreFillCancel] Lỗi ${symbol}: ${e.message}`)
          );
        }
        if (pTrade.status !== 'active') continue;
        const { shouldCancel, reason } = checkBounceCancel(pTrade, markPrice);
        if (shouldCancel) {
          log.warn(`[TradeMonitor] Bounce Cancel: Hủy lệnh LIMIT ${symbol} vì nảy mốc: ${reason}`);
          pTrade.status = 'canceled';
          pTrade.closedAt = new Date();
          pTrade.cancelReason = 'bounce_cancel';
          saveTrades();
          _wsBroadcast('trades', activeTrades.filter(t => t.status === 'active'));
          if (binanceTrader.isEnabled() && pTrade.binanceEntryOrderId) {
            binanceTrader.cancelEntryOrder(pTrade).catch(() => {});
          }
        }
      }
    } catch (_) {}

    // ─── Tích hợp Phase 5: Cập nhật giá cho Shadow Tracker ────────────────
    try {
      const shadowTracker = require('./shadowTracker');
      shadowTracker.updateShadowPrices({ [symbol]: markPrice });
    } catch (_) {}

    // Giữ kết nối WS cho cả lệnh pending (!entryFilled) để Bounce Cancel 0ms chạy liên tục, tránh thrashing rebuild
    const hasAnyActiveForSym = activeTrades.some(t => t.status === 'active' && t.symbol === symbol);
    if (!hasAnyActiveForSym) {
      _combinedMpSymbols.delete(symbol);
      clearTimeout(_combinedMpRebuildTimer);
      _combinedMpRebuildTimer = setTimeout(_doRebuildCombinedMpWs, 500);
      return;
    }

    const trades = activeTrades.filter(t => t.status === 'active' && t.entryFilled && t.symbol === symbol);
    if (trades.length === 0) return;

    for (const trade of trades) {
      const isLong   = trade.direction === 'LONG';
      const dirLabel = isLong ? '🟢 LONG' : '🔴 SHORT';

      // ── MFE tracking ─────────────────────────────────────────────────────
      if (trade.entryPrice) {
        const mfePct = isLong
          ? (markPrice - trade.entryPrice) / trade.entryPrice * 100
          : (trade.entryPrice - markPrice) / trade.entryPrice * 100;
        if (mfePct > (trade.mfePct || 0)) {
          trade.mfePct   = mfePct;
          trade.mfePrice = markPrice;
        }
      }

      // ── Đồng bộ bot-h4: BE @ 50% TP + Williams Fractal H1/M15 Trailing SL (real-time, throttled 20s/symbol) ──
      // Bỏ qua nếu giá đã chạm/vượt TP hoặc SL (vị thế đã/sắp đóng trên sàn, tránh lỗi -4509)
      const tpHitWs = trade.targetPrice != null && (isLong ? markPrice >= trade.targetPrice : markPrice <= trade.targetPrice);
      const slHit   = trade.slPrice != null && (isLong ? markPrice <= trade.slPrice : markPrice >= trade.slPrice);
      if (!tpHitWs && !slHit && !trade._fractalUpdating) {
        trade._fractalUpdating = true;
        checkAndApplyFractalTrailingSL(trade, markPrice)
          .catch(e => log.warn(`[WS FractalTrailing] Lỗi ${symbol}: ${e.message}`))
          .finally(() => { trade._fractalUpdating = false; });
      }
      // ── Đồng bộ bot-h4: M15 Panic Escape (throttled 45s/lệnh, chỉ khi chưa dời BE & chưa kích hoạt) ──
      if (!tpHitWs && !slHit && !trade.isPanicEscape && !trade.slMovedToBreakeven && !_m15PanicEscapeInFlight.has(trade.id)) {
        const nowWs = Date.now();
        if (!trade._lastM15VolCheck || (nowWs - trade._lastM15VolCheck >= 45_000)) {
          checkAndApplyM15PanicEscape(trade, markPrice)
            .catch(e => log.warn(`[WS M15 Panic Escape] Lỗi ${symbol}: ${e.message}`));
        }
      }

      // ── SL hit → đóng vị thế ─────────────────────────────────────────────
      if (!slHit) continue;

      // Nếu đã có Hard STOP_MARKET SL trên sàn, chỉ bắn client-side MARKET close khi markPrice xuyên qua SL >= 0.25%
      // (tránh race điều kiện với STOP_MARKET của sàn Binance)
      const farPastSl = isLong ? (markPrice <= trade.slPrice * 0.9975) : (markPrice >= trade.slPrice * 1.0025);
      if (trade.binanceSlOrderId && !farPastSl) continue;

      trade.status   = 'sl_hit';
      trade.closedAt = new Date();
      saveTrades();

      log.trade(`WS SL hit ${symbol} — mark=${fmtPrice(markPrice)}, sl=${fmtPrice(trade.slPrice)}`);

      if (binanceTrader.isEnabled()) {
        if (trade.binanceQty && (!trade.binanceSlOrderId || farPastSl)) {
          binanceTrader.placeMarketClose(trade).catch(e =>
            log.error(`WS SL: MARKET close thất bại ${symbol}`, { error: e.message })
          );
        }
        await bracketManager.autoCleanOppositeOrder({ client: binanceTrader, sym: trade.symbol, filledType: 'SL', meta: trade });
      }

      const closePrice = trade.slPrice;
      const { rawPct, netPct, feeImpactPct } = calcPnl(trade.entryPrice, closePrice, trade.direction, trade.leverage);
      trade.mfePct   = trade.mfePct   || 0;
      trade.mfePrice = trade.mfePrice || trade.entryPrice;
      const isProtectedTrailingExit = (trade.slMovedToBreakeven || trade.fractalTrailingActive) && rawPct >= -0.35;
      const wsSlResult = isProtectedTrailingExit
        ? (rawPct > 0.15 ? 'win' : 'breakeven')
        : (rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven');
      recordTradeResult({ trade, exitReason: 'sl', result: wsSlResult, closePrice, pnlPct: rawPct });

      const netSign  = netPct >= 0 ? '+' : '';
      const recDate  = trade.recommendedAt instanceof Date ? trade.recommendedAt : new Date(trade.recommendedAt || Date.now());
      const duration = Math.max(0, trade.closedAt - recDate);
      const startStr = recDate.toLocaleString('vi-VN', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
      const endStr   = trade.closedAt.toLocaleString('vi-VN', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
      const leverageLine = trade.leverage
        ? `⚡ x${trade.leverage} → vốn thực: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n`
        : '';
      const mfeLine = (!isProtectedTrailingExit && trade.mfePct > 0.05)
        ? `📈 Cao nhất: <code>${fmtPrice(trade.mfePrice)}</code>  <b>+${trade.mfePct.toFixed(2)}%</b>\n`
        : '';

      const wsTitle = isProtectedTrailingExit
        ? `🌊 <b>${rawPct > 0.15 ? 'CHỐT LÃI TRAILING SL' : 'HÒA VỐN BREAKEVEN'} — ${symbol} ${dirLabel}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}</b>\n`
        : `💥 <b>DÍNH SL — ${symbol} ${dirLabel}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}</b>\n`;
      sendMessages([
        wsTitle +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Vào lệnh:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
        `${isProtectedTrailingExit ? '🔒 Đóng SL' : '🛑 Cắt lỗ'}:   <code>${fmtPrice(closePrice)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
        leverageLine +
        mfeLine +
        `\n⌛ Giữ lệnh:  <b>${fmtDuration(duration)}</b>\n` +
        `📅 <i>${startStr} → ${endStr}</i>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `<i>⚡ Real-time mark price</i>`,
      ]).catch(() => {});
    }

    // Broadcast ALL active trades to dashboard WS
    if (_wsPushFns.length) {
      const allFilled = activeTrades.filter(t => t.status === 'active' && t.entryFilled);
      const items = allFilled.map(t => {
        const mp = _lastMarkPrices[t.symbol];
        if (mp == null) return null;
        const isLong = t.direction === 'LONG';
        const rawPct = t.entryPrice
          ? (isLong ? (mp - t.entryPrice) / t.entryPrice * 100
                    : (t.entryPrice - mp) / t.entryPrice * 100)
          : null;
        const range = (t.targetPct ?? 0) + (t.slPct ?? 0);
        const progress = rawPct != null && range > 0
          ? Math.max(0, Math.min(100, (rawPct + (t.slPct ?? 0)) / range * 100)) : 50;
        return {
          id: t.id,
          currentPrice: mp,
          unrealizedPct: rawPct != null ? parseFloat(rawPct.toFixed(3)) : null,
          progress: parseFloat(progress.toFixed(1)),
        };
      }).filter(Boolean);
      if (items.length) _wsBroadcast('price', items);
    }
  });

  ws.on('close', () => {
    if (_combinedMpWs !== ws) return; // Chống Zombie WS: bỏ qua event close từ socket cũ đã thay thế
    _combinedMpWs = null;
    if (_combinedMpSymbols.size > 0) {
      log.warn('Mark price WS: mất kết nối — reconnect sau 5s');
      setTimeout(_doRebuildCombinedMpWs, 5000);
    }
  });

  ws.on('error', (err) => {
    log.warn('Mark price WS: lỗi combined stream', { error: err.message });
  });
}

function ensureMarkPriceWS(symbol) {
  if (_combinedMpSymbols.has(symbol)) return;
  _combinedMpSymbols.add(symbol);
  clearTimeout(_combinedMpRebuildTimer);
  _combinedMpRebuildTimer = setTimeout(_doRebuildCombinedMpWs, 500);
}

// ─── Binance WebSocket fill handler ──────────────────────────────────────────

/**
 * Đăng ký callback với binanceStream để nhận mọi event ORDER_TRADE_UPDATE (FILLED).
 * Xử lý 4 loại fill: entry, TP, SL, và đóng thủ công.
 * Hàm này phải gọi 1 lần duy nhất khi khởi động (trước startStream).
 */
function initBinanceStream() {
  binanceStream.onEntryFill(async ({ orderId, symbol, avgPrice, side, reduceOnly, algoId, orderType }) => {

    // ── Entry fill ──────────────────────────────────────────────────────────────
    const trade = activeTrades.find(
      t => t.status === 'active' &&
        (String(t.binanceEntryOrderId) === String(orderId) || (!t.binanceEntryOrderId && t.symbol === symbol && !t.entryFilled)) &&
        !t.entryFilled
    );
    if (trade) {
      trade.entryFilled = true;
      trade.filledAt = Date.now();
      trade._placingBracket = true;
      try { require('./bounceCancel').untrackLimit(trade.symbol, trade.targetLevel || trade.entryPrice); } catch (_) {}

      // Đồng bộ giá entry thực tế & mốc BE 50% TP (cơ chế chuẩn — bỏ TP1/TP2 cũ)
      if (avgPrice > 0) {
        trade.entryPrice = avgPrice;
        if (trade.targetPrice) {
          const isLong = trade.direction === 'LONG';
          const bePct = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
          const beDist = Math.abs(trade.targetPrice - avgPrice) * bePct;
          const prec   = avgPrice >= 100 ? 2 : (avgPrice >= 1 ? 4 : 6);
          trade.beTriggerPrice = parseFloat((isLong ? avgPrice + beDist : avgPrice - beDist).toFixed(prec));
          trade.targetPct = parseFloat((Math.abs(trade.targetPrice - avgPrice) / avgPrice * 100).toFixed(2));
        }
        if (trade.slPrice) {
          trade.slPct = parseFloat((Math.abs(trade.slPrice - avgPrice) / avgPrice * 100).toFixed(2));
        }
      }

      saveTrades();
      ensureMarkPriceWS(trade.symbol);
      log.trade(`WS: entry fill ${trade.symbol} ${trade.direction} orderId=${orderId} avgPrice=${avgPrice}`);

      // Đặt cặp bảo vệ kép On-Exchange Dual Bracket (LIMIT TP & Hard STOP_MARKET SL) trên Binance
      try {
        await bracketManager.placeDualBracket({
          client: binanceTrader,
          sym: trade.symbol,
          side: trade.direction === 'LONG' ? 'BUY' : 'SELL',
          qty: trade.binanceQty,
          entryPrice: avgPrice > 0 ? avgPrice : trade.entryPrice,
          targetPrice: trade.targetPrice,
          slPrice: trade.slPrice,
          meta: trade,
        }).catch(e => {
          log.warn(`WS: đặt Dual Bracket thất bại ${trade.symbol}`, { error: e.message });
          return null;
        });
      } finally {
        trade._placingBracket = false;
      }

      saveTrades();
      const dirLabel = trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
      const tpStr = trade.binanceTpOrderId ? `🎯 TP sàn đã đặt:  <code>#${trade.binanceTpOrderId}</code>  tại  <code>${fmtPrice(trade.targetPrice)}</code>\n` : `⚠️ TP đặt thất bại — kiểm tra ngay!\n`;
      const slStr = trade.binanceSlOrderId ? `🛑 SL sàn đã đặt:  <code>#${trade.binanceSlOrderId}</code>  tại  <code>${fmtPrice(trade.slPrice)}</code>\n` : `⚠️ SL đặt thất bại — kiểm tra ngay!\n`;
      sendMessages([
        `🎯 <b>ENTRY FILL (Dual Bracket) — ${trade.symbol} ${dirLabel} ⚡x${trade.leverage || 10}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `💹 Fill tại:   <code>${fmtPrice(avgPrice)}</code>\n` +
        tpStr + slStr +
        `<i>⚡ Cặp lệnh TP/SL đã treo trực tiếp trên Binance (BE @ ${process.env.BE_TRIGGER_TP_PCT || 50}% TP + Fractal H1/M15)</i>`,
      ], 1500, NEWS_CHAT_ID).catch(() => {});
      return;
    }

    // ── TP fill: LIMIT TP tại targetPrice → vị thế đóng ─────────────────────────
    const tpTrade = activeTrades.find(
      t => t.status === 'active' && String(t.binanceTpOrderId) === String(orderId)
    );
    if (tpTrade) {
      // Đổi status đồng bộ TRƯỚC khi await để ngăn markPrice WS / polling đóng trùng lần 2
      tpTrade.status   = 'tp_hit';
      tpTrade.closedAt = new Date();
      saveTrades();
      await bracketManager.autoCleanOppositeOrder({ client: binanceTrader, sym: tpTrade.symbol, filledType: 'TP', meta: tpTrade });
      saveTrades();
      const fillPx   = avgPrice > 0 ? avgPrice : tpTrade.targetPrice;
      const dirLabel = tpTrade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
      const { rawPct, netPct, feeImpactPct } = calcPnl(tpTrade.entryPrice, fillPx, tpTrade.direction, tpTrade.leverage);
      const isPanicEscapeBe = Boolean(tpTrade.isPanicEscape) && Math.abs(rawPct) <= 0.25;
      log.trade(`WS: ${isPanicEscapeBe ? 'Panic Escape BE' : 'TP'} fill ${tpTrade.symbol} — vị thế đã đóng`);
      recordTradeResult({
        trade: tpTrade,
        exitReason: isPanicEscapeBe ? 'panic_escape_be' : 'tp',
        result: isPanicEscapeBe ? 'breakeven' : (rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven'),
        closePrice: fillPx,
        pnlPct: rawPct,
      });
      sendMessages([
        `${isPanicEscapeBe ? '🛡️ <b>THOÁT HIỂM HÒA VỐN (Binance)' : '🏆 <b>CHỐT LỜI (Binance)'} — ${tpTrade.symbol} ${dirLabel}${tpTrade.leverage ? ` ⚡x${tpTrade.leverage}` : ''}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Entry:    <code>${fmtPrice(tpTrade.entryPrice)}</code>\n` +
        `🎯 TP fill:  <code>${fmtPrice(fillPx)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>${tpTrade.leverage ? `  <i>(vốn ${netPct >= 0 ? '+' : ''}${netPct.toFixed(1)}%,  phí -${feeImpactPct.toFixed(2)}%)</i>` : ''}\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `<i>${isPanicEscapeBe ? 'Đã đón nhịp hồi thoát hàng an toàn theo M15 Panic Escape' : 'Vị thế tự đóng tại TP trên Binance'}</i>`,
      ], 1500, NEWS_CHAT_ID).catch(() => {});
      return;
    }

    // ── SL fill: STOP_MARKET kích hoạt → vị thế đóng ───────────────────────────
    const slTrade = activeTrades.find(
      t => t.status === 'active' && (
        String(t.binanceSlOrderId) === String(orderId) ||
        (algoId && String(t.binanceSlOrderId) === String(algoId)) ||
        (orderType === 'STOP_MARKET' && t.symbol === symbol)
      )
    );
    if (slTrade) {
      // Đổi status đồng bộ TRƯỚC khi await để ngăn markPrice WS / polling đóng trùng lần 2
      slTrade.status   = 'sl_hit';
      slTrade.closedAt = new Date();
      saveTrades();
      await bracketManager.autoCleanOppositeOrder({ client: binanceTrader, sym: slTrade.symbol, filledType: 'SL', meta: slTrade });
      saveTrades();
      const fillPx   = avgPrice > 0 ? avgPrice : slTrade.slPrice;
      const dirLabel = slTrade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
      const { rawPct, netPct, feeImpactPct } = calcPnl(slTrade.entryPrice, fillPx, slTrade.direction, slTrade.leverage);
      const isProtectedExit = (slTrade.slMovedToBreakeven || slTrade.fractalTrailingActive) && rawPct >= -0.35;
      const slResult = isProtectedExit
        ? (rawPct > 0.15 ? 'win' : 'breakeven')
        : (rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven');
      const netSign  = netPct >= 0 ? '+' : '';
      const recDate  = slTrade.recommendedAt instanceof Date ? slTrade.recommendedAt : new Date(slTrade.recommendedAt || Date.now());
      const duration = Math.max(0, slTrade.closedAt - recDate);
      const startStr = recDate.toLocaleString('vi-VN', {
        timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
      });
      const endStr   = slTrade.closedAt.toLocaleString('vi-VN', {
        timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
      });
      const leverageLine = slTrade.leverage
        ? `⚡ x${slTrade.leverage} → vốn thực: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n`
        : '';
      const mfeLine = (!isProtectedExit && (slTrade.mfePct || 0) > 0.05)
        ? `📈 Cao nhất: <code>${fmtPrice(slTrade.mfePrice)}</code>  <b>+${slTrade.mfePct.toFixed(2)}%</b>\n`
        : '';
      log.trade(`WS: SL fill ${slTrade.symbol} — vị thế đã đóng tại ${fillPx} (${slResult})`);
      recordTradeResult({ trade: slTrade, exitReason: 'sl', result: slResult, closePrice: fillPx, pnlPct: rawPct });
      const titleLine = isProtectedExit
        ? `🌊 <b>${rawPct > 0.15 ? 'CHỐT LÃI TRAILING SL' : 'HÒA VỐN BREAKEVEN'} (Binance) — ${slTrade.symbol} ${dirLabel}${slTrade.leverage ? ` ⚡x${slTrade.leverage}` : ''}</b>\n`
        : `💥 <b>DÍNH SL (Binance) — ${slTrade.symbol} ${dirLabel}${slTrade.leverage ? ` ⚡x${slTrade.leverage}` : ''}</b>\n`;
      sendMessages([
        titleLine +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Entry:    <code>${fmtPrice(slTrade.entryPrice)}</code>\n` +
        `${isProtectedExit ? '🔒 Đóng SL' : '🛑 SL fill'}:  <code>${fmtPrice(fillPx)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
        leverageLine +
        mfeLine +
        `⌛ Giữ lệnh: <b>${fmtDuration(duration)}</b>  —  <i>${startStr} → ${endStr}</i>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `<i>${isProtectedExit ? `✅ Bảo vệ bởi ${slTrade.fractalTf || `BE ${process.env.BE_TRIGGER_TP_PCT || 50}% TP`} Trailing SL` : 'Vị thế tự đóng tại SL trên Binance'}</i>`,
      ], 1500, NEWS_CHAT_ID).catch(() => {});
      return;
    }

    // ── Manual close: fill ngược chiều (closingSide / reduceOnly) không thuộc order bot → kiểm tra position thật trước khi đóng ──
    const manualTrade = activeTrades.find(t => {
      if (t.status !== 'active' || !t.entryFilled || !t.binanceEntryOrderId) return false;
      if (t.symbol !== symbol) return false;
      // Bỏ qua nếu lệnh đang được đóng Market / chốt từng phần từ Dashboard, Telegram `/close` hoặc Wave Harvest (tránh xử lý trùng 2 lần)
      if (_manualCloseInFlight.has(t.symbol) || t._closingMarket || t._partialClosing) return false;
      const closingSide = t.direction === 'LONG' ? 'SELL' : 'BUY';
      // Bỏ qua lệnh bồi thêm cùng chiều (scale-in) không phải reduceOnly
      if (!reduceOnly && side && side !== closingSide) return false;
      const isOurOrder = String(orderId) === String(t.binanceEntryOrderId) ||
                         String(orderId) === String(t.binanceTpOrderId)   ||
                         String(orderId) === String(t.binanceSlOrderId)   ||
                         (algoId && String(algoId) === String(t.binanceSlOrderId));
      return !isOurOrder;
    });
    if (manualTrade) {
      const t = manualTrade;
      // Kiểm tra position thực tế trên sàn: nếu vẫn còn vị thế -> chỉ là chốt lời 1 phần (partial close), KHÔNG hủy TP/SL!
      const remainAmt = await binanceTrader.getPositionAmt(t.symbol).catch(() => null);
      if (remainAmt !== null && Math.abs(remainAmt) > 0) {
        t.binanceQty = Math.abs(remainAmt);
        saveTrades();
        log.trade(`WS: ${t.symbol} partial close thủ công — còn lại qty=${t.binanceQty}, giữ nguyên theo dõi & TP/SL`);
        return;
      }

      t.status   = 'manual_close';
      t.closedAt = new Date();
      saveTrades();

      if (t.binanceTpOrderId) {
        binanceTrader.cancelOrderById(t.symbol, t.binanceTpOrderId).catch(() => {});
        t.binanceTpOrderId = null;
      }
      if (t.binanceSlOrderId) {
        binanceTrader.cancelAlgoOrderById(t.symbol, t.binanceSlOrderId).catch(() => {});
        t.binanceSlOrderId = null;
      }
      saveTrades();

      const fillPx   = avgPrice > 0 ? avgPrice : t.entryPrice;
      const isLong   = t.direction === 'LONG';
      const dirLabel = isLong ? '🟢 LONG' : '🔴 SHORT';
      const { rawPct, netPct, feeImpactPct } = calcPnl(t.entryPrice, fillPx, t.direction, t.leverage);
      const netSign  = netPct >= 0 ? '+' : '';
      const recDate  = t.recommendedAt instanceof Date ? t.recommendedAt : new Date(t.recommendedAt || Date.now());
      const duration = Math.max(0, t.closedAt - recDate);
      const startStr = recDate.toLocaleString('vi-VN', {
        timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
      });
      const endStr   = t.closedAt.toLocaleString('vi-VN', {
        timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
      });

      // Khoảng cách từ giá đóng đến TP / SL hiện tại (tính theo % entry)
      const toTpPct   = isLong
        ? (t.targetPrice - fillPx) / t.entryPrice * 100
        : (fillPx - t.targetPrice) / t.entryPrice * 100;
      const fromSlPct = isLong
        ? (fillPx - t.slPrice) / t.entryPrice * 100
        : (t.slPrice - fillPx) / t.entryPrice * 100;

      const leverageLine = t.leverage
        ? `⚡ x${t.leverage} → vốn thực: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n`
        : '';
      const mfeLine = (t.mfePct || 0) > 0.05
        ? `📈 Cao nhất: <code>${fmtPrice(t.mfePrice)}</code>  <b>+${t.mfePct.toFixed(2)}%</b>\n`
        : '';
      const slLabel = t.slMovedToBreakeven ? `${fmtPrice(t.slPrice)}  <i>(Risk-Free BE)</i>` : fmtPrice(t.slPrice);

      log.trade(`WS: manual close ${t.symbol} ${t.direction} fillPx=${fillPx} rawPct=${rawPct.toFixed(2)}%`);
      recordTradeResult({ trade: t, exitReason: 'manual_close', result: rawPct > 0 ? 'win' : rawPct < 0 ? 'loss' : 'breakeven', closePrice: fillPx, pnlPct: rawPct });

      const manualEntryTag = t.manualEntry ? `  <i>(thủ công)</i>` : '';
      const tpSlLines = t.manualEntry
        ? (t.targetPrice ? `🎯 TP:        <code>${fmtPrice(t.targetPrice)}</code>` + (toTpPct > 0.01 ? `  <i>[còn ${toTpPct.toFixed(2)}%]</i>` : `  <i>[đã qua TP]</i>`) + `\n` : '') +
          (t.slPrice ? `🛑 SL:        <code>${slLabel}</code>` + (fromSlPct > 0.01 ? `  <i>[cách ${fromSlPct.toFixed(2)}%]</i>` : `  <i>[dưới SL]</i>`) + `\n` : '')
        : `🎯 TP (AI):   <code>${fmtPrice(t.targetPrice)}</code>  (+${t.targetPct}%)` +
          (toTpPct > 0.01 ? `  <i>[chưa đạt — còn ${toTpPct.toFixed(2)}%]</i>` : `  <i>[đã qua TP]</i>`) + `\n` +
          `🛑 SL hiện:   <code>${slLabel}</code>` +
          (fromSlPct > 0.01 ? `  <i>[cách ${fromSlPct.toFixed(2)}%]</i>` : `  <i>[dưới SL]</i>`) + `\n`;
      sendMessages([
        `🔒 <b>ĐÓNG THỦ CÔNG — ${t.symbol} ${dirLabel}${t.leverage ? ` ⚡x${t.leverage}` : ''}${manualEntryTag}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Entry:     <code>${fmtPrice(t.entryPrice)}</code>\n` +
        `📤 Đóng tại:  <code>${fmtPrice(fillPx)}</code>  <b>${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(2)}%</b>\n` +
        leverageLine +
        mfeLine +
        `\n` +
        tpSlLines +
        `\n` +
        `⌛ Giữ lệnh:  <b>${fmtDuration(duration)}</b>  —  <i>${startStr} → ${endStr}</i>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `<i>🤖 Bot đã hủy theo dõi lệnh này</i>`,
      ], 1500, NEWS_CHAT_ID).catch(() => {});
    }

    // ── Manual entry: fill không thuộc bot + không phải reduce-only → vị thế mới thủ công ──
    if (!reduceOnly) {
      const known = activeTrades.some(
        t => String(orderId) === String(t.binanceEntryOrderId) ||
             String(orderId) === String(t.binanceTpOrderId)    ||
             String(orderId) === String(t.binanceSlOrderId)
      );
      if (!known) {
        log.trade(`WS: manual entry ${symbol} #${orderId} — gọi syncManualPositions`);
        syncManualPositions('ws').catch(e => log.warn('syncManualPositions từ WS lỗi', { error: e.message }));
      }
    }
  });

  // ── TP order bị cancel thủ công → xóa tpOrderId để recovery đặt lại ──────────
  binanceStream.onOrderCancel(({ orderId, symbol }) => {
    const trade = activeTrades.find(
      t => t.status === 'active' && t.entryFilled && String(t.binanceTpOrderId) === String(orderId)
    );
    if (!trade) return;
    // Bỏ qua khi chính bot đang chủ động hủy TP để đóng Market hoặc chốt từng phần (tránh báo giả "TP bị hủy thủ công")
    if (_manualCloseInFlight.has(trade.symbol) || trade._closingMarket || trade._partialClosing) return;
    log.warn(`WS: TP order #${orderId} bị hủy thủ công (${symbol}) — sẽ thử đặt lại`);
    trade.binanceTpOrderId = null;
    // Xóa recovery cooldown để recovery có thể chạy lại ngay trên poll tiếp theo
    _slTpRecoveryAt.delete(String(trade.binanceEntryOrderId));
    _slTpRecoveryAt.delete(`manual_tp_${trade.id}`);
    saveTrades();
    const dirLabel = trade.direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
    sendMessages([
      `⚠️ <b>TP BỊ HỦY — ${trade.symbol} ${dirLabel}</b>\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `TP order #${orderId} bị hủy trên Binance.\n` +
      `Bot sẽ tự đặt lại TP trong vài giây...`,
    ], 1500, NEWS_CHAT_ID).catch(() => {});
  });
}

// Cập nhật TP/SL cho một lệnh (dùng bởi dashboard API)
function updateActiveTrade(id, fields) {
  const trade = activeTrades.find(t => t.id === id);
  if (!trade) return null;

  if ('targetPrice' in fields) {
    trade.targetPrice = fields.targetPrice != null ? parseFloat(fields.targetPrice) || null : null;
    if (trade.targetPrice && trade.entryPrice) {
      trade.targetPct = parseFloat((Math.abs(trade.targetPrice - trade.entryPrice) / trade.entryPrice * 100).toFixed(2));
    }
  }
  if ('slPrice' in fields) {
    trade.slPrice = fields.slPrice != null ? parseFloat(fields.slPrice) || null : null;
    if (trade.slPrice && trade.entryPrice) {
      trade.slPct = parseFloat((Math.abs(trade.slPrice - trade.entryPrice) / trade.entryPrice * 100).toFixed(2));
    }
  }
  if ('tp1Price' in fields) trade.tp1Price = fields.tp1Price != null ? parseFloat(fields.tp1Price) || null : null;
  if ('tp2Price' in fields) trade.tp2Price = fields.tp2Price != null ? parseFloat(fields.tp2Price) || null : null;

  saveTrades();
  log.trade(`Dashboard update TP/SL: ${trade.symbol} TP=${trade.targetPrice ?? '—'} SL=${trade.slPrice ?? '—'}`);
  return { ok: true };
}

// Xóa một lệnh khỏi activeTrades (gọi từ dashboard API hoặc bot)
async function removeActiveTrade(id) {
  const trade = activeTrades.find(t => String(t.id) === String(id));
  if (!trade) return { ok: false, error: 'Trade not found' };

  if (binanceTrader.isEnabled()) {
    if (trade.binanceEntryOrderId && !trade.entryFilled) {
      await binanceTrader.cancelEntryOrder(trade).catch(() => {});
    }
    if (trade.binanceTpOrderId) {
      await binanceTrader.cancelOrderById(trade.symbol, trade.binanceTpOrderId).catch(() => {});
    }
    if (trade.binanceSlOrderId) {
      await binanceTrader.cancelAlgoOrderById(trade.symbol, trade.binanceSlOrderId).catch(() => {});
    }
  }

  trade.status = 'canceled';
  trade.closedAt = new Date();
  trade.cancelReason = 'dashboard_user_removed';

  const idx = activeTrades.indexOf(trade);
  if (idx !== -1) {
    activeTrades.splice(idx, 1);
  }

  saveTrades();
  log.trade(`Dashboard xóa trade: #${trade.id} (${trade.symbol} ${trade.direction})`);
  return { ok: true, id: trade.id, symbol: trade.symbol };
}

const _manualCloseInFlight = new Set();

/**
 * Đóng 1 vị thế đang mở bằng lệnh MARKET (reduceOnly) và hủy toàn bộ TP/SL còn lại.
 * Dùng chung cho nút "⚡ Đóng Market" trên Dashboard và lệnh Telegram `/close <COIN>`.
 */
async function closeTradeMarket({
  id = null,
  symbol = null,
  source = 'dashboard',
  silent = false,
  trader = binanceTrader,
  bracket = bracketManager,
  tradesList = activeTrades,
  skipSave = false,
  skipRecord = false,
} = {}) {
  const cleanSym = symbol
    ? String(symbol).toUpperCase().replace(/USDT$/i, '').replace(/[^A-Z0-9]/g, '')
    : '';
  const list = Array.isArray(tradesList) ? tradesList : activeTrades;
  let trade = null;
  if (id != null && String(id).trim() !== '') {
    trade = list.find(t => t.status === 'active' && String(t.id) === String(id)) || null;
  }
  if (!trade && cleanSym) {
    trade = list.find(t => t.status === 'active' && t.symbol === cleanSym) || null;
  }

  const targetSym = cleanSym || trade?.symbol || '';
  if (!targetSym) {
    return { ok: false, error: 'Thiếu symbol hoặc id lệnh cần đóng' };
  }

  if (_manualCloseInFlight.has(targetSym)) {
    return { ok: false, error: `Đang xử lý đóng Market cho ${targetSym}, vui lòng chờ giây lát` };
  }
  _manualCloseInFlight.add(targetSym);
  if (trade) trade._closingMarket = true;

  try {
    const traderEnabled = Boolean(trader && typeof trader.isEnabled === 'function' && trader.isEnabled());
    let livePos = null;
    if (traderEnabled && typeof trader.getPositionInfo === 'function') {
      livePos = await trader.getPositionInfo(targetSym).catch(() => null);
    }
    const liveAmt = livePos && Number.isFinite(livePos.positionAmt) ? livePos.positionAmt : 0;
    const hasLivePos = Math.abs(liveAmt) > 0;

    // Không dùng Đóng Market cho lệnh LIMIT chưa khớp
    if (trade && trade.entryFilled === false && !hasLivePos) {
      return {
        ok: false,
        error: `${targetSym} đang ở trạng thái lệnh LIMIT chờ khớp — hãy dùng nút "✕ Hủy Limit" thay vì Đóng Market`,
      };
    }

    if (!trade && !hasLivePos) {
      return { ok: false, error: `Không tìm thấy vị thế đang mở cho ${targetSym}` };
    }

    const direction = hasLivePos ? (liveAmt > 0 ? 'LONG' : 'SHORT') : (trade?.direction || 'LONG');
    const qty = hasLivePos ? Math.abs(liveAmt) : Number(trade?.binanceQty || 0);
    const entryPrice = (hasLivePos && livePos.entryPrice > 0)
      ? livePos.entryPrice
      : Number(trade?.entryPrice || 0);
    const leverage = Number(trade?.leverage || 0) || null;

    let orderId = null;
    let avgFillPrice = 0;
    let alreadyClosed = false;

    if (traderEnabled) {
      // 1. Hủy toàn bộ lệnh TP LIMIT & SL Algo đang treo trước khi đóng Market (tránh kẹt reduceOnly / race)
      const metaForClean = trade || { symbol: targetSym };
      if (bracket && typeof bracket.autoCleanOppositeOrder === 'function') {
        await bracket.autoCleanOppositeOrder({
          client: trader,
          sym: targetSym,
          filledType: 'MANUAL',
          meta: metaForClean,
        }).catch(() => {});
      }
      if (typeof trader.getOpenOrders === 'function' && typeof trader.cancelOrderById === 'function') {
        const openOrders = await trader.getOpenOrders(targetSym).catch(() => []);
        for (const o of (Array.isArray(openOrders) ? openOrders : [])) {
          if (o.reduceOnly || o.closePosition) {
            await trader.cancelOrderById(targetSym, o.orderId).catch(() => {});
          }
        }
      }

      // 2. Đặt lệnh MARKET reduceOnly (hoặc ghi nhận đã đóng nếu positionAmt === 0 trên sàn)
      if (livePos && !hasLivePos) {
        alreadyClosed = true;
      } else {
        if (!(qty > 0)) {
          return { ok: false, error: `Không xác định được khối lượng (qty) vị thế ${targetSym} trên Binance` };
        }
        const closeRes = await trader.placeMarketClose(
          { symbol: targetSym, direction, binanceQty: qty },
          { detailed: true }
        );
        if (!closeRes || closeRes.ok === false) {
          return {
            ok: false,
            error: `Đóng Market ${targetSym} thất bại: ${closeRes?.error || 'Lỗi Binance API'}`,
          };
        }
        orderId = closeRes.orderId || null;
        avgFillPrice = Number(closeRes.avgPrice || 0);
        alreadyClosed = Boolean(closeRes.alreadyClosed);
      }
    }

    // 3. Xác định giá đóng chính xác nhất (order avgPrice -> userTrades -> live markPrice -> REST -> entry)
    let closePrice = avgFillPrice > 0 ? avgFillPrice : 0;
    if (!(closePrice > 0) && traderEnabled && typeof trader.getRecentClosingTrades === 'function') {
      const sinceMs = Math.max(0, Date.now() - 120_000);
      const recent = await trader.getRecentClosingTrades(targetSym, direction, sinceMs, qty || null).catch(() => null);
      if (recent && recent.avgPrice > 0) {
        closePrice = recent.avgPrice;
      }
    }
    if (!(closePrice > 0) && _lastMarkPrices[targetSym] > 0) {
      closePrice = _lastMarkPrices[targetSym];
    }
    if (!(closePrice > 0)) {
      const prices = await getPrices([targetSym]).catch(() => ({}));
      if (prices[targetSym] > 0) closePrice = prices[targetSym];
    }
    if (!(closePrice > 0)) {
      closePrice = entryPrice;
    }

    const { rawPct, netPct, feeImpactPct } = (entryPrice > 0 && closePrice > 0)
      ? calcPnl(entryPrice, closePrice, direction, leverage)
      : { rawPct: 0, netPct: 0, feeImpactPct: 0 };
    const pnlUsd = (entryPrice > 0 && closePrice > 0 && qty > 0)
      ? (direction === 'LONG' ? (closePrice - entryPrice) : (entryPrice - closePrice)) * qty
      : null;
    const tradeResult = rawPct > 0.05 ? 'win' : rawPct < -0.05 ? 'loss' : 'breakeven';

    // 4. Cập nhật trạng thái trade, dọn toàn bộ trạng thái theo dõi RAM/WS & lưu lịch sử
    if (trade) {
      trade.status = 'manual_close';
      trade.isClosed = true;
      trade.closedAt = new Date();
      trade.closeReason = `manual_market_${source}`;
      trade.closePrice = closePrice;
      trade.binanceTpOrderId = null;
      trade.binanceSlOrderId = null;
      if (trade.pendingReversalEntry) delete trade.pendingReversalEntry;

      _fillCheckMs.delete(trade.id);
      _pendingReevalInFlight.delete(trade.id);
      if (trade.binanceEntryOrderId) _slTpRecoveryAt.delete(String(trade.binanceEntryOrderId));
      _slTpRecoveryAt.delete(`manual_tp_${trade.id}`);
      try {
        require('./bounceCancel').untrackLimit(targetSym, trade.targetLevel || trade.entryPrice);
      } catch (_) {}

      if (!skipSave) saveTrades();
      if (!skipRecord) {
        recordTradeResult({
          trade,
          exitReason: 'manual_close',
          result: tradeResult,
          closePrice,
          pnlPct: rawPct,
        });
      }
    }

    // Hủy đăng ký Mark Price WebSocket & cache giá nếu không còn lệnh active nào cho symbol này
    const stillHasActive = list.some(t => t.status === 'active' && t.symbol === targetSym);
    if (!stillHasActive) {
      _combinedMpSymbols.delete(targetSym);
      delete _lastMarkPrices[targetSym];
      if (!skipSave) {
        clearTimeout(_combinedMpRebuildTimer);
        _combinedMpRebuildTimer = setTimeout(_doRebuildCombinedMpWs, 200);
      }
    }

    const rawSign = rawPct >= 0 ? '+' : '';
    const netSign = netPct >= 0 ? '+' : '';
    log.trade(`Manual Market Close (${source}): ${targetSym} ${direction} qty=${qty} @ ${fmtPrice(closePrice)}`, {
      entryPrice,
      closePrice,
      rawPct: rawPct.toFixed(2),
      netPct: netPct.toFixed(2),
      pnlUsd: pnlUsd != null ? pnlUsd.toFixed(2) : null,
      orderId,
      alreadyClosed,
    });

    if (!silent && source !== 'telegram') {
      const dirLabel = direction === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
      const levStr = leverage ? ` ⚡x${leverage}` : '';
      const usdStr = pnlUsd != null ? ` (<b>${pnlUsd >= 0 ? '+' : ''}$${pnlUsd.toFixed(2)} USDT</b>)` : '';
      sendMessages([
        `⚡ <b>ĐÓNG LỆNH MARKET (${source.toUpperCase()}) — ${targetSym} ${dirLabel}${levStr}</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Entry:  <code>${fmtPrice(entryPrice)}</code>\n` +
        `⚡ Đóng:   <code>${fmtPrice(closePrice)}</code>  <b>${rawSign}${rawPct.toFixed(2)}%</b>${usdStr}\n` +
        (leverage ? `📊 Vốn thực: <b>${netSign}${netPct.toFixed(1)}%</b>  <i>(phí -${feeImpactPct.toFixed(2)}%)</i>\n` : '') +
        `━━━━━━━━━━━━━━━━\n` +
        `<i>${alreadyClosed ? 'Vị thế đã đóng trên sàn trước đó — đã dọn sạch lệnh dư.' : 'Đã hủy toàn bộ TP/SL & khớp đóng Market (reduceOnly).'}</i>`,
      ]).catch(() => {});
    }

    return {
      ok: true,
      id: trade?.id ?? null,
      symbol: targetSym,
      direction,
      qty,
      leverage,
      entryPrice,
      closePrice,
      rawPct: parseFloat(rawPct.toFixed(2)),
      netPct: parseFloat(netPct.toFixed(2)),
      pnlUsd: pnlUsd != null ? parseFloat(pnlUsd.toFixed(2)) : null,
      orderId,
      alreadyClosed,
    };
  } finally {
    if (trade) delete trade._closingMarket;
    _manualCloseInFlight.delete(targetSym);
  }
}

function forceSyncBrakeOverride() { _forceSyncBrake = true; }

/**
 * Đối chiếu giá khớp đóng thực tế từ Binance userTrades với mốc TP / SL hiện tại của lệnh
 * để tránh gắn nhầm `manual_close` khi lệnh đóng bằng Fractal Trailing SL hoặc Hard SL rồi giá bật lại.
 * @returns {'TP' | 'SL' | null}
 */
function classifySyncCloseByFillPrice(trade, fillPrice) {
  if (!trade || typeof fillPrice !== 'number' || !isFinite(fillPrice) || fillPrice <= 0) return null;
  const isLong = trade.direction === 'LONG';
  const tp = typeof trade.targetPrice === 'number' && trade.targetPrice > 0 ? trade.targetPrice : null;
  const sl = bracketManager.getTightestCurrentSl(trade, isLong) ||
    (typeof trade.slPrice === 'number' && trade.slPrice > 0 ? trade.slPrice : null);

  if (tp) {
    if (isLong ? (fillPrice >= tp * 0.995) : (fillPrice <= tp * 1.005)) {
      return 'TP';
    }
  }
  if (sl) {
    // Buffer ±0.5% phía có lợi (xử lý làm tròn tick) và toàn bộ phía trượt giá của STOP_MARKET SL
    if (isLong ? (fillPrice <= sl * 1.005) : (fillPrice >= sl * 0.995)) {
      return 'SL';
    }
  }
  return null;
}

/**
 * Quản lý SL hợp nhất đa tầng (đồng bộ bot-h4):
 * - Giai đoạn 1 (Risk-Free Breakeven @ >= 50% TP):
 *   Tự động kéo Hard STOP_MARKET SL về Entry ± 0.14% phí khứ hồi thực tế.
 * - Giai đoạn 2 (Multi-Tier Williams Fractal Trailing SL):
 *   + 50% -> 60% TP: bám đáy/đỉnh sóng Williams Fractal 5 nến khung H1 (đệm 0.15%, giữ thoáng chống quét râu non)
 *   + 60% -> 75% TP (hoặc >= 55% khi có Sóng Lớn BTC): bật sớm M15 Fractal 5 nến kết hợp H1 (chọn mức chặt nhất)
 *   + >= 75% TP: siết sát với M15 Fractal 5 nến + M15 3 nến (không repaint) + M5 Fractal 5 nến
 *     (các tầng nhạy M15 3-nến & M5 bắt buộc giữ khoảng thở >= 0.5% so với giá hiện tại)
 *   + >= 85% TP: Sàn khóa lãi mềm dự phòng +35% TP khi sóng dựng đứng chưa kịp tạo đáy Fractal (khoảng thở >= 0.5%)
 * - Giai đoạn 3 (Sóng Lớn BTC BigWave): khóa sàn +20% TP (>=55%) / +40% TP (>=70%) khi cưỡi sóng lớn BTC.
 * - Chốt chặn bánh cóc 1 chiều (One-Way Ratchet): tuyệt đối không kéo SL đi lùi.
 */
async function checkAndApplyFractalTrailingSL(trade, currentPrice, opts = {}) {
  if (!ENABLE_FRACTAL_TRAILING && !opts.forceEnable) return { moved: false, reason: 'DISABLED' };
  if (!trade || trade.status !== 'active' || trade.entryFilled === false) return { moved: false, reason: 'NOT_ACTIVE' };
  if (!trade.entryPrice || !trade.targetPrice || !currentPrice || currentPrice <= 0) return { moved: false, reason: 'MISSING_PRICES' };

  const isLong = trade.direction === 'LONG';
  const totalTpDist = Math.abs(trade.targetPrice - trade.entryPrice);
  if (totalTpDist <= 0) return { moved: false, reason: 'INVALID_TP_DIST' };

  const currentGainDist = isLong ? (currentPrice - trade.entryPrice) : (trade.entryPrice - currentPrice);
  const progressPct = (currentGainDist / totalTpDist) * 100;

  // Guard: Giá đã chạm/vượt 100% TP → KHÔNG gọi dời SL lên sàn nữa (LIMIT TP đã/sắp đóng vị thế, tránh lỗi -4509)
  if (progressPct >= 100) {
    return { moved: false, reason: 'TP_ALREADY_REACHED', progressPct };
  }

  // Khoảng SL gốc (bất biến sau khi SL dời lên BE/Fractal) để tính R-multiple chuẩn xác
  let origSlDist = 0;
  if (typeof trade.slPct === 'number' && trade.slPct > 0) {
    origSlDist = trade.entryPrice * (trade.slPct / 100);
  } else if (typeof trade.originalSlPrice === 'number' && trade.originalSlPrice > 0) {
    origSlDist = Math.abs(trade.entryPrice - trade.originalSlPrice);
  } else if (!trade.slMovedToBreakeven && !trade.fractalTrailingActive && typeof trade.slPrice === 'number' && trade.slPrice > 0) {
    const slIsBehind = isLong ? (trade.slPrice < trade.entryPrice) : (trade.slPrice > trade.entryPrice);
    if (slIsBehind) {
      origSlDist = Math.abs(trade.entryPrice - trade.slPrice);
      trade.originalSlPrice = trade.slPrice;
    }
  }
  const gainR = origSlDist > 0 ? (currentGainDist / origSlDist) : 0;

  const beTriggerPctCfg = Math.max(35, Math.min(85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50')));
  const rCapBeDist = origSlDist > 0 ? (origSlDist * BE_TRIGGER_MAX_R) : Infinity;
  const tpRatioBeDist = totalTpDist * (beTriggerPctCfg / 100);
  const effBeTriggerDist = Math.min(tpRatioBeDist, rCapBeDist);
  const beTriggerPct = totalTpDist > 0 ? (effBeTriggerDist / totalTpDist) * 100 : beTriggerPctCfg;
  const triggeredByRCap = origSlDist > 0 && rCapBeDist < tpRatioBeDist - 1e-12;

  if (progressPct < beTriggerPct && !trade.fractalTrailingActive && !trade.slMovedToBreakeven) {
    return { moved: false, reason: 'BELOW_BE_TRIGGER', progressPct, beTriggerPct, gainR };
  }

  const decimals = trade.entryPrice >= 100 ? 2 : (trade.entryPrice >= 1 ? 4 : 6);
  const client = opts.client || (binanceTrader.isEnabled() ? binanceTrader : null);
  const hasExchangePos = Boolean(opts.client || (binanceTrader.isEnabled() && (trade.binanceEntryOrderId || trade.binanceQty || trade.binanceSlOrderId)));

  const nowMs = opts.nowMs || Date.now();
  if (!opts.forceCheck && trade._lastFractalCheckTime && (nowMs - trade._lastFractalCheckTime < FRACTAL_CHECK_INTERVAL_MS)) {
    return { moved: false, reason: 'THROTTLED' };
  }
  trade._lastFractalCheckTime = nowMs;
  trade.fractalTrailingActive = true;

  // One-way ratchet baseline: luôn lấy mức SL chặt nhất hiện có (BE / Fractal / SL gốc)
  const currentSl = bracketManager.getTightestCurrentSl(trade, isLong);

  // ── 1. Tính mốc Risk-Free Breakeven @ >= 50% TP (đệm phí thực 0.14% giá, độc lập đòn bẩy) ──
  let validBePrice = null;
  if (progressPct >= beTriggerPct && !trade.slMovedToBreakeven && !trade._beInFlight) {
    const beBufferPct = 0.0014; // 0.14% phí round-trip thực tế
    const rawBePrice = isLong
      ? trade.entryPrice * (1 + beBufferPct)
      : trade.entryPrice * (1 - beBufferPct);
    const bePrice = parseFloat(rawBePrice.toFixed(decimals));
    const beIsBetter = currentSl == null ? true : (isLong ? bePrice > currentSl : bePrice < currentSl);
    const beSafeFromMark = isLong ? (currentPrice > bePrice * 1.001) : (currentPrice < bePrice * 0.999);
    if (beIsBetter && beSafeFromMark) {
      validBePrice = bePrice;
    }
  }

  // ── 2. Tính mốc Williams Fractal đa tầng (H1 → M15 5-nến → M15 3-nến & M5 5-nến) + Sàn khóa lãi ──
  const bigWaveRide = opts.bigWaveActive !== undefined
    ? { active: Boolean(opts.bigWaveActive), waveType: opts.bigWaveActive ? (isLong ? 'BIG_PUMP' : 'BIG_DUMP') : null }
    : btcWaveHarvest.isTradeRidingBigBtcWave(trade.direction, nowMs);

  // Ngưỡng kích hoạt từng tầng:
  // - 50% (hoặc 0.75R) -> 60% TP (bình thường, < 1.0R): H1 5-nến
  // - >= 60% TP HOẶC >= 1.0R lãi (hoặc >= 55% TP khi Sóng Lớn BTC): bật sớm M15 5-nến + H1 5-nến (chọn mức chặt nhất)
  // - >= 75% TP: M15 5-nến + M15 3-nến + M5 5-nến (chọn mức chặt nhất, tầng nhanh giữ khoảng thở >= 0.5%)
  const m15ThresholdPct = bigWaveRide.active ? 55 : 60;
  const fastTierActive  = progressPct >= 75;
  const useM15          = progressPct >= m15ThresholdPct || (origSlDist > 0 && gainR >= FRACTAL_M15_TRIGGER_R);
  const primaryTfLabel  = fastTierActive ? 'M15' : (useM15 ? 'M15' : 'H1');

  // Nếu caller chủ động inject nến mock trong unit test, không tự gọi HTTP ra ngoài cho khung không truyền
  const hasMockCandles = opts.h1Candles !== undefined || opts.m15Candles !== undefined || opts.m5Candles !== undefined;

  let h1Candles = [];
  let m15Candles = [];
  let m5Candles = [];

  if (fastTierActive) {
    const [m15Res, m5Res, h1Res] = await Promise.all([
      opts.m15Candles !== undefined ? Promise.resolve(opts.m15Candles) : (!hasMockCandles ? fetchM15Recent(trade.symbol, 30, { nowMs }).catch(() => []) : Promise.resolve([])),
      opts.m5Candles  !== undefined ? Promise.resolve(opts.m5Candles)  : (!hasMockCandles ? fetchM5Recent(trade.symbol, 30, { nowMs }).catch(() => [])  : Promise.resolve([])),
      opts.h1Candles  !== undefined ? Promise.resolve(opts.h1Candles)  : Promise.resolve([]),
    ]);
    m15Candles = Array.isArray(m15Res) ? m15Res.slice(-30) : [];
    m5Candles  = Array.isArray(m5Res)  ? m5Res.slice(-30)  : [];
    h1Candles  = Array.isArray(h1Res)  ? h1Res.slice(-30)  : [];
  } else if (useM15) {
    const [m15Res, h1Res] = await Promise.all([
      opts.m15Candles !== undefined ? Promise.resolve(opts.m15Candles) : (!hasMockCandles ? fetchM15Recent(trade.symbol, 30, { nowMs }).catch(() => []) : Promise.resolve([])),
      opts.h1Candles  !== undefined ? Promise.resolve(opts.h1Candles)  : (!hasMockCandles ? fetchH1Recent(trade.symbol, 30, { nowMs }).catch(() => [])  : Promise.resolve([])),
    ]);
    m15Candles = Array.isArray(m15Res) ? m15Res.slice(-30) : [];
    h1Candles  = Array.isArray(h1Res)  ? h1Res.slice(-30)  : [];
  } else {
    const h1Res = opts.h1Candles !== undefined
      ? opts.h1Candles
      : (!hasMockCandles ? await fetchH1Recent(trade.symbol, 30, { nowMs }).catch(() => []) : []);
    h1Candles = Array.isArray(h1Res) ? h1Res.slice(-30) : [];
  }

  let validFractalPrice = null;
  let winningFractalTf = primaryTfLabel;
  let winningFractalCode = `${primaryTfLabel}_FRACTAL`;
  let winningFractalLabel = `Fractal ${primaryTfLabel}`;
  let fractalRejectReason = 'NO_FRACTAL_SWING';

  const evaluateSwingCandidate = (swing, tfKey, tfCode, labelText, minMarkGapPct) => {
    if (!swing || typeof swing.price !== 'number' || swing.price <= 0) return;
    const rawCandidate = isLong
      ? swing.price * (1 - FRACTAL_SWING_BUFFER_PCT)
      : swing.price * (1 + FRACTAL_SWING_BUFFER_PCT);
    const candidateSl = parseFloat(rawCandidate.toFixed(decimals));

    const isBetterSl = currentSl != null
      ? (isLong ? candidateSl > currentSl : candidateSl < currentSl)
      : true;
    const isLargeEnoughDelta = !currentSl || Math.abs(candidateSl - currentSl) / currentSl >= 0.001;
    const isSafeFromMark = isLong
      ? (currentPrice > candidateSl * (1 + minMarkGapPct))
      : (currentPrice < candidateSl * (1 - minMarkGapPct));

    if (!isBetterSl) {
      if (validFractalPrice == null) fractalRejectReason = 'NOT_BETTER_THAN_CURRENT_SL';
      return;
    }
    if (!isLargeEnoughDelta) {
      if (validFractalPrice == null && fractalRejectReason === 'NO_FRACTAL_SWING') fractalRejectReason = 'DELTA_TOO_SMALL';
      return;
    }
    if (!isSafeFromMark) {
      if (validFractalPrice == null && fractalRejectReason === 'NO_FRACTAL_SWING') fractalRejectReason = 'UNSAFE_VS_MARK';
      return;
    }

    // Chỉ thay thế khi chặt hơn RÕ RỆT so với ứng viên trước đó (khi bằng giá, giữ nhãn 5-nến chặt hơn)
    const strictlyTighter = validFractalPrice == null ||
      (isLong ? candidateSl > validFractalPrice + 1e-12 : candidateSl < validFractalPrice - 1e-12);
    if (strictlyTighter) {
      validFractalPrice = candidateSl;
      winningFractalTf = tfKey;
      winningFractalCode = tfCode;
      winningFractalLabel = labelText;
    }
  };

  // Đánh giá theo thứ tự từ chuẩn (5 nến) → nhạy (3 nến / M5) để giữ nhãn chuẩn khi trùng mức đáy/đỉnh
  if (h1Candles.length >= 6) {
    evaluateSwingCandidate(getRecentFractalSwing(h1Candles, isLong), 'H1', 'H1_FRACTAL', 'Fractal H1', 0.001);
  }
  if (m15Candles.length >= 6) {
    evaluateSwingCandidate(getRecentFractalSwing(m15Candles, isLong), 'M15', 'M15_FRACTAL', 'Fractal M15', 0.001);
  }
  if (fastTierActive && m15Candles.length >= 4) {
    evaluateSwingCandidate(getRecentFastFractalSwing(m15Candles, isLong), 'M15_3BAR', 'M15_3BAR_FRACTAL', 'Fractal M15 (3-nến)', FAST_FRACTAL_MARK_GAP_PCT);
  }
  if (fastTierActive && m5Candles.length >= 6) {
    evaluateSwingCandidate(getRecentFractalSwing(m5Candles, isLong), 'M5', 'M5_FRACTAL', 'Fractal M5', FAST_FRACTAL_MARK_GAP_PCT);
  }

  // Tầng 3a: Sàn khóa lãi mềm dự phòng khi sóng dựng đứng áp sát đích (>= 85% TP -> khóa tối thiểu +35% TP)
  let validSoftFloorPrice = null;
  if (progressPct >= SOFT_PROFIT_FLOOR_TRIGGER_PCT) {
    const rawSoftFloor = isLong
      ? trade.entryPrice + totalTpDist * SOFT_PROFIT_FLOOR_LOCK_RATIO
      : trade.entryPrice - totalTpDist * SOFT_PROFIT_FLOOR_LOCK_RATIO;
    const softFloorSl = parseFloat(rawSoftFloor.toFixed(decimals));
    const isBetterSoft = currentSl != null
      ? (isLong ? softFloorSl > currentSl : softFloorSl < currentSl)
      : true;
    const isLargeSoftDelta = !currentSl || Math.abs(softFloorSl - currentSl) / currentSl >= 0.001;
    const isSafeSoftFloor = isLong
      ? (currentPrice > softFloorSl * (1 + FAST_FRACTAL_MARK_GAP_PCT))
      : (currentPrice < softFloorSl * (1 - FAST_FRACTAL_MARK_GAP_PCT));
    if (isBetterSoft && isLargeSoftDelta && isSafeSoftFloor) {
      validSoftFloorPrice = softFloorSl;
    }
  }

  // Tầng 3b: Sàn khóa lãi bậc thang Sóng Lớn BTC (CHỈ áp dụng khi bigWaveRide.active === true!)
  let validWaveFloorPrice = null;
  let waveFloorPctLabel = null;
  if (bigWaveRide.active && progressPct >= 55) {
    const lockRatio = progressPct >= 70 ? 0.40 : 0.20;
    const rawFloor = isLong
      ? trade.entryPrice + totalTpDist * lockRatio
      : trade.entryPrice - totalTpDist * lockRatio;
    const floorSl = parseFloat(rawFloor.toFixed(decimals));
    const isBetterFloor = currentSl != null
      ? (isLong ? floorSl > currentSl : floorSl < currentSl)
      : true;
    const isLargeDelta = !currentSl || Math.abs(floorSl - currentSl) / currentSl >= 0.001;
    const isSafeFloor = isLong
      ? (currentPrice > floorSl * 1.0015)
      : (currentPrice < floorSl * 0.9985);
    if (isBetterFloor && isLargeDelta && isSafeFloor) {
      validWaveFloorPrice = floorSl;
      waveFloorPctLabel = `${Math.round(lockRatio * 100)}% TP`;
    }
  }

  // ── 3. Chọn MỘT đích duy nhất chặt nhất giữa Fractal, Soft Floor (>=85% TP), Wave Floor & Breakeven ──
  let bestTrailingPrice = validFractalPrice;
  let bestTrailingSource = validFractalPrice != null ? 'FRACTAL' : null;

  if (validSoftFloorPrice != null) {
    const softTighter = bestTrailingPrice == null ||
      (isLong ? validSoftFloorPrice > bestTrailingPrice : validSoftFloorPrice < bestTrailingPrice);
    if (softTighter) {
      bestTrailingPrice = validSoftFloorPrice;
      bestTrailingSource = 'SOFT_FLOOR';
    }
  }

  if (validWaveFloorPrice != null) {
    const floorTighter = bestTrailingPrice == null ||
      (isLong ? validWaveFloorPrice > bestTrailingPrice : validWaveFloorPrice < bestTrailingPrice);
    if (floorTighter) {
      bestTrailingPrice = validWaveFloorPrice;
      bestTrailingSource = 'WAVE_FLOOR';
    }
  }

  const useTrailing = bestTrailingPrice != null && (
    validBePrice == null ||
    (isLong ? bestTrailingPrice >= validBePrice : bestTrailingPrice <= validBePrice)
  );

  if (useTrailing) {
    const prevSl = currentSl;
    const isWaveFloorWin = bestTrailingSource === 'WAVE_FLOOR';
    const isSoftFloorWin = bestTrailingSource === 'SOFT_FLOOR';
    const labelStr = isWaveFloorWin
      ? `BigWave Lock ${waveFloorPctLabel}`
      : (isSoftFloorWin ? `Soft Profit Lock ${Math.round(SOFT_PROFIT_FLOOR_LOCK_RATIO * 100)}% TP` : winningFractalLabel);
    if (client && hasExchangePos) {
      const res = await bracketManager.ratchetTrailingFractal({
        client,
        sym: trade.symbol,
        meta: trade,
        newTrailingSlPrice: bestTrailingPrice,
        label: labelStr,
        currentPrice,
        retryDelayMs: opts.retryDelayMs ?? 1000,
      });
      if (!res?.success || res?.skippedNotBetter) {
        return { moved: false, reason: res?.reason || res?.error || 'RATCHET_FAILED', candidateSl: bestTrailingPrice };
      }
    } else {
      trade.slPrice = bestTrailingPrice;
      trade.currentSlPrice = bestTrailingPrice;
    }

    trade.fractalSlPrice = bestTrailingPrice;
    trade.fractalTf = isWaveFloorWin
      ? `WAVE_LOCK_${waveFloorPctLabel}`
      : (isSoftFloorWin ? `SOFT_LOCK_${Math.round(SOFT_PROFIT_FLOOR_LOCK_RATIO * 100)}PCT` : winningFractalCode);
    if (progressPct >= beTriggerPct && (isLong ? bestTrailingPrice > trade.entryPrice : bestTrailingPrice < trade.entryPrice)) {
      trade.slMovedToBreakeven = true;
    }
    if (!opts.skipSave) saveTrades();

    const lev = trade.leverage || 1;
    const isProfitLock = isLong ? (bestTrailingPrice > trade.entryPrice) : (bestTrailingPrice < trade.entryPrice);
    const lockedRoi = ((Math.abs(bestTrailingPrice - trade.entryPrice) / trade.entryPrice) * lev * 100) * (isProfitLock ? 1 : -1);
    const logCategory = isWaveFloorWin ? 'BigWave Profit Lock' : (isSoftFloorWin ? 'Soft Profit Lock' : 'Fractal Trailing SL');
    log.trade(`[${logCategory}] 🌊 ${trade.symbol} ${trade.direction} (${labelStr}, ${progressPct.toFixed(0)}% TP): Dời SL ${fmtPrice(prevSl)} → ${fmtPrice(bestTrailingPrice)} (Khóa ${lockedRoi >= 0 ? '+' : ''}${lockedRoi.toFixed(1)}% vốn)`);

    if (!opts.silent) {
      const dirLabel = isLong ? '🟢 LONG' : '🔴 SHORT';
      const levTag = trade.leverage ? ` ⚡x${trade.leverage}` : '';
      const roiSign = lockedRoi >= 0 ? '+' : '';
      const fractalTitle = isWaveFloorWin
        ? `⚡ <b>KHÓA LÃI SÓNG LỚN BTC (${waveFloorPctLabel} | ${roiSign}${lockedRoi.toFixed(1)}% vốn) — ${trade.symbol} ${dirLabel}${levTag}</b>`
        : (isSoftFloorWin
          ? `🔒 <b>KHÓA LÃI SÀN MỀM (${Math.round(SOFT_PROFIT_FLOOR_LOCK_RATIO * 100)}% TP | ${roiSign}${lockedRoi.toFixed(1)}% vốn) — ${trade.symbol} ${dirLabel}${levTag}</b>`
          : (isProfitLock
            ? `🚀 <b>KHÓA LÃI SÓNG ${winningFractalTf} FRACTAL (${roiSign}${lockedRoi.toFixed(1)}% vốn) — ${trade.symbol} ${dirLabel}${levTag}</b>`
            : `🌊 <b>NÂNG SL BÁM SÓNG ${winningFractalTf} FRACTAL (${roiSign}${lockedRoi.toFixed(1)}% vốn) — ${trade.symbol} ${dirLabel}${levTag}</b>`));
      const footerLine = isWaveFloorWin
        ? `<i>🌊 Đang trong Sóng Lớn BTC — tự động nâng sàn khóa lãi bảo vệ thành quả sóng</i>`
        : (isSoftFloorWin
          ? `<i>🔒 Giá đã áp sát đích (>= ${SOFT_PROFIT_FLOOR_TRIGGER_PCT}% TP) — tự động kéo sàn khóa lãi dự phòng bảo toàn thành quả</i>`
          : `<i>🌊 Đã dời Hard STOP_MARKET SL trên Binance bám sát đáy/đỉnh Williams ${winningFractalLabel}${bigWaveRide.active ? ' (Sóng Lớn BTC: kích hoạt sớm từ 55% TP)' : ''}</i>`);
      const notifyFn = typeof opts.sendMessagesFn === 'function' ? opts.sendMessagesFn : sendMessages;
      notifyFn([
        `${fractalTitle}\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `💰 Entry:   <code>${fmtPrice(trade.entryPrice)}</code>\n` +
        `📈 Giá HT:  <code>${fmtPrice(currentPrice)}</code>  <i>(${progressPct.toFixed(0)}% quãng đường TP)</i>\n` +
        `🔒 SL mới:  <code>${fmtPrice(bestTrailingPrice)}</code>  <i>(cũ: ${fmtPrice(prevSl)})</i>\n` +
        `🎯 TP giữ:  <code>${fmtPrice(trade.targetPrice)}</code>\n` +
        footerLine,
      ]).then(() => {
        log.telegram(`Gửi alert ${labelStr} SL ${trade.symbol} thành công`);
      }).catch(e => {
        log.warn(`Gửi alert ${labelStr} SL ${trade.symbol} lỗi`, { error: e?.message || String(e) });
      });
    }

    return {
      moved: true,
      stage: isWaveFloorWin ? 'WAVE_FLOOR' : (isSoftFloorWin ? 'SOFT_FLOOR' : 'FRACTAL'),
      tf: isWaveFloorWin
        ? `WAVE_LOCK_${waveFloorPctLabel}`
        : (isSoftFloorWin ? `SOFT_LOCK_${Math.round(SOFT_PROFIT_FLOOR_LOCK_RATIO * 100)}PCT` : winningFractalTf),
      bigWaveActive: bigWaveRide.active,
      prevSl,
      newSl: bestTrailingPrice,
      progressPct,
      lockedRoi,
    };
  }

  if (validBePrice != null) {
    trade._beInFlight = true;
    try {
      const prevSl = currentSl ?? trade.slPrice;
      let beOk = false;
      if (client && hasExchangePos) {
        const beRes = await bracketManager.ratchetBreakeven({
          client,
          sym: trade.symbol,
          meta: trade,
          beSlPrice: validBePrice,
          currentPrice,
          retryDelayMs: opts.retryDelayMs ?? 1000,
        });
        beOk = Boolean(beRes?.success && !beRes?.alreadyBetterSl);
      } else {
        trade.slPrice = validBePrice;
        trade.currentSlPrice = validBePrice;
        trade.slMovedToBreakeven = true;
        beOk = true;
      }
      if (beOk) {
        if (!opts.skipSave) saveTrades();
        const bePctLabel = Math.round(beTriggerPct);
        const beTagLabel = triggeredByRCap ? `${BE_TRIGGER_MAX_R}R / ${bePctLabel}% TP` : `${bePctLabel}% TP`;
        log.trade(`[Risk-Free BE @ ${beTagLabel}] 🛡️ ${trade.symbol} ${trade.direction} (${progressPct.toFixed(0)}% TP${origSlDist > 0 ? ` / +${gainR.toFixed(2)}R` : ''}): Dời SL ${fmtPrice(prevSl)} → ${fmtPrice(validBePrice)} (Khóa hòa vốn + phí 0.14%)`);
        if (!opts.silent) {
          const dirLabel = isLong ? '🟢 LONG' : '🔴 SHORT';
          const notifyFn = typeof opts.sendMessagesFn === 'function' ? opts.sendMessagesFn : sendMessages;
          notifyFn([
            `🛡️ <b>RISK-FREE BREAKEVEN (${beTagLabel}) — ${trade.symbol} ${dirLabel}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `💰 Entry:   <code>${fmtPrice(trade.entryPrice)}</code>\n` +
            `📈 Giá HT:  <code>${fmtPrice(currentPrice)}</code>  <i>(${progressPct.toFixed(0)}% quãng đường TP${origSlDist > 0 ? ` | +${gainR.toFixed(2)}R` : ''})</i>\n` +
            `🔒 SL mới:  <code>${fmtPrice(validBePrice)}</code>  <i>(Hòa vốn + phí 0.14%)</i>\n` +
            `🎯 TP giữ:  <code>${fmtPrice(trade.targetPrice)}</code>\n` +
            `<i>🌊 Bắt đầu kích hoạt Williams Fractal Trailing SL (H1 → M15 → M5)</i>`,
          ]).then(() => {
            log.telegram(`Gửi alert Breakeven ${trade.symbol} thành công`);
          }).catch(e => {
            log.warn(`Gửi alert Breakeven ${trade.symbol} lỗi`, { error: e?.message || String(e) });
          });
        }
        return { moved: true, stage: 'BREAKEVEN', tf: triggeredByRCap ? `BE_${BE_TRIGGER_MAX_R}R` : `BE_${bePctLabel}PCT`, prevSl, newSl: validBePrice, progressPct, gainR, lockedRoi: 1 };
      }
    } finally {
      trade._beInFlight = false;
    }
  }

  return { moved: false, reason: fractalRejectReason, currentSl, tf: primaryTfLabel };
}

/**
 * Tự động hủy các lệnh ENTRY LIMIT đang chờ khớp ngược chiều khi BTC Flash Dump/Pump kích hoạt.
 * - CHỈ hủy lệnh `status === 'active' && entryFilled === false && direction === directionToCancel`.
 * - TUYỆT ĐỐI KHÔNG hủy lệnh TP LIMIT (reduceOnly) hay can thiệp các vị thế đã khớp (giữ nguyên Hard SL & Fractal Trailing).
 */
async function cancelPendingLimitsForFlash(directionToCancel, reason = 'BTC_FLASH_GUARD', opts = {}) {
  const dir = (directionToCancel || '').toUpperCase();
  if (dir !== 'LONG' && dir !== 'SHORT' && dir !== 'BOTH') return { cancelled: [] };

  const exemptSet = opts.exemptSymbols
    ? new Set(Array.from(opts.exemptSymbols, s => String(s).toUpperCase().replace(/USDT$/i, '')))
    : null;
  const list = Array.isArray(opts.trades) ? opts.trades : activeTrades;
  const pendingToCancel = list.filter(t => {
    if (!t || t.status !== 'active' || t.entryFilled !== false) return false;
    if (dir !== 'BOTH' && t.direction !== dir) return false;
    if (exemptSet) {
      const cleanSym = String(t.symbol || '').toUpperCase().replace(/USDT$/i, '');
      if (exemptSet.has(cleanSym)) return false;
    }
    return true;
  });
  if (pendingToCancel.length === 0) return { cancelled: [] };

  const client = opts.client || (binanceTrader.isEnabled() ? binanceTrader : null);
  const cancelled = [];

  for (const t of pendingToCancel) {
    if (client && t.binanceEntryOrderId) {
      try {
        await client.cancelOrderById(t.symbol, t.binanceEntryOrderId);
      } catch (err) {
        log.warn(`[BTC Flash Guard] Hủy Entry LIMIT #${t.binanceEntryOrderId} của ${t.symbol} lỗi (có thể đã khớp/hủy): ${err.message}`);
      }
    }
    try { require('./bounceCancel').untrackLimit(t.symbol, t.targetLevel || t.entryPrice); } catch (_) {}
    t.status = 'canceled';
    t.canceledReason = `BTC_FLASH_GUARD: ${reason}`;
    t.closedAt = new Date();
    cancelled.push(`${t.symbol} ${t.direction} @ ${fmtPrice(t.entryPrice)}`);
    log.trade(`[BTC Flash Guard] 🛑 Đã hủy lệnh ENTRY LIMIT chờ ${t.symbol} ${t.direction} @ ${fmtPrice(t.entryPrice)} (${reason})`);
  }

  if (!opts.skipSave) saveTrades();

  if (cancelled.length > 0 && !opts.silent) {
    sendMessages([
      `🚨 <b>[BTC Flash Guard] HỦY ${cancelled.length} LỆNH ENTRY LIMIT NGƯỢC SÓNG (${dir})</b>\n` +
      `• <b>Lý do:</b> ${reason}\n` +
      `• <b>Đã hủy:</b> ${cancelled.join(', ')}\n` +
      `<i>💡 Vị thế đang mở giữ nguyên Hard SL &amp; Fractal Trailing SL trên sàn.</i>`
    ]).catch(() => {});
  }

  return { cancelled };
}

// Đấu nối sự kiện 0ms từ BTC Flash Guard -> ghi nhận Sóng Lớn BTC + hủy Entry LIMIT ngược sóng + kiểm tra Wave Harvest ngay
try {
  require('./btcFlashGuard').onFlashTrigger((evt) => {
    try {
      btcWaveHarvest.recordBtcFlashEvent(evt);
    } catch (_) {}
    if (evt?.directionToCancel) {
      cancelPendingLimitsForFlash(evt.directionToCancel, evt.reason || evt.activeFlash, {
        exemptSymbols: new Set(['PAXG', 'XAU', 'XAG']),
      }).catch(e => log.warn(`[BTC Flash Guard] Lỗi hủy pending limits: ${e.message}`));
    }
    if (activeTrades.some(t => t.status === 'active')) {
      checkAndRunBigBtcWaveHarvest({ forceBtcFetch: true })
        .catch(e => log.warn(`[WaveHarvest] Lỗi kiểm tra sau BTC Flash: ${e.message}`));
    }
  });
} catch (_) {}

/**
 * Đóng toàn bộ vị thế + hủy toàn bộ LIMIT chờ theo 1 chiều cụ thể ('LONG' | 'SHORT').
 * Dùng cho lệnh Telegram `/closeall short` / `/closeall long` hoặc mode `WAVE_REVERSAL_MODE=close_all`.
 */
async function closeTradesByDirection(direction, opts = {}) {
  const dir = String(direction || '').toUpperCase();
  if (dir !== 'LONG' && dir !== 'SHORT') {
    return { ok: false, error: 'Chiều không hợp lệ — hãy dùng LONG hoặc SHORT' };
  }
  const list = Array.isArray(opts.tradesList) ? opts.tradesList : activeTrades;
  const source = opts.source || 'manual_side_close';
  const trader = opts.trader || binanceTrader;
  const bracket = opts.bracket || bracketManager;

  // 1. Hủy toàn bộ lệnh LIMIT chờ khớp cùng chiều
  const cancelRes = await cancelPendingLimitsForFlash(dir, `CLOSE_ALL_${dir} (${source})`, {
    trades: list,
    client: trader && typeof trader.isEnabled === 'function' && trader.isEnabled() ? trader : null,
    skipSave: Boolean(opts.skipSave),
    silent: true,
  });

  // 2. Đóng toàn bộ vị thế đã khớp cùng chiều bằng lệnh Market (reduceOnly)
  const filledTargets = list.filter(t => t && t.status === 'active' && t.entryFilled !== false && t.direction === dir);
  const closed = [];
  const errors = [];
  for (const t of filledTargets) {
    const res = await closeTradeMarket({
      id: t.id,
      symbol: t.symbol,
      source,
      silent: true,
      trader,
      bracket,
      tradesList: list,
      skipSave: Boolean(opts.skipSave),
      skipRecord: Boolean(opts.skipRecord),
    });
    if (res?.ok) closed.push(res);
    else errors.push(`${t.symbol}: ${res?.error || 'Lỗi không xác định'}`);
  }

  return {
    ok: errors.length === 0,
    direction: dir,
    closedCount: closed.length,
    canceledLimitsCount: (cancelRes?.cancelled || []).length,
    closed,
    canceledLimits: cancelRes?.cancelled || [],
    errors,
  };
}

let _lastWaveBtcFetchAt = 0;
let _cachedWaveBtcM15 = null;
let _waveHarvestRunning = false;
const WAVE_BTC_FETCH_TTL_MS = 3 * 60_000; // Tối đa 1 call BTC M15 mỗi 3 phút (chỉ khi có lệnh active)

/**
 * Tầng 2 — Thực thi hành động phân nhóm Harvest khi Tầng 1 xác nhận Đảo chiều Sóng Lớn BTC.
 * - Mode `harvest` (mặc định):
 *     + Pending LIMIT cùng chiều: Hủy hết
 *     + Nhóm A (>= 45% TP): Chốt 50% Market (reduceOnly) + cập nhật TP phần còn lại + khóa SL >= +25% TP
 *       (nếu notional quá nhỏ < 2×minNotional: siết SL khóa lãi chặt, hoặc đóng 100% nếu giá đã giật quá sát)
 *     + Nhóm B (15% - 45% TP): Kéo SL sàn ngay về Breakeven (Entry ± 0.14%)
 *     + Nhóm C (< 0%): Cắt sớm Market CHỈ KHI >= 2 lệnh cùng chiều (hoặc SEVERE) + mã đó đóng M15 gãy cấu trúc + lỗ < 65% SL
 * - Mode `alert`: Hủy Pending LIMIT + tự siết SL/BE (không đóng Market) + gửi cảnh báo Telegram kèm `/closeall`
 * - Mode `close_all`: Hủy Pending LIMIT + đóng Market 100% chiều bị đe dọa
 */
async function executeWaveReversalHarvest(evalResult, opts = {}) {
  if (!evalResult || !evalResult.triggered) {
    return { executed: false, reason: evalResult?.reason || 'NOT_TRIGGERED' };
  }

  const nowMs = opts.nowMs || Date.now();
  const mode = opts.mode || evalResult.mode || btcWaveHarvest.getWaveReversalMode();
  if (mode === 'off') return { executed: false, reason: 'MODE_OFF' };

  const threatenedSide = evalResult.threatenedSide; // 'SHORT' | 'LONG' | 'BOTH'
  const isWhipsaw = Boolean(evalResult.isWhipsawStorm || threatenedSide === 'BOTH');
  const harvestThreshold = Number(evalResult.harvestProfitThresholdPct) || 45;
  const minLockRatio = Number(evalResult.lockMinRatio) > 0 ? Number(evalResult.lockMinRatio) : 0.25;
  const disableWeakCut = Boolean(evalResult.disableWeakCut);
  const WHIPSAW_EXEMPT = new Set(['PAXG', 'XAU', 'XAG']);
  const list = Array.isArray(opts.tradesList) ? opts.tradesList : activeTrades;
  const trader = opts.trader || binanceTrader;
  const bracket = opts.bracket || bracketManager;
  const traderEnabled = Boolean(trader && typeof trader.isEnabled === 'function' && trader.isEnabled());
  const priceMap = opts.priceMap || _lastMarkPrices || {};
  const retryDelayMs = opts.retryDelayMs ?? 1000;
  const notifyFn = typeof opts.sendMessagesFn === 'function' ? opts.sendMessagesFn : sendMessages;

  // Khóa cooldown ngay trước khi await để chống chạy song song (tăng attempt, chỉ chốt harvestExecutedAt nếu có hành động thật)
  btcWaveHarvest.markWaveReversalTriggered(threatenedSide, nowMs, false);

  const summary = {
    executed: true,
    mode,
    isWhipsawStorm: isWhipsaw,
    disableWeakCut,
    threatenedSide,
    waveType: evalResult.waveType,
    canceledLimits: [],
    harvestedPartial: [],
    closedFull: [],
    tightenedSl: [],
    movedToBe: [],
    cutWeak: [],
    kept: [],
    errors: [],
  };

  // 1. Hủy toàn bộ lệnh LIMIT chờ khớp (cùng chiều bị đe dọa, hoặc CẢ 2 CHIỀU khi WHIPSAW_STORM; luôn miễn trừ PAXG/XAU/XAG)
  const cancelRes = await cancelPendingLimitsForFlash(
    threatenedSide,
    `${isWhipsaw ? 'WHIPSAW_STORM' : 'WAVE_REVERSAL'} (${evalResult.reversalReason})`,
    {
      trades: list,
      client: traderEnabled ? trader : null,
      skipSave: Boolean(opts.skipSave),
      silent: true,
      exemptSymbols: WHIPSAW_EXEMPT,
    }
  );
  summary.canceledLimits = cancelRes?.cancelled || [];

  const filledSide = list.filter(t => {
    if (!t || t.status !== 'active' || t.entryFilled === false) return false;
    const cleanSym = String(t.symbol || '').toUpperCase().replace(/USDT$/i, '');
    if (WHIPSAW_EXEMPT.has(cleanSym)) return false;
    if (threatenedSide === 'BOTH') return true;
    return t.direction === threatenedSide;
  });

  // 2. Chế độ close_all: Đóng toàn bộ vị thế chiều bị đe dọa
  if (mode === 'close_all') {
    for (const trade of filledSide) {
      const res = await closeTradeMarket({
        id: trade.id,
        symbol: trade.symbol,
        source: isWhipsaw ? 'whipsaw_storm_close_all' : 'wave_reversal_close_all',
        silent: true,
        trader,
        bracket,
        tradesList: list,
        skipSave: Boolean(opts.skipSave),
        skipRecord: Boolean(opts.skipRecord),
      });
      if (res?.ok) summary.closedFull.push(`${trade.symbol} (${res.rawPct >= 0 ? '+' : ''}${res.rawPct}%)`);
      else summary.errors.push(`${trade.symbol}: ${res?.error || 'close_failed'}`);
    }
  } else {
    // 3. Chế độ harvest (mặc định) & alert: Phân loại theo 3 nhóm A / B / C
    for (const trade of filledSide) {
      const sym = trade.symbol;
      const isLong = trade.direction === 'LONG';
      const curPx = Number(priceMap[sym] || _lastMarkPrices[sym] || trade.lastPrice || 0);
      if (!(curPx > 0) || !(trade.entryPrice > 0) || !(trade.targetPrice > 0)) {
        summary.kept.push(`${sym} (thiếu giá hiện tại)`);
        continue;
      }

      const decimals = trade.entryPrice >= 100 ? 2 : (trade.entryPrice >= 1 ? 4 : 6);
      const totalTpDist = Math.abs(trade.targetPrice - trade.entryPrice);
      if (!(totalTpDist > 0)) continue;
      const currentGainDist = isLong ? (curPx - trade.entryPrice) : (trade.entryPrice - curPx);
      const progressPct = (currentGainDist / totalTpDist) * 100;
      const currentSl = bracket.getTightestCurrentSl(trade, isLong);
      const hasExchangePos = Boolean(traderEnabled && (trade.binanceEntryOrderId || trade.binanceQty || trade.binanceSlOrderId));

      // ── NHÓM A: Đang lãi tốt (>= 45% TP, hoặc >= 35% TP khi WHIPSAW_STORM) ──
      if (progressPct >= harvestThreshold) {
        let didPartial = false;
        let didFullClose = false;

        if (mode === 'harvest' && !trade.waveHarvested) {
          let totalQty = Number(trade.binanceQty || 0);
          if (traderEnabled && typeof trader.getPositionInfo === 'function') {
            const livePos = await trader.getPositionInfo(sym).catch(() => null);
            if (livePos && Math.abs(livePos.positionAmt || 0) > 0) {
              totalQty = Math.abs(livePos.positionAmt);
              trade.binanceQty = totalQty;
            }
          }
          const symInfo = (traderEnabled && typeof trader.getSymbolInfo === 'function')
            ? await trader.getSymbolInfo(sym).catch(() => null)
            : (opts.symbolInfoMap?.[sym] || null);
          const split = btcWaveHarvest.computePartialHarvestQty(totalQty, curPx, symInfo, 0.5);

          if (split.canPartial) {
            if (traderEnabled && typeof trader.placePartialMarketClose === 'function') {
              trade._partialClosing = true;
              try {
                const pRes = await trader.placePartialMarketClose(trade, split.closeQty);
                if (pRes?.ok && !pRes.alreadyClosed) {
                  trade.binanceQty = split.remainQty;
                  trade.waveHarvested = true;
                  trade.waveHarvestedAt = nowMs;
                  trade.waveHarvestedQty = split.closeQty;
                  trade.waveHarvestedPrice = pRes.avgPrice > 0 ? pRes.avgPrice : curPx;
                  didPartial = true;
                  if (typeof trader.replaceTPOrder === 'function' && trade.targetPrice) {
                    await trader.replaceTPOrder(trade, trade.targetPrice).catch(e =>
                      log.warn(`[WaveHarvest] Cập nhật TP cho 50% còn lại của ${sym} lỗi: ${e.message}`)
                    );
                  }
                } else if (!pRes?.ok) {
                  summary.errors.push(`${sym} partial: ${pRes?.error || 'API error'}`);
                }
              } finally {
                delete trade._partialClosing;
              }
            } else {
              // Offline / dry-run / unit test không bật Binance API
              trade.binanceQty = split.remainQty;
              trade.waveHarvested = true;
              trade.waveHarvestedAt = nowMs;
              trade.waveHarvestedQty = split.closeQty;
              trade.waveHarvestedPrice = curPx;
              didPartial = true;
            }
          } else {
            // Notional quá nhỏ không tách đôi 50% được theo minNotional:
            // Kiểm tra có thể khóa SL >= +20% TP an toàn không; nếu giá đã giật quá sát không khóa nổi >= +20% TP thì đóng 100% bảo vệ lãi!
            const minLockSl = isLong
              ? trade.entryPrice + totalTpDist * 0.20
              : trade.entryPrice - totalTpDist * 0.20;
            const canLockSafely = isLong ? (curPx > minLockSl * 1.0025) : (curPx < minLockSl * 0.9975);
            if (!canLockSafely) {
              const cRes = await closeTradeMarket({
                id: trade.id,
                symbol: sym,
                source: 'wave_harvest_full_small_notional',
                silent: true,
                trader,
                bracket,
                tradesList: list,
                skipSave: Boolean(opts.skipSave),
                skipRecord: Boolean(opts.skipRecord),
              });
              if (cRes?.ok) {
                didFullClose = true;
                summary.closedFull.push(`${sym} (${cRes.rawPct >= 0 ? '+' : ''}${cRes.rawPct}% — notional nhỏ, chốt 100%)`);
              } else {
                summary.errors.push(`${sym} full-harvest: ${cRes?.error || 'failed'}`);
              }
            }
          }
        }

        if (didFullClose) continue;

        // Siết SL cho phần vị thế còn lại: sóng 1 chiều khóa +25%/+35% TP; WHIPSAW_STORM khóa +20%/+30% TP
        const lockRatio = isWhipsaw
          ? (progressPct >= 55 ? 0.30 : minLockRatio)
          : (progressPct >= 60 ? 0.35 : minLockRatio);
        let targetSl = parseFloat((isLong
          ? trade.entryPrice + totalTpDist * lockRatio
          : trade.entryPrice - totalTpDist * lockRatio
        ).toFixed(decimals));

        // Thử thêm đỉnh/đáy nến M15 gần nhất nếu chặt hơn mức khóa tối thiểu
        const coinM15 = opts.coinM15Map?.[sym] || await fetchM15Recent(sym, 15).catch(() => []);
        const swing = Array.isArray(coinM15) && coinM15.length >= 6 ? getRecentFractalSwing(coinM15, isLong) : null;
        if (swing && typeof swing.price === 'number') {
          const fracSl = parseFloat((isLong
            ? swing.price * (1 - FRACTAL_SWING_BUFFER_PCT)
            : swing.price * (1 + FRACTAL_SWING_BUFFER_PCT)
          ).toFixed(decimals));
          const fracTighter = isLong ? (fracSl > targetSl) : (fracSl < targetSl);
          const fracSafe = isLong ? (curPx > fracSl * 1.0025) : (curPx < fracSl * 0.9975);
          if (fracTighter && fracSafe) targetSl = fracSl;
        }

        const slIsBetter = currentSl == null ? true : (isLong ? targetSl > currentSl : targetSl < currentSl);
        const slIsSafe = isLong ? (curPx > targetSl * 1.0025) : (curPx < targetSl * 0.9975);
        let lockedSlStr = '';
        if (slIsBetter && slIsSafe) {
          if (hasExchangePos && traderEnabled) {
            const r = await bracket.ratchetTrailingFractal({
              client: trader,
              sym,
              meta: trade,
              newTrailingSlPrice: targetSl,
              label: isWhipsaw ? 'WhipsawStorm Lock' : 'WaveHarvest Lock',
              currentPrice: curPx,
              retryDelayMs,
            });
            if (r?.success && !r?.skippedNotBetter) {
              trade.fractalSlPrice = targetSl;
              trade.slMovedToBreakeven = true;
              lockedSlStr = ` + khóa SL ${fmtPrice(targetSl)}`;
            }
          } else {
            trade.slPrice = targetSl;
            trade.currentSlPrice = targetSl;
            trade.fractalSlPrice = targetSl;
            trade.slMovedToBreakeven = true;
            lockedSlStr = ` + khóa SL ${fmtPrice(targetSl)}`;
          }
        }

        if (didPartial) {
          summary.harvestedPartial.push(`${sym} (${progressPct.toFixed(0)}% TP: chốt 50%${lockedSlStr})`);
        } else if (lockedSlStr) {
          summary.tightenedSl.push(`${sym} (${progressPct.toFixed(0)}% TP${lockedSlStr})`);
        } else {
          summary.kept.push(`${sym} (${progressPct.toFixed(0)}% TP — SL đã chặt hơn)`);
        }
        continue;
      }

      // ── NHÓM B: Lãi vừa (25% - harvestThreshold TP) → Kéo SL về Breakeven ngay (tránh bóp nghẹt lệnh mới lãi < 25% TP) ──
      if (progressPct >= 25 && progressPct < harvestThreshold) {
        const beSl = parseFloat((isLong ? trade.entryPrice * 1.0014 : trade.entryPrice * 0.9986).toFixed(decimals));
        const beBetter = currentSl == null ? true : (isLong ? beSl > currentSl : beSl < currentSl);
        const beSafe = isLong ? (curPx > beSl * 1.0015) : (curPx < beSl * 0.9985);
        if (!trade.slMovedToBreakeven && beBetter && beSafe) {
          let okBe = false;
          if (hasExchangePos && traderEnabled) {
            const r = await bracket.ratchetBreakeven({
              client: trader,
              sym,
              meta: trade,
              beSlPrice: beSl,
              currentPrice: curPx,
              retryDelayMs,
            });
            okBe = Boolean(r?.success && !r?.alreadyBetterSl);
          } else {
            trade.slPrice = beSl;
            trade.currentSlPrice = beSl;
            trade.slMovedToBreakeven = true;
            okBe = true;
          }
          if (okBe) {
            summary.movedToBe.push(`${sym} (${progressPct.toFixed(0)}% TP → BE ${fmtPrice(beSl)})`);
            continue;
          }
        }
        summary.kept.push(`${sym} (${progressPct.toFixed(0)}% TP — giữ SL)`);
        continue;
      }

      // ── NHÓM C: Đang âm (< 0%, vào muộn cuối sóng) ──
      // 🛡️ WHIPSAW_STORM (disableWeakCut=true): TUYỆT ĐỐI TẮT cắt sớm lệnh âm để không bị chém lỗ 2 đầu!
      if (progressPct < 0 && mode === 'harvest' && !disableWeakCut) {
        const hasBetaRisk = filledSide.length >= 2 || evalResult.waveSeverity === 'SEVERE';
        const totalSlDist = trade.slPrice ? Math.abs(trade.entryPrice - trade.slPrice) : 0;
        const lossRatioOfSl = totalSlDist > 0 ? (Math.abs(currentGainDist) / totalSlDist) : 0;
        const rawLossPct = trade.entryPrice > 0 ? (Math.abs(currentGainDist) / trade.entryPrice) * 100 : 0;
        const minWeakCutLossPct = parseFloat(process.env.WAVE_WEAK_CUT_MIN_LOSS_PCT || '1.2');

        if (hasBetaRisk && rawLossPct >= minWeakCutLossPct && lossRatioOfSl < 0.65) {
          const coinM15 = opts.coinM15Map?.[sym] || await fetchM15Recent(sym, 16).catch(() => []);
          const struct = btcWaveHarvest.checkCoinM15StructureBroken(coinM15, trade.direction, trade.entryPrice, curPx);
          if (struct.broken) {
            const cutRes = await closeTradeMarket({
              id: trade.id,
              symbol: sym,
              source: 'wave_reversal_weak_cut',
              silent: true,
              trader,
              bracket,
              tradesList: list,
              skipSave: Boolean(opts.skipSave),
              skipRecord: Boolean(opts.skipRecord),
            });
            if (cutRes?.ok) {
              summary.cutWeak.push(`${sym} (${cutRes.rawPct >= 0 ? '+' : ''}${cutRes.rawPct}% — M15 gãy cấu trúc)`);
              continue;
            }
            summary.errors.push(`${sym} weak-cut: ${cutRes?.error || 'failed'}`);
          }
        }
      }

      if (isWhipsaw && progressPct < 0 && disableWeakCut) {
        summary.kept.push(`${sym} ${trade.direction} (${progressPct.toFixed(0)}% TP — giữ Hard SL, tắt cắt sớm bão 2 đầu)`);
      } else {
        summary.kept.push(`${sym} (${progressPct.toFixed(0)}% TP — giữ nguyên SL)`);
      }
    }
  }

  if (!opts.skipSave) saveTrades();

  const totalActions = summary.canceledLimits.length + summary.harvestedPartial.length +
    summary.closedFull.length + summary.tightenedSl.length + summary.movedToBe.length + summary.cutWeak.length;

  if (totalActions > 0 || isWhipsaw) {
    btcWaveHarvest.markWaveReversalTriggered(threatenedSide, nowMs, true);
  }

  log.trade(`[WaveHarvest] ${isWhipsaw ? '🌪️ Kích hoạt WHIPSAW_STORM (Bão quét 2 đầu)' : `🌊 Kích hoạt Tầng 2 (${mode}) bảo vệ chiều ${threatenedSide}`}: ` +
    `harvest50=${summary.harvestedPartial.length}, closeFull=${summary.closedFull.length}, ` +
    `tightSL=${summary.tightenedSl.length}, moveBE=${summary.movedToBe.length}, ` +
    `cutWeak=${summary.cutWeak.length}, cancelLim=${summary.canceledLimits.length}, kept=${summary.kept.length}`);

  if (!opts.silent && (totalActions > 0 || (isWhipsaw && filledSide.length > 0))) {
    const dirIcon = isWhipsaw ? '🌪️ CẢ 2 CHIỀU' : (threatenedSide === 'LONG' ? '🟢 LONG' : '🔴 SHORT');
    const headerTitle = isWhipsaw
      ? `🌪️🛡️ <b>BÃO QUÉT 2 ĐẦU BTC (WHIPSAW_STORM) — CHẾ ĐỘ TRÚ ẨN</b>`
      : `🌊⚡ <b>THU HOẠCH SÓNG LỚN BTC (${mode.toUpperCase()}) — BẢO VỆ CHIỀU ${dirIcon}</b>`;
    const lines = [
      headerTitle,
      `━━━━━━━━━━━━━━━━`,
      `• <b>Sóng gốc:</b> ${evalResult.waveReason}`,
      `• <b>Diễn biến BTC:</b> ${evalResult.reversalReason}`,
      `• <b>Chế độ:</b> ${evalResult.breadthReason}`,
      `━━━━━━━━━━━━━━━━`,
    ];
    if (summary.harvestedPartial.length) lines.push(`💰 <b>Chốt 50% + Khóa SL:</b> ${summary.harvestedPartial.join(' | ')}`);
    if (summary.closedFull.length)       lines.push(`⚡ <b>Đóng Market 100%:</b> ${summary.closedFull.join(' | ')}`);
    if (summary.tightenedSl.length)      lines.push(`🔒 <b>Siết SL khóa lãi:</b> ${summary.tightenedSl.join(' | ')}`);
    if (summary.movedToBe.length)        lines.push(`🛡️ <b>Kéo về Breakeven:</b> ${summary.movedToBe.join(' | ')}`);
    if (summary.cutWeak.length)          lines.push(`✂️ <b>Cắt sớm lệnh yếu:</b> ${summary.cutWeak.join(' | ')}`);
    if (summary.canceledLimits.length)   lines.push(`✕ <b>Hủy Limit chờ:</b> ${summary.canceledLimits.join(', ')}`);
    if (summary.kept.length)             lines.push(`👁️ <b>Giữ nguyên SL:</b> ${summary.kept.join(', ')}`);
    if (mode === 'alert' || summary.kept.length > 0 || summary.harvestedPartial.length > 0) {
      lines.push(`━━━━━━━━━━━━━━━━`);
      if (isWhipsaw) {
        lines.push(`<i>🛡️ Đã khóa mở lệnh mới 2 chiều 30p (tự mở sớm sau 15p nếu 2 nến M15 hạ nhiệt) &amp; TẮT cắt sớm lệnh âm để tránh bị chém 2 đầu.</i>`);
      } else {
        lines.push(`<i>💡 Muốn đóng sạch toàn bộ chiều ${threatenedSide}: nhắn <code>/closeall ${threatenedSide.toLowerCase()}</code></i>`);
      }
    }
    notifyFn([lines.join('\n')]).catch(() => {});
  }

  return summary;
}

/**
 * Điều phối kiểm tra định kỳ (mỗi 1p trong checkActiveTrades hoặc 0ms khi có BTC Flash).
 * - Chỉ tải nến M15 của BTC tối đa 1 lần / 3 phút (và 0 lần nếu không có lệnh active).
 * - Khi BTC sóng bình thường → Gate 0 trả NO_BIG_BTC_WAVE, hoàn toàn không can thiệp.
 */
async function checkAndRunBigBtcWaveHarvest(opts = {}) {
  if (btcWaveHarvest.getWaveReversalMode() === 'off') {
    return { triggered: false, reason: 'MODE_OFF' };
  }
  if (_waveHarvestRunning && !opts.bypassLock) {
    return { triggered: false, reason: 'IN_FLIGHT' };
  }
  const list = Array.isArray(opts.tradesList) ? opts.tradesList : activeTrades;
  const hasActiveTrades = list.some(t => t && t.status === 'active');
  const whipsawActive = btcWaveHarvest.isWhipsawStormActive(opts.nowMs || Date.now()).active;
  if (!hasActiveTrades && !whipsawActive) {
    return { triggered: false, reason: 'NO_ACTIVE_TRADES' };
  }

  _waveHarvestRunning = true;
  try {
    const nowMs = opts.nowMs || Date.now();
    let btcM15 = opts.btcM15Candles || null;
    if (!btcM15 && !isIpBanned()) {
      const lastLive = Array.isArray(_cachedWaveBtcM15) && _cachedWaveBtcM15.length > 0
        ? _cachedWaveBtcM15[_cachedWaveBtcM15.length - 1]
        : null;
      const lastLiveOpenTime = Number(lastLive?.openTime || lastLive?.t || 0);
      // Bắt buộc làm mới ngay khi vượt qua ranh giới nến 15 phút (tránh dùng nến đóng cũ từ chu kỳ trước như case 14:31)
      const crossedBarBoundary = lastLiveOpenTime > 1e12 && nowMs >= (lastLiveOpenTime + 15 * 60_000);
      const stale = !_cachedWaveBtcM15 || crossedBarBoundary || (nowMs - _lastWaveBtcFetchAt >= WAVE_BTC_FETCH_TTL_MS);
      if (stale || opts.forceBtcFetch) {
        const fetched = await fetchM15Recent('BTC', 25, { maxAgeMs: 45_000 }).catch(() => null);
        if (Array.isArray(fetched) && fetched.length >= 10) {
          _cachedWaveBtcM15 = fetched;
          _lastWaveBtcFetchAt = nowMs;
          try { require('./btcFlashGuard').updateBtcM15Candles(fetched, nowMs); } catch (_) {}
        }
      }
      btcM15 = _cachedWaveBtcM15;
    } else if (btcM15) {
      try { require('./btcFlashGuard').updateBtcM15Candles(btcM15, nowMs); } catch (_) {}
    }

    const evalRes = btcWaveHarvest.evaluateWaveReversal({
      activeTrades: list,
      priceMap: opts.priceMap || _lastMarkPrices,
      btcM15Candles: btcM15,
      nowMs,
    });
    if (!evalRes.triggered) {
      return evalRes;
    }

    const execRes = await executeWaveReversalHarvest(evalRes, {
      ...opts,
      tradesList: list,
      nowMs,
    });
    return { triggered: true, evalResult: evalRes, execResult: execRes };
  } finally {
    _waveHarvestRunning = false;
  }
}

/**
 * Thực thi chu kỳ tái chấm điểm Confluence + AI Reviewer mỗi 2H cho lệnh LIMIT đang chờ khớp.
 * - Chưa đủ 2H từ lần chấm gần nhất → trả về { action: 'not_due' }.
 * - Nếu phát hiện position thực tế đã khớp trên Binance (miss WS event) → recover TP/SL & trả về { action: 'recovered' }.
 * - Nếu handler báo đạt chuẩn ({ keep: true }) → gia hạn lastPendingReevalAt, giữ nguyên LIMIT & trả về { action: 'kept' }.
 * - Nếu handler báo không đạt ({ keep: false }) → kiểm tra lại position lần cuối, hủy LIMIT trên sàn, khóa mốc 30p & trả về { action: 'canceled' }.
 * - Nếu lỗi mạng/API ({ error } hoặc throw) → fail-open giữ lệnh và hẹn thử lại sau 15 phút ({ action: 'retry_later' }).
 */
async function runPendingLimitReevalIfDue(trade, price, now = Date.now(), pendingMs = null, opts = {}) {
  const handler = typeof opts.handler === 'function' ? opts.handler : _pendingLimitReevalHandler;
  const reevalIntervalMs = Number(opts.intervalMs) > 0 ? Number(opts.intervalMs) : getPendingLimitReevalMs();
  const lastCheckMs = Number(trade?.lastPendingReevalAt || new Date(trade?.recommendedAt).getTime() || 0);
  if (
    !trade ||
    trade.entryFilled ||
    typeof handler !== 'function' ||
    lastCheckMs <= 0 ||
    (now - lastCheckMs) < reevalIntervalMs ||
    _pendingReevalInFlight.has(trade.id)
  ) {
    return { action: 'not_due' };
  }

  const isLong = trade.direction === 'LONG';
  const effPendingMs = typeof pendingMs === 'number' ? pendingMs : Math.max(0, now - new Date(trade.recommendedAt).getTime());
  const client = opts.client || binanceTrader;
  const clientEnabled = typeof client?.isEnabled === 'function' ? client.isEnabled() : Boolean(opts.client);

  _pendingReevalInFlight.add(trade.id);
  try {
    // Bước 0: Kiểm tra trước xem vị thế đã thực tế mở trên Binance chưa (phòng WS fill event bị miss)
    if (clientEnabled && typeof client.getPositionAmt === 'function') {
      const posAmt = await client.getPositionAmt(trade.symbol).catch(() => null);
      const expectedSign = isLong ? 1 : -1;
      if (posAmt !== null && Math.sign(posAmt) === expectedSign && Math.abs(posAmt) > 0) {
        const pendingH = (effPendingMs / 3_600_000).toFixed(1);
        log.warn(`REEVAL RECOVERY: ${trade.symbol} ${trade.direction} — position tồn tại trên Binance sau ${pendingH}h, WS fill event bị miss → recover`);
        trade.entryFilled = true;
        if (!opts.skipSave) saveTrades();
        if (!opts.skipWs) ensureMarkPriceWS(trade.symbol);
        _fillCheckMs.delete(trade.id);
        const erTpOrderId = typeof client.placeTPAfterEntry === 'function'
          ? await client.placeTPAfterEntry(trade).catch(e => {
            log.warn(`REEVAL RECOVERY: đặt TP thất bại ${trade.symbol}`, { error: e.message });
            return null;
          })
          : null;
        if (!trade.binanceSlOrderId && trade.slPrice && typeof client.placeSLAfterFill === 'function') {
          await client.placeSLAfterFill(trade).catch(e => {
            log.warn(`REEVAL RECOVERY: đặt Hard STOP_MARKET SL thất bại ${trade.symbol}`, { error: e.message });
            return null;
          });
        }
        if (!opts.skipSave) saveTrades();
        if (!opts.silent) {
          const slLine = trade.binanceSlOrderId
            ? `🛑 SL sàn đã đặt:  <code>#${trade.binanceSlOrderId}</code>  tại  <code>${fmtPrice(trade.slPrice)}</code>\n`
            : `🛡️ Bot tiếp tục theo dõi TP/SL\n`;
          sendMessages([
            `⚠️ <b>PHỤC HỒI LỆNH — ${trade.symbol} ${isLong ? '🟢 LONG' : '🔴 SHORT'}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `Bot phát hiện lệnh đã fill trên Binance nhưng WS event bị mất (${pendingH}h)\n` +
            `💰 Entry:  <code>${fmtPrice(trade.entryPrice)}</code>\n` +
            (erTpOrderId ? `🎯 TP đã đặt:  <code>#${erTpOrderId}</code>  tại  <code>${fmtPrice(trade.targetPrice)}</code>\n` : `⚠️ TP đặt thất bại — kiểm tra ngay!\n`) +
            slLine,
          ], 1500, NEWS_CHAT_ID).catch(() => {});
        }
        return { action: 'recovered' };
      }
    }

    const res = await handler(trade, price);
    if (!res || res.error) {
      trade.lastPendingReevalAt = now - reevalIntervalMs + 15 * 60_000;
      if (!opts.skipSave) saveTrades();
      log.warn(`[PendingLimit Re-Eval 2H] ${trade.symbol} ${trade.direction}: Lỗi dữ liệu (${res?.error || 'no_result'}) — giữ nguyên LIMIT, thử lại sau 15p`);
      return { action: 'retry_later', error: res?.error || 'no_result' };
    }

    if (res.keep) {
      trade.lastPendingReevalAt = now;
      trade.pendingReevalCount = (trade.pendingReevalCount || 0) + 1;
      if (typeof res.score === 'number') trade.confluenceScore = res.score;
      if (typeof res.winProbability === 'number') trade.winProbability = +(res.winProbability * 100).toFixed(1);
      if (!opts.skipSave) saveTrades();
      const waitH = (effPendingMs / 3_600_000).toFixed(1);
      log.system(`[PendingLimit Re-Eval 2H] ♻️✓ ${trade.symbol} ${trade.direction} ĐẠT CHUẨN (${res.reason || 'PASS'}) → Giữ tiếp LIMIT @ ${fmtPrice(trade.entryPrice)} (lần ${trade.pendingReevalCount}, chờ ${waitH}h)`);
      return { action: 'kept', result: res };
    }

    // Không còn đạt chuẩn -> kiểm tra lại position lần cuối rồi hủy LIMIT
    if (clientEnabled) {
      if (typeof client.getPositionAmt === 'function') {
        const posAmt2 = await client.getPositionAmt(trade.symbol).catch(() => null);
        const expectedSign = isLong ? 1 : -1;
        if (posAmt2 !== null && Math.sign(posAmt2) === expectedSign && Math.abs(posAmt2) > 0) {
          log.warn(`[PendingLimit Re-Eval 2H] ${trade.symbol} ${trade.direction}: Đã kịp khớp vị thế trong lúc chấm lại → Recover thay vì hủy!`);
          trade.entryFilled = true;
          if (!opts.skipSave) saveTrades();
          if (!opts.skipWs) ensureMarkPriceWS(trade.symbol);
          if (typeof client.placeTPAfterEntry === 'function') await client.placeTPAfterEntry(trade).catch(() => {});
          if (!trade.binanceSlOrderId && trade.slPrice && typeof client.placeSLAfterFill === 'function') {
            await client.placeSLAfterFill(trade).catch(() => {});
          }
          if (!opts.skipSave) saveTrades();
          return { action: 'recovered' };
        }
      }
      if (typeof client.cancelEntryOrder === 'function') await client.cancelEntryOrder(trade).catch(() => {});
      if (trade.binanceSlOrderId && typeof client.cancelAlgoOrderById === 'function') client.cancelAlgoOrderById(trade.symbol, trade.binanceSlOrderId).catch(() => {});
      if (trade.binanceTpOrderId && typeof client.cancelOrderById === 'function') client.cancelOrderById(trade.symbol, trade.binanceTpOrderId).catch(() => {});
    }

    try { require('./bounceCancel').addLevelCooldown(trade.symbol, trade.targetLevel || trade.entryPrice, 30 * 60 * 1000); } catch {}
    const waitH = (effPendingMs / 3_600_000).toFixed(1);
    const reevalHoursLabel = (reevalIntervalMs / 3_600_000).toFixed(0);
    trade.status = 'canceled';
    trade.closedAt = new Date();
    trade.cancelReason = 'limit_reeval_2h_cancel';
    trade.canceledReason = res.reason || 'FAILED_2H_REEVAL';
    if (!opts.skipSave) saveTrades();
    if (!opts.skipWs) _wsBroadcast('trades', activeTrades.filter(t => t.status === 'active'));

    // Chuyển kèo xuống Shadow (PENDING_LIMIT) nếu không phải Hard Filter và giá chưa chạy quá 30% TP
    let demotedShadow = null;
    let shadowSkipNote = '';
    const failCategory = res.failCategory || (
      /^AI VETO/i.test(String(res.reason || '')) ? 'AI_VETO'
      : (/^Hard Filter|DISQUALIFIED/i.test(String(res.reason || '')) ? 'HARD_FILTER' : 'CONFLUENCE_LOW')
    );
    const entryNum = Number(trade.entryPrice || 0);
    const slNum = Number(trade.slPrice || 0);
    const tpNum = Number(trade.targetPrice || 0);
    const canDemoteCategory = failCategory === 'CONFLUENCE_LOW' || failCategory === 'AI_VETO';
    if (!opts.skipShadow && canDemoteCategory && entryNum > 0 && slNum > 0 && tpNum > 0) {
      const maxTpProg = parseFloat(process.env.SHADOW_REEVAL_MAX_TP_PROGRESS || '0.30');
      const tpSpan = Math.abs(tpNum - entryNum);
      const tpProgress = (Number(price) > 0 && tpSpan > 0)
        ? (isLong ? (Number(price) - entryNum) / tpSpan : (entryNum - Number(price)) / tpSpan)
        : 0;
      if (tpProgress > maxTpProg) {
        shadowSkipNote = `bỏ qua Shadow (giá đã chạy ${(tpProgress * 100).toFixed(0)}% TP > ${(maxTpProg * 100).toFixed(0)}%)`;
      } else {
        try {
          const { registerShadowTrade } = require('./shadowTracker');
          const vetoCategory = failCategory === 'AI_VETO'
            ? 'PENDING_LIMIT_REEVAL_2H_AI_VETO'
            : 'PENDING_LIMIT_REEVAL_2H_CONFLUENCE';
          const excludeFromRetrain = failCategory !== 'AI_VETO';
          demotedShadow = registerShadowTrade({
            symbol: trade.symbol,
            direction: trade.direction,
            signal: trade.direction,
            entryPrice: entryNum,
            targetLevel: trade.targetLevel || entryNum,
            slPrice: slNum,
            tpPrice: tpNum,
            beTriggerPrice: trade.beTriggerPrice,
            leverage: trade.leverage,
            margin: trade.margin || trade.tradeAmount || 5,
            markPrice: Number(price) > 0 ? Number(price) : entryNum,
            score: typeof res.score === 'number' ? res.score : (trade.confluenceScore || 0),
            scoreReasons: Array.isArray(res.scoreReasons) ? res.scoreReasons : [],
            winProbability: typeof res.winProbability === 'number' ? res.winProbability : null,
            keyFactors: Array.isArray(res.keyFactors) ? res.keyFactors : [],
            excludeFromRetrain,
          }, `${vetoCategory}: ${res.reason || 'FAILED_2H_REEVAL'}`);
        } catch (shErr) {
          log.warn(`[PendingLimit Re-Eval 2H] Lỗi đẩy ${trade.symbol} xuống Shadow: ${shErr.message}`);
        }
      }
    } else if (failCategory === 'HARD_FILTER') {
      shadowSkipNote = 'bỏ qua Shadow (Hard Filter)';
    }

    log.system(`[PendingLimit Re-Eval 2H] ♻️🛑 HỦY LIMIT ${trade.symbol} ${trade.direction} @ ${fmtPrice(trade.entryPrice)} sau ${waitH}h chờ — Lý do: ${res.reason}${demotedShadow ? ` → 👁️ Chuyển xuống Shadow (${demotedShadow.status}${demotedShadow.excludeFromRetrain ? ', excludeFromRetrain' : ''})` : (shadowSkipNote ? ` (${shadowSkipNote})` : '')}`);
    if (!opts.silent) {
      const footerNote = demotedShadow
        ? `<i>👁️ Đã hủy LIMIT thật để bảo vệ vốn & chuyển xuống <b>Shadow (${demotedShadow.status})</b> — ShadowReEval 30p sẽ tự đẩy lại nếu đạt chuẩn.</i>`
        : `<i>🤖 Chấm lại Confluence + AI Reviewer không còn đạt chuẩn → Hủy lệnh bảo vệ vốn${shadowSkipNote ? ` (${shadowSkipNote})` : ' (khóa mốc 30p)'}.</i>`;
      sendMessages([
        `♻️🛑 <b>HỦY LỆNH LIMIT (CHẤM LẠI ${reevalHoursLabel}H KHÔNG ĐẠT)</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `• Coin: <b>${trade.symbol} ${isLong ? '🟢 LONG' : '🔴 SHORT'}${trade.leverage ? ` ⚡x${trade.leverage}` : ''}</b>\n` +
        `• Entry: <code>${fmtPrice(trade.entryPrice)}</code> | Giá HT: <code>${fmtPrice(price)}</code>\n` +
        `• Đã chờ: <b>${waitH}h</b>\n` +
        `• Lý do: <b>${res.reason}</b>\n` +
        footerNote
      ], 1500, NEWS_CHAT_ID).catch(() => {});
    }
    return {
      action: 'canceled',
      reason: res.reason,
      shadowDemoted: Boolean(demotedShadow),
      shadowId: demotedShadow?.id || null,
      excludeFromRetrain: demotedShadow ? Boolean(demotedShadow.excludeFromRetrain) : null
    };
  } catch (err) {
    trade.lastPendingReevalAt = now - reevalIntervalMs + 15 * 60_000;
    if (!opts.skipSave) saveTrades();
    log.warn(`[PendingLimit Re-Eval 2H] Lỗi chấm lại ${trade.symbol} ${trade.direction}: ${err.message} — thử lại sau 15p`);
    return { action: 'retry_later', error: err.message };
  } finally {
    _pendingReevalInFlight.delete(trade.id);
  }
}

function pruneMonitorCaches(now = Date.now(), protectedSymbols = null) {
  const slMaxAge = SL_TP_RECOVERY_COOLDOWN_MS * 2;
  for (const [k, ts] of _slTpRecoveryAt.entries()) {
    if (!ts || (now - ts >= slMaxAge)) _slTpRecoveryAt.delete(k);
  }
  const fillMaxAge = WS_FILL_FALLBACK_MS * 2;
  for (const [k, ts] of _fillCheckMs.entries()) {
    if (!ts || (now - ts >= fillMaxAge)) _fillCheckMs.delete(k);
  }
  const keepSyms = new Set(['BTC', 'ETH']);
  for (const t of activeTrades) {
    if (t?.status === 'active' && t.symbol) keepSyms.add(t.symbol);
  }
  if (protectedSymbols) {
    for (const s of protectedSymbols) keepSyms.add(s);
  }
  for (const sym of Object.keys(_lastMarkPrices)) {
    if (!keepSyms.has(sym)) delete _lastMarkPrices[sym];
  }
}

/**
 * Nạp nến M15 BTC định kỳ (tối đa 1 lần / 60s hoặc khi qua ranh giới nến 15p) để:
 * 1. Cập nhật ATR14 M15 (%) cho bộ ngưỡng BTC Flash Guard thích ứng ($45k vs $80k).
 * 2. Quét Tầng M15 Macro Flash Pump/Dump trên bot-new (đồng bộ bot-h4, dùng chung cache _cachedWaveBtcM15).
 */
async function refreshBtcM15FlashGuard(opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  if (isIpBanned() && !opts.btcM15Candles) return null;
  let btcM15 = opts.btcM15Candles || null;
  if (!btcM15) {
    const lastLive = Array.isArray(_cachedWaveBtcM15) && _cachedWaveBtcM15.length > 0
      ? _cachedWaveBtcM15[_cachedWaveBtcM15.length - 1]
      : null;
    const lastLiveOpenTime = Number(lastLive?.openTime || lastLive?.t || 0);
    const crossedBarBoundary = lastLiveOpenTime > 1e12 && nowMs >= (lastLiveOpenTime + 15 * 60_000);
    const stale = !_cachedWaveBtcM15 || crossedBarBoundary || (nowMs - _lastWaveBtcFetchAt >= BTC_FLASH_M15_POLL_MS);
    if (stale || opts.force) {
      const fetched = await fetchM15Recent('BTC', 25, { maxAgeMs: 45_000 }).catch(() => null);
      if (Array.isArray(fetched) && fetched.length >= 10) {
        _cachedWaveBtcM15 = fetched;
        _lastWaveBtcFetchAt = nowMs;
      }
    }
    btcM15 = _cachedWaveBtcM15;
  }
  if (!Array.isArray(btcM15) || btcM15.length < 2) return null;
  try {
    return require('./btcFlashGuard').updateBtcM15Candles(btcM15, nowMs);
  } catch (_) {
    return null;
  }
}

/**
 * Hàm quyết định thuần túy cho AI Pre-Fill Cancel (2-Strike Confirmation — đồng bộ bot-h4).
 * - Chỉ xét lệnh LIMIT đang chờ khớp (!entryFilled && binanceEntryOrderId), miễn trừ lệnh đẩy tay manual_shadow_promote.
 * - Chỉ kích hoạt khi giá áp sát Entry <= 0.35% hoặc đã chạm Entry (hasTouchedEntry).
 * - SPREAD_WIDE_DANGER: hủy ngay lập tức; Taker <=12% / >=88% hoặc WALL_CRUSHING_ENTRY: yêu cầu xác nhận 2 nhịp liên tiếp (~3-4s).
 */
function evaluatePreFillCancel(trade, markPrice, micro, nowMs = Date.now()) {
  if (process.env.ENABLE_AI_PREFILL_CANCEL === 'false') {
    return { action: 'skip', reason: 'DISABLED' };
  }
  if (!trade || trade.status !== 'active' || trade.entryFilled || !trade.binanceEntryOrderId) {
    return { action: 'skip', reason: 'NOT_PENDING_LIMIT' };
  }
  if (trade.source === 'manual_shadow_promote') {
    return { action: 'skip', reason: 'MANUAL_SHADOW_PROMOTE' };
  }
  const entry = Number(trade.entryPrice);
  const px = Number(markPrice);
  if (!(entry > 0) || !(px > 0)) {
    return { action: 'skip', reason: 'INVALID_PRICE' };
  }
  const distToEntryPct = Math.abs(px - entry) / entry * 100;
  if (distToEntryPct > 0.35 && trade.hasTouchedEntry !== true) {
    return { action: 'skip', reason: 'FAR_FROM_ENTRY' };
  }
  if (!micro || typeof micro !== 'object') {
    return { action: 'safe' };
  }

  const isLong = trade.direction === 'LONG';
  const takerBuyRatio = Number(micro.takerBuyRatio);
  let cancelReason = null;

  if (isLong) {
    if (Number.isFinite(takerBuyRatio) && takerBuyRatio <= 0.12) {
      cancelReason = `Áp lực xả Taker hoảng loạn cực đoan (Taker Buy chỉ chiếm ${(takerBuyRatio * 100).toFixed(1)}% <= 12%)`;
    } else if (micro.spread === 'SPREAD_WIDE_DANGER') {
      cancelReason = `Độ dãn Spread nguy hiểm (${Number(micro.spreadPct || 0).toFixed(3)}%), thanh khoản cạn kiệt`;
    } else if (micro.wall === 'WALL_CRUSHING_ENTRY') {
      cancelReason = `Tường xả khổng lồ đè sát Entry ($${micro.wallNotionalUsd} USDT @ $${micro.wallPrice})`;
    }
  } else {
    if (Number.isFinite(takerBuyRatio) && takerBuyRatio >= 0.88) {
      cancelReason = `Áp lực mua Taker hoảng loạn cực đoan (Taker Buy lên tới ${(takerBuyRatio * 100).toFixed(1)}% >= 88%)`;
    } else if (micro.spread === 'SPREAD_WIDE_DANGER') {
      cancelReason = `Độ dãn Spread nguy hiểm (${Number(micro.spreadPct || 0).toFixed(3)}%), thanh khoản cạn kiệt`;
    } else if (micro.wall === 'WALL_CRUSHING_ENTRY') {
      cancelReason = `Tường mua khổng lồ đè sát Entry ($${micro.wallNotionalUsd} USDT @ $${micro.wallPrice})`;
    }
  }

  if (!cancelReason) {
    trade._microDangerStrikes = 0;
    return { action: 'safe' };
  }

  const isUrgent = micro.spread === 'SPREAD_WIDE_DANGER';
  if (!isUrgent && (!trade._microDangerStrikes || trade._microDangerStrikes < 1)) {
    trade._microDangerStrikes = 1;
    trade._lastMicroScanTime = nowMs - 1000; // Cho phép quét lại xác nhận sau ~3 giây
    return { action: 'strike1', cancelReason, strikes: 1, urgent: false };
  }

  trade._microDangerStrikes = isUrgent ? 1 : 2;
  return { action: 'cancel', cancelReason, strikes: trade._microDangerStrikes, urgent: isUrgent };
}

/**
 * Thực thi AI Pre-Fill Cancel cho lệnh LIMIT đang chờ khớp trên bot-new (throttle 4s/lệnh + in-flight guard + race guard).
 */
async function checkAndRunPreFillCancel(trade, markPrice, opts = {}) {
  if (process.env.ENABLE_AI_PREFILL_CANCEL === 'false') return { action: 'skip', reason: 'DISABLED' };
  if (!trade || trade.status !== 'active' || trade.entryFilled || !trade.binanceEntryOrderId) {
    return { action: 'skip', reason: 'NOT_PENDING_LIMIT' };
  }
  if (trade.source === 'manual_shadow_promote') {
    return { action: 'skip', reason: 'MANUAL_SHADOW_PROMOTE' };
  }
  const entry = Number(trade.entryPrice);
  const px = Number(markPrice);
  if (!(entry > 0) || !(px > 0)) return { action: 'skip', reason: 'INVALID_PRICE' };

  const distToEntryPct = Math.abs(px - entry) / entry * 100;
  if (distToEntryPct > 0.35 && trade.hasTouchedEntry !== true) {
    return { action: 'skip', reason: 'FAR_FROM_ENTRY' };
  }

  const nowMs = opts.nowMs || Date.now();
  if (!opts.force && trade._lastMicroScanTime && (nowMs - trade._lastMicroScanTime < 4000)) {
    return { action: 'skip', reason: 'THROTTLED' };
  }
  const lockKey = trade.id || `${trade.symbol}_${trade.direction}`;
  if (_preFillScanInFlight.has(lockKey)) return { action: 'skip', reason: 'IN_FLIGHT' };

  _preFillScanInFlight.add(lockKey);
  trade._lastMicroScanTime = nowMs;
  try {
    let micro = opts.micro || null;
    if (!micro) {
      const { scanPreFillMicrostructure } = require('./signalEngine');
      micro = await scanPreFillMicrostructure(trade.symbol, entry, trade.direction, {
        rank: trade.marketCapRank || 999,
        slPct: trade.slPct || 0,
        leverage: trade.leverage || 0,
      });
    }

    const decision = evaluatePreFillCancel(trade, px, micro, nowMs);
    if (decision.action === 'strike1') {
      log.system(`[AutoTrade] ⚠️ [Microstructure Alert] ${trade.symbol} ${trade.direction} phát hiện: ${decision.cancelReason} -> Kích hoạt xác nhận nhịp 2 trước khi hủy.`);
      return decision;
    }
    if (decision.action !== 'cancel') {
      return decision;
    }

    // Re-check trạng thái sau khi await REST phòng WS đã fill trong lúc quét
    if (trade.status !== 'active' || trade.entryFilled) {
      return { action: 'already_filled' };
    }

    const trader = opts.trader || binanceTrader;
    const isLong = trade.direction === 'LONG';
    if (trader && typeof trader.isEnabled === 'function' && trader.isEnabled() && trade.binanceEntryOrderId) {
      await trader.cancelEntryOrder(trade).catch(() => {});
      if (trade.status !== 'active' || trade.entryFilled) {
        return { action: 'already_filled' };
      }
      // Race guard: vì giá đang sát Entry (<= 0.35%), xác nhận không có vị thế thực tế vừa khớp ngay trước lúc DELETE
      if (typeof trader.getPositionAmt === 'function') {
        const liveAmt = await trader.getPositionAmt(trade.symbol).catch(() => null);
        const expectedSign = isLong ? 1 : -1;
        if (liveAmt !== null && Math.sign(liveAmt) === expectedSign && Math.abs(liveAmt) > 0) {
          log.warn(`[AutoTrade] 🛡️ [AI Pre-Fill Cancel] ${trade.symbol} ${trade.direction} đã khớp vị thế trên sàn ngay trước khi hủy — giữ nguyên lệnh active!`);
          return { action: 'already_filled' };
        }
      }
    }

    try {
      const bc = require('./bounceCancel');
      bc.untrackLimit(trade.symbol, trade.targetLevel || trade.entryPrice);
      bc.addLevelCooldown(trade.symbol, trade.targetLevel || trade.entryPrice, 15 * 60_000);
    } catch (_) {}

    trade.status = 'canceled';
    trade.closedAt = new Date(nowMs);
    trade.cancelReason = 'ai_prefill_cancel';
    if (!opts.skipSave) saveTrades();
    _wsBroadcast('trades', activeTrades.filter(t => t.status === 'active'));

    log.system(
      `[AutoTrade] 🛡️ [AI Pre-Fill Cancel] ${trade.symbol} ${trade.direction}: ` +
      `Xác nhận cản suy yếu thực sự -> ${decision.cancelReason} -> Hủy LIMIT an toàn!`
    );
    if (!opts.silent) {
      sendMessages([
        `🛡️ <b>[AutoTrade] AI Hủy LIMIT Sớm (Bảo Vệ Vốn)</b>\n` +
        `• Coin: <b>${trade.symbol} (${trade.direction})</b>\n` +
        `• Entry: <b>${fmtPrice(entry)}</b> | Giá hiện tại: <b>${fmtPrice(px)}</b>\n` +
        `• Nguyên nhân: <b>${decision.cancelReason}</b>\n` +
        `• Hành động: <b>${decision.urgent ? 'Phát hiện Spread toác nguy hiểm' : 'Xác nhận 2 nhịp vi cấu trúc sụp đổ'} -> Hủy lệnh tránh dao rơi!</b>`
      ], 1500, NEWS_CHAT_ID).catch(() => {});
    }
    return { action: 'canceled', cancelReason: decision.cancelReason, urgent: decision.urgent };
  } finally {
    _preFillScanInFlight.delete(lockKey);
  }
}

/**
 * Hàm quyết định thuần túy cho M15 Panic Escape (đồng bộ 100% bot-h4):
 * - Chỉ xét vị thế ĐÃ KHỚP (entryFilled), chưa dời BE (slMovedToBreakeven), chưa kích hoạt isPanicEscape.
 * - Kiểm tra nến M15 vừa đóng (m15Candles[len - 2], phải đóng SAU thời điểm vào lệnh):
 *   1. Volume >= 2.5x TB 20 nến trước (slice(-22, -2))
 *   2. Giá trong nến từng bị đâm lún sâu >= 60% slDistance qua Entry
 *   3. Đóng nến ngược chiều áp đảo (LONG: nến ĐỎ đóng < Entry | SHORT: nến XANH đóng > Entry)
 * -> Dời TP Limit về Entry hòa vốn (+0.14% đệm phí 2 chiều).
 */
function evaluateM15PanicEscape(trade, m15Candles, nowMs = Date.now()) {
  if (process.env.ENABLE_M15_PANIC_ESCAPE === 'false') {
    return { trigger: false, reason: 'DISABLED' };
  }
  if (!trade || trade.status !== 'active' || !trade.entryFilled) {
    return { trigger: false, reason: 'NOT_FILLED' };
  }
  if (trade.isPanicEscape) {
    return { trigger: false, reason: 'ALREADY_PANIC_ESCAPE' };
  }
  if (trade.slMovedToBreakeven) {
    return { trigger: false, reason: 'ALREADY_BREAKEVEN' };
  }
  if (!Array.isArray(m15Candles) || m15Candles.length < 22) {
    return { trigger: false, reason: 'INSUFFICIENT_CANDLES' };
  }
  const entryPrice = Number(trade.entryPrice);
  const slPrice = Number(trade.slPrice);
  if (!(entryPrice > 0) || !(slPrice > 0)) {
    return { trigger: false, reason: 'INVALID_PRICES' };
  }

  const lastClosedM15 = m15Candles[m15Candles.length - 2];
  if (!lastClosedM15) return { trigger: false, reason: 'NO_CLOSED_BAR' };

  const openTime = Number(lastClosedM15.openTime ?? lastClosedM15.t ?? 0);
  const m15CloseTime = openTime > 0 ? (openTime + 15 * 60_000) : 0;
  const entryTime = Number(trade.filledAt ? new Date(trade.filledAt).getTime() : 0)
    || Number(trade.recommendedAt ? new Date(trade.recommendedAt).getTime() : 0)
    || (nowMs - 15 * 60_000);

  if (!(m15CloseTime > entryTime)) {
    return { trigger: false, reason: 'CANDLE_BEFORE_ENTRY', m15CloseTime };
  }
  if (trade._lastCheckedM15VolCloseTime === m15CloseTime) {
    return { trigger: false, reason: 'ALREADY_CHECKED_BAR', m15CloseTime };
  }

  const base20 = m15Candles.slice(-22, -2);
  const avgBaseVolM15 = base20.reduce((s, c) => s + Number(c?.volume ?? c?.v ?? 0), 0) / 20;
  const vol = Number(lastClosedM15.volume ?? lastClosedM15.v ?? 0);
  const open = Number(lastClosedM15.open ?? lastClosedM15.o ?? 0);
  const high = Number(lastClosedM15.high ?? lastClosedM15.h ?? 0);
  const low  = Number(lastClosedM15.low  ?? lastClosedM15.l ?? 0);
  const close = Number(lastClosedM15.close ?? lastClosedM15.c ?? 0);
  const closedRatio = avgBaseVolM15 > 0 ? (vol / avgBaseVolM15) : 0;

  const isLong = trade.direction === 'LONG';
  const hasVolSurge = avgBaseVolM15 > 0 && closedRatio >= 2.5;
  const slDistance = Math.abs(entryPrice - slPrice);
  const deepPlungeDistance = slDistance * 0.60;
  const isDeepPlunge = slDistance > 0 && (isLong
    ? (low <= entryPrice - deepPlungeDistance)
    : (high >= entryPrice + deepPlungeDistance));
  const isOpposingPressure = isLong
    ? (close < open && close < entryPrice)
    : (close > open && close > entryPrice);

  if (hasVolSurge && isDeepPlunge && isOpposingPressure) {
    const escapeTpPrice = Number((entryPrice * (isLong ? 1.0014 : 0.9986)).toFixed(8));
    return {
      trigger: true,
      absorption: false,
      m15CloseTime,
      closedRatio: parseFloat(closedRatio.toFixed(2)),
      closePrice: close,
      escapeTpPrice,
      direction: trade.direction,
    };
  }

  if (hasVolSurge && isDeepPlunge && !isOpposingPressure) {
    return {
      trigger: false,
      absorption: true,
      m15CloseTime,
      closedRatio: parseFloat(closedRatio.toFixed(2)),
      closePrice: close,
    };
  }

  return {
    trigger: false,
    absorption: false,
    m15CloseTime,
    closedRatio: parseFloat(closedRatio.toFixed(2)),
  };
}

/**
 * Thực thi M15 Panic Escape cho vị thế đã khớp trên bot-new (throttle 45s/lệnh + dịch TP Limit trực tiếp trên sàn).
 */
async function checkAndApplyM15PanicEscape(trade, currentPrice, opts = {}) {
  if (process.env.ENABLE_M15_PANIC_ESCAPE === 'false') return { triggered: false, reason: 'DISABLED' };
  if (!trade || trade.status !== 'active' || !trade.entryFilled || trade.isPanicEscape || trade.slMovedToBreakeven) {
    return { triggered: false, reason: 'INELIGIBLE' };
  }
  const nowMs = opts.nowMs || Date.now();
  if (!opts.force && trade._lastM15VolCheck && (nowMs - trade._lastM15VolCheck < 45_000)) {
    return { triggered: false, reason: 'THROTTLED' };
  }
  const lockKey = trade.id || `${trade.symbol}_${trade.direction}`;
  if (_m15PanicEscapeInFlight.has(lockKey)) return { triggered: false, reason: 'IN_FLIGHT' };

  _m15PanicEscapeInFlight.add(lockKey);
  trade._lastM15VolCheck = nowMs;
  try {
    const m15s = Array.isArray(opts.m15Candles)
      ? opts.m15Candles
      : await fetchM15Recent(trade.symbol, 25, { maxAgeMs: 45_000 }).catch(() => null);
    const evalRes = evaluateM15PanicEscape(trade, m15s, nowMs);
    if (evalRes.m15CloseTime > 0 && evalRes.reason !== 'CANDLE_BEFORE_ENTRY') {
      trade._lastCheckedM15VolCloseTime = evalRes.m15CloseTime;
    }

    const isLong = trade.direction === 'LONG';
    if (evalRes.absorption) {
      log.system(
        `[AutoTrade] ℹ️ [M15 Vol Surge Absorption] ${trade.symbol} (${trade.direction}): ` +
        `M15 bùng nổ Volume (${evalRes.closedRatio}x TB) nhưng đóng nến ${isLong ? 'XANH/rút chân' : 'ĐỎ/đè râu'} thuận chiều ` +
        `-> Xác nhận lực cầu/cung đỡ giá tốt, giữ nguyên TP mục tiêu!`
      );
      return { triggered: false, absorption: true, evalRes };
    }
    if (!evalRes.trigger) {
      return { triggered: false, evalRes };
    }

    const trader = opts.trader || binanceTrader;
    const isLiveBinance = Boolean(trader && typeof trader.isEnabled === 'function' && trader.isEnabled() && trade.binanceQty);
    if (isLiveBinance && typeof trader.replaceTPOrder === 'function') {
      const newTpId = await trader.replaceTPOrder(trade, evalRes.escapeTpPrice).catch(e => {
        log.warn(`[M15 Panic Escape] Lỗi dời TP sàn cho ${trade.symbol}: ${e.message}`);
        return null;
      });
      if (!newTpId) {
        // Cho phép thử lại ở nhịp 45s kế tiếp nếu lỗi API tạm thời
        trade._lastCheckedM15VolCloseTime = 0;
        return { triggered: false, reason: 'REPLACE_TP_FAILED', evalRes };
      }
    } else {
      trade.targetPrice = evalRes.escapeTpPrice;
    }

    trade.isPanicEscape = true;
    trade.targetPct = 0.14;
    if (!opts.skipSave) saveTrades();
    _wsBroadcast('trades', activeTrades.filter(t => t.status === 'active'));

    log.system(
      `[AutoTrade] 🚨 [M15 Panic Escape] ${trade.symbol} (${trade.direction}): ` +
      `M15 đóng nến bùng nổ Volume (${evalRes.closedRatio}x TB 20 nến) kèm nến ${isLong ? 'ĐỎ' : 'XANH'} đâm lún sâu >= 60% SL ` +
      `-> Kích hoạt dời TP về Entry hòa vốn @ ${fmtPrice(evalRes.escapeTpPrice)}`
    );
    if (!opts.silent) {
      sendMessages([
        `🚨 <b>M15 Bùng Nổ Volume - Kích Hoạt Thoát Hiểm (Hòa Vốn Entry)</b>\n` +
        `• Coin: <b>${trade.symbol}</b> (${trade.direction})\n` +
        `• Entry: <b>${fmtPrice(trade.entryPrice)}</b>\n` +
        `• Nến M15 vừa đóng: <b>${isLong ? 'Nến ĐỎ giảm' : 'Nến XANH tăng'} (${evalRes.closedRatio}x TB 20 nến)</b>\n` +
        `• Giá đóng cửa: <b>${fmtPrice(evalRes.closePrice)}</b> (ngược chiều Entry)\n` +
        `• Đã dời TP thoát hiểm về Entry (+0.14% phí): <b>${fmtPrice(evalRes.escapeTpPrice)}</b> để đón nhịp giật râu thoát hàng!`
      ], 1500, NEWS_CHAT_ID).catch(() => {});
    }
    return { triggered: true, escapeTpPrice: evalRes.escapeTpPrice, evalRes };
  } finally {
    _m15PanicEscapeInFlight.delete(lockKey);
  }
}

module.exports = { parseTrades, addTrades, registerPromotedTrade, checkActiveTrades, getActiveTrades, sendActiveTradesSummary, runBacktest, initBinanceStream, syncManualPositions, updateActiveTrade, removeActiveTrade, closeTradeMarket, closeTradesByDirection, executeWaveReversalHarvest, checkAndRunBigBtcWaveHarvest, refreshBtcM15FlashGuard, evaluatePreFillCancel, checkAndRunPreFillCancel, evaluateM15PanicEscape, checkAndApplyM15PanicEscape, evaluatePostCloseCooldown, consumeSignalScanFlag, onWsPush, forceSyncBrakeOverride, checkAndApplyFractalTrailingSL, cancelPendingLimitsForFlash, setPendingLimitReevalHandler, getPendingLimitReevalMs, runPendingLimitReevalIfDue, classifySyncCloseByFillPrice, pruneMonitorCaches };