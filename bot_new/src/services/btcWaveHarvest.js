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

const BIG_WAVE_2H_PCT        = parseFloat(process.env.BTC_BIG_WAVE_2H_PCT || '2.5');
const BIG_WAVE_VOL_MULT      = parseFloat(process.env.BTC_BIG_WAVE_VOL_MULT || '1.6');
const BIG_WAVE_WINDOW_MS     = parseInt(process.env.BTC_BIG_WAVE_WINDOW_MIN || '120', 10) * 60_000;
const REVERSAL_BOUNCE_PCT    = parseFloat(process.env.BTC_REVERSAL_BOUNCE_PCT || '1.0');
const REVERSAL_WICK_RATIO    = parseFloat(process.env.BTC_REVERSAL_WICK_RATIO || '0.45');
const REVERSAL_VOL_MULT      = parseFloat(process.env.BTC_REVERSAL_VOL_MULT || '1.5');
const BREADTH_MIN_COINS      = parseInt(process.env.WAVE_BREADTH_MIN_COINS || '3', 10);
const BREADTH_WINDOW_MS      = parseInt(process.env.WAVE_BREADTH_WINDOW_MIN || '20', 10) * 60_000;
const REVERSAL_COOLDOWN_MS   = parseInt(process.env.WAVE_REVERSAL_COOLDOWN_MIN || '20', 10) * 60_000;
const WHIPSAW_PAIR_WINDOW_MS = parseInt(process.env.BTC_WHIPSAW_PAIR_MIN || '45', 10) * 60_000;
const WHIPSAW_LOCK_MS        = parseInt(process.env.BTC_WHIPSAW_LOCK_MIN || '30', 10) * 60_000;
const WHIPSAW_MAX_LOCK_MS    = parseInt(process.env.BTC_WHIPSAW_MAX_LOCK_MIN || '45', 10) * 60_000;
const WHIPSAW_EXEMPT_SYMBOLS = new Set(['PAXG', 'XAU', 'XAG']);
const MIN_NOTIONAL_SAFE_USDT = 5.5;

function _clampWave(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

/**
 * Tính ATR14 (%) trên nến M15 BTC đã đóng (btcM15Candles.slice(0, -1)) để co giãn ngưỡng Sóng Lớn 2H & Reversal Bounce.
 */
function computeWaveAtr15Pct(btcM15Candles) {
  if (!Array.isArray(btcM15Candles) || btcM15Candles.length < 16) return null;
  // Loại trừ nến đang chạy và (nếu đủ >= 17 nến) cả nến vừa đóng cuối cùng để cú bão đột ngột không tự thổi phồng ATR nền của chính nó
  const closed = btcM15Candles.length >= 17 ? btcM15Candles.slice(0, -2) : btcM15Candles.slice(0, -1);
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

function getAdaptiveWaveThresholds(atr15Pct = null) {
  const atr = Number(atr15Pct);
  if (!Number.isFinite(atr) || atr <= 0) {
    return {
      adaptive: false,
      atr15Pct: null,
      bigWave2hPct: BIG_WAVE_2H_PCT,
      reversalBouncePct: REVERSAL_BOUNCE_PCT,
    };
  }
  const r2 = (v) => parseFloat(v.toFixed(2));
  return {
    adaptive: true,
    atr15Pct: parseFloat(atr.toFixed(4)),
    bigWave2hPct:      r2(_clampWave(5.8 * atr, BIG_WAVE_2H_PCT, 4.20)),
    reversalBouncePct: r2(_clampWave(2.2 * atr, REVERSAL_BOUNCE_PCT, 1.80)),
  };
}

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

// Trạng thái Bão Quét 2 Đầu (WHIPSAW_STORM: BTC vừa Pump vừa Dump mạnh trong <= 45 phút)
let _whipsawStorm = null; // { triggeredAt, expiresAt, reason, gapMin, pairKey, harvestExecutedAt }
let _lastWhipsawPairKey = null;
let _lastWhipsawEndedAt = 0;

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
  _whipsawStorm = null;
  _lastWhipsawPairKey = null;
  _lastWhipsawEndedAt = 0;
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
  if (_whipsawStorm && nowMs > _whipsawStorm.expiresAt) {
    log.system(`[WaveHarvest] 🌤️ Bão quét 2 đầu BTC (WHIPSAW_STORM) đã hết thời gian khóa — Mở khóa mở lệnh mới bình thường.`);
    _lastWhipsawEndedAt = nowMs;
    _whipsawStorm = null;
  }
}

/**
 * Tự động nhận diện Bão Quét 2 Đầu (WHIPSAW_STORM):
 * Khi CẢ BIG_PUMP VÀ BIG_DUMP cùng có xung lực gần nhất (lastImpulseAt) cách nhau <= 45 phút.
 * - KHÔNG bao giờ tự gia hạn khóa khi quét lại cùng cặp sóng cũ (tránh kẹt khóa 2–3 tiếng).
 * - Chỉ gia hạn (trần tối đa WHIPSAW_MAX_LOCK_MS = 45p) nếu có xung lực Flash MỚI phát sinh trong cơn bão.
 * - Sau khi hết hạn hoặc mở khóa sớm, yêu cầu cả 2 chiều phải có xung lực mới sau _lastWhipsawEndedAt mới bật bão mới.
 */
function _checkAndActivateWhipsawStorm(nowMs = Date.now()) {
  _pruneExpiredWaves(nowMs);
  const dump = _bigWaves.BIG_DUMP;
  const pump = _bigWaves.BIG_PUMP;
  if (!dump || !pump) return _whipsawStorm;

  const dumpTs = dump.lastImpulseAt || dump.triggeredAt;
  const pumpTs = pump.lastImpulseAt || pump.triggeredAt;
  const gapMs = Math.abs(dumpTs - pumpTs);
  if (gapMs > WHIPSAW_PAIR_WINDOW_MS) return _whipsawStorm;

  const latestTs = Math.max(dumpTs, pumpTs);
  const earliestTs = Math.min(dumpTs, pumpTs);
  const pairKey = `${dumpTs}_${pumpTs}`;
  const gapMin = Math.round(gapMs / 60_000);
  const pumpPctStr = Number(pump.movePct || 0).toFixed(2);
  const dumpPctStr = Number(dump.movePct || 0).toFixed(2);
  const reason = `BTC quét 2 đầu trong ${gapMin}p (Pump +${pumpPctStr}% & Dump -${dumpPctStr}%)`;

  if (!_whipsawStorm) {
    // Chống kích hoạt lại trên cùng cặp sóng đã xử lý, cặp sóng quá cũ (> 30p), hoặc ghép lại sóng cũ trước khi cơn bão trước kết thúc
    if (pairKey === _lastWhipsawPairKey) return null;
    if ((nowMs - latestTs) > WHIPSAW_LOCK_MS) return null;
    if (_lastWhipsawEndedAt > 0 && earliestTs < _lastWhipsawEndedAt) return null;

    _whipsawStorm = {
      triggeredAt: nowMs,
      expiresAt: nowMs + WHIPSAW_LOCK_MS,
      reason,
      gapMin,
      pairKey,
      harvestExecutedAt: null,
    };
    _lastWhipsawPairKey = pairKey;
    log.warn(`[WaveHarvest] 🌪️ PHÁT HIỆN BÃO QUÉT 2 ĐẦU (WHIPSAW_STORM): ${reason} — Đóng băng mở lệnh mới CẢ 2 CHIỀU ${Math.round(WHIPSAW_LOCK_MS / 60_000)}p, thu hoạch lãi nhanh & TẮT cắt sớm lệnh âm!`);
  } else if (pairKey !== _whipsawStorm.pairKey) {
    // Chỉ gia hạn nếu có xung lực MỚI thật sự trong lúc bão đang diễn ra, và KHÔNG vượt trần cứng 45 phút từ lúc bật bão
    const maxAllowedExpiry = _whipsawStorm.triggeredAt + WHIPSAW_MAX_LOCK_MS;
    _whipsawStorm.expiresAt = Math.min(maxAllowedExpiry, Math.max(_whipsawStorm.expiresAt, nowMs + WHIPSAW_LOCK_MS));
    _whipsawStorm.pairKey = pairKey;
    _whipsawStorm.reason = reason;
    _whipsawStorm.gapMin = gapMin;
    _lastWhipsawPairKey = pairKey;
  }
  return _whipsawStorm;
}

function isWhipsawStormActive(nowMs = Date.now()) {
  _pruneExpiredWaves(nowMs);
  if (!_whipsawStorm) return { active: false, remainingMins: 0, remainingMin: 0, reason: '' };
  const rem = Math.max(1, Math.ceil((_whipsawStorm.expiresAt - nowMs) / 60_000));
  return {
    active: true,
    triggeredAt: _whipsawStorm.triggeredAt,
    expiresAt: _whipsawStorm.expiresAt,
    remainingMins: rem,
    remainingMin: rem,
    reason: _whipsawStorm.reason,
    harvestExecutedAt: _whipsawStorm.harvestExecutedAt || null,
  };
}

function checkWhipsawEntryFreeze(symbol = null, nowMs = Date.now()) {
  if (getWaveReversalMode() === 'off') return { blocked: false };
  const sym = symbol ? String(symbol).toUpperCase().replace(/USDT$/i, '') : '';
  if (sym && WHIPSAW_EXEMPT_SYMBOLS.has(sym)) return { blocked: false, exempt: true };
  const st = isWhipsawStormActive(nowMs);
  if (!st.active) return { blocked: false };
  return {
    blocked: true,
    remainingMins: st.remainingMins,
    remainingMin: st.remainingMins,
    reason: `WHIPSAW_STORM (${st.reason}) — đóng băng mở lệnh mới cả 2 chiều còn ${st.remainingMins}p`,
  };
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
  const movePct = parseFloat(Math.abs(Number(evt.velocityPct || 0)).toFixed(2));
  const reason = evt.reason || flashType;

  if (flashType === 'FLASH_DUMP') {
    // Nếu trước đó đang có BIG_PUMP trong 2h → đây là cú Flash Dump đảo chiều của sóng tăng!
    if (_bigWaves.BIG_PUMP && nowMs <= _bigWaves.BIG_PUMP.expiresAt) {
      _bigWaves.BIG_PUMP.counterFlashAt = nowMs;
      _bigWaves.BIG_PUMP.counterFlashReason = reason;
      _bigWaves.BIG_PUMP.counterFlashSeverity = evt.severity || 'MODERATE';
    }
    const prev = _bigWaves.BIG_DUMP;
    const newSev = evt.severity || 'MODERATE';
    const isNew = !prev;
    const isUpgrade = Boolean(prev && prev.severity !== 'SEVERE' && newSev === 'SEVERE');
    _bigWaves.BIG_DUMP = {
      waveType: 'BIG_DUMP',
      triggeredAt: prev?.triggeredAt || nowMs,
      lastImpulseAt: nowMs,
      expiresAt: nowMs + BIG_WAVE_WINDOW_MS,
      movePct: parseFloat(Math.max(movePct, prev?.movePct || 0).toFixed(2)),
      volRatio: prev?.volRatio || null,
      source: prev?.source || `BTC_FLASH_${newSev}`,
      reason,
      severity: isUpgrade ? 'SEVERE' : (prev?.severity === 'SEVERE' ? 'SEVERE' : newSev),
      counterFlashAt: prev?.counterFlashAt || null,
      counterFlashReason: prev?.counterFlashReason || null,
      counterFlashSeverity: prev?.counterFlashSeverity || null,
      harvestExecutedAt: prev?.harvestExecutedAt || null,
      harvestAttempts: prev?.harvestAttempts || 0,
    };
    if (isNew || isUpgrade) {
      log.system(`[WaveHarvest] 🌊 Ghi nhận SÓNG LỚN BTC (BIG_DUMP qua ${_bigWaves.BIG_DUMP.severity} Flash): kích hoạt lớp bảo vệ 3 tầng cho SHORT trong ${Math.round(BIG_WAVE_WINDOW_MS / 60000)}p`);
    }
    _checkAndActivateWhipsawStorm(nowMs);
    return _bigWaves.BIG_DUMP;
  }

  if (flashType === 'FLASH_PUMP') {
    // Nếu trước đó đang có BIG_DUMP trong 2h → đây là cú Flash Pump rút chân đảo chiều của sóng giảm!
    if (_bigWaves.BIG_DUMP && nowMs <= _bigWaves.BIG_DUMP.expiresAt) {
      _bigWaves.BIG_DUMP.counterFlashAt = nowMs;
      _bigWaves.BIG_DUMP.counterFlashReason = reason;
      _bigWaves.BIG_DUMP.counterFlashSeverity = evt.severity || 'MODERATE';
    }
    const prev = _bigWaves.BIG_PUMP;
    const newSev = evt.severity || 'MODERATE';
    const isNew = !prev;
    const isUpgrade = Boolean(prev && prev.severity !== 'SEVERE' && newSev === 'SEVERE');
    _bigWaves.BIG_PUMP = {
      waveType: 'BIG_PUMP',
      triggeredAt: prev?.triggeredAt || nowMs,
      lastImpulseAt: nowMs,
      expiresAt: nowMs + BIG_WAVE_WINDOW_MS,
      movePct: parseFloat(Math.max(movePct, prev?.movePct || 0).toFixed(2)),
      volRatio: prev?.volRatio || null,
      source: prev?.source || `BTC_FLASH_${newSev}`,
      reason,
      severity: isUpgrade ? 'SEVERE' : (prev?.severity === 'SEVERE' ? 'SEVERE' : newSev),
      counterFlashAt: prev?.counterFlashAt || null,
      counterFlashReason: prev?.counterFlashReason || null,
      counterFlashSeverity: prev?.counterFlashSeverity || null,
      harvestExecutedAt: prev?.harvestExecutedAt || null,
      harvestAttempts: prev?.harvestAttempts || 0,
    };
    if (isNew || isUpgrade) {
      log.system(`[WaveHarvest] 🌊 Ghi nhận SÓNG LỚN BTC (BIG_PUMP qua ${_bigWaves.BIG_PUMP.severity} Flash): kích hoạt lớp bảo vệ 3 tầng cho LONG trong ${Math.round(BIG_WAVE_WINDOW_MS / 60000)}p`);
    }
    _checkAndActivateWhipsawStorm(nowMs);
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
  const waveTh = getAdaptiveWaveThresholds(computeWaveAtr15Pct(btcM15Candles));

  // Chỉ ghi nhận BIG WAVE khi biên độ >= waveTh.bigWave2hPct (thích ứng ATR15, tối thiểu 2.5%) VÀ có volume bùng nổ >= BIG_WAVE_VOL_MULT (1.6x)
  if (peakVolRatio >= BIG_WAVE_VOL_MULT) {
    // Đỉnh xuất hiện trước Đáy → Sóng giảm lớn (BIG_DUMP)
    if (highIdx < lowIdx && swingPct >= waveTh.bigWave2hPct) {
      const prev = _bigWaves.BIG_DUMP;
      const isNew = !prev;
      _bigWaves.BIG_DUMP = {
        waveType: 'BIG_DUMP',
        triggeredAt: prev?.triggeredAt || nowMs,
        lastImpulseAt: prev?.lastImpulseAt || prev?.triggeredAt || nowMs,
        expiresAt: nowMs + BIG_WAVE_WINDOW_MS,
        movePct: parseFloat(Math.max(parseFloat(swingPct.toFixed(2)), prev?.movePct || 0).toFixed(2)),
        volRatio: parseFloat(peakVolRatio.toFixed(2)),
        source: prev?.source || 'BTC_M15_IMPULSE_2H',
        reason: `BTC giảm mạnh -${swingPct.toFixed(2)}% trong 2h (Vol ${peakVolRatio.toFixed(1)}x MA20: $${highVal.toFixed(0)} → $${lowVal.toFixed(0)})`,
        severity: swingPct >= Math.max(3.2, waveTh.bigWave2hPct * 1.25) ? 'SEVERE' : 'MODERATE',
        extremePrice: lowVal,
        counterFlashAt: prev?.counterFlashAt || null,
        counterFlashReason: prev?.counterFlashReason || null,
        counterFlashSeverity: prev?.counterFlashSeverity || null,
        harvestExecutedAt: prev?.harvestExecutedAt || null,
        harvestAttempts: prev?.harvestAttempts || 0,
      };
      if (isNew) {
        log.system(`[WaveHarvest] 🌊 Phát hiện SÓNG LỚN BTC (BIG_DUMP 2H): ${_bigWaves.BIG_DUMP.reason}`);
      }
    }
    // Đáy xuất hiện trước Đỉnh → Sóng tăng lớn (BIG_PUMP)
    if (lowIdx < highIdx && rallyPct >= waveTh.bigWave2hPct) {
      const prev = _bigWaves.BIG_PUMP;
      const isNew = !prev;
      _bigWaves.BIG_PUMP = {
        waveType: 'BIG_PUMP',
        triggeredAt: prev?.triggeredAt || nowMs,
        lastImpulseAt: prev?.lastImpulseAt || prev?.triggeredAt || nowMs,
        expiresAt: nowMs + BIG_WAVE_WINDOW_MS,
        movePct: parseFloat(Math.max(parseFloat(rallyPct.toFixed(2)), prev?.movePct || 0).toFixed(2)),
        volRatio: parseFloat(peakVolRatio.toFixed(2)),
        source: prev?.source || 'BTC_M15_IMPULSE_2H',
        reason: `BTC tăng mạnh +${rallyPct.toFixed(2)}% trong 2h (Vol ${peakVolRatio.toFixed(1)}x MA20: $${lowVal.toFixed(0)} → $${highVal.toFixed(0)})`,
        severity: rallyPct >= Math.max(3.2, waveTh.bigWave2hPct * 1.25) ? 'SEVERE' : 'MODERATE',
        extremePrice: highVal,
        counterFlashAt: prev?.counterFlashAt || null,
        counterFlashReason: prev?.counterFlashReason || null,
        counterFlashSeverity: prev?.counterFlashSeverity || null,
        harvestExecutedAt: prev?.harvestExecutedAt || null,
        harvestAttempts: prev?.harvestAttempts || 0,
      };
      if (isNew) {
        log.system(`[WaveHarvest] 🌊 Phát hiện SÓNG LỚN BTC (BIG_PUMP 2H): ${_bigWaves.BIG_PUMP.reason}`);
      }
    }
  }

  _checkAndActivateWhipsawStorm(nowMs);

  // Tự giải phóng sớm WHIPSAW_STORM nếu đã qua >= 15p và 2 nến M15 đóng gần nhất đều hạ nhiệt ổn định (range < 0.60% & vol < 1.3x)
  if (_whipsawStorm && (nowMs - _whipsawStorm.triggeredAt) >= 15 * 60_000 && btcM15Candles.length >= 4) {
    const c1 = btcM15Candles[btcM15Candles.length - 2];
    const c2 = btcM15Candles[btcM15Candles.length - 3];
    const r1 = c1?.low > 0 ? ((c1.high - c1.low) / c1.low) * 100 : 99;
    const r2 = c2?.low > 0 ? ((c2.high - c2.low) / c2.low) * 100 : 99;
    const v1 = avgVol > 0 ? (Number(c1?.volume || 0) / avgVol) : 99;
    const v2 = avgVol > 0 ? (Number(c2?.volume || 0) / avgVol) : 99;
    if (r1 < 0.60 && r2 < 0.60 && v1 < 1.3 && v2 < 1.3) {
      log.system(`[WaveHarvest] 🌤️ 2 nến M15 BTC đã hạ nhiệt (Range ${r2.toFixed(2)}% / ${r1.toFixed(2)}%, Vol ${v2.toFixed(1)}x / ${v1.toFixed(1)}x) → Mở khóa sớm WHIPSAW_STORM!`);
      _lastWhipsawEndedAt = nowMs;
      _whipsawStorm = null;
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
 * - Bắt buộc nến M15 đóng cửa SAU thời điểm waveTriggeredAt (chống lấy nến cũ trước khi sóng xả/bơm nổ ra!)
 * - Kiểm tra nến M15 đang chạy không được đi ngược lại hướng đảo chiều (chống cắt LONG khi BTC đang hồi xanh, hoặc cắt SHORT khi BTC đang cắm đầu).
 */
function detectBtcM15Reversal(btcM15Candles, waveType, opts = {}) {
  if (!Array.isArray(btcM15Candles) || btcM15Candles.length < 10) {
    return { confirmed: false, reason: 'INSUFFICIENT_CANDLES' };
  }

  const closed = btcM15Candles[btcM15Candles.length - 2]; // Nến M15 vừa đóng gần nhất
  const prev   = btcM15Candles[btcM15Candles.length - 3]; // Nến M15 liền trước
  const live   = btcM15Candles[btcM15Candles.length - 1]; // Nến M15 đang chạy (lấy giá hiện tại)
  const curPrice = Number(live?.close || closed?.close || 0);
  if (!(curPrice > 0) || !closed || !prev) return { confirmed: false, reason: 'INVALID_CANDLE' };

  // 🛡️ CHỐNG LẤY NẾN CŨ TRƯỚC SÓNG (Case 13:49:41 JTO SHORT):
  // Nếu sóng lớn bắt nguồn từ BTC Flash (có mốc triggeredAt mới), nến M15 xác nhận đảo chiều BẮT BUỘC phải đóng cửa SAU waveTriggeredAt!
  const waveTriggeredAt = Number(opts.waveTriggeredAt || 0);
  const waveSource = String(opts.waveSource || '');
  const closedOpenTime = Number(closed.openTime || closed.t || 0);
  if (waveTriggeredAt > 0 && closedOpenTime > 1e12 && waveSource.startsWith('BTC_FLASH')) {
    const closedCloseTime = closedOpenTime + 15 * 60_000;
    if (closedCloseTime <= waveTriggeredAt) {
      return { confirmed: false, reason: 'CLOSED_CANDLE_PRE_WAVE' };
    }
  }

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
  const liveOpen = Number(live?.open || 0);
  const liveBodyPct = liveOpen > 0 ? ((curPrice - liveOpen) / liveOpen) * 100 : 0;

  const recent2h = btcM15Candles.slice(-9);
  const waveTh = getAdaptiveWaveThresholds(computeWaveAtr15Pct(btcM15Candles));
  const effBouncePct = waveTh.reversalBouncePct;

  if (waveType === 'BIG_DUMP') {
    // Chặn đảo chiều tăng giả khi nến M15 đang chạy thực tế ĐANG RƠI mạnh hoặc đục thủng đáy nến đóng cửa
    if (liveBodyPct <= -0.35 || curPrice < low) {
      return { confirmed: false, reason: `LIVE_STILL_DUMPING (${liveBodyPct.toFixed(2)}%)` };
    }

    const localLow = Math.min(...recent2h.map(c => Number(c.low || Infinity)));
    const bounceFromLowPct = localLow > 0 && isFinite(localLow)
      ? ((curPrice - localLow) / localLow) * 100
      : 0;

    if (bounceFromLowPct < effBouncePct) {
      return { confirmed: false, reason: `BOUNCE_TOO_SMALL (${bounceFromLowPct.toFixed(2)}% < ${effBouncePct}%)`, bounceFromLowPct };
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
    // Chặn đảo chiều giảm giả khi nến M15 đang chạy ĐANG HỒI XANH mạnh hoặc vượt lại đỉnh nến đóng cửa (case 14:31)
    if (liveBodyPct >= 0.35 || curPrice > high) {
      return { confirmed: false, reason: `LIVE_RECOVERING_UP (+${liveBodyPct.toFixed(2)}%)` };
    }

    const localHigh = Math.max(...recent2h.map(c => Number(c.high || 0)));
    const pullbackFromHighPct = localHigh > 0
      ? ((localHigh - curPrice) / localHigh) * 100
      : 0;

    if (pullbackFromHighPct < effBouncePct) {
      return { confirmed: false, reason: `PULLBACK_TOO_SMALL (${pullbackFromHighPct.toFixed(2)}% < ${effBouncePct}%)`, pullbackFromHighPct };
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
 * Chỉ trả true nếu nến M15 ĐÃ ĐÓNG CỬA phá qua Entry & EMA7 M15 VÀ giá hiện tại vẫn nằm phía bất lợi (chưa hồi ngược lại).
 */
function checkCoinM15StructureBroken(coinM15Candles, tradeDirection, entryPrice, currentPrice = null) {
  if (!Array.isArray(coinM15Candles) || coinM15Candles.length < 8 || !(entryPrice > 0)) {
    return { broken: false, reason: 'NO_DATA' };
  }
  const closed = coinM15Candles[coinM15Candles.length - 2];
  const live   = coinM15Candles[coinM15Candles.length - 1];
  if (!closed) return { broken: false, reason: 'NO_CLOSED_CANDLE' };
  const closePx = Number(closed.close || 0);
  const curPx = Number(currentPrice || live?.close || closePx);
  if (!(closePx > 0)) return { broken: false, reason: 'INVALID_CLOSE' };

  const closes = coinM15Candles.slice(-15, -1).map(c => Number(c.close || 0)).filter(v => v > 0);
  const ema7 = calcEma(closes, 7);
  if (!(ema7 > 0)) return { broken: false, reason: 'NO_EMA7' };

  const isLong = String(tradeDirection || '').toUpperCase() === 'LONG';
  if (!isLong) {
    // SHORT bị gãy cấu trúc khi nến M15 đóng trên cả Entry lẫn EMA7 VÀ giá hiện tại chưa tụt lại dưới mức đóng đó
    const broken = closePx > entryPrice && closePx > ema7 && curPx >= closePx * 0.998;
    return { broken, closePx, ema7, reason: broken ? `M15 đóng $${closePx} > Entry & EMA7 ($${ema7.toFixed(4)})` : 'INTACT' };
  }
  // LONG bị gãy cấu trúc khi nến M15 đóng dưới cả Entry lẫn EMA7 VÀ giá hiện tại chưa hồi vượt lại trên mức đóng đó
  const broken = closePx < entryPrice && closePx < ema7 && curPx <= closePx * 1.002;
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

  // 🌪️ ƯU TIÊN CAO NHẤT: CHẾ ĐỘ BÃO QUÉT 2 ĐẦU (WHIPSAW_STORM — BTC vừa Pump vừa Dump <= 45p)
  // - Đóng băng mở lệnh mới cả 2 chiều (qua checkWhipsawEntryFreeze)
  // - Hủy hết Entry LIMIT chờ cả 2 chiều, thu hoạch nhanh lệnh đang lãi >= 35% TP, kéo BE lệnh >= 15% TP
  // - TUYỆT ĐỐI TẮT cắt sớm lệnh âm (disableWeakCut = true) để không bị chém lỗ 2 đầu!
  if (_whipsawStorm) {
    if (_whipsawStorm.harvestExecutedAt) {
      return { triggered: false, reason: 'WHIPSAW_STORM_ALREADY_HARVESTED' };
    }
    const anyActive = (activeTrades || []).filter(t => t && t.status === 'active');
    if (anyActive.length === 0) {
      return { triggered: false, reason: 'WHIPSAW_NO_ACTIVE_TRADES' };
    }
    return {
      triggered: true,
      isWhipsawStorm: true,
      disableWeakCut: true,
      harvestProfitThresholdPct: 35,
      lockMinRatio: 0.20,
      mode,
      waveType: 'WHIPSAW_STORM',
      threatenedSide: 'BOTH',
      oppositeSide: 'BOTH',
      waveReason: _whipsawStorm.reason,
      waveSeverity: 'SEVERE',
      reversalReason: `BTC quét thanh khoản 2 đầu trong <= ${Math.round(WHIPSAW_PAIR_WINDOW_MS / 60_000)} phút`,
      breadthReason: `Đóng băng mở lệnh mới 2 chiều ${Math.round(WHIPSAW_LOCK_MS / 60_000)}p | Hút lãi nhanh >= 35% TP | TẮT cắt sớm lệnh âm`,
      breadthCount: 0,
      breadthSymbols: [],
      mfePulledBack: 0,
      mfeProfitable: 0,
    };
  }

  const candidates = [
    { waveType: 'BIG_DUMP', threatenedSide: 'SHORT', oppositeSide: 'LONG',  wave: _bigWaves.BIG_DUMP },
    { waveType: 'BIG_PUMP', threatenedSide: 'LONG',  oppositeSide: 'SHORT', wave: _bigWaves.BIG_PUMP },
  ].sort((a, b) => {
    // Ưu tiên xét sóng CŨ đang bị counterFlash bẻ gãy trước (vd BIG_PUMP vừa bị FLASH_DUMP phá!)
    const aHasCf = Boolean(a.wave?.counterFlashAt && (nowMs - a.wave.counterFlashAt) <= 18 * 60_000) ? 1 : 0;
    const bHasCf = Boolean(b.wave?.counterFlashAt && (nowMs - b.wave.counterFlashAt) <= 18 * 60_000) ? 1 : 0;
    return bHasCf - aHasCf;
  });

  let lastSkipReason = 'NO_BIG_BTC_WAVE';

  for (const c of candidates) {
    // Gate 0A: BẮT BUỘC có Sóng Lớn BTC đang hiệu lực (<= 2h)
    if (!c.wave) continue;

    // Gate 0A-2 (Single-Shot): 1 Sóng Lớn BTC chỉ chạy WaveHarvest thành công ĐÚNG 1 LẦN (hoặc tối đa 2 lần thử nếu lần 1 chưa có hành động nào)
    if (c.wave.harvestExecutedAt || (c.wave.harvestAttempts || 0) >= 2) {
      lastSkipReason = `ALREADY_HARVESTED_${c.threatenedSide}`;
      continue;
    }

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

    // Gate 1: Xác nhận BTC rút chân / hồi mạnh (1A: M15 Rejection Candle SAU waveTriggeredAt HOẶC 1B: Counter-Flash <= 18p)
    const hasCounterFlash = Boolean(
      c.wave.counterFlashAt &&
      c.wave.counterFlashAt >= c.wave.triggeredAt &&
      (nowMs - c.wave.counterFlashAt) <= 18 * 60_000
    );
    const isFreshFlashWave = String(c.wave.source || '').startsWith('BTC_FLASH') && (nowMs - c.wave.triggeredAt) < 3 * 60_000;
    const m15Rev = (Array.isArray(btcM15Candles) && !isFreshFlashWave)
      ? detectBtcM15Reversal(btcM15Candles, c.waveType, { waveTriggeredAt: c.wave.triggeredAt, waveSource: c.wave.source })
      : { confirmed: false, reason: isFreshFlashWave ? 'FRESH_WAVE_WAIT_M15' : 'NO_BTC_M15_DATA' };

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

function markWaveReversalTriggered(threatenedSide, nowMs = Date.now(), didTakeAction = true) {
  const side = String(threatenedSide || '').toUpperCase();
  if (side === 'BOTH') {
    _lastReversalTriggeredAt.LONG = nowMs;
    _lastReversalTriggeredAt.SHORT = nowMs;
    if (_whipsawStorm) {
      _whipsawStorm.harvestExecutedAt = nowMs;
    }
    return;
  }
  if (side === 'LONG' || side === 'SHORT') {
    _lastReversalTriggeredAt[side] = nowMs;
    const waveKey = side === 'SHORT' ? 'BIG_DUMP' : 'BIG_PUMP';
    if (_bigWaves[waveKey]) {
      _bigWaves[waveKey].harvestAttempts = (_bigWaves[waveKey].harvestAttempts || 0) + 1;
      if (didTakeAction) {
        _bigWaves[waveKey].harvestExecutedAt = nowMs;
      }
    }
  }
}

function getWaveHarvestStatus(nowMs = Date.now()) {
  _pruneExpiredWaves(nowMs);
  _pruneBreadth(nowMs);
  return {
    mode: getWaveReversalMode(),
    whipsawStorm: isWhipsawStormActive(nowMs),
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
  isWhipsawStormActive,
  checkWhipsawEntryFreeze,
  recordOppositeBreadthSignal,
  getOppositeBreadth,
  detectBtcM15Reversal,
  checkCoinM15StructureBroken,
  computePartialHarvestQty,
  evaluateWaveReversal,
  markWaveReversalTriggered,
  getWaveHarvestStatus,
  resetWaveState,
  computeWaveAtr15Pct,
  getAdaptiveWaveThresholds,
  BIG_WAVE_2H_PCT,
  BIG_WAVE_VOL_MULT,
  BIG_WAVE_WINDOW_MS,
  BREADTH_MIN_COINS,
  WHIPSAW_PAIR_WINDOW_MS,
  WHIPSAW_LOCK_MS,
};
