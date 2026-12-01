#!/usr/bin/env python3
"""Local inspection download page.

Serves the workspace as a browsable file list with:
  - per-file download
  - ZIP of a selected subset
  - ZIP of everything
  - SHA256SUMS for verifying a download afterwards

Stdlib only. No symlinks are ever followed: a path that resolves outside the
workspace root is refused, so the bundle cannot pick up files from elsewhere.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import io
import json
import os
import posixpath
import shutil
import tempfile
import time
import urllib.parse
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Always skipped: git internals, and build/cache output that can be rebuilt.
ALWAYS_SKIP = {".git"}
DEFAULT_SKIP = {".git", "node_modules", "__pycache__", ".next", "dist_build"}

ARCHIVE_SUFFIXES = (".zip", ".tar.gz", ".tgz", ".tar", ".gz", ".7z", ".rar")


def classify(rel: str, size: int) -> str:
    name = posixpath.basename(rel)
    lowered = name.lower()
    if lowered == ".env" or lowered.startswith(".env.") or lowered.endswith(".pem"):
        return "secret"
    if lowered.endswith(ARCHIVE_SUFFIXES):
        return "archive"
    if lowered.endswith((".md", ".txt")):
        return "doc"
    if lowered.endswith((".json", ".jsonl", ".yml", ".yaml", ".toml")):
        return "data"
    if lowered.endswith((".py", ".js", ".ts", ".sh", ".sol", ".ash", ".dsl")):
        return "code"
    if lowered.endswith((".png", ".gif", ".jpg", ".jpeg", ".webp")):
        return "image"
    return "other"


def walk(skip_dirs: set[str]) -> list[dict]:
    entries: list[dict] = []
    for dirpath, dirnames, filenames in os.walk(ROOT, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if d not in skip_dirs)
        for name in sorted(filenames):
            full = Path(dirpath) / name
            if full.is_symlink() or not full.is_file():
                continue
            try:
                size = full.stat().st_size
            except OSError:
                continue
            rel = full.relative_to(ROOT).as_posix()
            entries.append(
                {
                    "path": rel,
                    "size": size,
                    "kind": classify(rel, size),
                }
            )
    entries.sort(key=lambda e: e["path"])
    return entries


def safe_resolve(rel: str) -> Path | None:
    """Resolve a client-supplied relative path, or None if it escapes ROOT."""
    rel = urllib.parse.unquote(rel).lstrip("/")
    if not rel or "\x00" in rel:
        return None
    target = (ROOT / rel).resolve()
    try:
        target.relative_to(ROOT)
    except ValueError:
        return None
    if target.is_symlink() or not target.is_file():
        return None
    return target


def zip_entry(bundle: zipfile.ZipFile, target: Path, arcname: str) -> None:
    """Add one file, clamping mtimes the ZIP format cannot represent (pre-1980)."""
    try:
        stamp = time.localtime(target.stat().st_mtime)[:6]
    except (OSError, ValueError, OverflowError):
        stamp = (1980, 1, 1, 0, 0, 0)
    if stamp[0] < 1980:
        stamp = (1980, 1, 1, 0, 0, 0)
    info = zipfile.ZipInfo(arcname, date_time=stamp)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = 0o644 << 16
    with target.open("rb") as src, bundle.open(info, "w") as dst:
        shutil.copyfileobj(src, dst, 1 << 20)


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def human(size: int) -> str:
    value = float(size)
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return f"{value:.0f} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024
    return f"{size} B"


PAGE = """<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>⚠ inspection // DANGER BUNDLE</title>
<style>
  :root {{ color-scheme: dark; --danger: #ff3b3b; --warn: #ffb020; --scan: rgba(255,59,59,.06); }}
  * {{ box-sizing: border-box; }}
  body::before {{
    content: ""; position: fixed; inset: 0; pointer-events: none; z-index: 0;
    background: repeating-linear-gradient(0deg, var(--scan) 0 2px, transparent 2px 4px);
    mix-blend-mode: screen;
  }}
  body {{ position: relative; }}
  body {{
    margin: 0; padding: 24px;
    font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
    background: #08050a; color: #f0d9d9;
  }}
  h1 {{ font-size: 18px; margin: 0 0 4px; font-weight: 800; letter-spacing: 1px; color: var(--danger); text-shadow: 0 0 10px #ff3b3b88; }}
  .danger-banner {{
    background: repeating-linear-gradient(45deg, #ff3b3b 0 14px, #1a0a0a 14px 28px);
    color: #fff; font-weight: 800; letter-spacing: 2px; text-align: center;
    padding: 6px 12px; margin: 0 0 14px; border: 1px solid var(--danger);
    text-shadow: 0 1px 2px #000; font-size: 13px;
  }}
  .sub {{ color: #8b949e; margin-bottom: 18px; }}
  .bar {{
    position: sticky; top: 0; z-index: 5;
    display: flex; flex-wrap: wrap; gap: 8px; align-items: center;
    padding: 12px 0; margin-bottom: 8px;
    background: #08050a; border-bottom: 2px solid var(--danger); box-shadow: 0 0 18px #ff3b3b33;
  }}
  input[type=search] {{
    flex: 1 1 220px; min-width: 180px;
    padding: 7px 10px; border-radius: 6px;
    border: 1px solid #30363d; background: #161b22; color: inherit;
    font: inherit;
  }}
  button, a.btn {{
    padding: 7px 12px; border-radius: 6px; cursor: pointer;
    border: 1px solid #30363d; background: #21262d; color: #c9d1d9;
    font: inherit; text-decoration: none; white-space: nowrap;
  }}
  button.primary {{ background: #238636; border-color: #2ea043; color: #fff; }}
  button:disabled {{ opacity: .45; cursor: default; }}
  .count {{ color: #8b949e; margin-left: auto; white-space: nowrap; }}
  table {{ width: 100%; border-collapse: collapse; }}
  th, td {{ text-align: left; padding: 5px 8px; border-bottom: 1px solid #161b22; }}
  th {{ color: #8b949e; font-weight: 500; position: sticky; top: 61px; background: #0d1117; }}
  td.size {{ text-align: right; color: #8b949e; white-space: nowrap; }}
  td.path {{ word-break: break-all; }}
  td.path a {{ color: #58a6ff; text-decoration: none; }}
  td.path a:hover {{ text-decoration: underline; }}
  .tag {{ font-size: 11px; padding: 1px 6px; border-radius: 10px; }}
  .tag.doc {{ background: #1f6feb33; color: #79c0ff; }}
  .tag.code {{ background: #23863633; color: #7ee787; }}
  .tag.data {{ background: #9e6a0333; color: #e3b341; }}
  .tag.archive {{ background: #8957e533; color: #d2a8ff; }}
  .tag.secret {{ background: #da363333; color: #ff7b72; }}
  .tag.image {{ background: #bf870033; color: #e3b341; }}
  .tag.other {{ background: #6e768133; color: #8b949e; }}
  tr:hover td {{ background: #161b22; }}
  .note {{ color: #8b949e; font-size: 12px; margin: 10px 0 0; }}
  form {{ display: contents; }}
</style>
<div class="danger-banner">⚠ DANGER // HANDLE WITH CARE // NO SECRETS IN BUNDLE ⚠</div>
<h1>⚠ INSPECTION // DANGER BUNDLE</h1>
<div class="sub">workspace &middot; {total_files} files &middot; {total_size} &middot; {skipped}</div>
<form id="f">
<div class="bar">
  <input type="search" id="q" placeholder="filter path or kind&#8230;" autocomplete="off">
  <button type="button" id="all">select all</button>
  <button type="button" id="none">clear</button>
  <button type="button" class="primary" id="zip">download selected ZIP</button>
  <a class="btn" href="/zip?scope=all">download everything</a>
  <a class="btn" href="/sha256sums">SHA256SUMS</a>
  <span class="count" id="count"></span>
</div>
<table>
  <thead><tr><th style="width:28px"></th><th>path</th><th style="width:74px">kind</th><th style="width:90px">size</th></tr></thead>
  <tbody id="rows">
{rows}
  </tbody>
</table>
</form>
<p class="note">
  Symlinks are never followed and nothing outside the workspace is reachable by this page.
  Nested archives are listed as single files, so their contents are not expanded here.
  <span style="color:#ff7b72">secret</span> = <code>.env</code> family: shown for awareness but <b>never</b> included in any ZIP (MANIFEST.txt + SHA256SUMS are added automatically).
</p>
<script>
const rows = [...document.querySelectorAll('#rows tr')];
const q = document.getElementById('q');
const count = document.getElementById('count');
function visible() {{
  const needle = q.value.trim().toLowerCase();
  return rows.filter(r => {{
    const hay = r.dataset.path.toLowerCase();
    return !needle || hay.includes(needle);
  }});
}}
function refresh() {{
  const needle = q.value.trim().toLowerCase();
  rows.forEach(r => {{
    r.style.display = (!needle || r.dataset.path.toLowerCase().includes(needle)) ? '' : 'none';
  }});
  const vis = visible();
  const picked = vis.filter(r => r.querySelector('input').checked);
  const bytes = picked.reduce((s, r) => s + Number(r.dataset.size), 0);
  count.textContent = picked.length + ' / ' + vis.length + ' selected · ' + fmt(bytes);
  document.getElementById('zip').disabled = picked.length === 0;
}}
function fmt(n) {{
  const u = ['B','KB','MB','GB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) {{ n /= 1024; i++; }}
  return (i ? n.toFixed(1) : n) + ' ' + u[i];
}}
q.addEventListener('input', refresh);
document.getElementById('all').onclick = () => {{ visible().forEach(r => r.querySelector('input').checked = true); refresh(); }};
document.getElementById('none').onclick = () => {{ rows.forEach(r => r.querySelector('input').checked = false); refresh(); }};
document.getElementById('rows').addEventListener('change', refresh);
document.getElementById('zip').onclick = () => {{
  const picked = rows.filter(r => r.querySelector('input').checked).map(r => r.dataset.path);
  if (!picked.length) return;
  const body = new URLSearchParams();
  picked.forEach(p => body.append('path', p));
  fetch('/zip', {{ method: 'POST', body }})
    .then(res => {{ if (!res.ok) throw new Error('HTTP ' + res.status); return res.blob(); }})
    .then(blob => {{
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = 'inspection-selected.zip';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    }})
    .catch(err => alert('ZIP failed: ' + err.message));
}};
refresh();
</script>
</html>
"""

ROW = """    <tr data-path="{path}" data-size="{size}">
      <td><input type="checkbox"></td>
      <td class="path"><a href="/download?path={quoted}">{path}</a></td>
      <td><span class="tag {kind}">{kind}</span></td>
      <td class="size">{human}</td>
    </tr>"""


class Handler(BaseHTTPRequestHandler):
    server_version = "inspection/1.0"

    def log_message(self, fmt: str, *args) -> None:  # quieter logs
        print("%s %s" % (self.address_string(), fmt % args), flush=True)

    # ---------- helpers ----------

    def _send_bytes(self, body: bytes, content_type: str, extra: dict | None = None,
                    status: int = HTTPStatus.OK) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, path: Path, download_name: str) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(path.stat().st_size))
        self.send_header(
            "Content-Disposition",
            "attachment; filename*=UTF-8''" + urllib.parse.quote(download_name),
        )
        self.end_headers()
        with path.open("rb") as handle:
            while True:
                chunk = handle.read(1 << 20)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def _send_zip(self, paths: list[str]) -> None:
        # secrets are never bundled, even if explicitly selected
        safe_paths: list[str] = []
        skipped_secrets = 0
        for rel in paths:
            if classify(rel, 0) == "secret":
                skipped_secrets += 1
                continue
            safe_paths.append(rel)

        # de-duplicate while keeping order
        seen: set[str] = set()
        unique: list[str] = []
        for rel in safe_paths:
            if rel in seen:
                continue
            seen.add(rel)
            unique.append(rel)

        stamp = time.strftime("%Y%m%d-%H%M")
        filename = f"inspection-selected-{stamp}.zip"

        with tempfile.TemporaryFile() as tmp:
            written = 0
            manifest_lines = ["# inspection bundle manifest", f"# generated: {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}", f"# files: {{n}}", ""]
            sha_lines: list[str] = []
            with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as bundle:
                for rel in unique:
                    target = safe_resolve(rel)
                    if target is None:
                        continue
                    arc = target.relative_to(ROOT).as_posix()
                    zip_entry(bundle, target, arc)
                    digest = sha256_of(target)
                    manifest_lines.append(f"{arc}\t{target.stat().st_size}\t{digest}")
                    sha_lines.append(f"{digest}  {arc}")
                    written += 1
                if written > 0:
                    manifest_lines[2] = f"# files: {written}"
                    manifest = ("\n".join(manifest_lines) + "\n").encode("utf-8")
                    sha_body = ("\n".join(sha_lines) + "\n").encode("utf-8")
                    zi = zipfile.ZipInfo("MANIFEST.txt", time.localtime()[:6])
                    zi.compress_type = zipfile.ZIP_DEFLATED
                    bundle.writestr(zi, manifest)
                    zi2 = zipfile.ZipInfo("SHA256SUMS", time.localtime()[:6])
                    zi2.compress_type = zipfile.ZIP_DEFLATED
                    bundle.writestr(zi2, sha_body)
            if written == 0:
                self._send_bytes(b"no readable (non-secret) paths selected\n",
                                 "text/plain; charset=utf-8", status=HTTPStatus.BAD_REQUEST)
                return
            size = tmp.tell()
            extra = {"X-Skipped-Secrets": str(skipped_secrets)}
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Length", str(size))
            self.send_header("Content-Disposition",
                             "attachment; filename*=UTF-8''" + urllib.parse.quote(filename))
            for key, value in extra.items():
                self.send_header(key, value)
            self.end_headers()
            tmp.seek(0)
            while True:
                chunk = tmp.read(1 << 20)
                if not chunk:
                    break
                self.wfile.write(chunk)

    # ---------- routes ----------

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path
        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)

        if route == "/":
            entries = walk(DEFAULT_SKIP)
            rows = "\n".join(
                ROW.format(
                    path=html.escape(e["path"], quote=True),
                    size=e["size"],
                    kind=e["kind"],
                    human=human(e["size"]),
                    quoted=urllib.parse.quote(e["path"], safe=""),
                )
                for e in entries
            )
            skipped = "excluded: " + ", ".join(sorted(DEFAULT_SKIP - ALWAYS_SKIP))
            page = PAGE.format(
                rows=rows,
                total_files=len(entries),
                total_size=human(sum(e["size"] for e in entries)),
                skipped=html.escape(skipped),
            )
            self._send_bytes(page.encode("utf-8"), "text/html; charset=utf-8",
                             {"Cache-Control": "no-store"})
            return

        if route == "/download":
            rel = (query.get("path") or [""])[0]
            target = safe_resolve(rel)
            if target is None:
                self._send_bytes(b"not found\n", "text/plain; charset=utf-8",
                                 status=HTTPStatus.NOT_FOUND)
                return
            self._send_file(target, target.name)
            return

        if route == "/zip":
            scope = (query.get("scope") or [""])[0]
            if scope == "all":
                paths = [e["path"] for e in walk(DEFAULT_SKIP)]
            else:
                paths = [p for p in query.get("path", []) if p]
            self._send_zip(paths)
            return

        if route == "/sha256sums":
            lines = []
            for entry in walk(DEFAULT_SKIP):
                target = safe_resolve(entry["path"])
                if target is None:
                    continue
                lines.append(f"{sha256_of(target)}  {entry['path']}")
            body = ("\n".join(lines) + "\n").encode("utf-8")
            self._send_bytes(body, "text/plain; charset=utf-8",
                             {"Content-Disposition": "attachment; filename=SHA256SUMS"})
            return

        if route == "/api/list":
            body = json.dumps(walk(DEFAULT_SKIP), ensure_ascii=False, indent=1).encode("utf-8")
            self._send_bytes(body, "application/json; charset=utf-8",
                             {"Cache-Control": "no-store"})
            return

        self._send_bytes(b"not found\n", "text/plain; charset=utf-8",
                         status=HTTPStatus.NOT_FOUND)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path != "/zip":
            self._send_bytes(b"not found\n", "text/plain; charset=utf-8",
                             status=HTTPStatus.NOT_FOUND)
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        fields = urllib.parse.parse_qs(raw.decode("utf-8", "replace"), keep_blank_values=True)
        paths = [p for p in fields.get("path", []) if p]
        self._send_zip(paths)


def main() -> None:
    parser = argparse.ArgumentParser(description="local inspection download page")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=3000)
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"inspection page on http://{args.host}:{args.port}  root={ROOT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
