import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Vitest covers the voice-logging modules. The older suites (tests/lib.test.ts,
// tests/status.test.ts) are plain tsx scripts and keep running that way.
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    include: ['tests/voice/**/*.test.ts'],
    environment: 'node',
  },
});
