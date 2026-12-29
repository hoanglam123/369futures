// @ts-nocheck
'use strict';

const fs = require('fs');
const path = require('path');

let _coreModule = null;
function getCoreModule() {
  if (!_coreModule) {
    try {
      _coreModule = require('./core');
    } catch (_) {}
  }
  return _coreModule;
}

const DATA_DIR = path.join(process.cwd(), 'data');
const SHADOW_POSITIONS_FILE = path.join(DATA_DIR, 'shadow_positions.json');
const SHADOW_HISTORY_FILE = path.join(DATA_DIR, 'shadow_trades_history.jsonl');
const DATASET_FILE = path.join(DATA_DIR, 'ai_trade_dataset.jsonl');

let _logger = {
  info: (...a) => console.log('[ShadowTracker]', ...a),
  warn: (...a) => console.warn('[ShadowTracker]', ...a),
  error: (...a) => console.error('[ShadowTracker]', ...a),
  system: (...a) => console.log('[ShadowTracker]', ...a),
};

function setLogger(logger) {
  _logger = logger;
}

// In-memory active shadow positions: { [shadowId]: ShadowPosition }
let activeShadowPositions = {};

// Cache theo dõi các vị thế vừa chốt để chống duplicate lặp lại trong vòng quét tiếp theo
const _recentlyResolvedShadows = new Map(); // key: `${sym}_${side}` -> timestamp
const SHADOW_RESOLVED_COOLDOWN_MS = 20 * 60 * 1000; // 20 phút cooldown sau khi chốt vị thế

/**
 * Load active shadow positions from disk
 */
function loadActiveShadowPositions() {
  try {
    if (fs.existsSync(SHADOW_POSITIONS_FILE)) {
      const data = fs.readFileSync(SHADOW_POSITIONS_FILE, 'utf8');
      const parsed = JSON.parse(data || '{}');
      // Tự động gộp/loại bỏ các bản ghi trùng cùng symbol + signal nếu tồn tại từ phiên bản cũ
      const deduped = {};
      const seenKey = new Map(); // `${sym}_${side}` -> shadowId
      let removedDups = 0;
      for (const [id, pos] of Object.entries(parsed || {})) {
        if (!pos || !pos.symbol || !pos.signal) continue;
        const key = `${String(pos.symbol).toUpperCase()}_${String(pos.signal).toUpperCase()}`;
        const prevId = seenKey.get(key);
        if (!prevId) {
          seenKey.set(key, id);
          deduped[id] = pos;
        } else {
          // Ưu tiên giữ lệnh đã khớp (ACTIVE / isFilled) thay vì PENDING_LIMIT trùng lặp
          const prevPos = deduped[prevId];
          if (!prevPos.isFilled && pos.isFilled) {
            delete deduped[prevId];
            seenKey.set(key, id);
            deduped[id] = pos;
          }
          removedDups++;
        }
      }
      activeShadowPositions = deduped;
      if (removedDups > 0) {
        saveActiveShadowPositions();
        _logger.warn(`[Shadow PnL] 🧹 Đã tự động dọn ${removedDups} vị thế Shadow trùng lặp khi nạp ${SHADOW_POSITIONS_FILE}`);
      }
      const count = Object.keys(activeShadowPositions).length;
      if (count > 0) {
        _logger.info(`Đã khôi phục ${count} vị thế Shadow PnL đang theo dõi từ ${SHADOW_POSITIONS_FILE}`);
      }
    }
  } catch (e) {
    _logger.warn(`Lỗi nạp ${SHADOW_POSITIONS_FILE}: ${e.message}`);
    activeShadowPositions = {};
  }
}

/**
 * Save active shadow positions to disk
 */
function saveActiveShadowPositions() {
  try {
    fs.writeFileSync(SHADOW_POSITIONS_FILE, JSON.stringify(activeShadowPositions, null, 2), 'utf8');
  } catch (e) {
    _logger.error(`Lỗi lưu ${SHADOW_POSITIONS_FILE}: ${e.message}`);
  }
}

/**
 * Append record to shadow history JSONL
 */
function _appendShadowHistory(record) {
  try {
    fs.appendFileSync(SHADOW_HISTORY_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch (e) {
    _logger.error(`Lỗi ghi ${SHADOW_HISTORY_FILE}: ${e.message}`);
  }
}

/**
 * Append to ai_trade_dataset.jsonl for AI retraining
 */
function _appendDatasetRecord(record) {
  try {
    fs.appendFileSync(DATASET_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch (e) {
    _logger.error(`Lỗi ghi record vào ${DATASET_FILE}: ${e.message}`);
  }
}

/**
 * Register a vetoed signal as a shadow trade
 *
 * @param {any} sig - Signal object from autoTrade / PP369
 * @param {any} [evalResult] - Evaluation result from evaluateSignalWithAI()
 * @param {any} [options]
 */
function registerShadowTrade(sig, evalResult, options = {}) {
  if (!sig || !sig.symbol || !sig.signal) return null;

  const sym = String(sig.symbol).replace(/USDT$/i, '').toUpperCase();
  const side = sig.signal.toUpperCase(); // 'LONG' | 'SHORT'
  const isLong = side === 'LONG';
  const entryPrice = parseFloat(sig.targetLevel || sig.price || sig.entryPrice || sig.markPrice || options.markPrice || options.entryPrice || 0);

  if (!entryPrice || entryPrice <= 0) {
    _logger.warn(`registerShadowTrade: ${sym} không có entryPrice hợp lệ (${entryPrice})`);
    return null;
  }

  // 🛡️ DEDUPLICATION 1: Tuyệt đối không tạo vị thế Shadow trùng lặp khi đã có vị thế cùng coin + cùng chiều đang hoạt động
  // (Tránh lỗi cũ kiểm tra `< 90 phút` với .find() luôn trúng lệnh đầu tiên >90p gây nhân bản liên tục mỗi vòng quét)
  const existing = Object.values(activeShadowPositions).find(
    p => p && p.symbol === sym && p.signal === side && (p.status === 'ACTIVE' || p.status === 'PENDING_LIMIT' || !p.status)
  );
  if (existing) {
    return existing; // Giữ nguyên vị thế đang theo dõi, không tạo trùng
  }

  // 🛡️ DEDUPLICATION 2: Tránh tạo lại vị thế bóng tối cho cùng coin/chiều vừa kết thúc trong 20 phút (chống lặp ảo)
  const cooldownKey = `${sym}_${side}`;
  const lastResolvedTime = _recentlyResolvedShadows.get(cooldownKey);
  if (lastResolvedTime && (Date.now() - lastResolvedTime) < SHADOW_RESOLVED_COOLDOWN_MS) {
    return null; // Bỏ qua trùng lặp sau khi vừa chốt vị thế
  }

  // Calculate SL / TP distances
  const gridWidthPct = parseFloat(sig.gridWidthPct || options.gridWidthPct || 4.0);
  const minSlPct = 1.3;

  // 🛡️ ĐÒN BẨY & MARGIN ĐỘNG: Phản ánh trung thực lệnh thật trên Binance (mọi coin đồng nhất)
  const leverage = parseInt(options.leverage || sig.leverage || 20, 10);
  const margin = parseFloat(options.margin || sig.margin || 25.0);

  // 🛡️ SL CHUẨN TIER: Ưu tiên tierSlPrice chuẩn từ calculateTierSLTP của Binance
  let tierSlPrice = options.tierSlPrice || options.slPrice || null;
  let slPct = options.slPct;
  if (!tierSlPrice) {
    slPct = Math.min(Math.max(gridWidthPct * 0.5, minSlPct), 3.5);
    tierSlPrice = isLong ? entryPrice * (1 - slPct / 100) : entryPrice * (1 + slPct / 100);
  } else if (!slPct) {
    slPct = Math.abs((tierSlPrice - entryPrice) / entryPrice) * 100;
  }

  // 🎯 TP CHUẨN TIER: Ưu tiên tierTpPrice chuẩn từ calculateTierSLTP của Binance
  let tierTpPrice = options.tierTpPrice || options.tpPrice || null;
  let tpPct = options.tpPct;
  if (!tierTpPrice) {
    tpPct = Math.max(gridWidthPct * 0.5, slPct * 1.5);
    tierTpPrice = isLong ? entryPrice * (1 + tpPct / 100) : entryPrice * (1 - tpPct / 100);
  } else if (!tpPct) {
    tpPct = Math.abs((tierTpPrice - entryPrice) / entryPrice) * 100;
  }

  // 🛡️ BẢO VỆ R:R >= 1.5: Đảm bảo khoảng cách TP luôn >= 1.5 * khoảng cách SL (trừ lệnh RR_BLOCKED_BY_MAJOR_SR cần giữ đúng mốc TP thực trước tường cản)
  const isRrBlockedShadow = evalResult?.vetoCategory === 'RR_BLOCKED_BY_MAJOR_SR';
  const excludeFromRetrain = Boolean(
    options.excludeFromRetrain ||
    isRrBlockedShadow ||
    evalResult?.vetoCategory === 'CONFLUENCE_NEAR_MISS'
  );
  if (!isRrBlockedShadow && slPct > 0 && tpPct < slPct * 1.48) {
    tpPct = slPct * 1.5;
    tierTpPrice = isLong ? entryPrice * (1 + tpPct / 100) : entryPrice * (1 - tpPct / 100);
  }

  // 🛡️ BREAKEVEN TRIGGER: Đồng bộ chuẩn live bot-h4 (mặc định BE @ 50% TP theo BE_TRIGGER_TP_PCT)
  const beTriggerRatio = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
  let beTriggerPrice = (typeof options.beTriggerPrice === 'number' && options.beTriggerPrice > 0)
    ? options.beTriggerPrice
    : (isLong ? (entryPrice + (tierTpPrice - entryPrice) * beTriggerRatio) : (entryPrice - (entryPrice - tierTpPrice) * beTriggerRatio));

  // 🛡️ MỨC GIÁ THỊ TRƯỜNG HIỆN TẠI VÀ TRẠNG THÁI KHỚP LỆNH LIMIT
  const currentMark = parseFloat(options.markPrice || entryPrice);
  // Nếu giá hiện tại đã chạm hoặc xuyên qua mốc entry thì tính là khớp ngay, ngược lại đặt cờ PENDING_LIMIT
  const isImmediatelyFilled = isLong ? (currentMark <= entryPrice) : (currentMark >= entryPrice);

  const shadowId = `SHADOW-${sym}-${Date.now()}`;
  const hypotheticalLossUSD = (margin * (slPct / 100) * leverage);
  const hypotheticalProfitUSD = (margin * (tpPct / 100) * leverage);

  const shadowTrade = {
    shadowId,
    symbol: sym,
    signal: side,
    entryPrice,
    tierSlPrice,
    originalSlPrice: tierSlPrice,
    tierTpPrice,
    beTriggerPrice,
    isBeTriggered: false,
    isFilled: isImmediatelyFilled,
    fillTimestamp: isImmediatelyFilled ? Date.now() : null,
    targetLossUSD: options.targetLossUSD || (margin * (slPct / 100) * leverage),
    slPct,
    tpPct,
    gridWidthPct,
    leverage,
    excludeFromRetrain,
    margin,
    hypotheticalLossUSD: Math.round(hypotheticalLossUSD * 100) / 100,
    hypotheticalProfitUSD: Math.round(hypotheticalProfitUSD * 100) / 100,
    score: sig.score ?? null,
    scoreReasons: sig.scoreReasons ?? [],
    marketCapRank: sig.marketCapRank ?? 999,
    winProbability: evalResult ? evalResult.winProbability : null,
    vetoCategory: evalResult ? (evalResult.vetoCategory || 'LOW_PROBABILITY') : 'UNKNOWN',
    vetoReason: evalResult ? evalResult.reason : 'AI_VETO',
    keyFactors: evalResult ? (evalResult.keyFactors || []) : [],
    marketMetrics: options.marketMetrics || sig.marketMetrics || null,
    signalMetrics: options.signalMetrics || sig.signalMetrics || null,
    microstructure: options.microstructure || sig.microstructure || null,
    isEconomicBlackout: options.isEconomicBlackout !== undefined ? options.isEconomicBlackout : (sig.isEconomicBlackout || false),
    entryTimestamp: Date.now(),
    maxFavorablePrice: entryPrice,
    maxAdversePrice: entryPrice,
    maxFavorableRoi: 0,
    maxAdverseRoi: 0,
    status: isImmediatelyFilled ? 'ACTIVE' : 'PENDING_LIMIT'
  };

  activeShadowPositions[shadowId] = shadowTrade;
  saveActiveShadowPositions();

  const fillStatusMsg = isImmediatelyFilled ? 'Khớp ngay' : 'Chờ Limit';
  const beTriggerStr = (typeof beTriggerPrice === 'number' && beTriggerPrice > 0) ? `$${beTriggerPrice.toFixed(4)}` : 'NONE';
  _logger.system(`[Shadow PnL] 👁️ Bắt đầu theo dõi VỊ THẾ BÓNG TỐI: ${sym} (${side}) @ $${entryPrice} [${fillStatusMsg}] | Đòn bẩy: ${leverage}x | Margin: $${margin} | SL: $${tierSlPrice.toFixed(4)} (-${slPct.toFixed(2)}%) | TP: $${tierTpPrice.toFixed(4)} (+${tpPct.toFixed(2)}%) | BE Trigger: ${beTriggerStr} | WinProb: ${shadowTrade.winProbability}% (Veto: ${shadowTrade.vetoCategory})`);

  // Record entry in ai_trade_dataset.jsonl (marked as shadow, bỏ qua coin test & mẫu excludeFromRetrain)
  const isTest = /^(TEST|TWIN_)/i.test(sym);
  if (!isTest && !shadowTrade.excludeFromRetrain) {
    _appendDatasetRecord({
      type: 'ENTRY',
      isShadow: true,
      tradeId: shadowId,
      orderId: shadowId,
      symbol: sym,
      signal: side,
      entryPrice,
      markPrice: currentMark,
      timestamp: shadowTrade.entryTimestamp,
      score: shadowTrade.score,
      scoreReasons: shadowTrade.scoreReasons,
      marketCapRank: shadowTrade.marketCapRank,
      gridWidthPct: shadowTrade.gridWidthPct,
      marketMetrics: shadowTrade.marketMetrics,
      signalMetrics: shadowTrade.signalMetrics,
      microstructure: shadowTrade.microstructure,
      isEconomicBlackout: shadowTrade.isEconomicBlackout,
      leverage: shadowTrade.leverage,
      margin: shadowTrade.margin,
      aiWinProbability: shadowTrade.winProbability,
      vetoCategory: shadowTrade.vetoCategory
    });
  }

  return shadowTrade;
}

/**
 * Update shadow positions against latest price map or candlestick wicks
 * Called periodically or on every websocket ticker/kline update
 *
 * @param {any} priceMap - Map or Object of symbol -> markPrice OR { price, high, low }
 */
function updateShadowPrices(priceMap) {
  const ids = Object.keys(activeShadowPositions);
  if (ids.length === 0) return;

  const now = Date.now();
  const MAX_HOLDING_HOURS = 48; // Auto-resolve if pending > 48h
  let stateMutated = false;

  for (const id of ids) {
    const p = activeShadowPositions[id];
    if (!p) continue;

    // Get current price, candle high, candle low for symbol
    let priceData = null;
    if (priceMap instanceof Map) {
      priceData = priceMap.get(p.symbol) || priceMap.get(`${p.symbol}USDT`);
    } else if (typeof priceMap === 'object' && priceMap !== null) {
      priceData = priceMap[p.symbol] || priceMap[`${p.symbol}USDT`];
    }

    if (!priceData) continue;

    let currentPrice = 0;
    let candleHigh = 0;
    let candleLow = 0;

    if (typeof priceData === 'object' && priceData !== null) {
      currentPrice = parseFloat(priceData.price || priceData.close || priceData.markPrice || 0);
      candleHigh = parseFloat(priceData.high || priceData.h || currentPrice);
      candleLow = parseFloat(priceData.low || priceData.l || currentPrice);
    } else {
      currentPrice = parseFloat(priceData);
      candleHigh = currentPrice;
      candleLow = currentPrice;
    }

    if (!currentPrice || currentPrice <= 0) continue;

    const isLong = p.signal === 'LONG';
    const entry = p.entryPrice;

    // ─────────────────────────────────────────────────────────────────────────────
    // 1. NẾU LỆNH CHƯA KHỚP LIMIT: Theo dõi giá/râu nến xem có khớp hay bị Bounce Cancel
    // ─────────────────────────────────────────────────────────────────────────────
    if (!p.isFilled) {
      const canFill = isLong ? (candleLow <= entry) : (candleHigh >= entry);
      if (canFill) {
        p.isFilled = true;
        p.fillTimestamp = now;
        p.status = 'ACTIVE';
        p.maxFavorablePrice = entry;
        p.maxAdversePrice = entry;
        stateMutated = true;
        _logger.system(`[Shadow PnL] 🎯 [Limit Filled] ${p.symbol} (${p.signal}) đã khớp Limit bóng tối @ $${entry} (Râu nến: ${isLong ? candleLow : candleHigh})`);
      } else {
        // Kiểm tra xem giá có nảy xa mốc trước khi khớp không (BOUNCE_CANCEL)
        const bounceCancelPct = Math.max((p.gridWidthPct || 3.0) * 0.20, 1.5);
        const isBouncedAway = isLong 
          ? (candleHigh >= entry * (1 + bounceCancelPct / 100))
          : (candleLow <= entry * (1 - bounceCancelPct / 100));
        
        const pendingMins = (now - p.entryTimestamp) / (60 * 1000);
        if (isBouncedAway) {
          _logger.system(`[Shadow PnL] ↩️ [Bounce Cancel] ${p.symbol} (${p.signal}) nảy xa mốc ${bounceCancelPct.toFixed(2)}% trước khi khớp -> Hủy lệnh chờ Limit.`);
          _resolveShadowTrade(p, 'BOUNCE_CANCEL', currentPrice, 0, now);
          continue;
        } else if (pendingMins >= 90) { // Quá 90 phút không khớp
          _logger.system(`[Shadow PnL] ⏱️ [Limit Timeout] ${p.symbol} (${p.signal}) chờ khớp Limit quá 90p -> Hủy lệnh.`);
          _resolveShadowTrade(p, 'LIMIT_TIMEOUT', currentPrice, 0, now);
          continue;
        }
        // Vẫn đang chờ râu nến khớp limit -> Bỏ qua kiểm tra TP/SL
        continue;
      }
    }

    // ─────────────────────────────────────────────────────────────────────────────
    // 2. VỊ THẾ ĐÃ KHỚP (ACTIVE): Theo dõi MFE, MAE, Breakeven, TP, SL y hệt sàn thật
    // ─────────────────────────────────────────────────────────────────────────────

    // Track MFE (Max Favorable Excursion) & MAE (Max Adverse Excursion) theo râu nến & giá
    if (isLong) {
      if (candleHigh > p.maxFavorablePrice) p.maxFavorablePrice = candleHigh;
      if (candleLow < p.maxAdversePrice) p.maxAdversePrice = candleLow;
    } else {
      if (candleLow < p.maxFavorablePrice) p.maxFavorablePrice = candleLow;
      if (candleHigh > p.maxAdversePrice) p.maxAdversePrice = candleHigh;
    }

    const currentRoi = isLong 
      ? ((currentPrice - entry) / entry) * p.leverage * 100 
      : ((entry - currentPrice) / entry) * p.leverage * 100;

    const favorableRoi = isLong
      ? ((p.maxFavorablePrice - entry) / entry) * p.leverage * 100
      : ((entry - p.maxFavorablePrice) / entry) * p.leverage * 100;
    p.maxFavorableRoi = Math.max(p.maxFavorableRoi || 0, favorableRoi);

    // Ghi nhớ cờ BE và mức SL trước khi đánh giá bước này (chống xung đột BE & SL trong cùng 1 tick/nến)
    const wasBeTriggeredBefore = p.isBeTriggered === true;
    const prevSlPrice = p.tierSlPrice;

    // 🌊 ĐỒNG BỘ 100% EXIT ENGINE LIVE BOT-H4:
    // - Giai đoạn 1 (BE @ min(50% TP, 0.75R)): Kéo SL về Entry ± 0.14% đệm phí thực
    // - Giai đoạn 2 (Multi-Tier Fractal Trailing SL): H1 -> M15 (>=60% TP hoặc >=1.0R) -> M15 3-nến & M5 (>=75% TP) -> Sàn mềm +35% TP (>=85% TP)
    const beTriggerRatioLive = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
    const beMaxRLive = Math.max(0.5, Math.min(1.5, parseFloat(process.env.BE_TRIGGER_MAX_R || '0.75')));
    const totalTpDist = Math.abs(p.tierTpPrice - entry);
    const origSlRef = (typeof p.originalSlPrice === 'number' && p.originalSlPrice > 0)
      ? Math.abs(entry - p.originalSlPrice)
      : (typeof p.slPct === 'number' && p.slPct > 0 ? entry * (p.slPct / 100) : 0);
    const effBeDistLive = totalTpDist > 0
      ? (origSlRef > 0 ? Math.min(totalTpDist * beTriggerRatioLive, origSlRef * beMaxRLive) : (totalTpDist * beTriggerRatioLive))
      : 0;
    const liveBeTriggerPrice = effBeDistLive > 0
      ? (isLong ? entry + effBeDistLive : entry - effBeDistLive)
      : p.beTriggerPrice;

    if (!p.isBeTriggered && typeof liveBeTriggerPrice === 'number' && liveBeTriggerPrice > 0) {
      const hitBeTrigger = isLong ? (candleHigh >= liveBeTriggerPrice) : (candleLow <= liveBeTriggerPrice);
      if (hitBeTrigger) {
        p.isBeTriggered = true;
        p.beTriggerPrice = liveBeTriggerPrice;
        stateMutated = true;
        // Khóa ngay mốc hòa vốn kèm đệm phí khứ hồi thực 0.14% giá (độc lập đòn bẩy)
        const beFeeSl = isLong ? (entry * 1.0014) : (entry * 0.9986);
        const isBetterThanCurrent = isLong ? (beFeeSl > p.tierSlPrice) : (beFeeSl < p.tierSlPrice);
        if (isBetterThanCurrent) {
          p.tierSlPrice = beFeeSl;
          const beLabelPct = totalTpDist > 0 ? Math.round((effBeDistLive / totalTpDist) * 100) : Math.round(beTriggerRatioLive * 100);
          _logger.system(`[Shadow PnL] ⚖️ [Breakeven ${beLabelPct}% TP] ${p.symbol} (${p.signal}) chạm mốc BE ($${liveBeTriggerPrice.toFixed(4)}) -> Khóa SL hòa vốn + phí 0.14% @ $${beFeeSl.toFixed(4)}!`);
        }
      }
    }

    // Giai đoạn 2: Multi-Tier Williams Fractal Trailing SL đồng bộ 100% live Exit Engine (throttle 60s/shadow)
    // (BE->60% H1 5-nến, >=60% TP hoặc >=1.0R bật M15 5-nến, >=75% M15 5-nến + M15 3-nến + M5 5-nến [gap>=0.5%], >=85% Sàn mềm +35% TP)
    if (p.isBeTriggered && totalTpDist > 0 && (!p._lastFractalShadowCheck || (now - p._lastFractalShadowCheck >= 60_000))) {
      p._lastFractalShadowCheck = now;
      const curGainDist = isLong ? (currentPrice - entry) : (entry - currentPrice);
      const progressPct = (curGainDist / totalTpDist) * 100;
      const shadowGainR = origSlRef > 0 ? (curGainDist / origSlRef) : 0;
      const m15TrigR = Math.max(0.8, Math.min(2.0, parseFloat(process.env.FRACTAL_M15_TRIGGER_R || '1.0')));

      if (progressPct >= 85) {
        const softFloor = isLong ? (entry + totalTpDist * 0.35) : (entry - totalTpDist * 0.35);
        const softBetter = isLong ? (softFloor > p.tierSlPrice) : (softFloor < p.tierSlPrice);
        const softSafe = isLong ? (currentPrice > softFloor * 1.005) : (currentPrice < softFloor * 0.995);
        if (softBetter && softSafe) {
          p.tierSlPrice = softFloor;
          stateMutated = true;
          _logger.system(`[Shadow PnL] 🔒 [Soft Profit Lock 35% TP] ${p.symbol} (${p.signal}, ${progressPct.toFixed(0)}% TP) dời SL về $${softFloor.toFixed(4)}!`);
        }
      }

      const core = getCoreModule();
      if (core && typeof core.fetchBinanceKlines === 'function') {
        const fn = core.getRecentFractalSwing || core.getRecentM15FractalSwing;
        const fnFast = typeof core.getRecentFastFractalSwing === 'function' ? core.getRecentFastFractalSwing : null;
        if (typeof fn === 'function') {
          const entryTs = p.fillTimestamp || p.entryTimestamp || 0;
          const beFloor = isLong ? (entry * 1.0014) : (entry * 0.9986);
          const tryApplyShadowSwing = (klines, swingFn, tfLabel, tfMs, minBars, minMarkGapPct = 0) => {
            if (!Array.isArray(klines) || klines.length < minBars || typeof swingFn !== 'function') return false;
            const filtered = entryTs > 1e12
              ? klines.filter(c => (c.openTime || c.t || 0) >= (entryTs - 2 * tfMs))
              : klines;
            if (filtered.length < minBars) return false;
            const swing = swingFn(filtered, isLong);
            if (!swing || typeof swing.price !== 'number') return false;
            const candidateSl = isLong ? swing.price * 0.9985 : swing.price * 1.0015;
            const aboveBeFloor = isLong ? (candidateSl >= beFloor) : (candidateSl <= beFloor);
            const isBetter = isLong ? (candidateSl > p.tierSlPrice) : (candidateSl < p.tierSlPrice);
            const safeFromMark = minMarkGapPct <= 0
              ? true
              : (isLong ? (currentPrice > candidateSl * (1 + minMarkGapPct)) : (currentPrice < candidateSl * (1 - minMarkGapPct)));
            if (aboveBeFloor && isBetter && safeFromMark) {
              p.tierSlPrice = candidateSl;
              _logger.system(`[Shadow PnL] 🌊 [Fractal ${tfLabel} Trailing SL] ${p.symbol} (${p.signal}, ${progressPct.toFixed(0)}% TP) dời SL về $${candidateSl.toFixed(4)}!`);
              return true;
            }
            return false;
          };

          if (progressPct >= 75) {
            Promise.all([
              core.fetchBinanceKlines(p.symbol, '15m', null, 30).catch(() => []),
              core.fetchBinanceKlines(p.symbol, '5m', null, 30).catch(() => []),
            ]).then(([m15k, m5k]) => {
              let moved = false;
              if (tryApplyShadowSwing(m15k, fn, 'M15', 15 * 60_000, 6, 0)) moved = true;
              if (tryApplyShadowSwing(m15k, fnFast, 'M15 (3-nến)', 15 * 60_000, 4, 0.005)) moved = true;
              if (tryApplyShadowSwing(m5k, fn, 'M5', 5 * 60_000, 6, 0.005)) moved = true;
              if (moved) saveActiveShadowPositions();
            }).catch(() => {});
          } else {
            const useM15Sh = progressPct >= 60 || (origSlRef > 0 && shadowGainR >= m15TrigR);
            const tfInterval = useM15Sh ? '15m' : '1h';
            const tfLabel = useM15Sh ? 'M15' : 'H1';
            const tfMs = tfInterval === '15m' ? 15 * 60_000 : 3600_000;
            core.fetchBinanceKlines(p.symbol, tfInterval, null, 30).then((klines) => {
              if (tryApplyShadowSwing(klines, fn, tfLabel, tfMs, 6, 0)) {
                saveActiveShadowPositions();
              }
            }).catch(() => {});
          }
        }
      }
    }

    const holdingHours = (now - (p.fillTimestamp || p.entryTimestamp)) / (3600 * 1000);
    let resolvedOutcome = null; // 'SAVED_SL' | 'SAVED_BE' | 'MISSED_TP' | 'TIMEOUT_CLOSED'

    // 🚨 HARD MAX LOSS GUARD (Khống chế trần lỗ tối đa)
    const hardLossCapUSD = (p.targetLossUSD || 5.0) * 1.15;
    const unrealizedPnlUsd = (currentRoi / 100) * p.margin;
    if (unrealizedPnlUsd <= -hardLossCapUSD || currentRoi <= -55.0) {
      resolvedOutcome = wasBeTriggeredBefore ? 'SAVED_BE' : 'SAVED_SL';
    }

    // 🎯 KIỂM TRA KHỚP LỆNH THEO RÂU NẾN & GIÁ THỜI GIAN THỰC (REAL-TIME MARK PRICE)
    if (!resolvedOutcome) {
      if (isLong) {
        if (candleHigh >= p.tierTpPrice) {
          resolvedOutcome = 'MISSED_TP';
        } else if (wasBeTriggeredBefore) {
          if (candleLow <= p.tierSlPrice) {
            resolvedOutcome = 'SAVED_BE';
          }
        } else {
          if (candleLow <= prevSlPrice) {
            resolvedOutcome = 'SAVED_SL';
          }
        }
      } else {
        if (candleLow <= p.tierTpPrice) {
          resolvedOutcome = 'MISSED_TP';
        } else if (wasBeTriggeredBefore) {
          if (candleHigh >= p.tierSlPrice) {
            resolvedOutcome = 'SAVED_BE';
          }
        } else {
          if (candleHigh >= prevSlPrice) {
            resolvedOutcome = 'SAVED_SL';
          }
        }
      }
    }

    // ⏱️ STALE POSITION GUARD: Đã vô hiệu hóa theo yêu cầu đòn bẩy thấp (để lệnh chạy tự nhiên)

    // Check timeout (tự động đóng sau 48h nếu không cắn TP/SL)
    if (!resolvedOutcome && holdingHours >= MAX_HOLDING_HOURS) {
      resolvedOutcome = currentRoi >= 0 ? 'TIMEOUT_PROFIT' : 'TIMEOUT_LOSS';
    }

    // 🚀 AI DYNAMIC RECOVERY: Nếu coin đang trong Cooldown do dính SL trước đó,
    // hoặc chiều giao dịch (LONG/SHORT) đang bị Circuit Breaker khóa:
    // CHỈ mở khóa sớm khi:
    // 1. Đã trải qua tối thiểu 3 giờ Cooldown để xu hướng xấu được hấp thụ hết.
    // 2. Vị thế Shadow đạt kết quả hồi phục vững chắc (đã chạm TP thực sự 'MISSED_TP' hoặc ROI thực chất >= +25% với favorableRoi >= +35%).
    // Tuyệt đối không mở khóa theo nhiễu râu 1m (0.2% - 0.3% giá).
    const isSolidRecovery = resolvedOutcome === 'MISSED_TP' || (favorableRoi >= 35.0 && currentRoi >= 25.0);
    if (isSolidRecovery) {
      try {
        const { isSymbolInCooldown, clearCooldown, getTimeInCooldownHours } = require('../trader/cooldownManager');
        if (isSymbolInCooldown(p.symbol)) {
          const elapsedCooldownHours = typeof getTimeInCooldownHours === 'function' ? getTimeInCooldownHours(p.symbol) : 0;
          if (elapsedCooldownHours >= 3.0) {
            const pnlStr = currentRoi >= 0 ? `+${currentRoi.toFixed(2)}%` : `${currentRoi.toFixed(2)}%`;
            _logger.system(`[CooldownManager] 🚀 [AI Dynamic Recovery] ${p.symbol} đã hấp thụ sóng xấu (${elapsedCooldownHours.toFixed(1)}h trôi qua) và hồi phục vững chắc (Shadow ROI: ${pnlStr}) -> Tự động giải phóng Cooldown!`);
            clearCooldown(p.symbol);
          }
        }
      } catch (err) {}
    }

    if (resolvedOutcome) {
      const exitPrice = resolvedOutcome === 'MISSED_TP' 
        ? p.tierTpPrice 
        : (resolvedOutcome === 'SAVED_BE' ? (p.tierSlPrice || entry) : p.tierSlPrice);
      _resolveShadowTrade(p, resolvedOutcome, exitPrice, currentRoi, now);
    }
  }

  if (stateMutated) {
    saveActiveShadowPositions();
  }
}

/**
 * Resolve an active shadow trade
 */
function _resolveShadowTrade(p, outcome, exitPrice, exitRoi, exitTimestamp) {
  const isLong = p.signal === 'LONG';
  const isSavedBE = outcome === 'SAVED_BE';
  const isSavedSL = outcome === 'SAVED_SL' || outcome === 'TIMEOUT_LOSS';
  const isMissedTP = outcome === 'MISSED_TP' || outcome === 'TIMEOUT_PROFIT';
  const isCancelled = outcome === 'BOUNCE_CANCEL' || outcome === 'LIMIT_TIMEOUT';

  const durationMin = (exitTimestamp - (p.fillTimestamp || p.entryTimestamp)) / (60 * 1000);
  
  // Tính PnL và ROI chuẩn xác tương ứng kết quả
  let finalRoi = 0;
  let pnlUsd = 0;

  if (isMissedTP) {
    finalRoi = p.tpPct * p.leverage;
    pnlUsd = (finalRoi / 100) * p.margin;
  } else if (isSavedSL) {
    finalRoi = -p.slPct * p.leverage;
    pnlUsd = (finalRoi / 100) * p.margin;
  } else if (isSavedBE) {
    // Nếu SL ở Entry (Hòa Vốn): ROI = 0%, PnL = 0 USD. Nếu dời về vùng đệm/sóng khác: tính theo khoảng cách thực tế giữa exitPrice và entry
    const entry = p.entryPrice;
    const distPct = entry > 0 ? (isLong ? (exitPrice - entry) / entry : (entry - exitPrice) / entry) * 100 : 0;
    finalRoi = distPct * p.leverage;
    pnlUsd = (finalRoi / 100) * p.margin;
  } else if (isCancelled) {
    finalRoi = 0;
    pnlUsd = 0;
  }

  const resultRecord = {
    shadowId: p.shadowId,
    symbol: p.symbol,
    signal: p.signal,
    entryPrice: p.entryPrice,
    exitPrice,
    tierSlPrice: p.tierSlPrice,
    tierTpPrice: p.tierTpPrice,
    entryTimestamp: p.entryTimestamp,
    fillTimestamp: p.fillTimestamp,
    exitTimestamp,
    holdingDurationMinutes: Math.round(durationMin * 10) / 10,
    outcome,
    isSavedSL,
    isSavedBE,
    isMissedTP,
    isCancelled,
    isTradeWin: isMissedTP,
    aiDecisionWasCorrect: isSavedSL || isSavedBE || isCancelled,
    pnlPercent: Math.round(finalRoi * 100) / 100,
    pnlUsd: Math.round(pnlUsd * 100) / 100,
    savedLossUSD: isSavedSL ? Math.abs(p.hypotheticalLossUSD) : (isSavedBE ? Math.max(0, Math.abs(p.hypotheticalLossUSD) - Math.abs(pnlUsd)) : 0),
    missedProfitUSD: isMissedTP ? Math.abs(p.hypotheticalProfitUSD) : 0,
    score: p.score,
    scoreReasons: p.scoreReasons,
    winProbability: p.winProbability,
    vetoCategory: p.vetoCategory,
    vetoReason: p.vetoReason,
    marketMetrics: p.marketMetrics || null,
    signalMetrics: p.signalMetrics || null,
    microstructure: p.microstructure || null,
    isEconomicBlackout: p.isEconomicBlackout || false,
    excludeFromRetrain: Boolean(p.excludeFromRetrain)
  };

  // Bỏ qua mẫu CONFLUENCE_NEAR_MISS (watchlist chờ tăng điểm, chưa đạt Confluence) để không làm lệch thống kê CB/Guard
  const isNearMissShadow = p.vetoCategory === 'CONFLUENCE_NEAR_MISS';
  if (!isNearMissShadow) {
    // Ghi nhận vào Rolling Performance Guard để AI đánh giá khôi phục nếu đang trong chế độ Stand-Down
    try {
      const { recordShadowTradeOutcome } = require('../trader/rollingPerformanceGuard');
      recordShadowTradeOutcome({
        symbol: p.symbol,
        signal: p.signal,
        outcome,
        pnlUsd,
        roi: finalRoi
      });
    } catch (_) {}

    // Ghi nhận vào Directional Circuit Breaker để đánh giá mở khóa sớm nếu chiều đó đang bị khóa
    try {
      const { recordDirectionalShadowOutcome } = require('../trader/directionalCircuitBreaker');
      recordDirectionalShadowOutcome({
        symbol: p.symbol,
        signal: p.signal,
        outcome,
        pnlUsd,
        roi: finalRoi
      });
    } catch (_) {}
  }

  // Remove from active map
  delete activeShadowPositions[p.shadowId];
  saveActiveShadowPositions();

  // Ghi nhận cooldown cho cặp sym + side vừa đóng để tránh lặp vị thế trong 20 phút
  const cooldownKey = `${p.symbol}_${p.signal}`;
  _recentlyResolvedShadows.set(cooldownKey, exitTimestamp || Date.now());

  // Dọn dẹp cache cooldown quá 1 giờ
  if (_recentlyResolvedShadows.size > 200) {
    const pruneTime = Date.now() - 60 * 60 * 1000;
    for (const [k, t] of _recentlyResolvedShadows.entries()) {
      if (t < pruneTime) _recentlyResolvedShadows.delete(k);
    }
  }

  // Record to shadow history & dataset (bỏ qua coin test giả lập; bỏ qua ai_trade_dataset khi excludeFromRetrain)
  const isTest = /^(TEST|TWIN_)/i.test(p.symbol);
  if (!isTest) {
    _appendShadowHistory(resultRecord);

    if (!p.excludeFromRetrain) {
      // Record EXIT to ai_trade_dataset.jsonl for AI retraining
      _appendDatasetRecord({
        type: 'EXIT',
        isShadow: true,
        tradeId: p.shadowId,
        orderId: p.shadowId,
        symbol: p.symbol,
        entryPrice: p.entryPrice,
        signal: p.signal,
        exitPrice,
        exitTimestamp,
        exitType: isCancelled ? outcome : (isSavedBE ? 'BE' : (isSavedSL ? 'SL' : 'TP')),
        pnlPercent: Math.round(finalRoi * 100) / 100,
        pnlUsd: Math.round(pnlUsd * 100) / 100,
        holdingDurationMinutes: Math.round(durationMin * 10) / 10,
        isWin: isMissedTP
      });
    }
  }

  // Log notification
  if (isCancelled) {
    _logger.system(`[Shadow PnL] ⚪ ${p.symbol} (${p.signal}) đã kết thúc: ${outcome} (Lệnh Limit không khớp, không tính lãi lỗ)`);
  } else if (isSavedBE) {
    _logger.system(`[Shadow PnL] ⚖️ AI THOÁT HÒA VỐN (BE): ${p.symbol} (${p.signal}) đã kéo SL về Entry và cắn BE tại $${exitPrice} (Không lỗ, bảo toàn vốn thành công | Veto: ${p.vetoCategory})`);
  } else if (isSavedSL) {
    _logger.system(`[Shadow PnL] 🛡️ AI ĐÃ CỨU TÀI KHOẢN! ${p.symbol} (${p.signal}) cắn râu SL tại $${exitPrice} (Tránh mất -$${Math.abs(pnlUsd).toFixed(2)} USD | ROI: ${finalRoi.toFixed(2)}% | Veto: ${p.vetoCategory})`);
  } else if (isMissedTP) {
    _logger.system(`[Shadow PnL] ⚠️ AI BỎ LỠ LÃI: ${p.symbol} (${p.signal}) chạm TP tại $${exitPrice} (Bỏ lỡ +$${Math.abs(pnlUsd).toFixed(2)} USD | ROI: +${finalRoi.toFixed(2)}% | Veto: ${p.vetoCategory})`);
  } else {
    _logger.system(`[Shadow PnL] ⏱️ Vị thế bóng tối kết thúc: ${p.symbol} (${p.signal}) đóng tại $${exitPrice} (${outcome})`);
  }
}

// Incremental chunked reader cache cho SHADOW_HISTORY_FILE (tránh fs.readFileSync nguyên file 47MB+ gây OOM)
let _historyStatsCache = null;

function _createEmptyHistoryStats() {
  return {
    fileSize: 0,
    totalResolved: 0,
    totalSavedSL: 0,
    totalSavedBE: 0,
    totalMissedTP: 0,
    totalCancelled: 0,
    totalSavedUSD: 0,
    totalMissedUSD: 0,
    categoryStats: {},
  };
}

function _consumeHistoryLine(state, line) {
  if (!line) return;
  try {
    const rec = JSON.parse(line);
    state.totalResolved++;
    const cat = rec.vetoCategory || 'OTHER';
    if (!state.categoryStats[cat]) {
      state.categoryStats[cat] = { total: 0, savedSL: 0, savedBE: 0, missedTP: 0, cancelled: 0 };
    }
    state.categoryStats[cat].total++;

    if (rec.isSavedSL) {
      state.totalSavedSL++;
      state.totalSavedUSD += (rec.savedLossUSD || 15);
      state.categoryStats[cat].savedSL++;
    } else if (rec.isSavedBE) {
      state.totalSavedBE++;
      state.categoryStats[cat].savedBE++;
    } else if (rec.isMissedTP) {
      state.totalMissedTP++;
      state.totalMissedUSD += (rec.missedProfitUSD || 15);
      state.categoryStats[cat].missedTP++;
    } else if (rec.isCancelled) {
      state.totalCancelled++;
      state.categoryStats[cat].cancelled++;
    }
  } catch (_) {}
}

function _refreshHistoryStatsIncremental() {
  if (!fs.existsSync(SHADOW_HISTORY_FILE)) {
    _historyStatsCache = _createEmptyHistoryStats();
    return _historyStatsCache;
  }

  const stat = fs.statSync(SHADOW_HISTORY_FILE);
  if (!_historyStatsCache || stat.size < _historyStatsCache.fileSize) {
    _historyStatsCache = _createEmptyHistoryStats();
  }
  if (stat.size === _historyStatsCache.fileSize) {
    return _historyStatsCache;
  }

  const CHUNK_SIZE = 64 * 1024; // Đọc từng khối 64KB -> peak RAM < 1MB ngay cả với file 100MB
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  let fd = null;
  let offset = _historyStatsCache.fileSize;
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
        if (line) _consumeHistoryLine(_historyStatsCache, line);
      }
    }
    if (leftover.trim()) {
      _consumeHistoryLine(_historyStatsCache, leftover.trim());
    }
    _historyStatsCache.fileSize = offset;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  return _historyStatsCache;
}

/**
 * Get comprehensive summary statistics of shadow trades (O(delta) RAM-safe)
 */
function getShadowStats() {
  const activeCount = Object.keys(activeShadowPositions).length;
  let state = _createEmptyHistoryStats();

  try {
    state = _refreshHistoryStatsIncremental();
  } catch (e) {
    _logger.warn(`Lỗi tính shadow stats: ${e.message}`);
  }

  const netValueUSD = state.totalSavedUSD - state.totalMissedUSD;
  // Độ chính xác chuẩn: tỷ lệ bảo toàn vốn thành công (Cứu SL + Thoát BE) trên tổng số lệnh có kết quả rõ ràng (SL + BE + TP)
  const decisiveCount = state.totalSavedSL + state.totalSavedBE + state.totalMissedTP;
  const aiPrecision = decisiveCount > 0 ? ((state.totalSavedSL + state.totalSavedBE) / decisiveCount) * 100 : 0;

  return {
    activePositionsCount: activeCount,
    totalResolved: state.totalResolved,
    totalSavedSL: state.totalSavedSL,
    totalSavedBE: state.totalSavedBE,
    totalMissedTP: state.totalMissedTP,
    totalCancelled: state.totalCancelled,
    totalSavedUSD: Math.round(state.totalSavedUSD * 100) / 100,
    totalMissedUSD: Math.round(state.totalMissedUSD * 100) / 100,
    netValueUSD: Math.round(netValueUSD * 100) / 100,
    aiVetoAccuracyPct: Math.round(aiPrecision * 10) / 10,
    categoryStats: state.categoryStats
  };
}

function removeShadowPosition(shadowId) {
  if (!shadowId || !activeShadowPositions[shadowId]) return null;
  const removed = activeShadowPositions[shadowId];
  delete activeShadowPositions[shadowId];
  saveActiveShadowPositions();
  _logger.system(`[Shadow PnL] ⚡ Đã chuyển vị thế bóng tối ${removed.symbol} (${removed.signal}) sang lệnh thật — gỡ khỏi Shadow.`);
  return removed;
}

function removeShadowBySymbolDirection(symbol, direction) {
  const normSym = String(symbol || '').toUpperCase().replace(/USDT$/i, '');
  if (!normSym) return [];
  const normDir = direction
    ? ((String(direction).toUpperCase() === 'BUY' || String(direction).toUpperCase() === 'LONG') ? 'LONG' : 'SHORT')
    : null;
  const removed = [];
  for (const [id, p] of Object.entries(activeShadowPositions)) {
    if (!p) continue;
    const pSym = String(p.symbol || '').toUpperCase().replace(/USDT$/i, '');
    const pDir = (p.signal === 'LONG' || p.signal === 'BUY') ? 'LONG' : 'SHORT';
    if (pSym === normSym && (!normDir || pDir === normDir)) {
      removed.push(p);
      delete activeShadowPositions[id];
    }
  }
  if (removed.length > 0) {
    saveActiveShadowPositions();
    _logger.system(`[Shadow PnL] 🧹 Đã tự động gỡ ${removed.length} vị thế Shadow cũ của ${normSym}${normDir ? ` (${normDir})` : ''} do bot đã vào lệnh thật.`);
  }
  return removed;
}

// Initial load
loadActiveShadowPositions();

module.exports = {
  setLogger,
  registerShadowTrade,
  updateShadowPrices,
  removeShadowPosition,
  removeShadowBySymbolDirection,
  getShadowStats,
  getActiveShadowPositions: () => ({ ...activeShadowPositions }),
  loadActiveShadowPositions,
  saveActiveShadowPositions
};
