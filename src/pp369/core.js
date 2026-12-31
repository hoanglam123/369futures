'use strict';

/**
 * Phương pháp "369" — Xác định mốc phản ứng giá hàng tháng
 *
 * Nguyên tắc:
 *   1. Lấy nến H1 đầu tiên của tháng → Open và Close là 2 mốc gốc
 *   2. Các mốc tiếp theo = Open/Close ± (3 × n × đơn vị giá), n = 1, 2, 3...
 *      Ví dụ BTC: đơn vị = 1000 → bước = 3000 → mốc ±3000, ±6000, ±9000
 *      Ví dụ UNI: đơn vị = 0.1  → bước = 0.3   → mốc ±0.3, ±0.6, ±0.9
 *   3. Tín hiệu LONG: giá về Close level SAU KHI đã chạm Open level phía trên
 *      Tín hiệu SHORT: giá về Open level SAU KHI đã chạm Close level phía dưới
 *      (LONG luôn entry tại Close level — SHORT luôn entry tại Open level)
 *   4. Điểm yếu: mốc bị chạm ≥3 lần thường dễ bị phá (+1 điểm, không bỏ lệnh)
 */

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { log } = require('./_logger');
const { isIpBanned, triggerCircuitBreaker } = require('../trader/circuitBreaker');
const { notifySignals } = require('./telegram');

const FILE_PATH = path.join(process.cwd(), 'data', 'step_sizes.json');

let _btcM1Cache = null;
let _btcM1CacheTime = 0;
let _lastLevelCacheRefreshTime = 0;

// ─── Cấu hình ─────────────────────────────────────────────────────────────────

const LEVELS_RANGE = 6;     // Tạo ±6 tầng mốc quanh giá gốc
const TOUCH_TOLERANCE = 0; // 0% dung sai để tính "đã chạm mốc" (phải chạm hoặc vượt mốc)
const NEAR_LEVEL_PCT = 0.005; // 0.5% = "giá đang tiếp cận mốc — đủ gần để alert / đặt lệnh"
const PROXIMITY_PCT = 0.02;  // 2% = ngưỡng lọc WebSocket — chỉ scan coin đang gần mốc
// Quy tắc 3 lần: lần 1 = strong (+2), lần 2 = medium (+1), lần 3+ = weak (+1)

// Mốc gốc H4 động theo năm UTC hiện tại (01/01/YYYY 00:00:00 UTC = 07:00 VN)
// Nến H4 đầu năm (00:00–04:00 UTC) đóng hoàn toàn lúc 04:00:15 UTC (11:00:15 VN ngày 01/01)
const H4_MS_CONST = 4 * 60 * 60 * 1000;
const H4_YEAR_CLOSE_BUFFER_MS = 15_000;

function getYearStartMs(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return Date.UTC(d.getUTCFullYear(), 0, 1);
}

function getYearLabel(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return String(d.getUTCFullYear());
}

function isH4YearCandleClosed(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const yStart = getYearStartMs(d);
  return (d.getTime() - yStart) >= (H4_MS_CONST + H4_YEAR_CLOSE_BUFFER_MS);
}

// Đường dẫn file cache H1 đầu tháng của bot-new (tái sử dụng nến H1 00:00 UTC ngày 01/01 — 0 REST weight)
const BOT_NEW_H1_REF_CANDIDATES = [
  path.join(process.cwd(), 'bot_new', 'data', 'h1_ref_cache.json'),
  path.resolve(__dirname, '../../bot_new/data/h1_ref_cache.json'),
];
let _botNewH1RefCache = null;
let _botNewH1RefLoadedAt = 0;

function _loadBotNewH1RefMap(targetYearStart, force = false) {
  const now = Date.now();
  if (!force && _botNewH1RefCache && (now - _botNewH1RefLoadedAt) < 60_000) {
    return _botNewH1RefCache;
  }
  _botNewH1RefLoadedAt = now;
  for (const fp of BOT_NEW_H1_REF_CANDIDATES) {
    try {
      if (!fs.existsSync(fp)) continue;
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const items = raw?.items || raw;
      if (items && typeof items === 'object') {
        if (!raw?.monthStart || raw.monthStart === targetYearStart) {
          _botNewH1RefCache = items;
          return items;
        }
      }
    } catch (_) {}
  }
  _botNewH1RefCache = {};
  return _botNewH1RefCache;
}

/**
 * Thử xây dựng nến H4 đầu năm (00:00–04:00 UTC ngày 01/01) từ cache nội bộ & bot-new (0 Binance API weight):
 *   - Tầng 1: Lấy thẳng cây H4 openTime === targetYearStart trong _h4HistCache (data/h4_history_cache.json)
 *   - Tầng 2: Ghép toán học chính xác 4 cây H1 liên tiếp [00:00, 01:00, 02:00, 03:00 UTC]
 *             từ _h1HistCache (data/h1_history_cache.json) + bù cây 00:00 UTC từ bot_new/data/h1_ref_cache.json
 */
function tryBuildYearlyH4FromLocalCaches(symbol, targetYearStart, opts = {}) {
  const H1_MS = 60 * 60 * 1000;

  // Tầng 1: _h4HistCache
  const h4Candles = opts.h4Candles || _h4HistCache[symbol]?.candles;
  if (Array.isArray(h4Candles) && h4Candles.length > 0) {
    const match = h4Candles.find(c => Number(c?.openTime ?? c?.t) === targetYearStart);
    if (match) {
      const openPrice = Number(match.open ?? match.o);
      const closePrice = Number(match.close ?? match.c);
      const highPrice = Number(match.high ?? match.h);
      const lowPrice = Number(match.low ?? match.l);
      if (Number.isFinite(openPrice) && openPrice > 0 && Number.isFinite(closePrice) && closePrice > 0) {
        return {
          openTime: targetYearStart,
          open: openPrice,
          close: closePrice,
          high: Number.isFinite(highPrice) && highPrice > 0 ? highPrice : Math.max(openPrice, closePrice),
          low: Number.isFinite(lowPrice) && lowPrice > 0 ? lowPrice : Math.min(openPrice, closePrice),
          volume: Number(match.volume ?? match.v ?? 0),
          _source: 'h4_history_cache',
        };
      }
    }
  }

  // Tầng 2: Ghép 4 cây H1 [0h, 1h, 2h, 3h]
  const h1Candles = opts.h1Candles || _h1HistCache[symbol]?.candles;
  const h1ByTime = new Map();
  if (Array.isArray(h1Candles)) {
    for (const c of h1Candles) {
      const t = Number(c?.openTime ?? c?.t);
      if (t >= targetYearStart && t < targetYearStart + H4_MS_CONST) {
        h1ByTime.set(t, c);
      }
    }
  }

  // Nếu thiếu đúng cây H1 đầu tiên (00:00 UTC), mượn từ bot_new/data/h1_ref_cache.json (đã nạp lúc 08:00:15 VN)
  if (!h1ByTime.has(targetYearStart)) {
    const botNewMap = opts.botNewH1RefMap || _loadBotNewH1RefMap(targetYearStart);
    const ref = botNewMap?.[symbol];
    if (ref && ref.monthStart === targetYearStart && ref.isClosed === true && Number(ref.openPrice) > 0 && Number(ref.closePrice) > 0) {
      h1ByTime.set(targetYearStart, {
        openTime: targetYearStart,
        open: Number(ref.openPrice),
        close: Number(ref.closePrice),
        high: Number(ref.highPrice || ref.upperPrice || Math.max(ref.openPrice, ref.closePrice)),
        low: Number(ref.lowPrice || ref.lowerPrice || Math.min(ref.openPrice, ref.closePrice)),
        volume: 0,
      });
    }
  }

  const c0 = h1ByTime.get(targetYearStart);
  const c1 = h1ByTime.get(targetYearStart + H1_MS);
  const c2 = h1ByTime.get(targetYearStart + 2 * H1_MS);
  const c3 = h1ByTime.get(targetYearStart + 3 * H1_MS);
  if (c0 && c1 && c2 && c3) {
    const openPrice = Number(c0.open ?? c0.o);
    const closePrice = Number(c3.close ?? c3.c);
    const highs = [c0, c1, c2, c3].map(x => Number(x.high ?? x.h)).filter(v => Number.isFinite(v) && v > 0);
    const lows = [c0, c1, c2, c3].map(x => Number(x.low ?? x.l)).filter(v => Number.isFinite(v) && v > 0);
    if (Number.isFinite(openPrice) && openPrice > 0 && Number.isFinite(closePrice) && closePrice > 0 && highs.length === 4 && lows.length === 4) {
      return {
        openTime: targetYearStart,
        open: openPrice,
        close: closePrice,
        high: Math.max(...highs),
        low: Math.min(...lows),
        volume: [c0, c1, c2, c3].reduce((s, x) => s + (Number(x.volume ?? x.v) || 0), 0),
        _source: 'h1_4bar_synth',
      };
    }
  }

  return null;
}

function _buildH4RefEntryFromCandle(candle, targetYearStart) {
  const openPrice = Number(candle.open);
  const closePrice = Number(candle.close);
  const step = getStep(openPrice);
  const decimals = getDecimals(openPrice);
  const upperPrice = Math.max(openPrice, closePrice);
  const lowerPrice = Math.min(openPrice, closePrice);
  return {
    yearStart: targetYearStart,
    openPrice,
    closePrice,
    highPrice: Number.isFinite(Number(candle.high)) && Number(candle.high) > 0 ? Number(candle.high) : upperPrice,
    lowPrice: Number.isFinite(Number(candle.low)) && Number(candle.low) > 0 ? Number(candle.low) : lowerPrice,
    step,
    decimals,
    upperPrice,
    lowerPrice,
    isClosed: true,
  };
}

function _injectCandleIntoH4HistCache(symbol, candle, targetYearStart) {
  try {
    if (!candle || !Number.isFinite(candle.open) || !Number.isFinite(candle.close)) return;
    const item = {
      openTime: candle.openTime ?? targetYearStart,
      open: Number(candle.open),
      high: Number(candle.high ?? Math.max(candle.open, candle.close)),
      low: Number(candle.low ?? Math.min(candle.open, candle.close)),
      close: Number(candle.close),
      volume: Number(candle.volume ?? 0),
    };
    const existing = _h4HistCache[symbol]?.candles || [];
    if (existing.some(c => c.openTime === item.openTime)) return;
    const merged = [...existing, item]
      .sort((a, b) => a.openTime - b.openTime)
      .slice(-CACHE_MAX_H4);
    _h4HistCache[symbol] = {
      yearStart: targetYearStart,
      candles: merged,
      cursor: merged[merged.length - 1].openTime + H4_MS_CONST,
    };
    scheduleSaveDiskCache('H4', HIST_CACHE_FILE_H4, CACHE_MAX_H4, _h4HistCache);
  } catch (_) {}
}

/**
 * Xóa sạch toàn bộ cache RAM phụ thuộc mốc năm khi bước sang năm mới (01/01 11:00:15 VN).
 */
function clearYearlyCaches() {
  for (const k of Object.keys(_h4RefCache)) delete _h4RefCache[k];
  for (const k of Object.keys(_levelCache)) delete _levelCache[k];
  _lastLevelCacheRefreshTime = 0;
  _botNewH1RefCache = null;
  _botNewH1RefLoadedAt = 0;
}

// ─── Lọc coin theo độ rộng grid (Đồng bộ 100% với bot-new: 2.0% – 30.0% cho mọi coin) ───
const GRID_MIN_PCT = 2.0;          // Sàn vật lý đồng bộ bot-new: tối thiểu 2.0% cho mọi coin
const GRID_MIN_PCT_TOP30 = 2.0;    // Đồng bộ 2.0% với bot-new (giữ hằng số tương thích ngược)
const GRID_MAX_PCT = 30;           // Trần vật lý 30%
const UNIVERSE_EXCLUDED_STABLECOINS = new Set(['USDT', 'USDC', 'BUSD', 'DAI', 'TUSD', 'FDUSD', 'EUR', 'GBP']);

/**
 * Kiểm tra mã coin có hợp lệ vào Vũ trụ giao dịch không (đồng bộ bot-new dynamicUniverse.js):
 * - Loại Stablecoins (USDT, USDC, BUSD, DAI, TUSD, FDUSD, EUR, GBP)
 * - Chỉ giữ mã chuẩn ký tự A-Z, 0-9 (không chứa hậu tố hợp đồng kỳ hạn hay ký tự đặc biệt)
 */
function isEligibleUniverseSymbol(symbol) {
  if (!symbol) return false;
  const cleanSym = String(symbol).toUpperCase().replace(/USDT$/, '');
  if (!cleanSym || UNIVERSE_EXCLUDED_STABLECOINS.has(cleanSym)) return false;
  return /^[A-Z0-9]+$/.test(cleanSym);
}

let _top100SymbolsCache = null;
let _top100CacheTime = 0;
let _marketCapRankMapCache = null;
let _marketCapRankCacheTime = 0;

function getMarketCapRankMapSync() {
  const now = Date.now();
  if (_marketCapRankMapCache && (now - _marketCapRankCacheTime < 60 * 60 * 1000)) {
    return _marketCapRankMapCache;
  }
  const map = new Map();
  try {
    const filePath = path.join(process.cwd(), 'data', 'market_cap_top.json');
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(content);
      if (Array.isArray(data.symbols)) {
        data.symbols.forEach((sym, idx) => {
          map.set(sym.toUpperCase(), idx + 1);
        });
      }
    }
  } catch (_) {}
  _marketCapRankMapCache = map;
  _marketCapRankCacheTime = now;
  return map;
}

function getMarketCapRank(symbol) {
  if (!symbol) return 999;
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const rankMap = getMarketCapRankMapSync();
  return rankMap.get(cleanSym) ?? 999;
}

function isTop30Symbol(symbol) {
  if (!symbol) return false;
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  if (cleanSym === 'BTC' || cleanSym === 'ETH' || cleanSym === 'BNB' || cleanSym === 'SOL') return true;
  const rank = getMarketCapRank(cleanSym);
  return rank <= 30;
}

function isTop50Symbol(symbol) {
  if (!symbol) return false;
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  if (['BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'DOGE', 'ADA', 'NEAR', 'SUI', 'LINK', 'AVAX'].includes(cleanSym)) return true;
  const rank = getMarketCapRank(cleanSym);
  return rank <= 50;
}

function getTop100SymbolsSync() {
  const now = Date.now();
  if (_top100SymbolsCache && (now - _top100CacheTime < 60 * 60 * 1000)) {
    return _top100SymbolsCache;
  }
  try {
    const filePath = path.join(process.cwd(), 'data', 'market_cap_top.json');
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(content);
      if (Array.isArray(data.symbols)) {
        _top100SymbolsCache = new Set(data.symbols.slice(0, 100).map(s => s.toUpperCase()));
        _top100CacheTime = now;
        return _top100SymbolsCache;
      }
    }
  } catch (_) {}
  return new Set();
}

function isTop100Symbol(symbol) {
  if (!symbol) return false;
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const top100 = getTop100SymbolsSync();
  return top100.has(cleanSym);
}

function getMinGridPct(symbol) {
  return isTop30Symbol(symbol) ? GRID_MIN_PCT_TOP30 : GRID_MIN_PCT;
}

/**
 * Tính khoảng cách % giữa 2 mốc cùng loại (tren→tren hoặc duoi→duoi).
 * = step / openPrice × 100
 * @param {{ step: number, openPrice: number }} h1Entry - Entry từ h1Cache
 * @param {number} [currentPrice]
 * @returns {number} Khoảng cách % (ví dụ 3.09 cho BTC)
 */
function getGridStepPct(h1Entry, currentPrice) {
  const price = currentPrice || h1Entry.openPrice;
  if (!h1Entry || !h1Entry.step || !price) return 0;
  return (h1Entry.step / price) * 100;
}

/**
 * Kiểm tra coin có nằm trong ngưỡng grid cho phép không (đồng bộ bot-new: 2.0% – 30.0% cho mọi coin).
 * @param {{ step: number, openPrice: number, symbol?: string }} h1Entry
 * @param {number} [currentPrice]
 * @param {string} [symbol]
 * @returns {boolean}
 */
function isGridWidthValid(h1Entry, currentPrice, symbol) {
  const pct = getGridStepPct(h1Entry, currentPrice);
  const sym = symbol || h1Entry?.symbol;
  const minPct = getMinGridPct(sym);
  return pct >= minPct && pct <= GRID_MAX_PCT;
}

// ─── Quản lý Blacklist tạm thời cho mốc lệch (x*2 > y) ─────────────────────────
const GRID_BLACKLIST_FILE = path.join(process.cwd(), 'data', 'grid_blacklist.json');
const BLACKLIST_DURATION_MS = 6 * 60 * 60 * 1000; // 6 giờ (thay vì 7 ngày cứng, cho phép coin tái hòa nhập theo chu kỳ nến H4/H6)

function _loadGridBlacklist() {
  try {
    if (fs.existsSync(GRID_BLACKLIST_FILE)) {
      const content = fs.readFileSync(GRID_BLACKLIST_FILE, 'utf8');
      return JSON.parse(content) || {};
    }
  } catch (e) {
    log.warn(`[GridBlacklist] Lỗi đọc file grid_blacklist.json: ${e.message}`);
  }
  return {};
}

function _saveGridBlacklist(listObj) {
  try {
    const dir = path.dirname(GRID_BLACKLIST_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(GRID_BLACKLIST_FILE, JSON.stringify(listObj, null, 2), 'utf8');
  } catch (e) {
    log.warn(`[GridBlacklist] Lỗi ghi file grid_blacklist.json: ${e.message}`);
  }
}

function isSymbolInGridBlacklist(symbol) {
  if (!symbol) return false;
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const blacklist = _loadGridBlacklist();
  const item = blacklist[cleanSym];
  if (!item) return false;

  const now = Date.now();
  if (now >= item.expiresAt) {
    delete blacklist[cleanSym];
    _saveGridBlacklist(blacklist);
    log.system(`[GridBlacklist] Đã tự động giải phóng ${cleanSym} khỏi Blacklist sau 6 giờ.`);
    return false;
  }
  return true;
}

function getGridBlacklistInfo(symbol) {
  if (!symbol) return null;
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const blacklist = _loadGridBlacklist();
  return blacklist[cleanSym] || null;
}

function addToGridBlacklist(symbol, reason, xVal, yVal) {
  if (!symbol) return;
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const blacklist = _loadGridBlacklist();
  const now = Date.now();
  const expiresAt = now + BLACKLIST_DURATION_MS;

  if (!blacklist[cleanSym]) {
    log.system(`[GridBlacklist] Tạm ngưng ${cleanSym} trong 6 giờ (Lý do: ${reason}). Sẽ tự động giải phóng.`);
  }

  blacklist[cleanSym] = {
    symbol: cleanSym,
    addedAt: now,
    addedAtStr: new Date(now + 7 * 3600000).toISOString().replace('T', ' ').substring(0, 19),
    expiresAt: expiresAt,
    expiresAtStr: new Date(expiresAt + 7 * 3600000).toISOString().replace('T', ' ').substring(0, 19),
    reason: reason || 'x*2 > y (Khung kẹp hẹp / mốc chèn ép)',
    xPct: xVal ? parseFloat((xVal * 2).toFixed(2)) : undefined,
    yPct: yVal ? parseFloat(yVal.toFixed(2)) : undefined,
  };

  _saveGridBlacklist(blacklist);
}

// ─── In-memory cache ──────────────────────────────────────────────────────────

// H4 reference cache (yearly): { symbol: { yearStart, openPrice, closePrice, step, decimals, upperPrice, lowerPrice } }
const _h4RefCache = {};

// H1 reference cache (monthly fallback): { symbol: { monthStart, openPrice, closePrice, failed } }
const _h1Cache = {};

// H1 historical candle cache: { symbol: { yearStart, candles: [], cursor } } — toàn bộ H1 đã đóng từ đầu năm
const _h1HistCache = {};

// H4 historical candle cache: { symbol: { yearStart, candles: [], cursor } } — toàn bộ H4 đã đóng từ đầu năm
const _h4HistCache = {};

// D1 historical candle cache: { symbol: { yearStart, candles: [], cursor } } — toàn bộ D1 đã đóng từ đầu năm
const _d1HistCache = {};

// M1 current H1 period cache: { symbol: { h1Start, candles: [], cursor } } — reset mỗi khi H1 mới mở
const _m1CurrCache = {};

// M15 klines cache (60s RAM TTL): { symbol: { time, candles: [] } }
const _m15Cache = {};

// Level cache: { symbol: { longEntry, shortEntry, lastSideOverride } } — dùng cho WebSocket proximity filter & level lock
const _levelCache = {};

function overrideLevelLastSide(symbol, lastSide) {
  if (!_levelCache[symbol]) {
    _levelCache[symbol] = {};
  }
  _levelCache[symbol].lastSideOverride = lastSide;
}

// ─── Tính bước giá tự động theo price ────────────────────────────────────────

function getBaseUnit(price) {
  if (price >= 10000) return 1000;
  if (price >= 1000) return 100;
  if (price >= 100) return 10;
  if (price >= 10) return 1;
  if (price >= 1) return 0.1;
  if (price >= 0.2) return 0.01;   // ADA, $0.20-$0.99 → step=0.03
  if (price >= 0.02) return 0.001;  // CC ($0.15), HBAR ($0.09655) → step=0.003
  if (price >= 0.002) return 0.0001;
  return 0.00001;
}

// Bước = 3 × đơn vị giá (3, 6, 9... là bội số của bước này)
function getStep(price) {
  const unit = getBaseUnit(price);
  return Math.round(3 * unit * 1e8) / 1e8; // tránh float drift
}

function getDecimals(price) {
  if (price >= 100) return 2;
  if (price >= 10) return 3;
  if (price >= 1) return 4;
  if (price >= 0.2) return 4;  // ADA: 0.2366
  if (price >= 0.1) return 5;  // CC: 0.15293
  if (price >= 0.02) return 5;  // HBAR: 0.08052 — Binance Futures dùng 5 decimal (tick 0.00001)
  if (price >= 0.01) return 6;
  return 8;
}

// ─── Tạo lưới mốc giá ────────────────────────────────────────────────────────

/**
 * Trả về mảng tất cả mốc giá (tren-series + duoi-series), sort tăng dần.
 * Mỗi mốc: { value, type: 'tren'|'duoi', tier: số nguyên }
 *
 * tren = max(openPrice, closePrice) → LONG entry (mốc trên)
 * duoi = min(openPrice, closePrice) → SHORT entry (mốc dưới)
 */
function buildLevelGrid(upperPrice, lowerPrice, step, decimals, levelsRange = LEVELS_RANGE) {
  const grid = [];
  for (let i = -levelsRange; i <= levelsRange; i++) {
    const offset = i * step;
    grid.push({
      value: parseFloat((upperPrice + offset).toFixed(decimals)),
      type: 'tren',
      tier: i,
    });
    grid.push({
      value: parseFloat((lowerPrice + offset).toFixed(decimals)),
      type: 'duoi',
      tier: i,
    });
  }
  grid.sort((a, b) => a.value - b.value || (a.type === 'tren' ? -1 : 1));
  return grid.filter((v, i, arr) =>
    i === 0 || !(v.value === arr[i - 1].value && v.type === arr[i - 1].type)
  );
}

const _klinesCache = new Map();
const KLINES_CACHE_TTL_MS = 30 * 1000; // 30 giây cache cho nến ngắn hạn
const MAX_KLINES_CACHE_SIZE = 500;      // Giới hạn số lượng entries chống rò rỉ RAM

async function fetchBinanceKlines(symbol, interval, startTimeMs, limit = 1500) {
  if (isIpBanned()) {
    return [];
  }

  // Chuẩn hóa startTimeMs xuống block 1 phút để tái sử dụng cache hiệu quả
  const normStartTime = startTimeMs != null ? Math.floor(startTimeMs / 60000) * 60000 : 'null';
  const cacheKey = `${symbol}_${interval}_${normStartTime}_${limit}`;
  const cached = _klinesCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp < KLINES_CACHE_TTL_MS)) {
    return cached.data;
  }

  const url = 'https://fapi.binance.com/fapi/v1/klines';
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const params = { symbol: `${symbol}USDT`, interval, limit };
      if (startTimeMs != null) {
        params.startTime = startTimeMs;
      }
      const res = await axios.get(url, {
        params,
        timeout: 15000,
      });
      const data = (res.data || []).map(c => ({
        openTime: c[0],
        open: parseFloat(c[1]),
        high: parseFloat(c[2]),
        low: parseFloat(c[3]),
        close: parseFloat(c[4]),
        volume: parseFloat(c[5]),
        takerBuyBaseVolume: parseFloat(c[9] || 0)
      }));

      // Cơ chế LRU Eviction: Giải phóng keys cũ nhất khi bộ nhớ vượt ngưỡng
      if (_klinesCache.size >= MAX_KLINES_CACHE_SIZE) {
        const firstKey = _klinesCache.keys().next().value;
        if (firstKey) _klinesCache.delete(firstKey);
      }
      _klinesCache.set(cacheKey, { data, timestamp: Date.now() });
      return data;
    } catch (err) {
      const data = err.response?.data;
      const status = err.response?.status;
      if (status === 418 || data?.code === -1003) {
        triggerCircuitBreaker(err, '369');
        return [];
      }
      if (status === 429) {
        triggerCircuitBreaker(err, '369');
        return [];
      }
      const isNetworkErr = !err.response || err.code === 'ENOTFOUND' || err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED';
      if (isNetworkErr && attempt < 3) {
        const delay = (attempt + 1) * 2000;
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
}

// Lấy nến H1 đầu tháng có cache — chỉ gọi API khi tháng mới hoặc chưa có cache
async function fetchH1Cached(symbol) {
  const startMs = monthStartMs();
  const cached = _h1Cache[symbol];
  if (cached && cached.monthStart === startMs) {
    return cached.failed ? null : cached;
  }

  if (fs.existsSync(FILE_PATH)) {
    try {
      const content = fs.readFileSync(FILE_PATH, 'utf8');
      const data = JSON.parse(content);
      const fileCache = data.h1Cache ?? {};
      if (fileCache[symbol] && fileCache[symbol].monthStart === startMs) {
        _h1Cache[symbol] = fileCache[symbol];
        return fileCache[symbol].failed ? null : fileCache[symbol];
      }
    } catch (err) {
      log.warn(`[369] Lỗi đọc h1Cache từ file: ${err.message}`);
    }
  }

  // Gọi API klines 1h để lấy nến H1 đầu tháng
  let candles;
  try {
    candles = await fetchBinanceKlines(symbol, '1h', startMs, 2);
  } catch (err) {
    const status = err?.response?.status;
    if (status === 400) {
      const entry = { monthStart: startMs, failed: true, reason: `Status ${status}` };
      _h1Cache[symbol] = entry;
      try {
        let data = {};
        if (fs.existsSync(FILE_PATH)) {
          const content = fs.readFileSync(FILE_PATH, 'utf8');
          data = JSON.parse(content);
        }
        if (!data.h1Cache) data.h1Cache = {};
        data.h1Cache[symbol] = entry;
        fs.writeFileSync(FILE_PATH, JSON.stringify(data, null, 2), 'utf8');
        log.warn(`[369] Đã đánh dấu lỗi ${status} cho ${symbol} vào step_sizes.json, sẽ không gọi lại nữa.`);
      } catch (e) {
        log.warn(`[369] Lỗi ghi file h1Cache cho ${symbol}: ${e.message}`);
      }
    } else if (status === 418) {
      throw new Error('IP_BANNED_418');
    }
    return null;
  }

  if (!candles || !candles.length) return null;

  const first = candles[0];
  const openPrice = first.open;
  const closePrice = first.close;
  const step = getStep(openPrice);
  const decimals = getDecimals(openPrice);
  const upperPrice = Math.max(openPrice, closePrice);
  const lowerPrice = Math.min(openPrice, closePrice);

  const entry = { monthStart: startMs, openPrice, closePrice, step, decimals, upperPrice, lowerPrice };
  _h1Cache[symbol] = entry;

  try {
    let data = {};
    if (fs.existsSync(FILE_PATH)) {
      const content = fs.readFileSync(FILE_PATH, 'utf8');
      data = JSON.parse(content);
    }
    if (!data.h1Cache) data.h1Cache = {};
    data.h1Cache[symbol] = entry;

    const dir = path.dirname(FILE_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(FILE_PATH, JSON.stringify(data, null, 2), 'utf8');
    log.system(`[369] Saved H1 cache for ${symbol} to file`);
  } catch (err) {
    log.warn(`[369] Lỗi ghi h1Cache vào file: ${err.message}`);
  }

  return entry;
}

const _m1Cache = {};

// Lấy nến 1m incremental — lần đầu fetch toàn bộ, sau đó chỉ fetch nến mới
async function fetchM1Incremental(symbol) {
  const startMs = monthStartMs();
  let cache = _m1Cache[symbol];

  // Reset khi sang tháng mới
  if (!cache || cache.monthStart !== startMs) {
    cache = { monthStart: startMs, candles: [], cursor: startMs };
    _m1Cache[symbol] = cache;
  }

  const LIMIT = 1500;
  const fetched = [];
  let cursor = cache.cursor;

  // Fetch từ cursor (overlap nến cuối để bắt update của nến đang hình thành)
  while (true) {
    const batch = await fetchBinanceKlines(symbol, '1m', cursor, LIMIT);
    if (!batch.length) break;
    fetched.push(...batch);
    if (batch.length < LIMIT) break;
    cursor = batch[batch.length - 1].openTime + 60_000;
  }

  if (fetched.length > 0) {
    if (cache.candles.length > 0) {
      // Thay thế nến cuối đã cache (có thể là nến chưa hoàn chỉnh) bằng dữ liệu mới
      const lastCachedTime = cache.candles[cache.candles.length - 1].openTime;
      const overlapIdx = fetched.findIndex(c => c.openTime > lastCachedTime);
      if (overlapIdx > 0) {
        cache.candles[cache.candles.length - 1] = fetched[0]; // cập nhật nến cuối
        cache.candles.push(...fetched.slice(overlapIdx));
      } else if (overlapIdx === 0) {
        cache.candles.push(...fetched);
      } else {
        // Toàn bộ fetched là cũ — chỉ cập nhật nến cuối
        cache.candles[cache.candles.length - 1] = fetched[fetched.length - 1];
      }
    } else {
      cache.candles.push(...fetched);
    }
    // cursor = openTime của nến cuối (không +60s → lần sau overlap để refresh nến đang hình thành)
    cache.cursor = cache.candles[cache.candles.length - 1].openTime;
  }

  return cache.candles;
}

// ─── H4 Yearly Hybrid Functions ──────────────────────────────────────────────

/**
 * Lấy nến H4 đầu tiên của năm hiện tại (01/01/YYYY 00:00 UTC) làm mốc gốc.
 * Ưu tiên tái sử dụng cache nội bộ 3 tầng (0 REST weight):
 *   1. RAM _h4RefCache / đĩa step_sizes.json (đúng yearStart)
 *   2. data/h4_history_cache.json hoặc ghép 4 cây H1 (data/h1_history_cache.json + bot_new/data/h1_ref_cache.json)
 *   3. Gọi Binance Futures REST (chỉ sau khi nến H4 đầu năm đã đóng hẳn lúc 04:00:15 UTC = 11:00:15 VN)
 */
async function fetchH4Reference(symbol, opts = {}) {
  const nowDate = opts.now instanceof Date ? opts.now : new Date();
  const targetYearStart = typeof opts.yearStartMs === 'number' ? opts.yearStartMs : getYearStartMs(nowDate);
  const yearStr = String(new Date(targetYearStart).getUTCFullYear());
  const skipDiskWrite = Boolean(opts.skipDiskWrite);
  const fetchKlinesFn = typeof opts.fetchKlines === 'function' ? opts.fetchKlines : fetchBinanceKlines;

  // Bảo vệ tuyệt đối: không nạp hoặc khóa cứng nến H4 đầu năm khi nến chưa đóng cửa (07:00–11:00:15 VN ngày 01/01)
  if (!opts.allowUnclosed && !isH4YearCandleClosed(nowDate)) {
    return null;
  }

  const cached = _h4RefCache[symbol];
  if (cached && cached.yearStart === targetYearStart) {
    return cached.failed ? null : cached;
  }

  if (!opts.skipDiskRead && fs.existsSync(FILE_PATH)) {
    try {
      const content = fs.readFileSync(FILE_PATH, 'utf8');
      const data = JSON.parse(content);
      const fc = (data.h4Cache ?? {})[symbol];
      if (fc?.yearStart === targetYearStart) {
        _h4RefCache[symbol] = fc;
        return fc.failed ? null : fc;
      }
    } catch (err) {
      log.warn(`[369] Lỗi đọc h4Cache từ file: ${err.message}`);
    }
  }

  const persistSingle = (entry) => {
    if (skipDiskWrite) return;
    try {
      let data = {};
      if (fs.existsSync(FILE_PATH)) data = JSON.parse(fs.readFileSync(FILE_PATH, 'utf8'));
      if (!data.h4Cache) data.h4Cache = {};
      data.h4Cache[symbol] = entry;
      fs.writeFileSync(FILE_PATH, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) { log.warn(`[369] Lỗi ghi h4Cache: ${e.message}`); }
  };

  // Tầng 1 & 2: Tái sử dụng từ h4_history_cache / 4 cây H1 + bot_new/data/h1_ref_cache.json (0 API weight)
  const localCandle = tryBuildYearlyH4FromLocalCaches(symbol, targetYearStart, opts);
  if (localCandle) {
    const entry = _buildH4RefEntryFromCandle(localCandle, targetYearStart);
    _h4RefCache[symbol] = entry;
    persistSingle(entry);
    if (!skipDiskWrite && localCandle._source !== 'h4_history_cache') {
      _injectCandleIntoH4HistCache(symbol, localCandle, targetYearStart);
    }
    return entry;
  }

  // Tầng 3: Gọi Binance Futures REST (limit=1 -> chỉ 1 weight)
  let candles;
  try {
    candles = await fetchKlinesFn(symbol, '4h', targetYearStart, 1);
  } catch (err) {
    const status = err?.response?.status;
    if (status === 400) {
      const entry = { yearStart: targetYearStart, failed: true, reason: `Status ${status}` };
      _h4RefCache[symbol] = entry;
      persistSingle(entry);
    } else if (status === 418) {
      throw new Error('IP_BANNED_418');
    }
    // Lỗi mạng / 429 tạm thời: KHÔNG đánh dấu failed vĩnh viễn để lần sau tự nạp bù
    return null;
  }

  if (!candles?.length || candles[0].openTime !== targetYearStart) {
    const isTrulyListedLater = Array.isArray(candles) && candles.length > 0 && candles[0].openTime > targetYearStart;
    if (isTrulyListedLater) {
      const entry = {
        yearStart: targetYearStart,
        failed: true,
        reason: `Nến đầu tiên (${new Date(candles[0].openTime).toISOString()}) không trùng ngày 01/01/${yearStr}`
      };
      _h4RefCache[symbol] = entry;
      persistSingle(entry);
      log.system(`[369] Đã đánh dấu không có nến H4 đầu năm ${yearStr} cho ${symbol} (niêm yết sau 01/01/${yearStr}).`);
    }
    return null;
  }

  const first = candles[0];
  const entry = _buildH4RefEntryFromCandle(first, targetYearStart);
  _h4RefCache[symbol] = entry;
  persistSingle(entry);
  if (!skipDiskWrite) _injectCandleIntoH4HistCache(symbol, first, targetYearStart);

  return entry;
}

// ─── LƯU TRỮ VÀ TÁI SỬ DỤNG CACHE NẾN TRÊN ĐĨA MÁY CHỦ (SERVER DISK PERSISTENCE) ──────
const HIST_CACHE_FILE_H1 = path.join(process.cwd(), 'data', 'h1_history_cache.json');
const HIST_CACHE_FILE_H4 = path.join(process.cwd(), 'data', 'h4_history_cache.json');
const HIST_CACHE_FILE_D1 = path.join(process.cwd(), 'data', 'd1_history_cache.json');

// Dung lượng nến lịch sử tối đa lưu trữ bền vững trên đĩa (Persistent Deep Cache)
const CACHE_MAX_H1 = 300; // 300 nến H1 ≈ 12.5 ngày
const CACHE_MAX_H4 = 300; // 300 nến H4 ≈ 50 ngày (> 1.5 tháng)
const CACHE_MAX_D1 = 180; // 180 nến D1 ≈ 6 tháng

function loadDiskCache(filePath, maxKeep, targetMap) {
  try {
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const items = data.items || data;
      if (items && typeof items === 'object') {
        for (const [sym, item] of Object.entries(items)) {
          if (item && Array.isArray(item.candles) && item.candles.length > 0) {
            const pruned = item.candles.length > maxKeep ? item.candles.slice(-maxKeep) : item.candles;
            targetMap[sym] = {
              yearStart: getYearStartMs(),
              candles: pruned,
              cursor: pruned[pruned.length - 1].openTime,
            };
          }
        }
      }
    }
  } catch (err) {
    log.warn(`[369] Lỗi nạp cache từ file ${path.basename(filePath)}: ${err.message}`);
  }
}

const _saveTimeouts = {};
function scheduleSaveDiskCache(type, filePath, maxKeep, sourceMap) {
  if (_saveTimeouts[type]) return;
  _saveTimeouts[type] = setTimeout(() => {
    _saveTimeouts[type] = null;
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const prunedItems = {};
      const curYearStart = getYearStartMs();
      for (const [sym, item] of Object.entries(sourceMap)) {
        if (item && Array.isArray(item.candles) && item.candles.length > 0) {
          prunedItems[sym] = {
            yearStart: curYearStart,
            candles: item.candles.slice(-maxKeep),
            cursor: item.candles[item.candles.length - 1].openTime,
          };
        }
      }
      fs.writeFileSync(filePath, JSON.stringify({ yearStart: curYearStart, items: prunedItems }), 'utf8');
    } catch (err) {
      log.warn(`[369] Lỗi ghi ${path.basename(filePath)} ra đĩa: ${err.message}`);
    }
  }, 1000);
}

function saveH1HistDiskCache() {
  scheduleSaveDiskCache('H1', HIST_CACHE_FILE_H1, CACHE_MAX_H1, _h1HistCache);
}

function loadAllKlinesDiskCache() {
  loadDiskCache(HIST_CACHE_FILE_H1, CACHE_MAX_H1, _h1HistCache);
  loadDiskCache(HIST_CACHE_FILE_H4, CACHE_MAX_H4, _h4HistCache);
  loadDiskCache(HIST_CACHE_FILE_D1, CACHE_MAX_D1, _d1HistCache);
  const h1Count = Object.keys(_h1HistCache).length;
  const h4Count = Object.keys(_h4HistCache).length;
  const d1Count = Object.keys(_d1HistCache).length;
  if (h1Count > 0 || h4Count > 0 || d1Count > 0) {
    log.system(`[369] ✓ Đã nạp cache nến từ đĩa máy chủ: ${h1Count} coin H1, ${h4Count} coin H4, ${d1Count} coin D1.`);
  }
}

// Tự động nạp toàn bộ cache nến từ đĩa ngay khi module khởi động
loadAllKlinesDiskCache();

/**
 * Lấy nến H1 đã đóng (incremental).
 * - Nếu đã có trên đĩa và đủ nến mới: 0 requests (0ms, 0 weight).
 * - Nếu bị thiếu vài nến (do bot tắt): CHỈ GỌI ĐÚNG SỐ NẾN BỊ THIẾU.
 * - Nếu coin hoàn toàn mới hoặc cache cũ thiếu nến: gọi 1 lần tối đa 300 nến và lưu ngay vào đĩa.
 */
async function fetchH1Historical(symbol) {
  const H1_MS = 60 * 60 * 1000;
  const currentH1Start = floorToH1(Date.now());

  let cache = _h1HistCache[symbol];

  // 1. Trường hợp hoàn toàn chưa có cache trên đĩa (Coin mới gặp lần đầu tiên):
  if (!cache || !Array.isArray(cache.candles) || cache.candles.length === 0) {
    const raw = await fetchBinanceKlines(symbol, '1h', null, CACHE_MAX_H1 + 5);
    const closed = (raw || []).filter(c => c.openTime < currentH1Start).slice(-CACHE_MAX_H1);
    cache = {
      yearStart: getYearStartMs(),
      candles: closed,
      cursor: closed.length > 0 ? closed[closed.length - 1].openTime + H1_MS : currentH1Start,
    };
    _h1HistCache[symbol] = cache;
    if (closed.length > 0) {
      scheduleSaveDiskCache('H1', HIST_CACHE_FILE_H1, CACHE_MAX_H1, _h1HistCache);
    }
    return cache.candles;
  }

  // 2. Trường hợp đã có cache: kiểm tra nến cuối cùng
  const lastClosedTime = cache.candles.length > 0 ? cache.candles[cache.candles.length - 1].openTime : 0;

  // Tự động nâng cấp số lượng nến nếu cache cũ có ít hơn CACHE_MAX_H1 (vd: từ 100 nâng lên 300 nến)
  if (cache.candles.length < CACHE_MAX_H1) {
    try {
      const raw = await fetchBinanceKlines(symbol, '1h', null, CACHE_MAX_H1 + 5);
      const closed = (raw || []).filter(c => c.openTime < currentH1Start).slice(-CACHE_MAX_H1);
      if (closed.length > cache.candles.length) {
        cache.candles = closed;
        cache.cursor = closed[closed.length - 1].openTime + H1_MS;
        scheduleSaveDiskCache('H1', HIST_CACHE_FILE_H1, CACHE_MAX_H1, _h1HistCache);
      }
    } catch (_) {}
    return cache.candles;
  }

  if (lastClosedTime + H1_MS >= currentH1Start) {
    // Đã có nến của giờ vừa đóng -> Hoàn toàn không cần gọi sàn (0 API calls, 0 weight)
    return cache.candles;
  }

  // 3. Thiếu một vài nến do bot bị tắt: CHỈ LẤY ĐÚNG CÁC NẾN BỊ THIẾU
  const missingFrom = lastClosedTime + H1_MS;
  const missingCount = Math.max(1, Math.ceil((currentH1Start - missingFrom) / H1_MS));

  if (missingCount >= CACHE_MAX_H1) {
    // Nếu tắt quá lâu, tải 1 lần nến mới nhất
    const raw = await fetchBinanceKlines(symbol, '1h', null, CACHE_MAX_H1 + 5);
    const closed = (raw || []).filter(c => c.openTime < currentH1Start).slice(-CACHE_MAX_H1);
    if (closed.length > 0) {
      cache.candles = closed;
      cache.cursor = closed[closed.length - 1].openTime + H1_MS;
      scheduleSaveDiskCache('H1', HIST_CACHE_FILE_H1, CACHE_MAX_H1, _h1HistCache);
    }
    return cache.candles;
  }

  // Chỉ lấy đúng số nến thiếu (1 call duy nhất)
  try {
    const batch = await fetchBinanceKlines(symbol, '1h', missingFrom, Math.min(missingCount + 5, CACHE_MAX_H1));
    const closedNew = (batch || []).filter(c => c.openTime < currentH1Start && c.openTime > lastClosedTime);
    if (closedNew.length > 0) {
      cache.candles.push(...closedNew);
      if (cache.candles.length > CACHE_MAX_H1) {
        cache.candles = cache.candles.slice(-CACHE_MAX_H1);
      }
      cache.cursor = cache.candles[cache.candles.length - 1].openTime + H1_MS;
      scheduleSaveDiskCache('H1', HIST_CACHE_FILE_H1, CACHE_MAX_H1, _h1HistCache);
    }
  } catch (err) {
    log.warn(`[369] Lỗi lấy nến H1 thiếu cho ${symbol}: ${err.message}`);
  }

  return cache.candles;
}

function floorToH4(tsMs) {
  const H4_MS = 4 * 60 * 60 * 1000;
  return Math.floor(tsMs / H4_MS) * H4_MS;
}

function floorToD1(tsMs) {
  const D1_MS = 24 * 60 * 60 * 1000;
  return Math.floor(tsMs / D1_MS) * D1_MS;
}

/**
 * Lấy nến H4 đã đóng (incremental).
 * - Nếu đã có trên đĩa và đủ nến mới: 0 requests (0ms, 0 weight).
 * - Nếu bị thiếu vài nến: CHỈ GỌI ĐÚNG SỐ NẾN H4 BỊ THIẾU.
 * - Nếu coin hoàn toàn mới: gọi 1 lần tối đa 300 nến và lưu ngay vào đĩa máy chủ.
 */
async function fetchH4Historical(symbol) {
  const H4_MS = 4 * 60 * 60 * 1000;
  const currentH4Start = floorToH4(Date.now());

  let cache = _h4HistCache[symbol];

  // 1. Chưa có cache trên đĩa:
  if (!cache || !Array.isArray(cache.candles) || cache.candles.length === 0) {
    const raw = await fetchBinanceKlines(symbol, '4h', null, CACHE_MAX_H4 + 5);
    const closed = (raw || []).filter(c => c.openTime < currentH4Start).slice(-CACHE_MAX_H4);
    cache = {
      yearStart: getYearStartMs(),
      candles: closed,
      cursor: closed.length > 0 ? closed[closed.length - 1].openTime + H4_MS : currentH4Start,
    };
    _h4HistCache[symbol] = cache;
    if (closed.length > 0) {
      scheduleSaveDiskCache('H4', HIST_CACHE_FILE_H4, CACHE_MAX_H4, _h4HistCache);
    }
    return cache.candles;
  }

  // 2. Đã có cache: kiểm tra nến cuối
  const lastClosedTime = cache.candles.length > 0 ? cache.candles[cache.candles.length - 1].openTime : 0;

  // Tự động nâng cấp số lượng nến nếu cache cũ có ít hơn CACHE_MAX_H4 (vd: từ 75 nâng lên 300 nến)
  if (cache.candles.length < CACHE_MAX_H4) {
    try {
      const raw = await fetchBinanceKlines(symbol, '4h', null, CACHE_MAX_H4 + 5);
      const closed = (raw || []).filter(c => c.openTime < currentH4Start).slice(-CACHE_MAX_H4);
      if (closed.length > cache.candles.length) {
        cache.candles = closed;
        cache.cursor = closed[closed.length - 1].openTime + H4_MS;
        scheduleSaveDiskCache('H4', HIST_CACHE_FILE_H4, CACHE_MAX_H4, _h4HistCache);
      }
    } catch (_) {}
    return cache.candles;
  }

  if (lastClosedTime + H4_MS >= currentH4Start) {
    // Đã có nến mới nhất -> 0 calls
    return cache.candles;
  }

  // 3. Thiếu nến H4 do bot bị tắt: CHỈ LẤY ĐÚNG SỐ NẾN THIẾU
  const missingFrom = lastClosedTime + H4_MS;
  const missingCount = Math.max(1, Math.ceil((currentH4Start - missingFrom) / H4_MS));

  if (missingCount >= CACHE_MAX_H4) {
    const raw = await fetchBinanceKlines(symbol, '4h', null, CACHE_MAX_H4 + 5);
    const closed = (raw || []).filter(c => c.openTime < currentH4Start).slice(-CACHE_MAX_H4);
    if (closed.length > 0) {
      cache.candles = closed;
      cache.cursor = closed[closed.length - 1].openTime + H4_MS;
      scheduleSaveDiskCache('H4', HIST_CACHE_FILE_H4, CACHE_MAX_H4, _h4HistCache);
    }
    return cache.candles;
  }

  try {
    const batch = await fetchBinanceKlines(symbol, '4h', missingFrom, Math.min(missingCount + 5, CACHE_MAX_H4));
    const closedNew = (batch || []).filter(c => c.openTime < currentH4Start && c.openTime > lastClosedTime);
    if (closedNew.length > 0) {
      cache.candles.push(...closedNew);
      if (cache.candles.length > CACHE_MAX_H4) {
        cache.candles = cache.candles.slice(-CACHE_MAX_H4);
      }
      cache.cursor = cache.candles[cache.candles.length - 1].openTime + H4_MS;
      scheduleSaveDiskCache('H4', HIST_CACHE_FILE_H4, CACHE_MAX_H4, _h4HistCache);
    }
  } catch (err) {
    log.warn(`[369] Lỗi lấy nến H4 thiếu cho ${symbol}: ${err.message}`);
  }

  return cache.candles;
}

/**
 * Lấy nến D1 đã đóng (incremental).
 * - Nếu đã có trên đĩa và đủ nến mới: 0 requests (0ms, 0 weight).
 * - Nếu bị thiếu vài nến: CHỈ GỌI ĐÚNG SỐ NẾN D1 BỊ THIẾU.
 * - Nếu coin hoàn toàn mới: gọi 1 lần tối đa 180 nến và lưu ngay vào đĩa máy chủ.
 */
async function fetchD1Historical(symbol) {
  const D1_MS = 24 * 60 * 60 * 1000;
  const currentD1Start = floorToD1(Date.now());

  let cache = _d1HistCache[symbol];

  // 1. Chưa có cache trên đĩa:
  if (!cache || !Array.isArray(cache.candles) || cache.candles.length === 0) {
    const raw = await fetchBinanceKlines(symbol, '1d', null, CACHE_MAX_D1 + 10);
    const closed = (raw || []).filter(c => c.openTime < currentD1Start).slice(-CACHE_MAX_D1);
    cache = {
      yearStart: getYearStartMs(),
      candles: closed,
      cursor: closed.length > 0 ? closed[closed.length - 1].openTime + D1_MS : currentD1Start,
    };
    _d1HistCache[symbol] = cache;
    if (closed.length > 0) {
      scheduleSaveDiskCache('D1', HIST_CACHE_FILE_D1, CACHE_MAX_D1, _d1HistCache);
    }
    return cache.candles;
  }

  // 2. Đã có cache: kiểm tra nến cuối
  const lastClosedTime = cache.candles.length > 0 ? cache.candles[cache.candles.length - 1].openTime : 0;

  // Tự động nâng cấp số lượng nến nếu cache cũ có ít hơn CACHE_MAX_D1 (vd: từ 45 nâng lên 180 nến)
  if (cache.candles.length < CACHE_MAX_D1) {
    try {
      const raw = await fetchBinanceKlines(symbol, '1d', null, CACHE_MAX_D1 + 10);
      const closed = (raw || []).filter(c => c.openTime < currentD1Start).slice(-CACHE_MAX_D1);
      if (closed.length > cache.candles.length) {
        cache.candles = closed;
        cache.cursor = closed[closed.length - 1].openTime + D1_MS;
        scheduleSaveDiskCache('D1', HIST_CACHE_FILE_D1, CACHE_MAX_D1, _d1HistCache);
      }
    } catch (_) {}
    return cache.candles;
  }

  if (lastClosedTime + D1_MS >= currentD1Start) {
    // Đã có nến mới nhất -> 0 calls
    return cache.candles;
  }

  // 3. Thiếu nến D1 do bot bị tắt: CHỈ LẤY ĐÚNG SỐ NẾN THIẾU
  const missingFrom = lastClosedTime + D1_MS;
  const missingCount = Math.max(1, Math.ceil((currentD1Start - missingFrom) / D1_MS));

  if (missingCount >= CACHE_MAX_D1) {
    const raw = await fetchBinanceKlines(symbol, '1d', null, CACHE_MAX_D1 + 10);
    const closed = (raw || []).filter(c => c.openTime < currentD1Start).slice(-CACHE_MAX_D1);
    if (closed.length > 0) {
      cache.candles = closed;
      cache.cursor = closed[closed.length - 1].openTime + D1_MS;
      scheduleSaveDiskCache('D1', HIST_CACHE_FILE_D1, CACHE_MAX_D1, _d1HistCache);
    }
    return cache.candles;
  }

  try {
    const batch = await fetchBinanceKlines(symbol, '1d', missingFrom, Math.min(missingCount + 5, CACHE_MAX_D1));
    const closedNew = (batch || []).filter(c => c.openTime < currentD1Start && c.openTime > lastClosedTime);
    if (closedNew.length > 0) {
      cache.candles.push(...closedNew);
      if (cache.candles.length > CACHE_MAX_D1) {
        cache.candles = cache.candles.slice(-CACHE_MAX_D1);
      }
      cache.cursor = cache.candles[cache.candles.length - 1].openTime + D1_MS;
      scheduleSaveDiskCache('D1', HIST_CACHE_FILE_D1, CACHE_MAX_D1, _d1HistCache);
    }
  } catch (err) {
    log.warn(`[369] Lỗi lấy nến D1 thiếu cho ${symbol}: ${err.message}`);
  }

  return cache.candles;
}

/**
 * Lấy nến M1 từ đầu H1 hiện tại đến bây giờ (incremental, reset khi H1 mới mở).
 * Tối đa 60 nến M1 / giờ — 1 API call duy nhất mỗi H1.
 */
async function fetchM1Current(symbol) {
  const currentH1Start = floorToH1(Date.now());
  let cache = _m1CurrCache[symbol];

  if (!cache || cache.h1Start !== currentH1Start) {
    cache = { h1Start: currentH1Start, candles: [], cursor: currentH1Start, lastFetchTime: 0 };
    _m1CurrCache[symbol] = cache;
  }

  // 🛡️ REST API SHIELD: Nếu vừa fetch trong vòng 10s gần đây, trả về cache ngay lập tức.
  if (cache.candles.length > 0 && (Date.now() - (cache.lastFetchTime || 0) < 10000)) {
    return cache.candles;
  }

  cache.lastFetchTime = Date.now();

  const fetched = [];
  let cursor = cache.cursor;
  while (true) {
    const batch = await fetchBinanceKlines(symbol, '1m', cursor, 60);
    if (!batch.length) break;
    fetched.push(...batch);
    if (batch.length < 60) break;
    cursor = batch[batch.length - 1].openTime + 60_000;
  }

  if (fetched.length > 0) {
    if (cache.candles.length > 0) {
      const lastTime = cache.candles[cache.candles.length - 1].openTime;
      const overlapIdx = fetched.findIndex(c => c.openTime > lastTime);
      if (overlapIdx > 0) {
        cache.candles[cache.candles.length - 1] = fetched[0];
        cache.candles.push(...fetched.slice(overlapIdx));
      } else if (overlapIdx === 0) {
        cache.candles.push(...fetched);
      } else {
        cache.candles[cache.candles.length - 1] = fetched[fetched.length - 1];
      }
    } else {
      cache.candles.push(...fetched);
    }
    cache.cursor = cache.candles[cache.candles.length - 1].openTime;
  }

  return cache.candles;
}

/**
 * Kết hợp H1 lịch sử (đầu năm → H1 đang mở) + M1 hiện tại (H1 đang mở → bây giờ).
 */
async function fetchHybridCandles(symbol) {
  const h1Candles = await fetchH1Historical(symbol);
  const m1Candles = await fetchM1Current(symbol);
  return [...h1Candles, ...m1Candles];
}

function monthStartMs() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
}

function monthLabel() {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

// Làm tròn timestamp xuống boundary H1 gần nhất
function floorToH1(tsMs) {
  const H1_MS = 60 * 60 * 1000;
  return Math.floor(tsMs / H1_MS) * H1_MS;
}

function yearLabel() {
  return String(new Date().getUTCFullYear());
}

// ─── Đếm số lần bouncing hợp lệ giữa 2 mốc ─────────────────────────────────

/**
 * Quét toàn bộ nến theo thứ tự thời gian, đếm số lần giá bouncing hợp lệ
 * giữa longEntry (Close level dưới) và shortEntry (Open level trên).
 *
 * Quy tắc đếm:
 *   - Chỉ tính khi giá đến mốc từ phía ĐỐI DIỆN (tức là đã "đi" qua khoảng giữa)
 *   - Nếu giá chạm lại mốc cùng bên mà không ghé mốc kia → KHÔNG tính thêm lần
 *
 * Trả về:
 *   lowerCount  — số lần giá đi từ Open level trên → Close level dưới (= số LONG đã xảy ra)
 *   upperCount  — số lần giá đi từ Close level dưới → Open level trên (= số SHORT đã xảy ra)
 *   lastSide    — 'lower' | 'upper' | null (bên nào được chạm gần nhất)
 */
function analyzeRoundtrips(candles, lowerLevel, upperLevel) {
  const lolTol = lowerLevel * TOUCH_TOLERANCE;
  const upTol = upperLevel * TOUCH_TOLERANCE;

  let lastSide = null;  // bên nào được chạm gần nhất (valid)
  let prevLastSide = null;
  let lowerCount = 0;     // số lần valid từ upper → lower
  let upperCount = 0;     // số lần valid từ lower → upper

  for (const c of candles) {
    const hitLower = c.low <= lowerLevel + lolTol;
    const hitUpper = c.high >= upperLevel - upTol;

    // Nếu nến chạm CẢ HAI mốc (cây nến rất rộng):
    // Dùng hướng của nến (close vs open) để xác định bên nào là điểm cuối
    if (hitLower && hitUpper) {
      const endedLow = c.close < c.open;
      if (endedLow && lastSide !== 'lower') {
        if (lastSide === 'upper') lowerCount++;
        prevLastSide = lastSide;
        lastSide = 'lower';
      } else if (!endedLow && lastSide !== 'upper') {
        if (lastSide === 'lower') upperCount++;
        prevLastSide = lastSide;
        lastSide = 'upper';
      }
      continue;
    }

    if (hitLower && lastSide !== 'lower') {
      if (lastSide === 'upper') lowerCount++;
      prevLastSide = lastSide;
      lastSide = 'lower';
    }

    if (hitUpper && lastSide !== 'upper') {
      if (lastSide === 'lower') upperCount++;
      prevLastSide = lastSide;
      lastSide = 'upper';
    }
  }

  return { lowerCount, upperCount, lastSide, prevLastSide };
}

// ─── Tạo signal 369 cho 1 coin ────────────────────────────────────────────────

/**
 * @param {string} symbol    - Ký hiệu coin không có USDT (ví dụ 'BTC', 'UNI')
 * @param {number|null} currentPrice - Giá hiện tại (null = dùng nến gần nhất)
 */
async function get369Signal(symbol, currentPrice = null) {
  const month = yearLabel(); // Dùng nhãn năm 2026 thay vì tháng

  // (Đã gỡ bỏ GridBlacklist và x*2 > y: Toàn bộ tín hiệu được trao cho AI Reviewer thẩm định)
  try {
    // Lấy nến H4 đầu năm hiện tại làm mốc gốc (chặn tuyệt đối nếu nến H4 đầu năm chưa đóng lúc 07:00–11:00:15 VN 01/01)
    if (!isH4YearCandleClosed()) {
      return { signal: 'NONE', symbol, month, reason: `Đang chờ nến H4 đầu năm ${month} đóng cửa (11:00:15 VN)` };
    }
    const h1 = await fetchH4Reference(symbol);
    if (!h1) {
      return { signal: 'NONE', symbol, month, reason: `Không lấy được nến H4 đầu năm ${month}` };
    }

    const { openPrice, closePrice, step, decimals, upperPrice, lowerPrice } = h1;

    // Fast pre-check: Nếu có currentPrice, kiểm tra xem có đang sát mốc hay không
    // trước khi gọi fetchHybridCandles (tốn API)
    if (currentPrice !== null) {
      const distTicks = Math.ceil(Math.max(
        Math.abs(upperPrice - currentPrice),
        Math.abs(lowerPrice - currentPrice),
      ) / step);
      const levelsRange = Math.max(LEVELS_RANGE, distTicks + 5);
      const grid = buildLevelGrid(upperPrice, lowerPrice, step, decimals, levelsRange);

      const nearTolPre = currentPrice * NEAR_LEVEL_PCT;
      const longEntry = grid.filter(l => l.type === 'tren' && l.value <= currentPrice + nearTolPre).pop();
      const shortEntry = grid.find(l => l.type === 'duoi' && l.value > (longEntry ? longEntry.value : currentPrice));

      if (longEntry && shortEntry) {
        const y = ((shortEntry.value - longEntry.value) / longEntry.value) * 100; // % Khung kẹp giá trực tiếp
        const x = (Math.abs(openPrice - closePrice) / longEntry.value) * 100;    // % Chênh lệch Open & Close cùng Tier
        const minGridPct = getMinGridPct(symbol);

        if (y < minGridPct || y > GRID_MAX_PCT) {
          // Giữ lại lastSideOverride đã đặt từ overrideLevelLastSide (chống mất khóa Bounce/Pre-Fill Cancel)
    const prevOverride = _levelCache[symbol]?.lastSideOverride;
    _levelCache[symbol] = {
      longEntry: longEntry.value,
      shortEntry: shortEntry.value,
      step: step,
      ...(prevOverride ? { lastSideOverride: prevOverride } : {}),
    };
          return {
            signal: 'NONE', symbol, month, openPrice, closePrice, step: step,
            reason: `Khoảng cách giữa 2 mốc kẹp y=${y.toFixed(2)}% không đạt yêu cầu ${minGridPct}-${GRID_MAX_PCT}%`
          };
        }

        const gridWidthStepPre = shortEntry.value - longEntry.value;
        const nearLong = (currentPrice <= longEntry.value + nearTolPre) && (currentPrice >= longEntry.value - gridWidthStepPre * 0.50);
        const nearShort = (currentPrice >= shortEntry.value - nearTolPre) && (currentPrice <= shortEntry.value + gridWidthStepPre * 0.50);

        if (!nearLong && !nearShort) {
          // Giữ lại lastSideOverride đã đặt từ overrideLevelLastSide (chống mất khóa Bounce/Pre-Fill Cancel)
    const prevOverride = _levelCache[symbol]?.lastSideOverride;
    _levelCache[symbol] = {
      longEntry: longEntry.value,
      shortEntry: shortEntry.value,
      step: step,
      ...(prevOverride ? { lastSideOverride: prevOverride } : {}),
    };
          return {
            signal: 'NONE', symbol, month, openPrice, closePrice, step: step,
            reason: `Giá ${currentPrice} đang ở xa các mốc (không chạm)`
          };
        }
      }
    }

    // Hybrid: H1 lịch sử (đầu năm → H1 hiện tại) + M1 (H1 đang mở → bây giờ)
    const hybridCandles = await fetchHybridCandles(symbol);

    if (!hybridCandles.length) {
      return { signal: 'NONE', symbol, month, reason: 'Không lấy được nến phân tích (H4+M1)' };
    }

    const price = currentPrice ?? hybridCandles[hybridCandles.length - 1].close;

    const distTicks = Math.ceil(Math.max(
      Math.abs(upperPrice - price),
      Math.abs(lowerPrice - price),
    ) / step);
    const levelsRange = Math.max(LEVELS_RANGE, distTicks + 5);

    const grid = buildLevelGrid(upperPrice, lowerPrice, step, decimals, levelsRange);

    const nearTol = price * NEAR_LEVEL_PCT;
    const longEntry = grid.filter(l => l.type === 'tren' && l.value <= price + nearTol).pop();
    const shortEntry = grid.find(l => l.type === 'duoi' && l.value > (longEntry ? longEntry.value : price));

    if (!longEntry || !shortEntry) {
      return {
        signal: 'NONE', symbol, month, openPrice, closePrice, step: step,
        reason: `Giá ${price} nằm ngoài vùng lưới mốc`
      };
    }

    // Giữ lại lastSideOverride đã đặt từ overrideLevelLastSide (chống mất khóa Bounce/Pre-Fill Cancel)
    const prevOverride = _levelCache[symbol]?.lastSideOverride;
    _levelCache[symbol] = {
      longEntry: longEntry.value,
      shortEntry: shortEntry.value,
      step: step,
      ...(prevOverride ? { lastSideOverride: prevOverride } : {}),
    };

    const pairLow = longEntry.value;
    const pairHigh = shortEntry.value;
    const y = ((pairHigh - pairLow) / pairLow) * 100;
    const x = (Math.abs(openPrice - closePrice) / pairLow) * 100;

    const minGridPct = getMinGridPct(symbol);
    if (y < minGridPct || y > GRID_MAX_PCT) {
      return {
        signal: 'NONE', symbol, month, openPrice, closePrice, step: step,
        reason: `Khoảng cách giữa 2 mốc kẹp y=${y.toFixed(2)}% không đạt yêu cầu ${minGridPct}-${GRID_MAX_PCT}%`
      };
    }

    // (Đã gỡ bỏ bộ lọc cứng x*2 > y để chuyển giao toàn quyền thẩm định độ rộng lưới và nén giá cho AI Reviewer)
    const curYearStart = getYearStartMs();
    const done = hybridCandles.slice(0, -1).filter(c => !c?.openTime || c.openTime >= curYearStart); // chỉ đếm chạm trong năm mới (bỏ nến tháng 12 năm cũ & nến M1 đang chạy)

    const { lowerCount, upperCount, lastSide, prevLastSide } =
      analyzeRoundtrips(done, pairLow, pairHigh);

    let effectiveLastSide = lastSide;
    if (_levelCache[symbol]?.lastSideOverride) {
      const override = _levelCache[symbol].lastSideOverride;
      if ((override === 'lower' && lastSide === 'upper') || (override === 'upper' && lastSide === 'lower')) {
        delete _levelCache[symbol].lastSideOverride;
      } else {
        effectiveLastSide = override;
      }
    }

    const touchCountLong = lowerCount;
    const touchCountShort = upperCount;

    const gridWidthStep = shortEntry.value - longEntry.value;
    const nearLong = (price <= longEntry.value + nearTol) && (price >= longEntry.value - gridWidthStep * 0.50);
    const nearShort = (price >= shortEntry.value - nearTol) && (price <= shortEntry.value + gridWidthStep * 0.50);

    let signal = 'NONE';
    let strength = 'none';
    let targetLevel = null;
    let condLevel = null;
    let touchCount = 0;
    let reason = '';

    const isLongValid = effectiveLastSide === 'upper';
    const isShortValid = effectiveLastSide === 'lower';

    if (nearLong && isLongValid) {
      signal = 'LONG';
      strength = touchCountLong === 0 ? 'strong' : touchCountLong === 1 ? 'medium' : 'weak';
      touchCount = touchCountLong;
      targetLevel = longEntry.value;
      condLevel = shortEntry.value;
      reason = `[369] LONG lần ${touchCountLong + 1} tại ${longEntry.value} ← từ ${shortEntry.value} (${strength})`;
    }

    if (nearShort && isShortValid && signal === 'NONE') {
      signal = 'SHORT';
      strength = touchCountShort === 0 ? 'strong' : touchCountShort === 1 ? 'medium' : 'weak';
      touchCount = touchCountShort;
      targetLevel = shortEntry.value;
      condLevel = longEntry.value;
      reason = `[369] SHORT lần ${touchCountShort + 1} tại ${shortEntry.value} ← từ ${longEntry.value} (${strength})`;
    }

    if (signal === 'NONE') {
      reason = `[369] Không có tín hiệu — giá ${price} giữa ${pairLow}↔${pairHigh}`;
    }

    const allBelow = grid.filter(l => l.value < price);
    const allAbove = grid.filter(l => l.value > price);

    return {
      symbol,
      signal,
      strength,
      touchCount,
      targetLevel,
      condLevel,
      nearestAbove: allAbove.length ? allAbove[0].value : null,
      nearestBelow: allBelow.length ? allBelow[allBelow.length - 1].value : null,
      currentPrice: price,
      openPrice,
      closePrice,
      step: step,
      month,
      reason,
      debugInfo: {
        lowerCount,
        upperCount,
        lastSide,
        pairLow,
        pairHigh,
        totalCandles: done.length,
      },
      nearLevels: grid
        .filter(l => Math.abs(l.value - price) < step * 5.5)
        .map(l => ({ value: l.value, type: l.type, tier: l.tier })),
      recentM1Candles: hybridCandles.slice(-150),
    };

  } catch (err) {
    const status = err?.response?.status;
    if (status === 400) {
      // 400: symbol không hợp lệ → đánh dấu vào h1Cache để không gọi lại
      const entry = { yearStart: getYearStartMs(), failed: true, reason: `Status ${status}` };
      _h1Cache[symbol] = entry;
      try {
        let data = {};
        if (fs.existsSync(FILE_PATH)) data = JSON.parse(fs.readFileSync(FILE_PATH, 'utf8'));
        if (!data.h1Cache) data.h1Cache = {};
        data.h1Cache[symbol] = entry;
        fs.writeFileSync(FILE_PATH, JSON.stringify(data, null, 2), 'utf8');
        log.warn(`[369] Đánh dấu lỗi ${status} cho ${symbol} vào h1Cache.`);
      } catch (e) {
        log.warn(`[369] Lỗi ghi h1Cache cho ${symbol}: ${e.message}`);
      }
    }
    // 418: IP bị ban tạm thời — KHÔNG ghi file, throw để dừng init
    if (status === 418) throw new Error('IP_BANNED_418');
    const is429 = status === 429;
    log.warn(`[369] ${symbol}: ${is429 ? 'rate limit Binance klines (429) — đã retry 3 lần, bỏ qua lần này' : `lỗi fetch klines — ${err.message}`}`);
    return { signal: 'NONE', symbol, month, reason: `Lỗi: ${err.message}` };
  }
}

// ─── Batch cho nhiều coin ─────────────────────────────────────────────────────

/**
 * Lấy 369 signal cho danh sách symbols song song.
 * @param {string[]} symbols - Mảng symbol không có USDT
 * @param {Object}   taMap   - TA data map để lấy giá hiện tại (optional)
 * @returns {Object} { BTC: signal, ETH: signal, ... }
 */
async function get369SignalsForCoins(symbols, taMap = {}, notifyTelegram = false) {
  const CONCURRENCY = 3;
  const map = {};

  for (let i = 0; i < symbols.length; i += CONCURRENCY) {
    const batch = symbols.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(sym => get369Signal(sym, taMap[sym]?.price ?? null))
    );
    for (let j = 0; j < batch.length; j++) {
      const r = results[j];
      map[batch[j]] = r.status === 'fulfilled'
        ? r.value
        : { signal: 'NONE', symbol: batch[j], reason: r.reason?.message ?? 'unknown' };
    }
  }

  // Gửi Telegram khi có tín hiệu LONG hoặc SHORT mới (nếu được yêu cầu)
  const activeSignals = Object.values(map).filter(s => s.signal === 'LONG' || s.signal === 'SHORT');
  if (activeSignals.length > 0) {
    for (const sig of activeSignals) {
      const res = await score369Method(sig, sig.signal);
      sig.score = res.score;
      sig.scoreReasons = res.reasons;
      sig.signalMetrics = res.signalMetrics || null;
    }
    if (notifyTelegram) {
      notifySignals(activeSignals).catch(() => {}); // fire-and-forget, không chặn luồng chính
    }
  }

  return map;
}

// ─── Tính điểm đóng góp cho Confluence Scorer ────────────────────────────────

function calculateEMA(candles, period) {
  if (candles.length < period) return null;
  const k = 2 / (period + 1);
  let ema = candles[0].close;
  for (let i = 1; i < candles.length; i++) {
    ema = candles[i].close * k + ema * (1 - k);
  }
  return ema;
}

function calculateRSI(candles, period = 14) {
  if (candles.length < period + 1) return null;
  
  const length = candles.length;
  let changes = [];
  for (let i = 1; i < length; i++) {
    changes.push(candles[i].close - candles[i - 1].close);
  }

  if (changes.length < period) return null;

  let firstGains = [];
  let firstLosses = [];
  for (let i = 0; i < period; i++) {
    const chg = changes[i];
    firstGains.push(chg > 0 ? chg : 0);
    firstLosses.push(chg < 0 ? -chg : 0);
  }

  let currentAvgGain = firstGains.reduce((a, b) => a + b, 0) / period;
  let currentAvgLoss = firstLosses.reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < changes.length; i++) {
    const chg = changes[i];
    const gain = chg > 0 ? chg : 0;
    const loss = chg < 0 ? -chg : 0;
    currentAvgGain = (currentAvgGain * (period - 1) + gain) / period;
    currentAvgLoss = (currentAvgLoss * (period - 1) + loss) / period;
  }

  if (currentAvgLoss === 0) return 100;
  const rs = currentAvgGain / currentAvgLoss;
  return 100 - (100 / (1 + rs));
}

function calculateADX(candles, period = 14) {
  if (candles.length < period * 2 + 1) return null;

  const tr = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];

    // 1. True Range (TR)
    const tr1 = c.high - c.low;
    const tr2 = Math.abs(c.high - p.close);
    const tr3 = Math.abs(c.low - p.close);
    tr.push(Math.max(tr1, tr2, tr3));

    // 2. Directional Movement (+DM & -DM)
    const upMove = c.high - p.high;
    const downMove = p.low - c.low;

    if (upMove > downMove && upMove > 0) {
      plusDM.push(upMove);
    } else {
      plusDM.push(0);
    }

    if (downMove > upMove && downMove > 0) {
      minusDM.push(downMove);
    } else {
      minusDM.push(0);
    }
  }

  // Smooth TR, +DM, -DM bằng Wilders (tương tự EMA)
  let smoothTR = tr.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothPlusDM = plusDM.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothMinusDM = minusDM.slice(0, period).reduce((a, b) => a + b, 0);

  const dxList = [];
  
  // Tính +DI, -DI và DX
  for (let i = period; i < tr.length; i++) {
    smoothTR = smoothTR - (smoothTR / period) + tr[i];
    smoothPlusDM = smoothPlusDM - (smoothPlusDM / period) + plusDM[i];
    smoothMinusDM = smoothMinusDM - (smoothMinusDM / period) + minusDM[i];

    if (smoothTR === 0) {
      dxList.push(0);
      continue;
    }

    const plusDI = (smoothPlusDM / smoothTR) * 100;
    const minusDI = (smoothMinusDM / smoothTR) * 100;
    
    const sum = plusDI + minusDI;
    const diff = Math.abs(plusDI - minusDI);
    const dx = sum === 0 ? 0 : (diff / sum) * 100;
    dxList.push(dx);
  }

  if (dxList.length < period) return null;

  // Tính ADX (Smooth của DX)
  let adx = dxList.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < dxList.length; i++) {
    adx = ((adx * (period - 1)) + dxList[i]) / period;
  }

  return adx;
}

function calculateATR(candles, period = 14) {
  if (!candles || candles.length < period + 1) return null;
  const tr = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    const trVal = Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close)
    );
    tr.push(trVal);
  }
  if (tr.length < period) return null;
  let atr = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < tr.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
  }
  return atr;
}

function calculateBollingerBands(candles, period = 20, stdDev = 2) {
  if (!candles || candles.length < period) return null;
  const slice = candles.slice(-period);
  const closes = slice.map(c => c.close);
  const sma = closes.reduce((a, b) => a + b, 0) / period;
  if (sma <= 0) return null;
  const variance = closes.reduce((sum, val) => sum + Math.pow(val - sma, 2), 0) / period;
  const sd = Math.sqrt(variance);
  const upper = sma + stdDev * sd;
  const lower = sma - stdDev * sd;
  const bandwidth = (upper - lower) / sma;
  return { sma, upper, lower, bandwidth };
}

function calculateWickMetrics(candle, direction, slPct = 0) {
  if (!candle) return { rejectionState: 'WICK_NORMAL', wickRatio: 0 };
  const totalRange = candle.high - candle.low;
  if (totalRange <= 0) return { rejectionState: 'WICK_NORMAL', wickRatio: 0 };

  const bodyTop = Math.max(candle.open, candle.close);
  const bodyBottom = Math.min(candle.open, candle.close);
  const upperWick = candle.high - bodyTop;
  const lowerWick = bodyBottom - candle.low;

  const isLong = direction === 'LONG' || direction === 'BUY';
  const lowerWickRatio = lowerWick / totalRange;
  const upperWickRatio = upperWick / totalRange;
  const rangePct = candle.low > 0 ? (totalRange / candle.low) * 100 : 0;
  // Chỉ coi là bẫy râu ngược khi cây nến có biên độ thực tế đáng kể (>= max(1.5%, 40% SL)), tránh phạt Doji nhỏ xíu 0.2%
  const oppWickMinRange = Math.max(1.5, slPct > 0 ? slPct * 0.40 : 0);

  if (isLong) {
    if (lowerWickRatio >= 0.50) {
      return { rejectionState: 'BULLISH_PINBAR_REJECTION', wickRatio: Number(lowerWickRatio.toFixed(2)) };
    }
    if (upperWickRatio >= 0.50 && rangePct >= oppWickMinRange) {
      return { rejectionState: 'OPPOSING_WICK_TRAP', wickRatio: Number(upperWickRatio.toFixed(2)) };
    }
    return { rejectionState: 'WICK_NORMAL', wickRatio: Number(lowerWickRatio.toFixed(2)) };
  } else {
    // SHORT
    if (upperWickRatio >= 0.50) {
      return { rejectionState: 'BEARISH_PINBAR_REJECTION', wickRatio: Number(upperWickRatio.toFixed(2)) };
    }
    if (lowerWickRatio >= 0.50 && rangePct >= oppWickMinRange) {
      return { rejectionState: 'OPPOSING_WICK_TRAP', wickRatio: Number(lowerWickRatio.toFixed(2)) };
    }
    return { rejectionState: 'WICK_NORMAL', wickRatio: Number(upperWickRatio.toFixed(2)) };
  }
}

function calculateCVDDelta(m15Candles, numCandles = 4, direction) {
  if (!m15Candles || m15Candles.length < numCandles) {
    return { cvdFlow: 'CVD_NEUTRAL', deltaPct: 0 };
  }
  const sample = m15Candles.slice(-numCandles);
  let totalVolume = 0;
  let totalDelta = 0;

  for (const c of sample) {
    const vol = c.volume || 0;
    const takerBuy = c.takerBuyBaseVolume != null ? c.takerBuyBaseVolume : (vol * 0.5);
    const takerSell = vol - takerBuy;
    const delta = takerBuy - takerSell;
    totalVolume += vol;
    totalDelta += delta;
  }

  if (totalVolume <= 0) return { cvdFlow: 'CVD_NEUTRAL', deltaPct: 0 };

  const deltaPct = (totalDelta / totalVolume) * 100;
  const isLong = direction === 'LONG' || direction === 'BUY';
  const priceChange = sample[sample.length - 1].close - sample[0].open;

  if (isLong) {
    if (deltaPct >= 10.0) {
      return { cvdFlow: 'CVD_BULLISH_FLOW', deltaPct: Number(deltaPct.toFixed(1)) };
    }
    if (priceChange <= 0 && deltaPct >= 5.0) {
      return { cvdFlow: 'CVD_ABSORPTION_BULLISH', deltaPct: Number(deltaPct.toFixed(1)) };
    }
    if (priceChange > 0 && deltaPct <= -10.0) {
      return { cvdFlow: 'CVD_EXHAUSTION_BEARISH', deltaPct: Number(deltaPct.toFixed(1)) };
    }
    if (deltaPct <= -15.0) {
      return { cvdFlow: 'CVD_BEARISH_FLOW', deltaPct: Number(deltaPct.toFixed(1)) };
    }
  } else {
    // SHORT
    if (deltaPct <= -10.0) {
      return { cvdFlow: 'CVD_BEARISH_FLOW', deltaPct: Number(deltaPct.toFixed(1)) };
    }
    if (priceChange >= 0 && deltaPct <= -5.0) {
      return { cvdFlow: 'CVD_ABSORPTION_BEARISH', deltaPct: Number(deltaPct.toFixed(1)) };
    }
    if (priceChange < 0 && deltaPct >= 10.0) {
      return { cvdFlow: 'CVD_EXHAUSTION_BULLISH', deltaPct: Number(deltaPct.toFixed(1)) };
    }
    if (deltaPct >= 15.0) {
      return { cvdFlow: 'CVD_BULLISH_FLOW', deltaPct: Number(deltaPct.toFixed(1)) };
    }
  }

  return { cvdFlow: 'CVD_NEUTRAL', deltaPct: Number(deltaPct.toFixed(1)) };
}

const _globalLSCache = new Map(); // key: sym_period -> { data, timestamp }
const _topLSCache = new Map();    // key: sym_period -> { data, timestamp }
const _oiHistCache = new Map();   // key: sym_period_limit -> { data, timestamp }
const CACHE_TTL_MS = 3 * 60 * 1000; // 3 phút cache

async function fetchGlobalLongShortRatio(symbol, period = '1h') {
  if (isIpBanned()) return null;
  const key = `${symbol}_${period}`;
  const cached = _globalLSCache.get(key);
  if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
    return cached.data;
  }
  const url = 'https://fapi.binance.com/futures/data/globalLongShortAccountRatio';
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await axios.get(url, {
        params: { symbol: `${symbol}USDT`, period, limit: 1 },
        timeout: 10000,
      });
      if (res.data && res.data.length > 0) {
        const data = {
          longAccount: parseFloat(res.data[0].longAccount),
          shortAccount: parseFloat(res.data[0].shortAccount),
          ratio: parseFloat(res.data[0].longShortRatio),
        };
        _globalLSCache.set(key, { data, timestamp: Date.now() });
        return data;
      }
    } catch (err) {
      if (err.response?.status === 418 || err.response?.data?.code === -1003) {
        triggerCircuitBreaker(err, 'Binance API');
        return null;
      }
      const isNetworkErr = !err.response || err.code === 'ENOTFOUND' || err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED';
      const isRateLimit = err?.response?.status === 429;
      if ((isRateLimit || isNetworkErr) && attempt < 3) {
        await new Promise(r => setTimeout(r, (attempt + 1) * 1500));
        continue;
      }
      log.warn(`[Binance API] Lỗi lấy Long/Short ratio cho ${symbol}: ${err.message}`);
    }
  }
  return null;
}

async function fetchTopLongShortPositionRatio(symbol, period = '1h') {
  if (isIpBanned()) return null;
  const key = `${symbol}_${period}`;
  const cached = _topLSCache.get(key);
  if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
    return cached.data;
  }
  const url = 'https://fapi.binance.com/futures/data/topLongShortPositionRatio';
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await axios.get(url, {
        params: { symbol: `${symbol}USDT`, period, limit: 1 },
        timeout: 10000,
      });
      if (res.data && res.data.length > 0) {
        const data = {
          longAccount: parseFloat(res.data[0].longAccount),
          shortAccount: parseFloat(res.data[0].shortAccount),
          ratio: parseFloat(res.data[0].longShortRatio),
        };
        _topLSCache.set(key, { data, timestamp: Date.now() });
        return data;
      }
    } catch (err) {
      if (err.response?.status === 418 || err.response?.data?.code === -1003) {
        triggerCircuitBreaker(err, 'Binance API');
        return null;
      }
      const isNetworkErr = !err.response || err.code === 'ENOTFOUND' || err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED';
      const isRateLimit = err?.response?.status === 429;
      if ((isRateLimit || isNetworkErr) && attempt < 3) {
        await new Promise(r => setTimeout(r, (attempt + 1) * 1500));
        continue;
      }
      log.warn(`[Binance API] Lỗi lấy Top Traders L/S ratio cho ${symbol}: ${err.message}`);
    }
  }
  return null;
}

async function fetchOpenInterestHistory(symbol, period = '1h', limit = 5) {
  if (isIpBanned()) return null;
  const key = `${symbol}_${period}_${limit}`;
  const cached = _oiHistCache.get(key);
  if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
    return cached.data;
  }
  const url = 'https://fapi.binance.com/futures/data/openInterestHist';
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await axios.get(url, {
        params: { symbol: `${symbol}USDT`, period, limit },
        timeout: 10000,
      });
      if (res.data && Array.isArray(res.data) && res.data.length > 0) {
        const data = res.data.map(item => ({
          oi: parseFloat(item.sumOpenInterest),
          oiValue: parseFloat(item.sumOpenInterestValue),
          timestamp: item.timestamp,
        }));
        _oiHistCache.set(key, { data, timestamp: Date.now() });
        return data;
      }
    } catch (err) {
      if (err.response?.status === 418 || err.response?.data?.code === -1003) {
        triggerCircuitBreaker(err, 'Binance API');
        return null;
      }
      const isNetworkErr = !err.response || err.code === 'ENOTFOUND' || err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED';
      const isRateLimit = err?.response?.status === 429;
      if ((isRateLimit || isNetworkErr) && attempt < 3) {
        await new Promise(r => setTimeout(r, (attempt + 1) * 1500));
        continue;
      }
      log.warn(`[Binance API] Lỗi lấy Open Interest history cho ${symbol}: ${err.message}`);
    }
  }
  return null;
}

let _allFundingRatesCache = null;
let _allFundingRatesCacheTime = 0;

async function fetchAllFundingRates() {
  if (isIpBanned()) return null;
  const now = Date.now();
  if (_allFundingRatesCache && (now - _allFundingRatesCacheTime < 3 * 60 * 1000)) {
    return _allFundingRatesCache;
  }
  try {
    const res = await axios.get('https://fapi.binance.com/fapi/v1/premiumIndex', { timeout: 10000 });
    if (Array.isArray(res.data)) {
      const map = {};
      for (const item of res.data) {
        if (item.symbol && item.symbol.endsWith('USDT')) {
          const sym = item.symbol.replace('USDT', '');
          map[sym] = parseFloat(item.lastFundingRate);
        }
      }
      _allFundingRatesCache = map;
      _allFundingRatesCacheTime = now;
      return map;
    }
  } catch (err) {
    if (err.response?.status === 418 || err.response?.data?.code === -1003 || err.response?.status === 429) {
      triggerCircuitBreaker(err, '369');
    }
  }
  return _allFundingRatesCache;
}

async function fetchFundingRate(symbol) {
  const map = await fetchAllFundingRates();
  return map ? (map[symbol] ?? null) : null;
}

async function checkAndUpdateMarketCapCache() {
  const filePath = path.join(process.cwd(), 'data', 'market_cap_top.json');
  
  // Tạo thư mục data nếu chưa có
  const dirPath = path.dirname(filePath);
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }

  let cacheData = null;
  if (fs.existsSync(filePath)) {
    try {
      cacheData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {}
  }

  const now = Date.now();
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

  // Nếu cache còn hạn trong 6h và có dữ liệu, dùng luôn
  if (cacheData && cacheData.updatedAt && (now - cacheData.updatedAt < SIX_HOURS_MS) && cacheData.symbols && cacheData.symbols.length > 0) {
    return cacheData.symbols;
  }

  // Cần cập nhật cache từ Binance / CoinMarketCap (1000 coins)
  try {
    const url = 'https://www.binance.com/bapi/composite/v1/public/promo/cmc/cryptocurrency/listings/latest?limit=1000';
    const res = await axios.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 10000 });
    const list = res.data?.data?.body?.data;
    if (Array.isArray(list) && list.length > 0) {
      const symbols = [];
      const marketCapMap = {};
      const rankMap = {};

      for (const c of list) {
        if (!c.symbol) continue;
        const sym = c.symbol.toUpperCase();
        symbols.push(sym);
        marketCapMap[sym] = c.quote?.USD?.market_cap || 0;
        rankMap[sym] = c.cmc_rank || symbols.length;
      }

      const newCache = {
        updatedAt: now,
        symbols,
        marketCapMap,
        rankMap
      };
      fs.writeFileSync(filePath, JSON.stringify(newCache, null, 2), 'utf8');
      return symbols;
    }
  } catch (err) {
    log.warn(`[MarketCap Cache] Không thể tải danh sách từ Binance CMC (${err.message}). Sử dụng cache cũ hoặc fallback.`);
  }

  // Nếu có cache cũ dù hết hạn thì vẫn dùng tạm
  if (cacheData && cacheData.symbols && cacheData.symbols.length > 0) {
    return cacheData.symbols;
  }

  // Fallback nếu chưa có file nào
  const fallbackSymbols = [
    'BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'ADA', 'DOGE', 'SHIB', 'AVAX', 'DOT',
    'MATIC', 'LINK', 'TRX', 'UNI', 'LTC', 'ICP', 'NEAR', 'APT', 'FIL', 'LDO',
    'OP', 'ARB', 'RNDR', 'SUI', 'TIA', 'INJ', 'IMX', 'VET', 'ATOM', 'GRT',
    'STX', 'HBAR', 'THETA', 'MKR', 'FLOW', 'GALA', 'SAND', 'MANA', 'EGLD', 'APE',
    'DYDX', 'ALGO', 'EOS', 'XTZ', 'AAVE', 'FTM', 'CRV', 'WAVES', 'LRC', 'ZIL',
    'AXS', 'ENJ', 'CHZ', 'ONE', 'HOT', 'DENT', 'QTUM', 'OMG', 'ICX', 'ZRX'
  ];
  try {
    fs.writeFileSync(filePath, JSON.stringify({ updatedAt: 0, symbols: fallbackSymbols }, null, 2), 'utf8');
  } catch (_) {}
  return fallbackSymbols;
}

function findSwingPoints(candles, leftStrength = 4, rightStrength = 4) {
  const highs = [];
  const lows = [];
  const highPoints = [];
  const lowPoints = [];
  if (!Array.isArray(candles) || candles.length < leftStrength + rightStrength + 1) {
    return { highs, lows, highPoints, lowPoints };
  }

  for (let i = leftStrength; i < candles.length - rightStrength; i++) {
    const c = candles[i];
    const t = c.openTime || 0;

    // Check Swing High
    let isHigh = true;
    for (let j = 1; j <= leftStrength; j++) {
      if (candles[i - j].high >= c.high) { isHigh = false; break; }
    }
    if (isHigh) {
      for (let j = 1; j <= rightStrength; j++) {
        if (candles[i + j].high > c.high) { isHigh = false; break; }
      }
    }
    if (isHigh) {
      highs.push(c.high);
      highPoints.push({ price: c.high, time: t, idx: i });
    }

    // Check Swing Low
    let isLow = true;
    for (let j = 1; j <= leftStrength; j++) {
      if (candles[i - j].low <= c.low) { isLow = false; break; }
    }
    if (isLow) {
      for (let j = 1; j <= rightStrength; j++) {
        if (candles[i + j].low < c.low) { isLow = false; break; }
      }
    }
    if (isLow) {
      lows.push(c.low);
      lowPoints.push({ price: c.low, time: t, idx: i });
    }
  }

  return { highs, lows, highPoints, lowPoints };
}

// ─── Bộ nhớ đệm phân tích sóng & trend BTC (chia sẻ cho toàn bộ coin trong chu kỳ quét) ─────
let _btcAnalysisCache = null;
let _btcAnalysisTime = 0;
const BTC_ANALYSIS_CACHE_TTL_MS = 45 * 1000; // 45 giây cache

async function getCachedBtcState() {
  const now = Date.now();
  if (_btcAnalysisCache && (now - _btcAnalysisTime < BTC_ANALYSIS_CACHE_TTL_MS)) {
    return _btcAnalysisCache;
  }

  try {
    let btcM1Recent = await fetchBinanceKlines('BTC', '1m', now - 16 * 60_000, 16);
    let btcM15Pct = 0;
    let btcM15ChangePct = 0;
    let btcPrice = 0;
    if (btcM1Recent && btcM1Recent.length >= 15) {
      const btcM15Candles = btcM1Recent.slice(-15);
      const btcM15High = Math.max(...btcM15Candles.map(c => c.high));
      const btcM15Low = Math.min(...btcM15Candles.map(c => c.low));
      btcPrice = btcM15Candles[btcM15Candles.length - 1].close;
      btcM15Pct = ((btcM15High - btcM15Low) / btcPrice) * 100;
      const open15 = btcM15Candles[0].open;
      btcM15ChangePct = open15 > 0 ? ((btcPrice - open15) / open15) * 100 : 0;
    }

    if (btcM15Pct > 1.0 || Math.abs(btcM15ChangePct) >= 0.75) {
      _btcAnalysisCache = {
        isStorm: true,
        btcM15Pct,
        btcM15ChangePct,
        btcStormDir: btcM15ChangePct < 0 ? 'DUMP' : 'PUMP',
        btcPrice
      };
      _btcAnalysisTime = now;
      return _btcAnalysisCache;
    }

    const btcH1Candles = await fetchH1Historical('BTC');
    if (!btcH1Candles || btcH1Candles.length < 20) {
      _btcAnalysisCache = { isStorm: false, hasData: false };
      _btcAnalysisTime = now;
      return _btcAnalysisCache;
    }

    // ── Xét xu hướng khung lớn H4 của BTC để định hình bối cảnh vĩ mô (Macro Regime) ──
    const btcH4Candles = await fetchH4Historical('BTC').catch(() => []);
    let isBtcH4Bull = false;
    let isBtcH4Bear = false;
    if (btcH4Candles && btcH4Candles.length >= 20) {
      const btcH4Ema50 = calculateEMA(btcH4Candles, 50);
      const lastH4 = btcH4Candles[btcH4Candles.length - 1];
      if (lastH4 && btcH4Ema50) {
        isBtcH4Bull = lastH4.close >= btcH4Ema50;
        isBtcH4Bear = lastH4.close < btcH4Ema50;
      }
    }

    const btcEma20 = calculateEMA(btcH1Candles, 20);
    const btcEma50 = calculateEMA(btcH1Candles, 50);
    const btcEma200 = calculateEMA(btcH1Candles, 200);
    const btcAdx14 = calculateADX(btcH1Candles, 14);
    const isBtcStrong = btcAdx14 !== null && btcAdx14 >= 25;
    const btcAdxText = btcAdx14 !== null ? `ADX=${btcAdx14.toFixed(1)}` : 'No ADX';

    // ── Xét nến H1 gần nhất để nắm bắt động lượng tức thì ──
    const lastClosedH1 = btcH1Candles[btcH1Candles.length - 1];
    const prevClosedH1 = btcH1Candles.length >= 2 ? btcH1Candles[btcH1Candles.length - 2] : null;
    const isLastH1Red = lastClosedH1 ? lastClosedH1.close < lastClosedH1.open : false;
    const isLastH1Green = lastClosedH1 ? lastClosedH1.close > lastClosedH1.open : false;
    const isLowerH1Close = (lastClosedH1 && prevClosedH1) ? lastClosedH1.close < prevClosedH1.close : false;
    const isHigherH1Close = (lastClosedH1 && prevClosedH1) ? lastClosedH1.close > prevClosedH1.close : false;

    // ── Lấy mẫu 72 nến H1 gần nhất (3 ngày) cho cấu trúc Dow cục bộ, không dùng 360 nến (15 ngày) ──
    const btcSample = btcH1Candles.slice(-72);
    const btcPivotLows = [];
    const btcPivotHighs = [];
    const btcLeft = 3;
    const btcRight = 3;

    for (let i = btcLeft; i < btcSample.length - btcRight; i++) {
      const cH = btcSample[i].high;
      const cL = btcSample[i].low;
      let isH = true, isL = true;
      for (let j = i - btcLeft; j <= i + btcRight; j++) {
        if (j === i) continue;
        if (btcSample[j].high >= cH) isH = false;
        if (btcSample[j].low <= cL) isL = false;
      }
      if (isH) btcPivotHighs.push(cH);
      if (isL) btcPivotLows.push(cL);
    }

    let bLow1, bLow2, bHigh1, bHigh2;
    if (btcPivotLows.length >= 2) {
      bLow1 = btcPivotLows[btcPivotLows.length - 2];
      bLow2 = btcPivotLows[btcPivotLows.length - 1];
    } else {
      const mid = Math.floor(btcSample.length / 2);
      bLow1 = Math.min(...btcSample.slice(0, mid).map(c => c.low));
      bLow2 = Math.min(...btcSample.slice(mid).map(c => c.low));
    }

    if (btcPivotHighs.length >= 2) {
      bHigh1 = btcPivotHighs[btcPivotHighs.length - 2];
      bHigh2 = btcPivotHighs[btcPivotHighs.length - 1];
    } else {
      const mid = Math.floor(btcSample.length / 2);
      bHigh1 = Math.max(...btcSample.slice(0, mid).map(c => c.high));
      bHigh2 = Math.max(...btcSample.slice(mid).map(c => c.high));
    }

    const isBtcHigherLow = bLow2 > bLow1;
    const isBtcLowerHigh = bHigh2 < bHigh1;
    const isBtcLowerLow = bLow2 < bLow1;
    const isBtcHigherHigh = bHigh2 > bHigh1;

    // Sóng EMA H1: Phải dựa trên tương quan giá hiện tại với EMA20 (vùng đệm 0.15%), không dùng EMA200 làm cớ cho bull khi đang xả dốc
    const isPriceAboveEma20 = btcEma20 ? btcPrice >= btcEma20 * 0.9985 : true;
    const isPriceBelowEma20 = btcEma20 ? btcPrice <= btcEma20 * 1.0015 : true;
    const isPriceAboveEma50 = btcEma50 ? btcPrice >= btcEma50 * 0.9985 : true;
    const isPriceBelowEma50 = btcEma50 ? btcPrice <= btcEma50 * 1.0015 : true;
    const isEmaBullStack = (btcEma20 && btcEma50 && btcEma20 >= btcEma50);
    const isEmaBearStack = (btcEma20 && btcEma50 && btcEma20 <= btcEma50);

    const isBtcEmaBull = isPriceAboveEma20 && (isEmaBullStack || isPriceAboveEma50);
    const isBtcEmaBear = isPriceBelowEma20 && (isEmaBearStack || isPriceBelowEma50);

    // Xác nhận xu hướng mạnh dứt khoát trên H1 (không phải chỉ rung lắc nhẹ quanh EMA20)
    const isBtcConfirmedBearTrend = isPriceBelowEma50 && isEmaBearStack && isBtcLowerHigh && isBtcStrong;
    const isBtcConfirmedBullTrend = isPriceAboveEma50 && isEmaBullStack && isBtcHigherLow && isBtcStrong;

    _btcAnalysisCache = {
      isStorm: false,
      hasData: true,
      btcM15Pct,
      btcM15ChangePct,
      btcPrice,
      btcEma20,
      btcEma50,
      isBtcStrong,
      btcAdxText,
      bLow1,
      bLow2,
      bHigh1,
      bHigh2,
      isBtcHigherLow,
      isBtcLowerHigh,
      isBtcLowerLow,
      isBtcHigherHigh,
      isBtcEmaBull,
      isBtcEmaBear,
      isLastH1Red,
      isLastH1Green,
      isLowerH1Close,
      isHigherH1Close,
      isBtcH4Bull,
      isBtcH4Bear,
      isBtcConfirmedBearTrend,
      isBtcConfirmedBullTrend
    };
    _btcAnalysisTime = now;
    return _btcAnalysisCache;
  } catch (err) {
    log.warn(`[Core] Lỗi phân tích sóng BTC: ${err.message}`);
    return null;
  }
}

/**
 * Phân loại hình thái nến so với Entry (targetLevel)
 * @param {object} candle - { open, high, low, close }
 * @param {number} targetLevel - Giá Entry
 * @param {boolean} isLong - true nếu LONG, false nếu SHORT
 * @param {number} [step] - Grid step
 * @returns {'PUNCTURED_DEEP' | 'PUNCTURED_LIGHT' | 'REJECT_PINBAR' | 'HOLD_OR_HOVER'}
 */
/**
 * Phân loại hình thái nến so với mốc Entry (Cản 369)
 * @param {object} candle - Nến { open, high, low, close }
 * @param {number} targetLevel - Mức giá Entry (Cản 369)
 * @param {boolean} isLong - Chiều lệnh (true = LONG, false = SHORT)
 * @param {number} [step] - Grid step
 * @param {boolean} [isLive=false] - Nến đang chạy (chưa đóng) hay nến đã đóng
 * @param {number} [slPct=0] - Độ rộng SL thực tế (%) để chuẩn hóa ngưỡng đâm lụt theo đòn bẩy x2-x3
 * @returns {'PUNCTURED_DEEP' | 'PUNCTURED_LIGHT' | 'REJECT_PINBAR' | 'HOLD_OR_HOVER'}
 */
function classifyCandleGeometry(candle, targetLevel, isLong, step, isLive = false, slPct = 0) {
  if (!candle || !targetLevel || typeof candle.close !== 'number') return 'HOLD_OR_HOVER';
  const totalRange = Math.max(1e-9, candle.high - candle.low);
  const stepDist = step || (targetLevel * 0.01);
  const slRatio = (typeof slPct === 'number' && slPct > 0) ? (slPct / 100) : 0;

  // Với nến đã đóng: ngưỡng đâm lụt sâu tối thiểu 20% step hoặc 0.5% giá, co giãn theo 35% SL (chớm lụt: 15% SL)
  // Với nến đang chạy (live): co giãn theo 50% SL sâu / 25% SL nhẹ (tối thiểu 1.5% / 0.8% giá)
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

    if (isWickRejection) {
      return 'REJECT_PINBAR';
    }
    if (candle.close < targetLevel) {
      // Nến đã đóng (prevH1/prevM15): CHỈ tính đâm lụt khi chính cây nến đó đâm xuyên TỪ TRÊN XUỐNG qua mốc
      // (tránh chụp mũ oan nến nằm sẵn phía dưới mốc trước cú Breakout-Retest LONG)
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

    if (isWickRejection) {
      return 'REJECT_PINBAR';
    }
    if (candle.close > targetLevel) {
      // Nến đã đóng (prevH1/prevM15): CHỈ tính đâm lụt khi chính cây nến đó đâm xuyên TỪ DƯỚI LÊN qua mốc
      // (tránh chụp mũ oan nến nằm sẵn phía trên mốc trước cú Breakdown-Retest SHORT như case AKE)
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
 * @param {object} sig369   - Kết quả từ get369Signal
 * @param {string} direction - 'LONG' | 'SHORT'
 * @returns {Promise<{ score: number, reasons: string[] }>}
 */
async function score369Method(sig369, direction) {
  if (!sig369 || sig369.signal === 'NONE') {
    return { score: 0, reasons: [] };
  }
  if (sig369.signal !== direction) {
    return { score: 0, reasons: [] };
  }

  let score = 0;
  let volScore = 0;
  let isM15Volatile = false;
  let isStagnant = false;
  let isH1VolSurge = false;
  let m15Klines = [];
  const reasons = [];

  const signalMetrics = {
    trend: 'TREND_NEUTRAL',
    adx: null,
    adxStrength: 'ADX_NORMAL',
    h1CandleGeometry: 'H1_HOLD_OR_HOVER',
    m15CandleGeometry: 'M15_HOLD_OR_HOVER',
    rsi: null,
    rsiCondition: 'RSI_NEUTRAL',
    whaleLongRatio: null,
    retailLongRatio: null,
    lsFlow: 'LS_NEUTRAL',
    h4SrCount: 0,
    d1SrCount: 0,
    priceAction: 'PA_0_LEVEL',
    srQuality: 'SR_NONE',
    oiChangePct: null,
    oiState: 'OI_STABLE',
    volumeRatio: 1.0,
    volumeState: 'VOL_DRY',
    h1VolumeBurst: 'H1_VOL_BURST_NORMAL',
    fundingRate: null,
    fundingState: 'FUNDING_NORMAL',
    btcWave: 'BTC_NEUTRAL',
    btcStorm: 'BTC_STORM_NORMAL',
    h1Stagnant: 'H1_NOT_STAGNANT',
    emaDistanceAtr: null,
    emaDistanceZone: 'PRICE_NEAR_EMA',
    m15WickRejection: 'WICK_NORMAL',
    m15WickRatio: null,
    h1BbBandwidth: null,
    h1BbState: 'BB_NORMAL',
    m15CvdFlow: 'CVD_NEUTRAL',
    m15CvdDeltaPct: null
  };

  try {
    const h1Candles = await fetchH1Historical(sig369.symbol);
    
    // 1. Tiêu chí 1: Cấu trúc Dow Kép (Dow H1 3 ngày + Dow M15 3 ngày) + EMA20/50 + ADX(14) (Tối đa +2.0đ)
    let trendScore = 0;
    const trendReasons = [];
    const price = sig369.currentPrice ?? (h1Candles.length ? h1Candles[h1Candles.length - 1].close : 0);
    const isLong = direction === 'LONG';

    let h1Data = h1Candles;
    if (!h1Data || h1Data.length < 50) {
      try {
        const startTimeH1 = Date.now() - 150 * 3600000; // Nạp 150 nến H1 (~6 ngày)
        const fallbackH1 = await fetchBinanceKlines(sig369.symbol, '1h', startTimeH1, 150);
        if (fallbackH1 && fallbackH1.length >= 50) {
          h1Data = fallbackH1;
        }
      } catch (err) {
        log.warn(`[Confluence Scorer] Không thể lấy klines H1 bổ sung cho ${sig369.symbol}: ${err.message}`);
      }
    }

    // Tải nến M15 (3 ngày = 288 nến) phục vụ Dow M15 có 60s RAM cache
    let m15Data = [];
    try {
      const now = Date.now();
      if (!_m15Cache) _m15Cache = {};
      let cachedM15 = _m15Cache[sig369.symbol];
      if (cachedM15 && (now - cachedM15.time < 60000)) {
        m15Data = cachedM15.candles;
      } else {
        const startTimeM15 = now - 288 * 15 * 60_000;
        m15Data = await fetchBinanceKlines(sig369.symbol, '15m', startTimeM15, 300);
        _m15Cache[sig369.symbol] = { time: now, candles: m15Data };
      }
    } catch (err) {
      log.warn(`[Confluence Scorer] Không thể lấy klines M15 cho ${sig369.symbol}: ${err.message}`);
    }
    m15Klines = m15Data;

    if (m15Data && m15Data.length >= 2) {
      const prevM15 = m15Data[m15Data.length - 2];
      const estWickSlPct = (typeof sig369.gridWidthPct === 'number' && sig369.gridWidthPct > 0)
        ? Math.min(Math.max(sig369.gridWidthPct * 0.5, 1.5), 6.0)
        : 0;
      const wickRes = calculateWickMetrics(prevM15, direction, estWickSlPct);
      signalMetrics.m15WickRejection = wickRes.rejectionState;
      signalMetrics.m15WickRatio = wickRes.wickRatio;

      // Mở rộng bẫy râu ngược sang nến H1 vừa đóng (đồng bộ bot-new, chống ShadowReEval quên rút chân H1 lớn)
      if (signalMetrics.m15WickRejection !== 'OPPOSING_WICK_TRAP' && Array.isArray(h1Data) && h1Data.length >= 2) {
        const prevH1Wick = h1Data[h1Data.length - 2];
        if (prevH1Wick && prevH1Wick.low > 0 && prevH1Wick.high > prevH1Wick.low) {
          const h1Tot = prevH1Wick.high - prevH1Wick.low;
          const h1RngPct = (h1Tot / prevH1Wick.low) * 100;
          const oppW = isLong
            ? (prevH1Wick.high - Math.max(prevH1Wick.open, prevH1Wick.close))
            : (Math.min(prevH1Wick.open, prevH1Wick.close) - prevH1Wick.low);
          const oppWRatio = oppW / h1Tot;
          const oppWPct = (oppW / prevH1Wick.low) * 100;
          const h1OppMinRange = Math.max(2.0, estWickSlPct > 0 ? estWickSlPct * 0.55 : 0);
          const h1OppMinWickPct = Math.max(1.2, estWickSlPct > 0 ? estWickSlPct * 0.30 : 0);
          if (h1RngPct >= h1OppMinRange && oppWRatio >= 0.45 && oppWPct >= h1OppMinWickPct) {
            signalMetrics.m15WickRejection = 'OPPOSING_WICK_TRAP';
            signalMetrics.m15WickRatio = Number(oppWRatio.toFixed(2));
          }
        }
      }

      const cvdRes = calculateCVDDelta(m15Data, 4, direction);
      signalMetrics.m15CvdFlow = cvdRes.cvdFlow;
      signalMetrics.m15CvdDeltaPct = cvdRes.deltaPct;
    }

    let isM15HigherLow = false;
    let isM15HigherHigh = false;
    let isM15LowerHigh = false;
    let isM15LowerLow = false;
    let isM15PerfectLong = false;
    let isM15PerfectShort = false;
    if (m15Data && m15Data.length >= 20) {
      const m15Sample = m15Data.slice(-288);
      const m15Lows = [];
      const m15Highs = [];
      for (let i = 2; i < m15Sample.length - 2; i++) {
        const cH = m15Sample[i].high;
        const cL = m15Sample[i].low;
        let isH = true, isL = true;
        for (let j = i - 2; j <= i + 2; j++) {
          if (j === i) continue;
          if (m15Sample[j].high >= cH) isH = false;
          if (m15Sample[j].low <= cL) isL = false;
        }
        if (isH) m15Highs.push(cH);
        if (isL) m15Lows.push(cL);
      }
      // M15 chỉ được tính khi đủ ĐỦ ĐIỀU KIỆN: HH + HL (LONG) hoặc LH + LL (SHORT)
      isM15HigherLow = m15Lows.length >= 2 && m15Lows[m15Lows.length - 1] > m15Lows[m15Lows.length - 2];
      isM15HigherHigh = m15Highs.length >= 2 && m15Highs[m15Highs.length - 1] > m15Highs[m15Highs.length - 2];
      isM15LowerHigh = m15Highs.length >= 2 && m15Highs[m15Highs.length - 1] < m15Highs[m15Highs.length - 2];
      isM15LowerLow = m15Lows.length >= 2 && m15Lows[m15Lows.length - 1] < m15Lows[m15Lows.length - 2];
      isM15PerfectLong = isM15HigherLow && isM15HigherHigh;
      isM15PerfectShort = isM15LowerHigh && isM15LowerLow;
    }

    if (h1Data && h1Data.length >= 20) {
      const ema20H1 = calculateEMA(h1Data, 20);
      const ema50H1 = calculateEMA(h1Data, 50);
      const ema200H1 = calculateEMA(h1Data, 200);
      const adx14H1 = calculateADX(h1Data, 14);

      const isStrongTrend = adx14H1 !== null && adx14H1 >= 25;
      const adxText = adx14H1 !== null ? `ADX=${adx14H1.toFixed(1)}` : 'No ADX';

      // Quét 72 nến H1 gần nhất (3 ngày) để tìm các điểm Major Swing Low / Swing High chuẩn Lý thuyết Dow H1
      const sampleCandles = h1Data.slice(-72);
      const pivotLows = [];
      const pivotHighs = [];
      const leftLen = 2;
      const rightLen = 2;

      for (let i = leftLen; i < sampleCandles.length - rightLen; i++) {
        const cHigh = sampleCandles[i].high;
        const cLow = sampleCandles[i].low;
        let isH = true;
        let isL = true;
        for (let j = i - leftLen; j <= i + rightLen; j++) {
          if (j === i) continue;
          if (sampleCandles[j].high >= cHigh) isH = false;
          if (sampleCandles[j].low <= cLow) isL = false;
        }
        if (isH) pivotHighs.push(cHigh);
        if (isL) pivotLows.push(cLow);
      }

      let low1, low2, high1, high2;
      if (pivotLows.length >= 2) {
        low1 = pivotLows[pivotLows.length - 2];
        low2 = pivotLows[pivotLows.length - 1];
      } else {
        // Fallback: chia 72 nến làm 2 nửa 1.5 ngày
        const cHalf = sampleCandles;
        const mid = Math.floor(cHalf.length / 2);
        low1 = Math.min(...cHalf.slice(0, mid).map(c => c.low));
        low2 = Math.min(...cHalf.slice(mid).map(c => c.low));
      }

      if (pivotHighs.length >= 2) {
        high1 = pivotHighs[pivotHighs.length - 2];
        high2 = pivotHighs[pivotHighs.length - 1];
      } else {
        // Fallback: chia 72 nến làm 2 nửa 1.5 ngày
        const cHalf = sampleCandles;
        const mid = Math.floor(cHalf.length / 2);
        high1 = Math.max(...cHalf.slice(0, mid).map(c => c.high));
        high2 = Math.max(...cHalf.slice(mid).map(c => c.high));
      }

      if (isLong) {
        const isHigherLow = low2 > low1;    // Đáy sau cao hơn đáy trước
        const isHigherHigh = high2 > high1;  // Đỉnh sau cao hơn đỉnh trước
        const isEmaBullish = (ema20H1 && ema50H1 && ema20H1 > ema50H1) || (ema200H1 && price > ema200H1);

        if (isHigherLow && isHigherHigh && isEmaBullish) {
          trendScore = isStrongTrend ? 2.0 : 1.5;
          trendReasons.push(
            `Dow & Trendline LONG hoàn hảo H1 3 ngày (${adxText}): HL ($${low2.toFixed(6)} > $${low1.toFixed(6)}) & HH ($${high2.toFixed(6)} > $${high1.toFixed(6)}) & EMA20>EMA50 (+${trendScore.toFixed(1)}đ)`
          );
        } else if (isHigherLow && isHigherHigh) {
          trendScore = isStrongTrend ? 1.0 : 0.5;
          trendReasons.push(
            `Cấu trúc Dow LONG H1 3 ngày (HL & HH) (${adxText}) (+${trendScore.toFixed(1)}đ)`
          );
        } else if (isM15PerfectLong && isLong) {
          trendScore = 0.5;
          trendReasons.push(
            `H1 Sideway nhưng M15 có cấu trúc LONG hoàn chỉnh (HH + HL M15) (+0.5đ)`
          );
        } else if (isM15PerfectShort && !isLong) {
          trendScore = 0.5;
          trendReasons.push(
            `H1 Sideway nhưng M15 có cấu trúc SHORT hoàn chỉnh (LH + LL M15) (+0.5đ)`
          );
        } else if (isEmaBullish && !isHigherLow && !isHigherHigh) {
          trendScore = 0.5;
          trendReasons.push(
            `EMA20>EMA50 thuận ngắn hạn (${adxText}) (+${trendScore.toFixed(1)}đ)`
          );
        } else {
          trendScore = 0;
          trendReasons.push(`Ngược/Mâu thuẫn cấu trúc Dow H1 3 ngày & EMA (${adxText}) (+0đ)`);
        }
      } else { // SHORT
        const isLowerHigh = high2 < high1;  // Đỉnh sau thấp hơn đỉnh trước
        const isLowerLow = low2 < low1;    // Đáy sau thấp hơn đáy trước
        const isEmaBearish = (ema20H1 && ema50H1 && ema20H1 < ema50H1) || (ema200H1 && price < ema200H1);

        if (isLowerHigh && isLowerLow && isEmaBearish) {
          trendScore = isStrongTrend ? 2.0 : 1.5;
          trendReasons.push(
            `Dow & Trendline SHORT hoàn hảo H1 3 ngày (${adxText}): LH ($${high2.toFixed(6)} < $${high1.toFixed(6)}) & LL ($${low2.toFixed(6)} < $${low1.toFixed(6)}) & EMA20<EMA50 (+${trendScore.toFixed(1)}đ)`
          );
        } else if (isLowerHigh && isLowerLow) {
          trendScore = isStrongTrend ? 1.0 : 0.5;
          trendReasons.push(
            `Cấu trúc Dow SHORT H1 3 ngày (LH & LL) (${adxText}) (+${trendScore.toFixed(1)}đ)`
          );
        } else if (isM15PerfectShort && !isLong) {
          trendScore = 0.5;
          trendReasons.push(
            `H1 Sideway nhưng M15 có cấu trúc SHORT hoàn chỉnh (LH + LL M15) (+0.5đ)`
          );
        } else if (isEmaBearish && !isLowerHigh && !isLowerLow) {
          trendScore = 0.5;
          trendReasons.push(
            `EMA20<EMA50 thuận ngắn hạn (${adxText}) (+${trendScore.toFixed(1)}đ)`
          );
        } else {
          trendScore = 0;
          trendReasons.push(`Ngược/Mâu thuẫn cấu trúc Dow H1 3 ngày & EMA (${adxText}) (+0đ)`);
        }
      }

      // Ghi nhận signalMetrics cho Tiêu chí 1: Trend & ADX
      signalMetrics.adx = adx14H1 !== null ? Number(adx14H1.toFixed(1)) : null;
      signalMetrics.adxStrength = (adx14H1 !== null && adx14H1 >= 25) ? 'ADX_STRONG_TREND' : (adx14H1 !== null ? 'ADX_WEAK_TREND' : 'ADX_NORMAL');

      const trendText = trendReasons.join(' ');
      if (trendText.includes('Dow & Trendline')) {
        signalMetrics.trend = 'TREND_PERFECT';
      } else if (trendText.includes('H1 Sideway nhưng M15 có cấu trúc')) {
        signalMetrics.trend = 'TREND_M15_ALIGNED';
      } else if (trendText.includes('EMA20<EMA50') || trendText.includes('EMA20>EMA50')) {
        signalMetrics.trend = 'TREND_EMA';
      } else if (trendText.includes('Ngược/Mâu thuẫn')) {
        signalMetrics.trend = 'TREND_CONFLICT';
      } else {
        signalMetrics.trend = 'TREND_NEUTRAL';
      }

      // 1b. Tính toán Price-to-EMA Distance H1 & Bollinger Bands H1
      const atrH1 = calculateATR(h1Data, 14);
      if (ema20H1 && atrH1 && atrH1 > 0) {
        const distFromEma = price - ema20H1;
        const distAtr = distFromEma / atrH1;
        signalMetrics.emaDistanceAtr = Number(distAtr.toFixed(2));
        if (isLong) {
          if (distAtr > 2.0) signalMetrics.emaDistanceZone = 'PRICE_OVEREXTENDED';
          else if (distAtr >= 1.2) signalMetrics.emaDistanceZone = 'PRICE_EXTENDED';
          else if (distAtr >= -0.5) signalMetrics.emaDistanceZone = 'PRICE_NEAR_EMA';
          else signalMetrics.emaDistanceZone = 'PRICE_COUNTER_EMA';
        } else {
          const shortDistAtr = -distAtr;
          if (shortDistAtr > 2.0) signalMetrics.emaDistanceZone = 'PRICE_OVEREXTENDED';
          else if (shortDistAtr >= 1.2) signalMetrics.emaDistanceZone = 'PRICE_EXTENDED';
          else if (shortDistAtr >= -0.5) signalMetrics.emaDistanceZone = 'PRICE_NEAR_EMA';
          else signalMetrics.emaDistanceZone = 'PRICE_COUNTER_EMA';
        }
      }

      const bbH1 = calculateBollingerBands(h1Data, 20, 2);
      if (bbH1) {
        signalMetrics.h1BbBandwidth = Number((bbH1.bandwidth * 100).toFixed(2));
        if (bbH1.bandwidth <= 0.030) signalMetrics.h1BbState = 'BB_ULTRA_SQUEEZE';
        else if (bbH1.bandwidth <= 0.050) signalMetrics.h1BbState = 'BB_MODERATE_SQUEEZE';
        else if (bbH1.bandwidth >= 0.12) signalMetrics.h1BbState = 'BB_EXPANSION';
        else signalMetrics.h1BbState = 'BB_NORMAL';
      }
    } else {
      trendReasons.push(`H1: thiếu dữ liệu nến (+0đ)`);
    }

    score += trendScore;
    reasons.push(`[Xu hướng H4/H1] ${trendReasons.join(' | ')}`);

    // 2. Tiêu chí 2: Cấu trúc nén H1 & Bộ lọc an toàn M15 (Tối đa +1.0đ từ H1, M15 chỉ lọc an toàn)
    volScore = 0;
    isM15Volatile = false;
    const volReasons = [];
    const step = sig369.step || 0;

    if (step > 0) {
      const stepPct = (step / price) * 100;

      // 2.1 Kiểm tra biến động nén H1 (Tối đa 1.0đ) - Check cả cây H1 đã đóng cửa trước đó (00->60) VÀ cây H1 hiện tại đang chạy
      if (h1Candles && h1Candles.length >= 2) {
        const prevH1 = h1Candles[h1Candles.length - 2];
        const currH1 = h1Candles[h1Candles.length - 1];

        const prevH1Pct = ((prevH1.high - prevH1.low) / price) * 100;
        const currH1Pct = ((currH1.high - currH1.low) / price) * 100;
        const maxH1RangePct = Math.max(prevH1Pct, currH1Pct);
        
        if (maxH1RangePct <= 0.5 * stepPct) {
          volScore = 1.0;
          volReasons.push(`H1 siêu nén (cây trước ${prevH1Pct.toFixed(2)}%, hiện tại ${currH1Pct.toFixed(2)}%): max <= ${(0.5 * stepPct).toFixed(2)}% (+1.0đ)`);
        } else if (maxH1RangePct <= stepPct) {
          volScore = 0.5;
          volReasons.push(`H1 nén vừa (cây trước ${prevH1Pct.toFixed(2)}%, hiện tại ${currH1Pct.toFixed(2)}%): max <= ${stepPct.toFixed(2)}% (+0.5đ)`);
        } else {
          volScore = 0;
          volReasons.push(`H1 biến động mạnh (cây trước ${prevH1Pct.toFixed(2)}%, hiện tại ${currH1Pct.toFixed(2)}%): max > ${stepPct.toFixed(2)}% (+0đ)`);
        }
      } else {
        volReasons.push(`H1: thiếu nến (+0đ)`);
      }

      // 2.2 Bộ lọc an toàn M15 (Safety Filter) - Chỉ phát hiện Đột biến Volume hoặc Biến động xả/bơm mạnh, KHÔNG thưởng điểm nén
      if (!m15Klines || m15Klines.length === 0) {
        m15Klines = m15Data;
      }
      try {
        if (!m15Klines || m15Klines.length < 22) {
          m15Klines = await fetchBinanceKlines(sig369.symbol, '15m', Date.now() - 6 * 3600_000, 22);
        }
        if (m15Klines && m15Klines.length >= 2) {
          const prevM15 = m15Klines[m15Klines.length - 2];
          const currM15 = m15Klines[m15Klines.length - 1];

          // 2.2a Kiểm tra Đột biến Volume M15 (gấp >= 2.5x TB 20 nến M15 trước)
          let isM15VolSurge = false;
          if (m15Klines.length >= 22) {
            const base20 = m15Klines.slice(-22, -2);
            const avgBaseVolM15 = base20.reduce((s, c) => s + c.volume, 0) / 20;
            if (avgBaseVolM15 > 0) {
              const nowMs = Date.now();
              const elapsedMin = Math.max(1, Math.min(15, (nowMs - currM15.openTime) / 60000));
              const projectedCurrVol = (currM15.volume / elapsedMin) * 15;
              const currVolRatio = projectedCurrVol / avgBaseVolM15;
              const prevVolRatio = prevM15.volume / avgBaseVolM15;
              const maxVolRatio = Math.max(prevVolRatio, currVolRatio);

              if (maxVolRatio >= 2.5) {
                isM15VolSurge = true;
                isM15Volatile = true;
                volScore = 0; // Hủy điểm nén H1 vì M15 đột biến Volume bão xả/bơm
                volReasons.push(`🚨 M15 đột biến Volume (${prevM15.volume.toFixed(0)} gấp ${maxVolRatio.toFixed(2)}x TB 20 nến): Nguy cơ bão xả/bơm mạnh → Chuyển Watchlist Retest (+0đ)`);
              }
            }
          }

          if (!isM15VolSurge) {
            const prevM15Pct = ((prevM15.high - prevM15.low) / price) * 100;
            const currM15Pct = ((currM15.high - currM15.low) / price) * 100;
            const maxM15RangePct = Math.max(prevM15Pct, currM15Pct);
            const m15LimitPct = 0.69 * stepPct;

            if (maxM15RangePct > m15LimitPct) {
              isM15Volatile = true;
              volScore = 0; // Hủy điểm nén H1 vì M15 biến động mạnh
              volReasons.push(`M15 biến động mạnh (cây trước ${prevM15Pct.toFixed(2)}%, hiện tại ${currM15Pct.toFixed(2)}%): max > ${m15LimitPct.toFixed(2)}% (+0đ)`);
            } else {
              // M15 an toàn/nén: Giữ nguyên điểm H1, KHÔNG cộng thêm điểm nén M15
              volReasons.push(`M15 biên độ an toàn (${maxM15RangePct.toFixed(2)}% <= ${m15LimitPct.toFixed(2)}%) (+0đ)`);
            }
          }
        } else {
          volReasons.push(`M15: thiếu nến (+0đ)`);
        }
      } catch (err) {
        volReasons.push(`M15: lỗi check (${err.message}) (+0đ)`);
      }

      // 2.3 Kiểm tra Nén bế tắc H1 (24–48 cây nến H1 gần nhất có Range <= 1.5%)
      if (h1Data && h1Data.length >= 24) {
        const sampleCount = Math.min(48, h1Data.length);
        const h1Sample = h1Data.slice(-sampleCount);
        const sampleHigh = Math.max(...h1Sample.map(c => c.high));
        const sampleLow = Math.min(...h1Sample.map(c => c.low));
        const sampleRangePct = ((sampleHigh - sampleLow) / price) * 100;

        if (sampleRangePct <= 1.5) {
          isStagnant = true;
          signalMetrics.h1Stagnant = 'H1_STAGNANT_TRAP';
          volScore = 0; // Hủy điểm nén vì đây là nén bế tắc / bẫy thanh khoản (chờ Retest)
          volReasons.push(`Nén bế tắc H1 (${sampleCount} nến Range ${sampleRangePct.toFixed(2)}% <= 1.5%): Bẫy quét thanh khoản → Chuyển H1 Retest (+0đ)`);
        } else {
          signalMetrics.h1Stagnant = 'H1_NOT_STAGNANT';
        }
      }
    } else {
      volReasons.push(`Thiếu dữ liệu Step để kiểm tra (+0đ)`);
    }

    score += volScore;
    reasons.push(`[Biến động H1/M15] ${volReasons.join(' | ')}`);

    // 2.4 Kiểm tra hình thái nến M15 & H1 so với Entry (targetLevel)
    const targetLevel = sig369.targetLevel;
    const candleReasons = [];
    if (targetLevel) {
      if (h1Candles && h1Candles.length >= 2) {
        const prevH1 = h1Candles[h1Candles.length - 2];
        const currH1 = h1Candles[h1Candles.length - 1];
        const h1GeomPrev = classifyCandleGeometry(prevH1, targetLevel, isLong, step, false);
        const h1GeomCurr = classifyCandleGeometry(currH1, targetLevel, isLong, step, true);
        const h1Geom = (h1GeomCurr === 'REJECT_PINBAR' || h1GeomPrev === 'REJECT_PINBAR')
          ? 'H1_REJECT_PINBAR'
          : (h1GeomPrev === 'PUNCTURED_DEEP' || h1GeomCurr === 'PUNCTURED_DEEP')
            ? 'H1_PUNCTURED_DEEP'
            : (h1GeomPrev === 'PUNCTURED_LIGHT' || h1GeomCurr === 'PUNCTURED_LIGHT')
              ? 'H1_PUNCTURED_LIGHT'
              : 'H1_HOLD_OR_HOVER';

        signalMetrics.h1CandleGeometry = h1Geom;
        if (h1Geom === 'H1_PUNCTURED_DEEP') {
          candleReasons.push(`🚨 H1 đóng nến lụt sâu qua Entry (Close $${currH1.close} vs Entry $${targetLevel})`);
        } else if (h1Geom === 'H1_PUNCTURED_LIGHT') {
          candleReasons.push(`⚠️ H1 đóng nến chớm lụt qua Entry (Close $${currH1.close} vs Entry $${targetLevel})`);
        } else if (h1Geom === 'H1_REJECT_PINBAR') {
          candleReasons.push(`✓ H1 rút chân/rút râu giữ vững Entry ($${targetLevel})`);
        } else {
          candleReasons.push(`H1 giữ cấu trúc mốc Entry`);
        }
      }

      if (m15Klines && m15Klines.length >= 2) {
        const prevM15 = m15Klines[m15Klines.length - 2];
        const currM15 = m15Klines[m15Klines.length - 1];
        const m15GeomPrev = classifyCandleGeometry(prevM15, targetLevel, isLong, step, false);
        const m15GeomCurr = classifyCandleGeometry(currM15, targetLevel, isLong, step, true);
        const m15Geom = (m15GeomCurr === 'REJECT_PINBAR' || m15GeomPrev === 'REJECT_PINBAR')
          ? 'M15_REJECT_PINBAR'
          : (m15GeomPrev === 'PUNCTURED_DEEP' || m15GeomCurr === 'PUNCTURED_DEEP')
            ? 'M15_PUNCTURED_DEEP'
            : (m15GeomPrev === 'PUNCTURED_LIGHT' || m15GeomCurr === 'PUNCTURED_LIGHT')
              ? 'M15_PUNCTURED_LIGHT'
              : 'M15_HOLD_OR_HOVER';

        signalMetrics.m15CandleGeometry = m15Geom;
        if (m15Geom === 'M15_PUNCTURED_DEEP') {
          candleReasons.push(`🚨 M15 đóng nến lụt sâu qua Entry (Close $${currM15.close} vs Entry $${targetLevel})`);
        } else if (m15Geom === 'M15_PUNCTURED_LIGHT') {
          candleReasons.push(`⚠️ M15 đóng nến chớm lụt qua Entry (Close $${currM15.close} vs Entry $${targetLevel})`);
        } else if (m15Geom === 'M15_REJECT_PINBAR') {
          candleReasons.push(`✓ M15 rút chân/rút râu phản ứng tại Entry ($${targetLevel})`);
        } else {
          candleReasons.push(`M15 giữ cấu trúc mốc Entry`);
        }
      }
    }
    if (candleReasons.length > 0) {
      reasons.push(`[Hình thái nến M15/H1] ${candleReasons.join(' | ')}`);
    }

    // 3. Tiêu chí 3: Quá mua / Quá bán RSI H1 (Tối đa +1đ: cực đại +1đ, cận cản +0.5đ)
    const rsi14 = calculateRSI(h1Candles, 14);
    signalMetrics.rsi = rsi14 !== null ? Number(rsi14.toFixed(2)) : null;
    let rsiCondition = 'RSI_NEUTRAL';
    if (rsi14 !== null) {
      const isLong = direction === 'LONG';
      if (isLong) {
        if (rsi14 <= 30) {
          score += 1.0;
          rsiCondition = 'RSI_EXTREME';
          reasons.push(`[RSI H1] Quá bán cực đại: RSI H1 ${rsi14.toFixed(2)} <= 30 (+1.0)`);
        } else if (rsi14 <= 38) {
          score += 0.5;
          rsiCondition = 'RSI_NEAR';
          reasons.push(`[RSI H1] Cận quá bán: RSI H1 ${rsi14.toFixed(2)} <= 38 (+0.5)`);
        } else {
          reasons.push(`[RSI H1] Trung tính: RSI H1 ${rsi14.toFixed(2)} > 38 (+0)`);
        }
      } else {
        if (rsi14 >= 70) {
          score += 1.0;
          rsiCondition = 'RSI_EXTREME';
          reasons.push(`[RSI H1] Quá mua cực đại: RSI H1 ${rsi14.toFixed(2)} >= 70 (+1.0)`);
        } else if (rsi14 >= 62) {
          score += 0.5;
          rsiCondition = 'RSI_NEAR';
          reasons.push(`[RSI H1] Cận quá mua: RSI H1 ${rsi14.toFixed(2)} >= 62 (+0.5)`);
        } else {
          reasons.push(`[RSI H1] Trung tính: RSI H1 ${rsi14.toFixed(2)} < 62 (+0)`);
        }
      }
    } else {
      reasons.push(`[RSI H1] Chưa đủ 15 nến H1 để tính RSI (+0)`);
    }
    signalMetrics.rsiCondition = rsiCondition;

    // 4. Tiêu chí 4: Tương quan dòng tiền L/S (Whales vs Retail) (Tối đa +1.5đ)
    let flowScore = 0;
    const flowReasons = [];
    try {
      const [ratioData, whaleData] = await Promise.all([
        fetchGlobalLongShortRatio(sig369.symbol, '1h'),
        fetchTopLongShortPositionRatio(sig369.symbol, '1h')
      ]);

      const isLong = direction === 'LONG';

      let retailOk = false;
      let retailPct = 0;
      if (ratioData !== null) {
        const checkPct = isLong ? ratioData.shortAccount * 100 : ratioData.longAccount * 100;
        retailPct = checkPct;
        retailOk = checkPct >= 55;
      }

      let whaleOk = false;
      let whalePct = 0;
      if (whaleData !== null) {
        const checkPct = isLong ? whaleData.longAccount * 100 : whaleData.shortAccount * 100;
        whalePct = checkPct;
        whaleOk = checkPct >= 53;
      }

      if (ratioData !== null && whaleData !== null) {
        if (whaleOk && retailOk) {
          flowScore = 1.5;
          signalMetrics.lsFlow = 'LS_GOLD';
          flowReasons.push(`Đồng thuận tuyệt đối (Gold Setup): Cá voi ${isLong ? 'Long' : 'Short'} ${whalePct.toFixed(1)}% >= 53% & Retail ${isLong ? 'Short' : 'Long'} ${retailPct.toFixed(1)}% >= 55% (+1.5đ)`);
        } else if (whaleOk || retailOk) {
          flowScore = 0.5;
          signalMetrics.lsFlow = 'LS_PARTIAL';
          flowReasons.push(`Đồng thuận một phần: Cá voi ${whaleOk ? 'đạt' : 'không đạt'} (${whalePct.toFixed(1)}%), Retail ${retailOk ? 'đạt' : 'không đạt'} (${retailPct.toFixed(1)}%) (+0.5đ)`);
        } else {
          signalMetrics.lsFlow = 'LS_DIVERGENCE';
          flowReasons.push(`Không đồng thuận hoặc phân kỳ: Cá voi ${whalePct.toFixed(1)}%, Retail ${retailPct.toFixed(1)}% (+0đ)`);
        }
      } else {
        signalMetrics.lsFlow = 'LS_NEUTRAL';
        if (ratioData === null) flowReasons.push(`Lỗi tải dữ liệu Retail`);
        if (whaleData === null) flowReasons.push(`Lỗi tải dữ liệu Cá voi`);
        flowReasons.push(`(+0đ)`);
      }
      signalMetrics.whaleLongRatio = whalePct ? Number(whalePct.toFixed(1)) : null;
      signalMetrics.retailLongRatio = retailPct ? Number(retailPct.toFixed(1)) : null;
    } catch (e) {
      flowReasons.push(`Lỗi hệ thống khi check dòng tiền (${e.message}) (+0đ)`);
    }

    score += flowScore;
    reasons.push(`[Tương quan dòng tiền L/S] ${flowReasons.join(' | ')}`);

    // 5. Tiêu chí 5: Phân hạng Vốn hóa (Tối đa +1.0đ: Top 30 Blue Chip +1.0đ, Top 31-150 +0.5đ, ngoài Top 150 +0đ)
    try {
      const topSymbols = await checkAndUpdateMarketCapCache();
      const rank = topSymbols.indexOf(sig369.symbol.toUpperCase());
      if (rank !== -1) {
        if (rank < 30) {
          score += 1.0;
          reasons.push(`[Vốn hóa] Top 30 Blue Chip (Rank ${rank + 1}): Thanh khoản cực dày (+1.0)`);
        } else {
          score += 0.5;
          reasons.push(`[Vốn hóa] Top 31-150 Mid Cap (Rank ${rank + 1}): Thanh khoản ổn định (+0.5)`);
        }
      } else {
        reasons.push(`[Vốn hóa] Ngoài Top 150 (Rank > 150): Low Cap/Thanh khoản mỏng (+0)`);
      }
    } catch (e) {
      reasons.push(`[Vốn hóa] Lỗi kiểm tra vốn hóa (+0)`);
    }

    // 6. Tiêu chí 6: Trùng cản Price Action (Swing S/R) (Tối đa +1đ: 0.4đ H4 và 0.6đ D1)
    let paScore = 0;
    const paReasons = [];

    if (step > 0 && targetLevel > 0) {
      const maxDev = 0.15 * step;
      const isLong = direction === 'LONG';

      // 6.1 & 6.2 Kiểm tra cản H4 (0.4đ) & D1 (0.6đ) song song để tối ưu tốc độ
      let h4Candles = [];
      let d1Candles = [];
      try {
        const [resH4, resD1] = await Promise.all([
          fetchH4Historical(sig369.symbol).catch(() => []),
          fetchD1Historical(sig369.symbol).catch(() => [])
        ]);
        h4Candles = resH4 || [];
        d1Candles = resD1 || [];
      } catch (err) {
        log.warn(`[Confluence Scorer] Lỗi fetch song song H4/D1 cho ${sig369.symbol}: ${err.message}`);
      }

      // 6.1 Phân tích cản H4
      let matchesH4 = [];
      if (h4Candles.length > 0) {
        const { highs: h4Highs, lows: h4Lows } = findSwingPoints(h4Candles, 4, 4);
        const searchListH4 = isLong ? h4Lows : h4Highs;
        matchesH4 = searchListH4.filter(price => Math.abs(price - targetLevel) <= maxDev);
        if (matchesH4.length >= 2) {
          paScore += 0.4;
          paReasons.push(`H4: ${matchesH4.length} cản cũ (+0.4đ)`);
        } else {
          paReasons.push(`H4: chỉ có ${matchesH4.length} cản cũ (+0đ)`);
        }
      } else {
        paReasons.push(`H4: thiếu nến (+0đ)`);
      }

      // 6.2 Phân tích cản D1
      let matchesD1 = [];
      if (d1Candles.length > 0) {
        const { highs: d1Highs, lows: d1Lows } = findSwingPoints(d1Candles, 3, 3);
        const searchListD1 = isLong ? d1Lows : d1Highs;
        matchesD1 = searchListD1.filter(price => Math.abs(price - targetLevel) <= maxDev);
        if (matchesD1.length >= 1) {
          paScore += 0.6;
          paReasons.push(`D1: ${matchesD1.length} cản cũ (+0.6đ)`);
        } else {
          paReasons.push(`D1: không cản (+0đ)`);
        }
      } else {
        paReasons.push(`D1: thiếu nến (+0đ)`);
      }

      // Ghi nhận signalMetrics cho Tiêu chí 6: Price Action S/R
      const h4MatchesCount = matchesH4.length;
      const d1MatchesCount = matchesD1.length;
      signalMetrics.h4SrCount = h4MatchesCount;
      signalMetrics.d1SrCount = d1MatchesCount;

      const totalSr = h4MatchesCount + d1MatchesCount;
      if (totalSr >= 4) signalMetrics.priceAction = 'PA_4_LEVELS';
      else if (totalSr === 3) signalMetrics.priceAction = 'PA_3_LEVELS';
      else if (totalSr === 2) signalMetrics.priceAction = 'PA_2_LEVELS';
      else if (totalSr === 1) signalMetrics.priceAction = 'PA_1_LEVEL';
      else signalMetrics.priceAction = 'PA_0_LEVEL';

      if (d1MatchesCount >= 1) signalMetrics.srQuality = 'SR_DAILY_D1_INCLUDED';
      else if (h4MatchesCount >= 1) signalMetrics.srQuality = 'SR_H4_ONLY';
      else signalMetrics.srQuality = 'SR_NONE';
    } else {
      paReasons.push(`Thiếu dữ liệu Step hoặc TargetLevel (+0đ)`);
    }

    score += paScore;
    reasons.push(`[Price Action S/R] ${paReasons.join(' | ')}`);

    // 7. Tiêu chí 7: Tỷ lệ vị thế Long/Short của Cá voi (Đã gộp vào Tiêu chí 4 - Tương quan dòng tiền)
    reasons.push(`[Cá voi L/S] Đã gộp vào Tiêu chí 4 (+0)`);

    // 8. Tiêu chí 8: Biến động Open Interest H1 (4h qua) (Tối đa +0.5đ: hạ nhiệt +0.5đ, ổn định +0.3đ, tăng mạnh +0đ)
    const oiData = await fetchOpenInterestHistory(sig369.symbol, '1h', 5);
    if (oiData !== null && oiData.length >= 5) {
      const latestOI = oiData[oiData.length - 1].oi;
      const prevOI = oiData[0].oi; // 4 giờ trước

      if (prevOI > 0) {
        const oiChangePct = ((latestOI - prevOI) / prevOI) * 100;
        signalMetrics.oiChangePct = Number(oiChangePct.toFixed(2));
        if (oiChangePct <= -2.0) {
          score += 0.5;
          signalMetrics.oiState = 'OI_COOLING';
          reasons.push(`[OI H1] Hạ nhiệt vị thế: Lượng OI giảm ${oiChangePct.toFixed(2)}% <= -2% (+0.5)`);
        } else if (oiChangePct <= 3.0) {
          score += 0.3;
          signalMetrics.oiState = 'OI_STABLE';
          reasons.push(`[OI H1] Dòng tiền ổn định: Lượng OI thay đổi ${oiChangePct.toFixed(2)}% (+0.3)`);
        } else {
          signalMetrics.oiState = 'OI_SURGE';
          reasons.push(`[OI H1] Đòn bẩy tăng mạnh (Nóng): Lượng OI tăng ${oiChangePct.toFixed(2)}% >= +3% (+0)`);
        }
      } else {
        reasons.push(`[OI H1] Lượng OI cơ sở bằng 0 (+0)`);
      }
    } else {
      reasons.push(`[OI H1] Không lấy được lịch sử Open Interest (+0)`);
    }

    // 9. Tiêu chí 9: Động lượng Khối lượng Giao dịch (VSA Volume Surge) (Tối đa +1.0đ)
    let volSurgeScore = 0;
    const volSurgeReasons = [];
    if (h1Candles && h1Candles.length >= 25) {
      const lastH1 = h1Candles[h1Candles.length - 1];
      const recent24 = h1Candles.slice(-25, -1);
      const avgVol = recent24.reduce((sum, c) => sum + c.volume, 0) / 24;

      if (avgVol > 0) {
        const ratio = lastH1.volume / avgVol;
        signalMetrics.volumeRatio = Number(ratio.toFixed(2));
        if (ratio >= 1.5) {
          volSurgeScore = 1.0;
          signalMetrics.volumeState = 'VOL_SURGE';
          volSurgeReasons.push(`Volume bùng nổ (Dòng tiền dội vào): ${lastH1.volume.toFixed(0)} >= ${(avgVol * 1.5).toFixed(0)} (${ratio.toFixed(2)}x) (+1.0đ)`);
        } else if (ratio >= 1.0) {
          volSurgeScore = 0.5;
          signalMetrics.volumeState = 'VOL_STABLE';
          volSurgeReasons.push(`Volume ổn định: ${lastH1.volume.toFixed(0)} >= ${avgVol.toFixed(0)} (${ratio.toFixed(2)}x) (+0.5đ)`);
        } else {
          volSurgeScore = 0.3;
          signalMetrics.volumeState = 'VOL_DRY';
          volSurgeReasons.push(`Volume cạn kiệt: ${lastH1.volume.toFixed(0)} < ${avgVol.toFixed(0)} (${ratio.toFixed(2)}x) (+0.3đ)`);
        }
      } else {
        volSurgeReasons.push(`Lượng Volume trung bình bằng 0 (+0đ)`);
      }
    } else {
      volSurgeReasons.push(`Chưa đủ dữ liệu nến H1 để tính Volume trung bình (+0đ)`);
    }

    // 9.2 Kiểm tra Đột biến Volume 3 nến H1 gần nhất so với 24 nến H1 trước đó (gấp >= 2.5x)
    if (h1Data && h1Data.length >= 27) {
      const last3 = h1Data.slice(-3);
      const base24 = h1Data.slice(-27, -3);
      const avgBaseVol = base24.reduce((sum, c) => sum + c.volume, 0) / 24;
      const recentMaxVol = Math.max(...last3.map(c => c.volume));
      const recentAvgVol = last3.reduce((sum, c) => sum + c.volume, 0) / 3;

      if (avgBaseVol > 0) {
        const maxRatio = recentMaxVol / avgBaseVol;
        const avgRatio = recentAvgVol / avgBaseVol;
        if (maxRatio >= 2.5 || avgRatio >= 2.0) {
          isH1VolSurge = true;
          signalMetrics.h1VolumeBurst = 'H1_VOL_BURST_DANGER';
          volSurgeReasons.push(`🚨 Đột biến Volume 3 H1 gần nhất (${recentMaxVol.toFixed(0)} gấp ${maxRatio.toFixed(2)}x TB 24 nến): Nguy cơ bão xả/bơm mạnh → Chuyển Watchlist Retest`);
        }
      }
    }

    score += volSurgeScore;
    reasons.push(`[Động lượng Volume] ${volSurgeReasons.join(' | ')}`);

    // 10. Tiêu chí 10: Tỷ lệ Funding Rate (Funding Rate Squeeze) (Tối đa +1.0đ)
    let fundingScore = 0;
    const fundingReasons = [];
    try {
      const fundingRate = await fetchFundingRate(sig369.symbol);
      if (fundingRate !== null) {
        const fundingPct = fundingRate * 100;
        signalMetrics.fundingRate = Number(fundingPct.toFixed(4));
        const isLong = direction === 'LONG';

        if (isLong) {
          if (fundingPct <= -0.02) {
            fundingScore = 1.0;
            signalMetrics.fundingState = 'FUNDING_SQUEEZE';
            fundingReasons.push(`Short Crowded (Squeeze): Funding Rate ${fundingPct.toFixed(4)}% <= -0.02% (+1.0đ)`);
          } else if (fundingPct <= 0.03) {
            fundingScore = 0.5;
            signalMetrics.fundingState = 'FUNDING_NORMAL';
            fundingReasons.push(`Bình thường: Funding Rate ${fundingPct.toFixed(4)}% (+0.5đ)`);
          } else {
            signalMetrics.fundingState = 'FUNDING_DANGER';
            fundingReasons.push(`Long đu bám (Nóng): Funding Rate ${fundingPct.toFixed(4)}% > 0.03% (+0đ)`);
          }
        } else {
          // SHORT
          if (fundingPct >= 0.05) {
            fundingScore = 1.0;
            signalMetrics.fundingState = 'FUNDING_SQUEEZE';
            fundingReasons.push(`Long Crowded (Squeeze): Funding Rate ${fundingPct.toFixed(4)}% >= 0.05% (+1.0đ)`);
          } else if (fundingPct >= -0.01) {
            fundingScore = 0.5;
            signalMetrics.fundingState = 'FUNDING_NORMAL';
            fundingReasons.push(`Bình thường: Funding Rate ${fundingPct.toFixed(4)}% (+0.5đ)`);
          } else {
            signalMetrics.fundingState = 'FUNDING_DANGER';
            fundingReasons.push(`Short đu bám (Nóng): Funding Rate ${fundingPct.toFixed(4)}% < -0.01% (+0đ)`);
          }
        }
      } else {
        fundingReasons.push(`Không lấy được Funding Rate (+0đ)`);
      }
    } catch (err) {
      fundingReasons.push(`Lỗi check: ${err.message} (+0đ)`);
    }
    score += fundingScore;
    reasons.push(`[Funding Rate] ${fundingReasons.join(' | ')}`);

    // 11. Tiêu chí 11: Chỉ số Xu hướng & Sóng BTC (Tối đa +1.0đ: thuận trend mạnh +1.0đ, đi ngang +0.5đ, ngược trend mạnh/bão +0đ)
    let btcScore = 0;
    const btcReasons = [];
    if (sig369.symbol.toUpperCase() === 'BTC') {
      btcScore = 1.0;
      signalMetrics.btcWave = 'BTC_ALIGNED';
      signalMetrics.btcStorm = 'BTC_STORM_NORMAL';
      btcReasons.push(`Chính là BTC (+1.0đ)`);
    } else {
      try {
        const btcState = await getCachedBtcState();
        if (!btcState) {
          btcReasons.push(`BTC: lỗi check (+0.5đ)`);
          btcScore = 0.5;
          signalMetrics.btcWave = 'BTC_NEUTRAL';
        } else if (btcState.isStorm) {
          signalMetrics.btcStorm = 'BTC_STORM_VOLATILE';
          const stormDir = btcState.btcStormDir || (btcState.btcM15ChangePct < 0 ? 'DUMP' : 'PUMP');
          signalMetrics.btcStormDir = stormDir;
          signalMetrics.btcM15Pct = btcState.btcM15Pct;
          if (isLong) {
            signalMetrics.btcWave = stormDir === 'PUMP' ? 'BTC_ALIGNED' : 'BTC_COUNTER';
            btcScore = stormDir === 'PUMP' ? 0.5 : 0;
            btcReasons.push(`BTC bão ${stormDir === 'PUMP' ? 'tăng' : 'xả'}: M15 biến động ${btcState.btcM15Pct.toFixed(2)}% (thay đổi ${btcState.btcM15ChangePct?.toFixed(2)}%) (+${btcScore.toFixed(1)}đ)`);
          } else {
            signalMetrics.btcWave = stormDir === 'DUMP' ? 'BTC_ALIGNED' : 'BTC_COUNTER';
            btcScore = stormDir === 'DUMP' ? 0.5 : 0;
            btcReasons.push(`BTC bão ${stormDir === 'DUMP' ? 'xả' : 'tăng'}: M15 biến động ${btcState.btcM15Pct.toFixed(2)}% (+${btcScore.toFixed(1)}đ)`);
          }
        } else if (!btcState.hasData) {
          btcReasons.push(`BTC: thiếu dữ liệu nến (+0.5đ)`);
          btcScore = 0.5;
          signalMetrics.btcWave = 'BTC_NEUTRAL';
        } else {
          signalMetrics.btcStorm = 'BTC_STORM_NORMAL';
          const {
            isBtcStrong, btcAdxText, bLow1, bLow2, bHigh1, bHigh2,
            isBtcHigherLow, isBtcLowerHigh, isBtcEmaBull, isBtcEmaBear,
            isLastH1Red, isLastH1Green, isLowerH1Close, isHigherH1Close,
            btcPrice, btcEma20, btcEma50, btcM15ChangePct,
            isBtcH4Bull, isBtcH4Bear, isBtcConfirmedBearTrend, isBtcConfirmedBullTrend
          } = btcState;

          if (isLong) {
            // Nguy cơ thực sự cho LONG: BTC xác nhận xu hướng giảm dứt khoát H1 hoặc xả dốc mạnh M15 (>= 0.8%)
            const isBtcSevereDump = (btcM15ChangePct != null && btcM15ChangePct <= -0.80);
            const isBtcTrueBear = isBtcConfirmedBearTrend || (btcPrice < btcEma50 && isBtcEmaBear && isBtcStrong && isLastH1Red && isLowerH1Close);

            if (isBtcSevereDump || isBtcTrueBear) {
              signalMetrics.btcWave = 'BTC_COUNTER';
              btcScore = 0;
              btcReasons.push(
                `BTC xác nhận xu hướng giảm H1 (${btcAdxText}): Giá $${btcPrice ? btcPrice.toFixed(0) : '?'} < EMA50 $${btcEma50 ? btcEma50.toFixed(0) : '?'}${isLastH1Red ? ' [H1 đỏ]' : ''} (+0đ)`
              );
            } else if (isBtcConfirmedBullTrend || (isBtcEmaBull && isBtcHigherLow && !isLastH1Red)) {
              btcScore = isBtcStrong ? 1.0 : 0.8;
              signalMetrics.btcWave = 'BTC_ALIGNED';
              btcReasons.push(
                `BTC thuận xu hướng tăng H1/H4 (${btcAdxText}): HL ($${bLow2.toFixed(1)} > $${bLow1.toFixed(1)}) & trên EMA20/50 (+${btcScore.toFixed(1)}đ)`
              );
            } else if (isBtcH4Bull) {
              // Xu hướng lớn H4 tăng, H1 chỉ đang có nhịp điều chỉnh lành mạnh về hỗ trợ -> Cơ hội Buy the Dip đón cản 369
              btcScore = 0.7;
              signalMetrics.btcWave = 'BTC_PULLBACK_HEALTHY';
              btcReasons.push(
                `BTC điều chỉnh lành mạnh trong xu hướng H4 tăng (${btcAdxText}): Cơ hội Buy the Dip cản 369 (+0.7đ)`
              );
            } else {
              // Đi ngang / Sideway biên hẹp quanh EMA20/50: Giao dịch tự do (BTC_NEUTRAL)
              btcScore = 0.5;
              signalMetrics.btcWave = 'BTC_NEUTRAL';
              const distFromEmaPct = btcEma20 ? (Math.abs(btcPrice - btcEma20) / btcEma20 * 100).toFixed(2) : '0';
              btcReasons.push(`BTC đi ngang/trung tính (${btcAdxText}, lệch EMA20 ${distFromEmaPct}%): Giao dịch tự do (+0.5đ)`);
            }
          } else { // SHORT
            // Nguy cơ thực sự cho SHORT: BTC xác nhận xu hướng tăng dứt khoát H1 hoặc bơm dốc mạnh M15 (>= 0.8%)
            const isBtcSeverePump = (btcM15ChangePct != null && btcM15ChangePct >= 0.80);
            const isBtcTrueBull = isBtcConfirmedBullTrend || (btcPrice > btcEma50 && isBtcEmaBull && isBtcStrong && isLastH1Green && isHigherH1Close);

            if (isBtcSeverePump || isBtcTrueBull) {
              signalMetrics.btcWave = 'BTC_COUNTER';
              btcScore = 0;
              btcReasons.push(
                `BTC xác nhận xu hướng tăng H1 (${btcAdxText}): Giá $${btcPrice ? btcPrice.toFixed(0) : '?'} > EMA50 $${btcEma50 ? btcEma50.toFixed(0) : '?'}${isLastH1Green ? ' [H1 xanh]' : ''} (+0đ)`
              );
            } else if (isBtcConfirmedBearTrend || (isBtcEmaBear && isBtcLowerHigh && !isLastH1Green)) {
              btcScore = isBtcStrong ? 1.0 : 0.8;
              signalMetrics.btcWave = 'BTC_ALIGNED';
              btcReasons.push(
                `BTC thuận xu hướng giảm H1/H4 (${btcAdxText}): LH ($${bHigh2.toFixed(1)} < $${bHigh1.toFixed(1)}) & dưới EMA20/50 (+${btcScore.toFixed(1)}đ)`
              );
            } else if (isBtcH4Bear) {
              // Xu hướng lớn H4 giảm, H1 chỉ đang có nhịp nảy kỹ thuật lên kháng cự -> Cơ hội Sell the Rally cản 369
              btcScore = 0.7;
              signalMetrics.btcWave = 'BTC_PULLBACK_HEALTHY';
              btcReasons.push(
                `BTC hồi phục kỹ thuật trong xu hướng H4 giảm (${btcAdxText}): Cơ hội Sell the Rally cản 369 (+0.7đ)`
              );
            } else {
              // Đi ngang / Sideway biên hẹp quanh EMA20/50: Giao dịch tự do (BTC_NEUTRAL)
              btcScore = 0.5;
              signalMetrics.btcWave = 'BTC_NEUTRAL';
              const distFromEmaPct = btcEma20 ? (Math.abs(btcPrice - btcEma20) / btcEma20 * 100).toFixed(2) : '0';
              btcReasons.push(`BTC đi ngang/trung tính (${btcAdxText}, lệch EMA20 ${distFromEmaPct}%): Giao dịch tự do (+0.5đ)`);
            }
          }
        }
      } catch (err) {
        btcScore = 0.5;
        signalMetrics.btcWave = 'BTC_NEUTRAL';
        btcReasons.push(`BTC: lỗi check (${err.message}) (+0.5đ)`);
      }
    }

    score += btcScore;
    reasons.push(`[Sóng BTC] ${btcReasons.join(' | ')}`);

  } catch (e) {
    log.warn(`[Confluence Scorer] Lỗi tính điểm cho ${sig369.symbol}: ${e.message}`);
    reasons.push(`[Confluence Scorer] Lỗi tính toán chỉ báo (+0)`);
  }

  const otherScore = Math.max(0, score - (volScore || 0));
  return {
    score,
    reasons,
    volScore: volScore || 0,
    isM15Volatile: isM15Volatile === true,
    isStagnant: isStagnant === true,
    isH1VolSurge: isH1VolSurge === true,
    otherScore,
    signalMetrics
  };
}

// ─── Format cho AI prompt ─────────────────────────────────────────────────────

function format369ForPrompt(signals369Map) {
  if (!signals369Map || !Object.keys(signals369Map).length) return '';

  const lines = ['\n[PHƯƠNG PHÁP 369 — Mốc phản ứng giá tháng]'];
  lines.push('Tín hiệu: giá từ mốc trên xuống mốc dưới → LONG | từ mốc dưới lên mốc trên → SHORT');
  lines.push('Quy tắc 3 lần: lần 1=strong(+2) | lần 2=medium(+1) | lần 3+=weak(+1)');
  lines.push('');

  for (const [sym, s] of Object.entries(signals369Map)) {
    if (!s.openPrice) continue;
    const fp = v => v >= 100 ? `$${v.toLocaleString('en-US')}` : `$${v}`;
    lines.push(`${sym} (${s.month}):`);
    lines.push(`  Nến H1 đầu tháng: Open=${fp(s.openPrice)} | Close=${fp(s.closePrice)} | Bước=${fp(s.step)}`);
    lines.push(`  Mốc bao quanh: Dưới=${fp(s.nearestBelow)} / Trên=${fp(s.nearestAbove)}`);
    if (s.signal === 'LONG' || s.signal === 'SHORT') {
      const lan = s.touchCount + 1;
      lines.push(`  → Tín hiệu: ${s.signal} lần ${lan} tại ${fp(s.targetLevel)} [${s.strength}]`);
    } else {
      lines.push(`  → Không có tín hiệu (giá đang giữa vùng hoặc chưa đủ điều kiện)`);
    }
  }

  return lines.join('\n');
}

function getLevelCache(forceRefresh = false) {
  const now = Date.now();
  const shouldRefresh = forceRefresh || Object.keys(_levelCache).length === 0 || (now - _lastLevelCacheRefreshTime > 15000);

  if (shouldRefresh && fs.existsSync(FILE_PATH)) {
    _lastLevelCacheRefreshTime = now;
    try {
      const content = fs.readFileSync(FILE_PATH, 'utf8');
      const data = JSON.parse(content);

      const refCache = data.h4Cache || {};
      const curYearStart = getYearStartMs();

      for (const [symbol, entry] of Object.entries(refCache)) {
        const isValid = entry.yearStart === curYearStart && !entry.failed;

        if (!isValid) continue;

        _h4RefCache[symbol] = entry;

        const { upperPrice, lowerPrice, step, decimals } = entry;
        const stream = require('./stream');
        const livePrice = stream.getMarkPrice ? stream.getMarkPrice(symbol) : null;
        const price = (livePrice && livePrice > 0) ? livePrice : entry.closePrice;
        const distTicks = Math.ceil(Math.max(
          Math.abs(upperPrice - price),
          Math.abs(lowerPrice - price),
        ) / step);
        const levelsRange = Math.max(LEVELS_RANGE, distTicks + 5);
        const grid = buildLevelGrid(upperPrice, lowerPrice, step, decimals, levelsRange);
        const longEntry  = grid.filter(l => l.type === 'tren' && l.value <= price).pop();
        const shortEntry = grid.find(l => l.type === 'duoi' && l.value > (longEntry ? longEntry.value : price));
        if (longEntry && shortEntry) {
          // Giữ lại lastSideOverride đã đặt từ overrideLevelLastSide (chống mất khóa Bounce/Pre-Fill Cancel)
    const prevOverride = _levelCache[symbol]?.lastSideOverride;
    _levelCache[symbol] = {
      longEntry: longEntry.value,
      shortEntry: shortEntry.value,
      step: step,
      ...(prevOverride ? { lastSideOverride: prevOverride } : {}),
    };
        }
      }
    } catch (err) {
      log.warn(`[369] Không thể pre-populate level cache: ${err.message}`);
    }
  }
  return _levelCache;
}

/**
 * Nạp nến H4 đầu năm hiện tại (01/01/YYYY 00:00 UTC) cho danh sách symbols vào cache.
 * - Đợi nến H4 đầu năm đóng hẳn lúc 04:00:15 UTC (11:00:15 VN ngày 01/01).
 * - Tái sử dụng 0-weight từ h4_history_cache.json và ghép 4 cây H1 (h1_history_cache.json + bot_new/data/h1_ref_cache.json).
 * - Phần còn thiếu tải batch kiểm soát (batch=6, delay=350ms, limit=1) và ghi đĩa gộp để chống nghẽn I/O & 418 ban.
 */
async function initH4Cache(symbols, opts = {}) {
  const nowDate = opts.now instanceof Date ? opts.now : new Date();
  const targetYearStart = typeof opts.yearStartMs === 'number' ? opts.yearStartMs : getYearStartMs(nowDate);
  const yearStr = String(new Date(targetYearStart).getUTCFullYear());
  const skipDisk = Boolean(opts.skipDisk);
  const batchSize = Number(opts.batchSize) > 0 ? Number(opts.batchSize) : 6;
  const batchDelayMs = typeof opts.batchDelayMs === 'number' ? opts.batchDelayMs : 350;

  if (!opts.allowUnclosed && !isH4YearCandleClosed(nowDate)) {
    log.system(`[369] initH4Cache: ⏳ Năm mới ${yearStr} vừa mở — đợi nến H4 đầu năm đóng cửa lúc 04:00:15 UTC (11:00:15 VN) trước khi nạp mốc cho ${symbols.length} coin.`);
    return { waiting: true, yearStart: targetYearStart, total: symbols.length, reusedFromCache: 0, fetchedRest: 0, failed: 0, remaining: symbols.length };
  }

  // Dọn RAM _h4RefCache của năm cũ nếu có
  for (const k of Object.keys(_h4RefCache)) {
    if (_h4RefCache[k]?.yearStart !== targetYearStart) delete _h4RefCache[k];
  }

  let fileData = {};
  const missing = [];
  if (!skipDisk && fs.existsSync(FILE_PATH)) {
    try {
      fileData = JSON.parse(fs.readFileSync(FILE_PATH, 'utf8'));
      const h4Cache = fileData.h4Cache || {};
      for (const sym of symbols) {
        if (h4Cache[sym] && h4Cache[sym].yearStart === targetYearStart) {
          _h4RefCache[sym] = h4Cache[sym];
        } else {
          missing.push(sym);
        }
      }
    } catch (_) {
      fileData = {};
      missing.push(...symbols);
    }
  } else {
    missing.push(...symbols);
  }

  if (missing.length === 0) {
    log.system(`[369] initH4Cache: Tất cả ${symbols.length} coin đã có nến H4 đầu năm ${yearStr} (0 REST calls).`);
    return { waiting: false, yearStart: targetYearStart, total: symbols.length, reusedFromCache: symbols.length, fetchedRest: 0, failed: 0, remaining: 0 };
  }

  if (!fileData.h4Cache || typeof fileData.h4Cache !== 'object') fileData.h4Cache = {};
  const flushH4Disk = () => {
    if (skipDisk) return;
    try {
      // Đọc merge lại stepSizes/leverageInfo mới nhất phòng trường hợp module khác vừa cập nhật
      let latest = fileData;
      if (fs.existsSync(FILE_PATH)) {
        try { latest = JSON.parse(fs.readFileSync(FILE_PATH, 'utf8')); } catch (_) {}
      }
      if (!latest.h4Cache || typeof latest.h4Cache !== 'object') latest.h4Cache = {};
      for (const [sym, entry] of Object.entries(_h4RefCache)) {
        if (entry && entry.yearStart === targetYearStart) {
          latest.h4Cache[sym] = entry;
        }
      }
      // Dọn entry năm cũ sau khi đã có đủ dữ liệu năm mới
      const newYearCount = Object.values(latest.h4Cache).filter(e => e?.yearStart === targetYearStart && !e.failed).length;
      if (newYearCount >= Math.min(20, Math.floor(symbols.length * 0.5))) {
        for (const sym of Object.keys(latest.h4Cache)) {
          if (latest.h4Cache[sym]?.yearStart !== targetYearStart) {
            delete latest.h4Cache[sym];
          }
        }
      }
      fs.writeFileSync(FILE_PATH, JSON.stringify(latest, null, 2), 'utf8');
    } catch (e) {
      log.warn(`[369] initH4Cache: Lỗi ghi gộp step_sizes.json: ${e.message}`);
    }
  };

  // Bước 1: Thử tái sử dụng 0-weight từ h4_history_cache / 4×H1 + bot_new/data/h1_ref_cache.json
  const botNewH1RefMap = opts.botNewH1RefMap || _loadBotNewH1RefMap(targetYearStart, true);
  let reusedLocal = 0;
  const needRest = [];
  for (const sym of missing) {
    const localCandle = tryBuildYearlyH4FromLocalCaches(sym, targetYearStart, { ...opts, botNewH1RefMap });
    if (localCandle) {
      const entry = _buildH4RefEntryFromCandle(localCandle, targetYearStart);
      _h4RefCache[sym] = entry;
      if (!skipDisk && localCandle._source !== 'h4_history_cache') {
        _injectCandleIntoH4HistCache(sym, localCandle, targetYearStart);
      }
      reusedLocal++;
    } else {
      needRest.push(sym);
    }
  }

  if (reusedLocal > 0) {
    flushH4Disk();
  }

  log.system(`[369] initH4Cache (${yearStr}): Tái sử dụng cục bộ ${reusedLocal} coin (0 weight) | Cần tải REST ${needRest.length}/${symbols.length} coin (batch=${batchSize}, delay=${batchDelayMs}ms)...`);

  let fetchedRest = 0;
  let failedPermanent = 0;
  let remainingTransient = 0;
  let dirtySinceFlush = 0;

  for (let i = 0; i < needRest.length; i += batchSize) {
    if (!opts.fetchKlines && isIpBanned()) {
      remainingTransient += (needRest.length - i);
      log.warn(`[369] initH4Cache: Tạm dừng do IP Ban Guard (đã xong ${fetchedRest}/${needRest.length}, sẽ tự nạp bù phần thiếu).`);
      break;
    }

    const batch = needRest.slice(i, i + batchSize);
    let hitBan418 = false;

    await Promise.all(batch.map(async (sym) => {
      try {
        const res = await fetchH4Reference(sym, {
          now: nowDate,
          yearStartMs: targetYearStart,
          skipDiskRead: true,
          skipDiskWrite: true,
          allowUnclosed: Boolean(opts.allowUnclosed),
          fetchKlines: opts.fetchKlines,
          botNewH1RefMap,
        });
        if (res && !res.failed) {
          fetchedRest++;
          dirtySinceFlush++;
        } else if (_h4RefCache[sym]?.failed) {
          failedPermanent++;
          dirtySinceFlush++;
        } else {
          remainingTransient++;
        }
      } catch (e) {
        log.warn(`[369] Lỗi init H4 cho ${sym}: ${e.message}`);
        if (e.message === 'IP_BANNED_418') {
          hitBan418 = true;
        }
        remainingTransient++;
      }
    }));

    if (dirtySinceFlush >= 30) {
      flushH4Disk();
      dirtySinceFlush = 0;
    }

    if (hitBan418) {
      remainingTransient += Math.max(0, needRest.length - (i + batchSize));
      log.error('[369] Bị ban IP 418 — dừng initH4Cache ngay.');
      break;
    }

    if (batchDelayMs > 0 && i + batchSize < needRest.length) {
      await new Promise(r => setTimeout(r, batchDelayMs));
    }
  }

  if (dirtySinceFlush > 0 || reusedLocal > 0) {
    flushH4Disk();
  }

  log.system(`[369] Hoàn tất initH4Cache (${yearStr}): Tái sử dụng ${reusedLocal} + Tải REST ${fetchedRest} | Không có nến 01/01: ${failedPermanent} | Lỗi tạm cần thử lại: ${remainingTransient}.`);
  return {
    waiting: false,
    yearStart: targetYearStart,
    total: symbols.length,
    reusedFromCache: (symbols.length - missing.length) + reusedLocal,
    fetchedRest,
    failed: failedPermanent,
    remaining: remainingTransient,
  };
}

/**
 * Tìm Đáy/Đỉnh sóng theo mô hình Williams Fractal chuẩn 5 nến trên bất kỳ khung thời gian nào (M5, M15, H1)
 * @param {Array} klines - Mảng nến (nến cuối cùng là nến đang chạy)
 * @param {boolean} isLong - True nếu tìm Swing Low (cho lệnh LONG), False nếu tìm Swing High (cho lệnh SHORT)
 * @returns {{ price: number, candleTime: number, idx: number }|null}
 */
function getRecentFractalSwing(klines, isLong) {
  if (!Array.isArray(klines) || klines.length < 6) return null;
  // Bỏ nến cuối cùng (nến đang hình thành chưa đóng cửa)
  const closed = klines.slice(0, -1);
  if (closed.length < 5) return null;

  // Mô hình Fractal 5 nến chuẩn Williams: Nến tâm idx so với 2 nến trước (idx-2, idx-1) và 2 nến sau (idx+1, idx+2)
  // Quét lùi từ nến đã đóng hoàn tất gần nhất (closed.length - 3) về trước
  for (let idx = closed.length - 3; idx >= 2; idx--) {
    const mid = closed[idx];
    const p2 = closed[idx - 2];
    const p1 = closed[idx - 1];
    const n1 = closed[idx + 1];
    const n2 = closed[idx + 2];

    if (isLong) {
      // Swing Low: Đáy nến tâm thấp hơn hoặc bằng 2 nến trước và 2 nến sau
      if (mid.low <= p2.low && mid.low <= p1.low && mid.low <= n1.low && mid.low <= n2.low) {
        return { price: mid.low, candleTime: mid.openTime, idx };
      }
    } else {
      // Swing High: Đỉnh nến tâm cao hơn hoặc bằng 2 nến trước và 2 nến sau
      if (mid.high >= p2.high && mid.high >= p1.high && mid.high >= n1.high && mid.high >= n2.high) {
        return { price: mid.high, candleTime: mid.openTime, idx };
      }
    }
  }
  return null;
}

/**
 * Tìm Đáy/Đỉnh sóng nhanh theo mô hình Fractal 3 nến (1 nến trước + nến tâm + 1 nến sau đã đóng).
 * Bỏ qua nến cuối cùng đang chạy để KHÔNG repaint; dùng ở vùng áp sát đích (>= 75% TP).
 * @param {Array} klines
 * @param {boolean} isLong
 * @returns {{ price: number, candleTime: number, idx: number }|null}
 */
function getRecentFastFractalSwing(klines, isLong) {
  if (!Array.isArray(klines) || klines.length < 4) return null;
  const closed = klines.slice(0, -1);
  if (closed.length < 3) return null;
  for (let idx = closed.length - 2; idx >= 1; idx--) {
    const mid = closed[idx];
    const p1 = closed[idx - 1];
    const n1 = closed[idx + 1];
    if (!mid || !p1 || !n1) continue;
    if (isLong) {
      if (mid.low <= p1.low && mid.low <= n1.low && (mid.low < p1.low || mid.low < n1.low)) {
        return { price: mid.low, candleTime: mid.openTime, idx };
      }
    } else {
      if (mid.high >= p1.high && mid.high >= n1.high && (mid.high > p1.high || mid.high > n1.high)) {
        return { price: mid.high, candleTime: mid.openTime, idx };
      }
    }
  }
  return null;
}

// Giữ getRecentM15FractalSwing để tương thích ngược 100%
const getRecentM15FractalSwing = getRecentFractalSwing;

module.exports = {
  get369Signal, get369SignalsForCoins, score369Method, format369ForPrompt,
  getLevelCache, overrideLevelLastSide, PROXIMITY_PCT, getDecimals, getStep,
  initH4Cache, getYearStartMs, getYearLabel, isH4YearCandleClosed, clearYearlyCaches, tryBuildYearlyH4FromLocalCaches,
  get YEAR_START_MS() { return getYearStartMs(); },
  fetchBinanceKlines, fetchH4Reference, buildLevelGrid,
  getGridStepPct, isGridWidthValid, isEligibleUniverseSymbol, GRID_MIN_PCT, GRID_MIN_PCT_TOP30, GRID_MIN_PCT_TOP100: GRID_MIN_PCT_TOP30, GRID_MAX_PCT, getMinGridPct, isTop100Symbol, isTop30Symbol, isTop50Symbol, getMarketCapRank,
  isSymbolInGridBlacklist, getGridBlacklistInfo, addToGridBlacklist, classifyCandleGeometry,
  getRecentFractalSwing,
  getRecentFastFractalSwing,
  getRecentM15FractalSwing,
  fetchH1Historical,
  fetchH4Historical,
  fetchD1Historical,
  findSwingPoints,
  calculateATR,
  CACHE_MAX_H1,
  CACHE_MAX_H4,
  CACHE_MAX_D1,
};
