'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const aiReviewer = require('./aiReviewer');

const DATA_DIR = path.join(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'retrain_state.json');
const DATASET_FILE = path.join(DATA_DIR, 'ai_trade_dataset.jsonl');
const SHADOW_HISTORY_FILE = path.join(DATA_DIR, 'shadow_trades_history.jsonl');
const CONFIG_FILE = path.join(DATA_DIR, 'ai_rule_config.json');

let _logger = {
  info: (...a) => console.log('[AutoRetrainer]', ...a),
  warn: (...a) => console.warn('[AutoRetrainer]', ...a),
  error: (...a) => console.error('[AutoRetrainer]', ...a),
  system: (...a) => console.log('[AutoRetrainer]', ...a),
};

function setLogger(logger) {
  _logger = logger;
}

let _timer = null;
let _isRetraining = false;

/**
 * Load state from retrain_state.json
 */
function loadRetrainState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8') || '{}');
    }
  } catch (e) {
    _logger.warn(`Lỗi đọc ${STATE_FILE}: ${e.message}`);
  }
  return {
    lastRetrainTimestamp: 0,
    lastDatasetSampleCount: 0,
    lastModelVersion: '1.3.0',
    retrainCount: 0
  };
}

/**
 * Save state to retrain_state.json
 */
function saveRetrainState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    _logger.error(`Lỗi lưu ${STATE_FILE}: ${e.message}`);
  }
}

/**
 * Đếm số dòng thỏa điều kiện bằng bộ đệm 64KB (tránh fs.readFileSync 50MB gây OOM trên VPS RAM thấp)
 */
function countMatchingLinesChunked(filePath, matcher) {
  if (!fs.existsSync(filePath)) return 0;
  let count = 0;
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const CHUNK_SIZE = 64 * 1024;
    const buf = Buffer.alloc(CHUNK_SIZE);
    let leftover = '';
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, CHUNK_SIZE, null)) > 0) {
      const chunkStr = leftover + buf.toString('utf8', 0, bytesRead);
      const parts = chunkStr.split('\n');
      leftover = parts.pop() || '';
      for (let i = 0; i < parts.length; i++) {
        const line = parts[i];
        if (line && matcher(line)) count++;
      }
    }
    if (leftover && matcher(leftover)) count++;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  return count;
}

/**
 * Get detailed sample breakdown from real trades and shadow trades
 */
function getDatasetBreakdown() {
  let realCount = 0;
  let shadowCount = 0;

  // 1. Đếm lệnh thật đã EXIT (đọc chunked 64KB chống OOM)
  try {
    realCount = countMatchingLinesChunked(
      DATASET_FILE,
      (l) => l.includes('"type":"EXIT"') && !l.includes('"isShadow":true')
    );
  } catch (e) {
    _logger.warn(`Lỗi đếm dataset real samples: ${e.message}`);
  }

  // 2. Đếm lệnh Shadow đã kết thúc rõ ràng (đọc chunked 64KB chống OOM, bỏ qua mẫu excludeFromRetrain / RR_BLOCKED)
  try {
    shadowCount = countMatchingLinesChunked(
      SHADOW_HISTORY_FILE,
      (l) =>
        !l.includes('"excludeFromRetrain":true') &&
        !l.includes('RR_BLOCKED_BY_MAJOR_SR') &&
        (l.includes('"outcome":"MISSED_TP"') ||
          l.includes('"outcome":"SAVED_SL"') ||
          l.includes('"outcome":"SAVED_BE"') ||
          l.includes('"outcome":"TP"') ||
          l.includes('"outcome":"SL"') ||
          l.includes('"outcome":"BE"'))
    );
  } catch (e) {
    _logger.warn(`Lỗi đếm dataset shadow samples: ${e.message}`);
  }

  return {
    total: realCount + shadowCount,
    realCount,
    shadowCount
  };
}

/**
 * Count the total number of EXIT records in ai_trade_dataset.jsonl and resolved shadow trades
 */
function countDatasetSamples() {
  return getDatasetBreakdown().total;
}

/**
 * Detect available Python binary across Windows and Linux VPS
 */
function _getPythonBinary() {
  const candidates = [
    process.env.PYTHON_BIN,
    process.env.PYTHON_PATH,
    process.platform === 'win32' ? 'python' : 'python3',
    'python3',
    'python'
  ].filter(Boolean);

  for (const cmd of candidates) {
    try {
      const check = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
      if (check.status === 0) return cmd;
    } catch (e) {}
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

/**
 * Execute python scripts/train_ai_model.py safely
 */
function _executePythonTraining() {
  return new Promise((resolve) => {
    const pythonScript = path.join(process.cwd(), 'scripts', 'train_ai_model.py');
    if (!fs.existsSync(pythonScript)) {
      return resolve({ success: false, error: `Script không tồn tại: ${pythonScript}` });
    }

    const pyBin = _getPythonBinary();
    _logger.system(`[AutoRetrain] 🚀 Đang khởi chạy huấn luyện AI model (${pyBin}: scripts/train_ai_model.py)...`);

    const pyProcess = spawn(pyBin, [pythonScript], {
      cwd: process.cwd(),
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });

    let stdout = '';
    let stderr = '';

    pyProcess.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    pyProcess.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    pyProcess.on('close', (code) => {
      if (code === 0) {
        resolve({ success: true, stdout });
      } else {
        resolve({ success: false, error: stderr || `Exit code ${code}`, stdout });
      }
    });

    pyProcess.on('error', (err) => {
      resolve({ success: false, error: err.message });
    });
  });
}

/**
 * Hàm quyết định thống nhất điều kiện kích hoạt Auto-Retrain (dùng chung cho cả scheduler lẫn runRetrainCycle
 * để loại bỏ hoàn toàn lệch điều kiện lúc 03:00 VN).
 */
function evaluateRetrainTrigger({ newSamples, hoursSinceLast, vnHour, minSamples = 20, datasetReset = false, force = false }) {
  if (force) return { shouldTrain: true, reason: 'FORCE' };
  if (newSamples >= minSamples) return { shouldTrain: true, reason: `SAMPLE_THRESHOLD (${newSamples} >= ${minSamples})` };
  if (vnHour === 3 && newSamples >= 5 && hoursSinceLast >= 6) {
    return { shouldTrain: true, reason: `DAILY_03H_VN (${newSamples} >= 5, ${hoursSinceLast.toFixed(1)}h since last)` };
  }
  if (hoursSinceLast >= 24 && (newSamples >= 5 || datasetReset)) {
    return { shouldTrain: true, reason: `PERIODIC_24H (${hoursSinceLast.toFixed(1)}h, newSamples=${newSamples})` };
  }
  return { shouldTrain: false, reason: 'NOT_DUE' };
}

/**
 * Run a full retraining cycle
 *
 * @param {boolean} [force=false] - Force training even if threshold not reached
 * @param {object} [opts={}] - Optional overrides ({ minNewSamples })
 */
async function runRetrainCycle(force = false, opts = {}) {
  if (_isRetraining) {
    _logger.warn(`[AutoRetrain] Tiến trình huấn luyện trước đó đang chạy, bỏ qua yêu cầu này.`);
    return { status: 'ALREADY_RUNNING' };
  }

  const state = loadRetrainState();
  const currentSamples = countDatasetSamples();

  // 🛡️ Auto-heal: Nếu dataset bị thu hẹp/lọc lại khiến currentSamples < lastDatasetSampleCount,
  // tự động đồng bộ lại mốc đếm để newSamples không bị âm và chu kỳ tự học không bị kẹt vĩnh viễn.
  let datasetReset = false;
  if (currentSamples < (state.lastDatasetSampleCount || 0)) {
    _logger.warn(`[AutoRetrain] ⚠️ Phát hiện dataset thay đổi/thu hẹp (${currentSamples} < ${state.lastDatasetSampleCount}). Tự động đồng bộ lại mốc đếm.`);
    state.lastDatasetSampleCount = currentSamples;
    saveRetrainState(state);
    datasetReset = true;
  }

  const newSamples = Math.max(0, currentSamples - (state.lastDatasetSampleCount || 0));
  const now = new Date();
  const vnHour = (now.getUTCHours() + 7) % 24;
  const minSamples = opts.minNewSamples || 20;

  const hoursSinceLast = (Date.now() - (state.lastRetrainTimestamp || 0)) / (3600 * 1000);
  const trigger = evaluateRetrainTrigger({ newSamples, hoursSinceLast, vnHour, minSamples, datasetReset, force });

  if (!trigger.shouldTrain) {
    return {
      status: 'SKIPPED_NOT_ENOUGH_DATA',
      currentSamples,
      newSamples,
      hoursSinceLast: Math.round(hoursSinceLast * 10) / 10
    };
  }

  _isRetraining = true;
  const startTime = Date.now();

  try {
    const res = await _executePythonTraining();

    if (!res.success) {
      _logger.error(`[AutoRetrain] ❌ Huấn luyện thất bại: ${res.error}`);
      return { status: 'FAILED', error: res.error };
    }

    // Verify resulting config file
    if (!fs.existsSync(CONFIG_FILE)) {
      _logger.error(`[AutoRetrain] ❌ Không tìm thấy file config sau huấn luyện: ${CONFIG_FILE}`);
      return { status: 'FAILED_CONFIG_MISSING' };
    }

    const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8') || '{}');
    const featureCount = Object.keys(config.featureWeights || {}).length;
    const priorWinProb = config.priorWinProb || config.priorWinRate;

    if (featureCount < 15 || !priorWinProb || priorWinProb < 0.40 || priorWinProb > 0.70) {
      _logger.error(`[AutoRetrain] ❌ Model mới không đạt tiêu chuẩn an toàn (features: ${featureCount}, prior: ${priorWinProb}). Hủy cập nhật!`);
      return { status: 'FAILED_SANITY_CHECK', featureCount, priorWinProb };
    }

    // Trigger Hot-Reload in aiReviewer
    const reloadResult = aiReviewer.checkModelHotReload();

    // Update state
    state.lastRetrainTimestamp = Date.now();
    state.lastDatasetSampleCount = currentSamples;
    state.lastModelVersion = config.version || '1.3.x';
    state.retrainCount = (state.retrainCount || 0) + 1;
    saveRetrainState(state);

    const durationSec = Math.round((Date.now() - startTime) / 1000);
    _logger.system(`[AutoRetrain] 🎉 HUẤN LUYỆN THÀNH CÔNG! Não bộ AI đã được nâng cấp lên v${state.lastModelVersion} (Mẫu: ${config.totalSamples || currentSamples}, Features: ${featureCount}, Thời gian: ${durationSec}s). Hot-reload hoàn tất!`);

    return {
      status: 'SUCCESS',
      version: state.lastModelVersion,
      sampleCount: config.sampleCount || currentSamples,
      featureCount,
      durationSec,
      reloadResult
    };

  } catch (e) {
    _logger.error(`[AutoRetrain] Lỗi trong chu kỳ huấn luyện: ${e.message}`);
    return { status: 'EXCEPTION', error: e.message };
  } finally {
    _isRetraining = false;
  }
}

/**
 * Start background periodic retraining scheduler
 *
 * @param {object} [options]
 * @param {number} [options.checkIntervalMs=3600000] - Default check every 1 hour
 * @param {number} [options.minNewSamples=20]
 */
function startPeriodicRetrain(options = {}) {
  if (_timer) clearInterval(_timer);

  const intervalMs = options.checkIntervalMs || 60 * 60 * 1000; // 1 hour
  const minSamples = options.minNewSamples || 20;
  _logger.info(`[AutoRetrain] Đã khởi động bộ lập lịch tự học AI (Kiểm tra mỗi ${(intervalMs / 60000).toFixed(0)} phút, ngưỡng mẫu mới: ${minSamples})`);

  _timer = setInterval(async () => {
    try {
      const now = new Date();
      // Giờ VN (UTC+7)
      const vnHour = (now.getUTCHours() + 7) % 24;
      const state = loadRetrainState();
      const breakdown = getDatasetBreakdown();
      const currentSamples = breakdown.total;

      // 🛡️ Auto-heal: Tự động phục hồi mốc đếm nếu dataset bị thu hẹp
      let datasetReset = false;
      if (currentSamples < (state.lastDatasetSampleCount || 0)) {
        _logger.warn(`[AutoRetrain] ⚠️ Phát hiện dataset thay đổi/thu hẹp (${currentSamples} < ${state.lastDatasetSampleCount}). Tự động đồng bộ lại mốc đếm.`);
        state.lastDatasetSampleCount = currentSamples;
        saveRetrainState(state);
        datasetReset = true;
      }

      const newSamples = Math.max(0, currentSamples - (state.lastDatasetSampleCount || 0));
      const hoursSinceLast = (Date.now() - (state.lastRetrainTimestamp || 0)) / (3600 * 1000);

      _logger.info(`[AutoRetrain] 🔄 Kiểm tra chu kỳ tự học: ${newSamples} mẫu mới tích lũy (Real: ${breakdown.realCount}, Shadow: ${breakdown.shadowCount}) | Ngưỡng: ${minSamples} mẫu (hoặc >=5 mẫu lúc 03:00 VN sau >=6h - hiện tại: ${vnHour}h VN)`);

      const trigger = evaluateRetrainTrigger({ newSamples, hoursSinceLast, vnHour, minSamples, datasetReset, force: false });
      if (trigger.shouldTrain) {
        _logger.system(`[AutoRetrain] 🎯 Đạt điều kiện kích hoạt tự học AI (${trigger.reason}). Bắt đầu huấn luyện...`);
        await runRetrainCycle(false, { minNewSamples: minSamples });
      }
    } catch (err) {
      _logger.warn(`[AutoRetrain] Lỗi kiểm tra chu kỳ tự học: ${err.message}`);
    }
  }, intervalMs);

  if (_timer.unref) _timer.unref();
}

/**
 * Stop background periodic retraining
 */
function stopPeriodicRetrain() {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
    _logger.info(`[AutoRetrain] Đã dừng bộ lập lịch tự học AI.`);
  }
}

/**
 * Get current retrain status
 */
function getRetrainStatus() {
  const state = loadRetrainState();
  const breakdown = getDatasetBreakdown();
  const currentSamples = breakdown.total;
  const newSamples = Math.max(0, currentSamples - (state.lastDatasetSampleCount || 0));
  return {
    isRetraining: _isRetraining,
    lastRetrainTime: state.lastRetrainTimestamp ? new Date(state.lastRetrainTimestamp).toISOString() : null,
    lastModelVersion: state.lastModelVersion,
    totalSamplesInDataset: currentSamples,
    realSamples: breakdown.realCount,
    shadowSamples: breakdown.shadowCount,
    newSamplesSinceLastRetrain: newSamples,
    retrainCount: state.retrainCount || 0
  };
}

module.exports = {
  setLogger,
  runRetrainCycle,
  startPeriodicRetrain,
  stopPeriodicRetrain,
  getRetrainStatus,
  countDatasetSamples,
  getDatasetBreakdown,
  evaluateRetrainTrigger
};
