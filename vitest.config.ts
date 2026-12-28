import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Headless physics tests simulate several seconds at 120 Hz.
    testTimeout: 60000,
  },
});
