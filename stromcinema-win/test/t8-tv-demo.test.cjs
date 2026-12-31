// The TV apps' demo (demo.js): "Try the demo" on the first screen opens a shelf of six Blender open movies (CC BY) and plays
// a 15-second clip of each from inside the app – for people without a server yet and for the TV stores' testers.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APPS = [path.join(ROOT, '..', 'android', 'strom-tv'), path.join(ROOT, '..', 'stromcinema-android', 'strom-tv'),
  path.join(ROOT, '..', 'lg', 'stromcinema-react'), path.join(ROOT, '..', 'stromcinema-lgapp', 'stromcinema-react')]
  .filter((d) => fs.existsSync(path.join(d, 'src', 'demo.js')));
const CLIPS = ['bunny', 'sintel', 'tears', 'cosmos', 'caminandes', 'charge'];

test('the demo is in the TV apps', { skip: !APPS.length && 'the app sources are not next to the server here' }, () => {
  for (const d of APPS) {
    const src = (f) => fs.readFileSync(path.join(d, 'src', f), 'utf8');
    const demo = src('demo.js');
    // answers the same calls as a real server, so the shelf works unchanged
    for (const p of ["'/api/ping'", "'/api/tv/categories'", "'/api/tv/library'", "'/api/tv/shows'", "'/api/tv/settings'"]) assert.ok(demo.includes(p), `${d}: ${p}`);
    assert.match(demo, /trailers: 'off'/, d + ': no YouTube trailers in the demo');
    assert.match(demo, /DEMO_CREDIT = 'Demo films © Blender Foundation · blender\.org · CC BY'/, d + ': CC BY needs the credit');
    const posters = src('demoPosters.js');
    for (const k of CLIPS) {
      assert.match(demo, new RegExp(`k: '${k}'`), `${d}: ${k}`);
      assert.match(posters, new RegExp(`\\n  ${k}: '/9j/`), `${d}: poster ${k} (JPEG)`);
      const clip = path.join(d, 'public', 'demo', `${k}.mp4`);
      assert.ok(fs.existsSync(clip), clip);
      assert.ok(fs.statSync(clip).size < 6 * 1024 * 1024, `${clip}: small enough for a TV app`);
    }
    const gate = src('Gate.jsx');
    assert.match(gate, /text: 'Try the demo', run: \(\) => \{ cancel\(\); onConnected\(DEMO_HOST\); \}/, d + ': never saved as the server');
    assert.equal((gate.match(/\.\.\.\(isDesktop \? \[\] : \[demo\]\)/g) || []).length, 2, d + ': while searching and when nothing was found, not in the Windows app');
    const lib = src('Library.jsx');
    assert.match(lib, /if \(target\.demoClip\) \{[\s\S]{0,300}await playVideo\(\{ url: demoClipUrl\(target\), title, startTimeMs: 0, movieId: '' \}\);/, d + ': the clip from the app, no progress saved');
    assert.match(lib, /demo \? 'Connect to my server' : 'Change server'/, d);
    assert.match(lib, /\{isDemo\(host\) && <p className="demo-credit">\{DEMO_CREDIT\}/, d);
    // the Windows app: Back → Try the demo / Back to my library (its server is built in, so there is no first screen)
    assert.match(lib, /isDesktop && \(demo \? onLeaveDemo : onDemo\) \? \[demo \? \{ t: 'Back to my library', run: onLeaveDemo \} : \{ t: 'Try the demo', run: onDemo \}\]/, d);
    const app = src('App.jsx');
    assert.match(app, /key=\{host\}/, d + ': a fresh shelf when switching to and from the demo');
    assert.match(app, /onDemo=\{\(\) => setHost\(DEMO_HOST\)\}/, d);
    assert.match(app, /onLeaveDemo=\{async \(\) => (?:\{[^\n]*? )?setHost\(await getSavedServer\(\)\)(?:; \})?\}/, d);
    const natives = fs.readdirSync(path.join(d, 'src')).filter((f) => /^native(\.[a-z]+)?\.js$/.test(f));
    for (const f of natives) assert.match(src(f), /export function demoVideoUrl\(file\)/, `${d}: ${f}`);
  }
});
