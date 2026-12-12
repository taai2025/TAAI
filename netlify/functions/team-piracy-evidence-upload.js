// POST /api/team-piracy-evidence-upload (2026-12-13). /team > Piracy > Evidence >
// "Add evidence": staff add screenshots or videos from the browser.
//
//   { action: 'start', name, type, bytes, sha256, what, links, target, captured_on, report: { n, iso, network } }
//     -> { token, path, chunk }
//   { action: 'chunk', token, offset, data: <base64> }  (repeat; pieces of `chunk` bytes)
//     -> { next } or { done: true, entry }
//
// The browser works out the file's SHA-256 before sending it. The bytes go
// straight on to Google Drive (a resumable upload under "TAAI Piracy
// Evidence/Uploaded"); when the last piece arrives, Drive's own SHA-256 of
// what it received must equal the browser's, or the copy is deleted and
// nothing is recorded. Then the file is marked read-only, added to
// manifest.json and fingerprints.csv, and the upload goes in the custody log.
import crypto from 'node:crypto';
import { getSupabase, json } from './lib/supabase.js';
import { piracyAudit, actorOf } from './lib/piracy-audit.js';
import { requireSection } from './lib/team-access.js';
import { EVIDENCE_DRIVE_ROOT, readManifest, saveManifest, fingerprintsCsv } from './lib/piracy-evidence.js';
import { driveConfigured, ensureFolderPath, findChild, startUpload, putChunk, deleteFile, lockFile, putTextFile } from './lib/gdrive.js';

const FOLDER = 'Uploaded';
const CHUNK = 3 * 1024 * 1024;        // a multiple of 256 KB; ~4 MB as base64, under Netlify's 6 MB request cap
const MAX_BYTES = 500 * 1024 * 1024;
const TYPES = /^(image\/(png|jpeg|webp|gif|heic|heif)|video\/(mp4|quicktime|webm|x-matroska)|application\/pdf|text\/plain|application\/json)$/;

function tokenKey() {
  return crypto.createHmac('sha256', 'piracy-evidence-upload:' + (process.env.SUPABASE_SERVICE_KEY || '')).update('v1').digest();
}
function sign(obj) {
  const b = Buffer.from(JSON.stringify(obj)).toString('base64url');
  return b + '.' + crypto.createHmac('sha256', tokenKey()).update(b).digest('base64url');
}
function unsign(tok, who) {
  const [b, sig] = String(tok || '').split('.');
  if (!b || !sig) return null;
  const want = crypto.createHmac('sha256', tokenKey()).update(b).digest('base64url');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  const o = JSON.parse(Buffer.from(b, 'base64url').toString());
  return o.exp > Date.now() && o.who === who ? o : null;
}
const clip = (v, n) => (v == null ? '' : String(v).trim().slice(0, n));
const istDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

export async function handler(event, context) {
  const auth = await requireSection(context, 'piracy');
  if (!auth.authorized) return auth.response;
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  if (!driveConfigured()) return json(503, { error: 'Google Drive is not connected on the server.' });
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return json(400, { error: 'Bad request' }); }
  const who = actorOf(auth);
  try {
    if (body.action === 'start') return json(200, await start(body, who));
    if (body.action === 'chunk') return json(200, await chunk(body, who));
  } catch (e) {
    return json(500, { error: e.message });
  }
  return json(400, { error: 'Unknown action' });
}

async function start(b, who) {
  const bytes = Number(b.bytes);
  const sha256 = clip(b.sha256, 64).toLowerCase();
  const type = clip(b.type, 80) || 'application/octet-stream';
  if (!(bytes > 0 && bytes <= MAX_BYTES)) throw new Error('Files up to 500 MB only.');
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Missing fingerprint.');
  if (!TYPES.test(type)) throw new Error('Only pictures, videos, PDFs and text files can be added (this one is ' + type + ').');
  const what = clip(b.what, 600);
  if (!what) throw new Error('Say what the file shows.');
  const captured = /^\d{4}-\d{2}-\d{2}$/.test(b.captured_on || '') ? b.captured_on : istDay();
  const base = clip(b.name, 120).replace(/[^\w.() -]/g, '_').replace(/^\.+/, '') || 'evidence';
  const s = getSupabase();
  const manifest = (await readManifest(s)) || { files: [] };
  if (manifest.files.some(f => f.sha256 === sha256)) throw new Error('This exact file is already in the evidence (same fingerprint).');
  let name = captured + '_' + base, n = 2;
  const taken = new Set(manifest.files.map(f => f.path));
  while (taken.has(FOLDER + '/' + name)) name = captured + '_' + base.replace(/(\.\w+)?$/, '-' + n++ + '$1');
  const parentId = await ensureFolderPath([EVIDENCE_DRIVE_ROOT, FOLDER]);
  if (await findChild(parentId, name)) throw new Error('A file with this name is already in the Drive folder. Rename it and try again.');
  const r = b.report && Number(b.report.n) ? { n: Number(b.report.n), iso: /^\d{4}-\d{2}-\d{2}$/.test(b.report.iso || '') ? b.report.iso : null } : null;
  const meta = {
    path: FOLDER + '/' + name, sha256, bytes, type, captured_on: captured,
    network: clip(b.report && b.report.network, 80) || FOLDER, target: clip(b.target, 200), links: clip(b.links, 1500), what,
    report: r,
  };
  const session = await startUpload({ name, parentId, type, bytes, description: [meta.target, what, meta.links, 'SHA-256 ' + sha256].filter(Boolean).join(' · ') });
  return { token: sign({ session, meta, who, exp: Date.now() + 6 * 3600 * 1000 }), path: meta.path, chunk: CHUNK };
}

async function chunk(b, who) {
  const t = unsign(b.token, who);
  if (!t) throw new Error('This upload has expired. Start it again.');
  const buf = Buffer.from(String(b.data || ''), 'base64');
  const offset = Number(b.offset) || 0;
  const total = t.meta.bytes;
  if (!buf.length || offset + buf.length > total || (offset + buf.length < total && buf.length % (256 * 1024))) throw new Error('Bad piece of the file.');
  const r = await putChunk(t.session, buf, offset, total);
  if (!r.done) return { next: r.next };
  return { done: true, entry: await finish(t.meta, r.done, who) };
}

async function finish(meta, file, who) {
  if (!file.sha256Checksum || file.sha256Checksum !== meta.sha256 || Number(file.size) !== meta.bytes) {
    try { await deleteFile(file.id); } catch (e) { /* still report the mismatch */ }
    throw new Error('The copy that reached Drive does not match the file on your computer (fingerprint differs), so it was not kept. Try again.');
  }
  const s = getSupabase();
  const entry = Object.assign({}, meta, {
    uploaded_at: new Date().toISOString(), uploaded_by: who,
    stored: 'drive', drive_id: file.id, drive_link: file.webViewLink || 'https://drive.google.com/file/d/' + file.id + '/view',
  });
  if (!entry.report) delete entry.report;
  entry.drive_locked = await lockFile(file.id);
  const manifest = (await readManifest(s)) || { files: [] };
  if (!manifest.files.some(f => f.path === entry.path)) manifest.files.push(entry);
  await saveManifest(s, manifest);
  try { await putTextFile(await ensureFolderPath([EVIDENCE_DRIVE_ROOT]), 'fingerprints.csv', fingerprintsCsv(manifest.files), 'text/csv'); } catch (e) { /* the manifest is the record; the CSV catches up next time */ }
  await piracyAudit(s, who, 'evidence_uploaded', entry.path, { sha256: entry.sha256, bytes: entry.bytes, drive_id: entry.drive_id, report: entry.report || null });
  return entry;
}
