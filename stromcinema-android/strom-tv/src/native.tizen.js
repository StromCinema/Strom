// Samsung Tizen bridge for Strøm Cinema (replaces native.js in the Tizen build, see vite.tizen.config.js).
// Playback uses Samsung's AVPlay (webapis.avplay), the TV's own hardware player.

const SERVER_KEY = 'strom_server';

export const desktop = null;
export const isDesktop = false;
/** the Live TV tab is shown (channels are played by tizenLive.js) */
export const supportsLiveTv = true;

export async function getSavedServer() {
  try {
    return localStorage.getItem(SERVER_KEY) || '';
  } catch {
    return '';
  }
}

export async function saveServer(host) {
  try {
    localStorage.setItem(SERVER_KEY, host || '');
  } catch {
    // Ignore storage errors
  }
}

export async function forgetServer() {
  try {
    localStorage.removeItem(SERVER_KEY);
  } catch {
    // Ignore storage errors
  }
}

export async function discoverServer() {
  // mDNS is not available to a Tizen web app; the connection screen scans the local network instead (see getLocalIp).
  return null;
}

/**
 * The TV's own IPv4 address. The connection gate uses it to scan the local network
 * (x.x.x.1 - x.x.x.254, port 5000) because mDNS discovery is not available in a Tizen web app.
 * Needs the privilege http://developer.samsung.com/privilege/network.public in config.xml.
 */
const PRIVATE_IP = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;
const validIp = (ip) => typeof ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip !== '0.0.0.0' && !ip.startsWith('127.');

// Fallback when the Samsung API gives nothing: the browser's own WebRTC reports the TV's local address.
function rtcLocalIp() {
  return new Promise((resolve) => {
    let done = false, pc = null;
    const end = (ip) => { if (done) return; done = true; try { if (pc) pc.close(); } catch { /* ignore */ } resolve(ip || ''); };
    try {
      const RTC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
      if (!RTC) { end(''); return; }
      setTimeout(() => end(''), 2500);
      pc = new RTC({ iceServers: [] });
      pc.createDataChannel('x');
      pc.onicecandidate = (e) => {
        const m = e && e.candidate && /(\d{1,3}(?:\.\d{1,3}){3})/.exec(e.candidate.candidate || '');
        if (m && PRIVATE_IP.test(m[1])) end(m[1]);
      };
      pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => end(''));
    } catch { end(''); }
  });
}

export async function getLocalIp() {
  let ip = '';
  try { ip = window.webapis && window.webapis.network && window.webapis.network.getIp(); } catch (error) { console.error('Could not read the TV IP address:', error); }
  if (validIp(ip)) return ip;
  const viaRtc = await rtcLocalIp();
  return validIp(viaRtc) ? viaRtc : '';
}

// null = unknown: the app then asks the server for a Dolby Digital copy of TrueHD / DTS tracks (Samsung TVs from 2018 on
// generally cannot decode those).
// Samsung does not say what the TV can decode, so on this TV the app asks the viewer what to do about TrueHD / DTS tracks.
export const askAboutAudio = true;
/** tizenPlayer.js can play live HLS sessions (DTS / TrueHD -> Dolby Digital on the server, video copied) */
export const supportsLiveHls = true;

export async function getAudioSupport() {
  return null;
}

// Opens the trailer in the TV's own YouTube app. Resolves true when the app was started, false when that was not
// possible (no YouTube app, no permission ...). It NEVER opens the YouTube website inside this app: on a Samsung TV
// there is no way back from there (the TV has to be restarted).
const YOUTUBE_APP_ID = '111299001912';
export function openTrailerExternally(key) {
  return new Promise((resolve) => {
    let done = false;
    const end = (ok) => { if (!done) { done = true; resolve(ok); } };
    setTimeout(() => end(false), 6000);
    try {
      const tz = window.tizen;
      if (!tz || !tz.application) { end(false); return; }
      const plain = () => {
        try { tz.application.launch(YOUTUBE_APP_ID, () => end(true), () => end(false)); } catch (e) { end(false); }
      };
      try {
        const data = new tz.ApplicationControlData('PAYLOAD', ['{"values":"v=' + String(key).replace(/[^\w-]/g, '') + '"}']);
        const ctl = new tz.ApplicationControl('http://tizen.org/appcontrol/operation/view', null, null, null, [data]);
        tz.application.launchAppControl(ctl, YOUTUBE_APP_ID, () => end(true), plain);
      } catch (e) { plain(); }
    } catch (e) { end(false); }
  });
}

export function onBackButton(handler) {
  // Samsung TV remotes send the Back key as a normal keydown with keyCode 10009;
  // 'tizenhwkey' is kept for other Tizen devices. input.js ignores a second 'back' within 250 ms.
  const onHwKey = (event) => {
    if (event.keyName === 'back') {
      handler();
    }
  };
  const onKeyDown = (event) => {
    if (event.keyCode === 10009) {
      event.preventDefault();
      handler();
    }
  };

  document.addEventListener('tizenhwkey', onHwKey);
  document.addEventListener('keydown', onKeyDown, true);

  return () => {
    document.removeEventListener('tizenhwkey', onHwKey);
    document.removeEventListener('keydown', onKeyDown, true);
  };
}

export function openSettings() {
  // Settings integration will be added later.
}

export function exitApp() {
  try {
    window.tizen.application.getCurrentApplication().exit();
  } catch (error) {
    console.error('Could not exit Tizen application:', error);
  }
}

// Playback lives in tizenPlayer.js (Samsung AVPlay + the on-screen player UI).
export { playVideo } from './tizenPlayer.js';

/** Demo (demo.js): the address of a demo clip inside the widget (demo/ next to index.html), for AVPlay. */
export function demoVideoUrl(file) {
  return new URL(`demo/${file}`, window.location.href).href;
}
