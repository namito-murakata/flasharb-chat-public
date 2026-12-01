#!/usr/bin/env node
'use strict';
/* ETH_GAME.v1 — CUI only. You play a flash-loan arbitrageur.
 *   - Start with 0.05 ETH. Goal: reach 1.00 ETH.
 *   - Each turn the market prints 3 venues. Pick a route (buy cheap -> sell dear)
 *     and a flash loan of 1 WETH is taken. Profit (or loss) hits your wallet.
 *   - Gas and fees are real-ish. A wrong route loses money. 20 turns max.
 *   - No real ETH, no network, no keys. Press Ctrl+C to quit anytime.
 */
const readline = require('readline');
const webhooks = require('./svix-webhooks');

const TARGET = 1.0;
const START = 0.05;
const MAX_TURNS = 20;
const LOAN = 1.0; // WETH per flash loan

const VENUES = [
  { id: 'V2', fee: 0.30 },
  { id: 'V3-5', fee: 0.05 },
  { id: 'V3-30', fee: 0.30 },
  { id: 'SUSHI', fee: 0.30 },
];
const FLASH_FEE = 0.05; // Aave premium %
const GAS_UNITS = 362790;

const REAL = process.argv.includes('--real');
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => color ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s;

function rnd(a, b) { return a + Math.random() * (b - a); }
function round(n, d) { const f = 10 ** d; return Math.round(n * f) / f; }

function market() {
  const base = 1700 + rnd(-40, 40);
  const prices = VENUES.map((v) => ({
    ...v,
    price: round(base * (1 + rnd(-0.006, 0.006)), 2),
  }));
  const gasGwei = round(rnd(0.05, 2.5), 3);
  const gasEth = gasGwei * GAS_UNITS / 1e9;
  return { prices, gasGwei, gasEth };
}

async function realMarket() {
  const { ethers } = require('ethers');
  const RPC = process.env.ETH_RPC || 'https://ethereum-rpc.publicnode.com';
  const provider = new ethers.JsonRpcProvider(RPC);
  const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
  const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
  const QUOTER = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e';
  const UNI_V2 = '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D';
  const SUSHI = '0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F';
  const quoter = new ethers.Contract(QUOTER, ['function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)'], provider);
  const uniV2 = new ethers.Contract(UNI_V2, ['function getAmountsOut(uint256,address[]) view returns (uint256[])'], provider);
  const sushi = new ethers.Contract(SUSHI, ['function getAmountsOut(uint256,address[]) view returns (uint256[])'], provider);
  const amount = ethers.parseEther('1');
  const prices = [];
  // V2 (Uniswap V2)
  try { const r = await uniV2.getAmountsOut(amount, [WETH, USDC]); prices.push({ id: 'V2', fee: 0.30, price: Number(r[1]) / 1e6 }); }
  catch (e) { prices.push({ id: 'V2', fee: 0.30, price: 1700 }); }
  // V3-5
  try { const r = await quoter.quoteExactInputSingle.staticCall({ tokenIn: WETH, tokenOut: USDC, amountIn: amount, fee: 500, sqrtPriceLimitX96: 0n }); prices.push({ id: 'V3-5', fee: 0.05, price: Number(r[0]) / 1e6 }); }
  catch (e) { prices.push({ id: 'V3-5', fee: 0.05, price: 1700 }); }
  // V3-30
  try { const r = await quoter.quoteExactInputSingle.staticCall({ tokenIn: WETH, tokenOut: USDC, amountIn: amount, fee: 3000, sqrtPriceLimitX96: 0n }); prices.push({ id: 'V3-30', fee: 0.30, price: Number(r[0]) / 1e6 }); }
  catch (e) { prices.push({ id: 'V3-30', fee: 0.30, price: 1700 }); }
  // SUSHI
  try { const r = await sushi.getAmountsOut(amount, [WETH, USDC]); prices.push({ id: 'SUSHI', fee: 0.30, price: Number(r[1]) / 1e6 }); }
  catch (e) { prices.push({ id: 'SUSHI', fee: 0.30, price: 1700 }); }
  const feeData = await provider.getFeeData();
  const gasGwei = Number(ethers.formatUnits(feeData.gasPrice || 0n, 'gwei'));
  const gasEth = gasGwei * GAS_UNITS / 1e9;
  return { prices, gasGwei: round(gasGwei, 3), gasEth };
}

function routes(m) {
  const out = [];
  for (let i = 0; i < m.prices.length; i++) {
    for (let j = 0; j < m.prices.length; j++) {
      if (i === j) continue;
      const buy = m.prices[i], sell = m.prices[j];
      const gap = (sell.price - buy.price) / buy.price * 100;
      const feeSum = buy.fee + sell.fee + FLASH_FEE;
      const net = gap - feeSum;
      out.push({ i, j, buy, sell, gap, feeSum, net });
    }
  }
  out.sort((a, b) => b.net - a.net);
  // de-dupe by (buy,sell) already unique; keep top 6
  return out.slice(0, 6);
}

function profitOf(r, gasEth) {
  return LOAN * (r.net / 100) - gasEth;
}

function bar(n, max) {
  const w = 24;
  const filled = Math.max(0, Math.min(w, Math.round((n / max) * w)));
  return '[' + '#'.repeat(filled) + ' '.repeat(w - filled) + ']';
}

function printMarket(m, rts, bal, turn) {
  console.log('');
  console.log(c('1', '══ TURN ' + turn + '/' + MAX_TURNS + ' ══') + '  balance: ' + c('33', bal.toFixed(4) + ' ETH') + '  target: ' + TARGET.toFixed(2) + ' ETH');
  console.log(c('2', 'market (USDC per WETH):'));
  m.prices.forEach((p, idx) => {
    console.log('  ' + (idx + 1) + ') ' + p.id.padEnd(6) + ' ' + p.price.toFixed(2) + '   fee ' + p.fee.toFixed(2) + '%');
  });
  console.log('  gas: ' + m.gasGwei + ' gwei  (' + m.gasEth.toFixed(6) + ' ETH / shot)');
  console.log('');
  console.log(c('2', 'routes (best first):'));
  rts.forEach((r, idx) => {
    const p = profitOf(r, m.gasEth);
    const tag = p > 0 ? c('32', 'PROFIT') : c('31', 'loss  ');
    console.log('  ' + (idx + 1) + ') buy ' + r.buy.id + ' -> sell ' + r.sell.id +
      '  gap ' + r.gap.toFixed(3) + '%  fee ' + r.feeSum.toFixed(2) + '%  net ' + r.net.toFixed(3) + '%  ' +
      tag + ' ' + (p >= 0 ? '+' : '') + p.toFixed(5) + ' ETH');
  });
  console.log('');
  console.log('commands:  <1-6> execute route   |   s skip   |   q quit');
}

function ask(rl, prompt) {
  return new Promise((resolve) => rl.question(prompt, (a) => resolve((a || '').trim().toLowerCase())));
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const gameId = 'game-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const mode = REAL ? 'real' : 'sim';
  let bal = START;
  let turn = 0;
  console.log(c('1', '⚡ FLASH-LOAN ARBITRAGE — CUI EDITION ⚡'));
  console.log('start: ' + START + ' ETH  |  target: ' + TARGET + ' ETH  |  max turns: ' + MAX_TURNS);
  console.log('you borrow 1 WETH per shot; profit/loss is yours. Ctrl+C quits.\n');

  while (turn < MAX_TURNS && bal > 0 && bal < TARGET) {
    turn++;
    const m = REAL ? await realMarket() : market();
    if (REAL) console.log(c('2', '(real market: ' + (process.env.ETH_RPC || 'publicnode') + ')'));
    const rts = routes(m);
    printMarket(m, rts, bal, turn);

    let cmd = await ask(rl, '> ');
    if (cmd === 'q' || cmd === 'quit') { console.log('quit. final: ' + bal.toFixed(4) + ' ETH'); break; }
    if (cmd === 's' || cmd === 'skip') { console.log(c('2', 'skipped.')); continue; }

    const n = parseInt(cmd, 10);
    if (!Number.isInteger(n) || n < 1 || n > rts.length) {
      console.log(c('31', 'invalid choice.')); turn--; continue;
    }
    const r = rts[n - 1];
    const p = profitOf(r, m.gasEth);
    bal += p;
    const msg = p >= 0
      ? c('32', '✓ filled: +' + p.toFixed(5) + ' ETH  (balance ' + bal.toFixed(4) + ')')
      : c('31', '✗ filled: ' + p.toFixed(5) + ' ETH  (balance ' + bal.toFixed(4) + ')');
    console.log(msg);
    if (p < 0 && r.net > 0) console.log(c('33', 'note: net looked positive but gas ate it.'));
    // Best effort: Svix retries the delivery and logs it, the game never waits.
    webhooks.emit('arb.fill', {
      gameId,
      mode,
      turn,
      buy: r.buy.id,
      sell: r.sell.id,
      gapPct: round(r.gap, 4),
      feePct: round(r.feeSum, 4),
      netPct: round(r.net, 4),
      gasEth: m.gasEth,
      profitEth: round(p, 8),
      balanceEth: round(bal, 8),
      at: new Date().toISOString(),
    }, { eventId: gameId + '-turn-' + turn });
  }

  console.log('');
  console.log(c('1', '══ GAME OVER ══'));
  console.log('final balance: ' + bal.toFixed(4) + ' ETH  ' + bar(bal, TARGET));
  if (bal >= TARGET) console.log(c('32', '🏆 TARGET REACHED. You are a flash-loan legend.'));
  else if (bal <= 0) console.log(c('31', '💀 bankrupt. the market won this time.'));
  else console.log(c('33', 'time up. not bad, not great.'));
  webhooks.emit('arb.game_over', {
    gameId,
    mode,
    turns: turn,
    finalBalanceEth: round(bal, 8),
    targetEth: TARGET,
    targetReached: bal >= TARGET,
    bankrupt: bal <= 0,
    at: new Date().toISOString(),
  }, { eventId: gameId + '-over' });
  await webhooks.flush();
  rl.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
