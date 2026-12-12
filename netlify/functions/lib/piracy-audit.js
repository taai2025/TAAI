// Piracy audit and custody log (2026-12-12). Every change to the takedown
// log / scanner finds and every look at evidence goes into piracy_audit, an
// append-only table whose rows are hash-chained by the database itself (see
// supabase/schema.sql). Logging never blocks the action it records: if the
// table isn't there yet (SQL not run) or the insert fails, the action still
// goes through and the error is printed to the function log.
export const AUDIT_TABLE = 'piracy_audit';

const clip = (v, n) => (v == null ? null : String(v).slice(0, n));

export async function piracyAudit(supabase, actor, action, target, detail) {
  // Under `netlify dev` the functions talk to the production database, and
  // this log can never be cleaned: local clicks are not recorded unless
  // PIRACY_AUDIT_DEV=1 is set on purpose.
  if (process.env.NETLIFY_DEV === 'true' && process.env.PIRACY_AUDIT_DEV !== '1') return;
  try {
    const row = { actor: clip(actor || 'unknown', 200), action: clip(action, 80), target: clip(target, 500), detail: detail == null ? null : detail };
    const { error } = await supabase.from(AUDIT_TABLE).insert(row);
    if (error) console.error('piracy audit not written:', action, error.message);
  } catch (e) {
    console.error('piracy audit not written:', action, e.message);
  }
}

// Who is signed in to /team, as the log names them.
export function actorOf(auth) {
  return (auth && auth.user && auth.user.email) || 'unknown';
}
