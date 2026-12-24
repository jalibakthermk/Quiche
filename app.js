'use strict';
// The storage keys keep the app's first name so notes saved before the rename still load.
const KEY = 'quicknotes.v1', THEME = 'quicknotes.theme', DRAFT = 'quicknotes.draft',
  GONE = 'quicknotes.deleted', INFILE = 'quicknotes.infile', FILENAME = 'quiche.json',
  TOKEN = 'quicknotes.gist.token', GIST = 'quicknotes.gist.id';
const DAY = 864e5, LIFE = 30 * DAY, FADE = 3 * DAY;
const $ = id => document.getElementById(id);
const log = $('log'), input = $('input'), go = $('go');
const touch = matchMedia('(pointer:coarse)').matches;
const framed = window.top !== window; // a hosted preview: downloads are blocked there

/* ---------- storage ---------- */
const get = k => { try { return localStorage.getItem(k); } catch { return null; } };
const put = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); return true; } catch { return false; } };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const valid = n => n && typeof n.id === 'string' && typeof n.text === 'string' &&
  Number.isFinite(n.created) && Number.isFinite(n.expires);

let notes = [];
function load() {
  const raw = get(KEY);
  if (!raw) return [];
  try { return JSON.parse(raw).filter(valid); }
  catch { put(KEY + '.damaged', raw); return []; } // keep the original instead of overwriting it
}
// Ids of deleted notes, so the sync file on another device can't bring them back.
const stamp = n => Number.isFinite(n.updated) ? n.updated : n.created;
function loadGone() {
  try { return cleanGone(JSON.parse(get(GONE) || '{}')); } catch { return {}; }
}
const cleanGone = g => Object.fromEntries(Object.entries(g && typeof g === 'object' ? g : {})
  .filter(([, t]) => Number.isFinite(t) && t > Date.now() - 180 * DAY));
const alive = n => n.pinned || n.expires > Date.now();

// Every change re-reads storage first, so two open windows don't overwrite each other.
function change(fn) {
  const next = load().filter(alive);
  const result = fn(next);
  next.sort((a, b) => a.created - b.created);
  if (!put(KEY, JSON.stringify(next))) {
    notice('Not saved. Browser storage is full or turned off.');
    return false;
  }
  notes = next;
  syncSoon();
  return result ?? true;
}
const edit = (id, fn) => change(list => { const n = list.find(x => x.id === id); if (n) { fn(n); n.updated = Date.now(); } });

/* ---------- merging with a file: per note, the latest change wins ---------- */
const tidy = n => ({ id: n.id, text: n.text, created: n.created, updated: stamp(n), expires: n.expires, pinned: !!n.pinned, edited: !!n.edited });
function parseFile(text) {
  if (!text.trim()) return { notes: [], deleted: {} };
  const d = JSON.parse(text);
  if (!Array.isArray(d?.notes)) throw new SyntaxError('not a notes file');
  return { notes: d.notes.filter(valid).map(tidy), deleted: cleanGone(d.deleted) };
}
function merge(file) {
  const gone = loadGone(), byId = new Map(load().map(n => [n.id, tidy(n)]));
  const before = JSON.stringify([...byId.values()]);
  let added = 0;
  for (const [id, t] of Object.entries(file.deleted)) gone[id] = Math.max(gone[id] || 0, t);
  for (const n of file.notes) {
    const mine = byId.get(n.id);
    if (!mine || n.updated > mine.updated) byId.set(n.id, n);
    if (!mine && alive(n) && !(gone[n.id] >= n.updated)) added++;
  }
  for (const n of [...byId.values()]) {
    if (gone[n.id] >= n.updated) byId.delete(n.id); else delete gone[n.id];
    if (!alive(n)) byId.delete(n.id);
  }
  const next = [...byId.values()].sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
  const text = JSON.stringify(next);
  if (!put(KEY, text) || !put(GONE, JSON.stringify(gone))) throw new Error('storage');
  notes = next;
  return { added, changed: text !== before };
}
const contents = () => ({ notes: notes.map(tidy), deleted: loadGone() });
const payload = () => JSON.stringify({ app: 'quiche', version: 2, saved: new Date().toISOString(), ...contents() }, null, 2);
const same = (a, b) => {
  const flat = d => JSON.stringify([[...d.notes].sort((x, y) => x.id < y.id ? -1 : 1), Object.entries(d.deleted).sort()]);
  return flat(a) === flat(b);
};

/* ---------- sync: a target is either a linked file or a gist ---------- */
const canLink = 'showOpenFilePicker' in window && !framed;
let target = null, link = '', linkedAt = 0, pending = false, busy = false, again = false, syncTimer; // link: '' or a key of LINK
function kv(mode, fn) {
  return new Promise((yes, no) => {
    const open = indexedDB.open('quicknotes', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => no(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('kv', mode), rq = fn(tx.objectStore('kv'));
      tx.oncomplete = () => { yes(rq.result); db.close(); };
      tx.onerror = tx.onabort = () => { no(tx.error); db.close(); };
    };
  });
}
const fail = code => Object.assign(new Error(code), { code });

// Chrome and Edge can keep a file open.
const fileTarget = h => ({
  kind: 'file', name: h.name, handle: h,
  ready: async () => await h.queryPermission({ mode: 'readwrite' }) === 'granted',
  read: async () => (await h.getFile()).text(),
  async write(text) { const out = await h.createWritable(); await out.write(text); await out.close(); },
});

// Every browser can reach a gist.
async function github(token, path, method = 'GET', body) {
  let res;
  try {
    res = await fetch('https://api.github.com' + path, {
      method, cache: 'no-store', signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token },
      body: body && JSON.stringify(body),
    });
    if (res.ok) return await res.json();
  } catch { throw fail('offline'); }
  if (res.status === 401) throw fail('token');
  if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) throw fail('wait');
  throw fail({ 403: 'scope', 404: 'gone' }[res.status] || 'failed');
}
function gistTarget(token) {
  let id = get(GIST);
  const keep = v => { id = v; put(GIST, v); };
  // A second device finds the gist the first one made. If there are two, all devices settle on the oldest.
  async function find(not) {
    const found = [];
    for (let page = 1; page <= 20; page++) {
      const list = await github(token, `/gists?per_page=100&page=${page}`);
      found.push(...list.filter(g => !g.public && g.files[FILENAME] && g.id !== not));
      if (list.length < 100) break;
    }
    return found.sort((a, b) => a.created_at < b.created_at ? -1 : 1)[0]?.id ?? null;
  }
  return {
    kind: 'gist', name: 'your gist', token,
    ready: async () => true,
    async read() {
      if (!id) keep(await find());
      if (!id) return '';
      let gist;
      try { gist = await github(token, '/gists/' + id); }
      catch (e) {
        if (e.code !== 'gone') throw e;
        keep(await find(id)); // deleted on GitHub: use another device's new one, or start one below
        if (!id) return '';
        gist = await github(token, '/gists/' + id);
      }
      const file = gist.files[FILENAME];
      if (!file) return '';
      if (!file.truncated) return file.content;
      try {
        const raw = await fetch(file.raw_url, { cache: 'no-store' });
        if (raw.ok) return await raw.text();
      } catch { throw fail('offline'); }
      throw fail('failed');
    },
    async write(text) {
      const files = { [FILENAME]: { content: text } };
      try {
        if (id) await github(token, '/gists/' + id, 'PATCH', { files });
        else keep((await github(token, '/gists', 'POST', { description: 'Quiche notes', public: false, files })).id);
      } catch (e) { throw e.code === 'gone' ? fail('scope') : e; } // GitHub answers 404 when the token can't write gists
    },
  };
}

function syncSoon() {
  if (!target) return;
  pending = true;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, 800);
}
async function sync() {
  if (!target) return;
  if (busy) { again = true; return; }
  busy = true;
  const t = target, was = link;
  let changed = false, now;
  try {
    if (!await t.ready()) now = 'paused';
    else {
      const file = parseFile(await t.read());
      if (t !== target) return;
      changed = merge(file).changed;
      pending = false;
      if (!same(file, contents())) await t.write(payload());
      linkedAt = Date.now();
      now = 'ok';
    }
  } catch (e) {
    now = e.code in LINK ? e.code : e instanceof SyntaxError ? 'bad' : e.name === 'NotFoundError' ? 'missing' : e.name === 'NotAllowedError' ? 'paused' : 'failed';
  } finally {
    busy = false;
    if (again) { again = false; syncSoon(); }
  }
  if (t !== target) return;
  link = now;
  if (changed) render(atEnd);
  if (link !== was) mode();
  status();
  if (settingsOpen && document.activeElement?.id !== 'token') showSettings();
}
const idle = async () => { while (busy) await new Promise(r => setTimeout(r, 50)); };
async function connectGist(token) {
  if (!token) return notice('Paste your GitHub token first.');
  notice('Connecting');
  await idle();
  const before = target;
  target = gistTarget(token); link = '';
  await sync();
  if (link !== 'ok') {
    const why = LINK[link];
    target = before; link = '';
    if (before) sync(); else put(GIST, null);
    status(); showSettings();
    return notice(why);
  }
  if (!put(TOKEN, token)) notice('Connected until you close the app. The browser won\'t remember the token.');
  else notice(`Connected. ${plural(notes.length, 'note')} in sync`);
  kv('readwrite', s => s.delete('file')).catch(() => {});
  status(); showSettings();
}
async function linkFile(create) {
  const types = [{ description: 'Quiche file', accept: { 'application/json': ['.json'] } }];
  let h;
  try {
    h = create ? await showSaveFilePicker({ suggestedName: FILENAME, types }) : (await showOpenFilePicker({ types }))[0];
    if (await h.requestPermission({ mode: 'readwrite' }) !== 'granted') return notice('Sync needs permission to edit the file.');
  } catch (e) { if (e.name !== 'AbortError') notice('That file couldn\'t be opened.'); return; }
  target = fileTarget(h); link = '';
  kv('readwrite', s => s.put(h, 'file')).catch(() => notice('Linked until you close the app. The browser won\'t remember the file.'));
  await sync();
}
async function reconnect() {
  try { if (await target.handle.requestPermission({ mode: 'readwrite' }) === 'granted') await sync(); }
  catch { notice('Reconnect failed. Choose the file again in Settings.'); }
}
async function save() { // the Save button: whatever "update the file" means in this browser
  if (!target) return canLink ? linkFile(true) : exportNotes();
  if (link === 'paused') await reconnect();
  await idle();
  await sync();
  if (target) notice(link === 'ok' ? `Saved to ${target.name}` : LINK[link]);
}
function unlink() {
  if (target.kind === 'gist') { put(TOKEN, null); put(GIST, null); }
  else kv('readwrite', s => s.delete('file')).catch(() => {});
  target = null; link = ''; pending = false;
  mode(); status(); showSettings();
}
const LINK = {
  '': 'Connecting', ok: '', paused: 'Sync is paused until you allow access again.',
  bad: 'This isn\'t a Quiche file, so nothing was written to it.',
  missing: 'The file was moved or deleted. Choose it again.',
  failed: 'Sync didn\'t go through. Your notes are safe here, and it will retry.',
  offline: 'GitHub can\'t be reached. Your notes are safe here and will sync when you\'re back online.',
  wait: 'GitHub asked for a pause. Sync will retry.',
  token: 'GitHub doesn\'t accept this token. It may have expired or been copied only in part.',
  scope: 'This token can\'t save gists. Make one with the gist box ticked.',
};

/* ---------- load and save by hand (iPhone and other browsers) ---------- */
function markInFile(d) { put(INFILE, JSON.stringify([Object.fromEntries(d.notes.map(n => [n.id, n.updated])), Object.keys(d.deleted)])); }
function unsaved() {
  if (target || !get(INFILE)) return 0;
  try {
    const [had, gone] = JSON.parse(get(INFILE)), g = new Set(gone);
    return notes.filter(n => had[n.id] !== stamp(n)).length + Object.keys(loadGone()).filter(id => id in had && !g.has(id)).length;
  } catch { return 0; }
}
function prune() {
  notes = load();
  if (notes.some(n => !alive(n))) change(() => {});
}

/* ---------- view state ---------- */
let openId = null, editId = null, addedId = null, searching = false, stash = '', ghosts = [];

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const btn = (text, fn) => {
  const b = el('button', '', text);
  b.type = 'button';
  b.onclick = e => { e.stopPropagation(); fn(); };
  return b;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function left(n) {
  const ms = n.expires - Date.now();
  if (ms < 36e5) return 'under an hour';
  return ms < DAY ? plural(Math.floor(ms / 36e5), 'hour') : plural(Math.ceil(ms / DAY), 'day');
}
const time = t => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function dayName(t) {
  const d = new Date(t), now = new Date();
  const mid = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const ago = Math.round((mid(now) - mid(d)) / DAY);
  if (ago === 0) return 'Today';
  if (ago === 1) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short',
    ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

/* ---------- sums: a line that is only arithmetic gets its answer ---------- */
const SUM = /^[\d\s.,+\-*/()%]+$/;
// Reads the sum itself, so nothing typed into a note is ever run as code. Returns null if it isn't a sum.
function calculate(src) {
  const t = src.match(/\d[\d,]*\.?\d*|\.\d+|[-+*/()%]|\S/g) || [];
  let i = 0, ops = 0;
  const bad = () => { throw fail('sum'); };
  function atom() {
    const v = t[i++];
    if (v === '-') return -atom();
    if (v === '+') return atom();
    if (v === '(') { const n = sum(); if (t[i++] !== ')') bad(); return n; }
    if (!v || !/\d/.test(v)) bad();
    if (v.includes(',') && !/^\d{1,3}(,\d{2,3})*,\d{3}(\.\d*)?$/.test(v)) bad(); // 1,200 and 1,00,000 but not 3,5
    return +v.replace(/,/g, '');
  }
  function part() { // a number, and whether it ends in %
    let n = atom(), pct = false;
    while (t[i] === '%') { n /= 100; pct = true; ops++; i++; }
    return [n, pct];
  }
  function product() {
    let [n, pct] = part();
    while (t[i] === '*' || t[i] === '/') {
      const op = t[i++], [m] = part();
      n = op === '*' ? n * m : n / m; pct = false; ops++;
    }
    return [n, pct];
  }
  function sum() {
    let [n] = product();
    while (t[i] === '+' || t[i] === '-') {
      const sign = t[i++] === '+' ? 1 : -1, [m, pct] = product();
      n += sign * (pct ? n * m : m); ops++; // 1200 + 18% adds 18% of 1200
    }
    return n;
  }
  try { const n = sum(); return i === t.length && ops ? n : null; } catch { return null; }
}
// The answer for one line as text, or ''. Ending a line with = asks for it, even after words: "Lunch 3*120=".
function answer(line) {
  let s = line.trim().replace(/[×✕]/g, '*').replace(/÷/g, '/').replace(/[−–—]/g, '-').replace(/(\d\s*|\)\s*)x(?=\s*[\d.(])/gi, '$1*');
  const asked = s.endsWith('=');
  if (s.length > 200) return '';
  if (asked) s = s.slice(0, -1).trim();
  if (asked && !SUM.test(s)) s = (s.match(/(?:^|[\s:])([\d.(+\-][\d\s.,+\-*/()%]*)$/) || [])[1] || '';
  if (!SUM.test(s)) return '';
  if (!asked && (/^\d{1,4}([/.-])\d{1,2}\1\d{1,4}$/.test(s) // dates
    || /^\+?[\d\s-]*$/.test(s) && (/^\+/.test(s) || /^0\d/.test(s) || /\d-\d+-\d/.test(s)))) return ''; // phone numbers
  const n = calculate(s);
  if (n === null) return '';
  if (!Number.isFinite(n)) return 'can\'t divide by 0';
  const v = +n.toPrecision(12), size = Math.abs(v);
  if (size >= 1e15 || (size && size < 1e-6)) return String(v);
  return v.toLocaleString(/^en/.test(navigator.language) ? navigator.language : 'en-US', { maximumFractionDigits: 10 }).replace(/^-0$/, '0');
}
const joiner = line => line.trimEnd().endsWith('=') ? ' ' : ' = ';
const withAnswers = text => text.split('\n').map(l => { const a = answer(l); return a ? l.trimEnd() + joiner(l) + a : l; }).join('\n');

// Notes are always inserted as text, never as HTML.
function fill(box, text, query) {
  const plain = (parent, s) => {
    if (!query) return parent.append(s);
    const low = s.toLowerCase(), q = query.toLowerCase();
    if (low.length !== s.length) return parent.append(s);
    let i = 0, j;
    while ((j = low.indexOf(q, i)) >= 0) {
      parent.append(s.slice(i, j), el('mark', '', s.slice(j, j + q.length)));
      i = j + q.length;
    }
    parent.append(s.slice(i));
  };
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    const url = m[0].replace(/[.,;:!?)\]]+$/, '');
    plain(box, text.slice(at, m.index));
    const a = el('a');
    a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    plain(a, url);
    box.append(a);
    at = m.index + url.length;
  }
  plain(box, text.slice(at));
}

function noteView(n, query) {
  const box = el('div', 'note'), row = el('div', 'row'), text = el('div', 'text');
  const fading = !n.pinned && n.expires - Date.now() < FADE, open = openId === n.id;
  if (fading) box.classList.add('fading');
  if (open) box.classList.add('open');
  if (addedId === n.id) box.classList.add('added');
  box.dataset.id = n.id;
  n.text.split('\n').forEach((line, i) => {
    const a = answer(line);
    if (i) text.append('\n');
    fill(text, a ? line.trimEnd() : line, query);
    if (a) text.append(el('span', 'answer', joiner(line) + a));
  });
  row.append(el('span', 'sign', addedId === n.id ? '+' : '>'), text);
  const meta = el('button', 'meta');
  meta.type = 'button';
  meta.setAttribute('aria-expanded', open);
  meta.append(el('span', '', time(n.created) + (n.edited ? ' edited' : '')),
    n.pinned ? el('span', 'pin', '* pinned') : el('span', 'left', left(n) + ' left'));
  box.append(row, meta);
  box.onclick = e => {
    if (e.target.closest('a') || String(getSelection())) return;
    openId = open ? null : n.id;
    render();
    if (openId) log.querySelector('.open').scrollIntoView({ block: 'nearest' });
  };
  if (open) {
    const acts = el('div', 'acts');
    // Unpinning restarts the 30 days; otherwise an old pinned note would vanish at once.
    acts.append(btn(n.pinned ? 'Unpin' : 'Pin', () => {
      edit(n.id, x => { x.pinned = !x.pinned; if (!x.pinned) x.expires = Date.now() + LIFE; }); close();
    }));
    if (!n.pinned) acts.append(btn('Extend', () => {
      edit(n.id, x => { x.expires = Date.now() + LIFE; }); close();
    }));
    acts.append(
      btn('Copy', async () => { const ok = await copy(withAnswers(n.text)); close(); notice(ok ? 'Copied' : 'Copying was blocked. Select the text instead.'); }),
      btn('Edit', () => startEdit(n)),
      btn('Delete', () => remove(n)));
    box.append(acts);
  }
  return box;
}
function ghostView(n) {
  const box = el('div', 'note gone'), row = el('div', 'row');
  row.append(el('span', 'sign', '-'), el('span', 'text', n.text), btn('Undo', () => {
    ghosts = ghosts.filter(g => g !== n);
    const gone = loadGone();
    delete gone[n.id];
    put(GONE, JSON.stringify(gone));
    change(list => { if (!list.some(x => x.id === n.id)) list.push({ ...n, updated: Date.now() }); });
    render();
  }));
  box.append(row);
  return box;
}
function close() { openId = null; render(); }

function render(toEnd) {
  const query = searching ? input.value.trim() : '', top = log.scrollTop;
  const shown = searching
    ? notes.filter(n => n.text.toLowerCase().includes(query.toLowerCase()))
    : [...notes, ...ghosts].sort((a, b) => a.created - b.created);
  const out = [];
  let day = '';
  for (const n of shown) {
    const d = dayName(n.created);
    if (d !== day) out.push(el('h2', 'day', day = d));
    out.push(ghosts.includes(n) ? ghostView(n) : noteView(n, query));
  }
  if (searching && !shown.length) out.push(el('p', '', 'No notes match.'));
  $('notes').replaceChildren(...out);
  $('splash').hidden = searching || settingsOpen;
  $('notes').hidden = settingsOpen;

  const next = notes.filter(n => !n.pinned).sort((a, b) => a.expires - b.expires)[0];
  scene(next ? Math.max(0, Math.min(1, (next.expires - Date.now()) / LIFE)) : 1);
  $('next').textContent = next ? `The next note expires in ${left(next)}.`
    : notes.length ? 'All your notes are pinned.'
    : 'Let\'s get started.\nWrite a note below. It stays for 30 days, then deletes itself.';
  if (notes.length && notes.length < 4) $('next').textContent += '\nTap a note for options.';
  status(shown.length);
  log.scrollTop = toEnd && !settingsOpen ? log.scrollHeight : top;
}
function status(found) {
  $('save').hidden = settingsOpen || searching;
  $('save').classList.toggle('due', target ? pending || link !== 'ok' : unsaved() > 0 || (notes.length > 0 && !get(INFILE)));
  if (searching) { if (found != null) $('count').textContent = found === 1 ? '1 match' : `${found} matches`; return; }
  const n = unsaved();
  $('count').textContent = plural(notes.length, 'note') + (
    target ? { ok: `, synced ${time(linkedAt)}`, '': '', offline: ', offline' }[link] ?? ', not syncing'
    : n ? `, ${n} unsaved` : '');
}

/* ---------- the quiche: slices disappear as the next note gets closer to expiring ---------- */
const SLICES = 8;
let drawn;
function scene(f) {
  const slices = Math.max(1, Math.ceil(f * SLICES)); // the last slice stays until the note is gone
  if (slices === drawn) return;
  drawn = slices;
  let s = '';
  const r = (x, y, w, h, fill) => { s += `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="var(--${fill})"/>`; };
  for (let y = 0; y < 21; y += 3) for (let x = 0; x < 60; x += 3) if ((x + y) % 2) r(x, y, 3, 3, 'cloth');
  for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) {
    const c = pixel(x - 10, y - 10, slices);
    if (c) r(x + 20, y, 1, 1, c);
  }
  $('scene').innerHTML = s;
}
// The colour of one square, measured from the middle of the dish.
function pixel(x, y, slices) {
  const d = Math.hypot(x, y), a = (Math.atan2(x, -y) / (2 * Math.PI) + 1) % 1 * SLICES; // clockwise from the top
  if (d > 10.4) return '';
  const cut = x === 0 || y === 0 || Math.abs(x) === Math.abs(y);
  const gone = SLICES - slices, here = cut ? slices === SLICES || (a >= gone || a === 0) : a >= gone;
  if (d > 9.5) return 'dish';
  if (!here) return d > 8.6 ? 'dish' : 'plate';
  if (d > 8.5) return (x + y) % 2 ? 'crust' : 'crust2'; // fluted edge
  if (d > 7.6) return 'crust';
  if (cut) return 'cut';
  const [p, q] = [Math.abs(x), Math.abs(y)].sort((m, n) => m - n).map(String), at = p + q;
  return at === '15' || at === '36' ? 'ham' : at === '13' || at === '26' || at === '14' ? 'herb' : 'egg';
}

/* ---------- themes ---------- */
const THEMES = [['dark', 'Dark', '#2b2f3a'], ['light', 'Light', '#fafafa'], ['amber', 'Amber screen', '#1c1206']];
const theme = () => THEMES.find(t => t[0] === get(THEME)) || THEMES[0];
function applyTheme() {
  const t = theme();
  document.documentElement.dataset.skin = t[0];
  document.querySelector('meta[name=theme-color]').content = t[2];
}
function showThemes(box) {
  const now = theme()[0], first = box === $('themes');
  box.replaceChildren(...(first ? [el('b', '', 'Choose the colours that suit your screen'), el('p', '', 'To change this later, open Settings')] : []),
    ...THEMES.map(([id, name], i) => {
      const b = btn('', () => { put(THEME, id); applyTheme(); showThemes(box); if (first) setTimeout(() => { box.hidden = true; }, 700); });
      b.setAttribute('aria-pressed', id === now);
      b.append(el('i', '', id === now ? '>' : ''), el('span', '', `${i + 1}. ${name}`));
      return b;
    }));
  box.hidden = false;
}

/* ---------- settings ---------- */
let settingsOpen = false;
const action = (text, fn) => { const b = btn(text, fn); b.className = 'do'; return b; };
function showSettings() {
  const colours = el('div', 'themes'), look = el('div', 'part');
  showThemes(colours);
  look.append(el('h2', '', 'Theme'), colours);
  const kind = target?.kind;
  $('settings').replaceChildren(look, gistPart(kind === 'gist'), ...(kind === 'gist' ? [] : [filePart(kind === 'file')]));
}
function gistPart(on) {
  const box = el('div', 'part'), say = (t, c) => box.append(el('p', c, t));
  box.append(el('h2', '', 'GitHub sync'));
  if (on) {
    say('Connected. Your notes save and load by themselves.');
    say(link === 'ok' ? `Last synced ${time(linkedAt)}` : LINK[link], 'state');
    if (link === 'token' || link === 'scope') tokenForm(box);
    else box.append(action('Sync now', save));
    box.append(action('Disconnect', unlink));
  } else {
    say('Your notes save and load by themselves on every device you connect. They go in a secret gist on your GitHub account.');
    if (framed) say('This works in the installed app, not in this preview.', 'state'); else tokenForm(box);
  }
  return box;
}
function tokenForm(box) {
  const a = el('a', 'do', 'Make a token on GitHub'), form = el('form', 'token'), field = el('input'), send = el('button', '', 'Connect');
  a.href = 'https://github.com/settings/tokens/new?scopes=gist&description=Quiche';
  a.target = '_blank'; a.rel = 'noopener noreferrer';
  Object.assign(field, { id: 'token', type: 'password', autocomplete: 'off', placeholder: 'Paste the token', value: $('token')?.value || '' });
  field.setAttribute('aria-label', 'GitHub token');
  form.append(field, send);
  form.onsubmit = e => { e.preventDefault(); field.blur(); connectGist(field.value.trim()); };
  box.append(a, el('p', '', 'Leave only "gist" ticked, choose how long it lasts, generate it and paste it below.'), form);
}
function filePart(on) {
  const box = el('div', 'part'), say = (t, c) => box.append(el('p', c, t));
  box.append(el('h2', '', 'Sync file'));
  if (on) {
    say(`Linked to ${target.name}. Changes save to it by themselves.`);
    say(link === 'ok' ? `Last synced ${time(linkedAt)}` : LINK[link], 'state');
    if (link === 'paused') box.append(action('Reconnect', reconnect));
    else if (link === 'missing' || link === 'bad') box.append(action('Choose a file', () => linkFile(false)));
    else box.append(action('Sync now', save));
    box.append(action('Stop syncing', unlink));
  } else if (canLink) {
    say('Or keep your notes in one file. Put it in iCloud Drive to use the same notes on your other devices.');
    box.append(action('Create a sync file', () => linkFile(true)), action('Use an existing file', () => linkFile(false)));
  } else {
    say('Or keep your notes in one file in iCloud Drive. This browser can\'t save to it by itself, so load before you write and save when you\'re done.');
    const n = unsaved();
    if (get(INFILE)) say(n ? `${plural(n, 'change')} not in the file yet` : 'Everything here is in the file', 'state');
    box.append(action('Load from file', () => $('file').click()), action('Save to file', exportNotes));
    say('When saving, pick Save to Files, then Replace.');
  }
  return box;
}
function settings(on) {
  if (on && searching) { searching = false; setInput(''); }
  settingsOpen = on; openId = null;
  if (on) { showSettings(); input.blur(); }
  $('settings').hidden = !on;
  $('form').hidden = on;
  $('gear').textContent = on ? 'Done' : 'Settings';
  mode(); menu(); render(!on);
  if (on) log.scrollTop = 0;
}
$('save').onclick = save;
$('gear').onclick = () => settings(!settingsOpen);

/* ---------- commands ---------- */
const COMMANDS = [
  ['/search', 'Find a note', () => { searching = true; openId = null; setInput(''); mode(); render(); input.focus(); }],
  ['/export', 'Save a backup file', exportNotes],
  ['/import', 'Add notes from a file', () => $('file').click()],
  ['/settings', 'Theme and sync file', () => settings(true)],
];
function menu() {
  const v = input.value, box = $('menu');
  const hits = !searching && !editId && /^\/\w*$/.test(v) ? COMMANDS.filter(c => c[0].startsWith(v)) : [];
  box.replaceChildren(...hits.map(([name, about, run]) => {
    const b = btn('', () => { setInput(''); run(); });
    b.append(el('b', '', name), el('span', '', about));
    return b;
  }));
  box.hidden = !hits.length;
}
async function exportNotes() {
  if (!notes.length && !Object.keys(loadGone()).length) return notice('No notes to save yet.');
  const data = payload(), sent = contents();
  const saved = () => { if (!target) markInFile(sent); status(); if (settingsOpen) showSettings(); };
  if (framed) return notice(await copy(data) ? 'Copied as text. The installed app saves a file.' : 'Saving works in the installed app.');
  const file = new File([data], FILENAME, { type: 'application/json' });
  if (touch && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return saved(); }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = el('a');
  a.href = URL.createObjectURL(file); a.download = FILENAME;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1e4);
  saved();
  notice(`Saved ${plural(notes.length, 'note')} to ${FILENAME}`);
}
$('file').onchange = async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const file = parseFile(await f.text()), { added } = merge(file);
    if (!target) markInFile(file);
    syncSoon();
    render(true);
    if (settingsOpen) showSettings();
    notice(added ? `Added ${plural(added, 'note')}` : 'Up to date with the file');
  } catch (e) { notice(e.message === 'storage' ? 'Not saved. Browser storage is full or turned off.' : 'That file isn\'t a Quiche file.'); }
};
async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/* ---------- prompt ---------- */
let noticeTimer;
function notice(text, action) {
  const box = $('notice');
  clearTimeout(noticeTimer);
  box.replaceChildren(el('span', '', text), ...(action ? [btn(...action)] : []));
  box.hidden = false;
  if (!action) noticeTimer = setTimeout(mode, 3500);
}
function mode() { // the line above the prompt while searching or editing
  clearTimeout(noticeTimer);
  input.placeholder = searching ? 'Search notes' : editId ? 'Edit note' : 'Write a note';
  input.setAttribute('aria-label', input.placeholder);
  if (searching) notice('Searching', ['Close', stopSearch]);
  else if (editId) notice('Editing note', ['Cancel', stopEdit]);
  else if (link === 'paused' && !settingsOpen) notice('Sync paused', ['Reconnect', reconnect]);
  else if ((link === 'token' || link === 'scope') && !settingsOpen) notice('GitHub sync stopped', ['Fix', () => settings(true)]);
  else $('notice').hidden = true;
  button();
}
function button() {
  const empty = !input.value.trim(), slash = !editId && input.value === '/';
  go.hidden = searching;
  go.textContent = editId ? 'save' : empty ? '/' : slash ? 'close' : 'send';
  go.classList.toggle('send', !empty && !slash);
  go.setAttribute('aria-label', editId ? 'Save note' : empty ? 'Show commands' : slash ? 'Close commands' : 'Send note');
}
function live() { // the answer for the line being typed
  const lines = searching ? [] : input.value.slice(0, input.selectionEnd ?? undefined).split('\n');
  const a = lines.length ? answer(lines[lines.length - 1]) : '';
  $('calc').textContent = a && '= ' + a;
  $('calc').hidden = !a;
}
function setInput(v) {
  input.value = v;
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
  if (!searching && !editId) put(DRAFT, v || null);
  button(); menu(); live();
}
function stopSearch() { searching = false; setInput(''); mode(); render(true); }
function startEdit(n) {
  if (searching) searching = false; else if (!editId) stash = input.value;
  editId = n.id; openId = null;
  setInput(n.text); mode(); render();
  input.focus();
  input.setSelectionRange(n.text.length, n.text.length);
}
function stopEdit() { editId = null; setInput(stash); stash = ''; mode(); render(); }
function remove(n) {
  if (editId === n.id) stopEdit();
  if (!change(list => { const i = list.findIndex(x => x.id === n.id); if (i >= 0) list.splice(i, 1); })) return;
  put(GONE, JSON.stringify({ ...loadGone(), [n.id]: Date.now() }));
  ghosts.push(n);
  setTimeout(() => { if (ghosts.includes(n)) { ghosts = ghosts.filter(g => g !== n); render(); } }, 6000);
  close();
}
function flash(id) {
  addedId = id;
  setTimeout(() => {
    if (addedId !== id) return;
    addedId = null;
    const box = log.querySelector('.added');
    if (box) { box.classList.remove('added'); box.querySelector('.sign').textContent = '>'; }
  }, 900);
}
function submit() {
  if (searching) return input.blur();
  const text = input.value.replace(/^\s*\n|\s+$/g, '');
  if (!text) {
    if (!editId) { setInput(input.value ? '' : '/'); input.focus(); }
    return;
  }
  if (!editId && text === '/') return setInput('');
  const cmd = !editId && COMMANDS.find(c => c[0] === text.trim());
  if (cmd) { setInput(''); return cmd[2](); }
  if (editId) {
    const id = editId;
    let found = false;
    if (!edit(id, n => { found = true; n.text = text; n.edited = true; })) return;
    if (!found) { // it expired or was deleted in another window: keep the words in the prompt
      stash = text; stopEdit(); return notice('That note is gone. Send to save it as a new one.');
    }
    flash(id);
    return stopEdit();
  }
  const now = Date.now(), n = { id: uid(), text, created: now, updated: now, expires: now + LIFE, pinned: false };
  if (!change(list => { list.push(n); })) return;
  if (notes.length === 1) navigator.storage?.persist?.().catch(() => {});
  openId = null; $('themes').hidden = true;
  if (!get(THEME)) put(THEME, theme()[0]);
  flash(n.id);
  setInput(''); render(true); input.focus();
}
$('form').onsubmit = e => { e.preventDefault(); submit(); };
go.onpointerdown = e => e.preventDefault(); // keep the phone keyboard open
input.oninput = () => { setInput(input.value); if (searching) render(true); };
input.onkeydown = e => {
  if (e.key === 'Escape') { if (searching) stopSearch(); else if (editId) stopEdit(); }
  // Desktop: Enter sends, Shift+Enter adds a line. Phone: Enter adds a line, the button sends.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (!touch || searching || /^\/\w+$/.test(input.value))) { e.preventDefault(); submit(); }
};

/* ---------- start ---------- */
function refresh() { prune(); render(); sync(); }
const vv = window.visualViewport;
function fit() { // iOS doesn't shrink the page for its keyboard
  document.body.style.setProperty('--vh', vv.height + 'px');
  document.body.style.top = vv.offsetTop + 'px';
}
// Keep the newest note in view when the keyboard or the menu takes space.
let atEnd = true;
log.onscroll = () => { atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40; };
new ResizeObserver(() => { if (atEnd && notes.length && $('themes').hidden && !settingsOpen) log.scrollTop = log.scrollHeight; }).observe(log);
if (vv) { vv.onresize = fit; vv.onscroll = fit; }
addEventListener('storage', e => { if (e.key === KEY) refresh(); if (e.key === THEME) applyTheme(); if (e.key === TOKEN) location.reload(); });
document.addEventListener('visibilitychange', () => { document.hidden ? sync() : refresh(); });
addEventListener('focus', sync);
addEventListener('online', sync);
addEventListener('keydown', e => { if (e.key === 'Escape' && settingsOpen) settings(false); });
setInterval(() => { if (!openId && !String(getSelection())) refresh(); }, 6e4);

applyTheme();
prune();
if (!get(THEME)) showThemes($('themes'));
setInput(get(DRAFT) || '');
mode();
render(notes.length > 0);
document.fonts?.ready.then(() => { if (notes.length) log.scrollTop = log.scrollHeight; });
if (get(TOKEN) && !framed) { target = gistTarget(get(TOKEN)); sync(); }
else if (canLink) kv('readonly', s => s.get('file')).then(h => { if (h && !target) { target = fileTarget(h); sync(); } }).catch(() => {});
if ('serviceWorker' in navigator && !framed) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
    // A home screen app can stay open for days, so look for a new version whenever it comes back.
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !editId) reg.update().catch(() => {}); });
  }).catch(() => {});
}
