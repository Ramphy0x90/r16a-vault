import { resolve } from 'node:path';

import { chromium } from '@playwright/test';

// The first Chromium launch in a fresh container reads the whole browser from a cold disk. On
// the CI runner that took 19 to over 30 seconds, all of it charged to whichever test happened to
// run first. One launch here, outside every test timeout, leaves each test its full budget for
// what it checks. Later launches start warm in about two seconds.
export default async function globalSetup(): Promise<void> {
  const path = resolve(process.cwd(), '.output/chrome-mv3');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: [`--disable-extensions-except=${path}`, `--load-extension=${path}`],
  });
  try {
    if (context.serviceWorkers().length === 0) {
      await context.waitForEvent('serviceworker', { timeout: 120_000 });
    }
  } finally {
    await context.close();
  }
}
