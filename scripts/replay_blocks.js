#!/usr/bin/env node
'use strict';
/* replay_blocks.js — replay the shooter's pricing/gate logic over historical
 * blocks to estimate how often a candidate would have cleared every gate.
 * Read-only: no signing, no broadcasting, no gas spent.
 *
 *   node scripts/replay_blocks.js --from <block> --to <block> [--step N]
 *   (defaults: last 100 blocks, step 1)
 */
const fs = require('fs');
const path = require('path');

// keep auto_shoot.js from running its loop on require, but remember the real CLI args
const ORIG_ARGV = process.argv.slice();
process.argv = ['node', 'replay', '--dry', '--once'];

const M = require('./auto_shoot.js');

function arg(name, dflt) {
  const i = ORIG_ARGV.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = ORIG_ARGV[i + 1];
  if (v === undefined || v.startsWith('--')) return dflt;
  return v;
}

const STEP = Math.max(1, Number(arg('step', 1)));
let FROM = arg('from', null);
let TO = arg('to', null);

async function main() {
  const latest = (await M.marketSnapshot('latest')).block;
  if (TO === null) TO = latest;
  if (FROM === null) FROM = latest - 99;
  FROM = Number(FROM);
  TO = Number(TO);
  if (!Number.isFinite(FROM) || !Number.isFinite(TO) || FROM > TO) {
    console.error('invalid --from/--to'); process.exit(2);
  }
  // cap to avoid runaway runs
  const MAX = 2000;
  const totalBlocks = Math.floor((TO - FROM) / STEP) + 1;
  if (totalBlocks > MAX) {
    console.error(`too many blocks (${totalBlocks}); max ${MAX}. narrow --from/--to or raise step.`);
    process.exit(2);
  }

  const history = M.loadGapHistory();
  // reset history for a clean replay window
  history.blocks = {};

  const rows = [];
  let fires = 0;
  let maxNet = -Infinity;
  let maxGap = 0;
  let priced = 0;
  let errors = 0;

  for (let b = FROM; b <= TO; b += STEP) {
    try {
      const m = await M.marketSnapshot(b);
      const live = M.ranked(await M.priceAll(b));
      const execLive = live.filter((p) => p.executable);

      // ghost gap from V3 spots
      const spots = await M.spotMap(b);
      const spotsOk = Object.values(spots).every((v) => Number.isFinite(v) && v > 0);
      const gaps = spotsOk ? M.gapMatrix(spots) : {};
      if (spotsOk) history.blocks[String(b)] = gaps;

      // mirror auto_shoot.js candidate selection: V3-V3 routes with a matrix key,
      // prioritising pairs whose gap is already at/above the floor (stable within tier)
      const measurable = spotsOk
        ? execLive
            .filter((p) => {
              const k = M.ghostMatrixKey(p);
              return k !== null && gaps[k] !== undefined;
            })
            .sort((a, c) => {
              const ka = M.ghostMatrixKey(a), kc = M.ghostMatrixKey(c);
              const aOpen = gaps[ka] >= M.GAP_PCT ? 0 : 1;
              const cOpen = gaps[kc] >= M.GAP_PCT ? 0 : 1;
              return aOpen - cOpen;
            })
        : [];
      const best = (measurable[0] || execLive[0] || live[0]) || null;

      const ghostKey = best ? M.ghostMatrixKey(best) : null;
      const gapNow = ghostKey && spotsOk && gaps[ghostKey] !== undefined ? gaps[ghostKey] : null;
      const ghost = ghostKey ? M.ghostPersist(history, b, ghostKey, gapNow) : null;

      const gasUnits = await M.gasFor(best);
      const gasEth = Number(gasUnits * m.gasPriceWei) / 1e18;
      const gasPct = best ? (gasEth / best.size_eth) * 100 : 0;
      const netAfterGas = best ? +(best.net_pct - gasPct).toFixed(4) : null;

      const profitOk = Number.isFinite(netAfterGas) && netAfterGas >= M.MIN_NET;
      const executable = Boolean(best && best.executable);
      // ghost (gap/persist) is informational only and is NOT a firing condition
      const gasUnderCap = m.gasGwei <= M.CAP_GWEI;
      const gasAffordable = Boolean(best) && m.balance >= gasUnits * m.maxFee;
      const wouldFire = Boolean(best && executable && profitOk && gasUnderCap && gasAffordable);

      if (wouldFire) fires += 1;
      if (Number.isFinite(best && best.net_pct) && best.net_pct > maxNet) maxNet = best.net_pct;
      if (Number.isFinite(gapNow) && gapNow > maxGap) maxGap = gapNow;
      priced += live.length;

      rows.push({
        block: b,
        best: best ? best.id : null,
        net_pct: best ? best.net_pct : null,
        net_after_gas_pct: netAfterGas,
        gap_pct: gapNow,
        held: ghost ? ghost.blocks_held : 0,
        would_fire: wouldFire,
        executable,
      });
    } catch (e) {
      errors += 1;
      rows.push({ block: b, error: String(e.message || e).slice(0, 120) });
    }
  }

  const summary = {
    from: FROM,
    to: TO,
    step: STEP,
    blocks: rows.length,
    errors,
    candidates_priced_total: priced,
    fires: fires,
    fire_rate_pct: +(fires / Math.max(1, rows.length - errors) * 100).toFixed(3),
    max_net_pct: Number.isFinite(maxNet) ? +maxNet.toFixed(4) : null,
    max_gap_pct: +maxGap.toFixed(6),
    min_net_floor: M.MIN_NET,
    gap_floor: M.GAP_PCT,
  };

  const outPath = path.join(__dirname, '..', '.tmp', 'replay_report.json');
  try { fs.mkdirSync(path.dirname(outPath), { recursive: true }); } catch (_) {}
  fs.writeFileSync(outPath, JSON.stringify({ summary, rows }, null, 1) + '\n');

  console.log(JSON.stringify(summary, null, 2));
  console.log('wrote', outPath);
}

main().catch((e) => { console.error(e); process.exit(1); });
