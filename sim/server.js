// Minimal static server + JSON-RPC proxy for the sim (no dependencies).
// GET  /*            -> files in this directory (index.html at /)
// POST /rpc          -> forwarded verbatim to ETH_RPC (public read-only node)
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const RPC = process.env.ETH_RPC || 'https://ethereum-rpc.publicnode.com';
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/rpc') {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 2e6) req.destroy();
    });
    req.on('end', async () => {
      try {
        const up = await fetch(RPC, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: body
        });
        const text = await up.text();
        res.writeHead(up.status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store'
        });
        res.end(text);
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: null,
          error: { code: -32000, message: 'upstream: ' + e.message }
        }));
      }
    });
    return;
  }

  const url = (req.url || '/').split('?')[0];
  const rel = url === '/' ? 'index.html' : decodeURIComponent(url).replace(/^\/+/, '');
  const file = path.join(__dirname, rel);
  if (!file.startsWith(__dirname + path.sep)) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    return res.end('forbidden');
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store'
    });
    res.end(buf);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('sim server on http://0.0.0.0:' + PORT + '  rpc=' + RPC);
});
