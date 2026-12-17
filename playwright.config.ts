import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, defineConfig } from '@playwright/test';

function findCachedChromiumExecutable(): string | undefined {
  const defaultPath = chromium.executablePath();
  if (defaultPath && existsSync(defaultPath)) {
    return defaultPath;
  }

  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'ms-playwright') : undefined,
    join(homedir(), 'AppData', 'Local', 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright')
  ].filter((p): p is string => Boolean(p));

  for (const root of cacheRoots) {
    if (!existsSync(root)) continue;

    let dirs: string[];
    try {
      dirs = readdirSync(root)
        .filter((name) => /^chromium-\d+$/.test(name))
        .sort((a, b) => {
          const revA = Number.parseInt(a.replace('chromium-', ''), 10);
          const revB = Number.parseInt(b.replace('chromium-', ''), 10);
          return revB - revA;
        });
    } catch {
      continue;
    }

    for (const dir of dirs) {
      const candidates = [
        join(root, dir, 'chrome-win64', 'chrome.exe'),
        join(root, dir, 'chrome-win', 'chrome.exe'),
        join(root, dir, 'chrome-linux', 'chrome'),
        join(root, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  return undefined;
}

const executablePath = findCachedChromiumExecutable();

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: {
    timeout: 10_000
  },
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    acceptDownloads: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: executablePath ? { executablePath } : undefined
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium'
      }
    }
  ],
  webServer: [
    {
      command:
        'npm run preview --workspace=@web-modder/web -- --port 4173 --host 127.0.0.1 --strictPort',
      url: 'http://127.0.0.1:4173',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000
    },
    {
      command:
        'node packages/bridge/dist/cli.js --simulate --port 18765 --host 127.0.0.1 --token e2e-test-token-12345 --allow-origin http://127.0.0.1:4173',
      url: 'http://127.0.0.1:18765/health',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000
    }
  ]
});
