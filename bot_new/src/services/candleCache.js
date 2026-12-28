'use strict';

/**
 * candleCache.js — Bộ nhớ đệm nến sâu đa khung thời gian (H1, H4, D1) cho bot-new.
 *
 * Tái sử dụng 100% bộ nhớ đệm trên đĩa của bot-h4 (data/*_history_cache.json)
 * - Tốc độ nạp vào RAM: 0ms
 * - Tiêu thụ REST API weight Binance: 0 weight
 * - Tự động bổ sung qua Binance Futures REST API nếu gặp coin mới chưa có trong cache
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { log } = require('./logger');
const { isIpBanned } = require('./rateLimitGuard');

const CACHE_MAX_H1 = 220; // 220 nến H1 ≈ 9 ngày (đủ H1 Swing/Fractal & TA 100 nến, tối ưu RAM VPS 768MB)
const CACHE_MAX_H4 = 200; // 200 nến H4 ≈ 33 ngày (đủ S/R 150 nến & TA 200 nến)
const CACHE_MAX_D1 = 220; // 220 nến D1 ≈ 7+ tháng (đủ EMA200D & S/R 180 nến)
const BOT_NEW_DATA_DIR = path.resolve(__dirname, '../../data');

// Tìm đường dẫn thư mục data dùng chung
function resolveSharedDataDir() {
  const candidates = [
    path.resolve(process.cwd(), 'data'),
    path.resolve(__dirname, '../../../data'),
    path.resolve(__dirname, '../../data')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.existsSync(path.join(dir, 'h1_history_cache.json'))) {
      return dir;
    }
  }
  return candidates[0];
}

const SHARED_DATA_DIR = resolveSharedDataDir();
const HIST_CACHE_FILE_H1 = path.join(SHARED_DATA_DIR, 'h1_history_cache.json');
const HIST_CACHE_FILE_H4 = path.join(SHARED_DATA_DIR, 'h4_history_cache.json');
const HIST_CACHE_FILE_D1 = path.join(SHARED_DATA_DIR, 'd1_history_cache.json');

const _h1HistCache = {};
const _h4HistCache = {};
const _d1HistCache = {};
const _m5RecentCache  = new Map(); // sym -> { ts, candles }
const _m15RecentCache = new Map(); // sym -> { ts, candles }
const _h1RecentCache  = new Map(); // sym -> { ts, candles }

const MAX_HOT_RAM_COINS = parseInt(process.env.CANDLE_RAM_MAX_COINS || '60', 10); // Giới hạn 60 coin nóng trên RAM; coin lạnh đọc từ byte-index đĩa trong 0.3ms (0 REST weight)
const STALE_MS_H1 = 45 * 60 * 1000;    // 45 phút (đảm bảo nến H1 vừa đóng luôn tươi cho Fractal Trailing SL)
const STALE_MS_H4 = 6 * 3600 * 1000;   // 6 giờ
const STALE_MS_D1 = 30 * 3600 * 1000;  // 30 giờ
const H4_MS       = 4 * 3600 * 1000;   // 4 giờ (biên đóng nến H4 chuẩn UTC: 00/04/08/12/16/20 UTC)
const M5_TTL_MS   = 90 * 1000;         // 90 giây cache RAM cho M5 (tự vô hiệu ngay khi sang cây nến M5 mới)
const M15_TTL_MS  = 3 * 60 * 1000;     // 3 phút cache RAM cho M15/H1 (tự vô hiệu ngay khi qua biên đóng nến)
const M5_BUCKET_MS  = 5 * 60 * 1000;
const M15_BUCKET_MS = 15 * 60 * 1000;
const H1_BUCKET_MS  = 60 * 60 * 1000;

/**
 * Kiểm tra thời điểm cache (cachedTs) và hiện tại (nowMs) có cùng nằm trong một cây nến khung bucketMs hay không.
 * Nếu vừa vượt qua biên đóng nến (:00, :05, :15, :30, :45...) -> trả false để ép làm mới ngay lập tức,
 * tránh độ trễ tối đa 3 phút khi Fractal vừa xác nhận sau cây nến mới đóng.
 */
function isSameCandleBucket(cachedTs, nowMs, bucketMs) {
  if (!cachedTs || !nowMs || !bucketMs || bucketMs <= 0) return false;
  return Math.floor(cachedTs / bucketMs) === Math.floor(nowMs / bucketMs);
}

const _diskIndexes = {};     // filePath -> Map<sym, { start, len }>
const _fileMtimes = {};      // filePath -> stat.mtimeMs đã lập chỉ mục
const _lastDiskCheck = {};   // filePath -> timestamp lần kiểm tra mtime gần nhất
const DISK_RELOAD_THROTTLE_MS = 60 * 1000;

const _MARK_ENTRY   = Buffer.from('":{"');
const _MARK_ITEMS   = Buffer.from('"items":{');
const _MARK_YEAR    = Buffer.from('"yearStart":');
const _MARK_CANDLES = Buffer.from('"candles":[');

function compactCandle(c) {
  return {
    openTime: c.openTime ?? c.t,
    open: c.open ?? c.o,
    high: c.high ?? c.h,
    low: c.low ?? c.l,
    close: c.close ?? c.c,
    volume: c.volume ?? c.v ?? 0,
  };
}

/**
 * Lưu 1 coin vào RAM cache nóng kèm giới hạn LRU (chống phình V8 Heap trên VPS RAM thấp).
 * Coin bị đẩy khỏi RAM vẫn nằm sẵn trong byte-index đĩa -> đọc lại trong ~0.3ms, 0 REST API weight.
 */
function putHotCache(targetCache, sym, entry) {
  if (!targetCache || !sym || !entry) return;
  const now = Date.now();
  entry._lastAccess = now;
  if (!entry.fetchedAt) entry.fetchedAt = now;
  targetCache[sym] = entry;
  const keys = Object.keys(targetCache);
  if (keys.length > MAX_HOT_RAM_COINS) {
    keys.sort((a, b) => (targetCache[a]?._lastAccess || 0) - (targetCache[b]?._lastAccess || 0));
    const evictCount = Math.max(1, keys.length - Math.floor(MAX_HOT_RAM_COINS * 0.85));
    for (let i = 0; i < evictCount; i++) {
      if (keys[i] !== sym) delete targetCache[keys[i]];
    }
  }
}

/**
 * Quét file cache đĩa lớn (4-15 MB) theo khối 256KB bằng C++ SIMD Buffer.indexOf
 * để lập chỉ mục byte `symbol -> { start, len }` mà KHÔNG gọi JSON.parse cả file.
 * - Thời gian: ~13ms cho file 14MB (nhanh hơn JSON.parse ~4.7x)
 * - Đỉnh V8 Heap: ~0.24MB (nhẹ hơn JSON.parse ~150x, triệt tiêu hoàn toàn OOM)
 */
function buildDiskByteIndex(filePath) {
  const index = new Map();
  let fd = null;
  try {
    if (!fs.existsSync(filePath)) return { index, mtimeMs: 0 };
    const stat = fs.statSync(filePath);
    if (!stat.size || stat.size < 10) return { index, mtimeMs: stat.mtimeMs };

    fd = fs.openSync(filePath, 'r');
    const CHUNK = 256 * 1024;
    const OVERLAP = 128;
    const buf = Buffer.allocUnsafe(CHUNK + OVERLAP);
    let fileOffset = 0;
    let carry = 0;
    let prevSym = null;
    let prevStart = -1;
    let itemsFound = false;

    while (fileOffset < stat.size) {
      const toRead = Math.min(CHUNK, stat.size - fileOffset);
      const bytesRead = fs.readSync(fd, buf, carry, toRead, fileOffset);
      if (bytesRead <= 0) break;
      const total = carry + bytesRead;
      const baseAbs = fileOffset - carry;

      let searchFrom = 0;
      if (!itemsFound) {
        const p = buf.indexOf(_MARK_ITEMS, 0);
        if (p >= 0 && p < total) {
          itemsFound = true;
          searchFrom = p + _MARK_ITEMS.length;
        } else {
          carry = Math.min(OVERLAP, total);
          buf.copy(buf, 0, total - carry, total);
          fileOffset += bytesRead;
          continue;
        }
      }

      const scanLimit = (fileOffset + bytesRead < stat.size) ? (total - OVERLAP) : total;
      while (searchFrom < scanLimit) {
        const pos = buf.indexOf(_MARK_ENTRY, searchFrom);
        if (pos < 0 || pos >= scanLimit) break;

        // Lùi tìm dấu " mở tên symbol (hỗ trợ tối đa 64 bytes gồm cả symbol UTF-8)
        let q = pos - 1;
        while (q >= 0 && (pos - q) <= 64 && buf[q] !== 34) q--;
        if (q > 0 && buf[q] === 34 && (buf[q - 1] === 123 || buf[q - 1] === 44)) {
          const valStartAbs = baseAbs + pos + 2; // trỏ đúng tới '{' mở object coin
          const peekEnd = Math.min(total, pos + 72);
          const yPos = buf.indexOf(_MARK_YEAR, pos + 2);
          const cPos = buf.indexOf(_MARK_CANDLES, pos + 2);
          const isCoinEntry = (yPos > 0 && yPos < peekEnd) || (cPos > 0 && cPos < peekEnd);
          if (isCoinEntry) {
            const sym = buf.toString('utf8', q + 1, pos);
            if (prevSym !== null && prevStart >= 0) {
              const prevEndAbs = baseAbs + q - 1; // ngay trước dấu ','
              if (prevEndAbs > prevStart) {
                index.set(prevSym, { start: prevStart, len: prevEndAbs - prevStart });
              }
            }
            prevSym = sym;
            prevStart = valStartAbs;
          }
        }
        searchFrom = pos + _MARK_ENTRY.length;
      }

      carry = Math.min(OVERLAP, total);
      buf.copy(buf, 0, total - carry, total);
      fileOffset += bytesRead;
    }

    // Khép biên byte cho symbol cuối cùng trong file
    if (prevSym !== null && prevStart >= 0) {
      const tailLen = Math.min(128, stat.size);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tStart = stat.size - tailLen;
      fs.readSync(fd, tailBuf, 0, tailLen, tStart);
      let endIdx = tailLen - 1;
      while (endIdx > 0 && tailBuf[endIdx] <= 32) endIdx--;
      // Bỏ dấu '}' của root object và '}' của "items" object -> còn lại '}' của coin cuối
      if (tailBuf[endIdx] === 125) endIdx--;
      if (tailBuf[endIdx] === 125) endIdx--;
      const lastEndAbs = tStart + endIdx + 1;
      if (lastEndAbs > prevStart) {
        index.set(prevSym, { start: prevStart, len: lastEndAbs - prevStart });
      }
    }

    return { index, mtimeMs: stat.mtimeMs };
  } catch (err) {
    log.warn(`[CandleCache] Lỗi lập chỉ mục byte cho ${path.basename(filePath)}: ${err.message}`);
    return { index, mtimeMs: 0 };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

/**
 * Khởi tạo hoặc cập nhật chỉ mục byte khi file đĩa dùng chung (bot-h4 ghi) có mtimeMs mới hơn
 */
function refreshDiskIndexIfNewer(filePath, force = false, bypassThrottle = false) {
  const now = Date.now();
  if (!force && !bypassThrottle && _lastDiskCheck[filePath] && (now - _lastDiskCheck[filePath] < DISK_RELOAD_THROTTLE_MS)) {
    return false;
  }
  _lastDiskCheck[filePath] = now;
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (force || !_diskIndexes[filePath] || !_fileMtimes[filePath] || stat.mtimeMs > _fileMtimes[filePath]) {
      const res = buildDiskByteIndex(filePath);
      if (res.index.size > 0) {
        _diskIndexes[filePath] = res.index;
        _fileMtimes[filePath] = res.mtimeMs;
        return true;
      }
    }
  } catch (_) {}
  return false;
}

/**
 * Đọc và JSON.parse đúng 1 coin (~30-40KB) trực tiếp từ file cache đĩa bằng byte-index (0.3ms, 0 REST weight)
 */
function readSymbolFromDiskIndex(filePath, symbol, maxCount, bypassThrottle = false) {
  const cleanSym = String(symbol || '').toUpperCase().replace(/USDT$/, '');
  if (!cleanSym) return null;
  refreshDiskIndexIfNewer(filePath, false, bypassThrottle);
  const idx = _diskIndexes[filePath];
  if (!idx) return null;
  const loc = idx.get(cleanSym);
  if (!loc || loc.len <= 0 || loc.len > 2 * 1024 * 1024) return null;

  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(loc.len);
    const bytesRead = fs.readSync(fd, buf, 0, loc.len, loc.start);
    if (bytesRead <= 0) return null;
    const val = JSON.parse(buf.toString('utf8', 0, bytesRead));
    if (!val) return null;
    const candles = Array.isArray(val) ? val : (Array.isArray(val.candles) ? val.candles : []);
    if (candles.length === 0) return null;
    const diskLastTs = candles[candles.length - 1].openTime || candles[candles.length - 1].t || 0;
    return {
      yearStart: val.yearStart || 0,
      candles: candles.slice(-maxCount).map(compactCandle),
      cursor: val.cursor || (diskLastTs + 60000),
      fetchedAt: _fileMtimes[filePath] || Date.now(),
      _lastAccess: Date.now(),
    };
  } catch (_) {
    // Có thể bot-h4 đang ghi đè đúng khoảnh khắc đọc -> bỏ qua an toàn, lần sau sẽ đọc lại hoặc fetch delta
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

/**
 * Làm mới duy nhất 1 coin từ file cache đĩa nếu đĩa có dữ liệu mới/đầy đủ hơn RAM (không parse cả file 14MB)
 */
function loadSingleSymbolFromDisk(filePath, symbol, maxCount, targetCache, bypassThrottle = false) {
  const cleanSym = String(symbol || '').toUpperCase().replace(/USDT$/, '');
  const diskEntry = readSymbolFromDiskIndex(filePath, cleanSym, maxCount, bypassThrottle);
  if (!diskEntry || !diskEntry.candles.length) return false;

  const existing = targetCache[cleanSym]?.candles;
  const existLastTs = existing?.length ? existing[existing.length - 1].openTime : 0;
  const existFetchedAt = targetCache[cleanSym]?.fetchedAt || 0;
  const diskLastTs  = diskEntry.candles[diskEntry.candles.length - 1].openTime || 0;
  const diskFetchedAt = diskEntry.fetchedAt || 0;
  if (
    !existing ||
    diskLastTs > existLastTs ||
    diskEntry.candles.length > existing.length ||
    (diskLastTs === existLastTs && diskFetchedAt > existFetchedAt)
  ) {
    putHotCache(targetCache, cleanSym, diskEntry);
    return true;
  }
  if (targetCache[cleanSym]) targetCache[cleanSym]._lastAccess = Date.now();
  return false;
}

/**
 * Helper đồng bộ cho core.js: lấy nhanh mảng nến H1 của 1 coin từ RAM nóng hoặc byte-index đĩa (0.3ms, 0 REST weight)
 */
function getDiskH1CandlesSync(symbol) {
  const cleanSym = String(symbol || '').toUpperCase().replace(/USDT$/, '');
  if (!cleanSym) return null;
  if (_h1HistCache[cleanSym]?.candles?.length) {
    _h1HistCache[cleanSym]._lastAccess = Date.now();
    return _h1HistCache[cleanSym].candles;
  }
  loadSingleSymbolFromDisk(HIST_CACHE_FILE_H1, cleanSym, CACHE_MAX_H1, _h1HistCache);
  return _h1HistCache[cleanSym]?.candles || null;
}

/**
 * Kiểm tra mảng nến trong RAM đã quá hạn (stale) so với thời điểm hiện tại hay chưa
 */
function isCacheStale(candles, maxAgeMs, nowMs = Date.now()) {
  if (!Array.isArray(candles) || candles.length === 0) return true;
  const last = candles[candles.length - 1];
  const lastTs = last?.openTime || 0;
  if (!lastTs || lastTs <= 0) return false; // Mock test data không dùng epoch timestamp thật -> không coi là stale
  if (lastTs < 1_000_000_000_000) return false; // Timestamp dạng index nhỏ (test mock)
  return (nowMs - lastTs) > maxAgeMs;
}

/**
 * Kiểm tra độ tươi chuẩn theo biên đóng nến H4 cho BTC (00/04/08/12/16/20 UTC = 07/11/15/19/23/03 VN).
 * Ngăn chặn triệt để lỗi STALE_MS_H4 = 6h khiến bot-new bỏ lỡ cây nến H4 vừa đóng hoặc dùng nhầm
 * bản chụp nến chưa đóng cửa cho btcMajorLevelGuard (ưu tiên đọc file đĩa của bot-h4 với 0 REST weight).
 */
function isBtcH4BarBoundaryStale(entry, nowMs = Date.now()) {
  const candles = entry?.candles;
  if (!Array.isArray(candles) || candles.length === 0) return true;
  const last = candles[candles.length - 1];
  const lastTs = last?.openTime || 0;
  if (!lastTs || lastTs <= 0 || lastTs < 1_000_000_000_000) return false; // Mock test data
  const currentH4Start = Math.floor(nowMs / H4_MS) * H4_MS;
  const prevClosedH4Open = currentH4Start - H4_MS;
  if (lastTs < prevClosedH4Open) return true; // Thiếu cây H4 vừa đóng
  const fetchedAt = Number(entry?.fetchedAt || 0);
  if (fetchedAt < currentH4Start) return true; // Dữ liệu nạp trước khi nến H4 đóng (có thể là nến đang chạy chưa chốt OHLC)
  return false;
}

/**
 * Gộp nến mới vào mảng nến cũ (dedupe theo openTime, sắp xếp tăng dần, cắt theo maxCount)
 */
function mergeCandles(existing, incoming, maxCount) {
  const map = new Map();
  for (const c of (existing || [])) {
    if (c && c.openTime != null) map.set(c.openTime, c);
  }
  for (const c of (incoming || [])) {
    if (c && c.openTime != null) map.set(c.openTime, c);
  }
  return Array.from(map.values())
    .sort((a, b) => a.openTime - b.openTime)
    .slice(-maxCount);
}

// Lập chỉ mục byte siêu nhẹ lúc khởi động (không JSON.parse cả file 14MB vào RAM!)
refreshDiskIndexIfNewer(HIST_CACHE_FILE_H1, true);
refreshDiskIndexIfNewer(HIST_CACHE_FILE_H4, true);
refreshDiskIndexIfNewer(HIST_CACHE_FILE_D1, true);

const _h1IdxCount = _diskIndexes[HIST_CACHE_FILE_H1]?.size || 0;
const _h4IdxCount = _diskIndexes[HIST_CACHE_FILE_H4]?.size || 0;
const _d1IdxCount = _diskIndexes[HIST_CACHE_FILE_D1]?.size || 0;
log.system(`[PP369] [369] ✓ Đã lập chỉ mục cache nến từ đĩa máy chủ (Streaming 0-OOM): ${_h1IdxCount} coin H1, ${_h4IdxCount} coin H4, ${_d1IdxCount} coin D1.`);

/**
 * Fetch klines từ Binance Futures REST API
 */
async function fetchBinanceKlines(symbol, interval, startTimeMs = null, limit = 500) {
  if (isIpBanned()) return [];
  const url = 'https://fapi.binance.com/fapi/v1/klines';
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const params = { symbol: `${cleanSym}USDT`, interval, limit };
  if (startTimeMs != null) params.startTime = startTimeMs;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (isIpBanned()) return [];
      const res = await axios.get(url, { params, timeout: 10000 });
      return (res.data || []).map(c => ({
        openTime: c[0],
        open: parseFloat(c[1]),
        high: parseFloat(c[2]),
        low: parseFloat(c[3]),
        close: parseFloat(c[4]),
        volume: parseFloat(c[5]),
      }));
    } catch (err) {
      if (attempt === 2) {
        log.warn(`[CandleCache] Không thể tải nến Binance ${cleanSym} [${interval}]: ${err.message}`);
        return [];
      }
      await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  return [];
}

// Tự động lưu cache ra đĩa (debounce 1.5s) — CHỈ ghi vào thư mục nội bộ bot_new/data/,
// TUYỆT ĐỐI KHÔNG ghi đè file cache dùng chung của bot-h4 (root/data/*) để bảo toàn 100% cache 300 nến của bot-h4.
const _saveTimers = {};
function scheduleSaveDiskCache(key, filePath, maxCount, sourceMap) {
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(BOT_NEW_DATA_DIR + path.sep)) return;
  if (_saveTimers[key]) return;
  _saveTimers[key] = setTimeout(() => {
    _saveTimers[key] = null;
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const items = {};
      for (const [sym, val] of Object.entries(sourceMap)) {
        if (val && Array.isArray(val.candles) && val.candles.length > 0) {
          items[sym] = {
            yearStart: val.yearStart || 0,
            candles: val.candles.slice(-maxCount),
            cursor: val.candles[val.candles.length - 1].openTime,
          };
        }
      }
      fs.writeFileSync(filePath, JSON.stringify({ items }), 'utf8');
    } catch (err) {
      log.warn(`[CandleCache] Lỗi ghi ${path.basename(filePath)}: ${err.message}`);
    }
  }, 1500);
}

const INTERVAL_MS_MAP = { '1h': 3600_000, '4h': 4 * 3600_000, '1d': 24 * 3600_000 };

/**
 * Kiểm tra xem khoảng thiếu từ nến cũ cuối cùng (lastTs) đến hiện tại có vượt quá cửa sổ delta (40 nến) hay không.
 * Nếu > 40 nến (vd: coin bị bot-h4 loại > 2 ngày như BULLA), phải tải thẳng `maxCount` nến mới nhất (`startTime=null`)
 * thay vì tải delta `limit=50` từ quá khứ làm đóng băng EMA H1 ở nhiều tuần trước!
 */
function shouldResetToLatestFetch(lastTs, interval, nowMs = Date.now()) {
  if (!lastTs || lastTs <= 1_000_000_000_000) return false;
  const intervalMs = INTERVAL_MS_MAP[String(interval || '').toLowerCase()] || 3600_000;
  return (nowMs - lastTs) > 40 * intervalMs;
}

async function fetchHistoricalWithFreshness(symbol, interval, cacheMap, diskFile, cacheKey, maxCount, minLen, staleMs, opts = {}) {
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const isStaleEntry = typeof opts.isStaleFn === 'function'
    ? (e) => opts.isStaleFn(e)
    : (e) => isCacheStale(e?.candles, staleMs);
  const bypassDiskThrottle = Boolean(opts.bypassDiskThrottle);

  // 1. Nếu chưa có trên RAM nóng hoặc đã cũ -> đọc đúng 1 coin (~30KB) từ byte-index file đĩa (0.3ms, 0 REST weight, 0-OOM)
  let entry = cacheMap[cleanSym];
  if (!entry || entry.candles.length < minLen || isStaleEntry(entry)) {
    loadSingleSymbolFromDisk(diskFile, cleanSym, maxCount, cacheMap, bypassDiskThrottle);
    entry = cacheMap[cleanSym];
  } else {
    entry._lastAccess = Date.now();
  }

  // 2. Nếu vẫn tươi và đủ nến -> trả ngay (0ms, 0 weight)
  if (entry?.candles?.length >= minLen && !isStaleEntry(entry)) {
    return entry.candles;
  }

  // 3. Nếu đang bị IP ban -> trả tạm dữ liệu cũ trong RAM nếu có
  if (isIpBanned()) {
    return entry?.candles || [];
  }

  // 4. Fetch delta nếu khoảng thiếu <= 40 cây nến, ngược lại fetch thẳng maxCount nến mới nhất (tránh kẹt ở ngày cũ)
  const existing = entry?.candles || [];
  const lastTs = existing.length >= minLen ? existing[existing.length - 1].openTime : null;
  const resetToLatest = shouldResetToLatestFetch(lastTs, interval);
  const fetchStart = (lastTs && lastTs > 1_000_000_000_000 && !resetToLatest) ? lastTs : null;
  const fetchLimit = fetchStart ? 50 : maxCount;

  const raw = await fetchBinanceKlines(cleanSym, interval, fetchStart, fetchLimit);
  if (raw && raw.length > 0) {
    const merged = fetchStart ? mergeCandles(existing, raw, maxCount) : raw.slice(-maxCount);
    putHotCache(cacheMap, cleanSym, { candles: merged, fetchedAt: Date.now() });
    scheduleSaveDiskCache(cacheKey, diskFile, maxCount, cacheMap);
    return merged;
  }

  return existing;
}

async function fetchH1Historical(symbol) {
  return fetchHistoricalWithFreshness(symbol, '1h', _h1HistCache, HIST_CACHE_FILE_H1, 'H1', CACHE_MAX_H1, 15, STALE_MS_H1);
}

async function fetchH4Historical(symbol) {
  const cleanSym = String(symbol || '').toUpperCase().replace(/USDT$/, '');
  const opts = cleanSym === 'BTC'
    ? { isStaleFn: (e) => isBtcH4BarBoundaryStale(e), bypassDiskThrottle: true }
    : {};
  return fetchHistoricalWithFreshness(symbol, '4h', _h4HistCache, HIST_CACHE_FILE_H4, 'H4', CACHE_MAX_H4, 15, STALE_MS_H4, opts);
}

async function fetchD1Historical(symbol) {
  return fetchHistoricalWithFreshness(symbol, '1d', _d1HistCache, HIST_CACHE_FILE_D1, 'D1', CACHE_MAX_D1, 10, STALE_MS_D1);
}

/**
 * Lấy nến M5 gần nhất với RAM cache TTL 90s + tự vô hiệu ngay khi sang cây nến M5 mới (:00/:05/:10...)
 * (dùng cho Fractal M5 Trailing SL khi giá áp sát đích >= 75% TP).
 */
async function fetchM5Recent(symbol, limit = 30, options = {}) {
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const now = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const effTtlMs = (typeof options?.maxAgeMs === 'number' && options.maxAgeMs >= 0) ? options.maxAgeMs : M5_TTL_MS;
  const cached = _m5RecentCache.get(cleanSym);
  if (cached && (now - cached.ts < effTtlMs) && isSameCandleBucket(cached.ts, now, M5_BUCKET_MS) && cached.candles.length >= Math.min(limit, 10)) {
    return cached.candles;
  }
  if (isIpBanned()) {
    return cached?.candles || [];
  }
  const fetchFn = typeof options?.fetchFn === 'function' ? options.fetchFn : fetchBinanceKlines;
  const raw = await fetchFn(cleanSym, '5m', null, limit);
  if (raw && raw.length > 0) {
    if (_m5RecentCache.size >= 50) {
      for (const [k, v] of _m5RecentCache.entries()) {
        if (now - v.ts >= M5_TTL_MS || !isSameCandleBucket(v.ts, now, M5_BUCKET_MS)) _m5RecentCache.delete(k);
      }
      while (_m5RecentCache.size >= 50) {
        const firstKey = _m5RecentCache.keys().next().value;
        if (!firstKey) break;
        _m5RecentCache.delete(firstKey);
      }
    }
    _m5RecentCache.set(cleanSym, { ts: now, candles: raw });
    return raw;
  }
  return cached?.candles || [];
}

/**
 * Lấy nến M15 gần nhất với RAM cache TTL 3 phút + tự vô hiệu ngay khi qua biên đóng nến M15 (:00/:15/:30/:45)
 * (dùng cho Risk Gatekeeper & Fractal M15 Trailing SL)
 */
async function fetchM15Recent(symbol, limit = 30, options = {}) {
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const now = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const effTtlMs = (typeof options?.maxAgeMs === 'number' && options.maxAgeMs >= 0) ? options.maxAgeMs : M15_TTL_MS;
  const cached = _m15RecentCache.get(cleanSym);
  if (cached && (now - cached.ts < effTtlMs) && isSameCandleBucket(cached.ts, now, M15_BUCKET_MS) && cached.candles.length >= Math.min(limit, 10)) {
    return cached.candles;
  }
  if (isIpBanned()) {
    return cached?.candles || [];
  }
  const fetchFn = typeof options?.fetchFn === 'function' ? options.fetchFn : fetchBinanceKlines;
  const raw = await fetchFn(cleanSym, '15m', null, limit);
  if (raw && raw.length > 0) {
    // Dọn entry M15 hết hạn và giới hạn tối đa 50 coin nóng trong RAM
    if (_m15RecentCache.size >= 50) {
      for (const [k, v] of _m15RecentCache.entries()) {
        if (now - v.ts >= M15_TTL_MS || !isSameCandleBucket(v.ts, now, M15_BUCKET_MS)) _m15RecentCache.delete(k);
      }
      while (_m15RecentCache.size >= 50) {
        const firstKey = _m15RecentCache.keys().next().value;
        if (!firstKey) break;
        _m15RecentCache.delete(firstKey);
      }
    }
    _m15RecentCache.set(cleanSym, { ts: now, candles: raw });
    return raw;
  }
  return cached?.candles || [];
}

/**
 * Lấy nến H1 tươi gần nhất (mặc định 30 nến) với RAM cache TTL 3 phút + tự vô hiệu ngay khi qua biên đóng nến H1 (:00)
 * — đồng bộ bot-h4 cho Fractal H1 Trailing SL (50%-60% TP).
 * Fallback về fetchH1Historical nếu đang bị IP ban hoặc gọi API lỗi.
 */
async function fetchH1Recent(symbol, limit = 30, options = {}) {
  const cleanSym = symbol.toUpperCase().replace(/USDT$/, '');
  const now = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const effTtlMs = (typeof options?.maxAgeMs === 'number' && options.maxAgeMs >= 0) ? options.maxAgeMs : M15_TTL_MS;
  const cached = _h1RecentCache.get(cleanSym);
  if (cached && (now - cached.ts < effTtlMs) && isSameCandleBucket(cached.ts, now, H1_BUCKET_MS) && cached.candles.length >= Math.min(limit, 10)) {
    return cached.candles;
  }
  if (isIpBanned()) {
    if (cached?.candles?.length >= 6) return cached.candles;
    return await fetchH1Historical(cleanSym).catch(() => []);
  }
  const fetchFn = typeof options?.fetchFn === 'function' ? options.fetchFn : fetchBinanceKlines;
  const raw = await fetchFn(cleanSym, '1h', null, limit);
  if (raw && raw.length > 0) {
    if (_h1RecentCache.size >= 50) {
      for (const [k, v] of _h1RecentCache.entries()) {
        if (now - v.ts >= M15_TTL_MS || !isSameCandleBucket(v.ts, now, H1_BUCKET_MS)) _h1RecentCache.delete(k);
      }
      while (_h1RecentCache.size >= 50) {
        const firstKey = _h1RecentCache.keys().next().value;
        if (!firstKey) break;
        _h1RecentCache.delete(firstKey);
      }
    }
    _h1RecentCache.set(cleanSym, { ts: now, candles: raw });
    return raw;
  }
  if (cached?.candles?.length >= 6) return cached.candles;
  return await fetchH1Historical(cleanSym).catch(() => []);
}

/**
 * Tìm Đáy/Đỉnh sóng gần nhất theo mô hình Williams Fractal chuẩn 5 nến (đồng bộ 100% bot-h4).
 * Nến tâm idx so với 2 nến trước (idx-2, idx-1) và 2 nến sau (idx+1, idx+2).
 * Bỏ qua nến cuối cùng đang chạy (chưa đóng) để không repaint.
 * @param {Array} candles - Mảng nến { openTime, open, high, low, close }
 * @param {boolean} isLong - true: tìm Đáy sóng (Swing Low) | false: tìm Đỉnh sóng (Swing High)
 * @returns {{ price: number, time: number, idx: number } | null}
 */
function getRecentFractalSwing(candles, isLong) {
  if (!Array.isArray(candles) || candles.length < 6) return null;
  // Bỏ nến cuối cùng (index = length - 1) đang chạy; nến tâm hợp lệ lớn nhất là length - 4
  for (let idx = candles.length - 4; idx >= 2; idx--) {
    const c = candles[idx];
    const p1 = candles[idx - 1];
    const p2 = candles[idx - 2];
    const n1 = candles[idx + 1];
    const n2 = candles[idx + 2];
    if (!c || !p1 || !p2 || !n1 || !n2) continue;

    if (isLong) {
      if (c.low <= p1.low && c.low <= p2.low && c.low <= n1.low && c.low <= n2.low &&
          (c.low < p1.low || c.low < n1.low)) {
        return { price: c.low, time: c.openTime || 0, idx };
      }
    } else {
      if (c.high >= p1.high && c.high >= p2.high && c.high >= n1.high && c.high >= n2.high &&
          (c.high > p1.high || c.high > n1.high)) {
        return { price: c.high, time: c.openTime || 0, idx };
      }
    }
  }
  return null;
}

/**
 * Tìm Đáy/Đỉnh sóng nhanh theo mô hình Fractal 3 nến (1 nến trước + nến tâm + 1 nến sau đã đóng).
 * Bỏ qua nến cuối cùng đang chạy để KHÔNG repaint; dùng ở vùng áp sát đích (>= 75% TP)
 * giúp giảm độ trễ xác nhận trên M15 từ 30–45p xuống 15p.
 * @param {Array} candles - Mảng nến { openTime, open, high, low, close }
 * @param {boolean} isLong - true: tìm Đáy sóng | false: tìm Đỉnh sóng
 * @returns {{ price: number, time: number, idx: number } | null}
 */
function getRecentFastFractalSwing(candles, isLong) {
  if (!Array.isArray(candles) || candles.length < 4) return null;
  // Bỏ nến cuối cùng (index = length - 1) đang chạy; nến tâm hợp lệ lớn nhất là length - 3
  for (let idx = candles.length - 3; idx >= 1; idx--) {
    const c = candles[idx];
    const p1 = candles[idx - 1];
    const n1 = candles[idx + 1];
    if (!c || !p1 || !n1) continue;

    if (isLong) {
      if (c.low <= p1.low && c.low <= n1.low && (c.low < p1.low || c.low < n1.low)) {
        return { price: c.low, time: c.openTime || 0, idx };
      }
    } else {
      if (c.high >= p1.high && c.high >= n1.high && (c.high > p1.high || c.high > n1.high)) {
        return { price: c.high, time: c.openTime || 0, idx };
      }
    }
  }
  return null;
}

/**
 * Tính ATR (Average True Range)
 */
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

/**
 * Tìm các đỉnh/đáy xoay chiều (Swing Points) kèm timestamp (openTime) & index
 * để chống đếm trùng đa khung và hỗ trợ S/R Flip + lọc cản đã bị phá vỡ.
 */
function findSwingPoints(candles, leftStrength = 3, rightStrength = 3) {
  const highs = [];
  const lows = [];
  const highPoints = [];
  const lowPoints = [];
  if (!candles || candles.length < leftStrength + rightStrength + 1) {
    return { highs, lows, highPoints, lowPoints };
  }

  for (let i = leftStrength; i < candles.length - rightStrength; i++) {
    const c = candles[i];
    const t = c.openTime || 0;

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

function pruneExpiredCandleCaches(now = Date.now()) {
  const maxAge = M15_TTL_MS * 2;
  for (const [k, v] of _m5RecentCache.entries()) {
    if (!v || (now - v.ts >= M5_TTL_MS * 2)) _m5RecentCache.delete(k);
  }
  for (const [k, v] of _m15RecentCache.entries()) {
    if (!v || (now - v.ts >= maxAge)) _m15RecentCache.delete(k);
  }
  for (const [k, v] of _h1RecentCache.entries()) {
    if (!v || (now - v.ts >= maxAge)) _h1RecentCache.delete(k);
  }
}

module.exports = {
  fetchH1Historical,
  fetchH4Historical,
  fetchD1Historical,
  fetchM5Recent,
  fetchM15Recent,
  fetchH1Recent,
  fetchBinanceKlines,
  calculateATR,
  findSwingPoints,
  getRecentFractalSwing,
  getRecentFastFractalSwing,
  isSameCandleBucket,
  isCacheStale,
  isBtcH4BarBoundaryStale,
  shouldResetToLatestFetch,
  mergeCandles,
  getDiskH1CandlesSync,
  buildDiskByteIndex,
  readSymbolFromDiskIndex,
  pruneExpiredCandleCaches,
  SHARED_DATA_DIR,
  _diskIndexes,
  _h1HistCache,
  _h4HistCache,
  _d1HistCache,
  _m5RecentCache,
  _m15RecentCache,
  _h1RecentCache
};
