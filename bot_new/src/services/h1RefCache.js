'use strict';

/**
 * h1RefCache.js — Quản lý và lưu trữ bền vững mốc nến H1 đầu tháng cho 400+ coin.
 *
 * Tính năng chính:
 * 1. Nạp và lưu đĩa data/h1_ref_cache.json (0ms khi restart bot).
 * 2. Tự động fetch song song (batch 15, delay 40ms) cho các coin chưa có cache.
 * 3. Pre-populate toàn bộ levelCache (_levelCache) cho PP369 trong 0ms.
 * 4. Tự động nhận diện thời điểm sang tháng mới:
 *    - Đợi nến H1 đầu tiên đóng lúc 01:00 UTC (08:00 VN ngày mùng 1).
 *    - Tự động làm mới cache và mốc cho toàn bộ 400+ coin.
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { log } = require('./logger');
const { isIpBanned } = require('./rateLimitGuard');

// Thư mục lưu cache chuẩn của bot-new (bot_new/data), có fallback đọc từ thư mục data dùng chung cũ nếu chưa có file
const BOT_NEW_DATA_DIR = path.resolve(__dirname, '../../data');
const LEGACY_SHARED_DATA_DIRS = [
  path.resolve(process.cwd(), 'data'),
  path.resolve(__dirname, '../../../data'),
];
const DATA_DIR = BOT_NEW_DATA_DIR;
const H1_REF_CACHE_FILE = path.join(DATA_DIR, 'h1_ref_cache.json');

const LEVELS_RANGE = 6;
// Đệm an toàn 15 giây sau 01:00:00 UTC (08:00:15 VN) để chắc chắn Binance đã chốt xong nến H1 đầu tháng
const H1_CLOSE_BUFFER_MS = 15_000;
const RETRY_INCOMPLETE_COOLDOWN_MS = 2 * 60_000; // Nếu có coin lỗi mạng/429 lúc 08:00, tự động thử lại sau 2 phút

function monthStartMs(date = new Date()) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function monthLabel(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function isH1CandleClosed(date = new Date()) {
  const startMs = monthStartMs(date);
  // Nến H1 đầu tháng (00:00–01:00 UTC) đóng hẳn sau 1 giờ + đệm an toàn 15 giây (01:00:15 UTC = 08:00:15 VN)
  return (date.getTime() - startMs) >= (3_600_000 + H1_CLOSE_BUFFER_MS);
}

function getBaseUnit(price) {
  if (price >= 10000) return 1000;
  if (price >= 1000)  return 100;
  if (price >= 100)   return 10;
  if (price >= 10)    return 1;
  if (price >= 1)     return 0.1;
  if (price >= 0.2)   return 0.01;
  if (price >= 0.02)  return 0.001;
  if (price >= 0.002) return 0.0001;
  return 0.00001;
}

function getStep(price) {
  const unit = getBaseUnit(price);
  return Math.round(3 * unit * 1e8) / 1e8;
}

function getDecimals(price) {
  if (price >= 100)  return 2;
  if (price >= 10)   return 3;
  if (price >= 1)    return 4;
  if (price >= 0.2)  return 4;
  if (price >= 0.1)  return 5;
  if (price >= 0.02) return 5;
  if (price >= 0.01) return 6;
  return 8;
}

function buildLevelGrid(upperPrice, lowerPrice, step, decimals, levelsRange = LEVELS_RANGE) {
  const grid = [];
  for (let i = -levelsRange; i <= levelsRange; i++) {
    const offset = i * step;
    grid.push({
      value: parseFloat((upperPrice + offset).toFixed(decimals)),
      type:  'tren',
      tier:  i,
    });
    grid.push({
      value: parseFloat((lowerPrice + offset).toFixed(decimals)),
      type:  'duoi',
      tier:  i,
    });
  }
  grid.sort((a, b) => a.value - b.value || (a.type === 'tren' ? -1 : 1));
  return grid.filter((v, i, arr) =>
    i === 0 || !(v.value === arr[i - 1].value && v.type === arr[i - 1].type)
  );
}

// Bộ nhớ cache RAM
let _h1RefCache = {};
let _lastMonthProcessed = null;
let _lastWaitingMonthLogged = null;
let _lastIncompleteRetryAt = 0;
let _isTransitionRunning = false;

function _findReadableCacheFile() {
  if (fs.existsSync(H1_REF_CACHE_FILE)) return H1_REF_CACHE_FILE;
  for (const dir of LEGACY_SHARED_DATA_DIRS) {
    const f = path.join(dir, 'h1_ref_cache.json');
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function loadH1RefCache() {
  try {
    const fileToRead = _findReadableCacheFile();
    if (fileToRead) {
      const raw = JSON.parse(fs.readFileSync(fileToRead, 'utf8'));
      if (raw && typeof raw === 'object') {
        _h1RefCache = raw.items || raw;
        _lastMonthProcessed = raw.monthStart || null;
        return _h1RefCache;
      }
    }
  } catch (err) {
    log.warn(`[H1RefCache] Không đọc được cache file ${H1_REF_CACHE_FILE}: ${err.message}`);
  }
  _h1RefCache = {};
  return _h1RefCache;
}

function saveH1RefCache(monthStart, nowDate = new Date()) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const payload = {
      monthStart: monthStart || monthStartMs(nowDate),
      monthLabel: monthLabel(nowDate),
      updatedAt: nowDate.toISOString(),
      count: Object.keys(_h1RefCache).length,
      items: _h1RefCache
    };
    fs.writeFileSync(H1_REF_CACHE_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    log.warn(`[H1RefCache] Lỗi ghi file cache ${H1_REF_CACHE_FILE}: ${err.message}`);
  }
}

/**
 * Fetch 1 nến H1 đầu tháng từ Binance Futures (có bảo vệ isIpBanned)
 */
async function fetchBinanceH1Candle(symbol, startTimeMs) {
  if (isIpBanned()) return null;
  const url = 'https://fapi.binance.com/fapi/v1/klines';
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const params = { symbol: `${cleanSym}USDT`, interval: '1h', startTime: startTimeMs, limit: 1 };

  for (let attempt = 0; attempt < 3; attempt++) {
    if (isIpBanned()) return null;
    try {
      const res = await axios.get(url, { params, timeout: 8000 });
      if (res.data && res.data.length > 0) {
        const c = res.data[0];
        return {
          openTime: c[0],
          open: parseFloat(c[1]),
          high: parseFloat(c[2]),
          low: parseFloat(c[3]),
          close: parseFloat(c[4]),
          closeTime: c[6],
        };
      }
      return null;
    } catch (err) {
      if (isIpBanned() || err?.response?.status === 418 || err?.response?.status === 429) {
        return null;
      }
      if (attempt === 2) return null;
      await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  return null;
}

/**
 * Xóa bỏ mọi entry thuộc tháng cũ khỏi RAM cache để tuyệt đối không dùng nhầm mốc tháng cũ
 */
function pruneStaleMonthEntries(currentMonthStart) {
  let pruned = 0;
  for (const sym of Object.keys(_h1RefCache)) {
    const item = _h1RefCache[sym];
    if (!item || item.monthStart !== currentMonthStart || item.isClosed !== true) {
      delete _h1RefCache[sym];
      pruned++;
    }
  }
  return pruned;
}

/**
 * Tái sử dụng nến H1 đầu tháng đã đóng từ file đĩa dùng chung data/h1_history_cache.json của bot-h4
 * thông qua Streaming Byte-Index (~0.3ms, 0 Binance REST weight, 0-OOM).
 */
function tryReadClosedH1FromSharedDisk(symbol, currentMonthStart, opts = {}) {
  try {
    if (typeof opts.sharedH1Lookup === 'function') {
      const c = opts.sharedH1Lookup(symbol, currentMonthStart);
      if (c && Number(c.openTime ?? c.t) === currentMonthStart && Number(c.open ?? c.o) > 0 && Number(c.close ?? c.c) > 0) {
        return {
          openTime: currentMonthStart,
          open: Number(c.open ?? c.o),
          high: Number(c.high ?? c.h ?? Math.max(Number(c.open ?? c.o), Number(c.close ?? c.c))),
          low: Number(c.low ?? c.l ?? Math.min(Number(c.open ?? c.o), Number(c.close ?? c.c))),
          close: Number(c.close ?? c.c),
          closeTime: currentMonthStart + 3_600_000 - 1,
        };
      }
      return null;
    }
    const candleCache = require('./candleCache');
    if (!candleCache || typeof candleCache.readSymbolFromDiskIndex !== 'function' || !candleCache.SHARED_DATA_DIR) {
      return null;
    }
    const h1DiskFile = path.join(candleCache.SHARED_DATA_DIR, 'h1_history_cache.json');
    const diskEntry = candleCache.readSymbolFromDiskIndex(h1DiskFile, symbol, 300);
    const candles = diskEntry?.candles;
    if (!Array.isArray(candles) || candles.length === 0) return null;
    const match = candles.find(c => Number(c?.openTime ?? c?.t) === currentMonthStart);
    if (!match) return null;
    const open = Number(match.open ?? match.o);
    const close = Number(match.close ?? match.c);
    if (!Number.isFinite(open) || open <= 0 || !Number.isFinite(close) || close <= 0) return null;
    return {
      openTime: currentMonthStart,
      open,
      high: Number.isFinite(Number(match.high ?? match.h)) ? Number(match.high ?? match.h) : Math.max(open, close),
      low: Number.isFinite(Number(match.low ?? match.l)) ? Number(match.low ?? match.l) : Math.min(open, close),
      close,
      closeTime: currentMonthStart + 3_600_000 - 1,
    };
  } catch (_) {
    return null;
  }
}

/**
 * Khởi tạo và nạp cache nến H1 đầu tháng cho toàn bộ danh sách symbols.
 * TUYỆT ĐỐI KHÔNG fetch hoặc khóa cứng nến H1 đang mở (trước 01:00:15 UTC / 08:00:15 VN ngày mùng 1).
 * Ưu tiên tái sử dụng nến H1 từ data/h1_history_cache.json của bot-h4 (0 weight) trước khi gọi Binance REST.
 */
async function initH1RefCache(symbols = [], forceRefresh = false, opts = {}) {
  const nowDate = opts.now instanceof Date ? opts.now : new Date();
  const skipDisk = Boolean(opts.skipDisk);
  const fetchFn = typeof opts.fetchCandle === 'function' ? opts.fetchCandle : fetchBinanceH1Candle;
  const batchSize = Number(opts.batchSize) > 0 ? Number(opts.batchSize) : 8;
  const batchDelayMs = typeof opts.batchDelayMs === 'number' ? opts.batchDelayMs : 200;

  if (!skipDisk && !forceRefresh && Object.keys(_h1RefCache).length === 0) {
    loadH1RefCache();
  }

  const currentMonthStart = monthStartMs(nowDate);
  const currentMonthStr = monthLabel(nowDate);
  const isClosed = isH1CandleClosed(nowDate);

  // Chặn tuyệt đối khung 00:00:00–01:00:15 UTC (07:00:00–08:00:15 VN ngày mùng 1):
  // Nến H1 đầu tháng CHƯA ĐÓNG -> không lưu giá close đang chạy vào cache!
  if (!isClosed) {
    const pruned = pruneStaleMonthEntries(currentMonthStart);
    if (_lastWaitingMonthLogged !== currentMonthStart) {
      _lastWaitingMonthLogged = currentMonthStart;
      log.system(`[H1RefCache] ⏳ Tháng mới ${currentMonthStr} vừa mở — đang đợi nến H1 đầu tháng đóng hẳn lúc 01:00:15 UTC (08:00:15 VN) trước khi nạp Open/Close cho ${symbols.length} coin${pruned > 0 ? ` (đã dọn ${pruned} mốc tháng cũ)` : ''}.`);
    }
    return _h1RefCache;
  }

  // Nếu forceRefresh hoặc còn rác tháng cũ/nến chưa đóng -> dọn sạch trước khi nạp tháng mới
  if (forceRefresh) {
    _h1RefCache = {};
  } else {
    pruneStaleMonthEntries(currentMonthStart);
  }

  const missing = [];
  for (const sym of symbols) {
    const cached = _h1RefCache[sym];
    const isValidCurrent = cached && cached.monthStart === currentMonthStart && cached.isClosed === true && cached.openPrice > 0 && cached.closePrice > 0;
    if (forceRefresh || !isValidCurrent) {
      missing.push(sym);
    }
  }

  if (missing.length === 0) {
    _lastMonthProcessed = currentMonthStart;
    log.system(`[H1RefCache] ✓ Đã sẵn sàng mốc H1 đầu tháng (${currentMonthStr}) cho ${symbols.length} coin (0 REST API calls).`);
    return _h1RefCache;
  }

  // Tầng tái sử dụng 0-weight: kiểm tra nến H1 đầu tháng đã có sẵn trong data/h1_history_cache.json của bot-h4
  let reusedFromShared = 0;
  const needRest = [];
  const allowSharedReuse = opts.reuseSharedH1 !== false && (!skipDisk || typeof opts.sharedH1Lookup === 'function');
  for (const sym of missing) {
    const sharedCandle = allowSharedReuse ? tryReadClosedH1FromSharedDisk(sym, currentMonthStart, opts) : null;
    if (sharedCandle && nowDate.getTime() >= sharedCandle.closeTime) {
      const openPrice  = sharedCandle.open;
      const closePrice = sharedCandle.close;
      const step       = getStep(openPrice);
      const decimals   = getDecimals(openPrice);
      const upperPrice = Math.max(openPrice, closePrice);
      const lowerPrice = Math.min(openPrice, closePrice);
      _h1RefCache[sym] = {
        monthStart: currentMonthStart,
        monthLabel: currentMonthStr,
        openPrice,
        closePrice,
        highPrice: Number.isFinite(sharedCandle.high) ? sharedCandle.high : upperPrice,
        lowPrice: Number.isFinite(sharedCandle.low) ? sharedCandle.low : lowerPrice,
        step,
        decimals,
        upperPrice,
        lowerPrice,
        candleOpenTime: sharedCandle.openTime ?? currentMonthStart,
        isClosed: true,
        source: 'shared_h1_history',
      };
      reusedFromShared++;
    } else {
      needRest.push(sym);
    }
  }

  log.system(`[H1RefCache] Đang cập nhật mốc Open/Close H1 tháng ${currentMonthStr}: tái sử dụng từ đĩa chung ${reusedFromShared} coin (0 weight) | tải REST ${needRest.length}/${symbols.length} coin...`);

  let updatedCount = reusedFromShared;
  const failedSymbols = [];

  for (let i = 0; i < needRest.length; i += batchSize) {
    if (!opts.fetchCandle && isIpBanned()) {
      failedSymbols.push(...needRest.slice(i));
      log.warn(`[H1RefCache] Tạm dừng nạp H1 do IP Ban Guard (${updatedCount}/${missing.length} xong, sẽ tự động nạp bù phần còn lại).`);
      break;
    }

    const batch = needRest.slice(i, i + batchSize);
    await Promise.all(batch.map(async sym => {
      try {
        const candle = await fetchFn(sym, currentMonthStart);
        if (
          candle &&
          Number.isFinite(candle.open) && candle.open > 0 &&
          Number.isFinite(candle.close) && candle.close > 0 &&
          (!candle.closeTime || nowDate.getTime() >= candle.closeTime)
        ) {
          const openPrice  = candle.open;
          const closePrice = candle.close;
          const step       = getStep(openPrice);
          const decimals   = getDecimals(openPrice);
          const upperPrice = Math.max(openPrice, closePrice);
          const lowerPrice = Math.min(openPrice, closePrice);

          _h1RefCache[sym] = {
            monthStart: currentMonthStart,
            monthLabel: currentMonthStr,
            openPrice,
            closePrice,
            highPrice: Number.isFinite(candle.high) ? candle.high : upperPrice,
            lowPrice: Number.isFinite(candle.low) ? candle.low : lowerPrice,
            step,
            decimals,
            upperPrice,
            lowerPrice,
            candleOpenTime: candle.openTime ?? currentMonthStart,
            isClosed: true,
          };
          updatedCount++;
        } else {
          failedSymbols.push(sym);
        }
      } catch (e) {
        failedSymbols.push(sym);
        log.warn(`[H1RefCache] Lỗi nạp nến H1 cho ${sym}: ${e.message}`);
      }
    }));

    if (batchDelayMs > 0 && i + batchSize < needRest.length) {
      await new Promise(r => setTimeout(r, batchDelayMs));
    }
  }

  if (!skipDisk && Object.keys(_h1RefCache).length > 0) {
    saveH1RefCache(currentMonthStart, nowDate);
  }

  if (failedSymbols.length === 0) {
    _lastMonthProcessed = currentMonthStart;
    _lastIncompleteRetryAt = 0;
  } else {
    // Còn coin thiếu/lỗi (VD: coin mới delist hoặc timeout mạng) -> ghi nhận thời điểm để tự thử lại phần thiếu sau 2 phút
    _lastIncompleteRetryAt = nowDate.getTime();
    if (updatedCount > 0) {
      // Đã xóa tháng cũ & nạp được nhóm hợp lệ -> đánh dấu đã qua bước rollover đầu để lần sau chỉ nạp bù nhóm thiếu (không quét lại toàn bộ 450+ coin)
      _lastMonthProcessed = currentMonthStart;
    }
  }

  log.system(`[H1RefCache] ✓ Hoàn tất nạp mốc H1 tháng ${currentMonthStr}: ${Object.keys(_h1RefCache).length}/${symbols.length} coin hợp lệ${failedSymbols.length > 0 ? ` (còn thiếu ${failedSymbols.length} coin, sẽ tự thử lại sau 2p)` : ' (100%)'}.`);
  return _h1RefCache;
}

/**
 * Pre-populate các mốc 369 (longEntry, shortEntry, step) cho levelCache.
 * CHỈ nạp các coin có mốc H1 ĐÃ ĐÓNG của đúng tháng hiện tại (tránh dùng nhầm mốc tháng cũ).
 */
function prePopulateLevelCache(symbols = [], priceMap = {}, opts = {}) {
  const nowDate = opts.now instanceof Date ? opts.now : new Date();
  const currentMonthStart = monthStartMs(nowDate);
  const { setLevelCacheEntry } = require('../pp369/core');
  let populatedCount = 0;

  if (!isH1CandleClosed(nowDate)) {
    return 0;
  }

  for (const sym of symbols) {
    const entry = _h1RefCache[sym];
    if (!entry || entry.monthStart !== currentMonthStart || entry.isClosed !== true) continue;

    const livePrice = priceMap[sym]?.price || priceMap[sym] || entry.closePrice;
    if (!livePrice || isNaN(livePrice) || livePrice <= 0) continue;

    const effectiveStep = getStep(livePrice);
    const effectiveDecimals = getDecimals(livePrice);

    const distTicks = Math.ceil(Math.max(
      Math.abs(entry.upperPrice - livePrice),
      Math.abs(entry.lowerPrice - livePrice)
    ) / effectiveStep);
    const levelsRange = Math.max(LEVELS_RANGE, distTicks + 5);

    const grid = buildLevelGrid(entry.upperPrice, entry.lowerPrice, effectiveStep, effectiveDecimals, levelsRange);
    // Đồng bộ chính xác với pp369/core.js: longEntry < livePrice (tren), shortEntry > livePrice (duoi)
    const longEntry = grid.filter(l => l.type === 'tren' && l.value < livePrice).pop();
    const shortEntry = grid.find(l => l.type === 'duoi' && l.value > livePrice);

    if (longEntry && shortEntry) {
      if (typeof setLevelCacheEntry === 'function') {
        setLevelCacheEntry(sym, {
          longEntry: longEntry.value,
          shortEntry: shortEntry.value,
          step: effectiveStep,
          monthStart: currentMonthStart,
        });
      }
      populatedCount++;
    }
  }

  return populatedCount;
}

/**
 * Kiểm tra xem có cần chuyển giao sang tháng mới (hoặc nạp bù coin còn thiếu sau khi nến H1 đóng) không.
 * - Trước 01:00:15 UTC (08:00:15 VN ngày mùng 1): dọn sạch mốc tháng cũ trên RAM và chờ nến H1 đóng.
 * - Sau 01:00:15 UTC: dọn sạch _h1Cache/_levelCache/_h1MonthCache trong core.js, nạp lại toàn bộ mốc H1 tháng mới và dựng lại lưới.
 */
async function checkMonthTransition(symbols = [], priceMap = {}, opts = {}) {
  if (_isTransitionRunning) return { transitioned: false, busy: true };
  const nowDate = opts.now instanceof Date ? opts.now : new Date();
  const currentMonth = monthStartMs(nowDate);
  const currentMonthStr = monthLabel(nowDate);
  const core = require('../pp369/core');

  // 1. Đang ở khung 00:00:00–01:00:15 UTC (07:00:00–08:00:15 VN ngày mùng 1) -> chờ nến H1 đóng
  if (!isH1CandleClosed(nowDate)) {
    const hasStaleItems = Object.values(_h1RefCache).some(e => e && e.monthStart !== currentMonth);
    const shouldLogWait = _lastWaitingMonthLogged !== currentMonth;
    if (hasStaleItems || shouldLogWait) {
      _h1RefCache = {};
      if (typeof core.clearMonthlyCaches === 'function') {
        core.clearMonthlyCaches();
      }
      if (shouldLogWait) {
        _lastWaitingMonthLogged = currentMonth;
        log.system(`[H1RefCache] 🗓️ Đã bước sang tháng mới ${currentMonthStr} — đã xóa mốc tháng cũ và chờ nến H1 đầu tháng đóng lúc 01:00:15 UTC (08:00:15 VN).`);
      }
    }
    return { transitioned: false, waitingForH1Close: true, monthLabel: currentMonthStr };
  }

  // 2. Sau 01:00:15 UTC: kiểm tra thực tế trạng thái cache (kể cả khi bot vừa restart trong khung 07:00–08:00 VN!)
  const isFirstRollover = _lastMonthProcessed !== currentMonth;
  const missingCurrent = (symbols || []).filter(sym => {
    const e = _h1RefCache[sym];
    return !e || e.monthStart !== currentMonth || e.isClosed !== true;
  });

  if (!isFirstRollover && missingCurrent.length === 0) {
    return { transitioned: false, monthLabel: currentMonthStr };
  }

  // Nếu vừa thử gần đây và bị thiếu/lỗi mạng -> tôn trọng cooldown 2 phút trước khi thử lại (tránh spam Binance mỗi 30s)
  if (_lastIncompleteRetryAt > 0 && (nowDate.getTime() - _lastIncompleteRetryAt) < RETRY_INCOMPLETE_COOLDOWN_MS) {
    return { transitioned: false, retryCooldown: true, missingCount: missingCurrent.length, monthLabel: currentMonthStr };
  }

  _isTransitionRunning = true;
  try {
    if (isFirstRollover) {
      log.system(`[H1RefCache] 🗓️ Phát hiện sang tháng mới (${currentMonthStr}) và nến H1 đầu tháng đã đóng! Đang làm mới toàn bộ mốc Open/Close cho ${symbols.length} coin...`);
      if (typeof core.clearMonthlyCaches === 'function') {
        core.clearMonthlyCaches();
      }
    } else {
      log.system(`[H1RefCache] ♻️ Đang nạp bù mốc H1 tháng ${currentMonthStr} cho ${missingCurrent.length} coin còn thiếu...`);
    }

    await initH1RefCache(symbols, isFirstRollover, opts);
    const populatedCount = prePopulateLevelCache(symbols, priceMap, opts);

    const readyCount = (symbols || []).filter(sym => {
      const e = _h1RefCache[sym];
      return e && e.monthStart === currentMonth && e.isClosed === true;
    }).length;
    const stillMissing = Math.max(0, (symbols || []).length - readyCount);

    if (isFirstRollover) {
      log.system(`[H1RefCache] ✓ Chuyển giao tháng mới ${currentMonthStr} hoàn tất: ${readyCount}/${symbols.length} coin đã cập nhật Open/Close mới (đã dựng lưới ${populatedCount} coin).`);
    }
    return {
      transitioned: true,
      isFullRollover: isFirstRollover,
      monthLabel: currentMonthStr,
      readyCount,
      populatedCount,
      missingCount: stillMissing,
      totalCount: symbols.length,
    };
  } finally {
    _isTransitionRunning = false;
  }
}

function getH1RefCache() {
  return _h1RefCache;
}

function _resetH1RefCacheForTest(state = {}) {
  _h1RefCache = state.items ? { ...state.items } : {};
  _lastMonthProcessed = state.lastMonthProcessed ?? null;
  _lastWaitingMonthLogged = state.lastWaitingMonthLogged ?? null;
  _lastIncompleteRetryAt = state.lastIncompleteRetryAt ?? 0;
  _isTransitionRunning = false;
}

module.exports = {
  initH1RefCache,
  loadH1RefCache,
  saveH1RefCache,
  prePopulateLevelCache,
  checkMonthTransition,
  pruneStaleMonthEntries,
  getH1RefCache,
  monthStartMs,
  monthLabel,
  isH1CandleClosed,
  H1_CLOSE_BUFFER_MS,
  getStep,
  getDecimals,
  buildLevelGrid,
  _resetH1RefCacheForTest
};
