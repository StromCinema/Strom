import React, { useEffect, useRef, useState } from 'react';
import { playIntroSound } from './introSound.js';
import { setInputBlock } from './input.js';

const TOTAL = 3300;   // ms until the intro is gone (counted from the moment it starts moving)
const FADE = 500;     // last part is a fade-out
const FONT_WAIT = 400; // longest wait for the web fonts before the intro starts anyway

// On the TV the first frames were dropped because the sound, the web fonts and the animation all started at once.
// Now the intro waits (at most FONT_WAIT ms) for the fonts and for one painted frame, and then starts sound and
// animation together (.go in tv.css un-pauses the animations).
export default function Intro({ silent, onDone, onLeave }) {
  const [leaving, setLeaving] = useState(false);
  const [go, setGo] = useState(false);
  const stopRef = useRef(null);
  const doneRef = useRef(false);

  const finish = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    if (stopRef.current) stopRef.current();
    setLeaving(true);
    if (onLeave) onLeave();
    setTimeout(onDone, 250);
  };

  useEffect(() => {
    setInputBlock(() => finish());                       // any remote / keyboard key skips the intro
    let t1 = null, t2 = null, cancelled = false;
    const fonts = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
    const wait = new Promise((r) => setTimeout(r, FONT_WAIT));
    Promise.race([fonts, wait]).then(() => {
      // two animation frames: the intro (still paused) is painted and its layers exist before anything moves
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (cancelled || doneRef.current) return;
        setGo(true);
        if (!silent) stopRef.current = playIntroSound();
        t1 = setTimeout(() => { setLeaving(true); if (onLeave) onLeave(); }, TOTAL - FADE);
        t2 = setTimeout(() => { if (!doneRef.current) { doneRef.current = true; onDone(); } }, TOTAL);
      }));
    });
    return () => { cancelled = true; clearTimeout(t1); clearTimeout(t2); setInputBlock(null); };
  }, []);

  return (
    <div className={`intro ${go ? 'go' : ''} ${leaving ? 'leaving' : ''}`} onClick={finish} aria-hidden="true">
      <div className="intro-glow" />
      <div className="intro-ring" /><div className="intro-ring r2" />
      <div className="intro-stage">
        <div className="intro-mark">S</div>
        <div className="intro-word">{'STRØM'.split('').map((c, i) => <span key={i} style={{ '--i': i }}>{c}</span>)}<i className="intro-shine" /></div>
        <div className="intro-sub">YOUR MOVIES · YOUR SHELF</div>
      </div>
    </div>
  );
}
