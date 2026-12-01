#!/usr/bin/env node
'use strict';
/* GMAIL_CLI.v1 — READ_ONLY terminal mail over the Gmail REST API (v1).
 *
 * This tool only reads. The only non-GET request it can make is the OAuth2
 * token exchange, which turns a refresh token into a short-lived access token.
 * Sending, replying, forwarding, deleting, trashing, archiving, moving,
 * labelling and drafts are NOT implemented; those verbs are refused by name
 * instead of being silently ignored.
 *
 * Credentials are environment-only (never written to disk, never printed):
 *   GMAIL_CLIENT_ID + GMAIL_CLIENT_SECRET + GMAIL_REFRESH_TOKEN
 *   or GMAIL_ACCESS_TOKEN for an already minted, short-lived token.
 *
 * Every successful read appends ONE hash-chained receipt to the existing
 * ZERO_LEDGER facility at .tmp/ledger/gmail/ — the same keccak256
 * node/prev_root chain that scripts/auto_shoot.js writes. Receipts hold ids,
 * counts and digests only: no bodies, no headers, no credentials.
 *
 * Output is native JSON (--json), NDJSON (--ndjson) or a readable table.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');

const SCHEMA = 'GMAIL_CLI.v1';
const MESSAGE_SCHEMA = 'GMAIL_CLI_MESSAGE.v1';
const LEDGER_SCHEMA = 'ZERO_LEDGER.v1';
const API_DEFAULT = 'https://gmail.googleapis.com/gmail/v1';
const TOKEN_DEFAULT = 'https://oauth2.googleapis.com/token';
const LEDGER_DIR = path.join(__dirname, '..', '.tmp', 'ledger', 'gmail');
const LEDGER_LATEST = path.join(LEDGER_DIR, 'latest.json');
const BODY_MAX = 200000;
const CONCURRENCY = 5;
const MAX_RESULTS = 500;
const HEADER_NAMES = ['From', 'To', 'Cc', 'Subject', 'Date', 'Message-ID'];
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const WRITE_VERBS = new Set([
  'send', 'reply', 'forward', 'delete', 'trash', 'untrash', 'archive',
  'modify', 'move', 'label', 'labels', 'draft', 'drafts', 'insert', 'import', 'batchmodify',
]);

const USAGE = `gmail_cli — READ_ONLY terminal mail over the Gmail API

  node --env-file-if-exists=.env.local scripts/gmail_cli.js <command> [options]
  (or: npm run gmail -- <command> [options])

Commands (read-only)
  search "<query>"     Gmail search query (same syntax as the Gmail search bar)
  inbox                the INBOX label, newest first
  read <MESSAGE_ID>    one message: headers, body, attachments, ids
  thread <THREAD_ID>   every message in one thread

  auth                 one-time OAuth consent for gmail.readonly; writes the
                       refresh token into the env file and never prints it

Options
  --json               one JSON document on stdout (machine use)
  --ndjson             one JSON object per line on stdout
  --max <n>            messages per page (default 20, max ${MAX_RESULTS})
  --page <token>       next page token (printed as next_page_token)
  --sort <order>       newest (default) | oldest (reverses the fetched page)
  --label <a,b>        restrict to label ids (search only; inbox is always INBOX)
  --no-receipt         do not append a receipt to .tmp/ledger/gmail/
  --no-color           plain text even on a TTY
  -h, --help           this text

Options for 'auth'
  --port <n>           loopback port for the consent redirect (default 8765)
  --env-out <path>     env file to write (default .env.local)
  --force              re-authorize even when GMAIL_REFRESH_TOKEN is already set
  --no-verify          skip the inbox preview after consent

Credentials are environment-only and never printed:
  GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN
  or GMAIL_ACCESS_TOKEN (already minted, short-lived)
  auth writes them into the env file (mode 600); no token reaches the terminal.

Nothing that changes mail is implemented. The only non-GET request is the
OAuth2 token exchange.
`;

/* every refusal carries a code and a fix; an unknown code is itself a failure */
const ERRORS = {
  INVALID_ARGS: { fix: 'check the arguments; run with --help' },
  INVALID_COMMAND: { fix: 'use search | inbox | read | thread (read-only)' },
  WRITE_REFUSED: { fix: 'this build is READ_ONLY; no mail was changed' },
  AUTH_MISSING: { cause: 'no Gmail credentials in the environment', fix: 'set GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN in .env.local (or GMAIL_ACCESS_TOKEN)' },
  AUTH_FAILED: { cause: 'the OAuth2 token exchange was refused', fix: 're-mint the refresh token with the same OAuth client; check that Gmail readonly scope was granted' },
  API_FORBIDDEN: { cause: 'the Gmail API refused this request', fix: 'enable the Gmail API and grant gmail.readonly (or gmail.metadata) on the consent screen, then re-mint the token' },
  API_NOT_FOUND: { cause: 'message or thread id not found', fix: 'check the id; ids are case-sensitive' },
  RATE_LIMITED: { cause: 'the per-user Gmail quota was exceeded', fix: 'wait a moment and retry' },
  API_ERROR: { cause: 'the Gmail API returned an error', fix: 'inspect the message; nothing was written' },
  NETWORK_ERROR: { cause: 'the remote host could not be reached', fix: 'check network/DNS (and GMAIL_API_BASE if set)' },
  API_BASE_REFUSED: { cause: 'GMAIL_API_BASE/GMAIL_TOKEN_URL pointed away from loopback', fix: 'these overrides are for loopback testing only (127.0.0.1/localhost/::1)' },
  AUTH_SETUP_MISSING: { cause: 'GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET are not set', fix: 'create a Desktop OAuth client in your own Google Cloud project, enable the Gmail API, and put its id and secret in .env.local' },
  AUTH_ALREADY_PRESENT: { cause: 'a refresh token is already configured', fix: 'just run a read command; use --force only when you intend to re-authorize' },
  AUTH_DENIED: { cause: 'the consent screen returned an error', fix: 're-run auth and approve the read-only Gmail scope' },
  AUTH_CANCELLED: { cause: 'no authorization code arrived', fix: 're-run auth; if the browser cannot reach 127.0.0.1, paste the full redirect URL into the prompt' },
  AUTH_TIMEOUT: { cause: 'no authorization code arrived in time', fix: 're-run auth' },
  AUTH_STATE_MISMATCH: { cause: 'the returned state did not match this request', fix: 're-run auth; do not reuse an old redirect URL' },
  REFRESH_TOKEN_MISSING: { cause: 'Google did not return a refresh token', fix: 'remove this app from your Google account permissions, then re-run auth (a fresh consent is required)' },
  PORT_IN_USE: { cause: 'the loopback port is already in use', fix: 'pass --port <n> with a free port' },
  ENV_FILE_WRITE_FAILED: { cause: 'the env file could not be written', fix: 'check the path and permissions; the token is deliberately not printed' },
  DEPENDENCY_MISSING: { cause: 'ethers is required for the receipt hash', fix: 'run npm ci' },
  RECEIPT_FAILED: { cause: 'the read succeeded but the receipt could not be written', fix: 'check .tmp/ write permissions; the mail data above is still valid' },
  UNEXPECTED_ERROR: { cause: 'an unexpected error occurred', fix: 'inspect the message' },
};

/* ── the same env convention as scripts/auto_shoot.js: one quoted layer is stripped ── */
const envKey = (name) => (process.env[name] || '').trim().replace(/^["']|["']$/g, '');

/* ── redaction: a token or secret must never reach stdout, stderr or a receipt ── */
const SECRET_SHAPES = [
  /ya29\.[A-Za-z0-9._-]+/g,
  /1\/\/[A-Za-z0-9._-]{20,}/g,
];
function redact(value) {
  let s = String(value === undefined || value === null ? '' : value);
  for (const re of SECRET_SHAPES) s = s.replace(re, '[REDACTED]');
  for (const name of ['GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN', 'GMAIL_ACCESS_TOKEN']) {
    const v = envKey(name);
    if (v && v.length >= 8) s = s.split(v).join('[REDACTED]');
  }
  return s;
}

function cliError(code, message, extra) {
  const e = new Error(redact(message || (ERRORS[code] && ERRORS[code].cause) || code));
  e.code = ERRORS[code] ? code : 'UNEXPECTED_ERROR';
  if (extra) e.extra = extra;
  return e;
}

/* ── args ── */
const VALUE_FLAGS = new Set(['max', 'page', 'sort', 'label', 'port', 'env-out']);
const BOOL_FLAGS = new Set(['json', 'ndjson', 'no-color', 'no-receipt', 'force', 'no-verify']);

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  const problems = [];
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true, problems: [] };
    if (!a.startsWith('--')) {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    const inline = eq >= 0 ? a.slice(eq + 1) : undefined;
    if (seen.has(name)) problems.push('duplicate flag: --' + name);
    seen.add(name);
    if (BOOL_FLAGS.has(name)) {
      if (inline !== undefined) problems.push('--' + name + ' takes no value');
      else flags[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      problems.push('unknown flag: --' + name);
      continue;
    }
    let v = inline;
    if (v === undefined) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        problems.push('missing value: --' + name);
        continue;
      }
      v = next;
      i += 1;
    }
    if (v === '') {
      problems.push('empty value: --' + name);
      continue;
    }
    flags[name] = v;
  }
  return { help: false, pos, flags, problems };
}

function resolve(parsed) {
  const pos = parsed.pos;
  const f = parsed.flags;
  if (!pos.length) throw cliError('INVALID_ARGS', 'no command given');
  const command = String(pos[0]).toLowerCase();
  const rest = pos.slice(1);
  if (f.json && f.ndjson) throw cliError('INVALID_ARGS', '--json and --ndjson are exclusive');
  const sort = String(f.sort || 'newest').toLowerCase();
  if (sort !== 'newest' && sort !== 'oldest') throw cliError('INVALID_ARGS', 'invalid --sort ' + sort + ' (newest|oldest)');
  let max = 20;
  if (f.max !== undefined) {
    const n = Number(f.max);
    if (!Number.isInteger(n) || n < 1 || n > MAX_RESULTS) {
      throw cliError('INVALID_ARGS', 'invalid --max ' + f.max + ' (integer 1..' + MAX_RESULTS + ')');
    }
    max = n;
  }
  if (WRITE_VERBS.has(command)) {
    throw cliError('WRITE_REFUSED', 'refused "' + command + '": this tool is READ_ONLY');
  }
  if (!['search', 'inbox', 'read', 'thread', 'auth'].includes(command)) {
    throw cliError('INVALID_COMMAND', 'unknown command "' + command + '"');
  }
  const opts = {
    command,
    json: Boolean(f.json),
    ndjson: Boolean(f.ndjson),
    noReceipt: Boolean(f['no-receipt']),
    noColor: Boolean(f['no-color']),
    sort,
    max,
    page: f.page ? String(f.page) : null,
    labels: f.label ? String(f.label).split(',').map((s) => s.trim()).filter(Boolean) : [],
    q: null,
    id: null,
  };
  if (command === 'auth') {
    if (rest.length) throw cliError('INVALID_ARGS', 'auth takes no positional arguments');
    const port = f.port === undefined ? 8765 : Number(f.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw cliError('INVALID_ARGS', 'invalid --port ' + f.port + ' (integer 1024..65535)');
    }
    opts.port = port;
    opts.envFile = path.resolve(String(f['env-out'] || '.env.local'));
    opts.force = Boolean(f.force);
    opts.noVerify = Boolean(f['no-verify']);
    return opts;
  }
  if (command === 'search') {
    opts.q = rest.join(' ').trim();
    if (!opts.q) throw cliError('INVALID_ARGS', 'search needs a query, e.g. search "business offer"');
  } else if (command === 'inbox') {
    if (rest.length) throw cliError('INVALID_ARGS', 'inbox takes no positional arguments');
    opts.labels = ['INBOX'];
  } else {
    if (rest.length !== 1) throw cliError('INVALID_ARGS', command + ' takes exactly one id');
    if (!ID_RE.test(rest[0])) throw cliError('INVALID_ARGS', 'invalid id "' + rest[0] + '"');
    opts.id = rest[0];
  }
  return opts;
}

/* ── endpoints: Google by default; loopback only when overridden (test harness) ── */
function loopbackBase(name, dflt) {
  const raw = envKey(name);
  if (!raw) return dflt;
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    throw cliError('API_BASE_REFUSED', name + ' is not a valid URL');
  }
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) {
    throw cliError('API_BASE_REFUSED', name + ' host ' + u.hostname + ' is not loopback');
  }
  return raw.replace(/\/+$/, '');
}
const apiBase = () => loopbackBase('GMAIL_API_BASE', API_DEFAULT);
const tokenUrl = () => loopbackBase('GMAIL_TOKEN_URL', TOKEN_DEFAULT);
const hostOf = (raw) => {
  try { return new URL(raw).host; } catch (_) { return 'invalid'; }
};

/* ── auth: memory only; the token is never persisted ── */
let cached = null;
async function accessToken() {
  const direct = envKey('GMAIL_ACCESS_TOKEN');
  if (direct && direct.length >= 8) return { token: direct, source: 'GMAIL_ACCESS_TOKEN' };
  const id = envKey('GMAIL_CLIENT_ID');
  const secret = envKey('GMAIL_CLIENT_SECRET');
  const refresh = envKey('GMAIL_REFRESH_TOKEN');
  if (!id || !secret || !refresh) {
    throw cliError('AUTH_MISSING', 'set GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN (or GMAIL_ACCESS_TOKEN)');
  }
  if (cached) return { token: cached, source: 'refresh_token' };
  const url = tokenUrl();
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        client_id: id,
        client_secret: secret,
        refresh_token: refresh,
        grant_type: 'refresh_token',
      }).toString(),
    });
  } catch (_) {
    throw cliError('NETWORK_ERROR', 'could not reach ' + hostOf(url) + ' for the token exchange');
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  if (!res.ok || !json || !json.access_token) {
    const detail = json && (json.error_description || json.error) ? String(json.error_description || json.error) : 'HTTP ' + res.status;
    throw cliError('AUTH_FAILED', 'token exchange failed: ' + redact(detail).slice(0, 200), { http: res.status });
  }
  cached = String(json.access_token);
  return { token: cached, source: 'refresh_token' };
}

/* ── one GET against the Gmail REST API ── */
async function gmailGet(p, params, token) {
  const base = apiBase();
  const url = new URL(base + p);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, String(x)));
    else url.searchParams.set(k, String(v));
  }
  let res;
  try {
    res = await fetch(url, { method: 'GET', headers: { authorization: 'Bearer ' + token, accept: 'application/json' } });
  } catch (_) {
    throw cliError('NETWORK_ERROR', 'could not reach ' + url.host + ' (nothing was sent)');
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  if (!res.ok) {
    const raw = json && json.error ? (json.error.message || json.error) : text;
    const detail = redact(typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 300);
    const code = res.status === 401 ? 'AUTH_FAILED'
      : res.status === 403 ? 'API_FORBIDDEN'
        : res.status === 404 ? 'API_NOT_FOUND'
          : res.status === 429 ? 'RATE_LIMITED'
            : 'API_ERROR';
    throw cliError(code, detail || ('HTTP ' + res.status), { http: res.status });
  }
  if (!json || typeof json !== 'object') throw cliError('API_ERROR', 'non-JSON response from ' + url.host);
  return json;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const k = i;
      i += 1;
      if (k >= items.length) return;
      out[k] = await fn(items[k], k);
    }
  });
  await Promise.all(workers);
  return out;
}

/* ── message parsing ── */
function headersMap(payload) {
  const out = {};
  for (const h of (payload && payload.headers) || []) {
    const name = String(h.name || '').toLowerCase();
    if (name) out[name] = h.value;
  }
  return out;
}

const b64url = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

function htmlToText(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function bodyOf(payload) {
  if (!payload) return { mime: null, text: '', truncated: false };
  const plain = [];
  const html = [];
  (function walk(part) {
    if (!part) return;
    const mime = String(part.mimeType || '');
    const data = part.body && part.body.data;
    if (data && mime === 'text/plain') plain.push(b64url(data));
    else if (data && mime === 'text/html') html.push(b64url(data));
    for (const c of part.parts || []) walk(c);
  })(payload);
  let mime = null;
  let text = '';
  if (plain.length) {
    mime = 'text/plain';
    text = plain.join('\n');
  } else if (html.length) {
    mime = 'text/html';
    text = htmlToText(html.join('\n'));
  } else if (payload.body && payload.body.data) {
    mime = String(payload.mimeType || 'text/plain');
    const decoded = b64url(payload.body.data);
    text = mime === 'text/html' ? htmlToText(decoded) : decoded;
  }
  const truncated = text.length > BODY_MAX;
  return { mime, text: truncated ? text.slice(0, BODY_MAX) : text, truncated };
}

function attachmentsOf(payload) {
  const out = [];
  (function walk(part) {
    if (!part) return;
    if (part.filename) {
      out.push({
        filename: part.filename,
        mime_type: part.mimeType || null,
        size: Number((part.body && part.body.size) || 0),
        attachment_id: (part.body && part.body.attachmentId) || null,
      });
    }
    for (const c of part.parts || []) walk(c);
  })(payload);
  return out;
}

function isoDate(internalDate, headerDate) {
  const n = Number(internalDate);
  if (Number.isFinite(n) && n > 0) return new Date(n).toISOString();
  const p = Date.parse(headerDate || '');
  return Number.isFinite(p) ? new Date(p).toISOString() : null;
}

function summarize(msg, full) {
  const h = headersMap(msg.payload);
  const rec = {
    schema: MESSAGE_SCHEMA,
    id: msg.id || null,
    thread_id: msg.threadId || null,
    label_ids: Array.isArray(msg.labelIds) ? msg.labelIds : [],
    snippet: msg.snippet || '',
    size_estimate: Number(msg.sizeEstimate || 0),
    internal_date: isoDate(msg.internalDate, h.date),
    headers: {
      from: h.from || null,
      to: h.to || null,
      cc: h.cc || null,
      subject: h.subject || null,
      date: h.date || null,
      message_id: h['message-id'] || null,
    },
  };
  if (full) {
    const b = bodyOf(msg.payload);
    rec.body = { mime: b.mime, text: b.text, truncated: b.truncated };
    rec.attachments = attachmentsOf(msg.payload);
  }
  return rec;
}

/* ── receipts: reuse the ZERO_LEDGER.v1 hash chain (ethers keccak256) ── */
let eth = null;
function k256(s) {
  if (!eth) {
    try { eth = require('ethers'); } catch (_) { throw cliError('DEPENDENCY_MISSING', 'ethers is not installed'); }
  }
  return eth.keccak256(eth.toUtf8Bytes(String(s)));
}
function canonical(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('UNSAFE_NUMBER');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  throw new Error('UNSUPPORTED_TYPE');
}
function makeNode(id, label, ok, value, children) {
  const kids = children || [];
  const body = { id, label, ok, value, children: kids.map((c) => c.hash) };
  return { id, label, ok, value, children: kids, hash: k256(canonical(body)) };
}
function prevRoot() {
  try { return JSON.parse(fs.readFileSync(LEDGER_LATEST, 'utf8')).root || null; } catch (_) { return null; }
}
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function writeReceipt(fields) {
  try {
    const seq = Date.now();
    const prev = prevRoot();
    const children = [
      makeNode('command', 'command', true, fields.command, []),
      makeNode('query', 'query', true, fields.query, []),
      makeNode('result', 'result', true, { count: fields.count, sort: fields.sort || null }, []),
      makeNode('ids', 'ids', true, fields.ids.slice(0, 50), []),
      makeNode('digest', 'digest', true, fields.digest, []),
      makeNode('chain', 'chain', true, { prev_root: prev }, []),
    ];
    const tree = makeNode('receipt', fields.event, true, null, children);
    const rec = {
      schema: LEDGER_SCHEMA,
      kind: 'GMAIL_READ_RECEIPT',
      seq,
      created_utc: new Date().toISOString(),
      event: fields.event,
      read_only: true,
      prev_root: prev,
      root: tree.hash,
      tree,
    };
    fs.mkdirSync(LEDGER_DIR, { recursive: true });
    const file = path.join(LEDGER_DIR, 'seq_' + seq + '.json');
    fs.writeFileSync(file, JSON.stringify(rec, null, 2) + '\n');
    fs.writeFileSync(LEDGER_LATEST, JSON.stringify(rec, null, 2) + '\n');
    return { written: true, path: path.relative(path.join(__dirname, '..'), file), root: rec.root, prev_root: prev };
  } catch (e) {
    return { written: false, error: { code: 'RECEIPT_FAILED', message: redact(e.message) } };
  }
}

/* ── commands ── */
async function fetchPage(opts, token) {
  const list = await gmailGet('/users/me/messages', {
    q: opts.q,
    labelIds: opts.labels.length ? opts.labels : undefined,
    maxResults: opts.max,
    pageToken: opts.page || undefined,
  }, token);
  const ids = (list.messages || []).map((m) => m.id).filter(Boolean);
  const full = await mapLimit(ids, CONCURRENCY, (id) => gmailGet(
    '/users/me/messages/' + encodeURIComponent(id),
    { format: 'metadata', metadataHeaders: HEADER_NAMES },
    token,
  ));
  return {
    messages: full.map((m) => summarize(m, false)),
    next: list.nextPageToken || null,
    estimate: Number(list.resultSizeEstimate || 0),
  };
}

/* ── human rendering ── */
const colorOn = (opts) => Boolean(process.stdout.isTTY) && !opts.noColor && !process.env.NO_COLOR;
const paint = (opts, code, s) => (colorOn(opts) ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s);
const cut = (s, n) => {
  const one = String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
};
const pad = (s, n) => {
  const one = String(s);
  return one.length >= n ? one.slice(0, n) : one + ' '.repeat(n - one.length);
};
const shortId = (id) => String(id || '').slice(0, 12);
function fmtDate(iso) {
  if (!iso) return '?';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '?';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function renderList(env, opts) {
  const lines = [];
  const label = opts.command === 'inbox' ? 'INBOX' : (opts.q ? '"' + opts.q + '"' : 'all mail');
  lines.push(paint(opts, '1', label) + ' · ' + env.messages.length + ' message' + (env.messages.length === 1 ? '' : 's') + ' · ' + opts.sort + ' first');
  lines.push(paint(opts, '2', '─'.repeat(110)));
  env.messages.forEach((m, i) => {
    lines.push([
      paint(opts, '36', String(i + 1).padStart(2)),
      paint(opts, '2', fmtDate(m.internal_date)),
      pad(cut(m.headers.from || '?', 32), 32),
      pad(cut(m.headers.subject || '(no subject)', 40), 40),
      paint(opts, '2', shortId(m.id)),
    ].join('  '));
  });
  if (!env.messages.length) lines.push(paint(opts, '2', 'no messages matched'));
  if (env.page && env.page.next_page_token) {
    lines.push('');
    lines.push(paint(opts, '2', 'next page: ') + '--page ' + env.page.next_page_token);
  }
  lines.push('');
  lines.push(paint(opts, '2', 'read one: gmail_cli read <MESSAGE_ID>   ·   receipt: ' + (env.receipt && env.receipt.written ? env.receipt.path : 'none')));
  return lines.join('\n');
}

function renderMessage(m, opts) {
  const lines = [];
  lines.push(paint(opts, '1', 'MESSAGE ' + m.id) + paint(opts, '2', '   thread ' + m.thread_id));
  lines.push('From:       ' + (m.headers.from || '-'));
  lines.push('To:         ' + (m.headers.to || '-'));
  if (m.headers.cc) lines.push('Cc:         ' + m.headers.cc);
  lines.push('Subject:    ' + (m.headers.subject || '(no subject)'));
  lines.push('Date:       ' + (m.headers.date || '-') + (m.internal_date ? '   (' + m.internal_date + ')' : ''));
  lines.push('Message-ID: ' + (m.headers.message_id || '-'));
  lines.push('Thread-ID:  ' + (m.thread_id || '-'));
  lines.push('Labels:     ' + (m.label_ids.length ? m.label_ids.join(', ') : '-'));
  if (m.snippet) lines.push('Snippet:    ' + m.snippet);
  lines.push('');
  lines.push(paint(opts, '2', '─'.repeat(72)));
  lines.push(m.body && m.body.text ? m.body.text : '(no text body)');
  if (m.body && m.body.truncated) lines.push(paint(opts, '33', '… body truncated at ' + BODY_MAX + ' characters'));
  if (m.attachments && m.attachments.length) {
    lines.push('');
    lines.push('Attachments:');
    m.attachments.forEach((a) => lines.push('  - ' + a.filename + ' (' + (a.mime_type || '?') + ', ' + a.size + ' bytes)'));
  }
  return lines.join('\n');
}

function renderThread(env, opts) {
  const t = env.thread;
  const lines = [paint(opts, '1', 'THREAD ' + t.id) + paint(opts, '2', '   ' + t.messages.length + ' message' + (t.messages.length === 1 ? '' : 's'))];
  t.messages.forEach((m, i) => {
    lines.push('');
    lines.push(paint(opts, '2', '── message ' + (i + 1) + ' / ' + t.messages.length + ' ' + '─'.repeat(50)));
    lines.push(renderMessage(m, opts));
  });
  return lines.join('\n');
}

function renderHuman(env, opts) {
  if (env.messages) return renderList(env, opts);
  if (env.message) return renderMessage(env.message, opts);
  if (env.thread) return renderThread(env, opts);
  return JSON.stringify(env, null, 2);
}

function emit(env, opts) {
  if (opts.ndjson) {
    const items = env.messages
      || (env.thread && env.thread.messages)
      || (env.message ? [env.message] : []);
    for (const m of items) process.stdout.write(JSON.stringify(m) + '\n');
    return;
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(env, null, 2) + '\n');
    return;
  }
  process.stdout.write(renderHuman(env, opts) + '\n');
}

function emitError(e, asJson) {
  const code = e && e.code && ERRORS[e.code] ? e.code : 'UNEXPECTED_ERROR';
  const meta = ERRORS[code];
  const message = redact((e && e.message) || meta.cause);
  if (asJson) {
    const doc = {
      schema: SCHEMA,
      ok: false,
      read_only: true,
      error: {
        code,
        message,
        fix: meta.fix,
        ...(e && e.extra ? { detail: redact(JSON.stringify(e.extra)).slice(0, 300) } : {}),
      },
    };
    process.stderr.write(JSON.stringify(doc) + '\n');
    return;
  }
  process.stderr.write('gmail: ' + code + ' — ' + message + '\n  fix: ' + meta.fix + '\n');
}

/* ── auth: one-time OAuth consent for gmail.readonly ──
 * Two ways to deliver the code: the loopback listener (browser on the same
 * machine) or pasting the redirect URL (CLI in a VM the browser cannot reach).
 * The refresh token is written into the env file (mode 600) and never printed.
 */
const AUTH_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const AUTH_WAIT_MS = 10 * 60 * 1000;
const b64urlEncode = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function codeFromInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return { code: null };
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch (_) { return { code: null }; }
    const err = u.searchParams.get('error');
    if (err) return { error: err };
    return { code: u.searchParams.get('code'), state: u.searchParams.get('state') };
  }
  if (/^code=/i.test(s)) return { code: s.slice(5) };
  return { code: s };
}

function waitForCallback(server, port) {
  return new Promise((resolve) => {
    server.on('request', (req, res) => {
      let u;
      try { u = new URL(req.url, 'http://127.0.0.1:' + port); } catch (_) { res.writeHead(400); res.end(); return; }
      if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>gmail_cli</title><p>Authorization received. You can close this tab and return to the terminal.</p>');
      resolve({ code: u.searchParams.get('code'), state: u.searchParams.get('state'), error: u.searchParams.get('error') });
    });
  });
}

function readPasted(timeoutMs) {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.pause();
      resolve(v);
    };
    const onData = (d) => {
      buf += d.toString();
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) finish(line);
    };
    const onEnd = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    if (timer.unref) timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.resume();
  });
}

function upsertEnv(file, pairs) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw cliError('ENV_FILE_WRITE_FAILED', 'cannot read ' + file + ' (' + e.code + ')');
  }
  const keep = new Map(Object.entries(pairs));
  const out = text.split(/\r?\n/).map((line) => {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && keep.has(m[1])) {
      const v = keep.get(m[1]);
      keep.delete(m[1]);
      return m[1] + '=' + v;
    }
    return line;
  });
  while (out.length && out[out.length - 1] === '') out.pop();
  for (const [k, v] of keep) out.push(k + '=' + v);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, out.join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (_) {}
  } catch (e) {
    throw cliError('ENV_FILE_WRITE_FAILED', 'cannot write ' + file + ' (' + (e.code || e.message) + ')');
  }
  return { path: file, keys: Object.keys(pairs) };
}

async function cmdAuth(opts) {
  const id = envKey('GMAIL_CLIENT_ID');
  const secret = envKey('GMAIL_CLIENT_SECRET');
  if (!id || !secret) {
    throw cliError('AUTH_SETUP_MISSING', 'GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET must be set before auth');
  }
  if (envKey('GMAIL_REFRESH_TOKEN') && !opts.force) {
    throw cliError('AUTH_ALREADY_PRESENT', 'GMAIL_REFRESH_TOKEN is already set (use --force to re-authorize)');
  }

  const verifier = b64urlEncode(crypto.randomBytes(32));
  const challenge = b64urlEncode(crypto.createHash('sha256').update(verifier).digest());
  const state = b64urlEncode(crypto.randomBytes(12));
  const redirect = 'http://127.0.0.1:' + opts.port + '/callback';
  const authUrl = AUTH_ENDPOINT + '?' + new URLSearchParams({
    client_id: id,
    redirect_uri: redirect,
    response_type: 'code',
    scope: AUTH_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();

  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', (e) => reject(cliError('PORT_IN_USE', 'cannot listen on 127.0.0.1:' + opts.port + ' (' + (e.code || e.message) + ')')));
    server.listen(opts.port, '127.0.0.1', resolve);
  });

  let first;
  try {
    const callback = waitForCallback(server, opts.port);
    process.stderr.write('\n1) Open this URL and approve READ-ONLY Gmail access:\n\n' + authUrl + '\n\n');
    process.stderr.write('2) If the browser cannot reach 127.0.0.1:' + opts.port + ' (this CLI runs in a VM), copy the FULL redirect URL from the address bar and paste it below.\n\n');
    process.stderr.write('   paste redirect URL or code: ');
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(cliError('AUTH_TIMEOUT', 'no authorization code arrived within 10 minutes')), AUTH_WAIT_MS).unref();
    });
    first = await Promise.race([
      callback,
      readPasted(AUTH_WAIT_MS).then((line) => (line ? codeFromInput(line) : new Promise(() => {}))),
      timeout,
    ]);
  } finally {
    try { server.close(); } catch (_) {}
    try {
      process.stdin.pause();
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
    } catch (_) {}
  }

  if (first.timeout) throw cliError('AUTH_TIMEOUT', 'no authorization code arrived within 10 minutes');
  if (first.error) throw cliError('AUTH_DENIED', 'consent returned: ' + first.error);
  if (!first.code) throw cliError('AUTH_CANCELLED', 'no authorization code supplied');
  if (first.state && first.state !== state) throw cliError('AUTH_STATE_MISMATCH', 'state did not match this consent request');

  let res;
  try {
    res = await fetch(tokenUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        code: String(first.code),
        client_id: id,
        client_secret: secret,
        redirect_uri: redirect,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }).toString(),
    });
  } catch (_) {
    throw cliError('NETWORK_ERROR', 'could not reach ' + hostOf(tokenUrl()) + ' for the code exchange');
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  if (!res.ok || !json || !json.access_token) {
    const detail = json && (json.error_description || json.error) ? String(json.error_description || json.error) : 'HTTP ' + res.status;
    throw cliError('AUTH_FAILED', 'code exchange failed: ' + redact(detail).slice(0, 200), { http: res.status });
  }
  if (!json.refresh_token) throw cliError('REFRESH_TOKEN_MISSING', 'Google returned no refresh_token');

  const written = upsertEnv(opts.envFile, {
    GMAIL_CLIENT_ID: id,
    GMAIL_CLIENT_SECRET: secret,
    GMAIL_REFRESH_TOKEN: String(json.refresh_token),
  });
  const access = String(json.access_token);
  process.stderr.write('\nauthorized; credentials written to ' + path.relative(process.cwd(), written.path) + ' (values not printed)\n');

  const prof = await gmailGet('/users/me/profile', {}, access).catch(() => null);
  const env = {
    schema: SCHEMA,
    ok: true,
    command: 'auth',
    read_only: true,
    generated_utc: new Date().toISOString(),
    auth: { source: 'oauth_consent', scope: AUTH_SCOPE },
    api: { host: hostOf(apiBase()) },
    account: prof ? {
      email: prof.emailAddress || null,
      messages_total: prof.messagesTotal === undefined ? null : prof.messagesTotal,
      threads_total: prof.threadsTotal === undefined ? null : prof.threadsTotal,
    } : null,
    env_file: { path: path.relative(process.cwd(), written.path) || written.path, keys: written.keys },
  };

  if (!opts.noVerify) {
    const page = await fetchPage({ q: null, labels: ['INBOX'], max: opts.max, page: null }, access);
    env.sort = { order: 'newest', scope: 'server', note: 'Gmail returns newest first' };
    env.page = { page_token_used_sha256_16: null, next_page_token: page.next, result_count: page.messages.length, result_size_estimate: page.estimate };
    env.messages = page.messages;
    if (!opts.noReceipt) {
      env.receipt = writeReceipt({
        event: 'GMAIL_INBOX_FETCH',
        command: 'auth',
        query: null,
        count: page.messages.length,
        sort: 'newest',
        ids: page.messages.map((m) => m.id),
        digest: { algo: 'sha256', page: sha256(JSON.stringify(page.messages.map((m) => [m.id, m.thread_id, m.internal_date, m.headers.from, m.headers.subject]))) },
      });
    }
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(env, null, 2) + '\n');
    return;
  }
  if (opts.ndjson) {
    for (const m of env.messages || []) process.stdout.write(JSON.stringify(m) + '\n');
    return;
  }
  const lines = [];
  lines.push(paint(opts, '1', 'AUTHORIZED') + '  ' + (env.account && env.account.email ? env.account.email : 'account unknown'));
  lines.push('env file: ' + env.env_file.path + '  (' + env.env_file.keys.join(', ') + ')');
  lines.push('scope:    ' + AUTH_SCOPE + '  (read-only)');
  if (env.messages) {
    lines.push('');
    lines.push(renderList(env, { ...opts, command: 'inbox', q: null, sort: 'newest' }));
  }
  process.stdout.write(lines.join('\n') + '\n');
}

/* ── main ── */
async function main() {
  const argv = process.argv.slice(2);
  const wantsJson = argv.includes('--json') || argv.includes('--ndjson');
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    emitError(cliError('INVALID_ARGS', e.message), wantsJson);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (parsed.problems.length) {
    if (wantsJson) emitError(cliError('INVALID_ARGS', parsed.problems.join('; ')), true);
    else process.stderr.write(parsed.problems.map((p) => 'gmail: ' + p).join('\n') + '\n\n' + USAGE);
    process.exitCode = 2;
    return;
  }

    let opts;
  try {
    opts = resolve(parsed);
  } catch (e) {
    emitError(e, wantsJson);
    process.exitCode = (e.code === 'INVALID_ARGS' || e.code === 'INVALID_COMMAND') ? 2 : 1;
    return;
  }

  if (opts.command === 'auth') {
    try {
      await cmdAuth(opts);
    } catch (e) {
      emitError(e, wantsJson);
      process.exitCode = 1;
    }
    return;
  }

  try {
    const auth = await accessToken();
    const env = {
      schema: SCHEMA,
      ok: true,
      command: opts.command,
      read_only: true,
      generated_utc: new Date().toISOString(),
      auth: { source: auth.source },
      api: { host: hostOf(apiBase()) },
    };

    if (opts.command === 'search' || opts.command === 'inbox') {
      const res = await fetchPage(opts, auth.token);
      const messages = opts.sort === 'oldest' ? res.messages.slice().reverse() : res.messages;
      env.query = { q: opts.q, labels: opts.labels, max: opts.max, sort: opts.sort, page_present: Boolean(opts.page) };
      env.sort = opts.sort === 'oldest'
        ? { order: 'oldest', scope: 'page', note: 'Gmail has no server-side sort; this reverses only the fetched page' }
        : { order: 'newest', scope: 'server', note: 'Gmail returns newest first' };
      env.page = {
        page_token_used_sha256_16: opts.page ? sha256(opts.page).slice(0, 16) : null,
        next_page_token: res.next,
        result_count: messages.length,
        result_size_estimate: res.estimate,
      };
      env.messages = messages;
      if (!opts.noReceipt) {
        env.receipt = writeReceipt({
          event: opts.command === 'inbox' ? 'GMAIL_INBOX_FETCH' : 'GMAIL_SEARCH_FETCH',
          command: opts.command,
          query: opts.command === 'inbox' ? null : opts.q,
          count: messages.length,
          sort: opts.sort,
          ids: messages.map((m) => m.id),
          digest: {
            algo: 'sha256',
            page: sha256(JSON.stringify(messages.map((m) => [m.id, m.thread_id, m.internal_date, m.headers.from, m.headers.subject]))),
          },
        });
      }
      emit(env, opts);
      return;
    }

    if (opts.command === 'read') {
      const msg = await gmailGet('/users/me/messages/' + encodeURIComponent(opts.id), { format: 'full' }, auth.token);
      const m = summarize(msg, true);
      env.query = { message_id: opts.id };
      env.message = m;
      if (!opts.noReceipt) {
        env.receipt = writeReceipt({
          event: 'GMAIL_MESSAGE_READ',
          command: 'read',
          query: opts.id,
          count: 1,
          sort: null,
          ids: [m.id],
          digest: { algo: 'sha256', body: sha256(m.body ? m.body.text : ''), message_id: m.headers.message_id },
        });
      }
      emit(env, opts);
      return;
    }

    const th = await gmailGet('/users/me/threads/' + encodeURIComponent(opts.id), { format: 'full' }, auth.token);
    const messages = (th.messages || []).map((m) => summarize(m, true));
    env.query = { thread_id: opts.id };
    env.thread = { id: th.id || opts.id, history_id: th.historyId || null, message_count: messages.length, messages };
    if (!opts.noReceipt) {
      env.receipt = writeReceipt({
        event: 'GMAIL_THREAD_READ',
        command: 'thread',
        query: opts.id,
        count: messages.length,
        sort: null,
        ids: messages.map((m) => m.id),
        digest: {
          algo: 'sha256',
          messages: messages.map((m) => [m.id, sha256(m.body ? m.body.text : '')]),
        },
      });
    }
    emit(env, opts);
  } catch (e) {
    emitError(e, opts.json || opts.ndjson);
    process.exitCode = 1;
  }
}

if (require.main === module) main();
module.exports = { parseArgs, resolve, summarize, bodyOf, htmlToText, redact, makeNode, canonical };
