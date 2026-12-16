// One place for remote-control / keyboard input. Screens register a handler with useInput();
// only the top-most screen receives keys. Names: left right up down enter playpause back backspace char.
import { useEffect, useRef } from 'react';
import { remotePointerActive } from './pointer.js';

const stack = [];
let lastBack = 0;
let lastKeyAt = 0;                // performance.now() of the last key handled (for the "nav" timing in the debug log)
export const keyTime = () => lastKeyAt;
const REPEAT_MS = 120;            // a HELD arrow key moves at most ~8 steps per second (single presses are never held back)
let lastRepeat = 0;

const NAMES = {
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',
  Enter: 'enter', MediaPlayPause: 'playpause', MediaPlay: 'playpause',
  Escape: 'back', GoBack: 'back', BrowserBack: 'back', Backspace: 'backspace',
};

function nameOf(e) {
  if (NAMES[e.key]) return NAMES[e.key];
  switch (e.keyCode) {
    case 13: case 23: case 66: return 'enter';       // Enter / DPAD_CENTER
    case 85: case 126: case 127: return 'playpause';  // media keys
    case 405: case 184: return 'yellow';              // yellow colour key (Samsung / LG / Android TV): favourite
    case 4: case 461: return 'back';                 // Android BACK / LG webOS Back
    default: break;
  }
  if (e.key === ' ') return 'enter';
  if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return 'char';
  return null;
}

let block = null;
export function setInputBlock(fn) { block = fn; } // while set, every key goes only to fn (used by the start-up intro)

export function dispatchInput(name, e) {
  if (block) { block(name); return true; }
  const top = stack[stack.length - 1];
  if (!top) return false;
  if (name === 'back') {
    const t = Date.now();
    if (t - lastBack < 250) return true; // Capacitor's backButton and a key event can both fire
    lastBack = t;
  }
  return !!top.current(name, e || {});
}

if (typeof window !== 'undefined') {
  // Magic Remote wheel / mouse wheel: one step per notch (a PC touchpad sends many small events: at most ~7 / s)
  let lastWheel = 0;
  window.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) < 1) return;
    e.preventDefault();
    const now = performance.now();
    if (now - lastWheel < 140) return;
    lastWheel = now;
    const dir = e.deltaY > 0 ? 1 : -1;
    const top = stack[stack.length - 1];
    lastKeyAt = now;
    if (top && top.wheel && dispatchInput('wheel', { wheel: dir })) return;
    dispatchInput(dir > 0 ? 'down' : 'up', { wheel: dir });
  }, { passive: false, capture: true });
  window.addEventListener('keydown', (e) => {
    const name = nameOf(e);
    if (!name) return;
    if (e.repeat && (name === 'enter' || name === 'playpause' || name === 'back')) { e.preventDefault(); return; }
    if (e.repeat && (name === 'left' || name === 'right' || name === 'up' || name === 'down')) {
      const now = performance.now();
      if (now - lastRepeat < REPEAT_MS) { e.preventDefault(); return; }   // the TV can not keep up: skip, do not queue
      lastRepeat = now;
    }
    // pointer on screen: OK on the Magic Remote is a click on what the pointer is on (that element's onClick);
    // the Enter it may also send must not run the item the arrow keys had picked as well
    if (name === 'enter' && remotePointerActive()) return;
    lastKeyAt = performance.now();
    if (dispatchInput(name, e)) e.preventDefault();
  }, true);
}

// options.wheel: the screen handles the Magic Remote / mouse wheel itself (name 'wheel', e.wheel = +1 / -1).
// Other screens get the wheel as Down / Up, so lists scroll.
export function useInput(handler, options) {
  const ref = useRef(handler);
  ref.current = handler;
  ref.wheel = !!(options && options.wheel);
  useEffect(() => {
    stack.push(ref);
    return () => { const i = stack.lastIndexOf(ref); if (i >= 0) stack.splice(i, 1); };
  }, []);
}
