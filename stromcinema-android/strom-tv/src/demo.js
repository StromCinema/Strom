// The demo: a shelf of six Blender open movies (CC BY) that plays a 15-second clip of each, with no Strøm server.
// For people who have not installed the server yet, and for the TV stores' testers (LG, Samsung, Google Play), who
// cannot reach anyone's home PC. "Try the demo" on the first screen opens it.
//
// The app talks to the demo exactly like to a real server: every fetch() to http://DEMO_HOST/... is answered here
// (library, categories, posters, settings), so the shelf, the layouts and View settings work unchanged. Only playing is
// different (Library.jsx): the clip comes from the app itself (public/demo/*.mp4, demoVideoUrl in native*.js).
import { demoVideoUrl } from './native.js';
import posters from './demoPosters.js';

export const DEMO_HOST = 'demo.strom-cinema';
export const isDemo = (host) => host === DEMO_HOST;
export const DEMO_CREDIT = 'Demo films © Blender Foundation · blender.org · CC BY';

// (the descriptions are our own short summaries)
const FILMS = [
  { k: 'bunny', title: 'Big Buck Bunny', year: '2008', runtime: 10, genres: ['Animation', 'Comedy'],
    overview: 'A big, gentle rabbit has had enough of three small bullies in his forest, and plans a very fluffy revenge.' },
  { k: 'sintel', title: 'Sintel', year: '2010', runtime: 15, genres: ['Animation', 'Fantasy'],
    overview: 'A young woman crosses a harsh world in search of the baby dragon she once rescued and lost.' },
  { k: 'tears', title: 'Tears of Steel', year: '2012', runtime: 12, genres: ['Science Fiction', 'Action'],
    overview: 'In a future Amsterdam, a group of scientists try to save the world from robots by revisiting a broken-up love story.' },
  { k: 'cosmos', title: 'Cosmos Laundromat', year: '2015', runtime: 12, genres: ['Animation', 'Drama'],
    overview: 'A sheep who has given up on life meets a strange salesman who offers him one more chance – in another life.' },
  { k: 'caminandes', title: 'Caminandes 3: Llamigos', year: '2016', runtime: 3, genres: ['Animation', 'Comedy', 'Family'],
    overview: 'Koro the llama wants a red berry, and a playful penguin makes sure he does not get it easily.' },
  { k: 'charge', title: 'Charge', year: '2022', runtime: 4, genres: ['Animation', 'Science Fiction'],
    overview: 'An old man in a frozen wasteland needs power to survive, and the only source is guarded by a robot.' },
];

const SETTINGS = {
  pose: 'fan', fit: 'fill', round: 1.5, speed: 0.65, sort: 'title', language: 'en-US', background: 'purple', intro: 'on',
  preferredAudio: 'any', preferredSubtitle: 'off', quality: 'smooth', audioConvert: 'off', refreshRate: 'off',
  dolbyVision: 'off', gridColumns: 'auto', trickplay: 'off', trailers: 'off',
};

export function demoMovies() {
  return FILMS.map((f, i) => ({
    id: `demo-${f.k}`, title: f.title, year: f.year, tag: '', runtime: f.runtime, genres: f.genres, overview: f.overview,
    tagline: '', director: [], cast: [], rating: 0, trailer: '', type: 'hd', badge: '720p',
    poster: `/demo/poster/${f.k}`, stream: `/demo/clip/${f.k}`, fileName: `${f.title}.mp4`, audioCodec: 'AAC',
    addedAt: 1700000000000 - i, resumeMs: 0, durationMs: 15000, watched: false, demoClip: `${f.k}.mp4`,
  }));
}

/** the address the TV's player opens for a demo film (a file inside the app) */
export const demoClipUrl = (item) => demoVideoUrl(item.demoClip);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
function jpeg(b64) {
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(new Blob([bytes], { type: 'image/jpeg' }), { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
}

/** what the demo "server" answers; null = not a demo address */
export function demoAnswer(url, method = 'GET') {
  const prefix = `http://${DEMO_HOST}`;
  if (typeof url !== 'string' || !url.startsWith(prefix)) return null;
  const u = new URL(url);
  const p = u.pathname;
  if (p === '/api/ping') return json({ service: 'strom', version: 'demo', demo: true });
  if (p === '/api/tv/categories') return json({ categories: [{ id: 'movies', name: 'Movies', type: 'movie', folders: 1 }] });
  if (p === '/api/tv/library') return json({ movies: demoMovies(), settings: SETTINGS, pending: 0, tmdb: true, folders: 1, tvFolders: 0, category: 'movies' });
  if (p === '/api/tv/shows') return json({ shows: [], settings: SETTINGS, pending: 0, tmdb: true, folders: 0, category: 'tv' });
  if (p === '/api/tv/settings') return json(SETTINGS);
  const m = /^\/demo\/poster\/([a-z]+)$/.exec(p);
  if (m && posters[m[1]]) return jpeg(posters[m[1]]);
  if (/^\/api\/tv\/tracks\//.test(p)) return json({ audio: [{ index: 0, codec: 'aac', lang: 'eng', channels: 2, title: 'Stereo' }], subs: [], external: [] });
  if (method !== 'GET') return json({ ok: true });       // progress and the like: nothing is kept in the demo
  return json({ error: 'Not available in the demo' }, 404);
}

// answer fetch() for the demo address (installed once, when the app starts)
if (typeof window !== 'undefined' && window.fetch && !window.fetch.stromDemo) {
  const real = window.fetch;
  const wrapped = function (input, opts) {
    const url = typeof input === 'string' ? input : input && input.url;
    const a = demoAnswer(url, (opts && opts.method) || (input && input.method) || 'GET');
    return a ? Promise.resolve(a) : real.call(window, input, opts);
  };
  wrapped.stromDemo = true;
  window.fetch = wrapped;
}
