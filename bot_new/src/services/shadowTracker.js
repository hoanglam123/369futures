'use strict';

/**
 * Shadow PnL Tracker — Phase 5 Theo dõi ảo các lệnh bị từ chối (Đồng bộ 100% live Exit Engine)
 *
 * Mọi setup đạt điểm Confluence cao nhưng bị Gatekeeper VETO hoặc bị Hard Filter loại bỏ
 * đều được ghi nhận vào danh sách Shadow Position và theo dõi đường đi giá ảo sát thực tế sàn:
 * - Chờ khớp Limit (PENDING_LIMIT -> ACTIVE khi giá/râu chạm Entry; hủy nếu BOUNCE_CANCEL hoặc >90p LIMIT_TIMEOUT)
 * - Giai đoạn 1: Tự động dời BE @ 50% TP (BE_TRIGGER_TP_PCT) về Entry ± 0.14% đệm phí khứ hồi thực
 * - Giai đoạn 2: Dual H1/M15 Williams Fractal Trailing SL (50%–70% TP bám H1, >=70% TP siết M15, đệm 0.15%)
 * - Tính PnL USD & ROI theo margin và leverage thực tế của lệnh (bỏ hardcode $3.00)
 * - Lưu đủ telemetry (outcome, tierSlPrice, tierTpPrice, marketMetrics, microstructure) tương thích train_ai_model.py
 * - Đấu nối kết quả vào Directional Circuit Breaker để tự động mở khóa sớm khi thị trường ổn định.
 */

const fs   = require('fs');
const path = require('path');
const { log } = require('./logger');

let _directionalCB = null;
function getDirectionalCB() {
  if (!_directionalCB) {
    try { _directionalCB = require('./directionalCircuitBreaker'); } catch (_) {}
  }
  return _directionalCB;
}

let _candleCache = null;
function getCandleCache() {
  if (!_candleCache) {
    try { _candleCache = require('./candleCache'); } catch (_) {}
  }
  return _candleCache;
}

const DATA_DIR              = path.join(__dirname, '..', '..', 'data');
const SHADOW_POSITIONS_FILE = path.join(DATA_DIR, 'shadow_positions.json');
const SHADOW_HISTORY_FILE   = path.join(DATA_DIR, 'shadow_trades_history.jsonl');

let _activeShadowPositions = {};
const _recentResolved = new Map(); // key: `${sym}_${side}` -> timestamp (chống spam duplicate)
const SHADOW_COOLDOWN_MS = 20 * 60 * 1000;
const MAX_HOLDING_HOURS  = 48;
const LIMIT_TIMEOUT_MINS = 90;

function isTestSymbol(sym) {
  return /(_TEST|^TEST|^TWIN_)/i.test(String(sym || ''));
}

function loadActiveShadows() {
  try {
    if (fs.existsSync(SHADOW_POSITIONS_FILE)) {
      const raw = fs.readFileSync(SHADOW_POSITIONS_FILE, 'utf8');
      _activeShadowPositions = JSON.parse(raw || '{}');
      const count = Object.keys(_activeShadowPositions).length;
      if (count > 0) {
        log.system(`[ShadowTracker] Đã khôi phục ${count} vị thế Shadow PnL đang theo dõi từ ${SHADOW_POSITIONS_FILE}`);
      }
    }
  } catch (e) {
    log.warn(`[ShadowTracker] Lỗi nạp ${SHADOW_POSITIONS_FILE}: ${e.message}`);
    _activeShadowPositions = {};
  }
}

function saveActiveShadows() {
  try {
    const dir = path.dirname(SHADOW_POSITIONS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SHADOW_POSITIONS_FILE, JSON.stringify(_activeShadowPositions, null, 2), 'utf8');
  } catch (e) {
    log.warn(`[ShadowTracker] Lỗi lưu ${SHADOW_POSITIONS_FILE}: ${e.message}`);
  }
}

function appendShadowHistory(record) {
  // Không ghi mẫu test nhân tạo vào file lịch sử thật
  if (isTestSymbol(record?.symbol)) return;
  try {
    const dir = path.dirname(SHADOW_HISTORY_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(SHADOW_HISTORY_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch (e) {
    log.warn(`[ShadowTracker] Lỗi ghi history: ${e.message}`);
  }
}

loadActiveShadows();

/**
 * Áp dụng Williams Fractal Trailing SL (thuần toán học — dùng chung cho live & unit test)
 */
function applyFractalTrailingSl(pos, candles, tfLabel = 'H1', tfMs = 3600_000, opts = {}) {
  const useFast3Bar = Boolean(opts.useFast3Bar);
  const minBars = useFast3Bar ? 4 : 6;
  if (!pos || !pos.isBeTriggered || !Array.isArray(candles) || candles.length < minBars) return false;
  const cache = getCandleCache();
  const fn = useFast3Bar ? cache?.getRecentFastFractalSwing : cache?.getRecentFractalSwing;
  if (typeof fn !== 'function') return false;

  const isLong = pos.direction === 'LONG' || pos.direction === 'BUY';
  const entryTs = pos.fillTimestamp || pos.openedAtMs || 0;
  const filtered = entryTs > 1e12
    ? candles.filter(c => (c.openTime || c.t || 0) >= (entryTs - 2 * tfMs))
    : candles;
  if (filtered.length < minBars) return false;

  const swing = fn(filtered, isLong);
  if (!swing || typeof swing.price !== 'number' || swing.price <= 0) return false;

  const candidateSl = isLong ? swing.price * 0.9985 : swing.price * 1.0015;
  const beFloor = isLong ? (pos.entryPrice * 1.0014) : (pos.entryPrice * 0.9986);
  const aboveBeFloor = isLong ? (candidateSl >= beFloor) : (candidateSl <= beFloor);
  const isBetter = isLong ? (candidateSl > pos.slPrice) : (candidateSl < pos.slPrice);
  const curPx = typeof opts.currentPrice === 'number' && opts.currentPrice > 0 ? opts.currentPrice : null;
  const minGap = typeof opts.minMarkGapPct === 'number' ? opts.minMarkGapPct : 0;
  const safeFromMark = !curPx || minGap <= 0
    ? true
    : (isLong ? (curPx > candidateSl * (1 + minGap)) : (curPx < candidateSl * (1 - minGap)));

  if (aboveBeFloor && isBetter && safeFromMark) {
    pos.slPrice = candidateSl;
    pos.tierSlPrice = candidateSl;
    log.system(`[ShadowTracker] [Shadow PnL] 🌊 [Fractal ${tfLabel} Trailing SL] ${pos.symbol} (${pos.direction}) dời SL ảo về $${candidateSl.toFixed(4)}!`);
    return true;
  }
  return false;
}

/**
 * Đăng ký một tín hiệu bị VETO vào danh sách Shadow Position
 */
function registerShadowTrade(sig, vetoReason = 'AI_VETO') {
  if (!sig || !sig.symbol) return null;

  const sym = (sig.symbol || '').replace('USDT', '').toUpperCase();
  const side = (sig.direction || sig.signal || 'LONG').toUpperCase();
  const isLong = side === 'LONG' || side === 'BUY';
  const entry = parseFloat(sig.entryPrice || sig.targetLevel || sig.price || 0);
  if (!entry || entry <= 0) return null;

  // Chống đăng ký trùng trong 20 phút sau khi vừa chốt
  const key = `${sym}_${side}`;
  const now = Date.now();
  if (_recentResolved.has(key) && (now - _recentResolved.get(key)) < SHADOW_COOLDOWN_MS) {
    return null;
  }

  // Đã có trong danh sách active / pending_limit
  for (const pos of Object.values(_activeShadowPositions)) {
    if (pos.symbol === sym && pos.direction === side && (pos.status === 'ACTIVE' || pos.status === 'PENDING_LIMIT')) {
      return null;
    }
  }

  const sl = parseFloat(sig.slPrice || sig.tierSlPrice || (isLong ? entry * 0.98 : entry * 1.02));
  const tp = parseFloat(sig.tpPrice || sig.tierTpPrice || (isLong ? entry * 1.03 : entry * 0.97));
  const slPct = (typeof sig.slPct === 'number' && sig.slPct > 0)
    ? sig.slPct
    : Math.abs((sl - entry) / entry) * 100;
  const tpPct = (typeof sig.tpPct === 'number' && sig.tpPct > 0)
    ? sig.tpPct
    : Math.abs((tp - entry) / entry) * 100;

  const leverage = Number(sig.leverage) > 0 ? Number(sig.leverage) : 3;
  const margin = Number(sig.margin) > 0 ? Number(sig.margin) : 10.0;
  const targetLossUsd = parseFloat((margin * (slPct / 100) * leverage).toFixed(2));
  const winProbPct = typeof sig.winProbability === 'number'
    ? (sig.winProbability <= 1 ? sig.winProbability * 100 : sig.winProbability)
    : null;

  // Đồng bộ mốc BE khóa trần theo R-multiple: min(50% TP, 0.75R)
  const beTriggerRatio = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
  const beMaxR = Math.max(0.5, Math.min(1.5, parseFloat(process.env.BE_TRIGGER_MAX_R || '0.75')));
  const initSlDist = Math.abs(entry - sl);
  const initTpDist = Math.abs(tp - entry);
  const initBeDist = initSlDist > 0 ? Math.min(initTpDist * beTriggerRatio, initSlDist * beMaxR) : (initTpDist * beTriggerRatio);
  const beTriggerPrice = (typeof sig.beTriggerPrice === 'number' && sig.beTriggerPrice > 0)
    ? sig.beTriggerPrice
    : (isLong ? (entry + initBeDist) : (entry - initBeDist));

  // Kiểm tra trạng thái khớp Limit: nếu không truyền markPrice (VD unit test), mặc định khớp ngay tại entry
  const currentMark = parseFloat(sig.markPrice ?? sig.currentPrice ?? entry);
  const isImmediatelyFilled = isLong ? (currentMark <= entry) : (currentMark >= entry);

  const id = `shadow_${sym}_${side}_${now}`;
  const shadowPos = {
    id,
    shadowId: id,
    symbol: sym,
    direction: side,
    signal: side,
    entryPrice: entry,
    slPrice: sl,
    tierSlPrice: sl,
    originalSlPrice: sl,
    tpPrice: tp,
    tierTpPrice: tp,
    beTriggerPrice,
    isBeTriggered: false,
    isFilled: isImmediatelyFilled,
    fillTimestamp: isImmediatelyFilled ? now : null,
    slPct: parseFloat(slPct.toFixed(3)),
    tpPct: parseFloat(tpPct.toFixed(3)),
    gridWidthPct: parseFloat(sig.gridWidthPct || 3.5),
    marketCapRank: parseInt(sig.marketCapRank || 999, 10),
    leverage,
    margin,
    winProbability: winProbPct != null ? parseFloat(winProbPct.toFixed(1)) : null,
    targetLossUsd,
    vetoReason: typeof vetoReason === 'string' ? vetoReason : JSON.stringify(vetoReason),
    excludeFromRetrain: Boolean(
      sig.excludeFromRetrain ||
      /^RR_BLOCKED_BY_MAJOR_SR/i.test(String(vetoReason || '')) ||
      /^CONFLUENCE_NEAR_MISS/i.test(String(vetoReason || ''))
    ),
    confluenceScore: sig.total || sig.score || 0,
    score: sig.total || sig.score || 0,
    scoreReasons: Array.isArray(sig.scoreReasons) ? sig.scoreReasons : (Array.isArray(sig.reasons) ? sig.reasons : []),
    marketMetrics: sig.marketMetrics || null,
    microstructure: sig.microstructure || null,
    features: sig.features || null,
    keyFactors: Array.isArray(sig.keyFactors) ? sig.keyFactors : [],
    maxFavorablePrice: entry,
    maxAdversePrice: entry,
    status: isImmediatelyFilled ? 'ACTIVE' : 'PENDING_LIMIT',
    openedAt: new Date(now).toISOString(),
    openedAtMs: now,
    entryTimestamp: now
  };

  _activeShadowPositions[id] = shadowPos;
  saveActiveShadows();

  const probLabel = winProbPct != null ? ` | WinProb: ${winProbPct.toFixed(1)}%` : '';
  const fillLabel = isImmediatelyFilled ? 'Khớp ngay' : 'Chờ Limit';
  log.system(`[ShadowTracker] [Shadow PnL] 👁️ Bắt đầu theo dõi VỊ THẾ BÓNG TỐI: ${sym} (${side}) @ $${entry} [${fillLabel}] | Đòn bẩy: ${leverage}x | Margin: $${margin.toFixed(2)} | SL: $${sl} | TP: $${tp} | BE: $${beTriggerPrice.toFixed(4)}${probLabel} (Veto: ${shadowPos.vetoReason})`);
  return shadowPos;
}

/**
 * Cập nhật giá thị trường và đánh giá kết quả các lệnh Shadow
 * @param {Object} prices { BTC: 95000, SOL: { price: 190, high: 191, low: 189 }, ... }
 */
function updateShadowPrices(prices) {
  if (!prices || typeof prices !== 'object') return [];

  const resolved = [];
  let stateMutated = false;
  const now = Date.now();
  const beTriggerRatioLive = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));

  for (const [id, pos] of Object.entries(_activeShadowPositions)) {
    if (pos.status !== 'ACTIVE' && pos.status !== 'PENDING_LIMIT') continue;

    // Tương thích ngược với các shadow cũ lưu từ trước bản nâng cấp (chưa có isFilled)
    if (typeof pos.isFilled !== 'boolean') {
      pos.isFilled = pos.status === 'ACTIVE';
      pos.fillTimestamp = pos.isFilled ? (pos.openedAtMs || now) : null;
    }

    const rawPriceData = prices[pos.symbol] ?? prices[`${pos.symbol}USDT`];
    if (rawPriceData == null) {
      if ((now - (pos.openedAtMs || now)) > MAX_HOLDING_HOURS * 3600 * 1000) {
        pos.status = 'EXPIRED';
        pos.outcome = 'EXPIRED';
        pos.closedAt = new Date(now).toISOString();
        pos.exitTimestamp = now;
        appendShadowHistory(pos);
        delete _activeShadowPositions[id];
        resolved.push(pos);
        stateMutated = true;
      }
      continue;
    }

    let price = 0;
    let candleHigh = 0;
    let candleLow = 0;
    if (typeof rawPriceData === 'object' && rawPriceData !== null) {
      price = parseFloat(rawPriceData.price || rawPriceData.close || rawPriceData.markPrice || 0);
      candleHigh = parseFloat(rawPriceData.high || rawPriceData.h || price);
      candleLow = parseFloat(rawPriceData.low || rawPriceData.l || price);
    } else {
      price = parseFloat(rawPriceData);
      candleHigh = price;
      candleLow = price;
    }
    if (!price || price <= 0) continue;

    const isLong = pos.direction === 'LONG' || pos.direction === 'BUY';
    const entry = pos.entryPrice;
    const lev = Number(pos.leverage) > 0 ? Number(pos.leverage) : 3;
    const margin = Number(pos.margin) > 0 ? Number(pos.margin) : 10.0;

    // ─── 1. NẾU ĐANG CHỜ KHỚP LIMIT (PENDING_LIMIT) ────────────────────────
    if (!pos.isFilled) {
      const canFill = isLong ? (candleLow <= entry) : (candleHigh >= entry);
      if (canFill) {
        pos.isFilled = true;
        pos.fillTimestamp = now;
        pos.status = 'ACTIVE';
        pos.maxFavorablePrice = entry;
        pos.maxAdversePrice = entry;
        stateMutated = true;
        log.system(`[ShadowTracker] [Shadow PnL] 🎯 [Limit Filled] ${pos.symbol} (${pos.direction}) đã khớp Limit bóng tối @ $${entry}!`);
      } else {
        const bounceCancelPct = Math.max((pos.gridWidthPct || 3.0) * 0.20, 1.5);
        const isBouncedAway = isLong
          ? (candleHigh >= entry * (1 + bounceCancelPct / 100))
          : (candleLow <= entry * (1 - bounceCancelPct / 100));
        const pendingMins = (now - (pos.openedAtMs || now)) / 60_000;

        let cancelOutcome = null;
        if (isBouncedAway) cancelOutcome = 'BOUNCE_CANCEL';
        else if (pendingMins >= LIMIT_TIMEOUT_MINS) cancelOutcome = 'LIMIT_TIMEOUT';

        if (cancelOutcome) {
          pos.status = cancelOutcome;
          pos.outcome = cancelOutcome;
          pos.closedAt = new Date(now).toISOString();
          pos.exitTimestamp = now;
          pos.exitPrice = price;
          pos.pnlPct = 0;
          pos.roi = 0;
          pos.pnlUsd = 0;
          pos.holdingDurationMinutes = parseFloat(pendingMins.toFixed(1));
          pos.isSavedSL = false;
          pos.isSavedBE = false;
          pos.isMissedTP = false;
          pos.isTradeWin = false;
          appendShadowHistory(pos);
          delete _activeShadowPositions[id];
          _recentResolved.set(`${pos.symbol}_${pos.direction}`, now);
          resolved.push(pos);
          stateMutated = true;
          log.system(`[ShadowTracker] [Shadow PnL] ↩️ [${cancelOutcome}] ${pos.symbol} (${pos.direction}) hủy chờ Limit (không khớp Entry $${entry}).`);
        }
        continue;
      }
    }

    // ─── 2. VỊ THẾ ĐÃ KHỚP (ACTIVE): BE 50% TP + FRACTAL TRAILING SL ───────
    if (isLong) {
      if (!pos.maxFavorablePrice || candleHigh > pos.maxFavorablePrice) pos.maxFavorablePrice = candleHigh;
      if (!pos.maxAdversePrice || candleLow < pos.maxAdversePrice) pos.maxAdversePrice = candleLow;
    } else {
      if (!pos.maxFavorablePrice || candleLow < pos.maxFavorablePrice) pos.maxFavorablePrice = candleLow;
      if (!pos.maxAdversePrice || candleHigh > pos.maxAdversePrice) pos.maxAdversePrice = candleHigh;
    }

    const wasBeTriggeredBefore = pos.isBeTriggered === true;
    const prevSlPrice = pos.slPrice;

    const totalTpDist = Math.abs(pos.tpPrice - entry);
    const origSlRef = (typeof pos.originalSlPrice === 'number' && pos.originalSlPrice > 0)
      ? Math.abs(entry - pos.originalSlPrice)
      : (typeof pos.slPct === 'number' && pos.slPct > 0 ? entry * (pos.slPct / 100) : 0);
    const beMaxRLive = Math.max(0.5, Math.min(1.5, parseFloat(process.env.BE_TRIGGER_MAX_R || '0.75')));
    const effLiveBeDist = totalTpDist > 0
      ? (origSlRef > 0 ? Math.min(totalTpDist * beTriggerRatioLive, origSlRef * beMaxRLive) : (totalTpDist * beTriggerRatioLive))
      : 0;
    const liveBeTriggerPrice = effLiveBeDist > 0
      ? (isLong ? entry + effLiveBeDist : entry - effLiveBeDist)
      : pos.beTriggerPrice;

    // Giai đoạn 1: Dời BE @ min(50% TP, 0.75R) kèm đệm phí 0.14%
    if (!pos.isBeTriggered && typeof liveBeTriggerPrice === 'number' && liveBeTriggerPrice > 0) {
      const hitBeTrigger = isLong ? (candleHigh >= liveBeTriggerPrice) : (candleLow <= liveBeTriggerPrice);
      if (hitBeTrigger) {
        pos.isBeTriggered = true;
        pos.beTriggerPrice = liveBeTriggerPrice;
        const beFeeSl = isLong ? (entry * 1.0014) : (entry * 0.9986);
        const isBetter = isLong ? (beFeeSl > pos.slPrice) : (beFeeSl < pos.slPrice);
        if (isBetter) {
          pos.slPrice = beFeeSl;
          pos.tierSlPrice = beFeeSl;
          stateMutated = true;
          const beLabelPct = totalTpDist > 0 ? Math.round((effLiveBeDist / totalTpDist) * 100) : Math.round(beTriggerRatioLive * 100);
          log.system(`[ShadowTracker] [Shadow PnL] ⚖️ [Breakeven ${beLabelPct}% TP] ${pos.symbol} (${pos.direction}) chạm mốc BE ($${liveBeTriggerPrice.toFixed(4)}) -> Khóa SL hòa vốn + phí 0.14% @ $${beFeeSl.toFixed(4)}!`);
        }
      }
    }

    // Giai đoạn 2: Multi-Tier Williams Fractal Trailing SL đồng bộ 100% live Exit Engine
    // (BE -> 60% H1 5-nến, >=60% TP hoặc >=1.0R bật M15 5-nến, >=75% M15 5-nến + M15 3-nến + M5 5-nến [gap>=0.5%], >=85% Sàn mềm +35% TP)
    if (pos.isBeTriggered && totalTpDist > 0 && !isTestSymbol(pos.symbol) &&
        (!pos._lastFractalCheck || (now - pos._lastFractalCheck >= 60_000))) {
      pos._lastFractalCheck = now;
      const curGainDist = isLong ? (price - entry) : (entry - price);
      const progressPct = (curGainDist / totalTpDist) * 100;
      const shadowGainR = origSlRef > 0 ? (curGainDist / origSlRef) : 0;
      const m15TrigR = Math.max(0.8, Math.min(2.0, parseFloat(process.env.FRACTAL_M15_TRIGGER_R || '1.0')));

      // Sàn khóa lãi mềm +35% TP khi áp sát đích >= 85% TP
      if (progressPct >= 85) {
        const softFloor = isLong ? (entry + totalTpDist * 0.35) : (entry - totalTpDist * 0.35);
        const softBetter = isLong ? (softFloor > pos.slPrice) : (softFloor < pos.slPrice);
        const softSafe = isLong ? (price > softFloor * 1.005) : (price < softFloor * 0.995);
        if (softBetter && softSafe) {
          pos.slPrice = softFloor;
          pos.tierSlPrice = softFloor;
          stateMutated = true;
          log.system(`[ShadowTracker] [Shadow PnL] 🔒 [Soft Profit Lock 35% TP] ${pos.symbol} (${pos.direction}) dời SL ảo về $${softFloor.toFixed(4)}!`);
        }
      }

      const cache = getCandleCache();
      if (cache) {
        if (progressPct >= 75) {
          const pM15 = typeof cache.fetchM15Recent === 'function' ? cache.fetchM15Recent(pos.symbol, 30) : Promise.resolve([]);
          const pM5  = typeof cache.fetchM5Recent  === 'function' ? cache.fetchM5Recent(pos.symbol, 30)  : Promise.resolve([]);
          Promise.all([pM15, pM5]).then(([m15c, m5c]) => {
            let moved = false;
            if (applyFractalTrailingSl(pos, m15c, 'M15', 15 * 60_000)) moved = true;
            if (applyFractalTrailingSl(pos, m15c, 'M15 (3-nến)', 15 * 60_000, { useFast3Bar: true, currentPrice: price, minMarkGapPct: 0.005 })) moved = true;
            if (applyFractalTrailingSl(pos, m5c,  'M5', 5 * 60_000, { currentPrice: price, minMarkGapPct: 0.005 })) moved = true;
            if (moved) saveActiveShadows();
          }).catch(() => {});
        } else if (progressPct >= 60 || (origSlRef > 0 && shadowGainR >= m15TrigR)) {
          const pM15 = typeof cache.fetchM15Recent === 'function' ? cache.fetchM15Recent(pos.symbol, 30) : Promise.resolve([]);
          pM15.then((m15c) => {
            if (applyFractalTrailingSl(pos, m15c, 'M15', 15 * 60_000)) saveActiveShadows();
          }).catch(() => {});
        } else {
          const pH1 = typeof cache.fetchH1Recent === 'function'
            ? cache.fetchH1Recent(pos.symbol, 30)
            : (typeof cache.fetchH1Historical === 'function' ? cache.fetchH1Historical(pos.symbol) : Promise.resolve([]));
          pH1.then((h1c) => {
            if (applyFractalTrailingSl(pos, h1c, 'H1', 3600_000)) saveActiveShadows();
          }).catch(() => {});
        }
      }
    }

    // ─── 3. KIỂM TRA CHỐT LỆNH (TP -> SAVED_BE -> SAVED_SL -> TIMEOUT 48H) ─
    let outcome = null;
    let exitPrice = price;

    if (isLong) {
      if (candleHigh >= pos.tpPrice) {
        outcome = 'MISSED_TP';
        exitPrice = pos.tpPrice;
      } else if (wasBeTriggeredBefore) {
        if (candleLow <= pos.slPrice) {
          outcome = 'SAVED_BE';
          exitPrice = pos.slPrice;
        }
      } else if (candleLow <= prevSlPrice) {
        outcome = 'SAVED_SL';
        exitPrice = prevSlPrice;
      }
    } else {
      if (candleLow <= pos.tpPrice) {
        outcome = 'MISSED_TP';
        exitPrice = pos.tpPrice;
      } else if (wasBeTriggeredBefore) {
        if (candleHigh >= pos.slPrice) {
          outcome = 'SAVED_BE';
          exitPrice = pos.slPrice;
        }
      } else if (candleHigh >= prevSlPrice) {
        outcome = 'SAVED_SL';
        exitPrice = prevSlPrice;
      }
    }

    const activeSinceMs = pos.fillTimestamp || pos.openedAtMs || now;
    const holdingHours = (now - activeSinceMs) / (3600 * 1000);
    const livePnlPct = isLong ? ((price - entry) / entry) * 100 : ((entry - price) / entry) * 100;

    if (!outcome && holdingHours >= MAX_HOLDING_HOURS) {
      outcome = livePnlPct >= 0 ? 'TIMEOUT_PROFIT' : 'TIMEOUT_LOSS';
      exitPrice = price;
    }

    if (outcome) {
      const distPct = isLong
        ? ((exitPrice - entry) / entry) * 100
        : ((entry - exitPrice) / entry) * 100;
      const roi = distPct * lev;
      const pnlUsd = (roi / 100) * margin;
      const holdingMins = (now - activeSinceMs) / 60_000;

      pos.status = outcome;
      pos.outcome = outcome;
      pos.closedAt = new Date(now).toISOString();
      pos.exitTimestamp = now;
      pos.exitPrice = exitPrice;
      pos.pnlPct = parseFloat(distPct.toFixed(2));
      pos.roi = parseFloat(roi.toFixed(2));
      pos.pnlUsd = parseFloat(pnlUsd.toFixed(2));
      pos.holdingDurationMinutes = parseFloat(holdingMins.toFixed(1));
      pos.isSavedSL = outcome === 'SAVED_SL' || outcome === 'TIMEOUT_LOSS';
      pos.isSavedBE = outcome === 'SAVED_BE';
      pos.isMissedTP = outcome === 'MISSED_TP' || outcome === 'TIMEOUT_PROFIT';
      pos.isTradeWin = outcome === 'MISSED_TP' || outcome === 'SAVED_BE' || outcome === 'TIMEOUT_PROFIT';

      appendShadowHistory(pos);
      delete _activeShadowPositions[id];
      _recentResolved.set(`${pos.symbol}_${pos.direction}`, now);

      resolved.push(pos);
      stateMutated = true;

      const isNearMissShadow = /^CONFLUENCE_NEAR_MISS/i.test(String(pos.vetoReason || ''));
      const dirCB = isNearMissShadow ? null : getDirectionalCB();
      if (dirCB && typeof dirCB.recordDirectionalShadowOutcome === 'function') {
        dirCB.recordDirectionalShadowOutcome({
          symbol: pos.symbol,
          signal: pos.direction,
          outcome,
          pnlUsd: pos.pnlUsd,
          roi: pos.roi
        });
      }

      if (outcome === 'SAVED_SL') {
        log.system(`[ShadowTracker] [Shadow PnL] 🛡️ [AI SAVED SL] ${pos.symbol} ${pos.direction} đã dính SL ảo (${pos.pnlPct}%)! AI VETO chính xác, cứu thua $${Math.abs(pos.pnlUsd).toFixed(2)} USD!`);
      } else if (outcome === 'SAVED_BE') {
        log.system(`[ShadowTracker] [Shadow PnL] ⚖️ [AI SAVED BE] ${pos.symbol} ${pos.direction} chốt hòa vốn/trailing (+${pos.pnlPct}%, +$${pos.pnlUsd.toFixed(2)} USD)!`);
      } else if (outcome === 'MISSED_TP') {
        log.warn(`[ShadowTracker] [Shadow PnL] ⚠️ [AI MISSED TP] ${pos.symbol} ${pos.direction} đã chạm TP ảo (+${pos.pnlPct}%)! AI bỏ lỡ cơ hội lãi $${pos.pnlUsd.toFixed(2)} USD.`);
      }
    }
  }

  if (stateMutated) {
    saveActiveShadows();
  }

  return resolved;
}

function getActiveShadowPositions() {
  return { ..._activeShadowPositions };
}

/**
 * Kiểm tra xem symbol có đang có vị thế Shadow PnL active hoặc đang chờ Limit không (Đồng bộ bot-h4)
 */
function isShadowPositionActive(sym, side = null) {
  if (!sym) return false;
  const cleanSym = sym.replace('USDT', '').toUpperCase();
  for (const pos of Object.values(_activeShadowPositions)) {
    if (pos.symbol === cleanSym && (pos.status === 'ACTIVE' || pos.status === 'PENDING_LIMIT')) {
      if (!side || pos.direction === side.toUpperCase()) {
        return true;
      }
    }
  }
  return false;
}

// Incremental chunked reader cache cho SHADOW_HISTORY_FILE (chống OOM khi file history phình lớn)
let _shadowHistoryStatsCache = null;

function _emptyShadowStats() {
  return { fileSize: 0, totalSavedSl: 0, totalSavedBe: 0, totalMissedTp: 0, savedUsd: 0, missedUsd: 0 };
}

function _consumeShadowHistoryLine(state, line) {
  if (!line) return;
  try {
    const t = JSON.parse(line);
    if (isTestSymbol(t.symbol)) return;
    const st = t.outcome || t.status;
    if (st === 'SAVED_SL' || st === 'TIMEOUT_LOSS') {
      state.totalSavedSl++;
      state.savedUsd += Math.abs(t.pnlUsd || 3.0);
    } else if (st === 'SAVED_BE') {
      state.totalSavedBe++;
      if (typeof t.pnlUsd === 'number' && t.pnlUsd > 0) {
        state.missedUsd += t.pnlUsd;
      }
    } else if (st === 'MISSED_TP' || st === 'TIMEOUT_PROFIT') {
      state.totalMissedTp++;
      state.missedUsd += Math.max(0, t.pnlUsd || 0);
    }
  } catch (_) {}
}

function getShadowStats() {
  let state = _emptyShadowStats();
  try {
    if (!fs.existsSync(SHADOW_HISTORY_FILE)) {
      _shadowHistoryStatsCache = _emptyShadowStats();
      state = _shadowHistoryStatsCache;
    } else {
      const stat = fs.statSync(SHADOW_HISTORY_FILE);
      if (!_shadowHistoryStatsCache || stat.size < _shadowHistoryStatsCache.fileSize) {
        _shadowHistoryStatsCache = _emptyShadowStats();
      }
      if (stat.size > _shadowHistoryStatsCache.fileSize) {
        const CHUNK_SIZE = 64 * 1024;
        const buf = Buffer.allocUnsafe(CHUNK_SIZE);
        let fd = null;
        let offset = _shadowHistoryStatsCache.fileSize;
        let leftover = '';
        try {
          fd = fs.openSync(SHADOW_HISTORY_FILE, 'r');
          while (offset < stat.size) {
            const toRead = Math.min(CHUNK_SIZE, stat.size - offset);
            const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
            if (bytesRead <= 0) break;
            offset += bytesRead;
            const chunkStr = leftover + buf.toString('utf8', 0, bytesRead);
            const parts = chunkStr.split('\n');
            leftover = parts.pop() || '';
            for (let i = 0; i < parts.length; i++) {
              const line = parts[i].trim();
              if (line) _consumeShadowHistoryLine(_shadowHistoryStatsCache, line);
            }
          }
          if (leftover.trim()) {
            _consumeShadowHistoryLine(_shadowHistoryStatsCache, leftover.trim());
          }
          _shadowHistoryStatsCache.fileSize = offset;
        } finally {
          if (fd !== null) {
            try { fs.closeSync(fd); } catch (_) {}
          }
        }
      }
      state = _shadowHistoryStatsCache;
    }
  } catch (_) {}

  const totalEvaluated = state.totalSavedSl + state.totalMissedTp;
  const vetoAccuracyPct = totalEvaluated > 0 ? parseFloat(((state.totalSavedSl / totalEvaluated) * 100).toFixed(1)) : 100.0;
  const netSavedUsd = parseFloat((state.savedUsd - state.missedUsd).toFixed(2));

  return {
    activeCount: Object.keys(_activeShadowPositions).length,
    totalSavedSl: state.totalSavedSl,
    totalSavedBe: state.totalSavedBe,
    totalMissedTp: state.totalMissedTp,
    vetoAccuracyPct,
    savedUsd: parseFloat(state.savedUsd.toFixed(2)),
    missedUsd: parseFloat(state.missedUsd.toFixed(2)),
    netSavedUsd
  };
}

function removeShadowPosition(shadowId) {
  if (!shadowId || !_activeShadowPositions[shadowId]) return null;
  const removed = _activeShadowPositions[shadowId];
  delete _activeShadowPositions[shadowId];
  saveActiveShadows();
  log.system(`[ShadowTracker] [Shadow PnL] ⚡ Đã chuyển vị thế bóng tối ${removed.symbol} (${removed.direction}) sang lệnh thật — gỡ khỏi Shadow.`);
  return removed;
}

function removeShadowBySymbolDirection(symbol, direction) {
  const normSym = String(symbol || '').toUpperCase().replace(/USDT$/i, '');
  if (!normSym) return [];
  const normDir = direction
    ? ((String(direction).toUpperCase() === 'BUY' || String(direction).toUpperCase() === 'LONG') ? 'LONG' : 'SHORT')
    : null;
  const removed = [];
  for (const [id, p] of Object.entries(_activeShadowPositions)) {
    if (!p) continue;
    const pSym = String(p.symbol || '').toUpperCase().replace(/USDT$/i, '');
    const pDir = (p.direction === 'LONG' || p.direction === 'BUY') ? 'LONG' : 'SHORT';
    if (pSym === normSym && (!normDir || pDir === normDir)) {
      removed.push(p);
      delete _activeShadowPositions[id];
    }
  }
  if (removed.length > 0) {
    saveActiveShadows();
    log.system(`[ShadowTracker] [Shadow PnL] 🧹 Đã tự động gỡ ${removed.length} vị thế Shadow cũ của ${normSym}${normDir ? ` (${normDir})` : ''} do bot đã vào lệnh thật.`);
  }
  return removed;
}

function clearActiveShadowsForTest() {
  _activeShadowPositions = {};
  _recentResolved.clear();
  saveActiveShadows();
}

module.exports = {
  registerShadowTrade,
  updateShadowPrices,
  applyFractalTrailingSl,
  removeShadowPosition,
  removeShadowBySymbolDirection,
  getActiveShadowPositions,
  isShadowPositionActive,
  getShadowStats,
  clearActiveShadowsForTest
};
