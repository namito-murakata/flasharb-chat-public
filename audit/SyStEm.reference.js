'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = '/root/freebuff';
const MAX_DEPTH = 12;
const MAX_FILES = 20000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

const SKIP = new Set([
  'node_modules', '.git', '.cache', '.npm',
  '.venv', 'venv', '__pycache__'
]);

const DOSSIER_RE =
  /(master.?dossier|dossier|manifest|registry|dependency|provenance|evidence|audit|history|ledger)/i;

const SOURCE_RE = /\.(js|cjs|mjs|json|jsonl|md|txt|sh)$/i;

const result = {
  schema: 'FREEBUFF_READONLY_INSPECTION.v1',
  status: 'INSPECTION',
  root: ROOT,
  execution: 'READ_ONLY',
  network_used: false,
  mutations: false,
  files: [],
  dossier_candidates: [],
  entry_candidates: [],
  errors: [],
  limits: {
    max_depth: MAX_DEPTH,
    max_files: MAX_FILES,
    max_file_bytes: MAX_FILE_BYTES
  }
};

function hashFile(file) {
  const data = fs.readFileSync(file);
  return crypto.createHash('sha256').update(data).digest('hex');
}

function walk(dir, depth) {
  if (depth > MAX_DEPTH || result.files.length >= MAX_FILES) return;

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    result.errors.push({
      path: dir,
      error: e.code || 'READ_ERROR'
    });
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (SKIP.has(entry.name)) continue;

    const full = path.join(dir, entry.name);
    const relative = path.relative(ROOT, full);

    try {
      if (entry.isSymbolicLink()) {
        result.files.push({
          path: relative,
          type: 'SYMLINK',
          target: '[NOT_FOLLOWED]'
        });
        continue;
      }

      if (entry.isDirectory()) {
        result.files.push({
          path: relative,
          type: 'DIRECTORY'
        });
        walk(full, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;

      const stat = fs.statSync(full);
      const item = {
        path: relative,
        type: 'FILE',
        bytes: stat.size
      };

      if (stat.size <= MAX_FILE_BYTES) {
        item.sha256 = hashFile(full);
      } else {
        item.hash_status = 'SIZE_LIMIT_EXCEEDED';
      }

      result.files.push(item);

      if (DOSSIER_RE.test(entry.name)) {
        result.dossier_candidates.push(relative);
      }

      if (
        /^\.SyStEm\.js$/i.test(entry.name) ||
        /^(index|main|cli|runner)\.(js|cjs|mjs)$/i.test(entry.name)
      ) {
        result.entry_candidates.push(relative);
      }
    } catch (e) {
      result.errors.push({
        path: relative,
        error: e.code || 'INSPECTION_ERROR'
      });
    }

    if (result.files.length >= MAX_FILES) break;
  }
}

try {
  const stat = fs.lstatSync(ROOT);

  if (!stat.isDirectory()) {
    throw new Error('ROOT_NOT_DIRECTORY');
  }

  walk(ROOT, 0);

  result.status = result.errors.length
    ? 'INSPECTION_WITH_ERRORS'
    : 'INSPECTION_COMPLETE';

} catch (e) {
  result.status = 'ROOT_UNAVAILABLE';
  result.errors.push({
    path: ROOT,
    error: e.code || e.message
  });
}

result.summary = {
  entries: result.files.length,
  files: result.files.filter(x => x.type === 'FILE').length,
  directories: result.files.filter(x => x.type === 'DIRECTORY').length,
  symlinks: result.files.filter(x => x.type === 'SYMLINK').length,
  dossier_candidates: result.dossier_candidates.length,
  entry_candidates: result.entry_candidates.length,
  errors: result.errors.length
};

process.stdout.write(JSON.stringify(result, null, 2) + '\n');
