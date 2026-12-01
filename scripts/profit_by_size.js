#!/usr/bin/env node
'use strict';
/* ZERO_PROFIT_BY_SIZE.v1 — read-only. Never signs, never broadcasts.
 *
 * For each WETH size, quote every executable route (V3/V3 and Sushi/V3) and
 * print net after the Aave 0.05% premium and current gas. This answers the
 * only question that matters here: does ANY borrow size clear 0%?
 *
 *   node scripts/profit_by_size.js
 *   node scripts/profit_by_size.js --sizes 1,10,50,100 --rpc <url>
 */
const { ethers } = require('ethers');

const args = process.argv.slice(2);
const val = (k, d) => {
  const i = args.indexOf(k);
  if (i === -1) return d;
  const v = args[i + 1];
  return v === undefined || v.startsWith('--') ? d : v;
};

const RPC = val('--rpc', process.env.ETH_RPC || 'https://ethereum-rpc.publicnode.com');
const SIZES = String(val('--sizes', '1,5,10,25,50,100,300')).split(',').map(Number).filter((n) => n > 0);
const provider = new ethers.JsonRpcProvider(RPC);

const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const QUOTER = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e';
const SUSHI_ROUTER = '0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F';
const FEE_TIERS = [100, 500, 3000];
const ROUTES = [
  ['v3-100', 'v3-500'], ['v3-500', 'v3-100'],
  ['v3-500', 'v3-3000'], ['v3-3000', 'v3-500'],
];
const PREMIUM = 0.0005; // Aave flashLoanSimple premium: 0.05%

const quoter = new ethers.Contract(
  QUOTER,
  ['function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)'],
  provider,
);
const sushi = new ethers.Contract(
  SUSHI_ROUTER,
  ['function getAmountsOut(uint256 amountIn,address[] path) view returns (uint256[] amounts)'],
  provider,
);

const feeOf = (id) => Number(String(id).replace('v3-', ''));

async function quoteV3(tokenIn, tokenOut, amountIn, fee) {
  const r = await quoter.quoteExactInputSingle.staticCall({
    tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n,
  });
  return r[0];
}
async function quoteSushi(tokenIn, tokenOut, amountIn) {
  const r = await sushi.getAmountsOut(amountIn, [tokenIn, tokenOut]);
  return r[1];
}
async function quoteLeg(venue, tokenIn, tokenOut, amountIn) {
  if (venue === 'sushi-v2') return quoteSushi(tokenIn, tokenOut, amountIn);
  return quoteV3(tokenIn, tokenOut, amountIn, feeOf(venue));
}

(async () => {
  const block = await provider.getBlockNumber();
  const fee = await provider.getFeeData();
  const gasPrice = fee.gasPrice ?? 0n;
  const GAS_UNITS = 362790n; // measured by auto_shoot at 1 WETH
  const gasEth = Number(ethers.formatEther(gasPrice * GAS_UNITS));
  let spot = 0;

  const rows = [];
  for (const size of SIZES) {
    const amountIn = ethers.parseEther(String(size));
    let best = null;
    for (const [buy, sell] of ROUTES) {
      try {
        const usdcOut = await quoteLeg(buy, WETH, USDC, amountIn);
        const wethBack = await quoteLeg(sell, USDC, WETH, usdcOut);
        const owed = ethers.parseEther((size * (1 + PREMIUM)).toFixed(18));
        const netEth = Number(ethers.formatEther(wethBack - owed));
        const netPct = (netEth / size) * 100;
        if (!best || netPct > best.netPct) {
          best = { route: buy + '->' + sell, netPct, netEth, wethBack: Number(ethers.formatEther(wethBack)) };
        }
        if (!spot) spot = Number(ethers.formatUnits(usdcOut, 6)) / size;
      } catch (e) {
        // revert / no liquidity at this size; keep going
      }
    }
    if (best) rows.push({ size, ...best, gasEth });
  }

  console.log('block ' + block + '   gas ' + Number(ethers.formatUnits(gasPrice, 'gwei')).toFixed(4) + ' gwei   gas@362790u = ' + gasEth.toFixed(8) + ' ETH');
  console.log('');
  console.log(' size      route                net%        profit(WETH)      profit(USD)');
  for (const r of rows) {
    const usd = (r.netEth - r.gasEth) * spot;
    console.log(
      String(r.size).padStart(5) + '   ' + r.route.padEnd(20) +
      (r.netPct >= 0 ? '  +' : '  ') + r.netPct.toFixed(4).padStart(8) +
      '   ' + (r.netEth >= 0 ? '+' : '') + r.netEth.toFixed(8).padStart(12) +
      '   ' + (usd >= 0 ? '+' : '-') + '$' + Math.abs(usd).toFixed(2),
    );
  }
  const any = rows.filter((r) => r.netPct > 0);
  console.log('');
  console.log(any.length ? 'POSITIVE: ' + any.map((r) => r.size + 'W').join(', ') : 'no size is positive (Aave premium + leg fees exceed the spot gap)');
})();
