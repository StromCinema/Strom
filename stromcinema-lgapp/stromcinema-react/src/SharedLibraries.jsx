// Settings → Shared libraries: add a friend's library with their Strøm ID (SC-…), see if it is approved, remove it.
// The friend approves on their own PC (Strøm settings → Sharing). An approved library shows up as a tab of its own.
import React, { useCallback, useEffect, useState } from 'react';
import { useInput } from './input.js';
import { listShares, addShare, removeShare } from './api.js';

const HEX = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'A', 'B', 'C', 'D', 'E', 'F'];
const KEYS = [...HEX, '⌫', 'ADD'];            // 4 per row; ADD is two keys wide
const COLS = 4;
const STATE_TEXT = { waiting: 'Waiting for approval', approved: 'Shared with you', denied: 'Declined', removed: 'No longer shared' };

export default function SharedLibraries({ host, onClose, onChanged }) {
  const [info, setInfo] = useState(null);          // { myId, libraries }
  const [row, setRow] = useState(0);
  const [mode, setMode] = useState('list');        // list | add | confirm
  const [code, setCode] = useState('');
  const [key, setKey] = useState(0);
  const [confirmAt, setConfirmAt] = useState(0);   // 0 = Remove, 1 = Cancel
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => { const r = await listShares(host); setInfo(r && !r.error ? r : { myId: '', libraries: [], error: r && r.error }); }, [host]);
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);

  const libs = (info && info.libraries) || [];
  const addRow = libs.length;                       // the "Add a library" row comes after the libraries

  const submit = async () => {
    if (code.length !== 8 || busy) { if (code.length !== 8) setMsg('A Strøm ID has 8 characters after SC-.'); return; }
    setBusy(true); setMsg('Asking…');
    const r = await addShare(host, `SC-${code}`);
    setBusy(false);
    if (r.error) { setMsg(r.error); return; }
    setMsg(''); setCode(''); setMode('list'); setRow(libs.length); load(); onChanged && onChanged();
  };
  const press = (k) => {
    if (k === '⌫') setCode((c) => c.slice(0, -1));
    else if (k === 'ADD') submit();
    else setCode((c) => (c.length < 8 ? c + k : c));
    setMsg('');
  };
  const remove = async () => {
    const lib = libs[row];
    if (!lib) return;
    setBusy(true);
    await removeShare(host, lib.id);
    setBusy(false); setMode('list'); setRow((r) => Math.max(0, r - 1)); load(); onChanged && onChanged();
  };

  useInput((name, e) => {
    if (mode === 'add') {
      const typed = e && e.key && e.key.length === 1 ? e.key.toUpperCase() : '';
      if (typed && HEX.includes(typed)) { press(typed); return true; }
      if (e && e.key === 'Backspace') { press('⌫'); return true; }
      const r = Math.floor(key / COLS), last = KEYS.length - 1;
      if (name === 'back') { setMode('list'); setMsg(''); }
      else if (name === 'left') setKey((k) => (k === last ? last - 1 : Math.max(r * COLS, k - 1)));
      else if (name === 'right') setKey((k) => Math.min(last, k + 1));
      else if (name === 'up') setKey((k) => (k === last ? 13 : Math.max(0, k - COLS)));   // from Add up to the key above it
      else if (name === 'down') setKey((k) => (k + COLS > last ? last : k + COLS));
      else if (name === 'enter') press(KEYS[key]);
      return true;
    }
    if (mode === 'confirm') {
      if (name === 'left' || name === 'right') setConfirmAt((x) => 1 - x);
      else if (name === 'enter') { if (confirmAt === 0) remove(); else setMode('list'); }
      else if (name === 'back') setMode('list');
      return true;
    }
    if (name === 'back') { onClose(); return true; }
    if (name === 'up') setRow((i) => Math.max(0, i - 1));
    else if (name === 'down') setRow((i) => Math.min(addRow, i + 1));
    else if (name === 'enter') {
      if (row === addRow) { setMode('add'); setKey(0); setMsg(''); }
      else { setMode('confirm'); setConfirmAt(1); }
    }
    return true;
  });

  return (
    <div className="ls-backdrop" role="dialog" aria-label="Shared libraries">
      <div className="ls-card sl-card">
        <h2>SHARED LIBRARIES</h2>
        {mode === 'add' ? (
          <>
            <p className="sl-note">Type your friend's Strøm ID. They find it in Strøm settings → Sharing on their PC.</p>
            <div className="sl-code"><span>SC-</span>{Array.from({ length: 8 }, (_, i) => <b key={i} className={i === code.length ? 'cur' : ''}>{code[i] || ''}</b>)}</div>
            <div className="keypad sl-keypad">
              {KEYS.map((k, i) => (
                <button key={k} type="button" tabIndex={-1} className={`key ${k === 'ADD' ? 'key-go' : ''} ${i === key ? 'is-focus' : ''}`} onClick={() => { setKey(i); press(k); }}>
                  {k === 'ADD' ? (busy ? 'Asking…' : 'Add library') : k}
                </button>
              ))}
            </div>
            {msg && <p className="sl-msg">{msg}</p>}
            <p className="ls-hint">Arrows + OK, or type on a keyboard · Back cancel</p>
          </>
        ) : (
          <>
            {libs.map((l, i) => (
              <div key={l.id} className={`ls-row ${row === i ? 'is-focus' : ''}`} onClick={() => { setRow(i); setMode('confirm'); setConfirmAt(1); }}>
                <span className="ls-label">{l.name}</span>
                <span className={`ls-value sl-state sl-${l.state}`}>{STATE_TEXT[l.state] || l.state}{l.note === 'offline' ? ' · their PC is off' : ''}</span>
              </div>
            ))}
            <div className={`ls-row ls-reset ${row === addRow ? 'is-focus' : ''}`} onClick={() => { setRow(addRow); setMode('add'); setKey(0); }}>
              <span className="ls-label">+ Add a library</span><span className="ls-value">›</span>
            </div>
            {info && info.error && <p className="sl-msg">{info.error}</p>}
            {info && info.myId && <p className="sl-note">This server's Strøm ID: <b>{info.myId}</b> – give it to friends who want to add your library.</p>}
            {mode === 'confirm' && libs[row] && (
              <div className="sl-confirm">
                <p>Remove <b>{libs[row].name}</b>?</p>
                <div className="gate-actions">
                  {['Remove', 'Cancel'].map((t, i) => <button key={t} type="button" tabIndex={-1} className={`btn ${confirmAt === i ? 'is-focus' : ''}`} onClick={() => (i === 0 ? remove() : setMode('list'))}>{t}</button>)}
                </div>
              </div>
            )}
            <p className="ls-hint">▲ ▼ choose · OK add or remove · Back close</p>
          </>
        )}
      </div>
    </div>
  );
}
