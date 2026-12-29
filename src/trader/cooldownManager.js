'use strict';

const fs = require('fs');
const path = require('path');
const { log } = require('../pp369/_logger');

const COOLDOWN_FILE = path.join(process.cwd(), 'data', 'sl_cooldown.json');
const OPPOSITE_DIR_MAX_HOURS = parseFloat(process.env.SL_COOLDOWN_OPPOSITE_HOURS || '2.0');

// Memory cache: sym -> { expiry, oppositeExpiry, direction, hours, oppositeHours, reason, updatedAt }
let _cooldownMap = {};

function _normDir(direction) {
  if (!direction) return null;
  const d = String(direction).toUpperCase().trim();
  if (d === 'LONG' || d === 'BUY') return 'LONG';
  if (d === 'SHORT' || d === 'SELL') return 'SHORT';
  return null;
}

function loadCooldowns() {
  try {
    if (fs.existsSync(COOLDOWN_FILE)) {
      const raw = fs.readFileSync(COOLDOWN_FILE, 'utf8');
      _cooldownMap = JSON.parse(raw);
    }
  } catch (err) {
    log.warn(`[CooldownManager] Lỗi nạp sl_cooldown.json: ${err.message}`);
    _cooldownMap = {};
  }
}

function saveCooldowns() {
  try {
    fs.writeFileSync(COOLDOWN_FILE, JSON.stringify(_cooldownMap, null, 2), 'utf8');
  } catch (err) {
    log.warn(`[CooldownManager] Lỗi ghi sl_cooldown.json: ${err.message}`);
  }
}

// Initial load
loadCooldowns();

function _resolveEntryExpiry(entry, direction) {
  if (!entry) return 0;
  if (typeof entry !== 'object') return Number(entry) || 0;
  const reqDir = _normDir(direction);
  const entryDir = _normDir(entry.direction);
  if (reqDir && entryDir && reqDir !== entryDir && typeof entry.oppositeExpiry === 'number') {
    return entry.oppositeExpiry;
  }
  return Number(entry.expiry) || 0;
}

/**
 * Kiểm tra xem symbol (và chiều lệnh nếu truyền) có đang trong thời gian Cooldown không.
 * - Cùng chiều bị SL: khóa theo expiry đầy đủ (VD 6.0h SL thường / 2.5h BTC Flash).
 * - Chiều ngược lại: mở sớm sau oppositeExpiry (tối đa 2.0h) để bắt kịp sóng phá mốc.
 * - Nếu không truyền direction: giữ nguyên tương thích ngược theo expiry đầy đủ.
 * @param {string} sym Tên coin (ví dụ 'BTC', 'PIEVERSE')
 * @param {string|null} [direction] 'LONG' | 'SHORT' | null
 * @param {number} [nowMs]
 * @returns {boolean} true nếu đang cooldown, false nếu được phép giao dịch
 */
function isSymbolInCooldown(sym, direction = null, nowMs = Date.now()) {
  const cleanSym = String(sym || '').replace('USDT', '').toUpperCase();
  const entry = _cooldownMap[cleanSym];
  if (!entry) return false;

  const maxExpiry = typeof entry === 'object' ? (Number(entry.expiry) || 0) : (Number(entry) || 0);
  if (nowMs >= maxExpiry) {
    delete _cooldownMap[cleanSym];
    saveCooldowns();
    return false;
  }

  const effExpiry = _resolveEntryExpiry(entry, direction);
  return nowMs < effExpiry;
}

/**
 * Lấy số giờ còn lại trong thời gian Cooldown (có hỗ trợ phân tách theo chiều).
 * @param {string} sym
 * @param {string|null} [direction]
 * @param {number} [nowMs]
 * @returns {number} Số giờ còn lại (ví dụ 5.4)
 */
function getRemainingCooldownHours(sym, direction = null, nowMs = Date.now()) {
  const cleanSym = String(sym || '').replace('USDT', '').toUpperCase();
  const entry = _cooldownMap[cleanSym];
  if (!entry) return 0;

  const effExpiry = _resolveEntryExpiry(entry, direction);
  if (nowMs >= effExpiry) return 0;

  return parseFloat(((effExpiry - nowMs) / (3600 * 1000)).toFixed(1));
}

/**
 * Thêm một coin vào danh sách Cooldown phân tách theo chiều sau khi bị dính SL / thoát lệnh:
 * - 'BTC_DUMP' / 'MARKET_CRASH' / 'FLASH': 2.5h cùng chiều / 2.0h ngược chiều
 * - 'DEFENSIVE' / 'EARLY_CUT': 1.5h
 * - 'HARD_MAX_LOSS' / 'BREAK_SUPPORT' / 'TREND_BROKEN': 16.0h cùng chiều / 2.0h ngược chiều
 * - 'PANIC' / 'EMERGENCY': 8.0h cùng chiều / 2.0h ngược chiều
 * - 'SL_NORMAL' / default: 6.0h cùng chiều / 2.0h ngược chiều
 *
 * @param {string} sym
 * @param {number|null} hours Nếu truyền số cụ thể sẽ dùng số đó, nếu null/undefined sẽ tự tính theo reason
 * @param {string} reason Nguyên nhân dính SL / exit
 * @param {string|null} [direction] Chiều lệnh vừa thua ('LONG' | 'SHORT' | null)
 * @param {number} [nowMs]
 */
function addSymbolToCooldown(sym, hours = null, reason = 'SL_NORMAL', direction = null, nowMs = Date.now()) {
  const cleanSym = String(sym || '').replace('USDT', '').toUpperCase();
  const normDir = _normDir(direction);

  let effHours = hours;
  if (!effHours || typeof effHours !== 'number' || isNaN(effHours) || effHours <= 0) {
    const r = (reason || '').toUpperCase();
    if (r.includes('BTC') || r.includes('MARKET') || r.includes('FLASH')) {
      effHours = 2.5;
    } else if (r.includes('DEFENSIVE') || r.includes('EARLY_CUT')) {
      effHours = 1.5; // Cắt non phòng thủ, cho phép tái đánh giá sau 1.5h nếu thị trường ổn định lại
    } else if (r.includes('HARD') || r.includes('MAX_LOSS') || r.includes('BREAK') || r.includes('TREND_BROKEN')) {
      effHours = 16.0;
    } else if (r.includes('PANIC') || r.includes('EMERGENCY')) {
      effHours = 8.0;
    } else {
      effHours = parseFloat(process.env.TRADE_COOLDOWN_HOURS || '6') || 6.0;
    }
  }

  const oppCap = (Number.isFinite(OPPOSITE_DIR_MAX_HOURS) && OPPOSITE_DIR_MAX_HOURS >= 0) ? OPPOSITE_DIR_MAX_HOURS : 2.0;
  const oppHours = normDir ? Math.min(effHours, oppCap) : effHours;

  const expiry = nowMs + effHours * 3600 * 1000;
  const oppositeExpiry = nowMs + oppHours * 3600 * 1000;
  _cooldownMap[cleanSym] = {
    expiry,
    oppositeExpiry,
    direction: normDir,
    hours: effHours,
    oppositeHours: oppHours,
    reason: reason || 'SL_NORMAL',
    updatedAt: nowMs
  };
  saveCooldowns();

  const expiryTimeStr = new Date(expiry).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  const dirNote = normDir ? ` [Cùng chiều ${normDir}: ${effHours}h | Ngược chiều: ${oppHours}h]` : ` [${effHours}h]`;
  log.system(`[CooldownManager] ⏸️ Kích hoạt Dynamic Cooldown${dirNote} cho ${cleanSym} (Lý do: ${reason}) đến ${expiryTimeStr}.`);
}

/**
 * Xóa Cooldown thủ công cho một coin (nếu cần).
 */
function clearCooldown(sym) {
  const cleanSym = String(sym || '').replace('USDT', '').toUpperCase();
  delete _cooldownMap[cleanSym];
  saveCooldowns();
}

function getTimeInCooldownHours(sym) {
  const cleanSym = String(sym || '').replace('USDT', '').toUpperCase();
  const entry = _cooldownMap[cleanSym];
  if (!entry || !entry.updatedAt) return 0;
  return (Date.now() - entry.updatedAt) / (3600 * 1000);
}

module.exports = {
  isSymbolInCooldown,
  getRemainingCooldownHours,
  getTimeInCooldownHours,
  addSymbolToCooldown,
  clearCooldown,
  loadCooldowns,
};
