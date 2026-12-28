'use strict';

require('dotenv').config({ override: true });

const fs = require('fs');
const path = require('path');
const { startAutoTrade } = require('../src/trader/autoTrade');
const { loadStepSizes, loadLeverageBrackets } = require('../src/trader/binance');
const { initH4Cache, isGridWidthValid, isEligibleUniverseSymbol, GRID_MIN_PCT, GRID_MAX_PCT, getYearStartMs, isH4YearCandleClosed, updatePricesRest, getMarkPrice } = require('../src/pp369');
const { notifyBotStart } = require('../src/pp369/telegram');

async function main() {
  let coins = [];
  const filePath = path.join(__dirname, '../data/step_sizes.json');

  // Đồng bộ bot-new: làm mới danh sách cặp Futures USDT-M Perpetual active (cache 12h) trước khi lọc Universe
  await loadStepSizes().catch(err => console.warn('[AutoTrade] Không thể làm mới step_sizes trước khi lọc coin:', err.message));

  if (fs.existsSync(filePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const stepSizes = data.stepSizes || {};
      
      // Lấy toàn bộ cặp USDT-M Perpetual đang TRADING & loại stablecoins/ký tự đặc biệt (đồng bộ bot-new)
      const allSymbols = Object.keys(stepSizes)
        .filter(sym => sym.endsWith('USDT') && !sym.includes('_'))
        .map(sym => sym.replace('USDT', ''))
        .filter(sym => isEligibleUniverseSymbol(sym));
      const activeSet = new Set(allSymbols);
      
      // Gọi initH4Cache để kiểm tra và nạp nến H4 đầu năm hiện tại (chỉ sau 04:00:15 UTC ngày 01/01)
      const currentYearStart = getYearStartMs();
      await initH4Cache(allSymbols);

      // Lấy giá thị trường hiện tại (1 request duy nhất) để lọc coin theo % grid hiện tại
      try {
        await updatePricesRest();
      } catch (err) {
        console.warn('[AutoTrade] Không thể lấy giá hiện tại, fallback về giá openPrice đầu năm:', err.message);
      }

      // Đọc lại tệp sau khi đã lấy nến H4 xong
      const updatedData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const updatedH4Cache = updatedData.h4Cache || {};

      // Nếu đang nằm trong khung 07:00–11:00:15 VN ngày 01/01 (nến H4 đầu năm chưa đóng), tạm giữ danh sách coin từ stepSizes để quản lý vị thế cũ
      const yearClosed = isH4YearCandleClosed();
      const allValid = yearClosed
        ? Object.entries(updatedH4Cache)
            .filter(([sym, e]) => {
              if (!activeSet.has(sym) || e.yearStart !== currentYearStart || e.failed) return false;
              const currentPrice = getMarkPrice(sym);
              return isGridWidthValid(e, currentPrice, sym);
            })
            .map(([sym]) => sym)
        : allSymbols;

      const filtered = yearClosed
        ? Object.entries(updatedH4Cache)
            .filter(([sym, e]) => {
              if (!activeSet.has(sym) || e.yearStart !== currentYearStart || e.failed) return false;
              const currentPrice = getMarkPrice(sym);
              return !isGridWidthValid(e, currentPrice, sym);
            })
        : [];

      if (filtered.length > 0) {
        console.info(`[AutoTrade] Bỏ qua ${filtered.length} coin có grid ngoài khoảng ${GRID_MIN_PCT}–${GRID_MAX_PCT}% (theo giá hiện tại):`,
          filtered.map(([sym, e]) => {
            const cp = getMarkPrice(sym);
            const price = cp || e.openPrice;
            return `${sym}(${((e.step / price) * 100).toFixed(1)}%)`;
          }).join(', '));
      }
      coins = allValid;
      
    } catch (err) {
      console.warn('[AutoTrade] Lỗi đọc/ghi danh sách coin từ step_sizes.json:', err.message);
    }
  }

  if (!coins.length) {
    coins = (process.env.COINS || 'BTC,ETH,SOL,BNB,XRP,UNI,DOGE,ADA')
      .split(',')
      .map(c => c.trim().toUpperCase())
      .filter(Boolean);
  }

  // Gửi thông báo Telegram khi bot khởi động
  await notifyBotStart(coins.length);

  // Lấy max leverage cho từng coin từ Binance Futures và lưu vào cache
  const apiKey = process.env.BINANCE_API_KEY;
  const secret = process.env.BINANCE_SECRET;
  if (apiKey && secret) {
    await loadLeverageBrackets(coins, apiKey, secret);
  } else {
    console.warn('[AutoTrade] Thiếu BINANCE_API_KEY / BINANCE_SECRET — bỏ qua lấy leverage brackets.');
  }

  // Khởi chạy bot tự động giao dịch
  await startAutoTrade(coins);
}

main().catch(err => {
  console.error('[AutoTrade] Fatal:', err.message);
  process.exit(1);
});
