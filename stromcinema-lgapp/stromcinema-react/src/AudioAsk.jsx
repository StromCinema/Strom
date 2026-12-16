import React, { useState } from 'react';
import { useInput } from './input.js';

/**
 * A small question box for the remote: a message and a few choices (up / down / OK, Back = the last choice, which is always "cancel").
 * ask: { title, message, options: [{ key, label, note }] }   onChoose(key)
 */
export default function AudioAsk({ ask, onChoose }) {
  const [i, setI] = useState(0);
  const options = ask.options;
  useInput((name) => {
    if (name === 'back') { onChoose('cancel'); return true; }
    if (name === 'up' || name === 'left') setI((x) => Math.max(0, x - 1));
    else if (name === 'down' || name === 'right') setI((x) => Math.min(options.length - 1, x + 1));
    else if (name === 'enter') onChoose(options[i].key);
    return true;
  });
  return (
    <div className="picker">
      <div className="picker-card ask-card">
        <h2>{ask.title || 'Audio'}</h2>
        <p className="ask-msg">{ask.message}</p>
        <div className="picker-list">
          {options.map((o, n) => (
            <button key={o.key} tabIndex={-1} className={`prow ${n === i ? 'is-focus' : ''}`} onClick={() => onChoose(o.key)}>
              <span className="plabel">{o.label}</span>
              {o.note && <span className="pnote">{o.note}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
