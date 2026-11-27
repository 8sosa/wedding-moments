'use strict';
const express = require('express');
const QRCode = require('qrcode');
const archiver = require('archiver');
const sharp = require('sharp');
const { customAlphabet } = require('nanoid');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { query } = require('./lib/db');
const storage = require('./lib/storage');
const { probe, frameJpeg } = require('./lib/media');
const { buildCollage } = require('./lib/collage');
const { buildHighlight } = require('./lib/highlight');

const PORT = process.env.PORT || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const MAX_VIDEO_SECONDS = 30; // hard cap per guest video
const MAX_FILE_MB = 250;
const JOB_STALE_MS = 6 * 60 * 1000;

const codeId = customAlphabet('abcdefghjkmnpqrstuvwxyz23456789', 10);
const tokenId = customAlphabet('abcdefghjkmnpqrstuvwxyz23456789ABCDEFGHJKLMNPQRSTUVWXYZ', 24);
const mediaId = customAlphabet('abcdefghjkmnpqrstuvwxyz23456789', 12);
const slug = s => (s || 'guest').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'guest';
const pickEven = (arr, n) => arr.length <= n ? arr : Array.from({ length: n }, (_, i) => arr[Math.floor(i * arr.length / n)]);
const baseUrl = req => PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
const wrap = fn => (req, res, next) => fn(req, res, next).catch(err => { console.error(err); if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Please try again.' }); });

// Keep work alive after the response on Vercel (waitUntil); a plain promise elsewhere.
let _waitUntil; try { _waitUntil = require('@vercel/functions').waitUntil; } catch {}
const background = p => { p = p.catch(err => console.error('background job failed', err)); try { _waitUntil && _waitUntil(p); } catch {} };

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));
if (storage.mode() === 'local') app.use('/files', express.static(storage.ROOT, { index: false, dotfiles: 'deny' }));
// Serve the web pages from the function itself, so it works whether or not Vercel's CDN picks up public/.
app.use(express.static(path.join(__dirname, 'public')));

const getEvent = async id => (await query('SELECT * FROM events WHERE id=$1', [id]))[0];
const getAdmin = async token => (await query('SELECT * FROM events WHERE admin_token=$1', [token]))[0];
const shape = m => ({
  id: m.id, guest: m.guest, type: m.type, duration: m.duration,
  thumb: m.thumb_url, src: m.url, original: m.url, created_at: Number(m.created_at)
});

// ---------- create wedding ----------
app.post('/api/events', wrap(async (req, res) => {
  const couple = String(req.body.couple || '').trim().slice(0, 80);
  if (!couple) return res.status(400).json({ error: 'Please enter the couple’s names.' });
  const date = String(req.body.date || '').slice(0, 20);
  const id = codeId(), token = tokenId();
  await query('INSERT INTO events(id,admin_token,couple,event_date,created_at) VALUES($1,$2,$3,$4,$5)', [id, token, couple, date, Date.now()]);
  const b = baseUrl(req);
  res.json({ guestUrl: `${b}/g/${id}`, adminUrl: `${b}/a/${token}`, guestCode: id });
}));

// ---------- guest side ----------
app.get('/api/events/:id', wrap(async (req, res) => {
  const e = await getEvent(req.params.id);
  if (!e) return res.status(404).json({ error: 'Event not found' });
  const n = (await query('SELECT COUNT(*)::int c FROM media WHERE event_id=$1', [e.id]))[0].c;
  res.json({ couple: e.couple, date: e.event_date, count: n, maxVideoSeconds: MAX_VIDEO_SECONDS, uploadMode: storage.mode() });
}));

// Step 1 (Vercel): authorise a direct browser -> Blob upload. Files never pass through this function,
// so Vercel's 4.5 MB request limit doesn't apply.
app.post('/api/events/:id/blob-token', wrap(async (req, res) => {
  if (storage.mode() !== 'blob') return res.status(404).json({ error: 'Not available' });
  const e = await getEvent(req.params.id);
  if (!e) return res.status(404).json({ error: 'Event not found' });
  const { handleUpload } = require('@vercel/blob/client');
  try {
    const json = await handleUpload({
      body: req.body, request: req,
      onBeforeGenerateToken: async pathname => {
        if (!pathname.startsWith(`${e.id}/`) || pathname.includes('..')) throw new Error('Invalid upload path');
        return {
          allowedContentTypes: ['image/*', 'video/*'],
          maximumSizeInBytes: MAX_FILE_MB * 1024 * 1024,
          addRandomSuffix: true
        };
      },
      onUploadCompleted: async () => {} // we register explicitly from the browser (works the same locally)
    });
    res.json(json);
  } catch (err) { res.status(400).json({ error: err.message }); }
}));

// Step 1 (local dev only): same job as above, but through multer to disk.
if (storage.mode() === 'local') {
  const multer = require('multer');
  const tmp = path.join(os.tmpdir(), 'wm-local-up'); fs.mkdirSync(tmp, { recursive: true });
  const up = multer({ dest: tmp, limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 } });
  app.post('/api/events/:id/local-upload', up.single('file'), wrap(async (req, res) => {
    const e = await getEvent(req.params.id);
    if (!e || !req.file) { if (req.file) fs.unlink(req.file.path, () => {}); return res.status(404).json({ error: 'Event not found' }); }
    const ext = (path.extname(req.file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '')) || '';
    const r = await storage.put(`${e.id}/${mediaId()}${ext}`, fs.readFileSync(req.file.path), req.file.mimetype);
    fs.unlink(req.file.path, () => {});
    res.json({ url: r.url, pathname: r.pathname });
  }));
}

// Step 2: the browser tells us the file is in storage. We verify it (video length!), make a thumbnail, record it.
app.post('/api/events/:id/media', wrap(async (req, res) => {
  const e = await getEvent(req.params.id);
  if (!e) return res.status(404).json({ error: 'Event not found' });
  const { url, contentType } = req.body || {};
  if (!storage.ownsUrl(url, e.id)) return res.status(400).json({ error: 'Invalid file.' });

  const existing = (await query('SELECT * FROM media WHERE url=$1', [url]))[0];
  if (existing) return res.json(shape(existing)); // idempotent for retries

  const guest = String((req.body.guest || 'Guest')).trim().slice(0, 40) || 'Guest';
  const id = mediaId();
  const reject = async (code, error) => { await storage.del(url).catch(() => {}); return res.status(code).json({ error }); };
  const isVideo = String(contentType || '').startsWith('video/');
  let thumbBuf, duration = null, bytes = Number(req.body.size) || null;

  if (isVideo) {
    const info = await probe(storage.abs(url));
    if (!info.hasVideo) return reject(415, 'That video file could not be read.');
    if (info.duration > MAX_VIDEO_SECONDS + 0.5)
      return reject(413, `Videos can be at most ${MAX_VIDEO_SECONDS} seconds (this one is ${Math.round(info.duration)}s). Please trim it and try again.`);
    duration = info.duration;
    thumbBuf = await frameJpeg(storage.abs(url), Math.min(0.5, info.duration / 2));
  } else {
    let buf;
    try {
      buf = await storage.fetchBuffer(url, 80 * 1024 * 1024);
      bytes = buf.length;
      thumbBuf = await sharp(buf).rotate().resize({ width: 480, height: 480, fit: 'inside' }).jpeg({ quality: 76 }).toBuffer();
    } catch { return reject(415, 'That photo format is not supported.'); }
  }
  const t = await storage.put(`${e.id}/thumbs/${id}.jpg`, thumbBuf, 'image/jpeg');
  await query(`INSERT INTO media(id,event_id,guest,guest_dir,type,url,thumb_url,duration,bytes,created_at)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, e.id, guest, slug(guest), isVideo ? 'video' : 'photo', url, t.url, duration, bytes, Date.now()]);
  res.json(shape((await query('SELECT * FROM media WHERE id=$1', [id]))[0]));
}));

app.get('/api/qr', wrap(async (req, res) => {
  const url = String(req.query.url || '');
  if (!/^https?:\/\//.test(url) || url.length > 300) return res.status(400).end();
  res.type('png').send(await QRCode.toBuffer(url, { width: 600, margin: 2, color: { dark: '#3b2f2a', light: '#ffffff' } }));
}));

// ---------- couple (admin) side ----------
const admin = wrap(async (req, res, next) => {
  const e = await getAdmin(req.params.token);
  if (!e) return res.status(404).json({ error: 'Not found' });
  req.event = e; next();
});
const withAdmin = fn => [admin, wrap(fn)];

const dl = url => url + (url.includes('?') ? '&' : '?') + 'download=1';
const NAMES = { collage: 'collage.jpg', highlight: 'highlight.mp4' };

app.get('/api/admin/:token', ...withAdmin(async (req, res) => {
  const e = req.event;
  const rows = await query('SELECT * FROM media WHERE event_id=$1 ORDER BY created_at', [e.id]);
  const gens = await query('SELECT * FROM generated WHERE event_id=$1', [e.id]);
  const now = Date.now(), jobs = {}, generated = [];
  for (const g of gens) {
    let status = g.status, error = g.error;
    if (status === 'running' && now - Number(g.updated_at) > JOB_STALE_MS) { status = 'error'; error = 'Timed out. Please try again.'; }
    jobs[g.kind] = { status, error };
    if (g.url) generated.push({ name: NAMES[g.kind], url: g.url, downloadUrl: dl(g.url), version: Number(g.updated_at) });
  }
  res.json({
    couple: e.couple, date: e.event_date, guestUrl: `${baseUrl(req)}/g/${e.id}`,
    stats: {
      photos: rows.filter(r => r.type === 'photo').length,
      videos: rows.filter(r => r.type === 'video').length,
      guests: new Set(rows.map(r => r.guest_dir)).size
    },
    media: rows.map(shape), generated, jobs
  });
}));

app.delete('/api/admin/:token/media/:id', ...withAdmin(async (req, res) => {
  const m = (await query('SELECT * FROM media WHERE id=$1 AND event_id=$2', [req.params.id, req.event.id]))[0];
  if (!m) return res.status(404).json({ error: 'Not found' });
  await storage.del([m.url, m.thumb_url]).catch(() => {});
  await query('DELETE FROM media WHERE id=$1', [m.id]);
  res.json({ ok: true });
}));

app.get('/api/admin/:token/download.zip', ...withAdmin(async (req, res) => {
  const e = req.event;
  const rows = await query('SELECT * FROM media WHERE event_id=$1 ORDER BY created_at', [e.id]);
  res.attachment(`${slug(e.couple)}-wedding-memories.zip`);
  const zip = archiver("zip", { store: true }); // photos/videos are already compressed
  zip.on('error', err => { console.error(err); res.end(); });
  zip.pipe(res);
  for (const m of rows) {
    const ext = (path.extname(new URL(storage.abs(m.url)).pathname) || (m.type === 'video' ? '.mp4' : '.jpg')).toLowerCase();
    try {
      const stream = await storage.fetchStream(m.url);
      // add one file at a time so we never hold more than one download open
      await new Promise((resolve, reject) => {
        const ok = () => { zip.off('error', bad); stream.off('error', bad); resolve(); };
        const bad = err => { zip.off('entry', ok); zip.off('error', bad); stream.off('error', bad); reject(err); };
        zip.once('entry', ok); zip.once('error', bad); stream.once('error', bad);
        zip.append(stream, { name: `${m.guest_dir}/${m.id}${ext}` });
      });
    } catch (err) { console.error('zip skip', m.id, err.message); }
  }
  await zip.finalize();
}));

// ---------- generation jobs (state lives in Postgres: serverless instances share nothing) ----------
async function claimJob(eventId, kind) {
  const now = Date.now();
  const r = await query(`INSERT INTO generated(event_id,kind,status,updated_at) VALUES($1,$2,'running',$3)
    ON CONFLICT(event_id,kind) DO UPDATE SET status='running', error=NULL, updated_at=$3
    WHERE generated.status <> 'running' OR generated.updated_at < $4 RETURNING event_id`, [eventId, kind, now, now - JOB_STALE_MS]);
  return r.length > 0;
}
async function finishJob(eventId, kind, { url, error }) {
  const old = (await query('SELECT url FROM generated WHERE event_id=$1 AND kind=$2', [eventId, kind]))[0];
  if (error) {
    await query(`UPDATE generated SET status='error', error=$3, updated_at=$4 WHERE event_id=$1 AND kind=$2`, [eventId, kind, String(error).slice(0, 200), Date.now()]);
  } else {
    await query(`UPDATE generated SET status='done', error=NULL, url=$3, updated_at=$4 WHERE event_id=$1 AND kind=$2`, [eventId, kind, url, Date.now()]);
    if (old && old.url && old.url !== url) await storage.del(old.url).catch(() => {});
  }
}

app.post('/api/admin/:token/collage', ...withAdmin(async (req, res) => {
  const e = req.event;
  const rows = await query('SELECT * FROM media WHERE event_id=$1 ORDER BY created_at', [e.id]);
  if (rows.length < 2) return res.status(400).json({ error: 'Need at least 2 photos or videos to make a collage.' });
  if (!(await claimJob(e.id, 'collage'))) return res.status(409).json({ error: 'Already running' });
  const max = Math.min(Math.max(parseInt(req.body.max) || 24, 4), 60);
  res.json({ started: true });
  background((async () => {
    try {
      const items = rows.map(m => ({ load: () => storage.fetchBuffer(m.type === 'photo' ? m.url : m.thumb_url) }));
      const buf = await buildCollage({ items, max, title: e.couple, subtitle: e.event_date });
      const out = await storage.put(`${e.id}/_generated/collage-${Date.now()}.jpg`, buf, 'image/jpeg');
      await finishJob(e.id, 'collage', { url: out.url });
    } catch (err) { console.error(err); await finishJob(e.id, 'collage', { error: err.message }); }
  })());
}));

app.post('/api/admin/:token/highlight', ...withAdmin(async (req, res) => {
  const e = req.event;
  const rows = await query('SELECT * FROM media WHERE event_id=$1 ORDER BY created_at', [e.id]);
  if (rows.length < 2) return res.status(400).json({ error: 'Need at least 2 photos or videos to make a video.' });
  if (!(await claimJob(e.id, 'highlight'))) return res.status(409).json({ error: 'Already running' });
  const clipSeconds = Math.min(Math.max(parseFloat(req.body.clipSeconds) || 5, 2), MAX_VIDEO_SECONDS);
  const maxItems = Math.min(Math.max(parseInt(req.body.maxItems) || 12, 3), 40);
  res.json({ started: true });
  background((async () => {
    const work = path.join(os.tmpdir(), 'hl-' + mediaId());
    try {
      fs.mkdirSync(work, { recursive: true });
      const chosen = pickEven(rows, maxItems);
      const items = [];
      for (let i = 0; i < chosen.length; i++) { // only download what we use
        const m = chosen[i];
        const f = path.join(work, `src${i}${m.type === 'photo' ? '.jpg' : '.bin'}`);
        await storage.fetchToFile(m.url, f);
        items.push({ type: m.type, path: f, duration: m.duration });
      }
      const out = path.join(work, 'highlight.mp4');
      await buildHighlight({ items, clipSeconds, maxItems: items.length, title: e.couple, subtitle: e.event_date, out, work: path.join(work, 'seg') });
      const stored = await storage.put(`${e.id}/_generated/highlight-${Date.now()}.mp4`, fs.readFileSync(out), 'video/mp4');
      await finishJob(e.id, 'highlight', { url: stored.url });
    } catch (err) { console.error(err); await finishJob(e.id, 'highlight', { error: err.message }); }
    finally { fs.rmSync(work, { recursive: true, force: true }); }
  })());
}));

// ---------- pages (local dev; on Vercel these are rewrites in vercel.json) ----------
app.get('/g/:id', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'guest.html')));
app.get('/a/:token', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

if (require.main === module) app.listen(PORT, () => console.log(`Wedding Moments on :${PORT} (storage: ${storage.mode()}, db: ${process.env.DATABASE_URL ? 'neon' : 'local pglite'})`));
// Vercel's Express preset detects this file and needs the app as the module's default export.
module.exports = app;
module.exports.app = app;
module.exports.MAX_VIDEO_SECONDS = MAX_VIDEO_SECONDS;
