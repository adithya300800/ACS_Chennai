'use strict';

// DEV/TEST-ONLY local-filesystem stand-in for `src/lib/boqStorage`.
//
// This file lives under `__tests__/dev/` and is NEVER imported by anything in
// `src/`. `__tests__/dev/devServer.js` installs it into `require.cache` for
// `src/lib/boqStorage` before the app loads, so the portal's BOQ routes read
// and write blobs on local disk instead of Cloudflare R2. Production code is
// untouched; the real module is only bypassed in this local harness.
//
// It implements the exact public surface of the real module so the routes
// cannot tell the difference.

const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');

const UPLOAD_TTL_SECONDS = 900;
const READ_TTL_SECONDS = 600;
const DEFAULT_BUCKET = 'boq-generator';
const BLOB_DIR = process.env.DEV_BLOB_DIR || require('path').join(__dirname, '..', '..', '..', '.dev-blobs');
// Browser-facing base (the LAN IP, so a phone/laptop can PUT uploads to us).
const BLOB_BASE = (process.env.DEV_BLOB_URL || 'http://127.0.0.1:9100').replace(/\/$/, '');
// Service-facing base. The BOQ service only permits plain http for LOCALHOST
// names (BOQ_API_FETCH_ALLOW_HTTP_LOCALHOST), so the fetch URL it is handed
// must stay on 127.0.0.1 even when the browser uploads over the LAN IP.
const BLOB_BASE_READ = (process.env.DEV_BLOB_READ_URL || 'http://127.0.0.1:9100').replace(/\/$/, '');

function bucketName() {
  return process.env.R2_BOQ_BUCKET || DEFAULT_BUCKET;
}

function filePath(key) {
  return path.join(BLOB_DIR, key);
}

function urlFor(key, base = BLOB_BASE) {
  return `${base}/blob/${key}`;
}

function ensureDir(p) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
}

// Same ULID algorithm as the real module (Crockford base32, time + random).
function generateULID() {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let timestamp = BigInt(Date.now());
  let timePart = '';
  for (let i = 0; i < 10; i += 1) {
    timePart = alphabet[Number(timestamp & 31n)] + timePart;
    timestamp >>= 5n;
  }
  const random = BigInt(`0x${randomBytes(10).toString('hex')}`);
  let randomPart = '';
  for (let i = 0; i < 16; i += 1) {
    randomPart = alphabet[Number((random >> BigInt(i * 5)) & 31n)] + randomPart;
  }
  return timePart + randomPart;
}

async function createUploadUrl({ projectId, employeeId, uploadId, extension }) {
  const key = `drawings/${projectId}/${employeeId}/${uploadId}.${extension}`;
  ensureDir(filePath(key));
  return {
    sasUrl: urlFor(key),
    blobPath: key,
    expiresAt: new Date(Date.now() + UPLOAD_TTL_SECONDS * 1000).toISOString(),
  };
}

async function verifyUpload(blobPath) {
  const p = filePath(blobPath);
  const buf = Buffer.alloc(32);
  let n = 0;
  let size = 0;
  // Open once and fstat the DESCRIPTOR rather than statSync-then-openSync.
  // The two-call form is a check-then-use race (CodeQL js/file-system-race):
  // the file can change between the stat and the open. fstat on the open fd
  // describes the file we actually read.
  const fd = fs.openSync(p, 'r');
  try {
    size = fs.fstatSync(fd).size;
    n = fs.readSync(fd, buf, 0, 32, 0);
  } finally {
    fs.closeSync(fd);
  }
  return {
    contentLength: size,
    contentType: 'application/octet-stream',
    prefix: buf.subarray(0, n),
  };
}

async function createReadUrl(blobPath) {
  return {
    sasUrl: urlFor(blobPath, BLOB_BASE_READ),
    expiresAt: new Date(Date.now() + READ_TTL_SECONDS * 1000).toISOString(),
  };
}

async function readSnapshot(blobPath) {
  return JSON.parse(fs.readFileSync(filePath(blobPath), 'utf8'));
}

async function writeSnapshot({ blobPath, document }) {
  ensureDir(filePath(blobPath));
  fs.writeFileSync(filePath(blobPath), JSON.stringify(document));
}

async function writeExport({ blobPath, buffer }) {
  ensureDir(filePath(blobPath));
  fs.writeFileSync(filePath(blobPath), buffer);
}

async function readExport(blobPath) {
  return fs.readFileSync(filePath(blobPath));
}

async function blobExists(blobPath) {
  return fs.existsSync(filePath(blobPath));
}

async function deleteBlob(blobPath) {
  fs.rmSync(filePath(blobPath), { force: true });
}

function resetClientForTests() {}

module.exports = {
  UPLOAD_TTL_SECONDS,
  READ_TTL_SECONDS,
  DEFAULT_BUCKET,
  bucketName,
  generateULID,
  createUploadUrl,
  verifyUpload,
  createReadUrl,
  readSnapshot,
  writeSnapshot,
  writeExport,
  readExport,
  blobExists,
  deleteBlob,
  resetClientForTests,
};
