// Share Your Library, step 1: asking for and granting access between two Strøm servers.
//
//  Viewer (you): you type a friend's installation ID (SC-…) on a TV or on this PC. This server sends a share request
//    through Strøm cloud and keeps asking now and then until the friend answers (the friend's PC may be off).
//  Owner (the friend): the request appears in Settings → Sharing and as a Windows notification. The owner picks which
//    categories to share and approves, or denies. The owner can change the categories or remove the person at any time.
//
// Who sent a message is set by Strøm cloud from the logged-in installation, so it cannot be faked. Strøm cloud stores
// nothing about shares; both lists live in this server's config:
//   config.sharesOut: libraries this server has added   [{ id, name, label, state, addedAt, answeredAt }]
//   config.sharesIn:  installations that may see ours    [{ id, name, cats, addedAt }]
// Step 2 uses these lists for the actual library and playback over the direct connection.
'use strict';

const ID_RE = /^SC-[0-9A-F]{8}$/;
const MAX_PENDING = 20;
const PENDING_MS = 30 * 24 * 3600 * 1000;   // a request nobody answers is dropped after a month
const RESEND_MS = 10 * 60 * 1000;           // a waiting request is sent again this often (and when the cloud reconnects)
const DENY_QUIET_MS = 24 * 3600 * 1000;     // after a no, the same server cannot ask again for a day
const MAX_LIBRARIES = 20;
const STATES = new Set(['waiting', 'approved', 'denied', 'removed']);

const cleanText = (s, max) => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

/** 'sc-5041392a', '5041392A', 'SC 5041 392A' -> 'SC-5041392A'; '' when it is not an installation ID */
function cleanCode(code) {
  const hex = String(code || '').toUpperCase().replace(/^\s*SC/, '').replace(/[^0-9A-F]/g, '');
  return hex.length === 8 ? `SC-${hex}` : '';
}

function createShares({ getConfig, saveConfig, myId, myName, categories, send, notify = () => {}, log = console, now = () => Date.now(), timers = { setInterval, clearInterval } }) {
  const pending = new Map();   // id -> { id, name, at }  incoming requests (kept in memory; the asker repeats)
  const denied = new Map();    // id -> time of the no
  const lastNote = new Map();  // viewer: id -> 'offline' | 'sent' (what the cloud said about the last request)

  const cfg = () => getConfig();
  const outList = () => (Array.isArray(cfg().sharesOut) ? cfg().sharesOut : []);
  const inList = () => (Array.isArray(cfg().sharesIn) ? cfg().sharesIn : []);
  const catIds = () => new Set(categories().map((c) => c.id));
  const cleanCats = (cats) => [...new Set((Array.isArray(cats) ? cats : []).map(String))].filter((c) => catIds().has(c));
  const prune = () => {
    for (const [id, p] of pending) if (now() - p.at > PENDING_MS) pending.delete(id);
    for (const [id, t] of denied) if (now() - t > DENY_QUIET_MS) denied.delete(id);
  };

  function trySend(to, payload) {
    try { send(to, { ...payload, session: `share-${to}-${now()}` }); lastNote.set(to, 'sent'); return true; } catch { return false; }
  }

  // ─── viewer side ──────────────────────────────────────────────────────────
  function askAll() {
    for (const s of outList()) if (s.state === 'waiting') trySend(s.id, { kind: 'share-request', name: myName() });
  }

  /** add a friend's library by its code; returns { ok, error, library } */
  function add(code, label) {
    const id = cleanCode(code);
    if (!id) return { ok: false, error: 'That is not a Strøm ID. It looks like SC-5041392A.' };
    if (!myId()) return { ok: false, error: 'This server is not connected to Strøm Cloud yet. Check Settings → Strøm Cloud.' };
    if (id === myId()) return { ok: false, error: 'That is the ID of this server.' };
    const list = outList();
    let s = list.find((x) => x.id === id);
    if (!s && list.length >= MAX_LIBRARIES) return { ok: false, error: `You can add at most ${MAX_LIBRARIES} libraries.` };
    if (!s) { s = { id, name: '', label: '', state: 'waiting', addedAt: now(), answeredAt: 0 }; cfg().sharesOut = [...list, s]; }
    else if (s.state !== 'approved') s.state = 'waiting';
    if (label !== undefined) s.label = cleanText(label, 40);
    saveConfig();
    trySend(id, { kind: 'share-request', name: myName() });
    log.log(`[Strøm Share] asked ${id} for access`);
    return { ok: true, library: view(s) };
  }

  function rename(id, label) {
    const s = outList().find((x) => x.id === id);
    if (!s) return false;
    s.label = cleanText(label, 40);
    saveConfig();
    return true;
  }

  /** stop using a friend's library (and tell the friend, if their server is online) */
  function removeLibrary(id) {
    const before = outList().length;
    cfg().sharesOut = outList().filter((x) => x.id !== id);
    if (cfg().sharesOut.length === before) return false;
    saveConfig();
    trySend(id, { kind: 'share-leave' });
    return true;
  }

  function view(s) {
    const note = s.state === 'waiting' && lastNote.get(s.id) === 'offline' ? 'offline' : '';
    return { id: s.id, name: s.label || s.name || s.id, serverName: s.name, label: s.label, state: s.state, note, addedAt: s.addedAt };
  }

  /** the libraries this server has added, for the TV apps and the settings page */
  const libraries = () => outList().map(view);

  // ─── owner side ───────────────────────────────────────────────────────────
  function answer(to, status) {
    trySend(to, { kind: 'share-result', status, name: myName() });
  }

  function onRequest(from, payload) {
    prune();
    const name = cleanText(payload.name, 40) || 'Strøm-server';
    const person = inList().find((p) => p.id === from);
    if (person) {
      if (person.name !== name) { person.name = name; saveConfig(); }
      return answer(from, 'approved');
    }
    if (denied.has(from)) return answer(from, 'denied');
    if (!pending.has(from) && pending.size >= MAX_PENDING) { log.warn('[Strøm Share] too many waiting share requests; ignoring a new one'); return; }
    const isNew = !pending.has(from);
    pending.set(from, { id: from, name, at: isNew ? now() : pending.get(from).at });
    if (isNew) {
      log.log(`[Strøm Share] ${name} (${from}) asks to see your library`);
      try { notify('Someone wants to see your library', `${name} (${from}) asks to see your Strøm library. Open Strøm settings → Sharing to approve or deny.`); } catch { /* no notifications */ }
    }
    answer(from, 'waiting');
  }

  function approve(id, cats) {
    const p = pending.get(id);
    const chosen = cleanCats(cats);
    if (!p) return { ok: false, error: 'That request is gone. Ask your friend to add your ID again.' };
    if (!chosen.length) return { ok: false, error: 'Pick at least one category to share.' };
    pending.delete(id);
    cfg().sharesIn = [...inList().filter((x) => x.id !== id), { id, name: p.name, cats: chosen, addedAt: now() }];
    saveConfig();
    answer(id, 'approved');
    log.log(`[Strøm Share] ${p.name} (${id}) may now see: ${chosen.join(', ')}`);
    return { ok: true };
  }

  function deny(id) {
    if (!pending.delete(id)) return false;
    denied.set(id, now());
    answer(id, 'denied');
    return true;
  }

  function setCats(id, cats) {
    const p = inList().find((x) => x.id === id);
    const chosen = cleanCats(cats);
    if (!p) return { ok: false, error: 'Not found.' };
    if (!chosen.length) return { ok: false, error: 'Pick at least one category, or remove the person.' };
    p.cats = chosen;
    saveConfig();
    return { ok: true };
  }

  /** stop sharing with someone */
  function removePerson(id) {
    const before = inList().length;
    cfg().sharesIn = inList().filter((x) => x.id !== id);
    if (cfg().sharesIn.length === before) return false;
    saveConfig();
    answer(id, 'removed');
    return true;
  }

  /** step 2: may this installation see this category? */
  const allowedCats = (id) => { const p = inList().find((x) => x.id === id); return p ? p.cats.filter((c) => catIds().has(c)) : []; };

  // ─── messages from other servers (from = checked by Strøm cloud) ──────────
  function onMessage(from, payload) {
    if (!ID_RE.test(String(from)) || from === myId() || !payload) return;
    if (payload.kind === 'share-request') return onRequest(from, payload);
    if (payload.kind === 'share-leave') {
      pending.delete(from);
      if (inList().some((x) => x.id === from)) { cfg().sharesIn = inList().filter((x) => x.id !== from); saveConfig(); log.log(`[Strøm Share] ${from} removed your library`); }
      return;
    }
    if (payload.kind === 'share-result') {
      const s = outList().find((x) => x.id === from);
      if (!s || !STATES.has(payload.status)) return;   // only answers to our own requests; the owner's answer is what counts
      const was = s.state;
      s.state = payload.status;
      s.name = cleanText(payload.name, 40) || s.name;
      if (payload.status !== 'waiting') s.answeredAt = now();
      lastNote.delete(from);
      saveConfig();
      if (was !== s.state && s.state === 'approved') try { notify('Library shared with you', `${s.label || s.name || from} shared their Strøm library with you.`); } catch { /* fine */ }
    }
  }

  /** the cloud could not deliver a message (the other server is off) */
  function onUndelivered(ref) {
    const m = /^share-(SC-[0-9A-F]{8})-/.exec(String(ref || ''));
    if (m) lastNote.set(m[1], 'offline');
  }

  const resend = timers.setInterval(askAll, RESEND_MS);
  if (resend && resend.unref) resend.unref();

  return {
    add, rename, removeLibrary, libraries,
    approve, deny, setCats, removePerson, allowedCats,
    requests: () => { prune(); return [...pending.values()].map((p) => ({ id: p.id, name: p.name, at: p.at })); },
    people: () => inList().map((p) => ({ id: p.id, name: p.name, cats: p.cats, addedAt: p.addedAt })),
    onMessage, onUndelivered, onReady: askAll,
    stop: () => timers.clearInterval(resend),
  };
}

module.exports = { createShares, cleanCode };
