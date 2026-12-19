import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Vitest covers the voice-logging modules and tests/unit. The older suites (tests/lib.test.ts,
// tests/status.test.ts) are plain tsx scripts and keep running that way.
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    include: ['tests/voice/**/*.test.ts', 'tests/unit/**/*.test.ts'],
    environment: 'node',
  },
});
