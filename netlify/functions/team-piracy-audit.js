// /team > Piracy > Activity (2026-12-12). Section 'piracy'.
// GET  /api/team-piracy-audit[?before=<seq>] -> { ready, rows (newest first, 300 a page), verify: { total, first_bad_seq, last_hash } }
// POST /api/team-piracy-audit { what, target, detail } -> records an event that
//      happens in the browser (a case pack export). The actor is always the
//      signed-in login, never anything the browser sends.
import { getSupabase, json } from './lib/supabase.js';
import { requireSection } from './lib/team-access.js';
import { AUDIT_TABLE, piracyAudit, actorOf } from './lib/piracy-audit.js';

const PAGE = 300;
const BROWSER_EVENTS = ['case_pack_exported'];

export async function handler(event, context) {
  const auth = await requireSection(context, 'piracy');
  if (!auth.authorized) return auth.response;
  const s = getSupabase();

  if (event.httpMethod === 'GET') {
    const before = Number((event.queryStringParameters || {}).before) || 0;
    let q = s.from(AUDIT_TABLE).select('seq, at, actor, action, target, detail, row_hash').order('seq', { ascending: false }).limit(PAGE);
    if (before > 0) q = q.lt('seq', before);
    const { data, error } = await q;
    if (error) return json(200, { ready: false, error: error.message, rows: [] });
    let verify = null;
    if (!before) {
      const { data: v, error: vErr } = await s.rpc('piracy_audit_verify');
      verify = vErr ? { error: vErr.message } : (Array.isArray(v) ? v[0] : v);
    }
    return json(200, { ready: true, rows: data || [], verify, more: (data || []).length === PAGE });
  }

  if (event.httpMethod === 'POST') {
    let body;
    try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'invalid JSON' }); }
    if (!BROWSER_EVENTS.includes(body.what)) return json(400, { error: 'unknown event' });
    let detail = body.detail && typeof body.detail === 'object' ? body.detail : null;
    const size = detail ? JSON.stringify(detail).length : 0;
    if (size > 200000) detail = { too_large: true, size };
    await piracyAudit(s, actorOf(auth), body.what, body.target ? String(body.target) : null, detail);
    return json(200, { ok: true });
  }
  return json(405, { error: 'GET or POST only' });
}
