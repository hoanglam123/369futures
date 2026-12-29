'use strict';

/**
 * signalEngine.js — Động cơ Xử lý Tín hiệu Định lượng 100% (Pure Deterministic Signal Engine)
 *
 * Chuyển giao hoàn toàn luồng ra quyết định vào lệnh từ AI sang Thuật toán Toán học:
 * 1. Nhận danh sách setups từ Confluence Scorer
 * 2. Phân loại Tier 1 (>= 7.0đ) và Tier 2 (>= 8.0đ)
 * 3. Chốt chặn bảo vệ: Directional Circuit Breaker, SL Cooldown, Bounce Cooldown, BTC Flash Guard
 * 4. Tính toán TP, SL, R:R, Đòn bẩy qua calculateTierSLTP (0.01ms)
 * 5. Thẩm định vi cấu trúc nến qua Risk Gatekeeper (AI Bản thân cục bộ, 0 Token)
 * 6. Kèo bị VETO -> Tự động chuyển giao sang Shadow Tracker để đánh giá mở khóa sớm
 * 7. Sinh danh sách lệnh chuẩn xác đẩy vào addTrades / Binance
 */

const axios                       = require('axios');
const { calculateTierSLTP }       = require('./tierSLTP');
const { evaluateSignal }          = require('./riskGatekeeper');
const { isDirectionLocked }       = require('./directionalCircuitBreaker');
const { isSymbolInCooldown, getRemainingCooldownHours } = require('./cooldownManager');
const { isLevelBounceCooldown }   = require('./bounceCancel');
const { checkBtcFlashStatus }     = require('./btcFlashGuard');
const { recordOppositeBreadthSignal, checkWhipsawEntryFreeze } = require('./btcWaveHarvest');
const { getMajorLevelTradePolicy } = require('./btcMajorLevelGuard');
const { registerShadowTrade, isShadowPositionActive } = require('./shadowTracker');
const { getMarkPrice, getPrices } = require('../pp369/stream');
const { fetchH1Historical, fetchH1Recent, fetchM15Recent } = require('./candleCache');
const { getSymbolInfo, getUsdtBalance, getBalanceInfo } = require('./binanceTrader');
const { isTop50Symbol, getMarketCapRank } = require('./confluenceScorer');
const { isIpBanned }              = require('./rateLimitGuard');
const { log }                     = require('./logger');

const _microCache = new Map(); // sym -> { ts, spreadPct, bidVol, askVol }
const MICRO_TTL_MS = 15_000;

const _engineScanStats = { rejectMath: 0, rejectGatekeeper: 0, ordersDispatched: 0 };
function consumeEngineScanStats() {
  const snap = { ..._engineScanStats };
  _engineScanStats.rejectMath = 0;
  _engineScanStats.rejectGatekeeper = 0;
  _engineScanStats.ordersDispatched = 0;
  return snap;
}

/**
 * Lấy vi cấu trúc sổ lệnh L2 (5 mức giá đầu — weight=2, cache 15s, fail-open).
 * Tính spread_slippage và orderbook_wall thời gian thực tại 0ms cho Top 1–2 ứng viên.
 */
async function fetchOrderbookMicrostructure(symbol, isLong) {
  const fallback = { spreadPct: 0, orderbookWall: 'CLEAR' };
  if (isIpBanned() || process.env.DISABLE_MICROSTRUCTURE_FETCH === 'true') return fallback;
  const cleanSym = (symbol || '').toUpperCase().replace(/USDT$/, '');
  const now = Date.now();
  let cached = _microCache.get(cleanSym);

  if (!cached || (now - cached.ts >= MICRO_TTL_MS)) {
    try {
      const res = await axios.get('https://fapi.binance.com/fapi/v1/depth', {
        params: { symbol: `${cleanSym}USDT`, limit: 5 },
        timeout: 2500
      });
      const bids = res.data?.bids || [];
      const asks = res.data?.asks || [];
      if (bids.length > 0 && asks.length > 0) {
        const bestBid = parseFloat(bids[0][0]);
        const bestAsk = parseFloat(asks[0][0]);
        const spreadPct = bestBid > 0 ? ((bestAsk - bestBid) / bestBid) * 100 : 0;
        const bidVol = bids.reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0);
        const askVol = asks.reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0);
        cached = { ts: now, spreadPct, bidVol, askVol };
        if (_microCache.size >= 100) _microCache.delete(_microCache.keys().next().value);
        _microCache.set(cleanSym, cached);
      }
    } catch (_) {
      return fallback;
    }
  }

  if (!cached) return fallback;
  const { spreadPct, bidVol, askVol } = cached;
  const supportVol  = isLong ? bidVol : askVol;
  const opposingVol = isLong ? askVol : bidVol;
  let orderbookWall = 'CLEAR';
  if (supportVol > 0 && opposingVol / supportVol >= 3.5) {
    orderbookWall = 'OPPOSING_BLOCK';
  } else if (opposingVol > 0 && supportVol / opposingVol >= 2.5) {
    orderbookWall = 'SUPPORT_SHIELD';
  }
  return { spreadPct: parseFloat(spreadPct.toFixed(4)), orderbookWall };
}

const _preFillMicroCache = new Map();
const PREFILL_MICRO_TTL_MS = 3500;

/**
 * Quét vi cấu trúc sổ lệnh L2 (depth=20) + dòng tiền Taker (aggTrades=120) sát Entry cho AI Pre-Fill Cancel (đồng bộ bot-h4).
 * Chỉ chạy khi lệnh LIMIT chờ khớp áp sát Entry (<= 0.35% hoặc đã chạm Entry) — fail-open khi lỗi API/IP ban.
 */
async function scanPreFillMicrostructure(symbol, entryPrice, direction, opts = {}) {
  const fallback = {
    spread: 'SPREAD_TIGHT_SAFE',
    spreadPct: 0.02,
    takerBuyRatio: 0.50,
    wall: 'WALL_CLEAR_PATH',
    wallPrice: null,
    wallNotionalUsd: 0,
  };
  if (isIpBanned() || process.env.DISABLE_MICROSTRUCTURE_FETCH === 'true') return fallback;
  const cleanSym = String(symbol || '').toUpperCase().replace(/USDT$/, '');
  const entry = Number(entryPrice);
  if (!cleanSym || !(entry > 0)) return fallback;

  const isLong = String(direction || 'LONG').toUpperCase() === 'LONG';
  const rank = Number(opts?.rank || 999);
  const slPct = parseFloat(opts?.slPct || 0);
  const leverage = parseFloat(opts?.leverage || 0);
  const tickSize = Number(opts?.tickSize || 0);
  const now = Date.now();

  const cacheKey = `${cleanSym}_${isLong ? 'L' : 'S'}`;
  const cached = _preFillMicroCache.get(cacheKey);
  if (cached && (now - cached.ts < PREFILL_MICRO_TTL_MS)) {
    return cached.data;
  }

  try {
    const [depthRes, tradesRes] = await Promise.all([
      axios.get('https://fapi.binance.com/fapi/v1/depth', {
        params: { symbol: `${cleanSym}USDT`, limit: 20 },
        timeout: 2000,
      }).catch(() => null),
      axios.get('https://fapi.binance.com/fapi/v1/aggTrades', {
        params: { symbol: `${cleanSym}USDT`, limit: 120 },
        timeout: 2000,
      }).catch(() => null),
    ]);

    // 1. Spread + Orderbook Wall từ depth L2 (đồng bộ ngưỡng phân tầng theo Rank & tickSize của bot-h4)
    let spread = 'SPREAD_TIGHT_SAFE';
    let spreadPct = 0.02;
    let wall = 'WALL_CLEAR_PATH';
    let wallPrice = null;
    let wallNotionalUsd = 0;

    const rawBids = depthRes?.data?.bids || [];
    const rawAsks = depthRes?.data?.asks || [];
    if (rawBids.length > 0 && rawAsks.length > 0) {
      const bids = rawBids.map(([p, q]) => ({ price: parseFloat(p), qty: parseFloat(q), notional: parseFloat(p) * parseFloat(q) }));
      const asks = rawAsks.map(([p, q]) => ({ price: parseFloat(p), qty: parseFloat(q), notional: parseFloat(p) * parseFloat(q) }));
      const bestBid = bids[0].price;
      const bestAsk = asks[0].price;
      if (bestBid > 0 && bestAsk > 0) {
        spreadPct = ((bestAsk - bestBid) / bestBid) * 100;
        const isWideSlOrLowLev = (slPct >= 3.0) || (leverage > 0 && leverage <= 4);
        let dangerTh = 0.060;
        let cautionTh = 0.035;
        if (rank <= 50) {
          dangerTh = 0.040;
          cautionTh = 0.025;
        } else if (rank <= 150) {
          dangerTh = 0.060;
          cautionTh = 0.035;
        } else {
          dangerTh = isWideSlOrLowLev ? 0.150 : 0.080;
          cautionTh = isWideSlOrLowLev ? 0.080 : 0.045;
        }
        if (tickSize > 0) {
          const minTickSpreadPct = (tickSize / bestBid) * 100;
          dangerTh = Math.max(dangerTh, Math.min(0.25, minTickSpreadPct * 3.5));
          cautionTh = Math.max(cautionTh, Math.min(0.15, minTickSpreadPct * 2.0));
        }
        if (spreadPct > dangerTh) spread = 'SPREAD_WIDE_DANGER';
        else if (spreadPct > cautionTh) spread = 'SPREAD_MEDIUM_CAUTION';
      }

      const minWallUsd = rank <= 50 ? 250_000 : (rank <= 150 ? 120_000 : 75_000);
      if (isLong) {
        const avgNotional = asks.reduce((s, a) => s + a.notional, 0) / asks.length;
        const crushing = asks.find(a => a.price > entry && a.price <= entry * 1.0025 && a.notional >= avgNotional * 4.0 && a.notional >= minWallUsd);
        if (crushing) {
          wall = 'WALL_CRUSHING_ENTRY';
          wallPrice = crushing.price;
          wallNotionalUsd = Math.round(crushing.notional);
        }
      } else {
        const avgNotional = bids.reduce((s, b) => s + b.notional, 0) / bids.length;
        const crushing = bids.find(b => b.price < entry && b.price >= entry * 0.9975 && b.notional >= avgNotional * 4.0 && b.notional >= minWallUsd);
        if (crushing) {
          wall = 'WALL_CRUSHING_ENTRY';
          wallPrice = crushing.price;
          wallNotionalUsd = Math.round(crushing.notional);
        }
      }
    }

    // 2. Taker Buy Ratio trong cửa sổ 5 phút gần nhất (aggTrades: t.m === false là Taker Buy)
    let takerBuyRatio = 0.50;
    const trades = Array.isArray(tradesRes?.data) ? tradesRes.data : [];
    if (trades.length > 0) {
      const windowMs = 5 * 60_000;
      let buyVol = 0, sellVol = 0, validCnt = 0;
      for (const tr of trades) {
        if (now - Number(tr.T || 0) > windowMs) continue;
        const qty = parseFloat(tr.q);
        if (!(qty > 0)) continue;
        validCnt++;
        if (tr.m) sellVol += qty;
        else buyVol += qty;
      }
      const totalVol = buyVol + sellVol;
      if (validCnt >= 3 && totalVol > 0) {
        takerBuyRatio = buyVol / totalVol;
      }
    }

    const result = {
      spread,
      spreadPct: parseFloat(spreadPct.toFixed(4)),
      takerBuyRatio: parseFloat(takerBuyRatio.toFixed(3)),
      wall,
      wallPrice,
      wallNotionalUsd,
    };
    if (_preFillMicroCache.size >= 60) _preFillMicroCache.delete(_preFillMicroCache.keys().next().value);
    _preFillMicroCache.set(cacheKey, { ts: now, data: result });
    return result;
  } catch (_) {
    return fallback;
  }
}

const MIN_SCORE_TIER1 = parseFloat(process.env.MIN_CONFLUENCE_SCORE_TIER1 || '7.0'); // Tier 1: BTC, ETH, Top 50 >= 7.0đ
const MIN_SCORE_TIER2 = parseFloat(process.env.MIN_CONFLUENCE_SCORE_TIER2 || '8.0'); // Tier 2: Altcoins >= 8.0đ
const MAX_CONCURRENT_NEW_TRADES = 2; // Giới hạn tối đa 2 setup mới mỗi lượt quét

const _loggedSignals = new Map();
function _shouldLogSignal(sym, dir, type, cooldownMs = 10 * 60 * 1000) {
  const key = `${sym}_${dir}_${type}`;
  const now = Date.now();
  if (_loggedSignals.has(key) && (now - _loggedSignals.get(key)) < cooldownMs) {
    return false;
  }
  _loggedSignals.set(key, now);
  return true;
}

// Quản lý VETO Cooldown: Khi một setup bị VETO Toán học (cản cứng) hoặc AI VETO,
// đưa vào hồi chiêu 30 phút để nhường slot duyệt cho các coin khác (Đồng bộ triệt để với bot-h4)
/**
 * Vá giá markPrice live vào bản sao nến đang chạy (0 API call, không mutate cache)
 * để Risk Gatekeeper phản ứng tức thì với cú xả/bơm M15/H1 giống bot-h4.
 */
function _patchCandleWithLivePrice(candle, livePrice) {
  if (!candle || typeof candle !== 'object') return candle || null;
  const px = Number(livePrice);
  if (!Number.isFinite(px) || px <= 0) return { ...candle };
  const open = Number(candle.open ?? candle.o ?? px);
  const prevHigh = Number(candle.high ?? candle.h ?? px);
  const prevLow = Number(candle.low ?? candle.l ?? px);
  return {
    ...candle,
    open,
    high: Math.max(prevHigh, px),
    low: Math.min(prevLow > 0 ? prevLow : px, px),
    close: px,
  };
}

function _pickFresherCandle(cachedCandle, fetchedCandle) {
  if (!fetchedCandle) return cachedCandle || null;
  if (!cachedCandle) return fetchedCandle;
  const tCached = Number(cachedCandle.openTime ?? cachedCandle.t ?? 0);
  const tFetched = Number(fetchedCandle.openTime ?? fetchedCandle.t ?? 0);
  return tFetched >= tCached ? fetchedCandle : cachedCandle;
}

const _vetoCooldown = new Map();
const _nearMissAttemptCooldown = new Map(); // key: sym_dir_entry -> expireTimestamp (15p cooldown nếu Near-Miss không đạt SL/TP)

function _setVetoCooldown(sym, dir, cooldownMs = 30 * 60 * 1000) {
  const key = `${sym}_${dir}`;
  _vetoCooldown.set(key, Date.now() + cooldownMs);
}

function _isVetoInCooldown(sym, dir) {
  const key = `${sym}_${dir}`;
  const expire = _vetoCooldown.get(key);
  if (!expire) return false;
  if (Date.now() > expire) {
    _vetoCooldown.delete(key);
    return false;
  }
  return true;
}

function _clearVetoCooldownForTest() {
  _vetoCooldown.clear();
  _nearMissAttemptCooldown.clear();
}

function pruneSignalEngineCaches(now = Date.now()) {
  for (const [k, ts] of _loggedSignals.entries()) {
    if (now - ts >= 30 * 60 * 1000) _loggedSignals.delete(k);
  }
  for (const [k, exp] of _vetoCooldown.entries()) {
    if (now >= exp) _vetoCooldown.delete(k);
  }
  for (const [k, exp] of _nearMissAttemptCooldown.entries()) {
    if (now >= exp) _nearMissAttemptCooldown.delete(k);
  }
  for (const [k, v] of _microCache.entries()) {
    if (!v || (now - v.ts >= MICRO_TTL_MS * 2)) _microCache.delete(k);
  }
  for (const [k, v] of _preFillMicroCache.entries()) {
    if (!v || (now - v.ts >= PREFILL_MICRO_TTL_MS * 2)) _preFillMicroCache.delete(k);
  }
}

/**
 * Thẩm định và tạo lệnh giao dịch định lượng cho một setup
 */
async function generateQuantitativeTrade(setup, marketData = null, options = {}) {
  const isReeval = Boolean(options?.isReeval);
  const symbol = setup.symbol;
  const direction = setup.direction;
  const score = setup.total;
  const isTier1 = isTop50Symbol(symbol);
  const rankTierLabel = isTier1 ? 'Tier 1 Top 50' : 'Tier 2 Altcoin';

  const majorPolicy = getMajorLevelTradePolicy(symbol, direction);
  const minRequired = (isTier1 ? MIN_SCORE_TIER1 : MIN_SCORE_TIER2) + (majorPolicy.minScoreDelta || 0);
  if (score < minRequired) {
    return null;
  }

  // ─── CHỐT CHẶN 0B: BTC MỐC TO 369 (KHÓA CHIỀU NGƯỢC SÓNG HỒI SANG SHADOW KHI BREAKOUT_CONFIRMED / /bias) ───
  if (majorPolicy.blockToShadow) {
    if (_shouldLogSignal(symbol, direction, 'BTC_MAJOR_BLOCK', 10 * 60_000)) {
      log.system(`[AutoTrade] 🧭 [BTC Major Level Block] ${symbol} ${direction}: ${majorPolicy.reason} — Chuyển sang Shadow`);
    }
    if (!isReeval) {
      registerShadowTrade({ ...setup, excludeFromRetrain: true }, `BTC_MAJOR_LEVEL_OPPOSED: ${majorPolicy.reason}`);
    }
    return null;
  }

  // ─── CHỐT CHẶN 1: DIRECTIONAL CIRCUIT BREAKER (KHÓA THEO CHIỀU) ───
  const dirLock = isDirectionLocked(direction);
  if (dirLock.isLocked) {
    log.system(`[AutoTrade] 🛑 [VETO Directional CB] ${symbol} ${direction}: Chiều ${direction} đang bị khóa còn ${dirLock.remainingMinutes}p (${dirLock.reason})`);
    if (!isReeval) registerShadowTrade(setup, `DIRECTIONAL_CB_LOCKED: ${dirLock.reason}`);
    return null;
  }

  // ─── CHỐT CHẶN 2: COOLDOWN TỪNG COIN PHÂN TÁCH THEO CHIỀU (6H CÙNG CHIỀU SL / 2H NGƯỢC CHIỀU / 2.5H BTC FLASH) ───
  if (isSymbolInCooldown(symbol, direction)) {
    const remH = typeof getRemainingCooldownHours === 'function' ? getRemainingCooldownHours(symbol, direction) : 0;
    log.system(`[AutoTrade] 🛑 [VETO Cooldown] ${symbol} ${direction}: Coin đang trong thời gian hồi chiêu sau SL (còn ${remH}h)`);
    if (!isReeval) registerShadowTrade(setup, 'SYMBOL_IN_SL_COOLDOWN');
    return null;
  }

  // ─── CHỐT CHẶN 2B: WHIPSAW_STORM (BÃO QUÉT 2 ĐẦU BTC — ĐÓNG BĂNG MỞ LỆNH 2 CHIỀU) ───
  const whipFreeze = checkWhipsawEntryFreeze(symbol);
  if (whipFreeze.blocked) {
    if (_shouldLogSignal(symbol, direction, 'WHIPSAW_FREEZE', 5 * 60_000)) {
      log.system(`[AutoTrade] 🌪️ [WHIPSAW_STORM FREEZE] ${symbol} ${direction}: Đóng băng mở lệnh 2 chiều còn ${whipFreeze.remainingMins}p (${whipFreeze.reason})`);
    }
    return null;
  }

  // ─── CHỐT CHẶN 3: REAL-TIME BTC FLASH GUARD (CHUYỂN GIAO TOÀN QUYỀN CHO RISK GATEKEEPER — ĐỒNG BỘ BOT-H4) ───
  // Cả MODERATE & SEVERE đều đi vào Risk Gatekeeper để phân hóa theo SL/đòn bẩy & cấu trúc nến:
  // - Đòn bẩy cao / SL hẹp (>=5x) hoặc nến H1 thủng sâu / Marubozu -> phạt nặng (VETO ngay)
  // - Đòn bẩy thấp / SL rộng (2x-4x, SL >= 3%) + cấu trúc sạch Maker LIMIT -> cảnh báo nhẹ x0.80 (-20%)
  const btcFlash = checkBtcFlashStatus();

  // 1. Xác định mức giá Entry — ưu tiên giá thực tế live (WebSocket / REST ticker) trước TA cache
  const ta = marketData?.ta?.[symbol];
  const sig369 = marketData?.signals369?.[symbol];
  const liveMark = (typeof getMarkPrice === 'function') ? getMarkPrice(symbol) : null;
  const restPrice = (typeof getPrices === 'function') ? getPrices()?.[symbol] : null;
  const taPrice = ta?.price || ta?.close || ta?.lastPrice || null;
  const topCoinPrice = marketData?.topCoins?.find(c => c.symbol === symbol)?.price || null;

  // TUYỆT ĐỐI KHÔNG fallback về setup.targetLevel để tránh vô hiệu hóa chốt chặn cự ly 0.5% (Fix lỗi PROM LONG)
  const currentPrice = liveMark || restPrice || taPrice || sig369?.currentPrice || topCoinPrice || null;

  if (!currentPrice || currentPrice <= 0) {
    log.warn(`[AutoTrade] ${symbol} ${direction}: Không có giá thị trường thực tế hợp lệ — bỏ qua`);
    return null;
  }

  // Ưu tiên: overrideEntryPrice (luồng Shadow Re-Eval Maker-only) -> setup.targetLevel -> sig369.targetLevel -> currentPrice
  let entryPrice = (isReeval && Number(options.overrideEntryPrice) > 0)
    ? Number(options.overrideEntryPrice)
    : setup.targetLevel;
  if (!entryPrice && sig369 && sig369.signal === direction && sig369.targetLevel) {
    entryPrice = sig369.targetLevel;
  }
  if (!entryPrice) {
    entryPrice = currentPrice;
  }

  // ─── CHỐT CHẶN BẢO VỆ: CỰ LY ENTRY VS GIÁ THỊ TRƯỜNG HIỆN TẠI ─────────
  // Quét thường: tối đa 0.5%. Re-Eval 30m: đã có chốt chặn <= 30% TP & <= 40% SL, cho phép biên an toàn tối đa 3.0% (chờ hồi Maker).
  const maxEntryDistPct = isReeval ? 0.03 : 0.005;
  const entryDistPct = Math.abs(entryPrice - currentPrice) / currentPrice;
  if (entryDistPct > maxEntryDistPct) {
    log.system(`[AutoTrade] 🛑 [VETO Entry Distance] ${symbol} ${direction}: Entry $${entryPrice} cách giá hiện tại $${currentPrice} quá xa (${(entryDistPct * 100).toFixed(2)}% > ${(maxEntryDistPct * 100).toFixed(1)}%) — Hủy`);
    return null;
  }

  // ─── CHỐT CHẶN 4: BOUNCE CANCEL COOLDOWN (MỐC VỪA BẬT NẢY) ─────────
  if (isLevelBounceCooldown(symbol, entryPrice)) {
    log.system(`[AutoTrade] 🛑 [VETO Bounce Cancel] ${symbol} ${direction} @ ${entryPrice}: Mốc vừa nảy giá không khớp, đang cooldown`);
    return null;
  }

  // 2. Tính toán TP/SL & Đòn bẩy bằng Thuật toán Định Lượng (0.01ms)
  let tierSetup = null;
  let symTickSize = null;
  const effGridWidth = setup.gridWidthPct || (sig369?.step && currentPrice > 0 ? (sig369.step / currentPrice) * 100 : null);
  const realRank = setup.marketCapRank
    || marketData?.topCoins?.find(c => c.symbol === symbol)?.rank
    || getMarketCapRank(symbol);
  try {
    const symInfo = await getSymbolInfo(symbol).catch(() => null);
    symTickSize = symInfo?.tickSize || null;
    if (isReeval && symTickSize && symTickSize > 0) {
      const decTick = Math.min(8, Math.max(0, Math.round(-Math.log10(symTickSize))));
      const snapped = direction === 'LONG'
        ? Math.floor(entryPrice / symTickSize) * symTickSize
        : Math.ceil(entryPrice / symTickSize) * symTickSize;
      entryPrice = Number(snapped.toFixed(decTick));
      if (!entryPrice || entryPrice <= 0) return null;
      if ((direction === 'LONG' && entryPrice >= currentPrice) || (direction === 'SHORT' && entryPrice <= currentPrice)) {
        return null;
      }
    }

    // Đồng bộ 1 công thức Margin NAV (walletBalance clamped theo availableBalance * 0.95) giữa signalEngine và binanceTrader.calcQty
    const tradeSizePct = parseFloat(process.env.TRADE_SIZE_PCT || '5');
    let customMargin = null;
    if (tradeSizePct > 0) {
      try {
        const bInfo = typeof getBalanceInfo === 'function'
          ? await getBalanceInfo()
          : { availableBalance: await getUsdtBalance(), walletBalance: await getUsdtBalance() };
        const navBal = bInfo.walletBalance > 0 ? bInfo.walletBalance : bInfo.availableBalance;
        const availBal = bInfo.availableBalance || 0;
        if (navBal > 0) {
          const raw = (navBal * tradeSizePct) / 100;
          const minU = parseFloat(process.env.TRADE_MIN_USDT || '5');
          const maxU = parseFloat(process.env.TRADE_MAX_USDT || '200');
          const clamped = Math.min(Math.max(raw, minU), maxU);
          customMargin = availBal > 0 ? Math.min(clamped, availBal * 0.95) : clamped;
          customMargin = parseFloat(customMargin.toFixed(2));
        }
      } catch (_) {}
    }
    if (!customMargin) {
      customMargin = isTier1 ? parseFloat(process.env.TRADE_AMOUNT_TIER1 || '20') : parseFloat(process.env.TRADE_AMOUNT_TIER2 || '10');
    }

    const h4RefInput = sig369 ? { step: sig369.step, decimals: sig369.decimals } : null;
    const maxExchLev = symInfo?.maxLeverage || 20;
    // Scale targetLossUSD theo customMargin (tối thiểu $3.0) để không bóp nghẹt đòn bẩy khi tài khoản lớn dùng TRADE_SIZE_PCT
    const envTargetLoss = parseFloat(process.env.TARGET_LOSS_USD || '0');
    const effTargetLossUSD = envTargetLoss > 0
      ? envTargetLoss
      : Math.max(3.0, parseFloat((customMargin * 0.15).toFixed(2)));

    tierSetup = await calculateTierSLTP(
      symbol,
      direction,
      entryPrice,
      h4RefInput,
      symTickSize, // tickSize (từ Binance exchangeInfo)
      maxExchLev,
      effTargetLossUSD,
      1.5,  // target tpRatio
      realRank,
      effGridWidth,
      null, // customKlines
      customMargin
    );
  } catch (err) {
    log.error(`[AutoTrade] Lỗi calculateTierSLTP ${symbol}: ${err.message}`);
    return null;
  }

  if (!tierSetup || !tierSetup.valid) {
    _engineScanStats.rejectMath++;
    const vetoReason = tierSetup?.reason || 'Không đạt chuẩn R:R';
    if (!isReeval) {
      _setVetoCooldown(symbol, direction, 30 * 60 * 1000);
      if (_shouldLogSignal(symbol, direction, 'math_veto', 30 * 60 * 1000)) {
        log.system(`[AutoTrade] 🛑 [VETO Toán học] ${symbol} ${direction}: ${vetoReason}`);
      }
      // Ghi vào Shadow Tracker với đúng SL/TP/Leverage/Margin thật khi bị cản cứng chặn nhưng R:R >= 1.0
      // (để theo dõi Dashboard & cho phép Shadow Re-Eval 30p xét lại nếu giá lùi về điểm đẹp hơn giúp R:R >= 1.48; gắn excludeFromRetrain tránh nhiễu AI)
      if (
        tierSetup &&
        /^RR_BLOCKED_BY_MAJOR_SR/i.test(vetoReason) &&
        typeof tierSetup.rrRatio === 'number' &&
        tierSetup.rrRatio >= 1.0 &&
        tierSetup.slPrice > 0 &&
        tierSetup.tpPrice > 0
      ) {
        const isLongDir = direction === 'LONG';
        const beRatio = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
        const beMaxR = Math.max(0.5, Math.min(1.5, parseFloat(process.env.BE_TRIGGER_MAX_R || '0.75')));
        const slDistSh = Math.abs(entryPrice - tierSetup.slPrice);
        const tpDistSh = Math.abs(tierSetup.tpPrice - entryPrice);
        const beDistSh = slDistSh > 0 ? Math.min(tpDistSh * beRatio, slDistSh * beMaxR) : (tpDistSh * beRatio);
        const beTriggerPrice = isLongDir ? (entryPrice + beDistSh) : (entryPrice - beDistSh);
        registerShadowTrade({
          ...setup,
          entryPrice,
          markPrice: currentPrice,
          slPrice: tierSetup.slPrice,
          tpPrice: tierSetup.tpPrice,
          beTriggerPrice,
          slPct: tierSetup.slPct,
          tpPct: tierSetup.tpPct,
          gridWidthPct: effGridWidth,
          marketCapRank: realRank,
          leverage: tierSetup.leverage,
          margin: tierSetup.margin,
          scoreReasons: setup.reasons || [],
          excludeFromRetrain: true,
        }, vetoReason);
      }
    } else {
      log.system(`[ShadowReEval] ⏭️ ${symbol} ${direction}: VETO Toán học (${vetoReason})`);
    }
    return null;
  }

  // Ghi nhận vào bộ đo Độ rộng Thị trường (Market Breadth) cho cơ chế Big-BTC-Wave Harvest:
  // Chỉ ghi khi mã đã vượt cả Confluence Score lẫn R:R toán học (>= 1.48)
  if (!isReeval) {
    const validRr = typeof tierSetup.rrRatio === 'number' && tierSetup.rrRatio > 0
      ? tierSetup.rrRatio
      : (tierSetup.slPct > 0 ? tierSetup.tpPct / tierSetup.slPct : 0);
    recordOppositeBreadthSignal({ symbol, direction, score, rrRatio: validRr });
  }

  // 3. Thẩm định vi cấu trúc nến H1/M15 tươi (đồng bộ bot-h4: M15 TTL 20s + vá markPrice live + kèm nến đóng trước đó)
  const liveMarkPrice = getMarkPrice(symbol) || currentPrice;
  let lastH1 = ta?.candleH1 || null;
  let lastClosedH1 = null;
  let recentH1Klines = null;
  let h1VolRatio = null;
  try {
    let h1Candles = await fetchH1Recent(symbol, 25, { maxAgeMs: 60_000 }).catch(() => []);
    if (!Array.isArray(h1Candles) || h1Candles.length === 0) {
      h1Candles = await fetchH1Historical(symbol).catch(() => []);
    }
    if (Array.isArray(h1Candles) && h1Candles.length > 0) {
      lastH1 = _pickFresherCandle(lastH1, h1Candles[h1Candles.length - 1]);
      if (h1Candles.length >= 2) lastClosedH1 = h1Candles[h1Candles.length - 2];
      recentH1Klines = h1Candles.slice(-3);
      if (h1Candles.length >= 21) {
        const past20 = h1Candles.slice(-21, -1);
        const avgH1Vol = past20.reduce((s, c) => s + (c.volume || 0), 0) / past20.length;
        const currH1Vol = h1Candles[h1Candles.length - 1].volume || 0;
        if (avgH1Vol > 0 && currH1Vol > 0) h1VolRatio = parseFloat((currH1Vol / avgH1Vol).toFixed(2));
      }
    }
  } catch (_) {}

  let lastM15 = ta?.candleM15 || null;
  let lastClosedM15 = null;
  let m15VolRatio = null;
  if (!isIpBanned()) {
    try {
      const m15Candles = await fetchM15Recent(symbol, 25, { maxAgeMs: 20_000 });
      if (Array.isArray(m15Candles) && m15Candles.length > 0) {
        lastM15 = _pickFresherCandle(lastM15, m15Candles[m15Candles.length - 1]);
        if (m15Candles.length >= 2) lastClosedM15 = m15Candles[m15Candles.length - 2];
        if (m15Candles.length >= 10) {
          const past = m15Candles.slice(-Math.min(21, m15Candles.length), -1);
          const avgM15Vol = past.reduce((s, c) => s + (c.volume || 0), 0) / past.length;
          const currM15Vol = m15Candles[m15Candles.length - 1].volume || 0;
          if (avgM15Vol > 0 && currM15Vol > 0) m15VolRatio = parseFloat((currM15Vol / avgM15Vol).toFixed(2));
        }
      }
    } catch (_) {}
  }

  // Vá markPrice WS live vào nến đang chạy (không mutate cache) để không trễ cú xả/bơm M15/H1 tức thì
  lastH1 = _patchCandleWithLivePrice(lastH1, liveMarkPrice);
  lastM15 = _patchCandleWithLivePrice(lastM15, liveMarkPrice);

  // Tính preEntryBouncePct thực tế từ nến M15 gần nhất để kích hoạt feature pre_entry_bounce:
  // CHỈ đo độ nảy khi nến M15 thực sự đã chạm/quét qua mốc Entry rồi bật lên (tránh nhầm chiều giá rơi từ trên xuống lần đầu thành "đã nảy xa")
  let preEntryBouncePct = 0;
  if (lastM15 && entryPrice > 0) {
    const isLongDir = direction === 'LONG';
    const hasTouchedLevel = isLongDir
      ? (typeof lastM15.low === 'number' && lastM15.low > 0 && lastM15.low <= entryPrice * 1.002)
      : (typeof lastM15.high === 'number' && lastM15.high > 0 && lastM15.high >= entryPrice * 0.998);
    if (hasTouchedLevel) {
      const extreme = isLongDir ? (lastM15.high || entryPrice) : (lastM15.low || entryPrice);
      const rawBounce = isLongDir
        ? ((extreme - entryPrice) / entryPrice) * 100
        : ((entryPrice - extreme) / entryPrice) * 100;
      if (rawBounce > 0 && isFinite(rawBounce)) preEntryBouncePct = parseFloat(rawBounce.toFixed(2));
    }
  }

  // Maker Guard: chặn đặt LIMIT nếu giá đã đâm thủng > 0.15%, và tự snap 0.05% sau markPrice nếu 0 < punctured <= 0.15% (đồng bộ bot-h4 giữ phí Maker)
  if (liveMarkPrice && liveMarkPrice > 0) {
    const puncturedPct = direction === 'LONG'
      ? ((entryPrice - liveMarkPrice) / entryPrice) * 100
      : ((liveMarkPrice - entryPrice) / entryPrice) * 100;
    if (puncturedPct > 0.15) {
      _engineScanStats.rejectGatekeeper++;
      log.system(`[AutoTrade] 🛑 [Maker Guard] ${symbol} (${direction}): Giá $${liveMarkPrice} đã đâm thủng mốc $${entryPrice} (${puncturedPct.toFixed(2)}% > 0.15%) — bỏ qua để tránh khớp Taker.`);
      return null;
    } else if (puncturedPct > 0) {
      const rawSnapped = direction === 'LONG' ? liveMarkPrice * 0.9995 : liveMarkPrice * 1.0005;
      let snappedVal = null;
      if (symTickSize && symTickSize > 0) {
        const decTick = Math.min(8, Math.max(0, Math.round(-Math.log10(symTickSize))));
        const rounded = direction === 'LONG'
          ? Math.floor(rawSnapped / symTickSize) * symTickSize
          : Math.ceil(rawSnapped / symTickSize) * symTickSize;
        snappedVal = Number(rounded.toFixed(decTick));
      } else {
        const dec = entryPrice >= 100 ? 2 : (entryPrice >= 1 ? 4 : 6);
        snappedVal = Number(rawSnapped.toFixed(dec));
      }
      const validSnap = snappedVal > 0 && (
        direction === 'LONG'
          ? (snappedVal > tierSetup.slPrice && snappedVal < tierSetup.tpPrice)
          : (snappedVal < tierSetup.slPrice && snappedVal > tierSetup.tpPrice)
      );
      if (validSnap) {
        log.system(`[AutoTrade] 🛡️ [Maker Guard Snap] ${symbol} (${direction}): Giá $${liveMarkPrice} vừa chớm qua mốc $${entryPrice} (${puncturedPct.toFixed(2)}% <= 0.15%) → Kéo Entry về $${snappedVal} giữ Maker.`);
        entryPrice = snappedVal;
      }
    }
  }

  const micro = await fetchOrderbookMicrostructure(symbol, direction === 'LONG');

  const marketContext = {
    candleH1: lastH1,
    lastClosedH1,
    h1Klines: recentH1Klines,
    candleM15: lastM15,
    lastClosedM15,
    isLiveCandle: true,
    m15VolRatio,
    h1VolRatio,
    preEntryBouncePct,
    btcFlash: btcFlash.activeFlash || 'NORMAL',
    btcFlashSeverity: btcFlash.severity || 'NORMAL',
    spreadPct: micro.spreadPct,
    tickSize: symTickSize,
    orderbookWall: micro.orderbookWall,
    slPct: tierSetup.slPct,
    tpPct: tierSetup.tpPct,
    leverage: tierSetup.leverage,
    rank: realRank
  };

  const gateResult = evaluateSignal({
    symbol,
    signal: direction,
    targetLevel: entryPrice,
    score: score,
    slPct: tierSetup.slPct,
    tpPct: tierSetup.tpPct,
    leverage: tierSetup.leverage,
    preEntryBouncePct,
    marketCapRank: realRank,
    scoreReasons: setup.reasons || []
  }, marketContext);

  // Siết thêm ngưỡng AI WinProb (+6% chiều ngược Mốc To BTC và/hoặc +3% khi đẩy từ CONFLUENCE_NEAR_MISS)
  const extraNearMissWpDelta = (typeof options?.extraWinProbDeltaPct === 'number' && options.extraWinProbDeltaPct > 0)
    ? options.extraWinProbDeltaPct
    : 0;
  const totalExtraWpDelta = (majorPolicy?.winProbDeltaPct || 0) + extraNearMissWpDelta;
  if (gateResult.isApproved && totalExtraWpDelta > 0) {
    const baseThPct = typeof gateResult.approvalThresholdPct === 'number' ? gateResult.approvalThresholdPct : 48.0;
    const tightenedThPct = baseThPct + totalExtraWpDelta;
    const actualWpPct = parseFloat(((gateResult.winProbability || 0) * 100).toFixed(1));
    if (actualWpPct < tightenedThPct) {
      gateResult.isApproved = false;
      const tag = extraNearMissWpDelta > 0 && !(majorPolicy?.winProbDeltaPct > 0)
        ? 'ShadowReEval Near-Miss Siết +3%'
        : (extraNearMissWpDelta > 0 ? 'BTC Mốc To + Near-Miss Siết' : 'BTC Mốc To Siết Ngược Sóng');
      gateResult.reason = `[${tag}] WinProb ${actualWpPct.toFixed(1)}% < ${tightenedThPct.toFixed(1)}%${majorPolicy?.reason ? ` (${majorPolicy.reason})` : ''}`;
    }
  }

  if (!gateResult.isApproved) {
    _engineScanStats.rejectGatekeeper++;
    if (!isReeval) {
      _setVetoCooldown(symbol, direction, 30 * 60 * 1000);
      if (_shouldLogSignal(symbol, direction, 'gatekeeper_veto', 30 * 60 * 1000)) {
        log.system(`[AutoTrade] 🛑 [AI VETO] ${symbol} (${direction}): ${gateResult.reason} — Bỏ qua`);
      }
      const h1RangePct = (lastH1 && lastH1.low > 0) ? parseFloat((((lastH1.high - lastH1.low) / lastH1.low) * 100).toFixed(2)) : null;
      const m15RangePct = (lastM15 && lastM15.low > 0) ? parseFloat((((lastM15.high - lastM15.low) / lastM15.low) * 100).toFixed(2)) : null;
      registerShadowTrade({
        ...setup,
        entryPrice,
        markPrice: liveMarkPrice,
        slPrice: tierSetup.slPrice,
        tpPrice: tierSetup.tpPrice,
        beTriggerPrice: tierSetup.beTriggerPrice,
        slPct: tierSetup.slPct,
        tpPct: tierSetup.tpPct,
        gridWidthPct: effGridWidth,
        marketCapRank: realRank,
        leverage: tierSetup.leverage,
        margin: tierSetup.margin,
        winProbability: gateResult.winProbability,
        scoreReasons: setup.reasons || [],
        microstructure: { spreadPct: micro.spreadPct, wall: micro.orderbookWall },
        marketMetrics: { h1RangePct, m15RangePct, m15VolRatio, h1VolRatio, preEntryBouncePct },
        features: gateResult.features,
        keyFactors: gateResult.keyFactors
      }, `GATEKEEPER_VETO: ${gateResult.reason}`);
    } else {
      log.system(`[ShadowReEval] 🛑 ${symbol} (${direction}): AI VETO (${gateResult.reason}) — giữ nguyên trong Shadow`);
    }
    return null;
  }

  // Làn Cận Biên (Borderline Clean-Structure Lane): giữ Full Margin 100%, kéo gọn TP về đúng 1.50R để tăng tỷ lệ ăn trọn TP
  if (gateResult.isBorderlineApproved && tierSetup.rrRatio > 1.55) {
    const targetRR = gateResult.recommendedTpRatio || 1.50;
    const isLongDir = direction === 'LONG';
    const slDist = tierSetup.slDistance || Math.abs(entryPrice - tierSetup.slPrice);
    if (slDist > 0) {
      const { roundTpConservative } = require('./tierSLTP');
      const rawCompactTp = isLongDir ? (entryPrice + slDist * targetRR) : (entryPrice - slDist * targetRR);
      const compactTp = symTickSize ? roundTpConservative(rawCompactTp, symTickSize, isLongDir) : parseFloat(rawCompactTp.toFixed(entryPrice >= 100 ? 2 : (entryPrice >= 1 ? 4 : 6)));
      const newTpDist = Math.abs(compactTp - entryPrice);
      const beRatio = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
      const beMaxR = Math.max(0.5, Math.min(1.5, parseFloat(process.env.BE_TRIGGER_MAX_R || '0.75')));
      const beDistBl = slDist > 0 ? Math.min(newTpDist * beRatio, slDist * beMaxR) : (newTpDist * beRatio);
      const rawBe = isLongDir ? (entryPrice + beDistBl) : (entryPrice - beDistBl);
      const newBe = symTickSize ? roundTpConservative(rawBe, symTickSize, isLongDir) : parseFloat(rawBe.toFixed(entryPrice >= 100 ? 2 : (entryPrice >= 1 ? 4 : 6)));
      tierSetup = {
        ...tierSetup,
        tpPrice: compactTp,
        tpDistance: newTpDist,
        tpPct: parseFloat(((newTpDist / entryPrice) * 100).toFixed(2)),
        rrRatio: parseFloat((newTpDist / slDist).toFixed(2)),
        beTriggerPrice: newBe,
        tpAnchorType: `BORDERLINE_COMPACT_${targetRR.toFixed(1)}R`,
      };
    }
  }

  const thPctLabel = typeof gateResult.approvalThresholdPct === 'number' ? gateResult.approvalThresholdPct.toFixed(1) : '50.0';
  const approveTag = gateResult.isBorderlineApproved
    ? (isReeval ? 'ShadowReEval BORDERLINE 1.5R' : 'AI BORDERLINE 1.5R')
    : (isReeval ? 'ShadowReEval AI APPROVED' : 'AI APPROVED');
  log.system(`[AutoTrade] 🟢 [${approveTag}] ${symbol} (${direction}) — Xác suất thắng ${(gateResult.winProbability * 100).toFixed(1)}% (ngưỡng ${thPctLabel}%) | NetEV +${gateResult.expectedValueRoi}% ROI | TP ${tierSetup.rrRatio}R [Risk Gatekeeper]`);

  const finalMargin = (majorPolicy?.marginMult && majorPolicy.marginMult !== 1.0 && Number(tierSetup.margin) > 0)
    ? Math.max(5, parseFloat((tierSetup.margin * majorPolicy.marginMult).toFixed(2)))
    : tierSetup.margin;

  // 4. Sinh đối tượng trade chuẩn cho bot_new
  const trade = {
    id: `${symbol}_${direction}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    symbol: symbol,
    direction: direction,
    entryPrice: entryPrice,
    targetPrice: tierSetup.tpPrice,
    targetPct: tierSetup.tpPct,
    slPrice: tierSetup.slPrice,
    slPct: tierSetup.slPct,
    beTriggerPrice: tierSetup.beTriggerPrice,
    beSlPrice: tierSetup.beSlPrice,
    leverage: tierSetup.leverage,
    margin: finalMargin,
    marginMult: majorPolicy?.marginMult || 1.0,
    targetLossUSD: tierSetup.targetLossUSD || 3.0,
    confluenceScore: score,
    confidence: setup.confidence || 75,
    rrRatio: tierSetup.rrRatio,
    winProbability: +(gateResult.winProbability * 100).toFixed(1),
    isBorderlineApproved: Boolean(gateResult.isBorderlineApproved),
    entryFilled: false,
    status: 'active',
    recommendedAt: new Date(),
    reason: `${isReeval ? 'RE-EVAL 30m | ' : ''}${gateResult.isBorderlineApproved ? 'BORDERLINE 1.5R | ' : ''}QUANT 369 | Score ${score}đ [${setup.verdict}] | SL: ${tierSetup.slScenario} (+${tierSetup.slPct}%) | TP: ${tierSetup.tpAnchorType} (-${tierSetup.tpPct}%) | R:R = ${tierSetup.rrRatio} | Gate: ${(gateResult.winProbability * 100).toFixed(0)}%`,
    source: isReeval ? 'shadow_reeval_30m' : 'quantitative_deterministic'
  };

  _engineScanStats.ordersDispatched++;
  log.system(`[AutoTrade] Set leverage ${symbol}USDT = ${trade.leverage}x (Tier SL: $${trade.slPrice} (-${trade.slPct}%), TP: $${trade.targetPrice} (+${trade.targetPct}%), BE Trigger: $${trade.beTriggerPrice} | Ký quỹ: $${trade.margin})`);
  log.system(`[AutoTrade] ✓ TẠO LỆNH ĐỊNH LƯỢNG HỢP LỆ: ${symbol} ${direction} @ ${entryPrice} | SL: ${trade.slPrice} | TP: ${trade.targetPrice} | R:R: ${trade.rrRatio} | x${trade.leverage}`);
  return trade;
}

/**
 * Ghi nhận setup Confluence cận biên (thiếu <= CONFLUENCE_NEAR_MISS_GAP, mặc định 1.0đ) vào Shadow Tracker
 * để luồng Shadow Re-Eval 30p tự chấm lại nếu diễn biến 15–30p sau đủ >= 7đ/8đ + qua AI Gatekeeper.
 * Luôn gắn excludeFromRetrain: true và chỉ nhận khi hình học SL/TP đạt chuẩn (không nhận rác).
 */
async function tryRegisterConfluenceNearMissShadow(setup, marketData = null) {
  if (process.env.ENABLE_CONFLUENCE_NEAR_MISS_SHADOW === 'false') return null;
  if (!setup || !setup.symbol || setup.disqualified) return null;

  const rawGap = parseFloat(process.env.CONFLUENCE_NEAR_MISS_GAP || '1.0');
  const nearMissGap = (Number.isFinite(rawGap) && rawGap > 0) ? rawGap : 0;
  if (nearMissGap <= 0) return null;

  const symbol = String(setup.symbol).replace('USDT', '').toUpperCase();
  const direction = String(setup.direction || setup.signal || 'LONG').toUpperCase();
  const score = Number(setup.total ?? setup.score ?? 0);
  const isTier1 = isTop50Symbol(symbol);
  const rankTierLabel = isTier1 ? 'Tier 1 Top 50' : 'Tier 2 Altcoin';

  const majorPolicy = getMajorLevelTradePolicy(symbol, direction);
  if (majorPolicy.blockToShadow) return null;

  const effMinRequired = (isTier1 ? MIN_SCORE_TIER1 : MIN_SCORE_TIER2) + (majorPolicy.minScoreDelta || 0);
  const scoreGap = effMinRequired - score;
  if (score >= effMinRequired || scoreGap > nearMissGap + 1e-9) return null;

  if (
    isShadowPositionActive(symbol, direction) ||
    _isVetoInCooldown(symbol, direction) ||
    isDirectionLocked(direction).isLocked ||
    isSymbolInCooldown(symbol) ||
    checkWhipsawEntryFreeze(symbol).blocked
  ) {
    return null;
  }

  const ta = marketData?.ta?.[symbol];
  const sig369 = marketData?.signals369?.[symbol];
  const liveMark = (typeof getMarkPrice === 'function') ? getMarkPrice(symbol) : null;
  const restPrice = (typeof getPrices === 'function') ? getPrices()?.[symbol] : null;
  const taPrice = ta?.price || ta?.close || ta?.lastPrice || null;
  const topCoinPrice = marketData?.topCoins?.find(c => c.symbol === symbol)?.price || null;
  const currentPrice = liveMark || restPrice || taPrice || sig369?.currentPrice || topCoinPrice || null;
  if (!currentPrice || currentPrice <= 0) return null;

  let entryPrice = setup.targetLevel;
  if (!entryPrice && sig369 && sig369.signal === direction && sig369.targetLevel) {
    entryPrice = sig369.targetLevel;
  }
  if (!entryPrice || entryPrice <= 0) return null;

  const entryDistPct = Math.abs(entryPrice - currentPrice) / currentPrice;
  if (entryDistPct > 0.005) return null;
  if (isLevelBounceCooldown(symbol, entryPrice)) return null;

  const attemptKey = `${symbol}_${direction}_${entryPrice}`;
  const now = Date.now();
  const attemptExp = _nearMissAttemptCooldown.get(attemptKey) || 0;
  if (now < attemptExp) return null;
  if (_nearMissAttemptCooldown.size > 300) {
    for (const [k, exp] of _nearMissAttemptCooldown.entries()) {
      if (now >= exp) _nearMissAttemptCooldown.delete(k);
    }
  }

  const effGridWidth = setup.gridWidthPct || (sig369?.step && currentPrice > 0 ? (sig369.step / currentPrice) * 100 : null);
  const realRank = setup.marketCapRank
    || marketData?.topCoins?.find(c => c.symbol === symbol)?.rank
    || getMarketCapRank(symbol);

  let tierSetup = null;
  try {
    const symInfo = await getSymbolInfo(symbol).catch(() => null);
    const symTickSize = symInfo?.tickSize || null;
    const customMargin = isTier1
      ? parseFloat(process.env.TRADE_AMOUNT_TIER1 || '20')
      : parseFloat(process.env.TRADE_AMOUNT_TIER2 || '10');
    const h4RefInput = sig369 ? { step: sig369.step, decimals: sig369.decimals } : null;
    const maxExchLev = symInfo?.maxLeverage || 20;
    const envTargetLoss = parseFloat(process.env.TARGET_LOSS_USD || '0');
    const effTargetLossUSD = envTargetLoss > 0
      ? envTargetLoss
      : Math.max(3.0, parseFloat((customMargin * 0.15).toFixed(2)));

    tierSetup = await calculateTierSLTP(
      symbol,
      direction,
      entryPrice,
      h4RefInput,
      symTickSize,
      maxExchLev,
      effTargetLossUSD,
      1.5,
      realRank,
      effGridWidth,
      null,
      customMargin
    );
  } catch (_) {
    _nearMissAttemptCooldown.set(attemptKey, now + 15 * 60_000);
    return null;
  }

  const isNearGeomOk = tierSetup
    && tierSetup.slPrice > 0
    && tierSetup.tpPrice > 0
    && (
      tierSetup.valid
      || (/^RR_BLOCKED_BY_MAJOR_SR/i.test(String(tierSetup.reason || '')) && typeof tierSetup.rrRatio === 'number' && tierSetup.rrRatio >= 1.0)
    );

  if (!isNearGeomOk) {
    _nearMissAttemptCooldown.set(attemptKey, now + 15 * 60_000);
    return null;
  }

  const isLongDir = direction === 'LONG';
  const beRatio = Math.max(0.35, Math.min(0.85, parseFloat(process.env.BE_TRIGGER_TP_PCT || '50') / 100));
  const beTriggerPrice = isLongDir
    ? (entryPrice + (tierSetup.tpPrice - entryPrice) * beRatio)
    : (entryPrice - (entryPrice - tierSetup.tpPrice) * beRatio);

  const shadowPos = registerShadowTrade(
    {
      ...setup,
      symbol,
      direction,
      signal: direction,
      entryPrice,
      targetLevel: entryPrice,
      markPrice: currentPrice,
      slPrice: tierSetup.slPrice,
      tpPrice: tierSetup.tpPrice,
      beTriggerPrice,
      slPct: tierSetup.slPct,
      tpPct: tierSetup.tpPct,
      gridWidthPct: effGridWidth,
      marketCapRank: realRank,
      leverage: tierSetup.leverage,
      margin: tierSetup.margin,
      winProbability: null,
      scoreReasons: setup.reasons || setup.scoreReasons || [],
      excludeFromRetrain: true,
    },
    `CONFLUENCE_NEAR_MISS: Score ${score.toFixed(1)}đ / ${effMinRequired}đ (thiếu ${scoreGap.toFixed(1)}đ <= ${nearMissGap}đ) — chờ Shadow Re-Eval 30p`
  );

  if (shadowPos) {
    log.system(
      `[AutoTrade] 👁️ [Confluence Near-Miss → Shadow] ${symbol} (${direction}): Score ${score.toFixed(1)}đ < ${effMinRequired}đ [${rankTierLabel}, thiếu ${scoreGap.toFixed(1)}đ <= ${nearMissGap}đ] → Theo dõi Shadow Re-Eval 30p (${shadowPos.status}) [excludeFromRetrain]`
    );
  }
  return shadowPos;
}

/**
 * Xử lý danh sách các setups ứng viên từ Confluence Scorer:
 * - Lọc bỏ setup bị disqualify
 * - Sắp xếp theo score giảm dần
 * - Chọn tối đa Top 2 setups tốt nhất
 * - Chạy tuần tự với giãn cách 600ms
 */
async function processCandidateSetups(allScores, marketData = null, topCap = MAX_CONCURRENT_NEW_TRADES) {
  if (!Array.isArray(allScores) || allScores.length === 0) return [];

  const tradeSizePct = parseFloat(process.env.TRADE_SIZE_PCT || '0');
  let estMargin = null;
  if (tradeSizePct > 0) {
    try {
      const bal = await getUsdtBalance();
      if (bal > 0) {
        const raw = (bal * tradeSizePct) / 100;
        const minU = parseFloat(process.env.TRADE_MIN_USDT || '5');
        const maxU = parseFloat(process.env.TRADE_MAX_USDT || '200');
        estMargin = Math.min(Math.max(raw, minU), maxU, bal);
      }
    } catch (_) {}
  }

  // Ghi nhận log Confluence Filter và Pass tương tự bot-h4 (đồng bộ Top 50 + majorPolicy.minScoreDelta)
  for (const s of allScores.slice(0, 10)) {
    const isTier1 = isTop50Symbol(s.symbol);
    const majorPolLog = getMajorLevelTradePolicy(s.symbol, s.direction);
    const minRequired = (isTier1 ? MIN_SCORE_TIER1 : MIN_SCORE_TIER2) + (majorPolLog.minScoreDelta || 0);
    const rankTierLabel = isTier1 ? 'Tier 1 Top 50' : 'Tier 2 Altcoin';
    const marginStr = estMargin
      ? `$${estMargin.toFixed(2)}`
      : (isTier1 ? `$${parseFloat(process.env.TRADE_AMOUNT_TIER1 || '20').toFixed(2)}` : `$${parseFloat(process.env.TRADE_AMOUNT_TIER2 || '10').toFixed(2)}`);

    const isShadow = isShadowPositionActive(s.symbol, s.direction);
    const inVetoCd = _isVetoInCooldown(s.symbol, s.direction);

    if (s.disqualified) {
      if (_shouldLogSignal(s.symbol, s.direction, 'disqualified', 10 * 60 * 1000)) {
        log.system(`[AutoTrade] 🛑 [Confluence Filter] ${s.symbol} (${s.direction}): ${s.disqualifyReason || 'Bị loại'} — Bỏ qua`);
      }
    } else if (isShadow || inVetoCd) {
      if (_shouldLogSignal(s.symbol, s.direction, 'shadow_veto_bypass', 15 * 60 * 1000)) {
        const reason = isShadow ? 'Đang theo dõi Shadow PnL' : 'Đang trong VETO Cooldown (Cản cứng chặn)';
        log.system(`[AutoTrade] 🛑 [Confluence Filter] ${s.symbol} (${s.direction}): ${reason} — Bỏ qua`);
      }
    } else if (s.total < minRequired) {
      if (s.total >= 4.0 && _shouldLogSignal(s.symbol, s.direction, 'low_score', 10 * 60 * 1000)) {
        log.system(`[AutoTrade] 🛑 [Confluence Filter] ${s.symbol} (${s.direction}): Score ${s.total.toFixed(1)}đ < ${minRequired}đ [${rankTierLabel}] — Bỏ qua (Chưa đủ điểm)`);
      }
    } else {
      if (_shouldLogSignal(s.symbol, s.direction, 'confluence_pass', 15 * 60 * 1000)) {
        const estEntry = s.targetLevel || s.price || marketData?.ta?.[s.symbol]?.price || 'Market';
        log.system(`[AutoTrade] 🎯 [CONFLUENCE PASS] ${s.symbol} → ${s.direction} (${s.total.toFixed(1)}đ >= ${minRequired}đ [${rankTierLabel}] | Ký quỹ: ${marginStr}) tại $${estEntry}`);
      }
    }
  }

  const eligible = allScores.filter(s => {
    if (s.disqualified) return false;
    if (isShadowPositionActive(s.symbol, s.direction)) return false;
    if (_isVetoInCooldown(s.symbol, s.direction)) return false;
    const isTier1 = isTop50Symbol(s.symbol);
    const majorPolElig = getMajorLevelTradePolicy(s.symbol, s.direction);
    const minRequired = (isTier1 ? MIN_SCORE_TIER1 : MIN_SCORE_TIER2) + (majorPolElig.minScoreDelta || 0);
    return s.total >= minRequired;
  });

  const generatedTrades = [];

  if (eligible.length > 0) {
    eligible.sort((a, b) => b.total - a.total);

    const topCandidates = eligible.slice(0, topCap);
    log.system(`[SignalEngine] Đang duyệt Top ${topCandidates.length} ứng viên xuất sắc: ${topCandidates.map(c => `${c.symbol} ${c.direction} (${c.total}đ)`).join(', ')}`);

    for (let i = 0; i < topCandidates.length; i++) {
      const candidate = topCandidates[i];
      if (i > 0) {
        await new Promise(r => setTimeout(r, 600)); // Giãn cách 600ms chống spam
      }

      const trade = await generateQuantitativeTrade(candidate, marketData);
      if (trade) {
        generatedTrades.push(trade);
      }
    }
  }

  // Ghi nhận nhóm Confluence cận biên (thiếu <= 1.0đ) vào Shadow Tracker (tối đa 2/lượt) để Shadow Re-Eval 30p chấm lại
  if (process.env.ENABLE_CONFLUENCE_NEAR_MISS_SHADOW !== 'false' && !isIpBanned()) {
    const rawNearGap = parseFloat(process.env.CONFLUENCE_NEAR_MISS_GAP || '1.0');
    const nearGap = (Number.isFinite(rawNearGap) && rawNearGap > 0) ? rawNearGap : 0;
    if (nearGap > 0) {
      const nearMissPool = allScores.filter(s => {
        if (!s || s.disqualified) return false;
        if (isShadowPositionActive(s.symbol, s.direction)) return false;
        if (_isVetoInCooldown(s.symbol, s.direction)) return false;
        const isTier1 = isTop50Symbol(s.symbol);
        const majorPol = getMajorLevelTradePolicy(s.symbol, s.direction);
        if (majorPol.blockToShadow) return false;
        const effMin = (isTier1 ? MIN_SCORE_TIER1 : MIN_SCORE_TIER2) + (majorPol.minScoreDelta || 0);
        const gap = effMin - Number(s.total ?? 0);
        return gap > 0 && gap <= nearGap + 1e-9;
      });
      nearMissPool.sort((a, b) => (b.total ?? 0) - (a.total ?? 0));
      let nearRegistered = 0;
      for (const nm of nearMissPool) {
        if (isIpBanned() || nearRegistered >= 2) break;
        const sh = await tryRegisterConfluenceNearMissShadow(nm, marketData);
        if (sh) nearRegistered++;
      }
    }
  }

  return generatedTrades;
}

/**
 * Thẩm định lại qua AI Risk Gatekeeper (0 Token) cho lệnh LIMIT đang chờ khớp (chu kỳ 2H).
 * Dùng nến H1/M15 tươi mới, L2 Orderbook Microstructure, BTC Flash và SL/TP/Leverage của chính lệnh đang treo.
 */
async function evaluatePendingLimitGatekeeper(trade, scoreObj, marketData = null) {
  const symbol = String(trade.symbol || '').toUpperCase().replace(/USDT$/, '');
  const direction = String(trade.direction || 'LONG').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
  const entryPrice = Number(trade.entryPrice || 0);
  const isTier1 = isTop50Symbol(symbol);
  const ta = marketData?.ta?.[symbol] || null;
  const realRank = trade.marketCapRank
    || marketData?.topCoins?.find(c => c.symbol === symbol)?.rank
    || getMarketCapRank(symbol);

  const symInfo = await getSymbolInfo(symbol).catch(() => null);
  const symTickSize = symInfo?.tickSize || null;
  const btcFlash = checkBtcFlashStatus();

  const liveMarkReeval = (typeof getMarkPrice === 'function' ? getMarkPrice(symbol) : null) || ta?.price || null;
  let lastH1 = ta?.candleH1 || null;
  let lastClosedH1 = null;
  let recentH1Klines = null;
  let h1VolRatio = null;
  try {
    let h1Candles = await fetchH1Recent(symbol, 25, { maxAgeMs: 60_000 }).catch(() => []);
    if (!Array.isArray(h1Candles) || h1Candles.length === 0) {
      h1Candles = await fetchH1Historical(symbol).catch(() => []);
    }
    if (Array.isArray(h1Candles) && h1Candles.length > 0) {
      lastH1 = _pickFresherCandle(lastH1, h1Candles[h1Candles.length - 1]);
      if (h1Candles.length >= 2) lastClosedH1 = h1Candles[h1Candles.length - 2];
      recentH1Klines = h1Candles.slice(-3);
      if (h1Candles.length >= 21) {
        const past20 = h1Candles.slice(-21, -1);
        const avgH1Vol = past20.reduce((s, c) => s + (c.volume || 0), 0) / past20.length;
        const currH1Vol = h1Candles[h1Candles.length - 1].volume || 0;
        if (avgH1Vol > 0 && currH1Vol > 0) h1VolRatio = parseFloat((currH1Vol / avgH1Vol).toFixed(2));
      }
    }
  } catch (_) {}

  let lastM15 = ta?.candleM15 || null;
  let lastClosedM15 = null;
  let m15VolRatio = null;
  if (!isIpBanned()) {
    try {
      const m15Candles = await fetchM15Recent(symbol, 25, { maxAgeMs: 20_000 });
      if (Array.isArray(m15Candles) && m15Candles.length > 0) {
        lastM15 = _pickFresherCandle(lastM15, m15Candles[m15Candles.length - 1]);
        if (m15Candles.length >= 2) lastClosedM15 = m15Candles[m15Candles.length - 2];
        if (m15Candles.length >= 10) {
          const past = m15Candles.slice(-Math.min(21, m15Candles.length), -1);
          const avgM15Vol = past.reduce((s, c) => s + (c.volume || 0), 0) / past.length;
          const currM15Vol = m15Candles[m15Candles.length - 1].volume || 0;
          if (avgM15Vol > 0 && currM15Vol > 0) m15VolRatio = parseFloat((currM15Vol / avgM15Vol).toFixed(2));
        }
      }
    } catch (_) {}
  }

  lastH1 = _patchCandleWithLivePrice(lastH1, liveMarkReeval);
  lastM15 = _patchCandleWithLivePrice(lastM15, liveMarkReeval);

  let preEntryBouncePct = 0;
  if (lastM15 && entryPrice > 0) {
    const isLongDir = direction === 'LONG';
    const hasTouchedLevel = isLongDir
      ? (typeof lastM15.low === 'number' && lastM15.low > 0 && lastM15.low <= entryPrice * 1.002)
      : (typeof lastM15.high === 'number' && lastM15.high > 0 && lastM15.high >= entryPrice * 0.998);
    if (hasTouchedLevel) {
      const extreme = isLongDir ? (lastM15.high || entryPrice) : (lastM15.low || entryPrice);
      const rawBounce = isLongDir
        ? ((extreme - entryPrice) / entryPrice) * 100
        : ((entryPrice - extreme) / entryPrice) * 100;
      if (rawBounce > 0 && isFinite(rawBounce)) preEntryBouncePct = parseFloat(rawBounce.toFixed(2));
    }
  }

  const micro = await fetchOrderbookMicrostructure(symbol, direction === 'LONG');
  const slPct = Number(trade.slPct) || (entryPrice > 0 && trade.slPrice ? parseFloat(((Math.abs(entryPrice - trade.slPrice) / entryPrice) * 100).toFixed(2)) : 3.0);
  const tpPct = Number(trade.targetPct) || (entryPrice > 0 && trade.targetPrice ? parseFloat(((Math.abs(trade.targetPrice - entryPrice) / entryPrice) * 100).toFixed(2)) : 4.5);
  const leverage = Number(trade.leverage) || 5;

  const marketContext = {
    candleH1: lastH1,
    lastClosedH1,
    h1Klines: recentH1Klines,
    candleM15: lastM15,
    lastClosedM15,
    isLiveCandle: true,
    m15VolRatio,
    h1VolRatio,
    preEntryBouncePct,
    btcFlash: btcFlash.activeFlash || 'NORMAL',
    btcFlashSeverity: btcFlash.severity || 'NORMAL',
    spreadPct: micro.spreadPct,
    tickSize: symTickSize,
    orderbookWall: micro.orderbookWall,
    slPct,
    tpPct,
    leverage,
    rank: realRank
  };

  const gateResult = evaluateSignal({
    symbol,
    signal: direction,
    targetLevel: entryPrice,
    score: scoreObj?.total ?? 0,
    slPct,
    tpPct,
    leverage,
    preEntryBouncePct,
    marketCapRank: realRank,
    scoreReasons: scoreObj?.reasons || []
  }, marketContext);

  return {
    approved: Boolean(gateResult?.isApproved),
    gateResult,
    reason: gateResult?.reason || 'LOW_PROB',
    winProbability: gateResult?.winProbability,
    approvalThresholdPct: gateResult?.approvalThresholdPct,
  };
}

module.exports = {
  generateQuantitativeTrade,
  tryRegisterConfluenceNearMissShadow,
  evaluatePendingLimitGatekeeper,
  processCandidateSetups,
  scanPreFillMicrostructure,
  consumeEngineScanStats,
  pruneSignalEngineCaches,
  _clearVetoCooldownForTest,
  _patchCandleWithLivePrice,
  _pickFresherCandle,
  MIN_SCORE_TIER1,
  MIN_SCORE_TIER2,
  MAX_CONCURRENT_NEW_TRADES
};
