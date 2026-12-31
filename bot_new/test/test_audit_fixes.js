'use strict';

/**
 * Comprehensive Regression Test Suite — Audit Packages 1, 2 & 3 (bot-new & bot-h4)
 *
 * Kiểm chứng toàn bộ các lỗi CRITICAL / HIGH / SECURITY đã sửa ở cả 2 bot:
 *  - bot-new: BE @ 35% TP + H1/M15 Fractal Trailing SL (bỏ TP1/TP2 cũ), One-Way Ratchet,
 *             placeDualBracket TP retry & không còn 'unknown', calcQty liq cap + string roundPrice,
 *             tradeStats dedupe, Dashboard Path Traversal / 405 GET / Bearer Auth, Axios RateLimit interceptor.
 *  - bot-h4:  19-digit orderId JSON precision, SafetyBrake single-position non-freeze,
 *             bracketManager SL rollback, no hardcoded Telegram token, aiReviewer spreadWideMult,
 *             Axios CircuitBreaker interceptor.
 */

process.env.NODE_ENV = 'test';
process.env.DISABLE_AI_AUTO_RETRAIN = 'true';
process.env.ENABLE_FRACTAL_TRAILING = 'true';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ ${name}\n     -> ${err.message}`);
    failed++;
  }
}

function makeBullishFractalCandles(swingLow) {
  // 7 nến: nến index 3 là đáy Williams Fractal rõ nét (low = swingLow), 2 nến trước & sau cao hơn
  return [
    { openTime: 1, open: swingLow + 4, high: swingLow + 6, low: swingLow + 3, close: swingLow + 5 },
    { openTime: 2, open: swingLow + 3, high: swingLow + 5, low: swingLow + 2, close: swingLow + 4 },
    { openTime: 3, open: swingLow + 2, high: swingLow + 4, low: swingLow + 1.5, close: swingLow + 2.5 },
    { openTime: 4, open: swingLow + 1, high: swingLow + 3, low: swingLow, close: swingLow + 2 },
    { openTime: 5, open: swingLow + 2, high: swingLow + 4, low: swingLow + 1.5, close: swingLow + 3.5 },
    { openTime: 6, open: swingLow + 3, high: swingLow + 6, low: swingLow + 2.5, close: swingLow + 5 },
    { openTime: 7, open: swingLow + 5, high: swingLow + 7, low: swingLow + 4, close: swingLow + 6.5 },
  ];
}

async function run() {
  console.log('\n🧪 Running Dual-Bot Audit Regression Suite (Packages 1-3)...\n');

  // ═══════════════════════════════════════════════════════════════════════════
  // PART A: BOT-NEW
  // ═══════════════════════════════════════════════════════════════════════════
  const bracketNew = require('../src/services/bracketManager');
  const binanceNew = require('../src/services/binanceTrader');
  const tradeMonitorNew = require('../src/services/tradeMonitor');
  const dashNew = require('../src/dashboard/server');
  const rateGuardNew = require('../src/services/rateLimitGuard');

  await test('bot-new: BE @ 50% TP không kích hoạt non ở 40% TP, chỉ khóa BE ở >= 50% TP với đệm phí thực 0.14% giá', async () => {
    const calls = [];
    const mockClient = {
      cancelAlgoOrder: async (sym, id) => { calls.push(['cancel', sym, id]); },
      placeStopOrder: async (sym, side, type, price) => {
        calls.push(['placeStop', sym, side, type, price]);
        return { algoId: '9000000000000000123' };
      },
    };
    const trade = {
      id: 't_be_1',
      symbol: 'ETH',
      direction: 'LONG',
      status: 'active',
      entryFilled: true,
      entryPrice: 2000,
      targetPrice: 2100, // +100 -> 50% TP = 2050
      slPrice: 1950,
      leverage: 10,
      binanceSlOrderId: 'old_sl_1',
    };
    // 30% TP / 0.60R (2030) -> CHƯA đủ min(50% TP, 0.75R), không được kéo BE sớm
    const resEarly = await tradeMonitorNew.checkAndApplyFractalTrailingSL(trade, 2030, {
      forceEnable: true,
      forceCheck: true,
      skipSave: true,
      silent: true,
      client: mockClient,
      h1Candles: [],
      retryDelayMs: 1,
    });
    assert.strictEqual(resEarly.moved, false);
    assert.strictEqual(resEarly.reason, 'BELOW_BE_TRIGGER');
    assert.strictEqual(calls.length, 0);

    // 55% TP (2055) -> Đạt ngưỡng >= 50% TP, kéo BE = 2000 * 1.0014 = 2002.8
    const res = await tradeMonitorNew.checkAndApplyFractalTrailingSL(trade, 2055, {
      forceEnable: true,
      forceCheck: true,
      skipSave: true,
      silent: true,
      client: mockClient,
      h1Candles: [], // Chưa có fractal swing -> chỉ chạy Stage 1 BE 50%
      retryDelayMs: 1,
    });
    assert.strictEqual(res.moved, true);
    assert.strictEqual(res.stage, 'BREAKEVEN');
    assert.strictEqual(trade.slMovedToBreakeven, true);
    assert.strictEqual(trade.binanceSlOrderId, '9000000000000000123');
    assert.strictEqual(trade.slPrice, 2002.8, `Expected exact 0.14% fee buffer BE SL 2002.8, got ${trade.slPrice}`);
    assert.ok(calls.some(c => c[0] === 'cancel' && c[2] === 'old_sl_1'));
    assert.ok(calls.some(c => c[0] === 'placeStop' && c[3] === 'STOP_MARKET'));
  });

  await test('bot-new: One-Way Ratchet không bao giờ kéo SL đi lùi (Fractal không hạ thấp hơn BE SL)', async () => {
    const mockClient = {
      cancelAlgoOrder: async () => {},
      placeStopOrder: async () => ({ algoId: 'sl_new_2' }),
    };
    const trade = {
      id: 't_ratchet_1',
      symbol: 'ETH',
      direction: 'LONG',
      status: 'active',
      entryFilled: true,
      entryPrice: 2000,
      targetPrice: 2100,
      slPrice: 2002, // Đã khóa BE @ 2002
      currentSlPrice: 2002,
      slMovedToBreakeven: true,
      leverage: 10,
      binanceSlOrderId: 'sl_be',
    };
    // Fractal đáy ở 1990 (< 2002) -> phải TỪ CHỐI kéo lùi SL
    const resBad = await tradeMonitorNew.checkAndApplyFractalTrailingSL(trade, 2050, {
      forceEnable: true,
      forceCheck: true,
      skipSave: true,
      silent: true,
      client: mockClient,
      h1Candles: makeBullishFractalCandles(1990),
      retryDelayMs: 1,
    });
    assert.strictEqual(resBad.moved, false);
    assert.strictEqual(resBad.reason, 'NOT_BETTER_THAN_CURRENT_SL');
    assert.strictEqual(trade.slPrice, 2002);

    // Fractal đáy ở 2030 (> 2002) -> phải NÂNG SL lên 2030 * (1 - 0.0015) ≈ 2026.96
    const resGood = await tradeMonitorNew.checkAndApplyFractalTrailingSL(trade, 2060, {
      forceEnable: true,
      forceCheck: true,
      skipSave: true,
      silent: true,
      client: mockClient,
      h1Candles: makeBullishFractalCandles(2030),
      retryDelayMs: 1,
    });
    assert.strictEqual(resGood.moved, true);
    assert.strictEqual(resGood.stage, 'FRACTAL');
    assert.ok(trade.slPrice > 2020 && trade.slPrice < 2030);
    assert.strictEqual(trade.fractalSlPrice, trade.slPrice);
  });

  await test('bot-new: placeDualBracket thực sự retry khi TP fail lần đầu & không gán ID "unknown"', async () => {
    let tpAttempts = 0;
    const mockClient = {
      placeTPAfterEntry: async () => {
        tpAttempts++;
        if (tpAttempts === 1) return null; // Lần 1 trả null -> phải throw để retry!
        return '1234567890123456789';
      },
      placeStopOrder: async () => ({}), // Response rỗng -> phải trả null, KHÔNG trả 'unknown'
    };
    const meta = {};
    const res = await bracketNew.placeDualBracket({
      client: mockClient,
      sym: 'SOL',
      side: 'BUY',
      qty: 1,
      entryPrice: 100,
      targetPrice: 110,
      slPrice: 95,
      meta,
      retryDelayMs: 1,
    });
    assert.strictEqual(tpAttempts, 2, 'TP phải được retry khi lần 1 trả null');
    assert.strictEqual(res.tpOrderId, '1234567890123456789');
    assert.strictEqual(res.slOrderId, null, 'SL lỗi không được gán chuỗi "unknown"');
    assert.notStrictEqual(meta.binanceSlOrderId, 'unknown');
  });

  await test('bot-new: calcQty khóa trần đòn bẩy theo slPct (chống cháy trước SL)', async () => {
    // slPct = 6% -> liqSafeCap = floor(1 / (1.5*0.06 + 0.01)) = floor(1 / 0.10) = 10x
    // Dù minNotional cần 20x, calcQty KHÔNG được nâng đòn bẩy vượt 10x!
    const info = { stepSize: 0.001, minQty: 0.001, minNotional: 100, quantityPrecision: 3, pricePrecision: 2 };
    const res = await binanceNew.calcQty('ALT', 100, 5, info, 6, 8, 6.0);
    assert.ok(res.effectiveLeverage <= 10, `Đòn bẩy ${res.effectiveLeverage}x vượt trần an toàn 10x`);
    // Với balance $8 và max 10x -> max notional $80 < $100 -> phải từ chối (qty=0) thay vì đẩy 25x!
    assert.strictEqual(res.qty, 0);
  });

  await test('bot-new: Dashboard chặn Path Traversal /api/logs & từ chối GET /api/trades/delete (405) & kiểm tra Bearer Auth', async () => {
    const trav = dashNew.apiLogs('/api/logs?date=../../.env');
    assert.ok(trav.error && trav.lines.length === 0, 'Phải chặn path traversal ở /api/logs');

    let status405 = 0;
    const mockRes405 = { writeHead: (code) => { status405 = code; }, end: () => {} };
    dashNew.handleApi({ method: 'GET', url: '/api/trades/delete?id=1', headers: {} }, mockRes405);
    assert.strictEqual(status405, 405, 'GET /api/trades/delete phải trả 405 Method Not Allowed');

    process.env.DASHBOARD_AUTH_TOKEN = 'secret_test_token_369';
    try {
      let status401 = 0;
      const mockRes401 = { writeHead: (code) => { status401 = code; }, end: () => {} };
      dashNew.handleApi({ method: 'GET', url: '/api/health', headers: {} }, mockRes401);
      assert.strictEqual(status401, 401, 'Thiếu Bearer token phải trả 401');
    } finally {
      delete process.env.DASHBOARD_AUTH_TOKEN;
    }
  });

  await test('bot-new: rateLimitGuard Axios Request Interceptor chặn call tới binance.com khi đang bị Ban', async () => {
    const axios = require('axios');
    rateGuardNew.triggerCircuitBreaker(Date.now() + 30_000, 'UnitTest');
    let blocked = false;
    try {
      await axios.get('https://fapi.binance.com/fapi/v1/time', { timeout: 1000 });
    } catch (err) {
      if (err.code === 'EBINANCE_CIRCUIT_OPEN') blocked = true;
    } finally {
      rateGuardNew.resetRateLimitForTest();
    }
    assert.strictEqual(blocked, true, 'Axios request interceptor phải chặn request tới binance.com');
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // PART B: BOT-H4
  // ═══════════════════════════════════════════════════════════════════════════
  const streamH4 = require('../../src/trader/binanceStream');
  const safetyBrakeH4 = require('../../src/trader/safetyBrake');
  const bracketH4 = require('../../src/trader/bracketManager');
  const aiReviewerH4 = require('../../src/pp369/aiReviewer');

  await test('bot-h4: binanceStream bảo toàn nguyên vẹn orderId 19 chữ số (không mất 3 số cuối)', async () => {
    let captured = null;
    streamH4.clearCallbacks();
    streamH4.onOrderFill((payload) => { captured = payload; });
    const rawMsg = '{"e":"ORDER_TRADE_UPDATE","E":1700000000000,"o":{"s":"ETHUSDT","c":"c1","S":"SELL","ot":"STOP_MARKET","q":"1.5","ap":"2100.5","X":"FILLED","i":9123456789012345678,"ai":9988776655443322119,"z":"1.5","R":true,"cp":true}}';
    streamH4.handleMessage(rawMsg);
    streamH4.clearCallbacks();
    assert.ok(captured, 'Phải nhận được payload fill');
    assert.strictEqual(captured.orderId, '9123456789012345678', 'orderId 19 chữ số phải giữ chính xác dạng string');
    assert.strictEqual(captured.algoId, '9988776655443322119', 'algoId 19 chữ số phải giữ chính xác dạng string');
    assert.strictEqual(captured.closePosition, true);
  });

  await test('bot-h4: SafetyBrake KHÔNG khóa cứng khi đóng 1 vị thế đơn lẻ, nhưng CHẶN khi >= 2 vị thế biến mất', async () => {
    safetyBrakeH4.resetSafetyBrake();
    const singleClose = safetyBrakeH4.evaluateSafetyBrake({
      eligibleTradesCount: 1,
      exchangePositionsCount: 0,
      wouldCloseCount: 1,
    });
    assert.strictEqual(singleClose.tripped, false, 'Đóng 1 vị thế đơn lẻ không được kích hoạt SafetyBrake');

    const massClose = safetyBrakeH4.evaluateSafetyBrake({
      eligibleTradesCount: 2,
      exchangePositionsCount: 0,
      wouldCloseCount: 2,
    });
    assert.strictEqual(massClose.tripped, true, '2 vị thế biến mất cùng lúc phải kích hoạt SafetyBrake');
    safetyBrakeH4.resetSafetyBrake();
  });

  await test('bot-h4: bracketManager tự động Rollback SL cũ khi đặt SL mới thất bại', async () => {
    const placedPrices = [];
    let attempt = 0;
    const mockClient = {
      cancelAlgoOrder: async () => {},
      cancelOrder: async () => {},
      getOpenAlgoOrders: async () => [],
      placeStopOrder: async (sym, side, type, price) => {
        attempt++;
        placedPrices.push(price);
        if (attempt === 1) throw new Error('Simulated Binance timeout');
        return { algoId: 'rollback_sl_999' };
      },
    };
    const meta = { side: 'BUY', currentSlPrice: 1950, tierSlPrice: 1950, slOrderId: 'old_sl_1' };
    const res = await bracketH4.ratchetBreakeven({
      client: mockClient,
      sym: 'ETH',
      meta,
      beSlPrice: 2002,
      currentPrice: 2050,
    });
    assert.strictEqual(res.success, false);
    assert.deepStrictEqual(placedPrices, [2002, 1950], 'Phải gọi đặt lại SL cũ 1950 ngay khi SL mới 2002 lỗi');
    assert.strictEqual(meta.slOrderId, 'rollback_sl_999');
  });

  await test('bot-h4: telegram.js không còn hardcode Live Telegram Bot Token trong mã nguồn', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pp369', 'telegram.js'), 'utf8');
    assert.ok(!src.includes('AAGTEgJNmAegGPmWUgvd3Lpvtbefv-yn6pg'), 'Không được chứa hardcoded Telegram Bot Token');
  });

  await test('bot-h4: aiReviewer áp dụng spreadWideMult cho SPREAD_WIDE_DANGER & xuất expectedValueRoi thực tế', async () => {
    const resTight = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'BTC', signal: 'LONG', score: 9.0, marketCapRank: 1, gridWidthPct: 3.0, targetLevel: 60000, slPct: 2.0, tpPct: 4.0, leverage: 5, scoreReasons: [] },
      { microstructure: { spread: 'SPREAD_TIGHT_SAFE', wall: 'WALL_CLEAR_PATH' } }
    );
    const resWide = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'BTC', signal: 'LONG', score: 9.0, marketCapRank: 1, gridWidthPct: 3.0, targetLevel: 60000, slPct: 2.0, tpPct: 4.0, leverage: 5, scoreReasons: [] },
      { microstructure: { spread: 'SPREAD_WIDE_DANGER', wall: 'WALL_CLEAR_PATH' } }
    );
    assert.ok(typeof resTight.expectedValueRoi === 'number', 'Phải trả về expectedValueRoi');
    assert.ok(resWide.winProbability < resTight.winProbability, `SPREAD_WIDE_DANGER (${resWide.winProbability}%) phải thấp hơn SPREAD_TIGHT_SAFE (${resTight.winProbability}%)`);

    // Kiểm tra Net EV trừ phí thực 0.12% theo đòn bẩy thực (SL 2%, TP 2% với WinProb thấp -> EV âm -> từ chối)
    const resNegEv = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'ALT', signal: 'LONG', score: 5.5, marketCapRank: 120, gridWidthPct: 2.0, targetLevel: 1.0, slPct: 3.0, tpPct: 1.5, leverage: 10, scoreReasons: [] },
      { microstructure: { spread: 'SPREAD_WIDE_DANGER', wall: 'WALL_BLOCKING_TARGET' } }
    );
    assert.ok(resNegEv.expectedValueRoi < 0.5, `Kèo R:R 0.5 + wall chặn phải có Net EV < 0.5%, thực tế: ${resNegEv.expectedValueRoi}%`);
    assert.strictEqual(resNegEv.isApproved, false, 'Kèo Net EV âm phải bị từ chối');
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // PART C: BUSINESS LOGIC UPGRADES (GÓI A Ý 1-2 & GÓI C Ý 1-2)
  // ═══════════════════════════════════════════════════════════════════════════
  const scorerNew = require('../src/services/confluenceScorer');
  const gatekeeperNew = require('../src/services/riskGatekeeper');
  const bounceCancelNew = require('../src/services/bounceCancel');
  const scorerH4 = require('../../src/pp369/confluenceScorer');

  await test('Gói A Ý 1: Đối xứng BTC Uptrend SHORT Veto hoạt động trên CẢ bot-new và bot-h4', async () => {
    const bullBtcTA = {
      aboveEMA200: true,
      regime: 'TRENDING_UP',
      rsi: { '1d': 58, '4h': 60 },
      ema: { e7: 100000, e25: 98000, e99: 94000, e200d: 85000 },
    };
    const altTA = {
      price: 100,
      aboveEMA200: false,
      ema: { e7: 98, e25: 101, e99: 105, e200d: 110 },
      ema1h: { e7: 99, e25: 100.5 },
      rsi: { '4h': 48, '1d': 45 },
      bb: { bandwidth: 5 },
    };

    const resNew = scorerNew.scoreSetup('SOL', 'SHORT', altTA, {}, {}, null, {}, {}, bullBtcTA, null);
    assert.strictEqual(resNew.disqualified, true, 'bot-new phải VETO Altcoin SHORT khi BTC đang TRENDING_UP trên EMA200D');
    assert.ok(resNew.disqualifyReason && resNew.disqualifyReason.includes('BTC'), `Lý do veto phải nhắc BTC: ${resNew.disqualifyReason}`);

    const resH4 = scorerH4.scoreSetup('SOL', 'SHORT', altTA, {}, {}, null, {}, {}, bullBtcTA, null);
    assert.strictEqual(resH4.disqualified, true, 'bot-h4 phải VETO Altcoin SHORT khi BTC đang TRENDING_UP trên EMA200D');
    assert.ok(resH4.disqualifyReason && resH4.disqualifyReason.includes('BTC'), `Lý do veto phải nhắc BTC: ${resH4.disqualifyReason}`);
  });

  await test('Gói A Ý 1: bot-h4 calcTAFromKlines tính và trả về ema1h.e7 / ema1h.e25 đầy đủ', async () => {
    const mk = (n, start, step) => Array.from({ length: n }, (_, i) => ({
      t: i * 3600_000, o: start + i * step, h: start + i * step + 1, l: start + i * step - 1, c: start + i * step + 0.5, v: 1000
    }));
    const ta = scorerH4.calcTAFromKlines('ETH', mk(60, 2000, 2), mk(120, 1800, 3), mk(220, 1200, 4), null);
    assert.ok(ta.ema1h && typeof ta.ema1h.e7 === 'number' && typeof ta.ema1h.e25 === 'number', 'bot-h4 TA phải có ema1h.e7 và ema1h.e25');
    assert.ok(ta.ema && typeof ta.ema.e200d === 'number', 'bot-h4 TA với 220 nến D1 phải tính được EMA200D');
    assert.strictEqual(ta.aboveEMA200, true, 'Giá tăng đều trên EMA200D phải trả aboveEMA200 = true');
  });

  await test('Gói C Ý 1: bounceCancel.addLevelCooldown khóa tái đặt lệnh sau LIMIT Timeout', async () => {
    bounceCancelNew.clearBounceCooldowns();
    bounceCancelNew.addLevelCooldown('TESTCOIN', 123.45, 30 * 60_000);
    assert.strictEqual(bounceCancelNew.isLevelBounceCooldown('TESTCOIN', 123.45), true, 'Mốc vừa bị timeout phải đang trong trạng thái cooldown');
    const activeCds = bounceCancelNew.getBounceCooldowns();
    const entry = activeCds.find(c => c.key === 'TESTCOIN_123.45');
    assert.ok(entry && entry.remainingMins >= 25 && entry.remainingMins <= 30, `Remaining cooldown phải ~30m, thực tế: ${JSON.stringify(entry)}`);
    bounceCancelNew.clearBounceCooldowns();
  });

  await test('Gói C Ý 2: bot-new riskGatekeeper trả expectedValueRoi & chặn kèo Net EV âm sau phí 0.12%', async () => {
    const badEv = gatekeeperNew.evaluateSignal(
      { symbol: 'ALT', signal: 'LONG', targetLevel: 1.0, score: 6.5, marketCapRank: 80, slPct: 4.0, tpPct: 1.0, leverage: 10 },
      { spreadPct: 0.02 }
    );
    assert.ok(typeof badEv.expectedValueRoi === 'number', 'riskGatekeeper phải trả expectedValueRoi');
    assert.ok(badEv.expectedValueRoi < 0.5, `R:R 0.25 phải có Net EV < 0.5%, thực tế: ${badEv.expectedValueRoi}%`);
    assert.strictEqual(badEv.isApproved, false, 'Kèo Net EV âm phải bị Gatekeeper chặn');
  });

  await test('Gói C Ý 2: train_ai_model.py không còn hardcode Telegram Token & giảm trọng số Shadow xuống <= 0.40', async () => {
    const pySrc = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'train_ai_model.py'), 'utf8');
    assert.ok(!pySrc.includes('AAGTEgJNmAegGPmWUgvd3Lpvtbefv-yn6pg'), 'train_ai_model.py không được hardcode Telegram Bot Token');
    assert.ok(!pySrc.includes('1663202780'), 'train_ai_model.py không được hardcode Telegram Chat ID');
    assert.ok(pySrc.includes('0.40') && pySrc.includes('--bot'), 'train_ai_model.py phải giảm trọng số shadow (0.40) và hỗ trợ --bot');
  });

  await test('Đồng bộ Nearby & Top-8 Rotation: getNearbySymbols loại coin thiếu mốc & lưới <1.5%/>30% trên CẢ 2 bot', async () => {
    const streamNew = require('../src/pp369/stream');
    const streamH4 = require('../../src/pp369/stream');
    const syms = ['VALID_NEAR', 'NO_LEVEL', 'NARROW_GRID', 'WIDE_GRID', 'FAR_COIN'];
    const levelCache = {
      VALID_NEAR:  { longEntry: 100, shortEntry: 104, step: 4 },    // grid 4% -> hợp lệ, giá 100.3 cách 0.3% <= 0.5%
      // NO_LEVEL: không có trong cache -> phải bị loại (hết bug đếm ảo 124 coin!)
      NARROW_GRID: { longEntry: 100, shortEntry: 101, step: 1 },    // grid 1% < 1.5% -> phải bị loại
      WIDE_GRID:   { longEntry: 100, shortEntry: 140, step: 40 },   // grid 40% > 30% -> phải bị loại
      FAR_COIN:    { longEntry: 100, shortEntry: 105, step: 5 },    // grid 5% nhưng giá 102.5 cách 2.4% > 0.5% -> loại khi strict=true
    };
    const prices = { VALID_NEAR: 100.3, NO_LEVEL: 50, NARROW_GRID: 100.1, WIDE_GRID: 100.2, FAR_COIN: 102.5 };

    const nearNew = streamNew.getNearbySymbols(syms, levelCache, 0.005, true, prices);
    const nearH4  = streamH4.getNearbySymbols(syms, levelCache, 0.005, true, prices);
    assert.deepStrictEqual(nearNew, ['VALID_NEAR'], `bot-new chỉ được giữ VALID_NEAR, thực tế: ${JSON.stringify(nearNew)}`);
    assert.deepStrictEqual(nearH4,  ['VALID_NEAR'], `bot-h4 chỉ được giữ VALID_NEAR, thực tế: ${JSON.stringify(nearH4)}`);

    // Kiểm tra code rotation & refresh mốc đã đồng bộ ở cả 2 file
    const jobSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'job.js'), 'utf8');
    const h4Src  = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    assert.ok(jobSrc.includes('POLL_ROTATION_TTL_MS') && jobSrc.includes('prePopulateLevelCache(symbols, getPrices())'), 'bot-new phải có xoay vòng Top 8 và refresh levelCache định kỳ');
    assert.ok(h4Src.includes('POLL_ROTATION_TTL_MS') && h4Src.includes('MAX_SIGNAL_QUEUE_LEN'), 'bot-h4 phải có xoay vòng Top 8 và giới hạn chiều dài signalCheckQueue');
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // PART D: BOT-NEW AI GATEKEEPER & SHADOW TRACKER SYNC (GÓI 1 & GÓI 2)
  // ═══════════════════════════════════════════════════════════════════════════
  const shadowNew = require('../src/services/shadowTracker');

  await test('Gói 1: riskGatekeeper chặn thưởng Pinbar khi dính hasCriticalRisk, tách rõ Vi phạm/Hỗ trợ & đồng bộ vi cấu trúc M15/Vol', async () => {
    const sig = { symbol: 'LOWCAP', signal: 'LONG', targetLevel: 10.0, score: 8.5, marketCapRank: 250, slPct: 2.0, tpPct: 4.0, leverage: 5 };
    const pinbarH1 = { open: 10.08, close: 10.12, high: 10.15, low: 9.85 };

    // 1. Khi có INTERACTION_STALE_BOUNCE_RUNAWAY (critical risk), H1_REJECT_PINBAR KHÔNG được cộng thưởng (+40% cũ)
    const resCrit = gatekeeperNew.evaluateSignal(sig, {
      candleH1: pinbarH1,
      preEntryBouncePct: 3.5,
      spreadPct: 0.07 // Rank 250 (lowcap threshold 0.08) -> chỉ SPREAD_MEDIUM_CAUTION, không bị phạt oan SPREAD_WIDE_DANGER!
    });
    assert.strictEqual(resCrit.features.spread_slippage, 'SPREAD_MEDIUM_CAUTION', 'Lowcap Rank 250 spread 0.07% phải là CAUTION, không phải DANGER');
    assert.ok(!resCrit.keyFactors.some(f => f.includes('H1_REJECT_PINBAR (+')), `Pinbar không được cộng thưởng khi đang critical risk: ${JSON.stringify(resCrit.keyFactors)}`);
    assert.ok(typeof resCrit.approvalThresholdPct === 'number' && resCrit.approvalThresholdPct >= 30, 'Phải trả approvalThresholdPct động từ mô hình AI');

    // 2. Phát hiện MARUBOZU xả dốc, OPPOSING_WICK_TRAP & VOL_BURST_DANGER
    const marubozuDump = { open: 10.20, high: 10.21, low: 9.95, close: 9.96 };
    const resBurst = gatekeeperNew.evaluateSignal(sig, { candleM15: marubozuDump, m15VolRatio: 3.5 });
    assert.strictEqual(resBurst.features.candle_shape, 'CANDLE_MARUBOZU_DUMP', 'Phải nhận diện CANDLE_MARUBOZU_DUMP');
    assert.strictEqual(resBurst.features.realtime_volume, 'VOL_BURST_DANGER', 'Phải nhận diện VOL_BURST_DANGER');
    assert.strictEqual(resBurst.isApproved, false, 'Marubozu xả dốc + nổ volume phải bị VETO');

    const oppWickCandle = { open: 10.05, close: 10.02, high: 10.30, low: 10.00 };
    const resWick = gatekeeperNew.evaluateSignal(sig, { candleM15: oppWickCandle });
    assert.strictEqual(resWick.features.wick_rejection, 'OPPOSING_WICK_TRAP', 'Râu trên dài >=50% khi LONG phải kích hoạt OPPOSING_WICK_TRAP');

    // 3. Kiểm tra signalEngine.js đã dùng realRank thay vì hardcode isTier1 ? 20 : 100
    const seSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'signalEngine.js'), 'utf8');
    assert.ok(seSrc.includes('rank: realRank') && seSrc.includes('marketCapRank: realRank'), 'signalEngine phải truyền realRank vào riskGatekeeper');
    assert.ok(!seSrc.includes('>= 40% [Risk Gatekeeper]'), 'signalEngine không được in cứng >= 40% trong log AI APPROVED');
  });

  await test('Gói 2: bot-new ShadowTracker hỗ trợ PENDING_LIMIT, BE 50% TP (+0.14%), Fractal Trailing SL & tính USD theo margin/leverage thật', async () => {
    shadowNew.clearActiveShadowsForTest();

    // 1. Chờ khớp Limit (markPrice 102 > entry 100 cho LONG -> PENDING_LIMIT)
    const p1 = shadowNew.registerShadowTrade({
      symbol: 'ETH_TEST',
      direction: 'LONG',
      entryPrice: 100,
      markPrice: 102,
      slPrice: 98,
      tpPrice: 104,
      leverage: 10,
      margin: 20,
      gridWidthPct: 4.0,
      total: 8.5
    }, 'TEST_PENDING_LIMIT');
    assert.strictEqual(p1.status, 'PENDING_LIMIT', 'Giá hiện tại > Entry LONG phải ở trạng thái PENDING_LIMIT');
    assert.strictEqual(p1.isFilled, false);
    assert.strictEqual(shadowNew.isShadowPositionActive('ETH_TEST', 'LONG'), true, 'PENDING_LIMIT phải được tính là active shadow để chống spam');

    // Giá chưa chạm 100 (101) -> chưa khớp, không tính TP/SL
    let res = shadowNew.updateShadowPrices({ ETH_TEST: 101 });
    assert.strictEqual(res.length, 0);

    // Giá chạm 100 -> khớp Limit -> ACTIVE
    res = shadowNew.updateShadowPrices({ ETH_TEST: 100 });
    assert.strictEqual(res.length, 0);
    assert.strictEqual(shadowNew.getActiveShadowPositions()[p1.id].status, 'ACTIVE', 'Chạm Entry 100 phải chuyển sang ACTIVE');

    // Chạm 50% TP (102) -> kích hoạt BE @ 100 * 1.0014 = 100.14
    res = shadowNew.updateShadowPrices({ ETH_TEST: 102.1 });
    assert.strictEqual(res.length, 0);
    const activeAfterBe = shadowNew.getActiveShadowPositions()[p1.id];
    assert.strictEqual(activeAfterBe.isBeTriggered, true, 'Chạm 50% TP phải kích hoạt BE');
    assert.ok(Math.abs(activeAfterBe.slPrice - 100.14) < 1e-6, `SL BE phải có đệm phí 0.14% (100.14), thực tế: ${activeAfterBe.slPrice}`);

    // Kiểm tra Williams Fractal Trailing SL (tạo đáy fractal tại 101.5 -> candidate SL = 101.5 * 0.9985 = 101.34775)
    const now = Date.now();
    const mockCandles = [
      { openTime: now + 1 * 3600_000, open: 102.0, high: 102.5, low: 101.8, close: 102.2 },
      { openTime: now + 2 * 3600_000, open: 102.2, high: 102.4, low: 101.7, close: 101.9 },
      { openTime: now + 3 * 3600_000, open: 101.9, high: 102.1, low: 101.5, close: 102.0 }, // Fractal Low = 101.5
      { openTime: now + 4 * 3600_000, open: 102.0, high: 102.6, low: 101.8, close: 102.5 },
      { openTime: now + 5 * 3600_000, open: 102.5, high: 103.0, low: 102.2, close: 102.8 },
      { openTime: now + 6 * 3600_000, open: 102.8, high: 103.2, low: 102.6, close: 103.1 }, // live candle
    ];
    const trailed = shadowNew.applyFractalTrailingSl(activeAfterBe, mockCandles, 'H1', 3600_000);
    assert.strictEqual(trailed, true, 'Fractal Low 101.5 phải dời SL lên 101.34775');
    assert.ok(Math.abs(activeAfterBe.slPrice - 101.5 * 0.9985) < 1e-4, `SL Fractal không khớp: ${activeAfterBe.slPrice}`);

    // Giá quay về chạm SL trailing 101.30 -> chốt SAVED_BE với lãi USD thực theo margin $20 * 10x!
    res = shadowNew.updateShadowPrices({ ETH_TEST: 101.30 });
    assert.strictEqual(res.length, 1);
    assert.strictEqual(res[0].status, 'SAVED_BE', 'Chạm SL sau khi đã BE/Fractal phải đóng là SAVED_BE');
    assert.strictEqual(res[0].outcome, 'SAVED_BE');
    assert.ok(res[0].pnlUsd > 2.5 && res[0].pnlUsd < 2.9, `PnL USD phải tính theo margin $20 * 10x (~+$2.70), thực tế: $${res[0].pnlUsd}`);

    // 2. Test BOUNCE_CANCEL khi giá nảy xa trước khi khớp Limit
    const p2 = shadowNew.registerShadowTrade({
      symbol: 'XRP_TEST',
      direction: 'LONG',
      entryPrice: 1.0,
      markPrice: 1.005,
      slPrice: 0.98,
      tpPrice: 1.04,
      leverage: 5,
      margin: 10,
      gridWidthPct: 4.0,
      total: 8.0
    }, 'TEST_BOUNCE_CANCEL');
    assert.strictEqual(p2.status, 'PENDING_LIMIT');
    res = shadowNew.updateShadowPrices({ XRP_TEST: 1.02 }); // +2.0% >= 1.5% bounceCancelPct
    assert.strictEqual(res.length, 1);
    assert.strictEqual(res[0].status, 'BOUNCE_CANCEL', 'Giá nảy xa >=1.5% trước khi khớp Limit phải hủy BOUNCE_CANCEL');
    assert.strictEqual(res[0].pnlUsd, 0);

    shadowNew.clearActiveShadowsForTest();
  });

  await test('bot-h4 aiReviewer: M15 hạ nhiệt (INIT) không bị báo bão giả VOL_BURST/x0.55 & btc_wave mặc định BTC_NEUTRAL (không cộng oan +2% ngưỡng)', async () => {
    // 1. Ca INIT LONG: H1/M15 cũ từng rung nhưng M15 hiện tại đã co hẹp (0.9%, vol 0.24x)
    const initRaw = {
      marketMetrics: {
        m15RangePct: 0.9, m15VolRatio: 0.24,
        h1RangePct: 4.27, h1VolRatio: 2.53,
        lastClosedM15RangePct: 3.33, lastClosedH1RangePct: 3.05,
        max3H1RangePct: 4.27, m15IsGreen: false, m15BodyPct: 0.65
      },
      microstructure: { spread: 'SPREAD_TIGHT_SAFE', spreadPct: 0.02, cvd: 'CVD_NEUTRAL', takerBuyRatio: 0.423, wall: 'WALL_CLEAR_PATH' }
    };
    const initRes = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'INIT', signal: 'LONG', targetLevel: 0.0879, score: 8, marketCapRank: 569, gridWidthPct: 3.41, actualSlPct: 3.24, actualTpPct: 6.62, leverage: 3, scoreReasons: ['RSI1D 41 xác nhận LONG (+1)', 'Tại S/R 4H (+2)'] },
      initRaw
    );
    assert.ok(!initRes.keyFactors.some(f => f.includes('VOL_BURST_DANGER')), `M15 đã cạn vol (0.24x) & biên độ 0.9% không được phạt VOL_BURST_DANGER từ H1 cũ: ${JSON.stringify(initRes.keyFactors)}`);
    assert.ok(!initRes.keyFactors.some(f => f.includes('H1_VOLATILE_DANGER (x0.55)')), `Bão đã hạ nhiệt trên M15 không được phạt mức tâm bão x0.55: ${JSON.stringify(initRes.keyFactors)}`);
    assert.ok(initRes.threshold <= 50.0, `Khi thiếu dữ liệu btcWave không được cộng oan +2% ngưỡng lên 52%, thực tế: ${initRes.threshold}%`);

    // 2. Ca BTC SHORT đang Flash Pump thật (M15 3.55%, vol 16.62x) vẫn PHẢI bị VETO dứt khoát
    const btcRaw = {
      btcFlashPump: true,
      marketMetrics: {
        m15RangePct: 3.55, m15VolRatio: 16.62,
        h1RangePct: 4.14, h1VolRatio: 4.13,
        lastClosedM15RangePct: 0.41, lastClosedH1RangePct: 0.63,
        max3H1RangePct: 4.14, m15IsGreen: true, m15BodyPct: 2.66
      },
      microstructure: { spread: 'SPREAD_TIGHT_SAFE', spreadPct: 0.02, cvd: 'CVD_DIVERGENCE_OPPOSING', takerBuyRatio: 0.591, wall: 'WALL_CLEAR_PATH' }
    };
    const btcRes = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'BTC', signal: 'SHORT', targetLevel: 63608.3, score: 9, marketCapRank: 1, gridWidthPct: 4.71, actualSlPct: 3.24, actualTpPct: 9.23, leverage: 5, scoreReasons: ['MACD BEARISH (+1)'] },
      btcRaw
    );
    assert.ok(btcRes.keyFactors.some(f => f.includes('VOL_BURST_DANGER')), `Nổ vol 16.62x M15 phải vẫn phạt VOL_BURST_DANGER: ${JSON.stringify(btcRes.keyFactors)}`);
    assert.strictEqual(btcRes.isApproved, false, 'BTC SHORT ngược cơn Flash Pump 16.6x vol bắt buộc vẫn phải bị VETO');
  });

  await test('Tick-Aware Spread Guard (cả 2 bot): ZETA giá nhỏ hở 2–3 tick không bị VETO oan, 4+ tick vẫn VETO; BTC giữ nguyên 0.04%', async () => {
    // ZETA @ $0.02536, tickSize = 0.00001 -> 1 tick = 0.0394%, 3.5 tick = 0.138%
    const zetaSig = { symbol: 'ZETA', signal: 'LONG', targetLevel: 0.02536, score: 10, marketCapRank: 250, slPct: 3.2, tpPct: 7.3, leverage: 3 };
    const zeta3Ticks = gatekeeperNew.evaluateSignal(zetaSig, { spreadPct: 0.118, tickSize: 0.00001 });
    assert.strictEqual(zeta3Ticks.features.spread_slippage, 'SPREAD_MEDIUM_CAUTION', 'ZETA hở 3 tick (0.118% < 0.138%) không được dính SPREAD_WIDE_DANGER');
    assert.strictEqual(zeta3Ticks.isApproved, true, 'ZETA 10đ hở 3 tick bình thường phải được duyệt');

    const zeta4Ticks = gatekeeperNew.evaluateSignal(zetaSig, { spreadPct: 0.158, tickSize: 0.00001 });
    assert.strictEqual(zeta4Ticks.features.spread_slippage, 'SPREAD_WIDE_DANGER', 'ZETA hở >=4 tick (0.158% > 0.138%) phải bị SPREAD_WIDE_DANGER');
    assert.strictEqual(zeta4Ticks.isApproved, false);

    // bot-h4 aiReviewer đồng bộ y hệt
    const zetaH4Safe = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'ZETA', signal: 'LONG', targetLevel: 0.02536, score: 10, marketCapRank: 250, gridWidthPct: 4.0, actualSlPct: 3.2, actualTpPct: 7.3, leverage: 3, scoreReasons: [] },
      { spreadPct: 0.118, tickSize: 0.00001 }
    );
    assert.ok(!zetaH4Safe.keyFactors.some(f => f.includes('SPREAD_WIDE_DANGER')), `bot-h4 không được phạt ZETA 3 tick là SPREAD_WIDE_DANGER: ${JSON.stringify(zetaH4Safe.keyFactors)}`);

    // BTC @ $60,000, tickSize = 0.1 (1 tick = 0.00017%) -> giữ nguyên ngưỡng khắt khe 0.040%
    const btcSig = { symbol: 'BTC', signal: 'LONG', targetLevel: 60000, score: 8, marketCapRank: 1, slPct: 2.0, tpPct: 4.0, leverage: 5 };
    const btcWide = gatekeeperNew.evaluateSignal(btcSig, { spreadPct: 0.05, tickSize: 0.1 });
    assert.strictEqual(btcWide.features.spread_slippage, 'SPREAD_WIDE_DANGER', 'BTC spread 0.05% > 0.04% vẫn phải bị SPREAD_WIDE_DANGER');
  });

  await test('Bỏ cộng tay +1%/+2% threshold, VOL_DRY trung tính 1.00 & nhận diện S/R 4H mới (BNB/ZETA)', async () => {
    const learnedTh = aiReviewerH4.getAIModelConfig()?.optimalThresholds?.uniform ?? 48;
    const bnbRes = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'BNB', signal: 'LONG', targetLevel: 539.67, score: 7, marketCapRank: 4, gridWidthPct: 4.0, actualSlPct: 3.24, actualTpPct: 5.36, leverage: 5, scoreReasons: ['Tại S/R 4H (0.1%, 1x test) (+2)', 'EMA 1H thuận LONG (+1)'] },
      { btcWave: 'BTC_COUNTER', trend: 'TREND_CONFLICT', marketMetrics: { m15RangePct: 0.5, m15VolRatio: 0.35, h1RangePct: 1.8, h1VolRatio: 0.9 } }
    );
    assert.strictEqual(bnbRes.threshold, learnedTh, `Threshold phải giữ nguyên mốc AI tự học (${learnedTh}%), không cộng tay: ${bnbRes.threshold}`);
    assert.ok(!bnbRes.keyFactors.some(f => f.includes('VOL_DRY')), `VOL_DRY phải trung tính 1.00, không phạt -8%: ${JSON.stringify(bnbRes.keyFactors)}`);
    assert.ok(!bnbRes.reason.includes('thiếu cản'), `BNB có 'Tại S/R 4H' tuyệt đối không được báo thiếu cản: ${bnbRes.reason}`);

    const zetaRes = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'ZETA', signal: 'LONG', targetLevel: 0.02526, score: 8, marketCapRank: 336, gridWidthPct: 4.0, actualSlPct: 3.24, actualTpPct: 5.36, leverage: 3, scoreReasons: ['Gần S/R 4H (0.2%, 2x test) (+1)', '[Độ nảy M1] Giá chớm nảy (0.8% < 1.5%)'] },
      { btcWave: 'BTC_COUNTER', trend: 'TREND_CONFLICT', marketMetrics: { m15RangePct: 0.5, m15VolRatio: 0.35, h1RangePct: 1.8, h1VolRatio: 0.9 } }
    );
    assert.strictEqual(zetaRes.threshold, learnedTh, `ZETA không được bị cộng tay +2% lên ${learnedTh + 2}%: ${zetaRes.threshold}`);
    assert.ok(!zetaRes.reason.includes('thiếu cản'), `ZETA có 'Gần S/R 4H' không được báo thiếu cản: ${zetaRes.reason}`);

    // bot-new VOL_DRY cũng phải trung tính 1.00
    const newDry = gatekeeperNew.evaluateSignal(
      { symbol: 'BNB', signal: 'LONG', targetLevel: 540, score: 8, marketCapRank: 4, slPct: 2.0, tpPct: 4.0, leverage: 5 },
      { m15VolRatio: 0.3 }
    );
    assert.ok(!newDry.keyFactors.some(f => f.includes('VOL_DRY')), `bot-new VOL_DRY phải trung tính 1.00: ${JSON.stringify(newDry.keyFactors)}`);
  });

  await test('Swing Horizon (2x-3x / SL rộng): Nhóm 1 (Sub-5m: Wall, BTC Flash, CVD) & Nhóm 2 (M15: Wick, Marubozu, M15 Puncture, BTC Storm, M15 Pinbar) trên CẢ 2 bot', async () => {
    const sigNewWide = { symbol: 'GALAUSDT', signal: 'LONG', targetLevel: 900, score: 8.5, marketCapRank: 300, slPct: 5.0, tpPct: 9.0, leverage: 3, tickSize: 0.0001 };
    const sigNewTight = { ...sigNewWide, slPct: 1.5, tpPct: 3.0, leverage: 10 };
    const sigH4Wide = { symbol: 'GALA', signal: 'LONG', targetLevel: 900, score: 8.5, marketCapRank: 300, gridWidthPct: 3.3, actualSlPct: 5.0, actualTpPct: 9.0, leverage: 3, scoreReasons: [] };
    const sigH4Tight = { ...sigH4Wide, actualSlPct: 1.5, actualTpPct: 3.0, leverage: 10 };

    // 1. Nhóm 1a — WALL_OPPOSING_BLOCK: nới về x0.90 ở SL rộng / 3x, giữ phạt nặng x0.35 ở SL hẹp / 10x
    const wallNewWide = gatekeeperNew.evaluateSignal(sigNewWide, { orderbookWall: 'WALL_OPPOSING_BLOCK' });
    const wallNewTight = gatekeeperNew.evaluateSignal(sigNewTight, { orderbookWall: 'WALL_OPPOSING_BLOCK' });
    assert.ok(wallNewWide.keyFactors.some(f => f.includes('WALL_OPPOSING_BLOCK (-10%)')), `bot-new wide wall phải là -10%: ${JSON.stringify(wallNewWide.keyFactors)}`);
    assert.ok(wallNewWide.winProbability > wallNewTight.winProbability + 0.15, `bot-new wide wall (${wallNewWide.winProbability}) phải cao hơn rõ rệt tight wall (${wallNewTight.winProbability})`);

    const wallH4Wide = aiReviewerH4.evaluateSignalWithAI(sigH4Wide, { microstructure: { wall: 'WALL_OPPOSING_BLOCK', spread: 'SPREAD_TIGHT_SAFE', cvd: 'CVD_NEUTRAL' } });
    const wallH4Tight = aiReviewerH4.evaluateSignalWithAI(sigH4Tight, { microstructure: { wall: 'WALL_OPPOSING_BLOCK', spread: 'SPREAD_TIGHT_SAFE', cvd: 'CVD_NEUTRAL' } });
    assert.ok(wallH4Wide.keyFactors.some(f => f.includes('WALL_OPPOSING_BLOCK (x0.90)')), `bot-h4 wide wall phải là x0.90: ${JSON.stringify(wallH4Wide.keyFactors)}`);
    assert.ok(wallH4Wide.winProbability > wallH4Tight.winProbability + 15, `bot-h4 wide wall (${wallH4Wide.winProbability}) phải cao hơn rõ rệt tight wall (${wallH4Tight.winProbability})`);

    // 2. Nhóm 1b — BTC_FLASH 3 phút: nới về x0.80 khi nến sạch & SL rộng, nhưng VẪN phạt nặng <= x0.40 khi H1 đâm thủng sâu
    const flashNewWideClean = gatekeeperNew.evaluateSignal(sigNewWide, { btcFlash: 'FLASH_DUMP', btcFlashSeverity: 'SEVERE' });
    const flashNewTight = gatekeeperNew.evaluateSignal(sigNewTight, { btcFlash: 'FLASH_DUMP', btcFlashSeverity: 'SEVERE' });
    assert.ok(flashNewWideClean.keyFactors.some(f => f.includes('BTC_FLASH_DUMP_ACTIVE (-20%)')), `bot-new wide clean flash phải là -20%: ${JSON.stringify(flashNewWideClean.keyFactors)}`);
    assert.ok(flashNewWideClean.winProbability > flashNewTight.winProbability + 0.10, 'bot-new wide clean flash phải cao hơn tight flash');

    const flashNewWideBroken = gatekeeperNew.evaluateSignal(sigNewWide, {
      btcFlash: 'FLASH_DUMP', btcFlashSeverity: 'SEVERE',
      candleH1: { open: 910, high: 912, low: 878, close: 880 }, isLiveCandle: false,
    });
    assert.ok(flashNewWideBroken.keyFactors.some(f => f.includes('BTC_FLASH_DUMP_ACTIVE (-60%)') || f.includes('BTC_FLASH_DUMP_ACTIVE (-65%)')), `bot-new flash + H1 thủng sâu phải giữ phạt nặng: ${JSON.stringify(flashNewWideBroken.keyFactors)}`);

    const flashH4WideClean = aiReviewerH4.evaluateSignalWithAI(sigH4Wide, { btcFlashDump: true, btcFlashSeverity: 'SEVERE' });
    const flashH4Tight = aiReviewerH4.evaluateSignalWithAI(sigH4Tight, { btcFlashDump: true, btcFlashSeverity: 'SEVERE' });
    assert.ok(flashH4WideClean.keyFactors.some(f => f.includes('BTC_FLASH_DUMP_ACTIVE (x0.80)')), `bot-h4 wide clean flash phải là x0.80: ${JSON.stringify(flashH4WideClean.keyFactors)}`);
    assert.ok(flashH4WideClean.winProbability > flashH4Tight.winProbability + 15, `bot-h4 wide clean flash (${flashH4WideClean.winProbability}) phải cao hơn mạnh tight flash (${flashH4Tight.winProbability})`);

    // 3. Nhóm 1c — CVD_SURGE_ALIGNED 5p (bot-h4): giảm trần thưởng về x1.05 ở SL rộng
    const cvdH4Wide = aiReviewerH4.evaluateSignalWithAI(sigH4Wide, { microstructure: { cvd: 'CVD_SURGE_ALIGNED', spread: 'SPREAD_TIGHT_SAFE', wall: 'WALL_CLEAR_PATH' } });
    assert.ok(cvdH4Wide.keyFactors.some(f => f.includes('CVD_SURGE_ALIGNED (x1.05)')), `bot-h4 wide CVD 5p chỉ tối đa x1.05: ${JSON.stringify(cvdH4Wide.keyFactors)}`);

    // 4. Nhóm 2a — OPPOSING_WICK_TRAP: Doji nhỏ 0.3% KHÔNG bị phạt; nến râu ngược thật >=2% bị phạt nhẹ x0.78 ở SL rộng
    const tinyDoji = { open: 901, close: 900.5, high: 902.7, low: 900.0 }; // range = 0.3%
    const resDojiNew = gatekeeperNew.evaluateSignal(sigNewWide, { candleM15: tinyDoji });
    assert.notStrictEqual(resDojiNew.features.wick_rejection, 'OPPOSING_WICK_TRAP', 'bot-new Doji nhỏ 0.3% không được kích hoạt OPPOSING_WICK_TRAP');
    const resDojiH4 = aiReviewerH4.evaluateSignalWithAI(sigH4Wide, { lastM15: tinyDoji });
    assert.ok(!resDojiH4.keyFactors.some(f => f.includes('OPPOSING_WICK_TRAP')), `bot-h4 Doji nhỏ 0.3% không được kích hoạt OPPOSING_WICK_TRAP: ${JSON.stringify(resDojiH4.keyFactors)}`);

    const bigOppWick = { open: 905, close: 902, high: 924, low: 900 }; // range = 2.67% >= 2.0%, upperWick = 19/24 = 79%
    const resBigWickNew = gatekeeperNew.evaluateSignal(sigNewWide, { candleM15: bigOppWick });
    assert.strictEqual(resBigWickNew.features.wick_rejection, 'OPPOSING_WICK_TRAP');
    assert.ok(resBigWickNew.keyFactors.some(f => f.includes('OPPOSING_WICK_TRAP (-22%)')), `bot-new wide big opp wick phải là -22%: ${JSON.stringify(resBigWickNew.keyFactors)}`);
    const resBigWickH4 = aiReviewerH4.evaluateSignalWithAI(sigH4Wide, { lastM15: bigOppWick });
    assert.ok(resBigWickH4.keyFactors.some(f => f.includes('OPPOSING_WICK_TRAP (x0.78)')), `bot-h4 wide big opp wick phải là x0.78: ${JSON.stringify(resBigWickH4.keyFactors)}`);

    // 5. Nhóm 2b — MARUBOZU co giãn theo SL: nến M15 đặc 1.5% là NORMAL với SL 5% (ngưỡng 2.25%), nhưng nến 2.6% vẫn là MARUBOZU_DUMP
    const mildRed = { open: 912, high: 912.5, low: 899, close: 899.2 }; // range 1.50% < 2.25%
    const heavyRed = { open: 922, high: 922.5, low: 898.5, close: 899 }; // range 2.67% >= 2.25%
    assert.strictEqual(gatekeeperNew.extractGatekeeperFeatures(sigNewWide, { candleM15: mildRed }).candle_shape, 'CANDLE_NORMAL', 'bot-new SL 5% nến đỏ 1.5% -> CANDLE_NORMAL');
    assert.strictEqual(gatekeeperNew.extractGatekeeperFeatures(sigNewWide, { candleM15: heavyRed }).candle_shape, 'CANDLE_MARUBOZU_DUMP', 'bot-new SL 5% nến đỏ 2.67% -> CANDLE_MARUBOZU_DUMP');
    assert.strictEqual(gatekeeperNew.extractGatekeeperFeatures(sigNewTight, { candleM15: mildRed }).candle_shape, 'CANDLE_MARUBOZU_DUMP', 'bot-new SL 1.5% nến đỏ 1.5% vẫn -> CANDLE_MARUBOZU_DUMP');

    // 6. Nhóm 2c — M15_PUNCTURED_DEEP đơn lẻ khi H1 giữ mốc -> giảm phạt về x0.80 ở SL rộng; H1 thủng sâu VẪN phạt nặng!
    const h1Hold = { open: 905, high: 912, low: 898, close: 902 };
    const m15Deep = { open: 905, high: 906, low: 879, close: 880 }; // 2.22% dưới 900 (>1.75% deepTh)
    const m15OnlyNew = gatekeeperNew.evaluateSignal(sigNewWide, { candleH1: h1Hold, candleM15: m15Deep, isLiveCandle: false });
    assert.ok(m15OnlyNew.keyFactors.some(f => f.includes('INTERACTION_M15_PUNCTURED_DEEP (-20%)')), `bot-new M15 thủng đơn lẻ khi H1 giữ mốc phải là -20%: ${JSON.stringify(m15OnlyNew.keyFactors)}`);
    const h1DeepNew = gatekeeperNew.evaluateSignal(sigNewWide, { candleH1: m15Deep, candleM15: h1Hold, isLiveCandle: false });
    assert.ok(h1DeepNew.winProbability < m15OnlyNew.winProbability, 'H1 thủng sâu (dù M15 bình ổn, x0.65) vẫn phải bị phạt nặng hơn M15 thủng đơn lẻ (x0.80)');
    const h1M15DeepNew = gatekeeperNew.evaluateSignal(sigNewWide, { candleH1: m15Deep, candleM15: m15Deep, isLiveCandle: false });
    assert.ok(h1M15DeepNew.winProbability < m15OnlyNew.winProbability - 0.15, 'Cả H1+M15 cùng thủng sâu phải bị phạt nặng hơn hẳn M15 thủng đơn lẻ');

    // 7. Nhóm 2d — BTC_STORM_VOLATILE (bot-h4): thuận chiều (LONG + BTC PUMP) không phạt (x1.00); ngược chiều <1.8% chỉ phạt x0.78
    const stormAligned = aiReviewerH4.evaluateSignalWithAI(sigH4Wide, { signalMetrics: { btcStorm: 'BTC_STORM_VOLATILE', btcStormDir: 'PUMP', btcM15Pct: 1.25 } });
    assert.ok(!stormAligned.keyFactors.some(f => f.includes('BTC_STORM_VOLATILE')), `bot-h4 LONG + BTC PUMP không được phạt BTC_STORM_VOLATILE: ${JSON.stringify(stormAligned.keyFactors)}`);
    const stormOppWide = aiReviewerH4.evaluateSignalWithAI(sigH4Wide, { signalMetrics: { btcStorm: 'BTC_STORM_VOLATILE', btcStormDir: 'DUMP', btcM15Pct: 1.25 } });
    assert.ok(stormOppWide.keyFactors.some(f => f.includes('BTC_STORM_VOLATILE (x0.78)')), `bot-h4 wide SL + BTC DUMP 1.25% phải phạt x0.78: ${JSON.stringify(stormOppWide.keyFactors)}`);

    // 8. Nhóm 2e — M15 Pinbar trần thưởng giảm về x1.05 ở SL rộng, H1 Pinbar vẫn giữ cao hơn
    const pinbarC = { open: 905, close: 907, high: 909, low: 895 };
    const m15PinNew = gatekeeperNew.evaluateSignal(sigNewWide, { candleM15: pinbarC });
    const h1PinNew = gatekeeperNew.evaluateSignal(sigNewWide, { candleH1: pinbarC });
    assert.ok(m15PinNew.keyFactors.some(f => f.includes('M15_REJECT_PINBAR (+5%)')), `bot-new wide M15 Pinbar chỉ thưởng +5%: ${JSON.stringify(m15PinNew.keyFactors)}`);
    assert.ok(h1PinNew.winProbability > m15PinNew.winProbability, 'H1 Pinbar phải có trọng số thưởng cao hơn M15 Pinbar');
  });

  await test('bot-h4 PreLimitGatekeeper & AI_PREFILL_CANCEL đồng bộ SL rộng / 2x-4x', async () => {
    const { checkPreLimitTacticalGatekeeper } = require('../../src/trader/autoTrade');
    // 1. Nến M15 đỏ thân 1.2% (râu dưới 5%): chặn ở SL hẹp 1.5%/10x, NHƯNG cho qua ở SL rộng 5%/3x (ngưỡng 2.25%)
    const mildMaru = { open: 101.2, high: 101.25, low: 99.95, close: 100.0 };
    const heavyMaru = { open: 102.6, high: 102.65, low: 99.95, close: 100.0 };
    assert.strictEqual(checkPreLimitTacticalGatekeeper({ sym: 'GALA', signal: 'LONG', targetLevel: 100, markPrice: 100.1, currM15: mildMaru, slPct: 1.5, leverage: 10 }).passed, false, 'SL hẹp 1.5% phải chặn M15 đỏ 1.2%');
    assert.strictEqual(checkPreLimitTacticalGatekeeper({ sym: 'GALA', signal: 'LONG', targetLevel: 100, markPrice: 100.1, currM15: mildMaru, slPct: 5.0, leverage: 3 }).passed, true, 'SL rộng 5% phải cho qua M15 đỏ 1.2% (<2.25%)');
    assert.strictEqual(checkPreLimitTacticalGatekeeper({ sym: 'GALA', signal: 'LONG', targetLevel: 100, markPrice: 100.1, currM15: heavyMaru, slPct: 5.0, leverage: 3 }).passed, false, 'SL rộng 5% vẫn phải chặn M15 đỏ 2.6% (>=2.25%)');

    // 2. Taker Sell 80% (takerBuyRatio=0.20): chặn ở SL hẹp (>=75%), cho qua ở SL rộng 5%/3x (<88%); Taker Sell 90% (0.10) vẫn chặn
    assert.strictEqual(checkPreLimitTacticalGatekeeper({ sym: 'GALA', signal: 'LONG', targetLevel: 100, markPrice: 100.1, microstructure: { takerBuyRatio: 0.20, wall: 'WALL_CLEAR_PATH' }, slPct: 1.5, leverage: 10 }).passed, false, 'SL hẹp phải chặn Taker Sell 80%');
    assert.strictEqual(checkPreLimitTacticalGatekeeper({ sym: 'GALA', signal: 'LONG', targetLevel: 100, markPrice: 100.1, microstructure: { takerBuyRatio: 0.20, wall: 'WALL_CLEAR_PATH' }, slPct: 5.0, leverage: 3 }).passed, true, 'SL rộng 5%/3x cho qua Taker Sell 80% (<88%)');
    assert.strictEqual(checkPreLimitTacticalGatekeeper({ sym: 'GALA', signal: 'LONG', targetLevel: 100, markPrice: 100.1, microstructure: { takerBuyRatio: 0.10, wall: 'WALL_CLEAR_PATH' }, slPct: 5.0, leverage: 3 }).passed, false, 'SL rộng 5%/3x vẫn phải chặn Taker Sell 90% (>=88%)');
    assert.strictEqual(checkPreLimitTacticalGatekeeper({ sym: 'GALA', signal: 'LONG', targetLevel: 100, markPrice: 100.1, microstructure: { takerBuyRatio: 0.50, wall: 'WALL_CRUSHING_ENTRY' }, slPct: 5.0, leverage: 3 }).passed, false, 'WALL_CRUSHING_ENTRY vẫn phải chặn ngay cả SL rộng');

    // 3. Kiểm tra AI_PREFILL_CANCEL đã truyền { slPct, leverage } vào scanMicrostructure
    const atSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    assert.ok(atSrc.includes('scanMicrostructure(sym, entry, meta.tierTpPrice || 0, side, rank, { slPct: metaSlPct, leverage: metaLev })'), 'AI_PREFILL_CANCEL phải truyền { slPct, leverage } vào scanMicrostructure');
    assert.ok(atSrc.includes('sigForAI.leverage = prelimRetest.leverage;'), 'H1 Retest phải truyền sigForAI.leverage cho AI Reviewer');

    // 4. bot-h4 aiReviewer: cờ isPreEntryStale/isPreEntryExtremeStale cũ không được ghi đè ngưỡng bounce đã co giãn theo SL
    const resBounceNoOverride = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'GALA', signal: 'LONG', targetLevel: 900, score: 8.5, marketCapRank: 300, gridWidthPct: 3.3, actualSlPct: 5.0, actualTpPct: 9.0, leverage: 3, scoreReasons: [] },
      { maxRecentBouncePct: 1.8, preEntryBouncePct: 1.5, isPreEntryStale: true, isPreEntryExtremeStale: true }
    );
    assert.ok(!resBounceNoOverride.keyFactors.some(f => f.includes('BOUNCE_STALE') || f.includes('INTERACTION_STALE_BOUNCE')), `bot-h4 SL 5% bounce 1.8% (<2.25%) không được bị cờ cũ ép thành STALE: ${JSON.stringify(resBounceNoOverride.keyFactors)}`);

    // 5. bot-new signalEngine không hard-block BTC_FLASH SEVERE trước Risk Gatekeeper & index.js log đủ ShadowReEval
    const seSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'signalEngine.js'), 'utf8');
    assert.ok(!seSrc2.includes('[VETO BTC Flash Guard SEVERE]'), 'bot-new signalEngine phải chuyển giao BTC_FLASH SEVERE sang Risk Gatekeeper giống bot-h4');
    const idxSrc = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    assert.ok(idxSrc.includes('Shadow Re-Eval:') && idxSrc.includes('không giới hạn trần'), 'bot-new index.js phải log đầy đủ lịch Shadow Re-Eval & tuổi >=15p');

    // 6. Case thực tế CELO SHORT @ $0.061 (SL 3.25%, TP 9.62%, 3x): m15Vol >= 3.0 với biên độ M15 bình thường KHÔNG được phạt kép M15_VOLATILE_DANGER + VOL_BURST_DANGER x0.65, và BOUNCE_MODERATE phải trung tính 1.00
    const celoRes = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'CELO', signal: 'SHORT', targetLevel: 0.061, score: 8.0, marketCapRank: 396, gridWidthPct: 4.9, actualSlPct: 3.25, actualTpPct: 9.62, leverage: 3, scoreReasons: [] },
      { marketMetrics: { h1RangePct: 2.8, m15RangePct: 1.6, m15VolRatio: 3.5 }, maxRecentBouncePct: 0.60, preEntryBouncePct: 1.50 }
    );
    assert.ok(!celoRes.keyFactors.some(f => f.includes('M15_VOLATILE_DANGER') || f.includes('M15_VOLUME_SURGE')), `CELO biên độ M15 1.6% không được bị phạt M15_VOLATILE_DANGER/SURGE chỉ vì m15Vol=3.5: ${JSON.stringify(celoRes.keyFactors)}`);
    assert.ok(!celoRes.keyFactors.some(f => f.includes('BOUNCE_MODERATE (x0.')), `BOUNCE_MODERATE phải trung tính 1.00, không phạt oan: ${JSON.stringify(celoRes.keyFactors)}`);
    assert.ok(celoRes.keyFactors.some(f => f.includes('VOL_BURST_DANGER (x0.92)')), `CELO nến sạch 3x/SL 3.25% phải được nới VOL_BURST_DANGER về x0.92 thay vì x0.65: ${JSON.stringify(celoRes.keyFactors)}`);
    assert.ok(celoRes.winProbability >= 47.0, `CELO sau khi vá phạt kép phải đạt WinProb >= 47% (thực tế: ${celoRes.winProbability}%)`);

    // 7. Case thực tế AKE LONG trên bot-new (9.12 / 6.08 = 1.4999999999999998): tradeMonitor không được SKIP R:R vì lỗi dấu phẩy động IEEE 754 hay MIN_RR_RATIO=1.5
    const tmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeMonitor.js'), 'utf8');
    assert.ok(tmSrc.includes('rrInitial + 1e-6 < effMinRr') && tmSrc.includes('Math.min(MIN_RR_RATIO, 1.48)'), 'tradeMonitor.js phải có tolerance 1e-6 và effMinRr <= 1.48 cho lệnh định lượng');

    // 8. RR_BLOCKED_BY_MAJOR_SR (R:R >= 1.0): đưa vào Shadow với SL/TP thật, cho Shadow Re-Eval xét lại trên cả 2 bot, nhưng loại trừ khỏi train_ai_model.py
    const { isShadowEligibleForReeval: isEligNew } = require('../src/job');
    const nowRe = Date.now();
    const rrBlockedShadow = {
      symbol: 'PORTAL', direction: 'LONG', status: 'PENDING_LIMIT',
      entryPrice: 0.01306, slPrice: 0.01240, tpPrice: 0.01386,
      openedAtMs: nowRe - 20 * 60_000,
      vetoReason: 'RR_BLOCKED_BY_MAJOR_SR (Cản cứng D1 S/R-Flip chặn tại R:R = 1.23 < 1.48)',
    };
    const eligRes = isEligNew(rrBlockedShadow, 0.01300, nowRe);
    assert.strictEqual(eligRes.eligible, true, `RR_BLOCKED_BY_MAJOR_SR phải đủ điều kiện cho Shadow Re-Eval xét lại: ${JSON.stringify(eligRes)}`);
    const trainPySrc = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'train_ai_model.py'), 'utf8');
    assert.ok(trainPySrc.includes('RR_BLOCKED_BY_MAJOR_SR') && trainPySrc.includes('excludeFromRetrain'), 'train_ai_model.py phải loại trừ RR_BLOCKED_BY_MAJOR_SR khỏi mẫu train');

    // 9. Tắt mặc định Heartbeat 15p (cả 2 bot), tắt DailyReporter 07:00 mặc định, sửa làm tròn WinProb bot-new & trung tính CVD_DIVERGENCE_OPPOSING bot-h4
    assert.ok(atSrc.includes("process.env.ENABLE_HEARTBEAT_TELEGRAM === 'true'"), 'bot-h4 phải tắt mặc định Telegram NHỊP TIM QUÉT 15 PHÚT');
    assert.ok(atSrc.includes("process.env.ENABLE_DAILY_REPORT === 'true'"), 'bot-h4 phải tắt mặc định DailyReporter 07:00');
    const jobSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'job.js'), 'utf8');
    assert.ok(jobSrc.includes("process.env.ENABLE_HEARTBEAT_TELEGRAM === 'true'"), 'bot-new phải tắt mặc định Telegram NHỊP TIM QUÉT 15 PHÚT');
    const gkSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'riskGatekeeper.js'), 'utf8');
    assert.ok(gkSrc.includes('const winProbPct = parseFloat((winProbability * 100).toFixed(1));') && gkSrc.includes('const isWinProbOk = winProbPct >= approvalThresholdPct;'), 'bot-new phải so ngưỡng theo winProbPct làm tròn 1 chữ số thập phân');
    const cvdOppH4 = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'AERO', signal: 'LONG', targetLevel: 1.0, score: 8.5, marketCapRank: 93, gridWidthPct: 4.0, actualSlPct: 4.5, actualTpPct: 9.0, leverage: 3, scoreReasons: [] },
      { microstructure: { cvd: 'CVD_DIVERGENCE_OPPOSING', spread: 'SPREAD_TIGHT_SAFE', wall: 'WALL_CLEAR_PATH' } }
    );
    assert.ok(!cvdOppH4.keyFactors.some(f => f.includes('CVD_DIVERGENCE_OPPOSING')), `bot-h4 CVD_DIVERGENCE_OPPOSING phải trung tính 1.00: ${JSON.stringify(cvdOppH4.keyFactors)}`);

    // 10. Bỏ hủy LIMIT sau 15 phút (và 1.5h ENTRY_EXPIRY cũ) trên cả 2 bot, thay bằng chấm lại Confluence + AI Reviewer mỗi 2H
    assert.ok(atSrc.includes("process.env.ENABLE_LEGACY_LIMIT_TIMEOUT === 'true'"), 'bot-h4 phải tắt mặc định LIMIT_TIMEOUT 15 phút cũ');
    assert.ok(atSrc.includes("PENDING_LIMIT_REEVAL_HOURS || '2'") && atSrc.includes('LIMIT_REEVAL_2H_CANCEL'), 'bot-h4 phải có cơ chế chấm lại Confluence + AI Reviewer mỗi 2H');
    assert.ok(tmSrc.includes("process.env.ENABLE_LEGACY_LIMIT_TIMEOUT === 'true'"), 'bot-new phải tắt mặc định LIMIT_TIMEOUT 15 phút cũ');
    assert.ok(tmSrc.includes("process.env.ENABLE_LEGACY_ENTRY_EXPIRY === 'true'"), 'bot-new phải tắt mặc định ENTRY_EXPIRY 1.5h cũ');
    assert.ok(jobSrc.includes('setPendingLimitReevalHandler(reevaluatePendingLimitTrade)'), 'bot-new job.js phải tự động đăng ký handler chấm lại LIMIT 2H');

    const { getPendingLimitReevalMs, runPendingLimitReevalIfDue } = require('../src/services/tradeMonitor');
    const { evaluatePendingLimitGatekeeper } = require('../src/services/signalEngine');
    const { reevaluatePendingLimitTrade } = require('../src/job');
    const { isLevelBounceCooldown } = require('../src/services/bounceCancel');
    assert.strictEqual(typeof evaluatePendingLimitGatekeeper, 'function', 'signalEngine phải export evaluatePendingLimitGatekeeper');
    assert.strictEqual(typeof reevaluatePendingLimitTrade, 'function', 'job.js phải export reevaluatePendingLimitTrade');
    assert.strictEqual(getPendingLimitReevalMs(), 2 * 3_600_000, 'Chu kỳ chấm lại LIMIT mặc định phải là 2 giờ');

    const now2h = Date.now();
    // 10a. Chưa tới 2H (1h50p) → không chấm lại, giữ nguyên lệnh
    let calledNotDue = false;
    const trNotDue = {
      id: 'TEST_NOT_DUE', symbol: 'TESTA', direction: 'LONG', entryPrice: 1.0, slPrice: 0.95, targetPrice: 1.08,
      entryFilled: false, status: 'active', binanceEntryOrderId: '1001',
      recommendedAt: new Date(now2h - 110 * 60_000),
    };
    const rNotDue = await runPendingLimitReevalIfDue(trNotDue, 1.01, now2h, 110 * 60_000, {
      skipSave: true, skipWs: true, silent: true,
      handler: async () => { calledNotDue = true; return { keep: false, reason: 'SHOULD_NOT_RUN' }; },
      client: { isEnabled: () => false },
    });
    assert.strictEqual(rNotDue.action, 'not_due');
    assert.strictEqual(calledNotDue, false);
    assert.strictEqual(trNotDue.status, 'active');

    // 10b. Đủ 2H + PASS Confluence & AI → Giữ tiếp LIMIT, cập nhật lastPendingReevalAt & pendingReevalCount, lần check ngay sau chưa đủ 2H mới
    let cancelCallsPass = 0;
    const trPass = {
      id: 'TEST_PASS_2H', symbol: 'TESTB', direction: 'LONG', entryPrice: 2.0, slPrice: 1.9, targetPrice: 2.15,
      entryFilled: false, status: 'active', binanceEntryOrderId: '1002',
      recommendedAt: new Date(now2h - 125 * 60_000),
    };
    const rPass = await runPendingLimitReevalIfDue(trPass, 2.02, now2h, 125 * 60_000, {
      skipSave: true, skipWs: true, silent: true,
      handler: async () => ({ keep: true, score: 8.5, winProbability: 0.562, reason: 'Score 8.5đ >= 8đ | AI 56.2%' }),
      client: {
        isEnabled: () => true,
        getPositionAmt: async () => 0,
        cancelEntryOrder: async () => { cancelCallsPass++; },
      },
    });
    assert.strictEqual(rPass.action, 'kept');
    assert.strictEqual(cancelCallsPass, 0);
    assert.strictEqual(trPass.status, 'active');
    assert.strictEqual(trPass.lastPendingReevalAt, now2h);
    assert.strictEqual(trPass.pendingReevalCount, 1);
    assert.strictEqual(trPass.confluenceScore, 8.5);
    assert.strictEqual(trPass.winProbability, 56.2);
    // 5 phút sau lần pass không được chấm lại sớm
    const rWaitNext = await runPendingLimitReevalIfDue(trPass, 2.02, now2h + 5 * 60_000, 130 * 60_000, {
      skipSave: true, skipWs: true, silent: true,
      handler: async () => ({ keep: false, reason: 'SHOULD_WAIT_2H' }),
      client: { isEnabled: () => false },
    });
    assert.strictEqual(rWaitNext.action, 'not_due');

    // 10c. Đủ 2H + FAIL (Score giảm / AI VETO) → Hủy LIMIT trên sàn, gắn cancelReason & khóa mốc 30p
    let cancelCallsFail = 0;
    const trFail = {
      id: 'TEST_FAIL_2H', symbol: 'TESTC', direction: 'SHORT', entryPrice: 3.1234, targetLevel: 3.1234, slPrice: 3.25, targetPrice: 2.9,
      entryFilled: false, status: 'active', binanceEntryOrderId: '1003',
      recommendedAt: new Date(now2h - 130 * 60_000),
    };
    const rFail = await runPendingLimitReevalIfDue(trFail, 3.05, now2h, 130 * 60_000, {
      skipSave: true, skipWs: true, silent: true,
      handler: async () => ({ keep: false, score: 6.0, reason: 'Confluence 6.0đ < 8đ' }),
      client: {
        isEnabled: () => true,
        getPositionAmt: async () => 0,
        cancelEntryOrder: async () => { cancelCallsFail++; },
      },
    });
    assert.strictEqual(rFail.action, 'canceled');
    assert.strictEqual(rFail.shadowDemoted, false, 'Giá đã chạy >30% TP (32.9%) → hủy hẳn, không đẩy Shadow thừa');
    assert.strictEqual(cancelCallsFail, 1);
    assert.strictEqual(trFail.status, 'canceled');
    assert.strictEqual(trFail.cancelReason, 'limit_reeval_2h_cancel');
    assert.strictEqual(isLevelBounceCooldown('TESTC', 3.1234), true, 'Hủy LIMIT sau chấm lại 2H phải khóa mốc 30p tránh đặt lại ngay');

    // 10c-2. Hủy 2H do Confluence thấp khi giá còn sát Entry (<30% TP) → Đẩy xuống Shadow (PENDING_LIMIT, excludeFromRetrain=true)
    const { getActiveShadowPositions: getSh2h, removeShadowBySymbolDirection: rmSh2h } = require('../src/services/shadowTracker');
    rmSh2h('TESTF', 'LONG');
    const trFailConf = {
      id: 'TEST_FAIL_CONF_2H', symbol: 'TESTF', direction: 'LONG', entryPrice: 10.0, targetLevel: 10.0, slPrice: 9.5, targetPrice: 11.0,
      leverage: 3, margin: 5, entryFilled: false, status: 'active', binanceEntryOrderId: '1006',
      recommendedAt: new Date(now2h - 130 * 60_000),
    };
    const rFailConf = await runPendingLimitReevalIfDue(trFailConf, 10.1, now2h, 130 * 60_000, {
      skipSave: true, skipWs: true, silent: true,
      handler: async () => ({ keep: false, failCategory: 'CONFLUENCE_LOW', score: 6.0, reason: 'Confluence 6.0đ < 7đ' }),
      client: { isEnabled: () => false },
    });
    assert.strictEqual(rFailConf.action, 'canceled');
    assert.strictEqual(rFailConf.shadowDemoted, true, 'Confluence thấp khi giá chưa chạy >30% TP phải đẩy xuống Shadow');
    assert.strictEqual(rFailConf.excludeFromRetrain, true, 'Shadow từ Confluence thấp phải gắn excludeFromRetrain=true');
    const shConf = Object.values(getSh2h()).find(s => s.symbol === 'TESTF' && s.direction === 'LONG');
    assert.ok(shConf, 'Phải tìm thấy vị thế Shadow TESTF LONG');
    assert.strictEqual(shConf.status, 'PENDING_LIMIT', 'Giá 10.1 > entry 10.0 → Shadow phải ở trạng thái PENDING_LIMIT');
    assert.strictEqual(shConf.excludeFromRetrain, true);
    assert.ok(shConf.vetoReason.startsWith('PENDING_LIMIT_REEVAL_2H_CONFLUENCE:'));
    rmSh2h('TESTF', 'LONG');

    // 10c-3. Hủy 2H do AI VETO khi giá còn sát Entry → Đẩy xuống Shadow (excludeFromRetrain=false để AI học)
    rmSh2h('TESTG', 'SHORT');
    const trFailAi = {
      id: 'TEST_FAIL_AI_2H', symbol: 'TESTG', direction: 'SHORT', entryPrice: 20.0, targetLevel: 20.0, slPrice: 21.0, targetPrice: 18.0,
      leverage: 2, margin: 5, entryFilled: false, status: 'active', binanceEntryOrderId: '1007',
      recommendedAt: new Date(now2h - 130 * 60_000),
    };
    const rFailAi = await runPendingLimitReevalIfDue(trFailAi, 19.8, now2h, 130 * 60_000, {
      skipSave: true, skipWs: true, silent: true,
      handler: async () => ({ keep: false, failCategory: 'AI_VETO', score: 8.0, winProbability: 0.31, reason: 'AI VETO: WinProb 31.0% < 40.0%' }),
      client: { isEnabled: () => false },
    });
    assert.strictEqual(rFailAi.action, 'canceled');
    assert.strictEqual(rFailAi.shadowDemoted, true);
    assert.strictEqual(rFailAi.excludeFromRetrain, false, 'Shadow từ AI VETO 2H phải cho phép AI học (excludeFromRetrain=false)');
    const shAi = Object.values(getSh2h()).find(s => s.symbol === 'TESTG' && s.direction === 'SHORT');
    assert.ok(shAi && shAi.status === 'PENDING_LIMIT' && shAi.excludeFromRetrain === false);
    rmSh2h('TESTG', 'SHORT');

    // 10c-4. Hủy 2H do Hard Filter → Hủy hẳn, KHÔNG đẩy xuống Shadow
    const trFailHard = {
      id: 'TEST_FAIL_HARD_2H', symbol: 'TESTH', direction: 'SHORT', entryPrice: 30.0, targetLevel: 30.0, slPrice: 31.5, targetPrice: 27.0,
      leverage: 2, margin: 5, entryFilled: false, status: 'active', binanceEntryOrderId: '1008',
      recommendedAt: new Date(now2h - 130 * 60_000),
    };
    const rFailHard = await runPendingLimitReevalIfDue(trFailHard, 29.9, now2h, 130 * 60_000, {
      skipSave: true, skipWs: true, silent: true,
      handler: async () => ({ keep: false, failCategory: 'HARD_FILTER', score: 0, reason: 'Hard Filter / Confluence loại: FUNDING_CROWDED' }),
      client: { isEnabled: () => false },
    });
    assert.strictEqual(rFailHard.action, 'canceled');
    assert.strictEqual(rFailHard.shadowDemoted, false, 'Hard Filter phải hủy hẳn, không đẩy xuống Shadow');

    // 10d. Đủ 2H nhưng lệnh thực tế đã khớp trên Binance (WS fill bị miss) → Recover TP/SL, KHÔNG hủy
    let tpPlacedRec = 0, slPlacedRec = 0, cancelCallsRec = 0;
    const trRec = {
      id: 'TEST_REC_2H', symbol: 'TESTD', direction: 'LONG', entryPrice: 4.0, slPrice: 3.8, targetPrice: 4.3,
      entryFilled: false, status: 'active', binanceEntryOrderId: '1004',
      recommendedAt: new Date(now2h - 125 * 60_000),
    };
    const rRec = await runPendingLimitReevalIfDue(trRec, 4.01, now2h, 125 * 60_000, {
      skipSave: true, skipWs: true, silent: true,
      handler: async () => ({ keep: false, reason: 'WOULD_CANCEL_IF_UNFILLED' }),
      client: {
        isEnabled: () => true,
        getPositionAmt: async () => 10,
        placeTPAfterEntry: async () => { tpPlacedRec++; return 'TP99'; },
        placeSLAfterFill: async () => { slPlacedRec++; return 'SL99'; },
        cancelEntryOrder: async () => { cancelCallsRec++; },
      },
    });
    assert.strictEqual(rRec.action, 'recovered');
    assert.strictEqual(trRec.entryFilled, true);
    assert.strictEqual(tpPlacedRec, 1);
    assert.strictEqual(slPlacedRec, 1);
    assert.strictEqual(cancelCallsRec, 0);

    // 10e. Lỗi API/TA tạm thời → Fail-open giữ lệnh và hẹn thử lại sau 15 phút
    const trErr = {
      id: 'TEST_ERR_2H', symbol: 'TESTE', direction: 'LONG', entryPrice: 5.0, slPrice: 4.8, targetPrice: 5.3,
      entryFilled: false, status: 'active', binanceEntryOrderId: '1005',
      recommendedAt: new Date(now2h - 125 * 60_000),
    };
    const rErr = await runPendingLimitReevalIfDue(trErr, 5.05, now2h, 125 * 60_000, {
      skipSave: true, skipWs: true, silent: true,
      handler: async () => ({ keep: true, error: 'TA_FETCH_FAILED' }),
      client: { isEnabled: () => false },
    });
    assert.strictEqual(rErr.action, 'retry_later');
    assert.strictEqual(trErr.status, 'active');
    assert.strictEqual(trErr.lastPendingReevalAt, now2h - 2 * 3_600_000 + 15 * 60_000);

    // 11. Mô phỏng chuyển tháng 1/12/2026 cho bot-new (Open/Close H1 đầu tháng)
    const h1Ref = require('../src/services/h1RefCache');
    const core369 = require('../src/pp369/core');
    const novStart = Date.UTC(2026, 10, 1, 0, 0, 0); // 2026-11-01 00:00 UTC
    const decStart = Date.UTC(2026, 11, 1, 0, 0, 0); // 2026-12-01 00:00 UTC
    const decClose = decStart + 3_600_000 - 1;       // 2026-12-01 00:59:59.999 UTC

    const tNov30    = new Date(Date.UTC(2026, 10, 30, 23, 59, 30)); // 06:59:30 VN 1/12
    const tDec0700  = new Date(Date.UTC(2026, 11, 1, 0, 0, 30));    // 07:00:30 VN 1/12 (H1 chưa đóng)
    const tDec0715  = new Date(Date.UTC(2026, 11, 1, 0, 15, 0));    // 07:15:00 VN 1/12 (giả lập restart giữa giờ)
    const tDec08005 = new Date(Date.UTC(2026, 11, 1, 1, 0, 5));     // 08:00:05 VN 1/12 (trong đệm 15s)
    const tDec08002 = new Date(Date.UTC(2026, 11, 1, 1, 0, 20));    // 08:00:20 VN 1/12 (đã đóng + qua đệm 15s)
    const tDec0801  = new Date(Date.UTC(2026, 11, 1, 1, 1, 0));     // 08:01:00 VN 1/12 (trong cooldown retry 2p)
    const tDec08023 = new Date(Date.UTC(2026, 11, 1, 1, 2, 30));    // 08:02:30 VN 1/12 (hết cooldown retry 2p)

    const testSyms = ['BTC', 'ETH', 'SOL'];
    const livePricesDec = { BTC: 91200, ETH: 3250, SOL: 215 };

    // Khởi tạo trạng thái cuối tháng 11 (đang dùng mốc tháng 11)
    h1Ref._resetH1RefCacheForTest({
      lastMonthProcessed: novStart,
      items: {
        BTC: { monthStart: novStart, monthLabel: '2026-11', openPrice: 77500, closePrice: 77600, upperPrice: 77600, lowerPrice: 77500, step: 3000, decimals: 2, isClosed: true },
        ETH: { monthStart: novStart, monthLabel: '2026-11', openPrice: 2800,  closePrice: 2820,  upperPrice: 2820,  lowerPrice: 2800,  step: 300,  decimals: 2, isClosed: true },
        SOL: { monthStart: novStart, monthLabel: '2026-11', openPrice: 170,   closePrice: 172,   upperPrice: 172,   lowerPrice: 170,   step: 30,   decimals: 2, isClosed: true },
      },
    });
    h1Ref.prePopulateLevelCache(testSyms, { BTC: 80000, ETH: 3000, SOL: 180 }, { now: tNov30 });
    assert.ok(core369.getLevelCache().BTC, 'Cuối tháng 11 phải có levelCache BTC');

    // 11a. 06:59:30 VN 1/12 (vẫn là tháng 11 UTC) -> chưa chuyển tháng
    const rNov = await h1Ref.checkMonthTransition(testSyms, livePricesDec, { now: tNov30, skipDisk: true, batchDelayMs: 0 });
    assert.strictEqual(rNov.transitioned, false);
    assert.strictEqual(h1Ref.getH1RefCache().BTC.openPrice, 77500);

    // 11b. 07:00:30 VN 1/12 (đã sang 1/12 UTC nhưng nến H1 CHƯA đóng) -> xóa mốc cũ, chờ 08:00:15 VN, tuyệt đối KHÔNG khóa giá live!
    assert.strictEqual(h1Ref.isH1CandleClosed(tDec0700), false);
    const rWait = await h1Ref.checkMonthTransition(testSyms, livePricesDec, { now: tDec0700, skipDisk: true, batchDelayMs: 0 });
    assert.strictEqual(rWait.transitioned, false);
    assert.strictEqual(rWait.waitingForH1Close, true);
    assert.strictEqual(Object.keys(h1Ref.getH1RefCache()).length, 0, 'Phải dọn sạch mốc tháng 11 khi bước sang 07:00 VN 1/12');
    assert.strictEqual(Object.keys(core369.getLevelCache()).length, 0, 'Phải dọn sạch _levelCache tháng 11 khi bước sang 07:00 VN 1/12');
    const prematureH1 = await core369.fetchH1Cached('BTC', { now: tDec0700, fetchKlines: async () => [{ openTime: decStart, open: 91000, high: 91500, low: 90800, close: 91111 }] });
    assert.strictEqual(prematureH1, null, 'fetchH1Cached phải trả null trước 08:00:15 VN, không được khóa giá Close chưa đóng!');

    // 11c. Giả lập restart bot lúc 07:15 VN 1/12 -> initH1RefCache KHÔNG fetch nến chưa đóng
    let fetchCalledEarly = 0;
    await h1Ref.initH1RefCache(testSyms, false, {
      now: tDec0715, skipDisk: true, batchDelayMs: 0,
      fetchCandle: async () => { fetchCalledEarly++; return { openTime: decStart, open: 91000, high: 91500, low: 90800, close: 91111, closeTime: decClose }; }
    });
    assert.strictEqual(fetchCalledEarly, 0, 'Restart lúc 07:15 VN không được gọi fetch/lưu nến H1 chưa đóng');

    // 11d. 08:00:05 VN 1/12 (trong đệm 15s sau 01:00:00 UTC) -> vẫn chờ đủ 15s
    assert.strictEqual(h1Ref.isH1CandleClosed(tDec08005), false, 'Phải đợi qua đệm 15 giây (08:00:15 VN) để Binance chốt hẳn nến H1');

    // 11e. 08:00:20 VN 1/12 -> H1 đã đóng! Giả lập SOL tạm lỗi mạng lần 1, BTC & ETH thành công
    assert.strictEqual(h1Ref.isH1CandleClosed(tDec08002), true);
    let solAttempt = 0;
    const mockDecFetch = async (sym, startMs) => {
      assert.strictEqual(startMs, decStart, 'Phải truy vấn đúng startTime = 2026-12-01 00:00:00 UTC');
      if (sym === 'BTC') return { openTime: decStart, open: 91000, high: 91800, low: 90500, close: 91500, closeTime: decClose };
      if (sym === 'ETH') return { openTime: decStart, open: 3200,  high: 3300,  low: 3180,  close: 3280,  closeTime: decClose };
      if (sym === 'SOL') {
        solAttempt++;
        if (solAttempt === 1) return null; // Giả lập timeout lần đầu lúc 08:00:20
        return { openTime: decStart, open: 210, high: 220, low: 208, close: 218, closeTime: decClose };
      }
      return null;
    };
    const rRoll = await h1Ref.checkMonthTransition(testSyms, livePricesDec, { now: tDec08002, skipDisk: true, batchDelayMs: 0, fetchCandle: mockDecFetch });
    assert.strictEqual(rRoll.transitioned, true);
    assert.strictEqual(rRoll.isFullRollover, true);
    assert.strictEqual(rRoll.monthLabel, '2026-12');
    assert.strictEqual(rRoll.readyCount, 2);
    assert.strictEqual(rRoll.missingCount, 1);
    assert.strictEqual(h1Ref.getH1RefCache().BTC.openPrice, 91000);
    assert.strictEqual(h1Ref.getH1RefCache().BTC.closePrice, 91500);
    assert.strictEqual(h1Ref.getH1RefCache().SOL, undefined, 'SOL lỗi mạng tuyệt đối không được giữ lại mốc tháng 11!');

    // Kiểm tra đồng bộ cặp mốc khi livePrice nằm GIỮA lowerPrice (91000) và upperPrice (91500)
    const btcLvl = core369.getLevelCache().BTC;
    assert.ok(btcLvl && btcLvl.longEntry < livePricesDec.BTC && btcLvl.shortEntry > livePricesDec.BTC,
      `LevelCache BTC sau chuyển tháng phải kẹp đúng 2 phía của giá live ${livePricesDec.BTC}: ${JSON.stringify(btcLvl)}`);

    // Kiểm tra fetchH1Cached sau 08:00:20 VN trả đúng Open/Close tháng 12
    const decH1Btc = await core369.fetchH1Cached('BTC', { now: tDec08002 });
    assert.strictEqual(decH1Btc.openPrice, 91000);
    assert.strictEqual(decH1Btc.closePrice, 91500);
    assert.strictEqual(decH1Btc.isClosed, true);

    // 11f. 08:01:00 VN (chưa hết 2p cooldown) -> chưa retry SOL; 08:02:30 VN -> tự động nạp bù SOL thành công 3/3!
    const rCd = await h1Ref.checkMonthTransition(testSyms, livePricesDec, { now: tDec0801, skipDisk: true, batchDelayMs: 0, fetchCandle: mockDecFetch });
    assert.strictEqual(rCd.transitioned, false);
    const rRetry = await h1Ref.checkMonthTransition(testSyms, livePricesDec, { now: tDec08023, skipDisk: true, batchDelayMs: 0, fetchCandle: mockDecFetch });
    assert.strictEqual(rRetry.transitioned, true);
    assert.strictEqual(rRetry.readyCount, 3);
    assert.strictEqual(rRetry.missingCount, 0);
    assert.strictEqual(h1Ref.getH1RefCache().SOL.openPrice, 210);
    assert.strictEqual(h1Ref.getH1RefCache().SOL.closePrice, 218);
    assert.ok(core369.getLevelCache().SOL && core369.getLevelCache().SOL.shortEntry > livePricesDec.SOL, 'SOL phải được dựng lưới tháng 12 sau khi nạp bù');

    // 12. Hồi quy lỗi bot-h4 shadowTracker.js: registerShadowTrade dùng đúng evalResult (không văng ReferenceError: aiEval is not defined)
    const h4ShadowSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pp369', 'shadowTracker.js'), 'utf8');
    assert.ok(!/\baiEval\b/.test(h4ShadowSrc), 'src/pp369/shadowTracker.js tuyệt đối không được tham chiếu biến chưa khai báo aiEval');
    assert.ok(h4ShadowSrc.includes("evalResult?.vetoCategory === 'RR_BLOCKED_BY_MAJOR_SR'"), 'src/pp369/shadowTracker.js phải dùng evalResult?.vetoCategory');
    const h4ShadowMod = require('../../src/pp369/shadowTracker');
    const regTest = h4ShadowMod.registerShadowTrade(
      { symbol: 'UNITTESTH4', signal: 'LONG', targetLevel: 1.0, score: 8.5, gridWidthPct: 4.0 },
      { isApproved: false, winProbability: 0.28, vetoCategory: 'AI_VETO', reason: 'TEST_NO_REF_ERR', features: {} },
      { markPrice: 1.01, leverage: 3, margin: 10, tierSlPrice: 0.96, tierTpPrice: 1.08, slPct: 4.0 }
    );
    assert.ok(regTest && regTest.shadowId, 'bot-h4 registerShadowTrade phải đăng ký Shadow thành công mà không văng lỗi');
    if (typeof h4ShadowMod.removeShadowPosition === 'function') {
      h4ShadowMod.removeShadowPosition(regTest.shadowId);
    }

    // 13. Tinh chỉnh H1_PUNCTURED_LIGHT (case XLM) & INTERACTION_H1_PUNCTURED_DEEP (case BLUAI) trên SL rộng / 2x-4x
    const { evaluateSignal: evalNewH1Punc } = require('../src/services/riskGatekeeper');
    const { evaluateSignalWithAI: evalH4H1Punc } = require('../../src/pp369/aiReviewer');

    // Nến mẫu cho SHORT tại entry = 900 (step=30, grid=3.33%), slPct = 5.0% (lightTh = 6.75 / 0.75%, deepTh = 15.75 / 1.75%)
    const cShortHold      = { open: 896, high: 899, low: 893, close: 896 };   // giữ mốc SHORT
    const cShortLight     = { open: 899, high: 911, low: 898, close: 910 };   // lụt nhẹ +1.11% (>0.75%, <1.75%)
    const cShortDeep      = { open: 899, high: 921, low: 898, close: 920 };   // lụt sâu +2.22% (>1.75%)

    // 13a. Case XLM: H1_PUNCTURED_LIGHT + M15/vol sạch + 3x/SL rộng -> APPROVED trên cả 2 bot (phạt tối đa -22%)
    const xlmSigNew = {
      symbol: 'XLM', direction: 'SHORT', signal: 'SHORT', targetLevel: 900, entryPrice: 900, price: 900,
      score: 8.5, slPct: 5.0, tpPct: 10.0, leverage: 3, margin: 5, marketCapRank: 20,
    };
    const rXlmNew = evalNewH1Punc(xlmSigNew, {
      candleH1: cShortLight, candleM15: cShortHold, isLiveCandle: false,
      slPct: 5.0, tpPct: 10.0, leverage: 3, rank: 20,
      microstructure: { spreadPct: 0.02, tickCount: 1 },
    });
    assert.strictEqual(rXlmNew.isApproved, true, `bot-new XLM H1_PUNCTURED_LIGHT sạch phải APPROVED (got ${rXlmNew.winProbability}, reason=${rXlmNew.reason})`);
    assert.ok(rXlmNew.keyFactors.some(f => f.includes('H1_PUNCTURED_LIGHT (-22%)')), `bot-new H1_PUNCTURED_LIGHT sạch phải nâng sàn -22%: ${JSON.stringify(rXlmNew.keyFactors)}`);

    const rXlmH4 = evalH4H1Punc(
      { symbol: 'XLM', signal: 'SHORT', targetLevel: 900, score: 8.5, marketCapRank: 20, actualSlPct: 5.0, actualTpPct: 10.0, leverage: 3, margin: 12 },
      { signalMetrics: { h1CandleGeometry: 'H1_PUNCTURED_LIGHT', m15CandleGeometry: 'M15_HOLD_OR_HOVER' }, marketMetrics: { m15RangePct: 0.6, h1RangePct: 1.5, m15VolRatio: 0.9, h1VolRatio: 1.0 }, microstructure: { spreadPct: 0.02, tickCount: 1 } }
    );
    assert.strictEqual(rXlmH4.isApproved, true, `bot-h4 XLM H1_PUNCTURED_LIGHT sạch phải APPROVED (got ${rXlmH4.winProbability}, reason=${rXlmH4.reason})`);
    assert.ok(rXlmH4.keyFactors.some(f => f.includes('H1_PUNCTURED_LIGHT (x0.78)')), `bot-h4 H1_PUNCTURED_LIGHT sạch phải nâng sàn x0.78: ${JSON.stringify(rXlmH4.keyFactors)}`);

    // 13b. Case BLUAI: INTERACTION_H1_PUNCTURED_DEEP + M15 bình ổn/vol sạch + 2x/SL rộng -> nâng sàn x0.65 / -35% (WinProb >= 40%, độc lập ngưỡng tự học 40-47%)
    const bluaiSigNew = {
      symbol: 'BLUAI', direction: 'SHORT', signal: 'SHORT', targetLevel: 900, entryPrice: 900, price: 900,
      score: 8.5, slPct: 5.0, tpPct: 10.0, leverage: 2, margin: 5, marketCapRank: 450,
    };
    const rBluaiNew = evalNewH1Punc(bluaiSigNew, {
      candleH1: cShortDeep, candleM15: cShortHold, isLiveCandle: false,
      slPct: 5.0, tpPct: 10.0, leverage: 2, rank: 450,
      microstructure: { spreadPct: 0.03, tickCount: 1 },
    });
    assert.ok(rBluaiNew.winProbability >= 0.40, `bot-new BLUAI INTERACTION_H1_PUNCTURED_DEEP (M15 sạch) phải đạt WinProb >= 40% (got ${rBluaiNew.winProbability}, reason=${rBluaiNew.reason})`);
    assert.ok(rBluaiNew.keyFactors.some(f => f.includes('INTERACTION_H1_PUNCTURED_DEEP (-35%)')), `bot-new INTERACTION_H1_PUNCTURED_DEEP sạch phải nâng sàn -35%: ${JSON.stringify(rBluaiNew.keyFactors)}`);

    const rBluaiH4 = evalH4H1Punc(
      { symbol: 'BLUAI', signal: 'SHORT', targetLevel: 900, score: 8.5, marketCapRank: 450, actualSlPct: 5.0, actualTpPct: 10.0, leverage: 2, margin: 12 },
      { signalMetrics: { h1CandleGeometry: 'H1_PUNCTURED_DEEP', m15CandleGeometry: 'M15_HOLD_OR_HOVER' }, marketMetrics: { m15RangePct: 0.7, h1RangePct: 1.8, m15VolRatio: 0.85, h1VolRatio: 0.9 }, microstructure: { spreadPct: 0.03, tickCount: 1 } }
    );
    assert.ok(rBluaiH4.winProbability >= 40.0, `bot-h4 BLUAI INTERACTION_H1_PUNCTURED_DEEP (M15 sạch) phải đạt WinProb >= 40% (got ${rBluaiH4.winProbability}, reason=${rBluaiH4.reason})`);
    assert.ok(rBluaiH4.keyFactors.some(f => f.includes('INTERACTION_H1_PUNCTURED_DEEP (x0.65)')), `bot-h4 INTERACTION_H1_PUNCTURED_DEEP sạch phải nâng sàn x0.65: ${JSON.stringify(rBluaiH4.keyFactors)}`);

    // 13c. Khi CẢ H1 lẫn M15 cùng lụt sâu (INTERACTION_H1_M15_PUNCTURED) -> vẫn phải VETO nghiêm khắc trên cả 2 bot
    const rDirtyNew = evalNewH1Punc(bluaiSigNew, {
      candleH1: cShortDeep, candleM15: cShortDeep, isLiveCandle: false,
      slPct: 5.0, tpPct: 10.0, leverage: 2, rank: 450,
      microstructure: { spreadPct: 0.03, tickCount: 1 },
    });
    assert.strictEqual(rDirtyNew.isApproved, false, `bot-new H1+M15 cùng lụt sâu phải tiếp tục bị VETO (got ${rDirtyNew.winProbability})`);

    const rDirtyH4 = evalH4H1Punc(
      { symbol: 'BLUAI', signal: 'SHORT', targetLevel: 900, score: 8.5, marketCapRank: 450, actualSlPct: 5.0, actualTpPct: 10.0, leverage: 2, margin: 12 },
      { signalMetrics: { h1CandleGeometry: 'H1_PUNCTURED_DEEP', m15CandleGeometry: 'M15_PUNCTURED_DEEP' }, marketMetrics: { m15RangePct: 0.7, h1RangePct: 1.8, m15VolRatio: 0.85, h1VolRatio: 0.9 }, microstructure: { spreadPct: 0.03, tickCount: 1 } }
    );
    assert.strictEqual(rDirtyH4.isApproved, false, `bot-h4 H1+M15 cùng lụt sâu phải tiếp tục bị VETO (got ${rDirtyH4.winProbability})`);

    // 14. Rà soát tổng thể 1-5 & Borderline Clean High-R:R Lane trên CẢ 2 bot
    const { extractGatekeeperFeatures: extNewAll } = require('../src/services/riskGatekeeper');

    // 14a. Item 1: MOMENTUM_COUNTER_DUMP_TRAIN co giãn theo SL (body 3.5% trên SL 6% -> NORMAL, trên SL 2% -> DUMP_TRAIN)
    const m15Body35 = { open: 103.5, high: 103.6, low: 100.0, close: 100.0 }; // body = 3.5%
    assert.strictEqual(
      extNewAll({ symbol: 'ALT', signal: 'LONG', targetLevel: 100, slPct: 6.0, leverage: 2 }, { candleM15: m15Body35 }).candle_momentum,
      'MOMENTUM_NORMAL', 'bot-new SL 6% nến thân 3.5% (<4.2%) không bị gán DUMP_TRAIN -70%'
    );
    assert.strictEqual(
      extNewAll({ symbol: 'ALT', signal: 'LONG', targetLevel: 100, slPct: 2.0, leverage: 10 }, { candleM15: m15Body35 }).candle_momentum,
      'MOMENTUM_COUNTER_DUMP_TRAIN', 'bot-new SL 2% nến thân 3.5% (>=3.0%) vẫn gán DUMP_TRAIN'
    );
    const rTrainWideH4 = evalH4H1Punc(
      { symbol: 'ALT', signal: 'LONG', targetLevel: 100, score: 8.5, marketCapRank: 200, actualSlPct: 6.0, actualTpPct: 12.0, leverage: 2, margin: 12 },
      { currM15: m15Body35, marketMetrics: { m15IsGreen: false, m15BodyPct: 3.5, m15RangePct: 3.6, m15VolRatio: 1.2 } }
    );
    assert.ok(!rTrainWideH4.keyFactors.some(f => f.includes('MOMENTUM_COUNTER_DUMP_TRAIN')), `bot-h4 SL 6% nến thân 3.5% (<4.2%) không được gán DUMP_TRAIN: ${JSON.stringify(rTrainWideH4.keyFactors)}`);
    const rTrainTightH4 = evalH4H1Punc(
      { symbol: 'ALT', signal: 'LONG', targetLevel: 100, score: 8.5, marketCapRank: 200, actualSlPct: 2.0, actualTpPct: 4.0, leverage: 10, margin: 12 },
      { currM15: m15Body35, marketMetrics: { m15IsGreen: false, m15BodyPct: 3.5, m15RangePct: 3.6, m15VolRatio: 1.2 } }
    );
    assert.ok(rTrainTightH4.keyFactors.some(f => f.includes('MOMENTUM_COUNTER_DUMP_TRAIN')), `bot-h4 SL 2% nến thân 3.5% (>=3.0%) vẫn phải gán DUMP_TRAIN: ${JSON.stringify(rTrainTightH4.keyFactors)}`);

    // 14b. Item 2: CANDLE_MARUBOZU_DUMP đơn lẻ khi H1 giữ mốc & SL rộng (5%, 2x) -> nâng sàn x0.72 (-28%) thay vì -55%
    const cLongHold900 = { open: 905, high: 910, low: 901, close: 906 };
    const cLongMaru900 = { open: 922, high: 922.5, low: 898.5, close: 899 }; // range 2.67% >= 2.25%, close <= 900, body/range > 0.70
    const rMaruNew = evalNewH1Punc(
      { symbol: 'ALT', signal: 'LONG', targetLevel: 900, price: 900, score: 8.5, slPct: 5.0, tpPct: 10.0, leverage: 2, margin: 5, marketCapRank: 200 },
      { candleH1: cLongHold900, candleM15: cLongMaru900, isLiveCandle: false, slPct: 5.0, tpPct: 10.0, leverage: 2 }
    );
    assert.ok(rMaruNew.keyFactors.some(f => f.includes('CANDLE_MARUBOZU_DUMP (-28%)')), `bot-new Marubozu đơn lẻ khi H1 giữ mốc phải nâng sàn -28%: ${JSON.stringify(rMaruNew.keyFactors)}`);
    const rMaruH4 = evalH4H1Punc(
      { symbol: 'ALT', signal: 'LONG', targetLevel: 900, score: 8.5, marketCapRank: 200, actualSlPct: 5.0, actualTpPct: 10.0, leverage: 2, margin: 12 },
      { signalMetrics: { h1CandleGeometry: 'H1_HOLD_OR_HOVER', m15CandleGeometry: 'M15_HOLD_OR_HOVER' }, lastM15: cLongMaru900, m15RangePct: 2.67, m15VolRatio: 1.2 }
    );
    assert.ok(rMaruH4.keyFactors.some(f => f.includes('CANDLE_MARUBOZU_DUMP (x0.72)')), `bot-h4 Marubozu đơn lẻ khi H1 giữ mốc phải nâng sàn x0.72: ${JSON.stringify(rMaruH4.keyFactors)}`);

    // 14c. Item 3: core.js (bot-h4) truyền estWickSlPct vào calculateWickMetrics
    const h4CoreSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pp369', 'core.js'), 'utf8');
    assert.ok(h4CoreSrc.includes('calculateWickMetrics(prevM15, direction, estWickSlPct)'), 'bot-h4 core.js phải truyền estWickSlPct vào calculateWickMetrics');

    // 14d. Item 4: M15_VOLATILE_DANGER đơn lẻ KHÔNG được kích hoạt domino ép H1_VOLATILE_DANGER xuống x0.55
    const rNoDominoH4 = evalH4H1Punc(
      { symbol: 'ALT', signal: 'LONG', targetLevel: 900, score: 8.5, marketCapRank: 200, actualSlPct: 4.0, actualTpPct: 8.0, leverage: 3, margin: 12 },
      { signalMetrics: { h1CandleGeometry: 'H1_HOLD_OR_HOVER', m15CandleGeometry: 'M15_HOLD_OR_HOVER' }, marketMetrics: { h1RangePct: 6.0, m15RangePct: 3.8, m15VolRatio: 1.4, h1VolRatio: 1.2 } }
    );
    assert.ok(!rNoDominoH4.keyFactors.some(f => f.includes('H1_VOLATILE_DANGER (x0.55)')), `M15_VOLATILE_DANGER đơn lẻ không được kích hoạt domino ép H1_VOLATILE_DANGER về x0.55: ${JSON.stringify(rNoDominoH4.keyFactors)}`);

    // 14e. Item 6: Borderline Clean High-R:R Lane (WinProb trong [threshold - 5%, threshold) + kèo sạch + R:R >= 2.0 đạt NetEV >= 2.0% -> APPROVED!)
    // Tự chọn setup nằm đúng cửa sổ Borderline [th - 5%, th) theo ngưỡng thực trong data/ai_rule_config.json (40% hoặc 47%)
    const liveCfgBl = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'data', 'ai_rule_config.json'), 'utf8'));
    const liveThBl = liveCfgBl?.optimalThresholds?.uniform ?? liveCfgBl?.thresholdApprovalPct ?? 40;
    const useWideBl = liveThBl >= 44; // Khi ngưỡng ~47%, H1_PUNCTURED_LIGHT (-22% trên SL 3%/3x) ra WinProb ~45.6% ∈ [42%, 47%)
    const blSl = useWideBl ? 3.0 : 2.0;
    const blTpHigh = useWideBl ? 7.5 : 5.0; // R:R 2.50
    const blTpLow  = useWideBl ? 4.5 : 3.0; // R:R 1.50
    const blLev    = useWideBl ? 3 : 5;
    const cShortLightBl = useWideBl
      ? { open: 899, high: 908, low: 898, close: 907 }     // +0.78% -> PUNCTURED_LIGHT ở SL 3% (lightTh=0.45%, deepTh=1.05%)
      : { open: 899, high: 904.5, low: 898, close: 904 };  // +0.44% -> PUNCTURED_LIGHT ở SL 2%
    const rBlHighRrNew = evalNewH1Punc(
      { symbol: 'XLM', signal: 'SHORT', targetLevel: 900, price: 900, score: 8.5, slPct: blSl, tpPct: blTpHigh, leverage: blLev, margin: 5, marketCapRank: 20 },
      { candleH1: cShortLightBl, candleM15: cShortHold, isLiveCandle: false, slPct: blSl, tpPct: blTpHigh, leverage: blLev, rank: 20 }
    );
    assert.strictEqual(rBlHighRrNew.isBorderlineApproved, true, `bot-new kèo sạch WinProb ${rBlHighRrNew.winProbability} (ngưỡng ${liveThBl}%) + R:R 2.50 phải qua Borderline (reason=${rBlHighRrNew.reason})`);
    assert.strictEqual(rBlHighRrNew.isApproved, true);
    if (rBlHighRrNew.winProbability < 0.42) {
      assert.strictEqual(rBlHighRrNew.recommendedTpRatio, null, 'Borderline WinProb < 42% phải giữ nguyên TP gốc (không cắt về 1.5R làm âm EV)');
    }

    // Cùng kèo nhưng R:R thấp (1.5 < 2.0) -> KHÔNG được qua Borderline
    const rBlLowRrNew = evalNewH1Punc(
      { symbol: 'XLM', signal: 'SHORT', targetLevel: 900, price: 900, score: 8.5, slPct: blSl, tpPct: blTpLow, leverage: blLev, margin: 5, marketCapRank: 20 },
      { candleH1: cShortLightBl, candleM15: cShortHold, isLiveCandle: false, slPct: blSl, tpPct: blTpLow, leverage: blLev, rank: 20 }
    );
    assert.strictEqual(rBlLowRrNew.isBorderlineApproved, false, 'bot-new R:R 1.5 thấp không được qua Borderline');
    assert.strictEqual(rBlLowRrNew.isApproved, false);

    // bot-h4 Borderline Clean High-R:R Lane tương đương
    const rBlHighRrH4 = evalH4H1Punc(
      { symbol: 'XLM', signal: 'SHORT', targetLevel: 900, score: 8.5, marketCapRank: 20, actualSlPct: blSl, actualTpPct: blTpHigh, leverage: blLev, margin: 12 },
      { signalMetrics: { h1CandleGeometry: 'H1_PUNCTURED_LIGHT', m15CandleGeometry: 'M15_HOLD_OR_HOVER' }, marketMetrics: { m15RangePct: 0.6, h1RangePct: 1.5, m15VolRatio: 0.9, h1VolRatio: 1.0 } }
    );
    assert.strictEqual(rBlHighRrH4.isBorderlineApproved, true, `bot-h4 kèo sạch WinProb ${rBlHighRrH4.winProbability}% (ngưỡng ${liveThBl}%) + R:R 2.50 phải qua Borderline (reason=${rBlHighRrH4.reason})`);
    assert.strictEqual(rBlHighRrH4.isApproved, true);
    if (rBlHighRrH4.winProbability < 42) {
      assert.strictEqual(rBlHighRrH4.recommendedTpRatio, null, 'bot-h4 Borderline WinProb < 42% phải giữ nguyên TP gốc');
    }

    // 15. Streaming Byte-Index chống OOM trong bot-new candleCache.js (khớp 100% từng nến với JSON.parse trên H1/H4/D1 & hỗ trợ UTF-8)
    const ccMod = require('../src/services/candleCache');
    const os = require('os');
    const tmpCacheFile = path.join(os.tmpdir(), `test_candle_idx_${Date.now()}.json`);
    const samplePayload = {
      yearStart: 1767225600000,
      items: {
        '4': { yearStart: 1767225600000, candles: [{ t: 1000, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }], cursor: 2000 },
        'BTC': { yearStart: 1767225600000, candles: [{ t: 3000, o: 90000, h: 91000, l: 89500, c: 90500, v: 999 }], cursor: 4000 },
        '币安人生': { candles: [{ openTime: 5000, open: 0.1, high: 0.2, low: 0.05, close: 0.15, volume: 77 }], cursor: 6000 },
      }
    };
    fs.writeFileSync(tmpCacheFile, JSON.stringify(samplePayload), 'utf8');
    try {
      const idxRes = ccMod.buildDiskByteIndex(tmpCacheFile);
      assert.strictEqual(idxRes.index.size, 3, 'Byte-index phải lập đủ 3 symbol gồm số và UTF-8');
      for (const sym of ['4', 'BTC', '币安人生']) {
        const readEntry = ccMod.readSymbolFromDiskIndex(tmpCacheFile, sym, 200);
        assert.ok(readEntry && readEntry.candles.length === 1, `Phải đọc thành công symbol ${sym} qua byte-index`);
        const expectedC = samplePayload.items[sym].candles[0];
        assert.strictEqual(readEntry.candles[0].openTime, expectedC.openTime ?? expectedC.t);
        assert.strictEqual(readEntry.candles[0].close, expectedC.close ?? expectedC.c);
      }
    } finally {
      try { fs.unlinkSync(tmpCacheFile); } catch (_) {}
    }

    // Kiểm tra thực tế trên file data/h1_history_cache.json, h4_history_cache.json, d1_history_cache.json nếu tồn tại
    for (const fname of ['h1_history_cache.json', 'h4_history_cache.json', 'd1_history_cache.json']) {
      const fpath = path.join(ccMod.SHARED_DATA_DIR, fname);
      if (fs.existsSync(fpath)) {
        const idxReal = ccMod.buildDiskByteIndex(fpath);
        assert.ok(idxReal.index.size >= 100, `${fname} phải lập chỉ mục được >= 100 coin (thực tế: ${idxReal.index.size})`);
        const allKeys = Array.from(idxReal.index.keys());
        for (const probeSym of [allKeys[0], 'BTC', allKeys[allKeys.length - 1]].filter(Boolean)) {
          const entry = ccMod.readSymbolFromDiskIndex(fpath, probeSym, 220);
          assert.ok(entry && entry.candles.length > 0, `${fname}: đọc ${probeSym} qua byte-index phải có nến hợp lệ`);
        }
      }
    }
    const btcSync = ccMod.getDiskH1CandlesSync('BTC');
    assert.ok(Array.isArray(btcSync) && btcSync.length > 0, 'getDiskH1CandlesSync(BTC) phải trả nến H1 hợp lệ');
    assert.ok(Object.keys(ccMod._h1HistCache).length <= 120, `RAM nóng H1 không được nạp tràn quá 120 coin (thực tế: ${Object.keys(ccMod._h1HistCache).length})`);
  });

  await test('bot-new & bot-h4: Không dời BE/Trailing SL khi đã chạm TP (>=100%) và dừng ngay (0 retry, 0 rollback) khi sàn báo -4509 TIF GTE position đã đóng', async () => {
    const gteErrMsg = 'Binance API [POST /fapi/v1/algoOrder]: Time in Force (TIF) GTE can only be used with open positions. Please ensure that positions are available.';

    // 1. checkAndApplyFractalTrailingSL: giá đã chạm/vượt TP (RARE LONG @ 0.01199 -> TP 0.01298, price = 0.01300)
    let apiCallsOnTp = 0;
    const tpClient = {
      cancelAlgoOrder: async () => { apiCallsOnTp++; },
      placeStopOrder: async () => { apiCallsOnTp++; return { algoId: 'should_not_be_called' }; },
      getOpenAlgoOrders: async () => [],
    };
    const rareLong = {
      id: 'rare_tp_1',
      symbol: 'RARE',
      direction: 'LONG',
      status: 'active',
      entryFilled: true,
      entryPrice: 0.01199,
      targetPrice: 0.01298,
      slPrice: 0.01156,
      leverage: 3,
      binanceSlOrderId: '1000002847331738',
    };
    const resTpLong = await tradeMonitorNew.checkAndApplyFractalTrailingSL(rareLong, 0.01298, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: tpClient, h1Candles: [], retryDelayMs: 1,
    });
    assert.strictEqual(resTpLong.moved, false);
    assert.strictEqual(resTpLong.reason, 'TP_ALREADY_REACHED');
    assert.strictEqual(apiCallsOnTp, 0, 'Khi đã chạm TP tuyệt đối không được gọi cancel/place SL lên sàn');

    const rareShort = {
      id: 'rare_tp_2',
      symbol: 'RARE',
      direction: 'SHORT',
      status: 'active',
      entryFilled: true,
      entryPrice: 1.0,
      targetPrice: 0.9,
      slPrice: 1.05,
      leverage: 3,
      binanceSlOrderId: 'sl_short_1',
    };
    const resTpShort = await tradeMonitorNew.checkAndApplyFractalTrailingSL(rareShort, 0.895, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: tpClient, h1Candles: [], retryDelayMs: 1,
    });
    assert.strictEqual(resTpShort.moved, false);
    assert.strictEqual(resTpShort.reason, 'TP_ALREADY_REACHED');
    assert.strictEqual(apiCallsOnTp, 0);

    // 2. bot-new bracketManager: race condition vị thế đóng trên sàn trước khi dời SL -> 1 lần gọi duy nhất, 0 retry, 0 restore SL
    let newPlaceCalls = 0;
    const closedClientNew = {
      cancelAlgoOrder: async () => {},
      cancelOrderById: async () => {},
      getOpenAlgoOrders: async () => [],
      placeStopOrder: async () => {
        newPlaceCalls++;
        throw new Error(gteErrMsg);
      },
    };
    const metaBeNew = { direction: 'LONG', slPrice: 0.01156, currentSlPrice: 0.01156, binanceSlOrderId: '1000002847331738' };
    const rBeNew = await bracketNew.ratchetBreakeven({
      client: closedClientNew, sym: 'RARE', meta: metaBeNew, beSlPrice: 0.012007, currentPrice: 0.0126, retryDelayMs: 1,
    });
    assert.strictEqual(rBeNew.success, false);
    assert.strictEqual(rBeNew.positionClosed, true);
    assert.strictEqual(rBeNew.reason, 'POSITION_CLOSED');
    assert.strictEqual(newPlaceCalls, 1, `ratchetBreakeven phải dừng ngay sau 1 lần gọi (0 retry, 0 restore), thực tế=${newPlaceCalls}`);
    assert.strictEqual(metaBeNew.binanceSlOrderId, null);

    newPlaceCalls = 0;
    const metaTrNew = { direction: 'LONG', slPrice: 0.01156, currentSlPrice: 0.01156, binanceSlOrderId: 'old_sl' };
    const rTrNew = await bracketNew.ratchetTrailingFractal({
      client: closedClientNew, sym: 'RARE', meta: metaTrNew, newTrailingSlPrice: 0.0121, label: 'Fractal H1', currentPrice: 0.0126, retryDelayMs: 1,
    });
    assert.strictEqual(rTrNew.positionClosed, true);
    assert.strictEqual(newPlaceCalls, 1, `ratchetTrailingFractal phải dừng ngay sau 1 lần gọi, thực tế=${newPlaceCalls}`);

    newPlaceCalls = 0;
    const metaRepNew = { direction: 'LONG', slPrice: 0.01156, currentSlPrice: 0.01156, binanceSlOrderId: 'old_sl' };
    const rRepNew = await bracketNew.replaceSLOrder({
      client: closedClientNew, sym: 'RARE', meta: metaRepNew, newSlPrice: 0.0120, currentPrice: 0.0126, retryDelayMs: 1,
    });
    assert.strictEqual(rRepNew.positionClosed, true);
    assert.strictEqual(newPlaceCalls, 1, `replaceSLOrder phải dừng ngay sau 1 lần gọi, thực tế=${newPlaceCalls}`);

    // 3. bot-h4 bracketManager parity: không rollback khi vị thế đã đóng (-4509 / TIF GTE)
    let h4PlaceCalls = 0;
    const closedClientH4 = {
      cancelAlgoOrder: async () => {},
      cancelOrder: async () => {},
      getOpenAlgoOrders: async () => [],
      placeStopOrder: async () => {
        h4PlaceCalls++;
        throw new Error(gteErrMsg);
      },
    };
    const metaH4 = { side: 'BUY', currentSlPrice: 0.01156, tierSlPrice: 0.01156, slOrderId: 'old_h4_sl' };
    const rBeH4 = await bracketH4.ratchetBreakeven({
      client: closedClientH4, sym: 'RARE', meta: metaH4, beSlPrice: 0.012007, currentPrice: 0.0126,
    });
    assert.strictEqual(rBeH4.positionClosed, true);
    assert.strictEqual(h4PlaceCalls, 1, `bot-h4 ratchetBreakeven không được rollback khi vị thế đã đóng, thực tế=${h4PlaceCalls}`);
    assert.strictEqual(metaH4.slOrderId, null);

    h4PlaceCalls = 0;
    const rTrH4 = await bracketH4.ratchetTrailingFractal({
      client: closedClientH4, sym: 'RARE', meta: { side: 'BUY', currentSlPrice: 0.01156, tierSlPrice: 0.01156, slOrderId: 'old_h4_sl' }, newFractalSlPrice: 0.0121, currentPrice: 0.0126,
    });
    assert.strictEqual(rTrH4.positionClosed, true);
    assert.strictEqual(h4PlaceCalls, 1, `bot-h4 ratchetTrailingFractal không được rollback khi vị thế đã đóng, thực tế=${h4PlaceCalls}`);
  });

  await test('bot-h4 & bot-new: classifyCandleGeometry không báo oan PUNCTURED_DEEP cho nến cũ trước cú Breakdown-Retest SHORT (case AKE) hoặc Breakout-Retest LONG', async () => {
    const { classifyCandleGeometry: classifyH4 } = require('../../src/pp369/core');
    const { classifyCandleGeometry: classifyNew } = require('../src/services/riskGatekeeper');

    // 1. Case thực tế AKEUSDT SHORT @ 0.0007536 lúc 13:50:14 (2026-12-03):
    // prevH1 và prevM15 nằm hoàn toàn phía trên mốc trước khi xả -10.5% xuống 0.000718
    const akeTarget = 0.0007536;
    const akeStep   = 0.00003;
    const akePrevH1  = { open: 0.000856, high: 0.000864, low: 0.000793, close: 0.000804 };
    const akeCurrH1  = { open: 0.000804, high: 0.000809, low: 0.000718, close: 0.000750 };
    const akePrevM15 = { open: 0.000805, high: 0.000807, low: 0.000801, close: 0.000802 };
    const akeCurrM15 = { open: 0.000802, high: 0.000802, low: 0.000718, close: 0.000750 };

    for (const [name, fn] of [['bot-h4', classifyH4], ['bot-new', classifyNew]]) {
      assert.strictEqual(fn(akePrevH1, akeTarget, false, akeStep, false, 3.5), 'HOLD_OR_HOVER', `${name}: AKE prevH1 trên cao trước cú dump KHÔNG được báo PUNCTURED`);
      assert.strictEqual(fn(akePrevM15, akeTarget, false, akeStep, false, 3.5), 'HOLD_OR_HOVER', `${name}: AKE prevM15 trên cao trước cú dump KHÔNG được báo PUNCTURED`);
      assert.strictEqual(fn(akeCurrH1, akeTarget, false, akeStep, true, 3.5), 'HOLD_OR_HOVER', `${name}: AKE currH1 đang dưới mốc phải là HOLD_OR_HOVER`);
      assert.strictEqual(fn(akeCurrM15, akeTarget, false, akeStep, true, 3.5), 'HOLD_OR_HOVER', `${name}: AKE currM15 đang dưới mốc phải là HOLD_OR_HOVER`);

      // Nến nằm tuốt trên cao có râu trên dài cũng KHÔNG được báo nhầm REJECT_PINBAR cho mốc bên dưới
      const highWickAbove = { open: 0.000810, high: 0.000850, low: 0.000805, close: 0.000812 };
      assert.strictEqual(fn(highWickAbove, akeTarget, false, akeStep, false, 3.5), 'HOLD_OR_HOVER', `${name}: nến trên cao không chạm mốc không được báo REJECT_PINBAR`);

      // 2. Đối xứng Breakout-Retest LONG @ 100 (nến cũ nằm hoàn toàn dưới mốc 100 trước cú pump)
      const prevBelowGreen = { open: 92, high: 96, low: 91, close: 95 };
      const prevBelowRed   = { open: 96, high: 97, low: 92, close: 93 };
      const prevBelowPin   = { open: 95, high: 96, low: 88, close: 95.5 };
      assert.strictEqual(fn(prevBelowGreen, 100, true, 3, false, 3.5), 'HOLD_OR_HOVER', `${name}: Breakout-Retest LONG prev xanh dưới mốc -> HOLD_OR_HOVER`);
      assert.strictEqual(fn(prevBelowRed,   100, true, 3, false, 3.5), 'HOLD_OR_HOVER', `${name}: Breakout-Retest LONG prev đỏ dưới mốc không chạm mốc -> HOLD_OR_HOVER`);
      assert.strictEqual(fn(prevBelowPin,   100, true, 3, false, 3.5), 'HOLD_OR_HOVER', `${name}: prev dưới mốc không chạm mốc không được báo REJECT_PINBAR`);

      // 3. Đâm lụt THẬT trên nến đã đóng (xuyên qua mốc ngược chiều Entry) VẪN PHẢI bắt chuẩn PUNCTURED_DEEP
      const trueShortPunc = { open: 0.000745, high: 0.000775, low: 0.000744, close: 0.000772 }; // xanh đâm từ dưới lên qua 0.0007536
      const trueLongPunc  = { open: 101.0,    high: 101.2,    low: 96.5,     close: 97.0 };     // đỏ đâm từ trên xuống qua 100
      assert.strictEqual(fn(trueShortPunc, akeTarget, false, akeStep, false, 3.5), 'PUNCTURED_DEEP', `${name}: SHORT đâm lụt thật phải giữ PUNCTURED_DEEP`);
      assert.strictEqual(fn(trueLongPunc,  100,       true,  3,       false, 3.5), 'PUNCTURED_DEEP', `${name}: LONG đâm lụt thật phải giữ PUNCTURED_DEEP`);

      // 4. Đâm lụt THẬT trên nến đang chạy (isLive=true) VẪN PHẢI bắt chuẩn PUNCTURED_DEEP
      const liveShortPunc = { open: 0.000745, high: 0.000780, low: 0.000744, close: 0.000775 };
      const liveLongPunc  = { open: 100.5,    high: 100.6,    low: 96.0,     close: 96.5 };
      assert.strictEqual(fn(liveShortPunc, akeTarget, false, akeStep, true, 3.5), 'PUNCTURED_DEEP', `${name}: SHORT live đâm lụt phải giữ PUNCTURED_DEEP`);
      assert.strictEqual(fn(liveLongPunc,  100,       true,  3,       true, 3.5), 'PUNCTURED_DEEP', `${name}: LONG live đâm lụt phải giữ PUNCTURED_DEEP`);
    }

    // 5. Xác minh end-to-end trên bot-h4 aiReviewer: case AKE KHÔNG còn bị phạt INTERACTION_H1_M15_PUNCTURED / INTERACTION_PUNCTURE_RUNAWAY
    const akeEvalH4 = aiReviewerH4.evaluateSignalWithAI(
      { symbol: 'AKE', signal: 'SHORT', targetLevel: akeTarget, score: 8.5, marketCapRank: 222, actualSlPct: 3.5, actualTpPct: 7.0, leverage: 3, margin: 12 },
      { targetLevel: akeTarget, step: akeStep, currH1: akeCurrH1, lastClosedH1: akePrevH1, currM15: akeCurrM15, lastClosedM15: akePrevM15 }
    );
    assert.ok(!akeEvalH4.keyFactors.some(f => f.includes('PUNCTURED')), `bot-h4 AKE không được gắn cờ PUNCTURED oan: ${JSON.stringify(akeEvalH4.keyFactors)}`);
    assert.ok(!akeEvalH4.keyFactors.some(f => f.includes('INTERACTION_PUNCTURE_RUNAWAY')), `bot-h4 AKE không được phạt INTERACTION_PUNCTURE_RUNAWAY oan: ${JSON.stringify(akeEvalH4.keyFactors)}`);
  });

  await test('bot-new: Đồng bộ Fractal H1/M15 Trailing SL chuẩn bot-h4 (Mark Price WS /market/stream, H1 chạy ngay <4h, gửi Telegram kênh chính cho cả BE & Fractal)', async () => {
    const tmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeMonitor.js'), 'utf8');
    assert.ok(tmSrc.includes('wss://fstream.binance.com/market/stream?streams='), 'Mark Price WS phải dùng endpoint mới /market/stream của Binance Futures');
    assert.ok(!tmSrc.includes('wss://fstream.binance.com/stream?streams='), 'Không được giữ URL cũ /stream?streams= bị câm');

    const ccMod = require('../src/services/candleCache');
    assert.strictEqual(typeof ccMod.fetchH1Recent, 'function', 'candleCache phải export fetchH1Recent cho Fractal H1');

    const sentMsgs = [];
    const mockSend = async (msgs, ...extraArgs) => {
      sentMsgs.push({ text: msgs[0], extraArgs });
      return true;
    };
    const mockClient = {
      cancelAlgoOrder: async () => {},
      cancelOrderById: async () => {},
      getOpenAlgoOrders: async () => [],
      placeStopOrder: async () => ({ algoId: 'sl_fractal_h1_777' }),
    };

    // Lệnh mới khớp 1 tiếng trước (chưa đủ 6 nến H1 sau entry) -> VẪN phải dời được Fractal H1 tại 58% TP nếu đáy H1 nằm trên BE!
    const nowMs = Date.now();
    const h1CandlesRealTs = [
      { openTime: nowMs - 7 * 3600_000, open: 2040, high: 2045, low: 2036, close: 2042 },
      { openTime: nowMs - 6 * 3600_000, open: 2042, high: 2044, low: 2032, close: 2035 },
      { openTime: nowMs - 5 * 3600_000, open: 2035, high: 2036, low: 2028, close: 2030 },
      { openTime: nowMs - 4 * 3600_000, open: 2030, high: 2035, low: 2025, close: 2033 }, // Williams Fractal Swing Low = 2025 (> BE 2002.8)
      { openTime: nowMs - 3 * 3600_000, open: 2033, high: 2045, low: 2030, close: 2044 },
      { openTime: nowMs - 2 * 3600_000, open: 2044, high: 2055, low: 2040, close: 2052 },
      { openTime: nowMs - 1 * 3600_000, open: 2052, high: 2060, low: 2050, close: 2058 }, // nến H1 đang chạy
    ];

    const freshTrade = {
      id: 't_h1_fresh',
      symbol: 'ETH',
      direction: 'LONG',
      status: 'active',
      entryFilled: true,
      filledAt: nowMs - 1 * 3600_000, // mới khớp 1h (trước đây bị khóa trắng 4-5h!)
      recommendedAt: new Date(nowMs - 1 * 3600_000),
      entryPrice: 2000,
      targetPrice: 2100,
      slPrice: 1950,
      leverage: 3,
      binanceSlOrderId: 'old_sl_h1',
    };

    // 1. Đầu tiên kiểm tra BE 50% (h1Candles rỗng) gửi Telegram vào kênh chính (không truyền NEWS_CHAT_ID)
    const rBe = await tradeMonitorNew.checkAndApplyFractalTrailingSL(freshTrade, 2055, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: false,
      sendMessagesFn: mockSend, client: mockClient, h1Candles: [], retryDelayMs: 1,
    });
    assert.strictEqual(rBe.moved, true);
    assert.strictEqual(rBe.stage, 'BREAKEVEN');
    assert.strictEqual(sentMsgs.length, 1, 'Phải gửi 1 thông báo Telegram khi dời Breakeven');
    assert.strictEqual(sentMsgs[0].extraArgs.length, 0, 'Breakeven alert phải gửi vào kênh trade chính (không truyền NEWS_CHAT_ID)');
    assert.ok(sentMsgs[0].text.includes('RISK-FREE BREAKEVEN'));

    // 2. Sau đó tại 58% TP (2058), lệnh mới giữ 1h vẫn phải nâng được Fractal H1 (2025 * 0.9985 = 2021.96) & gửi Telegram kênh chính!
    const rH1 = await tradeMonitorNew.checkAndApplyFractalTrailingSL(freshTrade, 2058, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: false,
      sendMessagesFn: mockSend, client: mockClient, h1Candles: h1CandlesRealTs, retryDelayMs: 1,
    });
    assert.strictEqual(rH1.moved, true, `Lệnh mới giữ 1h tại 58% TP phải dời được Fractal H1, thực tế=${JSON.stringify(rH1)}`);
    assert.strictEqual(rH1.stage, 'FRACTAL');
    assert.strictEqual(rH1.tf, 'H1');
    assert.strictEqual(freshTrade.fractalTf, 'H1_FRACTAL');
    assert.ok(freshTrade.slPrice > 2020 && freshTrade.slPrice < 2025, `SL H1 phải quanh 2021.96, thực tế=${freshTrade.slPrice}`);
    assert.strictEqual(sentMsgs.length, 2, 'Phải gửi thêm thông báo Telegram khi dời Fractal H1 SL');
    assert.strictEqual(sentMsgs[1].extraArgs.length, 0, 'Fractal SL alert phải gửi vào kênh trade chính');
    assert.ok(sentMsgs[1].text.includes('KHÓA LÃI SÓNG H1 FRACTAL'), `Nội dung alert Fractal không khớp: ${sentMsgs[1].text}`);
  });

  await test('Ưu tiên 1, 2 & 4: User Data Stream /private/ws (2 bot), phân loại fillPrice chống manual_close oan, retry DNS an toàn & đồng bộ AutoRetrain 03:00 VN', async () => {
    // 1. Ưu tiên 1: Cả bot-h4 và bot-new dùng endpoint /private/ws mới & giải nén được envelope + 19-digit ID
    const streamH4 = require('../../src/trader/binanceStream');
    const streamNew = require('../src/services/binanceStream');
    assert.strictEqual(streamH4.WS_URL, 'wss://fstream.binance.com/private/ws', 'bot-h4 User Data Stream phải dùng /private/ws');
    assert.strictEqual(streamNew.WS_URL, 'wss://fstream.binance.com/private/ws', 'bot-new User Data Stream phải dùng /private/ws');

    let receivedNewFill = null;
    streamNew.onEntryFill((ev) => { receivedNewFill = ev; });
    streamNew.handleMessage(JSON.stringify({
      stream: 'testkey',
      data: {
        e: 'ORDER_TRADE_UPDATE',
        o: { s: 'CHZUSDT', S: 'BUY', ot: 'LIMIT', X: 'FILLED', R: false, ap: '0.0084', i: '1546882662012345678' }
      }
    }));
    assert.ok(receivedNewFill && receivedNewFill.symbol === 'CHZ' && receivedNewFill.orderId === '1546882662012345678', 'bot-new handleMessage phải xử lý được cả envelope {data} & giữ nguyên orderId 19 số');

    // 2. Ưu tiên 2a: classifySyncCloseByFillPrice không gắn nhầm manual_close cho H SHORT (Fractal SL $0.00654) & SNX SHORT (SL $0.1377)
    const hShortTrade = { direction: 'SHORT', entryPrice: 0.00694, targetPrice: 0.00615, slPrice: 0.00654, fractalSlPrice: 0.00654, fractalTrailingActive: true };
    assert.strictEqual(tradeMonitorNew.classifySyncCloseByFillPrice(hShortTrade, 0.00654), 'SL', 'H SHORT đóng tại đúng Fractal SL $0.00654 phải nhận là SL (Trailing), không phải manual_close');
    assert.strictEqual(tradeMonitorNew.classifySyncCloseByFillPrice(hShortTrade, 0.00656), 'SL', 'H SHORT trượt giá nhẹ lên $0.00656 vẫn phải nhận là SL');
    assert.strictEqual(tradeMonitorNew.classifySyncCloseByFillPrice(hShortTrade, 0.00615), 'TP', 'H SHORT đóng tại TP $0.00615 phải nhận là TP');
    assert.strictEqual(tradeMonitorNew.classifySyncCloseByFillPrice(hShortTrade, 0.00630), null, 'H SHORT đóng giữa đường $0.00630 mới là manual_close thật');

    const longTrailTrade = { direction: 'LONG', entryPrice: 100, targetPrice: 110, slPrice: 104, fractalSlPrice: 104, fractalTrailingActive: true };
    assert.strictEqual(tradeMonitorNew.classifySyncCloseByFillPrice(longTrailTrade, 103.95), 'SL', 'LONG đóng tại Trailing SL 103.95 phải nhận là SL');
    assert.strictEqual(tradeMonitorNew.classifySyncCloseByFillPrice(longTrailTrade, 109.95), 'TP', 'LONG đóng tại TP 109.95 phải nhận là TP');
    assert.strictEqual(tradeMonitorNew.classifySyncCloseByFillPrice(longTrailTrade, 107.0), null, 'LONG đóng giữa đường 107.0 mới là manual_close thật');

    // 3. Ưu tiên 2b & 2c: Mark price timeout >= 5000ms & retry DNS an toàn (chống nhân đôi POST)
    const tmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeMonitor.js'), 'utf8');
    assert.ok(tmSrc.includes("premiumIndex', {\r\n      headers: HEADERS, timeout: 5000") || tmSrc.includes("premiumIndex', {\n      headers: HEADERS, timeout: 5000"), 'premiumIndex timeout phải được nâng lên 5000ms');

    const btMod = require('../src/services/binanceTrader');
    assert.strictEqual(btMod.isRetryableNetworkError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND fapi.binance.com' }, 'GET'), true, 'ENOTFOUND GET phải retry');
    assert.strictEqual(btMod.isRetryableNetworkError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND fapi.binance.com' }, 'POST'), true, 'ENOTFOUND (chưa kết nối) POST an toàn retry');
    assert.strictEqual(btMod.isRetryableNetworkError({ code: 'ETIMEDOUT', message: 'timeout of 10000ms exceeded' }, 'GET'), true, 'ETIMEDOUT GET phải retry');
    assert.strictEqual(btMod.isRetryableNetworkError({ code: 'ETIMEDOUT', message: 'timeout of 10000ms exceeded' }, 'POST'), false, 'ETIMEDOUT POST tuyệt đối KHÔNG retry để chống nhân đôi lệnh');
    assert.strictEqual(btMod.isRetryableNetworkError({ response: { status: 400 }, message: 'Bad Request' }, 'GET'), false, 'Lỗi HTTP response không thuộc lỗi mạng');

    // 4. Ưu tiên 4: bot-h4 AutoRetrain đồng bộ 1 hàm evaluateRetrainTrigger duy nhất cho 03:00 VN
    const arMod = require('../../src/pp369/autoRetrainer');
    assert.strictEqual(arMod.evaluateRetrainTrigger({ newSamples: 5, hoursSinceLast: 4, vnHour: 3 }).shouldTrain, false, '03:00 VN mới train 4h trước (<6h) KHÔNG được kích hoạt giả');
    assert.strictEqual(arMod.evaluateRetrainTrigger({ newSamples: 5, hoursSinceLast: 7, vnHour: 3 }).shouldTrain, true, '03:00 VN >=5 mẫu và đã qua >=6h phải kích hoạt đồng bộ');
    assert.strictEqual(arMod.evaluateRetrainTrigger({ newSamples: 20, hoursSinceLast: 1, vnHour: 15 }).shouldTrain, true, 'Đủ 20 mẫu mới luôn kích hoạt');
    assert.strictEqual(arMod.evaluateRetrainTrigger({ newSamples: 5, hoursSinceLast: 25, vnHour: 15 }).shouldTrain, true, 'Định kỳ >=24h + >=5 mẫu luôn kích hoạt');
  });

  await test('Đóng từng lệnh bằng Market trên cả bot-h4 và bot-new (Dashboard + API + Telegram /close)', async () => {
    // 1. bot-new: closeTradeMarket từ chối lệnh LIMIT chờ khớp
    const callLog = [];
    const mockPendingList = [{
      id: 'lim_1', symbol: 'SOL', direction: 'LONG', status: 'active', entryFilled: false,
      entryPrice: 150, targetPrice: 165, slPrice: 142, leverage: 3, binanceQty: 1,
    }];
    const mockTraderBase = {
      isEnabled: () => true,
      getPositionInfo: async () => ({ positionAmt: 0, entryPrice: 0 }),
      getOpenOrders: async () => [],
      cancelOrderById: async () => {},
      placeMarketClose: async () => { callLog.push('market_close_should_not_run'); return { ok: true }; },
      getRecentClosingTrades: async () => null,
    };
    const rPending = await tradeMonitorNew.closeTradeMarket({
      id: 'lim_1', symbol: 'SOL', source: 'dashboard', silent: true, skipSave: true, skipRecord: true,
      trader: mockTraderBase, bracket: { autoCleanOppositeOrder: async () => {} }, tradesList: mockPendingList,
    });
    assert.strictEqual(rPending.ok, false, 'Lệnh LIMIT chưa khớp không được phép Đóng Market');
    assert.ok(rPending.error.includes('Hủy Limit'), `Thông báo lỗi phải hướng dẫn dùng Hủy Limit: ${rPending.error}`);
    assert.strictEqual(callLog.length, 0, 'Không được gọi placeMarketClose cho lệnh LIMIT chờ khớp');
    assert.strictEqual(mockPendingList[0].status, 'active');

    // 2. bot-new: closeTradeMarket cho vị thế đã khớp → hủy TP/SL trước, đóng Market reduceOnly, cập nhật manual_close & PnL
    const seq = [];
    const filledTrade = {
      id: 'pos_1', symbol: 'ETH', direction: 'LONG', status: 'active', entryFilled: true,
      entryPrice: 2000, targetPrice: 2150, slPrice: 1920, leverage: 4, binanceQty: 0.5,
      binanceTpOrderId: 'tp_99', binanceSlOrderId: 'sl_99',
    };
    const mockFilledList = [filledTrade];
    const rClosed = await tradeMonitorNew.closeTradeMarket({
      id: 'pos_1', symbol: 'ETH', source: 'dashboard', silent: true, skipSave: true, skipRecord: true,
      tradesList: mockFilledList,
      bracket: {
        autoCleanOppositeOrder: async ({ sym, filledType }) => {
          seq.push(`clean:${sym}:${filledType}`);
          return { cleaned: true };
        },
      },
      trader: {
        isEnabled: () => true,
        getPositionInfo: async () => ({ positionAmt: 0.5, entryPrice: 2000 }),
        getOpenOrders: async () => [{ orderId: 'ro_1', reduceOnly: true }],
        cancelOrderById: async (s, oid) => { seq.push(`cancel_open:${s}:${oid}`); },
        placeMarketClose: async (tr, opts) => {
          seq.push(`market:${tr.symbol}:${tr.direction}:${tr.binanceQty}:detailed=${Boolean(opts?.detailed)}`);
          return { ok: true, orderId: 'mkt_777', avgPrice: 2050, executedQty: 0.5, alreadyClosed: false };
        },
        getRecentClosingTrades: async () => null,
      },
    });
    assert.strictEqual(rClosed.ok, true, `Đóng Market ETH phải thành công: ${JSON.stringify(rClosed)}`);
    assert.strictEqual(rClosed.symbol, 'ETH');
    assert.strictEqual(rClosed.direction, 'LONG');
    assert.strictEqual(rClosed.closePrice, 2050);
    assert.strictEqual(rClosed.rawPct, 2.5);
    assert.strictEqual(rClosed.pnlUsd, 25);
    assert.strictEqual(rClosed.orderId, 'mkt_777');
    assert.strictEqual(filledTrade.status, 'manual_close');
    assert.strictEqual(filledTrade.isClosed, true);
    assert.strictEqual(filledTrade.binanceTpOrderId, null, 'Phải xóa binanceTpOrderId sau khi đóng Market');
    assert.strictEqual(filledTrade.binanceSlOrderId, null, 'Phải xóa binanceSlOrderId sau khi đóng Market');
    assert.strictEqual(filledTrade._closingMarket, undefined, 'Phải giải phóng cờ _closingMarket sau khi hoàn tất');
    assert.strictEqual(seq[0], 'clean:ETH:MANUAL', 'Phải hủy TP/SL (bracket) trước khi đặt Market close');
    assert.strictEqual(seq[1], 'cancel_open:ETH:ro_1', 'Phải hủy nốt lệnh reduceOnly treo nếu có');
    assert.strictEqual(seq[2], 'market:ETH:LONG:0.5:detailed=true', 'Phải gọi placeMarketClose với detailed=true');

    // 3. bot-new: lỗi API Binance khi đóng Market → giữ nguyên status active để bot tiếp tục theo dõi / user thử lại
    const failTrade = {
      id: 'pos_fail', symbol: 'BTC', direction: 'SHORT', status: 'active', entryFilled: true,
      entryPrice: 90000, leverage: 5, binanceQty: 0.01,
    };
    const rFail = await tradeMonitorNew.closeTradeMarket({
      id: 'pos_fail', symbol: 'BTC', source: 'dashboard', silent: true, skipSave: true, skipRecord: true,
      tradesList: [failTrade],
      bracket: { autoCleanOppositeOrder: async () => ({ cleaned: true }) },
      trader: {
        isEnabled: () => true,
        getPositionInfo: async () => ({ positionAmt: -0.01, entryPrice: 90000 }),
        getOpenOrders: async () => [],
        cancelOrderById: async () => {},
        placeMarketClose: async () => ({ ok: false, error: 'Network error' }),
      },
    });
    assert.strictEqual(rFail.ok, false);
    assert.strictEqual(failTrade.status, 'active', 'Khi Binance đóng Market lỗi, không được đánh dấu đã đóng');

    // 4. bot-new: vị thế đã đóng sẵn trên sàn (positionAmt === 0) → dọn lệnh dư & đánh dấu alreadyClosed
    const ghostTrade = {
      id: 'pos_ghost', symbol: 'AVAX', direction: 'LONG', status: 'active', entryFilled: true,
      entryPrice: 30, leverage: 3, binanceQty: 2,
    };
    const rGhost = await tradeMonitorNew.closeTradeMarket({
      id: 'pos_ghost', symbol: 'AVAX', source: 'dashboard', silent: true, skipSave: true, skipRecord: true,
      tradesList: [ghostTrade],
      bracket: { autoCleanOppositeOrder: async () => ({ cleaned: true }) },
      trader: {
        isEnabled: () => true,
        getPositionInfo: async () => ({ positionAmt: 0, entryPrice: 0 }),
        getOpenOrders: async () => [],
        cancelOrderById: async () => {},
        getRecentClosingTrades: async () => ({ avgPrice: 31.2 }),
      },
    });
    assert.strictEqual(rGhost.ok, true);
    assert.strictEqual(rGhost.alreadyClosed, true);
    assert.strictEqual(rGhost.closePrice, 31.2);
    assert.strictEqual(ghostTrade.status, 'manual_close');

    // 5. Kiểm tra Dashboard API + HTML UI trên cả bot-h4 và bot-new
    const h4Server = require('../../src/dashboard/server');
    assert.strictEqual(typeof h4Server.setClosePositionHandler, 'function', 'bot-h4 dashboard server phải export setClosePositionHandler');
    const h4ServerSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'dashboard', 'server.js'), 'utf8');
    const newServerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'server.js'), 'utf8');
    const h4HtmlSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'dashboard', 'index.html'), 'utf8');
    const newHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'index.html'), 'utf8');
    const h4AutoSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');

    assert.ok(h4ServerSrc.includes("urlPath === '/api/trades/close-market'"), 'bot-h4 server phải có endpoint POST /api/trades/close-market');
    assert.ok(newServerSrc.includes("urlPath === '/api/trades/close-market'"), 'bot-new server phải có endpoint POST /api/trades/close-market');
    assert.ok((h4HtmlSrc.includes('Close Market') || h4HtmlSrc.includes('⚡ Đóng Market')) && h4HtmlSrc.includes("post('/api/trades/close-market'"), 'bot-h4 Dashboard HTML phải có nút Close Market gọi /api/trades/close-market');
    assert.ok((newHtmlSrc.includes('Close Market') || newHtmlSrc.includes('⚡ Đóng Market')) && newHtmlSrc.includes("post('/api/trades/close-market'"), 'bot-new Dashboard HTML phải có nút Close Market gọi /api/trades/close-market');
    assert.ok(h4AutoSrc.includes('setClosePositionHandler(closePositionMarketHandler)') && h4AutoSrc.includes('closePosition: closePositionMarketHandler'), 'bot-h4 autoTrade.js phải đăng ký handler đóng Market cho cả Dashboard lẫn Telegram');
    assert.ok(
      h4AutoSrc.includes('clearAllTrackingForSymbol(sym)') &&
      h4AutoSrc.includes('activePositionsMap.delete(sym)') &&
      h4AutoSrc.includes('activeOrdersMap.delete(sym)') &&
      h4AutoSrc.includes('activeSymbols.delete(sym)') &&
      h4AutoSrc.includes('delete pendingReversals[sym]'),
      'bot-h4 phải dọn sạch toàn bộ trạng thái theo dõi RAM (activePositionsMap, activeOrdersMap, activeSymbols, pendingReversals, justClosedByBot TTL) khi đóng Market'
    );
    const tmSrcClose = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeMonitor.js'), 'utf8');
    assert.ok(
      tmSrcClose.includes('_manualCloseInFlight.has(t.symbol) || t._closingMarket') &&
      tmSrcClose.includes('_combinedMpSymbols.delete(targetSym)') &&
      tmSrcClose.includes('_fillCheckMs.delete(trade.id)') &&
      tmSrcClose.includes('delete _lastMarkPrices[targetSym]'),
      'bot-new phải chặn race WS ORDER_TRADE_UPDATE và hủy đăng ký Mark Price WS + map theo dõi RAM khi đóng Market'
    );

    // 6. Telegram /close trên cả 2 bot (kiểm tra routing + bảo vệ chatId; tạm xóa TELEGRAM_BOT_TOKEN để không gửi tin thật khi chạy test)
    const tgH4 = require('../../src/services/telegramCommands');
    assert.strictEqual(typeof tgH4.COMMANDS['/close'], 'function', 'bot-h4 Telegram phải đăng ký lệnh /close');
    const prevBotToken = process.env.TELEGRAM_BOT_TOKEN;
    const prevChatEnv = process.env.TELEGRAM_CHAT_ID;
    try {
      delete process.env.TELEGRAM_BOT_TOKEN;
      let h4ClosedReq = null;
      tgH4.setTradeProviders({
        closePosition: async (payload) => {
          h4ClosedReq = payload;
          return { ok: true, symbol: payload.symbol, direction: 'LONG', qty: 1, leverage: 5, entryPrice: 100, closePrice: 102, roi: 10, pnlUsd: 2 };
        },
      });
      const handledH4 = await tgH4.executeCommand('/close ethusdt');
      assert.strictEqual(handledH4, true);
      assert.deepStrictEqual(h4ClosedReq, { symbol: 'ETH', source: 'telegram' }, 'bot-h4 Telegram /close phải chuẩn hóa symbol & truyền source=telegram');

      const tgNew = require('../src/services/telegramCommands');
      assert.strictEqual(typeof tgNew.COMMANDS['/close'], 'function', 'bot-new Telegram phải đăng ký lệnh /close');
      process.env.TELEGRAM_CHAT_ID = '999888777';
      const unauthRes = await tgNew.handleClose('BTC', '111222333');
      assert.strictEqual(unauthRes.ok, false);
      assert.strictEqual(unauthRes.error, 'UNAUTHORIZED_CHAT', 'bot-new /close phải chặn chat_id không thuộc TELEGRAM_CHAT_ID');
    } finally {
      if (prevBotToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevBotToken;
      if (prevChatEnv === undefined) delete process.env.TELEGRAM_CHAT_ID;
      else process.env.TELEGRAM_CHAT_ID = prevChatEnv;
    }
  });

  await test('bot-h4 shadowTracker: Không nhân bản vị thế Shadow trùng lặp khi vị thế cũ đang chạy quá 90 phút (case ZEC LONG)', async () => {
    const shH4 = require('../../src/pp369/shadowTracker');
    shH4.removeShadowBySymbolDirection('TESTZEC', 'LONG');
    try {
      const first = shH4.registerShadowTrade(
        { symbol: 'TESTZEC', signal: 'LONG', targetLevel: 931.79, score: 8.0, marketCapRank: 10 },
        { winProbability: 46.9, vetoCategory: 'WINPROB_LT_47', reason: 'test' },
        { markPrice: 931.79, leverage: 5, margin: 11.8, slPrice: 901.63, tpPrice: 989.92 }
      );
      assert.ok(first && first.shadowId, 'Phải tạo được Shadow #1 cho TESTZEC');

      // Giả lập Shadow #1 đã khớp và chạy quá 90 phút (161 phút như case ZEC 04:37 -> 07:18 trong log)
      first.entryTimestamp = Date.now() - 161 * 60 * 1000;
      first.status = 'ACTIVE';
      first.isFilled = true;

      // Gọi registerShadowTrade liên tiếp nhiều lần ở các vòng quét tiếp theo
      const dup1 = shH4.registerShadowTrade(
        { symbol: 'TESTZEC', signal: 'LONG', targetLevel: 931.79, score: 8.0, marketCapRank: 10 },
        { winProbability: 45.9, vetoCategory: 'WINPROB_LT_47', reason: 'test' },
        { markPrice: 934.0, leverage: 5, margin: 11.8, slPrice: 901.63, tpPrice: 989.92 }
      );
      const dup2 = shH4.registerShadowTrade(
        { symbol: 'TESTZEC', signal: 'LONG', targetLevel: 931.79, score: 8.0, marketCapRank: 10 },
        { winProbability: 44.7, vetoCategory: 'WINPROB_LT_47', reason: 'test' },
        { markPrice: 935.0, leverage: 5, margin: 11.8, slPrice: 901.63, tpPrice: 989.92 }
      );

      assert.strictEqual(dup1.shadowId, first.shadowId, 'Không được đẻ Shadow mới khi vị thế cũ > 90p vẫn đang ACTIVE');
      assert.strictEqual(dup2.shadowId, first.shadowId, 'Vòng quét tiếp theo cũng phải trả về đúng Shadow #1');
      const allTestZec = Object.values(shH4.getActiveShadowPositions()).filter(p => p.symbol === 'TESTZEC' && p.signal === 'LONG');
      assert.strictEqual(allTestZec.length, 1, `Chỉ được phép tồn tại duy nhất 1 vị thế TESTZEC LONG, thực tế=${allTestZec.length}`);
    } finally {
      shH4.removeShadowBySymbolDirection('TESTZEC', 'LONG');
    }
  });

  await test('bot-new Big-BTC-Wave 3-Tier Harvest: Tắt hoàn toàn khi BTC sóng bình thường, chỉ bật 3 tầng (Harvest 50% + BE + Cắt yếu + Khóa sàn 55% TP) khi có Sóng Lớn BTC', async () => {
    const waveMod = require('../src/services/btcWaveHarvest');
    waveMod.resetWaveState();
    const nowMs = Date.now();

    try {
      // 1. BTC SÓNG BÌNH THƯỜNG (biên độ chỉ ~0.8%, Vol 1.0x MA20) + dù đã có 4 mã LONG R:R đẹp
      const normalBtcM15 = [];
      for (let i = 0; i < 24; i++) {
        const base = 90000 + Math.sin(i * 0.5) * 320; // ~0.7% biên độ bình thường
        normalBtcM15.push({ openTime: nowMs - (24 - i) * 900_000, open: base, high: base + 120, low: base - 120, close: base + 20, volume: 1000 });
      }
      waveMod.updateBigWaveFromBtcKlines(normalBtcM15, nowMs);
      assert.strictEqual(waveMod.isBigBtcWaveActive(null, nowMs), false, 'BTC sóng bình thường (~0.7%) tuyệt đối KHÔNG được kích hoạt Sóng Lớn BTC');
      assert.strictEqual(waveMod.isTradeRidingBigBtcWave('SHORT', nowMs).active, false, 'SHORT trên sóng BTC bình thường phải trả active=false');

      waveMod.recordOppositeBreadthSignal({ symbol: 'TRUMP', direction: 'LONG', score: 8.5, rrRatio: 1.8, nowMs });
      waveMod.recordOppositeBreadthSignal({ symbol: 'BAND',  direction: 'LONG', score: 8.0, rrRatio: 2.0, nowMs });
      waveMod.recordOppositeBreadthSignal({ symbol: 'CKB',   direction: 'LONG', score: 9.0, rrRatio: 1.9, nowMs });
      waveMod.recordOppositeBreadthSignal({ symbol: 'ADA',   direction: 'LONG', score: 7.5, rrRatio: 1.6, nowMs });

      const normalShortTrade = {
        id: 'norm_s1', symbol: 'CFG', direction: 'SHORT', status: 'active', entryFilled: true,
        entryPrice: 1.000, targetPrice: 0.900, slPrice: 1.050, leverage: 4, binanceQty: 100,
      };
      const evalNormal = waveMod.evaluateWaveReversal({
        activeTrades: [normalShortTrade],
        priceMap: { CFG: 0.942 },
        btcM15Candles: normalBtcM15,
        nowMs,
      });
      assert.strictEqual(evalNormal.triggered, false, 'Sóng BTC bình thường TUYỆT ĐỐI không được kích hoạt Wave Reversal dù có 4 mã LONG');
      assert.strictEqual(evalNormal.reason, 'NO_BIG_BTC_WAVE');

      // Kiểm tra Tầng 3 trên sóng BTC bình thường tại 58% TP (0.942): chỉ về BE (0.9986), KHÔNG bật sàn +20% TP (0.980)
      const normalSlMoves = [];
      const mockSlClient = {
        isEnabled: () => true,
        getOpenAlgoOrders: async () => [],
        cancelAlgoOrder: async () => {},
        placeStopOrder: async (sym, side, type, price) => {
          normalSlMoves.push({ sym, price });
          return { algoId: `sl_${normalSlMoves.length}` };
        },
      };
      const rTrailNormal = await tradeMonitorNew.checkAndApplyFractalTrailingSL(normalShortTrade, 0.942, {
        forceEnable: true, forceCheck: true, skipSave: true, silent: true,
        client: mockSlClient, h1Candles: [], m15Candles: [], retryDelayMs: 1, nowMs,
      });
      assert.strictEqual(rTrailNormal.stage, 'BREAKEVEN', 'Sóng BTC bình thường ở 58% TP chỉ được dời về BE chuẩn (không bật sàn khóa lãi Sóng Lớn)');
      assert.ok(Math.abs(normalShortTrade.slPrice - 0.9986) < 0.0005, `SL phải ở BE ~0.9986, thực tế=${normalShortTrade.slPrice}`);

      // 2. BTC SÓNG LỚN (BIG_DUMP: giảm -2.8% trong 2h kèm Vol 2.2x MA20 + nến M15 đóng cửa rút chân Hammer mạnh hồi +1.1%)
      waveMod.resetWaveState();
      const bigDumpBtcM15 = [];
      for (let i = 0; i < 15; i++) {
        bigDumpBtcM15.push({ openTime: nowMs - (24 - i) * 900_000, open: 92000, high: 92150, low: 91850, close: 92000, volume: 1000 });
      }
      // 7 nến M15 xả mạnh từ 92000 xuống 89400 (-2.83%) với Vol đỉnh 2.2x MA20
      bigDumpBtcM15.push({ openTime: nowMs - 8 * 900_000, open: 92000, high: 92050, low: 91300, close: 91400, volume: 1800 });
      bigDumpBtcM15.push({ openTime: nowMs - 7 * 900_000, open: 91400, high: 91450, low: 90700, close: 90800, volume: 2200 });
      bigDumpBtcM15.push({ openTime: nowMs - 6 * 900_000, open: 90800, high: 90900, low: 90200, close: 90300, volume: 1900 });
      bigDumpBtcM15.push({ openTime: nowMs - 5 * 900_000, open: 90300, high: 90350, low: 89800, close: 89900, volume: 2100 });
      bigDumpBtcM15.push({ openTime: nowMs - 4 * 900_000, open: 89900, high: 89950, low: 89500, close: 89600, volume: 2000 });
      bigDumpBtcM15.push({ openTime: nowMs - 3 * 900_000, open: 89600, high: 89700, low: 89400, close: 89550, volume: 1700 });
      // Nến M15 vừa đóng cửa (len - 2): Hammer rút chân cực mạnh (low 89400 -> close 90380, râu dưới ~65%, Vol 2.3x MA20)
      bigDumpBtcM15.push({ openTime: nowMs - 2 * 900_000, open: 90100, high: 90450, low: 89400, close: 90380, volume: 2300 });
      // Nến M15 đang chạy (len - 1): tiếp tục hồi +1.15% từ đáy 89400 (curPrice = 90430)
      bigDumpBtcM15.push({ openTime: nowMs - 1 * 900_000, open: 90380, high: 90500, low: 90300, close: 90430, volume: 1200 });

      waveMod.updateBigWaveFromBtcKlines(bigDumpBtcM15, nowMs);
      assert.strictEqual(waveMod.isBigBtcWaveActive('BIG_DUMP', nowMs), true, 'Sóng giảm BTC -2.83% Vol 2.2x phải kích hoạt BIG_DUMP');
      assert.strictEqual(waveMod.isTradeRidingBigBtcWave('SHORT', nowMs).active, true, 'SHORT phải nhận đang cưỡi Sóng Lớn BIG_DUMP');
      assert.strictEqual(waveMod.isTradeRidingBigBtcWave('LONG', nowMs).active, false, 'LONG KHÔNG cưỡi BIG_DUMP');

      // Kiểm tra Tầng 3 KÍCH HOẠT cho SHORT khi có BIG_DUMP: ở 58% TP khóa ngay sàn +20% TP (0.980)
      const bigWaveShort = {
        id: 'bw_s1', symbol: 'CFG', direction: 'SHORT', status: 'active', entryFilled: true,
        entryPrice: 1.000, targetPrice: 0.900, slPrice: 1.050, leverage: 4, binanceQty: 100,
      };
      const rTrailBig = await tradeMonitorNew.checkAndApplyFractalTrailingSL(bigWaveShort, 0.942, {
        forceEnable: true, forceCheck: true, skipSave: true, silent: true,
        client: mockSlClient, h1Candles: [], m15Candles: [], retryDelayMs: 1, nowMs,
      });
      assert.strictEqual(rTrailBig.stage, 'WAVE_FLOOR', `Tầng 3 khi có BIG_DUMP ở 58% TP phải khóa sàn +20% TP, thực tế=${JSON.stringify(rTrailBig)}`);
      assert.ok(Math.abs(bigWaveShort.slPrice - 0.980) < 0.001, `Sàn khóa +20% TP của SHORT 1.0->0.9 phải là 0.980, thực tế=${bigWaveShort.slPrice}`);

      // 3. Kiểm tra Tầng 1 (3-Gate AND): mới có 2 mã LONG (< 3) → chưa kích hoạt
      waveMod.recordOppositeBreadthSignal({ symbol: 'TRUMP', direction: 'LONG', score: 8.5, rrRatio: 1.8, nowMs });
      waveMod.recordOppositeBreadthSignal({ symbol: 'BAND',  direction: 'LONG', score: 8.0, rrRatio: 2.1, nowMs });

      const portfolio = [
        // Nhóm A1: lãi 58% TP, notional lớn ($50) → chia đôi 50% được + cập nhật TP + khóa SL chặt
        { id: 't_a1', symbol: 'CFG', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 0.90, slPrice: 1.05, leverage: 4, binanceQty: 50, binanceEntryOrderId: 'e1', binanceSlOrderId: 's1', binanceTpOrderId: 'tp1' },
        // Nhóm A2: lãi 55% TP, notional nhỏ ($8) → không tách 50% được -> siết SL khóa lãi chặt
        { id: 't_a2', symbol: 'MINI', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 0.90, slPrice: 1.05, leverage: 3, binanceQty: 8, binanceEntryOrderId: 'e2', binanceSlOrderId: 's2', binanceTpOrderId: 'tp2' },
        // Nhóm B: lãi vừa 28% TP (< 45%) → kéo SL về Breakeven ngay
        { id: 't_b1', symbol: 'TST', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 0.90, slPrice: 1.05, leverage: 3, binanceQty: 30, binanceEntryOrderId: 'e3', binanceSlOrderId: 's3', binanceTpOrderId: 'tp3' },
        // Nhóm C1: đang âm -20% SL, nến M15 đóng cửa phá lên trên Entry & EMA7 → cắt sớm Market
        { id: 't_c1', symbol: 'SNX', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 0.90, slPrice: 1.05, leverage: 3, binanceQty: 30, binanceEntryOrderId: 'e4', binanceSlOrderId: 's4', binanceTpOrderId: 'tp4' },
        // Nhóm C2: đang âm -15% SL, nến M15 vẫn đóng dưới Entry → giữ nguyên SL gốc
        { id: 't_c2', symbol: 'H', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 0.90, slPrice: 1.05, leverage: 3, binanceQty: 30, binanceEntryOrderId: 'e5', binanceSlOrderId: 's5', binanceTpOrderId: 'tp5' },
        // Pending LIMIT SHORT → hủy ngay
        { id: 't_p1', symbol: 'GALA', direction: 'SHORT', status: 'active', entryFilled: false, entryPrice: 1.00, targetPrice: 0.90, slPrice: 1.05, leverage: 3, binanceEntryOrderId: 'e6' },
      ];
      const pMap = { CFG: 0.942, MINI: 0.945, TST: 0.972, SNX: 1.015, H: 1.0075, GALA: 0.980 };

      const evalNotYet = waveMod.evaluateWaveReversal({ activeTrades: portfolio, priceMap: pMap, btcM15Candles: bigDumpBtcM15, nowMs });
      assert.strictEqual(evalNotYet.triggered, false, 'Mới có 2/3 mã LONG breadth (chưa có MFE pullback) thì CHƯA được kích hoạt');

      // Thêm mã LONG thứ 3 đạt R:R >= 1.48 → Đủ cả 3 Cổng!
      waveMod.recordOppositeBreadthSignal({ symbol: 'CKB', direction: 'LONG', score: 9.0, rrRatio: 1.9, nowMs });
      const evalPass = waveMod.evaluateWaveReversal({ activeTrades: portfolio, priceMap: pMap, btcM15Candles: bigDumpBtcM15, nowMs });
      assert.strictEqual(evalPass.triggered, true, `Đủ cả 3 cổng phải kích hoạt Wave Reversal: ${JSON.stringify(evalPass)}`);
      assert.strictEqual(evalPass.threatenedSide, 'SHORT');
      assert.strictEqual(evalPass.oppositeSide, 'LONG');
      assert.strictEqual(evalPass.breadthCount, 3);

      // 4. Thực thi Tầng 2 (mode = 'harvest') trên toàn bộ danh mục hỗn hợp
      const partialCalls = [];
      const tpReplaceCalls = [];
      const fullCloseCalls = [];
      const canceledOrderCalls = [];
      const mockHarvestTrader = {
        isEnabled: () => true,
        getPositionInfo: async (sym) => {
          const found = portfolio.find(t => t.symbol === sym && t.entryFilled);
          return found ? { positionAmt: -found.binanceQty, entryPrice: found.entryPrice } : { positionAmt: 0, entryPrice: 0 };
        },
        getSymbolInfo: async () => ({ stepSize: 1, quantityPrecision: 0, minQty: 1, minNotional: 5 }),
        getOpenOrders: async () => [],
        getOpenAlgoOrders: async () => [],
        cancelOrderById: async (sym, oid) => { canceledOrderCalls.push(`${sym}:${oid}`); },
        cancelAlgoOrder: async () => {},
        placeStopOrder: async (sym, side, type, price) => ({ algoId: `sl_${sym}_${price}` }),
        placePartialMarketClose: async (tr, qty) => {
          partialCalls.push({ sym: tr.symbol, qty });
          return { ok: true, orderId: `part_${tr.symbol}`, avgPrice: pMap[tr.symbol], executedQty: qty, alreadyClosed: false };
        },
        replaceTPOrder: async (tr, tp) => {
          tpReplaceCalls.push({ sym: tr.symbol, qty: tr.binanceQty, tp });
          return `new_tp_${tr.symbol}`;
        },
        placeMarketClose: async (tr) => {
          fullCloseCalls.push({ sym: tr.symbol, qty: tr.binanceQty });
          return { ok: true, orderId: `full_${tr.symbol}`, avgPrice: pMap[tr.symbol], executedQty: tr.binanceQty, alreadyClosed: false };
        },
        getRecentClosingTrades: async () => null,
      };
      const coinM15Map = {
        // SNX: nến M15 vừa đóng (len - 2) đóng cửa ở 1.014 > Entry (1.00) & > EMA7 (~0.996) và giá hiện tại 1.015 (-1.5% >= 1.2%) → GÃY cấu trúc!
        SNX: [
          ...Array.from({ length: 13 }, (_, i) => ({ open: 0.995, high: 0.998, low: 0.992, close: 0.995, volume: 100 })),
          { open: 0.995, high: 1.016, low: 0.994, close: 1.014, volume: 220 },
          { open: 1.014, high: 1.017, low: 1.012, close: 1.015, volume: 120 },
        ],
        // H: nến M15 vừa đóng vẫn nằm dưới Entry (0.992 < 1.00) → CHƯA gãy cấu trúc!
        H: [
          ...Array.from({ length: 13 }, (_, i) => ({ open: 0.995, high: 0.998, low: 0.990, close: 0.994, volume: 100 })),
          { open: 0.994, high: 0.999, low: 0.990, close: 0.992, volume: 110 },
          { open: 0.992, high: 1.008, low: 0.991, close: 1.0075, volume: 90 },
        ],
        CFG: [], MINI: [],
      };

      const execRes = await tradeMonitorNew.executeWaveReversalHarvest(evalPass, {
        mode: 'harvest', tradesList: portfolio, priceMap: pMap, coinM15Map,
        trader: mockHarvestTrader, skipSave: true, skipRecord: true, silent: true, retryDelayMs: 1, nowMs,
      });

      assert.strictEqual(execRes.executed, true);
      // Nhóm A1 (CFG): chốt 50% (25/50) + cập nhật TP cho 25 còn lại + khóa SL <= 0.975
      assert.strictEqual(partialCalls.length, 1, `Chỉ CFG (notional $50) được partial close 50%, thực tế=${JSON.stringify(partialCalls)}`);
      assert.strictEqual(partialCalls[0].sym, 'CFG');
      assert.strictEqual(partialCalls[0].qty, 25);
      assert.strictEqual(portfolio[0].binanceQty, 25);
      assert.strictEqual(portfolio[0].waveHarvested, true);
      assert.strictEqual(tpReplaceCalls.length, 1);
      assert.strictEqual(tpReplaceCalls[0].qty, 25);
      assert.ok(portfolio[0].slPrice <= 0.975, `CFG phải khóa SL <= 0.975 (+25% TP), thực tế=${portfolio[0].slPrice}`);
      // Nhóm A2 (MINI, notional $8): không tách 50%, siết SL khóa lãi <= 0.975
      assert.ok(portfolio[1].slPrice <= 0.975, `MINI notional nhỏ phải được siết SL khóa lãi <= 0.975, thực tế=${portfolio[1].slPrice}`);
      assert.strictEqual(portfolio[1].status, 'active');
      // Nhóm B (TST, 28% TP): kéo SL về Breakeven (~0.9986)
      assert.strictEqual(portfolio[2].slMovedToBreakeven, true);
      assert.ok(portfolio[2].slPrice <= 0.999 && portfolio[2].slPrice >= 0.998, `TST phải về BE ~0.9986, thực tế=${portfolio[2].slPrice}`);
      // Nhóm C1 (SNX, M15 gãy cấu trúc): cắt sớm Market
      assert.strictEqual(portfolio[3].status, 'manual_close', 'SNX gãy cấu trúc M15 trong cụm SHORT phải được cắt sớm Market');
      assert.strictEqual(fullCloseCalls.length, 1);
      assert.strictEqual(fullCloseCalls[0].sym, 'SNX');
      // Nhóm C2 (H, M15 chưa gãy): giữ nguyên SL gốc
      assert.strictEqual(portfolio[4].status, 'active', 'H chưa gãy cấu trúc M15 phải giữ nguyên SL gốc');
      // Pending LIMIT (GALA): hủy ngay
      assert.strictEqual(portfolio[5].status, 'canceled', 'Lệnh LIMIT SHORT chờ khớp GALA phải bị hủy ngay');

      // 5. Single-shot & Cooldown: sóng đã harvest thành công không bao giờ bắn lại (kể cả sau 25p hết cooldown)
      const evalAgain = waveMod.evaluateWaveReversal({ activeTrades: portfolio, priceMap: pMap, btcM15Candles: bigDumpBtcM15, nowMs: nowMs + 25 * 60_000 });
      assert.strictEqual(evalAgain.triggered, false);
      assert.strictEqual(evalAgain.reason, 'ALREADY_HARVESTED_SHORT');

      // 6. Telegram /closeall guard
      const tgNew = require('../src/services/telegramCommands');
      assert.strictEqual(typeof tgNew.COMMANDS['/closeall'], 'function', 'bot-new Telegram phải đăng ký lệnh /closeall');
      const prevChat = process.env.TELEGRAM_CHAT_ID;
      try {
        process.env.TELEGRAM_CHAT_ID = '999888777';
        const unauth = await tgNew.handleCloseAll('short', '111222333');
        assert.strictEqual(unauth.ok, false);
        assert.strictEqual(unauth.error, 'UNAUTHORIZED_CHAT');
      } finally {
        if (prevChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
        else process.env.TELEGRAM_CHAT_ID = prevChat;
      }
    } finally {
      waveMod.resetWaveState();
    }
  });

  await test('bot-h4 Big-BTC-Wave 3-Tier Harvest: Đồng bộ 100% bot-new (Tắt ở sóng thường, bật 3 tầng Harvest khi có Sóng Lớn BTC + Telegram /closeall)', async () => {
    const waveH4 = require('../../src/trader/btcWaveHarvest');
    const autoH4 = require('../../src/trader/autoTrade');
    const tgH4 = require('../../src/services/telegramCommands');
    waveH4.resetWaveState();
    const nowMs = Date.now();

    try {
      // 1. Sóng BTC bình thường (~0.6%) → tắt hoàn toàn
      const normalM15 = Array.from({ length: 24 }, (_, i) => {
        const b = 90000 + Math.sin(i * 0.4) * 280;
        return { openTime: nowMs - (24 - i) * 900_000, open: b, high: b + 100, low: b - 100, close: b + 15, volume: 1000 };
      });
      waveH4.updateBigWaveFromBtcKlines(normalM15, nowMs);
      assert.strictEqual(waveH4.isBigBtcWaveActive(null, nowMs), false, 'bot-h4 sóng BTC thường không được kích hoạt Sóng Lớn');
      assert.strictEqual(waveH4.isTradeRidingBigBtcWave('SHORT', nowMs).active, false);

      // 2. Sóng Lớn BTC (BIG_DUMP -2.9% trong 2h + Vol 2.2x + M15 Hammer rút chân + 3 mã LONG R:R >= 1.48)
      const dumpM15 = [
        ...Array.from({ length: 15 }, (_, i) => ({ openTime: nowMs - (24 - i) * 900_000, open: 92000, high: 92100, low: 91900, close: 92000, volume: 1000 })),
        { openTime: nowMs - 8 * 900_000, open: 92000, high: 92050, low: 91200, close: 91300, volume: 1900 },
        { openTime: nowMs - 7 * 900_000, open: 91300, high: 91350, low: 90600, close: 90700, volume: 2200 },
        { openTime: nowMs - 6 * 900_000, open: 90700, high: 90800, low: 90100, close: 90200, volume: 1950 },
        { openTime: nowMs - 5 * 900_000, open: 90200, high: 90250, low: 89700, close: 89800, volume: 2100 },
        { openTime: nowMs - 4 * 900_000, open: 89800, high: 89850, low: 89450, close: 89550, volume: 2000 },
        { openTime: nowMs - 3 * 900_000, open: 89550, high: 89650, low: 89400, close: 89500, volume: 1700 },
        { openTime: nowMs - 2 * 900_000, open: 90050, high: 90450, low: 89400, close: 90380, volume: 2300 },
        { openTime: nowMs - 1 * 900_000, open: 90380, high: 90500, low: 90300, close: 90440, volume: 1200 },
      ];
      waveH4.updateBigWaveFromBtcKlines(dumpM15, nowMs);
      assert.strictEqual(waveH4.isBigBtcWaveActive('BIG_DUMP', nowMs), true);
      assert.strictEqual(waveH4.isTradeRidingBigBtcWave('SHORT', nowMs).active, true);
      assert.strictEqual(waveH4.isTradeRidingBigBtcWave('LONG', nowMs).active, false);

      waveH4.recordOppositeBreadthSignal({ symbol: 'TRUMP', direction: 'LONG', score: 8.5, rrRatio: 1.9, nowMs });
      waveH4.recordOppositeBreadthSignal({ symbol: 'BAND',  direction: 'LONG', score: 8.0, rrRatio: 2.0, nowMs });
      waveH4.recordOppositeBreadthSignal({ symbol: 'CKB',   direction: 'LONG', score: 9.0, rrRatio: 1.8, nowMs });

      const positions = [
        { symbol: 'CFG',  direction: 'SHORT', isFilled: true,  qty: 50, entryPrice: 1.00, markPrice: 0.942, mfePct: 6.0 },
        { symbol: 'MINI', direction: 'SHORT', isFilled: true,  qty: 8,  entryPrice: 1.00, markPrice: 0.945, mfePct: 5.8 },
        { symbol: 'TST',  direction: 'SHORT', isFilled: true,  qty: 30, entryPrice: 1.00, markPrice: 0.972, mfePct: 3.0 },
        { symbol: 'SNX',  direction: 'SHORT', isFilled: true,  qty: 30, entryPrice: 1.00, markPrice: 1.015, mfePct: 0.2 },
        { symbol: 'H',    direction: 'SHORT', isFilled: true,  qty: 30, entryPrice: 1.00, markPrice: 1.007, mfePct: 0.1 },
        { symbol: 'PAXG', direction: 'SHORT', isFilled: true,  qty: 1,  entryPrice: 3000, markPrice: 2950,  mfePct: 1.6 }, // Miễn trừ vàng
        { symbol: 'GALA', direction: 'SHORT', isFilled: false, qty: 0,  entryPrice: 1.00, markPrice: 0.980 },
      ];
      const evalH4 = waveH4.evaluateWaveReversal({ positions, btcM15Candles: dumpM15, nowMs });
      assert.strictEqual(evalH4.triggered, true, `bot-h4 đủ 3 cổng phải kích hoạt: ${JSON.stringify(evalH4)}`);
      assert.strictEqual(evalH4.threatenedSide, 'SHORT');

      const metaMap = {
        CFG:  { symbol: 'CFG',  side: 'SELL', entryPrice: 1.00, tierTpPrice: 0.90, tierSlPrice: 1.05, qty: 50 },
        MINI: { symbol: 'MINI', side: 'SELL', entryPrice: 1.00, tierTpPrice: 0.90, tierSlPrice: 1.05, qty: 8  },
        TST:  { symbol: 'TST',  side: 'SELL', entryPrice: 1.00, tierTpPrice: 0.90, tierSlPrice: 1.05, qty: 30 },
        SNX:  { symbol: 'SNX',  side: 'SELL', entryPrice: 1.00, tierTpPrice: 0.90, tierSlPrice: 1.05, qty: 30 },
        H:    { symbol: 'H',    side: 'SELL', entryPrice: 1.00, tierTpPrice: 0.90, tierSlPrice: 1.05, qty: 30 },
        PAXG: { symbol: 'PAXG', side: 'SELL', entryPrice: 3000, tierTpPrice: 2800, tierSlPrice: 3100, qty: 1  },
      };
      const openOrders = [
        { symbol: 'CFGUSDT',  orderId: 'tp_cfg_old',  type: 'LIMIT', side: 'BUY',  reduceOnly: true,  price: '0.90' },
        { symbol: 'GALAUSDT', orderId: 'lim_gala_1',  type: 'LIMIT', side: 'SELL', reduceOnly: false, price: '1.00' },
      ];
      const mktCalls = [], limCalls = [], cancelCalls = [], closedFullSyms = [];
      const mockClientH4 = {
        placeMarket: async (sym, side, qty, ro) => { mktCalls.push({ sym, side, qty, ro }); return { orderId: `m_${sym}` }; },
        placeLimit: async (sym, side, qty, px, dec, ro) => { limCalls.push({ sym, side, qty, px, ro }); return { orderId: `tp_new_${sym}` }; },
        cancelOrder: async (sym, oid) => { cancelCalls.push(`${sym}:${oid}`); },
        getOpenAlgoOrders: async () => [],
        cancelAlgoOrder: async () => {},
        placeStopOrder: async (sym, side, type, stopPx) => ({ algoId: `sl_${sym}_${stopPx}` }),
      };
      const coinM15Map = {
        SNX: [
          ...Array.from({ length: 13 }, () => ({ open: 0.995, high: 0.998, low: 0.992, close: 0.995, volume: 100 })),
          { open: 0.995, high: 1.016, low: 0.994, close: 1.014, volume: 220 },
          { open: 1.014, high: 1.017, low: 1.012, close: 1.015, volume: 120 },
        ],
        H: [
          ...Array.from({ length: 13 }, () => ({ open: 0.995, high: 0.998, low: 0.990, close: 0.994, volume: 100 })),
          { open: 0.994, high: 0.999, low: 0.990, close: 0.992, volume: 110 },
          { open: 0.992, high: 1.008, low: 0.991, close: 1.007, volume: 90 },
        ],
        CFG: [], MINI: [],
      };

      const resH4 = await autoH4.executeWaveReversalHarvestH4(evalH4, {
        mode: 'harvest',
        client: mockClientH4,
        positions,
        openOrders,
        metadataMap: metaMap,
        coinM15Map,
        getLimitsFn: () => ({ stepSize: 1, tickSize: 0.001, minQty: 1, minNotional: 5 }),
        onClosePosition: async (sym) => { closedFullSyms.push(sym); return { ok: true, symbol: sym, rawPct: -1.0 }; },
        skipSave: true,
        silent: true,
        nowMs,
      });

      assert.strictEqual(resH4.executed, true);
      assert.strictEqual(mktCalls.length, 1, 'Chỉ CFG notional $50 được chốt 50% Market');
      assert.deepStrictEqual(mktCalls[0], { sym: 'CFG', side: 'BUY', qty: 25, ro: true });
      assert.strictEqual(limCalls.length, 1, 'Phải đặt lại TP LIMIT cho 25 CFG còn lại');
      assert.strictEqual(limCalls[0].qty, 25);
      assert.strictEqual(metaMap.CFG.waveHarvested, true);
      assert.ok(metaMap.CFG.fractalSlPrice <= 0.975, `CFG phải khóa SL <= 0.975, thực tế=${metaMap.CFG.fractalSlPrice}`);
      assert.ok(metaMap.MINI.fractalSlPrice <= 0.975, `MINI notional nhỏ phải siết SL <= 0.975, thực tế=${metaMap.MINI.fractalSlPrice}`);
      assert.strictEqual(metaMap.TST.isBreakeven, true, 'TST lãi 28% TP phải kéo về Breakeven');
      assert.deepStrictEqual(closedFullSyms, ['SNX'], 'Chỉ SNX (gãy M15) bị cắt sớm, H (chưa gãy) & PAXG (vàng miễn trừ) phải giữ nguyên');
      assert.ok(cancelCalls.includes('GALA:lim_gala_1'), 'Lệnh LIMIT SHORT GALA phải bị hủy');
      assert.strictEqual(metaMap.PAXG.waveHarvested, undefined, 'PAXG miễn trừ khỏi BTC Wave Harvest');

      // 3. Kiểm tra Tầng 3 + Dashboard API + Telegram /closeall trên bot-h4
      const h4AutoSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
      const h4SrvSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'dashboard', 'server.js'), 'utf8');
      assert.ok(h4AutoSrc.includes('const m15ThresholdPct = bigWaveRide.active ? 55 : 60;') && h4AutoSrc.includes('WAVE_LOCK_') && h4AutoSrc.includes('SOFT_LOCK_35PCT'), 'bot-h4 checkTrailingSL phải có Tầng 3 Big-BTC-Wave + Multi-Tier Fractal');
      assert.ok(h4SrvSrc.includes("'/api/wave-harvest'"), 'bot-h4 Dashboard phải có GET /api/wave-harvest');
      assert.strictEqual(typeof tgH4.COMMANDS['/closeall'], 'function', 'bot-h4 Telegram phải đăng ký /closeall');

      const prevToken = process.env.TELEGRAM_BOT_TOKEN;
      try {
        delete process.env.TELEGRAM_BOT_TOKEN;
        let closeAllReq = null;
        tgH4.setTradeProviders({
          closeByDirection: async (p) => { closeAllReq = p; return { ok: true, closedCount: 2, canceledLimitsCount: 1, closed: [], errors: [] }; },
        });
        const okCmd = await tgH4.executeCommand('/closeall short');
        assert.strictEqual(okCmd, true);
        assert.deepStrictEqual(closeAllReq, { direction: 'SHORT', source: 'telegram' });
      } finally {
        if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
        else process.env.TELEGRAM_BOT_TOKEN = prevToken;
      }
    } finally {
      waveH4.resetWaveState();
    }
  });

  await test('Hotfix thực tế 04/12: Chặn cắt nhầm JTO SHORT lúc BTC Flash Dump 13:49, chặn lặp 3 lần/dùng nến cũ 14:31, không cắt nhiễu -0.77% & không nổ Circuit Breaker', async () => {
    const waveNew = require('../src/services/btcWaveHarvest');
    const waveH4 = require('../../src/trader/btcWaveHarvest');
    waveNew.resetWaveState();
    waveH4.resetWaveState();

    // Tái hiện timeline 1 chiều (BIG_PUMP cách FLASH_DUMP 54p > 45p nên không phải bão 2 đầu):
    // - 12:55 phát hiện BIG_PUMP 2H (+2.54%)
    // - 13:30 nến M15 xanh +1.24% (51870 -> 52515, Vol 7312)
    // - 13:49:41 BTC Flash Dump -1.50% (52445 -> 51655) giữa nến 13:45 đang xả mạnh!
    const t1255 = Date.UTC(2026, 11, 4, 5, 55, 0); // 12:55 UTC+7 (> 45p trước 13:49)
    const t1330 = Date.UTC(2026, 11, 4, 6, 30, 0); // 13:30 UTC+7
    const t1345 = Date.UTC(2026, 11, 4, 6, 45, 0);
    const t1349 = Date.UTC(2026, 11, 4, 6, 49, 41);

    const klinesAt1349 = [
      ...Array.from({ length: 14 }, (_, i) => ({ openTime: t1330 - (14 - i) * 900_000, open: 51500, high: 51580, low: 51420, close: 51520, volume: 3500 })),
      { openTime: t1330, open: 51870.1, high: 52800.0, low: 51870.1, close: 52515.0, volume: 7312 }, // Nến xanh CŨ 13:30 (đóng lúc 13:45 < 13:49:41!, +2.68% 2h)
      { openTime: t1345, open: 52515.0, high: 52532.0, low: 51650.0, close: 51655.9, volume: 9500 }, // Nến đang chạy 13:45 xả đỏ -1.64%!
    ];

    try {
      // Bước 1: 12:55 ghi nhận BIG_PUMP (cách 13:49 là 54p > 45p → sóng 1 chiều bình thường)
      waveNew.updateBigWaveFromBtcKlines(klinesAt1349.slice(0, -1).concat([{ openTime: t1345, open: 52515, high: 52532, low: 52400, close: 52450, volume: 1200 }]), t1255);
      assert.strictEqual(waveNew.isBigBtcWaveActive('BIG_PUMP', t1255), true);

      // Bước 2: 13:49:41 nổ BTC Flash Dump -1.50%
      waveNew.recordBtcFlashEvent({ activeFlash: 'FLASH_DUMP', severity: 'MODERATE', velocityPct: -1.50, reason: 'BTC xả -1.50%' }, t1349);
      assert.strictEqual(waveNew.isWhipsawStormActive(t1349).active, false, 'Cách nhau 54p (> 45p) không kích hoạt WHIPSAW_STORM');

      // Giả sử các lệnh SHORT đang có MFE pullback từ cú pump 13:30 (tái hiện đúng tình huống JTO SHORT + BABY SHORT!)
      const shortOnlyTrades = [
        { id: 'jto_1', symbol: 'JTO', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 0.1987, targetPrice: 0.185, slPrice: 0.210, mfePct: 2.5 },
        { id: 'baby_1', symbol: 'BABY', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 0.0080, targetPrice: 0.0072, slPrice: 0.0085, mfePct: 2.2 },
      ];
      const evalShortAt1349 = waveNew.evaluateWaveReversal({
        activeTrades: shortOnlyTrades,
        priceMap: { JTO: 0.2025, BABY: 0.00786 },
        btcM15Candles: klinesAt1349,
        nowMs: t1349,
      });
      assert.strictEqual(evalShortAt1349.triggered, false, `Lúc BTC vừa Flash Dump 13:49 tuyệt đối KHÔNG được kích hoạt đảo chiều tăng cắt JTO SHORT! Thực tế=${JSON.stringify(evalShortAt1349)}`);

      // Kiểm tra cả trường hợp có song song SHORT + LONG lúc 13:49:41: phải ưu tiên đánh giá LONG (bị Flash Dump đe dọa), KHÔNG bao giờ đánh SHORT!
      const mixedTrades = [
        ...shortOnlyTrades,
        { id: 'cat_1', symbol: '1000CAT', direction: 'LONG', status: 'active', entryFilled: true, entryPrice: 0.001291, targetPrice: 0.00139, slPrice: 0.00122, mfePct: 2.0 },
        { id: 'chz_1', symbol: 'CHZ', direction: 'LONG', status: 'active', entryFilled: true, entryPrice: 0.00840, targetPrice: 0.00910, slPrice: 0.00790, mfePct: 1.8 },
      ];
      const evalMixedAt1349 = waveNew.evaluateWaveReversal({
        activeTrades: mixedTrades,
        priceMap: { JTO: 0.2025, BABY: 0.00786, '1000CAT': 0.001281, CHZ: 0.00827 },
        btcM15Candles: klinesAt1349,
        nowMs: t1349,
      });
      assert.strictEqual(evalMixedAt1349.triggered, true);
      assert.strictEqual(evalMixedAt1349.threatenedSide, 'LONG', 'Khi BIG_PUMP bị FLASH_DUMP bẻ gãy phải bảo vệ LONG, tuyệt đối không bắn nhầm SHORT');

      // Kiểm tra 14:31: khi BTC đang hồi xanh (liveBodyPct >= +0.35% hoặc curPrice > closed.high) → không được cắt LONG ở đáy hồi!
      const t1400 = Date.UTC(2026, 11, 4, 7, 0, 0);
      const t1415 = Date.UTC(2026, 11, 4, 7, 15, 0);
      const klinesRecovering = [
        ...Array.from({ length: 14 }, (_, i) => ({ openTime: t1400 - (14 - i) * 900_000, open: 52000, high: 52662, low: 51800, close: 52100, volume: 4000 })),
        { openTime: t1400, open: 51448, high: 51448, low: 50959, close: 51033, volume: 9278 }, // nến đỏ 14:00
        { openTime: t1415, open: 51033, high: 51480, low: 51033, close: 51460, volume: 4248 }, // nến đang chạy hồi xanh +0.84%!
      ];
      const revCheckAtBounce = waveNew.detectBtcM15Reversal(klinesRecovering, 'BIG_PUMP');
      assert.strictEqual(revCheckAtBounce.confirmed, false, `Khi BTC đang hồi xanh +0.84% không được xác nhận đảo chiều giảm cắt LONG: ${JSON.stringify(revCheckAtBounce)}`);
      assert.ok(revCheckAtBounce.reason.startsWith('LIVE_RECOVERING_UP'));

      // Kiểm tra bot-h4 detectBtcM15Reversal chặn nến đóng cửa trước waveTriggeredAt (case JTO 13:49)
      const h4PreWaveCheck = waveH4.detectBtcM15Reversal(klinesAt1349, 'BIG_DUMP', { waveTriggeredAt: t1349, waveSource: 'BTC_FLASH_MODERATE' });
      assert.strictEqual(h4PreWaveCheck.confirmed, false);
      assert.strictEqual(h4PreWaveCheck.reason, 'CLOSED_CANDLE_PRE_WAVE');

      // Kiểm tra tradeMonitor WS onOrderCancel & tradeStats DirectionalCB guard
      const tmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeMonitor.js'), 'utf8');
      const tsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeStats.js'), 'utf8');
      assert.ok(tmSrc.includes('crossedBarBoundary') && tmSrc.includes('if (_manualCloseInFlight.has(trade.symbol) || trade._closingMarket || trade._partialClosing) return;'), 'tradeMonitor phải làm mới cache qua ranh giới M15 & chặn WS onOrderCancel báo giả');
      assert.ok(tsSrc.includes('isDefensiveManualCut') && tsSrc.includes('!isDefensiveManualCut'), 'tradeStats không được đếm lệnh cắt phòng thủ chủ động thành Full SL làm nổ DirectionalCircuitBreaker');
    } finally {
      waveNew.resetWaveState();
      waveH4.resetWaveState();
    }
  });

  await test('WHIPSAW_STORM (Bão quét 2 đầu BTC <= 45p — Case thật 04/12 13:42 PUMP + 13:49 DUMP) trên CẢ bot-new & bot-h4', async () => {
    const waveNew = require('../src/services/btcWaveHarvest');
    const waveH4 = require('../../src/trader/btcWaveHarvest');
    const tradeMonitorNew = require('../src/services/tradeMonitor');
    const autoH4 = require('../../src/trader/autoTrade');
    waveNew.resetWaveState();
    waveH4.resetWaveState();

    const t1330 = Date.UTC(2026, 11, 4, 6, 30, 0);
    const t1342 = Date.UTC(2026, 11, 4, 6, 42, 0);
    const t1345 = Date.UTC(2026, 11, 4, 6, 45, 0);
    const t1349 = Date.UTC(2026, 11, 4, 6, 49, 41);

    const klinesPump = [
      ...Array.from({ length: 14 }, (_, i) => ({ openTime: t1330 - (14 - i) * 900_000, open: 51500, high: 51580, low: 51420, close: 51520, volume: 3500 })),
      { openTime: t1330, open: 51870.1, high: 52800.0, low: 51870.1, close: 52515.0, volume: 7312 },
      { openTime: t1345, open: 52515.0, high: 52532.0, low: 52400.0, close: 52450.0, volume: 1200 },
    ];

    try {
      // 1. Kích hoạt WHIPSAW_STORM trên CẢ bot-new và bot-h4 (13:42 BIG_PUMP + 13:49 FLASH_DUMP = 7.7p <= 45p)
      waveNew.updateBigWaveFromBtcKlines(klinesPump, t1342);
      waveNew.recordBtcFlashEvent({ activeFlash: 'FLASH_DUMP', severity: 'MODERATE', velocityPct: -1.50, reason: 'BTC xả -1.50%' }, t1349);
      waveH4.updateBigWaveFromBtcKlines(klinesPump, t1342);
      waveH4.recordBtcFlashEvent({ activeFlash: 'FLASH_DUMP', severity: 'MODERATE', velocityPct: -1.50, reason: 'BTC xả -1.50%' }, t1349);

      assert.strictEqual(waveNew.isWhipsawStormActive(t1349).active, true, 'bot-new phải kích hoạt WHIPSAW_STORM khi có BIG_PUMP + BIG_DUMP trong <= 45p');
      assert.strictEqual(waveH4.isWhipsawStormActive(t1349).active, true, 'bot-h4 phải kích hoạt WHIPSAW_STORM khi có BIG_PUMP + BIG_DUMP trong <= 45p');

      // 2. Entry Freeze cả 2 chiều, miễn trừ PAXG/XAU/XAG
      assert.strictEqual(waveNew.checkWhipsawEntryFreeze('SOL', t1349).blocked, true, 'bot-new phải đóng băng mở lệnh SOL');
      assert.strictEqual(waveNew.checkWhipsawEntryFreeze('PAXG', t1349).blocked, false, 'bot-new phải miễn trừ PAXG');
      assert.strictEqual(waveH4.checkWhipsawEntryFreeze('ETH', t1349).blocked, true, 'bot-h4 phải đóng băng mở lệnh ETH');
      assert.strictEqual(waveH4.checkWhipsawEntryFreeze('XAU', t1349).blocked, false, 'bot-h4 phải miễn trừ XAU');

      // 3. Test thực thi bot-new trên danh mục hỗn hợp LONG + SHORT + Pending 2 chiều + PAXG
      const brokenLongM15 = [
        ...Array.from({ length: 13 }, () => ({ open: 1.005, high: 1.010, low: 1.002, close: 1.006, volume: 100 })),
        { open: 1.006, high: 1.007, low: 0.980, close: 0.982, volume: 240 },
        { open: 0.982, high: 0.985, low: 0.979, close: 0.981, volume: 130 },
      ];
      const brokenShortM15 = [
        ...Array.from({ length: 13 }, () => ({ open: 0.995, high: 0.998, low: 0.990, close: 0.994, volume: 100 })),
        { open: 0.994, high: 1.020, low: 0.993, close: 1.018, volume: 240 },
        { open: 1.018, high: 1.022, low: 1.015, close: 1.019, volume: 130 },
      ];

      const newPortfolio = [
        // Thắng 38% TP (>= 35%, < 45%) chiều LONG → chốt 50% + khóa SL >= +20% TP
        { id: 'w_l1', symbol: 'WLONG', direction: 'LONG', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 1.10, slPrice: 0.95, leverage: 4, binanceQty: 50, binanceEntryOrderId: 'el1', binanceSlOrderId: 'sl1', binanceTpOrderId: 'tpl1' },
        // Thắng 37% TP (>= 35%, < 45%) chiều SHORT → chốt 50% + khóa SL >= +20% TP
        { id: 'w_s1', symbol: 'WSHORT', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 0.90, slPrice: 1.05, leverage: 4, binanceQty: 50, binanceEntryOrderId: 'es1', binanceSlOrderId: 'ss1', binanceTpOrderId: 'tps1' },
        // Lãi vừa 28% TP (>= 25% TP) chiều LONG → kéo BE ngay
        { id: 'w_m1', symbol: 'MLONG', direction: 'LONG', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 1.10, slPrice: 0.95, leverage: 3, binanceQty: 30, binanceEntryOrderId: 'em1', binanceSlOrderId: 'sm1', binanceTpOrderId: 'tpm1' },
        // Lãi nhẹ 18% TP (< 25% TP) chiều LONG → PHẢI GIỮ SL GỐC (không bóp nghẹt BE sớm!)
        { id: 'w_m2', symbol: 'SLIGHT', direction: 'LONG', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 1.10, slPrice: 0.95, leverage: 3, binanceQty: 30, binanceEntryOrderId: 'em2', binanceSlOrderId: 'sm2', binanceTpOrderId: 'tpm2' },
        // Đang lỗ -1.9% gãy M15 chiều LONG (như 1000CAT/CHZ) → PHẢI GIỮ NGUYÊN (KHÔNG CẮT SỚM!)
        { id: 'w_ll', symbol: 'CATLOSE', direction: 'LONG', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 1.10, slPrice: 0.95, leverage: 3, binanceQty: 30, binanceEntryOrderId: 'ell', binanceSlOrderId: 'sll', binanceTpOrderId: 'tpll' },
        // Đang lỗ -1.9% gãy M15 chiều SHORT (như JTO) → PHẢI GIỮ NGUYÊN (KHÔNG CẮT SỚM!)
        { id: 'w_ls', symbol: 'JTOLOSE', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 1.00, targetPrice: 0.90, slPrice: 1.05, leverage: 3, binanceQty: 30, binanceEntryOrderId: 'els', binanceSlOrderId: 'sls', binanceTpOrderId: 'tpls' },
        // Pending LIMIT cả 2 chiều → HỦY HẾT (trừ PAXG)
        { id: 'w_pl', symbol: 'PLONG', direction: 'LONG', status: 'active', entryFilled: false, entryPrice: 1.00, targetPrice: 1.10, slPrice: 0.95, binanceEntryOrderId: 'epl' },
        { id: 'w_ps', symbol: 'PSHORT', direction: 'SHORT', status: 'active', entryFilled: false, entryPrice: 1.00, targetPrice: 0.90, slPrice: 1.05, binanceEntryOrderId: 'eps' },
        { id: 'w_pg', symbol: 'PAXG', direction: 'LONG', status: 'active', entryFilled: false, entryPrice: 3000, targetPrice: 3150, slPrice: 2900, binanceEntryOrderId: 'epg' },
      ];
      const newPrices = { WLONG: 1.038, WSHORT: 0.963, MLONG: 1.028, SLIGHT: 1.018, CATLOSE: 0.981, JTOLOSE: 1.019, PLONG: 1.01, PSHORT: 0.99, PAXG: 3010 };

      const evalWhipNew = waveNew.evaluateWaveReversal({ activeTrades: newPortfolio, priceMap: newPrices, nowMs: t1349 });
      assert.strictEqual(evalWhipNew.triggered, true);
      assert.strictEqual(evalWhipNew.isWhipsawStorm, true);
      assert.strictEqual(evalWhipNew.threatenedSide, 'BOTH');
      assert.strictEqual(evalWhipNew.disableWeakCut, true);
      assert.strictEqual(evalWhipNew.harvestProfitThresholdPct, 35);

      const newPartials = [], newFullCloses = [];
      const mockNewTrader = {
        isEnabled: () => true,
        getPositionInfo: async (sym) => {
          const found = newPortfolio.find(t => t.symbol === sym && t.entryFilled);
          return found ? { positionAmt: found.direction === 'LONG' ? found.binanceQty : -found.binanceQty, entryPrice: found.entryPrice } : { positionAmt: 0, entryPrice: 0 };
        },
        getSymbolInfo: async () => ({ stepSize: 1, quantityPrecision: 0, minQty: 1, minNotional: 5 }),
        getOpenOrders: async () => [],
        getOpenAlgoOrders: async () => [],
        cancelOrderById: async () => {},
        cancelAlgoOrder: async () => {},
        placeStopOrder: async (sym, side, type, price) => ({ algoId: `sl_${sym}_${price}` }),
        placePartialMarketClose: async (tr, qty) => {
          newPartials.push({ sym: tr.symbol, dir: tr.direction, qty });
          return { ok: true, orderId: `part_${tr.symbol}`, avgPrice: newPrices[tr.symbol], executedQty: qty, alreadyClosed: false };
        },
        replaceTPOrder: async () => 'tp_new',
        placeMarketClose: async (tr) => {
          newFullCloses.push(tr.symbol);
          return { ok: true, orderId: `full_${tr.symbol}`, avgPrice: newPrices[tr.symbol], executedQty: tr.binanceQty, alreadyClosed: false };
        },
        getRecentClosingTrades: async () => null,
      };

      const execNew = await tradeMonitorNew.executeWaveReversalHarvest(evalWhipNew, {
        mode: 'harvest', tradesList: newPortfolio, priceMap: newPrices,
        coinM15Map: { WLONG: [], WSHORT: [], CATLOSE: brokenLongM15, JTOLOSE: brokenShortM15 },
        trader: mockNewTrader, skipSave: true, skipRecord: true, silent: true, retryDelayMs: 1, nowMs: t1349,
      });

      assert.strictEqual(execNew.isWhipsawStorm, true);
      assert.strictEqual(execNew.disableWeakCut, true);
      assert.strictEqual(newPartials.length, 2, `Cả WLONG (38% TP) & WSHORT (37% TP) phải được chốt 50%, thực tế=${JSON.stringify(newPartials)}`);
      assert.ok(newPortfolio[0].slPrice >= 1.020, `WLONG phải khóa SL >= 1.020 (+20% TP), thực tế=${newPortfolio[0].slPrice}`);
      assert.ok(newPortfolio[1].slPrice <= 0.980, `WSHORT phải khóa SL <= 0.980 (+20% TP), thực tế=${newPortfolio[1].slPrice}`);
      assert.strictEqual(newPortfolio[2].slMovedToBreakeven, true, 'MLONG (28% TP >= 25%) phải kéo về Breakeven');
      assert.ok(!newPortfolio[3].slMovedToBreakeven, 'SLIGHT (18% TP < 25%) tuyệt đối không được kéo BE sớm');
      assert.strictEqual(execNew.cutWeak.length, 0, 'WHIPSAW_STORM TUYỆT ĐỐI KHÔNG cắt sớm lệnh đang âm!');
      assert.strictEqual(newFullCloses.length, 0, 'Không được đóng Market cắt lỗ lệnh nào trong WHIPSAW_STORM');
      assert.strictEqual(newPortfolio[4].status, 'active', 'CATLOSE (-1.9% gãy M15) vẫn phải giữ nguyên Hard SL');
      assert.strictEqual(newPortfolio[5].status, 'active', 'JTOLOSE (-1.9% gãy M15) vẫn phải giữ nguyên Hard SL');
      assert.strictEqual(newPortfolio[6].status, 'canceled', 'Pending LIMIT LONG phải bị hủy');
      assert.strictEqual(newPortfolio[7].status, 'canceled', 'Pending LIMIT SHORT phải bị hủy');
      assert.strictEqual(newPortfolio[8].status, 'active', 'Pending LIMIT PAXG miễn trừ phải được giữ nguyên');

      // Single-shot trong cơn bão: gọi lại sau 2p KHÔNG được chạy lại hay lọt xuống cắt 1 chiều!
      const evalAgainStorm = waveNew.evaluateWaveReversal({ activeTrades: newPortfolio, priceMap: newPrices, nowMs: t1349 + 2 * 60_000 });
      assert.strictEqual(evalAgainStorm.triggered, false);
      assert.strictEqual(evalAgainStorm.reason, 'WHIPSAW_STORM_ALREADY_HARVESTED');

      // 4. Test thực thi bot-h4 trên danh mục hỗn hợp LONG + SHORT + Pending 2 chiều + PAXG
      const h4Positions = [
        { symbol: 'WLONG',   direction: 'LONG',  isFilled: true, qty: 50, entryPrice: 1.00, markPrice: 1.038 },
        { symbol: 'WSHORT',  direction: 'SHORT', isFilled: true, qty: 50, entryPrice: 1.00, markPrice: 0.963 },
        { symbol: 'MSHORT',  direction: 'SHORT', isFilled: true, qty: 30, entryPrice: 1.00, markPrice: 0.972 },
        { symbol: 'SLIGHT',  direction: 'SHORT', isFilled: true, qty: 30, entryPrice: 1.00, markPrice: 0.982 },
        { symbol: 'CATLOSE', direction: 'LONG',  isFilled: true, qty: 30, entryPrice: 1.00, markPrice: 0.981 },
        { symbol: 'JTOLOSE', direction: 'SHORT', isFilled: true, qty: 30, entryPrice: 1.00, markPrice: 1.019 },
        { symbol: 'PAXG',    direction: 'LONG',  isFilled: true, qty: 1,  entryPrice: 3000, markPrice: 3080  },
      ];
      const h4Meta = {
        WLONG:   { symbol: 'WLONG',   side: 'BUY',  entryPrice: 1.00, tierTpPrice: 1.10, tierSlPrice: 0.95, qty: 50 },
        WSHORT:  { symbol: 'WSHORT',  side: 'SELL', entryPrice: 1.00, tierTpPrice: 0.90, tierSlPrice: 1.05, qty: 50 },
        MSHORT:  { symbol: 'MSHORT',  side: 'SELL', entryPrice: 1.00, tierTpPrice: 0.90, tierSlPrice: 1.05, qty: 30 },
        SLIGHT:  { symbol: 'SLIGHT',  side: 'SELL', entryPrice: 1.00, tierTpPrice: 0.90, tierSlPrice: 1.05, qty: 30 },
        CATLOSE: { symbol: 'CATLOSE', side: 'BUY',  entryPrice: 1.00, tierTpPrice: 1.10, tierSlPrice: 0.95, qty: 30 },
        JTOLOSE: { symbol: 'JTOLOSE', side: 'SELL', entryPrice: 1.00, tierTpPrice: 0.90, tierSlPrice: 1.05, qty: 30 },
        PAXG:    { symbol: 'PAXG',    side: 'BUY',  entryPrice: 3000, tierTpPrice: 3200, tierSlPrice: 2900, qty: 1  },
      };
      const h4Orders = [
        { symbol: 'WLONGUSDT',  orderId: 'tp_wl',  type: 'LIMIT', side: 'SELL', reduceOnly: true,  price: '1.10' },
        { symbol: 'WSHORTUSDT', orderId: 'tp_ws',  type: 'LIMIT', side: 'BUY',  reduceOnly: true,  price: '0.90' },
        { symbol: 'PLONGUSDT',  orderId: 'lim_pl', type: 'LIMIT', side: 'BUY',  reduceOnly: false, price: '1.00' },
        { symbol: 'PSHORTUSDT', orderId: 'lim_ps', type: 'LIMIT', side: 'SELL', reduceOnly: false, price: '1.00' },
        { symbol: 'PAXGUSDT',   orderId: 'lim_pg', type: 'LIMIT', side: 'BUY',  reduceOnly: false, price: '3000' },
      ];
      const h4Mkt = [], h4Lim = [], h4Cancels = [], h4FullClose = [];
      const mockH4Client = {
        placeMarket: async (sym, side, qty, ro) => { h4Mkt.push({ sym, side, qty, ro }); return { orderId: `m_${sym}` }; },
        placeLimit: async (sym, side, qty, px, dec, ro) => { h4Lim.push({ sym, side, qty, px, ro }); return { orderId: `tp_${sym}` }; },
        cancelOrder: async (sym, oid) => { h4Cancels.push(`${sym}:${oid}`); },
        getOpenAlgoOrders: async () => [],
        cancelAlgoOrder: async () => {},
        placeStopOrder: async (sym, side, type, stopPx) => ({ algoId: `sl_${sym}_${stopPx}` }),
      };

      const evalWhipH4 = waveH4.evaluateWaveReversal({ positions: h4Positions, nowMs: t1349 });
      assert.strictEqual(evalWhipH4.triggered, true);
      assert.strictEqual(evalWhipH4.isWhipsawStorm, true);
      assert.strictEqual(evalWhipH4.threatenedSide, 'BOTH');
      assert.strictEqual(evalWhipH4.disableWeakCut, true);

      const execH4 = await autoH4.executeWaveReversalHarvestH4(evalWhipH4, {
        mode: 'harvest', client: mockH4Client, positions: h4Positions, openOrders: h4Orders, metadataMap: h4Meta,
        coinM15Map: { WLONG: [], WSHORT: [], CATLOSE: brokenLongM15, JTOLOSE: brokenShortM15 },
        getLimitsFn: () => ({ stepSize: 1, tickSize: 0.001, minQty: 1, minNotional: 5 }),
        onClosePosition: async (sym) => { h4FullClose.push(sym); return { ok: true, symbol: sym, rawPct: -1.9 }; },
        skipSave: true, silent: true, nowMs: t1349,
      });

      assert.strictEqual(execH4.isWhipsawStorm, true);
      assert.deepStrictEqual(h4Mkt, [
        { sym: 'WLONG',  side: 'SELL', qty: 25, ro: true },
        { sym: 'WSHORT', side: 'BUY',  qty: 25, ro: true },
      ], 'bot-h4 phải partial close đúng chiều ngược cho cả WLONG (SELL) & WSHORT (BUY)');
      assert.strictEqual(h4Lim.length, 2, 'bot-h4 phải đặt lại TP cho cả WLONG & WSHORT');
      assert.ok(h4Meta.WLONG.fractalSlPrice >= 1.020, `bot-h4 WLONG phải khóa SL >= 1.020, thực tế=${h4Meta.WLONG.fractalSlPrice}`);
      assert.ok(h4Meta.WSHORT.fractalSlPrice <= 0.980, `bot-h4 WSHORT phải khóa SL <= 0.980, thực tế=${h4Meta.WSHORT.fractalSlPrice}`);
      assert.strictEqual(h4Meta.MSHORT.isBreakeven, true, 'bot-h4 MSHORT (28% TP >= 25%) phải về Breakeven');
      assert.ok(!h4Meta.SLIGHT.isBreakeven, 'bot-h4 SLIGHT (18% TP < 25%) không được kéo BE sớm');
      assert.strictEqual(execH4.cutWeak.length, 0, 'bot-h4 WHIPSAW_STORM TUYỆT ĐỐI KHÔNG cắt sớm lệnh âm');
      assert.strictEqual(h4FullClose.length, 0, 'bot-h4 không được đóng Market lệnh thua trong WHIPSAW_STORM');
      assert.ok(h4Cancels.includes('PLONG:lim_pl') && h4Cancels.includes('PSHORT:lim_ps'), 'bot-h4 phải hủy Pending LIMIT cả 2 chiều');
      assert.ok(!h4Cancels.includes('PAXG:lim_pg') && h4Meta.PAXG.waveHarvested === undefined, 'bot-h4 phải miễn trừ PAXG');

      // 5. Mở khóa sớm sau >= 15p khi 2 nến M15 BTC liên tiếp hạ nhiệt (range < 0.60%, vol < 1.3x MA20)
      const tPlus10 = t1349 + 10 * 60_000;
      const tPlus16 = t1349 + 16 * 60_000;
      const calmM15 = [
        ...Array.from({ length: 18 }, (_, i) => ({ openTime: tPlus16 - (21 - i) * 900_000, open: 51500, high: 51700, low: 51300, close: 51550, volume: 3500 })),
        { openTime: tPlus16 - 3 * 900_000, open: 51550, high: 51680, low: 51480, close: 51600, volume: 2800 }, // range 0.39%, vol 0.8x
        { openTime: tPlus16 - 2 * 900_000, open: 51600, high: 51720, low: 51530, close: 51650, volume: 2600 }, // range 0.37%, vol 0.74x
        { openTime: tPlus16 - 1 * 900_000, open: 51650, high: 51710, low: 51600, close: 51680, volume: 1200 }, // live
      ];
      waveNew.updateBigWaveFromBtcKlines(calmM15, tPlus10);
      assert.strictEqual(waveNew.isWhipsawStormActive(tPlus10).active, true, 'Chưa đủ 15p (mới 10p) thì vẫn phải giữ khóa WHIPSAW_STORM');
      waveNew.updateBigWaveFromBtcKlines(calmM15, tPlus16);
      assert.strictEqual(waveNew.isWhipsawStormActive(tPlus16).active, false, 'Sau 16p + 2 nến M15 hạ nhiệt phải mở khóa sớm WHIPSAW_STORM trên bot-new');
      assert.strictEqual(waveNew.checkWhipsawEntryFreeze('SOL', tPlus16).blocked, false);
      waveH4.updateBigWaveFromBtcKlines(calmM15, tPlus16);
      assert.strictEqual(waveH4.isWhipsawStormActive(tPlus16).active, false, 'Sau 16p + 2 nến M15 hạ nhiệt phải mở khóa sớm WHIPSAW_STORM trên bot-h4');

      // 6. Xác nhận entry freeze đã đấu nối vào signalEngine (bot-new) và autoTrade (bot-h4)
      const seSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'signalEngine.js'), 'utf8');
      const h4Src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
      assert.ok(seSrc.includes('checkWhipsawEntryFreeze(symbol)'), 'bot-new signalEngine phải kiểm tra checkWhipsawEntryFreeze');
      assert.ok(h4Src.includes('btcWaveHarvest.checkWhipsawEntryFreeze(sym)'), 'bot-h4 autoTrade phải kiểm tra checkWhipsawEntryFreeze');
    } finally {
      waveNew.resetWaveState();
      waveH4.resetWaveState();
    }
  });

  await test('Hotfix WHIPSAW_STORM 07/12 (Case thật 04/12, 05/12, 06/12): Đếm ngược đúng 30p (không kẹt 3h), không bật lại sau mở khóa sớm, bắt đúng bão lastImpulseAt & fix undefinedp', async () => {
    const waveNew = require('../src/services/btcWaveHarvest');
    const waveH4 = require('../../src/trader/btcWaveHarvest');

    for (const [label, mod] of [['bot-new', waveNew], ['bot-h4', waveH4]]) {
      mod.resetWaveState();
      try {
        // ─── CASE 1 (04/12 15:22 BIG_DUMP + 15:33 FLASH_PUMP): Không tự kéo dài khóa 3 tiếng & format sạch ───
        const t1522 = Date.UTC(2026, 11, 4, 8, 22, 0);
        const t1533 = Date.UTC(2026, 11, 4, 8, 33, 11);
        const dumpKlines = [
          ...Array.from({ length: 14 }, (_, i) => ({ openTime: t1522 - (16 - i) * 900_000, open: 52600, high: 52663, low: 52400, close: 52500, volume: 3000 })),
          { openTime: t1522 - 2 * 900_000, open: 52500, high: 52550, low: 50500, close: 50600, volume: 11000 },
          { openTime: t1522 - 1 * 900_000, open: 50600, high: 50700, low: 50144, close: 50300, volume: 9000 },
        ];
        mod.updateBigWaveFromBtcKlines(dumpKlines, t1522);
        mod.recordBtcFlashEvent({ activeFlash: 'FLASH_PUMP', severity: 'MODERATE', velocityPct: 1.0185116974768946, reason: 'BTC tăng +1.02%' }, t1533);

        const fr0 = mod.checkWhipsawEntryFreeze('APE', t1533);
        assert.strictEqual(fr0.blocked, true, `${label}: Phải bật WHIPSAW_STORM lúc 15:33`);
        assert.strictEqual(fr0.remainingMins, 30, `${label}: Ban đầu phải còn 30p`);
        assert.strictEqual(fr0.remainingMin, 30, `${label}: Alias remainingMin phải = 30 (không undefined)`);
        assert.ok(fr0.reason.includes('+1.02%') && !fr0.reason.includes('1.0185116'), `${label}: movePct phải làm tròn 2 chữ số thập phân, thực tế=${fr0.reason}`);

        // Quét nến M15 lặp lại sau 10p và 25p: remainingMins PHẢI giảm dần (20p -> 5p), KHÔNG bao giờ reset về 30p!
        mod.updateBigWaveFromBtcKlines(dumpKlines, t1533 + 10 * 60_000);
        assert.strictEqual(mod.isWhipsawStormActive(t1533 + 10 * 60_000).remainingMins, 20, `${label}: Sau 10p phải còn 20p (không tự gia hạn về 30p)`);
        mod.updateBigWaveFromBtcKlines(dumpKlines, t1533 + 25 * 60_000);
        assert.strictEqual(mod.isWhipsawStormActive(t1533 + 25 * 60_000).remainingMins, 5, `${label}: Sau 25p phải còn 5p`);

        // Sau 31p (16:04): phải tự mở khóa và quét nến tiếp lúc +32p / +60p TUYỆT ĐỐI KHÔNG tự bật lại!
        mod.updateBigWaveFromBtcKlines(dumpKlines, t1533 + 31 * 60_000);
        assert.strictEqual(mod.isWhipsawStormActive(t1533 + 31 * 60_000).active, false, `${label}: Sau 31p phải hết khóa WHIPSAW_STORM`);
        mod.updateBigWaveFromBtcKlines(dumpKlines, t1533 + 32 * 60_000);
        assert.strictEqual(mod.isWhipsawStormActive(t1533 + 32 * 60_000).active, false, `${label}: Không được bật lại WHIPSAW_STORM trên cặp sóng cũ lúc +32p`);

        // ─── CASE 2 (06/12 07:45 BIG_DUMP + 08:00 BIG_PUMP → mở khóa sớm → 15s sau quét lại): KHÔNG bật lại! ───
        mod.resetWaveState();
        const t0745 = Date.UTC(2026, 11, 6, 0, 45, 0);
        const t0800 = Date.UTC(2026, 11, 6, 1, 0, 0);
        const t0816 = Date.UTC(2026, 11, 6, 1, 16, 0);
        const dump0745 = [
          ...Array.from({ length: 15 }, (_, i) => ({ openTime: t0745 - (17 - i) * 900_000, open: 43400, high: 43459, low: 43320, close: 43380, volume: 3000 })),
          { openTime: t0745 - 2 * 900_000, open: 43380, high: 43400, low: 42300, close: 42400, volume: 6000 },
          { openTime: t0745 - 1 * 900_000, open: 42400, high: 42450, low: 42150, close: 42250, volume: 5500 },
        ];
        const pump0800 = [
          ...Array.from({ length: 15 }, (_, i) => ({ openTime: t0800 - (17 - i) * 900_000, open: 42250, high: 42330, low: 42150, close: 42280, volume: 3000 })),
          { openTime: t0800 - 2 * 900_000, open: 42280, high: 43420, low: 42250, close: 43380, volume: 6200 },
          { openTime: t0800 - 1 * 900_000, open: 43380, high: 43500, low: 43250, close: 43420, volume: 4000 },
        ];
        const calm0816 = [
          ...Array.from({ length: 18 }, (_, i) => ({ openTime: t0816 - (21 - i) * 900_000, open: 43300, high: 43450, low: 43150, close: 43300, volume: 3500 })),
          { openTime: t0816 - 3 * 900_000, open: 43300, high: 43400, low: 43220, close: 43320, volume: 2400 },
          { openTime: t0816 - 2 * 900_000, open: 43320, high: 43420, low: 43240, close: 43340, volume: 2300 },
          { openTime: t0816 - 1 * 900_000, open: 43340, high: 43380, low: 43300, close: 43350, volume: 1200 },
        ];
        mod.updateBigWaveFromBtcKlines(dump0745, t0745);
        mod.updateBigWaveFromBtcKlines(pump0800, t0800);
        assert.strictEqual(mod.isWhipsawStormActive(t0800).active, true, `${label}: 07:45 dump + 08:00 pump phải bật WHIPSAW_STORM`);
        // Mở khóa sớm lúc 08:16 nhờ 2 nến M15 hạ nhiệt
        mod.updateBigWaveFromBtcKlines(calm0816, t0816);
        assert.strictEqual(mod.isWhipsawStormActive(t0816).active, false, `${label}: Phải mở khóa sớm lúc 08:16`);
        // 15 giây sau quét lại nến pump0800 (vẫn còn 2h wave cũ trong RAM) → TUYỆT ĐỐI KHÔNG tự bật lại!
        mod.updateBigWaveFromBtcKlines(pump0800, t0816 + 15_000);
        assert.strictEqual(mod.isWhipsawStormActive(t0816 + 15_000).active, false, `${label}: 15s sau mở khóa sớm KHÔNG được tự kích hoạt lại WHIPSAW_STORM!`);
        // 4 phút sau (08:20) có 1 cú Flash Pump đơn lẻ → KHÔNG được ghép với dump cũ 07:45 trước khi mở khóa!
        mod.recordBtcFlashEvent({ activeFlash: 'FLASH_PUMP', severity: 'MODERATE', velocityPct: 1.4, reason: 'Breakout +1.4%' }, t0816 + 4 * 60_000);
        assert.strictEqual(mod.isWhipsawStormActive(t0816 + 4 * 60_000).active, false, `${label}: 1 cú breakout đơn lẻ sau khi hết bão không được ghép với sóng cũ trước bão`);

        // ─── CASE 3 (05/12 16:23 BIG_DUMP cũ → 17:38 FLASH_PUMP +3.94% → 17:49 FLASH_DUMP -1.57% → 18:00 FLASH_PUMP +1.51%): PHẢI BẮT ĐÚNG BÃO 2 ĐẦU! ───
        mod.resetWaveState();
        const t1623 = Date.UTC(2026, 11, 5, 9, 23, 0);
        const t1738 = Date.UTC(2026, 11, 5, 10, 38, 38);
        const t1749 = Date.UTC(2026, 11, 5, 10, 49, 53);
        const t1800 = Date.UTC(2026, 11, 5, 11, 0, 14);
        mod.updateBigWaveFromBtcKlines(dump0745, t1623); // BIG_DUMP cũ lúc 16:23
        mod.recordBtcFlashEvent({ activeFlash: 'FLASH_PUMP', severity: 'SEVERE', velocityPct: 3.94, reason: 'BTC tăng +3.94%' }, t1738);
        assert.strictEqual(mod.isWhipsawStormActive(t1738).active, false, `${label}: 16:23 -> 17:38 cách 75p (> 45p) chưa phải bão 2 đầu`);
        // 11 phút sau (17:49): FLASH_DUMP mới cập nhật lastImpulseAt = 17:49 → |17:49 - 17:38| = 11p <= 45p → PHẢI KÍCH HOẠT WHIPSAW_STORM!
        mod.recordBtcFlashEvent({ activeFlash: 'FLASH_DUMP', severity: 'MODERATE', velocityPct: -1.57, reason: 'BTC xả -1.57%' }, t1749);
        assert.strictEqual(mod.isWhipsawStormActive(t1749).active, true, `${label}: 17:38 PUMP +3.94% rồi 17:49 DUMP -1.57% (11p) PHẢI kích hoạt WHIPSAW_STORM dù có BIG_DUMP cũ lúc 16:23!`);
        // 10 phút sau (18:00): FLASH_PUMP mới trong bão → gia hạn nhưng KHÔNG vượt trần 45p tính từ 17:49 (<= 18:34:53)
        mod.recordBtcFlashEvent({ activeFlash: 'FLASH_PUMP', severity: 'MODERATE', velocityPct: 1.51, reason: 'BTC tăng +1.51%' }, t1800);
        const st1800 = mod.isWhipsawStormActive(t1800);
        assert.strictEqual(st1800.active, true);
        assert.ok(st1800.expiresAt <= t1749 + 45 * 60_000, `${label}: Trần khóa WHIPSAW_STORM không được vượt 45p từ lúc bật bão`);
        assert.strictEqual(mod.isWhipsawStormActive(t1749 + 46 * 60_000).active, false, `${label}: Sau 46p phải chắc chắn hết khóa WHIPSAW_STORM`);
      } finally {
        mod.resetWaveState();
      }
    }

    // Xác nhận signalEngine & autoTrade không còn đọc nhầm remainingMin
    const seSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'signalEngine.js'), 'utf8');
    const h4Src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    assert.ok(seSrc.includes('whipFreeze.remainingMins') && !seSrc.includes('whipFreeze.remainingMin}'), 'signalEngine phải dùng whipFreeze.remainingMins');
    assert.ok(h4Src.includes('whipFreeze.remainingMins') && h4Src.includes('whipFreezeRetest.remainingMins'), 'autoTrade phải dùng remainingMins');
  });

  await test('BTC Major Level Guard 369 (Nến H4 đầu năm đọc JSON 0 API + 3 Bậc APPROACH→RECLAIM_EARLY→BREAKOUT_CONFIRMED→STABILIZED/BROKEN + /bias) trên CẢ 2 bot', async () => {
    const guardH4 = require('../../src/trader/btcMajorLevelGuard');
    const guardNew = require('../src/services/btcMajorLevelGuard');
    const scorerH4 = require('../../src/pp369/confluenceScorer');
    const scorerNew = require('../src/services/confluenceScorer');
    const tgH4 = require('../../src/services/telegramCommands');
    const tgNew = require('../src/services/telegramCommands');

    // 1. Cả 2 bot đọc trực tiếp h4Cache.BTC từ data/step_sizes.json (0 call API)
    const ancH4 = guardH4.loadBtcYearlyAnchor(true);
    const ancNew = guardNew.loadBtcYearlyAnchor(true);
    assert.ok(ancH4 && ancH4.lowerPrice > 0 && ancH4.step === 3000, `bot-h4 phải đọc được nến H4 đầu năm BTC từ step_sizes.json: ${JSON.stringify(ancH4)}`);
    assert.ok(ancNew && ancNew.lowerPrice === ancH4.lowerPrice && ancNew.upperPrice === ancH4.upperPrice, 'bot-new phải đồng bộ 100% nến H4 đầu năm BTC từ JSON của bot-h4');

    const anchor2026 = { openPrice: 87608.3, closePrice: 87824.6, lowerPrice: 87608.3, upperPrice: 87824.6, step: 3000 };
    const lvl426 = guardH4.findNearestMajorLevel(42650, anchor2026);
    assert.strictEqual(lvl426.tier, -15, 'Vùng ~42600 phải khớp đúng tier -15 (-45,000)');
    assert.strictEqual(lvl426.lower, 42608.3);
    assert.strictEqual(lvl426.upper, 42824.6);

    // 2. Tái hiện chuẩn từng cây nến H4 thật 04/12 -> 07/12 (dịch tương đối theo Date.now() để test bền vững mọi thời điểm)
    const H4 = 4 * 3600_000;
    const rawSeq = [
      { open: 52825, high: 53615, low: 51728, close: 52028, volume: 62890,  expect: 'NORMAL' },
      { open: 52028, high: 52663, low: 50144, close: 50590, volume: 103386, expect: 'NORMAL' },
      { open: 50589, high: 51882, low: 50078, close: 51101, volume: 109900, expect: 'NORMAL' },
      { open: 51100, high: 52775, low: 50714, close: 51120, volume: 118448, expect: 'NORMAL' },
      { open: 51120, high: 51434, low: 48555, close: 48766, volume: 136868, expect: 'NORMAL' },
      { open: 48766, high: 48974, low: 41690, close: 45474, volume: 311113, expect: 'APPROACH' },
      { open: 45475, high: 45904, low: 43047, close: 44104, volume: 172135, expect: 'APPROACH' },
      { open: 44104, high: 45300, low: 43966, close: 44826, volume: 78001,  expect: 'APPROACH' }, // Nến hồi yếu giữa không trung: KHÔNG được bật sớm!
      { open: 44826, high: 45400, low: 41714, close: 43448, volume: 181996, expect: 'APPROACH' },
      { open: 43448, high: 43912, low: 40797, close: 42246, volume: 223406, expect: 'APPROACH' }, // Spring râu $40,797
      { open: 42246, high: 44999, low: 41973, close: 43182, volume: 140179, expect: 'RECLAIM_EARLY' }, // Đóng H4 xanh Reclaim trên $42,824.6!
      { open: 43182, high: 43999, low: 42519, close: 43061, volume: 45389,  expect: 'RECLAIM_EARLY' }, // Retest $42,519
      { open: 43062, high: 44603, low: 42925, close: 44132, volume: 47912,  expect: 'BREAKOUT_CONFIRMED' }, // +3.05% rời mốc!
      { open: 44132, high: 44477, low: 43400, close: 43992, volume: 41674,  expect: 'BREAKOUT_CONFIRMED' },
      { open: 43992, high: 45370, low: 43639, close: 44957, volume: 68805,  expect: 'BREAKOUT_CONFIRMED' },
      { open: 44957, high: 47289, low: 44821, close: 46392, volume: 148063, expect: 'BREAKOUT_CONFIRMED' }, // Vượt mốc bé $45,825 -> $47,289
      { open: 46392, high: 47000, low: 45918, close: 46674, volume: 54167,  expect: 'BREAKOUT_CONFIRMED' }, // Hạ nhiệt #1
      { open: 46674, high: 46966, low: 45501, close: 46404, volume: 43086,  expect: 'NORMAL' }, // Hạ nhiệt #2 -> Ổn định NORMAL!
    ];
    // Căn sao cho cây index 12 (BREAKOUT_CONFIRMED) vừa đóng gần Date.now() để test live HardFilter & scoreSetup không bị lệch đồng hồ hệ thống
    const anchorNow = Date.now();
    const realSeq = rawSeq.map((b, idx) => ({ ...b, openTime: anchorNow - (13 - idx) * H4 }));
    const warmBars = Array.from({ length: 12 }, (_, i) => ({
      openTime: realSeq[0].openTime - (12 - i) * H4, open: 54000 - i * 100, high: 54500 - i * 100, low: 53500 - i * 100, close: 53900 - i * 100, volume: 65000,
    }));

    const btcBearTA = { aboveEMA200: false, regime: 'TRENDING_DOWN', rsi: { '1d': 42 } };
    const cleanAltTA = { price: 100, bb: { bandwidth: 5 }, rsi: { '4h': 35, '1d': 40 }, regime: 'SIDEWAYS', atrPct: 2.0 };

    for (const [label, g, scorer, useShortKeys] of [
      ['bot-h4', guardH4, scorerH4, false],
      ['bot-new', guardNew, scorerNew, true],
    ]) {
      g.resetMajorLevelState({ skipSave: true });
      g.setBtcYearlyAnchorForTest(anchor2026);
      try {
        const toFmt = (arr) => useShortKeys
          ? arr.map(b => ({ t: b.openTime, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }))
          : arr;

        for (let i = 0; i < realSeq.length; i++) {
          const bar = realSeq[i];
          const closeMs = bar.openTime + H4;
          const slice = [...warmBars, ...realSeq.slice(0, i + 1)];
          const st = g.updateFromBtcH4Candles(toFmt(slice), { nowMs: closeMs, skipSave: true });
          assert.strictEqual(st.state.phase, bar.expect, `${label} @ ${new Date(closeMs).toISOString()}: kỳ vọng ${bar.expect}, thực tế ${st.state.phase}`);

          if (bar.expect === 'APPROACH') {
            const pLong = g.getMajorLevelTradePolicy('SOL', 'LONG', closeMs);
            const pShort = g.getMajorLevelTradePolicy('SOL', 'SHORT', closeMs);
            assert.strictEqual(pLong.active, false, `${label}: APPROACH chưa được mở khóa LONG sớm`);
            assert.strictEqual(pShort.blockToShadow, false, `${label}: APPROACH vẫn cho SHORT chạy bình thường`);
          }
          if (bar.expect === 'RECLAIM_EARLY' && i === 10) {
            const pLong = g.getMajorLevelTradePolicy('SOL', 'LONG', closeMs);
            const pShort = g.getMajorLevelTradePolicy('SOL', 'SHORT', closeMs);
            const pGold = g.getMajorLevelTradePolicy('PAXG', 'SHORT', closeMs);
            assert.strictEqual(pLong.exemptBtcHeadwindVeto, true);
            assert.strictEqual(pLong.marginMult, 0.75);
            assert.strictEqual(pLong.btcWaveOverride, 'BTC_NEUTRAL');
            assert.strictEqual(pLong.scoreBonus, 0);
            assert.strictEqual(pShort.blockToShadow, false);
            assert.strictEqual(pShort.minScoreDelta, 1.5);
            assert.strictEqual(pShort.winProbDeltaPct, 6);
            assert.strictEqual(pShort.marginMult, 0.5);
            assert.strictEqual(pGold.active, false, `${label}: PAXG phải miễn trừ khỏi BTC Major Level`);
            // Kiểm tra Hard Filter miễn trừ EMA200D + bỏ phạt -1 BTC cho SOL LONG khi RECLAIM_EARLY
            const scRec = scorer.scoreSetup('SOL', 'LONG', cleanAltTA, {}, {}, {}, null, null, btcBearTA, null);
            assert.strictEqual(scRec.disqualified, false, `${label}: Khi BTC ở RECLAIM_EARLY, Hard Filter phải miễn Veto EMA200D cho SOL LONG, thực tế=${scRec.disqualifyReason}`);
            assert.strictEqual(scRec.breakdown.btcPenalty, 0, `${label}: Khi BTC ở RECLAIM_EARLY, không phạt -1 BTC cho SOL LONG (cũng chưa thưởng +1)`);
          }
          if (bar.expect === 'BREAKOUT_CONFIRMED' && i === 12) {
            const pLong = g.getMajorLevelTradePolicy('SOL', 'LONG', closeMs);
            const pShort = g.getMajorLevelTradePolicy('SOL', 'SHORT', closeMs);
            const pBtcShort = g.getMajorLevelTradePolicy('BTC', 'SHORT', closeMs);
            assert.strictEqual(pLong.scoreBonus, 1.0);
            assert.strictEqual(pLong.marginMult, 1.0);
            assert.strictEqual(pLong.btcWaveOverride, 'BTC_ALIGNED');
            assert.strictEqual(pShort.blockToShadow, true, `${label}: BREAKOUT_CONFIRMED phải khóa Altcoin SHORT sang Shadow`);
            assert.strictEqual(pBtcShort.blockToShadow, false, `${label}: BTC/ETH không bị khóa cứng, chỉ siết`);
            assert.strictEqual(pBtcShort.minScoreDelta, 1.5);
            const scBreak = scorer.scoreSetup('SOL', 'LONG', cleanAltTA, {}, {}, {}, null, null, btcBearTA, null);
            assert.strictEqual(scBreak.disqualified, false, `${label}: BREAKOUT_CONFIRMED không được DISQUALIFIED SOL LONG`);
            assert.strictEqual(scBreak.breakdown.btcPenalty, 1, `${label}: BREAKOUT_CONFIRMED phải gỡ phạt -1 và cộng +1.0đ cho SOL LONG, thực tế=${scBreak.breakdown.btcPenalty}`);
          }
        }

        // 3. Kiểm tra tự hủy BROKEN khi 2 nến H4 liên tiếp đóng thủng dưới Mốc To > 1.5%
        g.resetMajorLevelState({ skipSave: true, keepAnchor: true });
        const brokenSeq = [
          ...warmBars,
          realSeq[5], // APPROACH
          realSeq[10], // RECLAIM_EARLY
          { openTime: realSeq[10].openTime + H4,     open: 43100, high: 43200, low: 41600, close: 41800, volume: 150000 }, // -1.9% dưới 42608
          { openTime: realSeq[10].openTime + 2 * H4, open: 41800, high: 42000, low: 41200, close: 41500, volume: 160000 }, // -2.6% -> BROKEN!
        ];
        g.updateFromBtcH4Candles(toFmt(brokenSeq.slice(0, -3)), { nowMs: brokenSeq[brokenSeq.length - 4].openTime + H4, skipSave: true });
        g.updateFromBtcH4Candles(toFmt(brokenSeq.slice(0, -2)), { nowMs: brokenSeq[brokenSeq.length - 3].openTime + H4, skipSave: true });
        assert.strictEqual(g.getMajorLevelStatus(brokenSeq[brokenSeq.length - 3].openTime + H4).state.phase, 'RECLAIM_EARLY');
        g.updateFromBtcH4Candles(toFmt(brokenSeq.slice(0, -1)), { nowMs: brokenSeq[brokenSeq.length - 2].openTime + H4, skipSave: true });
        const stBroken = g.updateFromBtcH4Candles(toFmt(brokenSeq), { nowMs: brokenSeq[brokenSeq.length - 1].openTime + H4, skipSave: true });
        assert.strictEqual(stBroken.state.phase, 'NORMAL', `${label}: 2 cây H4 đóng thủng > 1.5% phải tự hủy về NORMAL`);

        // 4. Kiểm tra ghi đè thủ công /bias
        const tNow = Date.now();
        const setRes = g.setManualBias('short', 12, tNow, { skipSave: true });
        assert.strictEqual(setRes.ok, true);
        assert.strictEqual(g.getMajorLevelTradePolicy('SOL', 'SHORT', tNow).scoreBonus, 1.0);
        assert.strictEqual(g.getMajorLevelTradePolicy('SOL', 'LONG', tNow).blockToShadow, true);
        g.setManualBias('auto', 24, tNow, { skipSave: true });
        assert.strictEqual(g.getMajorLevelTradePolicy('SOL', 'LONG', tNow).active, false);
      } finally {
        g.resetMajorLevelState({ skipSave: true });
      }
    }

    // 5. Kiểm tra lệnh Telegram /bias & Dashboard API /api/btc-major-level trên cả 2 bot
    assert.strictEqual(typeof tgH4.COMMANDS['/bias'], 'function', 'bot-h4 Telegram phải đăng ký /bias');
    assert.strictEqual(typeof tgNew.COMMANDS['/bias'], 'function', 'bot-new Telegram phải đăng ký /bias');
    const h4Srv = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'dashboard', 'server.js'), 'utf8');
    const newSrv = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'server.js'), 'utf8');
    assert.ok(h4Srv.includes("'/api/btc-major-level'"), 'bot-h4 Dashboard phải có /api/btc-major-level');
    assert.ok(newSrv.includes("'/api/btc-major-level'"), 'bot-new Dashboard phải có /api/btc-major-level');
  });

  await test('Dual-bot: LIMIT_TOUCHED_TIMEOUT (15p + 30p cooldown + disable=0) & Confluence Near-Miss Shadow Re-Eval (<= 1.0đ)', async () => {
    const fs = require('fs');
    const path = require('path');

    // A. Kiểm tra cấu hình & guard LIMIT_TOUCHED_TIMEOUT trên cả 2 bot
    const h4AutoSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    const newTmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeMonitor.js'), 'utf8');
    assert.ok(h4AutoSrc.includes("LIMIT_TOUCHED_TIMEOUT_MINUTES ?? '15'"), 'bot-h4 mặc định LIMIT_TOUCHED_TIMEOUT_MINUTES phải là 15 phút');
    assert.ok(h4AutoSrc.includes('limitTouchedTimeoutMinutes > 0 && meta?.hasTouchedEntry === true'), 'bot-h4 phải cho phép tắt LIMIT_TOUCHED_TIMEOUT bằng = 0');
    assert.ok(h4AutoSrc.includes('bounceCancelledLevels.set(`${sym}_${entryPrice}`, Date.now() + limitTouchedCooldownMinutes * 60_000)'), 'bot-h4 phải khóa mốc 30p sau khi hủy LIMIT_TOUCHED_TIMEOUT');
    assert.ok(newTmSrc.includes("LIMIT_TOUCHED_TIMEOUT_MINUTES ?? '15'"), 'bot-new mặc định LIMIT_TOUCHED_TIMEOUT_MINUTES phải là 15 phút');
    assert.ok(newTmSrc.includes('limitTouchedTimeoutMinutes > 0 && trade.hasTouchedEntry === true'), 'bot-new phải cho phép tắt LIMIT_TOUCHED_TIMEOUT bằng = 0');

    // Kiểm tra loại trừ LIMIT_TOUCHED_TIMEOUT khỏi thống kê/guard bot-h4
    const h4DailySrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pp369', 'dailyReporter.js'), 'utf8');
    const h4DcbSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'directionalCircuitBreaker.js'), 'utf8');
    const h4RpgSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'rollingPerformanceGuard.js'), 'utf8');
    assert.ok(h4DailySrc.includes("'LIMIT_TOUCHED_TIMEOUT'"), 'dailyReporter phải loại trừ LIMIT_TOUCHED_TIMEOUT');
    assert.ok(h4DcbSrc.includes("'LIMIT_TOUCHED_TIMEOUT'"), 'directionalCircuitBreaker phải loại trừ LIMIT_TOUCHED_TIMEOUT');
    assert.ok(h4RpgSrc.includes("'LIMIT_TOUCHED_TIMEOUT'"), 'rollingPerformanceGuard phải loại trừ LIMIT_TOUCHED_TIMEOUT');

    // B. Kiểm tra CONFLUENCE_NEAR_MISS Shadow trên bot-h4 (excludeFromRetrain + đủ điều kiện ShadowReEval sau 15p)
    const shH4 = require('../../src/pp369/shadowTracker');
    const autoTradeH4 = require('../../src/trader/autoTrade');
    const nowMs = Date.now();
    const h4Near = shH4.registerShadowTrade(
      { symbol: 'TEST_NM_H4', signal: 'LONG', targetLevel: 100, score: 7.0, gridWidthPct: 4.0, marketCapRank: 120 },
      { winProbability: null, vetoCategory: 'CONFLUENCE_NEAR_MISS', reason: 'Confluence cận biên 7.0đ / 8đ' },
      { markPrice: 100.2, tierSlPrice: 98.0, tierTpPrice: 103.5, slPct: 2.0, tpPct: 3.5, leverage: 5, margin: 10, excludeFromRetrain: true }
    );
    try {
      assert.ok(h4Near, 'bot-h4 phải đăng ký được CONFLUENCE_NEAR_MISS shadow');
      assert.strictEqual(h4Near.excludeFromRetrain, true, 'bot-h4 CONFLUENCE_NEAR_MISS phải gắn excludeFromRetrain=true');
      assert.strictEqual(h4Near.vetoCategory, 'CONFLUENCE_NEAR_MISS');
      const eligYoung = autoTradeH4.isShadowEligibleForReeval(h4Near, 100.2, nowMs + 5 * 60_000);
      assert.strictEqual(eligYoung.eligible, false);
      assert.strictEqual(eligYoung.reason, 'TOO_YOUNG');
      const eligReady = autoTradeH4.isShadowEligibleForReeval(h4Near, 100.3, nowMs + 20 * 60_000);
      assert.strictEqual(eligReady.eligible, true, `bot-h4 CONFLUENCE_NEAR_MISS sau 20p phải đủ điều kiện ShadowReEval, thực tế: ${JSON.stringify(eligReady)}`);
    } finally {
      if (h4Near?.shadowId) shH4.removeShadowPosition(h4Near.shadowId);
    }

    // C. Kiểm tra CONFLUENCE_NEAR_MISS Shadow trên bot-new (từ chối điểm quá thấp/quá xa, nhận thiếu <= 1.0đ)
    const shNew = require('../src/services/shadowTracker');
    const sigEngNew = require('../src/services/signalEngine');
    const jobNew = require('../src/job');
    sigEngNew._clearVetoCooldownForTest();

    // 1) Thiếu > 1.0đ (Tier 2: 6.5đ < 7.0đ) -> từ chối
    const resTooLow = await sigEngNew.tryRegisterConfluenceNearMissShadow(
      { symbol: 'TEST_NM_LOW', direction: 'LONG', total: 6.5, targetLevel: 100, gridWidthPct: 4.0 },
      { ta: { TEST_NM_LOW: { price: 100.1 } }, signals369: { TEST_NM_LOW: { signal: 'LONG', targetLevel: 100, currentPrice: 100.1, step: 4 } } }
    );
    assert.strictEqual(resTooLow, null, 'bot-new không được đăng ký Near-Miss khi thiếu > 1.0đ (6.5đ / 8đ)');

    // 2) Đã đủ điểm (8.0đ) -> không thuộc Near-Miss
    const resAlreadyPass = await sigEngNew.tryRegisterConfluenceNearMissShadow(
      { symbol: 'TEST_NM_PASS', direction: 'LONG', total: 8.0, targetLevel: 100, gridWidthPct: 4.0 },
      { ta: { TEST_NM_PASS: { price: 100.1 } }, signals369: { TEST_NM_PASS: { signal: 'LONG', targetLevel: 100, currentPrice: 100.1, step: 4 } } }
    );
    assert.strictEqual(resAlreadyPass, null, 'bot-new không đưa lệnh đã đủ điểm vào Near-Miss');

    // 3) Quá xa mốc Entry (> 0.5%) -> từ chối
    const resTooFar = await sigEngNew.tryRegisterConfluenceNearMissShadow(
      { symbol: 'TEST_NM_FAR', direction: 'LONG', total: 7.0, targetLevel: 100, gridWidthPct: 4.0 },
      { ta: { TEST_NM_FAR: { price: 102.0 } }, signals369: { TEST_NM_FAR: { signal: 'LONG', targetLevel: 100, currentPrice: 102.0, step: 4 } } }
    );
    assert.strictEqual(resTooFar, null, 'bot-new không được đăng ký Near-Miss khi giá cách Entry > 0.5%');

    // 4) Trực tiếp đăng ký CONFLUENCE_NEAR_MISS vào bot-new shadowTracker -> excludeFromRetrain=true & đủ điều kiện ShadowReEval sau 20p
    const newNear = shNew.registerShadowTrade(
      { symbol: 'TEST_NM_NEW', direction: 'LONG', entryPrice: 100, markPrice: 100.2, slPrice: 98.0, tpPrice: 103.5, slPct: 2.0, tpPct: 3.5, leverage: 5, margin: 10, total: 7.0, gridWidthPct: 4.0 },
      'CONFLUENCE_NEAR_MISS: Score 7.0đ / 8đ (thiếu 1.0đ <= 1.0đ)'
    );
    try {
      assert.ok(newNear, 'bot-new phải đăng ký được CONFLUENCE_NEAR_MISS shadow');
      assert.strictEqual(newNear.excludeFromRetrain, true, 'bot-new CONFLUENCE_NEAR_MISS phải tự gắn excludeFromRetrain=true');
      const eligNew = jobNew.isShadowEligibleForReeval(newNear, 100.3, nowMs + 20 * 60_000);
      assert.strictEqual(eligNew.eligible, true, `bot-new CONFLUENCE_NEAR_MISS sau 20p phải đủ điều kiện ShadowReEval, thực tế: ${JSON.stringify(eligNew)}`);
    } finally {
      if (newNear?.id) shNew.removeShadowPosition(newNear.id);
    }

    // 5) Xác minh wiring CONFLUENCE_NEAR_MISS tồn tại đồng bộ trên cả 2 bot
    assert.ok(h4AutoSrc.includes("vetoCategory: 'CONFLUENCE_NEAR_MISS'"), 'bot-h4 autoTrade.js phải wired CONFLUENCE_NEAR_MISS');
    const newSigSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'signalEngine.js'), 'utf8');
    assert.ok(newSigSrc.includes('CONFLUENCE_NEAR_MISS:') && newSigSrc.includes('tryRegisterConfluenceNearMissShadow'), 'bot-new signalEngine.js phải wired CONFLUENCE_NEAR_MISS');
  });

  await test('bot-new: Đồng bộ độ tươi nến M15/H1 (maxAgeMs + liveMark patch) & đo bão đa nến max(curr, lastClosed) như bot-h4 (Case ZETA 08/12)', async () => {
    const fs = require('fs');
    const path = require('path');
    const rg = require('../src/services/riskGatekeeper');
    const sigEng = require('../src/services/signalEngine');

    // 1. Kiểm tra _patchCandleWithLivePrice vá giá xả live tức thì & KHÔNG mutate object cache gốc
    const cachedM15 = { openTime: 1700000000000, open: 0.05751, high: 0.05849, low: 0.05680, close: 0.05690, volume: 80000000 };
    const patchedM15 = sigEng._patchCandleWithLivePrice(cachedM15, 0.05433);
    assert.strictEqual(cachedM15.low, 0.05680, 'Không được mutate cache gốc cachedM15.low');
    assert.strictEqual(cachedM15.close, 0.05690, 'Không được mutate cache gốc cachedM15.close');
    assert.strictEqual(patchedM15.low, 0.05433, 'Nến vá live phải cập nhật low mới nhất');
    assert.strictEqual(patchedM15.close, 0.05433, 'Nến vá live phải cập nhật close mới nhất');

    // 2. Kiểm tra _pickFresherCandle luôn ưu tiên nến mới hơn thay vì giữ ta.candleH1 cũ
    const staleH1 = { openTime: 1700000000000, open: 100, high: 101, low: 99, close: 100 };
    const freshH1 = { openTime: 1700003600000, open: 100, high: 112, low: 98, close: 102 };
    assert.strictEqual(sigEng._pickFresherCandle(staleH1, freshH1), freshH1, 'Phải chọn nến H1 mới hơn theo openTime');

    // 3. Case thực tế ZETA 08/12 10:56 VN:
    // - Cây M15 10:30 vừa đóng (lastClosedM15): +14.78% (0.05086 -> 0.05848)
    // - Cây M15 10:45 đang chạy (patchedM15): O=0.05751 H=0.05849 L=0.05433 C=0.05433 (xả đỏ -5.5% body, -7.65% range)
    // - H1 hiện tại yên tĩnh nhẹ, nhưng H1 trước (lastClosedH1 / h1Klines) có biên độ 18.75%
    const feats = rg.extractGatekeeperFeatures(
      { symbol: 'ZETA', signal: 'LONG', targetLevel: 0.05545, slPct: 6.0, leverage: 2, marketCapRank: 336 },
      {
        candleH1: { open: 0.0550, high: 0.0560, low: 0.0540, close: 0.0548 },
        lastClosedH1: { open: 0.05332, high: 0.05849, low: 0.04849, close: 0.05504 }, // range 20.6%
        candleM15: patchedM15,
        lastClosedM15: { open: 0.05157, high: 0.05848, low: 0.05086, close: 0.05751 }, // range 15.0%
        isLiveCandle: true,
        slPct: 6.0,
        leverage: 2,
        rank: 336,
      }
    );
    assert.strictEqual(feats.h1_volatility, 'H1_EXTREME_STORM_PUMP_DUMP', 'bot-new phải bắt được H1_EXTREME_STORM từ lastClosedH1/h1Klines như bot-h4');
    assert.strictEqual(feats.m15_volatility, 'M15_EXTREME_STORM', 'bot-new phải bắt được M15_EXTREME_STORM từ lastClosedM15 (+14.78%) như bot-h4');
    assert.strictEqual(feats.candle_momentum, 'MOMENTUM_COUNTER_DUMP_TRAIN', 'bot-new phải bắt được MOMENTUM_COUNTER_DUMP_TRAIN sau khi vá markPrice live');

    // 4. Đảm bảo tương thích ngược: không có lastClosedM15/lastClosedH1 vẫn chạy bình thường khi nến hiện tại sạch
    const cleanFeats = rg.extractGatekeeperFeatures(
      { symbol: 'ETH', signal: 'LONG', targetLevel: 2000, slPct: 2.0, leverage: 5, marketCapRank: 2 },
      {
        candleH1: { open: 2000, high: 2015, low: 1995, close: 2010 },
        candleM15: { open: 2002, high: 2008, low: 1999, close: 2006 },
        isLiveCandle: true,
        slPct: 2.0,
        leverage: 5,
        rank: 2,
      }
    );
    assert.strictEqual(cleanFeats.h1_volatility, 'H1_VOL_NORMAL');
    assert.strictEqual(cleanFeats.m15_volatility, 'M15_VOL_NORMAL');
    assert.strictEqual(cleanFeats.candle_momentum, 'MOMENTUM_NORMAL');

    // 5. Xác minh wiring maxAgeMs trong candleCache & signalEngine (không còn if (!lastH1) / if (!lastM15))
    const ccSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'candleCache.js'), 'utf8');
    const newSigSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'signalEngine.js'), 'utf8');
    assert.ok(ccSrc.includes('options?.maxAgeMs'), 'candleCache phải hỗ trợ options.maxAgeMs cho fetchM15Recent/fetchH1Recent');
    assert.ok(newSigSrc.includes('maxAgeMs: 20_000') && newSigSrc.includes('maxAgeMs: 60_000'), 'signalEngine phải nạp M15 TTL 20s & H1 TTL 60s');
    assert.ok(!newSigSrc.includes('if (!lastH1) lastH1 =') && !newSigSrc.includes('if (!lastM15) lastM15 ='), 'signalEngine không được giữ nến cache cũ bằng if (!lastH1)/if (!lastM15)');
  });

  await test('bot-h4 Shadow Tracker: lưu đĩa tức thì khi khớp Limit/BE & Dashboard apiShadowTrades đọc RAM 0ms như bot-new', async () => {
    const fs = require('fs');
    const path = require('path');
    const shH4 = require('../../src/pp369/shadowTracker');
    const dashH4 = require('../../src/dashboard/server');
    const diskFile = path.join(process.cwd(), 'data', 'shadow_positions.json');

    // 1. Đăng ký Shadow ở trạng thái PENDING_LIMIT (markPrice > entryPrice cho LONG)
    const sh = shH4.registerShadowTrade(
      { symbol: 'TEST_SH_FILL', signal: 'LONG', targetLevel: 100, score: 8.5, gridWidthPct: 4.0, marketCapRank: 120 },
      { winProbability: 40, vetoCategory: 'LOW_PROBABILITY', reason: 'test_fill_sync' },
      { markPrice: 100.5, tierSlPrice: 97.5, tierTpPrice: 104.5, slPct: 2.5, tpPct: 4.5, leverage: 5, margin: 10, excludeFromRetrain: true }
    );
    try {
      assert.ok(sh, 'Phải đăng ký được shadow TEST_SH_FILL');
      assert.strictEqual(sh.status, 'PENDING_LIMIT');
      assert.strictEqual(sh.isFilled, false);

      // Dashboard đọc RAM ngay lập tức phải thấy pending_limit
      const beforeList = dashH4.apiShadowTrades();
      const beforeItem = beforeList.find(x => x.id === sh.shadowId);
      assert.ok(beforeItem, 'Dashboard apiShadowTrades phải thấy ngay shadow vừa tạo từ RAM');
      assert.strictEqual(beforeItem.isFilled, false);
      assert.strictEqual(beforeItem.status, 'pending_limit');

      // 2. Giá giảm chạm Entry 100 -> Khớp Limit ngay lập tức
      shH4.updateShadowPrices({ TEST_SH_FILL: 99.95 });

      // Kiểm tra RAM & Dashboard phản ánh tức thì
      const afterList = dashH4.apiShadowTrades();
      const afterItem = afterList.find(x => x.id === sh.shadowId);
      assert.ok(afterItem, 'Dashboard apiShadowTrades phải còn shadow sau khi khớp');
      assert.strictEqual(afterItem.isFilled, true, 'Dashboard phải thấy isFilled=true ngay sau khi khớp Limit');
      assert.strictEqual(afterItem.status, 'active', 'Dashboard phải đổi sang status=active ngay lập tức');
      assert.ok(afterItem.fillTimestamp > 0, 'Phải có fillTimestamp sau khi khớp');

      // Kiểm tra file đĩa shadow_positions.json cũng đã được lưu ngay (không bị treo PENDING_LIMIT)
      if (fs.existsSync(diskFile)) {
        const savedDisk = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
        assert.strictEqual(savedDisk[sh.shadowId]?.status, 'ACTIVE', 'shadow_positions.json trên đĩa phải lưu ngay ACTIVE sau khi khớp');
        assert.strictEqual(savedDisk[sh.shadowId]?.isFilled, true, 'shadow_positions.json trên đĩa phải lưu ngay isFilled=true');
      }

      // 3. Giá chạm mốc BE 50% TP (102.25) -> lưu ngay isBeTriggered=true lên đĩa
      shH4.updateShadowPrices({ TEST_SH_FILL: 102.30 });
      const beItem = dashH4.apiShadowTrades().find(x => x.id === sh.shadowId);
      assert.strictEqual(beItem?.isBeTriggered, true, 'Dashboard phải thấy isBeTriggered=true ngay khi chạm BE');
      if (fs.existsSync(diskFile)) {
        const savedBeDisk = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
        assert.strictEqual(savedBeDisk[sh.shadowId]?.isBeTriggered, true, 'shadow_positions.json trên đĩa phải lưu ngay isBeTriggered=true');
      }
    } finally {
      if (sh?.shadowId) shH4.removeShadowPosition(sh.shadowId);
    }
  });

  await test('Hotfix 10/12 Dual-Bot: bảo toàn tradeId cho AI Retrainer, chặn Near-Miss spam ở Live mode & siết Near-Miss ShadowReEval (<=2h, AI +3%)', async () => {
    const fs = require('fs');
    const path = require('path');
    const autoTradeH4 = require('../../src/trader/autoTrade');
    const shH4 = require('../../src/pp369/shadowTracker');
    const jobNew = require('../src/job');

    // 1. bot-h4 resolveTradeDatasetId: bảo toàn tradeId/entryOrderId ngay cả sau khi WS fill xóa meta.orderId = null
    const filledMeta = { orderId: null, entryOrderId: '2036960450', tradeId: 'BAN-2036960450' };
    assert.strictEqual(autoTradeH4.resolveTradeDatasetId('BAN', filledMeta, 'real'), 'BAN-2036960450', 'Phải trả đúng tradeId gốc dù meta.orderId=null');
    assert.strictEqual(autoTradeH4.resolveTradeDatasetId('BAN', filledMeta, 'wsSL', '9999999'), 'BAN-2036960450', 'Không được ghi đè bằng SL orderId khi đóng WS');
    const legacyMeta = { orderId: null, entryOrderId: '123456789' };
    assert.strictEqual(autoTradeH4.resolveTradeDatasetId('ARC', legacyMeta, 'real'), 'ARC-123456789', 'Phải fallback về entryOrderId nếu thiếu tradeId');

    const h4Src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    assert.ok(!h4Src.includes("tradeId: `${sym}-${meta.orderId || 'real'}`"), 'autoTrade.js không được còn tradeId fallback sang -real khi meta.orderId=null');
    assert.ok(!h4Src.includes("tradeId: `${sym}-${meta.orderId || fillData.orderId || 'wsSL'}`"), 'autoTrade.js không được dùng fillData.orderId làm tradeId khi đóng SL');

    // 2. bot-h4 hasActiveShadowPosition: phát hiện trùng Shadow độc lập isShadowMode (chặn spam Near-Miss ở Live mode)
    const shDup = shH4.registerShadowTrade(
      { symbol: 'TEST_LIVE_DEDUP', signal: 'SHORT', targetLevel: 50, score: 7.0, gridWidthPct: 4.0, marketCapRank: 300 },
      { winProbability: null, vetoCategory: 'CONFLUENCE_NEAR_MISS', reason: 'test_live_dedup' },
      { markPrice: 49.9, tierSlPrice: 51.6, tierTpPrice: 47.0, slPct: 3.2, tpPct: 6.0, leverage: 3, margin: 9, excludeFromRetrain: true }
    );
    try {
      assert.strictEqual(autoTradeH4.hasActiveShadowPosition('TEST_LIVE_DEDUP', 'SHORT'), true, 'hasActiveShadowPosition phải trả true kể cả khi không ở SHADOW_MODE');
      assert.strictEqual(autoTradeH4.hasActiveShadowPosition('TEST_LIVE_DEDUP', 'LONG'), false, 'hasActiveShadowPosition phải phân biệt đúng chiều LONG/SHORT');
    } finally {
      if (shDup?.shadowId) shH4.removeShadowPosition(shDup.shadowId);
    }
    assert.strictEqual(autoTradeH4.hasActiveShadowPosition('TEST_LIVE_DEDUP', 'SHORT'), false, 'Sau khi gỡ Shadow phải trả false');
    assert.ok(h4Src.includes('!hasActiveShadowPosition(sym, sig.signal)') && h4Src.includes('isNewlyCreatedShadow'), 'autoTrade.js phải dùng hasActiveShadowPosition & chống log trùng Near-Miss');

    // 3. Siết ShadowReEval cho CONFLUENCE_NEAR_MISS (<= 2h, quá 2h -> NEAR_MISS_TOO_OLD; AI Veto thường vẫn cho qua) trên CẢ 2 bot
    const baseNow = Date.now();
    const nearShadowBase = {
      symbol: 'FLOCK', signal: 'SHORT', direction: 'SHORT', status: 'PENDING_LIMIT',
      entryPrice: 0.0242, tierSlPrice: 0.0250, slPrice: 0.0250, tierTpPrice: 0.0223, tpPrice: 0.0223,
      vetoCategory: 'CONFLUENCE_NEAR_MISS', vetoReason: 'CONFLUENCE_NEAR_MISS: Score 7.0đ / 8đ',
      entryTimestamp: baseNow, openedAtMs: baseNow,
    };
    const normalVetoShadow = {
      ...nearShadowBase,
      vetoCategory: 'H1_EXTREME_STORM', vetoReason: 'GATEKEEPER_VETO: H1_EXTREME_STORM_PUMP_DUMP',
    };

    for (const [label, fn] of [['bot-h4', autoTradeH4.isShadowEligibleForReeval], ['bot-new', jobNew.isShadowEligibleForReeval]]) {
      const ok90m = fn(nearShadowBase, 0.0241, baseNow + 90 * 60_000);
      assert.strictEqual(ok90m.eligible, true, `${label}: Near-Miss tuổi 90p (<=2h) phải hợp lệ, thực tế=${JSON.stringify(ok90m)}`);
      assert.strictEqual(ok90m.isNearMiss, true, `${label}: phải gắn cờ isNearMiss=true`);

      const old245m = fn(nearShadowBase, 0.0241, baseNow + 245 * 60_000);
      assert.strictEqual(old245m.eligible, false, `${label}: Near-Miss tuổi 245p (>2h, case FLOCK) phải bị loại`);
      assert.strictEqual(old245m.reason, 'NEAR_MISS_TOO_OLD', `${label}: lý do loại phải là NEAR_MISS_TOO_OLD`);

      const veto245m = fn(normalVetoShadow, 0.0241, baseNow + 245 * 60_000);
      assert.strictEqual(veto245m.eligible, true, `${label}: AI Veto thường tuổi 245p vẫn phải đủ điều kiện ShadowReEval`);
      assert.strictEqual(veto245m.isNearMiss, false, `${label}: AI Veto thường phải có isNearMiss=false`);
    }

    // 4. Xác minh wiring siết AI WinProb +3% cho Near-Miss trên cả 2 bot
    const newJobSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'job.js'), 'utf8');
    const newSigSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'signalEngine.js'), 'utf8');
    assert.ok(h4Src.includes('SHADOW_REEVAL_NEAR_MISS_WINPROB_DELTA_PCT') && h4Src.includes('failsTightenedWp'), 'bot-h4 phải siết +3% AI WinProb cho CONFLUENCE_NEAR_MISS');
    assert.ok(newJobSrc.includes('extraWinProbDeltaPct: elig.isNearMiss ? SHADOW_REEVAL_NEAR_MISS_WINPROB_DELTA_PCT : 0'), 'bot-new job.js phải truyền extraWinProbDeltaPct +3% cho CONFLUENCE_NEAR_MISS');
    assert.ok(newSigSrc.includes('options?.extraWinProbDeltaPct'), 'bot-new signalEngine.js phải áp dụng options.extraWinProbDeltaPct vào ngưỡng AI');
  });

  await test('Hotfix 10/12 Dashboard & Ghost Trade: dọn lệnh ma BANANAS31 (Algo MARKET close, checkTrailingSL last-pos, apiTrades filter) + WS ?token= & RAM live PnL fallback', async () => {
    const fs = require('fs');
    const path = require('path');

    const h4AutoSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    const h4DashSrvSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'dashboard', 'server.js'), 'utf8');
    const h4DashHtmlSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'dashboard', 'index.html'), 'utf8');
    const newDashHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'index.html'), 'utf8');

    // 1. onOrderFill phải nhận diện lệnh con MARKET (reduceOnly && closePosition) sinh ra từ Algo SL/TP & chặn race justClosedByBot
    assert.ok(h4AutoSrc.includes('if (justClosedByBot.has(sym)) return;'), 'onOrderFill phải chặn race khi bot tự đóng Market');
    assert.ok(h4AutoSrc.includes('if (!isTpMatch && !isSlMatch && fillData.reduceOnly && fillData.closePosition)'), 'onOrderFill phải bắt lệnh con MARKET reduceOnly+closePosition từ Algo SL/TP');

    // 2. checkTrailingSL không được return sớm khi activeSymbols rỗng nếu vẫn còn lastActivePositions hoặc filled metadata mồ côi
    assert.ok(h4AutoSrc.includes('lastActivePositions.size === 0') && h4AutoSrc.includes('filledMetaEntries.length === 0'), 'checkTrailingSL phải chạy đối chiếu đóng lệnh cuối cùng dù activeSymbols rỗng');
    assert.ok(h4AutoSrc.includes('[OrphanReconcile]'), 'checkTrailingSL phải tự dọn và đối chiếu metadata filled mồ côi trong active_trades.json');

    // 3. Dashboard server.js: không bơm ghost active_trades.json khi Binance REST đã đồng bộ & ưu tiên RAM getMarkPrice cho apiLivePnl
    assert.ok(h4DashSrvSrc.includes('if (isFilledMeta && binancePosSynced && !isJustCreated) continue;'), 'apiTrades phải loại bỏ lệnh ma trong active_trades.json khi Binance REST xác nhận không còn vị thế');
    assert.ok(h4DashSrvSrc.includes("streamMod.getMarkPrice(sym, 60_000)"), 'apiLivePnl phải ưu tiên giá RAM WebSocket getMarkPrice trước khi fallback premiumIndex');
    assert.ok(h4DashSrvSrc.includes('unrealizedPnlUsd') && h4DashSrvSrc.includes('roiPct'), 'apiLivePnl phải trả thêm roiPct và unrealizedPnlUsd');
    assert.ok(!h4DashSrvSrc.includes("_cache.get('account-summary')"), 'server.js không được đọc nhầm cache key account-summary thay vì account');

    // 4. Dashboard frontend cả 2 bot phải gắn ?token= vào WebSocket URL & bot-h4 có fallback giá/PnL từ /api/trades
    assert.ok(h4DashHtmlSrc.includes('new WebSocket(`${proto}//${location.host}${qs}`)'), 'bot-h4 index.html wsConnect phải truyền ?token= khi có DASHBOARD_AUTH_TOKEN');
    assert.ok(newDashHtmlSrc.includes('new WebSocket(`${proto}//${location.host}${qs}`)'), 'bot-new index.html wsConnect phải truyền ?token= khi có DASHBOARD_AUTH_TOKEN');
    assert.ok(h4DashHtmlSrc.includes('const curr = lv.currentPrice ?? t.currentPrice ?? null;'), 'bot-h4 renderActiveTrades phải fallback sang t.currentPrice khi /api/live-pnl thiếu');

    // 5. Xác minh inline <script> của cả 2 dashboard index.html parse hợp lệ bằng new Function
    for (const [name, html] of [['bot-h4', h4DashHtmlSrc], ['bot-new', newDashHtmlSrc]]) {
      const m = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(m && m[1], `${name} index.html phải có thẻ <script>`);
      new Function(m[1]);
    }
  });

  await test('Tối ưu RAM an toàn cho bot-new: chủ động gọi global.gc() 5p, dọn cache hết TTL (_klinesCache, M15/H1, signalEngine, tradeMonitor) & apiSignals dùng readTail (giữ nguyên trần OOM 320MB)', async () => {
    const fs = require('fs');
    const path = require('path');
    const jobNew = require('../src/job');
    const ccMod = require('../src/services/candleCache');
    const pp369Mod = require('../src/pp369');
    const sigEngMod = require('../src/services/signalEngine');
    const tmMod = require('../src/services/tradeMonitor');

    // 1. Export đầy đủ các hàm dọn cache & giữ nguyên --max-old-space-size=320 an toàn chống OOM
    assert.strictEqual(typeof jobNew.pruneRuntimeMemoryCaches, 'function');
    assert.strictEqual(typeof ccMod.pruneExpiredCandleCaches, 'function');
    assert.strictEqual(typeof pp369Mod.pruneExpiredKlinesCache, 'function');
    assert.strictEqual(typeof sigEngMod.pruneSignalEngineCaches, 'function');
    assert.strictEqual(typeof tmMod.pruneMonitorCaches, 'function');

    const ecoSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'ecosystem.config.js'), 'utf8');
    assert.ok(ecoSrc.includes('--max-old-space-size=320 --expose-gc'), 'ecosystem.config.js phải giữ nguyên trần an toàn 320MB + --expose-gc cho bot-new');

    // 2. Nạp entry M15 hết hạn -> pruneRuntimeMemoryCaches phải dọn sạch & gọi global.gc()
    const oldTs = Date.now() - 20 * 60_000;
    const freshTs = Date.now();
    ccMod._m15RecentCache.set('__EXPIRED_TEST__', { ts: oldTs, candles: [{ openTime: oldTs }] });
    ccMod._m15RecentCache.set('__FRESH_TEST__', { ts: freshTs, candles: [{ openTime: freshTs }] });

    const origGc = global.gc;
    let gcCalls = 0;
    global.gc = () => { gcCalls++; };
    try {
      jobNew.pruneRuntimeMemoryCaches({ forceGc: true });
      assert.strictEqual(gcCalls, 1, 'pruneRuntimeMemoryCaches phải gọi global.gc() khi --expose-gc khả dụng');
      assert.strictEqual(ccMod._m15RecentCache.has('__EXPIRED_TEST__'), false, 'Entry M15 hết hạn phải bị dọn sạch');
      assert.strictEqual(ccMod._m15RecentCache.has('__FRESH_TEST__'), true, 'Entry M15 còn hạn phải được giữ nguyên (0 ảnh hưởng API weight)');
    } finally {
      ccMod._m15RecentCache.delete('__EXPIRED_TEST__');
      ccMod._m15RecentCache.delete('__FRESH_TEST__');
      if (origGc === undefined) delete global.gc;
      else global.gc = origGc;
    }

    // 3. Dashboard apiSignals phải dùng readTail (256KB) thay vì đọc trọn file lớn
    const dashSrvSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'server.js'), 'utf8');
    assert.ok(dashSrvSrc.includes("readTail(file, 256 * 1024)"), 'bot-new dashboard apiSignals phải dùng readTail(256KB) thay vì readFileSync toàn file');
  });

  await test('Chuyển giao năm mới 2027 (bot-h4 + bot-new): mốc H4 động, chốt chặn 07:00-11:00:15 VN, tái sử dụng chéo 2 chiều 0-weight, reset Mốc To BTC & lịch tin đỏ 2027', async () => {
    const pp369H4 = require('../../src/pp369');
    const h1RefNew = require('../src/services/h1RefCache');
    const guardH4 = require('../../src/trader/btcMajorLevelGuard');
    const guardNew = require('../src/services/btcMajorLevelGuard');
    const econCal = require('../../src/trader/economicCalendar');

    const y2026 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const y2027 = Date.UTC(2027, 0, 1, 0, 0, 0);
    const H1_MS = 3_600_000;

    // 1. Mốc năm động & chốt chặn đóng nến H4 đầu năm (04:00:15 UTC = 11:00:15 VN ngày 01/01)
    assert.strictEqual(pp369H4.getYearStartMs(new Date('2026-12-31T23:59:59Z')), y2026);
    assert.strictEqual(pp369H4.getYearStartMs(new Date('2027-01-01T00:00:00Z')), y2027);
    assert.strictEqual(pp369H4.isH4YearCandleClosed(new Date('2026-12-31T23:59:59Z')), true);
    assert.strictEqual(pp369H4.isH4YearCandleClosed(new Date('2027-01-01T00:00:00Z')), false, '07:00 VN 01/01/2027 chưa đóng H4');
    assert.strictEqual(pp369H4.isH4YearCandleClosed(new Date('2027-01-01T03:59:59Z')), false, '10:59:59 VN chưa đóng H4');
    assert.strictEqual(pp369H4.isH4YearCandleClosed(new Date('2027-01-01T04:00:14Z')), false, 'Phải giữ đệm an toàn 15s sau 04:00:00 UTC');
    assert.strictEqual(pp369H4.isH4YearCandleClosed(new Date('2027-01-01T04:00:15Z')), true, '11:00:15 VN 01/01/2027 nến H4 đầu năm đã đóng hoàn toàn');

    // 2. Trong khung 07:00–11:00:15 VN: initH4Cache phải trả waiting=true và gọi 0 REST calls
    let restCallsDuringWait = 0;
    const waitRes = await pp369H4.initH4Cache(['BTC', 'ETH'], {
      now: new Date('2027-01-01T01:30:00Z'),
      skipDisk: true,
      batchDelayMs: 0,
      fetchKlines: async () => { restCallsDuringWait++; return []; },
    });
    assert.strictEqual(waitRes.waiting, true, 'Trước 11:00:15 VN initH4Cache phải ở trạng thái waiting');
    assert.strictEqual(restCallsDuringWait, 0, 'Tuyệt đối không được gọi REST khi nến H4 đầu năm chưa đóng');

    // 3. Tái sử dụng 0-weight: Tầng 1 (h4_history_cache) + Tầng 2 (3 cây H1 + cây 00:00 mượn từ bot-new h1_ref_cache!)
    const synthH4FromH4Cache = pp369H4.tryBuildYearlyH4FromLocalCaches('BTC', y2027, {
      h4Candles: [{ openTime: y2027, open: 95000, high: 96200, low: 94800, close: 95900, volume: 1234 }],
    });
    assert.strictEqual(synthH4FromH4Cache?._source, 'h4_history_cache');
    assert.strictEqual(synthH4FromH4Cache?.open, 95000);
    assert.strictEqual(synthH4FromH4Cache?.close, 95900);

    const synthH4From4H1 = pp369H4.tryBuildYearlyH4FromLocalCaches('ETH', y2027, {
      h4Candles: [],
      // Thiếu cây 00:00 trong h1_history_cache -> tự mượn từ bot_new/data/h1_ref_cache!
      h1Candles: [
        { openTime: y2027 + H1_MS,     open: 3120, high: 3180, low: 3100, close: 3150, volume: 100 },
        { openTime: y2027 + 2 * H1_MS, open: 3150, high: 3250, low: 3140, close: 3220, volume: 120 },
        { openTime: y2027 + 3 * H1_MS, open: 3220, high: 3240, low: 3190, close: 3210, volume: 110 },
      ],
      botNewH1RefMap: {
        ETH: { monthStart: y2027, isClosed: true, openPrice: 3100, closePrice: 3120, highPrice: 3130, lowPrice: 3085 },
      },
    });
    assert.strictEqual(synthH4From4H1?._source, 'h1_4bar_synth');
    assert.strictEqual(synthH4From4H1?.open, 3100, 'Open H4 phải lấy đúng từ H1 00:00 UTC của bot-new');
    assert.strictEqual(synthH4From4H1?.close, 3210, 'Close H4 phải lấy đúng từ H1 03:00 UTC');
    assert.strictEqual(synthH4From4H1?.high, 3250, 'High H4 phải bằng max 4 cây H1');
    assert.strictEqual(synthH4From4H1?.low, 3085, 'Low H4 phải bằng min 4 cây H1');

    // 4. Lúc 11:01 VN (04:01 UTC): initH4Cache chỉ gọi REST cho coin thiếu, không đánh dấu failed cho lỗi mạng tạm
    const restSymsCalled = [];
    const postCloseRes = await pp369H4.initH4Cache(['SOL_TEST_2027', 'NEWCOIN_2027', 'NETERR_2027'], {
      now: new Date('2027-01-01T04:01:00Z'),
      skipDisk: true,
      batchDelayMs: 0,
      fetchKlines: async (sym, interval, startMs, limit) => {
        restSymsCalled.push({ sym, interval, startMs, limit });
        if (sym === 'SOL_TEST_2027') return [{ openTime: y2027, open: 180, high: 186, low: 178, close: 185, volume: 50 }];
        if (sym === 'NEWCOIN_2027') return [{ openTime: y2027 + 20 * 86400_000, open: 1, high: 1.1, low: 0.9, close: 1.05 }];
        throw new Error('ETIMEDOUT');
      },
    });
    assert.strictEqual(postCloseRes.waiting, false);
    assert.strictEqual(postCloseRes.fetchedRest, 1);
    assert.strictEqual(postCloseRes.failed, 1, 'Coin niêm yết sau 01/01/2027 mới bị đánh dấu failed');
    assert.strictEqual(postCloseRes.remaining, 1, 'Coin lỗi mạng ETIMEDOUT phải vào remaining để retry, không bị failed vĩnh viễn');
    assert.ok(restSymsCalled.every(r => r.limit === 1 && r.interval === '4h' && r.startMs === y2027), 'REST phải gọi đúng limit=1 (1 weight)');
    pp369H4.clearYearlyCaches();

    // 5. Chiều ngược lại — bot-new lúc 08:01 VN (01:01 UTC 01/01/2027): tái sử dụng H1 từ đĩa chung bot-h4 (0 REST)
    const botNewRestCalled = [];
    const prevRefCache = { ...h1RefNew.getH1RefCache() };
    try {
      await h1RefNew.initH1RefCache(['BTC_SHARED', 'ETH_REST'], true, {
        now: new Date('2027-01-01T01:01:00Z'),
        skipDisk: true,
        batchDelayMs: 0,
        sharedH1Lookup: (sym, mStart) => sym === 'BTC_SHARED'
          ? { openTime: mStart, open: 95000, high: 95400, low: 94900, close: 95250 }
          : null,
        fetchCandle: async (sym, mStart) => {
          botNewRestCalled.push(sym);
          return { openTime: mStart, open: 3100, high: 3130, low: 3085, close: 3120, closeTime: mStart + H1_MS - 1 };
        },
      });
      assert.deepStrictEqual(botNewRestCalled, ['ETH_REST'], 'BTC_SHARED phải tái sử dụng từ đĩa chung bot-h4 (0 REST call)');
      const refMap = h1RefNew.getH1RefCache();
      assert.strictEqual(refMap.BTC_SHARED?.source, 'shared_h1_history');
      assert.strictEqual(refMap.BTC_SHARED?.openPrice, 95000);
      assert.strictEqual(refMap.ETH_REST?.openPrice, 3100);
    } finally {
      // Khôi phục lại RAM cache H1 ban đầu để không ảnh hưởng trạng thái sau test
      const cur = h1RefNew.getH1RefCache();
      for (const k of Object.keys(cur)) delete cur[k];
      Object.assign(cur, prevRefCache);
    }

    // 6. Cả 2 bot btcMajorLevelGuard tự động reset NORMAL khi anchor.yearStart chuyển 2026 -> 2027
    for (const [label, guard] of [['bot-h4', guardH4], ['bot-new', guardNew]]) {
      guard.resetMajorLevelState(true);
      const baseT = Date.UTC(2026, 11, 20, 0, 0, 0);
      const anchor2026 = { yearStart: y2026, openPrice: 87600, closePrice: 87850, lowerPrice: 87600, upperPrice: 87850, step: 3000 };
      const anchor2027 = { yearStart: y2027, openPrice: 95000, closePrice: 95900, lowerPrice: 95000, upperPrice: 95900, step: 3000 };
      // Giả lập đang ở vùng Mốc To 2026 (tier -15 -> 42600..42850) tạo APPROACH
      const bars2026 = [
        { openTime: baseT,             open: 46000, high: 46500, low: 45200, close: 45400, volume: 1000 },
        { openTime: baseT + 4*H1_MS,   open: 45400, high: 45600, low: 44500, close: 44800, volume: 1000 },
        { openTime: baseT + 8*H1_MS,   open: 44800, high: 45000, low: 44000, close: 44200, volume: 1000 },
        { openTime: baseT + 12*H1_MS,  open: 44200, high: 44400, low: 43300, close: 43500, volume: 1000 },
        { openTime: baseT + 16*H1_MS,  open: 43500, high: 43600, low: 42700, close: 42900, volume: 1200 },
        { openTime: baseT + 20*H1_MS,  open: 42900, high: 43100, low: 42650, close: 42950, volume: 1300 },
      ];
      const st2026 = guard.updateFromBtcH4Candles(bars2026, { anchor: anchor2026, nowMs: baseT + 25*H1_MS, skipSave: true });
      assert.ok(st2026.state.phase !== 'NORMAL', `${label}: phải đang ở pha chủ động tại Mốc To 2026, thực tế=${st2026.state.phase}`);

      // Sang năm 2027 với anchor mới -> tự động reset NORMAL!
      const bars2027 = [
        { openTime: y2027,             open: 95000, high: 95900, low: 94800, close: 95600, volume: 1000 },
        { openTime: y2027 + 4*H1_MS,   open: 95600, high: 96000, low: 95300, close: 95800, volume: 1000 },
        { openTime: y2027 + 8*H1_MS,   open: 95800, high: 96200, low: 95500, close: 96100, volume: 1000 },
        { openTime: y2027 + 12*H1_MS,  open: 96100, high: 96400, low: 95900, close: 96300, volume: 1000 },
        { openTime: y2027 + 16*H1_MS,  open: 96300, high: 96800, low: 96100, close: 96700, volume: 1000 },
        { openTime: y2027 + 20*H1_MS,  open: 96700, high: 97000, low: 96500, close: 96900, volume: 1000 },
      ];
      const st2027 = guard.updateFromBtcH4Candles(bars2027, { anchor: anchor2027, nowMs: y2027 + 25*H1_MS, skipSave: true });
      assert.strictEqual(st2027.state.phase, 'NORMAL', `${label}: khi anchor.yearStart đổi sang 2027 phải tự reset về NORMAL`);
      assert.strictEqual(st2027.state.anchorYearStart, y2027, `${label}: anchorYearStart phải cập nhật sang 2027`);
      guard.resetMajorLevelState(true);
    }

    // 7. Lịch tin đỏ Mỹ 2027 (FOMC / CPI / NFP) hoạt động chuẩn xác
    assert.strictEqual(econCal.checkEconomicBlackout(Date.UTC(2027, 0, 8, 13, 35, 0)).isBlackout, true, 'NFP 08/01/2027 phải kích hoạt blackout');
    assert.strictEqual(econCal.checkEconomicBlackout(Date.UTC(2027, 0, 13, 13, 25, 0)).isBlackout, true, 'CPI 13/01/2027 phải kích hoạt blackout');
    assert.strictEqual(econCal.checkEconomicBlackout(Date.UTC(2027, 0, 27, 19, 0, 0)).isBlackout, true, 'FOMC 27/01/2027 phải kích hoạt blackout');
    assert.strictEqual(econCal.checkEconomicBlackout(Date.UTC(2027, 0, 15, 10, 0, 0)).isBlackout, false, 'Ngày thường 2027 không được blackout');

    // 8. Chốt chặn toàn trình 01/01/2027: ShadowReEval, H1Retest, PendingReversal, giữ BTC WS & syncAnchorYear tức thì
    const syncYRes = guardH4.syncAnchorYear(y2027, { skipSave: true });
    assert.strictEqual(syncYRes.state.phase, 'NORMAL');
    assert.strictEqual(syncYRes.state.anchorYearStart, y2027);
    guardH4.resetMajorLevelState(true);

    const h4AutoSrc2027 = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    const newJobSrc2027 = fs.readFileSync(path.join(__dirname, '..', 'src', 'job.js'), 'utf8');
    assert.ok(h4AutoSrc2027.includes("Array.from(new Set([...wsNearby, ...activeSymbols, ...shadowSyms, 'BTC']))"), 'bot-h4 phải giữ BTC WS trong khung chờ 07:00-11:00:15 VN');
    assert.ok(h4AutoSrc2027.includes('STALE_PREV_YEAR_GRID'), 'bot-h4 ShadowReEval phải chặn đẩy lệnh thật theo shadow mốc năm cũ');
    assert.ok(h4AutoSrc2027.includes('btcMajorLevelGuard.syncAnchorYear(curYearStart)'), 'bot-h4 checkYearTransition phải reset Mốc To BTC tức thì lúc 11:00:15 VN');
    assert.ok(newJobSrc2027.includes('STALE_PREV_MONTH_GRID'), 'bot-new ShadowReEval phải chặn đẩy lệnh thật theo shadow mốc tháng cũ');
  });

  await test('Tối ưu RAM Dashboard (bot-h4 + bot-new): readJsonl dùng readTail thay vì readFileSync 20MB, gộp in-flight promise trong cached() & cache apiHealth 15s', async () => {
    const fs = require('fs');
    const path = require('path');

    const h4SrvSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'dashboard', 'server.js'), 'utf8');
    const newSrvSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'server.js'), 'utf8');

    // 1. Cả 2 dashboard server phải có in-flight deduplication trong cached() & cache apiHealth 15s
    assert.ok(h4SrvSrc.includes('const _inFlight = new Map();') && h4SrvSrc.includes('if (_inFlight.has(key)) return _inFlight.get(key);'), 'bot-h4 cached() phải gộp in-flight promise');
    assert.ok(newSrvSrc.includes('const _inFlight = new Map();') && newSrvSrc.includes('if (_inFlight.has(key)) return _inFlight.get(key);'), 'bot-new cached() phải gộp in-flight promise');
    assert.ok(h4SrvSrc.includes("return cached('health', 15_000,"), 'bot-h4 apiHealth() phải cache 15s');
    assert.ok(newSrvSrc.includes("return cached('health', 15_000,"), 'bot-new apiHealth() phải cache 15s');

    // 2. bot-h4 readJsonl phải dùng readTail thay vì fs.readFileSync toàn file 20MB
    const readJsonlBlock = h4SrvSrc.slice(h4SrvSrc.indexOf('function readJsonl('), h4SrvSrc.indexOf('function readTail('));
    assert.ok(readJsonlBlock.includes('readTail(full, budgetBytes)'), 'bot-h4 readJsonl phải đọc phần đuôi bằng readTail');
    assert.ok(!readJsonlBlock.includes('fs.readFileSync('), 'bot-h4 readJsonl không được readFileSync nguyên file 20MB+');

    // 3. Cả 2 dashboard apiLogs thu gọn tailBudget xuống 512KB/1MB thay vì cứng 2MB
    assert.ok(h4SrvSrc.includes('512 * 1024 : 1024 * 1024'), 'bot-h4 getLogsForDate phải dùng tailBudget 512KB/1MB');
    assert.ok(newSrvSrc.includes('512 * 1024 : 1024 * 1024'), 'bot-new apiLogs phải dùng maxTailBytes 512KB/1MB');
  });

  await test('BTC MIN_NOTIONAL & Shadow Promote sizing (bot-h4 + bot-new): tự nâng đòn bẩy an toàn theo liqSafeCap, chặn rủi ro AutoTrade & làm tròn ceil ở mọi giá BTC', async () => {
    const binanceH4 = require('../../src/trader/binance');
    const btcLimits = { stepSize: 0.001, minQty: 0.001, minNotional: 100 };

    // 1. BTC $42,600 (dưới $50k cần 0.003 BTC = $127.80 >= $100): Margin $15, Lev 5x -> tự nâng Lev lên 9x (<= liqSafeCap 21x)
    const r42k = binanceH4.resolveOrderSizing({
      symbol: 'BTC',
      entryPrice: 42600,
      margin: 15,
      leverage: 5,
      availableBalance: 150,
      slPct: 2.5,
      maxExchangeLeverage: 150,
      limitsOverride: btcLimits,
    });
    assert.strictEqual(r42k.ok, true, `BTC $42.6k phải hợp lệ, lỗi=${r42k.error}`);
    assert.strictEqual(r42k.qty, 0.003, `BTC $42.6k cần 0.003 BTC để >= $100, thực tế=${r42k.qty}`);
    assert.strictEqual(r42k.leverage, 9, `Lev phải tự nâng lên 9x, thực tế=${r42k.leverage}`);
    assert.strictEqual(r42k.bumpedLeverage, true);
    assert.strictEqual(r42k.bumpedMargin, false);
    assert.ok(r42k.qty * 42600 >= 100, 'Notional thực tế phải >= $100');

    // 2. BTC $68,000 (cần 0.002 BTC = $136 >= $100): Margin $10, Lev 5x, SL 2.0% -> nâng Lev lên 14x (<= liqSafeCap 25x)
    const r68k = binanceH4.resolveOrderSizing({
      symbol: 'BTC',
      entryPrice: 68000,
      margin: 10,
      leverage: 5,
      availableBalance: 120,
      slPct: 2.0,
      maxExchangeLeverage: 150,
      limitsOverride: btcLimits,
    });
    assert.strictEqual(r68k.ok, true);
    assert.strictEqual(r68k.qty, 0.002);
    assert.strictEqual(r68k.leverage, 14);
    assert.strictEqual(r68k.bumpedLeverage, true);

    // 3. BTC $85,000 với SL rộng 5.0% (liqSafeCap = floor(1/(0.075+0.01)) = 11x):
    //    - Manual Promote (maxRiskLossUSD=null): khóa trần Lev ở 11x (không cháy trước SL!), bù margin lên ~$15.45
    const rManual = binanceH4.resolveOrderSizing({
      symbol: 'BTC',
      entryPrice: 85000,
      margin: 10,
      leverage: 3,
      availableBalance: 80,
      slPct: 5.0,
      maxExchangeLeverage: 150,
      limitsOverride: btcLimits,
    });
    assert.strictEqual(rManual.ok, true);
    assert.strictEqual(rManual.qty, 0.002);
    assert.strictEqual(rManual.leverage, 11, 'Tuyệt đối không vượt liqSafeCap=11x khi SL 5%');
    assert.strictEqual(rManual.bumpedMargin, true);
    assert.strictEqual(rManual.estSlLossUSD, 8.5);

    //    - AutoTrade tự động có trần rủi ro $7.50 -> chặn an toàn thay vì vào lỗ SL $8.50
    const rAutoCap = binanceH4.resolveOrderSizing({
      symbol: 'BTC',
      entryPrice: 85000,
      margin: 10,
      leverage: 3,
      availableBalance: 80,
      slPct: 5.0,
      maxExchangeLeverage: 150,
      maxRiskLossUSD: 7.5,
      limitsOverride: btcLimits,
    });
    assert.strictEqual(rAutoCap.ok, false);
    assert.strictEqual(rAutoCap.reason, 'BUMP_EXCEEDS_RISK_CAP');

    // 4. Số dư khả dụng chỉ $10 khi BTC $85k SL 5% -> từ chối và báo rõ cần 0.002 BTC / $170 Notional
    const rLowBal = binanceH4.resolveOrderSizing({
      symbol: 'BTC',
      entryPrice: 85000,
      margin: 10,
      leverage: 3,
      availableBalance: 10,
      slPct: 5.0,
      maxExchangeLeverage: 150,
      limitsOverride: btcLimits,
    });
    assert.strictEqual(rLowBal.ok, false);
    assert.strictEqual(rLowBal.reason, 'INSUFFICIENT_BALANCE_FOR_MIN_ORDER');
    assert.ok(rLowBal.error.includes('0.002 BTC') && rLowBal.error.includes('170.00'), `Thông báo lỗi phải rõ ràng: ${rLowBal.error}`);

    // 5. Altcoin bình thường (SOL $140, minNotional $5) không bị thay đổi đòn bẩy/margin
    const rAlt = binanceH4.resolveOrderSizing({
      symbol: 'SOL',
      entryPrice: 140,
      margin: 10,
      leverage: 3,
      availableBalance: 100,
      slPct: 3.0,
      maxExchangeLeverage: 50,
      limitsOverride: { stepSize: 0.01, minQty: 0.01, minNotional: 5 },
    });
    assert.strictEqual(rAlt.ok, true);
    assert.strictEqual(rAlt.leverage, 3);
    assert.strictEqual(rAlt.bumpedLeverage, false);
    assert.strictEqual(rAlt.bumpedMargin, false);

    // 6. calcQuantity cũ vẫn trả lý do rõ ràng (không còn rỗng qty=0 mù mờ)
    const qOld = binanceH4.calcQuantity('BTC', 50, 68000);
    assert.strictEqual(qOld.qty, 0);
    assert.ok(qOld.reason && qOld.reason.includes('BELOW_MIN'), `calcQuantity phải có reason rõ ràng, nhận=${qOld.reason}`);

    // 7. bot-new calcQty: BTC $42,600 với số dư khả dụng $12, Lev 5x, SL 3% -> tự tính minValidQty=0.003 BTC ($127.80) và nâng Lev lên 13x (<= liqSafeCap 18x)
    const rNew = await binanceNew.calcQty(
      'BTC',
      42600,
      5,
      { stepSize: 0.001, minQty: 0.001, minNotional: 100, quantityPrecision: 3 },
      10,
      { availableBalance: 12, walletBalance: 12 },
      3.0
    );
    assert.strictEqual(rNew.qty, 0.003, `bot-new calcQty tại BTC $42.6k phải trả 0.003 BTC, nhận=${rNew.qty}`);
    assert.ok(rNew.qty * 42600 >= 100, 'bot-new BTC notional phải >= $100');
    assert.ok(rNew.effectiveLeverage >= 11 && rNew.effectiveLeverage <= 18, `bot-new Lev phải nằm trong liqSafeCap <= 18x, nhận=${rNew.effectiveLeverage}`);

    // 8. Source check: bot-h4 loadStepSizes bắt buộc kiểm tra minQtys & minNotionals, autoTrade dùng resolveOrderSizing
    const binH4Src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'binance.js'), 'utf8');
    const autoH4Src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    assert.ok(binH4Src.includes('hasMinFilters') && binH4Src.includes('Object.keys(data.minNotionals).length > 100'), 'loadStepSizes phải refresh khi thiếu minQtys/minNotionals');
    assert.ok((autoH4Src.match(/resolveOrderSizing\(/g) || []).length >= 5, 'autoTrade.js phải dùng resolveOrderSizing cho cả Shadow Promote lẫn 4 luồng AutoTrade');
  });

  await test('bot-h4 checkTrailingSL: truyền & dọn đúng activeOrdersMap/activePositionsMap khi vị thế đóng (vá ReferenceError activeOrdersMap is not defined)', async () => {
    const autoTradeH4 = require('../../src/trader/autoTrade');
    assert.strictEqual(typeof autoTradeH4.checkTrailingSL, 'function', 'checkTrailingSL phải được export để kiểm thử');

    const activeSyms = new Set(['TEST_CLOSE_MAP']);
    const activeOrders = new Map([['TEST_CLOSE_MAP', 'LONG']]);
    const activePos = new Map([['TEST_CLOSE_MAP', { direction: 'LONG', positionAmt: 1, entryPrice: 100 }]]);
    const isolatedMeta = {};
    let phase = 1;
    const cancelledSyms = [];

    const mockClient = {
      getOpenPositions: async () => (phase === 1
        ? [{ symbol: 'TEST_CLOSE_MAPUSDT', positionAmt: '1', entryPrice: '100', leverage: '5', unRealizedProfit: '0', markPrice: '100' }]
        : []),
      getOpenOrders: async () => [],
      getAllOpenOrders: async () => [],
      getAllOpenAlgoOrders: async () => [],
      cancelAllOpenOrders: async (s) => { cancelledSyms.push(s); },
      getOpenAlgoOrders: async () => [],
      cancelAlgoOrder: async () => {},
    };

    // Lượt 1: Nạp TEST_CLOSE_MAP vào lastActivePositions
    await autoTradeH4.checkTrailingSL(mockClient, 5, {}, activeSyms, activeOrders, activePos, { skipNotify: true, skipSave: true, metadataMap: isolatedMeta });
    assert.strictEqual(activeSyms.has('TEST_CLOSE_MAP'), true);

    // Lượt 2: Vị thế đã đóng trên sàn -> phải dọn sạch cả 3 map KHÔNG ném ReferenceError
    phase = 2;
    await autoTradeH4.checkTrailingSL(mockClient, 5, {}, activeSyms, activeOrders, activePos, { skipNotify: true, skipSave: true, metadataMap: isolatedMeta });
    assert.strictEqual(activeOrders.has('TEST_CLOSE_MAP'), false, 'activeOrdersMap phải được dọn sạch');
    assert.strictEqual(activePos.has('TEST_CLOSE_MAP'), false, 'activePositionsMap phải được dọn sạch');
    assert.strictEqual(activeSyms.has('TEST_CLOSE_MAP'), false, 'activeSymbols phải được dọn sạch');
    assert.deepStrictEqual(cancelledSyms, ['TEST_CLOSE_MAP'], 'Phải gọi cancelAllOpenOrders cho vị thế vừa đóng');

    // Lượt 3: Nhánh OrphanReconcile (filled metadata mồ côi) -> cũng dọn sạch cả 3 map không throw
    const orphanMeta = {
      ORPHAN_COIN: { side: 'BUY', isFilled: true, entryPrice: 50, qty: 2, leverage: 3, fillTime: Date.now() - 120_000 },
    };
    activeSyms.add('ORPHAN_COIN');
    activeOrders.set('ORPHAN_COIN', 'LONG');
    activePos.set('ORPHAN_COIN', { direction: 'LONG', positionAmt: 2, entryPrice: 50 });
    await autoTradeH4.checkTrailingSL(mockClient, 3, {}, activeSyms, activeOrders, activePos, { skipNotify: true, skipSave: true, metadataMap: orphanMeta });
    assert.strictEqual(Boolean(orphanMeta.ORPHAN_COIN), false, 'Orphan metadata phải bị xóa');
    assert.strictEqual(activeOrders.has('ORPHAN_COIN'), false, 'Orphan activeOrdersMap phải bị xóa');
    assert.strictEqual(activePos.has('ORPHAN_COIN'), false, 'Orphan activePositionsMap phải bị xóa');
    assert.strictEqual(activeSyms.has('ORPHAN_COIN'), false, 'Orphan activeSymbols phải bị xóa');

    // Lượt 4: Khi không truyền activeOrdersMap/activePositionsMap (null) vẫn không được throw
    phase = 1;
    activeSyms.add('TEST_CLOSE_NULL');
    const mockClientNull = {
      ...mockClient,
      getOpenPositions: async () => (phase === 1
        ? [{ symbol: 'TEST_CLOSE_NULLUSDT', positionAmt: '1', entryPrice: '50', leverage: '3', unRealizedProfit: '0', markPrice: '50' }]
        : []),
    };
    await autoTradeH4.checkTrailingSL(mockClientNull, 3, {}, activeSyms, null, null, { skipNotify: true, skipSave: true, metadataMap: {} });
    phase = 2;
    await autoTradeH4.checkTrailingSL(mockClientNull, 3, {}, activeSyms, null, null, { skipNotify: true, skipSave: true, metadataMap: {} });
    assert.strictEqual(activeSyms.has('TEST_CLOSE_NULL'), false, 'activeSymbols vẫn phải được dọn sạch khi 2 map phụ là null');

    // Kiểm tra lời gọi thực tế trong startAutoTrade đã truyền đủ 6 tham số
    const autoSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    assert.ok(
      autoSrc.includes('checkTrailingSL(client, leverage, leverageInfo, activeSymbols, activeOrdersMap, activePositionsMap)'),
      'trailingSlTimer phải truyền activeOrdersMap và activePositionsMap vào checkTrailingSL'
    );
  });

  await test('Giai đoạn 1 (6 Bug P0/P1 Dual-Bot): calcMACD đồng bộ 2 bot, sig369Stub +2đ Re-Eval, bỏ phạt kép PUNCTURE bot-h4, vá checkPendingAutoEntry & miễn trừ PAXG', async () => {
    const h4Scorer = require('../../src/pp369/confluenceScorer');
    const newTA = require('../src/collectors/technicalAnalysis');
    const newCore = require('../src/pp369/core');
    const aiReviewerH4 = require('../../src/pp369/aiReviewer');

    // 1. calcMACD trên CẢ 2 bot: xu hướng tăng mạnh -> signal hữu hạn, trend === 'BULLISH' và khớp chính xác giữa 2 bot
    const risingKlines = [];
    for (let i = 0; i < 60; i++) {
      const c = 100 + i * 1.5 + (i > 45 ? (i - 45) * 2.0 : 0);
      risingKlines.push({ t: i * 14400000, o: c - 0.5, h: c + 1, l: c - 1, c, v: 1000 });
    }
    const taH4Rise = h4Scorer.calcTAFromKlines('TEST', risingKlines, risingKlines, null, null);
    const taNewRise = newTA.calcTAFromKlines('TEST', risingKlines, risingKlines, null, null);
    assert.ok(taH4Rise?.macd && Number.isFinite(taH4Rise.macd.signal), 'bot-h4 calcMACD.signal phải là số hữu hạn (không còn undefined)');
    assert.ok(taNewRise?.macd && Number.isFinite(taNewRise.macd.signal), 'bot-new calcMACD.signal phải là số hữu hạn (không còn undefined)');
    assert.strictEqual(taH4Rise.macd.trend, 'BULLISH', 'bot-h4 MACD xu hướng tăng phải là BULLISH');
    assert.strictEqual(taNewRise.macd.trend, 'BULLISH', 'bot-new MACD xu hướng tăng phải là BULLISH');
    assert.ok(Math.abs(taH4Rise.macd.signal - taNewRise.macd.signal) < 1e-9, 'bot-h4 và bot-new calcMACD phải cho kết quả giống hệt nhau');
    assert.ok(taH4Rise.macd.histogram > 0 && taNewRise.macd.histogram > 0, 'Histogram xu hướng tăng phải dương');

    // 1b. Tạo chuỗi giảm rồi đảo chiều tăng để xác nhận phát hiện GOLDEN_CROSS (trước đây luôn null)
    const crossKlines = [];
    let p = 200;
    for (let i = 0; i < 60; i++) {
      if (i < 42) p -= 1.2;
      else if (i < 55) p += 0.3;
      else p += 4.5;
      crossKlines.push({ t: i * 14400000, o: p - 0.3, h: p + 0.8, l: p - 0.8, c: p, v: 1000 });
    }
    const taH4Cross = h4Scorer.calcTAFromKlines('TEST', crossKlines, crossKlines, null, null);
    const taNewCross = newTA.calcTAFromKlines('TEST', crossKlines, crossKlines, null, null);
    assert.strictEqual(taH4Cross.macd.trend, taNewCross.macd.trend, 'MACD trend giữa 2 bot phải trùng nhau');
    assert.strictEqual(taH4Cross.macd.crossover, taNewCross.macd.crossover, 'MACD crossover giữa 2 bot phải trùng nhau');

    // 2. bot-new sig369Stub trong Shadow Re-Eval 30p & 2H Pending Limit Re-Eval trả +2.0đ (không còn 0đ)
    const s369 = newCore.score369Method({
      symbol: 'ETH',
      signal: 'LONG',
      strength: 'strong',
      touchCount: 0,
      targetLevel: 2000,
      condLevel: 1950,
    }, 'LONG');
    assert.strictEqual(s369.score, 2, 'score369Method với sig369Stub có strength=strong phải cộng +2đ');
    assert.ok(!s369.reasons[0].includes('NaN'), `Reason không được chứa NaN: ${s369.reasons[0]}`);
    const jobSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'job.js'), 'utf8');
    assert.ok((jobSrc.match(/strength:\s*'strong',\s*\r?\n\s*touchCount:\s*0/g) || []).length >= 2, 'job.js phải gán strength=strong & touchCount=0 ở cả ShadowReEval 30p và PendingLimit 2H Re-Eval');
    assert.ok(jobSrc.includes('aiRes?.gateResult?.keyFactors'), 'job.js 2H Re-Eval phải đọc aiRes?.gateResult?.keyFactors');

    // 3. bot-h4 aiReviewer: KHÔNG phạt kép INTERACTION_H1_M15_PUNCTURED x INTERACTION_PUNCTURE_RUNAWAY
    const aiH4Src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pp369', 'aiReviewer.js'), 'utf8');
    assert.ok(
      aiH4Src.includes("riskInteraction === 'INTERACTION_PUNCTURE_RUNAWAY'") &&
      aiH4Src.includes("skipForInteraction.set('puncture_interaction', riskInteraction)"),
      'aiReviewer.js phải skip puncture_interaction khi có INTERACTION_PUNCTURE_RUNAWAY'
    );
    const evPuncture = aiReviewerH4.evaluateSignalWithAI({
      symbol: 'SOL',
      signal: 'LONG',
      targetLevel: 100,
      markPrice: 97.5,
      step: 2.0,
      slPct: 2.5,
      leverage: 5,
      marketCapRank: 6,
      score: 9,
    }, {
      currH1: { open: 100.5, high: 100.8, low: 97.0, close: 97.5, volume: 1000 },
      currM15: { open: 99.8, high: 100.0, low: 97.2, close: 97.5, volume: 300 },
      markPrice: 97.5,
      slPct: 2.5,
      leverage: 5,
    });
    const evReason = String(evPuncture.reason || '');
    const factors = Array.isArray(evPuncture.keyFactors) ? evPuncture.keyFactors : [];
    const punctureHit = factors.filter(r =>
      String(r).includes('INTERACTION_H1_M15_PUNCTURED') || String(r).includes('INTERACTION_PUNCTURE_RUNAWAY')
    );
    const activePunctureCount = punctureHit.filter(r => !String(r).includes('skip:')).length;
    assert.ok(activePunctureCount <= 1, `Không được áp dụng đồng thời cả 2 phạt PUNCTURE (active=${activePunctureCount}, factors=${JSON.stringify(punctureHit)}, reason=${evReason})`);

    // 4. bot-new tradeMonitor: miễn trừ PAXG/XAU/XAG khi WaveHarvest 1 chiều (SHORT) & vá 3 bug checkPendingAutoEntry
    const tmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeMonitor.js'), 'utf8');
    assert.ok(!tmSrc.includes('bestImprovePct'), 'tradeMonitor.js không được còn biến undefined bestImprovePct');
    assert.ok(tmSrc.includes("flashStatus?.activeFlash") && tmSrc.includes("flashStatus.activeFlash === 'FLASH_DUMP'"), 'checkPendingAutoEntry phải dùng đúng schema flashStatus.activeFlash');
    assert.ok(tmSrc.includes("cdRes === true || cdRes?.inCooldown"), 'checkPendingAutoEntry phải xử lý đúng boolean từ isSymbolInCooldown');
    assert.ok(tmSrc.includes("exemptSymbols: new Set(['PAXG', 'XAU', 'XAG'])"), 'onFlashTrigger phải miễn trừ PAXG/XAU/XAG khi hủy pending limits');

    const goldTrades = [
      { id: 't_paxg', symbol: 'PAXG', direction: 'SHORT', status: 'active', entryFilled: true, entryPrice: 3000, targetPrice: 2850, slPrice: 3100, binanceQty: 0.1 },
    ];
    const whGoldRes = await tradeMonitorNew.executeWaveReversalHarvest({
      triggered: true,
      mode: 'harvest',
      threatenedSide: 'SHORT',
      isWhipsawStorm: false,
      waveType: 'BIG_DUMP',
      waveReason: 'test',
      reversalReason: 'test',
      breadthReason: 'test',
    }, {
      tradesList: goldTrades,
      priceMap: { PAXG: 2900 },
      trader: { isEnabled: () => false },
      skipSave: true,
      skipRecord: true,
      silent: true,
    });
    assert.strictEqual(whGoldRes.harvestedPartial.length, 0, 'PAXG phải được miễn trừ khỏi WaveHarvest 1 chiều SHORT');
    assert.strictEqual(whGoldRes.closedFull.length, 0, 'PAXG không được bị đóng trong WaveHarvest 1 chiều');

    // 5. bot-h4 autoTrade.js: Reversal dùng .isLocked (+ miễn trừ vàng) & 2H Re-Eval log không nhân *100 hai lần
    const autoH4Src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    assert.ok(!autoH4Src.includes('btcFlashRevCheck?.isBlocked'), 'bot-h4 Reversal không được dùng thuộc tính sai .isBlocked');
    assert.ok(autoH4Src.includes('!BTC_FLASH_EXEMPT_SYMBOLS.has(sym) && btcFlashRevCheck?.isLocked'), 'bot-h4 Reversal phải kiểm tra btcFlashRevCheck?.isLocked kèm miễn trừ vàng');
    assert.ok(autoH4Src.includes('rawWp <= 1 ? rawWp * 100 : rawWp') && autoH4Src.includes('aiEval.threshold'), 'bot-h4 2H Re-Eval phải format đúng winProbability (0-100) và aiEval.threshold');
  });

  await test('Giai đoạn 2 Dual-Bot: bot-h4 Weekly Pivot/SR 4H+1D/OI div/TP gọn 1.5-1.75R & bot-new Top50 chung/EconCalendar/MakerSnap/WS Near-Miss/maxRiskLossUSD', async () => {
    const autoTradeH4 = require('../../src/trader/autoTrade');
    const h4Scorer = require('../../src/pp369/confluenceScorer');
    const newScorer = require('../src/services/confluenceScorer');
    const rgNew = require('../src/services/riskGatekeeper');

    // 1. bot-h4 Weekly Pivot đọc 0-weight từ data/w1_history_cache.json
    const w1Btc = autoTradeH4.getCachedW1Candles('BTC');
    assert.ok(Array.isArray(w1Btc) && w1Btc.length === 2, 'bot-h4 getCachedW1Candles(BTC) phải đọc được 2 nến W1 cuối từ cache đĩa');

    // 2. bot-h4 S/R 4H trùng 1D (+3đ) & phân kỳ OI 24h (-2đ)
    const mockTaH4 = {
      price: 100,
      rsi: { '4h': 45, '1d': 50 },
      ema: { e7: 99, e25: 95, e99: 90, e200d: 85 },
      ema1h: { e7: 99.5, e25: 98 },
      aboveEMA200: true,
      regime: 'TRENDING_UP',
      support: [99.85],
      supportTouches: [3],
      support4h: [99.9],
      support4hTouches: [2],
      weeklyPivot: { low: 99.7, high: 110 },
      bb: { bandwidth: 5.0, pctB: 50 },
      volume: { ratio: 1.0 },
    };
    const scNoDiv = h4Scorer.scoreSetup('SOL', 'LONG', mockTaH4, {}, {}, null, null, null, null, null);
    assert.ok(scNoDiv.reasons.some(r => r.includes('trùng 1D') && r.includes('(+3)')), `bot-h4 phải cộng +3đ khi S/R 4H trùng 1D: ${JSON.stringify(scNoDiv.reasons)}`);
    assert.ok(scNoDiv.reasons.some(r => r.includes('Weekly Pivot') && r.includes('(+2)')), 'bot-h4 phải cộng +2đ khi sát Weekly Pivot');

    const scWithOiDiv = h4Scorer.scoreSetup('SOL', 'LONG', mockTaH4, {}, { SOL: { oi: { trend: 'FALLING', changePct: -6.5 } } }, null, null, null, null, null);
    assert.ok(scWithOiDiv.reasons.some(r => r.includes('phân kỳ dòng tiền (-2)')), `bot-h4 phải phạt -2đ phân kỳ OI khi LONG trên EMA25: ${JSON.stringify(scWithOiDiv.reasons)}`);

    // 3. bot-h4 getDynamicRiskProfile TP gọn 1.50R / 1.60R / 1.75R
    const rpS = autoTradeH4.getDynamicRiskProfile(5, 65.0, 9, 3.0);
    const rpA = autoTradeH4.getDynamicRiskProfile(20, 50.0, 8, 3.0);
    assert.ok(rpS.tpRatio <= 1.80 && rpS.tpRatio >= 1.70, `Grade S TP phải gọn quanh 1.75R, nhận=${rpS.tpRatio}`);
    assert.ok(rpA.tpRatio <= 1.65 && rpA.tpRatio >= 1.55, `Grade A TP phải gọn quanh 1.60R, nhận=${rpA.tpRatio}`);

    // 4. bot-h4 aiReviewer dedup INTERACTION_HIGH_VOLATILITY_WEAK_SETUP đồng bộ bot-new (skip m15_volatility + candle_momentum)
    const aiH4Src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pp369', 'aiReviewer.js'), 'utf8');
    assert.ok(
      aiH4Src.includes("skipForInteraction.set('m15_volatility', riskInteraction);") &&
      aiH4Src.includes("skipForInteraction.set('candle_momentum', riskInteraction);"),
      'bot-h4 aiReviewer phải đồng bộ dedup INTERACTION_HIGH_VOLATILITY_WEAK_SETUP như bot-new'
    );

    // 5. bot-new Top 50 MarketCap chung từ data/market_cap_top.json (không còn 2 list cứng 7/14 coin)
    assert.strictEqual(newScorer.isTop50Symbol('BTC'), true);
    assert.strictEqual(newScorer.isTop50Symbol('HYPE'), true, 'HYPE (#9) phải là Tier 1 Top 50 trên bot-new');
    assert.strictEqual(newScorer.isTop50Symbol('ZEC'), true, 'ZEC (#10) phải là Tier 1 Top 50 trên bot-new');
    assert.strictEqual(newScorer.isTop50Symbol('UNKNOWN_LOWCAP_XYZ'), false);
    assert.strictEqual(newScorer.getMarketCapRank('BTC'), 1);
    assert.ok(newScorer.getMarketCapRank('HYPE') <= 50, `Rank HYPE phải <= 50, nhận=${newScorer.getMarketCapRank('HYPE')}`);

    // 6. bot-new Economic Calendar Blackout (FOMC 27/01/2027 19:00 UTC chặn, ngày thường 15/01/2027 không ảnh hưởng)
    const ecoRed = rgNew.evaluateSignal(
      { symbol: 'ETH', direction: 'LONG', entryPrice: 2500, score: 9.0, slPct: 2.0, tpPct: 4.0, leverage: 5, marketCapRank: 2 },
      { nowMs: Date.UTC(2027, 0, 27, 19, 0, 0), spreadPct: 0.01, orderbookWall: 'CLEAR' }
    );
    assert.strictEqual(ecoRed.isApproved, false, 'FOMC blackout phải VETO lệnh trên bot-new');
    assert.strictEqual(ecoRed.features?.economic_calendar, 'CALENDAR_RED_DANGER');

    const ecoNormal = rgNew.evaluateSignal(
      { symbol: 'ETH', direction: 'LONG', entryPrice: 2500, score: 9.0, slPct: 2.0, tpPct: 4.0, leverage: 5, marketCapRank: 2 },
      { nowMs: Date.UTC(2027, 0, 15, 10, 0, 0), spreadPct: 0.01, orderbookWall: 'CLEAR' }
    );
    assert.strictEqual(ecoNormal.isApproved, true, 'Ngày thường không được bị Economic Calendar chặn');
    assert.strictEqual(ecoNormal.features?.economic_calendar, undefined);

    // 7. bot-new binanceTrader: đọc leverageBracket từ data/step_sizes.json + giới hạn exchLev + chặn maxRiskLossUSD
    const btcMaxLev = binanceNew.getSharedMaxExchangeLeverage('BTC');
    assert.ok(btcMaxLev >= 100, `BTC maxLeverage đọc từ step_sizes.json phải >= 100, nhận=${btcMaxLev}`);

    const rRiskCap = await binanceNew.calcQty(
      'BTC',
      85000,
      3,
      { stepSize: 0.001, minQty: 0.001, minNotional: 100, quantityPrecision: 3, maxLeverage: 125 },
      10,
      { availableBalance: 80, walletBalance: 80 },
      5.0,
      1.0,
      7.5 // 0.002 BTC = $170 * 5% = $8.50 > $7.50 -> chặn an toàn
    );
    assert.strictEqual(rRiskCap.qty, 0, 'AutoTrade bump vượt maxRiskLossUSD $7.50 phải bị từ chối');
    assert.strictEqual(rRiskCap.reason, 'BUMP_EXCEEDS_RISK_CAP');

    const rExchCap = await binanceNew.calcQty(
      'SMALLCOIN',
      10,
      3,
      { stepSize: 1, minQty: 1, minNotional: 100, quantityPrecision: 0, maxLeverage: 10 },
      5,
      { availableBalance: 50, walletBalance: 50 },
      2.0
    );
    assert.ok(rExchCap.effectiveLeverage <= 10, `Đòn bẩy bump không được vượt maxLeverage sàn (10x), nhận=${rExchCap.effectiveLeverage}`);

    // 8. Source check: Maker Guard Snap, WS Near-Miss Shadow & majorPolicy.minScoreDelta trong signalEngine & job
    const seSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'signalEngine.js'), 'utf8');
    const jobSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'job.js'), 'utf8');
    assert.ok(!seSrc.includes("const FIXED_COINS ="), 'signalEngine.js không được còn list cứng 14 coin FIXED_COINS');
    assert.ok(seSrc.includes('[Maker Guard Snap]'), 'signalEngine.js phải có Maker Guard Snap 0.05%');
    assert.ok(seSrc.includes('majorPolElig.minScoreDelta'), 'processCandidateSetups phải áp dụng majorPolicy.minScoreDelta trước khi cắt Top-2');
    assert.ok(jobSrc.includes('tryRegisterConfluenceNearMissShadow(candidateObj'), 'WS Tick 0ms trong job.js phải hỗ trợ Confluence Near-Miss Shadow');
  });

  await test('Post-Stage2 Fix: BTC H4 boundary freshness (candleCache) + 1-bar V-Reclaim & APPROACH->BREAKOUT recovery (both bots) + DirectionalCB real USD PnL', async () => {
    const cc = require('../src/services/candleCache');
    const guardH4 = require('../../src/trader/btcMajorLevelGuard');
    const guardNew = require('../src/services/btcMajorLevelGuard');
    const H4 = 4 * 3600_000;

    // 1. candleCache.isBtcH4BarBoundaryStale: phát hiện chính xác biên đóng nến H4 (không bị trễ 6h)
    const t1600 = Date.UTC(2026, 11, 16, 16, 0, 0); // 23:00 VN (biên đóng nến 12:00Z = 19:00–23:00 VN)
    const t1200 = t1600 - H4;
    const t0800 = t1200 - H4;
    const nowAt1601 = t1600 + 60_000; // 23:01 VN

    // 1a. Thiếu cây 12:00Z vừa đóng -> STALE
    assert.strictEqual(
      cc.isBtcH4BarBoundaryStale({ candles: [{ openTime: t0800 }], fetchedAt: t1600 + 30_000 }, nowAt1601),
      true,
      'Thiếu cây H4 vừa đóng phải báo stale'
    );
    // 1b. Có cây 12:00Z nhưng fetchedAt = 15:50Z (trước khi nến đóng lúc 16:00Z -> bản chụp chưa chốt OHLC!) -> STALE
    assert.strictEqual(
      cc.isBtcH4BarBoundaryStale({ candles: [{ openTime: t1200 }], fetchedAt: t1600 - 10 * 60_000 }, nowAt1601),
      true,
      'Nến 12:00Z chụp lúc 15:50Z (trước 16:00Z) phải báo stale để nạp bản đóng cửa cuối'
    );
    // 1c. Đọc từ đĩa bot-h4 (chỉ chứa nến đã đóng 12:00Z) với mtimeMs = 16:00:25Z (>= 16:00Z) -> FRESH (0 REST weight)
    assert.strictEqual(
      cc.isBtcH4BarBoundaryStale({ candles: [{ openTime: t1200 }], fetchedAt: t1600 + 25_000 }, nowAt1601),
      false,
      'Cache đĩa bot-h4 có nến 12:00Z chốt lúc 16:00:25Z phải là FRESH'
    );
    // 1d. Nạp delta từ Binance lúc 16:00:05Z (chứa cả nến live 16:00Z) -> FRESH trong suốt khung 16:00–19:59Z
    assert.strictEqual(
      cc.isBtcH4BarBoundaryStale({ candles: [{ openTime: t1200 }, { openTime: t1600 }], fetchedAt: t1600 + 5_000 }, t1600 + 3 * 3600_000),
      false,
      'Cache nạp sau 16:00Z phải tươi suốt 4 giờ tiếp theo'
    );
    // 1e. Vừa qua biên 20:00Z (03:00 VN) -> bản chụp từ 16:00:05Z lập tức STALE
    assert.strictEqual(
      cc.isBtcH4BarBoundaryStale({ candles: [{ openTime: t1200 }, { openTime: t1600 }], fetchedAt: t1600 + 5_000 }, t1600 + H4 + 5_000),
      true,
      'Qua biên H4 kế tiếp (20:00Z) phải lập tức báo stale'
    );
    // 1f. Mock test data (openTime nhỏ) -> không stale
    assert.strictEqual(
      cc.isBtcH4BarBoundaryStale({ candles: [{ openTime: 100 }], fetchedAt: 0 }, nowAt1601),
      false
    );

    // 2. btcMajorLevelGuard (CẢ 2 BOT): 1-bar V-Reclaim (NORMAL -> RECLAIM_EARLY) + Breakout tiếp theo + tự phục hồi APPROACH -> BREAKOUT
    const anchor2026 = { openPrice: 87608.3, closePrice: 87824.6, lowerPrice: 87608.3, upperPrice: 87824.6, step: 3000 };
    const baseT = Date.now() - 20 * H4;
    const warmDrop = Array.from({ length: 12 }, (_, i) => ({
      openTime: baseT + i * H4,
      open: 46500 - i * 180,
      high: 46700 - i * 180,
      low: 46100 - i * 180,
      close: 46300 - i * 180,
      volume: 60000,
    }));
    // Cây V-Reclaim (mô phỏng đêm 16/12 23:00–03:00 VN: râu quét $42,488 chạm Mốc To $42,608-$42,824 rồi đóng xanh $43,775, Vol 2.1x)
    const vReclaimBar = {
      openTime: baseT + 12 * H4,
      open: 42800, high: 43850, low: 42488, close: 43775, volume: 126000,
    };
    // Cây breakout sáng 17/12 03:00–07:00 VN (đóng $44,020 = +2.79% trên $42,824.6, vol nhẹ 0.7x)
    const breakoutBar = {
      openTime: baseT + 13 * H4,
      open: 43775, high: 44150, low: 43550, close: 44020, volume: 42000,
    };

    for (const [label, g, useShort] of [
      ['bot-h4', guardH4, false],
      ['bot-new', guardNew, true],
    ]) {
      const toFmt = (arr) => useShort
        ? arr.map(b => ({ t: b.openTime, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }))
        : arr;

      // 2a. NORMAL -> RECLAIM_EARLY trong 1 cây V-Reclaim -> BREAKOUT_CONFIRMED ở cây kế tiếp
      g.resetMajorLevelState({ skipSave: true });
      g.setBtcYearlyAnchorForTest(anchor2026);
      try {
        const st1 = g.updateFromBtcH4Candles(toFmt([...warmDrop, vReclaimBar]), { nowMs: vReclaimBar.openTime + H4, skipSave: true });
        assert.strictEqual(st1.state.phase, 'RECLAIM_EARLY', `${label}: Cây V-Reclaim chạm Mốc To + đóng xanh Vol 2.1x phải lên thẳng RECLAIM_EARLY, thực tế=${st1.state.phase}`);
        assert.strictEqual(st1.state.biasDirection, 'LONG');

        const st2 = g.updateFromBtcH4Candles(toFmt([...warmDrop, vReclaimBar, breakoutBar]), { nowMs: breakoutBar.openTime + H4, skipSave: true });
        assert.strictEqual(st2.state.phase, 'BREAKOUT_CONFIRMED', `${label}: Cây kế tiếp đóng $44,020 (+2.79%) phải xác nhận BREAKOUT_CONFIRMED, thực tế=${st2.state.phase}`);

        // 2b. Tự phục hồi từ APPROACH kẹt khi nến kế tiếp bứt phá mạnh rời mốc mà không chạm lại vùng mốc (touchedOnThisBar=false):
        // Tạo APPROACH trước bằng 1 cây đỏ chạm mốc rồi sang 1 cây xanh mạnh mở/thấp hẳn trên mốc (low 43350 > 42824.6*1.008) đóng +2.86%
        g.resetMajorLevelState({ skipSave: true, keepAnchor: true });
        const redApproachBar = { openTime: baseT + 12 * H4, open: 44300, high: 44400, low: 42550, close: 42800, volume: 110000 };
        const strongBreakBar = { openTime: baseT + 13 * H4, open: 43400, high: 44250, low: 43350, close: 44050, volume: 130000 };
        const stApp = g.updateFromBtcH4Candles(toFmt([...warmDrop, redApproachBar]), { nowMs: redApproachBar.openTime + H4, skipSave: true });
        assert.strictEqual(stApp.state.phase, 'APPROACH', `${label}: Cây đỏ chạm mốc phải dừng ở APPROACH`);
        const stDirect = g.updateFromBtcH4Candles(toFmt([...warmDrop, redApproachBar, strongBreakBar]), { nowMs: strongBreakBar.openTime + H4, skipSave: true });
        assert.strictEqual(stDirect.state.phase, 'BREAKOUT_CONFIRMED', `${label}: Cây xanh mạnh Vol 2.1x đóng +2.86% vượt approachClose phải thoát kẹt APPROACH lên BREAKOUT_CONFIRMED, thực tế=${stDirect.state.phase}`);
      } finally {
        g.resetMajorLevelState({ skipSave: true });
      }
    }

    // 3. tradeStats.js: tính pnlUsd cho DirectionalCB theo notional thực (binanceQty * entryPrice), không hardcode * 0.5
    const tsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeStats.js'), 'utf8');
    assert.ok(!tsSrc.includes('pnlUsd: (pnlPct ?? 0) * 0.5'), 'tradeStats.js không được còn hardcode pnlUsd = pnlPct * 0.5');
    assert.ok(tsSrc.includes('qtyNum * entryNum'), 'tradeStats.js phải tính notionalUsd từ binanceQty * entryPrice');

    // 4. bot-new kế thừa trực tiếp trạng thái Mốc To BTC từ data/btc_major_level_state.json của bot-h4 (+ fallback khi cũ > 6h)
    const os = require('os');
    const tmpH4State = path.join(os.tmpdir(), `test_btc_major_h4_state_${Date.now()}.json`);
    try {
      const nowSync = Date.now();
      const bar2000 = Math.floor(nowSync / H4) * H4 - H4;

      // 4a. bot-new đang NORMAL -> bot-h4 ghi BREAKOUT_CONFIRMED (LONG) -> bot-new tự động nhận BREAKOUT_CONFIRMED + khóa SHORT altcoin
      guardNew.resetMajorLevelState({ skipSave: true });
      guardNew.setBtcYearlyAnchorForTest(anchor2026);
      guardNew.setSharedH4StateFileForTest(tmpH4State);

      fs.writeFileSync(tmpH4State, JSON.stringify({
        state: {
          phase: 'BREAKOUT_CONFIRMED',
          biasDirection: 'LONG',
          levelTier: -15,
          levelLower: 42608.3,
          levelUpper: 42824.6,
          levelStep: 3000,
          isSuperMajor: false,
          approachAt: nowSync - 8 * 3600_000,
          reclaimAt: nowSync - 4 * 3600_000,
          breakoutAt: nowSync - 30 * 60_000,
          lastClosedBarTime: bar2000,
          reason: 'BTC xác nhận BREAKOUT TĂNG rời Mốc To $42608.3–$42824.6',
        },
        manualBias: null,
        updatedAt: nowSync - 5 * 60_000,
      }), 'utf8');

      const pShortSynced = guardNew.getMajorLevelTradePolicy('SOL', 'SHORT', nowSync);
      assert.strictEqual(pShortSynced.phase, 'BREAKOUT_CONFIRMED', 'bot-new phải kế thừa thẳng BREAKOUT_CONFIRMED từ bot-h4');
      assert.strictEqual(pShortSynced.blockToShadow, true, 'bot-new phải tự khóa Altcoin SHORT sang Shadow theo trạng thái bot-h4');
      const pLongSynced = guardNew.getMajorLevelTradePolicy('SOL', 'LONG', nowSync);
      assert.strictEqual(pLongSynced.scoreBonus, 1.0, 'bot-new phải thưởng +1.0đ LONG theo BREAKOUT_CONFIRMED của bot-h4');

      // 4b. Gọi lại trong vòng < 30s -> bị throttle (không đọc đĩa lại)
      const resThrottled = guardNew.syncFromBotH4State(nowSync + 5_000, { skipSave: true });
      assert.strictEqual(resThrottled.reason, 'throttled', 'Trong cửa sổ 30s phải throttle 0 disk I/O');

      // 4c. bot-h4 gõ /bias short 12 -> sau 35s bot-new tự đồng bộ manualBias
      fs.writeFileSync(tmpH4State, JSON.stringify({
        state: {
          phase: 'NORMAL',
          biasDirection: null,
          lastClosedBarTime: bar2000 + H4,
          reason: 'Ổn định NORMAL',
        },
        manualBias: {
          direction: 'SHORT',
          setAt: nowSync + 31_000,
          expiresAt: nowSync + 12 * 3600_000,
          hours: 12,
          reason: 'Ghi đè thủ công /bias SHORT (12h)',
        },
        updatedAt: nowSync + 31_000,
      }), 'utf8');
      const nextMtime = new Date(nowSync + 35_000);
      fs.utimesSync(tmpH4State, nextMtime, nextMtime);

      const pLongManual = guardNew.getMajorLevelTradePolicy('SOL', 'LONG', nowSync + 35_000);
      assert.strictEqual(pLongManual.phase, 'MANUAL_BIAS', 'bot-new phải đồng bộ /bias thủ công từ bot-h4');
      assert.strictEqual(pLongManual.biasDirection, 'SHORT');
      assert.strictEqual(pLongManual.blockToShadow, true);

      // 4d. Nếu file bot-h4 cũ > 6h (bot-h4 tắt) -> bỏ qua sync (stale), không ghi đè trạng thái tự tính của bot-new
      guardNew.resetMajorLevelState({ skipSave: true });
      guardNew.setBtcYearlyAnchorForTest(anchor2026);
      guardNew.setSharedH4StateFileForTest(tmpH4State);
      fs.writeFileSync(tmpH4State, JSON.stringify({
        state: { phase: 'BREAKOUT_CONFIRMED', biasDirection: 'SHORT', lastClosedBarTime: bar2000 },
        manualBias: null,
        updatedAt: nowSync - 8 * 3600_000, // cũ 8h > 6h!
      }), 'utf8');
      const resStale = guardNew.syncFromBotH4State(nowSync, { force: true, skipSave: true });
      assert.strictEqual(resStale.synced, false);
      assert.strictEqual(resStale.reason, 'stale', 'File bot-h4 cũ > 6h phải bị bỏ qua để bot-new tự tính độc lập');
      assert.strictEqual(guardNew.getMajorLevelStatus(nowSync).state.phase, 'NORMAL');
    } finally {
      guardNew.resetMajorLevelState({ skipSave: true });
      try { if (fs.existsSync(tmpH4State)) fs.unlinkSync(tmpH4State); } catch (_) {}
    }
  });

  await test('BULLA Audit Fix: candleCache stale gap reset + Pinbar closeHeld + H1 OPPOSING_WICK_TRAP + Weekly Pivot valid-side (both bots)', async () => {
    const cc = require('../src/services/candleCache');
    const rgNew = require('../src/services/riskGatekeeper');
    const coreH4 = require('../../src/pp369/core');
    const aiH4 = require('../../src/pp369/aiReviewer');
    const scorerNew = require('../src/services/confluenceScorer');
    const scorerH4 = require('../../src/pp369/confluenceScorer');

    // 1. candleCache.shouldResetToLatestFetch: khoảng thiếu > 40 nến phải reset tải mới nhất (không kẹt 50 nến cũ từ 05/12)
    const nowT = Date.UTC(2026, 11, 22, 1, 0, 0);
    assert.strictEqual(cc.shouldResetToLatestFetch(nowT - 17 * 24 * 3600_000, '1h', nowT), true, 'H1 cách 17 ngày (như BULLA) phải reset tải mới nhất');
    assert.strictEqual(cc.shouldResetToLatestFetch(nowT - 12 * 3600_000, '1h', nowT), false, 'H1 cách 12 giờ vẫn dùng delta 50 nến');
    assert.strictEqual(cc.shouldResetToLatestFetch(nowT - 10 * 24 * 3600_000, '4h', nowT), true, 'H4 cách 10 ngày (>40 cây) phải reset tải mới nhất');
    assert.strictEqual(cc.shouldResetToLatestFetch(nowT - 5 * 24 * 3600_000, '4h', nowT), false, 'H4 cách 5 ngày (30 cây <=40) vẫn dùng delta');
    assert.strictEqual(cc.shouldResetToLatestFetch(500, '1h', nowT), false, 'Mock timestamp nhỏ không reset');

    // 2. classifyCandleGeometry (CẢ 2 BOT): REJECT_PINBAR bắt buộc close giữ đúng phía cản
    for (const [label, fn] of [
      ['bot-new', rgNew.classifyCandleGeometry],
      ['bot-h4', coreH4.classifyCandleGeometry],
    ]) {
      // 2a. LONG: nến rút chân đóng trên cản 100 -> REJECT_PINBAR
      const goodLongPin = { open: 101.0, high: 101.5, low: 98.0, close: 100.3 };
      assert.strictEqual(fn(goodLongPin, 100, true, 3, false, 3.0), 'REJECT_PINBAR', `${label}: LONG Pinbar đóng trên cản phải là REJECT_PINBAR`);

      // 2b. LONG: nến đỏ đâm THỦNG sâu dưới cản 100 (close=98.2) dù có râu dưới 40% -> phải là PUNCTURED, KHÔNG phải REJECT_PINBAR!
      const puncturedWithWickLong = { open: 100.5, high: 100.6, low: 96.4, close: 98.2 };
      const gLongPunct = fn(puncturedWithWickLong, 100, true, 3, false, 3.0);
      assert.ok(gLongPunct === 'PUNCTURED_DEEP' || gLongPunct === 'PUNCTURED_LIGHT', `${label}: LONG đóng thủng sâu dưới cản dù có râu vẫn phải là PUNCTURED, thực tế=${gLongPunct}`);

      // 2c. SHORT: nến xanh đâm THỦNG lên trên cản 100 (close=101.8) dù có râu trên 40% -> phải là PUNCTURED!
      const puncturedWithWickShort = { open: 99.5, high: 103.6, low: 99.4, close: 101.8 };
      const gShortPunct = fn(puncturedWithWickShort, 100, false, 3, false, 3.0);
      assert.ok(gShortPunct === 'PUNCTURED_DEEP' || gShortPunct === 'PUNCTURED_LIGHT', `${label}: SHORT đóng thủng lên trên cản dù có râu vẫn phải là PUNCTURED, thực tế=${gShortPunct}`);
    }

    // 3. H1 OPPOSING_WICK_TRAP (CẢ 2 BOT): tái hiện đúng cây H1 BULLA 21/12 15:00 rút chân râu dưới 46.2% (range 6.92%)
    //    kèm cây M15 16:15 nhỏ yên ắng (ShadowReEval sau 30p không được quên cú rút chân H1!)
    const bullaH1Wick = { open: 0.004801, high: 0.004820, low: 0.004508, close: 0.004652 };
    const bullaQuietM15 = { open: 0.004665, high: 0.004699, low: 0.004635, close: 0.004667 };
    const bullaQuietH1 = { open: 0.00466, high: 0.00470, low: 0.00464, close: 0.00468 }; // range ~1.3% nhỏ

    const rgBulla = rgNew.evaluateSignal(
      { symbol: 'BULLA', signal: 'SHORT', targetLevel: 0.004673, slPct: 6.0, leverage: 2, score: 10, marketCapRank: 400 },
      { candleM15: bullaQuietM15, lastClosedH1: bullaH1Wick, spreadPct: 0.02, orderbookWall: 'CLEAR' }
    );
    assert.strictEqual(rgBulla.features.wick_rejection, 'OPPOSING_WICK_TRAP', 'bot-new phải phát hiện H1 OPPOSING_WICK_TRAP trên cây rút chân BULLA 15:00');

    const rgQuiet = rgNew.evaluateSignal(
      { symbol: 'BULLA', signal: 'SHORT', targetLevel: 0.004673, slPct: 6.0, leverage: 2, score: 10, marketCapRank: 400 },
      { candleM15: bullaQuietM15, lastClosedH1: bullaQuietH1, spreadPct: 0.02, orderbookWall: 'CLEAR' }
    );
    assert.notStrictEqual(rgQuiet.features.wick_rejection, 'OPPOSING_WICK_TRAP', 'Nến H1 biên độ nhỏ 1.3% không được báo nhầm OPPOSING_WICK_TRAP');

    const aiH4Bulla = aiH4.evaluateSignalWithAI(
      { symbol: 'BULLA', signal: 'SHORT', targetLevel: 0.004673, slPct: 6.0, leverage: 2, score: 10, marketCapRank: 400 },
      { lastM15: bullaQuietM15, lastClosedH1: bullaH1Wick }
    );
    assert.ok(aiH4Bulla.keyFactors.some(f => f.includes('OPPOSING_WICK_TRAP')), `bot-h4 phải phát hiện H1 OPPOSING_WICK_TRAP trên cây rút chân BULLA 15:00: ${JSON.stringify(aiH4Bulla.keyFactors)}`);

    // 4. Weekly Pivot valid-side (CẢ 2 BOT): BULLA giá 0.004677 đã thủng dưới Weekly Pivot Low 0.004712 (-0.74%) -> KHÔNG cộng điểm LONG!
    for (const [label, scorer] of [
      ['bot-new', scorerNew],
      ['bot-h4', scorerH4],
    ]) {
      const taBrokenLow = {
        price: 0.004677,
        weeklyPivot: { low: 0.004712, high: 0.006464 },
        rsi: { '4h': 50, '1d': 50 },
        bb: { bandwidth: 5, pctB: 50 },
        volume: { ratio: 1.0 },
        regime: 'SIDEWAYS',
      };
      const scBrokenLong = scorer.scoreSetup('BULLA', 'LONG', taBrokenLow, {}, {}, {}, null, null, null, null);
      assert.ok(!scBrokenLong.reasons.some(r => r.includes('Weekly Pivot')), `${label}: Giá thủng dưới Weekly Pivot Low -0.74% không được thưởng điểm LONG: ${JSON.stringify(scBrokenLong.reasons)}`);

      const taHeldLow = { ...taBrokenLow, price: 0.004730 }; // +0.38% TRÊN Weekly Pivot Low
      const scHeldLong = scorer.scoreSetup('BULLA', 'LONG', taHeldLow, {}, {}, {}, null, null, null, null);
      assert.ok(scHeldLong.reasons.some(r => r.includes('Weekly Pivot') && r.includes('(+2)')), `${label}: Giá giữ trên Weekly Pivot Low +0.38% phải thưởng +2đ LONG`);

      const taBrokenHigh = { ...taBrokenLow, price: 0.006515 }; // +0.79% TRÊN Weekly Pivot High (đã breakout)
      const scBrokenShort = scorer.scoreSetup('BULLA', 'SHORT', taBrokenHigh, {}, {}, {}, null, null, null, null);
      assert.ok(!scBrokenShort.reasons.some(r => r.includes('Weekly Pivot')), `${label}: Giá phá vượt trên Weekly Pivot High không được thưởng điểm SHORT`);
    }
  });

  await test('Dec 17-22 Log Audit Fixes: bot-h4 ONDO close-dedup & ROI guard (-2271% fix) + bot-new BE slippage (-0.17% MMT) exempt from DirectionalCB', async () => {
    const autoTradeH4 = require('../../src/trader/autoTrade');
    const dirCBNew = require('../src/services/directionalCircuitBreaker');
    const cdNew = require('../src/services/cooldownManager');

    // 1. bot-h4 computeRealCloseRoiAndMargin: tái hiện đúng case ONDO (entry=0.1786, close=0.1728, lev=5, amt=0, meta={})
    const ondoWithTotalQty = autoTradeH4.computeRealCloseRoiAndMargin({
      realizedProfit: -0.8114,
      prevPos: { entryPrice: 0.1786, leverage: 5, amt: 0, isLong: true },
      meta: {},
      totalQty: 139.9,
      closePrice: 0.1728,
    });
    assert.ok(ondoWithTotalQty.roi > -20 && ondoWithTotalQty.roi < -14, `ONDO ROI với totalQty phải ~ -16.2%, không phải -2271%, thực tế=${ondoWithTotalQty.roi.toFixed(2)}%`);

    const ondoNoQty = autoTradeH4.computeRealCloseRoiAndMargin({
      realizedProfit: -0.8114,
      prevPos: { entryPrice: 0.1786, leverage: 5, amt: 0, isLong: true },
      meta: {},
      totalQty: 0,
      closePrice: 0.1728,
    });
    assert.ok(ondoNoQty.roi > -20 && ondoNoQty.roi < -14, `ONDO ROI khi thiếu cả amt lẫn totalQty phải fallback price-diff ~ -16.24%, thực tế=${ondoNoQty.roi.toFixed(2)}%`);

    // 2. bot-h4 close deduplication (chặn ghi đúp ONDO trong 5 phút giữa WS Fill và OrphanReconcile)
    autoTradeH4.recentlyRecordedCloseMap.clear();
    const t0 = Date.now();
    autoTradeH4.markRecentRealClose('ONDO', '13242755131', t0);
    assert.strictEqual(autoTradeH4.isDuplicateRecentClose('ONDO', '', t0 + 66_000), true, 'OrphanReconcile sau 66s (không có orderId) phải bị nhận diện là trùng');
    assert.strictEqual(autoTradeH4.isDuplicateRecentClose('ONDO', '13242755131', t0 + 66_000), true, 'Cùng orderId sau 66s phải bị nhận diện là trùng');
    assert.strictEqual(autoTradeH4.isDuplicateRecentClose('ONDO', '99999999999', t0 + 66_000), false, 'Lệnh mới mở lại với orderId khác không được bị chặn nhầm');
    assert.strictEqual(autoTradeH4.isDuplicateRecentClose('ONDO', '', t0 + 6 * 60_000), false, 'Sau 5 phút hết cửa sổ dedup');
    autoTradeH4.recentlyRecordedCloseMap.clear();

    // 3. bot-h4 checkTrailingSL phải chặn hồi sinh metadata cho mã nằm trong justClosedByBot
    const h4Src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    assert.ok(h4Src.includes('if (justClosedByBot.has(sym)) continue;'), 'checkTrailingSL phải bỏ qua sym trong justClosedByBot để không hồi sinh zombie metadata');

    // 4. bot-new: BE trượt nhẹ -0.17% (như MMT -$0.04) được nhận là isProtectedExit & KHÔNG đếm vào DirectionalCB / Cooldown
    const tmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeMonitor.js'), 'utf8');
    assert.ok(!tmSrc.includes('rawPct >= -0.05'), 'tradeMonitor.js phải nới ngưỡng trượt giá BE từ -0.05% lên -0.35%');
    assert.ok(tmSrc.includes('rawPct >= -0.35'), 'tradeMonitor.js phải có ngưỡng trượt giá BE -0.35%');

    // Kiểm tra thực thi trực tiếp recordDirectionalTradeExit với BE_EXIT -0.17% / -$0.04
    dirCBNew.clearDirectionLock('LONG');
    const beforeLosses = dirCBNew.getDirectionalStatus().recentLongLosses.length;
    dirCBNew.recordDirectionalTradeExit({
      symbol: 'MMT_BE_TEST',
      side: 'LONG',
      isWin: true,
      exitType: 'BE_EXIT',
      pnlPercent: -0.17,
      pnlUsd: -0.04,
    });
    const afterLosses = dirCBNew.getDirectionalStatus().recentLongLosses.length;
    assert.strictEqual(afterLosses, beforeLosses, 'Lệnh BE_EXIT trượt nhẹ -0.17% (-$0.04) tuyệt đối không được tăng bộ đếm SL của DirectionalCB');

    const tsSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'tradeStats.js'), 'utf8');
    assert.ok(tsSrc2.includes('isProtectedBeSlippage') && tsSrc2.includes('BE_EXIT'), 'tradeStats.js phải miễn DirectionalCB & SL Cooldown cho lệnh BE trượt giá nhẹ');
    assert.strictEqual(cdNew.isSymbolInCooldown('MMT_BE_TEST'), false);
  });

  await test('Dual-Bot Protection Upgrade: ATR14-Adaptive BTC Flash Guard + USD Vol $500M (2 bot) + M15 Flash / AI Pre-Fill Cancel 2-Strike / M15 Panic Escape (bot-new)', async () => {
    const autoTradeH4 = require('../../src/trader/autoTrade');
    const flashNew = require('../src/services/btcFlashGuard');
    const tradeMonitorNew = require('../src/services/tradeMonitor');

    // 1. Ngưỡng thích ứng ATR14 M15 đồng bộ 100% giữa bot-h4 và bot-new
    const legH4 = autoTradeH4.getAdaptiveBtcFlashThresholds(null);
    const legNew = flashNew.getAdaptiveBtcFlashThresholds(null);
    assert.strictEqual(legH4.adaptive, false);
    assert.strictEqual(legH4.ws60s, 1.00);
    assert.strictEqual(legH4.ws180s, 1.50);
    assert.strictEqual(legH4.m15Body, 1.40);
    assert.strictEqual(legH4.severe, 2.00);
    assert.strictEqual(legH4.m15VolUsdAbs, 500_000_000);
    assert.strictEqual(legNew.ws60s, legH4.ws60s);
    assert.strictEqual(legNew.ws180s, legH4.ws180s);
    assert.strictEqual(legNew.m15Body, legH4.m15Body);
    assert.strictEqual(legNew.severe, legH4.severe);
    assert.strictEqual(legNew.m15VolUsdAbs, legH4.m15VolUsdAbs);

    // Chế độ $80k êm (ATR15 = 0.25%) -> chạm sàn an toàn; $45k-$47k bão (ATR15 = 0.55%) -> nới ngưỡng chống nhiễu
    const calm80k = flashNew.getAdaptiveBtcFlashThresholds(0.25);
    const calm80kH4 = autoTradeH4.getAdaptiveBtcFlashThresholds(0.25);
    assert.strictEqual(calm80k.ws60s, 1.25);
    assert.strictEqual(calm80k.ws180s, 1.85);
    assert.strictEqual(calm80k.m15Body, 1.80);
    assert.strictEqual(calm80k.severe, 2.50);
    assert.strictEqual(calm80kH4.ws60s, calm80k.ws60s);
    assert.strictEqual(calm80kH4.m15Body, calm80k.m15Body);

    const storm47k = flashNew.getAdaptiveBtcFlashThresholds(0.55);
    const storm47kH4 = autoTradeH4.getAdaptiveBtcFlashThresholds(0.55);
    assert.strictEqual(storm47k.ws60s, 1.76);
    assert.strictEqual(storm47k.ws180s, 2.53);
    assert.strictEqual(storm47k.m15Body, 2.48);
    assert.strictEqual(storm47k.severe, 3.30);
    assert.strictEqual(storm47kH4.ws60s, storm47k.ws60s);
    assert.strictEqual(storm47kH4.m15Body, storm47k.m15Body);
    assert.strictEqual(storm47kH4.severe, storm47k.severe);

    // 1b. Ngưỡng Big-BTC-Wave 2H & Reversal Bounce thích ứng đồng bộ giữa bot-h4 và bot-new
    const waveNew = require('../src/services/btcWaveHarvest');
    const waveH4 = require('../../src/trader/btcWaveHarvest');
    const w45kNew = waveNew.getAdaptiveWaveThresholds(0.45);
    const w45kH4 = waveH4.getAdaptiveWaveThresholds(0.45);
    assert.strictEqual(w45kNew.bigWave2hPct, 2.61);
    assert.strictEqual(w45kNew.reversalBouncePct, 1.00);
    assert.strictEqual(w45kH4.bigWave2hPct, w45kNew.bigWave2hPct);
    assert.strictEqual(w45kH4.reversalBouncePct, w45kNew.reversalBouncePct);

    // 2. bot-new M15 Macro Flash + ATR14 thích ứng (Case thật 22/12 -1.41%/-1.78% KHÔNG báo giả, Case 23/12 +2.56% BẮT CHUẨN)
    flashNew.resetFlashGuard();
    waveNew.resetWaveState();
    try {
      const tNow = Date.now();
      const M15 = 15 * 60_000;
      // Case 22/12: 22 nến M15 vùng $45k-$46k có ATR15 ~ 0.42% -> ws180s=1.93%, m15Body=1.89%, bigWave2hPct=2.50%
      const base45k = Array.from({ length: 22 }, (_, i) => ({
        openTime: tNow - (23 - i) * M15,
        open: 45500,
        high: 45595,
        low: 45405,
        close: 45510,
        volume: 2500,
      }));
      // Nến M15 giảm -1.41% ($329M) & nhịp 2h -1.78% -> TUYỆT ĐỐI KHÔNG kích hoạt M15 Flash hay BigWave 2H!
      const dec22DipBar = { openTime: tNow - 60_000, open: 45627, high: 45627, low: 44815, close: 44984, volume: 7300 };
      const resDec22 = flashNew.updateBtcM15Candles([...base45k, dec22DipBar], tNow);
      assert.strictEqual(resDec22.triggered, false, 'Case 22/12 giảm -1.41%/-1.78% tại ATR15~0.42% không được kích hoạt M15 Flash');
      waveNew.updateBigWaveFromBtcKlines([...base45k, dec22DipBar], tNow);
      assert.strictEqual(waveNew.isBigBtcWaveActive('BIG_DUMP', tNow), false, 'Case 22/12 nhịp rũ -1.78% trong 2h không được kích hoạt BIG_DUMP gây kéo BE sớm');

      // Case 23/12 03:15: Nến M15 bão tăng thật +2.56% ($712M >= $500M, Vol 7x) -> PHẢI kích hoạt FLASH_PUMP (Nến M15)
      const dec23PumpBar = { openTime: tNow - 30_000, open: 45424, high: 46676, low: 45408, close: 46587, volume: 15500 };
      const resDec23 = flashNew.updateBtcM15Candles([...base45k, dec23PumpBar], tNow + 1000);
      assert.strictEqual(resDec23.triggered, true, 'Case 23/12 03:15 nến M15 tăng +2.56% ($712M) phải kích hoạt FLASH_PUMP');
      assert.strictEqual(resDec23.direction, 'FLASH_PUMP');
      assert.strictEqual(flashNew.checkBtcFlashStatus().activeFlash, 'FLASH_PUMP');

      // Cùng openTime gọi lại KHÔNG được kích hoạt đúp
      const resDup = flashNew.updateBtcM15Candles([...base45k, dec23PumpBar], tNow + 5000);
      assert.strictEqual(resDup.triggered, false, 'Không được trigger đúp trên cùng 1 openTime nến M15');
    } finally {
      flashNew.resetFlashGuard();
      waveNew.resetWaveState();
      assert.strictEqual(flashNew.getBtcAtr15Pct(), null, 'resetFlashGuard phải đưa atr15Pct về null');
    }

    // 3. bot-new AI Pre-Fill Cancel (2-Strike Confirmation + Spread Instant + Manual Shadow Exempt)
    const pendingLong = {
      id: 'pf_long_1',
      symbol: 'MELANIA',
      direction: 'LONG',
      status: 'active',
      entryFilled: false,
      binanceEntryOrderId: 'ord_123',
      entryPrice: 0.0405,
      targetLevel: 0.0405,
      slPct: 4.0,
      leverage: 2,
    };
    const tPf = Date.now();
    // Giá ở xa > 0.35% -> bỏ qua
    assert.strictEqual(
      tradeMonitorNew.evaluatePreFillCancel(pendingLong, 0.0410, { takerBuyRatio: 0.05, spread: 'SPREAD_TIGHT_SAFE', wall: 'WALL_CLEAR_PATH' }, tPf).action,
      'skip'
    );
    // Giá áp sát <= 0.35% + Taker Buy 6.5% -> Nhịp 1 cảnh báo, CHƯA hủy ngay
    const s1 = tradeMonitorNew.evaluatePreFillCancel(pendingLong, 0.0406, { takerBuyRatio: 0.065, spread: 'SPREAD_TIGHT_SAFE', wall: 'WALL_CLEAR_PATH' }, tPf);
    assert.strictEqual(s1.action, 'strike1', 'Nhịp 1 Taker xả chỉ được cảnh báo, chưa hủy ngay');
    // Nếu vi cấu trúc phục hồi -> reset strike về 0
    const safeRes = tradeMonitorNew.evaluatePreFillCancel(pendingLong, 0.0406, { takerBuyRatio: 0.52, spread: 'SPREAD_TIGHT_SAFE', wall: 'WALL_CLEAR_PATH' }, tPf + 4000);
    assert.strictEqual(safeRes.action, 'safe');
    assert.strictEqual(pendingLong._microDangerStrikes, 0, 'Vi cấu trúc phục hồi phải reset strike về 0');
    // 2 nhịp liên tiếp Taker <= 12% -> Nhịp 2 xác nhận HỦY
    assert.strictEqual(tradeMonitorNew.evaluatePreFillCancel(pendingLong, 0.0406, { takerBuyRatio: 0.08, spread: 'SPREAD_TIGHT_SAFE', wall: 'WALL_CLEAR_PATH' }, tPf + 8000).action, 'strike1');
    const s2 = tradeMonitorNew.evaluatePreFillCancel(pendingLong, 0.04055, { takerBuyRatio: 0.065, spread: 'SPREAD_TIGHT_SAFE', wall: 'WALL_CLEAR_PATH' }, tPf + 12000);
    assert.strictEqual(s2.action, 'cancel', 'Nhịp 2 liên tiếp phải xác nhận HỦY LIMIT');
    // SPREAD_WIDE_DANGER -> hủy khẩn cấp ngay nhịp 1
    const pendingShort = { ...pendingLong, id: 'pf_short_1', direction: 'SHORT', _microDangerStrikes: 0 };
    const spreadUrg = tradeMonitorNew.evaluatePreFillCancel(pendingShort, 0.04045, { takerBuyRatio: 0.50, spread: 'SPREAD_WIDE_DANGER', spreadPct: 0.32, wall: 'WALL_CLEAR_PATH' }, tPf);
    assert.strictEqual(spreadUrg.action, 'cancel');
    assert.strictEqual(spreadUrg.urgent, true, 'SPREAD_WIDE_DANGER phải hủy ngay không chờ nhịp 2');
    // Miễn trừ lệnh đẩy tay manual_shadow_promote
    const manualPromoted = { ...pendingLong, source: 'manual_shadow_promote', _microDangerStrikes: 0 };
    assert.strictEqual(
      tradeMonitorNew.evaluatePreFillCancel(manualPromoted, 0.04055, { takerBuyRatio: 0.02, spread: 'SPREAD_WIDE_DANGER', spreadPct: 0.5 }, tPf).reason,
      'MANUAL_SHADOW_PROMOTE'
    );

    // 4. bot-new M15 Panic Escape (Vol >= 2.5x + lún >= 60% SL + đóng ngược chiều -> Dời TP về Entry +0.14%)
    const M15 = 15 * 60_000;
    const tEntry = Date.now() - 40 * 60_000;
    const base20M15 = Array.from({ length: 20 }, (_, i) => ({
      openTime: tEntry - (19 - i) * M15,
      open: 0.179, high: 0.180, low: 0.178, close: 0.179, volume: 1000,
    }));
    const liveBar = { openTime: Date.now() - 2 * 60_000, open: 0.1751, high: 0.1755, low: 0.1748, close: 0.1752, volume: 300 };

    const filledLong = {
      id: 'pe_ondo_1',
      symbol: 'ONDO',
      direction: 'LONG',
      status: 'active',
      entryFilled: true,
      filledAt: new Date(tEntry),
      entryPrice: 0.1786,
      slPrice: 0.1726,     // slDistance = 0.0060 -> 60% = 0.0036 -> lún <= 0.1750
      targetPrice: 0.1890,
      slMovedToBreakeven: false,
      isPanicEscape: false,
    };
    // Case A: Vol 3.0x + lún tới 0.1745 (68% SL) + đóng ĐỎ 0.1751 < Entry -> PHẢI kích hoạt M15 Panic Escape!
    const panicRedBar = { openTime: tEntry + M15, open: 0.1785, high: 0.1788, low: 0.1745, close: 0.1751, volume: 3000 };
    const peRes = tradeMonitorNew.evaluateM15PanicEscape(filledLong, [...base20M15, panicRedBar, liveBar], Date.now());
    assert.strictEqual(peRes.trigger, true, 'Nến M15 Vol 3.0x + lún 68% SL + đóng ĐỎ dưới Entry phải kích hoạt M15 Panic Escape');
    assert.ok(peRes.escapeTpPrice > 0.1786 && peRes.escapeTpPrice < 0.1790, `escapeTpPrice phải ~ Entry + 0.14% (${peRes.escapeTpPrice})`);

    // Case B: Vol 3.0x + lún tới 0.1745 NHƯNG rút chân đóng XANH trên Entry (0.1792) -> Absorption, GIỮ TP!
    const absorbGreenBar = { openTime: tEntry + M15, open: 0.1785, high: 0.1795, low: 0.1745, close: 0.1792, volume: 3200 };
    const absRes = tradeMonitorNew.evaluateM15PanicEscape(filledLong, [...base20M15, absorbGreenBar, liveBar], Date.now());
    assert.strictEqual(absRes.trigger, false, 'Nến rút chân đóng XANH không được kích hoạt Panic Escape');
    assert.strictEqual(absRes.absorption, true, 'Phải nhận diện là M15 Vol Surge Absorption');

    // Case C: Đã dời SL lên Breakeven -> bỏ qua (không hạ TP về hòa vốn khi lệnh đã lãi!)
    const beLong = { ...filledLong, slMovedToBreakeven: true };
    assert.strictEqual(
      tradeMonitorNew.evaluateM15PanicEscape(beLong, [...base20M15, panicRedBar, liveBar], Date.now()).reason,
      'ALREADY_BREAKEVEN'
    );

    // Case D: Kiểm tra executor checkAndApplyM15PanicEscape gọi replaceTPOrder & bật isPanicEscape
    let replacedTp = null;
    const mockTrader = {
      isEnabled: () => true,
      replaceTPOrder: async (tr, px) => { replacedTp = px; tr.targetPrice = px; return 'tp_escape_1'; },
    };
    const execPeTrade = { ...filledLong, binanceQty: 100 };
    const execPe = await tradeMonitorNew.checkAndApplyM15PanicEscape(execPeTrade, 0.1751, {
      m15Candles: [...base20M15, panicRedBar, liveBar],
      trader: mockTrader,
      skipSave: true,
      silent: true,
      force: true,
    });
    assert.strictEqual(execPe.triggered, true);
    assert.strictEqual(execPeTrade.isPanicEscape, true);
    assert.strictEqual(replacedTp, peRes.escapeTpPrice, 'Phải gọi replaceTPOrder với đúng giá Entry + 0.14%');
  });

  await test('AI Reviewer Trainer Option 1 (train_ai_model.py): Clean PnL outlier filter, Exponential Time-Decay, Telemetry preservation & Clean-Setup Invariant', async () => {
    const { spawnSync } = require('child_process');
    const pyScript = [
      'import os, sys, json, tempfile, time',
      'sys.path.insert(0, os.path.abspath("scripts"))',
      'import train_ai_model as m',
      'assert m._resolve_clean_pnl_usd({"pnlUsd": 0, "pnlPercent": 1042.7}, {"margin": 10}, is_shadow=False) is None, "Outlier pnlPercent +1042% must be rejected"',
      'assert abs(m._resolve_clean_pnl_usd({"pnlUsd": 0, "pnlPercent": 20.0}, {"margin": 10}, is_shadow=False) - 2.0) < 1e-6, "Valid pnlPercent fallback must scale by margin"',
      'assert m._resolve_clean_pnl_usd({"pnlUsd": 120.0}, {"margin": 10}, is_shadow=False) is None, "Extreme pnlUsd > $50 must be rejected"',
      'now_ms = time.time() * 1000.0',
      'assert abs(m._time_decay_weight(now_ms, now_ms, 30.0) - 1.0) < 1e-6',
      'assert abs(m._time_decay_weight(now_ms - 30 * 86400_000, now_ms, 30.0) - 0.5) < 1e-3',
      'assert m.SHADOW_TRAIN_WEIGHT_POST <= m.MAX_SHADOW_WEIGHT and m.SHADOW_CALIB_WEIGHT <= 0.25',
      'tmp = tempfile.mkdtemp()',
      'os.makedirs(os.path.join(tmp, "data"), exist_ok=True)',
      'real_p = os.path.join(tmp, "data", "ai_trade_dataset.jsonl")',
      'with open(real_p, "w", encoding="utf-8") as f:',
      '    for i in range(30):',
      '        tid = f"t_{i}"',
      '        is_win = i < 18',
      '        ts = int(now_ms - (i % 10) * 86400_000)',
      '        en = {"type":"ENTRY","tradeId":tid,"symbol":"SOL","signal":"LONG","timestamp":ts,"score":8.5,"scoreReasons":["[PP369] LONG (+2đ)"],"marketCapRank":5,"gridWidthPct":3.5,"margin":10,"leverage":3,"marketMetrics":{"h1RangePct":0.6,"m15RangePct":0.2}}',
      '        ex = {"type":"EXIT","tradeId":tid,"exitType":"TP" if is_win else "SL","isWin":is_win,"pnlUsd":2.2 if is_win else -1.2,"exitTimestamp":ts+3600000}',
      '        f.write(json.dumps(en)+"\\n"+json.dumps(ex)+"\\n")',
      '    # Inject fake outlier + isShadow duplicate + BOUNCE_CANCEL that must be ignored',
      '    f.write(json.dumps({"type":"ENTRY","tradeId":"bad_1","symbol":"A","timestamp":int(now_ms),"score":8,"scoreReasons":["x"],"margin":10})+"\\n")',
      '    f.write(json.dumps({"type":"EXIT","tradeId":"bad_1","exitType":"TP","isWin":True,"pnlUsd":0,"pnlPercent":1042.7,"exitTimestamp":int(now_ms)})+"\\n")',
      '    f.write(json.dumps({"type":"EXIT","tradeId":"sh_1","isShadow":True,"exitType":"TP","isWin":True,"pnlUsd":5.0,"exitTimestamp":int(now_ms)})+"\\n")',
      'res = m.calibrate_optimal_thresholds(tmp, feature_weights={"h1_volatility:H1_VOL_NORMAL":{"multiplier":1.0}}, prior_odds=1.22, prior_win=0.55, now_ms=now_ms)',
      'assert res["autoCalibrated"] is True',
      'assert res["uniform"] <= 53.5, f"Clean-setup invariant violated: {res}"',
      'assert res["calibrationStats"]["skippedOutliers"] == 1',
      'assert res["calibrationStats"]["expectedWinRate"] > 50.0',
      'print("PY_TRAINER_TEST_OK", res["uniform"], res["calibrationStats"]["profitFactor"])',
    ].join('\n');
    const pyBin = process.platform === 'win32' ? 'python' : 'python3';
    const r = spawnSync(pyBin, ['-c', pyScript], { cwd: path.join(__dirname, '..', '..'), encoding: 'utf8', timeout: 15000 });
    assert.strictEqual(r.status, 0, `Python trainer test failed: ${r.stderr || r.stdout}`);
    assert.ok((r.stdout || '').includes('PY_TRAINER_TEST_OK'), `Unexpected output: ${r.stdout}`);
  });

  await test('Multi-Tier Responsive Fractal Trailing SL (60% M15, 75% M15-3Bar/M5 + 0.5% gap, 85% Soft Floor +35% TP) & Candle-Boundary Cache Invalidation', async () => {
    const cc = require('../src/services/candleCache');
    const coreH4 = require('../../src/pp369/core');

    // 1. Candle-boundary cache invalidation: cùng bucket -> cache hit, vượt biên :15 / :05 -> ép fetch lại ngay
    const tBeforeM15 = Date.parse('2026-12-28T01:14:50Z');
    const tSameM15   = Date.parse('2026-12-28T01:14:58Z');
    const tAfterM15  = Date.parse('2026-12-28T01:15:02Z');
    assert.strictEqual(cc.isSameCandleBucket(tBeforeM15, tSameM15, 15 * 60_000), true);
    assert.strictEqual(cc.isSameCandleBucket(tBeforeM15, tAfterM15, 15 * 60_000), false);

    let m15Fetches = 0;
    const mockFetchKlines = async (sym, interval) => {
      m15Fetches++;
      return Array.from({ length: 12 }, (_, i) => ({ openTime: i * 900_000, open: 10, high: 11, low: 9, close: 10.5, volume: 100 }));
    };
    cc._m15RecentCache.delete('TESTBOUND');
    await cc.fetchM15Recent('TESTBOUND', 30, { nowMs: tBeforeM15, fetchFn: mockFetchKlines });
    assert.strictEqual(m15Fetches, 1);
    await cc.fetchM15Recent('TESTBOUND', 30, { nowMs: tSameM15, fetchFn: mockFetchKlines });
    assert.strictEqual(m15Fetches, 1, 'Trong cùng nến M15 phải dùng cache RAM (0 REST call thừa)');
    await cc.fetchM15Recent('TESTBOUND', 30, { nowMs: tAfterM15, fetchFn: mockFetchKlines });
    assert.strictEqual(m15Fetches, 2, 'Ngay khi bước qua biên đóng nến M15 (:15:02) phải vô hiệu hóa cache và fetch nến mới ngay');
    cc._m15RecentCache.delete('TESTBOUND');

    // 2. getRecentFastFractalSwing (3-bar non-repainting) đồng bộ trên cả bot-new & bot-h4
    const fastLongBars = [
      { openTime: 1, open: 102, high: 103, low: 101.5, close: 102 },
      { openTime: 2, open: 101, high: 102, low: 100.5, close: 101.2 }, // 3-bar pivot low = 100.5 (không đủ 5-bar!)
      { openTime: 3, open: 102, high: 104, low: 101.8, close: 103.5 }, // 1 nến đóng xác nhận
      { openTime: 4, open: 103.5, high: 105, low: 99.0, close: 104 },  // nến đang chạy (phải bỏ qua -> 0 repaint)
    ];
    assert.strictEqual(cc.getRecentFractalSwing(fastLongBars, true), null, '5-bar không được khớp mảng 4 nến');
    const swNew = cc.getRecentFastFractalSwing(fastLongBars, true);
    const swH4  = coreH4.getRecentFastFractalSwing(fastLongBars, true);
    assert.ok(swNew && swNew.price === 100.5, `bot-new 3-bar phải tìm đáy 100.5 (bỏ qua nến sống 99.0), got=${JSON.stringify(swNew)}`);
    assert.ok(swH4 && swH4.price === 100.5, `bot-h4 3-bar phải tìm đáy 100.5, got=${JSON.stringify(swH4)}`);

    const mockClient = {
      cancelAlgoOrder: async () => {},
      placeStopOrder: async () => ({ algoId: `sl_${Math.random().toString(36).slice(2, 8)}` }),
    };

    // 3. 62% TP: M15 5-nến bật sớm từ 60% TP (trước đây phải đợi 70% TP)
    const tr62 = {
      id: 't_frac_62', symbol: 'SKYAI', direction: 'LONG', status: 'active', entryFilled: true,
      entryPrice: 100, targetPrice: 110, slPrice: 100.14, currentSlPrice: 100.14,
      slMovedToBreakeven: true, leverage: 2, binanceSlOrderId: 'sl_be_62',
    };
    const r62 = await tradeMonitorNew.checkAndApplyFractalTrailingSL(tr62, 106.2, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: mockClient,
      bigWaveActive: false, h1Candles: [], m15Candles: makeBullishFractalCandles(103.0), retryDelayMs: 1,
    });
    assert.strictEqual(r62.moved, true, `62% TP phải kích hoạt M15 5-nến sớm: ${JSON.stringify(r62)}`);
    assert.strictEqual(r62.tf, 'M15');
    assert.strictEqual(tr62.fractalTf, 'M15_FRACTAL');
    assert.ok(tr62.slPrice > 102.8 && tr62.slPrice < 103.0);

    // 4. 78% TP: M15 5-nến không có đáy trên BE, nhưng M15 3-nến có đáy 105.0 (cách mark 107.8 > 0.5%) -> phải dời SL
    const tr78 = {
      id: 't_frac_78', symbol: 'CATI', direction: 'LONG', status: 'active', entryFilled: true,
      entryPrice: 100, targetPrice: 110, slPrice: 100.14, currentSlPrice: 100.14,
      slMovedToBreakeven: true, leverage: 3, binanceSlOrderId: 'sl_be_78',
    };
    const m15Only3Bar = [
      { openTime: 1, open: 102, high: 103, low: 101.0, close: 102 },
      { openTime: 2, open: 104, high: 106, low: 103.5, close: 105.5 },
      { openTime: 3, open: 106, high: 107, low: 105.8, close: 106.5 },
      { openTime: 4, open: 105.5, high: 106.5, low: 105.0, close: 106.2 }, // 3-bar pivot low = 105.0 (n2 chưa có -> 5-bar không nhận!)
      { openTime: 5, open: 106.2, high: 108.0, low: 106.0, close: 107.6 },
      { openTime: 6, open: 107.6, high: 108.2, low: 107.2, close: 107.8 }, // live bar
    ];
    const r78 = await tradeMonitorNew.checkAndApplyFractalTrailingSL(tr78, 107.8, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: mockClient,
      bigWaveActive: false, m15Candles: m15Only3Bar, m5Candles: [], retryDelayMs: 1,
    });
    assert.strictEqual(r78.moved, true, `78% TP phải bắt được M15 3-nến: ${JSON.stringify(r78)}`);
    assert.strictEqual(r78.tf, 'M15_3BAR');
    assert.strictEqual(tr78.fractalTf, 'M15_3BAR_FRACTAL');
    assert.ok(tr78.slPrice > 104.8 && tr78.slPrice < 105.0);

    // 4b. Chốt khoảng thở 0.5%: nếu M5 5-nến quá sát giá hiện tại (< 0.5%) phải TỪ CHỐI chống quét râu non
    const rTooClose = await tradeMonitorNew.checkAndApplyFractalTrailingSL(tr78, 107.8, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: mockClient,
      bigWaveActive: false, m15Candles: [], m5Candles: makeBullishFractalCandles(107.65), retryDelayMs: 1,
    });
    assert.strictEqual(rTooClose.moved, false, 'M5 quá sát markPrice (< 0.5%) phải bị chặn chống quét râu');
    assert.strictEqual(rTooClose.reason, 'UNSAFE_VS_MARK');

    // 5. 88% TP (sóng dựng đứng, không có bất kỳ Fractal nào trên BE, BTC bình thường) -> Sàn khóa lãi mềm +35% TP (= 103.5)
    const tr88 = {
      id: 't_frac_88', symbol: 'BTW', direction: 'LONG', status: 'active', entryFilled: true,
      entryPrice: 100, targetPrice: 110, slPrice: 100.14, currentSlPrice: 100.14,
      slMovedToBreakeven: true, leverage: 2, binanceSlOrderId: 'sl_be_88',
    };
    const r88 = await tradeMonitorNew.checkAndApplyFractalTrailingSL(tr88, 108.8, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: mockClient,
      bigWaveActive: false, m15Candles: [], m5Candles: [], retryDelayMs: 1,
    });
    assert.strictEqual(r88.moved, true, `88% TP phải kích hoạt Sàn khóa lãi mềm +35% TP: ${JSON.stringify(r88)}`);
    assert.strictEqual(r88.stage, 'SOFT_FLOOR');
    assert.strictEqual(tr88.fractalTf, 'SOFT_LOCK_35PCT');
    assert.ok(Math.abs(tr88.slPrice - 103.5) < 0.01, `Soft floor 35% TP phải là 103.5, got=${tr88.slPrice}`);
  });

  await test('Đồng bộ lọc Coin & Grid 2.0%-30.0% giữa bot-h4 và bot-new (loại Stablecoin, sàn 2.0% đồng nhất)', async () => {
    const coreH4 = require('../../src/pp369/core');
    const dynNew = require('../src/services/dynamicUniverse');

    assert.strictEqual(coreH4.GRID_MIN_PCT, 2.0);
    assert.strictEqual(coreH4.GRID_MIN_PCT_TOP30, 2.0);
    assert.strictEqual(coreH4.GRID_MAX_PCT, 30);
    assert.strictEqual(dynNew.GRID_MIN_PCT, 2.0);
    assert.strictEqual(dynNew.GRID_MAX_PCT, 30.0);
    assert.strictEqual(coreH4.getMinGridPct('BTC'), 2.0);
    assert.strictEqual(coreH4.getMinGridPct('RANDOM_ALT'), 2.0);

    // Altcoin có grid 2.5% -> trước kia bot-h4 loại (<3.2%), nay cả 2 bot đều chấp nhận (>=2.0%)
    assert.strictEqual(coreH4.isGridWidthValid({ step: 0.03, openPrice: 1.2 }, 1.2, 'RANDOM_ALT'), true);
    assert.strictEqual(dynNew.isGridWidthValid(1.2), true);
    // Coin có grid 1.9% (<2.0%) hoặc 31% (>30%) -> cả 2 bot đều loại
    assert.strictEqual(coreH4.isGridWidthValid({ step: 0.03, openPrice: 1.58 }, 1.58, 'BTC'), false);
    assert.strictEqual(coreH4.isGridWidthValid({ step: 0.3, openPrice: 0.96 }, 0.96, 'RANDOM_ALT'), false);

    // Loại Stablecoin & ký tự đặc biệt giống bot-new
    assert.strictEqual(coreH4.isEligibleUniverseSymbol('USDC'), false);
    assert.strictEqual(coreH4.isEligibleUniverseSymbol('FDUSD'), false);
    assert.strictEqual(coreH4.isEligibleUniverseSymbol('BTC_260626'), false);
    assert.strictEqual(coreH4.isEligibleUniverseSymbol('BTC'), true);
    assert.strictEqual(coreH4.isEligibleUniverseSymbol('1000PEPE'), true);
  });

  await test('Smart Cooldown phân tách theo chiều (6H cùng chiều SL / 2H ngược chiều / 2.5H BTC Flash) & Bỏ khóa 6H sau TP/BE trên CẢ 2 bot', async () => {
    const cdNew = require('../src/services/cooldownManager');
    const cdH4  = require('../../src/trader/cooldownManager');
    const t0 = Date.now();
    const HR = 3600 * 1000;

    // 1. Kiểm tra Direction-Aware Cooldown trên cả bot-new & bot-h4
    for (const [label, cd, clearFn] of [
      ['bot-new', cdNew, (s) => cdNew.clearSymbolCooldown(s)],
      ['bot-h4',  cdH4,  (s) => cdH4.clearCooldown(s)],
    ]) {
      const sym = 'TESTCD_DIR';
      clearFn(sym);
      try {
        // SL thường LONG -> khóa LONG 6.0h, SHORT (ngược chiều) 2.0h
        cd.addSymbolToCooldown(sym, null, 'SL_NORMAL', 'LONG', t0);
        assert.strictEqual(cd.isSymbolInCooldown(sym, 'LONG',  t0 + 1.0 * HR), true,  `${label}: +1h cùng chiều phải khóa`);
        assert.strictEqual(cd.isSymbolInCooldown(sym, 'SHORT', t0 + 1.0 * HR), true,  `${label}: +1h ngược chiều vẫn trong 2h`);
        assert.strictEqual(cd.isSymbolInCooldown(sym, 'SHORT', t0 + 2.5 * HR), false, `${label}: +2.5h ngược chiều phải ĐƯỢC MỞ KHÓA (>2h)`);
        assert.strictEqual(cd.isSymbolInCooldown(sym, 'LONG',  t0 + 2.5 * HR), true,  `${label}: +2.5h cùng chiều vẫn phải khóa đến 6h`);
        assert.strictEqual(cd.isSymbolInCooldown(sym, null,    t0 + 2.5 * HR), true,  `${label}: gọi không truyền direction vẫn tương thích ngược`);
        assert.strictEqual(cd.isSymbolInCooldown(sym, 'LONG',  t0 + 6.1 * HR), false, `${label}: +6.1h phải hết khóa hoàn toàn`);

        // BTC Flash SL -> Dynamic 2.5h cùng chiều / 2.0h ngược chiều
        cd.addSymbolToCooldown(sym, null, 'BTC_FLASH_SL', 'SHORT', t0);
        assert.strictEqual(cd.isSymbolInCooldown(sym, 'SHORT', t0 + 2.2 * HR), true,  `${label}: BTC Flash +2.2h cùng chiều còn khóa (<2.5h)`);
        assert.strictEqual(cd.isSymbolInCooldown(sym, 'LONG',  t0 + 2.2 * HR), false, `${label}: BTC Flash +2.2h ngược chiều đã mở (>2h)`);
        assert.strictEqual(cd.isSymbolInCooldown(sym, 'SHORT', t0 + 2.6 * HR), false, `${label}: BTC Flash +2.6h cùng chiều phải mở (>2.5h)`);
      } finally {
        clearFn(sym);
      }
    }

    // 2. Kiểm tra evaluatePostCloseCooldown (bot-new): bỏ khóa 6H sau TP/BE/Manual (ngược chiều = 0p, cùng chiều = 20p)
    const closedTpLong = { symbol: 'SOL', direction: 'LONG', status: 'tp_hit', closedAt: new Date(t0).toISOString() };
    assert.strictEqual(tradeMonitorNew.evaluatePostCloseCooldown(closedTpLong, 'SHORT', t0 + 60_000).skip, false, 'Sau TP LONG, chiều ngược SHORT phải vào được NGAY (0p)');
    assert.strictEqual(tradeMonitorNew.evaluatePostCloseCooldown(closedTpLong, 'LONG',  t0 + 5 * 60_000).skip, true, 'Sau TP LONG, cùng chiều trong 20p tạm chống spam');
    assert.strictEqual(tradeMonitorNew.evaluatePostCloseCooldown(closedTpLong, 'LONG',  t0 + 25 * 60_000).skip, false, 'Sau TP LONG 25p, cùng chiều phải mở bình thường (không khóa 6H)');

    const closedBeLong = { symbol: 'MMT', direction: 'LONG', status: 'sl_hit', slMovedToBreakeven: true, closedAt: new Date(t0).toISOString() };
    assert.strictEqual(tradeMonitorNew.evaluatePostCloseCooldown(closedBeLong, 'SHORT', t0 + 60_000).skip, false, 'Sau BE LONG, chiều ngược SHORT phải vào được NGAY');
    assert.strictEqual(tradeMonitorNew.evaluatePostCloseCooldown(closedBeLong, 'LONG',  t0 + 25 * 60_000).skip, false, 'Sau BE LONG 25p, cùng chiều phải mở bình thường');

    const closedRealSl = { symbol: 'ETH', direction: 'LONG', status: 'sl_hit', slMovedToBreakeven: false, closedAt: new Date(t0).toISOString() };
    const slEval = tradeMonitorNew.evaluatePostCloseCooldown(closedRealSl, 'LONG', t0 + 3 * HR);
    assert.strictEqual(slEval.skip, false, 'SL thật ủy quyền hoàn toàn cho cooldownManager để tôn trọng Dynamic 2.5h / 2h ngược chiều / Clear Cooldown');
    assert.strictEqual(slEval.delegatedToSlCooldown, true);

    const closedRev = { symbol: 'ADA', direction: 'LONG', status: 'reversed', closedAt: new Date(t0).toISOString() };
    assert.strictEqual(tradeMonitorNew.evaluatePostCloseCooldown(closedRev, 'SHORT', t0 + 10 * 60_000).skip, true, 'Trạng thái reversed vẫn phải giữ cơ chế pendingReversalEntry');
  });

  await test('R-Capped Breakeven min(50% TP, 0.75R) & Early M15 Fractal @ 1.0R cho lệnh TP xa khi BTC Sideway (CẢ 2 bot)', async () => {
    const mockClient = {
      cancelAlgoOrder: async () => {},
      placeStopOrder: async () => ({ algoId: `sl_${Math.random().toString(36).slice(2, 8)}` }),
    };

    // 1. Lệnh TP xa 2.8R giống AKE SHORT (Entry 100, SL 106 [6%], TP 83.2 [16.8% -> 2.8R])
    const farShort = {
      id: 't_ake_rcap', symbol: 'AKE', direction: 'SHORT', status: 'active', entryFilled: true,
      entryPrice: 100, targetPrice: 83.2, slPrice: 106, currentSlPrice: 106, slPct: 6.0,
      leverage: 2, binanceSlOrderId: 'sl_ake_init',
    };
    // +0.60R (giá 96.4 = 21.4% TP) -> CHƯA đủ 0.75R
    const r06 = await tradeMonitorNew.checkAndApplyFractalTrailingSL(farShort, 96.4, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: mockClient,
      bigWaveActive: false, h1Candles: [], m15Candles: [], retryDelayMs: 1,
    });
    assert.strictEqual(r06.moved, false);
    assert.strictEqual(r06.reason, 'BELOW_BE_TRIGGER');

    // +0.80R (giá 95.2 = 28.6% TP, trước kia không kịp BE vì < 50% TP!) -> PHẢI KHÓA BE NGAY tại 0.75R
    const r08 = await tradeMonitorNew.checkAndApplyFractalTrailingSL(farShort, 95.2, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: mockClient,
      bigWaveActive: false, h1Candles: [], m15Candles: [], retryDelayMs: 1,
    });
    assert.strictEqual(r08.moved, true, `Lệnh 2.8R lãi +0.80R phải khóa BE sớm theo trần 0.75R: ${JSON.stringify(r08)}`);
    assert.strictEqual(r08.stage, 'BREAKEVEN');
    assert.strictEqual(r08.tf, 'BE_0.75R');
    assert.strictEqual(farShort.slMovedToBreakeven, true);
    assert.ok(farShort.slPrice < 100 && farShort.slPrice >= 99.8, `BE SHORT phải ~99.86, got=${farShort.slPrice}`);

    // +1.05R (giá 93.7 = 37.5% TP, dưới 60% TP cũ!) -> PHẢI BẬT SỚM FRACTAL M15 5-nến khóa lãi dương
    const m15ShortSwing = [
      { openTime: 1, open: 97, high: 97.5, low: 96, close: 96.5 },
      { openTime: 2, open: 96.5, high: 97.2, low: 96, close: 96.8 },
      { openTime: 3, open: 96.8, high: 98.0, low: 96.5, close: 97.0 }, // 5-bar swing high = 98.0 -> candidate SL = 98.0 * 1.0015 = 98.147
      { openTime: 4, open: 97.0, high: 97.3, low: 95.5, close: 95.8 },
      { openTime: 5, open: 95.8, high: 96.2, low: 94.0, close: 94.2 },
      { openTime: 6, open: 94.2, high: 94.5, low: 93.5, close: 93.7 }, // live bar
    ];
    const r105 = await tradeMonitorNew.checkAndApplyFractalTrailingSL(farShort, 93.7, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: mockClient,
      bigWaveActive: false, h1Candles: [], m15Candles: m15ShortSwing, retryDelayMs: 1,
    });
    assert.strictEqual(r105.moved, true, `Lệnh 2.8R lãi +1.05R phải bật sớm M15 Fractal dù mới 37.5% TP: ${JSON.stringify(r105)}`);
    assert.strictEqual(r105.tf, 'M15');
    assert.strictEqual(farShort.fractalTf, 'M15_FRACTAL');
    assert.ok(farShort.slPrice > 98.0 && farShort.slPrice < 98.3, `M15 Fractal SHORT phải ~98.147, got=${farShort.slPrice}`);

    // 2. Lệnh 1.5R chuẩn (Entry 100, SL 94 [6%], TP 109 [9% -> 1.5R]): 40% TP (0.60R) vẫn không kéo non
    const stdLong = {
      id: 't_std_15r', symbol: 'HOME', direction: 'LONG', status: 'active', entryFilled: true,
      entryPrice: 100, targetPrice: 109, slPrice: 94, currentSlPrice: 94, slPct: 6.0,
      leverage: 2, binanceSlOrderId: 'sl_std_init',
    };
    const rStd40 = await tradeMonitorNew.checkAndApplyFractalTrailingSL(stdLong, 103.6, {
      forceEnable: true, forceCheck: true, skipSave: true, silent: true, client: mockClient,
      bigWaveActive: false, h1Candles: [], m15Candles: [], retryDelayMs: 1,
    });
    assert.strictEqual(rStd40.moved, false);
    assert.strictEqual(rStd40.reason, 'BELOW_BE_TRIGGER');

    // 3. Kiểm tra đồng bộ mã nguồn bot-h4 (autoTrade.js + shadowTracker.js)
    const h4AutoSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'trader', 'autoTrade.js'), 'utf8');
    const h4ShSrc   = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pp369', 'shadowTracker.js'), 'utf8');
    assert.ok(h4AutoSrc.includes('BE_TRIGGER_MAX_R') && h4AutoSrc.includes('FRACTAL_M15_TRIGGER_R'), 'bot-h4 autoTrade.js phải đồng bộ trần BE 0.75R và mở sớm M15 ở 1.0R');
    assert.ok(h4ShSrc.includes('BE_TRIGGER_MAX_R') && h4ShSrc.includes('FRACTAL_M15_TRIGGER_R'), 'bot-h4 shadowTracker.js phải đồng bộ trần BE 0.75R và mở sớm M15 ở 1.0R');
  });

  console.log(`\n📊 Audit Regression Summary: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
