// Magic Remote pointer (LG webOS) and mouse.
//
// LG's remote has two ways to steer: a pointer you move by moving the remote (like a mouse), and the arrow keys.
// webOS shows the pointer as soon as the remote moves and hides it when an arrow key is pressed (it then sends the
// `cursorStateChange` event). The app follows that:
//   - pointer visible  -> <body class="pointer">: the item UNDER the pointer is highlighted (CSS :hover rules in
//                         tv.css) and the arrow-key highlight is hidden, so there is never two highlights;
//   - an arrow key     -> pointer mode off, the arrow-key highlight is back where it was.
// Clicking is handled by each element's own onClick. Without webOS (simulator, PC) a real mouse move counts as
// "pointer visible".

let on = false;
let fromWebos = false;          // the pointer state came from webOS itself (a real Magic Remote), not from a PC mouse
const listeners = new Set();

function set(v) {
  if (v === on) return;
  on = v;
  if (document.body) document.body.classList.toggle('pointer', v);
  listeners.forEach((f) => { try { f(v); } catch (e) { /* ignore */ } });
}

export const pointerActive = () => on;
/** A Magic Remote pointer is on screen (webOS said so). Then OK is a click on the pointer's item, not an Enter. */
export const remotePointerActive = () => on && fromWebos;
export function onPointerChange(f) { listeners.add(f); return () => listeners.delete(f); }

if (typeof window !== 'undefined') {
  // webOS: the system tells when the pointer appears / disappears
  document.addEventListener('cursorStateChange', (e) => { fromWebos = true; set(!!(e && e.detail && e.detail.visibility)); }, false);
  // a real move (not the synthetic mousemove Chromium sends when the page moves under a resting pointer)
  window.addEventListener('mousemove', (e) => {
    if ((e.movementX || 0) !== 0 || (e.movementY || 0) !== 0) set(true);
  }, true);
  // arrow keys / OK on the remote: back to the arrow-key highlight
  window.addEventListener('keydown', (e) => {
    const k = e.keyCode;
    if (k >= 37 && k <= 40) set(false);
  }, true);
}
