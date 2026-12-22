'use strict';

const fs = require('fs');
const path = require('path');
const { log } = require('./_logger');
const { classifyCandleGeometry, getStep } = require('./core');
const { checkEconomicBlackout } = require('../trader/economicCalendar');

const { execFile } = require('child_process');

const MODEL_PATH = path.join(process.cwd(), 'data', 'ai_rule_config.json');
const AI_EVALUATIONS_FILE = path.join(process.cwd(), 'data', 'ai_evaluations.jsonl');
const RETRAIN_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000; // Tự động re-train mỗi 3 ngày

let _modelConfig = null;
let _lastModelMtimeMs = 0;
let _lastMtimeCheckMs = 0;

function loadAIModel() {
  try {
    if (fs.existsSync(MODEL_PATH)) {
      const stats = fs.statSync(MODEL_PATH);
      const raw = fs.readFileSync(MODEL_PATH, 'utf8');
      _modelConfig = JSON.parse(raw);
      _lastModelMtimeMs = stats.mtimeMs;
      log.system(`[AI Reviewer] ✓ Đã nạp thành công mô hình AI (v${_modelConfig.version || '1.0'}, mẫu N=${_modelConfig.totalSamples})`);
    } else {
      log.warn(`[AI Reviewer] Chưa tìm thấy file mô hình tại ${MODEL_PATH}. Sử dụng bộ lọc mặc định.`);
    }
  } catch (err) {
    log.error(`[AI Reviewer] Lỗi nạp mô hình AI: ${err.message}`);
  }
}

function checkModelHotReload(force = false) {
  const now = Date.now();
  if (!force && (now - _lastMtimeCheckMs < 15000)) return { reloaded: false }; // Throttle 15 giây
  _lastMtimeCheckMs = now;
  try {
    if (fs.existsSync(MODEL_PATH)) {
      const stats = fs.statSync(MODEL_PATH);
      if (force || stats.mtimeMs > _lastModelMtimeMs) {
        log.system('[AI Reviewer] ⚡ Phát hiện file mô hình AI mới trên đĩa! Đang tự động nạp lại (Hot-Reload)...');
        loadAIModel();
        return { reloaded: true, version: _modelConfig ? _modelConfig.version : null };
      }
    }
  } catch (e) {
    // bỏ qua lỗi kiểm tra mtime
  }
  return { reloaded: false };
}

function runAutoRetrain() {
  log.system('[AI Reviewer] 🔄 Tự động kích hoạt Python re-train mô hình AI trong nền...');
  const scriptPath = path.join(process.cwd(), 'scripts', 'train_ai_model.py');
  const pyCmd = process.env.PYTHON_BIN || 'python3';

  execFile(pyCmd, [scriptPath], { timeout: 120_000 }, (error) => {
    if (error) {
      // Fallback thử tiếp lệnh 'python' nếu 'python3' thất bại (hoặc ngược lại)
      const fallbackCmd = pyCmd === 'python3' ? 'python' : 'python3';
      execFile(fallbackCmd, [scriptPath], { timeout: 120_000 }, (err2) => {
        if (err2) {
          log.warn(`[AI Reviewer] Lỗi tự động re-train mô hình AI: ${error.message} (Fallback '${fallbackCmd}' cũng thất bại: ${err2.message})`);
          return;
        }
        log.system('[AI Reviewer] 🎉 Đã hoàn tất tự động re-train mô hình AI! Nạp lại trọng số mới...');
        loadAIModel();
      });
      return;
    }
    log.system('[AI Reviewer] 🎉 Đã hoàn tất tự động re-train mô hình AI! Nạp lại trọng số mới...');
    loadAIModel();
  });
}

function startAutoRetrainTimer() {
  if (process.env.DISABLE_AI_AUTO_RETRAIN === 'true' || process.env.NODE_ENV === 'test') return;
  if (_modelConfig && _modelConfig.trainedAt) {
    const lastTrainedMs = new Date(_modelConfig.trainedAt).getTime();
    if (isNaN(lastTrainedMs) || (Date.now() - lastTrainedMs > RETRAIN_INTERVAL_MS)) {
      runAutoRetrain();
    }
  } else {
    runAutoRetrain();
  }
  // Đặt lịch chạy định kỳ mỗi 3 ngày
  const timer = setInterval(runAutoRetrain, RETRAIN_INTERVAL_MS);
  if (timer && timer.unref) timer.unref();
}

// Nạp mô hình (không ép chạy Python re-train khi chạy test/require đơn lẻ)
loadAIModel();
if (process.env.DISABLE_AI_AUTO_RETRAIN !== 'true' && process.env.NODE_ENV !== 'test') {
  startAutoRetrainTimer();
}

function extractSignalFeatures(reasons, score, rank, gridWidthPct, rawMarketData = null, signal = 'LONG', entryPrice = null, timestamp = null) {
  const reasonsStr = Array.isArray(reasons) ? reasons.join(' ') : String(reasons || '');
  const features = {};

  const sm = rawMarketData?.signalMetrics || null;
  const actualSlPct = parseFloat(rawMarketData?.actualSlPct || 0);
  const leverageVal = parseFloat(rawMarketData?.leverage || 0);

  // 1. MarketCap Rank
  if (rank <= 10) features['rank_group'] = 'RANK_TOP10';
  else if (rank <= 30) features['rank_group'] = 'RANK_TOP30';
  else if (rank <= 150) features['rank_group'] = 'RANK_MIDCAP_150';
  else features['rank_group'] = 'RANK_LOWCAP_OUT150';

  // 3. Trend Alignment
  if (sm?.trend || rawMarketData?.trend) {
    features['trend'] = sm?.trend || rawMarketData?.trend;
  } else if (rawMarketData?.currH1 && rawMarketData?.currH1.ema20 && rawMarketData?.currH1.ema50) {
    const isEmaBull = rawMarketData.currH1.ema20 > rawMarketData.currH1.ema50;
    const isLong = signal === 'LONG' || signal === 'BUY';
    features['trend'] = (isLong === isEmaBull) ? 'TREND_EMA' : 'TREND_CONFLICT';
  } else if (reasonsStr.includes('Dow & Trendline')) features['trend'] = 'TREND_PERFECT';
  else if (reasonsStr.includes('H1 Sideway nhưng M15 có cấu trúc')) features['trend'] = 'TREND_M15_ALIGNED';
  else if (reasonsStr.includes('EMA20<EMA50') || reasonsStr.includes('EMA20>EMA50')) features['trend'] = 'TREND_EMA';
  else if (reasonsStr.includes('Ngược/Mâu thuẫn')) features['trend'] = 'TREND_CONFLICT';
  else features['trend'] = 'TREND_NEUTRAL';

  // 3b. ADX Momentum Strength
  if (sm?.adxStrength) {
    features['adx_strength'] = sm.adxStrength;
  } else if (typeof sm?.adx === 'number') {
    features['adx_strength'] = sm.adx >= 25.0 ? 'ADX_STRONG_TREND' : 'ADX_WEAK_TREND';
  } else {
    const adxMatch = reasonsStr.match(/ADX=(\d+\.?\d*)/);
    if (adxMatch) {
      const adxVal = parseFloat(adxMatch[1]);
      features['adx_strength'] = adxVal >= 25.0 ? 'ADX_STRONG_TREND' : 'ADX_WEAK_TREND';
    } else {
      features['adx_strength'] = 'ADX_NORMAL';
    }
  }

  // 4 & 4b. H1 & M15 Volatility Compression (Tách biệt 100% Số Học Thuần Túy)
  const mm = rawMarketData?.marketMetrics;
  const hasCandleData = Boolean(mm || rawMarketData?.currH1 || rawMarketData?.currM15);

  if (hasCandleData) {
    // Nhánh 1: Dữ liệu số học chuẩn xác (Độc lập 100%, không dính dáng text)
    const currH1Range = mm?.h1RangePct ?? (rawMarketData?.currH1 ? ((rawMarketData.currH1.high - rawMarketData.currH1.low) / (rawMarketData.currH1.low || 1)) * 100 : null);
    const lastH1Range = mm?.lastClosedH1RangePct ?? (rawMarketData?.lastClosedH1 ? ((rawMarketData.lastClosedH1.high - rawMarketData.lastClosedH1.low) / (rawMarketData.lastClosedH1.low || 1)) * 100 : null);
    let maxKlinesH1Range = null;
    if (Array.isArray(rawMarketData?.h1Klines) && rawMarketData.h1Klines.length > 0) {
      maxKlinesH1Range = Math.max(...rawMarketData.h1Klines.slice(-3).map(k => (((k.high ?? k[2]) - (k.low ?? k[3])) / ((k.low ?? k[3]) || 1)) * 100));
    }
    const maxH1Range = Math.max(...[currH1Range, lastH1Range, mm?.max3H1RangePct, maxKlinesH1Range].filter(r => typeof r === 'number' && !isNaN(r)), 0.0);
    // Co giãn ngưỡng biến động H1 theo độ rộng SL (đòn bẩy x2-x3 SL 4%-5% không bị coi là bão khi H1 dao động 5%-6%)
    const h1DangerTh = Math.max(4.0, actualSlPct > 0 ? actualSlPct * 1.4 : 0);
    const h1StormTh = Math.max(8.0, actualSlPct > 0 ? actualSlPct * 2.2 : 0);

    if (maxH1Range >= h1StormTh) {
      features['h1_volatility'] = 'H1_EXTREME_STORM_PUMP_DUMP';
    } else if (maxH1Range >= h1DangerTh) {
      features['h1_volatility'] = 'H1_VOLATILE_DANGER';
    } else if (maxH1Range <= 1.5) {
      features['h1_volatility'] = 'H1_ULTRA_COMPRESSED';
    } else if (maxH1Range <= 2.5) {
      features['h1_volatility'] = 'H1_MID_COMPRESSED';
    } else {
      features['h1_volatility'] = 'H1_VOL_NORMAL';
    }

    const m15Vol = mm?.m15VolRatio ?? (parseFloat(rawMarketData?.m15VolRatio) || 1.0);
    const currM15Range = mm?.m15RangePct ?? (rawMarketData?.currM15 ? ((rawMarketData.currM15.high - rawMarketData.currM15.low) / (rawMarketData.currM15.low || 1)) * 100 : null);
    const lastM15Range = mm?.lastClosedM15RangePct ?? (rawMarketData?.lastClosedM15 ? ((rawMarketData.lastClosedM15.high - rawMarketData.lastClosedM15.low) / (rawMarketData.lastClosedM15.low || 1)) * 100 : null);
    const maxM15Range = Math.max(...[currM15Range, lastM15Range].filter(r => typeof r === 'number'), 0.0);
    const m15DangerTh = Math.max(3.0, actualSlPct > 0 ? actualSlPct * 0.9 : 0);
    const m15StormTh = Math.max(6.0, actualSlPct > 0 ? actualSlPct * 1.6 : 0);

    if (maxM15Range >= m15StormTh) {
      features['m15_volatility'] = 'M15_EXTREME_STORM';
    } else if (maxM15Range >= m15DangerTh) {
      // Tách sạch biến động biên độ giá M15 khỏi đột biến Volume (đã đo riêng ở realtime_volume — đồng bộ bot-new, triệt tiêu phạt kép)
      features['m15_volatility'] = 'M15_VOLATILE_DANGER';
    } else if (maxM15Range <= 0.8) {
      features['m15_volatility'] = 'M15_ULTRA_COMPRESSED';
    } else if (maxM15Range <= 1.5) {
      features['m15_volatility'] = 'M15_MID_COMPRESSED';
    } else {
      features['m15_volatility'] = 'M15_VOL_NORMAL';
    }
  } else {
    // Nhánh 2: Dự phòng (Fallback) cho các bản ghi cũ chưa có số liệu nến
    if (reasonsStr.includes('H1 bão giá') || reasonsStr.includes('biến động cực đại')) {
      features['h1_volatility'] = 'H1_EXTREME_STORM_PUMP_DUMP';
    } else if (reasonsStr.includes('H1 biến động mạnh') || reasonsStr.includes('đều biến động mạnh')) {
      features['h1_volatility'] = 'H1_VOLATILE_DANGER';
    } else if (reasonsStr.includes('H1 siêu nén')) {
      features['h1_volatility'] = 'H1_ULTRA_COMPRESSED';
    } else if (reasonsStr.includes('H1 nén vừa')) {
      features['h1_volatility'] = 'H1_MID_COMPRESSED';
    } else {
      features['h1_volatility'] = 'H1_VOL_NORMAL';
    }

    if (reasonsStr.includes('M15 bão giá')) {
      features['m15_volatility'] = 'M15_EXTREME_STORM';
    } else if (reasonsStr.includes('M15 đột biến Volume') || reasonsStr.includes('đột biến Volume')) {
      features['m15_volatility'] = 'M15_VOLUME_SURGE';
    } else if (reasonsStr.includes('M15 biến động mạnh') || reasonsStr.includes('đều biến động mạnh')) {
      features['m15_volatility'] = 'M15_VOLATILE_DANGER';
    } else if (reasonsStr.includes('M15 siêu nén')) {
      features['m15_volatility'] = 'M15_ULTRA_COMPRESSED';
    } else if (reasonsStr.includes('M15 nén vừa')) {
      features['m15_volatility'] = 'M15_MID_COMPRESSED';
    } else {
      features['m15_volatility'] = 'M15_VOL_NORMAL';
    }
  }


  // 5. RSI (Số học thuần túy từ giá trị RSI 14 nến)
  if (sm?.rsiCondition) {
    features['rsi'] = sm.rsiCondition;
  } else if (typeof sm?.rsi === 'number' || typeof rawMarketData?.rsi === 'number') {
    const rsiVal = sm?.rsi ?? rawMarketData?.rsi;
    if (rsiVal >= 75 || rsiVal <= 25) features['rsi'] = 'RSI_EXTREME';
    else if (rsiVal >= 65 || rsiVal <= 35) features['rsi'] = 'RSI_NEAR';
    else features['rsi'] = 'RSI_NEUTRAL';
  } else if (reasonsStr.includes('Quá bán cực đại') || reasonsStr.includes('Quá mua cực đại')) {
    features['rsi'] = 'RSI_EXTREME';
  } else if (reasonsStr.includes('Cận quá bán') || reasonsStr.includes('Cận quá mua')) {
    features['rsi'] = 'RSI_NEAR';
  } else {
    features['rsi'] = 'RSI_NEUTRAL';
  }

  // 6. Whales vs Retail Flow (Số học từ tỷ lệ Long/Short cá voi vs retail)
  if (sm?.lsFlow) {
    features['ls_flow'] = sm.lsFlow;
  } else if (typeof sm?.whaleLongRatio === 'number' && typeof sm?.retailLongRatio === 'number') {
    const w = sm.whaleLongRatio;
    const r = sm.retailLongRatio;
    const isL = signal === 'LONG' || signal === 'BUY';
    const whaleAligned = isL ? (w >= 60.0) : (w <= 40.0);
    const retailAligned = isL ? (r <= 45.0) : (r >= 55.0);
    if (whaleAligned && retailAligned) features['ls_flow'] = 'LS_GOLD';
    else if (whaleAligned) features['ls_flow'] = 'LS_PARTIAL';
    else if (!whaleAligned && !retailAligned) features['ls_flow'] = 'LS_DIVERGENCE';
    else features['ls_flow'] = 'LS_NEUTRAL';
  } else if (reasonsStr.includes('Gold Setup') || reasonsStr.includes('Đồng thuận tuyệt đối')) {
    features['ls_flow'] = 'LS_GOLD';
  } else if (reasonsStr.includes('Đồng thuận một phần')) {
    features['ls_flow'] = 'LS_PARTIAL';
  } else if (reasonsStr.includes('Không đồng thuận') || reasonsStr.includes('phân kỳ') || reasonsStr.includes('Cá voi không đạt')) {
    features['ls_flow'] = 'LS_DIVERGENCE';
  } else {
    features['ls_flow'] = 'LS_NEUTRAL';
  }

  // 7. Price Action S/R Levels (Số học từ số lượng cản H4 + D1)
  if (sm?.priceAction) {
    features['price_action'] = sm.priceAction;
  } else if (typeof sm?.h4SrCount === 'number' || typeof sm?.d1SrCount === 'number') {
    const totalSr = (sm?.h4SrCount || 0) + (sm?.d1SrCount || 0);
    if (totalSr >= 4) features['price_action'] = 'PA_4_LEVELS';
    else if (totalSr === 3) features['price_action'] = 'PA_3_LEVELS';
    else if (totalSr === 2) features['price_action'] = 'PA_2_LEVELS';
    else if (totalSr === 1) features['price_action'] = 'PA_1_LEVEL';
    else features['price_action'] = 'PA_0_LEVEL';
  } else if (reasonsStr.includes('4 cản cũ')) {
    features['price_action'] = 'PA_4_LEVELS';
  } else if (reasonsStr.includes('3 cản cũ')) {
    features['price_action'] = 'PA_3_LEVELS';
  } else if (reasonsStr.includes('2 cản cũ') || (reasonsStr.includes('S/R 1D') && reasonsStr.includes('S/R 4H'))) {
    features['price_action'] = 'PA_2_LEVELS';
  } else if (reasonsStr.includes('1 cản cũ') || reasonsStr.includes('Tại S/R') || reasonsStr.includes('Gần S/R')) {
    features['price_action'] = 'PA_1_LEVEL';
  } else {
    features['price_action'] = 'PA_0_LEVEL';
  }

  // 7b. Price Action S/R Quality (Phân cấp cản D1 bảo trợ vs H4 ngắn hạn vs Không cản)
  if (sm?.srQuality) {
    features['sr_quality'] = sm.srQuality;
  } else if (typeof sm?.d1SrCount === 'number' || typeof sm?.h4SrCount === 'number') {
    if ((sm?.d1SrCount || 0) >= 1) features['sr_quality'] = 'SR_DAILY_D1_INCLUDED';
    else if ((sm?.h4SrCount || 0) >= 1) features['sr_quality'] = 'SR_H4_ONLY';
    else features['sr_quality'] = 'SR_NONE';
  } else {
    const d1Part = reasonsStr.includes('D1:') ? reasonsStr.split('D1:')[1] : '';
    const hasD1 = Boolean((d1Part && !d1Part.includes('không cản') && !d1Part.includes('thiếu nến')) || reasonsStr.includes('S/R 1D'));
    const h4Part = reasonsStr.includes('H4:') ? reasonsStr.split('H4:')[1].split('|')[0] : '';
    const hasH4 = Boolean((h4Part && !h4Part.includes('chỉ có 0 cản') && !h4Part.includes('0 cản cũ') && !h4Part.includes('thiếu nến')) || reasonsStr.includes('S/R 4H'));

    if (hasD1) {
      features['sr_quality'] = 'SR_DAILY_D1_INCLUDED';
    } else if (hasH4) {
      features['sr_quality'] = 'SR_H4_ONLY';
    } else {
      features['sr_quality'] = 'SR_NONE';
    }
  }

  // 8. Open Interest (OI) Change (Số học từ % thay đổi OI)
  if (sm?.oiState) {
    features['oi_change'] = sm.oiState;
  } else if (typeof sm?.oiChangePct === 'number') {
    if (sm.oiChangePct <= -1.0) features['oi_change'] = 'OI_COOLING';
    else if (sm.oiChangePct >= 2.0) features['oi_change'] = 'OI_SURGE';
    else features['oi_change'] = 'OI_STABLE';
  } else if (reasonsStr.includes('Hạ nhiệt vị thế') || reasonsStr.includes('giảm -')) {
    features['oi_change'] = 'OI_COOLING';
  } else if (reasonsStr.includes('Tăng mạnh') || reasonsStr.includes('bùng nổ')) {
    features['oi_change'] = 'OI_SURGE';
  } else {
    features['oi_change'] = 'OI_STABLE';
  }

  // 9. Volume Momentum (Số học từ tỷ lệ volume / trung bình 20 nến)
  if (sm?.volumeState) {
    features['volume'] = sm.volumeState;
  } else if (typeof sm?.volumeRatio === 'number') {
    if (sm.volumeRatio >= 2.0) features['volume'] = 'VOL_SURGE';
    else if (sm.volumeRatio >= 0.8) features['volume'] = 'VOL_STABLE';
    else features['volume'] = 'VOL_DRY';
  } else if (reasonsStr.includes('Volume bùng nổ')) {
    features['volume'] = 'VOL_SURGE';
  } else if (reasonsStr.includes('Volume ổn định')) {
    features['volume'] = 'VOL_STABLE';
  } else {
    features['volume'] = 'VOL_DRY';
  }

  // 9c. Realtime Volume Kinematics (Khối lượng giao dịch tức thì M15/H1 số học - Không hardcode)
  const m15Vol = rawMarketData?.marketMetrics?.m15VolRatio ?? (parseFloat(rawMarketData?.m15VolRatio) || null);
  const h1Vol = rawMarketData?.marketMetrics?.h1VolRatio ?? (parseFloat(rawMarketData?.h1VolRatio) || null);
  const liveM15RangeForVol = typeof rawMarketData?.marketMetrics?.m15RangePct === 'number'
    ? rawMarketData.marketMetrics.m15RangePct
    : (rawMarketData?.currM15 && rawMarketData.currM15.low > 0
      ? ((rawMarketData.currM15.high - rawMarketData.currM15.low) / rawMarketData.currM15.low) * 100
      : null);
  // Nếu M15 hiện tại đã hạ nhiệt rõ rệt (vol < 1.2x và biên độ < 1.5%), không gán VOL_BURST_DANGER chỉ vì nến H1 trước đó từng nổ vol
  const isM15CooledForVol = (m15Vol != null && m15Vol < 1.2) && (liveM15RangeForVol == null || liveM15RangeForVol < 1.5);
  if (m15Vol != null || h1Vol != null) {
    if ((m15Vol != null && m15Vol >= 3.0) || (!isM15CooledForVol && h1Vol != null && h1Vol >= 2.5)) {
      features['realtime_volume'] = 'VOL_BURST_DANGER';
    } else if (m15Vol != null && m15Vol >= 1.8) {
      features['realtime_volume'] = 'VOL_SURGE';
    } else if (m15Vol != null && m15Vol >= 0.7) {
      features['realtime_volume'] = 'VOL_STABLE';
    } else if (m15Vol != null && m15Vol > 0) {
      features['realtime_volume'] = 'VOL_DRY';
    } else {
      features['realtime_volume'] = 'VOL_STABLE';
    }
  } else {
    // Fallback theo feature volume cũ nếu không có dữ liệu số
    if (reasonsStr.includes('Volume bùng nổ') || sm?.volumeRatio >= 2.0) {
      features['realtime_volume'] = 'VOL_BURST_DANGER';
    } else if (reasonsStr.includes('Volume ổn định') || sm?.volumeRatio >= 0.8) {
      features['realtime_volume'] = 'VOL_STABLE';
    } else {
      features['realtime_volume'] = 'VOL_DRY';
    }
  }

  // 9b. H1 3-Candle Volume Burst (Bão Volume H1 số học)
  if (sm?.h1VolumeBurst) {
    features['h1_volume_burst'] = sm.h1VolumeBurst;
  } else if (Array.isArray(rawMarketData?.h1Klines) && rawMarketData.h1Klines.length >= 24) {
    const klines = rawMarketData.h1Klines;
    const past20 = klines.slice(-24, -3);
    const avgVol = past20.reduce((s, c) => s + (typeof c.volume === 'number' ? c.volume : (c[5] || 0)), 0) / past20.length;
    const last3 = klines.slice(-3);
    const maxLast3Vol = Math.max(...last3.map(c => (typeof c.volume === 'number' ? c.volume : (c[5] || 0))));
    features['h1_volume_burst'] = (avgVol > 0 && (maxLast3Vol / avgVol >= 2.5)) ? 'H1_VOL_BURST_DANGER' : 'H1_VOL_BURST_NORMAL';
  } else if (reasonsStr.includes('Đột biến Volume 3 H1')) {
    features['h1_volume_burst'] = 'H1_VOL_BURST_DANGER';
  } else {
    features['h1_volume_burst'] = 'H1_VOL_BURST_NORMAL';
  }

  // 10. Funding Rate (Số học từ tỷ lệ Funding)
  if (sm?.fundingState) {
    features['funding'] = sm.fundingState;
  } else if (typeof sm?.fundingRate === 'number') {
    const isL = signal === 'LONG' || signal === 'BUY';
    const fr = sm.fundingRate;
    if (isL && fr <= -0.05) features['funding'] = 'FUNDING_SQUEEZE';
    else if (!isL && fr >= 0.05) features['funding'] = 'FUNDING_SQUEEZE';
    else if (Math.abs(fr) >= 0.05) features['funding'] = 'FUNDING_DANGER';
    else features['funding'] = 'FUNDING_NORMAL';
  } else if (reasonsStr.includes('Short Crowded') || reasonsStr.includes('Long Crowded')) {
    features['funding'] = 'FUNDING_SQUEEZE';
  } else if (reasonsStr.includes('Short đu bám') || reasonsStr.includes('Long đu bám') || reasonsStr.includes('Nóng')) {
    features['funding'] = 'FUNDING_DANGER';
  } else {
    features['funding'] = 'FUNDING_NORMAL';
  }

  // 11. BTC Wave (chỉ gán BTC_COUNTER khi có bằng chứng rõ ràng, không fallback mặc định làm cộng oan +2% ngưỡng)
  if (sm?.btcWave) {
    features['btc_wave'] = sm.btcWave;
  } else if (rawMarketData?.btcWave) {
    features['btc_wave'] = rawMarketData.btcWave;
  } else if (reasonsStr.includes('BTC thuận')) {
    features['btc_wave'] = 'BTC_ALIGNED';
  } else if (reasonsStr.includes('điều chỉnh lành mạnh') || reasonsStr.includes('hồi phục kỹ thuật') || reasonsStr.includes('Buy the Dip') || reasonsStr.includes('Sell the Rally')) {
    features['btc_wave'] = 'BTC_PULLBACK_HEALTHY';
  } else if (reasonsStr.includes('BTC ngược') || reasonsStr.includes('Ngược sóng BTC') || reasonsStr.includes('ngược đà BTC')) {
    features['btc_wave'] = 'BTC_COUNTER';
  } else {
    features['btc_wave'] = 'BTC_NEUTRAL';
  }

  // 11b. BTC M15 Extreme Volatility Storm (> 1.0% số học)
  if (sm?.btcStorm) {
    features['btc_storm'] = sm.btcStorm;
  } else if (typeof rawMarketData?.btcM15Pct === 'number') {
    features['btc_storm'] = rawMarketData.btcM15Pct > 1.0 ? 'BTC_STORM_VOLATILE' : 'BTC_STORM_NORMAL';
  } else if (reasonsStr.includes('BTC bão giá')) {
    features['btc_storm'] = 'BTC_STORM_VOLATILE';
  } else {
    features['btc_storm'] = 'BTC_STORM_NORMAL';
  }

  // 12. Grid Width Pct
  const gw = parseFloat(gridWidthPct) || 3.5;
  if (gw > 5.0) features['grid_width'] = 'GRID_WIDE';
  else if (gw >= 2.5) features['grid_width'] = 'GRID_NORMAL';
  else features['grid_width'] = 'GRID_NARROW';

  // 12b. Pre-Entry Bounce (Đo đạc số học độ nảy trước khi khớp lệnh)
  let bouncePct = null;
  if (typeof rawMarketData?.maxRecentBouncePct === 'number') {
    bouncePct = rawMarketData.maxRecentBouncePct;
  }
  const actualSlForBounce = parseFloat(rawMarketData?.actualSlPct || 0);
  const basePreEntryTh = (typeof rawMarketData?.preEntryBouncePct === 'number')
    ? rawMarketData.preEntryBouncePct
    : 1.50;
  const preEntryThreshold = Math.max(basePreEntryTh, actualSlForBounce > 0 ? actualSlForBounce * 0.45 : 0);

  const extremeBounceThreshold = Math.max(3.0, preEntryThreshold * 1.8, actualSlForBounce > 0 ? actualSlForBounce * 0.85 : 0);
  if (bouncePct !== null) {
    // Khi đã có số liệu bouncePct thực tế, luôn đánh giá thuần theo ngưỡng đã co giãn theo SL (không để cờ cũ chưa co giãn ghi đè)
    if (bouncePct >= extremeBounceThreshold) {
      features['pre_entry_bounce'] = 'BOUNCE_STALE_EXTREME';
    } else if (bouncePct >= preEntryThreshold) {
      features['pre_entry_bounce'] = 'BOUNCE_STALE_HIGH';
    } else if (bouncePct >= 0.40) {
      features['pre_entry_bounce'] = 'BOUNCE_MODERATE';
    } else {
      features['pre_entry_bounce'] = 'BOUNCE_FRESH';
    }
  } else if (reasonsStr.includes('nảy cực xa') || rawMarketData?.isPreEntryExtremeStale) {
    features['pre_entry_bounce'] = 'BOUNCE_STALE_EXTREME';
  } else if (reasonsStr.includes('Giá đã nảy xa mốc') || rawMarketData?.isPreEntryStale) {
    features['pre_entry_bounce'] = 'BOUNCE_STALE_HIGH';
  } else if (reasonsStr.includes('Giá chớm nảy')) {
    features['pre_entry_bounce'] = 'BOUNCE_MODERATE';
  } else {
    features['pre_entry_bounce'] = 'BOUNCE_FRESH';
  }

  // ── [MỚI] 13. Candlestick Geometry AI (Đo hình thái nến M15 & H1 so với Entry) ──
  let h1Geom = sm?.h1CandleGeometry || 'H1_HOLD_OR_HOVER';
  let m15Geom = sm?.m15CandleGeometry || 'M15_HOLD_OR_HOVER';

  // 13a. Đọc từ reasonsStr nếu có sẵn (fallback khi không có signalMetrics)
  if (!sm?.h1CandleGeometry) {
    if (reasonsStr.includes('H1 đóng nến lụt sâu')) h1Geom = 'H1_PUNCTURED_DEEP';
    else if (reasonsStr.includes('H1 đóng nến chớm lụt')) h1Geom = 'H1_PUNCTURED_LIGHT';
    else if (reasonsStr.includes('H1 rút chân') || reasonsStr.includes('H1 rút râu')) h1Geom = 'H1_REJECT_PINBAR';
  }

  if (!sm?.m15CandleGeometry) {
    if (reasonsStr.includes('M15 đóng nến lụt sâu')) m15Geom = 'M15_PUNCTURED_DEEP';
    else if (reasonsStr.includes('M15 đóng nến chớm lụt')) m15Geom = 'M15_PUNCTURED_LIGHT';
    else if (reasonsStr.includes('M15 rút chân') || reasonsStr.includes('M15 rút râu')) m15Geom = 'M15_REJECT_PINBAR';
  }

  // 13b. Đo đạc trực tiếp từ rawMarketData nếu có dữ liệu nến thực tế
  const isLong = signal === 'LONG' || signal === 'BUY';
  const isShort = signal === 'SHORT' || signal === 'SELL';
  const targetLevel = entryPrice || rawMarketData?.targetLevel || rawMarketData?.lastM15?.open;
  const step = rawMarketData?.step || (targetLevel ? getStep(targetLevel) : 0);

  if (targetLevel && (rawMarketData?.currH1 || rawMarketData?.lastClosedH1)) {
    const c1 = rawMarketData.currH1;
    const c2 = rawMarketData.lastClosedH1;
    const g1 = classifyCandleGeometry(c1, targetLevel, isLong, step, true, actualSlPct); // c1 live
    const g2 = classifyCandleGeometry(c2, targetLevel, isLong, step, false, actualSlPct); // c2 closed
    if (g1 === 'REJECT_PINBAR' || g2 === 'REJECT_PINBAR') h1Geom = 'H1_REJECT_PINBAR';
    else if (g2 === 'PUNCTURED_DEEP' || g1 === 'PUNCTURED_DEEP') h1Geom = 'H1_PUNCTURED_DEEP';
    else if (g2 === 'PUNCTURED_LIGHT' || g1 === 'PUNCTURED_LIGHT') h1Geom = 'H1_PUNCTURED_LIGHT';
    else h1Geom = 'H1_HOLD_OR_HOVER';
  }

  if (targetLevel && (rawMarketData?.currM15 || rawMarketData?.lastClosedM15 || rawMarketData?.lastM15)) {
    const c1 = rawMarketData.currM15 || rawMarketData.lastM15;
    const c2 = rawMarketData.lastClosedM15;
    const g1 = classifyCandleGeometry(c1, targetLevel, isLong, step, true, actualSlPct); // c1 live
    const g2 = classifyCandleGeometry(c2, targetLevel, isLong, step, false, actualSlPct); // c2 closed
    if (g1 === 'REJECT_PINBAR' || g2 === 'REJECT_PINBAR') m15Geom = 'M15_REJECT_PINBAR';
    else if (g2 === 'PUNCTURED_DEEP' || g1 === 'PUNCTURED_DEEP') m15Geom = 'M15_PUNCTURED_DEEP';
    else if (g2 === 'PUNCTURED_LIGHT' || g1 === 'PUNCTURED_LIGHT') m15Geom = 'M15_PUNCTURED_LIGHT';
    else m15Geom = 'M15_HOLD_OR_HOVER';
  }

  features['h1_candle_geometry'] = h1Geom;
  features['m15_candle_geometry'] = m15Geom;

  // 13c. Tương tác đóng nến đâm lụt
  if (h1Geom === 'H1_PUNCTURED_DEEP' && (m15Geom === 'M15_PUNCTURED_DEEP' || m15Geom === 'M15_PUNCTURED_LIGHT')) {
    features['puncture_interaction'] = 'INTERACTION_H1_M15_PUNCTURED';
  } else if (h1Geom === 'H1_PUNCTURED_DEEP') {
    features['puncture_interaction'] = 'INTERACTION_H1_PUNCTURED_DEEP';
  } else if (m15Geom === 'M15_PUNCTURED_DEEP') {
    features['puncture_interaction'] = 'INTERACTION_M15_PUNCTURED_DEEP';
  } else {
    features['puncture_interaction'] = 'INTERACTION_PUNCTURE_NORMAL';
  }

  // 13d. Tương thích ngược: Candlestick Geometry Shape (Pinbar / Marubozu co giãn theo SL) & Opposing Wick có ngưỡng biên độ tối thiểu
  const hasLiveLastM15 = Boolean(rawMarketData?.lastM15);
  if (hasLiveLastM15) {
    const { open, high, low, close } = rawMarketData.lastM15;
    const totalRange = Math.max(1e-9, high - low);
    const body = Math.abs(close - open);
    const upperWick = high - Math.max(open, close);
    const lowerWick = Math.min(open, close) - low;
    const m15VolRatio = parseFloat(rawMarketData?.m15VolRatio) || 1.0;
    const rawM15Range = parseFloat(rawMarketData?.m15RangePct) || 0.0;
    const effM15RangePct = rawM15Range > 0 ? rawM15Range : (low > 0 ? ((high - low) / low) * 100 : 0.0);

    // Co giãn ngưỡng Marubozu & Bẫy râu ngược theo độ rộng SL (đòn bẩy 2x-3x, SL 5% -> chỉ tính Marubozu >= 2.25%, Opposing Wick >= 2.0%)
    const marubozuMinRange = Math.max(1.2, actualSlPct > 0 ? actualSlPct * 0.45 : 0);
    const spikeMinRange = Math.max(1.4, actualSlPct > 0 ? actualSlPct * 0.40 : 0);
    const oppWickMinRange = Math.max(1.5, actualSlPct > 0 ? actualSlPct * 0.40 : 0);
    const isSpike = effM15RangePct > spikeMinRange && m15VolRatio >= 2.5;

    const isRealDumpMagnitude = (effM15RangePct >= marubozuMinRange) || isSpike;
    const isRealPumpMagnitude = (effM15RangePct >= marubozuMinRange) || isSpike;

    if (isLong) {
      if (lowerWick / totalRange >= 0.40 && !isSpike) {
        features['candle_shape'] = 'CANDLE_PINBAR_HAMMER';
      } else if (isRealDumpMagnitude && close < open && (body / totalRange >= 0.70) && (targetLevel ? close <= targetLevel : true)) {
        features['candle_shape'] = 'CANDLE_MARUBOZU_DUMP';
      } else {
        features['candle_shape'] = 'CANDLE_NORMAL';
      }
      if (effM15RangePct >= oppWickMinRange && upperWick / totalRange >= 0.50) {
        features['wick_rejection'] = 'OPPOSING_WICK_TRAP';
      }
    } else {
      if (upperWick / totalRange >= 0.40 && !isSpike) {
        features['candle_shape'] = 'CANDLE_PINBAR_SHOOTING';
      } else if (isRealPumpMagnitude && close > open && (body / totalRange >= 0.70) && (targetLevel ? close >= targetLevel : true)) {
        features['candle_shape'] = 'CANDLE_MARUBOZU_PUMP';
      } else {
        features['candle_shape'] = 'CANDLE_NORMAL';
      }
      if (effM15RangePct >= oppWickMinRange && lowerWick / totalRange >= 0.50) {
        features['wick_rejection'] = 'OPPOSING_WICK_TRAP';
      }
    }
  } else if (sm?.m15WickRejection) {
    features['wick_rejection'] = sm.m15WickRejection;
  }

  // Mở rộng bẫy râu ngược sang nến H1 vừa đóng / đang chạy (đồng bộ bot-new)
  if (features['wick_rejection'] !== 'OPPOSING_WICK_TRAP') {
    const h1OppMinRange = Math.max(2.0, actualSlPct > 0 ? actualSlPct * 0.55 : 0);
    const h1OppMinWickPct = Math.max(1.2, actualSlPct > 0 ? actualSlPct * 0.30 : 0);
    const h1Cands = [rawMarketData?.lastClosedH1, rawMarketData?.currH1].filter(c => c && c.low > 0 && c.high > c.low);
    for (const h1c of h1Cands) {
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

  // ── [MỚI] 15. BTC Flash Pump / Dump Market Regime (Tách 2 cấp MODERATE vs SEVERE, miễn trừ Vàng/Hàng hóa) ──
  const cleanSymFlash = String(rawMarketData?.symbol || '').toUpperCase().replace(/USDT$/i, '');
  const isBtcFlashExempt = ['PAXG', 'XAU', 'XAG'].includes(cleanSymFlash);
  const flashSeverity = rawMarketData?.btcFlashSeverity || 'SEVERE';
  if (!isBtcFlashExempt && rawMarketData?.btcFlashPump && isShort) {
    features['btc_flash'] = flashSeverity === 'MODERATE' ? 'BTC_FLASH_PUMP_MODERATE' : 'BTC_FLASH_PUMP_ACTIVE';
  } else if (!isBtcFlashExempt && rawMarketData?.btcFlashDump && isLong) {
    features['btc_flash'] = flashSeverity === 'MODERATE' ? 'BTC_FLASH_DUMP_MODERATE' : 'BTC_FLASH_DUMP_ACTIVE';
  } else {
    features['btc_flash'] = 'BTC_FLASH_NORMAL';
  }

  // ── 18. M15 Dynamic Candle Momentum vs Signal Direction (Co giãn theo SL để tránh phạt -70% oan trên SL rộng 2x-4x) ──
  const sigDir = (signal || '').toUpperCase();
  const trainBodyTh = Math.max(3.0, actualSlPct > 0 ? actualSlPct * 0.70 : 0);
  const trainRangeTh = Math.max(5.0, actualSlPct > 0 ? actualSlPct * 1.15 : 0);
  const trainVolRangeTh = Math.max(3.5, actualSlPct > 0 ? actualSlPct * 0.80 : 0);
  const mmData = rawMarketData?.marketMetrics;
  if (mmData) {
    const isGreen = mmData.m15IsGreen;
    const m15Range = mmData.m15RangePct || 0.0;
    const m15Body = mmData.m15BodyPct || 0.0;
    const m15Vol = mmData.m15VolRatio || 1.0;

    if ((sigDir === 'SHORT' || sigDir === 'SELL') && isGreen === true && (m15Body >= trainBodyTh || m15Range >= trainRangeTh || (m15Range >= trainVolRangeTh && m15Vol >= 3.0))) {
      features['candle_momentum'] = 'MOMENTUM_COUNTER_PUMP_TRAIN';
    } else if ((sigDir === 'LONG' || sigDir === 'BUY') && isGreen === false && (m15Body >= trainBodyTh || m15Range >= trainRangeTh || (m15Range >= trainVolRangeTh && m15Vol >= 3.0))) {
      features['candle_momentum'] = 'MOMENTUM_COUNTER_DUMP_TRAIN';
    } else {
      features['candle_momentum'] = 'MOMENTUM_NORMAL';
    }
  } else if (rawMarketData?.currM15) {
    const c = rawMarketData.currM15;
    const isGreen = c.close >= c.open;
    const rangePct = ((c.high - c.low) / (c.low || 1)) * 100;
    const bodyPct = (Math.abs(c.close - c.open) / (c.low || 1)) * 100;
    const volRatio = parseFloat(rawMarketData?.m15VolRatio) || 1.0;

    if ((sigDir === 'SHORT' || sigDir === 'SELL') && isGreen && (bodyPct >= trainBodyTh || rangePct >= trainRangeTh || (rangePct >= trainVolRangeTh && volRatio >= 3.0))) {
      features['candle_momentum'] = 'MOMENTUM_COUNTER_PUMP_TRAIN';
    } else if ((sigDir === 'LONG' || sigDir === 'BUY') && !isGreen && (bodyPct >= trainBodyTh || rangePct >= trainRangeTh || (rangePct >= trainVolRangeTh && volRatio >= 3.0))) {
      features['candle_momentum'] = 'MOMENTUM_COUNTER_DUMP_TRAIN';
    } else {
      features['candle_momentum'] = 'MOMENTUM_NORMAL';
    }
  } else {
    features['candle_momentum'] = 'MOMENTUM_NORMAL';
  }

  // ── 19. Multi-Factor Risk Interactions (Tương tác rủi ro kép — Giữ lại theo chỉ đạo) ──
  const isVolDanger = features['h1_volatility'] === 'H1_VOLATILE_DANGER' ||
    features['h1_volatility'] === 'H1_EXTREME_STORM_PUMP_DUMP' ||
    features['m15_volatility'] === 'M15_VOLATILE_DANGER' ||
    features['m15_volatility'] === 'M15_EXTREME_STORM' ||
    features['m15_volatility'] === 'M15_VOLUME_SURGE';
  const isCounterTrain = features['candle_momentum'] === 'MOMENTUM_COUNTER_PUMP_TRAIN' ||
    features['candle_momentum'] === 'MOMENTUM_COUNTER_DUMP_TRAIN';

  const isStaleExtreme = features['pre_entry_bounce'] === 'BOUNCE_STALE_EXTREME';
  const isStaleHigh = features['pre_entry_bounce'] === 'BOUNCE_STALE_HIGH';
  const isBtcVolatileRegime = features['btc_storm'] === 'BTC_STORM_VOLATILE' ||
    features['btc_flash'] === 'BTC_FLASH_DUMP_ACTIVE' ||
    features['btc_flash'] === 'BTC_FLASH_PUMP_ACTIVE';

  // Giá đã nảy quá xa cản kết hợp bão BTC -> Kích hoạt rủi ro đu đỉnh/đáy
  if (isStaleExtreme || (isStaleHigh && isBtcVolatileRegime)) {
    features['risk_interaction'] = 'INTERACTION_STALE_BOUNCE_RUNAWAY';
  } else if (isVolDanger && isCounterTrain) {
    features['risk_interaction'] = 'INTERACTION_HIGH_VOLATILITY_WEAK_SETUP';
  } else if (features['puncture_interaction'] === 'INTERACTION_H1_M15_PUNCTURED') {
    features['risk_interaction'] = 'INTERACTION_PUNCTURE_RUNAWAY';
  } else {
    features['risk_interaction'] = 'INTERACTION_BALANCED';
  }

  // ── [MỚI] 20. Lịch Kinh Tế Đỏ (CPI, FOMC, NFP Blackout Window) ──
  let isBlackout = false;
  if (rawMarketData?.isEconomicBlackout !== undefined) {
    isBlackout = Boolean(rawMarketData.isEconomicBlackout);
  } else {
    const checkTime = timestamp || rawMarketData?.timestamp || Date.now();
    const eco = checkEconomicBlackout(checkTime, 30);
    isBlackout = eco.isBlackout;
  }
  features['economic_calendar'] = isBlackout ? 'CALENDAR_RED_DANGER' : 'CALENDAR_SAFE';

  // ── [MỚI] 21. Bid-Ask Spread Guard (Độ dãn Spread & Trượt giá, thích ứng SL rộng / đòn bẩy x2-x3 cho Maker LIMIT) ──
  const rawSpreadPct = rawMarketData?.microstructure?.spreadPct ?? rawMarketData?.spreadPct;
  const hasNumericSpreadPct = typeof rawSpreadPct === 'number' && !isNaN(rawSpreadPct) && rawSpreadPct > 0;
  let spreadCat = hasNumericSpreadPct ? null : (rawMarketData?.microstructure?.spread || rawMarketData?.spreadCategory);
  if (!spreadCat) {
    const spreadPct = parseFloat(rawSpreadPct || 0);
    const rk = parseInt(rank || 999, 10);
    const isWideSlOrLowLevSpread = (actualSlPct >= 3.0) || (leverageVal > 0 && leverageVal <= 4);
    let dangerTh = 0.060;
    let cautionTh = 0.035;
    if (rk <= 50) {
      dangerTh = 0.040;
      cautionTh = 0.025;
    } else if (rk <= 150) {
      dangerTh = 0.060;
      cautionTh = 0.035;
    } else {
      // Lowcap (> 150) + SL rộng (>=3%) / đòn bẩy thấp (<=4x) + Maker LIMIT: nới ngưỡng 0.08% -> 0.15% (caution 0.045% -> 0.08%)
      dangerTh = isWideSlOrLowLevSpread ? 0.150 : 0.080;
      cautionTh = isWideSlOrLowLevSpread ? 0.080 : 0.045;
    }

    // Nới sàn ngưỡng spread theo tickSize cho coin giá siêu nhỏ (tối đa 3.5 tick, trần 0.25%)
    let tickSizeSpread = typeof rawMarketData?.tickSize === 'number' ? rawMarketData.tickSize : null;
    if (!tickSizeSpread && rawMarketData?.symbol) {
      try {
        const { getSymbolTickSizeSync } = require('../trader/binance');
        if (typeof getSymbolTickSizeSync === 'function') tickSizeSpread = getSymbolTickSizeSync(rawMarketData.symbol);
      } catch (_) {}
    }
    if (tickSizeSpread && tickSizeSpread > 0 && targetLevel && targetLevel > 0) {
      const minTickSpreadPct = (tickSizeSpread / targetLevel) * 100;
      dangerTh = Math.max(dangerTh, Math.min(0.25, minTickSpreadPct * 3.5));
      cautionTh = Math.max(cautionTh, Math.min(0.15, minTickSpreadPct * 2.0));
    }

    if (spreadPct > dangerTh) spreadCat = 'SPREAD_WIDE_DANGER';
    else if (spreadPct > cautionTh) spreadCat = 'SPREAD_MEDIUM_CAUTION';
    else spreadCat = 'SPREAD_TIGHT_SAFE';
  }
  features['spread_slippage'] = spreadCat;

  // ── [MỚI] 22. CVD Momentum (Cumulative Volume Delta M1/M5) ──
  let cvdCat = rawMarketData?.microstructure?.cvd || rawMarketData?.cvdCategory || 'CVD_NEUTRAL';
  features['cvd_momentum'] = cvdCat;

  // ── [MỚI] 23. Orderbook Wall Distance (Tường cản L2 trước mắt) ──
  let wallCat = rawMarketData?.microstructure?.wall || rawMarketData?.wallCategory || 'WALL_CLEAR_PATH';
  features['orderbook_wall'] = wallCat;



  return features;
}

/**
 * Evaluates signal context before placing order
 *
 * @param {object} sig - Signal object from core.js
 * @param {object} [rawMarketData=null] - Optional raw market metrics (candle geometry, touch count, btc flash)
 * @returns {object} { winProbability: number, isApproved: boolean, reason: string }
 */
function evaluateSignalWithAI(sig, rawMarketData = null) {
  if (!_modelConfig) {
    loadAIModel();
  } else {
    checkModelHotReload();
  }

  const priorWin = _modelConfig?.priorWinProb || 0.565;
  const weights = _modelConfig?.featureWeights || {};

  // 🛡️ Nạp hồ sơ điểm phạt định lượng từ mô hình AI (loại bỏ hoàn toàn hardcode)
  const riskPenalties = _modelConfig?.riskPenaltyProfile || {};
  const stormH1Raw = riskPenalties.h1ExtremeStormRaw ?? 0.60;
  const stormH1Rej = riskPenalties.h1ExtremeStormRejection ?? 0.85;
  const stormM15Raw = riskPenalties.m15ExtremeStormRaw ?? 0.60;
  const stormM15Rej = riskPenalties.m15ExtremeStormRejection ?? 0.85;
  const counterTrendMult = riskPenalties.counterStrongTrend ?? 0.40;
  const oppWickMult = riskPenalties.opposingWickTrap ?? 0.45;
  const ecoRedMult = riskPenalties.economicRed ?? 0.10;
  const spreadWideMult = riskPenalties.spreadWide ?? 0.20;
  const wallBlockMult = riskPenalties.wallOpposingBlock ?? 0.35;
  const btcFlashMult = riskPenalties.btcFlashOpposing ?? 0.08;

  // Custom weights for raw market features and risk interactions (Đã tinh giản theo bot-h4)
  const dynamicModifiers = {
    'h1_volatility:H1_EXTREME_STORM_PUMP_DUMP': stormH1Raw,
    'h1_volatility:H1_VOLATILE_DANGER': 0.75,
    'm15_volatility:M15_EXTREME_STORM': stormM15Raw,
    'm15_volatility:M15_VOLATILE_DANGER': 0.75,
    'm15_volatility:M15_VOLUME_SURGE': 0.65,
    'h1_stagnant:H1_STAGNANT_TRAP': 0.65,
    'h1_candle_geometry:H1_PUNCTURED_DEEP': 0.22,
    'h1_candle_geometry:H1_PUNCTURED_LIGHT': 0.60,
    'h1_candle_geometry:H1_REJECT_PINBAR': 1.20,
    'h1_candle_geometry:H1_HOLD_OR_HOVER': 1.00, // Chuẩn baseline cho lệnh Limit đón đầu
    'm15_candle_geometry:M15_PUNCTURED_DEEP': 0.40,
    'm15_candle_geometry:M15_PUNCTURED_LIGHT': 0.46,
    'm15_candle_geometry:M15_REJECT_PINBAR': 1.15,
    'm15_candle_geometry:M15_HOLD_OR_HOVER': 1.00, // Chuẩn baseline cho lệnh Limit đón đầu
    'puncture_interaction:INTERACTION_H1_M15_PUNCTURED': 0.32,
    'puncture_interaction:INTERACTION_H1_PUNCTURED_DEEP': 0.22,
    'puncture_interaction:INTERACTION_M15_PUNCTURED_DEEP': 0.85,
    'puncture_interaction:INTERACTION_PUNCTURE_NORMAL': 1.00,
    'candle_shape:CANDLE_PINBAR_HAMMER': 1.15,
    'candle_shape:CANDLE_PINBAR_SHOOTING': 1.15,
    'candle_shape:CANDLE_MARUBOZU_DUMP': 0.45,
    'candle_shape:CANDLE_MARUBOZU_PUMP': 0.45,
    'candle_shape:CANDLE_NORMAL': 1.00,
    'wick_rejection:OPPOSING_WICK_TRAP': 0.40,
    'pre_entry_bounce:BOUNCE_STALE_EXTREME': 0.45,
    'pre_entry_bounce:BOUNCE_STALE_HIGH': 0.90,
    'pre_entry_bounce:BOUNCE_MODERATE': 1.00,
    'pre_entry_bounce:BOUNCE_FRESH': 1.00,
    'h1_volume_burst:H1_VOL_BURST_DANGER': 0.81,
    'h1_volume_burst:H1_VOL_BURST_NORMAL': 1.05,
    'realtime_volume:VOL_BURST_DANGER': 0.70,
    'realtime_volume:VOL_SURGE': 0.95,
    'realtime_volume:VOL_STABLE': 1.05,
    'realtime_volume:VOL_DRY': 1.00,
    'btc_storm:BTC_STORM_VOLATILE': 0.43,
    'btc_storm:BTC_STORM_NORMAL': 1.03,
    'btc_flash:BTC_FLASH_PUMP_ACTIVE': btcFlashMult,
    'btc_flash:BTC_FLASH_DUMP_ACTIVE': btcFlashMult,
    'btc_flash:BTC_FLASH_PUMP_MODERATE': 0.78,
    'btc_flash:BTC_FLASH_DUMP_MODERATE': 0.78,
    'btc_flash:BTC_FLASH_NORMAL': 1.00,
    'risk_interaction:INTERACTION_STALE_BOUNCE_RUNAWAY': 0.45,
    'risk_interaction:INTERACTION_HIGH_VOLATILITY_WEAK_SETUP': 0.50,
    'risk_interaction:INTERACTION_PUNCTURE_RUNAWAY': 0.35,
    'risk_interaction:INTERACTION_BALANCED': 1.00,
    'spread_slippage:SPREAD_WIDE_DANGER': spreadWideMult,
    'spread_slippage:SPREAD_MEDIUM_CAUTION': 0.95,
    'spread_slippage:SPREAD_TIGHT_SAFE': 1.05,
    'cvd_momentum:CVD_SURGE_ALIGNED': 1.25,
    'cvd_momentum:CVD_DIVERGENCE_OPPOSING': 1.00,
    'cvd_momentum:CVD_NEUTRAL': 1.00,
    'orderbook_wall:WALL_CLEAR_PATH': 1.15,
    'orderbook_wall:WALL_SUPPORT_SHIELD': 1.12,
    'orderbook_wall:WALL_OPPOSING_BLOCK': wallBlockMult
  };

  const score = parseFloat(sig.score) || 0;
  const rank = parseInt(sig.marketCapRank) || 999;
  const gridWidthPct = parseFloat(sig.gridWidthPct) || 3.5;
  const reasons = sig.scoreReasons || [];
  const entryPrice = sig.targetLevel || sig.price || null;
  const sym = sig.symbol || sig.sym || '';

  const mergedMarketData = {
    ...(rawMarketData || {}),
    symbol: sym,
    signalMetrics: rawMarketData?.signalMetrics || sig?.signalMetrics || null,
    maxRecentBouncePct: rawMarketData?.maxRecentBouncePct ?? sig?.maxRecentBouncePct ?? null,
    preEntryBouncePct: rawMarketData?.preEntryBouncePct ?? sig?.preEntryBouncePct ?? null,
    actualSlPct: sig?.actualSlPct ?? rawMarketData?.actualSlPct ?? null,
    leverage: sig?.leverage ?? rawMarketData?.leverage ?? null,
  };
  const features = extractSignalFeatures(reasons, score, rank, gridWidthPct, mergedMarketData, sig.signal, entryPrice, sig.timestamp);

  let combinedMultiplier = 1.0;
  const keyFactors = [];

  // 🛡️ DOUBLE-COUNTING PREVENTION:
  // risk_interaction là feature tổng hợp của (trend + ls_flow + price_action + volume + oi).
  // Khi một conflict tương tác đã được capture bởi INTERACTION_*, bỏ qua
  // feature thành phần tương ứng để tránh âm 2 lần vào cùng một rủi ro.
  const riskInteraction = features['risk_interaction'];
  const skipForInteraction = new Map();
  if (riskInteraction === 'INTERACTION_TREND_FLOW_CONFLICT') {
    // Trend conflict + LS_DIVERGENCE đã capture bởi interaction → bỏ qua riêng lẽ
    skipForInteraction.set('trend', riskInteraction);
    skipForInteraction.set('ls_flow', riskInteraction);
  } else if (riskInteraction === 'INTERACTION_NO_SR_WEAK_SETUP') {
    // PA_0_LEVEL đã capture bởi interaction → bỏ qua riêng lẻ
    skipForInteraction.set('price_action', riskInteraction);
  } else if (riskInteraction === 'INTERACTION_DRY_VOL_COOLING_OI') {
    // VOL_DRY + OI_COOLING đã capture bởi interaction → bỏ qua riêng lẽ
    skipForInteraction.set('volume', riskInteraction);
    skipForInteraction.set('oi_change', riskInteraction);
  } else if (riskInteraction === 'INTERACTION_HIGH_VOLATILITY_WEAK_SETUP') {
    // 🛡️ DE-DUPLICATE MULTI-PENALTY (đồng bộ bot-new):
    // Volatility + Counter-train đã được gom vào risk_interaction (0.50),
    // bỏ qua m15_volatility và candle_momentum (0.30) để không bóp oan 2x so với bot-new!
    skipForInteraction.set('m15_volatility', riskInteraction);
    skipForInteraction.set('candle_momentum', riskInteraction);
  } else if (riskInteraction === 'INTERACTION_STALE_BOUNCE_RUNAWAY') {
    // 🛡️ Khi đã có INTERACTION_STALE_BOUNCE_RUNAWAY tổng hợp, bỏ qua pre_entry_bounce riêng lẻ để tránh phạt âm 2 lần
    skipForInteraction.set('pre_entry_bounce', riskInteraction);
  } else if (riskInteraction === 'INTERACTION_PUNCTURE_RUNAWAY') {
    // 🛡️ Khử phạt kép (đồng bộ bot-new): INTERACTION_PUNCTURE_RUNAWAY đã bao trùm toàn bộ cụm đâm thủng H1/M15
    skipForInteraction.set('puncture_interaction', riskInteraction);
    skipForInteraction.set('h1_candle_geometry', riskInteraction);
    skipForInteraction.set('m15_candle_geometry', riskInteraction);
    skipForInteraction.set('candle_shape', riskInteraction);
  }

  // 🛡️ DOUBLE-COUNTING PREVENTION CHO THẾ NẾN:
  // puncture_interaction là feature tổng hợp của (h1_candle_geometry + m15_candle_geometry + candle_shape).
  // Khi một trạng thái đâm lụt/rút chân đã capture bởi puncture_interaction, bỏ qua
  // các feature thành phần để tránh nhân dồn phạt/thưởng tới 3-4 lần!
  const punctureInteraction = features['puncture_interaction'];
  if (punctureInteraction && punctureInteraction !== 'INTERACTION_PUNCTURE_NORMAL' && !skipForInteraction.has('puncture_interaction')) {
    skipForInteraction.set('h1_candle_geometry', punctureInteraction);
    skipForInteraction.set('m15_candle_geometry', punctureInteraction);
    skipForInteraction.set('candle_shape', punctureInteraction);
  }

  // 🛡️ DE-DUPLICATE PINBAR / CANDLE REJECTION (KHỬ TRÙNG LẶP & NHÂN DỒN THẾ NẾN RÚT CHÂN):
  // Tránh việc cùng 1 hành vi rút chân bị tính tới 3 lần:
  // H1_REJECT_PINBAR (x1.40) * M15_REJECT_PINBAR (x1.25) * CANDLE_PINBAR_HAMMER (x1.25) = x2.19!
  // Gói gọn về 1 tiêu chí uy tín duy nhất theo thứ bậc khung thời gian:
  // 1. Nếu khung H1 đã xác nhận rút chân (H1_REJECT_PINBAR):
  //    Chỉ giữ H1_REJECT_PINBAR (khung lớn có độ tin cậy áp đảo),
  //    tự động bỏ qua M15_REJECT_PINBAR và các biến thể nến đơn M15 (CANDLE_PINBAR_HAMMER / CANDLE_PINBAR_SHOOTING).
  // 2. Nếu H1 không có rút chân nhưng M15 có (M15_REJECT_PINBAR):
  //    Chỉ giữ M15_REJECT_PINBAR, tự động bỏ qua CANDLE_PINBAR_HAMMER / CANDLE_PINBAR_SHOOTING vì cả 2 cùng đo nến M15.
  const isH1Pinbar = features['h1_candle_geometry'] === 'H1_REJECT_PINBAR';
  const isM15Pinbar = features['m15_candle_geometry'] === 'M15_REJECT_PINBAR';
  const isShapePinbar = features['candle_shape'] === 'CANDLE_PINBAR_HAMMER' || features['candle_shape'] === 'CANDLE_PINBAR_SHOOTING';

  if (isH1Pinbar) {
    if (isM15Pinbar) skipForInteraction.set('m15_candle_geometry', 'H1_REJECT_PINBAR');
    if (isShapePinbar) skipForInteraction.set('candle_shape', 'H1_REJECT_PINBAR');
  } else if (isM15Pinbar) {
    if (isShapePinbar) skipForInteraction.set('candle_shape', 'M15_REJECT_PINBAR');
  }

  // 🛡️ DE-DUPLICATE STORM & VOLATILITY OVERLAP (KHỬ PHẠT BÃO CHỒNG CHÉO H1 & M15):
  // Nến bão H1 đương nhiên chứa nến bão M15 bên trong (cùng một đợt bùng nổ biến động giá).
  // Khi H1 đã dính bão cực đại (H1_EXTREME_STORM_PUMP_DUMP), nó đã phản ánh đầy đủ rủi ro biến động lớn.
  // Nếu tiếp tục phạt M15_EXTREME_STORM (x0.60 * x0.60 = x0.36) sẽ tạo ra mức phạt kép dìm xác suất ảo xuống 5%,
  // làm bỏ lỡ các lệnh bắt cản nảy phản ứng kỹ thuật (Mean Reversion) rất chuẩn xác của Grid 369.
  // Vì vậy, khi H1 đã chịu phạt bão cực đại, m15_volatility được bỏ qua để tránh phạt chồng chéo.
  if (features['h1_volatility'] === 'H1_EXTREME_STORM_PUMP_DUMP') {
    if (features['m15_volatility'] === 'M15_EXTREME_STORM' || features['m15_volatility'] === 'M15_VOLATILE_DANGER') {
      skipForInteraction.set('m15_volatility', 'H1_EXTREME_STORM');
    }
  } else if (features['h1_volatility'] === 'H1_VOLATILE_DANGER' && features['m15_volatility'] === 'M15_VOLATILE_DANGER') {
    // Khi cả 2 khung cùng là VOLATILE_DANGER (biến động thường): H1 đã phạt x0.75,
    // m15_volatility cũng được bỏ qua để tránh phạt kép x0.75 * x0.75 = x0.56
    skipForInteraction.set('m15_volatility', 'H1_VOLATILE_DANGER');
  }

  // Khử lặp Volume: realtime_volume đã đo đạc chính xác khối lượng nến tức thì
  if (features['realtime_volume'] && features['volume']) {
    skipForInteraction.set('volume', 'realtime_volume');
  }
  // 🛡️ Khử phạt kép Volume Burst giữa M15 (VOL_BURST_DANGER) và H1 (H1_VOL_BURST_DANGER):
  // Một cú nổ volume tức thời trên M15 đương nhiên kéo tổng volume nến H1 tăng theo -> không trừ 2 lần vào cùng 1 sự kiện volume!
  if (features['realtime_volume'] === 'VOL_BURST_DANGER' && features['h1_volume_burst'] === 'H1_VOL_BURST_DANGER') {
    skipForInteraction.set('h1_volume_burst', 'VOL_BURST_DANGER');
  }

  // 🛡️ DE-DUPLICATE TREND & ADX STRENGTH (KHỬ PHẠT KÉP NGƯỢC XU HƯỚNG VÀ XUNG LỰC ADX):
  // Rủi ro đi ngược xu hướng chính đã được lượng hóa đầy đủ ở feature 'trend' (TREND_CONFLICT).
  // Chỉ báo ADX chỉ đo xung lực dao động chung của nến. Nếu tiếp tục biến adx_strength thành án phạt thứ 2 (x0.78 * x0.40 = x0.31)
  // sẽ gây ra lỗi phạt nhân đôi (Collinearity / Double-penalty) làm tê liệt chiến lược nảy cản đón đầu PP369.
  // Do đó, khi đã ghi nhận TREND_CONFLICT hoặc INTERACTION_TREND_FLOW_CONFLICT, adx_strength được bỏ qua để giữ đúng nguyên lý độc lập thống kê!
  if (features['trend'] === 'TREND_CONFLICT' || features['trend'] === 'TREND_COUNTER' || riskInteraction === 'INTERACTION_TREND_FLOW_CONFLICT') {
    skipForInteraction.set('adx_strength', 'TREND_CONFLICT');
  }

  // 🛡️ DANH MỤC TIÊU CHÍ ĐÃ LƯỢC BỎ / CHUYỂN GIAO SANG CONFLUENCE SCORER:
  // - Nhóm 1 (TA cơ bản): trend, rsi, price_action, sr_quality, volume, adx_strength
  // - Nhóm 2 (Dòng tiền phái sinh & Vĩ mô): oi_change, ls_flow, funding, rank_group, btc_wave
  // - Nhóm 4 (Turnover): turnover_guard (bỏ hẳn theo chỉ đạo)
  // - Nhóm 5 (Khác): trading_session, grid_width, economic_calendar
  const DEPRECATED_REVIEWER_CATEGORIES = new Set([
    'trend', 'rsi', 'price_action', 'sr_quality', 'volume', 'adx_strength',
    'oi_change', 'ls_flow', 'funding', 'rank_group', 'btc_wave',
    'turnover_guard',
    'trading_session', 'grid_width', 'economic_calendar'
  ]);

  // Chế độ lệnh Swing / Đòn bẩy thấp (2x-4x hoặc SL >= 3%): khung cầm lệnh vài giờ đến vài chục giờ
  const guardSlPct = parseFloat(sig?.actualSlPct ?? rawMarketData?.actualSlPct ?? 0);
  const guardLev = parseFloat(sig?.leverage ?? rawMarketData?.leverage ?? 0);
  const isWideSlOrLowLev = (guardSlPct >= 3.0) || (guardLev > 0 && guardLev <= 4);
  const isH1Holding = features['h1_candle_geometry'] === 'H1_HOLD_OR_HOVER' ||
    features['h1_candle_geometry'] === 'H1_REJECT_PINBAR' ||
    !features['h1_candle_geometry'];
  const isCounterTrainSig = features['candle_momentum'] === 'MOMENTUM_COUNTER_PUMP_TRAIN' ||
    features['candle_momentum'] === 'MOMENTUM_COUNTER_DUMP_TRAIN';

  for (const [cat, val] of Object.entries(features)) {
    const key = `${cat}:${val}`;
    let mult = 1.0;

    // 🚫 Bỏ qua hoàn toàn các tiêu chí đã lược bỏ / chuyển sang Scorer
    if (DEPRECATED_REVIEWER_CATEGORIES.has(cat)) {
      continue;
    }

    // 🚫 Bỏ qua feature đã được capture / trùng lặp (tránh double-counting)
    if (skipForInteraction.has(cat)) {
      keyFactors.push(`∅ ${val} (skip: included in ${skipForInteraction.get(cat)})`);
      continue;
    }

    // 🧠 Ưu tiên số 1: Trọng số do AI tự học từ dữ liệu thực tế (weights[key])
    if (weights[key]) {
      mult = weights[key].multiplier;
    } else if (dynamicModifiers[key]) {
      mult = dynamicModifiers[key];
    }

    // 🎯 BASELINE ANCHORING: Các trạng thái chuẩn mực / bình thường / trung tính là mốc quy chiếu (baseline = 1.00)
    // Triệt tiêu hoàn toàn hiện tượng 15-20 nhãn "bình thường" cùng nhân dồn hệ số 0.85-0.95 dìm xác suất ảo xuống 15-25%!
    const isBaselineNormal = val.endsWith('_NORMAL') ||
      val.endsWith('_NEUTRAL') ||
      val.endsWith('_BALANCED') ||
      val.endsWith('_SAFE') ||
      val === 'HOLD_OR_HOVER' ||
      val === 'H1_HOLD_OR_HOVER' ||
      val === 'M15_HOLD_OR_HOVER' ||
      val === 'H1_NOT_STAGNANT' ||
      val === 'INTERACTION_PUNCTURE_NORMAL' ||
      val === 'OI_STABLE' ||
      val === 'BOUNCE_FRESH' ||
      val === 'BOUNCE_MODERATE' ||
      val === 'PA_0_LEVEL' ||
      val === 'SR_NONE' ||
      val === 'INTERACTION_NO_SR_WEAK_SETUP' ||
      val === 'SESSION_ASIA' ||
      val === 'SESSION_EUROPE' ||
      val === 'SESSION_US_LATE';
    if (isBaselineNormal && mult < 1.00) {
      mult = 1.00;
    }

    // 🛡️ SANITY GUARD: Bỏ thưởng nén M15 (M15 chỉ dùng để bắt xung lực/phạt biến động, không cộng thưởng nén)
    if (cat === 'm15_volatility' && (val === 'M15_ULTRA_COMPRESSED' || val === 'M15_MID_COMPRESSED')) {
      mult = Math.min(1.00, mult);
    }

    // 🛡️ SANITY GUARD: S/R Price Action (Sửa lỗi không có cản được cộng điểm):
    // 1. Không có cản (PA_0_LEVEL / SR_NONE) tuyệt đối cấm cộng thưởng (> 1.00), tối đa chỉ là trung tính x1.00!
    if (cat === 'price_action' && val === 'PA_0_LEVEL') {
      mult = Math.min(mult, 1.00);
    }
    if (cat === 'sr_quality' && val === 'SR_NONE') {
      mult = Math.min(mult, 1.00);
    }
    // 2. Có cản thực tế bảo trợ (PA_1_LEVEL đến PA_4_LEVELS, SR_DAILY_D1) tối thiểu phải là trung tính x1.00 (không bị phạt oan do lỗi mẫu dataset)
    if (cat === 'price_action' && val !== 'PA_0_LEVEL') {
      mult = Math.max(mult, 1.00);
    }
    if (cat === 'sr_quality' && val !== 'SR_NONE') {
      mult = Math.max(mult, 1.00);
    }

    // 🛡️ SANITY GUARD: Giữ trần thưởng an toàn cho Pinbar tại cản PP369 (kể cả khi ngược trend Dow H1)
    if (features['trend'] === 'TREND_CONFLICT' && (val === 'CANDLE_PINBAR_HAMMER' || val === 'CANDLE_PINBAR_SHOOTING' || val === 'M15_REJECT_PINBAR' || val === 'H1_REJECT_PINBAR')) {
      mult = Math.min(mult, 1.20); // Giữ thưởng hợp lý x1.20 thay vì triệt tiêu về x1.00
    }

    // 🛡️ SANITY GUARD: Khống chế trần an toàn cho Pinbar (H1 tối đa x1.30; ở đòn bẩy 2x-4x / SL rộng, M15 Pinbar chỉ thưởng nhẹ tối đa x1.05)
    if (cat === 'h1_candle_geometry' && val === 'H1_REJECT_PINBAR') {
      mult = Math.min(mult, 1.30);
    }
    if (cat === 'm15_candle_geometry' && val === 'M15_REJECT_PINBAR') {
      mult = Math.min(mult, isWideSlOrLowLev ? 1.05 : 1.20);
    }
    if (cat === 'candle_shape' && (val === 'CANDLE_PINBAR_HAMMER' || val === 'CANDLE_PINBAR_SHOOTING')) {
      mult = Math.min(mult, isWideSlOrLowLev ? 1.05 : 1.15);
    }

    // 🛡️ SANITY GUARD: Không để điểm thưởng Pinbar lấn át rủi ro khi Altcoin đang ngược đà BTC (BTC_COUNTER)
    if (features['btc_wave'] === 'BTC_COUNTER' && (val === 'H1_REJECT_PINBAR' || val === 'M15_REJECT_PINBAR' || val === 'CANDLE_PINBAR_HAMMER' || val === 'CANDLE_PINBAR_SHOOTING')) {
      mult = Math.min(mult, 1.05); // Khi BTC ngược hướng, nến rút râu Altcoin chỉ tối đa x1.05
    }

    // 🛡️ SANITY GUARD: Khống chế trần an toàn cho BOUNCE_STALE_HIGH (giá nảy xa mốc rồi quay lại test, tối đa x1.20 tránh thổi phồng xác suất)
    if (cat === 'pre_entry_bounce' && val === 'BOUNCE_STALE_HIGH') {
      mult = Math.min(mult, 1.20);
    }
    if (cat === 'pre_entry_bounce' && val === 'BOUNCE_MODERATE') {
      mult = Math.min(mult, 1.25);
    }
    if (features['trend'] === 'TREND_CONFLICT' && val === 'BOUNCE_STALE_HIGH') {
      mult = Math.min(mult, 1.00);
    }

    // 🛡️ SANITY GUARD: Trung tính hóa Rank (coi mọi coin bình đẳng như nhau, không cộng thưởng ảo hay phạt)
    if (cat === 'rank_group') {
      mult = 1.00;
    }

    // 🛡️ SANITY GUARD: Không thưởng OI_SURGE nếu dòng tiền đang phân kỳ (LS_DIVERGENCE) hoặc ngược trend (TREND_CONFLICT)
    // Bản chất: OI tăng vọt khi đang phân kỳ là dòng tiền bão phá cản (Breakout), không phải cản nảy!
    if (cat === 'oi_change' && val === 'OI_SURGE') {
      if (features['ls_flow'] === 'LS_DIVERGENCE' || features['trend'] === 'TREND_CONFLICT') {
        mult = Math.min(1.00, mult);
      } else {
        mult = Math.min(1.25, mult);
      }
    }
    if (cat === 'ls_flow' && val === 'LS_GOLD') {
      mult = Math.min(1.25, mult);
    }

    // 🛡️ Phân tích động lực nến tức thì (Kinematics & Multi-timeframe Radar)
    const isLongSig = sig.signal === 'LONG' || sig.signal === 'BUY';
    const isShortSig = sig.signal === 'SHORT' || sig.signal === 'SELL';
    const isBtcAligned = features['btc_wave'] === 'BTC_ALIGNED' ||
      features['btc_wave'] === 'BTC_PULLBACK_HEALTHY' ||
      (rawMarketData?.btcFlashDump && isShortSig) ||
      (rawMarketData?.btcFlashPump && isLongSig);
    const isRunaway = isLongSig
      ? (features['candle_shape'] === 'CANDLE_MARUBOZU_DUMP')
      : (features['candle_shape'] === 'CANDLE_MARUBOZU_PUMP');
    const hasRejection = features['h1_candle_geometry'] === 'H1_REJECT_PINBAR' ||
      features['m15_candle_geometry'] === 'M15_REJECT_PINBAR' ||
      features['candle_shape'] === 'CANDLE_PINBAR_HAMMER' ||
      features['candle_shape'] === 'CANDLE_PINBAR_SHOOTING';

    const isM15PuncturedDeep = features['m15_candle_geometry'] === 'M15_PUNCTURED_DEEP';
    const isM15ExtremeStorm = features['m15_volatility'] === 'M15_EXTREME_STORM';
    const isM15Storm = features['m15_volatility'] === 'M15_VOLATILE_DANGER' || isM15ExtremeStorm;
    const liveMmStorm = rawMarketData?.marketMetrics;
    const liveM15RangeStorm = typeof liveMmStorm?.m15RangePct === 'number'
      ? liveMmStorm.m15RangePct
      : (rawMarketData?.currM15 && rawMarketData.currM15.low > 0
        ? ((rawMarketData.currM15.high - rawMarketData.currM15.low) / rawMarketData.currM15.low) * 100
        : null);
    const liveM15VolStorm = typeof liveMmStorm?.m15VolRatio === 'number'
      ? liveMmStorm.m15VolRatio
      : (rawMarketData?.m15VolRatio != null ? parseFloat(rawMarketData.m15VolRatio) : null);
    // Khi nến M15 hiện tại đã co hẹp (<1.5%) và volume êm (<1.2x), bão từ nến M15/H1 cũ đã hạ nhiệt -> không coi là tâm bão đang lao dốc
    const isLiveM15Calm = (liveM15RangeStorm !== null && liveM15RangeStorm < 1.5) && (liveM15VolStorm === null || liveM15VolStorm < 1.2);
    // Chỉ coi là bão tấn công M15 khi là M15_EXTREME_STORM chưa hạ nhiệt (tránh M15_VOLATILE_DANGER kéo sập domino H1/Vol/Trend)
    const isM15StormActive = isM15ExtremeStorm && !isLiveM15Calm;
    const isVolBurst = features['realtime_volume'] === 'VOL_BURST_DANGER';
    const isOrderFlowAdverse = isLongSig
      ? (rawMarketData?.microstructure?.takerBuyRatio != null && rawMarketData.microstructure.takerBuyRatio <= 0.25)
      : (rawMarketData?.microstructure?.takerBuyRatio != null && rawMarketData.microstructure.takerBuyRatio >= 0.75);

    // 🔥 TÂM BÃO ĐANG LAO DỐC (Active Storm Attack): M15 Marubozu xả dốc, đâm thủng lụt, M15 hiện tại đang bão, vol nổ bão, taker xả áp đảo
    const isActiveStormAttack = isRunaway || isM15PuncturedDeep || isM15StormActive || isVolBurst || isOrderFlowAdverse;

    // 🛡️ SANITY GUARD: Triệt tiêu toàn bộ điểm thưởng khi có rủi ro cấu trúc nghiêm trọng
    const isVolDangerCritical = (features['h1_volatility'] === 'H1_VOLATILE_DANGER' && isActiveStormAttack) ||
      features['h1_volatility'] === 'H1_EXTREME_STORM_PUMP_DUMP';
    const hasCriticalRisk = isVolDangerCritical ||
      features['h1_volume_burst'] === 'H1_VOL_BURST_DANGER' ||
      features['risk_interaction'] === 'INTERACTION_STALE_BOUNCE_RUNAWAY' ||
      features['risk_interaction'] === 'INTERACTION_HIGH_VOLATILITY_WEAK_SETUP' ||
      features['risk_interaction'] === 'INTERACTION_PUNCTURE_RUNAWAY' ||
      features['puncture_interaction'] === 'INTERACTION_H1_M15_PUNCTURED';
    if (hasCriticalRisk) {
      // Khi tâm bão đang lao dốc hoặc dính rủi ro cấu trúc nặng, KHÔNG cho phép điểm thưởng lấp liếm rủi ro
      if (['realtime_volume', 'candle_shape', 'm15_candle_geometry', 'pre_entry_bounce', 'h1_candle_geometry'].includes(cat)) {
        mult = Math.min(1.00, mult);
      }
      if (isVolDangerCritical && mult > 1.00) {
        mult = Math.min(1.00, mult);
      }
    }

    if (cat === 'h1_volatility' && val === 'H1_EXTREME_STORM_PUMP_DUMP') {
      if (isBtcAligned && !isRunaway) {
        mult = hasRejection ? Math.max(stormH1Rej, 0.95) : Math.max(stormH1Raw, 0.85);
      } else if (hasRejection && !isRunaway) {
        mult = stormH1Rej;
      } else {
        mult = stormH1Raw;
      }
    }
    if (cat === 'm15_volatility' && val === 'M15_EXTREME_STORM') {
      if (isBtcAligned && !isRunaway) {
        mult = hasRejection ? Math.max(stormM15Rej, 0.95) : Math.max(stormM15Raw, 0.85);
      } else if (hasRejection && !isRunaway) {
        mult = stormM15Rej;
      } else {
        mult = stormM15Raw;
      }
    }
    if (cat === 'h1_volatility' && val === 'H1_VOLATILE_DANGER') {
      if (hasRejection && !isActiveStormAttack) {
        // 🎯 KỊCH BẢN 3: Đã có xác nhận rút chân sớm từ M15/H1 (Từ chối cản đẹp)
        mult = isBtcAligned ? 0.95 : 0.85;
      } else if (isActiveStormAttack) {
        // 🔥 KỊCH BẢN 1: TÂM BÃO ĐANG LAO DỐC (M15 Marubozu xả dốc, đâm thủng lụt, vol bão)
        // Dao rơi không có lực đỡ -> Phạt dứt khoát x0.55 để Veto cản bão (như ca RUNE)
        mult = 0.55;
      } else {
        // ❄️ KỊCH BẢN 2: BÃO NẾN ĐANG HẠ NHIỆT / TÍCH LŨY QUANH CẢN (Volatility Cooling & Hover)
        // H1 từng biến động nhưng M15 đã co hẹp biên độ, volume êm, không đâm thủng
        // Giữ mức phạt tự nhiên x0.75 - x0.80, để AI cân nhắc đa biến không bóp chết lệnh đón cản!
        mult = isBtcAligned ? 0.82 : 0.75;
      }
    }
    if (cat === 'realtime_volume' && val === 'VOL_BURST_DANGER') {
      const volSlPct = parseFloat(sig?.actualSlPct || rawMarketData?.actualSlPct || 0);
      const volLev = parseFloat(sig?.leverage || rawMarketData?.leverage || 0);
      const isWideSlOrLowLev = (volSlPct >= 3.0) || (volLev > 0 && volLev <= 4);
      const isCleanCandleForVol = !isRunaway && !isM15PuncturedDeep && !isM15Storm &&
        features['h1_candle_geometry'] !== 'H1_PUNCTURED_DEEP' &&
        features['candle_momentum'] !== 'MOMENTUM_COUNTER_PUMP_TRAIN' &&
        features['candle_momentum'] !== 'MOMENTUM_COUNTER_DUMP_TRAIN';
      if (isWideSlOrLowLev && isCleanCandleForVol) {
        mult = Math.max(mult, 0.92); // SL rộng (>=3%) / đòn bẩy thấp (<=4x) + nến sạch -> nổ volume hấp thụ tại cản
      } else if (isBtcAligned && hasRejection && !isRunaway) {
        mult = 0.88; // Nổ volume nhưng thuận trend và rút râu
      } else if (isActiveStormAttack) {
        mult = 0.65; // Nổ volume trong nhịp xả dốc -> Phạt nặng
      }
    }
    if (cat === 'h1_volume_burst' && val === 'H1_VOL_BURST_DANGER') {
      const volSlPct = parseFloat(sig?.actualSlPct || rawMarketData?.actualSlPct || 0);
      const volLev = parseFloat(sig?.leverage || rawMarketData?.leverage || 0);
      const isWideSlOrLowLev = (volSlPct >= 3.0) || (volLev > 0 && volLev <= 4);
      const isCleanCandleForH1Vol = !isRunaway && !isM15PuncturedDeep && !isM15Storm &&
        features['h1_candle_geometry'] !== 'H1_PUNCTURED_DEEP' &&
        features['candle_momentum'] !== 'MOMENTUM_COUNTER_PUMP_TRAIN' &&
        features['candle_momentum'] !== 'MOMENTUM_COUNTER_DUMP_TRAIN';
      if (isWideSlOrLowLev && isCleanCandleForH1Vol) {
        mult = Math.max(mult, 0.95); // SL rộng (>=3%) / đòn bẩy thấp (<=4x) + nến sạch -> giảm nhẹ phạt H1 3-candle volume burst
      }
    }
    if (cat === 'm15_volatility' && val === 'M15_VOLATILE_DANGER') {
      if (isBtcAligned && !isRunaway) {
        mult = Math.max(mult, 0.88); // Nới nhẹ biến động M15 khi thuận đà BTC
      } else if (isWideSlOrLowLev && isH1Holding && !isRunaway && !isCounterTrainSig) {
        mult = Math.max(mult, 0.85); // Đồng bộ bot-new: SL rộng (2x-4x) + H1 giữ mốc -> chỉ cảnh báo -15%
      }
    }

    // 🛡️ SANITY GUARD: Khắc chế các yếu tố rủi ro ngược xu hướng và phân kỳ dòng tiền
    if (cat === 'risk_interaction' && val === 'INTERACTION_TREND_FLOW_CONFLICT') {
      const hasHoldingStructure = features['h1_candle_geometry'] === 'H1_HOLD_OR_HOVER' ||
        features['h1_candle_geometry'] === 'H1_REJECT_PINBAR' ||
        features['m15_candle_geometry'] === 'M15_HOLD_OR_HOVER' ||
        features['m15_candle_geometry'] === 'M15_REJECT_PINBAR' ||
        features['candle_shape'] === 'CANDLE_NORMAL' ||
        features['candle_shape'] === 'CANDLE_PINBAR_HAMMER' ||
        features['candle_shape'] === 'CANDLE_PINBAR_SHOOTING';
      if (hasHoldingStructure && !isRunaway && !isActiveStormAttack) {
        mult = Math.max(mult, 0.80); // Đón cản êm đềm: nới nhẹ về x0.80 thay vì phạt đè x0.70
      } else {
        mult = Math.min(mult, 0.70); // Bắt buộc phạt >= 30% khi vừa ngược trend vừa lệch dòng tiền trong bão
      }
    }
    if (cat === 'trend' && val === 'TREND_CONFLICT') {
      const hasHoldingStructure = features['h1_candle_geometry'] === 'H1_HOLD_OR_HOVER' ||
        features['h1_candle_geometry'] === 'H1_REJECT_PINBAR' ||
        features['m15_candle_geometry'] === 'M15_HOLD_OR_HOVER' ||
        features['m15_candle_geometry'] === 'M15_REJECT_PINBAR' ||
        features['candle_shape'] === 'CANDLE_NORMAL' ||
        features['candle_shape'] === 'CANDLE_PINBAR_HAMMER' ||
        features['candle_shape'] === 'CANDLE_PINBAR_SHOOTING';
      if (hasHoldingStructure && !isRunaway && !isActiveStormAttack) {
        // Nảy cản PP369 êm đềm: Phạt nhẹ 10-12% (x0.88 - x0.90) thay vì ép trần x0.78 dìm xác suất
        mult = Math.min(mult, 0.90);
        mult = Math.max(mult, 0.88);
      } else {
        // Có bão xả hoặc thủng mốc: Ép phạt nghiêm ngặt x0.78
        mult = Math.min(mult, 0.78);
      }
    }
    if (cat === 'ls_flow' && val === 'LS_DIVERGENCE') {
      mult = Math.min(mult, 0.82); // Dòng tiền phân kỳ không bao giờ được phép > 0.82
    }
    if (cat === 'trend' && val === 'TREND_M15_ALIGNED') {
      mult = Math.max(mult, 1.20); // M15 cấu trúc hoàn chỉnh khi H1 sideway đảm bảo được cộng thưởng
    }

    // 🛡️ SANITY GUARD: Bắt đỉnh/đáy ngược xu hướng mạnh (Counter-Trend vs Strong ADX)
    // Đối với lệnh Limit đón đầu PP369:
    // Nếu có mốc cản Price Action hoặc nến đang giữ cấu trúc đón Limit (HOLD_OR_HOVER, REJECT_PINBAR, CANDLE_NORMAL):
    // Và KHÔNG có bão xả lao dốc (isRunaway = false, isActiveStormAttack = false):
    // Giữ trung tính mult = 1.00 (không phạt kép làm méo mó xác suất lệnh đón cản)!
    if (features['trend'] === 'TREND_CONFLICT' && cat === 'adx_strength' && val === 'ADX_STRONG_TREND') {
      const hasSolidSR = features['price_action'] === 'PA_1_LEVEL' || features['price_action'] === 'PA_2_LEVELS';
      const hasHoldingStructure = features['h1_candle_geometry'] === 'H1_HOLD_OR_HOVER' ||
        features['h1_candle_geometry'] === 'H1_REJECT_PINBAR' ||
        features['m15_candle_geometry'] === 'M15_HOLD_OR_HOVER' ||
        features['m15_candle_geometry'] === 'M15_REJECT_PINBAR' ||
        features['candle_shape'] === 'CANDLE_NORMAL' ||
        features['candle_shape'] === 'CANDLE_PINBAR_HAMMER' ||
        features['candle_shape'] === 'CANDLE_PINBAR_SHOOTING';
      if ((hasSolidSR || hasHoldingStructure) && !isRunaway && !isActiveStormAttack) {
        mult = 1.00; // Giữ trung tính 1.00, xóa bỏ hoàn toàn phạt kép khi đón cản êm đềm!
      } else {
        const effectiveCounterMult = (hasSolidSR || hasHoldingStructure) ? Math.max(counterTrendMult, 0.70) : counterTrendMult;
        mult = Math.min(mult, effectiveCounterMult);
      }
    }

    // 🛡️ SANITY GUARD: Phân cấp hệ số Sóng BTC (btc_wave)
    if (cat === 'btc_wave') {
      if (val === 'BTC_ALIGNED') {
        mult = Math.max(mult, 1.05);
      } else if (val === 'BTC_PULLBACK_HEALTHY' || val === 'BTC_NEUTRAL') {
        mult = 1.00; // Hoàn toàn trung tính, không phạt nhịp chỉnh lành mạnh!
      } else if (val === 'BTC_COUNTER') {
        // Phân cấp rủi ro theo Vốn hóa & Cản S/R khi BTC thực sự xác nhận sóng ngược:
        const hasSolidSR = (features['price_action'] && features['price_action'] !== 'PA_0_LEVEL') ||
          (features['sr_quality'] && features['sr_quality'] !== 'SR_NONE');
        if (rank <= 30) {
          mult = hasSolidSR ? 0.95 : 0.90; // Top 30 Bluechip: thanh khoản dày, mốc 369 giữ tốt, chỉ phạt nhẹ
        } else if (rank <= 150) {
          mult = hasSolidSR ? 0.90 : 0.80; // Midcap
        } else {
          // Lowcap (> 150): Phạt nặng để phòng ngừa nguy cơ xả tháo cống cạn thanh khoản
          mult = hasSolidSR ? 0.75 : 0.65;
        }
      }
    }

    // 🛡️ SANITY GUARD: Hiệu chỉnh khung thời gian cho lệnh Swing (2x-4x / SL >= 3%)
    // Nhóm 2 (M15): M15 đâm lụt đơn lẻ khi H1 vẫn giữ mốc -> giảm phạt thay vì tử hình; bẫy râu M15 -> nới nhẹ; BTC M15 storm thuận chiều -> không phạt
    if (isWideSlOrLowLev && isH1Holding) {
      if ((cat === 'puncture_interaction' && val === 'INTERACTION_M15_PUNCTURED_DEEP') ||
          (cat === 'm15_candle_geometry' && val === 'M15_PUNCTURED_DEEP')) {
        mult = Math.max(mult, 0.80);
      } else if (cat === 'm15_candle_geometry' && val === 'M15_PUNCTURED_LIGHT') {
        mult = Math.max(mult, 0.88);
      } else if (cat === 'candle_shape' && (val === 'CANDLE_MARUBOZU_DUMP' || val === 'CANDLE_MARUBOZU_PUMP') &&
                 !isCounterTrainSig && features['h1_volatility'] !== 'H1_EXTREME_STORM_PUMP_DUMP') {
        mult = Math.max(mult, 0.72); // M15 Marubozu đơn lẻ khi H1 giữ mốc & SL rộng (2x-4x) -> phạt -28% thay vì -55%
      }
    }
    // Nhóm 2b (H1 Puncture khi kèo sạch trên cấu hình SL rộng / 2x-4x):
    // - H1_PUNCTURED_LIGHT (case XLM): chớm lụt nhẹ khi M15/vol sạch -> phạt tối đa -22% (x0.78) thay vì -46%
    // - INTERACTION_H1_PUNCTURED_DEEP (case BLUAI): H1 trước lụt sâu nhưng M15 đã bình ổn & không bão/vol nổ (fakeout) -> nâng sàn x0.65 thay vì x0.40
    // - Vẫn giữ nguyên phạt nặng nếu cả H1+M15 cùng lụt (INTERACTION_H1_M15_PUNCTURED) hoặc đang bão/vol burst/ngược tàu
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
    if (cat === 'btc_storm' && val === 'BTC_STORM_VOLATILE') {
      const stormDir = rawMarketData?.signalMetrics?.btcStormDir || rawMarketData?.btcStormDir || null;
      const stormPct = parseFloat(rawMarketData?.signalMetrics?.btcM15Pct ?? rawMarketData?.btcM15Pct ?? 0);
      const isBtcStormAligned = (isLongSig && stormDir === 'PUMP') ||
        (isShortSig && stormDir === 'DUMP') ||
        (!stormDir && isBtcAligned);
      if (isBtcStormAligned) {
        mult = 1.00; // BTC M15 biến động thuận chiều lệnh -> không phạt oan -57%
      } else if (stormPct >= 1.8) {
        mult = Math.min(mult, 0.55); // BTC M15 bão ngược cực mạnh >= 1.8% -> vẫn giữ phạt nặng
      } else if (isWideSlOrLowLev) {
        mult = Math.max(mult, 0.78); // Đòn bẩy thấp + BTC M15 < 1.8% -> chỉ cảnh báo vừa phải
      }
    }

    // Nhóm 1 (Sub-5m Microstructure): CVD 5p trung tính hóa phân kỳ ngược (không để trọng số cũ x0.80 phạt oan) & giảm thưởng ảo; BTC Flash 3p & Tường L2 tức thời giảm phạt cho lệnh giữ nhiều giờ
    if (cat === 'cvd_momentum' && val === 'CVD_DIVERGENCE_OPPOSING') {
      mult = 1.00;
    }
    if (cat === 'cvd_momentum' && val === 'CVD_SURGE_ALIGNED' && isWideSlOrLowLev) {
      mult = Math.min(mult, 1.05);
    }
    if (cat === 'btc_flash' && isWideSlOrLowLev) {
      if (val === 'BTC_FLASH_DUMP_ACTIVE' || val === 'BTC_FLASH_PUMP_ACTIVE') {
        if (!isRunaway && features['h1_candle_geometry'] !== 'H1_PUNCTURED_DEEP' && !isCounterTrainSig) {
          mult = Math.max(mult, 0.80); // Cú giật 3 phút trên Maker LIMIT SL rộng -> cảnh báo -20% thay vì tử hình -92%
        } else {
          mult = Math.min(mult, 0.40);
        }
      } else if (val === 'BTC_FLASH_DUMP_MODERATE' || val === 'BTC_FLASH_PUMP_MODERATE') {
        mult = Math.max(mult, 0.90);
      }
    }

    // 🛡️ SANITY GUARD: Khóa trần phạt cho rủi ro thanh khoản cực đoan (Spread toác & Tường cản L2)
    // Không để trọng số dataset cũ (thiếu dữ liệu vi cấu trúc) vô hiệu hóa spreadWideMult / wallBlockMult
    if (cat === 'spread_slippage' && val === 'SPREAD_WIDE_DANGER') {
      mult = Math.min(mult, spreadWideMult);
    }
    if (cat === 'orderbook_wall' && val === 'WALL_OPPOSING_BLOCK') {
      if (isWideSlOrLowLev) {
        mult = Math.max(mult, 0.90); // Tường L2 chỉ tồn tại vài phút, không tử hình lệnh TP nhiều giờ
      } else {
        mult = Math.min(mult, wallBlockMult);
      }
    }
    if (cat === 'orderbook_wall' && val === 'WALL_CRUSHING_ENTRY') {
      mult = Math.min(mult, 0.65); // Tường đè sát Entry 0.25% vẫn giữ cảnh báo
    }

    combinedMultiplier *= mult;

    if (mult >= 1.03) {
      keyFactors.push(`+ ${val} (x${mult.toFixed(2)})`);
    } else if (mult <= 0.97) {
      keyFactors.push(`- ${val} (x${mult.toFixed(2)})`);
    }
  }

  // Calculate posterior win probability using odds-ratio Bayesian update
  const priorOdds = priorWin / (1 - priorWin);
  const posteriorOdds = priorOdds * combinedMultiplier;
  let winProb = (posteriorOdds / (1 + posteriorOdds)) * 100;

  // Bound winProbability strictly between 5% and 95%
  winProb = Math.max(5.0, Math.min(95.0, winProb));

  // ── TỰ ĐỘNG NẠP NGƯỠNG TỐI ƯU DO AI TỰ HỌC (AUTONOMOUS THRESHOLD CALIBRATION) ──
  // Dùng đúng ngưỡng do AI tự hiệu chuẩn từ dữ liệu thực tế (không cộng/trừ cứng thủ công vào threshold)
  const optimalTh = _modelConfig?.optimalThresholds || {};
  const aiLearnedThreshold = typeof optimalTh.uniform === 'number'
    ? optimalTh.uniform
    : (typeof optimalTh.top150 === 'number' ? optimalTh.top150 : (typeof optimalTh.thresholdApprovalPct === 'number' ? optimalTh.thresholdApprovalPct : 48.0));
  const threshold = aiLearnedThreshold;

  // ── 🎯 TÍNH TOÁN LỢI NHUẬN KỲ VỌNG RÒNG (NET EXPECTED VALUE - NET EV) SAU PHÍ & TRƯỢT GIÁ ──
  // Dùng đòn bẩy thực tế của lệnh (không giả định cứng SL = -50% ROI như bản cũ) và trừ phí khứ hồi + trượt giá (0.12% notional)
  const ROUNDTRIP_FEE_SLIPPAGE_PCT = parseFloat(process.env.ROUNDTRIP_FEE_SLIPPAGE_PCT || '0.12');
  const envMinEvRoi = process.env.MIN_NET_EV_ROI;
  const learnedMinEvRoi = typeof optimalTh.minExpectedEvRoi === 'number' ? optimalTh.minExpectedEvRoi : 0.5;
  const minEvRoiThreshold = (envMinEvRoi !== undefined && envMinEvRoi !== '') ? parseFloat(envMinEvRoi) : learnedMinEvRoi;

  // Khoảng cách SL/TP thực tế của lệnh
  const slCfg = _modelConfig?.adaptiveSlProfile;
  const aiLearnedMinSl = typeof slCfg?.optimalMinSlPct === 'number'
    ? slCfg.optimalMinSlPct
    : (typeof slCfg?.top150MinSlPct === 'number' ? slCfg.top150MinSlPct : 1.5);
  const defaultSlPct = aiLearnedMinSl;
  const effSlPct = (typeof sig.actualSlPct === 'number' && sig.actualSlPct > 0)
    ? sig.actualSlPct
    : Math.max(defaultSlPct, Math.min(3.0, (typeof gridWidthPct === 'number' && gridWidthPct > 0 ? gridWidthPct : 3.0) * 0.5));

  const mfeMaeCfg = _modelConfig?.mfeMaeProfile;
  const learnedTpGridRatio = typeof mfeMaeCfg?.optimalTpGridRatio === 'number'
    ? mfeMaeCfg.optimalTpGridRatio
    : 0.50;
  const tpGridPct = (typeof sig.actualTpPct === 'number' && sig.actualTpPct > 0)
    ? sig.actualTpPct
    : Math.max(effSlPct * 1.5, gridWidthPct * learnedTpGridRatio);

  const effLeverage = Math.max(1, parseFloat(sig.leverage || rawMarketData?.leverage || 5));
  const feeRoi = ROUNDTRIP_FEE_SLIPPAGE_PCT * effLeverage;
  const estSlRoi = (effSlPct * effLeverage) + feeRoi;
  const estTpRoi = Math.max(0.5, (tpGridPct * effLeverage) - feeRoi);

  const winProbDec = winProb / 100.0;
  const evRoi = (winProbDec * estTpRoi) - ((1.0 - winProbDec) * estSlRoi);
  const tradeMargin = parseFloat(sig.margin) || 20;
  const evUsd = (evRoi / 100.0) * tradeMargin;

  // 🛡️ TỶ LỆ R:R SCALPING HỢP LÝ — Đọc trực tiếp từ adaptiveRrProfile trong mô hình AI:
  const rrRatio = effSlPct > 0 ? (tpGridPct / effSlPct) : 1.0;
  const rrProfile = _modelConfig?.adaptiveRrProfile?.minRrByWinProb;
  let minRequiredRr = 0.80;
  if (rrProfile) {
    if (winProb >= 65.0 && typeof rrProfile['65.0'] === 'number') minRequiredRr = rrProfile['65.0'];
    else if (winProb >= 60.0 && typeof rrProfile['60.0'] === 'number') minRequiredRr = rrProfile['60.0'];
    else if (winProb >= 57.5 && typeof rrProfile['57.5'] === 'number') minRequiredRr = rrProfile['57.5'];
    else if (winProb >= 55.0 && typeof rrProfile['55.0'] === 'number') minRequiredRr = rrProfile['55.0'];
    else minRequiredRr = typeof rrProfile['floor'] === 'number' ? rrProfile['floor'] : 0.80;
  } else {
    minRequiredRr = (winProb >= 65.0) ? 0.55
      : (winProb >= 60.0) ? 0.60
        : (winProb >= 57.5) ? 0.65
          : (winProb >= 55.0) ? 0.70
            : 0.80;
  }
  const isRrAcceptable = rrRatio >= minRequiredRr;

  // ── AI LÀ NGƯỜI RA QUYẾT ĐỊNH 100% ĐỊNH LƯỢNG — XÓA BỎ HOÀN TOÀN LỆNH CẤM CỨNG (NO HARD BOOLEAN VETOES) ──
  // Quyết định phê duyệt chuẩn dựa trên 3 trụ cột định lượng:
  // 1. Xác suất thắng Bayesian (winProb >= threshold) sau khi đã tích lũy toàn bộ điểm thưởng/phạt
  // 2. Lợi nhuận kỳ vọng thực nghiệm dương (evRoi >= minEvRoiThreshold)
  // 3. Tỷ lệ R:R đáp ứng tiêu chuẩn thích ứng (isRrAcceptable)
  const isStandardApproved = winProb >= threshold && evRoi >= minEvRoiThreshold && isRrAcceptable;
  const factorSummary = keyFactors.length > 0 ? keyFactors.join(', ') : 'Điều kiện trung tính';

  // Chẩn đoán nhân tố rủi ro nổi bật (nếu có)
  const hasRejectionConfirmation =
    features['h1_candle_geometry'] === 'H1_REJECT_PINBAR' ||
    features['m15_candle_geometry'] === 'M15_REJECT_PINBAR' ||
    features['candle_shape'] === 'CANDLE_PINBAR_HAMMER' ||
    features['candle_shape'] === 'CANDLE_PINBAR_SHOOTING';
  const isOpposingRunaway = (sig.signal === 'LONG' || sig.signal === 'BUY')
    ? (features['candle_shape'] === 'CANDLE_MARUBOZU_DUMP')
    : (features['candle_shape'] === 'CANDLE_MARUBOZU_PUMP');
  const isBtcAlignedSig = features['btc_wave'] === 'BTC_ALIGNED' ||
    features['btc_wave'] === 'BTC_PULLBACK_HEALTHY' ||
    (rawMarketData?.btcFlashDump && (sig.signal === 'SHORT' || sig.signal === 'SELL')) ||
    (rawMarketData?.btcFlashPump && (sig.signal === 'LONG' || sig.signal === 'BUY'));
  const isExtremeStormCondition = (features['h1_volatility'] === 'H1_EXTREME_STORM_PUMP_DUMP' || features['m15_volatility'] === 'M15_EXTREME_STORM') &&
    (!hasRejectionConfirmation || isOpposingRunaway) &&
    !(isBtcAlignedSig && !isOpposingRunaway);
  const isStrongCounterTrendCondition = (features['trend'] === 'TREND_CONFLICT' || features['trend'] === 'TREND_COUNTER') &&
    features['adx_strength'] === 'ADX_STRONG_TREND' &&
    (isOpposingRunaway || features['puncture_interaction'] === 'INTERACTION_H1_M15_PUNCTURED' || features['h1_candle_geometry'] === 'H1_PUNCTURED_DEEP');
  const isOpposingWickCondition = features['wick_rejection'] === 'OPPOSING_WICK_TRAP';
  const isEconomicRedCondition = features['economic_calendar'] === 'CALENDAR_RED_DANGER';
  const isSpreadDangerCondition = features['spread_slippage'] === 'SPREAD_WIDE_DANGER';
  const isBtcFlashCondition = (features['btc_flash'] === 'BTC_FLASH_DUMP_ACTIVE' && (sig.signal === 'LONG' || sig.signal === 'BUY')) ||
    (features['btc_flash'] === 'BTC_FLASH_PUMP_ACTIVE' && (sig.signal === 'SHORT' || sig.signal === 'SELL'));
  const isWallBlockedCondition = features['orderbook_wall'] === 'WALL_OPPOSING_BLOCK' && features['cvd_momentum'] !== 'CVD_SURGE_ALIGNED' && !isWideSlOrLowLev;

  // ── LÀN CẬN BIÊN (BORDERLINE CLEAN-STRUCTURE HIGH-R:R LANE) ──
  // Dành cho kèo sạch hoàn toàn mọi rủi ro bão/đâm thủng/râu ngược/spread/tường L2, R:R cao & EV dương >= minEvRoiThreshold,
  // điểm Confluence mạnh, chỉ thiếu sát ngưỡng WinProb trong [max(35%, threshold - 5%), threshold).
  // Bậc R:R toán học bảo vệ EV dương: >= 1.80R khi WinProb >= 38%, >= 2.00R khi 35% <= WinProb < 38%.
  // Không cắt TP về 1.5R khi WinProb < 42% (tránh biến kèo EV dương thành EV âm).
  const enableBorderline = process.env.ENABLE_BORDERLINE_LANE !== 'false';
  const borderlineMinProb = Math.max(
    parseFloat(process.env.BORDERLINE_MIN_WINPROB || '35.0'),
    threshold - parseFloat(process.env.BORDERLINE_MAX_GAP_PCT || '5.0')
  );
  const borderlineBaseRr = parseFloat(process.env.BORDERLINE_MIN_RR || '1.80');
  const borderlineMinRr = (winProb < 38.0) ? Math.max(borderlineBaseRr, 2.00) : borderlineBaseRr;
  const borderlineMinScore = (rank <= 50) ? 7.0 : 8.0;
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
    isOpposingRunaway;
  const hasBlockingRiskForBorderline =
    hasAnyVolatilityStorm ||
    hasAnyPunctureOrTrain ||
    isExtremeStormCondition ||
    isStrongCounterTrendCondition ||
    isOpposingWickCondition ||
    isEconomicRedCondition ||
    isSpreadDangerCondition ||
    isBtcFlashCondition ||
    isWallBlockedCondition;
  const isScoreStrongForBorderline = (typeof sig.score === 'number') ? (sig.score >= borderlineMinScore) : true;
  const isBorderlineApproved = Boolean(
    enableBorderline &&
    !isStandardApproved &&
    winProb >= borderlineMinProb &&
    winProb < threshold &&
    rrRatio >= borderlineMinRr &&
    evRoi >= minEvRoiThreshold &&
    isRrAcceptable &&
    isScoreStrongForBorderline &&
    !hasBlockingRiskForBorderline
  );

  const isApproved = isStandardApproved || isBorderlineApproved;
  const recommendedTpRatio = (isBorderlineApproved && winProb >= 42.0) ? 1.50 : null;

  let vetoCategory = null;
  let reasonText = '';

  if (!isApproved) {
    if (winProb < threshold) {
      if (isBtcFlashCondition) {
        vetoCategory = features['btc_flash'];
        reasonText = `[AI VETO BÃO BTC FLASH] Phát hiện ${features['btc_flash']} ngược chiều lệnh kéo xác suất ${winProb.toFixed(1)}% < ${threshold}%! [Rank #${rank}] (${factorSummary})`;
      } else if (features['btc_wave'] === 'BTC_COUNTER' && features['trend'] === 'TREND_CONFLICT') {
        // 🛡️ VETO THÔNG MINH PHÂN CẤP:
        // Khi cả BTC và Altcoin đều ngược trend, CHỈ VETO khi là Lowcap (> 150) hoặc không có cản S/R bảo vệ!
        const hasSolidSR = (features['price_action'] && features['price_action'] !== 'PA_0_LEVEL') ||
          (features['sr_quality'] && features['sr_quality'] !== 'SR_NONE');
        const isHighRiskTarget = rank > 150 || !hasSolidSR;
        if (isHighRiskTarget) {
          vetoCategory = 'BTC_COUNTER_TREND_CONFLICT';
          const riskTag = (rank > 150 && !hasSolidSR)
            ? 'Altcoin Low-cap & thiếu cản'
            : (rank > 150 ? 'Altcoin Low-cap' : 'Thiếu cản S/R bảo vệ');
          reasonText = `[AI VETO NGƯỢC SÓNG KÉP BTC] ${riskTag} ngược xu hướng trong khi BTC ngược sóng kéo xác suất ${winProb.toFixed(1)}% < ${threshold}%! [Rank #${rank}] (${factorSummary})`;
        }
      } else if (isStrongCounterTrendCondition) {
        vetoCategory = 'COUNTER_STRONG_TREND_DANGER';
        reasonText = `[AI VETO CẢN TÀU XU HƯỚNG] Tín hiệu ngược xu hướng trong khi xung lực xu hướng đối lập quá mạnh (TREND_CONFLICT + ADX_STRONG_TREND) kéo xác suất ${winProb.toFixed(1)}% < ${threshold}%! [Rank #${rank}] (${factorSummary})`;
      } else if (isOpposingWickCondition) {
        vetoCategory = 'OPPOSING_WICK_TRAP';
        reasonText = `[AI VETO BẪY RÚT RÂU] Nến M15 bị rút râu ngược chiều >= 50% (OPPOSING_WICK_TRAP), phe đối lập vừa đẩy giá cực mạnh kéo xác suất ${winProb.toFixed(1)}% < ${threshold}%! [Rank #${rank}] (${factorSummary})`;
      } else if (isExtremeStormCondition) {
        vetoCategory = features['h1_volatility'] === 'H1_EXTREME_STORM_PUMP_DUMP' ? 'H1_EXTREME_STORM' : 'M15_EXTREME_STORM';
        reasonText = `[AI VETO BÃO NẾN CỰC ĐẠI] ${vetoCategory} (Biên độ nến vượt ngưỡng an toàn kéo xác suất ${winProb.toFixed(1)}% < ${threshold}%) [Rank #${rank}] (${factorSummary})`;
      } else if (isEconomicRedCondition) {
        vetoCategory = 'ECONOMIC_BLACKOUT_DANGER';
        reasonText = `[AI VETO LỊCH KINH TẾ ĐỎ] Đang trong cửa sổ bão giá CPI / FOMC / NFP kéo xác suất an toàn ${winProb.toFixed(1)}% < ${threshold}%! [Rank #${rank}] (${factorSummary})`;
      } else if (isSpreadDangerCondition) {
        vetoCategory = 'SPREAD_WIDE_DANGER';
        const maxTh = rank <= 50 ? '0.04%' : (rank <= 150 ? '0.06%' : '0.08%');
        reasonText = `[AI VETO ĐỘ DÃN SPREAD] Chênh lệch Bid-Ask vượt ngưỡng (>${maxTh}), trượt giá kéo xác suất ${winProb.toFixed(1)}% < ${threshold}%! [Rank #${rank}] (${factorSummary})`;
      } else if (isWallBlockedCondition) {
        vetoCategory = 'ORDERBOOK_WALL_BLOCK';
        reasonText = `[AI VETO TƯỜNG CẢN SỔ LỆNH] Phát hiện bức tường thanh khoản khổng lồ chắn trước TP kéo xác suất ${winProb.toFixed(1)}% < ${threshold}%! [Rank #${rank}] (${factorSummary})`;
      } else if (features['puncture_interaction'] && (features['puncture_interaction'] === 'INTERACTION_H1_M15_PUNCTURED' || features['puncture_interaction'].startsWith('INTERACTION_H1_'))) {
        vetoCategory = features['puncture_interaction'];
        reasonText = `[ĐÁNH GIÁ RỦI RO AI: ${features['puncture_interaction']}] Nến đâm lụt qua Entry, xác suất thắng ${winProb.toFixed(1)}% < ${threshold}% [Rank #${rank}] (${factorSummary})`;
      } else if (features['risk_interaction'] === 'INTERACTION_STALE_BOUNCE_RUNAWAY') {
        vetoCategory = 'INTERACTION_STALE_BOUNCE_RUNAWAY';
        reasonText = `[AI VETO ĐỘ NẢY MẠNH PHÁ CẢN] Giá đã nảy cực xa mốc cản kết hợp rủi ro Lowcap/Bão kéo xác suất ${winProb.toFixed(1)}% < ${threshold}%! [Rank #${rank}] (${factorSummary})`;
      } else if (features['risk_interaction'] && features['risk_interaction'].startsWith('INTERACTION_') && features['risk_interaction'] !== 'INTERACTION_BALANCED') {
        vetoCategory = features['risk_interaction'];
        reasonText = `[ĐÁNH GIÁ RỦI RO AI: ${features['risk_interaction']}] Xác suất thắng ${winProb.toFixed(1)}% < ${threshold}% [Rank #${rank}] (${factorSummary})`;
      } else {
        vetoCategory = `WINPROB_LT_${threshold}`;
        reasonText = `Xác suất thắng ${winProb.toFixed(1)}% < ${threshold}% [Rank #${rank}] (${factorSummary})`;
      }
    } else if (!isRrAcceptable) {
      vetoCategory = 'BAD_RR_LESS_THAN_1';
      reasonText = `[RỦI RO R:R < 1.0] Tỷ lệ R:R không đạt chuẩn (TP ${tpGridPct.toFixed(2)}% / SL ${effSlPct.toFixed(2)}% = ${rrRatio.toFixed(2)}:1 < ${minRequiredRr.toFixed(2)}:1) [Rank #${rank}] (${factorSummary})`;
    } else if (evRoi < minEvRoiThreshold) {
      vetoCategory = 'EV_BELOW_THRESHOLD';
      const rrNotice = (effSlPct > tpGridPct) ? ` [R:R bất lợi: Cản SL ${effSlPct.toFixed(2)}% > TP ${tpGridPct.toFixed(2)}%]` : '';
      reasonText = `[AI VETO EV THẤP] Xác suất thắng ${winProb.toFixed(1)}% >= ${threshold}%, nhưng Lợi Nhuận Kỳ Vọng (EV) không đạt chuẩn (${evRoi.toFixed(2)}% < ${minEvRoiThreshold.toFixed(2)}% ROI, $${evUsd.toFixed(2)})${rrNotice} (${factorSummary})`;
    } else {
      vetoCategory = 'AI_VETO';
      reasonText = `Phủ quyết bởi AI [Rank #${rank}] (${factorSummary})`;
    }
  } else if (isBorderlineApproved) {
    const tpTag = recommendedTpRatio ? `TP ${recommendedTpRatio.toFixed(1)}R` : `Giữ TP gốc ${rrRatio.toFixed(2)}R`;
    reasonText = `[BORDERLINE LANE | Full Margin | ${tpTag}] Xác suất thắng ${winProb.toFixed(1)}% (ngưỡng chuẩn ${threshold}%) [Rank #${rank}] | R:R gốc ${rrRatio.toFixed(2)}:1 >= ${borderlineMinRr.toFixed(2)} & EV = +${evRoi.toFixed(2)}% ROI ($${evUsd.toFixed(2)}) (${factorSummary})`;
  } else {
    reasonText = `Xác suất thắng ${winProb.toFixed(1)}% >= ${threshold}% [Rank #${rank}] & EV = +${evRoi.toFixed(2)}% ROI ($${evUsd.toFixed(2)}) (${factorSummary})`;
  }

  const isTrendRunnerEligible = isStandardApproved && (
    (features['trend'] === 'TREND_PERFECT' || features['trend'] === 'TREND_EMA') &&
    (features['adx_strength'] === 'ADX_STRONG_TREND' || features['ls_flow'] === 'LS_GOLD' || evRoi >= 10.0)
  );

  return {
    winProbability: parseFloat(winProb.toFixed(1)),
    threshold: parseFloat(threshold.toFixed(1)),
    expectedValueRoi: parseFloat(evRoi.toFixed(2)),
    expectedValueUsd: parseFloat(evUsd.toFixed(2)),
    isApproved,
    isBorderlineApproved,
    recommendedTpRatio,
    isTrendRunnerEligible,
    vetoCategory,
    reason: reasonText,
    keyFactors,
  };
}

/**
 * Log evaluation result to data/ai_evaluations.jsonl for shadow testing
 */
function recordAIEvaluation(sig, aiEval) {
  try {
    const record = {
      timestamp: Date.now(),
      symbol: sig.symbol || sig.sym,
      signal: sig.signal,
      targetLevel: sig.targetLevel,
      score: sig.score,
      winProbability: aiEval.winProbability,
      expectedValueRoi: aiEval.expectedValueRoi,
      expectedValueUsd: aiEval.expectedValueUsd,
      isApprovedByAI: aiEval.isApproved,
      aiReason: aiEval.reason,
      marketCapRank: sig.marketCapRank || null,
      gridWidthPct: sig.gridWidthPct || null,
      scoreReasons: sig.scoreReasons || [],
    };
    const line = JSON.stringify(record) + '\n';
    fs.appendFile(AI_EVALUATIONS_FILE, line, 'utf8', (err) => {
      if (err) log.error(`[AI Reviewer] Lỗi ghi file ai_evaluations.jsonl: ${err.message}`);
    });
  } catch (err) {
    log.error(`[AI Reviewer] Lỗi ghi log đánh giá AI: ${err.message}`);
  }
}

function getAIModelConfig() {
  if (!_modelConfig) loadAIModel();
  return _modelConfig;
}

module.exports = {
  evaluateSignalWithAI,
  recordAIEvaluation,
  loadAIModel,
  checkModelHotReload,
  getAIModelConfig,
};
