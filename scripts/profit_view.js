#!/usr/bin/env node
'use strict';
/* ZERO_PROFIT_VIEW.v1 — read-only, profit-first view of the live arb candidate.
 *
 * Runs `auto_shoot.js --dry --once` (never signs, never broadcasts) and prints
 * only what decides a shot: net after gas, profit in WETH and USD, and the gate.
 * Every tick is appended to .tmp/profit_log.ndjson so profit can be reviewed later.
 *
 *   node scripts/profit_view.js                 # 1 tick, sizes 1,10
 *   node scripts/profit_view.js --ticks 10 --interval 12 --size 1
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LOG = path.join(ROOT, '.tmp', 'profit_log.ndjson');
const args = process.argv.slice(2);
const val = (k, d) => {
  const i = args.indexOf(k);
  if (i === -1) return d;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) return d;
  return v;
};
const TICKS = Math.max(1, Number(val('--ticks', 1)) || 1);
const INTERVAL = Math.max(1, Number(val('--interval', 8)) || 8);
const SIZE = String(val('--size', '1,10'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usd = (n) => (n >= 0 ? '+' : '-') + '$' + Math.abs(n).toFixed(2);
const weth = (n) => (n >= 0 ? '+' : '') + n.toFixed(6) + ' WETH';

function sizeOf(id, sizes) {
  const m = String(id || '').match(/^([\d.]+)W\b/);
  return m ? Number(m[1]) : sizes[0];
}

function runOnce() {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, 'auto_shoot.js'), '--dry', '--once', '--size', SIZE], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('exit', () => resolve({ out, err }));
  });
}

function pick(events, name) {
  return events.filter((e) => e && e.event === name).pop() || null;
}

function show(tick, swim, sizes) {
  if (!swim) {
    console.log('tick ' + tick + ': no SWIM event (RPC/quote failed)');
    return;
  }
  const best = swim.best || {};
  const size = sizeOf(best.id, sizes);
  const netPct = Number(best.net_pct);
  const netGasPct = Number(best.net_after_gas_pct);
  const spot = swim.ghost && swim.ghost.spot_usdc ? Number(swim.ghost.spot_usdc.f500) : 0;
  const profitWeth = size * (netGasPct / 100);
  const profitUsd = profitWeth * spot;
  const g = swim.ghost || {};
  const gap = Number(g.gap_now_pct);
  const held = Number(g.blocks_held || 0);
  const floor = Number(swim.gate && swim.gate.profit_above_floor !== undefined ? 0.46 : 0.46);
  const gate = swim.gate || {};
  const blocked = (swim.blocked || []).map((b) => b.code).join(', ') || 'none';
  const windowOpen = Number.isFinite(gap) && gap >= Number(g.gap_floor_pct || 0.064) && held >= Number(g.persist_blocks || 2);

  console.log('block ' + swim.block + '   gas ' + swim.gas_gwei + ' gwei (' + usd(-Number(swim.gas_usd || 0)) + ')');
  console.log('  best    ' + (best.id || '?'));
  console.log('  net     ' + netPct.toFixed(4) + '%   after gas ' + netGasPct.toFixed(4) + '%');
  console.log('  profit  ' + weth(profitWeth) + '   ~' + usd(profitUsd) + (size ? '  @ ' + size + ' WETH' : ''));
  console.log('  ghost   ' + (Number.isFinite(gap) ? gap.toFixed(4) + '%' : '?') + ' / ' + held + ' blocks  [' + (windowOpen ? 'WINDOW OPEN' : 'not open') + ']  (info only)');
  console.log('  gate    profit_above_floor=' + Boolean(gate.profit_above_floor) + '  -> ' + (profitWeth > 0 ? 'PROFIT' : 'NO PROFIT') + '  (' + blocked + ')');
  console.log('');
}

(async () => {
  const sizes = SIZE.split(',').map(Number);
  try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); } catch (_) {}
  for (let t = 1; t <= TICKS; t += 1) {
    const { out, err } = await runOnce();
    const events = out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } });
    const swim = pick(events, 'SWIM');
    show(t, swim, sizes);
    if (swim) {
      try { fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), block: swim.block, best: swim.best, ghost: swim.ghost, gate: swim.gate, gas_gwei: swim.gas_gwei }) + '\n'); } catch (_) {}
    }
    if (err && !swim) console.log('stderr: ' + err.split('\n')[0]);
    if (t < TICKS) await sleep(INTERVAL * 1000);
  }
  console.log('log: ' + path.relative(ROOT, LOG));
})();
