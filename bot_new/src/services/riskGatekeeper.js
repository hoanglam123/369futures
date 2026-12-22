'use strict';

/**
 * riskGatekeeper.js — AI Bản Thân Cục Bộ (Local Machine Learning Gatekeeper)
 *
 * - 0ms execution, 0 Token, 0 USD, hoàn toàn offline
 * - Nạp & Hot-Reload mô hình xác suất Bayes thực từ data/ai_rule_config.json (featureWeights + riskPenaltyProfile)
 * - Đánh giá vi cấu trúc nến M15/H1, biến động bão H1/M15, biến tốc BTC 180s, spread slippage, orderbook wall
 * - Tích hợp Multi-Factor Risk Interactions (INTERACTION_STALE_BOUNCE_RUNAWAY, INTERACTION_HIGH_VOLATILITY_WEAK_SETUP, INTERACTION_PUNCTURE_RUNAWAY)
 * - Triệt tiêu phạt kép (Double-Counting Prevention + Baseline Anchoring = 1.00)
 * - Cấu hình linh hoạt qua AI_GATEKEEPER_MODE ('LOCAL' hoặc 'DISABLED')
 */

const fs = require('fs');
const path = require('path');
const { getStep } = require('./tierSLTP');
const { log } = require('./logger');
let _economicCalendar = null;
try { _economicCalendar = require('../../../src/trader/economicCalendar'); } catch (_) {}

function resolveSharedModelPath() {
  // Ưu tiên mô hình riêng của bot-new (bot_new/data/ai_rule_config.json) nếu đã train tách riêng,
  // fallback sang mô hình dùng chung ở root/data/ai_rule_config.json
  const candidates = [
    path.resolve(__dirname, '../../data', 'ai_rule_config.json'),
    path.resolve(process.cwd(), 'data', 'ai_rule_config.json'),
    path.resolve(__dirname, '../../../data', 'ai_rule_config.json')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

const MODEL_PATH = resolveSharedModelPath();
let _modelConfig = null;
let _lastModelMtimeMs = 0;
let _lastMtimeCheckMs = 0;

function loadModel() {
  try {
    if (fs.existsSync(MODEL_PATH)) {
      const stat = fs.statSync(MODEL_PATH);
      const raw = fs.readFileSync(MODEL_PATH, 'utf8');
      _modelConfig = JSON.parse(raw);
      _lastModelMtimeMs = stat.mtimeMs;
      log.system(`[PP369] [AI Reviewer] ✓ Đã nạp thành công mô hình AI (v${_modelConfig.version || '1.4.0-auto'}, mẫu N=${_modelConfig.totalSamples || 0})`);
    } else {
      log.warn(`[RiskGatekeeper] Chưa tìm thấy ${MODEL_PATH}. Sử dụng trọng số mặc định.`);
    }
  } catch (err) {
    log.error(`[RiskGatekeeper] Lỗi nạp mô hình: ${err.message}`);
  }
}

function checkModelHotReload(force = false) {
  const now = Date.now();
  if (!force && (now - _lastMtimeCheckMs < 15_000)) return false;
  _lastMtimeCheckMs = now;
  try {
    if (fs.existsSync(MODEL_PATH)) {
      const stat = fs.statSync(MODEL_PATH);
      if (force || stat.mtimeMs > _lastModelMtimeMs) {
        loadModel();
        return true;
      }
    }
  } catch (_) {}
  return false;
}

loadModel();

/**
 * Phân loại hình thái nến đối với mốc Entry (Geometry Classification — co giãn thích ứng theo độ rộng SL)
 */
function classifyCandleGeometry(candle, targetLevel, isLong, step, isLive = false, slPct = 0) {
  if (!candle || !targetLevel || typeof candle.close !== 'number') return 'HOLD_OR_HOVER';
  const totalRange = Math.max(1e-9, candle.high - candle.low);
  const stepDist = step || (targetLevel * 0.01);
  const slRatio = (typeof slPct === 'number' && slPct > 0) ? (slPct / 100) : 0;

  const deepThreshold = isLive
    ? Math.max(stepDist * 0.40, targetLevel * Math.max(0.015, slRatio * 0.50))
    : Math.max(stepDist * 0.20, targetLevel * Math.max(0.005, slRatio * 0.35));
  const lightThreshold = isLive
    ? Math.max(stepDist * 0.25, targetLevel * Math.max(0.008, slRatio * 0.25))
    : Math.max(stepDist * 0.10, targetLevel * Math.max(0.002, slRatio * 0.15));

  if (isLong) {
    const lowerWick = Math.min(candle.open, candle.close) - candle.low;
    // Bắt buộc giá đóng cửa giữ đúng phía bảo vệ cản (>= targetLevel, dung sai 0.05%) — không gán nhầm nến đâm thủng thành REJECT_PINBAR
    const closeHeld = candle.close >= targetLevel * 0.9995;
    const isWickRejection = closeHeld && (lowerWick / totalRange >= 0.35) && (candle.low <= targetLevel) && (candle.high >= targetLevel);

    if (isWickRejection) return 'REJECT_PINBAR';
    if (candle.close < targetLevel) {
      // Nến đã đóng: CHỈ tính đâm lụt khi chính cây nến đó đâm xuyên TỪ TRÊN XUỐNG qua mốc (tránh báo oan Breakout-Retest LONG)
      if (!isLive && typeof candle.open === 'number' && typeof candle.high === 'number') {
        if (!(candle.high >= targetLevel && candle.close < candle.open)) {
          return 'HOLD_OR_HOVER';
        }
      }
      if (targetLevel - candle.close >= deepThreshold) return 'PUNCTURED_DEEP';
      if (targetLevel - candle.close >= lightThreshold) return 'PUNCTURED_LIGHT';
    }
    return 'HOLD_OR_HOVER';
  } else {
    const upperWick = candle.high - Math.max(candle.open, candle.close);
    // Bắt buộc giá đóng cửa giữ đúng phía bảo vệ cản (<= targetLevel, dung sai 0.05%) — không gán nhầm nến đâm thủng thành REJECT_PINBAR
    const closeHeld = candle.close <= targetLevel * 1.0005;
    const isWickRejection = closeHeld && (upperWick / totalRange >= 0.35) && (candle.high >= targetLevel) && (candle.low <= targetLevel);

    if (isWickRejection) return 'REJECT_PINBAR';
    if (candle.close > targetLevel) {
      // Nến đã đóng: CHỈ tính đâm lụt khi chính cây nến đó đâm xuyên TỪ DƯỚI LÊN qua mốc (tránh báo oan Breakdown-Retest SHORT)
      if (!isLive && typeof candle.open === 'number' && typeof candle.low === 'number') {
        if (!(candle.low <= targetLevel && candle.close > candle.open)) {
          return 'HOLD_OR_HOVER';
        }
      }
      if (candle.close - targetLevel >= deepThreshold) return 'PUNCTURED_DEEP';
      if (candle.close - targetLevel >= lightThreshold) return 'PUNCTURED_LIGHT';
    }
    return 'HOLD_OR_HOVER';
  }
}

/**
 * Trích xuất bộ đặc trưng vi cấu trúc (không trùng lặp với Confluence Scorer)
 */
function extractGatekeeperFeatures(sig, marketContext = {}) {
  const isLong = (sig.signal === 'LONG' || sig.signal === 'BUY');
  const targetLevel = sig.targetLevel || sig.price || 0;
  const step = getStep(targetLevel);
  const rank = parseInt(sig.marketCapRank || marketContext?.rank || 100, 10);
  const slPct = parseFloat(sig?.slPct ?? marketContext?.slPct ?? 0);
  const leverage = parseFloat(sig?.leverage ?? marketContext?.leverage ?? 0);
  const features = {};

  const cH1  = marketContext?.candleH1 || null;
  const cM15 = marketContext?.candleM15 || null;

  // 1. Hình thái nến H1 & M15 (hỗ trợ isLiveCandle + co giãn ngưỡng đâm lụt theo độ rộng SL)
  const isLiveCandle = Boolean(marketContext?.isLiveCandle);
  let geoH1 = null;
  let geoM15 = null;
  if (cH1 && targetLevel > 0) {
    geoH1 = classifyCandleGeometry(cH1, targetLevel, isLong, step, isLiveCandle, slPct);
    features['h1_candle_geometry'] = `H1_${geoH1}`;
  }
  if (cM15 && targetLevel > 0) {
    geoM15 = classifyCandleGeometry(cM15, targetLevel, isLong, step, isLiveCandle, slPct);
    features['m15_candle_geometry'] = `M15_${geoM15}`;
  }

  // 2. Puncture Interaction (Khử phạt kép H1 + M15)
  const h1Punct = geoH1 === 'PUNCTURED_DEEP' || geoH1 === 'PUNCTURED_LIGHT';
  const m15Punct = geoM15 === 'PUNCTURED_DEEP' || geoM15 === 'PUNCTURED_LIGHT';
  if (h1Punct && m15Punct) {
    features['puncture_interaction'] = 'INTERACTION_H1_M15_PUNCTURED';
  } else if (geoH1 === 'PUNCTURED_DEEP') {
    features['puncture_interaction'] = 'INTERACTION_H1_PUNCTURED_DEEP';
  } else if (geoM15 === 'PUNCTURED_DEEP') {
    features['puncture_interaction'] = 'INTERACTION_M15_PUNCTURED_DEEP';
  } else {
    features['puncture_interaction'] = 'INTERACTION_PUNCTURE_NORMAL';
  }

  // 3. Biến động bão H1 & M15 (Đồng bộ 100% bot-h4: xét max trên nến hiện tại + nến đóng trước đó / 3 nến H1 gần nhất)
  const _candleRangePct = (c) => {
    if (!c) return null;
    const h = Number(c.high ?? c.h ?? (Array.isArray(c) ? c[2] : 0));
    const l = Number(c.low ?? c.l ?? (Array.isArray(c) ? c[3] : 0));
    return (l > 0 && h >= l) ? ((h - l) / l) * 100 : null;
  };
  const h1DangerTh = Math.max(4.0, slPct > 0 ? slPct * 1.4 : 0);
  const h1StormTh  = Math.max(8.0, slPct > 0 ? slPct * 2.2 : 0);
  const h1Ranges = [
    _candleRangePct(cH1),
    _candleRangePct(marketContext?.lastClosedH1),
    ...(Array.isArray(marketContext?.h1Klines) ? marketContext.h1Klines.slice(-3).map(_candleRangePct) : []),
  ].filter(r => typeof r === 'number' && Number.isFinite(r));
  if (h1Ranges.length > 0) {
    const maxH1Range = Math.max(...h1Ranges);
    if (maxH1Range >= h1StormTh) features['h1_volatility'] = 'H1_EXTREME_STORM_PUMP_DUMP';
    else if (maxH1Range >= h1DangerTh) features['h1_volatility'] = 'H1_VOLATILE_DANGER';
    else features['h1_volatility'] = 'H1_VOL_NORMAL';
  }
  const m15DangerTh = Math.max(3.0, slPct > 0 ? slPct * 0.9 : 0);
  const m15StormTh  = Math.max(6.0, slPct > 0 ? slPct * 1.6 : 0);
  const m15Ranges = [
    _candleRangePct(cM15),
    _candleRangePct(marketContext?.lastClosedM15),
  ].filter(r => typeof r === 'number' && Number.isFinite(r));
  if (m15Ranges.length > 0) {
    const maxM15Range = Math.max(...m15Ranges);
    if (maxM15Range >= m15StormTh) features['m15_volatility'] = 'M15_EXTREME_STORM';
    else if (maxM15Range >= m15DangerTh) features['m15_volatility'] = 'M15_VOLATILE_DANGER';
    else features['m15_volatility'] = 'M15_VOL_NORMAL';
  }

  // 4. Động lượng nến ngược chiều (Counter-Train Momentum) + Thế nến M15 (candle_shape, wick_rejection) + Realtime Volume
  const m15VolRatio = typeof marketContext?.m15VolRatio === 'number' ? marketContext.m15VolRatio : null;
  const h1VolRatio  = typeof marketContext?.h1VolRatio === 'number' ? marketContext.h1VolRatio : null;

  if (cM15 && cM15.low > 0) {
    const isGreen = cM15.close >= cM15.open;
    const rangePct = ((cM15.high - cM15.low) / cM15.low) * 100;
    const bodyPct  = (Math.abs(cM15.close - cM15.open) / cM15.low) * 100;
    const totalRange = Math.max(1e-9, cM15.high - cM15.low);
    const body = Math.abs(cM15.close - cM15.open);
    const upperWick = cM15.high - Math.max(cM15.open, cM15.close);
    const lowerWick = Math.min(cM15.open, cM15.close) - cM15.low;
    const effVolRatio = m15VolRatio ?? 1.0;

    // Co giãn ngưỡng đầu xe lửa M15 theo SL (đồng bộ bot-h4, tránh phạt -70% oan trên SL rộng 2x-4x)
    const trainBodyTh = Math.max(3.0, slPct > 0 ? slPct * 0.70 : 0);
    const trainRangeTh = Math.max(5.0, slPct > 0 ? slPct * 1.15 : 0);
    const trainVolRangeTh = Math.max(3.5, slPct > 0 ? slPct * 0.80 : 0);
    if (!isLong && isGreen && (bodyPct >= trainBodyTh || rangePct >= trainRangeTh || (rangePct >= trainVolRangeTh && effVolRatio >= 3.0))) {
      features['candle_momentum'] = 'MOMENTUM_COUNTER_PUMP_TRAIN';
    } else if (isLong && !isGreen && (bodyPct >= trainBodyTh || rangePct >= trainRangeTh || (rangePct >= trainVolRangeTh && effVolRatio >= 3.0))) {
      features['candle_momentum'] = 'MOMENTUM_COUNTER_DUMP_TRAIN';
    } else {
      features['candle_momentum'] = 'MOMENTUM_NORMAL';
    }

    // 4b. Hình thái nến đơn M15 (Pinbar / Marubozu co giãn theo SL) & Râu ngược chặn đầu có ngưỡng biên độ tối thiểu (đồng bộ bot-h4)
    const marubozuMinRange = Math.max(1.2, slPct > 0 ? slPct * 0.45 : 0);
    const spikeMinRange = Math.max(1.4, slPct > 0 ? slPct * 0.40 : 0);
    const oppWickMinRange = Math.max(1.5, slPct > 0 ? slPct * 0.40 : 0);
    const isSpike = rangePct > spikeMinRange && effVolRatio >= 2.5;
    const isRealMagnitude = (rangePct >= marubozuMinRange) || isSpike;
    if (isLong) {
      if (lowerWick / totalRange >= 0.40 && !isSpike) {
        features['candle_shape'] = 'CANDLE_PINBAR_HAMMER';
      } else if (isRealMagnitude && cM15.close < cM15.open && (body / totalRange >= 0.70) && (targetLevel > 0 ? cM15.close <= targetLevel : true)) {
        features['candle_shape'] = 'CANDLE_MARUBOZU_DUMP';
      } else {
        features['candle_shape'] = 'CANDLE_NORMAL';
      }
      if (rangePct >= oppWickMinRange && upperWick / totalRange >= 0.50) {
        features['wick_rejection'] = 'OPPOSING_WICK_TRAP';
      }
    } else {
      if (upperWick / totalRange >= 0.40 && !isSpike) {
        features['candle_shape'] = 'CANDLE_PINBAR_SHOOTING';
      } else if (isRealMagnitude && cM15.close > cM15.open && (body / totalRange >= 0.70) && (targetLevel > 0 ? cM15.close >= targetLevel : true)) {
        features['candle_shape'] = 'CANDLE_MARUBOZU_PUMP';
      } else {
        features['candle_shape'] = 'CANDLE_NORMAL';
      }
      if (rangePct >= oppWickMinRange && lowerWick / totalRange >= 0.50) {
        features['wick_rejection'] = 'OPPOSING_WICK_TRAP';
      }
    }
  }

  // 4b-bis. Mở rộng bẫy râu ngược sang nến H1 vừa đóng / đang chạy (chặn ShadowReEval quên cú rút chân H1 lớn như BULLA)
  if (features['wick_rejection'] !== 'OPPOSING_WICK_TRAP') {
    const h1OppMinRange = Math.max(2.0, slPct > 0 ? slPct * 0.55 : 0);
    const h1OppMinWickPct = Math.max(1.2, slPct > 0 ? slPct * 0.30 : 0);
    const h1Candidates = [marketContext?.lastClosedH1, cH1].filter(c => c && c.low > 0 && c.high > c.low);
    for (const h1c of h1Candidates) {
      const h1Total = h1c.high - h1c.low;
      const h1RangePct = (h1Total / h1c.low) * 100;
      const oppWick = isLong
        ? (h1c.high - Math.max(h1c.open, h1c.close))
        : (Math.min(h1c.open, h1c.close) - h1c.low);
      const oppWickRatio = oppWick / h1Total;
      const oppWickPct = (oppWick / h1c.low) * 100;
      if (h1RangePct >= h1OppMinRange && oppWickRatio >= 0.45 && oppWickPct >= h1OppMinWickPct) {
        features['wick_rejection'] = 'OPPOSING_WICK_TRAP';
        break;
      }
    }
  }

  // 4c. Realtime Volume Kinematics (nổ volume đột biến M15/H1 — đồng bộ bot-h4)
  if (m15VolRatio !== null || h1VolRatio !== null) {
    if ((m15VolRatio !== null && m15VolRatio >= 3.0) || (h1VolRatio !== null && h1VolRatio >= 2.5)) {
      features['realtime_volume'] = 'VOL_BURST_DANGER';
    } else if (m15VolRatio !== null && m15VolRatio >= 1.8) {
      features['realtime_volume'] = 'VOL_SURGE';
    } else if (m15VolRatio !== null && m15VolRatio >= 0.7) {
      features['realtime_volume'] = 'VOL_STABLE';
    } else if (m15VolRatio !== null && m15VolRatio > 0) {
      features['realtime_volume'] = 'VOL_DRY';
    } else {
      features['realtime_volume'] = 'VOL_STABLE';
    }
  }

  // 5. Pre-Entry Bounce (Độ cũ của cú nảy — chuẩn hóa thích ứng theo độ rộng SL của đòn bẩy x2-x3, đồng bộ bot-h4)
  const preBounce = parseFloat(marketContext?.preEntryBouncePct ?? sig?.preEntryBouncePct ?? 0);
  const slPctForBounce = parseFloat(sig?.slPct ?? marketContext?.slPct ?? 0);
  const staleHighTh = Math.max(1.5, slPctForBounce > 0 ? slPctForBounce * 0.45 : 0);
  const staleExtremeTh = Math.max(3.0, slPctForBounce > 0 ? slPctForBounce * 0.85 : 0);
  if (preBounce >= staleExtremeTh) features['pre_entry_bounce'] = 'BOUNCE_STALE_EXTREME';
  else if (preBounce >= staleHighTh) features['pre_entry_bounce'] = 'BOUNCE_STALE_HIGH';
  else features['pre_entry_bounce'] = 'BOUNCE_FRESH';

  // 6. Biến tốc BTC Flash Guard 180s (Tách 2 cấp MODERATE vs SEVERE, miễn trừ Vàng/Hàng hóa)
  const btcFlash = marketContext?.btcFlash;
  const cleanSymFlash = String(sig?.symbol || marketContext?.symbol || '').toUpperCase().replace(/USDT$/i, '');
  const isBtcFlashExempt = ['PAXG', 'XAU', 'XAG'].includes(cleanSymFlash);
  const flashSeverity = marketContext?.btcFlashSeverity || 'SEVERE';
  if (!isBtcFlashExempt && btcFlash === 'FLASH_DUMP' && isLong) {
    features['btc_flash'] = flashSeverity === 'MODERATE' ? 'BTC_FLASH_DUMP_MODERATE' : 'BTC_FLASH_DUMP_ACTIVE';
  } else if (!isBtcFlashExempt && btcFlash === 'FLASH_PUMP' && !isLong) {
    features['btc_flash'] = flashSeverity === 'MODERATE' ? 'BTC_FLASH_PUMP_MODERATE' : 'BTC_FLASH_PUMP_ACTIVE';
  } else {
    features['btc_flash'] = 'BTC_FLASH_NORMAL';
  }

  // 7. Spread Slippage Guard (Thanh khoản 0ms + nới sàn theo tickSize + nới Lowcap cho Maker LIMIT SL rộng / đòn bẩy x2-x3)
  if (typeof marketContext?.spreadPct === 'number' && marketContext.spreadPct > 0) {
    const isWideSlOrLowLevSpread = (slPct >= 3.0) || (leverage > 0 && leverage <= 4);
    let dangerTh  = rank <= 50 ? 0.040 : (rank <= 150 ? 0.060 : (isWideSlOrLowLevSpread ? 0.150 : 0.080));
    let cautionTh = rank <= 50 ? 0.025 : (rank <= 150 ? 0.035 : (isWideSlOrLowLevSpread ? 0.080 : 0.045));
    const tickSize = parseFloat(marketContext?.tickSize || sig?.tickSize || 0);
    if (tickSize > 0 && targetLevel > 0) {
      const minTickSpreadPct = (tickSize / targetLevel) * 100;
      dangerTh  = Math.max(dangerTh, Math.min(0.25, minTickSpreadPct * 3.5));
      cautionTh = Math.max(cautionTh, Math.min(0.15, minTickSpreadPct * 2.0));
    }
    if (marketContext.spreadPct > dangerTh) features['spread_slippage'] = 'SPREAD_WIDE_DANGER';
    else if (marketContext.spreadPct > cautionTh) features['spread_slippage'] = 'SPREAD_MEDIUM_CAUTION';
    else features['spread_slippage'] = 'SPREAD_TIGHT_SAFE';
  }

  // 8. Orderbook Wall L2
  const wall = marketContext?.orderbookWall;
  if (wall === 'OPPOSING_BLOCK' || wall === 'WALL_OPPOSING_BLOCK') {
    features['orderbook_wall'] = 'WALL_OPPOSING_BLOCK';
  } else if (wall === 'SUPPORT_SHIELD' || wall === 'WALL_SUPPORT_SHIELD') {
    features['orderbook_wall'] = 'WALL_SUPPORT_SHIELD';
  } else if (wall === 'CLEAR' || wall === 'WALL_CLEAR_PATH') {
    features['orderbook_wall'] = 'WALL_CLEAR_PATH';
  }

  // 9. Multi-Factor Risk Interactions (Chốt chặn rủi ro kép đồng bộ bot-h4)
  const isVolDanger = features['h1_volatility'] === 'H1_VOLATILE_DANGER' ||
    features['h1_volatility'] === 'H1_EXTREME_STORM_PUMP_DUMP' ||
    features['m15_volatility'] === 'M15_VOLATILE_DANGER' ||
    features['m15_volatility'] === 'M15_EXTREME_STORM';
  const isCounterTrain = features['candle_momentum'] === 'MOMENTUM_COUNTER_PUMP_TRAIN' ||
    features['candle_momentum'] === 'MOMENTUM_COUNTER_DUMP_TRAIN';
  // Chỉ coi là bão BTC Flash nặng (SEVERE) khi kết hợp với BOUNCE_STALE_HIGH (đồng bộ bot-h4, không phạt nặng mức MODERATE)
  const isBtcFlashActive = features['btc_flash'] === 'BTC_FLASH_DUMP_ACTIVE' ||
    features['btc_flash'] === 'BTC_FLASH_PUMP_ACTIVE';

  if (features['pre_entry_bounce'] === 'BOUNCE_STALE_EXTREME' ||
      (features['pre_entry_bounce'] === 'BOUNCE_STALE_HIGH' && isBtcFlashActive)) {
    features['risk_interaction'] = 'INTERACTION_STALE_BOUNCE_RUNAWAY';
  } else if (isVolDanger && isCounterTrain) {
    features['risk_interaction'] = 'INTERACTION_HIGH_VOLATILITY_WEAK_SETUP';
  } else if (features['puncture_interaction'] === 'INTERACTION_H1_M15_PUNCTURED') {
    features['risk_interaction'] = 'INTERACTION_PUNCTURE_RUNAWAY';
  } else {
    features['risk_interaction'] = 'INTERACTION_BALANCED';
  }

  return features;
}

/**
 * Thẩm định tín hiệu giao dịch bằng mô hình Bayes từ ai_rule_config.json
 * @param {Object} sig - { symbol, signal, targetLevel, score, scoreReasons }
 * @param {Object} marketContext - { candleH1, candleM15, btcFlash, orderbookWall, spreadPct, preEntryBouncePct }
 */
function evaluateSignal(sig, marketContext = null) {
  const mode = (process.env.AI_GATEKEEPER_MODE || 'LOCAL').toUpperCase();

  if (mode === 'DISABLED') {
    return {
      isApproved: true,
      winProbability: 0.70,
      confidenceScore: sig.score || 7.0,
      reason: 'GATEKEEPER_DISABLED (Thuần định lượng Confluence Scorer)',
      mode: 'DISABLED'
    };
  }

  if (!_modelConfig) {
    loadModel();
  } else {
    checkModelHotReload();
  }

  const priorWin = _modelConfig?.priorWinProb || 0.565;
  const weights  = _modelConfig?.featureWeights || {};
  const riskPenalties = _modelConfig?.riskPenaltyProfile || {};

  // Trọng số dự phòng nạp trực tiếp từ riskPenaltyProfile của mô hình AI
  const dynamicModifiers = {
    'h1_volatility:H1_EXTREME_STORM_PUMP_DUMP': riskPenalties.h1ExtremeStormRaw ?? 0.60,
    'h1_volatility:H1_VOLATILE_DANGER': 0.75,
    'm15_volatility:M15_EXTREME_STORM': riskPenalties.m15ExtremeStormRaw ?? 0.60,
    'm15_volatility:M15_VOLATILE_DANGER': 0.75,
    'h1_candle_geometry:H1_PUNCTURED_DEEP': 0.22,
    'h1_candle_geometry:H1_PUNCTURED_LIGHT': 0.60,
    'h1_candle_geometry:H1_REJECT_PINBAR': 1.20,
    'h1_candle_geometry:H1_HOLD_OR_HOVER': 1.00,
    'm15_candle_geometry:M15_PUNCTURED_DEEP': 0.40,
    'm15_candle_geometry:M15_PUNCTURED_LIGHT': 0.55,
    'm15_candle_geometry:M15_REJECT_PINBAR': 1.15,
    'm15_candle_geometry:M15_HOLD_OR_HOVER': 1.00,
    'puncture_interaction:INTERACTION_H1_M15_PUNCTURED': 0.32,
    'puncture_interaction:INTERACTION_H1_PUNCTURED_DEEP': 0.22,
    'puncture_interaction:INTERACTION_M15_PUNCTURED_DEEP': 0.40,
    'puncture_interaction:INTERACTION_PUNCTURE_NORMAL': 1.00,
    'candle_momentum:MOMENTUM_COUNTER_PUMP_TRAIN': 0.55,
    'candle_momentum:MOMENTUM_COUNTER_DUMP_TRAIN': 0.55,
    'candle_momentum:MOMENTUM_NORMAL': 1.00,
    'candle_shape:CANDLE_PINBAR_HAMMER': 1.15,
    'candle_shape:CANDLE_PINBAR_SHOOTING': 1.15,
    'candle_shape:CANDLE_MARUBOZU_DUMP': 0.45,
    'candle_shape:CANDLE_MARUBOZU_PUMP': 0.45,
    'candle_shape:CANDLE_NORMAL': 1.00,
    'wick_rejection:OPPOSING_WICK_TRAP': riskPenalties.opposingWickTrap ?? 0.45,
    'realtime_volume:VOL_BURST_DANGER': 0.70,
    'realtime_volume:VOL_SURGE': 0.95,
    'realtime_volume:VOL_STABLE': 1.05,
    'realtime_volume:VOL_DRY': 1.00,
    'pre_entry_bounce:BOUNCE_STALE_EXTREME': 0.45,
    'pre_entry_bounce:BOUNCE_STALE_HIGH': 0.90,
    'pre_entry_bounce:BOUNCE_FRESH': 1.00,
    'btc_flash:BTC_FLASH_DUMP_ACTIVE': riskPenalties.btcFlashOpposing ?? 0.35,
    'btc_flash:BTC_FLASH_PUMP_ACTIVE': riskPenalties.btcFlashOpposing ?? 0.35,
    'btc_flash:BTC_FLASH_DUMP_MODERATE': 0.78,
    'btc_flash:BTC_FLASH_PUMP_MODERATE': 0.78,
    'btc_flash:BTC_FLASH_NORMAL': 1.00,
    'spread_slippage:SPREAD_WIDE_DANGER': riskPenalties.spreadWide ?? 0.20,
    'spread_slippage:SPREAD_MEDIUM_CAUTION': 0.95,
    'spread_slippage:SPREAD_TIGHT_SAFE': 1.05,
    'orderbook_wall:WALL_OPPOSING_BLOCK': riskPenalties.wallOpposingBlock ?? 0.35,
    'orderbook_wall:WALL_SUPPORT_SHIELD': 1.12,
    'orderbook_wall:WALL_CLEAR_PATH': 1.00,
    'risk_interaction:INTERACTION_STALE_BOUNCE_RUNAWAY': 0.45,
    'risk_interaction:INTERACTION_HIGH_VOLATILITY_WEAK_SETUP': 0.50,
    'risk_interaction:INTERACTION_PUNCTURE_RUNAWAY': 0.35,
    'risk_interaction:INTERACTION_BALANCED': 1.00,
    'economic_calendar:CALENDAR_RED_DANGER': 0.10,
  };

  const features = extractGatekeeperFeatures(sig, marketContext || {});

  // 🛡️ ECONOMIC CALENDAR BLACKOUT (±30p tin đỏ Mỹ CPI/FOMC/NFP — tái sử dụng lịch 2025-2027 dùng chung với bot-h4)
  const ecoDisabled = process.env.DISABLE_ECONOMIC_BLACKOUT === 'true';
  let ecoCheck = { isBlackout: false, eventName: null };
  if (!ecoDisabled) {
    if (typeof marketContext?.isEconomicBlackout === 'boolean') {
      ecoCheck = { isBlackout: marketContext.isEconomicBlackout, eventName: marketContext.economicEventName || 'US Red News' };
    } else if (_economicCalendar && typeof _economicCalendar.checkEconomicBlackout === 'function') {
      try {
        const resEco = _economicCalendar.checkEconomicBlackout(marketContext?.nowMs);
        if (resEco && resEco.isBlackout) {
          ecoCheck = { isBlackout: true, eventName: resEco.eventName || resEco.reason || 'US Red News' };
        }
      } catch (_) {}
    }
  }
  const isEconomicRedCondition = Boolean(ecoCheck.isBlackout);
  if (isEconomicRedCondition) {
    features['economic_calendar'] = 'CALENDAR_RED_DANGER';
  }

  // 🛡️ DOUBLE-COUNTING PREVENTION (Khử phạt kép chồng chéo đồng bộ bot-h4)
  const skip = new Map();
  const riskInteraction = features['risk_interaction'];
  if (riskInteraction === 'INTERACTION_STALE_BOUNCE_RUNAWAY') {
    skip.set('pre_entry_bounce', riskInteraction);
  } else if (riskInteraction === 'INTERACTION_PUNCTURE_RUNAWAY') {
    skip.set('puncture_interaction', riskInteraction);
    skip.set('h1_candle_geometry', riskInteraction);
    skip.set('m15_candle_geometry', riskInteraction);
    skip.set('candle_shape', riskInteraction);
  } else if (riskInteraction === 'INTERACTION_HIGH_VOLATILITY_WEAK_SETUP') {
    // Volatility + Counter-train đã được gom vào interaction -> tránh nhân phạt 3 lần
    skip.set('m15_volatility', riskInteraction);
    skip.set('candle_momentum', riskInteraction);
  }

  if (features['puncture_interaction'] && features['puncture_interaction'] !== 'INTERACTION_PUNCTURE_NORMAL' && !skip.has('puncture_interaction')) {
    skip.set('h1_candle_geometry', features['puncture_interaction']);
    skip.set('m15_candle_geometry', features['puncture_interaction']);
    skip.set('candle_shape', features['puncture_interaction']);
  }

  // Khử trùng lặp Pinbar H1 / M15 / candle_shape (H1 > M15 > nến đơn, đồng bộ bot-h4)
  const isH1Pinbar = features['h1_candle_geometry'] === 'H1_REJECT_PINBAR';
  const isM15Pinbar = features['m15_candle_geometry'] === 'M15_REJECT_PINBAR';
  const isShapePinbar = features['candle_shape'] === 'CANDLE_PINBAR_HAMMER' || features['candle_shape'] === 'CANDLE_PINBAR_SHOOTING';
  if (isH1Pinbar) {
    if (isM15Pinbar) skip.set('m15_candle_geometry', 'H1_REJECT_PINBAR');
    if (isShapePinbar) skip.set('candle_shape', 'H1_REJECT_PINBAR');
  } else if (isM15Pinbar && isShapePinbar) {
    skip.set('candle_shape', 'M15_REJECT_PINBAR');
  }

  // Khử trùng lặp bão biến động H1 & M15
  if (features['h1_volatility'] === 'H1_EXTREME_STORM_PUMP_DUMP' || features['h1_volatility'] === 'H1_VOLATILE_DANGER') {
    if (features['m15_volatility'] === 'M15_EXTREME_STORM' || features['m15_volatility'] === 'M15_VOLATILE_DANGER') {
      skip.set('m15_volatility', features['h1_volatility']);
    }
  }

  // 🛡️ Phát hiện tâm bão đang lao dốc & rủi ro cấu trúc nghiêm trọng (đồng bộ bot-h4)
  const isLongSig = (sig.signal === 'LONG' || sig.signal === 'BUY');
  const isRunaway = isLongSig
    ? (features['candle_shape'] === 'CANDLE_MARUBOZU_DUMP')
    : (features['candle_shape'] === 'CANDLE_MARUBOZU_PUMP');
  const isM15PuncturedDeep = features['m15_candle_geometry'] === 'M15_PUNCTURED_DEEP';
  const isM15ExtremeStorm = features['m15_volatility'] === 'M15_EXTREME_STORM';
  const isM15Storm = features['m15_volatility'] === 'M15_VOLATILE_DANGER' || isM15ExtremeStorm;
  const isVolBurst = features['realtime_volume'] === 'VOL_BURST_DANGER';
  // Chỉ coi là bão tấn công M15 khi là M15_EXTREME_STORM (đồng bộ bot-h4, tránh M15_VOLATILE_DANGER kéo sập domino)
  const isActiveStormAttack = isRunaway || isM15PuncturedDeep || isM15ExtremeStorm || isVolBurst;
  const isVolDangerCritical = (features['h1_volatility'] === 'H1_VOLATILE_DANGER' && isActiveStormAttack) ||
    features['h1_volatility'] === 'H1_EXTREME_STORM_PUMP_DUMP';
  const hasCriticalRisk = isVolDangerCritical ||
    riskInteraction === 'INTERACTION_STALE_BOUNCE_RUNAWAY' ||
    riskInteraction === 'INTERACTION_HIGH_VOLATILITY_WEAK_SETUP' ||
    riskInteraction === 'INTERACTION_PUNCTURE_RUNAWAY' ||
    features['puncture_interaction'] === 'INTERACTION_H1_M15_PUNCTURED';

  const spreadWideMult = riskPenalties.spreadWide ?? 0.20;
  const wallBlockMult  = riskPenalties.wallOpposingBlock ?? 0.35;

  // Chế độ lệnh Swing / Đòn bẩy thấp (2x-4x hoặc SL >= 3%): khung cầm lệnh nhiều giờ (đồng bộ bot-h4)
  const guardSlPct = parseFloat(sig?.slPct ?? marketContext?.slPct ?? 0);
  const guardLev = parseFloat(sig?.leverage ?? marketContext?.leverage ?? 0);
  const isWideSlOrLowLev = (guardSlPct >= 3.0) || (guardLev > 0 && guardLev <= 4);
  const isH1Holding = features['h1_candle_geometry'] === 'H1_HOLD_OR_HOVER' ||
    features['h1_candle_geometry'] === 'H1_REJECT_PINBAR' ||
    !features['h1_candle_geometry'];
  const isCounterTrainSig = features['candle_momentum'] === 'MOMENTUM_COUNTER_PUMP_TRAIN' ||
    features['candle_momentum'] === 'MOMENTUM_COUNTER_DUMP_TRAIN';

  let combinedMultiplier = 1.0;
  const keyFactors = [];
  const penaltyFactors = [];
  const boostFactors = [];

  for (const [cat, val] of Object.entries(features)) {
    if (skip.has(cat)) continue;

    const key = `${cat}:${val}`;
    let mult = 1.0;

    // Ưu tiên 1: Trọng số đã huấn luyện từ data/ai_rule_config.json (featureWeights)
    // Ngoại lệ: btc_flash / orderbook_wall / spread_slippage / economic_calendar ưu tiên mức phạt an toàn cố định
    const useProfileFirst = (cat === 'btc_flash' || cat === 'spread_slippage' || cat === 'orderbook_wall' || cat === 'economic_calendar');
    if (!useProfileFirst && weights[key] && typeof weights[key].multiplier === 'number') {
      mult = weights[key].multiplier;
    } else if (dynamicModifiers[key] !== undefined) {
      mult = dynamicModifiers[key];
    } else if (weights[key] && typeof weights[key].multiplier === 'number') {
      mult = weights[key].multiplier;
    }

    // 🎯 Baseline Anchoring: Trạng thái bình thường / chuẩn mực không bao giờ bị hạ dưới 1.00
    const isBaselineNormal = val.endsWith('_NORMAL') ||
      val.endsWith('_NEUTRAL') ||
      val.endsWith('_BALANCED') ||
      val.endsWith('_SAFE') ||
      val === 'H1_HOLD_OR_HOVER' ||
      val === 'M15_HOLD_OR_HOVER' ||
      val === 'BOUNCE_FRESH' ||
      val === 'WALL_CLEAR_PATH';
    if (isBaselineNormal && mult < 1.00) {
      mult = 1.00;
    }

    // 🛡️ SANITY GUARDS (Đồng bộ bot-h4):
    // 1. Trần thưởng an toàn cho Pinbar (H1 tối đa x1.30; ở đòn bẩy 2x-4x / SL rộng, M15 Pinbar chỉ thưởng nhẹ tối đa x1.05)
    if (cat === 'h1_candle_geometry' && val === 'H1_REJECT_PINBAR') {
      mult = Math.min(mult, 1.30);
    } else if (cat === 'm15_candle_geometry' && val === 'M15_REJECT_PINBAR') {
      mult = Math.min(mult, isWideSlOrLowLev ? 1.05 : 1.20);
    } else if (cat === 'candle_shape' && (val === 'CANDLE_PINBAR_HAMMER' || val === 'CANDLE_PINBAR_SHOOTING')) {
      mult = Math.min(mult, isWideSlOrLowLev ? 1.05 : 1.15);
    }
    // 1b. Nhóm 2 (M15): M15 đâm lụt đơn lẻ khi H1 vẫn giữ mốc -> giảm phạt; bẫy râu ngược M15 -> nới nhẹ ở SL rộng / đòn bẩy thấp
    if (isWideSlOrLowLev && isH1Holding) {
      if ((cat === 'puncture_interaction' && val === 'INTERACTION_M15_PUNCTURED_DEEP') ||
          (cat === 'm15_candle_geometry' && val === 'M15_PUNCTURED_DEEP')) {
        mult = Math.max(mult, 0.80);
      } else if (cat === 'm15_candle_geometry' && val === 'M15_PUNCTURED_LIGHT') {
        mult = Math.max(mult, 0.88);
      } else if (cat === 'candle_shape' && (val === 'CANDLE_MARUBOZU_DUMP' || val === 'CANDLE_MARUBOZU_PUMP') &&
                 !isCounterTrainSig && features['h1_volatility'] !== 'H1_EXTREME_STORM_PUMP_DUMP') {
        mult = Math.max(mult, 0.72); // M15 Marubozu đơn lẻ khi H1 giữ mốc & SL rộng (2x-4x) -> phạt -28% thay vì -55%
      } else if (cat === 'm15_volatility' && val === 'M15_VOLATILE_DANGER' && !isRunaway && !isCounterTrainSig) {
        mult = Math.max(mult, 0.85); // Đồng bộ bot-h4: SL rộng (2x-4x) + H1 giữ mốc -> chỉ cảnh báo -15%
      }
    }
    // 1b2. Nhóm 2b (H1 Puncture khi kèo sạch trên cấu hình SL rộng / 2x-4x — đồng bộ bot-h4):
    // - H1_PUNCTURED_LIGHT (case XLM): chớm lụt nhẹ khi M15/vol sạch -> phạt tối đa -22% (x0.78) thay vì -46%
    // - INTERACTION_H1_PUNCTURED_DEEP (case BLUAI): H1 trước lụt sâu nhưng M15 đã bình ổn & không bão/vol nổ -> nâng sàn x0.65 thay vì x0.40
    const isCleanForH1Puncture = !isRunaway && !isCounterTrainSig && !isM15PuncturedDeep && !isM15Storm &&
      features['h1_volatility'] !== 'H1_EXTREME_STORM_PUMP_DUMP' &&
      features['h1_volatility'] !== 'H1_VOLATILE_DANGER' &&
      features['realtime_volume'] !== 'VOL_BURST_DANGER' &&
      features['h1_volume_burst'] !== 'H1_VOL_BURST_DANGER' &&
      features['wick_rejection'] !== 'OPPOSING_WICK_TRAP';
    if (isWideSlOrLowLev && isCleanForH1Puncture) {
      if (cat === 'h1_candle_geometry' && val === 'H1_PUNCTURED_LIGHT') {
        mult = Math.max(mult, 0.78);
      } else if ((cat === 'puncture_interaction' && val === 'INTERACTION_H1_PUNCTURED_DEEP') ||
                 (cat === 'h1_candle_geometry' && val === 'H1_PUNCTURED_DEEP')) {
        mult = Math.max(mult, 0.65);
      }
    }
    if (cat === 'wick_rejection' && val === 'OPPOSING_WICK_TRAP' && isWideSlOrLowLev && features['h1_candle_geometry'] !== 'H1_PUNCTURED_DEEP') {
      mult = Math.max(mult, 0.78);
    }
    // 1c. Nhóm 1 (Sub-5m): BTC Flash 3 phút giảm phạt ở SL rộng / đòn bẩy thấp khi nến sạch (không tử hình -65% lệnh Maker LIMIT đón râu)
    if (cat === 'btc_flash' && isWideSlOrLowLev) {
      if (val === 'BTC_FLASH_DUMP_ACTIVE' || val === 'BTC_FLASH_PUMP_ACTIVE') {
        if (!isRunaway && features['h1_candle_geometry'] !== 'H1_PUNCTURED_DEEP' && !isCounterTrainSig) {
          mult = Math.max(mult, 0.80);
        } else {
          mult = Math.min(mult, 0.40);
        }
      } else if (val === 'BTC_FLASH_DUMP_MODERATE' || val === 'BTC_FLASH_PUMP_MODERATE') {
        mult = Math.max(mult, 0.90);
      }
    }
    // 2. Khi dính rủi ro cấu trúc nặng (bão, stale bounce runaway, puncture runaway), không cho điểm thưởng lấp liếm rủi ro
    if (hasCriticalRisk) {
      if (['realtime_volume', 'candle_shape', 'm15_candle_geometry', 'pre_entry_bounce', 'h1_candle_geometry'].includes(cat)) {
        mult = Math.min(1.00, mult);
      }
      if (isVolDangerCritical && mult > 1.00) {
        mult = Math.min(1.00, mult);
      }
    }
    // 3. Phân hóa VOL_BURST_DANGER theo cấu trúc nến & độ rộng SL/đòn bẩy (x2-x3, SL >= 3%):
    // Nếu nến sạch (không đâm thủng, không Marubozu, không xe lửa) + SL rộng/đòn bẩy thấp -> nổ vol hấp thụ, giảm phạt về x0.92
    if (cat === 'realtime_volume' && val === 'VOL_BURST_DANGER') {
      const volSlPct = parseFloat(sig?.slPct ?? marketContext?.slPct ?? 0);
      const volLev = parseFloat(sig?.leverage ?? marketContext?.leverage ?? 0);
      const isWideSlOrLowLev = (volSlPct >= 3.0) || (volLev > 0 && volLev <= 4);
      const isCleanCandle = !isRunaway && !isM15PuncturedDeep && !isM15Storm &&
        features['h1_candle_geometry'] !== 'H1_PUNCTURED_DEEP' &&
        features['candle_momentum'] !== 'MOMENTUM_COUNTER_PUMP_TRAIN' &&
        features['candle_momentum'] !== 'MOMENTUM_COUNTER_DUMP_TRAIN';
      if (isWideSlOrLowLev && isCleanCandle) {
        mult = Math.max(mult, 0.92);
      } else if (!isCleanCandle) {
        mult = Math.min(mult, 0.70);
      }
    }
    if (cat === 'h1_volume_burst' && val === 'H1_VOL_BURST_DANGER') {
      const isCleanCandleForH1Vol = !isRunaway && !isM15PuncturedDeep && !isM15Storm &&
        features['h1_candle_geometry'] !== 'H1_PUNCTURED_DEEP' &&
        !isCounterTrainSig;
      if (isWideSlOrLowLev && isCleanCandleForH1Vol) {
        mult = Math.max(mult, 0.95); // Đồng bộ bot-h4: SL rộng + nến sạch -> giảm phạt H1 volume burst về x0.95
      }
    }
    // 4. Khóa trần phạt cho rủi ro thanh khoản cực đoan
    if (cat === 'spread_slippage' && val === 'SPREAD_WIDE_DANGER') {
      mult = Math.min(mult, spreadWideMult);
    }
    if (cat === 'orderbook_wall' && val === 'WALL_OPPOSING_BLOCK') {
      if (isWideSlOrLowLev) {
        mult = Math.max(mult, 0.90); // Tường L2 tức thời chỉ tồn tại vài phút, không tử hình lệnh TP nhiều giờ
      } else {
        mult = Math.min(mult, wallBlockMult);
      }
    }

    if (Math.abs(mult - 1.0) >= 0.02) {
      combinedMultiplier *= mult;
      const pctDiff = Math.round((mult - 1) * 100);
      const label = `${val} (${pctDiff >= 0 ? '+' : ''}${pctDiff}%)`;
      keyFactors.push(label);
      if (pctDiff < 0) penaltyFactors.push(label);
      else boostFactors.push(label);
    }
  }

  // Tính xác suất thắng Bayes (kẹp an toàn [5%, 95%] đồng bộ bot-h4)
  const priorOdds = priorWin / (1 - priorWin);
  const posteriorOdds = priorOdds * combinedMultiplier;
  const winProbability = Math.max(0.05, Math.min(0.95, posteriorOdds / (1 + posteriorOdds)));

  // ── NẠP NGƯỠNG TỐI ƯU DO AI TỰ HỌC (đồng bộ bot-h4, không ép cứng) ──
  const optimalTh = _modelConfig?.optimalThresholds || {};
  const rawThreshold = typeof optimalTh.uniform === 'number'
    ? optimalTh.uniform
    : (typeof optimalTh.top150 === 'number'
      ? optimalTh.top150
      : (_modelConfig?.thresholdApprovalPct ?? 48.0));
  const approvalThreshold = rawThreshold > 1 ? (rawThreshold / 100) : rawThreshold;
  const approvalThresholdPct = parseFloat((approvalThreshold * 100).toFixed(1));

  // 🎯 CỔNG LỢI NHUẬN KỲ VỌNG RÒNG (NET EV SAU PHÍ & TRƯỢT GIÁ)
  const roundtripCostPct = parseFloat(process.env.ROUNDTRIP_FEE_SLIPPAGE_PCT || '0.12');
  const effSlPct = (typeof sig?.slPct === 'number' && sig.slPct > 0)
    ? sig.slPct
    : (typeof marketContext?.slPct === 'number' && marketContext.slPct > 0 ? marketContext.slPct : 2.0);
  const effTpPct = (typeof sig?.tpPct === 'number' && sig.tpPct > 0)
    ? sig.tpPct
    : (typeof marketContext?.tpPct === 'number' && marketContext.tpPct > 0 ? marketContext.tpPct : effSlPct * 1.5);
  const effLev = Math.max(1, parseFloat(sig?.leverage || marketContext?.leverage || 5));
  const feeRoi = roundtripCostPct * effLev;
  const netTpRoi = Math.max(0.5, (effTpPct * effLev) - feeRoi);
  const netSlRoi = (effSlPct * effLev) + feeRoi;
  const netEvRoi = (winProbability * netTpRoi) - ((1 - winProbability) * netSlRoi);
  const envMinEv = process.env.MIN_NET_EV_ROI;
  const learnedMinEv = typeof optimalTh.minExpectedEvRoi === 'number' ? optimalTh.minExpectedEvRoi : 0.5;
  const minNetEvRoi = (envMinEv !== undefined && envMinEv !== '') ? parseFloat(envMinEv) : learnedMinEv;

  // Làm tròn 1 chữ số thập phân trước khi so ngưỡng (đồng bộ bot-h4 — tránh lỗi ranh giới 46.97% hiển thị "47.0% < 47.0%")
  const winProbPct = parseFloat((winProbability * 100).toFixed(1));
  const isWinProbOk = winProbPct >= approvalThresholdPct;
  const isEvOk = netEvRoi >= minNetEvRoi;
  const isStandardApproved = isWinProbOk && isEvOk;

  // ── LÀN CẬN BIÊN (BORDERLINE CLEAN-STRUCTURE HIGH-R:R LANE) ──
  // Đồng bộ 100% bot-h4: chỉ mở khi kèo sạch mọi bão nến/đâm thủng/râu ngược/spread/tường L2/BTC Flash SEVERE,
  // R:R cao (>= 1.80 khi WinProb >= 38%, >= 2.00 khi 35% <= WinProb < 38%), NetEV >= minNetEvRoi,
  // Confluence mạnh, và WinProb trong [max(35%, threshold - 5%), threshold).
  // Không cắt TP về 1.5R khi WinProb < 42% (bảo toàn EV dương toán học).
  const enableBorderline = process.env.ENABLE_BORDERLINE_LANE !== 'false';
  const borderlineMinProbPct = Math.max(
    parseFloat(process.env.BORDERLINE_MIN_WINPROB || '35.0'),
    approvalThresholdPct - parseFloat(process.env.BORDERLINE_MAX_GAP_PCT || '5.0')
  );
  const borderlineBaseRr = parseFloat(process.env.BORDERLINE_MIN_RR || '1.80');
  const borderlineMinRr = (winProbPct < 38.0) ? Math.max(borderlineBaseRr, 2.00) : borderlineBaseRr;
  const rrRatio = effSlPct > 0 ? (effTpPct / effSlPct) : 1.0;
  const coinRank = parseInt(sig?.marketCapRank || marketContext?.rank || 100, 10);
  const borderlineMinScore = (coinRank <= 50) ? 7.0 : 8.0;
  const isScoreStrong = (typeof sig?.score === 'number') ? (sig.score >= borderlineMinScore) : true;

  const hasAnyVolatilityStorm =
    features['h1_volatility'] === 'H1_EXTREME_STORM_PUMP_DUMP' ||
    features['h1_volatility'] === 'H1_VOLATILE_DANGER' ||
    features['m15_volatility'] === 'M15_EXTREME_STORM' ||
    features['m15_volatility'] === 'M15_VOLATILE_DANGER';
  const hasAnyPunctureOrTrain =
    features['h1_candle_geometry'] === 'H1_PUNCTURED_DEEP' ||
    features['m15_candle_geometry'] === 'M15_PUNCTURED_DEEP' ||
    (features['puncture_interaction'] && features['puncture_interaction'] !== 'INTERACTION_PUNCTURE_NORMAL') ||
    (features['risk_interaction'] && features['risk_interaction'] !== 'INTERACTION_BALANCED') ||
    features['candle_momentum'] === 'MOMENTUM_COUNTER_PUMP_TRAIN' ||
    features['candle_momentum'] === 'MOMENTUM_COUNTER_DUMP_TRAIN' ||
    isRunaway;
  const isBtcFlashSevere =
    features['btc_flash'] === 'BTC_FLASH_DUMP_ACTIVE' ||
    features['btc_flash'] === 'BTC_FLASH_PUMP_ACTIVE';
  const hasBlockingRiskForBorderline =
    hasCriticalRisk ||
    isEconomicRedCondition ||
    hasAnyVolatilityStorm ||
    hasAnyPunctureOrTrain ||
    isBtcFlashSevere ||
    features['wick_rejection'] === 'OPPOSING_WICK_TRAP' ||
    features['spread_slippage'] === 'SPREAD_WIDE_DANGER' ||
    (!isWideSlOrLowLev && features['orderbook_wall'] === 'WALL_OPPOSING_BLOCK');

  const isBorderlineApproved = Boolean(
    enableBorderline &&
    !isStandardApproved &&
    winProbPct >= borderlineMinProbPct &&
    winProbPct < approvalThresholdPct &&
    rrRatio >= borderlineMinRr &&
    isEvOk &&
    isScoreStrong &&
    !hasBlockingRiskForBorderline
  );

  const isApproved = isStandardApproved || isBorderlineApproved;
  const recommendedTpRatio = (isBorderlineApproved && winProbPct >= 42.0) ? 1.50 : null;

  const vetoDetailParts = [];
  if (penaltyFactors.length > 0) vetoDetailParts.push(`Vi phạm: ${penaltyFactors.join(', ')}`);
  if (boostFactors.length > 0) vetoDetailParts.push(`Hỗ trợ: ${boostFactors.join(', ')}`);
  const vetoDetailStr = vetoDetailParts.length > 0 ? vetoDetailParts.join(' | ') : (keyFactors.join(', ') || 'Prior thấp dưới ngưỡng AI');

  const borderlineTpTag = recommendedTpRatio ? `TP ${recommendedTpRatio.toFixed(1)}R` : `Giữ TP gốc ${rrRatio.toFixed(2)}R`;
  const reason = isStandardApproved
    ? `Duyệt lệnh (WinProb ${winProbPct.toFixed(1)}% >= ${approvalThresholdPct.toFixed(1)}%, NetEV +${netEvRoi.toFixed(2)}% ROI) | Yếu tố: ${keyFactors.join(', ') || 'Cấu trúc ổn định'}`
    : (isBorderlineApproved
      ? `[BORDERLINE LANE | Full Margin | ${borderlineTpTag}] WinProb ${winProbPct.toFixed(1)}% (ngưỡng chuẩn ${approvalThresholdPct.toFixed(1)}%) | R:R gốc ${rrRatio.toFixed(2)}:1 >= ${borderlineMinRr.toFixed(2)} & NetEV +${netEvRoi.toFixed(2)}% ROI — Cấu trúc sạch | Yếu tố: ${keyFactors.join(', ') || 'Cấu trúc ổn định'}`
      : (!isWinProbOk
        ? `VETO từ chối (WinProb ${winProbPct.toFixed(1)}% < ${approvalThresholdPct.toFixed(1)}%) | ${vetoDetailStr}`
        : `VETO NetEV thấp (WinProb ${winProbPct.toFixed(1)}%, NetEV ${netEvRoi.toFixed(2)}% < +${minNetEvRoi.toFixed(2)}% ROI sau phí) | Yếu tố: ${keyFactors.join(', ') || 'R:R không bù phí'}`));

  return {
    isApproved,
    isBorderlineApproved,
    recommendedTpRatio,
    winProbability: parseFloat(winProbability.toFixed(3)),
    approvalThresholdPct,
    expectedValueRoi: parseFloat(netEvRoi.toFixed(2)),
    confidenceScore: sig.score || 7.0,
    multiplier: parseFloat(combinedMultiplier.toFixed(2)),
    keyFactors,
    features,
    riskInteraction,
    modelVersion: _modelConfig?.version || 'default',
    totalSamples: _modelConfig?.totalSamples || 0,
    reason,
    mode: 'LOCAL'
  };
}

module.exports = {
  evaluateSignal,
  extractGatekeeperFeatures,
  classifyCandleGeometry,
  loadModel,
  checkModelHotReload
};
