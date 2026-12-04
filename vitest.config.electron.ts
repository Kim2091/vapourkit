import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['electron/**/*.test.ts'],
    // Many of these tests do real file, stream and child-process work. On a
    // loaded machine or a small CI runner the 5 s default fails them for being
    // slow, not wrong, and a timed-out test still running then trips the next
    // one's cleanup (ENOTEMPTY on its temp folder).
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
