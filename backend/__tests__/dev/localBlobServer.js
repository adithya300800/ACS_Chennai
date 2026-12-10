'use strict';

// DEV/TEST-ONLY local blob server. Stands in for Cloudflare R2's object
// endpoint so the browser can PUT an uploaded drawing to the "presigned" URL
// the shim hands out, and the BOQ service can GET it back by reference.
//
// Scope: `__tests__/dev/` only. Nothing in `src/` references this file.
//
// Routes (all under /blob/<key>):
//   PUT     write the request body to disk
//   GET     stream the file back
//   HEAD    existence + size
//   DELETE  remove the file
// CORS is wide open (Access-Control-Allow-Origin: *) because the browser
// uploads here cross-origin from the Vite dev server, exactly as it would to R2.

const http = require('http');
const fs = require('fs');
const path = require('path');

const BLOB_DIR = process.env.DEV_BLOB_DIR || require('path').join(__dirname, '..', '..', '..', '.dev-blobs');
const PORT = Number(process.env.DEV_BLOB_PORT || 9100);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'PUT,GET,HEAD,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': 'ETag',
};

function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  const match = (req.url || '').match(/^\/blob\/(.+)$/);
  if (!match) {
    res.writeHead(404, CORS);
    return res.end('not found');
  }
  const target = path.join(BLOB_DIR, decodeURIComponent(match[1]));

  if (req.method === 'PUT') {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const ws = fs.createWriteStream(target);
    req.pipe(ws);
    ws.on('finish', () => { res.writeHead(200, { ...CORS, ETag: '"dev"' }); res.end(); });
    ws.on('error', () => { res.writeHead(500, CORS); res.end(); });
    return;
  }

  if (!fs.existsSync(target)) {
    res.writeHead(404, CORS);
    return res.end('missing');
  }

  const stat = fs.statSync(target);
  const headers = {
    ...CORS,
    'Content-Length': stat.size,
    'Content-Type': 'application/octet-stream',
    ETag: '"dev"',
  };

  if (req.method === 'HEAD') { res.writeHead(200, headers); return res.end(); }
  if (req.method === 'GET') { res.writeHead(200, headers); return fs.createReadStream(target).pipe(res); }
  if (req.method === 'DELETE') { fs.rmSync(target, { force: true }); res.writeHead(200, CORS); return res.end(); }

  res.writeHead(405, CORS);
  return res.end();
}

function start() {
  fs.mkdirSync(BLOB_DIR, { recursive: true });
  const bind = process.env.DEV_BIND_HOST || '0.0.0.0';
  const server = http.createServer(handler);
  server.listen(PORT, bind, () => {
    console.log(`[dev-blob] local storage on http://${bind}:${PORT} -> ${BLOB_DIR}`);
  });
  return server;
}

module.exports = { start, BLOB_DIR, PORT };
