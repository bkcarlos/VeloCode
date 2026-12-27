import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/test/**/*.test.ts', 'webview/test/**/*.test.ts'],
    environment: 'node',
  },
});
