'use strict';
// File storage. On Vercel: Vercel Blob (public store, unguessable random names).
// Locally (no BLOB_READ_WRITE_TOKEN): plain files under DATA_DIR/blob, served at /files.
const fs = require('fs');
const path = require('path');

const BLOB = !!process.env.BLOB_READ_WRITE_TOKEN;
const DATA = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const ROOT = path.join(DATA, 'blob');
const PORT = process.env.PORT || 3000;

const mode = () => (BLOB ? 'blob' : 'local');
const localPath = pathname => {
  const p = path.join(ROOT, pathname);
  if (!p.startsWith(ROOT + path.sep)) throw new Error('bad path');
  return p;
};
// A URL ffmpeg / fetch can open from inside the server.
const abs = url => (url.startsWith('/') ? `http://127.0.0.1:${PORT}${url}` : url);

async function put(pathname, body, contentType) {
  if (BLOB) {
    const { put } = require('@vercel/blob');
    const r = await put(pathname, body, { access: 'public', contentType, addRandomSuffix: true });
    return { url: r.url, pathname: r.pathname };
  }
  const p = localPath(pathname);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return { url: '/files/' + pathname, pathname };
}

async function del(urls) {
  urls = [].concat(urls).filter(Boolean);
  if (!urls.length) return;
  if (BLOB) { await require('@vercel/blob').del(urls); return; }
  for (const u of urls) { try { fs.unlinkSync(localPath(u.replace(/^\/files\//, ''))); } catch {} }
}

// Only accept URLs that really point into this event's storage area.
function ownsUrl(url, eventId) {
  if (typeof url !== 'string' || url.length > 600) return false;
  if (!BLOB) return url.startsWith(`/files/${eventId}/`) && !url.includes('..');
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.endsWith('.public.blob.vercel-storage.com') && u.pathname.startsWith(`/${eventId}/`);
  } catch { return false; }
}

async function fetchBuffer(url, maxBytes = 120 * 1024 * 1024) {
  const r = await fetch(abs(url));
  if (!r.ok) throw new Error('fetch failed ' + r.status);
  const len = +r.headers.get('content-length') || 0;
  if (len > maxBytes) throw new Error('file too large');
  return Buffer.from(await r.arrayBuffer());
}
async function fetchToFile(url, file) {
  const { Readable } = require('stream');
  const { pipeline } = require('stream/promises');
  const r = await fetch(abs(url));
  if (!r.ok) throw new Error('fetch failed ' + r.status);
  await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(file));
}
async function fetchStream(url) {
  const { Readable } = require('stream');
  const r = await fetch(abs(url));
  if (!r.ok) throw new Error('fetch failed ' + r.status);
  return Readable.fromWeb(r.body);
}
module.exports = { mode, put, del, ownsUrl, abs, fetchBuffer, fetchToFile, fetchStream, ROOT, localPath };
