import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const tizenNative = fileURLToPath(
  new URL('../src/native.tizen.js', import.meta.url)
);

// Chromium 63 (Tizen 5.0) lacks Array.flat/flatMap and AbortController; the app uses both.
const POLYFILLS = `<script>
    (function () {
      function def(o, n, f) { if (!o[n]) Object.defineProperty(o, n, { value: f, configurable: true, writable: true }); }
      def(Array.prototype, 'flatMap', function (f, t) { return Array.prototype.concat.apply([], this.map(f, t)); });
      def(Array.prototype, 'flat', function (d) {
        d = d === undefined ? 1 : d;
        return d < 1 ? this.slice() : this.reduce(function (a, v) { return a.concat(Array.isArray(v) ? v.flat(d - 1) : v); }, []);
      });
      if (typeof window.AbortController === 'undefined') {
        var Signal = function () { this.aborted = false; this._l = []; };
        Signal.prototype.addEventListener = function (t, f) { if (t === 'abort') this._l.push(f); };
        Signal.prototype.removeEventListener = function (t, f) { var i = this._l.indexOf(f); if (i >= 0) this._l.splice(i, 1); };
        var AC = function () { this.signal = new Signal(); };
        AC.prototype.abort = function () {
          var s = this.signal; if (s.aborted) return; s.aborted = true;
          s._l.slice().forEach(function (f) { try { f({ type: 'abort' }); } catch (e) {} });
        };
        window.AbortController = AC; window.AbortSignal = Signal;
        // old fetch ignores the signal option, so make the returned promise reject when it is aborted
        var nativeFetch = window.fetch;
        window.fetch = function (url, opts) {
          var s = opts && opts.signal;
          if (!s || !s.addEventListener) return nativeFetch.call(window, url, opts);
          return new Promise(function (resolve, reject) {
            var fail = function () { var e = new Error('Aborted'); e.name = 'AbortError'; reject(e); };
            if (s.aborted) return fail();
            s.addEventListener('abort', fail);
            nativeFetch.call(window, url, opts).then(resolve, reject);
          });
        };
      }
    })();
    </script>`;

const tizenBridge = {
  name: 'tizen-native-bridge',
  enforce: 'pre',

  resolveId(source, importer) {
    if (
      source === './native.js' &&
      importer &&
      importer.replace(/\\/g, '/').includes('/src/')
    ) {
      return tizenNative;
    }
  },

  transformIndexHtml: {
    order: 'post',
    handler(html) {
      // 1. webapis script
      if (!html.includes('$WEBAPIS/webapis/webapis.js')) {
        html = html.replace(
          '</head>',
          '  <script src="$WEBAPIS/webapis/webapis.js"></script>\n</head>'
        );
      }
      // 2. A packaged Tizen app runs from file://. Chromium blocks <script type="module"> and any
      //    "crossorigin" resource there (CORS, origin "null"), so the app never started.
      //    Use a plain deferred classic script (the bundle is a single chunk with no import/export).
      html = html
        .replace(/<script type="module" crossorigin src=/g, '<script defer src=')
        .replace(/<link rel="stylesheet" crossorigin href=/g, '<link rel="stylesheet" href=');
      // 3. polyfills first in <head>
      return html.replace('<head>', '<head>\n' + POLYFILLS);
    },
  },
};

export default defineConfig({
  plugins: [react(), tizenBridge],
  base: './',
  build: {
    target: 'chrome63',
    cssTarget: 'chrome63',
    modulePreload: false,
    outDir: 'samsung-tizen/dist',
    emptyOutDir: true,
  },
});
