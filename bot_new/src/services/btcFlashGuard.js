'use strict';

/**
 * Real-time BTC Flash Guard — Phase 4 Bảo vệ biến tốc BTC 180s (0ms) + Tầng Nến M15 Macro
 *
 * Đồng bộ hoàn toàn với bot-h4 (ngưỡng thích ứng theo ATR14 M15 BTC & Volume USD $500M):
 * - Tự động co giãn ngưỡng % theo chế độ biến động thực tế (BTC $45k–$47k vs $80k–$100k)
 * - Khi chưa có ATR14 M15 (fallback/legacy test): giữ đúng ngưỡng mặc định ±1.00%/60s, ±1.50%/180s, ±1.40% M15, ±2.00% SEVERE
 * - Phân 2 mức thời gian khóa: MODERATE (8p, phạt nhẹ AI, không hủy Limit) vs SEVERE (25p, hủy Entry Limit ngược sóng)
 * - Cooldown chống lật chiều Ping-Pong tối thiểu 5 phút (vượt qua khi cú ngược >= flipOverride)
 */

const { log } = require('./logger');

const TICK_WINDOW_MS      = 180_000;  // 3 phút
const MODERATE_LOCK_MS    = 8 * 60 * 1000;  // 8 phút cho biến động vừa (chỉ phạt nhẹ AI x0.78, không hủy Limit)
const SEVERE_LOCK_MS      = 25 * 60 * 1000; // 25 phút cho bão thật
const TRIGGER_COOLDOWN_MS = 180_000; // Cooldown 3 phút giữa các lần cảnh báo cùng chiều
const FLIP_COOLDOWN_MS    = 5 * 60 * 1000; // Chống lật chiều Ping-Pong 5 phút
const FLIP_OVERRIDE_PCT   = 1.60;

const WS_60S_THRESHOLD_PCT  = parseFloat(process.env.BTC_FLASH_60S_PCT || '1.00');
const WS_180S_THRESHOLD_PCT = parseFloat(process.env.BTC_FLASH_180S_PCT || '1.50');
const M1_BODY_THRESHOLD_PCT = 0.90;
const M1_CASCADE_THRESHOLD_PCT = 1.30;
const M15_BODY_THRESHOLD_PCT = 1.40;
const M15_VOL_RATIO_MIN     = 2.2;
const M15_VOL_USD_ABS       = parseFloat(process.env.BTC_FLASH_M15_VOL_USD || '500000000'); // $500M USD notional
const M1_VOL_USD_ABS        = parseFloat(process.env.BTC_FLASH_M1_VOL_USD  || '50000000');
const SEVERE_THRESHOLD_PCT  = 2.00;

let _btcTickHistory = []; // [ { t: timestamp, p: price }, ... ]
let _lastTriggerTime = 0;
let _btcAtr15Pct = null;
let _lastTriggeredM15OpenTime = 0;
const _flashListeners = new Set();
let _flashState = {
  activeFlash: null,       // 'FLASH_DUMP' | 'FLASH_PUMP' | null
  severity: 'NORMAL',      // 'NORMAL' | 'MODERATE' | 'SEVERE'
  lockedUntil: 0,
  triggeredAt: 0,
  reason: '',
  velocityPct: 0,
  source: null
};

function _clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

/**
 * Tính ATR14 (%) trên chuỗi nến M15 BTC đã đóng (klines.slice(0, -1)).
 * Trả về % (VD 0.38 cho 0.38%) hoặc null nếu thiếu dữ liệu (< 16 nến).
 */
function computeBtcAtr15Pct(klines15m) {
  if (!Array.isArray(klines15m) || klines15m.length < 16) return null;
  const closed = klines15m.slice(0, -1);
  if (closed.length < 15) return null;
  const trs = [];
  for (let i = 1; i < closed.length; i++) {
    const h = Number(closed[i].high ?? closed[i].h ?? 0);
    const l = Number(closed[i].low ?? closed[i].l ?? 0);
    const pc = Number(closed[i - 1].close ?? closed[i - 1].c ?? 0);
    if (h > 0 && l > 0 && pc > 0) {
      trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    }
  }
  if (trs.length < 14) return null;
  let atr = trs.slice(0, 14).reduce((s, v) => s + v, 0) / 14;
  for (let i = 14; i < trs.length; i++) {
    atr = (atr * 13 + trs[i]) / 14;
  }
  const refClose = Number(closed[closed.length - 1].close ?? closed[closed.length - 1].c ?? 0);
  if (!(refClose > 0) || !(atr > 0)) return null;
  return parseFloat(((atr / refClose) * 100).toFixed(4));
}

/**
 * Tính bộ ngưỡng BTC Flash Guard thích ứng theo ATR14 M15 (%) của BTC (đồng bộ 100% bot-h4).
 * Khi atr15Pct == null: trả đúng bộ ngưỡng mặc định cũ.
 */
function getAdaptiveBtcFlashThresholds(atr15Pct = _btcAtr15Pct) {
  const atr = Number(atr15Pct);
  if (!Number.isFinite(atr) || atr <= 0) {
    return {
      adaptive: false,
      atr15Pct: null,
      ws60s: WS_60S_THRESHOLD_PCT,
      ws180s: WS_180S_THRESHOLD_PCT,
      m1Body: M1_BODY_THRESHOLD_PCT,
      m1Cascade: M1_CASCADE_THRESHOLD_PCT,
      m15Body: M15_BODY_THRESHOLD_PCT,
      severe: SEVERE_THRESHOLD_PCT,
      flipOverride: FLIP_OVERRIDE_PCT,
      m15VolRatio: M15_VOL_RATIO_MIN,
      m15VolUsdAbs: M15_VOL_USD_ABS,
      m1VolUsdAbs: M1_VOL_USD_ABS,
    };
  }
  const r2 = (v) => parseFloat(v.toFixed(2));
  return {
    adaptive: true,
    atr15Pct: parseFloat(atr.toFixed(4)),
    ws60s:        r2(_clamp(3.2 * atr, 1.25, 2.20)),
    ws180s:       r2(_clamp(4.6 * atr, 1.85, 3.00)),
    m1Body:       r2(_clamp(2.8 * atr, 1.10, 1.80)),
    m1Cascade:    r2(_clamp(4.0 * atr, 1.60, 2.60)),
    m15Body:      r2(_clamp(4.5 * atr, 1.80, 2.80)),
    severe:       r2(_clamp(6.0 * atr, 2.50, 3.80)),
    flipOverride: r2(_clamp(5.0 * atr, 2.10, 3.20)),
    m15VolRatio:  M15_VOL_RATIO_MIN,
    m15VolUsdAbs: M15_VOL_USD_ABS,
    m1VolUsdAbs:  M1_VOL_USD_ABS,
  };
}

function getBtcAtr15Pct() {
  return _btcAtr15Pct;
}

function onFlashTrigger(cb) {
  if (typeof cb === 'function') _flashListeners.add(cb);
}

function offFlashTrigger(cb) {
  _flashListeners.delete(cb);
}

function _emitFlashEvent(payload) {
  for (const cb of _flashListeners) {
    try { cb(payload); } catch (_) {}
  }
}

/**
 * Nạp tick giá BTC từ WebSocket 0ms
 * @param {number} price Giá BTC hiện tại
 * @param {number} [nowMs] Optional timestamp cho unit test
 */
function processBtcTick(price, nowMs = Date.now()) {
  if (!price || price <= 0 || isNaN(price)) return null;
  const now = nowMs;

  _btcTickHistory.push({ t: now, p: price });

  // Dọn dẹp tick cũ hơn 180s
  while (_btcTickHistory.length > 0 && _btcTickHistory[0].t < now - TICK_WINDOW_MS) {
    _btcTickHistory.shift();
  }

  // Tự động giải phóng trạng thái khóa nếu hết thời gian
  if (_flashState.lockedUntil && now >= _flashState.lockedUntil) {
    log.system(`[AutoTrade] 🔄 [BTC Guard] Thị trường BTC đã hạ nhiệt an toàn. Mở khóa giao dịch bình thường.`);
    _flashState = { activeFlash: null, severity: 'NORMAL', lockedUntil: 0, triggeredAt: 0, reason: '', velocityPct: 0, source: null };
  }

  // Cần ít nhất 4 tick và dữ liệu tích lũy >= 5 giây để tránh nhiễu
  if (_btcTickHistory.length < 4) return _flashState;
  const oldestTick = _btcTickHistory[0];
  if (now - oldestTick.t < 5_000) return _flashState;

  if (now - _lastTriggerTime < TRIGGER_COOLDOWN_MS) return _flashState;

  let max60 = 0, min60 = Infinity;
  let max180 = 0, min180 = Infinity;

  for (let i = _btcTickHistory.length - 1; i >= 0; i--) {
    const tick = _btcTickHistory[i];
    const age = now - tick.t;
    if (age <= 180_000) {
      if (tick.p > max180) max180 = tick.p;
      if (tick.p < min180) min180 = tick.p;
    }
    if (age <= 60_000) {
      if (tick.p > max60) max60 = tick.p;
      if (tick.p < min60) min60 = tick.p;
    }
  }

  const th = getAdaptiveBtcFlashThresholds(_btcAtr15Pct);
  const atrTag = th.adaptive ? ` [ATR15=${th.atr15Pct.toFixed(2)}% -> ±${th.ws60s}%/60s]` : '';

  const drop60  = max60 > 0 ? ((price - max60) / max60) * 100 : 0;
  const drop180 = max180 > 0 ? ((price - max180) / max180) * 100 : 0;

  // 1. Flash Dump tức thì (ngưỡng thích ứng ATR14 M15)
  if (drop60 <= -th.ws60s || drop180 <= -th.ws180s) {
    const changePct = drop60 <= -th.ws60s ? drop60 : drop180;
    const windowSec = drop60 <= -th.ws60s ? 60 : 180;
    const peakPrice = windowSec === 60 ? max60 : max180;
    _lastTriggerTime = now;
    return triggerFlashDump({
      reason: `BTC xả tốc độ cao (Rơi ${changePct.toFixed(2)}% trong ${windowSec}s: $${peakPrice.toFixed(1)} -> $${price.toFixed(1)})${atrTag}`,
      velocityPct: changePct,
      source: 'WebSocket 0ms',
      nowMs: now
    });
  }

  const pump60  = min60 < Infinity ? ((price - min60) / min60) * 100 : 0;
  const pump180 = min180 < Infinity ? ((price - min180) / min180) * 100 : 0;

  // 2. Flash Pump tức thì (ngưỡng thích ứng ATR14 M15)
  if (pump60 >= th.ws60s || pump180 >= th.ws180s) {
    const changePct = pump60 >= th.ws60s ? pump60 : pump180;
    const windowSec = pump60 >= th.ws60s ? 60 : 180;
    const troughPrice = windowSec === 60 ? min60 : min180;
    _lastTriggerTime = now;
    return triggerFlashPump({
      reason: `BTC bơm tốc độ cao (Tăng +${changePct.toFixed(2)}% trong ${windowSec}s: $${troughPrice.toFixed(1)} -> $${price.toFixed(1)})${atrTag}`,
      velocityPct: changePct,
      source: 'WebSocket 0ms',
      nowMs: now
    });
  }

  return _flashState;
}

/**
 * Tầng M15 Macro Flash Guard (đồng bộ bot-h4):
 * - Nạp chuỗi nến M15 BTC để cập nhật ATR14 M15 (%) cho bộ ngưỡng thích ứng.
 * - Phát hiện nến M15 đang chạy hoặc vừa đóng <= 3p có thân >= ±m15Body kèm Vol >= 2.2x MA20 hoặc Vol USD >= $500M.
 * - Mỗi openTime chỉ trigger tối đa 1 lần, bỏ qua bẫy râu rút chân.
 */
function updateBtcM15Candles(klines15m, nowMs = Date.now()) {
  if (!Array.isArray(klines15m) || klines15m.length < 2) {
    return { triggered: false, atr15Pct: _btcAtr15Pct, thresholds: getAdaptiveBtcFlashThresholds(_btcAtr15Pct), state: checkBtcFlashStatus() };
  }

  const freshAtr = computeBtcAtr15Pct(klines15m);
  if (freshAtr !== null) _btcAtr15Pct = freshAtr;
  const th = getAdaptiveBtcFlashThresholds(_btcAtr15Pct);
  const atrNote = th.adaptive ? ` | ATR15=${th.atr15Pct.toFixed(2)}%` : '';

  const readCandle = (c) => {
    const open = Number(c.open ?? c.o ?? 0);
    const close = Number(c.close ?? c.c ?? 0);
    const high = Number(c.high ?? c.h ?? 0);
    const low = Number(c.low ?? c.l ?? 0);
    const vol = Number(c.volume ?? c.v ?? 0);
    const openTime = Number(c.openTime ?? c.t ?? 0);
    const quoteVol = Number(c.quoteVolume ?? c.qv ?? 0);
    const volUsd = quoteVol > 0 ? quoteVol : (vol * close);
    return { open, close, high, low, vol, volUsd, openTime };
  };

  // Tính MA20 Volume từ các nến đã đóng trước nến đang xét (tránh nến bão tự pha loãng MA20 của chính nó)
  const calcBaseAvgVol = (endExclusiveIdx) => {
    const startIdx = Math.max(0, endExclusiveIdx - 20);
    let sum = 0, cnt = 0;
    for (let i = startIdx; i < endExclusiveIdx; i++) {
      const v = Number(klines15m[i]?.volume ?? klines15m[i]?.v ?? 0);
      if (v > 0) { sum += v; cnt++; }
    }
    return cnt > 0 ? (sum / cnt) : 0;
  };

  const evaluateBar = (idx) => {
    const c = readCandle(klines15m[idx]);
    if (!(c.open > 0) || !(c.close > 0)) return { isPump: false, isDump: false };
    // Tính ATR nền chặt chẽ trên các nến TRƯỚC nến idx để nến bão vừa đóng không tự thổi phồng ngưỡng của chính nó
    const barAtr = idx >= 15 ? computeBtcAtr15Pct(klines15m.slice(0, idx + 1)) : _btcAtr15Pct;
    const barTh = getAdaptiveBtcFlashThresholds(barAtr ?? _btcAtr15Pct);
    const ma20Vol = calcBaseAvgVol(idx);
    const volRatio = ma20Vol > 0 ? (c.vol / ma20Vol) : 1.0;
    const bodyPct = ((c.close - c.open) / c.open) * 100;
    const volQualifies = (volRatio >= barTh.m15VolRatio || c.volUsd >= barTh.m15VolUsdAbs);
    return {
      isPump: volQualifies && bodyPct >= barTh.m15Body,
      isDump: volQualifies && bodyPct <= -barTh.m15Body,
      volRatio,
      bodyPct,
      volUsd: c.volUsd,
      openTime: c.openTime,
    };
  };

  const runIdx = klines15m.length - 1;
  const closedIdx = klines15m.length - 2;
  const runBar = readCandle(klines15m[runIdx]);
  const closedBar = readCandle(klines15m[closedIdx]);

  const closedAgeMs = closedBar.openTime > 0 ? (nowMs - (closedBar.openTime + 15 * 60_000)) : Infinity;
  const canCheckClosed = closedAgeMs >= 0 && closedAgeMs <= 3 * 60_000 && closedBar.openTime !== _lastTriggeredM15OpenTime;
  const canCheckRunning = runBar.openTime > 0 && runBar.openTime !== _lastTriggeredM15OpenTime;

  const resRun = canCheckRunning ? evaluateBar(runIdx) : { isPump: false, isDump: false };
  const resClosed = canCheckClosed ? evaluateBar(closedIdx) : { isPump: false, isDump: false };

  const activePump = resRun.isPump ? resRun : (resClosed.isPump ? resClosed : null);
  const activeDump = resRun.isDump ? resRun : (resClosed.isDump ? resClosed : null);

  if (activePump) {
    _lastTriggeredM15OpenTime = activePump.openTime;
    const state = triggerFlashPump({
      reason: `BTC Flash Pump M15 (Vol ${activePump.volRatio.toFixed(1)}x MA20 [$${(activePump.volUsd / 1e6).toFixed(0)}M] | Thân +${activePump.bodyPct.toFixed(2)}%${atrNote})`,
      velocityPct: activePump.bodyPct,
      source: 'Nến M15',
      nowMs,
    });
    return { triggered: true, direction: 'FLASH_PUMP', atr15Pct: _btcAtr15Pct, thresholds: th, state };
  }

  if (activeDump) {
    _lastTriggeredM15OpenTime = activeDump.openTime;
    const state = triggerFlashDump({
      reason: `BTC Flash Dump M15 (Vol ${activeDump.volRatio.toFixed(1)}x MA20 [$${(activeDump.volUsd / 1e6).toFixed(0)}M] | Thân ${activeDump.bodyPct.toFixed(2)}%${atrNote})`,
      velocityPct: activeDump.bodyPct,
      source: 'Nến M15',
      nowMs,
    });
    return { triggered: true, direction: 'FLASH_DUMP', atr15Pct: _btcAtr15Pct, thresholds: th, state };
  }

  return { triggered: false, atr15Pct: _btcAtr15Pct, thresholds: th, state: checkBtcFlashStatus() };
}

function triggerFlashDump({ reason, velocityPct = -1.0, source = 'WebSocket 0ms', nowMs = Date.now() }) {
  const now = nowMs;
  const absMove = Math.abs(velocityPct);
  const th = getAdaptiveBtcFlashThresholds(_btcAtr15Pct);
  // Chống Ping-Pong 5 phút nếu đang khóa PUMP
  if (_flashState.activeFlash === 'FLASH_PUMP' && now < _flashState.lockedUntil) {
    if ((now - (_flashState.triggeredAt || 0)) < FLIP_COOLDOWN_MS && absMove < th.flipOverride) {
      return _flashState;
    }
  }
  const isSevere = absMove >= th.severe;
  const lockMs = isSevere ? SEVERE_LOCK_MS : MODERATE_LOCK_MS;
  _flashState = {
    activeFlash: 'FLASH_DUMP',
    severity: isSevere ? 'SEVERE' : 'MODERATE',
    lockedUntil: now + lockMs,
    triggeredAt: now,
    reason: reason || 'BTC FLASH DUMP DETECTED',
    velocityPct,
    source
  };
  log.warn(`[AutoTrade] 🚨 [BTC Flash Dump Guard — ${_flashState.severity}] (${source}) Kích hoạt khóa LONG Altcoin trong ${Math.round(lockMs / 60000)} phút (${reason})`);
  _emitFlashEvent({
    ..._flashState,
    directionToCancel: isSevere ? 'LONG' : null,
    lockMins: Math.round(lockMs / 60000)
  });
  return _flashState;
}

function triggerFlashPump({ reason, velocityPct = 1.0, source = 'WebSocket 0ms', nowMs = Date.now() }) {
  const now = nowMs;
  const absMove = Math.abs(velocityPct);
  const th = getAdaptiveBtcFlashThresholds(_btcAtr15Pct);
  // Chống Ping-Pong 5 phút nếu đang khóa DUMP
  if (_flashState.activeFlash === 'FLASH_DUMP' && now < _flashState.lockedUntil) {
    if ((now - (_flashState.triggeredAt || 0)) < FLIP_COOLDOWN_MS && absMove < th.flipOverride) {
      return _flashState;
    }
  }
  const isSevere = absMove >= th.severe;
  const lockMs = isSevere ? SEVERE_LOCK_MS : MODERATE_LOCK_MS;
  _flashState = {
    activeFlash: 'FLASH_PUMP',
    severity: isSevere ? 'SEVERE' : 'MODERATE',
    lockedUntil: now + lockMs,
    triggeredAt: now,
    reason: reason || 'BTC FLASH PUMP DETECTED',
    velocityPct,
    source
  };
  log.warn(`[AutoTrade] 🚨 [BTC Flash Pump Guard — ${_flashState.severity}] (${source}) Kích hoạt khóa SHORT Altcoin trong ${Math.round(lockMs / 60000)} phút (${reason})`);
  _emitFlashEvent({
    ..._flashState,
    directionToCancel: isSevere ? 'SHORT' : null,
    lockMins: Math.round(lockMs / 60000)
  });
  return _flashState;
}

function checkBtcFlashStatus() {
  const now = Date.now();
  if (_flashState.lockedUntil && now >= _flashState.lockedUntil) {
    _flashState = { activeFlash: null, severity: 'NORMAL', lockedUntil: 0, triggeredAt: 0, reason: '', velocityPct: 0, source: null };
  }
  return { ..._flashState, atr15Pct: _btcAtr15Pct };
}

function resetFlashGuard() {
  _flashState = { activeFlash: null, severity: 'NORMAL', lockedUntil: 0, triggeredAt: 0, reason: '', velocityPct: 0, source: null };
  _btcTickHistory = [];
  _lastTriggerTime = 0;
  _btcAtr15Pct = null;
  _lastTriggeredM15OpenTime = 0;
}

function getBtcVelocity() {
  if (_btcTickHistory.length < 2) return 0;
  const first = _btcTickHistory[0];
  const last = _btcTickHistory[_btcTickHistory.length - 1];
  if (!first || !last || first.p <= 0) return 0;
  return parseFloat((((last.p - first.p) / first.p) * 100).toFixed(2));
}

module.exports = {
  processBtcTick,
  updateBtcM15Candles,
  computeBtcAtr15Pct,
  getAdaptiveBtcFlashThresholds,
  getBtcAtr15Pct,
  checkBtcFlashStatus,
  triggerFlashDump,
  triggerFlashPump,
  resetFlashGuard,
  getBtcVelocity,
  onFlashTrigger,
  offFlashTrigger
};
