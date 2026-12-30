// LG webOS native bridge

const SERVER_KEY = 'strom_server';

import { playLGVideo } from './lgPlayer.js';
import { playLiveLG } from './lgLive.js';
export const desktop = false;
export const isDesktop = false;
export const isLG = true;
/** the Live TV tab is shown (channels are played by lgLive.js) */
export const supportsLiveTv = true;

export function getSavedServer() {
  try {
    return Promise.resolve(localStorage.getItem(SERVER_KEY) || '');
  } catch {
    return Promise.resolve('');
  }
}

export function saveServer(host) {
  try {
    localStorage.setItem(SERVER_KEY, host);
  } catch {}
  return Promise.resolve();
}

export function forgetServer() {
  try {
    localStorage.removeItem(SERVER_KEY);
  } catch {}
  return Promise.resolve();
}

export async function discoverServer() {
  return null;
}

export async function getLocalIp() {
  return null;
}

export async function getAudioSupport() {
  return null;
}

export async function askAboutAudio() {
  return null;
}

export function openTrailerExternally() {
  return false;
}

export function openSettings() {
  return false;
}

// appinfo.json has "disableBackHistoryAPI": true, so webOS hands the Back key to the app (no "exit the app?" popup);
// leaving the app is then the app's own choice, made here.
export function exitApp() {
  // platformBack() = what LG's webOSTV.js does: leave to the TV's Home screen (PalmSystem is built into webOS)
  try { if (window.webOS && typeof window.webOS.platformBack === 'function') { window.webOS.platformBack(); return; } } catch (e) { /* fall through */ }
  try { if (window.PalmSystem && typeof window.PalmSystem.platformBack === 'function') { window.PalmSystem.platformBack(); return; } } catch (e) { /* fall through */ }
  window.close();
}

export function onBackButton(callback) {
  const handler = (event) => {
    if (event.key === 'Escape' || event.keyCode === 461) {
      event.preventDefault();
      callback();
    }
  };

  document.addEventListener('keydown', handler);
  return () => document.removeEventListener('keydown', handler);
}

export async function playVideo(options) {
  console.log('NATIVE LG playVideo called', options);
  if (options && options.live) return playLiveLG(options.live);   // Live TV: lgLive.js
  return playLGVideo(options);
}

/** Demo (demo.js): the address of a demo clip inside the app (demo/ next to index.html), for the <video> player. */
export function demoVideoUrl(file) {
  return new URL(`demo/${file}`, window.location.href).href;
}
