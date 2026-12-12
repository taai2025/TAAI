// Re-upload detection (2026-12-12). Pirates whose channel is removed open a
// new one. This groups every channel we know (takedown log + scanner finds)
// into "families" that look like the same operation, and flags a family that
// came back: one channel removed, another first seen after that.
//
// What ties two channels together (strongest first):
// - the same Telegram id (a renamed channel; scanner finds only),
// - an account in the log that runs both (account entries name the channel
//   they run in channel_name),
// - the same full name (often a private group's id link and its invite),
// - a near-identical username, ignoring TAAI's own brand words,
// - 3+ of the same leaked file names, or one linking to the other (scanner),
// - a similar name on distinctive words (TAAI's brand words don't count:
//   with them counted, unrelated pirates all merged into one family).
// Pure functions, no database access: team-piracy.js feeds it rows.

// One channel, whatever link to it we have: t.me/name/123 and t.me/name are
// the same channel; t.me/c/<id>/<msg> is a private channel by id; t.me/+hash
// and t.me/joinchat/hash are invites (can't be tied to a channel by link).
export function identityOf(link) {
  const m = String(link || '').trim().replace(/^https?:\/\//i, '').replace(/^(www\.)?(t\.me|telegram\.me|telegram\.dog)\//i, '');
  if (!m || m === String(link || '').trim()) return null;
  const parts = m.split(/[/?#]/).filter(Boolean);
  if (!parts.length) return null;
  if (parts[0] === 'c' && /^\d+$/.test(parts[1] || '')) return 'c:' + parts[1];
  if (parts[0].startsWith('+')) return 'invite:' + parts[0].slice(1);
  if (parts[0] === 'joinchat' && parts[1]) return 'invite:' + parts[1];
  if (parts[0] === 's' && parts[1]) return 'u:' + parts[1].toLowerCase();
  return 'u:' + parts[0].toLowerCase();
}

// Words pirates add or swap when they come back, or that any channel has.
const FILLER = new Set(['official', 'new', 'backup', 'back', 'up', 'channel', 'group', 'chat', 'the', 'and', 'for', 'of', 'all',
  'free', 'join', 'link', 'links', 'suspected', 'unknown', 'unnamed', 'deleted', 'account', 'main', 'real', 'original', 'only', 'here', 'v2', 'version', 'part', 'team', 'by', 'with', 'to']);
// TAAI's own brand and course words: nearly every pirate channel's name is a
// mix of these, so they say nothing about WHICH pirate it is.
const BRAND = new Set(['taai', 'ta', 'i', 'gate', 'da', 'manoj', 'kumar', 'sir', 'course', 'courses', 'coursee', 'coursees',
  'latest', 'private', 'paid', 'p', 'id', 'csit', 'cse', 'cs', 'it', 'gateda', 'maths', 'math', 'ml', 'ai', 'data', 'science',
  'notes', 'lectures', 'lecture', 'full', 'batch', 'study', 'class', 'classes', '2025', '2026', '2027', '2028', 're', 'report',
  // generic exam-prep words any pirate (or a real group) uses
  'also', 'available', 'discussion', 'test', 'tests', 'series', 'go', 'pdf', 'pdfs', 'material', 'materials', 'update', 'updates',
  'resources', 'prep', 'preparation', 'exam', 'exams', 'video', 'videos', 'mock', 'mocks', 'pyq', 'pyqs', 'doubt', 'doubts']);

function plain(name) {
  return String(name || '').normalize('NFKC').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
}
// Whole name, letters and digits only, without the "(private)" style notes
// the team adds: "TAAI DA (private)" -> "taaida". Equal keys = same channel.
export function fullKey(name) {
  return plain(name).replace(/\((private|private group|group|re-report)\)/g, '').replace(/[^a-z0-9]+/g, '');
}
export function nameTokens(name) {
  return plain(name).replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
    .filter(w => w && !FILLER.has(w) && !BRAND.has(w) && !/^\d{1,2}$/.test(w));
}
// Username without separators, trailing numbers, "backup"-style words and
// TAAI's brand words: "taai_gate_da_2027" -> "" (says nothing), "batman_courses_2" -> "batman".
export function userKey(id) {
  if (!id || !id.startsWith('u:')) return null;
  const k = id.slice(2).replace(/[_\W]+/g, '').replace(/(official|backup|new|bkp|links?|channel|group)$/g, '').replace(/\d+$/, '')
    .replace(/taai|gate|manoj|kumar|coursee?s?|csit|latest|private/g, '').replace(/^da|da$/g, '');
  return k.length >= 4 ? k : null;
}

function jaccard(a, b) {
  if (!a.length || !b.length) return 0;
  const A = new Set(a), B = new Set(b);
  let inter = 0; A.forEach(x => { if (B.has(x)) inter++; });
  return inter / (A.size + B.size - inter);
}
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 99;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

// Why two channels look like the same operation.
export function likeness(x, y) {
  const why = [];
  if (x.tg_id && y.tg_id && x.tg_id === y.tg_id) why.push('same Telegram ID');
  if (x.runs && y.full && [...y.full].some(k => x.runs.has(k))) why.push('run by ' + x.id.slice(2));
  else if (y.runs && x.full && [...x.full].some(k => y.runs.has(k))) why.push('run by ' + y.id.slice(2));
  if (x.runs && y.runs && [...x.runs].some(k => y.runs.has(k))) why.push('both run the same channel');
  const ux = userKey(x.id), uy = userKey(y.id);
  if (ux && uy && x.id !== y.id) {
    if (ux === uy) why.push('same username apart from numbers or "backup"');
    else if (editDistance(ux, uy) <= (Math.min(ux.length, uy.length) >= 9 ? 2 : 1)) why.push('near-identical username');
  }
  // Same name only counts when the name has a word of its own: two groups
  // both called "GATE DA Discussion" are not the same pirate.
  if (x.full && y.full && [...x.full].some(k => y.full.has(k)) && x.tokens.length && y.tokens.length) why.push('same name');
  else if ((x.tokens || []).length >= 2 && (y.tokens || []).length >= 2 && jaccard(x.tokens, y.tokens) >= 0.6) why.push('similar name');
  const fx = new Set(x.files || []), shared = (y.files || []).filter(f => fx.has(f));
  if (shared.length >= 3) why.push(shared.length + ' same leaked files');
  if ((x.points_to || []).includes(y.id) || (y.points_to || []).includes(x.id)) why.push('links to it');
  return why;
}

// rows: takedown log entries; finds: scanner candidates. Returns families of
// 2+ channels, each with its channels oldest first and whether it came back.
export function buildFamilies(rows, finds) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { id, links: [], names: new Set(), runs: null, runs_name: null, role: null, full: null, tokens: [], tg_id: null, files: [], points_to: [], statuses: new Set(), first: null, removed: null, sources: new Set(), find_id: null });
    return nodes.get(id);
  };
  const earlier = (a, b) => (!a ? b : !b ? a : (a < b ? a : b));
  for (const r of rows || []) {
    const id = identityOf(r.link); if (!id) continue;
    const n = node(id);
    n.links.push(r.link); n.sources.add('log');
    if (r.kind === 'account') {
      // An account entry's channel_name is the channel it runs, not its name.
      if (r.channel_name) { n.runs = n.runs || new Set(); n.runs.add(fullKey(r.channel_name)); n.runs_name = r.channel_name; }
      if (r.role) n.role = r.role;
    } else {
      if (r.channel_name) n.names.add(r.channel_name);
      if (r.expected_title) n.names.add(r.expected_title);
    }
    n.statuses.add(r.status);
    n.first = earlier(n.first, r.first_reported_on);
    if (r.status === 'removed' && r.removed_on) n.removed = n.removed && n.removed > r.removed_on ? n.removed : r.removed_on;
  }
  for (const c of finds || []) {
    const id = identityOf(c.link); if (!id) continue;
    const n = node(id);
    n.links.push(c.link); n.sources.add('scanner');
    if (c.title) n.names.add(c.title);
    if (c.tg_id) n.tg_id = String(c.tg_id);
    n.files = n.files.concat((c.file_names || []).map(f => String(f).toLowerCase()));
    n.points_to = n.points_to.concat((c.sample_links || []).map(l => identityOf(typeof l === 'string' ? l : (l && l.link))).filter(Boolean));
    n.statuses.add('find:' + c.status);
    n.first = earlier(n.first, String(c.first_seen_at || '').slice(0, 10) || null);
    n.find_id = c.id;
  }
  const list = [...nodes.values()];
  list.forEach(n => {
    n.tokens = [...new Set([...n.names].flatMap(nameTokens))];
    const keys = [...n.names].map(fullKey).filter(k => k.length >= 5);
    n.full = keys.length ? new Set(keys) : null;
    if (n.runs) { n.runs = new Set([...n.runs].filter(k => k.length >= 5)); if (!n.runs.size) n.runs = null; }
  });

  const parent = new Map(list.map(n => [n.id, n.id]));
  const find = (a) => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
  const edges = [];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const why = likeness(list[i], list[j]);
    if (!why.length) continue;
    edges.push({ a: list[i].id, b: list[j].id, why });
    parent.set(find(list[i].id), find(list[j].id));
  }
  const fams = new Map();
  list.forEach(n => { const r = find(n.id); if (!fams.has(r)) fams.set(r, []); fams.get(r).push(n); });
  const out = [];
  for (const members of fams.values()) {
    if (members.length < 2) continue;
    const ids = new Set(members.map(m => m.id));
    members.sort((a, b) => String(a.first || '9999').localeCompare(String(b.first || '9999')));
    // Came back: a channel (not an account) first seen on or after another
    // channel of the family was removed.
    let cameBack = null;
    for (const m of members) {
      if (m.runs) continue;
      const gone = members.filter(o => o !== m && !o.runs && o.removed && m.first && m.first >= o.removed);
      if (gone.length) cameBack = { channel: m.id, after: gone.map(g => g.id), removed_on: gone.map(g => g.removed).sort().pop() };
    }
    out.push({
      key: members[0].id,
      came_back: cameBack,
      still_up: members.filter(m => m.statuses.has('up')).map(m => m.id),
      channels: members.map(m => ({ id: m.id, link: m.links[0], links: m.links.length, names: [...m.names].slice(0, 3), runs: m.runs_name, role: m.role,
        statuses: [...m.statuses], first: m.first, removed: m.removed, sources: [...m.sources], find_id: m.find_id })),
      why: edges.filter(e => ids.has(e.a)),
    });
  }
  out.sort((a, b) => (b.came_back ? 1 : 0) - (a.came_back ? 1 : 0) || (b.still_up.length - a.still_up.length) || (b.channels.length - a.channels.length));
  return out;
}

// For one link (a scanner find or a link in the log): the family it belongs
// to and the other channels of it, or null.
export function familyOf(link, families) {
  const id = identityOf(link); if (!id) return null;
  for (const f of families) {
    if (!f.channels.some(c => c.id === id)) continue;
    const why = [...new Set(f.why.filter(w => w.a === id || w.b === id).flatMap(w => w.why))];
    return { family: f.key, others: f.channels.filter(c => c.id !== id).map(c => ({ id: c.id, link: c.link, removed: c.removed, statuses: c.statuses })), why, came_back: !!(f.came_back && f.came_back.channel === id) };
  }
  return null;
}
