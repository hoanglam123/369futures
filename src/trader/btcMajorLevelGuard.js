'use strict';

/**
 * btcMajorLevelGuard.js — Bộ bảo vệ & Điều phối Đảo chiều Mốc To BTC (369 H4 Đầu Năm) [bot-h4]
 *
 * Nguồn mốc gốc:
 * - Đọc nến H4 đầu năm của BTC từ `data/step_sizes.json` (`h4Cache.BTC`, 0 call API).
 * - Mốc bé = `step` (3,000), Mốc To = mỗi 5 bậc (`tier % 5 === 0` = ±15,000; `tier % 10 === 0` = ±30,000 Siêu To).
 *
 * Cơ chế Dịch chuyển Mềm 3 Bậc (chỉ đọc nến H4 ĐÃ ĐÓNG CỬA — chống tín hiệu giả giữa nến):
 * 1. APPROACH: Giá BTC vào vùng Mốc To (±1.2%) nhưng chưa đóng H4 Reclaim → GIỮ NGUYÊN bộ lọc gốc (không bắt dao rơi sớm, vẫn cho sóng cũ chạy).
 * 2. RECLAIM_EARLY: BTC đã chạm/quét Mốc To VÀ đóng 1 nến H4 ngược chiều giành lại phía trong Mốc To (Vol >= 1.2x MA20) →
 *      + Chiều đảo chiều (FAVORED): Gỡ Hard Filter EMA200D, đổi BTC_COUNTER -> BTC_NEUTRAL, Margin x0.75 (chịu nhịp retest).
 *      + Chiều sóng cũ (OPPOSED): Không cấm cứng nhưng siết +1.5đ Score, +6% AI WinProb, Margin x0.50.
 * 3. BREAKOUT_CONFIRMED: Sau RECLAIM_EARLY, BTC đóng H4 giữ vững trên/dưới Mốc To VÀ bứt >= 2.5% khỏi Mốc To (hoặc vượt đỉnh/đáy nến Reclaim) →
 *      + Chiều đảo chiều (FAVORED): Full Margin x1.0, BTC_ALIGNED, cộng +1.0đ Confluence.
 *      + Chiều sóng cũ (OPPOSED Altcoin): Tạm khóa sang Shadow cho đến khi BTC ổn định (STABILIZED) hoặc hết hạn 36h.
 * 4. Tự ổn định (STABILIZED -> NORMAL):
 *      + Đạt mục tiêu >= 1 mốc bé (+3,000) từ Mốc To VÀ đóng 2 nến H4 liên tiếp hạ nhiệt (không tạo đỉnh/đáy mới, |body| < 1.2%, Vol < 1.1x MA20), HOẶC
 *      + EMA7 H4 đã cắt và giữ ổn định qua EMA25 H4 >= 2 nến H4 đồng thời btcTA.regime thoát khỏi chiều sóng cũ, HOẶC
 *      + Hết trần thời gian (24h ở RECLAIM_EARLY, 36h ở BREAKOUT_CONFIRMED).
 * 5. Tự hủy an toàn (BROKEN -> NORMAL):
 *      + 2 nến H4 liên tiếp đóng thủng quá 1.5% sau Mốc To, HOẶC 1 nến H4 đóng thủng sâu > 3.0%.
 * 6. Hỗ trợ ghi đè thủ công qua Telegram `/bias <long|short|auto> [hours]`.
 */

const fs = require('fs');
const path = require('path');
const { log } = require('../pp369/_logger');

const DATA_DIR = path.resolve(__dirname, '../../data');
const STEP_SIZES_CANDIDATES = [
  path.join(DATA_DIR, 'step_sizes.json'),
];
const STATE_FILE = path.join(DATA_DIR, 'btc_major_level_state.json');

const EXEMPT_COMMODITIES = new Set(['PAXG', 'XAU', 'XAG']);
const MAJOR_COINS = new Set(['BTC', 'ETH']);

const MAJOR_TIER_MOD          = parseInt(process.env.BTC_MAJOR_TIER_MOD || '5', 10);       // 5 * 3000 = 15,000 (bao trọn 57.6k, 42.6k, 27.6k)
const APPROACH_BAND_PCT       = parseFloat(process.env.BTC_MAJOR_APPROACH_PCT || '1.2');   // ±1.2% quanh Mốc To
const RECLAIM_VOL_MIN         = parseFloat(process.env.BTC_MAJOR_RECLAIM_VOL || '1.2');    // Vol >= 1.2x MA20 H4
const BREAKOUT_DIST_PCT       = parseFloat(process.env.BTC_MAJOR_BREAKOUT_PCT || '2.5');   // Bứt >= 2.5% khỏi Mốc To
const BROKEN_2BAR_PCT         = parseFloat(process.env.BTC_MAJOR_BROKEN_2BAR_PCT || '1.5');
const BROKEN_1BAR_PCT         = parseFloat(process.env.BTC_MAJOR_BROKEN_1BAR_PCT || '3.0');
const STABLE_BODY_MAX_PCT     = parseFloat(process.env.BTC_MAJOR_STABLE_BODY_PCT || '1.2');
const STABLE_VOL_MAX          = parseFloat(process.env.BTC_MAJOR_STABLE_VOL || '1.1');
const RECLAIM_MAX_MS          = parseInt(process.env.BTC_MAJOR_RECLAIM_MAX_H || '24', 10) * 3600_000;
const BREAKOUT_MAX_MS         = parseInt(process.env.BTC_MAJOR_BREAKOUT_MAX_H || '36', 10) * 3600_000;
const REARM_COOLDOWN_MS       = 12 * 3600_000; // Không kích hoạt lại cùng 1 Mốc To trong 12h sau khi vừa kết thúc
const H4_MS                   = 4 * 3600_000;

let _anchorCache = null;
let _anchorLoadedAt = 0;
let _anchorOverride = null; // dùng cho unit test

let _state = {
  phase: 'NORMAL',          // 'NORMAL' | 'APPROACH' | 'RECLAIM_EARLY' | 'BREAKOUT_CONFIRMED'
  biasDirection: null,      // 'LONG' | 'SHORT' | null
  levelTier: null,
  levelLower: null,
  levelUpper: null,
  levelStep: 3000,
  isSuperMajor: false,
  approachAt: 0,
  approachClose: null,
  reclaimAt: 0,
  reclaimExtreme: null,
  reclaimBaseExtreme: null,
  breakoutAt: 0,
  peakAfterReclaim: null,
  targetMinorReached: false,
  lastClosedBarTime: 0,
  reason: 'BTC đang ở vùng bình thường (ngoài Mốc To)',
  lastEndedTier: null,
  lastEndedAt: 0,
  anchorYearStart: null,
};

let _manualBias = null; // { direction: 'LONG'|'SHORT', setAt, expiresAt, reason }
let _onTransitionHook = null;

function isEnabled() {
  return process.env.BTC_MAJOR_LEVEL_ENABLED !== 'false';
}

function setTransitionHook(fn) {
  _onTransitionHook = typeof fn === 'function' ? fn : null;
}

function _loadPersistedState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      if (raw.state && typeof raw.state === 'object') {
        _state = { ..._state, ...raw.state };
      }
      if (raw.manualBias && raw.manualBias.expiresAt > Date.now()) {
        _manualBias = raw.manualBias;
      }
    }
  } catch (_) {}
}

function _savePersistedState() {
  try {
    const dir = path.dirname(STATE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ state: _state, manualBias: _manualBias, updatedAt: Date.now() }, null, 2), 'utf8');
  } catch (_) {}
}

_loadPersistedState();

function resetMajorLevelState(opts = {}) {
  const skipSave = typeof opts === 'boolean' ? opts : Boolean(opts.skipSave);
  const keepAnchor = typeof opts === 'object' && opts ? Boolean(opts.keepAnchor) : false;
  const targetYearStart = typeof opts === 'object' && opts && opts.anchorYearStart ? Number(opts.anchorYearStart) : null;
  _state = {
    phase: 'NORMAL',
    biasDirection: null,
    levelTier: null,
    levelLower: null,
    levelUpper: null,
    levelStep: 3000,
    isSuperMajor: false,
    approachAt: 0,
    approachClose: null,
    reclaimAt: 0,
    reclaimExtreme: null,
    reclaimBaseExtreme: null,
    breakoutAt: 0,
    peakAfterReclaim: null,
    targetMinorReached: false,
    lastClosedBarTime: 0,
    reason: 'BTC đang ở vùng bình thường (ngoài Mốc To)',
    lastEndedTier: null,
    lastEndedAt: 0,
    anchorYearStart: targetYearStart,
  };
  _manualBias = null;
  if (!keepAnchor) {
    _anchorOverride = null;
    _anchorCache = null;
    _anchorLoadedAt = 0;
  }
  if (!skipSave) _savePersistedState();
}

/**
 * Đồng bộ tức thì Mốc To BTC sang năm mới ngay khi checkYearTransition() nạp xong H4 đầu năm (11:00:15 VN).
 * Đảm bảo xóa sạch pha năm cũ trên đĩa để cả bot-h4 lẫn bot-new đồng bộ về NORMAL ngay lập tức.
 */
function syncAnchorYear(targetYearStart, opts = {}) {
  const anc = loadBtcYearlyAnchor(true);
  const yr = Number(targetYearStart || anc?.yearStart || 0) || null;
  if (!yr) return { reset: false, state: { ..._state } };
  if (_state.anchorYearStart !== yr || _state.phase !== 'NORMAL') {
    const prevPhase = _state.phase;
    resetMajorLevelState({ keepAnchor: true, skipSave: Boolean(opts.skipSave), anchorYearStart: yr });
    _state.reason = `Chuyển giao Mốc To BTC sang năm mới (${new Date(yr).getUTCFullYear()}) — đặt lại NORMAL`;
    if (!opts.skipSave) _savePersistedState();
    log.system(`[BtcMajorLevel] 🎆 Đồng bộ Mốc To BTC sang năm ${new Date(yr).getUTCFullYear()} (${prevPhase} → NORMAL)`);
    return { reset: true, prevPhase, state: { ..._state } };
  }
  return { reset: false, state: { ..._state } };
}

function setBtcYearlyAnchorForTest(anchor) {
  _anchorOverride = anchor ? {
    openPrice: Number(anchor.openPrice ?? anchor.lowerPrice),
    closePrice: Number(anchor.closePrice ?? anchor.upperPrice),
    lowerPrice: Number(anchor.lowerPrice ?? Math.min(anchor.openPrice, anchor.closePrice)),
    upperPrice: Number(anchor.upperPrice ?? Math.max(anchor.openPrice, anchor.closePrice)),
    step: Number(anchor.step || 3000),
    source: anchor.source || 'test_override',
  } : null;
}

/**
 * Nạp nến H4 đầu năm của BTC từ `data/step_sizes.json` (0 call API Binance).
 */
function loadBtcYearlyAnchor(force = false) {
  if (_anchorOverride) return _anchorOverride;

  // Cho phép ghi đè qua .env nếu cần
  const envLow = parseFloat(process.env.BTC_MAJOR_ANCHOR_LOW || '0');
  const envHigh = parseFloat(process.env.BTC_MAJOR_ANCHOR_HIGH || '0');
  if (envLow > 0 && envHigh > 0) {
    return {
      openPrice: envLow,
      closePrice: envHigh,
      lowerPrice: Math.min(envLow, envHigh),
      upperPrice: Math.max(envLow, envHigh),
      step: parseFloat(process.env.BTC_MAJOR_STEP || '3000'),
      source: 'env_override',
    };
  }

  const now = Date.now();
  if (!force && _anchorCache && (now - _anchorLoadedAt) < 10 * 60_000) {
    return _anchorCache;
  }

  for (const filePath of STEP_SIZES_CANDIDATES) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const btc = raw?.h4Cache?.BTC;
      if (btc && !btc.failed && Number(btc.upperPrice) > 0 && Number(btc.lowerPrice) > 0) {
        _anchorCache = {
          yearStart: btc.yearStart || null,
          openPrice: Number(btc.openPrice),
          closePrice: Number(btc.closePrice),
          lowerPrice: Number(btc.lowerPrice),
          upperPrice: Number(btc.upperPrice),
          step: Number(btc.step || 3000),
          source: filePath,
        };
        _anchorLoadedAt = now;
        return _anchorCache;
      }
    } catch (_) {}
  }

  return _anchorCache;
}

/**
 * Tìm Mốc To BTC gần nhất (`tier % MAJOR_TIER_MOD === 0`, mặc định mỗi ±15,000).
 */
function findNearestMajorLevel(price, anchor = null) {
  const anc = anchor || loadBtcYearlyAnchor();
  if (!anc || !(price > 0) || !(anc.step > 0)) return null;

  const midAnchor = (anc.lowerPrice + anc.upperPrice) / 2;
  const majorStep = anc.step * MAJOR_TIER_MOD;
  const k = Math.round((price - midAnchor) / majorStep);
  const tier = k * MAJOR_TIER_MOD;
  const lower = parseFloat((anc.lowerPrice + tier * anc.step).toFixed(2));
  const upper = parseFloat((anc.upperPrice + tier * anc.step).toFixed(2));
  const mid = parseFloat(((lower + upper) / 2).toFixed(2));
  const distPct = mid > 0 ? parseFloat((((price - mid) / mid) * 100).toFixed(2)) : 0;

  return {
    tier,
    lower,
    upper,
    mid,
    step: anc.step,
    majorStep,
    isSuperMajor: (tier % 10 === 0),
    distPct,
    absDistPct: Math.abs(distPct),
  };
}

function _calcMedian(nums) {
  const arr = (nums || []).filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!arr.length) return 0;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function _calcEmaSeries(closes, period) {
  if (!Array.isArray(closes) || closes.length < period) return [];
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((s, v) => s + v, 0) / period;
  const out = new Array(period - 1).fill(null);
  out.push(ema);
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
    out.push(ema);
  }
  return out;
}

function _notifyTransition(prevPhase, nextState) {
  if (prevPhase === nextState.phase) return;
  const tag = nextState.phase === 'NORMAL' ? '🌤️' : (nextState.phase === 'APPROACH' ? '📍' : (nextState.phase === 'RECLAIM_EARLY' ? '🔄' : '🚀'));
  log.system(`[BtcMajorLevel] ${tag} Chuyển pha ${prevPhase} → ${nextState.phase} (${nextState.biasDirection || 'NONE'}): ${nextState.reason}`);
  if (_onTransitionHook) {
    try { _onTransitionHook({ prevPhase, state: { ...nextState } }); } catch (_) {}
  }
}

/**
 * Cập nhật trạng thái Mốc To BTC từ mảng nến H4 (CHỈ phân tích các nến H4 ĐÃ ĐÓNG CỬA).
 * Có thể gọi định kỳ mỗi 3–5 phút hoặc replay từng cây nến H4 trong backtest/unit test.
 */
function _normCandle(bar) {
  if (!bar) return null;
  return {
    openTime: Number(bar.openTime ?? bar.t ?? 0),
    open: Number(bar.open ?? bar.o ?? 0),
    high: Number(bar.high ?? bar.h ?? 0),
    low: Number(bar.low ?? bar.l ?? 0),
    close: Number(bar.close ?? bar.c ?? 0),
    volume: Number(bar.volume ?? bar.v ?? 0),
  };
}

function updateFromBtcH4Candles(btcH4Candles, opts = {}) {
  if (!isEnabled()) return getMajorLevelStatus(opts.nowMs);
  const nowMs = opts.nowMs || Date.now();
  const anchor = opts.anchor || loadBtcYearlyAnchor();
  if (!anchor || !Array.isArray(btcH4Candles) || btcH4Candles.length < 6) {
    return getMajorLevelStatus(nowMs);
  }

  // Tự động reset pha Mốc To BTC về NORMAL khi bot-h4 chuyển sang năm mới (anchor.yearStart thay đổi)
  if (anchor.yearStart) {
    if (_state.anchorYearStart && anchor.yearStart !== _state.anchorYearStart) {
      const prevPhaseYear = _state.phase;
      const newYearStr = new Date(anchor.yearStart).getUTCFullYear();
      _state.phase = 'NORMAL';
      _state.biasDirection = null;
      _state.levelTier = null;
      _state.levelLower = null;
      _state.levelUpper = null;
      _state.levelStep = anchor.step || 3000;
      _state.isSuperMajor = false;
      _state.approachAt = 0;
      _state.reclaimAt = 0;
      _state.reclaimExtreme = null;
      _state.reclaimBaseExtreme = null;
      _state.breakoutAt = 0;
      _state.peakAfterReclaim = null;
      _state.targetMinorReached = false;
      _state.lastEndedTier = null;
      _state.lastEndedAt = 0;
      _state.anchorYearStart = anchor.yearStart;
      _state.reason = `Chuyển sang Mốc To BTC năm mới ${newYearStr} (Open $${anchor.openPrice} / Close $${anchor.closePrice}) → Reset NORMAL`;
      if (prevPhaseYear !== 'NORMAL') _notifyTransition(prevPhaseYear, _state);
      if (!opts.skipSave) _savePersistedState();
    } else if (!_state.anchorYearStart) {
      _state.anchorYearStart = anchor.yearStart;
    }
  }

  const normalized = btcH4Candles.map(_normCandle).filter(Boolean);
  // Lọc chính xác các nến H4 ĐÃ ĐÓNG CỬA (openTime + 4h <= nowMs)
  const hasTimestamps = Number(normalized[normalized.length - 1]?.openTime || 0) > 1e12;
  const closed = hasTimestamps
    ? normalized.filter(c => c.openTime > 0 && (c.openTime + H4_MS) <= nowMs)
    : normalized.slice(0, -1);

  if (closed.length < 5) return getMajorLevelStatus(nowMs);

  const last = closed[closed.length - 1];
  const prev = closed[closed.length - 2];
  const barOpenTime = Number(last.openTime || last.t || 0);
  const barCloseTime = barOpenTime > 1e12 ? (barOpenTime + H4_MS) : nowMs;

  // Không xử lý lặp lại cùng 1 cây H4 đã đánh giá
  if (barOpenTime > 1e12 && barOpenTime <= _state.lastClosedBarTime && !opts.forceReeval) {
    // Vẫn kiểm tra hết hạn theo thời gian thực
    _checkTimeExpiry(nowMs, opts.skipSave);
    return getMajorLevelStatus(nowMs);
  }

  const prevPhase = _state.phase;
  const o = Number(last.open);
  const h = Number(last.high);
  const l = Number(last.low);
  const c = Number(last.close);
  const v = Number(last.volume || 0);
  if (!(c > 0 && h > 0 && l > 0)) return getMajorLevelStatus(nowMs);

  // Dùng Trung vị Volume (Median 20 nến H4) thay vì trung bình cộng để không bị nhiễu bởi 1 cây nến sập đột biến 300k BTC
  const volSlice = closed.slice(-Math.min(21, closed.length), -1).map(x => Number(x.volume) || 0);
  const avgVol = _calcMedian(volSlice);
  const volRatio = avgVol > 0 ? (v / avgVol) : 1.0;

  const prevO = Number(prev.open);
  const prevH = Number(prev.high);
  const prevL = Number(prev.low);
  const prevC = Number(prev.close);
  const prevVolRatio = avgVol > 0 ? (Number(prev.volume || 0) / avgVol) : 1.0;

  const bodyPct = o > 0 ? (Math.abs(c - o) / o) * 100 : 0;
  const prevBodyPct = prevO > 0 ? (Math.abs(prevC - prevO) / prevO) * 100 : 0;

  // Tính EMA7 & EMA25 H4 trên nến đóng cửa
  const closes = closed.map(x => Number(x.close)).filter(x => x > 0);
  const ema7Arr = _calcEmaSeries(closes, 7);
  const ema25Arr = _calcEmaSeries(closes, 25);
  const ema7Now = ema7Arr[ema7Arr.length - 1] ?? null;
  const ema25Now = ema25Arr[ema25Arr.length - 1] ?? null;
  const ema7Prev = ema7Arr[ema7Arr.length - 2] ?? null;
  const ema25Prev = ema25Arr[ema25Arr.length - 2] ?? null;

  const btcTA = opts.btcTA || null;
  const endState = (reasonText, endedTier = _state.levelTier) => {
    _state.phase = 'NORMAL';
    _state.biasDirection = null;
    _state.reason = reasonText;
    _state.lastEndedTier = endedTier;
    _state.lastEndedAt = barCloseTime;
    _state.lastClosedBarTime = barOpenTime;
  };

  // ── 1. Đang ở pha chủ động (APPROACH / RECLAIM_EARLY / BREAKOUT_CONFIRMED) ──
  if (_state.phase !== 'NORMAL') {
    const isLongBias = _state.biasDirection === 'LONG';
    const lvlLow = _state.levelLower;
    const lvlHigh = _state.levelUpper;
    const step = _state.levelStep || anchor.step || 3000;

    // 1A. Kiểm tra TỰ HỦY (BROKEN): 2 nến H4 liên tiếp đóng thủng > 1.5% HOẶC 1 nến đóng thủng sâu > 3.0%
    const breachPctNow = isLongBias
      ? ((lvlLow - c) / lvlLow) * 100
      : ((c - lvlHigh) / lvlHigh) * 100;
    const breachPctPrev = isLongBias
      ? ((lvlLow - prevC) / lvlLow) * 100
      : ((prevC - lvlHigh) / lvlHigh) * 100;

    if (breachPctNow > BROKEN_1BAR_PCT || (breachPctNow > BROKEN_2BAR_PCT && breachPctPrev > BROKEN_2BAR_PCT)) {
      endState(`Mốc To $${lvlLow}–$${lvlHigh} (tier ${_state.levelTier}) BỊ PHÁ VỠ (đóng H4 lệch ${breachPctNow.toFixed(2)}%) → Trả về NORMAL`);
      _notifyTransition(prevPhase, _state);
      if (!opts.skipSave) _savePersistedState();
      return getMajorLevelStatus(nowMs);
    }

    // 1B. Cập nhật cực trị từ lúc tiếp cận / reclaim
    if (isLongBias) {
      _state.reclaimBaseExtreme = _state.reclaimBaseExtreme != null ? Math.min(_state.reclaimBaseExtreme, l) : l;
      if (_state.phase !== 'APPROACH') {
        _state.peakAfterReclaim = _state.peakAfterReclaim != null ? Math.max(_state.peakAfterReclaim, h) : h;
        if (_state.peakAfterReclaim >= (lvlHigh + step)) _state.targetMinorReached = true;
      }
    } else {
      _state.reclaimBaseExtreme = _state.reclaimBaseExtreme != null ? Math.max(_state.reclaimBaseExtreme, h) : h;
      if (_state.phase !== 'APPROACH') {
        _state.peakAfterReclaim = _state.peakAfterReclaim != null ? Math.min(_state.peakAfterReclaim, l) : l;
        if (_state.peakAfterReclaim <= (lvlLow - step)) _state.targetMinorReached = true;
      }
    }

    // 1C. Kiểm tra TỰ ỔN ĐỊNH (STABILIZED -> NORMAL) khi đang ở BREAKOUT_CONFIRMED hoặc RECLAIM_EARLY
    if (_state.phase === 'BREAKOUT_CONFIRMED') {
      // (i) Trần thời gian 36h
      if (_state.breakoutAt > 0 && (barCloseTime - _state.breakoutAt) >= BREAKOUT_MAX_MS) {
        endState(`Hết thời hạn ${Math.round(BREAKOUT_MAX_MS / 3600_000)}h sau BREAKOUT tại Mốc To tier ${_state.levelTier} → Ổn định NORMAL`);
        _notifyTransition(prevPhase, _state);
        if (!opts.skipSave) _savePersistedState();
        return getMajorLevelStatus(nowMs);
      }

      // (ii) Đã đi hết >= 1 bước mốc bé (+3,000) VÀ 2 nến H4 liên tiếp hạ nhiệt (không phá cực trị mới, thân < 1.2%, Vol < 1.1x)
      const peak = _state.peakAfterReclaim;
      const noNewExtreme2Bars = isLongBias
        ? (peak != null && h < peak && prevH <= peak && !(prevH === peak && h >= peak))
        : (peak != null && l > peak && prevL >= peak && !(prevL === peak && l <= peak));
      const twoCalmBars = bodyPct < STABLE_BODY_MAX_PCT && prevBodyPct < STABLE_BODY_MAX_PCT &&
        volRatio < STABLE_VOL_MAX && prevVolRatio < STABLE_VOL_MAX;
      if (_state.targetMinorReached && noNewExtreme2Bars && twoCalmBars) {
        endState(`BTC đã chạy vượt 1 mốc bé (±$${step}) từ Mốc To tier ${_state.levelTier} và hạ nhiệt 2 nến H4 (body ${prevBodyPct.toFixed(2)}%/${bodyPct.toFixed(2)}%, Vol ${prevVolRatio.toFixed(1)}x/${volRatio.toFixed(1)}x) → Ổn định NORMAL`);
        _notifyTransition(prevPhase, _state);
        if (!opts.skipSave) _savePersistedState();
        return getMajorLevelStatus(nowMs);
      }

      // (iii) EMA7 H4 đã cắt và giữ ổn định qua EMA25 H4 >= 2 nến H4 VÀ btcTA.regime đã hết lệch pha
      const emaSynced = ema7Now != null && ema25Now != null && ema7Prev != null && ema25Prev != null && (
        isLongBias
          ? (ema7Now > ema25Now && ema7Prev > ema25Prev && c > ema25Now)
          : (ema7Now < ema25Now && ema7Prev < ema25Prev && c < ema25Now)
      );
      const regimeSynced = btcTA && (
        isLongBias ? (btcTA.regime && btcTA.regime !== 'TRENDING_DOWN') : (btcTA.regime && btcTA.regime !== 'TRENDING_UP')
      );
      if (_state.targetMinorReached && emaSynced && regimeSynced) {
        endState(`EMA7/EMA25 H4 & Regime (${btcTA.regime}) đã bắt kịp sóng hồi từ Mốc To tier ${_state.levelTier} → Bàn giao lại bộ lọc chuẩn NORMAL`);
        _notifyTransition(prevPhase, _state);
        if (!opts.skipSave) _savePersistedState();
        return getMajorLevelStatus(nowMs);
      }
    }

    if (_state.phase === 'RECLAIM_EARLY') {
      // Hết hạn 24h ở RECLAIM_EARLY mà không bứt được → về NORMAL
      if (_state.reclaimAt > 0 && (barCloseTime - _state.reclaimAt) >= RECLAIM_MAX_MS) {
        endState(`Quá ${Math.round(RECLAIM_MAX_MS / 3600_000)}h ở RECLAIM_EARLY tại Mốc To tier ${_state.levelTier} không bứt phá → Trả về NORMAL`);
        _notifyTransition(prevPhase, _state);
        if (!opts.skipSave) _savePersistedState();
        return getMajorLevelStatus(nowMs);
      }

      // Chuyển RECLAIM_EARLY -> BREAKOUT_CONFIRMED:
      // Đóng H4 giữ trên/dưới Mốc To + tạo đáy cao hơn (hoặc đỉnh thấp hơn) + bứt >= 2.5% khỏi Mốc To HOẶC vượt cực trị nến Reclaim
      const distFromLevelPct = isLongBias
        ? ((c - lvlHigh) / lvlHigh) * 100
        : ((lvlLow - c) / lvlLow) * 100;
      const structureHeld = isLongBias
        ? (c > lvlHigh && (_state.reclaimBaseExtreme == null || l > _state.reclaimBaseExtreme))
        : (c < lvlLow && (_state.reclaimBaseExtreme == null || h < _state.reclaimBaseExtreme));
      const brokeExtreme = isLongBias
        ? (_state.reclaimExtreme != null && c > _state.reclaimExtreme)
        : (_state.reclaimExtreme != null && c < _state.reclaimExtreme);

      if (structureHeld && (distFromLevelPct >= BREAKOUT_DIST_PCT || brokeExtreme)) {
        _state.phase = 'BREAKOUT_CONFIRMED';
        _state.breakoutAt = barCloseTime;
        _state.reason = `BTC xác nhận BREAKOUT ${isLongBias ? 'TĂNG' : 'GIẢM'} rời Mốc To $${lvlLow}–$${lvlHigh} (tier ${_state.levelTier}, đóng H4 $${c.toFixed(0)}, cách mốc ${distFromLevelPct >= 0 ? '+' : ''}${distFromLevelPct.toFixed(2)}%)`;
        _state.lastClosedBarTime = barOpenTime;
        _notifyTransition(prevPhase, _state);
        if (!opts.skipSave) _savePersistedState();
        return getMajorLevelStatus(nowMs);
      }
    }

    if (_state.phase === 'APPROACH') {
      // Chuyển APPROACH -> RECLAIM_EARLY:
      // - Chính cây nến Reclaim phải chạm/quét vào vùng Mốc To (tránh bắt nhầm nến hồi yếu lơ lửng giữa không trung như 05/12 15:00 VN!)
      // - Đóng cửa ngược chiều rõ ràng giành lại phía trong mốc + Volume thật (so với trung vị 20 nến H4)
      const touchedOnThisBar = isLongBias
        ? (l <= lvlHigh * (1 + APPROACH_BAND_PCT / 100))
        : (h >= lvlLow * (1 - APPROACH_BAND_PCT / 100));
      const hasRealVol = volRatio >= 1.0 && (volRatio >= RECLAIM_VOL_MIN || bodyPct >= 1.5);
      const isReclaimCandle = touchedOnThisBar && hasRealVol && (isLongBias
        ? (c > o && c > lvlHigh)
        : (c < o && c < lvlLow));

      if (isReclaimCandle) {
        _state.phase = 'RECLAIM_EARLY';
        _state.reclaimAt = barCloseTime;
        _state.reclaimExtreme = isLongBias ? h : l;
        _state.peakAfterReclaim = isLongBias ? h : l;
        _state.targetMinorReached = isLongBias ? (h >= lvlHigh + step) : (l <= lvlLow - step);
        _state.reason = `BTC đóng nến H4 RECLAIM ${isLongBias ? 'XANH trên' : 'ĐỎ dưới'} Mốc To $${lvlLow}–$${lvlHigh} (tier ${_state.levelTier}, C=$${c.toFixed(0)}, Vol ${volRatio.toFixed(1)}x Med20)`;
        _state.lastClosedBarTime = barOpenTime;
        _notifyTransition(prevPhase, _state);
        if (!opts.skipSave) _savePersistedState();
        return getMajorLevelStatus(nowMs);
      }

      // Chuyển thẳng APPROACH -> BREAKOUT_CONFIRMED khi:
      // (a) Cây nến liền trước (prev) đã là cây V-Reclaim hợp lệ (tự phục hồi nếu trước đó kẹt ở APPROACH) và cây hiện tại giữ cấu trúc + bứt >= +2.5% hoặc vượt cực trị prev
      // (b) Hoặc cây hiện tại đóng nến thuận bias, có volume thật, giữ cấu trúc, bứt >= +2.5% khỏi Mốc To VÀ vượt giá đóng cây APPROACH (chặn nến hồi yếu giữa không trung như 05/12!)
      const distFromLevelPct = isLongBias
        ? ((c - lvlHigh) / lvlHigh) * 100
        : ((lvlLow - c) / lvlLow) * 100;
      const structureHeld = isLongBias
        ? (c > lvlHigh && (_state.reclaimBaseExtreme == null || l > _state.reclaimBaseExtreme))
        : (c < lvlLow && (_state.reclaimBaseExtreme == null || h < _state.reclaimBaseExtreme));
      const prevTouched = isLongBias
        ? (prevL <= lvlHigh * (1 + APPROACH_BAND_PCT / 100))
        : (prevH >= lvlLow * (1 - APPROACH_BAND_PCT / 100));
      const prevHasRealVol = prevVolRatio >= 1.0 && (prevVolRatio >= RECLAIM_VOL_MIN || prevBodyPct >= 1.5);
      const prevWasReclaim = prevTouched && prevHasRealVol && (isLongBias
        ? (prevC > prevO && prevC > lvlHigh)
        : (prevC < prevO && prevC < lvlLow));
      const brokePrevExtreme = isLongBias ? (c > prevH) : (c < prevL);
      const isBiasCandle = isLongBias ? (c > o && c > lvlHigh) : (c < o && c < lvlLow);
      const refApproachClose = _state.approachClose != null ? _state.approachClose : prevC;
      const passedApproachClose = isLongBias ? (c > refApproachClose) : (c < refApproachClose);

      const breakoutAfterPrevReclaim = prevWasReclaim && structureHeld && (distFromLevelPct >= BREAKOUT_DIST_PCT || brokePrevExtreme);
      const strongDirectBreakout = !prevWasReclaim && structureHeld && isBiasCandle && hasRealVol &&
        distFromLevelPct >= BREAKOUT_DIST_PCT && passedApproachClose;

      if (breakoutAfterPrevReclaim || strongDirectBreakout) {
        _state.phase = 'BREAKOUT_CONFIRMED';
        _state.reclaimAt = _state.reclaimAt || (prevWasReclaim ? barOpenTime : barCloseTime);
        _state.reclaimExtreme = _state.reclaimExtreme ?? (isLongBias ? Math.max(prevH, h) : Math.min(prevL, l));
        const peakCandidate = isLongBias
          ? Math.max(_state.peakAfterReclaim ?? -Infinity, prevWasReclaim ? prevH : h, h)
          : Math.min(_state.peakAfterReclaim ?? Infinity, prevWasReclaim ? prevL : l, l);
        _state.peakAfterReclaim = peakCandidate;
        _state.targetMinorReached = isLongBias ? (peakCandidate >= lvlHigh + step) : (peakCandidate <= lvlLow - step);
        _state.breakoutAt = barCloseTime;
        _state.reason = `BTC xác nhận BREAKOUT ${isLongBias ? 'TĂNG' : 'GIẢM'} rời Mốc To $${lvlLow}–$${lvlHigh} (tier ${_state.levelTier}, đóng H4 $${c.toFixed(0)}, cách mốc ${distFromLevelPct >= 0 ? '+' : ''}${distFromLevelPct.toFixed(2)}%)`;
        _state.lastClosedBarTime = barOpenTime;
        _notifyTransition(prevPhase, _state);
        if (!opts.skipSave) _savePersistedState();
        return getMajorLevelStatus(nowMs);
      }

      // Nếu giá rời xa Mốc To > 6.0% mà không reclaim (hoặc quá 48h ở APPROACH) → trả về NORMAL (KHÔNG gán cooldown lastEndedTier vì chưa hoàn tất chu kỳ)
      const farAway = isLongBias
        ? ((c - lvlHigh) / lvlHigh) * 100 > 6.0
        : ((lvlLow - c) / lvlLow) * 100 > 6.0;
      if (farAway || (_state.approachAt > 0 && (barCloseTime - _state.approachAt) > 48 * 3600_000)) {
        _state.phase = 'NORMAL';
        _state.biasDirection = null;
        _state.reason = `BTC rời vùng APPROACH Mốc To tier ${_state.levelTier} không tạo Reclaim → Trả về NORMAL`;
        _state.lastClosedBarTime = barOpenTime;
        _notifyTransition(prevPhase, _state);
        if (!opts.skipSave) _savePersistedState();
        return getMajorLevelStatus(nowMs);
      }
    }

    _state.lastClosedBarTime = barOpenTime;
    if (!opts.skipSave) _savePersistedState();
    return getMajorLevelStatus(nowMs);
  }

  // ── 2. Đang ở NORMAL → Kiểm tra xem BTC có vừa tiếp cận Mốc To mới không ──
  // Kiểm tra cả cực trị (low/high) và close của cây H4 vừa đóng
  const candLow = findNearestMajorLevel(l, anchor);
  const candHigh = findNearestMajorLevel(h, anchor);
  const candClose = findNearestMajorLevel(c, anchor);

  // Xác định hướng tiếp cận trước đó từ 12 nến H4 (~48h) liền trước
  const lookback = closed.slice(-Math.min(13, closed.length), -1);
  const priorHigh = Math.max(...lookback.map(x => Number(x.high || 0)));
  const priorLow  = Math.min(...lookback.map(x => Number(x.low || Infinity)));

  let detected = null;
  // Trường hợp A: Sóng giảm rơi từ trên xuống chạm Mốc To Hỗ trợ (priorHigh cao hơn mốc >= 2.5%)
  if (candLow && l <= candLow.upper * (1 + APPROACH_BAND_PCT / 100) && l >= candLow.lower * (1 - 0.05)) {
    const cameFromAbove = priorHigh >= candLow.upper * 1.025;
    const notBrokenDeep = ((candLow.lower - c) / candLow.lower) * 100 <= BROKEN_1BAR_PCT;
    if (cameFromAbove && notBrokenDeep) {
      detected = { lvl: candLow, bias: 'LONG' };
    }
  }
  // Trường hợp B: Sóng tăng đẩy từ dưới lên chạm Mốc To Kháng cự (priorLow thấp hơn mốc >= 2.5%)
  if (!detected && candHigh && h >= candHigh.lower * (1 - APPROACH_BAND_PCT / 100) && h <= candHigh.upper * (1 + 0.05)) {
    const cameFromBelow = priorLow <= candHigh.lower * 0.975;
    const notBrokenDeep = ((c - candHigh.upper) / candHigh.upper) * 100 <= BROKEN_1BAR_PCT;
    if (cameFromBelow && notBrokenDeep) {
      detected = { lvl: candHigh, bias: 'SHORT' };
    }
  }
  // Fallback theo close
  if (!detected && candClose && candClose.absDistPct <= APPROACH_BAND_PCT) {
    if (priorHigh >= candClose.upper * 1.025) detected = { lvl: candClose, bias: 'LONG' };
    else if (priorLow <= candClose.lower * 0.975) detected = { lvl: candClose, bias: 'SHORT' };
  }

  if (detected) {
    const { lvl, bias } = detected;
    const isSameRecentEnded = _state.lastEndedTier === lvl.tier && (barCloseTime - _state.lastEndedAt) < REARM_COOLDOWN_MS;
    if (!isSameRecentEnded) {
      const isLongBias = bias === 'LONG';
      const touchedOnThisBar = isLongBias
        ? (l <= lvl.upper * (1 + APPROACH_BAND_PCT / 100))
        : (h >= lvl.lower * (1 - APPROACH_BAND_PCT / 100));
      const hasRealVol = volRatio >= 1.0 && (volRatio >= RECLAIM_VOL_MIN || bodyPct >= 1.5);
      const isVReclaimOnFirstBar = touchedOnThisBar && hasRealVol && (isLongBias
        ? (c > o && c > lvl.upper)
        : (c < o && c < lvl.lower));

      _state.biasDirection = bias;
      _state.levelTier = lvl.tier;
      _state.levelLower = lvl.lower;
      _state.levelUpper = lvl.upper;
      _state.levelStep = lvl.step;
      _state.isSuperMajor = lvl.isSuperMajor;
      _state.approachAt = barCloseTime;
      _state.approachClose = c;
      _state.reclaimBaseExtreme = isLongBias ? l : h;
      _state.breakoutAt = 0;

      if (isVReclaimOnFirstBar) {
        _state.phase = 'RECLAIM_EARLY';
        _state.reclaimAt = barCloseTime;
        _state.reclaimExtreme = isLongBias ? h : l;
        _state.peakAfterReclaim = isLongBias ? h : l;
        _state.targetMinorReached = isLongBias ? (h >= lvl.upper + lvl.step) : (l <= lvl.lower - lvl.step);
        _state.reason = `BTC vừa chạm Mốc To ${lvl.isSuperMajor ? 'SIÊU LỚN (±30k)' : '(±15k)'} $${lvl.lower}–$${lvl.upper} (tier ${lvl.tier}) vừa đóng nến H4 RECLAIM ${isLongBias ? 'XANH trên' : 'ĐỎ dưới'} mốc (C=$${c.toFixed(0)}, Vol ${volRatio.toFixed(1)}x Med20)`;
      } else {
        _state.phase = 'APPROACH';
        _state.reclaimAt = 0;
        _state.reclaimExtreme = null;
        _state.peakAfterReclaim = null;
        _state.targetMinorReached = false;
        _state.reason = `BTC tiếp cận Mốc To ${lvl.isSuperMajor ? 'SIÊU LỚN (±30k)' : '(±15k)'} $${lvl.lower}–$${lvl.upper} (tier ${lvl.tier}, kỳ vọng đảo chiều ${bias}) — Chờ nến H4 xác nhận Reclaim`;
      }
      _state.lastClosedBarTime = barOpenTime;
      _notifyTransition(prevPhase, _state);
      if (!opts.skipSave) _savePersistedState();
      return getMajorLevelStatus(nowMs);
    }
  }

  _state.lastClosedBarTime = barOpenTime;
  return getMajorLevelStatus(nowMs);
}

function _checkTimeExpiry(nowMs = Date.now(), skipSave = false) {
  if (_manualBias && nowMs > _manualBias.expiresAt) {
    log.system(`[BtcMajorLevel] 🌤️ Chế độ ghi đè thủ công /bias ${_manualBias.direction} đã hết hạn → Trả về chế độ tự động.`);
    _manualBias = null;
    if (!skipSave) _savePersistedState();
  }
  if (_state.phase === 'RECLAIM_EARLY' && _state.reclaimAt > 0 && (nowMs - _state.reclaimAt) >= RECLAIM_MAX_MS) {
    const prev = _state.phase;
    _state.phase = 'NORMAL';
    _state.biasDirection = null;
    _state.lastEndedTier = _state.levelTier;
    _state.lastEndedAt = nowMs;
    _state.reason = `Hết trần thời gian ${Math.round(RECLAIM_MAX_MS / 3600_000)}h ở RECLAIM_EARLY → NORMAL`;
    _notifyTransition(prev, _state);
    if (!skipSave) _savePersistedState();
  } else if (_state.phase === 'BREAKOUT_CONFIRMED' && _state.breakoutAt > 0 && (nowMs - _state.breakoutAt) >= BREAKOUT_MAX_MS) {
    const prev = _state.phase;
    _state.phase = 'NORMAL';
    _state.biasDirection = null;
    _state.lastEndedTier = _state.levelTier;
    _state.lastEndedAt = nowMs;
    _state.reason = `Hết trần thời gian ${Math.round(BREAKOUT_MAX_MS / 3600_000)}h ở BREAKOUT_CONFIRMED → NORMAL`;
    _notifyTransition(prev, _state);
    if (!skipSave) _savePersistedState();
  }
}

/**
 * Thiết lập ghi đè thủ công qua Telegram `/bias long 24h`, `/bias short 24h`, `/bias auto`.
 */
function setManualBias(direction, hours = 24, nowMs = Date.now(), opts = {}) {
  const dir = String(direction || '').toUpperCase().trim();
  if (dir === 'AUTO' || dir === 'OFF' || dir === 'NORMAL' || dir === 'NONE' || dir === 'CLEAR') {
    _manualBias = null;
    if (!opts.skipSave) _savePersistedState();
    log.system(`[BtcMajorLevel] 🔄 Đã tắt ghi đè thủ công /bias → Chạy tự động theo Mốc To BTC.`);
    return { ok: true, mode: 'AUTO', status: getMajorLevelStatus(nowMs) };
  }
  if (dir !== 'LONG' && dir !== 'SHORT') {
    return { ok: false, error: 'Hướng không hợp lệ — hãy dùng: long, short, hoặc auto' };
  }
  const h = Math.max(1, Math.min(72, parseFloat(hours) || 24));
  _manualBias = {
    direction: dir,
    setAt: nowMs,
    expiresAt: nowMs + h * 3600_000,
    hours: h,
    reason: `Ghi đè thủ công /bias ${dir} (${h}h)`,
  };
  if (!opts.skipSave) _savePersistedState();
  log.system(`[BtcMajorLevel] 🧭 Kích hoạt ghi đè thủ công: Ưu tiên ${dir} trong ${h}h (hết hạn ${new Date(_manualBias.expiresAt).toLocaleString('vi-VN')})`);
  return { ok: true, mode: 'MANUAL', manualBias: { ..._manualBias }, status: getMajorLevelStatus(nowMs) };
}

/**
 * Chính sách hợp nhất cho từng cặp (symbol, direction) tại các điểm:
 * - Hard Filter (exemptBtcHeadwindVeto, blockToShadow)
 * - Confluence Scorer (scoreBonus, minScoreDelta)
 * - AI Reviewer / Risk Gatekeeper (btcWaveOverride, winProbDeltaPct)
 * - Margin Sizing (marginMult)
 */
function getMajorLevelTradePolicy(symbol, direction, nowMs = Date.now()) {
  const neutral = {
    active: false,
    phase: 'NORMAL',
    biasDirection: null,
    sideRole: 'NEUTRAL',
    exemptBtcHeadwindVeto: false,
    blockToShadow: false,
    scoreBonus: 0,
    minScoreDelta: 0,
    winProbDeltaPct: 0,
    marginMult: 1.0,
    btcWaveOverride: null,
    reason: '',
  };

  if (!isEnabled()) return neutral;
  _checkTimeExpiry(nowMs, true);

  const cleanSym = String(symbol || '').toUpperCase().replace(/USDT$/i, '');
  if (EXEMPT_COMMODITIES.has(cleanSym)) return neutral;

  const rawDir = String(direction || '').toUpperCase();
  const dir = (rawDir === 'BUY' || rawDir === 'LONG') ? 'LONG' : ((rawDir === 'SELL' || rawDir === 'SHORT') ? 'SHORT' : '');
  if (!dir) return neutral;

  const isMajorCoin = MAJOR_COINS.has(cleanSym);

  // Ưu tiên 1: Ghi đè thủ công `/bias` (hành xử như BREAKOUT_CONFIRMED)
  if (_manualBias && nowMs <= _manualBias.expiresAt) {
    const favored = dir === _manualBias.direction;
    const remH = Math.max(0.1, (_manualBias.expiresAt - nowMs) / 3600_000).toFixed(1);
    if (favored) {
      return {
        active: true,
        phase: 'MANUAL_BIAS',
        biasDirection: _manualBias.direction,
        sideRole: 'FAVORED',
        exemptBtcHeadwindVeto: true,
        blockToShadow: false,
        scoreBonus: 1.0,
        minScoreDelta: 0,
        winProbDeltaPct: 0,
        marginMult: 1.0,
        btcWaveOverride: 'BTC_ALIGNED',
        reason: `Manual /bias ${_manualBias.direction} (còn ${remH}h): Ưu tiên ${dir} (+1.0đ, miễn BTC Headwind)`,
      };
    }
    return {
      active: true,
      phase: 'MANUAL_BIAS',
      biasDirection: _manualBias.direction,
      sideRole: 'OPPOSED',
      exemptBtcHeadwindVeto: false,
      blockToShadow: !isMajorCoin,
      scoreBonus: 0,
      minScoreDelta: 1.5,
      winProbDeltaPct: 6,
      marginMult: 0.5,
      btcWaveOverride: 'BTC_COUNTER',
      reason: `Manual /bias ${_manualBias.direction} (còn ${remH}h): ${isMajorCoin ? 'Siết chặt' : 'Tạm khóa sang Shadow'} ${dir} ngược sóng hồi`,
    };
  }

  // Pha NORMAL hoặc APPROACH: KHÔNG thay đổi bộ lọc vào lệnh (tránh bắt dao rơi sớm & giữ nguyên sóng cũ ở GĐ 1!)
  if (_state.phase === 'NORMAL' || _state.phase === 'APPROACH' || !_state.biasDirection) {
    return { ...neutral, phase: _state.phase, biasDirection: _state.biasDirection, reason: _state.reason };
  }

  const favored = dir === _state.biasDirection;
  const lvlTag = `Mốc To BTC $${_state.levelLower}–$${_state.levelUpper} (tier ${_state.levelTier})`;

  if (_state.phase === 'RECLAIM_EARLY') {
    if (favored) {
      return {
        active: true,
        phase: 'RECLAIM_EARLY',
        biasDirection: _state.biasDirection,
        sideRole: 'FAVORED',
        exemptBtcHeadwindVeto: true,
        blockToShadow: false,
        scoreBonus: 0,
        minScoreDelta: 0,
        winProbDeltaPct: 0,
        marginMult: 0.75,
        btcWaveOverride: 'BTC_NEUTRAL',
        reason: `[BTC Major RECLAIM_EARLY @ ${lvlTag}] Gỡ Veto EMA200D cho ${dir}, Margin x0.75 (chờ retest)`,
      };
    }
    return {
      active: true,
      phase: 'RECLAIM_EARLY',
      biasDirection: _state.biasDirection,
      sideRole: 'OPPOSED',
      exemptBtcHeadwindVeto: false,
      blockToShadow: false,
      scoreBonus: 0,
      minScoreDelta: 1.5,
      winProbDeltaPct: 6,
      marginMult: 0.5,
      btcWaveOverride: 'BTC_COUNTER',
      reason: `[BTC Major RECLAIM_EARLY @ ${lvlTag}] Siết chặt ${dir} (+1.5đ Score, +6% AI, Margin x0.50)`,
    };
  }

  if (_state.phase === 'BREAKOUT_CONFIRMED') {
    if (favored) {
      return {
        active: true,
        phase: 'BREAKOUT_CONFIRMED',
        biasDirection: _state.biasDirection,
        sideRole: 'FAVORED',
        exemptBtcHeadwindVeto: true,
        blockToShadow: false,
        scoreBonus: 1.0,
        minScoreDelta: 0,
        winProbDeltaPct: 0,
        marginMult: 1.0,
        btcWaveOverride: 'BTC_ALIGNED',
        reason: `[BTC Major BREAKOUT_CONFIRMED @ ${lvlTag}] Ưu tiên ${dir} (+1.0đ, miễn EMA200D, Full Margin)`,
      };
    }
    return {
      active: true,
      phase: 'BREAKOUT_CONFIRMED',
      biasDirection: _state.biasDirection,
      sideRole: 'OPPOSED',
      exemptBtcHeadwindVeto: false,
      blockToShadow: !isMajorCoin,
      scoreBonus: 0,
      minScoreDelta: 1.5,
      winProbDeltaPct: 6,
      marginMult: 0.5,
      btcWaveOverride: 'BTC_COUNTER',
      reason: `[BTC Major BREAKOUT_CONFIRMED @ ${lvlTag}] ${isMajorCoin ? 'Siết chặt' : 'Khóa sang Shadow'} ${dir} ngược sóng hồi từ Mốc To`,
    };
  }

  return neutral;
}

function getMajorLevelStatus(nowMs = Date.now()) {
  _checkTimeExpiry(nowMs, true);
  const anchor = loadBtcYearlyAnchor();
  return {
    enabled: isEnabled(),
    anchor: anchor ? {
      lowerPrice: anchor.lowerPrice,
      upperPrice: anchor.upperPrice,
      step: anchor.step,
      majorStep: anchor.step * MAJOR_TIER_MOD,
      superMajorStep: anchor.step * 10,
      source: anchor.source,
    } : null,
    state: { ..._state },
    manualBias: _manualBias && nowMs <= _manualBias.expiresAt
      ? { ..._manualBias, remainingHours: parseFloat((( _manualBias.expiresAt - nowMs) / 3600_000).toFixed(1)) }
      : null,
  };
}

module.exports = {
  isEnabled,
  loadBtcYearlyAnchor,
  syncAnchorYear,
  findNearestMajorLevel,
  updateFromBtcH4Candles,
  getMajorLevelTradePolicy,
  getMajorLevelStatus,
  setManualBias,
  setTransitionHook,
  setBtcYearlyAnchorForTest,
  resetMajorLevelState,
  MAJOR_TIER_MOD,
  APPROACH_BAND_PCT,
  BREAKOUT_DIST_PCT,
};
