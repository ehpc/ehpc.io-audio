import { defineConfig, type ReporterDescription } from '@playwright/test';

if (!process.env.E2E_BASE_URL) throw new Error('Use npm run test:e2e so the real isolated backend is launched.');

const reporters: ReporterDescription[] = [
  ['list'],
  ['html', { open: 'never' }],
  ['json', { outputFile: 'test-results/summary.json' }],
];
if (process.env.CI) reporters.push(['github']);

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  testIgnore: [
    '**/admin-cache.spec.ts',
    '**/auth.spec.ts',
    '**/karaoke.spec.ts',
    '**/visual.spec.ts',
    '**/youtube-key.spec.ts',
    '**/listening-clock.spec.ts',
    '**/karaoke-transposition.spec.ts',
    '**/pitch-interactions.spec.ts',
    '**/live-pitch-trace.spec.ts',
    '**/job-status-dock.spec.ts',
    '**/learning.spec.ts',
    '**/learning-visual.spec.ts',
    '**/piano.spec.ts',
    '**/microphone-tuner.spec.ts',
    '**/microphone-visual.spec.ts',
    '**/pitched-lyrics-odt.spec.ts',
    '**/delete-track-ui.spec.ts',
    '**/history-library.spec.ts',
    '**/history-library-visual.spec.ts',
    '**/audio-preload.spec.ts',
    '**/timeline-loop.spec.ts',
    '**/lyric-seek.spec.ts',
    '**/source-title.spec.ts',
  ],
  workers: 1,
  retries: 0,
  maxFailures: process.env.CI ? 1 : 0,
  timeout: 25 * 60 * 1000,
  expect: { timeout: 15_000 },
  reporter: reporters,
  use: {
    baseURL: process.env.E2E_BASE_URL,
    browserName: 'chromium',
    headless: true,
    actionTimeout: 15_000,
    launchOptions: process.env.E2E_CHROMIUM_EXECUTABLE ? { executablePath: process.env.E2E_CHROMIUM_EXECUTABLE } : {},
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
});
