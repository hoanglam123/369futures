'use strict';

/**
 * Big-BTC-Wave 3-Tier Harvest & Reversal Defense (bot-new)
 *
 * CHỈ kích hoạt khi có SÓNG LỚN BTC (Big BTC Wave — Flash Guard hoặc biến động >= 1.8% / 2h kèm Vol >= 1.6x).
 * Khi BTC đi sóng bình thường, cả 3 tầng đều TẮT hoàn toàn (0 can thiệp vào TP/SL & Fractal chuẩn).
 *
 * 3 Tầng phối hợp khi có sóng lớn BTC:
 * - Tầng 1 (Phát hiện Đảo chiều Sóng lớn — 3-Gate AND):
 *     Gate 0: Đang trong cửa sổ Sóng lớn BTC (<= 2h) & ngoài cooldown 20p
 *     Gate 1: BTC rút chân / hồi mạnh (nến M15 đóng cửa râu >= 45% hoặc Engulfing + Vol >= 1.5x + hồi >= 0.75%, HOẶC Flash ngược chiều)
 *     Gate 2: Đồng thuận thị trường (>= 3 mã khác nhau cho Confluence Pass ngược chiều kèm R:R >= 1.48 trong 20p,
 *             HOẶC >= 60% lệnh cùng chiều đang lãi bị kéo lùi >= 35% khỏi đỉnh MFE)
 * - Tầng 2 (Hành động phân nhóm Harvest):
 *     + Pending LIMIT cùng chiều: Hủy ngay
 *     + Nhóm A (lãi >= 45% TP): Chốt 50% Market (reduceOnly) + cập nhật TP phần còn lại + khóa SL >= +25% TP
 *       (nếu notional quá nhỏ không chia đôi được theo minNotional -> siết SL khóa lãi chặt hoặc đóng 100% nếu giá đã giật quá sát)
 *     + Nhóm B (lãi 15% - 45% TP): Kéo ngay SL về Breakeven (Entry ± 0.14%)
 *     + Nhóm C (đang âm < 0%): Chỉ cắt sớm Market nếu >= 2 lệnh cùng chiều (rủi ro Beta) + chính mã đó đóng nến M15 phá cấu trúc + lỗ < 65% SL
 * - Tầng 3 (Bịt khoảng trống 50% -> 70% TP trong tradeMonitor — CHỈ khi lệnh đang cưỡi Sóng lớn BTC):
 *     + Bật M15 Fractal Trailing sớm từ 55% TP (thay vì 70% TP)
 *     + Khóa lãi sàn bậc thang: >= 55% TP khóa tối thiểu +20% TP; >= 70% TP khóa tối thiểu +40% TP
 */

const { log } = require('./logger');

const BIG_WAVE_2H_PCT        = parseFloat(process.env.BTC_BIG_WAVE_2H_PCT || '1.8');
const BIG_WAVE_VOL_MULT      = parseFloat(process.env.BTC_BIG_WAVE_VOL_MULT || '1.6');
const BIG_WAVE_WINDOW_MS     = parseInt(process.env.BTC_BIG_WAVE_WINDOW_MIN || '120', 10) * 60_000;
const REVERSAL_BOUNCE_PCT    = parseFloat(process.env.BTC_REVERSAL_BOUNCE_PCT || '0.75');
const REVERSAL_WICK_RATIO    = parseFloat(process.env.BTC_REVERSAL_WICK_RATIO || '0.45');
const REVERSAL_VOL_MULT      = parseFloat(process.env.BTC_REVERSAL_VOL_MULT || '1.5');
const BREADTH_MIN_COINS      = parseInt(process.env.WAVE_BREADTH_MIN_COINS || '3', 10);
const BREADTH_WINDOW_MS      = parseInt(process.env.WAVE_BREADTH_WINDOW_MIN || '20', 10) * 60_000;
const REVERSAL_COOLDOWN_MS   = parseInt(process.env.WAVE_REVERSAL_COOLDOWN_MIN || '20', 10) * 60_000;
const MIN_NOTIONAL_SAFE_USDT = 5.5;

function getWaveReversalMode() {
  const m = String(process.env.WAVE_REVERSAL_MODE || 'harvest').trim().toLowerCase();
  if (m === 'off' || m === 'false' || m === 'disabled') return 'off';
  if (m === 'alert' || m === 'close_all' || m === 'harvest') return m;
  return 'harvest';
}

// Trạng thái Sóng Lớn BTC trong RAM (mỗi chiều lưu độc lập)
let _bigWaves = {
  BIG_DUMP: null, // { triggeredAt, expiresAt, movePct, volRatio, source, reason, extremePrice, counterFlashAt, counterFlashReason }
  BIG_PUMP: null,
};

// Bộ đếm Market Breadth ngược chiều: direction -> Map(symbol -> { score, rrRatio, ts })
const _breadthSignals = {
  LONG:  new Map(),
  SHORT: new Map(),
};

// Cooldown tránh kích hoạt trùng lặp cho cùng 1 chiều bị đe dọa
const _lastReversalTriggeredAt = {
  LONG:  0,
  SHORT: 0,
};

function resetWaveState() {
  _bigWaves = { BIG_DUMP: null, BIG_PUMP: null };
  _breadthSignals.LONG.clear();
  _breadthSignals.SHORT.clear();
  _lastReversalTriggeredAt.LONG = 0;
  _lastReversalTriggeredAt.SHORT = 0;
}

function _pruneExpiredWaves(nowMs = Date.now()) {
  for (const key of ['BIG_DUMP', 'BIG_PUMP']) {
    if (_bigWaves[key] && nowMs > _bigWaves[key].expiresAt) {
      _bigWaves[key] = null;
    }
  }
}

function _pruneBreadth(nowMs = Date.now()) {
  const cutoff = nowMs - BREADTH_WINDOW_MS;
  for (const dir of ['LONG', 'SHORT']) {
    for (const [sym, info] of _breadthSignals[dir].entries()) {
      if (!info || info.ts < cutoff) _breadthSignals[dir].delete(sym);
    }
  }
}

/**
 * Ghi nhận sự kiện BTC Flash Guard (0ms) vào bộ theo dõi Sóng Lớn BTC.
 * - Nếu vừa có sóng lớn chiều ngược lại trong <= 2h, đánh dấu counterFlash để xác nhận Đảo chiều (Gate 1B).
 */
function recordBtcFlashEvent(evt, nowMs = Date.now()) {
  if (!evt || !evt.activeFlash) return null;
  _pruneExpiredWaves(nowMs);

  const flashType = evt.activeFlash; // 'FLASH_DUMP' | 'FLASH_PUMP'
  const movePct = Math.abs(Number(evt.velocityPct || 0));
  const reason = evt.reason || flashType;

  if (flashType === 'FLASH_DUMP') {
    // Nếu trước đó đang có BIG_PUMP trong 2h → đây là cú Flash Dump đảo chiều của sóng tăng!
    if (_bigWaves.BIG_PUMP && nowMs <= _bigWaves.BIG_PUMP.expiresAt) {
      _bigWaves.BIG_PUMP.counterFlashAt = nowMs;
      _bigWaves.BIG_PUMP.counterFlashReason = reason;
      _bigWaves.BIG_PUMP.counterFlashSeverity = evt.severity || 'MODERATE';
    }
    _bigWaves.BIG_DUMP = {
      waveType: 'BIG_DUMP',
      triggeredAt: nowMs,
      expiresAt: nowMs + BIG_WAVE_WINDOW_MS,
      movePct: Math.max(movePct, _bigWaves.BIG_DUMP?.movePct || 0),
      volRatio: null,
      source: `BTC_FLASH_${evt.severity || 'MODERATE'}`,
      reason,
      severity: evt.severity || 'MODERATE',
      counterFlashAt: null,
      counterFlashReason: null,
      counterFlashSeverity: null,
    };
    log.system(`[WaveHarvest] 🌊 Ghi nhận SÓNG LỚN BTC (BIG_DUMP qua ${evt.severity || 'MODERATE'} Flash): kích hoạt lớp bảo vệ 3 tầng cho SHORT trong ${Math.round(BIG_WAVE_WINDOW_MS / 60000)}p`);
    return _bigWaves.BIG_DUMP;
  }

  if (flashType === 'FLASH_PUMP') {
    // Nếu trước đó đang có BIG_DUMP trong 2h → đây là cú Flash Pump rút chân đảo chiều của sóng giảm!
    if (_bigWaves.BIG_DUMP && nowMs <= _bigWaves.BIG_DUMP.expiresAt) {
      _bigWaves.BIG_DUMP.counterFlashAt = nowMs;
      _bigWaves.BIG_DUMP.counterFlashReason = reason;
      _bigWaves.BIG_DUMP.counterFlashSeverity = evt.severity || 'MODERATE';
    }
    _bigWaves.BIG_PUMP = {
      waveType: 'BIG_PUMP',
      triggeredAt: nowMs,
      expiresAt: nowMs + BIG_WAVE_WINDOW_MS,
      movePct: Math.max(movePct, _bigWaves.BIG_PUMP?.movePct || 0),
      volRatio: null,
      source: `BTC_FLASH_${evt.severity || 'MODERATE'}`,
      reason,
      severity: evt.severity || 'MODERATE',
      counterFlashAt: null,
      counterFlashReason: null,
      counterFlashSeverity: null,
    };
    log.system(`[WaveHarvest] 🌊 Ghi nhận SÓNG LỚN BTC (BIG_PUMP qua ${evt.severity || 'MODERATE'} Flash): kích hoạt lớp bảo vệ 3 tầng cho LONG trong ${Math.round(BIG_WAVE_WINDOW_MS / 60000)}p`);
    return _bigWaves.BIG_PUMP;
  }

  return null;
}

/**
 * Tính EMA đơn giản cho mảng giá đóng cửa (dùng kiểm tra EMA7 M15).
 */
function calcEma(values, period = 7) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

/**
 * Quét nến M15 của BTC (2h gần nhất = 8 nến) để phát hiện Sóng Lớn BTC có hệ thống
 * ngay cả khi giá giảm đều 1.8%+ trong 1-2h mà không nổ Flash 60s.
 * Sóng bình thường (< 1.8% hoặc Vol < 1.6x MA20) sẽ KHÔNG kích hoạt.
 */
function updateBigWaveFromBtcKlines(btcM15Candles, nowMs = Date.now()) {
  _pruneExpiredWaves(nowMs);
  if (!Array.isArray(btcM15Candles) || btcM15Candles.length < 10) return getActiveBigWaves(nowMs);

  // MA20 volume từ tối đa 20 nến trước nến hiện tại
  const volBase = btcM15Candles.slice(-Math.min(22, btcM15Candles.length), -1);
  const avgVol = volBase.reduce((s, c) => s + (Number(c.volume) || 0), 0) / Math.max(1, volBase.length);
  if (!(avgVol > 0)) return getActiveBigWaves(nowMs);

  const window2h = btcM15Candles.slice(-9); // 8 nến M15 đã đóng + nến hiện tại (~2h)
  let highVal = -Infinity, highIdx = -1;
  let lowVal  =  Infinity, lowIdx  = -1;
  let peakVolRatio = 0;

  for (let i = 0; i < window2h.length; i++) {
    const c = window2h[i];
    const h = Number(c.high || 0);
    const l = Number(c.low || 0);
    const vRatio = (Number(c.volume || 0)) / avgVol;
    if (h > highVal) { highVal = h; highIdx = i; }
    if (l > 0 && l < lowVal) { lowVal = l; lowIdx = i; }
    if (vRatio > peakVolRatio) peakVolRatio = vRatio;
  }

  if (!(highVal > 0 && lowVal > 0 && highVal > lowVal)) return getActiveBigWaves(nowMs);

  const swingPct = ((highVal - lowVal) / highVal) * 100;
  const rallyPct = ((highVal - lowVal) / lowVal) * 100;

  // Chỉ ghi nhận BIG WAVE khi biên độ >= BIG_WAVE_2H_PCT (1.8%) VÀ có volume bùng nổ >= BIG_WAVE_VOL_MULT (1.6x)
  if (peakVolRatio >= BIG_WAVE_VOL_MULT) {
    // Đỉnh xuất hiện trước Đáy → Sóng giảm lớn (BIG_DUMP)
    if (highIdx < lowIdx && swingPct >= BIG_WAVE_2H_PCT) {
      const prev = _bigWaves.BIG_DUMP;
      const isNew = !prev;
      _bigWaves.BIG_DUMP = {
        waveType: 'BIG_DUMP',
        triggeredAt: prev?.triggeredAt || nowMs,
        expiresAt: nowMs + BIG_WAVE_WINDOW_MS,
        movePct: Math.max(parseFloat(swingPct.toFixed(2)), prev?.movePct || 0),
        volRatio: parseFloat(peakVolRatio.toFixed(2)),
        source: prev?.source || 'BTC_M15_IMPULSE_2H',
        reason: `BTC giảm mạnh -${swingPct.toFixed(2)}% trong 2h (Vol ${peakVolRatio.toFixed(1)}x MA20: $${highVal.toFixed(0)} → $${lowVal.toFixed(0)})`,
        severity: swingPct >= 2.5 ? 'SEVERE' : 'MODERATE',
        extremePrice: lowVal,
        counterFlashAt: prev?.counterFlashAt || null,
        counterFlashReason: prev?.counterFlashReason || null,
        counterFlashSeverity: prev?.counterFlashSeverity || null,
      };
      if (isNew) {
        log.system(`[WaveHarvest] 🌊 Phát hiện SÓNG LỚN BTC (BIG_DUMP 2H): ${_bigWaves.BIG_DUMP.reason}`);
      }
    }
    // Đáy xuất hiện trước Đỉnh → Sóng tăng lớn (BIG_PUMP)
    if (lowIdx < highIdx && rallyPct >= BIG_WAVE_2H_PCT) {
      const prev = _bigWaves.BIG_PUMP;
      const isNew = !prev;
      _bigWaves.BIG_PUMP = {
        waveType: 'BIG_PUMP',
        triggeredAt: prev?.triggeredAt || nowMs,
        expiresAt: nowMs + BIG_WAVE_WINDOW_MS,
        movePct: Math.max(parseFloat(rallyPct.toFixed(2)), prev?.movePct || 0),
        volRatio: parseFloat(peakVolRatio.toFixed(2)),
        source: prev?.source || 'BTC_M15_IMPULSE_2H',
        reason: `BTC tăng mạnh +${rallyPct.toFixed(2)}% trong 2h (Vol ${peakVolRatio.toFixed(1)}x MA20: $${lowVal.toFixed(0)} → $${highVal.toFixed(0)})`,
        severity: rallyPct >= 2.5 ? 'SEVERE' : 'MODERATE',
        extremePrice: highVal,
        counterFlashAt: prev?.counterFlashAt || null,
        counterFlashReason: prev?.counterFlashReason || null,
        counterFlashSeverity: prev?.counterFlashSeverity || null,
      };
      if (isNew) {
        log.system(`[WaveHarvest] 🌊 Phát hiện SÓNG LỚN BTC (BIG_PUMP 2H): ${_bigWaves.BIG_PUMP.reason}`);
      }
    }
  }

  return getActiveBigWaves(nowMs);
}

function getActiveBigWaves(nowMs = Date.now()) {
  _pruneExpiredWaves(nowMs);
  return {
    BIG_DUMP: _bigWaves.BIG_DUMP ? { ..._bigWaves.BIG_DUMP } : null,
    BIG_PUMP: _bigWaves.BIG_PUMP ? { ..._bigWaves.BIG_PUMP } : null,
  };
}

function isBigBtcWaveActive(waveType = null, nowMs = Date.now()) {
  _pruneExpiredWaves(nowMs);
  if (waveType === 'BIG_DUMP') return Boolean(_bigWaves.BIG_DUMP);
  if (waveType === 'BIG_PUMP') return Boolean(_bigWaves.BIG_PUMP);
  return Boolean(_bigWaves.BIG_DUMP || _bigWaves.BIG_PUMP);
}

/**
 * Tầng 3 Gate: Kiểm tra lệnh hiện tại có đang "cưỡi Sóng Lớn BTC" không.
 * - SHORT chỉ cưỡi sóng khi BIG_DUMP đang active.
 * - LONG chỉ cưỡi sóng khi BIG_PUMP đang active.
 * - Sóng BTC bình thường → luôn trả { active: false } (giữ nguyên 100% BE 50% + Fractal H1/M15@70% chuẩn).
 */
function isTradeRidingBigBtcWave(tradeDirection, nowMs = Date.now()) {
  if (getWaveReversalMode() === 'off') return { active: false, waveType: null, reason: 'MODE_OFF' };
  _pruneExpiredWaves(nowMs);
  const dir = String(tradeDirection || '').toUpperCase();
  if (dir === 'SHORT' && _bigWaves.BIG_DUMP) {
    return { active: true, waveType: 'BIG_DUMP', wave: { ..._bigWaves.BIG_DUMP }, reason: _bigWaves.BIG_DUMP.reason };
  }
  if (dir === 'LONG' && _bigWaves.BIG_PUMP) {
    return { active: true, waveType: 'BIG_PUMP', wave: { ..._bigWaves.BIG_PUMP }, reason: _bigWaves.BIG_PUMP.reason };
  }
  return { active: false, waveType: null, reason: 'NO_BIG_BTC_WAVE' };
}

/**
 * Ghi nhận mã Altcoin đạt Confluence Score tốt + R:R hợp lệ (từ signalEngine) để đo Market Breadth.
 */
function recordOppositeBreadthSignal({ symbol, direction, score = 0, rrRatio = 0, nowMs = Date.now() }) {
  const sym = String(symbol || '').toUpperCase().replace(/USDT$/i, '');
  const dir = String(direction || '').toUpperCase();
  if (!sym || (dir !== 'LONG' && dir !== 'SHORT')) return;
  if (!(rrRatio >= 1.45)) return; // Chỉ tính các kèo thực sự có R:R tốt (>= 1.48, tolerance 1.45)

  _pruneBreadth(nowMs);
  const prev = _breadthSignals[dir].get(sym);
  if (!prev || score >= prev.score || (nowMs - prev.ts) > 60_000) {
    _breadthSignals[dir].set(sym, {
      symbol: sym,
      direction: dir,
      score: Number(score) || 0,
      rrRatio: parseFloat(Number(rrRatio).toFixed(2)),
      ts: nowMs,
    });
  }
}

function getOppositeBreadth(direction, nowMs = Date.now()) {
  const dir = String(direction || '').toUpperCase();
  if (dir !== 'LONG' && dir !== 'SHORT') return { count: 0, symbols: [], details: [] };
  _pruneBreadth(nowMs);
  const details = Array.from(_breadthSignals[dir].values()).sort((a, b) => b.score - a.score);
  return {
    count: details.length,
    symbols: details.map(d => d.symbol),
    details,
  };
}

/**
 * Gate 1A: Phân tích nến M15 ĐÃ ĐÓNG CỬA của BTC để xác nhận rút chân / đảo chiều thật.
 * Chống báo động giả do râu 1 phút chưa đóng nến.
 */
function detectBtcM15Reversal(btcM15Candles, waveType) {
  if (!Array.isArray(btcM15Candles) || btcM15Candles.length < 10) {
    return { confirmed: false, reason: 'INSUFFICIENT_CANDLES' };
  }

  const closed = btcM15Candles[btcM15Candles.length - 2]; // Nến M15 vừa đóng gần nhất
  const prev   = btcM15Candles[btcM15Candles.length - 3]; // Nến M15 liền trước
  const live   = btcM15Candles[btcM15Candles.length - 1]; // Nến M15 đang chạy (lấy giá hiện tại)
  const curPrice = Number(live?.close || closed?.close || 0);
  if (!(curPrice > 0) || !closed || !prev) return { confirmed: false, reason: 'INVALID_CANDLE' };

  const volSample = btcM15Candles.slice(-Math.min(22, btcM15Candles.length), -2);
  const avgVol = volSample.reduce((s, c) => s + (Number(c.volume) || 0), 0) / Math.max(1, volSample.length);
  const closedVolRatio = avgVol > 0 ? (Number(closed.volume || 0) / avgVol) : 0;
  const liveVolRatio   = avgVol > 0 ? (Number(live.volume || 0) / avgVol) : 0;
  const bestVolRatio   = Math.max(closedVolRatio, liveVolRatio);

  const closesForEma = btcM15Candles.slice(-15, -1).map(c => Number(c.close || 0)).filter(v => v > 0);
  const ema7 = calcEma(closesForEma, 7);

  const range = Math.max(0, Number(closed.high) - Number(closed.low));
  const open  = Number(closed.open);
  const close = Number(closed.close);
  const high  = Number(closed.high);
  const low   = Number(closed.low);
  const bodyPct = open > 0 ? (Math.abs(close - open) / open) * 100 : 0;

  const recent2h = btcM15Candles.slice(-9);

  if (waveType === 'BIG_DUMP') {
    const localLow = Math.min(...recent2h.map(c => Number(c.low || Infinity)));
    const bounceFromLowPct = localLow > 0 && isFinite(localLow)
      ? ((curPrice - localLow) / localLow) * 100
      : 0;

    if (bounceFromLowPct < REVERSAL_BOUNCE_PCT) {
      return { confirmed: false, reason: `BOUNCE_TOO_SMALL (${bounceFromLowPct.toFixed(2)}% < ${REVERSAL_BOUNCE_PCT}%)`, bounceFromLowPct };
    }
    if (bestVolRatio < REVERSAL_VOL_MULT) {
      return { confirmed: false, reason: `VOL_TOO_LOW (${bestVolRatio.toFixed(2)}x < ${REVERSAL_VOL_MULT}x)`, bounceFromLowPct, volRatio: bestVolRatio };
    }

    const lowerWick = Math.min(open, close) - low;
    const lowerWickRatio = range > 0 ? (lowerWick / range) : 0;
    const isHammerPinbar = lowerWickRatio >= REVERSAL_WICK_RATIO && close >= (low + range * 0.50);
    const isBullEngulfing = close > open && (
      close > Number(prev.high) ||
      (bodyPct >= 0.45 && ema7 && curPrice >= ema7)
    );

    if (!isHammerPinbar && !isBullEngulfing) {
      return { confirmed: false, reason: `NO_M15_REJECTION_PATTERN (wick=${(lowerWickRatio * 100).toFixed(0)}%, body=${bodyPct.toFixed(2)}%)`, bounceFromLowPct, volRatio: bestVolRatio };
    }

    const patternLabel = isHammerPinbar
      ? `Rút chân M15 (râu dưới ${(lowerWickRatio * 100).toFixed(0)}%)`
      : `Nến M15 nhấn chìm hồi tăng (+${bodyPct.toFixed(2)}%)`;
    return {
      confirmed: true,
      pattern: isHammerPinbar ? 'M15_HAMMER_REJECTION' : 'M15_BULL_ENGULFING',
      bounceFromLowPct: parseFloat(bounceFromLowPct.toFixed(2)),
      volRatio: parseFloat(bestVolRatio.toFixed(2)),
      reason: `BTC ${patternLabel} | Hồi +${bounceFromLowPct.toFixed(2)}% từ đáy $${localLow.toFixed(0)} | Vol ${bestVolRatio.toFixed(1)}x MA20`,
    };
  }

  if (waveType === 'BIG_PUMP') {
    const localHigh = Math.max(...recent2h.map(c => Number(c.high || 0)));
    const pullbackFromHighPct = localHigh > 0
      ? ((localHigh - curPrice) / localHigh) * 100
      : 0;

    if (pullbackFromHighPct < REVERSAL_BOUNCE_PCT) {
      return { confirmed: false, reason: `PULLBACK_TOO_SMALL (${pullbackFromHighPct.toFixed(2)}% < ${REVERSAL_BOUNCE_PCT}%)`, pullbackFromHighPct };
    }
    if (bestVolRatio < REVERSAL_VOL_MULT) {
      return { confirmed: false, reason: `VOL_TOO_LOW (${bestVolRatio.toFixed(2)}x < ${REVERSAL_VOL_MULT}x)`, pullbackFromHighPct, volRatio: bestVolRatio };
    }

    const upperWick = high - Math.max(open, close);
    const upperWickRatio = range > 0 ? (upperWick / range) : 0;
    const isShootingStar = upperWickRatio >= REVERSAL_WICK_RATIO && close <= (high - range * 0.50);
    const isBearEngulfing = close < open && (
      close < Number(prev.low) ||
      (bodyPct >= 0.45 && ema7 && curPrice <= ema7)
    );

    if (!isShootingStar && !isBearEngulfing) {
      return { confirmed: false, reason: `NO_M15_REJECTION_PATTERN (wick=${(upperWickRatio * 100).toFixed(0)}%, body=${bodyPct.toFixed(2)}%)`, pullbackFromHighPct, volRatio: bestVolRatio };
    }

    const patternLabel = isShootingStar
      ? `Rút râu đỉnh M15 (râu trên ${(upperWickRatio * 100).toFixed(0)}%)`
      : `Nến M15 nhấn chìm xả giảm (-${bodyPct.toFixed(2)}%)`;
    return {
      confirmed: true,
      pattern: isShootingStar ? 'M15_SHOOTING_STAR' : 'M15_BEAR_ENGULFING',
      pullbackFromHighPct: parseFloat(pullbackFromHighPct.toFixed(2)),
      volRatio: parseFloat(bestVolRatio.toFixed(2)),
      reason: `BTC ${patternLabel} | Lùi -${pullbackFromHighPct.toFixed(2)}% từ đỉnh $${localHigh.toFixed(0)} | Vol ${bestVolRatio.toFixed(1)}x MA20`,
    };
  }

  return { confirmed: false, reason: 'UNKNOWN_WAVE_TYPE' };
}

/**
 * Kiểm tra cấu trúc nến M15 của riêng 1 mã Altcoin (dùng cho Nhóm C — lệnh đang âm).
 * Chỉ trả true nếu nến M15 ĐÃ ĐÓNG CỬA phá qua Entry ngược chiều vị thế VÀ phá qua EMA7 M15.
 */
function checkCoinM15StructureBroken(coinM15Candles, tradeDirection, entryPrice) {
  if (!Array.isArray(coinM15Candles) || coinM15Candles.length < 8 || !(entryPrice > 0)) {
    return { broken: false, reason: 'NO_DATA' };
  }
  const closed = coinM15Candles[coinM15Candles.length - 2];
  if (!closed) return { broken: false, reason: 'NO_CLOSED_CANDLE' };
  const closePx = Number(closed.close || 0);
  if (!(closePx > 0)) return { broken: false, reason: 'INVALID_CLOSE' };

  const closes = coinM15Candles.slice(-15, -1).map(c => Number(c.close || 0)).filter(v => v > 0);
  const ema7 = calcEma(closes, 7);
  if (!(ema7 > 0)) return { broken: false, reason: 'NO_EMA7' };

  const isLong = String(tradeDirection || '').toUpperCase() === 'LONG';
  if (!isLong) {
    // SHORT bị gãy cấu trúc khi nến M15 đóng cửa trên cả Entry lẫn EMA7 M15
    const broken = closePx > entryPrice && closePx > ema7;
    return { broken, closePx, ema7, reason: broken ? `M15 đóng $${closePx} > Entry & EMA7 ($${ema7.toFixed(4)})` : 'INTACT' };
  }
  // LONG bị gãy cấu trúc khi nến M15 đóng cửa dưới cả Entry lẫn EMA7 M15
  const broken = closePx < entryPrice && closePx < ema7;
  return { broken, closePx, ema7, reason: broken ? `M15 đóng $${closePx} < Entry & EMA7 ($${ema7.toFixed(4)})` : 'INTACT' };
}

/**
 * Tính khối lượng chốt từng phần (mặc định 50%) tôn trọng tuyệt đối stepSize, minQty và minNotional Binance.
 * Đảm bảo CẢ phần đóng (closeQty) lẫn phần giữ lại (remainQty) đều >= minNotional để không bị lỗi -4164 / -1111.
 */
function computePartialHarvestQty(totalQty, markPrice, symInfo = null, ratio = 0.5) {
  const qty = Number(totalQty || 0);
  const px  = Number(markPrice || 0);
  if (!(qty > 0) || !(px > 0)) {
    return { canPartial: false, reason: 'INVALID_QTY_OR_PRICE', closeQty: 0, remainQty: qty };
  }
  const step = (symInfo?.stepSize && symInfo.stepSize > 0)
    ? symInfo.stepSize
    : Math.pow(10, -(symInfo?.quantityPrecision ?? 3));
  const dec = step < 1 ? Math.max(0, Math.round(-Math.log10(step))) : 0;
  const minQty = Math.max(Number(symInfo?.minQty || 0), step);
  const minNotional = Math.max(Number(symInfo?.minNotional || 0), MIN_NOTIONAL_SAFE_USDT);

  const rawHalf = qty * ratio;
  const closeQty = parseFloat((Math.floor(rawHalf / step) * step).toFixed(dec));
  const remainQty = parseFloat((Math.floor((qty - closeQty) / step) * step).toFixed(dec));

  if (closeQty < minQty || remainQty < minQty) {
    return { canPartial: false, reason: `BELOW_MIN_QTY (close=${closeQty}, remain=${remainQty}, min=${minQty})`, closeQty: 0, remainQty: qty };
  }
  if ((closeQty * px) < minNotional || (remainQty * px) < minNotional) {
    return {
      canPartial: false,
      reason: `BELOW_MIN_NOTIONAL (close=$${(closeQty * px).toFixed(2)}, remain=$${(remainQty * px).toFixed(2)}, min=$${minNotional})`,
      closeQty: 0,
      remainQty: qty,
    };
  }
  return { canPartial: true, closeQty, remainQty, step, decimals: dec };
}

/**
 * Tầng 1 — Đánh giá Hội tụ 3 Cổng (3-Gate AND) để quyết định có kích hoạt Wave Reversal Harvest hay không.
 * - Gate 0: Phải đang trong Sóng Lớn BTC (<= 2h) & ngoài cooldown 20p & có ít nhất 1 lệnh active chiều bị đe dọa
 * - Gate 1: BTC xác nhận đảo chiều (M15 Rejection/Engulfing + Vol >= 1.5x + hồi >= 0.75%, HOẶC Flash ngược chiều)
 * - Gate 2: Đồng thuận thị trường (>= 3 mã Confluence Pass ngược chiều kèm R:R >= 1.48 trong 20p,
 *           HOẶC >= 60% danh mục đang lãi >= 1% MFE bị kéo lùi >= 35% khỏi đỉnh MFE)
 */
function evaluateWaveReversal({ activeTrades = [], priceMap = {}, btcM15Candles = null, nowMs = Date.now() } = {}) {
  const mode = getWaveReversalMode();
  if (mode === 'off') return { triggered: false, reason: 'MODE_OFF' };

  if (Array.isArray(btcM15Candles) && btcM15Candles.length >= 10) {
    updateBigWaveFromBtcKlines(btcM15Candles, nowMs);
  }
  _pruneExpiredWaves(nowMs);
  _pruneBreadth(nowMs);

  const candidates = [
    { waveType: 'BIG_DUMP', threatenedSide: 'SHORT', oppositeSide: 'LONG',  wave: _bigWaves.BIG_DUMP },
    { waveType: 'BIG_PUMP', threatenedSide: 'LONG',  oppositeSide: 'SHORT', wave: _bigWaves.BIG_PUMP },
  ];

  let lastSkipReason = 'NO_BIG_BTC_WAVE';

  for (const c of candidates) {
    // Gate 0A: BẮT BUỘC có Sóng Lớn BTC đang hiệu lực (<= 2h)
    if (!c.wave) continue;

    // Gate 0B: Cooldown 20 phút cho cùng chiều
    if (nowMs - (_lastReversalTriggeredAt[c.threatenedSide] || 0) < REVERSAL_COOLDOWN_MS) {
      lastSkipReason = `COOLDOWN_${c.threatenedSide}`;
      continue;
    }

    // Gate 0C: Phải có ít nhất 1 lệnh active (filled hoặc pending) thuộc chiều bị đe dọa
    const sideTrades = (activeTrades || []).filter(t => t && t.status === 'active' && t.direction === c.threatenedSide);
    if (sideTrades.length === 0) {
      lastSkipReason = `NO_ACTIVE_${c.threatenedSide}_TRADES`;
      continue;
    }

    // Gate 1: Xác nhận BTC rút chân / hồi mạnh (1A: M15 Rejection Candle HOẶC 1B: Counter-Flash sau sóng lớn)
    const hasCounterFlash = Boolean(
      c.wave.counterFlashAt &&
      c.wave.counterFlashAt >= c.wave.triggeredAt &&
      (nowMs - c.wave.counterFlashAt) <= 30 * 60_000
    );
    const m15Rev = Array.isArray(btcM15Candles)
      ? detectBtcM15Reversal(btcM15Candles, c.waveType)
      : { confirmed: false, reason: 'NO_BTC_M15_DATA' };

    if (!hasCounterFlash && !m15Rev.confirmed) {
      lastSkipReason = `NO_BTC_REVERSAL (${m15Rev.reason})`;
      continue;
    }

    const reversalReason = hasCounterFlash && m15Rev.confirmed
      ? `${c.wave.counterFlashReason} + ${m15Rev.reason}`
      : (hasCounterFlash ? `BTC Flash đảo chiều: ${c.wave.counterFlashReason}` : m15Rev.reason);

    // Gate 2: Đồng thuận thị trường (2A: >= 3 mã ngược chiều R:R tốt HOẶC 2B: >= 60% danh mục đang lãi lùi >= 35% MFE)
    const breadth = getOppositeBreadth(c.oppositeSide, nowMs);
    const breadthPass = breadth.count >= BREADTH_MIN_COINS;

    const filledSide = sideTrades.filter(t => t.entryFilled !== false && t.entryPrice > 0);
    let profitableCount = 0;
    let pulledBackCount = 0;
    const isLongSide = c.threatenedSide === 'LONG';
    for (const tr of filledSide) {
      const mfe = Number(tr.mfePct || 0);
      if (mfe < 1.0) continue;
      profitableCount++;
      const curPx = Number(priceMap[tr.symbol] || tr.lastPrice || 0);
      if (!(curPx > 0)) continue;
      const curPct = isLongSide
        ? ((curPx - tr.entryPrice) / tr.entryPrice) * 100
        : ((tr.entryPrice - curPx) / tr.entryPrice) * 100;
      const givebackRatio = (mfe - curPct) / mfe;
      if (givebackRatio >= 0.35) pulledBackCount++;
    }
    const mfePullbackPass = filledSide.length >= 2 && profitableCount >= 2 && (pulledBackCount / profitableCount) >= 0.60;

    if (!breadthPass && !mfePullbackPass) {
      lastSkipReason = `NO_BREADTH_OR_MFE_CONSENSUS (breadth=${breadth.count}/${BREADTH_MIN_COINS}, mfePullback=${pulledBackCount}/${profitableCount})`;
      continue;
    }

    const breadthParts = [];
    if (breadthPass) {
      const topLabels = breadth.details.slice(0, 5).map(d => `${d.symbol}(${d.score}đ, R:R ${d.rrRatio})`).join(', ');
      breadthParts.push(`${breadth.count} mã đạt điểm ${c.oppositeSide} R:R tốt [${topLabels}]`);
    }
    if (mfePullbackPass) {
      breadthParts.push(`${pulledBackCount}/${profitableCount} lệnh ${c.threatenedSide} đang lãi bị kéo lùi >= 35% từ đỉnh MFE`);
    }

    return {
      triggered: true,
      mode,
      waveType: c.waveType,
      threatenedSide: c.threatenedSide,
      oppositeSide: c.oppositeSide,
      waveReason: c.wave.reason,
      waveSeverity: c.wave.counterFlashSeverity || c.wave.severity || 'MODERATE',
      reversalReason,
      breadthReason: breadthParts.join(' + '),
      breadthCount: breadth.count,
      breadthSymbols: breadth.symbols,
      mfePulledBack: pulledBackCount,
      mfeProfitable: profitableCount,
    };
  }

  return { triggered: false, reason: lastSkipReason };
}

function markWaveReversalTriggered(threatenedSide, nowMs = Date.now()) {
  const side = String(threatenedSide || '').toUpperCase();
  if (side === 'LONG' || side === 'SHORT') {
    _lastReversalTriggeredAt[side] = nowMs;
  }
}

function getWaveHarvestStatus(nowMs = Date.now()) {
  _pruneExpiredWaves(nowMs);
  _pruneBreadth(nowMs);
  return {
    mode: getWaveReversalMode(),
    bigWaves: getActiveBigWaves(nowMs),
    breadth: {
      LONG:  getOppositeBreadth('LONG', nowMs),
      SHORT: getOppositeBreadth('SHORT', nowMs),
    },
    cooldownUntil: {
      LONG:  _lastReversalTriggeredAt.LONG  ? _lastReversalTriggeredAt.LONG  + REVERSAL_COOLDOWN_MS : 0,
      SHORT: _lastReversalTriggeredAt.SHORT ? _lastReversalTriggeredAt.SHORT + REVERSAL_COOLDOWN_MS : 0,
    },
  };
}

module.exports = {
  getWaveReversalMode,
  recordBtcFlashEvent,
  updateBigWaveFromBtcKlines,
  getActiveBigWaves,
  isBigBtcWaveActive,
  isTradeRidingBigBtcWave,
  recordOppositeBreadthSignal,
  getOppositeBreadth,
  detectBtcM15Reversal,
  checkCoinM15StructureBroken,
  computePartialHarvestQty,
  evaluateWaveReversal,
  markWaveReversalTriggered,
  getWaveHarvestStatus,
  resetWaveState,
  BIG_WAVE_2H_PCT,
  BIG_WAVE_VOL_MULT,
  BIG_WAVE_WINDOW_MS,
  BREADTH_MIN_COINS,
};
