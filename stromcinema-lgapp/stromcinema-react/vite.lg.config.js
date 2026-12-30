import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const lgNative = fileURLToPath(
  new URL('./src/native.lg.js', import.meta.url)
);

const lgBridge = {
  name: 'lg-native-bridge',
  enforce: 'pre',

  resolveId(source, importer) {
    if (
      source === './native.js' &&
      importer &&
      importer.replace(/\\/g, '/').includes('/src/')
    ) {
      return lgNative;
    }
  },
};

export default defineConfig({
  plugins: [react(), lgBridge],
  base: './',
  build: {
    target: 'chrome79',
    cssTarget: 'chrome79',
    outDir: 'dist-lg',
    emptyOutDir: true,
  },
});