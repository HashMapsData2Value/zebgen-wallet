import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { defineConfig } from 'vitest/config';

// Unit tests run Zebgen's real modules in headless Chromium: IndexedDB, WebCrypto, Web Locks
// and WebAssembly are the browser's own. Only the extension API and chain nodes are faked.
export default defineConfig({
  // The same polyfills and pre-bundling as the extension build (wxt.config.ts).
  plugins: [nodePolyfills()],
  optimizeDeps: {
    include: [
      '@algorandfoundation/xhd-wallet-api',
      'algorand-msgpack',
      'react',
      'react-dom',
      'react-dom/client',
      'lucide-react',
    ],
    // Served unbundled so the partial mock in tests/browser/support can reach its real exports.
    exclude: ['zebgen-monero-wasm'],
  },
  resolve: {
    dedupe: ['vite-plugin-node-polyfills'],
    alias: {
      'wxt/browser': fileURLToPath(
        new URL('./tests/browser/support/extension.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['tests/browser/**/*.test.ts'],
    setupFiles: ['tests/browser/support/setup.ts'],
    testTimeout: 30_000,
    // Every test file shares the page origin and so its IndexedDB; run files one at a time.
    fileParallelism: false,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
    },
  },
});
