// Unit tests for the web app's plain-TypeScript logic (no DOM, no React). Kept apart from vite.config.ts so the
// React plugin and dev server are not involved.
import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  resolve: { alias: { '@platform/types': path.resolve(__dirname, '../../packages/types/src/index.ts') } },
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
})
