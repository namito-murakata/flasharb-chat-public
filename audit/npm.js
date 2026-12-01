'use strict';

/*
 * ZERO / npm.js
 * Schema: ZERO_NPM_STREAM_ENGINE.v1
 * License: JSSH-2026-0001
 *
 * Runtime:
 *   Node.js 16+
 *   32-bit / 64-bit architecture-aware
 *
 * Purpose:
 *   JavaScript stream foundation
 *   UTF-8 boundary protection
 *   Ordered chunk delivery
 *   Backpressure-aware processing
 *   Original npm delegation
 *
 * No package-manager reimplementation.
 */

const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const EventEmitter = require('events');

const SCHEMA = 'ZERO_NPM_STREAM_ENGINE.v1';
const LICENSE = 'JSSH-2026-0001';

function inspectRuntime() {
  const bits = process.arch === 'ia32' ? 32 :
               process.arch === 'x64' ? 64 :
               process.arch === 'arm64' ? 64 :
               process.arch === 'arm' ? 32 : null;

  return Object.freeze({
    schema: 'ZERO_NPM_RUNTIME.v1',
    node: process.version,
    arch: process.arch,
    bits,
    platform: process.platform,
    endian: os.endianness(),
    buffer_max: require('buffer').constants.MAX_LENGTH,
    big_int: typeof BigInt === 'function',
    status: bits === null ? 'UNKNOWN_ARCH' : 'READY'
  });
}

function createStream(options) {
  options = options || {};

  const decoder = new StringDecoder('utf8');
  const hash = crypto.createHash('sha256');
  const events = new EventEmitter();

  const onText = typeof options.onText === 'function'
    ? options.onText
    : null;

  const maxChunk = Number.isSafeInteger(options.maxChunk)
    ? options.maxChunk
    : 1024 * 1024;

  let sequence = 0;
  let bytes = 0;
  let chunks = 0;
  let closed = false;
  let failed = false;
  let pending = Promise.resolve();

  function fail(code, detail) {
    failed = true;
    const error = new Error(code);
    error.code = code;
    error.detail = detail || null;
    events.emit('error-state', error);
    return error;
  }

  async function deliver(text) {
    if (!text) return;
    events.emit('data', text);
    if (onText) await onText(text);
  }

  async function push(input, suppliedSequence) {
    if (closed || failed) {
      throw fail('STREAM_NOT_WRITABLE');
    }

    const next = suppliedSequence === undefined
      ? sequence + 1
      : suppliedSequence;

    if (!Number.isSafeInteger(next) || next !== sequence + 1) {
      throw fail('SEQUENCE_MISMATCH', {
        expected: sequence + 1,
        received: next
      });
    }

    let buffer;

    if (Buffer.isBuffer(input)) {
      buffer = input;
    } else if (typeof input === 'string') {
      buffer = Buffer.from(input, 'utf8');
    } else if (input instanceof Uint8Array) {
      buffer = Buffer.from(input);
    } else {
      throw fail('UNSUPPORTED_CHUNK_TYPE');
    }

    if (buffer.length > maxChunk) {
      throw fail('CHUNK_LIMIT_EXCEEDED', {
        limit: maxChunk,
        received: buffer.length
      });
    }

    // Serialize delivery to preserve input order.
    pending = pending.then(async function () {
      if (closed || failed) {
        throw fail('STREAM_CLOSED');
      }

      hash.update(buffer);
      bytes += buffer.length;
      chunks++;
      sequence = next;

      const text = decoder.write(buffer);
      await deliver(text);

      events.emit('chunk', {
        sequence,
        bytes: buffer.length
      });
    });

    return pending;
  }

  async function end() {
    if (closed) throw fail('STREAM_ALREADY_CLOSED');
    if (failed) throw fail('STREAM_FAILED');

    await pending;

    const remainder = decoder.end();
    await deliver(remainder);

    closed = true;

    const result = Object.freeze({
      schema: 'ZERO_STREAM_RESULT.v1',
      status: 'ASSEMBLED',
      chunks,
      bytes,
      sha256: hash.digest('hex'),
      execution: 'NOT_EXECUTED'
    });

    events.emit('end', result);
    return result;
  }

  function abort(reason) {
    if (closed) return false;
    closed = true;
    failed = true;
    events.emit('abort', reason || 'ABORTED');
    return true;
  }

  function inspect() {
    return {
      status: failed ? 'FAILED' :
              closed ? 'CLOSED' :
              chunks ? 'RECEIVING' : 'IDLE',
      sequence,
      chunks,
      bytes
    };
  }

  return Object.freeze({
    push,
    end,
    abort,
    inspect,
    events
  });
}

/*
 * Delegate to the installed original npm.
 * This module does not implement install/update/uninstall.
 */
function runOriginalNpm(args, options) {
  args = Array.isArray(args) ? args.map(String) : [];
  options = options || {};

  return new Promise(function (resolve, reject) {
    const child = spawn('npm', args, {
      cwd: options.cwd || process.cwd(),
      env: process.env,
      stdio: options.stdio || 'inherit',
      shell: false
    });

    child.once('error', reject);

    child.once('close', function (code, signal) {
      resolve({
        schema: 'ZERO_NPM_DELEGATION.v1',
        command: 'npm',
        args,
        exit_code: code,
        signal: signal || null,
        status: code === 0 ? 'SUCCESS' : 'FAILED'
      });
    });
  });
}

function createInput(options) {
  options = options || {};

  const stream = createStream(options);
  let inputSequence = 0;

  return Object.freeze({
    stream,

    async write(chunk) {
      inputSequence++;
      return stream.push(chunk, inputSequence);
    },

    finish() {
      return stream.end();
    },

    abort(reason) {
      return stream.abort(reason);
    },

    inspect() {
      return stream.inspect();
    }
  });
}


/* NPM_MECHANICAL_TARGET_GATE.v1 */
function executeTarget(target) {
  const fsLocal = require('fs');
  const pathLocal = require('path');

  if (typeof target !== 'string' || !target.trim()) {
    throw new Error('TARGET_REQUIRED');
  }

  const resolved = pathLocal.resolve(target.trim());

  if (pathLocal.extname(resolved) !== '.js') {
    throw new Error('JAVASCRIPT_TARGET_REQUIRED');
  }

  if (!fsLocal.existsSync(resolved) ||
      !fsLocal.statSync(resolved).isFile()) {
    throw new Error('TARGET_NOT_FOUND');
  }

  const stateFile = pathLocal.join(
    pathLocal.dirname(resolved),
    '.SyStEm.json'
  );

  if (!fsLocal.existsSync(stateFile)) {
    throw new Error('STATE_FILE_NOT_FOUND');
  }

  let state;
  try {
    state = JSON.parse(fsLocal.readFileSync(stateFile, 'utf8'));
  } catch (_) {
    throw new Error('STATE_JSON_INVALID');
  }

  if (!state || state.schema !== 'AUGUSTINUS_REPL.v1') {
    throw new Error('STATE_SCHEMA_UNKNOWN');
  }

  return Object.freeze({
    status: 'JSON_VERIFIED',
    target: resolved,
    state_file: stateFile,
    schema: state.schema,
    execution: 'NOT_EXECUTED'
  });
}



/* NPM_MECHANICAL_INDEPENDENT_REPL.v1 */
function startMechanicalRepl(options) {
  options = options || {};

  const repl = require('repl');
  const parent = options.parent;
  const onClose = typeof options.onClose === 'function'
    ? options.onClose
    : function () {};

  const GOLD = '\x1b[38;2;176;137;79m';
  const STEEL = '\x1b[38;2;197;201;204m';
  const RESET = '\x1b[0m';

  let closed = false;
  let sequence = 0;
  let promptWidth = 3;
  let active = null;

  function widthFor(bytes) {
    return Math.max(3, Math.min(24, Math.ceil(bytes / 1024) + 2));
  }

  function promptText() {
    return GOLD + '±'.repeat(promptWidth) + RESET + ' ';
  }

  const child = repl.start({
    prompt: promptText(),
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    useGlobal: false,
    ignoreUndefined: true,
    breakEvalOnSigint: true
  });


  /* NPM_MECHANICAL_TARGET_CONTEXT.v1 */
  if (options.target) {
    const targetPath = require('path').resolve(options.target);
    const statePath = require('path').join(
      require('path').dirname(targetPath),
      '.SyStEm.json'
    );

    child.context.NPM_TARGET = targetPath;
    child.context.NPM_STATE_FILE = statePath;
    child.context.NPM_SOURCE =
      require('fs').readFileSync(targetPath, 'utf8');
    child.context.NPM_STATE =
      JSON.parse(require('fs').readFileSync(statePath, 'utf8'));
  }

  const nativeEval = child.eval;

  async function receiveSource(source) {
    const buffer = Buffer.from(source, 'utf8');
    const total = buffer.length;
    const targetWidth = widthFor(total);
    const stream = createStream({
      maxChunk: 64 * 1024 * 1024
    });

    let offset = 0;
    let chunkSequence = 0;

    active = stream;

    if (total === 0) {
      await stream.end();
    } else {
      while (offset < total) {
        const end = Math.min(offset + 16384, total);
        const chunk = buffer.subarray(offset, end);

        await stream.push(chunk, ++chunkSequence);
        offset = end;

        const progressWidth = Math.max(
          3,
          Math.min(
            targetWidth,
            Math.ceil(targetWidth * offset / total)
          )
        );

        process.stderr.write(
          '\r' + GOLD +
          '±'.repeat(progressWidth) +
          RESET
        );
      }

      const result = await stream.end();

      globalThis.NPM_MECHANICAL_LAST = Object.freeze({
        status: result.status,
        bytes: result.bytes,
        chunks: result.chunks,
        sha256: result.sha256,
        execution: 'PENDING_NATIVE_REPL'
      });
    }

    process.stderr.write('\r' + ' '.repeat(28) + '\r');

    promptWidth = targetWidth;
    child.setPrompt(promptText());

    active = null;
  }

  child.eval = function mechanicalEval(
    cmd,
    context,
    filename,
    callback
  ) {
    const source = String(cmd);

    receiveSource(source).then(
      function () {
        nativeEval.call(
          child,
          cmd,
          context,
          filename,
          function (error, result) {
            if (globalThis.NPM_MECHANICAL_LAST) {
              globalThis.NPM_MECHANICAL_LAST =
                Object.freeze({
                  ...globalThis.NPM_MECHANICAL_LAST,
                  execution: error ? 'FAILED' : 'NATIVE_REPL'
                });
            }
            callback(error, result);
          }
        );
      },
      function (error) {
        callback(error);
      }
    );
  };

  child.on('close', function () {
    if (closed) return;
    closed = true;
    active = null;
    onClose();
  });

  globalThis.NPM_MECHANICAL_REPL = Object.freeze({
    inspect: function () {
      return {
        status: closed ? 'CLOSED' : 'CONNECTED',
        cursor: '±',
        prompt_width: promptWidth,
        blink: false,
        theme: 'RUSTED_GOLD_MECHANICAL',
        stream: active ? active.inspect() : 'IDLE'
      };
    },
    close: function () {
      child.close();
    }
  });

  return child;
}



/* ZERO_NPM_VERIFICATION_ENGINE.v1 */

function npmHash(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function npmReadJson(file) {
  try {
    return JSON.parse(require('fs').readFileSync(file, 'utf8'));
  } catch (error) {
    return null;
  }
}

function npmProjectSnapshot(project) {
  const fs = require('fs');
  const path = require('path');

  const result = {
    schema: 'ZERO_NPM_PROJECT_SNAPSHOT.v1',
    package_json: null,
    package_lock: null,
    installed: [],
    status: 'UNKNOWN'
  };

  for (const name of ['package.json', 'package-lock.json']) {
    const target = path.join(project, name);

    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      const data = fs.readFileSync(target);
      result[name.replace(/[.-]/g, '_')] = {
        exists: true,
        bytes: data.length,
        sha256: npmHash(data)
      };
    } else {
      result[name.replace(/[.-]/g, '_')] = {
        exists: false,
        status: 'NOT_FOUND'
      };
    }
  }

  const lock = npmReadJson(path.join(project, 'package-lock.json'));

  if (!lock || !lock.packages || typeof lock.packages !== 'object') {
    result.status = 'LOCKFILE_SCHEMA_UNKNOWN';
    return result;
  }

  const keys = Object.keys(lock.packages)
    .filter(key => key.startsWith('node_modules/'));

  for (const key of keys) {
    const manifest = path.resolve(project, key, 'package.json');

    if (!manifest.startsWith(project + path.sep)) {
      continue;
    }

    const data = npmReadJson(manifest);

    result.installed.push({
      path: key,
      exists: Boolean(data),
      name: data && data.name || null,
      version: data && data.version || null,
      sha256: data
        ? npmHash(fs.readFileSync(manifest))
        : null
    });
  }

  result.status = 'SNAPSHOT_CAPTURED';
  return result;
}

function npmResolveDependency(from, name, packages) {
  let cursor = from;

  for (;;) {
    const candidate = (cursor ? cursor + '/' : '') +
      'node_modules/' + name;

    if (Object.prototype.hasOwnProperty.call(packages, candidate)) {
      return candidate;
    }

    const index = cursor.lastIndexOf('/node_modules/');

    if (index >= 0) {
      cursor = cursor.slice(0, index);
    } else if (cursor) {
      cursor = '';
    } else {
      return null;
    }
  }
}

function npmBuildDependencyDAG(project) {
  const path = require('path');
  const lock = npmReadJson(path.join(project, 'package-lock.json'));

  if (!lock || !lock.packages || typeof lock.packages !== 'object') {
    return {
      schema: 'ZERO_NPM_DEPENDENCY_DAG.v1',
      status: 'UNKNOWN',
      reason: 'LOCKFILE_V2_V3_REQUIRED',
      nodes: [],
      edges: [],
      missing: []
    };
  }

  const packages = lock.packages;
  const nodes = [];
  const edges = [];
  const missing = [];
  let integrityValid = 0;
  let integrityMissing = 0;
  let integrityInvalid = 0;

  for (const key of Object.keys(packages)) {
    if (!key) continue;

    const item = packages[key] || {};
    const integrity = item.integrity;

    let integrityStatus = 'UNKNOWN';

    if (typeof integrity === 'string' && integrity.length) {
      const tokens = integrity.trim().split(/\s+/);
      const valid = tokens.every(token =>
        /^(sha1|sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/.test(token)
      );

      integrityStatus = valid ? 'FORMAT_VALID' : 'FORMAT_INVALID';

      if (valid) integrityValid++;
      else integrityInvalid++;
    } else {
      integrityMissing++;
    }

    nodes.push({
      id: key,
      name: item.name || key.split('/').pop(),
      version: item.version || null,

      resolved: item.resolved || null,

      integrity: integrity || null,

      integrity_status: integrityStatus,

      dev: Boolean(item.dev),

      optional: Boolean(item.optional),

      link: Boolean(item.link)

    });

    const dependencies = Object.assign(

      {},

      item.dependencies || {},

      item.optionalDependencies || {},

      item.peerDependencies || {}

    );

    for (const name of Object.keys(dependencies)) {

      const target = npmResolveDependency(key, name, packages);

      if (target) {

        edges.push({

          from: key,

          to: target,

          dependency: name,

          required: !item.optionalDependencies ||

            !Object.prototype.hasOwnProperty.call(

              item.optionalDependencies, name

            )

        });

      } else {

        missing.push({

          from: key,

          dependency: name,

          requested: dependencies[name]

        });

      }

    }

  }

  const root = packages[''] || {};

  const rootDependencies = Object.assign(

    {},

    root.dependencies || {},

    root.devDependencies || {},

    root.optionalDependencies || {}

  );

  for (const name of Object.keys(rootDependencies)) {

    const target = npmResolveDependency('', name, packages);

    if (target) {

      edges.push({

        from: '$ROOT',

        to: target,

        dependency: name,

        required: true

      });

    } else {

      missing.push({

        from: '$ROOT',

        dependency: name,

        requested: rootDependencies[name]

      });

    }

  }

  const adjacency = Object.create(null);

  for (const edge of edges) {

    if (!adjacency[edge.from]) adjacency[edge.from] = [];

    adjacency[edge.from].push(edge.to);

  }

  const visiting = new Set();

  const visited = new Set();

  let cycleDetected = false;

  function visit(node) {

    if (visiting.has(node)) {

      cycleDetected = true;

      return;

    }

    if (visited.has(node)) return;

    visiting.add(node);

    for (const next of adjacency[node] || []) {

      visit(next);

    }

    visiting.delete(node);

    visited.add(node);

  }

  visit('$ROOT');

  for (const node of nodes) {

    visit(node.id);

  }

  return {

    schema: 'ZERO_NPM_DEPENDENCY_DAG.v1',

    status: missing.length

      ? 'INCOMPLETE'

      : cycleDetected

        ? 'CYCLE_DETECTED'

        : 'GRAPH_BUILT',

    lockfile_version: lock.lockfileVersion || null,

    node_count: nodes.length,

    edge_count: edges.length,

    missing_count: missing.length,

    cycle_detected: cycleDetected,

    integrity_metadata: {

      format_valid: integrityValid,

      missing: integrityMissing,

      format_invalid: integrityInvalid,

      actual_archive_verification:

        'DELEGATED_TO_NATIVE_NPM'

    },

    nodes,

    edges,

    missing

  };

}

function npmCompareSnapshots(before, after) {

  const beforeMap = new Map(

    (before.installed || []).map(item => [item.path, item])

  );

  const afterMap = new Map(

    (after.installed || []).map(item => [item.path, item])

  );

  const added = [];

  const removed = [];

  const changed = [];

  for (const [key, item] of afterMap) {

    if (!beforeMap.has(key)) {

      added.push(key);

    } else if (

      beforeMap.get(key).sha256 !== item.sha256 ||

      beforeMap.get(key).version !== item.version

    ) {

      changed.push(key);

    }

  }

  for (const key of beforeMap.keys()) {

    if (!afterMap.has(key)) removed.push(key);

  }

  return {

    schema: 'ZERO_NPM_STATE_TRANSITION.v1',

    added,

    removed,

    changed,

    counts: {

      added: added.length,

      removed: removed.length,

      changed: changed.length

    }

  };

}

async function inspectNpmProject(options) {

  options = options || {};

  const project = require('path').resolve(

    options.cwd || process.cwd()

  );

  const before = npmProjectSnapshot(project);

  const dag = npmBuildDependencyDAG(project);

  return {

    schema: 'ZERO_NPM_INSPECTION.v1',

    project,

    snapshot: before,

    dependency_dag: dag,

    execution: 'NOT_EXECUTED'

  };

}

async function installNpmProject(options) {

  options = options || {};

  if (options.approval !== 'APPROVE') {

    return {

      schema: 'ZERO_NPM_INSTALL_GATE.v1',

      status: 'BLOCKED',

      reason: 'HUMAN_APPROVAL_REQUIRED',

      execution: 'NOT_EXECUTED'

    };

  }

  const fs = require('fs');

  const path = require('path');

  const project = path.resolve(options.cwd || process.cwd());

  if (!fs.existsSync(path.join(project, 'package.json'))) {

    throw new Error('PACKAGE_JSON_NOT_FOUND');

  }

  if (options.args !== undefined && !Array.isArray(options.args)) {

    throw new Error('INSTALL_ARGS_MUST_BE_ARRAY');

  }

  const args = ['install'].concat(

    (options.args || []).map(String)

  );

  if (!options.allowScripts) {

    args.push('--ignore-scripts');

  }

  const before = npmProjectSnapshot(project);

  const started = new Date().toISOString();

  const nativeResult = await runOriginalNpm(args, {

    cwd: project,

    stdio: 'inherit'

  });

  const after = npmProjectSnapshot(project);

  const dag = npmBuildDependencyDAG(project);

  const transition = npmCompareSnapshots(before, after);

  const manifestMismatch = after.installed.filter(item => {

    if (!item.exists) return true;

    const expected = dag.nodes.find(node => node.id === item.path);

    return expected &&

      expected.version &&

      expected.version !== item.version;

  });

  const status =

    nativeResult.exit_code !== 0

      ? 'INSTALL_FAILED'

      : after.status !== 'SNAPSHOT_CAPTURED'

        ? 'VERIFICATION_INCOMPLETE'

        : dag.status !== 'GRAPH_BUILT'

          ? 'VERIFICATION_INCOMPLETE'

          : manifestMismatch.length

            ? 'VERIFICATION_FAILED'

            : 'VERIFIED';

  const dossier = {

    schema: 'ZERO_NPM_INSTALL_DOSSIER.v1',

    started,

    completed: new Date().toISOString(),

    project,

    human_gate: {

      decision: 'APPROVE',

      scripts_allowed: Boolean(options.allowScripts)

    },

    native_npm: nativeResult,

    integrity_policy: {

      archive_integrity:

        'NATIVE_NPM_ENFORCEMENT',

      lock_integrity:

        'FORMAT_INSPECTED',

      installed_manifest:

        'NAME_VERSION_AND_SHA256_INSPECTED'

    },

    before,

    after,

    transition,

    dependency_dag: dag,

    manifest_mismatch: manifestMismatch,

    status,

    execution: 'EXECUTED'

  };

  if (options.dossierPath) {

    const dossierPath = path.resolve(options.dossierPath);

    if (fs.existsSync(dossierPath)) {

      throw new Error('DOSSIER_TARGET_ALREADY_EXISTS');

    }

    if (!fs.existsSync(path.dirname(dossierPath))) {

      throw new Error('DOSSIER_DIRECTORY_NOT_FOUND');

    }

    const temp = dossierPath + '.tmp-' + process.pid;

    try {

      fs.writeFileSync(

        temp,

        JSON.stringify(dossier, null, 2) + '\n',

        { flag: 'wx', mode: 0o600 }

      );

      fs.renameSync(temp, dossierPath);

    } catch (error) {

      try {

        if (fs.existsSync(temp)) fs.unlinkSync(temp);

      } catch (_) {}

      throw error;

    }

    dossier.dossier_path = dossierPath;

  }

  return dossier;

}


module.exports = Object.freeze({
  schema: SCHEMA,
  license: LICENSE,
  runtime: inspectRuntime,
  createStream,
  createInput,
  runOriginalNpm,
  executeTarget,
  startMechanicalRepl,
  inspectNpmProject,
  buildDependencyDAG: npmBuildDependencyDAG,
  installNpmProject
});
