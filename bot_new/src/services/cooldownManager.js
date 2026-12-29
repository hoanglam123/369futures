'use strict';

/**
 * Cooldown Manager — Phase 4 Hồi chiêu thông minh theo chiều sau khi dính SL
 *
 * Chống vào lệnh bắt dao rơi nối đuôi (Revenge trading) sau khi vừa bị quét SL,
 * nhưng KHÔNG khóa cứng mù quáng chiều đảo sóng đối diện:
 * - Cùng chiều vừa dính SL: mặc định 6.0 giờ (đủ 1.5 cây H4 tái cấu trúc).
 * - Chiều ngược lại (thuận sóng phá mốc): rút xuống tối đa 2.0 giờ.
 * - Tự động điều chỉnh thời gian động theo nguyên nhân:
 *   + BTC Flash Dump/Pump / Market Crash: 2.5h (cùng chiều) / 2.0h (ngược chiều)
 *   + Cắt phòng thủ sớm (DEFENSIVE / EARLY_CUT / BE): 1.5h
 *   + Thoát khẩn cấp (PANIC / EMERGENCY): 8.0h (cùng chiều) / 2.0h (ngược chiều)
 *   + Phá vỡ xu hướng mạnh / Hard Max Loss: 16.0h (cùng chiều) / 2.0h (ngược chiều)
 */

const fs   = require('fs');
const path = require('path');
const { log } = require('./logger');

const COOLDOWN_FILE = path.join(__dirname, '..', '..', 'data', 'sl_cooldown.json');
const OPPOSITE_DIR_MAX_HOURS = parseFloat(process.env.SL_COOLDOWN_OPPOSITE_HOURS || '2.0');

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
    const dir = path.dirname(COOLDOWN_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(COOLDOWN_FILE, JSON.stringify(_cooldownMap, null, 2), 'utf8');
  } catch (err) {
    log.warn(`[CooldownManager] Lỗi ghi sl_cooldown.json: ${err.message}`);
  }
}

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

function isSymbolInCooldown(sym, direction = null, nowMs = Date.now()) {
  const cleanSym = (sym || '').replace('USDT', '').toUpperCase();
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

function getRemainingCooldownHours(sym, direction = null, nowMs = Date.now()) {
  const cleanSym = (sym || '').replace('USDT', '').toUpperCase();
  const entry = _cooldownMap[cleanSym];
  if (!entry) return 0;

  const effExpiry = _resolveEntryExpiry(entry, direction);
  if (nowMs >= effExpiry) return 0;

  return parseFloat(((effExpiry - nowMs) / (3600 * 1000)).toFixed(1));
}

function addSymbolToCooldown(sym, hours = null, reason = 'SL_NORMAL', direction = null, nowMs = Date.now()) {
  const cleanSym = (sym || '').replace('USDT', '').toUpperCase();
  const normDir = _normDir(direction);

  let effHours = hours;
  if (!effHours || typeof effHours !== 'number' || isNaN(effHours) || effHours <= 0) {
    const r = (reason || '').toUpperCase();
    if (r.includes('BTC') || r.includes('MARKET') || r.includes('FLASH')) {
      effHours = 2.5;
    } else if (r.includes('DEFENSIVE') || r.includes('EARLY_CUT') || r.includes('BE')) {
      effHours = 1.5;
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
    setAt: nowMs,
    hours: effHours,
    oppositeHours: oppHours,
    reason
  };

  saveCooldowns();
  const dirNote = normDir ? ` [Cùng chiều ${normDir}: ${effHours}h | Ngược chiều: ${oppHours}h]` : ` [${effHours}h]`;
  log.warn(`[CooldownManager] ⏳ Đã đưa ${cleanSym} vào Cooldown${dirNote} (Lý do: ${reason})`);
}

function clearSymbolCooldown(sym) {
  const cleanSym = (sym || '').replace('USDT', '').toUpperCase();
  if (_cooldownMap[cleanSym]) {
    delete _cooldownMap[cleanSym];
    saveCooldowns();
    log.system(`[CooldownManager] 🔓 Đã giải phóng cooldown cho ${cleanSym}`);
  }
}

function getAllCooldowns(nowMs = Date.now()) {
  const active = {};
  for (const [sym, entry] of Object.entries(_cooldownMap)) {
    const expiry = typeof entry === 'object' ? entry.expiry : entry;
    if (expiry > nowMs) {
      const oppExp = typeof entry === 'object' && typeof entry.oppositeExpiry === 'number' ? entry.oppositeExpiry : expiry;
      active[sym] = {
        remainingHours: parseFloat(((expiry - nowMs) / (3600 * 1000)).toFixed(1)),
        oppositeRemainingHours: oppExp > nowMs ? parseFloat(((oppExp - nowMs) / (3600 * 1000)).toFixed(1)) : 0,
        direction: typeof entry === 'object' ? (entry.direction || null) : null,
        reason: typeof entry === 'object' ? entry.reason : 'SL'
      };
    }
  }
  return active;
}

module.exports = {
  isSymbolInCooldown,
  getRemainingCooldownHours,
  addSymbolToCooldown,
  clearSymbolCooldown,
  getAllCooldowns
};
