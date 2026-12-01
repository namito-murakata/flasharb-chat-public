#!/usr/bin/env node
'use strict';
/* rpc_etherscan_shim.js — run a local JSON-RPC endpoint backed by the Etherscan
 * V2 proxy API. Etherscan keeps full archive state for eth_call (verified back
 * >1,000,000 blocks) but is limited to 3 requests/second and is not JSON-RPC, so
 * this shim translates and paces requests.
 *
 *   ETH_API=<key> node scripts/rpc_etherscan_shim.js [--port 8547] [--rps 2.5]
 *   ETH_RPC=http://127.0.0.1:8547 node scripts/replay_blocks.js --from <b> --to <b>
 *
 * Read-only by design: eth_sendRawTransaction is refused, never forwarded.
 * GET /__stats returns counters (requests, cache hits, errors).
 */
const http = require('http');

const KEY = (process.env.ETH_API || '').trim().replace(/^["']|["']$/g, '');
const FALLBACK = (process.env.SHIM_FALLBACK_RPC || 'https://ethereum-rpc.publicnode.com').trim();
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v === undefined ? dflt : v;
};
const PORT = Number(opt('port', process.env.SHIM_PORT || 8547));
const RPS = Number(opt('rps', process.env.SHIM_RPS || 2.5));
const MIN_GAP = Math.ceil(1000 / RPS);
const ES = 'https://api.etherscan.io/v2/api';

if (!KEY) {
  console.error('rpc_etherscan_shim: ETH_API is not set');
  process.exit(2);
}

const stats = { started: Date.now(), requests: 0, cacheHits: 0, errors: 0, upstream: 0, fallback: 0 };
const cache = new Map();

let queue = Promise.resolve();
let lastAt = 0;
const paced = (fn) =>
  (queue = queue.then(async () => {
    const wait = lastAt + MIN_GAP - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
    return fn();
  }));

/* JSON-RPC method → Etherscan proxy action + query params */
function toEtherscan(method, p) {
  switch (method) {
    case 'eth_blockNumber':
      return { action: 'eth_blockNumber' };
    case 'eth_gasPrice':
      return { action: 'eth_gasPrice' };
    case 'eth_getBlockByNumber':
      return { action: 'eth_getBlockByNumber', tag: p[0], boolean: String(Boolean(p[1])) };
    case 'eth_getTransactionCount':
      // etherscan rejects 'pending'; replay only needs a number, so fall back to latest
      return { action: 'eth_getTransactionCount', address: p[0], tag: /^0x[0-9a-f]+$/i.test(p[1] || '') ? p[1] : 'latest' };
    case 'eth_getCode':
      return { action: 'eth_getCode', address: p[0], tag: p[1] || 'latest' };
    case 'eth_getStorageAt':
      return { action: 'eth_getStorageAt', address: p[0], position: p[1], tag: p[2] || 'latest' };
    case 'eth_getTransactionReceipt':
      return { action: 'eth_getTransactionReceipt', txhash: p[0] };
    case 'eth_estimateGas':
      return { action: 'eth_estimateGas', to: p[0].to, data: p[0].data || '0x', value: p[0].value, gas: p[0].gas, gasPrice: p[0].gasPrice, from: p[0].from };
    case 'eth_call': {
      const t = p[0] || {};
      const q = { action: 'eth_call', to: t.to, data: t.data || '0x', tag: p[1] || 'latest' };
      if (t.from) q.from = t.from;
      return q;
    }
    default:
      return null;
  }
}

async function upstream(q) {
  const body = new URLSearchParams({ chainid: '1', module: 'proxy', apikey: KEY, ...q });
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(ES, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(30000),
    });
    const text = (await r.text()).trim();
    let j;
    try { j = JSON.parse(text); } catch (_) { j = null; }
    const apiErr = j && j.status === '0' ? String(j.result || j.message || '') : '';
    if (/rate limit/i.test(apiErr)) {
      stats.errors += 1;
      await new Promise((res) => setTimeout(res, 500 * (attempt + 1)));
      continue;
    }
    return { j, text };
  }
  return { j: null, text: 'shim: etherscan rate limit persisted' };
}

/* methods Etherscan does not expose: hand to a normal node (read-only, unfiltered) */
async function viaFallback(method, params) {
  stats.fallback += 1;
  const r = await fetch(FALLBACK, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  return r.json();
}

async function handleOne(req) {
  stats.requests += 1;
  const { id = null, method, params = [] } = req || {};
  if (!method) return { jsonrpc: '2.0', id, error: { code: -32600, message: 'invalid request' } };
  if (method === 'eth_sendRawTransaction' || method === 'eth_sendTransaction') {
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'shim is read-only' } };
  }
  if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: '0x1' };
  if (method === 'eth_getBalance') {
    try { return await viaFallback(method, params); } catch (e) { return { jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message || e) } }; }
  }

  const q = toEtherscan(method, params);
  if (!q) {
    try { return await viaFallback(method, params); } catch (e) { return { jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message || e) } }; }
  }

  const tag = q.tag || q.position;
  const cacheable = typeof tag === 'string' && /^0x[0-9a-f]+$/i.test(tag);
  const ck = cacheable ? method + ':' + JSON.stringify(q) : null;
  if (ck && cache.has(ck)) {
    stats.cacheHits += 1;
    return { jsonrpc: '2.0', id, result: cache.get(ck) };
  }

  const { j, text } = await paced(() => upstream(q));
  if (!j) return { jsonrpc: '2.0', id, error: { code: -32603, message: text.slice(0, 160) } };
  if (j.jsonrpc && 'result' in j) {
    if (ck) cache.set(ck, j.result);
    return { jsonrpc: '2.0', id, result: j.result };
  }
  if (j.error) return { jsonrpc: '2.0', id, error: j.error };
  const msg = String(j.result || j.message || text).slice(0, 200);
  stats.errors += 1;
  return { jsonrpc: '2.0', id, error: { code: -32000, message: msg } };
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/__stats') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...stats, cache_entries: cache.size }));
    return;
  }
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', async () => {
    let out;
    try {
      const body = JSON.parse(raw);
      out = Array.isArray(body) ? await Promise.all(body.map(handleOne)) : await handleOne(body);
    } catch (e) {
      out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(e.message || e) } };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(JSON.stringify({ event: 'SHIM_READY', url: `http://127.0.0.1:${PORT}`, rps: RPS, fallback: FALLBACK }));
});

process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
