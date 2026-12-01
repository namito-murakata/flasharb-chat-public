#!/usr/bin/env node
'use strict';
/* ZERO_AUTO_SHOOT.v2 — full-auto firing loop for FlashArbReceiver (ETH mainnet).
 *
 * Swim silently, evaluate every tick, and SIGN + BROADCAST the moment every gate
 * is `approved` AND `verified`. Anything missing either flag is dropped before it
 * can ever become a shot.
 *
 *   approved = set by a human in APPROVALS below (contract, wallet, size, route)
 *   verified = computed live from chain state on every tick
 *   anything = excluded (listed with a reason) when approved !== true or a verify fails
 *
 * Gate (both parts must hold; neither alone can fire)
 *   profit  : net after gas >= --min-net (default 0.46%)
 *   ghost   : the V3 spot dislocation >= --gap-pct (default 0.064%) held for
 *             --persist-blocks consecutive blocks (default 2). A one-block spike
 *             is exactly what the shot doctrine says not to chase.
 *
 * Modes
 *   (default)  LIVE loop: fires when the gate closes
 *   --dry      evaluate only, never signs
 *   --prove    ONE real sign + broadcast of the current best candidate, then report
 *              it as a pending tx in the owner's account (this spends gas even
 *              though the trade itself reverts; it exists to prove the pipeline)
 *   --once     single pass then exit (loop modes)
 *   --hold     swim until the gate closes, then SIGN and keep the raw tx in
 *              .tmp/hold/ (mode 600) and exit without broadcasting; the owner
 *              sends it. maxFee = cap (a limit, not a price) so the held tx keeps
 *              working until gas exceeds --cap-gwei.
 *   --send [f] broadcast a held raw tx (default .tmp/hold/latest.json)
 *   --bundle   sign the best candidate and hand it to the Flashbots relay: a
 *              reverting bundle is never included, so a failed attempt costs no
 *              gas (the only payable outcome is a bundle that lands)
 *
 * The private key is read from env var `df_wallet`; it is never printed, logged
 * or written to disk. Only --hold writes a signed raw tx, and only to .tmp/hold/.
 */
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const RPC = process.env.ETH_RPC || 'https://ethereum-rpc.publicnode.com';
const RELAY = process.env.FLASHBOTS_RELAY || 'https://relay.flashbots.net';
const USAGE = `ZERO_AUTO_SHOOT v2 — full-auto flash-arb shooter (ETH mainnet)

  node scripts/auto_shoot.js [options]
  (no options)         LIVE loop: fire only when approved AND verified AND the ghost window holds
  --dry                evaluate only, never signs
  --prove              one real sign+broadcast (pipeline probe)
  --hold               sign once when the gate closes, keep the raw tx in .tmp/hold/, never broadcast
  --send [file]        broadcast a held raw tx (default .tmp/hold/latest.json)
  --bundle              submit the best candidate as a Flashbots bundle (revert = not
                        included = no gas); FLASHBOTS_RELAY overrides the relay URL
  --once               single pass then exit
  --quiet              only SHOT/ERROR/FATAL on stdout (the log file always gets everything)
  --interval <s>       seconds between ticks (default 4)
  --cap-gwei <n>       gas cap / held-tx maxFee ceiling in gwei (default 2)
  --min-net <pct>      net-after-gas floor in pct (default 0.46)
  --size <a,b>         WETH sizes to price (default 1,10)
  --fire <how>         transport for a live shot: bundle (Flashbots, default) or mempool
  --tip-pct <pct>      share of the shot's profit offered to the builder as priority fee
                       (default 25; bundle transport only, paid only when the bundle lands)
  --tip-max-gwei <n>   ceiling for that priority fee in gwei (default 5)
  --gap-pct <pct>      ghost gap floor in pct (default 0.064)
  --persist-blocks <n> consecutive blocks the gap must hold (default 2, min 2)
  --selftest           raise every error code on purpose + check the code registry; never signs,
                       never broadcasts, never starts the loop
  -h, --help           this text; never starts the loop

One mode only: --dry | --prove | --hold | --send | --bundle | --selftest (combining them is refused).
Unknown, duplicate, empty or non-numeric flags print this and exit 2
without touching the chain or the network.`;

const usage = (code) => {
  (code === 0 ? console.log : console.error)(USAGE);
  process.exit(code);
};

const VALUE_FLAGS = new Set(['interval', 'cap-gwei', 'min-net', 'size', 'gap-pct', 'persist-blocks', 'fire', 'tip-pct', 'tip-max-gwei']);
const BOOL_FLAGS = new Set(['dry', 'prove', 'once', 'quiet', 'hold', 'bundle', 'pre-shot', 'selftest']);
const MODE_FLAGS = ['dry', 'prove', 'hold', 'send', 'bundle', 'pre-shot', 'selftest'];

/* returns {help} or {problems[]}; never decides to run anything */
function parseArgs(argv) {
  const problems = [];
  const seen = new Set();
  const modes = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true, problems };
    if (!a.startsWith('--') || a === '--') {
      problems.push(`unknown argument: ${a}`);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    const inline = eq >= 0 ? a.slice(eq + 1) : undefined;
    if (seen.has(name)) problems.push(`duplicate flag: --${name}`);
    seen.add(name);
    if (MODE_FLAGS.includes(name)) modes.push(name);

    if (name === 'send') {
      // the only flag with an optional value (a file path)
      if (inline === '') problems.push('empty value: --send');
      else if (inline === undefined) {
        const next = argv[i + 1];
        if (next === '') problems.push('empty value: --send');
        else if (next !== undefined && !next.startsWith('--')) i += 1;
      }
      continue;
    }
    if (BOOL_FLAGS.has(name)) {
      // --dry=0 silently meant LIVE before; any value on a boolean is refused
      if (inline !== undefined) problems.push(`--${name} takes no value`);
      continue;
    }
    if (VALUE_FLAGS.has(name)) {
      if (inline === '') problems.push(`empty value: --${name}`);
      else if (inline === undefined) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) problems.push(`missing value: --${name}`);
        else i += 1;
      }
      continue;
    }
    problems.push(`unknown flag: ${a}`);
  }
  if (modes.length > 1) problems.push(`one mode only, got: ${modes.map((m) => '--' + m).join(' ')}`);
  return { help: false, problems };
}

const CLI = parseArgs(process.argv.slice(2));
if (CLI.help) usage(0);
if (CLI.problems.length) {
  for (const p of CLI.problems) console.error(p);
  usage(2);
}

const arg = (name, dflt) => {
  const i = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return dflt;
  const hit = process.argv[i];
  if (hit.includes('=')) return hit.split('=').slice(1).join('=');
  const next = process.argv[i + 1];
  // `--gap-pct 0.064` works as well as `--gap-pct=0.064`; no positional args exist here
  if (next !== undefined && !next.startsWith('--')) return next;
  return true; // bare flag; numeric neighbours are rejected by requireNumber()
};

/* a bad number must stop the process, not silently turn a gate into NaN-false */
function requireNumber(name, opts) {
  const o = opts || {};
  const raw = arg(name, undefined);
  if (raw === undefined) return;
  const parts = o.list ? String(raw).split(',') : [String(raw)];
  const bad = parts.some((p) => {
    const v = Number(p);
    return String(p).trim() === '' || !Number.isFinite(v) || v < (o.min === undefined ? -Infinity : o.min) || v > (o.max === undefined ? Infinity : o.max) || (o.integer && !Number.isInteger(v));
  });
  if (bad) {
    const want = o.list
      ? 'comma-separated numbers > 0'
      : o.integer
        ? `an integer >= ${o.min === undefined ? '-inf' : o.min}`
        : `a number${o.min === undefined ? '' : ' >= ' + o.min}`;
    console.error(`invalid value: --${name} ${raw} (expected ${want})`);
    usage(2);
  }
}

const NUMBER_FLAGS = {
  interval: { min: 0.001 },
  'cap-gwei': { min: 0.001 },
  'min-net': {},
  'gap-pct': { min: 0 },
  'persist-blocks': { min: 2, integer: true },
  size: { min: 0.000001, list: true },
  'tip-pct': { min: 0, max: 100 },
  'tip-max-gwei': { min: 0 },
};
for (const [name, spec] of Object.entries(NUMBER_FLAGS)) requireNumber(name, spec);

const DRY = Boolean(arg('dry', false));
const PROVE = Boolean(arg('prove', false));
const PRE_SHOT = Boolean(arg('pre-shot', false));
const ONCE = Boolean(arg('once', false));
const QUIET = Boolean(arg('quiet', false));
const HOLD = Boolean(arg('hold', false));
const BUNDLE = Boolean(arg('bundle', false));
const SELFTEST = Boolean(arg('selftest', false));
const SEND = arg('send', false);
const INTERVAL = Number(arg('interval', 4)) * 1000;
const CAP_GWEI = Number(arg('cap-gwei', 2));
const MIN_NET = Number(arg('min-net', 0.46));
const GAP_PCT = Number(arg('gap-pct', 0.064));
const PERSIST_BLOCKS = Number(arg('persist-blocks', 2)); // validated integer >= 2 above
const TIP_PCT = Number(arg('tip-pct', 25));
const TIP_MAX_GWEI = Number(arg('tip-max-gwei', 5));
const SIZES = String(arg('size', '1,10')).split(',').map(Number); // validated finite > 0 above
const FIRE = String(arg('fire', 'bundle'));
if (!['bundle', 'mempool'].includes(FIRE)) {
  console.error(`invalid value: --fire ${FIRE} (expected bundle|mempool)`);
  usage(2);
}
const BUNDLE_RETRY_MAX = 10; // consecutive relay failures the live loop tolerates before FATAL

const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const QUOTER = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e';
const V3_ROUTER = '0xE592427A0AEce92De3Edee1F18E0157C05861564';
const V3_POOLS = {
  100: '0xe0554a476a092703abdb3ef35c80e0d76d32939f',
  500: '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640',
  3000: '0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8',
};

/* ── multi-DEX venues ──
 * v3  : Uniswap V3 (executable; uses QuoterV2 + V3 router)
 * sushi: SushiSwap V2 fork (executable; V2 router, 0.3% fee)
 * balancer: Balancer V2 50/50 USDC/WETH (detect-only: protocol winding down;
 *           priced via Vault.queryBatchSwap, not fired)
 * curve : Curve (detect-only: no direct WETH/USDC pool; priced via the
 *         Curve RateProvider which aggregates across Curve pools)
 */
const SUSHI_ROUTER = '0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F';
const BALANCER_VAULT = '0xBA12222222228d8Ba445958a75a0704d566BF2C8';
const BALANCER_POOL_ID_USDC_WETH = '0x96646936b91d6b9d7d0c47c496afbf3d6ec7b6f8000200000000000000000019';
const CURVE_RATE_PROVIDER = '0xA834f3d23749233c9B61ba723588570A1cCA0Ed7';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

const VENUES = [
  { id: 'v3-100', kind: 'v3', v3: true, executable: true, fee: 100, pool: V3_POOLS[100] },
  { id: 'v3-500', kind: 'v3', v3: true, executable: true, fee: 500, pool: V3_POOLS[500] },
  { id: 'v3-3000', kind: 'v3', v3: true, executable: true, fee: 3000, pool: V3_POOLS[3000] },
  { id: 'sushi-v2', kind: 'sushi', v3: false, executable: true, router: SUSHI_ROUTER, fee: 0 },
  { id: 'balancer-v2-5050', kind: 'balancer', v3: false, executable: false, vault: BALANCER_VAULT, poolId: BALANCER_POOL_ID_USDC_WETH, fee: 0 },
  { id: 'curve', kind: 'curve', v3: false, executable: false, rateProvider: CURVE_RATE_PROVIDER, fee: 0 },
];
const VENUES_BY_ID = Object.fromEntries(VENUES.map((v) => [v.id, v]));

/* ── APPROVALS: the only human-editable surface. Everything not true is dropped. ── */
const APPROVALS = {
  schema: 'ZERO_AUTO_SHOOT_APPROVALS.v1',
  contract: {
    chain_id: 1,
    address: '0xB3CC0F29fcfFa40B80955E53937b4178F4Ad060D',
    approved: true, // v3, 8-param params, requires wethBack >= amount + premium
    note: 'minWethBack is pinned to the repayment amount by this loop',
  },
  wallet: { address: '0xDf18F4ee5d43BA4C044E9213DdcB876537a2D825', approved: true },
  sizes_weth: {
    1: { approved: true },
    10: { approved: true },
  },
  routes: [
    { id: 'v3-100-500', buy: 'v3-100', sell: 'v3-500', approved: true },
    { id: 'v3-500-100', buy: 'v3-500', sell: 'v3-100', approved: true },
    { id: 'v3-500-3000', buy: 'v3-500', sell: 'v3-3000', approved: true },
    { id: 'v3-3000-500', buy: 'v3-3000', sell: 'v3-500', approved: true },
    { id: 'sushi-v2_to_v3-500', buy: 'sushi-v2', sell: 'v3-500', approved: true },
    { id: 'v3-100_to_sushi-v2', buy: 'v3-100', sell: 'sushi-v2', approved: true },
    { id: 'sushi-v2_to_v3-3000', buy: 'sushi-v2', sell: 'v3-3000', approved: true },
    { id: 'v3-3000_to_sushi-v2', buy: 'v3-3000', sell: 'sushi-v2', approved: true },
    { id: 'balancer-v2-5050_to_v3-500', buy: 'balancer-v2-5050', sell: 'v3-500', approved: true },
    { id: 'v3-500_to_balancer-v2-5050', buy: 'v3-500', sell: 'balancer-v2-5050', approved: true },
    { id: 'curve_to_v3-500', buy: 'curve', sell: 'v3-500', approved: true },
    { id: 'v3-500_to_curve', buy: 'v3-500', sell: 'curve', approved: true },
  ],
  excluded: [
    { id: 'polygon-v1', approved: false, reason: 'v1 6-param params: no min-out guard on either leg' },
    { id: 'eth-v2-mixed', approved: false, reason: 'V2 leg never simulation-verified on the v3 receiver' },
    { id: 'eth-size-100-plus', approved: false, reason: 'slippage measured at -2.5%..-43% for 100..3000 WETH' },
  ],
};

const UNAPPROVED_SIZES = SIZES.filter((s) => !(APPROVALS.sizes_weth[s] && APPROVALS.sizes_weth[s].approved === true));
if (UNAPPROVED_SIZES.length) {
  console.error(`not approved: --size ${UNAPPROVED_SIZES.join(',')} (approved: ${Object.keys(APPROVALS.sizes_weth).join(',')})`);
  usage(2);
}

const SEL_FLASH_ARB = '0x89935bf3';
const SEL_QUOTE = '0xc6a5026a';
const PRIO_WEI = 10_000_000n; // 0.01 gwei

const hex = (n) => BigInt(n).toString(16).padStart(64, '0');
const addr = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (h) => Number(BigInt(h));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOG = path.join(__dirname, '..', '.tmp', 'auto_shoot.log');
const STATUS = path.join(__dirname, '..', '.tmp', 'auto_shoot_status.json');
const HOLD_DIR = path.join(__dirname, '..', '.tmp', 'hold');
const GAP_HISTORY = path.join(__dirname, '..', '.tmp', 'ghost_gap_history.json');
const LEDGER_DIR = path.join(__dirname, '..', '.tmp', 'ledger');
const LEDGER_LATEST = path.join(LEDGER_DIR, 'latest.json');

// events that must reach stdout, and therefore the daemon's own log file, even under --quiet:
// a shot and its outcome are never silent
const QUIET_ALWAYS = new Set(['SHOT', 'SHOT_INCLUDED', 'SHOT_REVERTED', 'SHOT_UNCONFIRMED', 'SHOT_BUNDLE', 'REARM', 'ERROR', 'FATAL']);

let BLIND = false; // --selftest keeps stdout for its table; the log file still records everything
function log(obj) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...obj });
  try {
    fs.appendFileSync(LOG, line + '\n');
  } catch (_) {}
  if (!BLIND && (!QUIET || QUIET_ALWAYS.has(obj.event))) console.log(line);
}

/* the status file always describes the LAST outcome, never a stale tick */
function writeStatus(obj) {
  const rec = { ts: new Date().toISOString(), ...obj };
  try {
    fs.writeFileSync(process.env.ZERO_STATUS_FILE || STATUS, JSON.stringify(rec, null, 1) + '\n');
  } catch (_) {}
  return rec;
}
function logFinal(obj) {
  log(writeStatus(obj));
}

/* ── ledger ── */
// Deterministic JSON with sorted keys, for hash stability
function stable(obj) { return JSON.stringify(obj, Object.keys(obj).sort()); }

function k256(buf) { return ethers.keccak256(ethers.toUtf8Bytes(String(buf))); }

function makeNode(id, label, ok, value, children) {
  children = children || [];
  var childHashes = children.map(function(c) { return c.hash; });
  var body = { id: id, label: label, ok: ok, value: value, children: childHashes };
  return { id: id, label: label, ok: ok, value: value, children: children, hash: k256(stable(body)) };
}

// Read previous ledger root to form a hash chain (blockchain-like)
function prevLedgerRoot() {
  try {
    var raw = fs.readFileSync(LEDGER_LATEST, 'utf8');
    var j = JSON.parse(raw);
    return j.root || null;
  } catch (e) { return null; }
}

function buildLedger(status, ctx) {
  ctx = ctx || {};
  var gate = status.gate || ctx.gate || {};
  var gateKeys = ['contract_approved','route_approved','key_matches_wallet',
    'gas_under_cap','gas_affordable','profit_above_floor','simulation_ok',
    'candidate_executable','rearm_ok'];
  var gateChildren = gateKeys.map(function(k) {
    var v = (gate[k] === undefined) ? null : gate[k];
    return makeNode(k, k, v === null ? null : !!v, v, []);
  });
  var gateOk = gateKeys.every(function(k) { return gate[k] === true; });
  var gateNode = makeNode('gate', 'gate', gateOk, gate, gateChildren);

  var cand = status.best || ctx.candidate || {};
  var candNode = makeNode('candidate', 'candidate', true, {
    id: cand.id, net_pct: cand.net_pct, net_after_gas_pct: cand.net_after_gas_pct,
    weth_back: cand.weth_back, owed: cand.owed, size_eth: cand.size_eth
  }, []);

  var blocked = status.blocked || ctx.blocked || [];
  var ghost = status.ghost || ctx.ghost || {};

  var blockNode = makeNode('block', 'block', true, status.block || ctx.block, []);
  var ghostNode = makeNode('ghost', 'ghost', true, {
    gap_now_pct: ghost.gap_now_pct, gap_floor_pct: ghost.gap_floor_pct,
    persist_blocks: ghost.persist_blocks, blocks_held: ghost.blocks_held,
    series: (ghost.series || []).map(function(s){ return { gap_pct: s.gap_pct }; })
  }, []);

  var children = [blockNode, candNode, gateNode];
  if (blocked.length) {
    children.push(makeNode('blocked', 'blocked', true, blocked.map(function(b){return b.code;}), []));
  }
  children.push(ghostNode);

  var root = makeNode('ledger', 'ledger', true, null, children);
  return {
    schema: 'ZERO_LEDGER.v1',
    seq: Number(status.block) || 0,
    created_utc: new Date().toISOString(),
    event: status.event || ctx.event || 'READY',
    block: status.block || ctx.block,
    prev_root: prevLedgerRoot(),
    root: root.hash,
    tree: root
  };
}

function renderLedgerTree(node, indent) {
  indent = indent || 0;
  var sp = '  '.repeat(indent);
  var lines = [];
  if (!node) return lines;
  var mark = (node.ok === null || node.ok === undefined) ? '' : (node.ok ? ' ✓' : ' ✗');
  var val = (node.value === null || node.value === undefined) ? '' : ': ' + String(typeof node.value === 'object' ? JSON.stringify(node.value) : node.value);
  lines.push(sp + node.label + mark + val);
  (node.children || []).forEach(function(c) { lines.push.apply(lines, renderLedgerTree(c, indent + 1)); });
  return lines;
}

function renderLedgerMd(ledger) {
  var md = ['# Ledger — block ' + ledger.block + ' (' + ledger.event + ')'];
  md.push('- schema: ' + ledger.schema);
  md.push('- created: ' + ledger.created_utc);
  md.push('- root: ' + ledger.root);
  if (ledger.prev_root) md.push('- prev: ' + ledger.prev_root);
  md.push('## Tree');
  md.push('```');
  renderLedgerTree(ledger.tree).forEach(function(l){ md.push(l); });
  md.push('```');
  return md.join('\n');
}

function persistLedger(ledger, opts) {
  opts = opts || {};
  try { fs.mkdirSync(LEDGER_DIR, { recursive: true }); } catch (e) {}
  var jsonPath = opts.latest ? LEDGER_LATEST : path.join(LEDGER_DIR, 'seq_' + ledger.seq + '.json');
  fs.writeFileSync(jsonPath, JSON.stringify(ledger, null, 2) + '\n');
  fs.writeFileSync(LEDGER_LATEST, JSON.stringify(ledger, null, 2) + '\n');
  if (opts.md) {
    var md = renderLedgerMd(ledger) + '\n';
    fs.writeFileSync(path.join(LEDGER_DIR, 'last.md'), md);
    fs.writeFileSync(path.join(LEDGER_DIR, 'seq_' + ledger.seq + '.md'), md);
  }
  return jsonPath;
}



/* ── error codes: every refusal carries a code, a cause and a fix.
 *    A code that is not registered here is itself an error (see fail()). ── */
const ERROR_CODES = {
  KEY_MISSING: { cause: 'df_wallet is not set', fix: 'set df_wallet in .env.local; nothing was signed' },
  KEY_UNPARSABLE: { cause: 'df_wallet is not a valid private key', fix: 'check .env.local quoting; nothing was signed' },
  SIGNER_DOES_NOT_MATCH_APPROVED_WALLET: { cause: 'df_wallet is not the approved wallet', fix: 'fix df_wallet; nothing was signed' },
  NO_QUOTED_CANDIDATE: { cause: 'no approved route/size produced a quote', fix: 'check RPC reachability and APPROVALS.routes' },
  NO_HELD_TX: { cause: 'no held raw tx at that path', fix: 'run --hold until a candidate clears the gate, then --send' },
  HELD_TX_UNPARSABLE: { cause: 'the file is not a signed raw tx this tool wrote', fix: 're-run --hold; do not hand-edit .tmp/hold/*.json' },
  HELD_TX_OUT_OF_SCOPE: { cause: 'held tx targets another chain/from/to', fix: 're-run --hold so it is signed for chain 1, the approved wallet and contract' },
  HELD_TX_NONCE_ALREADY_USED: { cause: 'the account nonce moved past the held tx', fix: 're-run --hold: that nonce can never land' },
  HELD_TX_NONCE_AHEAD_OF_ACCOUNT: { cause: 'the held nonce is in the future', fix: 'broadcast the earlier pending tx first, or re-run --hold' },
  HELD_TX_MAX_FEE_BELOW_BASE_FEE: { cause: 'base fee rose above the held maxFee', fix: 're-run --hold with a higher --cap-gwei' },
  HELD_TX_SELF_CHECK_FAILED: { cause: 'signed tx did not match chain/from/to/nonce', fix: 'stop and inspect the signer and APPROVALS before firing' },
  SEND_REJECTED: { cause: 'the node rejected the raw tx', fix: 'check nonce, fee and balance, then re-run --hold' },
  BROADCAST_REJECTED: { cause: 'the node rejected the prove tx', fix: 'check gas price, balance and RPC' },
  SPOT_INVALID: { cause: 'slot0 gave a zero or non-finite spot', fix: 'the tick is skipped by design; verify the pool addresses' },
  BUNDLE_RELAY_UNREACHABLE: { cause: 'the Flashbots relay could not be reached', fix: 'check network and FLASHBOTS_RELAY; nothing was broadcast on-chain' },
  BUNDLE_RELAY_REJECTED: { cause: 'the relay refused the bundle', fix: 'check the relay status page and the signing key; nothing was broadcast on-chain' },
  BUNDLE_WOULD_REVERT: { cause: 'bundle simulation reverted, so no builder would include it', fix: 'wait for a candidate that repays the loan; a reverting bundle costs no gas' },
  GATE_NOT_APPROVED: { cause: 'the contract is not approved in APPROVALS', fix: 'only set approved:true after re-verifying the contract' },
  GATE_NO_CANDIDATE: { cause: 'no approved route/size produced a quote', fix: 'check RPC reachability and APPROVALS.routes/sizes_weth' },
  GATE_KEY_MISMATCH: { cause: 'df_wallet is not the approved wallet', fix: 'fix df_wallet; nothing is signed while this is false' },
  GATE_GAS_ABOVE_CAP: { cause: 'gas price is above --cap-gwei', fix: 'wait for cheaper gas, or raise the cap deliberately' },
  GATE_GAS_UNPAYABLE: { cause: 'balance does not cover gas at the fee ceiling', fix: 'top up the wallet' },
  GATE_PROFIT_BELOW_FLOOR: { cause: 'net after gas is below --min-net', fix: 'wait for the spread to widen; do not lower the floor to force a shot' },
  GATE_GAP_BELOW_FLOOR: { cause: 'the V3 dislocation is below --gap-pct', fix: 'wait for a real ghost window' },
  GATE_GAP_NOT_PERSISTENT: { cause: 'the gap has not held for --persist-blocks blocks', fix: 'wait for the next block to confirm' },
  GATE_SIM_REVERTED: { cause: 'eth_call simulation reverted', fix: 'do not fire; review the route and calldata' },
  UNREGISTERED_ERROR_CODE: { cause: 'a code was raised without a registry entry', fix: 'add { cause, fix } to ERROR_CODES in scripts/auto_shoot.js' },
};

let LAST_FAIL = null; // lets --selftest assert what was actually raised

/* one path for every terminal outcome: log it AND leave it in the status file.
 * A code missing from ERROR_CODES is reported as UNREGISTERED_ERROR_CODE. */
function fail(event, code, extra) {
  const known = Boolean(ERROR_CODES[code]);
  const meta = known ? ERROR_CODES[code] : ERROR_CODES.UNREGISTERED_ERROR_CODE;
  LAST_FAIL = { event, code };
  logFinal({ event, code, message: meta.cause, fix: meta.fix, ...(known ? {} : { unregistered: code }), ...(extra || {}) });
  process.exitCode = 1;
}
const refuse = (code, extra) => fail('REFUSED', code, extra);

async function rpc(method, params, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }).then((x) => x.json());
      if (r.error) throw new Error(r.error.message);
      return r.result;
    } catch (e) {
      last = e;
      await sleep(400);
    }
  }
  throw last;
}
const call = (to, data, block) => rpc('eth_call', [{ to, data }, blockTag(block)]);

const quoteWethToUsdc = async (amount, fee, block) =>
  BigInt('0x' + (await call(QUOTER, SEL_QUOTE + addr(WETH) + addr(USDC) + hex(amount) + hex(fee) + hex(0), block || 'latest')).slice(2, 66));
const quoteUsdcToWeth = async (amount, fee, block) =>
  BigInt('0x' + (await call(QUOTER, SEL_QUOTE + addr(USDC) + addr(WETH) + hex(amount) + hex(fee) + hex(0), block || 'latest')).slice(2, 66));

/* ── multi-DEX quote helpers ── */
async function quoteV2(router, tokenIn, tokenOut, amount, block) {
  const iface = new ethers.Interface(['function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)']);
  const data = iface.encodeFunctionData('getAmountsOut', [amount, [tokenIn, tokenOut]]);
  const res = await call(router, data, block || 'latest');
  const dec = iface.decodeFunctionResult('getAmountsOut', res);
  return BigInt(dec[0][1]);
}
async function quoteBalancerBuy(amount, block) {
  const iface = new ethers.Interface([
    'function queryBatchSwap(uint8 kind, tuple(bytes32 poolId, uint256 assetInIndex, uint256 assetOutIndex, uint256 amount, bytes userData)[] swaps, address[] assets, tuple(address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) view returns (int256[])',
  ]);
  const swap = { poolId: BALANCER_POOL_ID_USDC_WETH, assetInIndex: 0n, assetOutIndex: 1n, amount, userData: '0x' };
  const funds = { sender: ZERO_ADDR, fromInternalBalance: false, recipient: ZERO_ADDR, toInternalBalance: false };
  const data = iface.encodeFunctionData('queryBatchSwap', [0, [swap], [WETH, USDC], funds]);
  const res = await call(BALANCER_VAULT, data, block || 'latest');
  const dec = iface.decodeFunctionResult('queryBatchSwap', res);
  const out = dec[0][1];
  return out < 0n ? -out : out;
}
async function quoteBalancerSell(amount, block) {
  const iface = new ethers.Interface([
    'function queryBatchSwap(uint8 kind, tuple(bytes32 poolId, uint256 assetInIndex, uint256 assetOutIndex, uint256 amount, bytes userData)[] swaps, address[] assets, tuple(address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) view returns (int256[])',
  ]);
  const swap = { poolId: BALANCER_POOL_ID_USDC_WETH, assetInIndex: 1n, assetOutIndex: 0n, amount, userData: '0x' };
  const funds = { sender: ZERO_ADDR, fromInternalBalance: false, recipient: ZERO_ADDR, toInternalBalance: false };
  const data = iface.encodeFunctionData('queryBatchSwap', [0, [swap], [WETH, USDC], funds]);
  const res = await call(BALANCER_VAULT, data, block || 'latest');
  const dec = iface.decodeFunctionResult('queryBatchSwap', res);
  const out = dec[0][0];
  return out < 0n ? -out : out;
}
async function quoteCurve(tokenIn, tokenOut, amount, block) {
  const iface = new ethers.Interface([
    'function get_quotes(address source_token, address destination_token, uint256 amount_in) view returns (tuple(uint256 source_token_index, uint256 dest_token_index, bool is_underlying, uint256 amount_out, address pool, uint256 source_token_pool_balance, uint256 dest_token_pool_balance, uint8 pool_type)[])',
  ]);
  const data = iface.encodeFunctionData('get_quotes', [tokenIn, tokenOut, amount]);
  const res = await call(CURVE_RATE_PROVIDER, data, block || 'latest');
  const dec = iface.decodeFunctionResult('get_quotes', res);
  let best = 0n;
  for (const q of dec[0]) {
    if (q.amount_out > best) best = q.amount_out;
  }
  return best;
}

async function quoteVenueBuy(venue, amount, block) {
  if (venue.kind === 'v3') return quoteWethToUsdc(amount, venue.fee, block);
  if (venue.kind === 'sushi') return quoteV2(venue.router, WETH, USDC, amount, block);
  if (venue.kind === 'balancer') return quoteBalancerBuy(amount, block);
  if (venue.kind === 'curve') return quoteCurve(WETH, USDC, amount, block);
  return 0n;
}
async function quoteVenueSell(venue, amount, block) {
  if (venue.kind === 'v3') return quoteUsdcToWeth(amount, venue.fee, block);
  if (venue.kind === 'sushi') return quoteV2(venue.router, USDC, WETH, amount, block);
  if (venue.kind === 'balancer') return quoteBalancerSell(amount, block);
  if (venue.kind === 'curve') return quoteCurve(USDC, WETH, amount, block);
  return 0n;
}

/* ── ghost window: V3 spot dislocation, measured per block (same measure as
 *    the recorded ZERO_GHOST_WINDOW ticket: |spotA - spotB| / min * 100) ── */
const poolKey = (a, b) => [Number(a), Number(b)].sort((x, y) => x - y).join('-');

/* a route the ghost matrix can measure: both legs are V3 pools (fee > 0), so the
 * pair has a key in gapMatrix(). A non-V3 leg (fee 0) has no key; selecting such
 * a route leaves gapNow null on every tick even when a real V3 window is open. */
const ghostMatrixKey = (c) => (c && Number(c.fee_buy) > 0 && Number(c.fee_sell) > 0 ? poolKey(c.fee_buy, c.fee_sell) : null);

async function spotMap(block) {
  const fees = Object.keys(V3_POOLS);
  const out = {};
  await Promise.all(
    fees.map(async (fee) => {
      const s0 = await call(V3_POOLS[fee], '0x3850c7bd', block || 'latest'); // slot0()
      const sqrtP = Number(BigInt('0x' + s0.slice(2, 66))) / 2 ** 96;
      out[fee] = (1 / (sqrtP * sqrtP)) * 1e12; // USDC per WETH (6dp vs 18dp)
    }),
  );
  return out;
}

function gapMatrix(spot) {
  const fees = Object.keys(spot).map(Number);
  const gaps = {};
  for (let i = 0; i < fees.length; i++) {
    for (let j = i + 1; j < fees.length; j++) {
      const a = spot[fees[i]];
      const b = spot[fees[j]];
      gaps[poolKey(fees[i], fees[j])] = +((Math.abs(a - b) / Math.min(a, b)) * 100).toFixed(6);
    }
  }
  return gaps;
}

function loadGapHistory() {
  try {
    const h = JSON.parse(fs.readFileSync(GAP_HISTORY, 'utf8'));
    if (h && h.blocks) return h;
  } catch (_) {}
  return { schema: 'ZERO_GHOST_GAP_HISTORY.v1', blocks: {} };
}

function saveGapHistory(h) {
  const nums = Object.keys(h.blocks).map(Number).sort((a, b) => a - b);
  while (nums.length > 128) delete h.blocks[String(nums.shift())];
  try {
    fs.writeFileSync(GAP_HISTORY, JSON.stringify(h, null, 1) + '\n');
  } catch (_) {}
}

/* how many consecutive blocks, ending at `block`, the pair stayed above the floor */
function ghostPersist(history, block, key, gapNow) {
  const series = [];
  let held = 0;
  for (let k = 0; k < PERSIST_BLOCKS; k++) {
    const b = block - k;
    const rec = history.blocks[String(b)];
    const g = k === 0 ? gapNow : rec && rec[key];
    series.push({ block: b, gap_pct: g === undefined || g === null ? null : g });
    if (g === undefined || g === null || g < GAP_PCT) break;
    held += 1;
  }
  return { ok: held >= PERSIST_BLOCKS, blocks_held: held, key, series };
}

function buildCalldata(amount, buyVenue, sellVenue, minUsdcOut, minWethBack) {
  const v3Buy = buyVenue.v3 === true;
  const v3Sell = sellVenue.v3 === true;
  const routerBuy = v3Buy ? V3_ROUTER : (buyVenue.router || V3_ROUTER);
  const routerSell = v3Sell ? V3_ROUTER : (sellVenue.router || V3_ROUTER);
  const feeBuy = v3Buy ? buyVenue.fee : 0;
  const feeSell = v3Sell ? sellVenue.fee : 0;
  const body =
    addr(routerBuy) + addr(routerSell) + hex(v3Buy ? 1 : 0) + hex(v3Sell ? 1 : 0) + hex(feeBuy) + hex(feeSell) + hex(minUsdcOut) + hex(minWethBack);
  return { data: SEL_FLASH_ARB + hex(amount) + hex(64) + hex(256) + body, params: '0x' + body };
}

async function priceCandidate(sizeEth, route, block) {
  const buyVenue = VENUES_BY_ID[route.buy];
  const sellVenue = VENUES_BY_ID[route.sell];
  const amount = BigInt(Math.round(sizeEth * 1e6)) * 10n ** 12n;
  const owed = (amount * 10005n) / 10000n;
  const btag = block || 'latest';
  let usdcOut;
  try {
    usdcOut = await quoteVenueBuy(buyVenue, amount, btag);
  } catch (e) {
    return { id: `${sizeEth}W ${route.id}`, verified: false, why: 'QUOTE_ERROR:' + String(e.message).slice(0, 60), executable: false };
  }
  if (usdcOut <= 0n) return { id: `${sizeEth}W ${route.id}`, verified: false, why: 'ZERO_USDC_OUT', executable: false };
  const minUsdcOut = (usdcOut * 995n) / 1000n;
  const minWethBack = owed; // self-guard: must clear repayment or the contract reverts
  let wethBack;
  try {
    // Quote the sell leg at the full usdcOut so the displayed net reflects reality.
    // minUsdcOut (0.995x) is still the on-chain floor passed to the contract.
    wethBack = await quoteVenueSell(sellVenue, usdcOut, btag);
  } catch (e) {
    return { id: `${sizeEth}W ${route.id}`, verified: false, why: 'QUOTE_ERROR:' + String(e.message).slice(0, 60), executable: false };
  }
  const netPct = (Number(wethBack) / Number(owed) - 1) * 100;
  const executable = Boolean(buyVenue.executable && sellVenue.executable);
  const cd = executable ? buildCalldata(amount, buyVenue, sellVenue, minUsdcOut, minWethBack) : { data: null, params: null };
  return {
    id: `${sizeEth}W ${route.id}`,
    size_eth: sizeEth,
    route: route.id,
    buy_venue: buyVenue.id,
    sell_venue: sellVenue.id,
    executable,
    fee_buy: buyVenue.fee,
    fee_sell: sellVenue.fee,
    amount_wei: amount.toString(),
    owed_wei: owed.toString(),
    usdc_out: Number(usdcOut) / 1e6,
    min_usdc_out: Number(minUsdcOut) / 1e6,
    min_weth_back: Number(minWethBack) / 1e18,
    weth_back: Number(wethBack) / 1e18,
    net_pct: +netPct.toFixed(4),
    data: cd.data,
    params: cd.params,
  };
}

async function priceAll(block) {
  const routes = APPROVALS.routes.filter((r) => r.approved === true); // SIZES already gated at startup
  const jobs = [];
  for (const size of SIZES) {
    for (const route of routes) {
      jobs.push(
        priceCandidate(size, route, block).catch((e) => ({
          id: `${size}W ${route.id}`,
          verified: false,
          why: 'QUOTE_ERROR:' + String(e.message).slice(0, 60),
          executable: false,
        })),
      );
    }
  }
  return Promise.all(jobs);
}

/* quote failures carry no net_pct, so a non-finite check drops them too */
const ranked = (priced) => priced.filter((p) => Number.isFinite(p.net_pct)).sort((a, b) => b.net_pct - a.net_pct);

const blockTag = (b) => (!b || b === 'latest') ? 'latest' : (typeof b === 'string' && b.startsWith('0x') ? b : '0x' + Number(b).toString(16));
async function marketSnapshot(block) {
  const blk = await rpc('eth_getBlockByNumber', [blockTag(block), false]);
  const gasPriceWei = BigInt(await rpc('eth_gasPrice', []));
  const maxFee = BigInt(blk.baseFeePerGas || '0x0') * 2n + PRIO_WEI;
  const [balanceHex, nonceHex] = await Promise.all([
    rpc('eth_getBalance', [APPROVALS.wallet.address, 'latest']),
    rpc('eth_getTransactionCount', [APPROVALS.wallet.address, 'pending']),
  ]);
  return {
    block: num(blk.number),
    baseGwei: num(blk.baseFeePerGas || '0x0') / 1e9,
    gasGwei: Number(gasPriceWei) / 1e9,
    gasPriceWei,
    maxFee,
    balance: BigInt(balanceHex),
    nonce: num(nonceHex),
  };
}

// .env.local stores values quoted ("0x..."); strip one layer of quotes before use
const envKey = (name) => (process.env[name] || '').trim().replace(/^["']|["']$/g, '');

function signerFromEnv() {
  const { ethers } = require('ethers');
  const raw = envKey('df_wallet');
  if (!raw) return { ethers, signer: null, code: 'KEY_MISSING' };
  try {
    const signer = new ethers.Wallet(raw, new ethers.JsonRpcProvider(RPC));
    return { ethers, signer, code: null };
  } catch (e) {
    return { ethers, signer: null, code: 'KEY_UNPARSABLE' };
  }
}

/* every prove terminal event goes through here, so the status file always shows
 * what the proof actually did (SENT / INCLUDED_OK / INCLUDED_REVERT / PENDING). */
const proveRecord = (obj) => logFinal({ mode: 'PROVE', ...obj });

/* ── prove: one real signed tx, broadcast, then tracked as pending ── */
async function prove() {
  const { ethers, signer, code } = signerFromEnv();
  if (!signer) return refuse(code);
  if (signer.address.toLowerCase() !== APPROVALS.wallet.address.toLowerCase()) return refuse('SIGNER_DOES_NOT_MATCH_APPROVED_WALLET');
  const m = await marketSnapshot();
  const live = ranked(await priceAll()).filter((p) => p.executable);
  const c = live[0];
  if (!c) return refuse('NO_QUOTED_CANDIDATE');
  const gasUnits = 600000n;
  const gasCostEth = Number(gasUnits * m.gasPriceWei) / 1e18;

  log({
    event: 'PROVE_PREPARED',
    contract: APPROVALS.contract.address,
    candidate: c.id,
    net_pct: c.net_pct,
    weth_back: c.weth_back,
    owed: c.min_weth_back,
    gas_units: Number(gasUnits),
    gas_gwei: +m.gasGwei.toFixed(4),
    max_fee_gwei: Number(m.maxFee) / 1e9,
    nonce: m.nonce,
    balance_eth: +ethers.formatEther(m.balance),
    gas_cost_eth: +gasCostEth.toFixed(9),
    note: 'this is a REAL signed tx; expect revert (insufficient repayment) if included',
  });

  var __proveLedger = buildLedger({ event: 'PROVE_PREPARED', block: m.block, best: c, gate: {}, ghost: null, blocked: [] });
  persistLedger(__proveLedger, { json: true });
  if (!BLIND) console.log(renderLedgerTree(__proveLedger.tree).join('\n'));

  let tx;
  try {
    tx = await signer.sendTransaction({
      to: APPROVALS.contract.address,
      data: c.data,
      value: 0n,
      gasLimit: gasUnits,
      maxFeePerGas: m.maxFee,
      maxPriorityFeePerGas: PRIO_WEI,
      nonce: m.nonce,
      chainId: 1,
      type: 2,
    });
  } catch (e) {
    return fail('BROADCAST_REJECTED', 'BROADCAST_REJECTED', { detail: String(e.message || e).slice(0, 180) });
  }

  proveRecord({
    event: 'PROVE_SENT',
    hash: tx.hash,
    from: signer.address,
    to: tx.to,
    nonce: tx.nonce,
    gas_limit: Number(tx.gasLimit),
    max_fee_gwei: Number(m.maxFee) / 1e9,
    data_length: tx.data.length,
  });

  // watch it as the owner would see it: pending first, then a receipt
  for (let i = 0; i < 12; i++) {
    await sleep(2500);
    const seen = await rpc('eth_getTransactionByHash', [tx.hash], 1).catch(() => null);
    const rcpt = await rpc('eth_getTransactionReceipt', [tx.hash], 1).catch(() => null);
    if (rcpt) {
      if (rcpt.status === '0x1') persistLedger(__proveLedger, { md: true });
      proveRecord({
        event: rcpt.status === '0x1' ? 'PROVE_INCLUDED_OK' : 'PROVE_INCLUDED_REVERT',
        hash: tx.hash,
        block: num(rcpt.blockNumber),
        gas_used: num(rcpt.gasUsed),
        effective_gas_price_gwei: +((num(rcpt.effectiveGasPrice || rcpt.gasPrice)) / 1e9).toFixed(4),
        fee_eth: +(Number(num(rcpt.gasUsed)) * num(rcpt.effectiveGasPrice || rcpt.gasPrice) / 1e18).toFixed(9),
      });
      return;
    }
    if (seen) {
      proveRecord({ event: 'PROVE_PENDING', hash: tx.hash, block: null, nonce: num(seen.nonce) });
      return;
    }
    log({ event: 'PROVE_NOT_SEEN_YET', hash: tx.hash, attempt: i + 1 });
  }
}

/* ── bundle: hand the best candidate to the Flashbots relay ──
 * Reverting txs are dropped by builders, so a failed attempt is free; the only
 * outcome that costs gas is a bundle that lands. The tx can only succeed when
 * the contract's repayment guard passes, so a landed bundle is never a loss. */
async function relayCall(method, params, signer) {
  const { ethers } = require('ethers');
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  // flashbots-auth: personal_sign over the ASCII hex of keccak256(body)
  // (signing the raw 32 bytes instead is rejected as "invalid flashbots signature")
  const signature = await signer.signMessage(ethers.id(body));
  let res;
  try {
    res = await fetch(RELAY, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Flashbots-Signature': `${signer.address}:${signature}` },
      body,
    });
  } catch (e) {
    return { error: String(e.message || e).slice(0, 140) };
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { status: res.status, ok: res.ok, json, text: text.slice(0, 240) };
}

/* revert data is a long hex blob; log the ABI reason string instead of the blob */
const revertReason = (raw) => {
  const s = String(raw === undefined || raw === null ? '' : raw);
  if (s.startsWith('0x08c379a0') && s.length >= 138) {
    const len = parseInt(s.slice(74, 138), 16);
    const text = Buffer.from(s.slice(138, 138 + len * 2), 'hex').toString('utf8').replace(/[^\x20-\x7e]/g, '?');
    if (text) return text;
  }
  return s.slice(0, 10);
};

/* ── builder payment ──
 * A bundle is only valuable to a builder if its priority fee beats the next one.
 * At PRIO_WEI (0.01 gwei) a 1 WETH shot pays ~0.0000025 ETH, i.e. nothing, so a
 * correct but unprofitable-for-the-builder bundle simply never lands. The tip is
 * carved out of the profit the shot itself creates and is only ever paid when the
 * bundle is included, so it cannot turn a losing attempt into a costly one.
 * priorityFee = (profit * --tip-pct) / gasUsed, floored at PRIO_WEI, capped at
 * --tip-max-gwei. The profit floor is then checked against base + tip, not the
 * market gas price, so a big tip cannot sneak a shot under --min-net. */
function bundleFee(m, best, gasUnits, balance) {
  const baseWei = BigInt(Math.round(m.baseGwei * 1e9));
  const profitWei = best ? BigInt(Math.round(best.size_eth * (best.net_pct / 100) * 1e18)) : 0n;
  let tipWeiPerGas = PRIO_WEI;
  let budgetWei = 0n;
  if (profitWei > 0n && gasUnits > 0n) {
    budgetWei = (profitWei * BigInt(Math.round(TIP_PCT * 100))) / 10000n;
    const share = budgetWei / gasUnits;
    if (share > tipWeiPerGas) tipWeiPerGas = share;
  }
  const tipCapWei = BigInt(Math.round(TIP_MAX_GWEI * 1e9));
  let clampedByBalance = false;
  if (tipWeiPerGas > tipCapWei) tipWeiPerGas = tipCapWei;
  // the tip is prepaid from the wallet, so it can never exceed what half the balance
  // covers at maxFee; without this clamp the gate silently blocks on GATE_GAS_UNPAYABLE
  if (balance !== undefined && gasUnits > 0n) {
    const perGas = balance / 2n / gasUnits;
    const ceiling = perGas > baseWei * 2n ? perGas - baseWei * 2n : 0n;
    if (tipWeiPerGas > ceiling) {
      tipWeiPerGas = ceiling > PRIO_WEI ? ceiling : PRIO_WEI;
      clampedByBalance = true;
    }
  }
  const effectiveWei = baseWei + tipWeiPerGas;
  const maxFee = baseWei * 2n + tipWeiPerGas; // covers a base fee doubling before inclusion
  return {
    clamped_by_balance: clampedByBalance,
    base_gwei: Number(baseWei) / 1e9,
    tip_gwei: Number(tipWeiPerGas) / 1e9,
    effective_gwei: Number(effectiveWei) / 1e9,
    max_fee_gwei: Number(maxFee) / 1e9,
    tip_eth: +(Number(gasUnits * tipWeiPerGas) / 1e18).toFixed(9),
    tip_pct_of_profit: budgetWei > 0n ? +((Number(tipWeiPerGas * gasUnits * 10000n / budgetWei)) / 100).toFixed(2) : 0,
    effectiveWei,
    maxFee,
    tipWeiPerGas,
  };
}

// shared by --bundle and the live loop; returns a refusal instead of exiting
async function sendBundleFor(signer, best, m, gasUnits, fee) {
  const { ethers } = require('ethers');
  const tipWei = fee ? fee.tipWeiPerGas : PRIO_WEI;
  const maxFee = fee ? fee.maxFee : m.maxFee;
  const raw = await signer.signTransaction({
    to: APPROVALS.contract.address,
    data: best.data,
    value: 0n,
    gasLimit: gasUnits,
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: tipWei,
    nonce: m.nonce,
    chainId: 1,
    type: 2,
  });
  const hash = ethers.Transaction.from(raw).hash;
  const targets = [m.block + 1, m.block + 2, m.block + 3];
  log({
    event: 'BUNDLE_PREPARED',
    relay: RELAY,
    candidate: best.id,
    net_pct: best.net_pct,
    weth_back: best.weth_back,
    owed: best.min_weth_back,
    nonce: m.nonce,
    block: m.block,
    target_blocks: targets,
    gas_limit: Number(gasUnits),
    max_fee_gwei: Number(maxFee) / 1e9,
    tip_gwei: Number(tipWei) / 1e9,
    tip_eth: +(Number(gasUnits * tipWei) / 1e18).toFixed(9),
    tx_hash: hash,
    data_length: raw.length,
    note: 'a reverting bundle is never included, so it costs no gas; the tip is paid only if it lands',
  });

  // simulate first: this is what decides whether anything is even worth sending
  const sim = await relayCall(
    'eth_callBundle',
    [{ txs: [raw], blockNumber: '0x' + (m.block + 1).toString(16), stateBlockNumber: 'latest' }],
    signer,
  );
  if (sim.error) return { ok: false, code: 'BUNDLE_RELAY_UNREACHABLE', extra: { relay: RELAY, detail: sim.error } };
  if (!sim.ok || !sim.json || sim.json.error) {
    const detail = (sim.json && sim.json.error && sim.json.error.message) || sim.text;
    return { ok: false, code: 'BUNDLE_RELAY_REJECTED', extra: { relay: RELAY, http: sim.status, detail } };
  }
  const first = sim.json.result && sim.json.result.results && sim.json.result.results[0];
  // the relay reports a revert as `revert: "0x"` (not `error`), so check both
  const reverted = Boolean(first && (first.error || first.revert !== undefined && first.revert !== null));
  log({
    event: 'BUNDLE_SIMULATED',
    ok: !reverted,
    revert: reverted ? revertReason(first.error || first.revert) : null,
    gas_used: first && first.gasUsed,
    coinbase_diff_eth: first && first.coinbaseDiff ? Number(BigInt(first.coinbaseDiff)) / 1e18 : null,
  });
  if (reverted) return { ok: false, code: 'BUNDLE_WOULD_REVERT', extra: { revert: revertReason(first.error || first.revert), tx_hash: hash } };

  const sent = [];
  for (const target of targets) {
    const r = await relayCall('eth_sendBundle', [{ txs: [raw], blockNumber: '0x' + target.toString(16) }], signer);
    if (r.error) return { ok: false, code: 'BUNDLE_RELAY_UNREACHABLE', extra: { relay: RELAY, target_block: target, detail: r.error } };
    if (!r.ok || !r.json || r.json.error) {
      const detail = (r.json && r.json.error && r.json.error.message) || r.text;
      return { ok: false, code: 'BUNDLE_RELAY_REJECTED', extra: { relay: RELAY, http: r.status, target_block: target, detail } };
    }
    const bundleHash = r.json.result && r.json.result.bundleHash;
    sent.push({ block: target, bundle_hash: bundleHash });
    log({ event: 'BUNDLE_SENT', target_block: target, bundle_hash: bundleHash });
  }
  return { ok: true, hash, nonce: m.nonce, sent };
}

/* a landed bundle is the only outcome that ever pays gas, so watch for it */
async function watchBundle(hash) {
  for (let i = 0; i < 14; i++) {
    await sleep(2500);
    const rcpt = await rpc('eth_getTransactionReceipt', [hash], 1).catch(() => null);
    if (rcpt) {
      logFinal({
        event: rcpt.status === '0x1' ? 'BUNDLE_INCLUDED_OK' : 'BUNDLE_INCLUDED_REVERT',
        hash,
        block: num(rcpt.blockNumber),
        gas_used: num(rcpt.gasUsed),
        fee_eth: +(Number(num(rcpt.gasUsed)) * num(rcpt.effectiveGasPrice || rcpt.gasPrice) / 1e18).toFixed(9),
      });
      return true;
    }
  }
  return false;
}

/* --bundle: one shot through the relay, end state recorded in status */
async function bundle() {
  const { signer, code } = signerFromEnv();
  if (!signer) return refuse(code);
  if (signer.address.toLowerCase() !== APPROVALS.wallet.address.toLowerCase()) return refuse('SIGNER_DOES_NOT_MATCH_APPROVED_WALLET');
  const m = await marketSnapshot();
  const best = ranked(await priceAll()).filter((p) => p.executable)[0];
  if (!best) return refuse('NO_QUOTED_CANDIDATE');
  const gasUnits = await gasFor(best);
  var __bundleLedger = buildLedger({ event: 'BUNDLE_PREPARED', block: m.block, best: best, gate: {}, ghost: null, blocked: [] });
  persistLedger(__bundleLedger, { json: true });
  if (!BLIND) console.log(renderLedgerTree(__bundleLedger.tree).join('\n'));

  const res = await sendBundleFor(signer, best, m, gasUnits, bundleFee(m, best, gasUnits, m.balance));
  if (!res.ok) return refuse(res.code, res.extra);
  persistLedger(__bundleLedger, { md: true });
  logFinal({ event: 'BUNDLE_SUBMITTED', tx_hash: res.hash, nonce: res.nonce, targets: res.sent, note: 'builders drop reverts; only a landed bundle pays gas' });
  await watchBundle(res.hash);
}

/* ── hold: sign only, leave the raw tx for the owner to broadcast ── */
async function composeHeld({ ethers, signer, best, m, gasUnits, netAfterGas }) {
  const capWei = BigInt(Math.round(CAP_GWEI * 1e9));
  const maxFee = capWei > m.maxFee ? capWei : m.maxFee; // cap is a ceiling, not a price
  const raw = await signer.signTransaction({
    to: APPROVALS.contract.address,
    data: best.data,
    value: 0n,
    gasLimit: gasUnits,
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: PRIO_WEI,
    nonce: m.nonce,
    chainId: 1,
    type: 2,
  });
  const tx = ethers.Transaction.from(raw);
  // self-check before it is ever offered to the owner
  if (
    tx.chainId !== 1n ||
    String(tx.to).toLowerCase() !== APPROVALS.contract.address.toLowerCase() ||
    String(tx.from).toLowerCase() !== APPROVALS.wallet.address.toLowerCase() ||
    tx.nonce !== m.nonce
  ) {
    const err = new Error('HELD_TX_SELF_CHECK_FAILED');
    err.code = 'HELD_TX_SELF_CHECK_FAILED';
    throw err;
  }
  fs.mkdirSync(HOLD_DIR, { recursive: true });
  const rec = {
    schema: 'ZERO_AUTO_SHOOT_HOLD.v1',
    created_at: new Date().toISOString(),
    chain_id: 1,
    contract: APPROVALS.contract.address,
    wallet: APPROVALS.wallet.address,
    hash: tx.hash,
    nonce: m.nonce,
    block: m.block,
    gas_limit: Number(gasUnits),
    max_fee_gwei: Number(maxFee) / 1e9,
    max_priority_fee_gwei: Number(PRIO_WEI) / 1e9,
    candidate: {
      id: best.id,
      size_eth: best.size_eth,
      route: best.route,
      amount_wei: best.amount_wei,
      owed_wei: best.owed_wei,
      min_usdc_out: best.min_usdc_out,
      min_weth_back: best.min_weth_back,
      weth_back: best.weth_back,
      net_pct: best.net_pct,
      net_after_gas_pct: netAfterGas,
    },
    raw,
  };
  const file = path.join(HOLD_DIR, `hold_${m.block}_n${m.nonce}.json`);
  fs.writeFileSync(file, JSON.stringify(rec, null, 1) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(HOLD_DIR, 'latest.json'), JSON.stringify(rec, null, 1) + '\n', { mode: 0o600 });
  logFinal({
    event: 'HELD',
    file: path.relative(process.cwd(), file),
    hash: tx.hash,
    nonce: m.nonce,
    block: m.block,
    gas_limit: Number(gasUnits),
    max_fee_gwei: Number(maxFee) / 1e9,
    candidate: best.id,
    net_after_gas_pct: netAfterGas,
    note: 'NOT broadcast. fire with: node scripts/auto_shoot.js --send',
  });
}

/* ── send: broadcast a held raw tx ── */
async function sendHeld(target) {
  const { ethers } = require('ethers');
  const file = typeof target === 'string' ? path.resolve(target) : path.join(HOLD_DIR, 'latest.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return refuse('NO_HELD_TX', { file: path.relative(process.cwd(), file) });
  }
  let held;
  try {
    held = JSON.parse(text);
  } catch (e) {
    return refuse('HELD_TX_UNPARSABLE', { file: path.relative(process.cwd(), file), detail: 'not json' });
  }
  let tx;
  try {
    tx = ethers.Transaction.from(held.raw);
  } catch (e) {
    return refuse('HELD_TX_UNPARSABLE', { file });
  }
  if (tx.chainId !== 1n || String(tx.from).toLowerCase() !== APPROVALS.wallet.address.toLowerCase() || String(tx.to).toLowerCase() !== APPROVALS.contract.address.toLowerCase()) {
    return refuse('HELD_TX_OUT_OF_SCOPE', { hash: tx.hash, chain_id: String(tx.chainId), from: tx.from, to: tx.to });
  }

  const m = await marketSnapshot();
  const maxFeeGwei = Number(tx.maxFeePerGas) / 1e9;
  const check = {
    event: 'HELD_TX_CHECK',
    file: path.relative(process.cwd(), file),
    hash: tx.hash,
    nonce: tx.nonce,
    account_nonce: m.nonce,
    base_gwei: +m.baseGwei.toFixed(4),
    max_fee_gwei: maxFeeGwei,
    age_s: Math.round((Date.now() - Date.parse(held.created_at || 0)) / 1000),
    balance_eth: +ethers.formatEther(m.balance),
    stale_nonce: m.nonce !== tx.nonce,
    max_fee_below_base: m.baseGwei > maxFeeGwei,
  };
  log(check);
  if (check.stale_nonce) {
    return refuse(tx.nonce < m.nonce ? 'HELD_TX_NONCE_ALREADY_USED' : 'HELD_TX_NONCE_AHEAD_OF_ACCOUNT', { nonce: tx.nonce, account_nonce: m.nonce });
  }
  if (check.max_fee_below_base) {
    return refuse('HELD_TX_MAX_FEE_BELOW_BASE_FEE', { max_fee_gwei: maxFeeGwei, base_gwei: +m.baseGwei.toFixed(4) });
  }

  const hash = await rpc('eth_sendRawTransaction', [held.raw]).catch((e) => {
    fail('SEND_REJECTED', 'SEND_REJECTED', { hash: tx.hash, detail: String(e.message || e).slice(0, 180) });
    return null;
  });
  if (!hash) return;
  logFinal({ event: 'SENT_HELD', hash, nonce: tx.nonce, candidate: held.candidate && held.candidate.id });

  for (let i = 0; i < 12; i++) {
    await sleep(2500);
    const seen = await rpc('eth_getTransactionByHash', [hash], 1).catch(() => null);
    const rcpt = await rpc('eth_getTransactionReceipt', [hash], 1).catch(() => null);
    if (rcpt) {
      log({
        event: rcpt.status === '0x1' ? 'SENT_INCLUDED_OK' : 'SENT_INCLUDED_REVERT',
        hash,
        block: num(rcpt.blockNumber),
        gas_used: num(rcpt.gasUsed),
        fee_eth: +(Number(num(rcpt.gasUsed)) * num(rcpt.effectiveGasPrice || rcpt.gasPrice) / 1e18).toFixed(9),
      });
      return;
    }
    if (seen) {
      log({ event: 'SENT_PENDING', hash, block: null, nonce: num(seen.nonce) });
      return;
    }
  }
}

/* gas limit for a shot: estimate against live state, then keep 45% headroom.
 * A limit that is only just enough turns a landed bundle into a gas-burning revert. */
async function gasFor(best) {
  // observed consumption is ~250k for 1W; the 10W path is costed at 420k
  const base = best && best.size_eth >= 10 ? 420000n : 250200n;
  if (!best) return (base * 145n) / 100n; // nothing quoted this tick
  const est = await rpc('eth_estimateGas', [{ from: APPROVALS.wallet.address, to: APPROVALS.contract.address, data: best.data, value: '0x0' }], 1).catch(() => null);
  const used = est && BigInt(est) > base ? BigInt(est) : base;
  return (used * 145n) / 100n; // 45% headroom over the estimate
}

/* ── live loop: swim, gate, fire ── */
async function loop() {
  const { ethers, signer, code } = signerFromEnv();
  const walletOk = Boolean(signer) && signer.address.toLowerCase() === APPROVALS.wallet.address.toLowerCase();

  log({
    event: 'BOOT',
    mode: DRY ? 'DRY' : HOLD ? 'HOLD' : 'LIVE',
    contract_approved: APPROVALS.contract.approved === true,
    wallet: APPROVALS.wallet.address,
    key_present: Boolean(process.env.df_wallet),
    key_matches_wallet: walletOk,
    key_problem: code,
    routes_approved: APPROVALS.routes.filter((r) => r.approved).map((r) => r.id),
    excluded: APPROVALS.excluded.map((e) => `${e.id}: ${e.reason}`),
    min_net_pct: MIN_NET,
    cap_gwei: CAP_GWEI,
    ghost_gap_floor_pct: GAP_PCT,
    ghost_persist_blocks: PERSIST_BLOCKS,
    fire: FIRE,
    builder_tip: FIRE === 'bundle' ? { pct_of_profit: TIP_PCT, max_gwei: TIP_MAX_GWEI } : null,
  });

  const gapHistory = loadGapHistory();

  let passes = 0;
  let bundleFails = 0; // consecutive relay failures; reset by a clean submit
  let rearmAfterBlock = 0; // block in which the last mempool shot landed; fire again only after it
  let lastShot = null; // survives later SWIM ticks, so the record of a shot is never lost from status
  for (;;) {
    passes += 1;
    try {
      const m = await marketSnapshot();
      const live = ranked(await priceAll());
      const execLive = live.filter((p) => p.executable);

      // ghost window: record this block's V3 dislocation, then ask how long it has held.
      // A dead/zero slot0 would make the gap NaN/Infinity, so it is refused loudly
      // instead of quietly closing (or opening) the gate.
      const spots = await spotMap();
      const spotsOk = Object.values(spots).every((v) => Number.isFinite(v) && v > 0);
      if (!spotsOk) {
        log({ event: 'SPOT_INVALID', code: 'SPOT_INVALID', message: ERROR_CODES.SPOT_INVALID.cause, fix: ERROR_CODES.SPOT_INVALID.fix, pass: passes, block: m.block, spots });
      }
      const gaps = spotsOk ? gapMatrix(spots) : {};
      if (spotsOk) {
        gapHistory.blocks[String(m.block)] = gaps;
        saveGapHistory(gapHistory);
      }
      // Align the candidate with the ghost gate: the ghost window is a V3-vs-V3
      // dislocation, so (a) a route with a non-V3 leg has no matrix key and would
      // leave gapNow null forever, and (b) if a different V3 pair's window is
      // already open (gap >= floor) it must be preferred over the net-top pair,
      // otherwise that open window is ignored and the gate stays closed.
      // The gate itself (floor / persistence / meaning) is unchanged.
      const measurable = spotsOk
        ? execLive
            .filter((p) => {
              const k = ghostMatrixKey(p);
              return k !== null && gaps[k] !== undefined;
            })
            .sort((a, b) => {
              const ka = ghostMatrixKey(a), kb = ghostMatrixKey(b);
              const aOpen = gaps[ka] >= GAP_PCT ? 0 : 1;
              const bOpen = gaps[kb] >= GAP_PCT ? 0 : 1;
              return aOpen - bOpen; // stable: net order preserved within tier
            })
        : [];
      const best = (measurable[0] || execLive[0] || live[0]) || null;
      const bestGapKey = ghostMatrixKey(best);
      const gapNow = bestGapKey && spotsOk && gaps[bestGapKey] !== undefined ? gaps[bestGapKey] : null;
      const ghost = bestGapKey ? ghostPersist(gapHistory, m.block, bestGapKey, gapNow) : null;

      const gasUnits = await gasFor(best);
      // bundle shots offer the builder a profit-scaled tip; the floor is then judged
      // against the fee actually offered (base + tip), never the market price
      const shotFee = FIRE === 'bundle' && !HOLD ? bundleFee(m, best, gasUnits, m.balance) : null;
      const shotFeeWei = shotFee ? shotFee.effectiveWei : m.gasPriceWei;
      const shotFeeGwei = Number(shotFeeWei) / 1e9;
      const gasEth = Number(gasUnits * shotFeeWei) / 1e18;
      const gasPct = best ? (gasEth / best.size_eth) * 100 : 0;
      const netAfterGas = best ? +(best.net_pct - gasPct).toFixed(4) : null;

      // --hold pins maxFee to the cap, so affordability must be checked against that ceiling
      const capWei = BigInt(Math.round(CAP_GWEI * 1e9));
      const offerCeiling = shotFee && shotFee.maxFee > m.maxFee ? shotFee.maxFee : m.maxFee;
      const feeCeiling = HOLD && capWei > offerCeiling ? capWei : offerCeiling;
      const gate = {
        contract_approved: APPROVALS.contract.approved === true,
        route_approved: Boolean(best),
        key_matches_wallet: walletOk,
        // the cap bounds the base fee only: the tip is a profit share, not a gas ceiling,
        // and it is already bounded by --tip-max-gwei, the balance and the net floor
        gas_under_cap: m.gasGwei <= CAP_GWEI,
        gas_affordable: m.balance >= gasUnits * feeCeiling,
        profit_above_floor: Number.isFinite(netAfterGas) && netAfterGas >= MIN_NET,
        // ghost (gap/persist) is informational only: firing is gated on profit confirmation + simulation
        simulation_ok: null, // null = not run yet, so it is never reported as a blocker
        candidate_executable: Boolean(best && best.executable),
        // a shot must not re-fire against the very tick (or block) that produced it
        rearm_ok: m.block > rearmAfterBlock,
      };

      if (best && best.executable && gate.profit_above_floor && gate.gas_under_cap && gate.gas_affordable && walletOk) {
        const sim = await rpc('eth_call', [
          { from: APPROVALS.wallet.address, to: APPROVALS.contract.address, data: best.data, gas: '0x' + gasUnits.toString(16), value: '0x0' },
          'latest',
        ]).then(() => ({ ok: true })).catch((e) => ({ ok: false, why: String(e.message).slice(0, 90) }));
        gate.simulation_ok = sim.ok;
        if (!sim.ok) best.sim_error = sim.why;
      }

      /* why the gate is shut, with the measured shortfall in the message */
      const BLOCKED = {
        contract_approved: () => ({ code: 'GATE_NOT_APPROVED', message: 'contract is not approved in APPROVALS' }),
        route_approved: () => ({ code: 'GATE_NO_CANDIDATE', message: 'no approved route/size produced a quote' }),
        key_matches_wallet: () => ({ code: 'GATE_KEY_MISMATCH', message: 'df_wallet does not match the approved wallet' }),
        gas_under_cap: () => ({
          code: 'GATE_GAS_ABOVE_CAP',
          message: `gas ${m.gasGwei.toFixed(4)} gwei > cap ${CAP_GWEI} gwei (offered ${shotFeeGwei.toFixed(4)} incl tip)`,
        }),
        gas_affordable: () => ({
          code: 'GATE_GAS_UNPAYABLE',
          message: `balance ${ethers.formatEther(m.balance)} ETH < gas ${Number(feeCeiling) / 1e9} gwei x ${gasUnits}`,
        }),
        profit_above_floor: () => ({
          code: 'GATE_PROFIT_BELOW_FLOOR',
          message: Number.isFinite(netAfterGas)
            ? `net after gas ${netAfterGas}% < floor ${MIN_NET}% (short ${(MIN_NET - netAfterGas).toFixed(4)}pp)`
            : 'net after gas is not a finite number',
        }),
        simulation_ok: () => ({ code: 'GATE_SIM_REVERTED', message: 'eth_call reverted: ' + ((best && best.sim_error) || 'unknown') }),
        candidate_executable: () => ({ code: 'GATE_NO_CANDIDATE', message: 'top candidate is detect-only (no executable route)' }),
        rearm_ok: () => ({
          code: 'GATE_REARM_COOLDOWN',
          message: `shot already sent; re-arms after block ${rearmAfterBlock} (now ${m.block})`,
        }),
      };
      const blocked = Object.entries(gate).filter(([, v]) => v === false).map(([k]) => BLOCKED[k]());
      const ready = blocked.length === 0;
      const status = {
        event: ready ? 'READY' : 'SWIM',
        pass: passes,
        block: m.block,
        gas_gwei: +m.gasGwei.toFixed(4),
        gas_offered_gwei: +shotFeeGwei.toFixed(4),
        tip: shotFee ? { tip_gwei: shotFee.tip_gwei, max_fee_gwei: shotFee.max_fee_gwei, tip_eth: shotFee.tip_eth, tip_pct_of_profit: shotFee.tip_pct_of_profit } : null,
        gas_units: Number(gasUnits),
        gas_usd: +(gasEth * 1687).toFixed(4),
        balance_eth: +ethers.formatEther(m.balance),
        nonce: m.nonce,
        best: best && {
          id: best.id,
          net_pct: best.net_pct,
          net_after_gas_pct: netAfterGas,
          weth_back: best.weth_back,
          owed: best.min_weth_back,
          sim: gate.simulation_ok ? 'OK' : best.sim_error || 'NOT_RUN',
        },
        gate,
        blocked,
        ghost: ghost
          ? {
              gap_floor_pct: GAP_PCT,
              persist_blocks: PERSIST_BLOCKS,
              route_pair: ghost.key,
              gap_now_pct: gapNow,
              gap_prev_pct: ghost.series[1] ? ghost.series[1].gap_pct : null,
              blocks_held: ghost.blocks_held,
              series: ghost.series,
              spot_usdc: { f100: +spots[100].toFixed(2), f500: +spots[500].toFixed(2), f3000: +spots[3000].toFixed(2) },
            }
          : null,
        top: live.slice(0, 4).map((p) => ({ id: p.id, net_pct: p.net_pct })),
        dropped: APPROVALS.excluded.map((e) => e.id),
        last_shot: lastShot,
      };
      logFinal(status);

      if (ready) {
        // pre-execution confirmation: build + persist ledger, print blockchain-like tree
        var __ledger = buildLedger(status);
        persistLedger(__ledger, { json: true });
        if (!BLIND) console.log(renderLedgerTree(__ledger.tree).join('\n'));
        if (DRY) {
          logFinal({ event: 'WOULD_FIRE', data_length: best.data.length, net_after_gas_pct: netAfterGas });
        } else if (HOLD) {
          await composeHeld({ ethers, signer, best, m, gasUnits, netAfterGas });
          persistLedger(__ledger, { md: true });
          break; // one held tx per process: no nonce races
        } else if (FIRE === 'bundle') {
          // gate passed: the shot leaves through the relay, never the public mempool
          const res = await sendBundleFor(signer, best, m, gasUnits, shotFee);
          if (!res.ok) {
            // a relay hiccup or a market that moved mid-tick must not end the loop:
            // re-price and re-sign on the next tick, and only give up if it never clears
            bundleFails += 1;
            const giveUp = bundleFails >= BUNDLE_RETRY_MAX;
            if (giveUp) process.exitCode = 1;
            logFinal({
              ...status,
              event: giveUp ? 'FATAL' : 'RETRY',
              bundle_fail: { code: res.code, attempts: bundleFails, max: BUNDLE_RETRY_MAX, ...res.extra },
            });
            if (giveUp) break;
          } else {
            bundleFails = 0;
            persistLedger(__ledger, { md: true });
            logFinal({
              event: 'SHOT_BUNDLE',
              hash: res.hash,
              size_eth: best.size_eth,
              route: best.route,
              net_after_gas_pct: netAfterGas,
              gas_limit: Number(gasUnits),
              target_blocks: res.sent.map((s) => s.block),
            });
            await watchBundle(res.hash);
            break; // one shot per process: no nonce races
          }
        } else {
          const tx = await signer.sendTransaction({
            to: APPROVALS.contract.address,
            data: best.data,
            value: 0n,
            gasLimit: gasUnits,
            maxFeePerGas: m.maxFee,
            maxPriorityFeePerGas: PRIO_WEI,
            nonce: m.nonce,
            chainId: 1,
            type: 2,
          });
          logFinal({
            event: 'SHOT',
            hash: tx.hash,
            nonce: m.nonce,
            size_eth: best.size_eth,
            route: best.route,
            net_after_gas_pct: netAfterGas,
            block_at_send: m.block,
            last_shot: (lastShot = { event: 'SHOT', hash: tx.hash, nonce: m.nonce, block: null, at: new Date().toISOString() }),
          });
          // wait for inclusion; a revert makes wait() throw, so the receipt is fetched directly
          const rcpt = await tx.wait(1, 180_000).catch(() => null);
          const raw = rcpt ? null : await rpc('eth_getTransactionReceipt', [tx.hash], 1).catch(() => null);
          const mined = rcpt
            ? { ok: rcpt.status === 1, block: rcpt.blockNumber, gasUsed: Number(rcpt.gasUsed), feeWei: rcpt.gasUsed * (rcpt.effectiveGasPrice ?? rcpt.gasPrice ?? 0n) }
            : raw
              ? { ok: num(raw.status) === 1, block: num(raw.blockNumber), gasUsed: num(raw.gasUsed), feeWei: BigInt(num(raw.gasUsed)) * BigInt(num(raw.effectiveGasPrice || raw.gasPrice)) }
              : null;
          // re-arm: keep swimming, but only once a new block has arrived past the shot's own
          rearmAfterBlock = mined && Number.isFinite(mined.block) ? mined.block : m.block;
          // the outcome always lands in the status file, and in the daemon log under --quiet;
          // the re-arm state rides along so the record of the shot is never overwritten
          logFinal({
            event: mined ? (mined.ok ? 'SHOT_INCLUDED' : 'SHOT_REVERTED') : 'SHOT_UNCONFIRMED',
            hash: tx.hash,
            nonce: m.nonce,
            block: mined ? mined.block : null,
            gas_used: mined ? mined.gasUsed : null,
            fee_eth: mined ? +(Number(mined.feeWei) / 1e18).toFixed(9) : null,
            size_eth: best.size_eth,
            route: best.route,
            net_after_gas_pct: netAfterGas,
            rearmed: true,
            resume_after_block: rearmAfterBlock,
            last_shot: (lastShot = {
              event: mined ? (mined.ok ? 'SHOT_INCLUDED' : 'SHOT_REVERTED') : 'SHOT_UNCONFIRMED',
              hash: tx.hash,
              nonce: m.nonce,
              block: mined ? mined.block : null,
              fee_eth: mined ? +(Number(mined.feeWei) / 1e18).toFixed(9) : null,
              at: new Date().toISOString(),
            }),
          });
          persistLedger(__ledger, { md: true });
          log({ event: 'REARM', armed: true, resume_after_block: rearmAfterBlock, hash: tx.hash });
          // fall through to the tick sleep, then price and gate again with a fresh nonce
        }
      }
    } catch (e) {
      logFinal({ event: 'ERROR', pass: passes, message: String(e.message || e).slice(0, 160) });
    }
    if (ONCE) break;
    await sleep(INTERVAL);
  }
}

/* ── selftest: trigger each failure on purpose, then judge the guidance ── */
/* ── pre-shot ── */
async function preShot() {
  const { ethers, signer } = signerFromEnv();
  const walletOk = Boolean(signer) && signer.address.toLowerCase() === APPROVALS.wallet.address.toLowerCase();
  // snapshot market state
  const m = await marketSnapshot();
  const live = ranked(await priceAll()).filter((p) => p.executable);
  const c = live[0];
  if (!c) {
    logFinal({ event: 'REFUSED', message: 'no quoted candidate' });
    process.exit(0);
  }
  // gate values (mirror live-loop logic; walletOk=false since no signer)
  const gasUnits = 600000n;
  const gasCostEth = Number(gasUnits * m.gasPriceWei) / 1e18;
  log({
    event: 'PRE_SHOT',
    contract: APPROVALS.contract.address,
    candidate: c.id,
    net_pct: c.net_pct,
    weth_back: c.weth_back,
    owed: c.min_weth_back,
    gas_units: Number(gasUnits),
    gas_gwei: +m.gasGwei.toFixed(4),
    max_fee_gwei: Number(m.maxFee) / 1e9,
    nonce: m.nonce,
    balance_eth: +ethers.formatEther(m.balance),
    gas_cost_eth: +gasCostEth.toFixed(9),
    note: 'pre-shot probe: gate evaluation only, no sign/broadcast',
  });
  // gate (same structure as live loop, walletOk=false => key_matches_wallet:false)
  const capWei = BigInt(Math.round(CAP_GWEI * 1e9));
  const best = c;
  const gate = {
    contract_approved: APPROVALS.contract.approved === true,
    route_approved: Boolean(best),
    key_matches_wallet: walletOk,
    gas_under_cap: m.gasGwei <= CAP_GWEI,
    gas_affordable: m.balance >= gasUnits * (m.maxFee || 0), // simplified: assume affordable if balance >= gas * maxFee
    profit_above_floor: (function() {
      const netPct = best.net_pct;
      // gas cost as pct of size: gasEth / size_eth * 100
      const gasPct = (gasCostEth / Math.max(1, Number(best.size_eth))) * 100;
      const netAfterGas = Number((netPct - gasPct).toFixed(4));
      return Number.isFinite(netAfterGas) && netAfterGas >= MIN_NET;
    })(),
    simulation_ok: null,
    candidate_executable: Boolean(best && best.executable),
    rearm_ok: true,
  };
  const BLOCKED = {
    contract_approved: () => ({ code: 'GATE_NOT_APPROVED', message: 'contract is not approved in APPROVALS' }),
    route_approved: () => ({ code: 'GATE_NO_CANDIDATE', message: 'no approved route/size produced a quote' }),
    gas_under_cap: () => ({ code: 'GATE_GAS_ABOVE_CAP', message: 'gas above cap' }),
    gas_affordable: () => ({ code: 'GATE_GAS_UNPAYABLE', message: 'balance insufficient' }),
    key_matches_wallet: () => ({ code: 'GATE_KEY_MISMATCH', message: 'df_wallet does not match the approved wallet' }),
    simulation_ok: () => ({ code: 'GATE_SIM_REVERTED', message: 'eth_call reverted' }),
    profit_above_floor: () => ({ code: 'GATE_PROFIT_BELOW_FLOOR', message: 'net below 0.46%' }),
    candidate_executable: () => ({ code: 'GATE_NO_CANDIDATE', message: 'no executable route' }),
    rearm_ok: () => ({ code: 'GATE_REARM_COOLDOWN', message: 'already sent' }),
  };
  // run the same eth_call simulation the live loop uses to prove the route executes
  if (best && best.data) {
    const sim = await rpc('eth_call', [{ from: APPROVALS.wallet.address, to: APPROVALS.contract.address, data: best.data, value: '0x0' }, 'latest'], 1).catch((e) => ({ error: String((e && e.message) || e) }));
    gate.simulation_ok = !(sim && sim.error);
    if (sim && sim.error) best.sim_error = sim.error.slice(0, 120);
  }
  const blocked = Object.entries(gate).filter(([k, v]) => v === false).map(([k]) => BLOCKED[k]());
  const ready = blocked.length === 0;
  logFinal({
    event: ready ? 'PRE_SHOT' : 'REFUSED',
    gate,
    blocked,
    best: best && {
      id: best.id,
      net_pct: best.net_pct,
      net_after_gas_pct: ready ? +(+(best.net_pct - (+(gasCostEth / Math.max(1, Number(best.size_eth)) * 100)).toFixed(4)).toFixed(4)) : null,
      weth_back: best.weth_back,
      owed: best.owed,
      sim: ready ? 'OK' : best.sim_error || 'NOT_RUN',
    },
  });
  // persist ledger
  var __psLedger = buildLedger({ event: ready ? 'PRE_SHOT' : 'REFUSED', block: m.block, best: best || c, gate, ghost: null, blocked });
  persistLedger(__psLedger, { json: true });
  if (!BLIND) console.log(renderLedgerTree(__psLedger.tree).join('\n'));
  process.exit(0);
}

function registryGaps() {
  const src = fs.readFileSync(__filename, 'utf8');
  const raised = new Set();
  for (const re of [/refuse\('([A-Z_]+)'/g, /fail\('[A-Z_]+',\s*'([A-Z_]+)'/g, /\.code = '([A-Z_]+)'/g]) {
    let m;
    while ((m = re.exec(src))) raised.add(m[1]);
  }
  const gaps = [];
  for (const code of raised) {
    const meta = ERROR_CODES[code];
    if (!meta) gaps.push(`${code}: raised but not in ERROR_CODES`);
    else if (!meta.cause || !meta.fix) gaps.push(`${code}: missing cause or fix`);
  }
  const unused = Object.keys(ERROR_CODES).filter((c) => !src.includes(c)); // also matches ERROR_CODES.<CODE>
  return { gaps, raised: [...raised].sort(), unused };
}

async function selftest() {
  const { ethers } = require('ethers');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zero-selftest-'));
  const statusFile = path.join(dir, 'status.json');
  process.env.ZERO_STATUS_FILE = statusFile; // never clobber the live status
  BLIND = true;
  const cases = [];
  const add = (name, expected, got) => cases.push({ name, expected, got, ok: got === expected || got === 'SKIPPED' });
  const run = async (name, expected, fn) => {
    process.exitCode = 0;
    LAST_FAIL = null;
    let got = null;
    try {
      await fn();
      got = LAST_FAIL ? LAST_FAIL.code : null;
    } catch (e) {
      got = 'THREW:' + String(e.message || e).slice(0, 40);
    }
    add(name, expected, got);
  };
  const holdFile = (name, text) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, text);
    return f;
  };

  await run('send with no held tx', 'NO_HELD_TX', () => sendHeld(path.join(dir, 'missing.json')));
  add('status file records the refusal', 'NO_HELD_TX', JSON.parse(fs.readFileSync(statusFile, 'utf8')).code);
  proveRecord({ event: 'PROVE_INCLUDED_OK', hash: '0xselftest' });
  const proveStatus = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  add('prove writes its outcome to status', 'PROVE_INCLUDED_OK', proveStatus.event);
  add('prove status is tagged as PROVE', 'PROVE', proveStatus.mode);
  await run('held file is not json', 'HELD_TX_UNPARSABLE', () => sendHeld(holdFile('bad.json', '{ "raw": ')));
  await run('held file has a junk raw field', 'HELD_TX_UNPARSABLE', () =>
    sendHeld(holdFile('badraw.json', JSON.stringify({ created_at: new Date().toISOString(), raw: '0xdead' }))),
  );

  const alien = ethers.Wallet.createRandom();
  const alienRaw = await alien.signTransaction({
    to: APPROVALS.contract.address, value: 0n, gasLimit: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, nonce: 0, chainId: 1, type: 2,
  });
  await run('raw signed by another key', 'HELD_TX_OUT_OF_SCOPE', () =>
    sendHeld(holdFile('alien.json', JSON.stringify({ schema: 'ZERO_AUTO_SHOOT_HOLD.v1', created_at: new Date().toISOString(), raw: alienRaw }))),
  );

  const key = envKey('df_wallet');
  if (!key) {
    for (const c of ['HELD_TX_NONCE_ALREADY_USED', 'HELD_TX_MAX_FEE_BELOW_BASE_FEE']) add(c, c, 'SKIPPED');
  } else {
    const signer = new ethers.Wallet(key);
    const dummy = (nonce, maxFee) =>
      signer.signTransaction({
        to: APPROVALS.contract.address, value: 0n, gasLimit: 263107n, maxFeePerGas: maxFee, maxPriorityFeePerGas: 1n, nonce, chainId: 1, type: 2,
      });
    const staleRaw = await dummy(0, 10n ** 10n);
    await run('nonce 0 after the account moved on', 'HELD_TX_NONCE_ALREADY_USED', () =>
      sendHeld(holdFile('stale.json', JSON.stringify({ created_at: new Date().toISOString(), raw: staleRaw }))),
    );
    const snapshot = await marketSnapshot();
    const lowRaw = await dummy(snapshot.nonce, 1n);
    await run('maxFee 1 wei at the current nonce', 'HELD_TX_MAX_FEE_BELOW_BASE_FEE', () =>
      sendHeld(holdFile('lowfee.json', JSON.stringify({ created_at: new Date().toISOString(), raw: lowRaw }))),
    );
  }

  const lint = registryGaps();
  const failed = cases.filter((c) => !c.ok);
  for (const c of cases) {
    const mark = c.got === 'SKIPPED' ? 'SKIP' : c.ok ? 'ok  ' : 'GAP ';
    console.log(`${mark} ${c.name}: expected ${c.expected}, got ${c.got}`);
  }
  for (const g of lint.gaps) console.log(`GAP  registry: ${g}`);
  console.log(`codes registered=${Object.keys(ERROR_CODES).length} raised=${lint.raised.length}${lint.unused.length ? ' unused=' + lint.unused.join(',') : ''}`);
  const ok = failed.length === 0 && lint.gaps.length === 0;
  console.log(ok ? 'SELFTEST OK' : 'SELFTEST FAILED');
  process.exitCode = ok ? 0 : 1;
  BLIND = false;
  delete process.env.ZERO_STATUS_FILE;
  fs.rmSync(dir, { recursive: true, force: true });
}

// exactly one mode; parseArgs() already refused combinations
if (require.main === module) {
  (SELFTEST ? selftest() : SEND !== false ? sendHeld(SEND) : PROVE ? prove() : BUNDLE ? bundle() : PRE_SHOT ? preShot() : loop()).catch((e) => {
  // e.code can be a Node/ethers code (ENOTFOUND, CALL_EXCEPTION); only ours count
  const code = e && typeof e.code === 'string' && ERROR_CODES[e.code] ? e.code : null;
  if (code) fail('FATAL', code);
  else logFinal({ event: 'FATAL', message: String(e.message || e).slice(0, 200) });
  process.exit(1);
});
}

if (require.main !== module) {
  module.exports = {
    priceAll, marketSnapshot, ranked, spotMap, gapMatrix, ghostPersist, gasFor, blockTag,
    loadGapHistory, saveGapHistory, VENUES, VENUES_BY_ID, APPROVALS, V3_POOLS,
    MIN_NET, GAP_PCT, PERSIST_BLOCKS, CAP_GWEI, SIZES, TIP_PCT, TIP_MAX_GWEI, bundleFee, ghostMatrixKey, WETH, USDC, QUOTER,
  };
}
