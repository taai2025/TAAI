// Screenshots the Telegram posts the piracy scanner saved as evidence
// (piracy_captures, 2026-12-12) into the evidence folder in Google Drive, so
// they show in /team > Piracy > Evidence next to the hand-made screenshots and
// go into case packs. Run after the scanner:
//
//   node --env-file=.env scripts/capture-piracy-evidence.mjs [--limit=60] [--dry]
//
// For each saved post not captured yet:
// - a PNG of the post as Telegram's own public page shows it, with a banner
//   on top giving the post link and the capture time (IST),
// - a JSON file with the record the scanner saved (text, file name, exact
//   size, date, views, who posted, forwarded from) and its SHA-256,
// both under "Auto captures/" in Drive, added to manifest.json like
// upload-piracy-evidence.mjs does (SHA-256 checked against Drive's own).
// Private posts (t.me/c/...) can't be shown on Telegram's public page: only
// their JSON record is stored. A post already deleted gets the record only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { getSupabase } from '../netlify/functions/lib/supabase.js';
import { driveConfigured } from './lib/gdrive.mjs';
import { putEvidenceInDrive, saveFingerprintsToDrive } from './lib/evidence-drive.mjs';

const BUCKET = 'piracy-evidence';
const FOLDER = 'Auto captures';
const DRY = process.argv.includes('--dry');
const LIMIT = Number((process.argv.find(a => a.startsWith('--limit=')) || '').split('=')[1]) || 60;
const CHROME = process.env.CHROMIUM_PATH || '/Users/diptadee/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

if (!DRY && !driveConfigured()) {
  console.error('Google Drive is not set up (GDRIVE_* in .env); nothing captured. See scripts/gdrive-login.mjs.');
  process.exit(1);
}
const s = getSupabase();
const { data: todo, error } = await s.from('piracy_captures').select('*').is('screenshot_path', null)
  .order('captured_at', { ascending: true }).limit(LIMIT);
if (error) { console.error('piracy_captures:', error.message, '(run its SQL in supabase/schema.sql)'); process.exit(1); }
if (!todo.length) { console.log('nothing new to capture'); process.exit(0); }

let manifest = { files: [] };
{
  const { data } = await s.storage.from(BUCKET).download('manifest.json');
  if (data) manifest = JSON.parse(await data.text());
}
const have = new Set(manifest.files.map(f => f.path));
async function saveManifest() {
  manifest.updated_at = new Date().toISOString();
  manifest.files.sort((a, b) => a.path.localeCompare(b.path));
  const { error: e } = await s.storage.from(BUCKET).upload('manifest.json', JSON.stringify(manifest, null, 1), { contentType: 'application/json', upsert: true });
  if (e) throw e;
}

const ist = (d) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'medium' }).format(d) + ' IST';
const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const mb = (n) => (n ? (n / 1048576).toFixed(1) + ' MB' : '');

async function store(path, buf, type, c, what) {
  if (have.has(path)) return false;
  const entry = {
    path, sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length, type,
    captured_on: day, network: FOLDER, target: c.channel_title || c.channel_link, links: [c.post_link, c.channel_link].join(' '),
    what, uploaded_at: new Date().toISOString(),
  };
  if (DRY) { console.log('would store', path, entry.sha256.slice(0, 12)); return true; }
  if (await putEvidenceInDrive(entry, buf) === 'conflict') return false;
  manifest.files.push(entry); have.add(path);
  await saveManifest();
  return true;
}

const browser = fs.existsSync(CHROME) ? await chromium.launch({ executablePath: CHROME }) : await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 560, height: 900 }, deviceScaleFactor: 2 })).newPage();
let shots = 0, records = 0;
try {
  for (const c of todo) {
    const m = c.post_link.match(/^https:\/\/t\.me\/(c\/\d+|[A-Za-z0-9_]{5,32})\/(\d+)$/);
    if (!m) continue;
    const base = `${FOLDER}/${day}_${m[1].replace('/', '-')}_${m[2]}`;
    const recText = JSON.stringify({ note: 'Saved by the TAAI piracy scanner when the post was first seen. record_sha256 is the SHA-256 of this record without that field (keys sorted).', ...c }, null, 2);
    const desc = 'Telegram post ' + (c.file_name ? 'with ' + c.file_name + ' (' + mb(c.file_size) + ')' : '') + (c.posted_at ? ', posted ' + ist(new Date(c.posted_at)) : '');
    let status = 'private';
    if (!m[1].startsWith('c/')) {
      status = 'gone';
      try {
        await page.goto(`https://t.me/${m[1]}/${m[2]}?embed=1&mode=tme`, { waitUntil: 'networkidle', timeout: 30000 });
        const ok = await page.locator('.tgme_widget_message').count() && !(await page.locator('.tgme_widget_message_error').count());
        if (ok) {
          await page.evaluate(({ link, when, rec }) => {
            const b = document.createElement('div');
            b.style.cssText = 'font:12px/1.4 -apple-system,Segoe UI,Arial,sans-serif;background:#111;color:#fff;padding:8px 10px;margin:0 0 8px;border-radius:6px;word-break:break-all';
            b.textContent = 'Captured ' + when + ' by the TAAI piracy scanner from ' + link;
            document.body.insertBefore(b, document.body.firstChild);
            // Telegram's public page often hides files ("Please open Telegram"):
            // add what the scanner read through Telegram, labelled as such.
            const r = document.createElement('div');
            r.style.cssText = 'font:12px/1.5 -apple-system,Segoe UI,Arial,sans-serif;background:#f4f4f5;color:#111;border:1px solid #d4d4d8;padding:10px 12px;margin:10px 0 0;border-radius:8px;word-break:break-word;white-space:pre-wrap';
            r.textContent = 'Record saved by the TAAI piracy scanner (read through a Telegram account):\n' + rec.map(([k, v]) => k + ': ' + v).join('\n');
            document.body.appendChild(r);
          }, { link: c.post_link, when: ist(new Date()), rec: [
            ['Channel', (c.channel_title || '') + ' (' + c.channel_link + ')'],
            ['Posted', c.posted_at ? ist(new Date(c.posted_at)) : ''],
            ['File', c.file_name ? c.file_name + ' (' + (c.file_size || 0).toLocaleString('en-IN') + ' bytes' + (c.duration_s ? ', ' + Math.round(c.duration_s / 60) + ' min' : '') + ')' : ''],
            ['Views', c.views ?? ''], ['Posted by', c.sender_username ? '@' + c.sender_username + ' (Telegram ID ' + c.sender_id + ')' : (c.sender_id ? 'Telegram ID ' + c.sender_id : '')],
            ['Forwarded from', c.fwd_from || ''], ['Text', (c.text || '').slice(0, 600)], ['Record SHA-256', c.record_sha256 || ''],
          ].filter(([, v]) => v !== '' && v != null) });
          await page.waitForTimeout(400);
          const buf = await page.locator('body').screenshot();
          if (await store(base + '.png', buf, 'image/png', c, 'Auto capture: ' + desc)) shots++;
          status = base + '.png';
        }
      } catch (e) { console.warn('screenshot failed', c.post_link, e.message.split('\n')[0]); status = null; }
    }
    if (status === null) continue; // try again next time
    if (await store(base + '.json', Buffer.from(recText), 'application/json', c, 'Saved record: ' + desc + '. Record SHA-256 ' + c.record_sha256)) records++;
    if (!DRY) await s.from('piracy_captures').update({ screenshot_path: status }).eq('post_link', c.post_link);
  }
} finally {
  await browser.close();
}
if (!DRY && (shots || records)) await saveFingerprintsToDrive(manifest.files);
console.log(`done: ${shots} screenshots, ${records} records stored (of ${todo.length} saved posts)`);
