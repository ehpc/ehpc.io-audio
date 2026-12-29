import { expect, test } from '@playwright/test';

for (const width of [1440, 390]) {
  test(`URL title appears before key analysis and stays readable in queue at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const title = 'Fixture artist — a queued recording';
    const url = 'https://www.youtube.com/watch?v=abcdefghijk';
    let submitted = false;
    let analysisCompleted = false;
    let releaseAnalysis!: () => void;
    const analysisGate = new Promise<void>(resolve => { releaseAnalysis = resolve; });
    const song = {
      id: 42, title, source_type: 'url', source_value: url, created_at: 1700000000,
      open_count: 0, status: 'queued', has_original: false, original_key: null,
      original_work_id: null, latest_work_id: 42, active_work_id: 42, active_work_ids: [42],
      availability: { audio: false, karaoke: false, lyrics: false, pitched_lyrics: false },
    };
    const work = {
      id: 42, song_id: 42, title, source_type: 'url', source_value: url,
      status: 'queued', position: 2, progress: { steps: ['source', 'analysis', 'export'], current: null },
      options: { extract_vocals: false, extract_instruments: false, extract_lyrics: false,
        detect_pitch: false, extract_pitched_lyrics: false, mixes: [], decrowd: false,
        decrowd_vocals: false, dereverb: false, genders: false, lead_backing: false,
        drums: false, pitch_semitones: 0, tempo_percent: 100 },
      original_key: null, output_key: null, result_revision: null, manifest: null,
      transcript: null, pitch: null, pitched_lyrics: null, lyric_pitch_lines: null,
      error_message: null, created_at: 1700000000, has_original: false, has_pitch_vocals: false,
    };
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      let json: unknown;
      if (path === '/api/auth/activity') return route.fulfill({ status: 204 });
      if (path === '/api/auth/me') json = { id: 'fixture', email: 'listener@example.test', is_admin: false, invite_limit: 0, invites: [] };
      else if (path === '/api/songs/current') json = null;
      else if (path === '/api/songs') json = submitted ? [song] : [];
      else if (path === '/api/songs/42') json = { summary: song, variants: [] };
      else if (path === '/api/jobs/42') json = work;
      else if (path === '/api/jobs/42/events') {
        return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(work)}\n\n` });
      } else if (path === '/api/source-metadata') json = { title };
      else if (path === '/api/key-analysis') {
        await analysisGate;
        analysisCompleted = true;
        return route.fulfill({ json: { original_key: null } });
      } else if (path === '/api/jobs' && route.request().method() === 'POST') {
        expect(route.request().postData()).toContain(url);
        expect(route.request().postData()).not.toContain('name="title"');
        submitted = true;
        json = { song_id: 42, work_id: 42, status: 'queued', position: 2, progress: work.progress };
      } else throw new Error(`Unexpected title fixture request: ${path}`);
      return route.fulfill({ json });
    });
    try {
      await page.goto('/');
      const analysisStarted = page.waitForRequest(request => new URL(request.url()).pathname === '/api/key-analysis');
      await page.getByLabel('Track URL').fill(url);
      await analysisStarted;
      await expect(page.getByRole('status').filter({ hasText: `Title: ${title}` })).toBeVisible();
      expect(analysisCompleted).toBe(false);
      await info.attach(`source-title-preview-${width}`, {
        body: await page.locator('.source-field').first().screenshot(), contentType: 'image/png',
      });
      await page.getByRole('button', { name: 'Download song', exact: true }).click();
      const dock = page.locator('.job-dock');
      await expect(dock).toContainText(title);
      await expect(dock).toContainText('Queued');
      expect(analysisCompleted).toBe(false);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await info.attach(`queued-source-title-${width}`, {
        body: await dock.screenshot(), contentType: 'image/png',
      });
    } finally {
      releaseAnalysis();
    }
  });
}
