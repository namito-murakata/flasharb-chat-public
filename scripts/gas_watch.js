#!/usr/bin/env node
// Gas-only automation for the FlashArb routes. Read-only: never signs or sends.
// Usage: node scripts/gas_watch.js [--interval=12] [--cap=2] [--eth-usd=1688] [--ticks=0]
//   --cap     max base fee in gwei that counts as GAS-OK (default 2.0)
//   --ticks   0 = run forever
const RPC = process.env.ETH_RPC || 'https://ethereum-rpc.publicnode.com';
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v === undefined ? true : v];
  })
);
const INTERVAL = Number(args.interval || 12) * 1000;
const CAP = Number(args.cap || 2);
const ETH_USD = Number(args['eth-usd'] || 1688);
const TICKS = Number(args.ticks || 0);

// measured gas used per route
const ROUTES = [
  { name: '1W V3 0.01%->0.05%', gas: 263107 },
  { name: '1W V2/V3', gas: 355683 },
  { name: '1,000W V3', gas: 2044835 },
];

const gwei = (wei) => Number(BigInt(wei)) / 1e9;
const usd = (gas, gweiPrice) => ((gas * gweiPrice) / 1e9) * ETH_USD;

async function call(method, params) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }).then((x) => x.json());
    if (!r.error) return r.result;
    await new Promise((s) => setTimeout(s, 500));
  }
  throw new Error(method + ' failed');
}

async function sample() {
  const [blk, gasPriceHex] = await Promise.all([
    call('eth_getBlockByNumber', ['latest', false]),
    call('eth_gasPrice', []),
  ]);
  const block = Number(BigInt(blk.number));
  const base = gwei(blk.baseFeePerGas);
  const gasPrice = gwei(gasPriceHex);
  const ok = base <= CAP;
  return { block, base, gasPrice, ok, at: new Date().toISOString() };
}

(async () => {
  let n = 0;
  let lastBlock = 0;
  while (true) {
    const s = await sample();
    const fresh = s.block !== lastBlock;
    lastBlock = s.block;
    const costs = ROUTES.map((r) => ({
      route: r.name,
      usd: +usd(r.gas, s.gasPrice).toFixed(3),
      pct_of_1weth: +(((r.gas * s.gasPrice) / 1e9) * ETH_USD / 1688 * 100).toFixed(4),
    }));
    const status = { ...s, cap_gwei: CAP, eth_usd: ETH_USD, gas_ok: s.ok, costs };
    require('fs').writeFileSync('.tmp/gas_status.json', JSON.stringify(status, null, 1) + '\n');
    if (fresh)
      console.log(
        `#${s.block} base ${s.base.toFixed(4)} gwei | gasPrice ${s.gasPrice.toFixed(4)} | ` +
          `1W-V3 ${costs[0].usd}$ | 1W-V2/V3 ${costs[1].usd}$ | 1000W ${costs[2].usd}$ | ` +
          (s.ok ? `GAS-OK (<= ${CAP})` : `gas-high (> ${CAP})`)
      );
    n += 1;
    if (TICKS && n >= TICKS) break;
    await new Promise((r) => setTimeout(r, INTERVAL));
  }
})();
