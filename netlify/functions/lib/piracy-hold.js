// Investigation holds (2026-12-13). A find with status 'hold', or anything in
// a pirate network whose state is 'investigating', must not get a takedown or
// legal notice until the hold is released: the server refuses to save a draft
// or log a notice that names it, so nobody tips the pirates off by accident.
import { tgKey } from './piracy.js';

// Every held link as tgKey() -> what holds it. Missing tables = nothing held.
export async function heldLinks(supabase) {
  const held = new Map();
  try {
    const { data, error } = await supabase.from('piracy_candidates').select('link, title').eq('status', 'hold');
    if (!error) for (const c of data || []) held.set(tgKey(c.link), 'the find "' + (c.title || c.link) + '" is on hold');
  } catch (e) { /* no table */ }
  try {
    const { data: nets, error } = await supabase.from('piracy_networks').select('id, name').eq('state', 'investigating');
    if (!error && nets && nets.length) {
      const names = new Map(nets.map(n => [n.id, n.name]));
      const { data: mem } = await supabase.from('piracy_network_members').select('network_id, link').in('network_id', nets.map(n => n.id));
      for (const m of mem || []) if (m.link && /t\.me\//.test(m.link)) held.set(tgKey(m.link), 'the network "' + names.get(m.network_id) + '" is under investigation');
    }
  } catch (e) { /* no tables */ }
  return held;
}

// Telegram links anywhere in a value (a draft body, notice items).
export function linksIn(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || '');
  const out = new Set();
  for (const m of text.matchAll(/(?:https?:\/\/)?(?:t\.me|telegram\.me)\/[A-Za-z0-9_+\/-]+/gi)) out.add(tgKey(m[0]));
  for (const m of text.matchAll(/(?:^|[\s"'(,])@([A-Za-z][A-Za-z0-9_]{3,31})\b/g)) out.add(tgKey('@' + m[1]));
  return out;
}

// Returns null if nothing in `value` is held, else a message naming the first hit.
export async function holdConflict(supabase, value) {
  const held = await heldLinks(supabase);
  if (!held.size) return null;
  for (const l of linksIn(value)) {
    const root = l.replace(/^(https:\/\/t\.me\/(?:c\/\d+|[^/]+)).*$/, '$1');
    const why = held.get(l) || held.get(root);
    if (why) return l + ' is on hold: ' + why + '. Release the hold first (Piracy > Action pool).';
  }
  return null;
}
