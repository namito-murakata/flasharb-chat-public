#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const repl = require('repl');
const crypto = require('crypto');

const LICENSE = 'JSSH-2026-0001';
const SRC = '/root/zero_vps/zero_augustinus_kmod.c';
const MOD = 'zero_augustinus_kmod';
const STATE_FILE = path.join(__dirname, '.SyStEm.json');
let EVENT_SEQ = 0;
let SEPARATOR_COUNT = 1;
let EVENT_HISTORY = [];
let LAST_DOCUMENT = {
  schema: 'AUGUSTINUS_REPL.v1',
  license: LICENSE,
  runtime: { kernel: os.release(), node: process.version, arch: os.arch() },
  status: 'INITIALIZED'
};

if (fs.existsSync(STATE_FILE)) {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (saved.schema !== 'AUGUSTINUS_REPL.v1' ||
      saved.license !== LICENSE ||
      !Array.isArray(saved.event_history)) {
    throw new Error('STATE_FILE_SCHEMA_INVALID');
  }

  EVENT_HISTORY = saved.event_history;
  EVENT_SEQ = EVENT_HISTORY.reduce((max, event) => {
    const match = /^.[0-9]+$/.test(event.id || '')
      ? Number(event.id.slice(1))
      : 0;
    return Math.max(max, match);
  }, 0);

  SEPARATOR_COUNT =
    Math.max(1, EVENT_HISTORY.filter(e => e.kind === 'ANSWER').length + 1);

  LAST_DOCUMENT = Object.assign({}, saved);
  delete LAST_DOCUMENT.event_history;
}


const PRESENTATION = JSON.parse(
  fs.readFileSync(STATE_FILE, 'utf8')
).json_native.presentation;

function hexToAnsi(hex) {
  if (!/^#[0-9A-Fa-f]{6}$/.test(hex)) {
    throw new Error('INVALID_PRESENTATION_COLOR');
  }
  const n = parseInt(hex.slice(1), 16);
  return '\x1b[38;2;' +
    ((n >> 16) & 255) + ';' +
    ((n >> 8) & 255) + ';' +
    (n & 255) + 'm';
}

const C = Object.assign(
  {},
  Object.keys(PRESENTATION.palette).reduce((out, key) => {
    out[key] = hexToAnsi(PRESENTATION.palette[key]);
    return out;
  }, {}),
  {
    white: '\x1b[97m',
    dim: hexToAnsi(PRESENTATION.palette.brown),
    reset: '\x1b[0m'
  }
);

const paint = (color, value) =>
  C[color] + value + C.reset;

let KDIR = null;
let BUILD = null;
let KO = null;
let BUILT = false;

const REQUIRED = [
  'Makefile',
  '.config',
  'Module.symvers',
  'include/generated/autoconf.h',
  'include/config/auto.conf',
  'scripts/Makefile.build'
];

let rl;

function runtime() {
  return {
    kernel: os.release(),
    node: process.version,
    arch: os.arch()
  };
}


function banner() {
  const r = runtime();
  const b = PRESENTATION.banner;
  const commands = [
    ['help', 'commands'],
    ['status', 'native kernel observation'],
    ['native', 'read-only kernel snapshot'],
    ['inspect', 'native architecture and source inspection'],
    ['proc', 'read native procfs observation'],
    ['build', 'BYPASSED: legacy module build'],
    ['load', 'BYPASSED: legacy module load'],
    ['exit', 'leave REPL']
  ];

  const line = '═'.repeat(46);

  console.log('');
  console.log(paint('gold', '╔' + line + '╗'));
  console.log(
    paint('gold', '║') +
    paint('antique', b.title.padStart(31).padEnd(46)) +
    paint('gold', '║')
  );
  console.log(paint('gold', '╠' + line + '╣'));
  console.log(
    paint('gold', '║') +
    paint('copper', b.subtitle.padStart(42).padEnd(46)) +
    paint('gold', '║')
  );
  console.log(paint('gold', '╚' + line + '╝'));

  console.log(
    paint('gold', '≒ ') +
    paint('silver', 'Kernel: ' + r.kernel) +
    paint('brown', ' | ') +
    paint('blue', 'Node: ' + r.node) +
    paint('gold', ' ≒')
  );

  console.log(paint('antique', '__AUGUSTINUS / ' + b.license + '__'));

  for (const [name, description] of commands) {
    const shade = PRESENTATION.command_colors[name] || 'silver';
    console.log(
      paint(shade, '<' + name + '>') +
      '  ' +
      paint('dim', '<' + description + '>')
    );
  }

  console.log(paint('gold', '╚' + '═'.repeat(46) + '╝'));
  console.log(paint('green', '  DEFAULT: ' + PRESENTATION.execution_display.default));
  console.log(paint('crimson', '  BUILD / LOAD: ' + PRESENTATION.execution_display.build_load));
  console.log(paint('ivory', '  JSON_NATIVE :: ' + PRESENTATION.execution_display.json_native));
  console.log('');
}
function prompt() {
  rl.setPrompt(
    paint('gold', '≒◽︎'.repeat(SEPARATOR_COUNT)) + '  '
  );
  rl.prompt();
}

function persistState() {
  const previous = fs.existsSync(STATE_FILE)
    ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    : {};

  const document = Object.assign({}, previous, LAST_DOCUMENT, {
    event_history: EVENT_HISTORY
  });

  fs.writeFileSync(
    STATE_FILE,
    JSON.stringify(document, null, 2) + '\n',
    'utf8'
  );
}

function recordEvent(kind, value) {
  EVENT_SEQ++;

  EVENT_HISTORY.push({
    id: (kind === 'QUESTION' ? 'Q' : 'A') +
      String(EVENT_SEQ).padStart(8, '0'),
    kind: kind,
    value: value,
    timestamp: new Date().toISOString()
  });

  if (kind === 'ANSWER') {
    SEPARATOR_COUNT += 1;
    if (rl) rl.setPrompt(augustinusPromptText());
  }

  persistState();
}

function emit(status, data = {}) {
  LAST_DOCUMENT = {
    schema: 'AUGUSTINUS_REPL.v1',
    license: LICENSE,
    runtime: runtime(),
    status: status,
    ...data
  };

  recordEvent('ANSWER', {
    status: status,
    data: data
  });

  console.log(
    JSON.stringify(LAST_DOCUMENT)
  );
}

const AUGUSTINUS_ERROR_REGISTRY = Object.freeze({
  SYNTAX_ERROR: { names: ['SyntaxError'], codes: [] },
  REFERENCE_ERROR: { names: ['ReferenceError'], codes: [] },
  TYPE_ERROR: { names: ['TypeError'], codes: [] },
  JSON_PARSE_ERROR: { names: [], codes: ['ERR_INVALID_JSON'] },
  SOURCE_NOT_FOUND: { names: [], codes: ['ENOENT'] },
  HASH_MISMATCH: { names: [], codes: ['HASH_MISMATCH'] },
  COMPATIBILITY_ERROR: { names: [], codes: ['COMPATIBILITY_ERROR'] },
  SEGMENTATION_FAULT: { names: [], codes: ['SIGSEGV'] }
});

function matchAugustinusError(error, forcedCode) {
  if (forcedCode) return forcedCode;
  if (!error || typeof error !== 'object') return 'UNKNOWN_ERROR';

  if (error.signal === 'SIGSEGV' || error.code === 'SIGSEGV') {
    return 'SEGMENTATION_FAULT';
  }

  const matches = Object.entries(AUGUSTINUS_ERROR_REGISTRY)
    .filter(([key, rule]) =>
      key !== 'SEGMENTATION_FAULT' &&
      (rule.names.includes(error.name) ||
       rule.codes.includes(error.code))
    )
    .map(([key]) => key);

  return matches.length === 1 ? matches[0] : 'UNKNOWN_ERROR';
}

function locateAugustinusError(error) {
  const stack = error && typeof error.stack === 'string'
    ? error.stack : '';

  const match = stack.match(/\.SyStEm\.js:(\d+):(\d+)/);

  return match ? {
    source: '.SyStEm.js',
    line: Number(match[1]),
    column: Number(match[2])
  } : {
    source: '.SyStEm.js',
    line: 'UNKNOWN',
    column: 'UNKNOWN'
  };
}

function reportError(error, forcedCode, component) {
  emit('ERROR', {
    error_code: matchAugustinusError(error, forcedCode),
    severity: 'ERROR',
    origin: locateAugustinusError(error),
    target: { component: component || 'UNKNOWN' },
    message: error && error.message
      ? error.message : 'ERROR_DETAILS_UNAVAILABLE',
    execution: 'REJECTED',
    resolution: 'UNKNOWN'
  });
}

function run(cmd, args, cwd) {
  return cp.spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout: 120000
  });
}

function augustinusNativeKernelSnapshot() {
  const read = name => {
    try {
      return {
        status: 'OBSERVED',
        value: fs.readFileSync('/proc/' + name, 'utf8').trim()
      };
    } catch (e) {
      return {
        status: 'UNKNOWN',
        reason: e.code || 'READ_FAILED'
      };
    }
  };

  const version = read('version');
  const cpuinfo = read('cpuinfo');
  const meminfo = read('meminfo');
  const stat = read('stat');
  const uptime = read('uptime');

  const processors = cpuinfo.status === 'OBSERVED'
    ? (cpuinfo.value.match(/^processor\s*:/gm) || []).length
    : null;

  return {
    schema: 'AUGUSTINUS_NATIVE_KERNEL_INTERFACE.v2',
    mode: 'READ_ONLY',
    execution: 'NODE_PROCFS_READ',
    kernel: version,
    cpu: {
      processor_count: processors === null ? 'UNKNOWN' : processors,
      source: '/proc/cpuinfo',
      status: cpuinfo.status
    },
    memory: meminfo,
    scheduler: stat,
    uptime: uptime,
    kernel_write: false,
    module_build: false,
    module_load: false,
    direct_ring0: 'NOT_ESTABLISHED'
  };
}

function inspectKernel() {
  return {
    architecture: 'PROCFS_NATIVE',
    mode: 'READ_ONLY',
    snapshot: augustinusNativeKernelSnapshot(),
    kernel_candidates: 'BYPASSED',
    kernel_build_tree: 'NOT_REQUIRED'
  };
}

function status() {
  const snapshot = augustinusNativeKernelSnapshot();

  emit('OBSERVED', {
    architecture: runtime().arch,
    kernel_interface: 'PROCFS_NATIVE_READ_ONLY',
    kernel: snapshot.kernel,
    cpu: snapshot.cpu,
    memory: snapshot.memory.status,
    build: 'BYPASSED',
    module_loaded: 'NOT_USED',
    proc: snapshot.uptime.status,
    kernel_write: false,
    module_build: false,
    module_load: false
  });
}

function inspect() {
  const snapshot = inspectKernel();

  const sources = [
    SRC,
    '/root/zero_vps/zero_core_arch.h',
    '/root/zero_vps/augustinus_core_kmod.c',
    '/root/augustinus_dossier.h'
  ];

  emit('INSPECTION', {
    architecture: 'PROCFS_NATIVE_READ_ONLY',
    kernel_observation: snapshot.snapshot,
    legacy_kernel_tree: 'BYPASSED',
    sources: sources.map(p => {
      if (!fs.existsSync(p)) {
        return { path: p, state: 'NOT_FOUND' };
      }

      try {
        const data = fs.readFileSync(p);
        return {
          path: p,
          state: 'OBSERVED',
          bytes: data.length,
          sha256: crypto.createHash('sha256')
            .update(data).digest('hex')
        };
      } catch (e) {
        return {
          path: p,
          state: 'READ_ERROR',
          reason: e.code || e.message
        };
      }
    })
  });
}

function build() {
  emit('ROUTE_BYPASSED', {
    operation: 'BUILD',
    reason: 'NATIVE_PROCFS_ARCHITECTURE',
    make_executed: false,
    filesystem_write: false
  });
}

function load() {
  emit('ROUTE_BYPASSED', {
    operation: 'MODULE_LOAD',
    reason: 'NATIVE_PROCFS_ARCHITECTURE',
    insmod_executed: false,
    kernel_write: false
  });
}

function proc() {
  emit('NATIVE_PROCFS_OBSERVATION', {
    snapshot: augustinusNativeKernelSnapshot(),
    read_only: true
  });
}

function cleanup() {
  return {
    status: 'BYPASSED',
    filesystem_delete: false
  };
}

let SESSION_CLOSED_ONCE = false;

function jsonNativeCanonical(v) {
  if (v === null) return 'null';
  if (typeof v === 'string' || typeof v === 'boolean')
    return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw Error('NON_FINITE_NUMBER');
    return JSON.stringify(v);
  }
  if (Array.isArray(v))
    return '[' + v.map(jsonNativeCanonical).join(',') + ']';
  if (typeof v === 'object')
    return '{' + Object.keys(v).sort().map(k =>
      JSON.stringify(k) + ':' + jsonNativeCanonical(v[k])
    ).join(',') + '}';
  throw Error('UNSUPPORTED_JSON_VALUE');
}

function jsonNativeCommand(raw) {
  const input = raw.trim();
  const split = input.search(/\s/);
  const op = (split < 0 ? input : input.slice(0, split)).toLowerCase();
  const arg = split < 0 ? '' : input.slice(split).trim();

  const readState = () => JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const output = value => console.log(JSON.stringify(value, null, 2));

  // LETHAL_WEAPON_AUGUSTINUS_CONNECTOR
  if (op === 'lethal') {
    const home = os.homedir();
    const files = {
      collection: path.join(home, 'lethal_weapon_merged.json'),
      index: path.join(home, 'lethal_chunk_index.json'),
      manifest: path.join(home, 'lethal_weapon_manifest_04.json')
    };

    const readJson = file => {
      if (!fs.existsSync(file))
        throw Error('FILE_NOT_FOUND:' + path.basename(file));
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    };

    const hashFile = file =>
      crypto.createHash('sha256')
        .update(fs.readFileSync(file))
        .digest('hex');

    const action = (arg || 'status').trim().toLowerCase();
    if (!['status', 'verify'].includes(action))
      throw Error('LETHAL_COMMAND: status | verify');

    const collection = readJson(files.collection);
    const index = readJson(files.index);
    const manifest = readJson(files.manifest);

    const chunks = Array.isArray(collection.chunks)
      ? collection.chunks.length : null;
    const items = Array.isArray(index.items)
      ? index.items.length : null;

    const actualHashes = {
      collection: hashFile(files.collection),
      index: hashFile(files.index)
    };

    const expectedHashes = {
      collection: manifest.collection &&
        manifest.collection.sha256,
      index: manifest.index &&
        manifest.index.sha256
    };

    const checks = {
      collection_chunks_valid: chunks !== null,
      index_items_valid: items !== null,
      count_match: chunks !== null && chunks === items,
      manifest_count_match:
        manifest.link &&
        manifest.link.count_consistent === (chunks === items),
      collection_hash_match:
        actualHashes.collection === expectedHashes.collection,
      index_hash_match:
        actualHashes.index === expectedHashes.index,
      human_gate_enabled:
        collection.human_gate === true &&
        index.human_gate === true &&
        manifest.human_gate === true,
      real_execution_disabled:
        collection.real_execution === false &&
        index.real_execution === false &&
        manifest.real_execution === false
    };

    const failed = Object.values(checks).some(v => v === false);
    const unknown = Object.values(checks).some(v => v === null);

    output({
      schema: 'LETHAL_WEAPON_AUGUSTINUS_LINK.v1',
      component: 'AUGUSTINUS.JSON_NATIVE',
      operation: action.toUpperCase(),
      status: failed ? 'REJECTED' : unknown ? 'UNKNOWN' : 'VERIFIED',
      authorization: 'USER_APPROVED',
      data: {
        collection_chunks: chunks,
        index_items: items,
        manifest_id: manifest.id || 'UNKNOWN'
      },
      checks,
      sha256: actualHashes,
      execution: 'DISABLED',
      human_gate: true,
      mutation: false
    });
    return;
  }



  // ZERO_DSL_DNS_AUDIT_INTEGRATION
  if (op === 'dns') {
    const parts = arg.split(/\s+/).filter(Boolean);
    const action = (parts[0] || 'help').toLowerCase();
    const domain = (parts[1] || '').toLowerCase();

    const outputDns = value =>
      console.log(JSON.stringify(value, null, 2));

    if (action === 'help') {
      outputDns({
        schema: 'ZERO_DSL_DNS_AUDIT.v1',
        commands: [
          'dns status',
          'dns audit <domain>',
          'dns mail <domain>',
          'dns dnssec <domain>'
        ],
        mode: 'READ_ONLY'
      });
      return;
    }

    if (action === 'status') {
      outputDns({
        schema: 'ZERO_DSL_DNS_AUDIT.v1',
        status: 'OBSERVED',
        resolver_config: fs.existsSync('/etc/resolv.conf')
          ? fs.readFileSync('/etc/resolv.conf', 'utf8')
          : 'UNKNOWN',
        dig_available: (() => {
          try {
            require('child_process').execFileSync(
              'which', ['dig'], {encoding:'utf8', timeout:2000}
            );
            return true;
          } catch (_) { return false; }
        })(),
        mode: 'READ_ONLY'
      });
      return;
    }

    if (!['audit', 'mail', 'dnssec'].includes(action))
      throw Error('DNS_ACTION_NOT_ALLOWED');

    if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*\.?$/.test(domain))
      throw Error('INVALID_DOMAIN');

    const cp = require('child_process');

    const query = (name, type) => {
      try {
        return {
          status: 'OBSERVED',
          name,
          type,
          output: cp.execFileSync(
            'dig',
            ['+time=2', '+tries=1', '+noall', '+answer', '+comments',
             name, type],
            {encoding:'utf8', timeout:5000, maxBuffer:65536}
          ).trim()
        };
      } catch (e) {
        return {
          status: 'QUERY_FAILED',
          name,
          type,
          error: e.code || 'UNKNOWN'
        };
      }
    };

    const results = [];

    if (action === 'audit') {
      for (const type of ['A','AAAA','NS','MX','TXT','CAA','SOA'])
        results.push(query(domain, type));
    }

    if (action === 'mail') {
      for (const type of ['MX','TXT'])
        results.push(query(domain, type));

      results.push(query('_dmarc.' + domain, 'TXT'));

      for (const selector of ['sig1','s1','s2','default','google'])
        results.push(query(selector + '._domainkey.' + domain, 'CNAME'));
    }

    if (action === 'dnssec') {
      results.push(query(domain, 'DS'));
      results.push(query(domain, 'DNSKEY'));
      results.push(query(domain, 'SOA'));
    }

    outputDns({
      schema: 'ZERO_DSL_DNS_AUDIT.v1',
      status: 'OBSERVED',
      operation: action.toUpperCase(),
      domain,
      mode: 'READ_ONLY',
      mutation: false,
      credential_access: false,
      human_gate: true,
      unknown_preserved: true,
      results
    });
    return;
  }

  if (op === 'native') {
    const readProc = name => {
      const target = '/proc/' + name;
      try {
        return {
          status: 'OBSERVED',
          value: fs.readFileSync(target, 'utf8').trim()
        };
      } catch (e) {
        return {
          status: 'UNKNOWN',
          reason: e.code || 'READ_FAILED'
        };
      }
    };

    const version = readProc('version');
    const cpuinfo = readProc('cpuinfo');
    const meminfo = readProc('meminfo');
    const stat = readProc('stat');
    const uptime = readProc('uptime');

    const processorMatches =
      cpuinfo.status === 'OBSERVED'
        ? cpuinfo.value.match(/^processor\s*:/gm)
        : null;

    output({
      schema: 'AUGUSTINUS_NATIVE_KERNEL_INTERFACE.v2',
      status: 'READ_ONLY_OBSERVATION',
      execution: 'NODE_PROCFS_READ',
      kernel: version,
      cpu: {
        processor_count:
          processorMatches ? processorMatches.length : 'UNKNOWN',
        source: '/proc/cpuinfo',
        status: cpuinfo.status
      },
      memory: meminfo,
      scheduler: stat,
      uptime: uptime,
      operations: {
        kernel_write: false,
        module_build: false,
        module_load: false,
        state_file_write: false
      },
      limitation:
        'PROCFS observation only; direct Ring0 execution is not established'
    });
    return;
  }

  if (op === 'evaluate') {
    if (!arg) throw Error('JSON_ARGUMENT_REQUIRED');

    const value = JSON.parse(arg);
    const canonical = jsonNativeCanonical(value);
    const counts = {
      object: 0,
      array: 0,
      string: 0,
      number: 0,
      boolean: 0,
      null: 0
    };

    let nodes = 0;
    let maxDepth = 0;
    let unknownCount = 0;

    function walk(v, depth) {
      nodes++;
      if (depth > maxDepth) maxDepth = depth;

      if (v === null) {
        counts.null++;
        return;
      }

      if (Array.isArray(v)) {
        counts.array++;
        for (const item of v) walk(item, depth + 1);
        return;
      }

      if (typeof v === 'object') {
        counts.object++;
        for (const key of Object.keys(v)) {
          walk(v[key], depth + 1);
        }
        return;
      }

      if (typeof v === 'string') {
        counts.string++;
        if (v === 'UNKNOWN') unknownCount++;
        return;
      }

      if (typeof v === 'number') {
        counts.number++;
        return;
      }

      if (typeof v === 'boolean') {
        counts.boolean++;
      }
    }

    walk(value, 0);

    const bytes = Buffer.from(canonical, 'utf8');
    const digest = crypto.createHash('sha256')
      .update(bytes)
      .digest('hex');

    output({
      schema: 'AUGUSTINUS_JSON_STRUCTURAL_EVALUATION.v1',
      status: 'STRUCTURAL_ONLY',
      evidence: 'INPUT_JSON_ONLY',
      nodes: nodes,
      max_depth: maxDepth,
      type_counts: counts,
      unknown_literal_count: unknownCount,
      canonical_bytes: bytes.length,
      canonical_sha256: digest,
      dag_integrity: 'NOT_EVALUATED',
      chaosXYZ_integration: 'UNKNOWN',
      external_execution: false,
      state_file_write: false
    });
    return;
  }

  if (op === 'help') {
    output({commands:[
      'json status',
      'json history',
      'json native',
      'json evaluate <JSON>',
      'json inspect <JSON>',
      'json canonical <JSON>',
      'json verify {"value":{},"sha256":"..."}',
      'json decoy {"schema":"...","role":"reference","value":{}}',
      'json prompt {"question":"...","answer":"...","evidence":[],"approval":"APPROVE"}'
    ]});
    return;
  }

  if (op === 'status') {
    const d = readState();
    output({
      status:'OBSERVED',
      schema:d.schema,
      json_native:d.json_native || 'UNKNOWN',
      state_file:STATE_FILE,
      state_sha256:crypto.createHash('sha256')
        .update(fs.readFileSync(STATE_FILE)).digest('hex')
    });
    return;
  }

  if (op === 'history') {
    const d = readState();
    output({
      status:'OBSERVED',
      event_history:d.event_history || [],
      json_native_history:d.json_native && d.json_native.history || []
    });
    return;
  }

  if (!arg) throw Error('JSON_ARGUMENT_REQUIRED');

  if (op === 'canonical' || op === 'inspect') {
    const value = JSON.parse(arg);
    const bytes = Buffer.from(jsonNativeCanonical(value));
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    output(op === 'canonical'
      ? {status:'OBSERVED',canonical:bytes.toString('utf8'),sha256:digest}
      : {status:'OBSERVED',type:Array.isArray(value)?'ARRAY':typeof value,
         bytes:bytes.length,sha256:digest,value:value});
    return;
  }

  if (op === 'verify') {
    const request = JSON.parse(arg);
    if (!Object.prototype.hasOwnProperty.call(request,'value') ||
        typeof request.sha256 !== 'string')
      throw Error('VALUE_AND_SHA256_REQUIRED');
    const digest = crypto.createHash('sha256')
      .update(jsonNativeCanonical(request.value)).digest('hex');
    output({
      status:digest===request.sha256?'VERIFIED':'REJECTED',
      actual_sha256:digest,
      expected_sha256:request.sha256
    });
    return;
  }

  if (op === 'decoy') {
    const d = JSON.parse(arg);
    if (!d || typeof d !== 'object' ||
        typeof d.schema !== 'string' ||
        !['reference','compatibility'].includes(d.role) ||
        !Object.prototype.hasOwnProperty.call(d,'value'))
      throw Error('FUNCTIONAL_DECOY_SCHEMA_REQUIRED');
    output({
      status:'FUNCTIONAL_JSON_ROLE',
      decorative_only:false,
      role:d.role,
      schema:d.schema,
      canonical_sha256:crypto.createHash('sha256')
        .update(jsonNativeCanonical(d)).digest('hex'),
      value:d.value,
      evidence_status:'UNKNOWN'
    });
    return;
  }

  if (op === 'npm-approval') {
    const p = JSON.parse(arg);

    if (p.approval !== 'APPROVE')
      throw Error('HUMAN_APPROVAL_REQUIRED');

    if (typeof p.plan_hash !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(p.plan_hash))
      throw Error('VALID_PLAN_HASH_REQUIRED');

    const d = readState();
    if (!d.json_native) d.json_native = {};
    if (!Array.isArray(d.json_native.npm_approval_events))
      d.json_native.npm_approval_events = [];

    const events = d.json_native.npm_approval_events;
    const event = {
      schema: 'ZERO_NPM_HUMAN_APPROVAL.v1',
      sequence: events.length + 1,
      decision: 'APPROVE',
      plan_hash: p.plan_hash,
      source: 'ZERO_NPM',
      timestamp: new Date().toISOString(),
      execution: 'NOT_EXECUTED'
    };

    events.push(event);
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify(d, null, 2) + '\n',
      'utf8'
    );

    output({
      schema: 'ZERO_NPM_HUMAN_APPROVAL.v1',
      status: 'RECORDED',
      sequence: event.sequence,
      plan_hash: event.plan_hash,
      execution: 'NOT_EXECUTED'
    });
    return;
  }

  if (op === 'prompt') {
    const p = JSON.parse(arg);
    if (p.approval !== 'APPROVE')
      throw Error('HUMAN_APPROVAL_REQUIRED');
    if (typeof p.question !== 'string')
      throw Error('QUESTION_REQUIRED');

    const d = readState();
    if (!d.json_native) d.json_native={};
    d.json_native.prompt={
      mode:'DYNAMIC_JSON_PROMPT',
      question:p.question,
      answer:p.answer===undefined?'UNKNOWN':p.answer,
      evidence:Array.isArray(p.evidence)?p.evidence:[],
      status:'UPDATED',
      timestamp:new Date().toISOString()
    };
    fs.writeFileSync(STATE_FILE,JSON.stringify(d,null,2)+'\n','utf8');
    recordEvent('ANSWER',{
      status:'JSON_PROMPT_UPDATED',
      evidence_status:'NOT_INDEPENDENTLY_VERIFIED'
    });
    output({
      status:'UPDATED',
      prompt:d.json_native.prompt
    });
    return;
  }

  throw Error('UNKNOWN_JSON_NATIVE_COMMAND');
}

globalThis.ZERO_JSON_NATIVE=Object.freeze({
  canonical:jsonNativeCanonical,
  inspect:value=>({
    canonical:jsonNativeCanonical(value),
    sha256:crypto.createHash('sha256')
      .update(jsonNativeCanonical(value)).digest('hex')
  }),
  verify:(value,expected)=>{
    const actual=crypto.createHash('sha256')
      .update(jsonNativeCanonical(value)).digest('hex');
    return {status:actual===expected?'VERIFIED':'REJECTED',actual,expected};
  }
});


/* AUGUSTINUS_JSON_NATIVE_CONFLUENCE.v1 */
globalThis.ZERO_JSON_NATIVE = Object.freeze({
  ...globalThis.ZERO_JSON_NATIVE,
  execute: raw => jsonNativeCommand(String(raw)),
  status: () => jsonNativeCommand('status'),
  history: () => jsonNativeCommand('history'),
  command: raw => jsonNativeCommand(String(raw))
});

/* DREX_ADVISORY_GATE.v1 ADVISORY_ONLY */
function drexAssist(query) {
  const qb = typeof query === "string"
    ? query.length : 0;
  const base = Object.freeze({
    schema: "DREX_ADVISOR_RESPONSE.v1",
    authority: "ADVISORY_ONLY",
    probability_is_evidence: false,
    decision: null,
    status: "UNKNOWN",
    reason: "DREX_ENDPOINT_NOT_CONFIGURED",
    query_bytes: qb,
    execution: "NOT_EXECUTED"
  });
  try {
    const ep = process.env.DREX_ENDPOINT;
    if (typeof ep !== "string") return base;
    if (!ep.trim()) return base;
    const req = Number(
      process.env.DREX_TIMEOUT_MS);
    const to = Number.isFinite(req) && req > 0
      ? Math.min(req, 5000) : 1500;
    return Object.freeze({
      ...base,
      reason: "DREX_CONNECTION_NOT_IMPLEMENTED",
      endpoint_configured: true,
      timeout_ms: to
    });
  } catch (_) {
    return base;
  }
}

function execute(command) {
  let input = command.trim();

  if (input.startsWith('{')) {
    try {
      const parsed = JSON.parse(input);

      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.command !== 'string'
      ) {
        emit('JSON_COMMAND_REJECTED', {
          reason: 'COMMAND_FIELD_REQUIRED'
        });
        return true;
      }

      input = parsed.command;
    } catch (e) {
      reportError(e, 'JSON_PARSE_ERROR', 'COMMAND_PARSER');
      return true;
    }
  }

  if (/^json(?:\s|$)/i.test(input)) {
    jsonNativeCommand(input.replace(/^json\s*/i, ''));
    return true;
  }


  if (/^drex(?:\s|$)/i.test(input)) {
    console.log(JSON.stringify(
      drexAssist(input.replace(/^drex\s*/i,"")
        .trim()), null, 2));
    return true;
  }

  switch (input.toLowerCase()) {
    case 'help':
      return 'HELP';
    case 'status':
      status();
      break;
    case 'native':
      console.log(JSON.stringify(
        augustinusNativeKernelSnapshot(), null, 2
      ));
      break;
    case 'inspect':
      inspect();
      break;
    case 'build':
      build();
      break;
    case 'load':
      load();
      break;
    case 'proc':
      proc();
      break;
    case 'quick':
      if (!SESSION_CLOSED_ONCE) {
        SESSION_CLOSED_ONCE = true;
        emit('SESSION_CLOSED', { execution: 'READ_ONLY' });
      }
      cleanup();
      rl.close();
      return false;
    case '':
      break;
    default:
      return true;
  }

  return true;
}
console.log('');



// ZERO_JSON_NATIVE_EVM_ADAPTER
{
  const EVM = require('/root/JSSH/ZER/cardano/evm_json/index.js');
  const ethers = EVM.ethers;

  const defaultRPC = 'https://ethereum-rpc.publicnode.com';

  const validAddress = address => {
    if (!ethers.isAddress(address)) {
      throw new Error('INVALID_ETHEREUM_ADDRESS');
    }
    return ethers.getAddress(address);
  };

  const evm = Object.freeze({
    async inspect(address, rpc = defaultRPC) {
      address = validAddress(address);
      const provider = EVM.provider(rpc);

      const [network, block, balance, code] = await Promise.all([
        provider.getNetwork(),
        provider.getBlockNumber(),
        provider.getBalance(address),
        provider.getCode(address)
      ]);

      return {
        mode: 'READ_ONLY',
        chainId: Number(network.chainId),
        network: network.chainId === 1n
          ? 'Ethereum Mainnet' : 'UNKNOWN',
        address,
        block,
        ethBalanceWei: balance.toString(),
        ethBalance: ethers.formatEther(balance),
        isContract: code !== '0x',
        codeBytes: code === '0x' ? 0 : (code.length - 2) / 2,
        transactionSent: false
      };
    },

    async balance(address, rpc = defaultRPC) {
      return (await EVM.balance(
        rpc, validAddress(address)
      )).toString();
    },

    async call(to, data, rpc = defaultRPC) {
      to = validAddress(to);
      if (!ethers.isHexString(data)) {
        throw new Error('INVALID_CALL_DATA');
      }
      return await EVM.call(rpc, to, data);
    }
  });

  globalThis.ZERO_JSON_NATIVE = Object.freeze({
    ...globalThis.ZERO_JSON_NATIVE,
    evm
  });
}

require(path.join(__dirname, 'ZERO_SINGULARITY_CORE.js'));

/* AUGUSTINUS_NATIVE_NODE_REPL */
function augustinusPromptText() {
  const color = require(path.join(__dirname, 'javastreem.jsm')).color;
  const prompt = '.SyStEm≫ ';
  return color && typeof color.render === 'function'
    ? color.render(prompt)
    : prompt;
}

function augustinusNativeRepl() {
  const known = /^(?:help|status|native|inspect|build|load|proc|quick|drex(?:\s+.*)?|json(?:\s+.*)?|\.exit)$/i;

  rl = repl.start({
    prompt: augustinusPromptText(),
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    useGlobal: true,
    ignoreUndefined: false,
    breakEvalOnSigint: true
  });




  /* ZERO_NPM_NATIVE_REPL_STREAM.v1 */

  const ZERO_NPM = require(path.join(__dirname, 'npm.js'));

  const nativeEval = rl.eval;
  const nativeWriter = rl.writer;

  let streamSequence = 0;
  let activeStream = null;

  function streamBegin(command) {
    if (activeStream) {
      activeStream.stream.abort('SUPERSEDED');
      activeStream = null;
    }

    const stream = ZERO_NPM.createStream({
      maxChunk: 64 * 1024 * 1024
    });

    const state = {
      id: 'NPM-REPL-' + process.pid + '-' + (++streamSequence),
      stream,
      sequence: 1,
      completed: false,
      pending: Promise.resolve()
    };

    activeStream = state;

    state.pending = stream.push(
      Buffer.from(String(command), 'utf8'),
      state.sequence
    );

    const marker = '\x1b[38;2;176;137;79m±±±\x1b[0m';

    process.stdout.write(
      (process.stdout.isTTY ? marker : '±±±') + '\n'
    );

    return true;
  }

  function streamEnd(output) {
    const state = activeStream;

    if (!state || state.completed) return;

    state.completed = true;

    state.pending = state.pending
      .then(function () {
        return state.stream.push(
          Buffer.from(String(output), 'utf8'),
          ++state.sequence
        );
      })
      .then(function () {
        return state.stream.end();
      })
      .then(function (result) {
        globalThis.ZERO_NPM_REPL.last = Object.freeze({
          schema: 'ZERO_NPM_REPL_RESULT.v1',
          status: result.status,
          id: state.id,
          chunks: result.chunks,
          bytes: result.bytes,
          sha256: result.sha256,
          execution: 'NATIVE_REPL'
        });
      })
      .catch(function (error) {
        globalThis.ZERO_NPM_REPL.last = {
          schema: 'ZERO_NPM_REPL_RESULT.v1',
          status: 'STREAM_ERROR',
          code: error.code || null,
          message: error.message
        };
      })
      .finally(function () {
        if (activeStream === state) {
          activeStream = null;
        }
      });
  }

  if (typeof nativeWriter === 'function') {
    rl.writer = function (value) {
      const rendered = nativeWriter.call(this, value);
      streamEnd(rendered);
      return rendered;
    };
  }

  globalThis.ZERO_NPM_REPL = {
    schema: 'ZERO_NPM_REPL_BRIDGE.v1',
    status: 'CONNECTED',
    inspect: function () {
      return {
        status: activeStream ? 'STREAMING' : 'IDLE',
        sequence: streamSequence,
        runtime: ZERO_NPM.runtime(),
        stream: activeStream
          ? activeStream.stream.inspect()
          : null
      };
    },
    last: null
  };
  rl.eval = function augustinusEval(cmd, context, filename, callback) {
    const raw = String(cmd);
    const input = raw.trim();

    if (!input) {
      return callback(null, undefined);
    }


    /* NPM_MECHANICAL_LAUNCH_ROUTE.v1 */
    const npmLaunch = input.match(/^\.npm@(?:\s+(.+))?$/);

    if (npmLaunch) {
      const target = npmLaunch[1] && npmLaunch[1].trim();

      if (!target) {
        process.stdout.write(
          '\\x1b[38;2;176;137;79m.npm@ <target.js>\\x1b[0m\\n'
        );
        return callback(null, undefined);
      }

      try {
        const verified = ZERO_NPM.executeTarget(target);

        process.stdout.write(
          '\\x1b[38;2;176;137;79m' +
          JSON.stringify(verified, null, 2) +
          '\\x1b[0m\\n'
        );

        if (verified.status !== 'JSON_VERIFIED') {
          return callback(null, undefined);
        }

        /* NPM_PARENT_STREAM_FINALIZE.v1 */
        streamEnd('NPM_REPL_ENTER');
        rl.pause();

        try {
          ZERO_NPM.startMechanicalRepl({
            target: verified.target,
            parent: rl,
            onClose: function () {
              rl.resume();
              callback(null, undefined);
            }
          });
        } catch (error) {
          rl.resume();
          callback(error);
        }

        return;
      } catch (error) {
        process.stdout.write(
          '\\x1b[38;2;197;201;204m' +
          JSON.stringify({
            status: 'REJECTED',
            error: error.message,
            execution: 'NOT_EXECUTED'
          }, null, 2) +
          '\\x1b[0m\\n'
        );
        return callback(null, undefined);
      }
    }

    streamBegin(raw);


    const npmMatch = input.match(/^\.npm@\s+(.+)$/);

    if (npmMatch) {
      try {
        const result = ZERO_NPM.executeTarget(npmMatch[1].trim());
        process.stdout.write(
          '\\x1b[38;2;176;137;79m' +
          JSON.stringify(result, null, 2) +
          '\\x1b[0m\\n'
        );
        streamEnd('NPM_TARGET:' + result.status);
      } catch (error) {
        process.stdout.write(
          '\\x1b[38;2;197;201;204m' +
          JSON.stringify({
            status: 'REJECTED',
            error: error.message,
            execution: 'NOT_EXECUTED'
          }, null, 2) +
          '\\x1b[0m\\n'
        );
        streamEnd('NPM_TARGET_ERROR:' + error.message);
      }
      return callback(null, undefined);
    }

    const isJsonCommand =
      input.startsWith('{"command"') ||
      input.startsWith("{'command'");

    if (known.test(input) || isJsonCommand) {
      try {
        const keepRunning = execute(input);

        if (keepRunning === 'HELP') {
          banner();
          streamEnd('COMMAND:HELP');
          return callback(null, undefined);
        }

        if (keepRunning === false) {
          streamEnd('COMMAND:CLOSED');
          return;
        }

        streamEnd('COMMAND:COMPLETED');
        return callback(null, undefined);
      } catch (error) {
        streamEnd('COMMAND_ERROR:' + error.name);

        try {
          reportError(error, null, 'REPL_COMMAND');
        } catch (_) {
          callback(error);
          return;
        }

        return callback(null, undefined);
      }
    }

    return nativeEval.call(
      rl,
      cmd,
      context,
      filename,
      function (error, result) {
        if (error) {
          streamEnd('EVALUATION_ERROR:' + error.name);
        } else if (result === undefined) {
          streamEnd('RESULT:undefined');
        }

        callback(error, result);
      }
    );
  };

  rl.on('close', cleanup);
}


/* CONTINUOUS_SHOT_WINDOW_ESTIMATION.v1
 * principle: INCOMPLETE_DATA_MUST_NOT_STOP_ESTIMATION
 * mode: READ_ONLY  signing: NOT_AUTHORIZED  sending: NOT_AUTHORIZED  broadcast: DISABLED
 * UNKNOWN is not a stop order. Estimates are labelled OBSERVED / INFERRED / HYPOTHESIZED / VERIFIED.
 */
const ZERO_SHOT_POLICY = Object.freeze({
  schema: 'ZERO_SHOT_WINDOW_POLICY.v1',
  task: 'CONTINUOUS_SHOT_WINDOW_ESTIMATION',
  mode: 'READ_ONLY',
  principle: 'INCOMPLETE_DATA_MUST_NOT_STOP_ESTIMATION',
  requirements: Object.freeze({
    use_existing_market_data: true,
    use_existing_dossier_values: true,
    use_existing_calculation_routes: true,
    estimate_shot_timing_with_partial_inputs: true,
    calculate_candidate_spread: true,
    calculate_estimated_net_profit: true,
    estimate_gas_and_slippage: true,
    rank_candidate_execution_windows: true,
    retain_historical_estimates: true,
    refresh_market_observations_when_available: true
  }),
  evidence_classification: Object.freeze({
    OBSERVED: 'market or RPC data actually fetched',
    INFERRED: 'derived arithmetically from existing dossier values',
    HYPOTHESIZED: 'assumes inputs absent from every inspected source',
    VERIFIED: 'passed a reproducible check on this host'
  }),
  missing_input_behavior: Object.freeze({
    estimate_with_available_values: true,
    record_assumptions: true,
    record_uncertainty: true,
    do_not_replace_unknown_with_true: true,
    do_not_discard_partial_results: true
  }),
  profit_gate: Object.freeze({
    required_spread_percent: 0.566312,
    previous_observed_spread_percent: 0.195485,
    continue_timing_estimation_below_threshold: true,
    execution_allowed_below_threshold: false
  }),
  execution: Object.freeze({
    simulation: 'READ_ONLY',
    signing: 'NOT_AUTHORIZED',
    sending: 'NOT_AUTHORIZED',
    broadcast: 'DISABLED'
  })
});

const ZERO_SHOT_BASE = Object.freeze({
  /* recorded snapshot 2026-11-22T21:52:48Z (ZERO_ARBITRAGE_DRY_RUN.v3.json) */
  observed_spread_pct: 0.195485,
  observed_spread_evidence: 'OBSERVED',
  observed_gas_gwei: 0.117,
  eth_usd: 1721.09,
  weth_usd: 1720.95,
  /* refreshed read-only eth_gasPrice 2026-11-23 mainnet publicnode */
  gas_price_wei: 113760461,
  gas_price_evidence: 'OBSERVED',
  gas_price_block_mainnet: 26476879,
  gas_price_block_sepolia: 12194755,
  gas_price_wei_sepolia: 18,
  /* OBSERVED constant of the chain, not a market observation */
  block_seconds: 12,
  aave_premium_bps: 5,
  slippage_bps: 50,
  fee_legs_bps: Object.freeze([5, 30]),
  gas_units: Object.freeze({ flash_single: 300000, multi_hop: 450000 }),
  size_weth_default: 91,
  required_spread_pct: 0.566312
});

const ZERO_SHOT_DOSSIER = (function zeroShotLoadDossier() {
  const names = ['ZERO_FLASH_ARBITRAGE.computed.json', 'ZERO_EXECUTION_GATE.json', 'ZERO_GOLDEN_RATIO.json', 'FLASH_ARBITRAGE.json'];
  const loaded = {};
  for (let i = 0; i < names.length; i += 1) {
    try {
      loaded[names[i]] = JSON.parse(fs.readFileSync(path.join(process.cwd(), names[i]), 'utf8'));
    } catch (error) {
      loaded[names[i]] = null;
    }
  }
  const present = names.filter(function (name) { return loaded[name] !== null; });
  return Object.freeze({
    status: present.length ? 'LOADED_FROM_EXISTING_DOSSIER' : 'NOT_FOUND_IN_INSPECTED_SOURCES',
    loaded: Object.freeze(present),
    absent: Object.freeze(names.filter(function (name) { return loaded[name] === null; })),
    values: Object.freeze(loaded)
  });
})();

function zeroShotBands(costNoSlipPct, costWithSlipPct, gatePct) {
  return [
    { band: 'W1_ELIGIBLE_UNDER_ASSUMPTIONS', min_pct: costWithSlipPct, max_pct: null, action: 'CANDIDATE_ONLY_PENDING_HUMAN_APPROVAL_AND_EXTERNAL_VALUES' },
    { band: 'W2_GATE_PASS_COST_FAIL', min_pct: gatePct, max_pct: costWithSlipPct, action: 'DO_NOT_EXECUTE_GATE_ABORT_NET_NEGATIVE_WITH_SLIPPAGE' },
    { band: 'W3_COST_MET_GATE_FAIL', min_pct: costNoSlipPct, max_pct: gatePct, action: 'ABORT_GATE' },
    { band: 'W4_NEGATIVE_EDGE', min_pct: 0, max_pct: costNoSlipPct, action: 'ABORT_GATE' },
    { band: 'W5_ADVERSE', min_pct: null, max_pct: 0, action: 'ABORT_GATE' }
  ];
}

function zeroShotClassify(spreadPct, costNoSlipPct, costWithSlipPct, gatePct) {
  if (spreadPct < 0) { return 'W5_ADVERSE'; }
  if (spreadPct >= costWithSlipPct) { return 'W1_ELIGIBLE_UNDER_ASSUMPTIONS'; }
  if (spreadPct >= gatePct) { return 'W2_GATE_PASS_COST_FAIL'; }
  if (spreadPct >= costNoSlipPct) { return 'W3_COST_MET_GATE_FAIL'; }
  return 'W4_NEGATIVE_EDGE';
}

function zeroEstimateShotWindow(overrides) {
  const input = overrides || {};
  const spreadPct = Number.isFinite(input.observed_spread_pct) ? input.observed_spread_pct : ZERO_SHOT_BASE.observed_spread_pct;
  const sizeWeth = Number.isFinite(input.size_weth) ? input.size_weth : ZERO_SHOT_BASE.size_weth_default;
  const gasPriceWei = Number.isFinite(input.gas_price_wei) ? input.gas_price_wei : ZERO_SHOT_BASE.gas_price_wei;
  const slippageBps = Number.isFinite(input.slippage_bps) ? input.slippage_bps : ZERO_SHOT_BASE.slippage_bps;
  const gasUnits = Number.isFinite(input.gas_units) ? input.gas_units : ZERO_SHOT_BASE.gas_units.flash_single;
  const gatePct = ZERO_SHOT_BASE.required_spread_pct;

  const feePct = ZERO_SHOT_BASE.fee_legs_bps.reduce(function (sum, bps) { return sum + bps / 100; }, 0);
  const premiumPct = ZERO_SHOT_BASE.aave_premium_bps / 100;
  const slippagePct = slippageBps / 100;

  const gasEth = gasUnits * gasPriceWei / 1e18;
  const gasPctOfSize = sizeWeth > 0 ? (gasEth / sizeWeth) * 100 : null;
  const gasUsd = gasEth * ZERO_SHOT_BASE.eth_usd;

  const costNoSlipPct = premiumPct + feePct + (gasPctOfSize === null ? 0 : gasPctOfSize);
  const costWithSlipPct = costNoSlipPct + slippagePct;

  function netTable(atSpreadPct) {
    const grossWeth = sizeWeth * atSpreadPct / 100;
    const grossUsd = grossWeth * ZERO_SHOT_BASE.eth_usd;
    const netNoSlipWeth = grossWeth - sizeWeth * costNoSlipPct / 100;
    const netWithSlipWeth = grossWeth - sizeWeth * costWithSlipPct / 100;
    return {
      spread_pct: Number(atSpreadPct.toFixed(6)),
      size_weth: sizeWeth,
      gross_weth: Number(grossWeth.toFixed(6)),
      gross_usd: Number(grossUsd.toFixed(2)),
      net_no_slippage_weth: Number(netNoSlipWeth.toFixed(6)),
      net_no_slippage_usd: Number((netNoSlipWeth * ZERO_SHOT_BASE.eth_usd).toFixed(2)),
      net_with_slippage_weth: Number(netWithSlipWeth.toFixed(6)),
      net_with_slippage_usd: Number((netWithSlipWeth * ZERO_SHOT_BASE.eth_usd).toFixed(2)),
      evidence: 'INFERRED'
    };
  }

  const horizons = [1, 5, 25, 100, 300, 900];
  const horizonWindows = horizons.map(function (blocks) {
    return {
      blocks_ahead: blocks,
      seconds_ahead: blocks * ZERO_SHOT_BASE.block_seconds,
      estimated_utc: new Date(Date.now() + blocks * ZERO_SHOT_BASE.block_seconds * 1000).toISOString(),
      spread_evidence: 'NOT_OBSERVABLE_NO_LIVE_QUOTE_SOURCE',
      spread_estimate_pct: 'HYPOTHESIZED_UNRESOLVED',
      timing_evidence: 'INFERRED_FROM_BLOCK_CADENCE_12S',
      readiness: 'PARTIAL_EXTERNAL_VALUES_STILL_MISSING'
    };
  });

  const bands = zeroShotBands(costNoSlipPct, costWithSlipPct, gatePct).map(function (band) {
    return {
      band: band.band,
      spread_pct_min: band.min_pct === null ? null : Number(band.min_pct.toFixed(6)),
      spread_pct_max: band.max_pct === null ? null : Number(band.max_pct.toFixed(6)),
      action: band.action,
      evidence: 'INFERRED'
    };
  });

  const currentBand = zeroShotClassify(spreadPct, costNoSlipPct, costWithSlipPct, gatePct);
  const deficitToGate = Number((gatePct - spreadPct).toFixed(6));
  const deficitToEligible = Number((costWithSlipPct - spreadPct).toFixed(6));

  return {
    schema: 'ZERO_SHOT_WINDOW_ESTIMATE.v1',
    task: 'CONTINUOUS_SHOT_WINDOW_ESTIMATION',
    mode: 'READ_ONLY',
    generated_utc: new Date().toISOString(),
    estimated_shot_windows: [
      {
        rank: 1,
        band: 'W1_ELIGIBLE_UNDER_ASSUMPTIONS',
        conditional: 'observed_spread_pct >= ' + costWithSlipPct.toFixed(6),
        timing: horizonWindows,
        deficit_pct: deficitToEligible,
        evidence: 'HYPOTHESIZED',
        note: 'no live quote source exists, so the time at which this band is reached is not derivable from any inspected source'
      },
      {
        rank: 2,
        band: 'W2_GATE_PASS_COST_FAIL',
        conditional: gatePct.toFixed(6) + ' <= observed_spread_pct < ' + costWithSlipPct.toFixed(6),
        deficit_pct: deficitToGate,
        evidence: 'INFERRED',
        note: 'gate passes but the 50bps slippage assumption makes net negative'
      },
      {
        rank: 3,
        band: 'W3_COST_MET_GATE_FAIL',
        conditional: costNoSlipPct.toFixed(6) + ' <= observed_spread_pct < ' + gatePct.toFixed(6),
        deficit_pct: deficitToGate,
        evidence: 'INFERRED'
      },
      {
        rank: 4,
        band: 'W4_NEGATIVE_EDGE',
        conditional: '0 <= observed_spread_pct < ' + costNoSlipPct.toFixed(6),
        deficit_pct: deficitToGate,
        evidence: 'INFERRED'
      }
    ],
    candidate_ranking: [
      {
        rank: 1,
        band: 'W1_ELIGIBLE_UNDER_ASSUMPTIONS',
        spread_required_pct: Number(costWithSlipPct.toFixed(6)),
        distance_pct: deficitToEligible,
        meets_gate: true,
        meets_cost_floor: true,
        executability: 'CANDIDATE_ONLY_PENDING_HUMAN_APPROVAL_AND_EXTERNAL_VALUES'
      },
      {
        rank: 2,
        band: 'W2_GATE_PASS_COST_FAIL',
        spread_required_pct: gatePct,
        distance_pct: deficitToGate,
        meets_gate: true,
        meets_cost_floor: false,
        executability: 'NOT_EXECUTABLE_NET_NEGATIVE_WITH_SLIPPAGE'
      },
      {
        rank: 3,
        band: 'W3_COST_MET_GATE_FAIL',
        spread_required_pct: Number(costNoSlipPct.toFixed(6)),
        distance_pct: Number((costNoSlipPct - spreadPct).toFixed(6)),
        meets_gate: false,
        meets_cost_floor: true,
        executability: 'ABORT_GATE'
      },
      {
        rank: 4,
        band: 'W4_NEGATIVE_EDGE',
        spread_required_pct: 0,
        distance_pct: Number(Math.max(0, -spreadPct).toFixed(6)),
        meets_gate: false,
        meets_cost_floor: false,
        executability: 'ABORT_GATE'
      },
      {
        rank: 5,
        band: 'W5_ADVERSE',
        spread_required_pct: null,
        distance_pct: null,
        meets_gate: false,
        meets_cost_floor: false,
        executability: 'ABORT_GATE'
      }
    ],
    best_available_shot_window: {
      band: 'W1_ELIGIBLE_UNDER_ASSUMPTIONS',
      spread_required_pct: Number(costWithSlipPct.toFixed(6)),
      distance_pct: deficitToEligible,
      timing: 'NOT_DERIVABLE_NO_LIVE_QUOTE_SOURCE',
      executable_now: false,
      executable_now_reason: 'spread below requirement, external values unresolved, human approval absent',
      evidence: 'INFERRED_THRESHOLD_WITH_HYPOTHESIZED_TIMING'
    },
    calculation_inputs: {
      observed_spread_pct: { value: spreadPct, evidence: 'OBSERVED', source: 'recorded snapshot 2026-11-22T21:52:48Z' },
      required_spread_pct: { value: gatePct, evidence: 'VERIFIED', source: 'ZERO_EXECUTION_GATE profit gate' },
      size_weth: { value: sizeWeth, evidence: 'INFERRED', source: 'recorded size table default' },
      eth_usd: { value: ZERO_SHOT_BASE.eth_usd, evidence: 'OBSERVED', source: 'recorded snapshot' },
      gas_units: { value: gasUnits, evidence: 'INFERRED', source: 'recorded flash_loan_single gas unit estimate' },
      gas_price_wei: { value: gasPriceWei, evidence: 'OBSERVED', source: 'read-only eth_gasPrice mainnet' },
      fee_legs_bps: { value: ZERO_SHOT_BASE.fee_legs_bps, evidence: 'INFERRED', source: 'uniswap v3 5bps + v2 30bps legs' },
      aave_premium_bps: { value: ZERO_SHOT_BASE.aave_premium_bps, evidence: 'INFERRED', source: 'FLASH_LOAN_FEE_BPS' },
      slippage_bps: { value: slippageBps, evidence: 'HYPOTHESIZED', source: 'max_slippage_bps assumption' },
      derived: {
        fee_pct: Number(feePct.toFixed(6)),
        premium_pct: Number(premiumPct.toFixed(6)),
        slippage_pct: slippagePct,
        gas_pct: gasPctOfSize === null ? null : Number(gasPctOfSize.toFixed(9)),
        cost_no_slippage_pct: Number(costNoSlipPct.toFixed(6)),
        cost_with_slippage_pct: Number(costWithSlipPct.toFixed(6))
      }
    },
    assumptions: [
      { id: 'A1', statement: 'slippage is 50 bps of notional on both legs', evidence: 'HYPOTHESIZED', affects: 'cost floor and net profit' },
      { id: 'A2', statement: 'Aave V3 flash premium is 5 bps', evidence: 'INFERRED', affects: 'cost floor' },
      { id: 'A3', statement: 'legs are v3 5bps and v2 30bps', evidence: 'INFERRED', affects: 'fee total' },
      { id: 'A4', statement: 'flash loan path burns 300000 gas', evidence: 'INFERRED', affects: 'gas cost' },
      { id: 'A5', statement: 'trade size is 91 WETH', evidence: 'INFERRED', affects: 'absolute net profit' },
      { id: 'A6', statement: 'recorded 0.195485% spread still represents the market', evidence: 'HYPOTHESIZED', affects: 'every estimate derived from it' },
      { id: 'A7', statement: 'pool depth is sufficient for the size without extra impact', evidence: 'HYPOTHESIZED', affects: 'slippage realism' }
    ],
    estimated_spread: {
      observed_pct: spreadPct,
      observed_evidence: 'OBSERVED',
      observed_source: 'ZERO_ARBITRAGE_DRY_RUN.v3.json snapshot 2026-11-22T21:52:48Z',
      observed_age_hours: Number(((Date.now() - Date.parse('2026-11-22T21:52:48Z')) / 3600000).toFixed(3)),
      observed_age_evidence: 'INFERRED_FROM_TIMESTAMPS',
      refreshed_pct: 'NOT_REFRESHED',
      refreshed_evidence: 'NOT_OBSERVABLE_NO_LIVE_QUOTE_SOURCE',
      classified_band: currentBand,
      gate_pct: gatePct,
      gate_evidence: 'VERIFIED',
      cost_no_slippage_pct: Number(costNoSlipPct.toFixed(6)),
      cost_with_slippage_pct: Number(costWithSlipPct.toFixed(6)),
      cost_evidence: 'INFERRED',
      deficit_to_gate_pct: deficitToGate,
      deficit_to_eligible_pct: deficitToEligible,
      gate_below_cost_floor: gatePct < costWithSlipPct
    },
    estimated_net_profit: {
      at_observed_spread: netTable(spreadPct),
      at_gate_spread: netTable(gatePct),
      at_eligible_spread: netTable(costWithSlipPct),
      evidence: 'INFERRED',
      sign_convention: 'negative means loss in WETH and USD at eth_usd ' + ZERO_SHOT_BASE.eth_usd
    },
    gas_estimate: {
      gas_units: gasUnits,
      gas_price_wei: gasPriceWei,
      gas_price_evidence: ZERO_SHOT_BASE.gas_price_evidence,
      gas_price_basis: 'eth_gasPrice mainnet block ' + ZERO_SHOT_BASE.gas_price_block_mainnet,
      gas_cost_eth: Number(gasEth.toFixed(12)),
      gas_cost_usd: Number(gasUsd.toFixed(6)),
      gas_pct_of_size: gasPctOfSize === null ? null : Number(gasPctOfSize.toFixed(9)),
      sepolia_gas_price_wei: ZERO_SHOT_BASE.gas_price_wei_sepolia,
      evidence: 'OBSERVED_PLUS_INFERRED'
    },
    slippage_assumption: {
      slippage_bps: slippageBps,
      slippage_pct: slippagePct,
      evidence: 'HYPOTHESIZED',
      source: 'ZERO_ARBITRAGE_DRY_RUN slippage.max_slippage_bps (assumed, not measured)',
      aave_premium_bps: ZERO_SHOT_BASE.aave_premium_bps,
      aave_premium_evidence: 'INFERRED'
    },
    candidate_bands: bands,
    missing_inputs: [
      { field: 'paymaster_contract_address', status: 'EXTERNAL_VALUE_UNRESOLVED', blocks: 'sponsorship and UserOp gas fields' },
      { field: 'bundler_url', status: 'EXTERNAL_ENDPOINT_UNRESOLVED', blocks: 'submission route' },
      { field: 'receiver_contract_address', status: 'NOT_FOUND_IN_INSPECTED_ARTIFACTS', blocks: 'calldata target' },
      { field: 'arbitrage_calldata', status: 'UNRESOLVED', blocks: 'exact simulated transaction' },
      { field: 'allowance_token', status: 'BLOCKED_EXTERNAL', blocks: 'allowance check' },
      { field: 'allowance_spender', status: 'BLOCKED_EXTERNAL', blocks: 'allowance check' },
      { field: 'live_spread_source', status: 'NOT_FOUND_IN_INSPECTED_SOURCES', blocks: 'spread refresh and shot timing' }
    ],
    confidence_and_uncertainty: {
      confidence: 'LOW',
      spread_confidence: 'SINGLE_SNAPSHOT_ONLY',
      timing_confidence: 'NONE',
      cost_confidence: 'MEDIUM_INFERRED_FROM_RECORDED_CONSTANTS',
      gas_confidence: 'MEDIUM_OBSERVED_AT_ONE_BLOCK',
      uncertainties: [
        'only one spread snapshot exists, so no drift or mean-reversion rate can be estimated',
        'slippage is an assumption, not a measured value',
        'gas price is a single-block observation and varies',
        'no receiver contract, so calldata and real gas units are unverified',
        'pool depth and trade size impact are not observable without a quote source'
      ]
    },
    execution_eligibility: {
      gate_verdict: spreadPct >= gatePct ? 'PASS' : 'ABORT',
      eligible_now: spreadPct >= costWithSlipPct && false,
      eligible_now_reason: 'external values unresolved and human approval absent',
      shares_present: true,
      signing: 'NOT_AUTHORIZED',
      sending: 'NOT_AUTHORIZED',
      broadcast: 'DISABLED',
      human_approval: 'REQUIRED'
    }
  };
}

/* PHYSICAL_LATENCY_IMMEDIATE_SHOT.v1
 * principle: LATENCY_AWARE_EXECUTION_WINDOW
 * READ_ONLY. Measured values and estimated values are never mixed.
 */
const ZERO_LATENCY_MODEL = Object.freeze({
  schema: 'ZERO_LATENCY_MODEL.v1',
  record_unit: 'milliseconds',
  components: Object.freeze([
    'market_data_ingestion',
    'quote_timestamp_age',
    'rpc_round_trip',
    'block_observation',
    'calculation',
    'bundler_submission_estimate',
    'inclusion_estimate'
  ]),
  preserve_individual_measurements: true,
  distinguish_measured_from_estimated: true
});

function zeroMedian(values) {
  if (!values || !values.length) { return null; }
  const sorted = values.slice().sort(function (a, b) { return a - b; });
  return sorted[Math.floor(sorted.length / 2)];
}

function zeroEstimateLatencyShot(measured, overrides) {
  const m = measured || {};
  const o = overrides || {};
  const eth = (m.chains && m.chains.ethereum) || {};
  const sep = (m.chains && m.chains.sepolia) || {};
  const rpcMain = eth.rpc_round_trip_ms || {};
  const rpcSep = sep.rpc_round_trip_ms || {};
  const ingest = (m.market_data_ingestion && m.market_data_ingestion.samples_ms) || null;
  const calc = m.calculation_latency || null;
  const blockObs = eth.block_observation || {};
  const sepObs = sep.block_observation || {};

  const ingestMs = zeroMedian(ingest);
  const calcMs = calc ? calc.median_ms : null;
  /* no bundler endpoint exists in any inspected source: estimated, never measured */
  const bundler = o.bundler_submission_ms || {
    p50_ms: 450,
    p90_ms: 900,
    evidence: 'HYPOTHESIZED',
    note: 'no bundler endpoint exists in any inspected source; public-bundler range is assumed, not measured'
  };
  const blockSeconds = 12;
  const inclusion = {
    blocks_p50: 1,
    blocks_p90: 2,
    block_seconds: blockSeconds,
    p50_ms: blockSeconds * 1000,
    p90_ms: blockSeconds * 2000,
    evidence: 'INFERRED_FROM_OBSERVED_BLOCK_CADENCE',
    note: 'inclusion block count is assumed, not observed from a submitted bundle'
  };

  const known = [ingestMs, rpcMain.median_ms, calcMs, bundler.p50_ms];
  const unknownCount = known.filter(function (v) { return !Number.isFinite(v); }).length;
  const preInclusionMs = Number(known.reduce(function (sum, v) { return sum + (Number.isFinite(v) ? v : 0); }, 0).toFixed(3));

  const quoteAgeMs = Date.now() - Date.parse('2026-11-22T21:52:48Z');

  const spreadPct = ZERO_SHOT_BASE.observed_spread_pct;
  const gatePct = ZERO_SHOT_BASE.required_spread_pct;

  const decayRates = [0, 0.5, 2, 10];
  const adjusted = {};
  decayRates.forEach(function (rate) {
    const seconds = (preInclusionMs + inclusion.p50_ms) / 1000;
    const factor = Math.exp(-(rate / 100) * seconds);
    adjusted['decay_' + String(rate).replace('.', '_') + '_pct_per_s'] = {
      decay_pct_per_s: rate,
      factor_after_latency: Number(factor.toFixed(6)),
      spread_before_pct: spreadPct,
      spread_after_pct: Number((spreadPct * factor).toFixed(6)),
      evidence: rate === 0 ? 'INFERRED_NO_DECAY_ASSUMED' : 'HYPOTHESIZED'
    };
  });

  const spreadsToTest = [
    { id: 'RECORDED_SPREAD', spread_pct: spreadPct, evidence: 'OBSERVED' },
    { id: 'PROFIT_GATE_SPREAD', spread_pct: gatePct, evidence: 'VERIFIED' },
    { id: 'COST_FLOOR_SPREAD', spread_pct: 0.900038, evidence: 'INFERRED' }
  ];

  const candidates = [];
  spreadsToTest.forEach(function (scenario) {
    decayRates.forEach(function (rate) {
      const seconds = (preInclusionMs + inclusion.p50_ms) / 1000;
      const factor = Math.exp(-(rate / 100) * seconds);
      const after = Number((scenario.spread_pct * factor).toFixed(6));
      const est = zeroEstimateShotWindow({ observed_spread_pct: after });
      const net = est.estimated_net_profit.at_observed_spread;
      const meetsGate = after >= gatePct;
      const profitable = net.net_with_slippage_usd > 0;
      candidates.push({
        id: scenario.id + '__decay_' + String(rate).replace('.', '_'),
        scenario_spread_pct: scenario.spread_pct,
        scenario_evidence: scenario.evidence,
        decay_pct_per_s: rate,
        latency_ms: Number((preInclusionMs + inclusion.p50_ms).toFixed(3)),
        spread_after_latency_pct: after,
        gate_verdict: meetsGate ? 'PASS' : 'ABORT',
        net_no_slippage_usd: net.net_no_slippage_usd,
        net_with_slippage_usd: net.net_with_slippage_usd,
        net_with_slippage_weth: net.net_with_slippage_weth,
        eligible: meetsGate && profitable,
        evidence: 'INFERRED'
      });
    });
  });

  const eligible = candidates.filter(function (c) { return c.eligible; });
  eligible.sort(function (a, b) { return b.net_with_slippage_usd - a.net_with_slippage_usd; });

  return {
    schema: 'ZERO_LATENCY_SHOT_ESTIMATE.v1',
    task: 'PHYSICAL_LATENCY_IMMEDIATE_SHOT',
    mode: 'READ_ONLY',
    principle: 'LATENCY_AWARE_EXECUTION_WINDOW',
    generated_utc: new Date().toISOString(),
    latency_model: ZERO_LATENCY_MODEL,
    physical_latency_ms: {
      market_data_ingestion_ms: ingestMs,
      market_data_ingestion_samples_ms: ingest,
      market_data_ingestion_evidence: 'OBSERVED',
      rpc_round_trip_ms_mainnet: rpcMain.median_ms,
      rpc_round_trip_samples_ms_mainnet: rpcMain.samples_ms || null,
      rpc_round_trip_ms_sepolia: rpcSep.median_ms,
      rpc_round_trip_samples_ms_sepolia: rpcSep.samples_ms || null,
      rpc_evidence: rpcMain.samples_ms ? 'OBSERVED' : 'UNKNOWN',
      calculation_ms: calcMs,
      calculation_samples_ms: calc ? calc.samples_ms : null,
      calculation_evidence: calc ? 'OBSERVED' : 'UNKNOWN',
      bundler_submission_ms_p50: bundler.p50_ms,
      bundler_submission_ms_p90: bundler.p90_ms,
      bundler_submission_evidence: bundler.evidence,
      pre_inclusion_total_ms_p50: preInclusionMs,
      pre_inclusion_total_ms_p90: Number((preInclusionMs - bundler.p50_ms + bundler.p90_ms).toFixed(3)),
      unknown_components: unknownCount,
      evidence: 'MIXED_SEE_EACH_COMPONENT'
    },
    rpc_latency_ms: {
      mainnet: {
        samples_ms: rpcMain.samples_ms || null,
        first_request_ms: rpcMain.first_request_ms === undefined ? null : rpcMain.first_request_ms,
        min_ms: rpcMain.min_ms === undefined ? null : rpcMain.min_ms,
        median_ms: rpcMain.median_ms === undefined ? null : rpcMain.median_ms,
        max_ms: rpcMain.max_ms === undefined ? null : rpcMain.max_ms,
        mean_ms: rpcMain.mean_ms === undefined ? null : rpcMain.mean_ms,
        evidence: rpcMain.samples_ms ? 'OBSERVED' : 'UNKNOWN'
      },
      sepolia: {
        samples_ms: rpcSep.samples_ms || null,
        first_request_ms: rpcSep.first_request_ms === undefined ? null : rpcSep.first_request_ms,
        min_ms: rpcSep.min_ms === undefined ? null : rpcSep.min_ms,
        median_ms: rpcSep.median_ms === undefined ? null : rpcSep.median_ms,
        max_ms: rpcSep.max_ms === undefined ? null : rpcSep.max_ms,
        mean_ms: rpcSep.mean_ms === undefined ? null : rpcSep.mean_ms,
        evidence: rpcSep.samples_ms ? 'OBSERVED' : 'UNKNOWN'
      }
    },
    block_observation_delay_ms: {
      mainnet: blockObs.observation_delay_ms === undefined ? 'UNKNOWN' : blockObs.observation_delay_ms,
      mainnet_block: blockObs.block_number === undefined ? 'UNKNOWN' : blockObs.block_number,
      sepolia: sepObs.observation_delay_ms === undefined ? 'UNKNOWN' : sepObs.observation_delay_ms,
      sepolia_block: sepObs.block_number === undefined ? 'UNKNOWN' : sepObs.block_number,
      evidence: 'OBSERVED',
      note: 'delay from block timestamp to local observation; bounded by the 12s cadence'
    },
    quote_age_ms: {
      value_ms: quoteAgeMs,
      value_hours: Number((quoteAgeMs / 3600000).toFixed(3)),
      source_timestamp_utc: '2026-11-22T21:52:48Z',
      evidence: 'INFERRED_FROM_TIMESTAMPS',
      note: 'the recorded spread is this old; no live quote source exists to refresh it'
    },
    estimated_inclusion_latency_ms: inclusion,
    estimated_end_to_end_latency_ms: {
      p50_ms: Number((preInclusionMs + inclusion.p50_ms).toFixed(3)),
      p90_ms: Number((preInclusionMs - bundler.p50_ms + bundler.p90_ms + inclusion.p90_ms).toFixed(3)),
      evidence: 'MIXED_OBSERVED_PLUS_HYPOTHESIZED'
    },
    latency_adjusted_spread: {
      observed_spread_pct: spreadPct,
      gate_pct: gatePct,
      variants: adjusted,
      decay_rate_evidence: 'UNKNOWN_NO_TICK_OR_QUOTE_HISTORY',
      note: 'no decay coefficient is measurable from any inspected source; variants are explicit assumptions'
    },
    latency_sensitive_dislocations: {
      required_persistence_ms: Number((preInclusionMs + inclusion.p50_ms).toFixed(3)),
      minimum_profitable_spread_pct: 0.900038,
      current_spread_vs_minimum_pct: Number((spreadPct - 0.900038).toFixed(6)),
      classification: 'NO_LATENCY_SENSITIVE_DISLOCATION_PRESENT',
      evidence: 'INFERRED',
      note: 'a dislocation only becomes latency-critical when its spread exceeds the cost floor; the recorded spread does not'
    },
    estimated_net_profit: {
      at_observed_spread_with_latency: zeroEstimateShotWindow({ observed_spread_pct: spreadPct }).estimated_net_profit.at_observed_spread,
      evidence: 'INFERRED'
    },
    immediate_shot_candidates: candidates,
    candidate_ranking: candidates
      .slice()
      .sort(function (a, b) { return b.net_with_slippage_usd - a.net_with_slippage_usd; })
      .slice(0, 5)
      .map(function (c, i) {
        return { rank: i + 1, id: c.id, spread_after_latency_pct: c.spread_after_latency_pct, net_with_slippage_usd: c.net_with_slippage_usd, gate_verdict: c.gate_verdict, eligible: c.eligible };
      }),
    best_candidate: eligible.length
      ? { id: eligible[0].id, net_with_slippage_usd: eligible[0].net_with_slippage_usd, spread_after_latency_pct: eligible[0].spread_after_latency_pct, evidence: 'INFERRED' }
      : { id: null, status: 'NO_ELIGIBLE_CANDIDATE', reason: 'every candidate fails the profit gate or nets negative after latency', nearest: { id: 'COST_FLOOR_SPREAD__decay_0', required_spread_pct: 0.900038, distance_pct: Number((0.900038 - spreadPct).toFixed(6)) }, evidence: 'INFERRED' },
    uncertainty: {
      confidence: 'LOW',
      measured_components: ['market_data_ingestion', 'rpc_round_trip', 'calculation', 'block_observation', 'quote_age'],
      estimated_components: ['bundler_submission', 'inclusion_blocks'],
      unknown_components: ['spread_decay_rate', 'live_spread', 'mempool_competition', 'receiver_gas_units'],
      notes: [
        'RPC samples are from one host and one public endpoint, single run',
        'first request in each series is slower (connection setup) and is preserved separately',
        'inclusion assumes 1-2 blocks; no bundle has ever been submitted',
        'decay rate is assumed; no tick or quote history exists',
        'the recorded spread is 11.4h old, so quote_age dominates every other latency term'
      ]
    },
    execution_eligibility: {
      eligible_now: false,
      gate_verdict: spreadPct >= gatePct ? 'PASS' : 'ABORT',
      reasons: [
        'recorded spread below profit gate',
        'quote age exceeds 11 hours with no refresh source',
        'bundler endpoint unresolved',
        'paymaster receiver calldata allowance unresolved',
        'human approval for signing not granted'
      ],
      simulation: 'READ_ONLY',
      signing: 'NOT_AUTHORIZED',
      sending: 'NOT_AUTHORIZED',
      broadcast: 'DISABLED'
    }
  };
}

/* GHOST_WINDOW_MODE.v1
 * principle: TIME_WINDOW_ESTIMATION_MODE, not a new monitoring system
 * Consumes the timing terms the existing latency route already gathered, plus the
 * market observation route, and answers one question: is the window still open when
 * our transaction can be included.
 * No timing constant is a rule. Every term is an override-able distribution.
 * READ_ONLY. Measured, inferred and hypothesized values stay labelled.
 */
const ZERO_GHOST_CALIBRATION = Object.freeze({
  schema: 'ZERO_GHOST_WINDOW_CALIBRATION.v1',
  measured_utc: '2026-11-23T09:41:02Z',
  slot_ms: Object.freeze({
    value: 12000,
    samples: 11,
    variance_ms: 0,
    evidence: 'OBSERVED',
    note: '11 consecutive intervals, all exactly 12000; a cadence prior, not a guarantee for inclusion'
  }),
  rpc_rtt_ms: Object.freeze({ p50: 94, min: 90, max: 177, method: 'eth_blockNumber', evidence: 'OBSERVED' }),
  get_block_rtt_ms: Object.freeze({ p50: 100, min: 93, max: 104, evidence: 'OBSERVED' }),
  polling_ms: Object.freeze({ value: 25, evidence: 'OBSERVED' }),
  detection_lag_ms: Object.freeze({
    samples: Object.freeze([1571, 3392, 3651]),
    min: 1571,
    p50: 3392,
    evidence: 'OBSERVED',
    derivation: 'block.timestamp at the moment our poll first saw the head, minus block.timestamp',
    note: 'not pure network propagation: polling wait and rpc rtt are included'
  }),
  propagation_residual_ms: Object.freeze({
    value: 1446,
    derivation: 'min(detection_lag) - polling - get_block_rtt = 1571 - 25 - 100',
    evidence: 'INFERRED',
    note: 'the part of detection lag we do not control with local code'
  }),
  bundler_ms: Object.freeze({
    p50: 450,
    p90: 900,
    evidence: 'HYPOTHESIZED',
    note: 'no bundler endpoint exists in any inspected source; range is assumed'
  }),
  inclusion: Object.freeze({
    model: 'UNIFORM_WITHIN_SLOT',
    expected_wait_ms: 6000,
    worst_wait_ms: 12000,
    evidence: 'HYPOTHESIZED_MODEL',
    note: 'a submission at a random point in a slot waits slot/2 on average; inclusion is never 12000 by rule'
  }),
  cost_floor_pct: Object.freeze({ v2_v2: 0.6, evidence: 'INFERRED' }),
  profit_gate_pct: 0.566312
});

function zeroGhostNumber(value, fallback) {
  return Number.isFinite(value) ? Number(value) : fallback;
}

/* LATENCY補正: separates each delay instead of summing a single observation delay */
function zeroGhostLatencyCorrect(input) {
  const i = input || {};
  const cal = ZERO_GHOST_CALIBRATION;
  const polling = zeroGhostNumber(i.polling_ms, cal.polling_ms.value);
  const rpc = zeroGhostNumber(i.rpc_rtt_ms, cal.get_block_rtt_ms.p50);
  const propagation = zeroGhostNumber(i.propagation_residual_ms, cal.propagation_residual_ms.value);
  const detection = zeroGhostNumber(i.detection_lag_ms, polling + rpc + propagation);
  const bundler = zeroGhostNumber(i.bundler_ms, cal.bundler_ms.p50);
  const slot = zeroGhostNumber(i.slot_ms, cal.slot_ms.value);
  const measuredDetection = Number.isFinite(i.detection_lag_ms);
  const provided = [i.polling_ms, i.rpc_rtt_ms, i.propagation_residual_ms, i.detection_lag_ms, i.bundler_ms, i.slot_ms]
    .filter(function (v) { return Number.isFinite(v); }).length;

  return {
    schema: 'ZERO_GHOST_LATENCY_CORRECTION.v1',
    components_ms: {
      polling: { value_ms: polling, evidence: Number.isFinite(i.polling_ms) ? 'OBSERVED' : 'OBSERVED_CALIBRATION' },
      rpc_round_trip: { value_ms: rpc, evidence: Number.isFinite(i.rpc_rtt_ms) ? 'OBSERVED' : 'OBSERVED_CALIBRATION' },
      propagation_residual: { value_ms: propagation, evidence: Number.isFinite(i.propagation_residual_ms) ? 'INFERRED' : 'INFERRED_CALIBRATION' },
      detection_total: { value_ms: detection, evidence: measuredDetection ? 'OBSERVED' : 'INFERRED_SUM' },
      bundler_submission: { value_ms: bundler, evidence: Number.isFinite(i.bundler_ms) ? 'HYPOTHESIZED_OVERRIDE' : 'HYPOTHESIZED_CALIBRATION' }
    },
    slot_ms: { value_ms: slot, evidence: Number.isFinite(i.slot_ms) ? 'OVERRIDE' : 'OBSERVED_CALIBRATION' },
    submit_offset_ms: Number((detection + bundler).toFixed(3)),
    overrides_supplied: provided,
    confidence: provided >= 5 ? 'HIGH' : provided >= 2 ? 'MEDIUM' : 'LOW',
    note: 'a single observed block-lag number conflates four delays; this returns them separately'
  };
}

/* 残存時間と着弾スロット。inclusion は規則ではなく分布として扱う */
function zeroGhostWindowEvaluate(input) {
  const i = input || {};
  const cal = ZERO_GHOST_CALIBRATION;
  const lat = zeroGhostLatencyCorrect(i.latency || i);
  const slot = lat.slot_ms.value_ms;
  const offset = lat.submit_offset_ms;
  const elapsed = zeroGhostNumber(i.elapsed_since_block_ms, 0);
  const persist = zeroGhostNumber(i.persistence_blocks, 1);
  const spread = Number.isFinite(i.spread_pct) ? i.spread_pct : null;
  const decay = zeroGhostNumber(i.decay_pct_per_s, 0);
  const gate = zeroGhostNumber(i.gate_pct, cal.profit_gate_pct);
  const floor = zeroGhostNumber(i.cost_floor_pct, cal.cost_floor_pct.v2_v2);

  /* submit moment measured from the block that produced the dislocation */
  const submitAt = Math.max(elapsed, offset);
  /* landing slot index counted from that same block; a submission at a random point
   * in a slot lands in the next boundary on average slot/2 later, never at slot by rule */
  const landingIndex = Math.max(1, Math.ceil(submitAt / slot));
  const residue = submitAt % slot;
  const waitToBoundary = Number((residue === 0 ? slot : slot - residue).toFixed(3));
  const windowCloseOffset = persist * slot;
  const remaining = Number((windowCloseOffset - elapsed).toFixed(3));
  const execMs = Number(((submitAt - elapsed) + waitToBoundary).toFixed(3));

  const adjustedSpread = spread === null ? null : Number((spread * Math.exp(-(decay / 100) * ((submitAt + waitToBoundary) / 1000))).toFixed(6));

  let verdict;
  const reasons = [];
  if (spread === null) {
    verdict = 'UNKNOWN_SPREAD';
    reasons.push('no spread supplied; window timing is estimated but profitability cannot be judged');
  } else if (spread < floor) {
    verdict = 'NO_EDGE_BELOW_COST_FLOOR';
    reasons.push('spread ' + spread + '% is below the cost floor ' + floor + '%');
    reasons.push('a sub-floor dislocation is not corrected by anyone, so its window stays open and stays unprofitable');
  } else if (landingIndex < persist) {
    verdict = 'CAPTURABLE_BEFORE_CLOSE';
    reasons.push('earliest inclusion is slot +' + landingIndex + ' but the dislocation survives ' + persist + ' slots');
  } else if (landingIndex === persist) {
    verdict = 'FEE_RACE_AT_CORRECTION';
    reasons.push('earliest inclusion lands in the same slot that corrects the dislocation');
    reasons.push('capture then depends on priority-fee ordering inside that slot, not on latency');
  } else {
    verdict = 'GHOST_LATE';
    reasons.push('earliest inclusion is slot +' + landingIndex + ' but the window closes at slot +' + persist);
  }
  if (adjustedSpread !== null && adjustedSpread < gate) {
    reasons.push('latency-adjusted spread ' + adjustedSpread + '% is below the gate ' + gate + '%');
  }

  const assumptions = [];
  if (!Number.isFinite(i.persistence_blocks)) { assumptions.push('persistence_blocks defaulted to 1 (UNMEASURED)'); }
  if (!Number.isFinite(i.decay_pct_per_s)) { assumptions.push('decay defaulted to 0 pct/s (NO_DECAY_ASSUMED)'); }
  if (!Number.isFinite(i.elapsed_since_block_ms)) { assumptions.push('elapsed_since_block defaulted to 0 (window treated as just opened)'); }

  return {
    schema: 'ZERO_GHOST_WINDOW_ESTIMATE.v1',
    mode: 'GHOST_WINDOW_MODE',
    window_state: remaining > 0 ? 'OPEN' : 'CLOSED',
    open_offset_ms: lat.components_ms.detection_total.value_ms,
    close_offset_ms: windowCloseOffset,
    elapsed_ms: elapsed,
    remaining_ms: remaining,
    submit_offset_ms: Number(submitAt.toFixed(3)),
    landing_slot_index: landingIndex,
    wait_to_next_boundary_ms: waitToBoundary,
    expected_inclusion_wait_ms: slot / 2,
    expected_inclusion_wait_basis: 'UNIFORM_WITHIN_SLOT_PRIOR',
    worst_inclusion_wait_ms: slot,
    estimated_execution_ms: execMs,
    persistence_blocks: persist,
    candidate_spread_pct: spread,
    latency_adjusted_spread_pct: adjustedSpread,
    profit_gate_pct: gate,
    cost_floor_pct: floor,
    verdict: verdict,
    reasons: reasons,
    assumptions: assumptions,
    latency: lat,
    confidence: assumptions.length === 0 ? 'HIGH' : assumptions.length <= 2 ? 'MEDIUM' : 'LOW',
    evidence: { spread: spread === null ? 'UNKNOWN' : 'OBSERVED_OR_SUPPLIED', timing: 'MEASURED_CALIBRATION', verdict: 'INFERRED' }
  };
}

/* PERSISTENCE判定: how likely the dislocation survives the next state transition */
function zeroGhostPersistence(input) {
  const i = input || {};
  const spread = Number.isFinite(i.spread_pct) ? i.spread_pct : null;
  const floor = zeroGhostNumber(i.cost_floor_pct, ZERO_GHOST_CALIBRATION.cost_floor_pct.v2_v2);
  const observed = Array.isArray(i.observed_persistence_blocks) ? i.observed_persistence_blocks : null;
  if (observed && observed.length) {
    const dist = {};
    observed.forEach(function (v) { dist[v] = (dist[v] || 0) + 1; });
    const total = observed.length;
    const atLeast = {};
    /* survival is emitted for every k from 1 to the longest observed episode,
     * so a caller asking about one block never gets undefined back */
    const maxObserved = Math.max.apply(null, observed);
    for (let k = 1; k <= maxObserved; k += 1) {
      atLeast[k] = Number((observed.filter(function (x) { return x >= k; }).length / total).toFixed(4));
    }
    return { schema: 'ZERO_GHOST_PERSISTENCE.v1', method: 'OBSERVED_FREQUENCY', samples: total, survival: atLeast, evidence: 'OBSERVED' };
  }
  if (spread === null) {
    return { schema: 'ZERO_GHOST_PERSISTENCE.v1', method: 'NONE', survival: null, evidence: 'UNKNOWN',
      note: 'no persistence samples and no spread; a window is still produced but its survival is UNKNOWN' };
  }
  if (spread < floor) {
    return {
      schema: 'ZERO_GHOST_PERSISTENCE.v1', method: 'SUBFLOOR_INFERENCE',
      survival: { 1: 1, 2: 1 },
      evidence: 'INFERRED',
      note: 'below the cost floor nobody arbitrages it, so persistence is effectively unbounded and valueless',
      confidence: 'MEDIUM'
    };
  }
  return {
    schema: 'ZERO_GHOST_PERSISTENCE.v1', method: 'NO_OBSERVATION',
    survival: null, evidence: 'UNKNOWN',
    note: 'an above-floor dislocation has never been observed here; assuming it survives is exactly the fabrication to avoid',
    default_assumed: 1, confidence: 'LOW'
  };
}

/* SHOT判定: only candidates that clear both the timing test and the profit gate */
function zeroGhostShotJudge(input) {
  const est = zeroGhostWindowEvaluate(input);
  const persist = zeroGhostPersistence(input);
  const gate = est.profit_gate_pct;
  const spread = est.latency_adjusted_spread_pct;
  const timingOk = est.verdict === 'CAPTURABLE_BEFORE_CLOSE';
  const profitOk = spread !== null && spread >= gate;
  return {
    schema: 'ZERO_GHOST_SHOT_JUDGMENT.v1',
    window: est,
    persistence: persist,
    timing_pass: timingOk,
    profit_pass: profitOk,
    shot: timingOk && profitOk,
    verdict: timingOk && profitOk ? 'SHOT_CANDIDATE' : 'NO_SHOT',
    blocking: [].concat(timingOk ? [] : ['timing: ' + est.verdict], profitOk ? [] : ['profit: adjusted spread below gate']),
    execution: { simulation: 'READ_ONLY', signing: 'NOT_AUTHORIZED', sending: 'NOT_AUTHORIZED', broadcast: 'DISABLED' }
  };
}

/* GHOST_WINDOW_MODE.v2 — lifecycle + shot ticket
 * The distortion is treated as a timed event, not a still image of prices.
 * Addition only: v1 functions above are untouched.
 */
const ZERO_GHOST_LIFECYCLE = Object.freeze({
  schema: 'ZERO_GHOST_LIFECYCLE.v1',
  states: Object.freeze(['OPEN', 'OBSERVE', 'ESTIMATE', 'CAPTURE', 'INCLUSION', 'REPRICE', 'CLOSE']),
  reprice_threshold: Object.freeze({ absolute_pt: 0.002, relative_pct: 5, evidence: 'HYPOTHESIZED' }),
  note: 'OBSERVE is the steady state between trades; REPRICE fires when a trade moves the venue ratio'
});

function zeroGhostLifecycle(series, opts) {
  const o = opts || {};
  const thr = ZERO_GHOST_LIFECYCLE.reprice_threshold;
  const slot = zeroGhostNumber(o.slot_ms, ZERO_GHOST_CALIBRATION.slot_ms.value);
  const persist = zeroGhostNumber(o.persistence_blocks, series && series.length ? series.length : 1);
  const trailing = series || [];
  const trace = [];
  let reprices = 0;
  let closedAt = null;
  trailing.forEach(function (s, idx) {
    const prev = idx > 0 ? trailing[idx - 1] : null;
    const elapsed = trailing[0] ? (s.ts - trailing[0].ts) * 1000 : 0;
    const remaining = persist * slot - elapsed;
    let state;
    if (remaining <= 0) { state = 'CLOSE'; if (closedAt === null) { closedAt = s.block; } }
    else if (!prev) { state = 'OPEN'; }
    else {
      const delta = Math.abs(s.spread_pct - prev.spread_pct);
      const rel = prev.spread_pct ? (delta / prev.spread_pct) * 100 : 0;
      if (delta >= thr.absolute_pt || rel >= thr.relative_pct) { state = 'REPRICE'; reprices += 1; }
      else { state = 'OBSERVE'; }
    }
    trace.push({ block: s.block, elapsed_ms: elapsed, remaining_ms: remaining, state: state,
      spread_pct: s.spread_pct, delta_pt: prev ? Number((s.spread_pct - prev.spread_pct).toFixed(6)) : null });
  });
  return {
    schema: 'ZERO_GHOST_LIFECYCLE_TRACE.v1',
    samples: trace.length,
    trace: trace,
    reprice_count: reprices,
    closed_at_block: closedAt,
    state_sequence: trace.map(function (t) { return t.state; }),
    persistence_blocks_used: persist,
    evidence: { spread: 'OBSERVED', threshold: 'HYPOTHESIZED', close: 'INFERRED_FROM_PERSISTENCE' }
  };
}

/* multiple timing scenarios instead of a single point estimate */
function zeroGhostScenarioMatrix(input) {
  const i = input || {};
  const cal = ZERO_GHOST_CALIBRATION;
  const latencies = Array.isArray(i.detection_lags_ms) ? i.detection_lags_ms
    : [cal.detection_lag_ms.min, cal.detection_lag_ms.p50, Math.max.apply(null, cal.detection_lag_ms.samples)];
  const waits = Array.isArray(i.inclusion_waits_ms) ? i.inclusion_waits_ms : [0, cal.inclusion.expected_wait_ms, cal.inclusion.worst_wait_ms];
  const persistences = Array.isArray(i.persistence_blocks) ? i.persistence_blocks : [1, 2, 3];
  const slot = zeroGhostNumber(i.slot_ms, cal.slot_ms.value);
  const spread = Number.isFinite(i.spread_pct) ? i.spread_pct : null;
  const rows = [];
  persistences.forEach(function (p) {
    latencies.forEach(function (lag) {
      waits.forEach(function (wait) {
        const offset = lag + cal.bundler_ms.p50;
        const submitAt = Math.max(0, offset) + (wait === 0 ? 0 : wait);
        const landing = Math.max(1, Math.ceil(submitAt / slot));
        let feasibility;
        if (landing < p) { feasibility = 'CAPTURABLE_BEFORE_CLOSE'; }
        else if (landing === p) { feasibility = 'FEE_RACE_AT_CORRECTION'; }
        else { feasibility = 'GHOST_LATE'; }
        rows.push({ persistence_blocks: p, detection_lag_ms: lag, pre_inclusion_extra_ms: wait,
          submit_offset_ms: Number(offset.toFixed(1)), landing_slot_index: landing, feasibility: feasibility,
          note: 'extra_ms is submission-side delay on top of slot rounding, not a replacement for it' });
      });
    });
  });
  const counts = {};
  rows.forEach(function (r) { counts[r.feasibility] = (counts[r.feasibility] || 0) + 1; });
  return {
    schema: 'ZERO_GHOST_SCENARIO_MATRIX.v1',
    spread_pct: spread,
    scenarios: rows.length,
    counts: counts,
    rows: rows,
    evidence: { timing: 'MEASURED_CALIBRATION', inclusion: 'HYPOTHESIZED_MODEL', outcome: 'INFERRED' }
  };
}

/* the shot ticket the doctrine requires: every field carries its own provenance */
function zeroGhostTicket(input) {
  const i = input || {};
  const est = zeroGhostWindowEvaluate(i);
  const per = zeroGhostPersistence(i);
  const cal = ZERO_GHOST_CALIBRATION;
  const gasUnits = zeroGhostNumber(i.gas_units, 300000);
  const gasPriceWei = zeroGhostNumber(i.gas_price_wei, 130765285);
  const ethUsd = zeroGhostNumber(i.eth_usd, 1720.95);
  const gasUsd = Number((gasUnits * gasPriceWei * 1e-18 * ethUsd).toFixed(6));
  const notional = zeroGhostNumber(i.notional_eth, 91);
  const feePct = zeroGhostNumber(i.fee_pct, 0.6);
  const premiumPct = zeroGhostNumber(i.premium_pct, 0.05);
  const costPct = Number((feePct + premiumPct).toFixed(6));
  const spread = est.latency_adjusted_spread_pct;
  const netPct = spread === null ? null : Number((spread - costPct).toFixed(6));
  const netUsd = netPct === null ? null : Number((notional * ethUsd * netPct / 100 - gasUsd).toFixed(2));
  const survival = per.survival;
  const survivalProb = survival && survival[1] !== undefined ? survival[1] : null;
  const aboveFloor = Number.isFinite(i.blocks_above_cost_floor) && Number.isFinite(i.blocks_observed) && i.blocks_observed > 0
    ? i.blocks_above_cost_floor / i.blocks_observed : null;
  const shot = Boolean(est.verdict === 'CAPTURABLE_BEFORE_CLOSE' && netPct !== null && netPct > 0 && spread >= est.profit_gate_pct);

  return {
    schema: 'ZERO_GHOST_SHOT_TICKET.v1',
    WINDOW_OPEN: { value: est.open_offset_ms, unit: 'ms_after_block', evidence: est.latency.components_ms.detection_total.evidence },
    WINDOW_CLOSE: { value: est.close_offset_ms, unit: 'ms_after_block', evidence: 'INFERRED_FROM_PERSISTENCE' },
    REMAINING_TIME: { value: est.remaining_ms, unit: 'ms', evidence: 'INFERRED' },
    OBSERVED_LATENCY: { value: est.latency.submit_offset_ms, unit: 'ms',
      components: est.latency.components_ms, evidence: 'OBSERVED_WITH_ONE_HYPOTHESIZED_TERM' },
    ESTIMATED_INCLUSION: { value: est.estimated_execution_ms, unit: 'ms',
      expected_wait_ms: est.expected_inclusion_wait_ms, worst_wait_ms: est.worst_inclusion_wait_ms,
      landing_slot_index: est.landing_slot_index, evidence: 'HYPOTHESIZED_MODEL' },
    CANDIDATE_SPREAD: { value: spread, unit: 'pct', raw: est.candidate_spread_pct,
      gate: est.profit_gate_pct, cost_floor: est.cost_floor_pct, evidence: 'OBSERVED' },
    ESTIMATED_NET_PROFIT: { usd: netUsd, pct: netPct, notional_eth: notional,
      cost_pct: costPct, method: 'FIRST_ORDER_SPREAD_MINUS_FEES',
      caveat: 'ignores pool depth; the exact pool-math figure for uni_v2/sushi_v2 at 91 WETH is recorded in production_shot_readiness',
      evidence: 'INFERRED_FIRST_ORDER' },
    GAS_COST: { usd: gasUsd, eth: Number((gasUnits * gasPriceWei * 1e-18).toFixed(10)),
      gas_units: gasUnits, gas_price_wei: gasPriceWei,
      caveat: 'gas units are hypothesized; no receiver contract exists to estimate against',
      evidence: 'HYPOTHESIZED_UNITS_OBSERVED_PRICE' },
    PERSISTENCE_PROBABILITY: { survival_probability: survivalProb, basis: per.method,
      regime_occurrence_probability: aboveFloor, regime_basis: 'blocks_above_cost_floor / blocks_observed',
      evidence: per.evidence },
    SHOT_STATUS: { shot: shot, verdict: est.verdict, window_state: est.window_state, reasons: est.reasons },
    EVIDENCE_PROVENANCE: {
      spread: est.evidence.spread, timing: est.evidence.timing, verdict: est.evidence.verdict,
      persistence: per.evidence, net_profit: 'INFERRED_FIRST_ORDER', gas_units: 'HYPOTHESIZED',
      inclusion_model: 'HYPOTHESIZED', bundler: 'HYPOTHESIZED'
    },
    assumptions: est.assumptions,
    confidence: est.confidence,
    execution: { simulation: 'READ_ONLY', signing: 'NOT_AUTHORIZED', sending: 'NOT_AUTHORIZED', broadcast: 'DISABLED' }
  };
}

globalThis.ZERO_GHOST_WINDOW = Object.freeze({
  schema: 'ZERO_GHOST_WINDOW_BRIDGE.v2',
  calibration: ZERO_GHOST_CALIBRATION,
  lifecycle: ZERO_GHOST_LIFECYCLE,
  latencyCorrect: zeroGhostLatencyCorrect,
  estimate: zeroGhostWindowEvaluate,
  persistence: zeroGhostPersistence,
  judge: zeroGhostShotJudge,
  trace: zeroGhostLifecycle,
  scenarios: zeroGhostScenarioMatrix,
  ticket: zeroGhostTicket
});

globalThis.ZERO_SHOT_WINDOW = Object.freeze({
  schema: 'ZERO_SHOT_WINDOW_BRIDGE.v1',
  policy: ZERO_SHOT_POLICY,
  base: ZERO_SHOT_BASE,
  dossier: ZERO_SHOT_DOSSIER,
  estimate: zeroEstimateShotWindow,
  latency: zeroEstimateLatencyShot,
  ghost: zeroGhostWindowEvaluate,
  ghostJudge: zeroGhostShotJudge,
  ghostTicket: zeroGhostTicket,
  ghostTrace: zeroGhostLifecycle
});

if (require.main === module) {
  banner();
  augustinusNativeRepl();
}
