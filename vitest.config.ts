import { defineConfig } from 'vitest/config';

// CI checks Lurker out into ./lurker, which has a suite of its own.
export default defineConfig({ test: { include: ['test/**/*.test.ts'] } });
