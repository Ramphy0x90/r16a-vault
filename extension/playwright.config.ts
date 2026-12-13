import { defineConfig } from '@playwright/test';

// Extension tests drive the unpacked Chromium build. Firefox is tested by hand, see README.md.
export default defineConfig({
  testDir: 'test/e2e',
  globalSetup: './test/e2e/global-setup.ts',
  timeout: 30_000,
  workers: 1,
  reporter: 'list',
});
