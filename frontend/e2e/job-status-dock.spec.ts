import { expect, test, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test as authenticatedTest } from './auth-fixture';
import { deleteIdleSongFixture } from './song-cleanup';

// These layout cases intercept API traffic and never enqueue a real job.
for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }, { width: 320, height: 844 }]) {
  test(`accepted job dock remains usable at ${viewport.width}px`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      class ControlledEventSource {
        onmessage: ((event: { data: string }) => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() { (window as unknown as { jobStream: ControlledEventSource }).jobStream = this; }
        close() {}
      }
      Object.defineProperty(window, 'EventSource', { value: ControlledEventSource, configurable: true });
    });
    let submitted = false;
    const song = {
      id: 7, title: 'A remarkably long title — An artist with an equally long name',
      source_type: 'url', source_value: 'https://example.test/song', created_at: 1700000000,
      open_count: 0, status: 'queued', has_original: false, original_key: null, original_work_id: null,
      latest_work_id: 42, active_work_id: 42, active_work_ids: [42],
      availability: { audio: true, karaoke: false, lyrics: false, pitched_lyrics: false },
    };
    let work = {
      id: 42, song_id: 7, title: song.title, source_type: 'url', source_value: song.source_value,
      status: 'queued', position: 2 as number | null, progress: { steps: ['source', 'analysis', 'export'], current: null as string | null },
      options: { extract_vocals: false, extract_instruments: false, extract_lyrics: false, detect_pitch: false,
        extract_pitched_lyrics: false, mixes: [], decrowd: false, decrowd_vocals: false, dereverb: false,
        genders: false, lead_backing: false, drums: false, pitch_semitones: 0, tempo_percent: 100 },
      original_key: null, output_key: null, result_revision: null, manifest: null, transcript: null, pitch: null,
      pitched_lyrics: null, lyric_pitch_lines: null, error_message: null, created_at: 1700000000,
      has_original: false, has_pitch_vocals: false,
    };
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      const method = route.request().method();
      let data: unknown;
      if (path === '/api/auth/activity' && method === 'POST') {
        await route.fulfill({ status: 204 });
        return;
      }
      if (path === '/api/auth/me') data = { id: 'fixture', email: 'listener@example.test', is_admin: false, invite_limit: 0, invites: [] };
      else if (path === '/api/songs/current') data = null;
      else if (path === '/api/songs') data = submitted ? [song] : [];
      else if (path === '/api/songs/7') data = { summary: song, variants: [{
        pitch_semitones: 0, tempo_percent: 100,
        outputs: [{ identity: 'vocals', label: 'vocals', display_name: 'Vocals', work_id: 41, revision: 'v1',
          manifest: { label: 'vocals', filename: 'vocals.wav', download_name: 'vocals.wav', size_bytes: 100, duration_s: 8 } }],
        karaoke_work_id: null, karaoke_revision: null, lyrics_work_id: null, lyrics_revision: null,
        pitched_lyrics_work_id: null, pitched_lyrics_revision: null,
      }] };
      else if (path === '/api/jobs/42' && method === 'GET') data = work;
      else if (path === '/api/jobs/41/results/vocals') {
        await route.fulfill({ body: await readFile(resolve(process.env.E2E_FIXTURE_DIR!, 'tone-fixture.wav')), contentType: 'audio/wav' });
        return;
      }
      else if (path === '/api/jobs' && method === 'POST') {
        submitted = true;
        data = { song_id: 7, work_id: 42, status: 'queued', position: 2, progress: { steps: ['source', 'analysis', 'export'], current: null } };
      } else if (path === '/api/key-analysis') data = { original_key: null };
      else if (path === '/api/source-metadata') data = { title: null };
      else throw new Error(`Unexpected fixture request: ${method} ${path}`);
      await route.fulfill({ json: data });
    });
    await page.goto('/');
    await page.getByLabel('Track URL').fill('https://example.test/song');
    await page.getByRole('button', { name: 'Download song' }).click();
    const dock = page.locator('.job-dock');
    await expect(dock).toContainText('Queued');
    work = { ...work, status: 'running', position: null, progress: { ...work.progress, current: 'analysis' } };
    await page.evaluate(current => {
      // The fixture installs this stream in the same page before app startup.
      const fixtureWindow = window as unknown as { jobStream: { onmessage: (event: { data: string }) => void } };
      const stream = fixtureWindow.jobStream;
      stream.onmessage({ data: JSON.stringify(current) });
      (document.activeElement as HTMLElement)?.blur();
      window.scrollTo(0, 0);
    }, work);
    if (viewport.width <= 390) {
      await expect.poll(() => page.evaluate(() => {
        const dock = document.querySelector('.job-dock')!.getBoundingClientRect();
        const action = document.querySelector('.workspace-action')!.getBoundingClientRect();
        return dock.bottom <= action.top;
      })).toBe(true);
    }
    await expect(dock).toContainText('Detecting song key');
    await expect(dock.getByRole('list', { name: 'Processing steps' })).toContainText('Detecting song key: Current');
    const navigation = page.getByRole('navigation', { name: 'Song outputs' });
    await expect(navigation).toBeVisible();
    await expect(navigation.getByRole('link', { name: 'Go to Audio' })).toBeVisible();
    await expect(navigation.getByRole('link', { name: /Go to (Karaoke|Lyrics|Pitched lyrics)/ })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => {
      const nav = document.querySelector('.outputs-navigation')!.getBoundingClientRect();
      const dock = document.querySelector('.job-dock')!.getBoundingClientRect();
      return nav.bottom <= dock.top;
    })).toBe(true);
    const audio = page.locator('#song-audio audio');
    await audio.evaluate((element: HTMLAudioElement) => { element.volume = 0; return element.play(); });
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(false);
    await navigation.getByRole('link', { name: 'Go to Audio' }).click();
    await expect(page.locator('#song-audio')).toBeFocused();
    expect(await audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(false);
    if (viewport.width <= 390) {
      const before = await audio.evaluate((element: HTMLAudioElement) => ({ src: element.currentSrc, time: element.currentTime }));
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      try {
        const swipe = async (dx: number, dy: number, cancel = false, fromBottom = false) => {
          const box = (await navigation.boundingBox())!;
          const x = box.x + box.width / 2, y = fromBottom ? box.y + box.height - 4 : box.y + 8;
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx / 2, y: y + dy / 2 }] });
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] });
          if (Math.abs(dx) >= 24 || dy >= 24) await expect(navigation).toBeHidden();
          await cdp.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
        };
        await swipe(0, 15);
        await expect(navigation).toBeVisible();
        await swipe(12, 4, true);
        await expect(navigation).toBeVisible();
        for (const [dx, dy, cancel, fromBottom] of [[60, 8, false, false], [-60, 8, false, false], [0, 45, false, false], [0, 30, true, true]] as const) {
          await swipe(dx, dy, cancel, fromBottom);
          await expect(navigation).toBeHidden();
          const restore = page.getByRole('button', { name: 'Show output menu' });
          await expect(restore).toBeVisible();
          const box = (await restore.boundingBox())!;
          expect(box.width).toBeGreaterThanOrEqual(44);
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(await audio.evaluate((element: HTMLAudioElement) => element.currentSrc)).toBe(before.src);
          expect(await audio.evaluate((element: HTMLAudioElement, time: number) => !element.paused && element.currentTime >= time, before.time)).toBe(true);
          await restore.click();
          await expect(navigation).toBeVisible();
          await expect(navigation.getByRole('link', { name: 'Go to Audio' })).toBeFocused();
        }
        await navigation.getByRole('link', { name: 'Go to Audio' }).click();
        await expect(page.locator('#song-audio')).toBeFocused();
        await info.attach(`swipeable-output-menu-${viewport.width}`, { body: await page.screenshot(), contentType: 'image/png' });
      } finally {
        await cdp.detach();
      }
    } else {
      await navigation.getByRole('link', { name: 'Go to Audio' }).focus();
      await page.keyboard.press('Escape');
      await expect(navigation).toBeVisible();
    }
    await info.attach(`outputs-navigation-${viewport.width}`, { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' });
    await page.evaluate(() => document.documentElement.requestFullscreen());
    await expect(navigation).toBeHidden();
    await page.evaluate(() => document.exitFullscreen());
    await expect(navigation).toBeVisible();
    // Touch fullscreen exit can restore the scrolled output rather than the form.
    await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
    if (viewport.width <= 390) {
      await expect.poll(() => page.evaluate(() => (
        document.querySelector('.job-dock')!.getBoundingClientRect().bottom
          <= document.querySelector('.workspace-action')!.getBoundingClientRect().top
      ))).toBe(true);
    }
    const geometry = await page.evaluate(() => {
      const dock = document.querySelector('.job-dock')!.getBoundingClientRect();
      const action = document.querySelector('.workspace-action')!.getBoundingClientRect();
      return { dock: { left: dock.left, right: dock.right, top: dock.top, bottom: dock.bottom }, actionTop: action.top, width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, padding: parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) };
    });
    expect(geometry.dock.left).toBeGreaterThanOrEqual(0);
    expect(geometry.dock.right).toBeLessThanOrEqual(geometry.width);
    expect(geometry.dock.bottom).toBeLessThanOrEqual(geometry.height);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
    expect(geometry.padding).toBeGreaterThan(geometry.dock.bottom - geometry.dock.top);
    if (viewport.width <= 390) expect(geometry.dock.bottom).toBeLessThanOrEqual(geometry.actionTop);
    await info.attach(`job-dock-${viewport.width}`, { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' });
    if (viewport.width <= 390) {
      // CSS zoom exercises the narrower layout while retaining the physical viewport.
      await page.evaluate(() => { document.documentElement.style.zoom = '1.25'; });
      await page.getByRole('button', { name: '+ Drums', exact: true }).click();
      await page.getByRole('button', { name: '+ Bass', exact: true }).click();
      for (const control of [
        page.getByRole('checkbox', { name: 'Split drums, bass & other instruments' }),
        page.getByRole('button', { name: 'Add mix', exact: true }),
        page.getByRole('button', { name: 'Download song', exact: true }),
        dock.getByRole('button', { name: 'View progress' }),
      ]) {
        await control.scrollIntoViewIfNeeded();
        await control.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(control).toBeFocused();
        await expect.poll(() => control.evaluate(element => {
          const target = element.getBoundingClientRect();
          const overlaps = (other: DOMRect) => target.left < other.right && target.right > other.left && target.top < other.bottom && target.bottom > other.top;
          const dock = document.querySelector('.job-dock')!;
          const action = document.querySelector('.workspace-action')!;
          return target.top >= 0 && target.bottom <= innerHeight &&
            (dock.contains(element) || !overlaps(dock.getBoundingClientRect())) &&
            (action.contains(element) || !overlaps(action.getBoundingClientRect()));
        })).toBe(true);
      }
      await page.evaluate(() => { document.documentElement.style.zoom = ''; });
    }
    await page.getByRole('button', { name: 'Add outputs', exact: true }).click();
    await expect(page.getByText('Adding outputs to', { exact: false })).toBeInViewport();
    await expect.poll(() => page.evaluate(() => document.activeElement?.contains(document.querySelector('[aria-label="Audio source"]')))).toBe(true);
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    await expect(dock).toBeVisible();
    await dock.getByRole('button', { name: 'View progress' }).click();
    await expect(page.locator('.processing-results')).toBeFocused();
    await expect(page.getByRole('button', { name: 'Workspace', exact: true })).toHaveAttribute('aria-pressed', 'true');
    if (viewport.width <= 390) {
      await page.getByRole('button', { name: 'Library', exact: true }).click();
      const drawer = page.getByRole('dialog');
      await drawer.getByRole('button', { name: 'View progress' }).click();
      await expect(drawer).not.toBeVisible();
      await expect(page.locator('.processing-results')).toBeFocused();
    }
    expect(errors).toEqual([]);
  });
}
test('multiple active songs remain accessible and the running song stays primary on mobile', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    class ControlledEventSource {
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        const fixture = window as unknown as { jobStreams?: Record<string, ControlledEventSource> };
        const streams = fixture.jobStreams ??= {};
        streams[url.match(/\/jobs\/(\d+)/)![1]] = this;
      }
      close() {}
    }
    Object.defineProperty(window, 'EventSource', { value: ControlledEventSource, configurable: true });
  });
  const options = { extract_vocals: false, extract_instruments: false, extract_lyrics: false, detect_pitch: false,
    extract_pitched_lyrics: false, mixes: [], decrowd: false, decrowd_vocals: false, dereverb: false,
    genders: false, lead_backing: false, drums: false, pitch_semitones: 0, tempo_percent: 100 };
  const makeWork = (id: number, status: string, current: string | null) => ({
    id, song_id: id, title: id === 1 ? 'First song' : 'Second song', source_type: 'url',
    source_value: `https://example.test/${id}`, status, position: status === 'queued' ? 1 : null,
    progress: { steps: ['source', 'analysis', 'export'], current }, options,
    original_key: null, output_key: null, result_revision: null, manifest: null, transcript: null, pitch: null,
    pitched_lyrics: null, lyric_pitch_lines: null, error_message: null, created_at: 1700000000,
    has_original: false, has_pitch_vocals: false,
  });
  const works = [makeWork(1, 'running', 'source'), makeWork(2, 'queued', null)];
  let submitted = 0;
  const song = (id: number) => ({
    id, title: works[id - 1].title, source_type: 'url', source_value: works[id - 1].source_value,
    created_at: 1700000000, open_count: 0, status: works[id - 1].status, has_original: false,
    original_key: null, original_work_id: null, latest_work_id: id, active_work_id: id,
    active_work_ids: works[id - 1].status === 'done' ? [] : [id],
    availability: { audio: false, karaoke: false, lyrics: false, pitched_lyrics: false },
  });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (path === '/api/auth/activity') return route.fulfill({ status: 204 });
    let data: unknown;
    if (path === '/api/auth/me') data = { id: 'fixture', email: 'listener@example.test', is_admin: false, invite_limit: 0, invites: [] };
    else if (path === '/api/songs/current') data = null;
    else if (path === '/api/songs') data = Array.from({ length: submitted }, (_, i) => song(i + 1));
    else if (/^\/api\/songs\/[12]$/.test(path)) data = { summary: song(Number(path.at(-1))), variants: [] };
    else if (/^\/api\/jobs\/[12]$/.test(path)) data = works[Number(path.at(-1)) - 1];
    else if (path === '/api/jobs' && method === 'POST') {
      const work = works[submitted++];
      data = { song_id: work.id, work_id: work.id, status: work.status, position: work.position, progress: work.progress };
    } else if (path === '/api/key-analysis') data = { original_key: null };
    else if (path === '/api/source-metadata') data = { title: null };
    else throw new Error(`Unexpected fixture request: ${method} ${path}`);
    await route.fulfill({ json: data });
  });
  await page.goto('/');
  for (const id of [1, 2]) {
    await page.getByLabel('Track URL').fill(`https://example.test/${id}`);
    await page.getByRole('button', { name: 'Download song' }).click();
    await expect.poll(() => submitted).toBe(id);
  }
  const dock = page.locator('.job-dock');
  await expect(dock.locator('.job-dock-copy')).toContainText('First song');
  await dock.getByRole('button', { name: 'Queue (2)' }).click();
  await expect(dock.locator('#job-dock-queue')).toContainText('Second song');
  await expect(dock.locator('#job-dock-queue')).toContainText('Queued');
  await info.attach('multiple-active-songs-mobile', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' });
  works[0] = makeWork(1, 'running', 'analysis');
  await page.evaluate(work => {
    const fixture = window as unknown as { jobStreams: Record<number, { onmessage: (event: { data: string }) => void }> };
    fixture.jobStreams[work.id].onmessage({ data: JSON.stringify(work) });
  }, works[0]);
  await expect(dock.locator('.job-dock-copy')).toContainText('Detecting song key');
  await dock.getByRole('button', { name: 'View progress' }).click();
  await expect(page.locator('.processing-results h2').first()).toHaveText('First song');
  await dock.getByRole('button', { name: /Second song/ }).click();
  await expect(page.locator('.processing-results h2').first()).toHaveText('Second song');
  await expect(dock.locator('.job-dock-copy')).toContainText('First song');
  await page.reload();
  await expect(dock.locator('.job-dock-copy')).toContainText('First song');
  await expect(dock.getByRole('button', { name: 'Queue (2)' })).toBeVisible();
  works[0] = makeWork(1, 'done', null);
  await page.evaluate(work => {
    const fixture = window as unknown as { jobStreams: Record<number, { onmessage: (event: { data: string }) => void }> };
    fixture.jobStreams[work.id].onmessage({ data: JSON.stringify(work) });
  }, works[0]);
  await expect(dock.locator('.job-dock-copy')).toContainText('Second song');
  await expect(dock).toContainText('Queued');
  await expect(dock.getByRole('button', { name: 'Dismiss completed song notification' })).toHaveCount(0);
});


for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 1000 }]) {
authenticatedTest(`adding a variant reuses the source and keeps each stem independently selectable at ${viewport.width}px`, async ({ page }, info) => {
  expect(process.env.QUEUE_CONCURRENCY).toBe('0');
  await page.setViewportSize(viewport);
  const source = Buffer.concat([await readFile(resolve(process.env.E2E_FIXTURE_DIR!, 'tone-fixture.wav')), randomBytes(16)]);
  let songId: number | undefined;
  const finish = (id: number) => execFileSync('uv', ['run', 'python', '-c', String.raw`
import os,sys
from pathlib import Path
from backend import config,db
from backend.queue import _persist_results
from separator.stems import StemResult
assert config.QUEUE_CONCURRENCY == 0
assert config.DATA_DIR.resolve() == Path(os.environ['E2E_DATA_DIR']).resolve()
job=db.get_job(int(sys.argv[1]))
assert job is not None and job.status == 'queued' and job.modal_call_id is None
source=(config.UPLOADS_DIR / str(job.id) / job.source_value).read_bytes()
manifest=_persist_results(job,{label:StemResult(source,0) for label in job.options.result_labels})
db.mark_done(job.id,manifest,None)
`, String(id)], { cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! } });
  const secondAccepted = Promise.withResolvers<{ song_id: number; work_id: number }>();
  const releaseSecond = Promise.withResolvers<void>();
  await page.route('**/api/jobs', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    const accepted = await response.json() as { song_id: number; work_id: number };
    songId = accepted.song_id;
    finish(accepted.work_id);
    await route.fulfill({ response });
  });
  await page.route('**/api/songs/*/work', async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const accepted = await response.json() as { song_id: number; work_id: number };
    secondAccepted.resolve(accepted);
    await releaseSecond.promise;
    finish(accepted.work_id);
    await route.fulfill({ response });
  });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload audio', exact: true }).click();
    const analysis = page.waitForResponse(response => response.url().endsWith('/api/key-analysis') && response.request().method() === 'POST');
    await page.getByLabel('Audio file').setInputFiles({ name: 'variant-source.wav', mimeType: 'audio/wav', buffer: source });
    expect((await analysis).ok()).toBe(true);
    await page.getByRole('checkbox', { name: 'Extract vocals', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Extract instruments', exact: true }).check();
    const firstPost = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Process audio', exact: true }).click();
    const first = await (await firstPost).json() as { song_id: number; work_id: number };
    songId = first.song_id;
    expect(first.work_id).toBeGreaterThan(0);
    expect(first.song_id).toBe(songId);
    const vocals = page.getByRole('link', { name: /Download .*vocals/i });
    await expect(vocals).toBeVisible();
    const originalVocals = await vocals.getAttribute('href');
    await page.getByRole('button', { name: 'Add outputs', exact: true }).click();
    await expect(page.getByText('Adding outputs to', { exact: false })).toBeInViewport();
    if (viewport.width <= 390) await page.getByRole('tab', { name: 'Adjust', exact: true }).click();
    await page.getByLabel('Pitch shift (semitones)').fill('2');
    await page.getByLabel('Tempo (% of original)').fill('120');
    const secondPost = page.waitForResponse(response => response.url().endsWith(`/api/songs/${songId}/work`) && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Process audio', exact: true }).click();
    const pending = await secondAccepted.promise;
    expect(pending.song_id).toBe(songId);
    expect(pending.work_id).not.toBe(first.work_id);
    expect(await vocals.getAttribute('href')).toBe(originalVocals);
    releaseSecond.resolve();
    const response = await secondPost;
    expect(response.ok()).toBe(true);
    const multipart = response.request().postData()!;
    expect(multipart).not.toContain('name=\"file\"');
    expect(multipart).not.toContain('name=\"url\"');
    const second = await response.json() as { song_id: number; work_id: number };
    expect(second.song_id).toBe(songId);
    expect(second.work_id).not.toBe(first.work_id);
    expect(await vocals.getAttribute('href')).toBe(originalVocals);
    const vocalVersion = page.getByRole('combobox', { name: 'vocals version' });
    const instrumentVersion = page.getByRole('combobox', { name: 'instruments version' });
    await expect(vocalVersion).toBeVisible();
    await vocalVersion.selectOption('2:120');
    await expect(vocals).toHaveAttribute('href', new RegExp(`/api/jobs/${second.work_id}/results/vocals`));
    await expect(instrumentVersion).toHaveValue('0:100');
    for (const selector of [vocalVersion, instrumentVersion]) {
      const geometry = await selector.evaluate(element => {
        const select = element.getBoundingClientRect();
        const card = element.closest('.rounded-lg')!.getBoundingClientRect();
        return { select: { left: select.left, right: select.right }, card: { left: card.left, right: card.right },
          pageWidth: document.documentElement.scrollWidth, viewportWidth: window.innerWidth };
      });
      expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.viewportWidth);
      expect(geometry.select.left).toBeGreaterThanOrEqual(geometry.card.left);
      expect(geometry.select.right).toBeLessThanOrEqual(geometry.card.right);
    }
    await page.locator('#song-audio').screenshot({ path: info.outputPath(`independent-versions-${viewport.width}.png`), animations: 'disabled' });
    const library = await (await page.request.get('/api/songs?sort=added')).json() as { id: number }[];
    expect(library.filter(item => item.id === songId)).toHaveLength(1);
  } finally {
    releaseSecond.resolve();
    await page.goto('about:blank');
    if (songId !== undefined) expect((await page.request.delete(`/api/songs/${songId}`, { headers: { Origin: process.env.E2E_BASE_URL! } })).status()).toBe(204);
  }
});
}

// Run with the real authenticated backend and key analyzer, but no worker.
// Complete each accepted job in the isolated database before its real POST
// response reaches the UI, so the real SSE snapshot observes completion.
authenticatedTest('completed dock does not prevent another source analysis and submission', async ({ page }) => {
  expect(process.env.QUEUE_CONCURRENCY).toBe('0');
  const createdIds: number[] = [];
  const releaseAnalysis = Promise.withResolvers<void>();
  const analysisFetched = Promise.withResolvers<void>();
  await page.route('**/api/jobs', async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    const response = await route.fetch();
    if (response.ok()) {
      const created = await response.json() as { song_id: number; work_id: number };
      createdIds.push(created.song_id);
      execFileSync('uv', ['run', 'python', '-c', String.raw`
import os,sys
from backend import config,db
assert config.QUEUE_CONCURRENCY == 0
assert str(config.DATA_DIR.resolve()) == os.environ['E2E_DATA_DIR']
job=db.get_job(int(sys.argv[1]))
assert job is not None and job.status == 'queued' and job.modal_call_id is None
db.mark_done(job.id,[],None)
`, String(created.work_id)], { cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! } });
    }
    await route.fulfill({ response });
  });
  try {
    await page.goto('/');
    const source = await readFile(resolve(process.env.E2E_FIXTURE_DIR!, 'tone-fixture.wav'));
    await page.getByRole('button', { name: 'Upload audio', exact: true }).click();
    const input = page.getByLabel('Audio file', { exact: true });
    const analysisStatus = page.getByRole('region', { name: 'Audio source', exact: true }).getByRole('status');
    const firstAnalysis = page.waitForResponse(response => response.url().endsWith('/api/key-analysis') && response.request().method() === 'POST');
    await input.setInputFiles({ name: 'first-tone.wav', mimeType: 'audio/wav', buffer: source });
    expect((await firstAnalysis).ok()).toBe(true);
    await expect(analysisStatus).toHaveCount(0);
    const firstPost = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Download song', exact: true }).click();
    expect((await firstPost).ok()).toBe(true);
    const dock = page.locator('.job-dock');
    await expect(dock).toContainText('Complete');
    await page.route('**/api/key-analysis', async route => {
      const response = await route.fetch();
      analysisFetched.resolve();
      await releaseAnalysis.promise;
      await route.fulfill({ response });
    });

    const secondAnalysis = page.waitForResponse(response => response.url().endsWith('/api/key-analysis') && response.request().method() === 'POST');
    await input.setInputFiles({ name: 'second-tone.wav', mimeType: 'audio/wav', buffer: Buffer.concat([source, Buffer.from('second')]) });
    await analysisFetched.promise;
    await expect(analysisStatus).toBeVisible();
    await expect(dock).toContainText('Complete');
    releaseAnalysis.resolve();
    expect((await secondAnalysis).ok()).toBe(true);
    await expect(analysisStatus).toHaveCount(0);
    await expect(dock).toContainText('Complete');
    await page.getByRole('checkbox', { name: 'Extract vocals', exact: true }).check();
    const processButton = page.getByRole('button', { name: 'Process audio', exact: true });
    await expect(processButton).toBeEnabled();
    const secondPost = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method() === 'POST');
    await processButton.click();
    expect((await secondPost).ok()).toBe(true);
    expect(createdIds).toHaveLength(2);
    await expect(dock).toContainText('second-tone.wav');
    await expect(dock).toContainText('Complete');
  } finally {
    releaseAnalysis.resolve();
    await page.goto('about:blank');
    for (const id of createdIds) {
      await deleteIdleSongFixture(page, id);
    }
  }
});

authenticatedTest('a dropped job stream reconnects and shows completion without reload', async ({ page }, info) => {
  expect(process.env.QUEUE_CONCURRENCY).toBe('0');
  let jobId: number | undefined;
  let songId: number | undefined;
  let streams = 0;
  await page.route('**/api/jobs/*/events', async route => {
    streams++;
    if (streams === 1) await route.abort('connectionreset');
    else await route.continue();
  });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload audio', exact: true }).click();
    const analysis = page.waitForResponse(response => response.url().endsWith('/api/key-analysis') && response.request().method() === 'POST');
    await page.getByLabel('Audio file', { exact: true }).setInputFiles(resolve(process.env.E2E_FIXTURE_DIR!, 'tone-fixture.wav'));
    expect((await analysis).ok()).toBe(true);
    await expect(page.getByRole('region', { name: 'Audio source', exact: true }).getByRole('status')).toHaveCount(0);
    const post = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method() === 'POST');
    const snapshot = page.waitForResponse(response => /\/api\/jobs\/\d+$/.test(response.url()) && response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Download song', exact: true }).click();
    const accepted = await post;
    expect(accepted.ok()).toBe(true);
    ({ work_id: jobId, song_id: songId } = await accepted.json() as { work_id: number; song_id: number });
    expect((await (await snapshot).json()).status).toBe('queued');
    await expect(page.locator('.job-dock')).toContainText('Queued');
    await page.screenshot({ path: info.outputPath('disconnect-before-completion.png') });
    execFileSync('uv', ['run', 'python', '-c', String.raw`
import os,sys
from backend import config,db
assert config.QUEUE_CONCURRENCY == 0
assert str(config.DATA_DIR.resolve()) == os.environ['E2E_DATA_DIR']
job=db.get_job(int(sys.argv[1]))
assert job is not None and job.status == 'queued' and job.modal_call_id is None
db.mark_done(job.id,[],None)
`, String(jobId)], { cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! } });
    await expect(page.locator('.job-dock')).toContainText('Complete', { timeout: 12_000 });
    await expect(page.locator(`a[href="/api/jobs/${jobId}/original"]`)).toBeVisible();
    expect(streams).toBeGreaterThan(1);
    await page.screenshot({ path: info.outputPath('reconnected-completion.png') });
  } finally {
    await page.goto('about:blank');
    if (songId !== undefined) {
      const response = await page.request.delete(`/api/songs/${songId}`, { headers: { Origin: process.env.E2E_BASE_URL! } });
      expect(response.status()).toBe(204);
    }
  }
});

const seedCompletedDockSong = String.raw`
import json,sys
from backend import db
from separator.options import SeparationOptions
song_id,work_id=db.insert_job(sys.argv[1],"upload",sys.argv[2],SeparationOptions())
with db._session() as c:
    c.execute("UPDATE jobs SET title=? WHERE id=?",(sys.argv[2],work_id))
db.mark_done(work_id,[],None)
print(json.dumps([song_id,work_id]))
`;

async function seedCompletedSong(page: Page, title: string) {
  const identity = await (await page.request.get('/api/auth/me')).json() as { id: string };
  const [songId] = JSON.parse(execFileSync('uv', ['run', 'python', '-c', seedCompletedDockSong, identity.id, title], {
    cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! }, encoding: 'utf8',
  }).trim()) as [number, number];
  return songId;
}

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  authenticatedTest(`completed notification auto-dismisses and stays dismissed after reload at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const songId = await seedCompletedSong(page, `Timed completion ${viewport.width}`);
    try {
      await page.clock.install();
      await page.goto('/');
      const dock = page.locator('.job-dock');
      await expect(dock).toContainText('Complete');
      await page.clock.fastForward(8_000);
      await expect(dock).toHaveCount(0);
      await expect(page.getByRole('heading', { name: `Timed completion ${viewport.width}`, exact: true })).toBeVisible();
      await page.reload();
      await expect(page.getByRole('heading', { name: `Timed completion ${viewport.width}`, exact: true })).toBeVisible();
      await expect(dock).toHaveCount(0);
    } finally {
      await page.goto('about:blank');
      expect((await page.request.delete(`/api/songs/${songId}`, { headers: { Origin: process.env.E2E_BASE_URL! } })).status()).toBe(204);
    }
  });

  authenticatedTest(`completed notification can be swiped or closed at ${viewport.width}px`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const songId = await seedCompletedSong(page, `Swipe completion ${viewport.width}`);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    try {
      await page.clock.install();
      await page.clock.pauseAt(new Date());
      await page.goto('/');
      const dock = page.locator('.job-dock');
      await expect(dock).toContainText('Complete');
      const close = dock.getByRole('button', { name: 'Dismiss completed song notification' });
      await expect(close).toBeVisible();
      const closeBox = (await close.boundingBox())!;
      expect(closeBox.width).toBeGreaterThanOrEqual(44);
      expect(closeBox.height).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await info.attach(`dismissible-completion-${viewport.width}`, { body: await page.screenshot(), contentType: 'image/png' });

      const swipe = async (dx: number, dy = 0, cancel = false) => {
        const copy = (await dock.locator('.job-dock-copy').boundingBox())!;
        const x = copy.x + copy.width / 2;
        const y = copy.y + copy.height / 2;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] });
        await cdp.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
      };
      await swipe(25);
      await expect(dock).toBeVisible();
      await swipe(10, 80);
      await expect(dock).toBeVisible();
      await swipe(90, 0, true);
      await expect(dock).toBeVisible();
      await swipe(viewport.width === 390 ? -90 : 90);
      await expect(dock).toHaveCount(0);
      await expect(page.getByRole('heading', { name: `Swipe completion ${viewport.width}`, exact: true })).toBeVisible();
      await page.reload();
      await expect(page.getByRole('heading', { name: `Swipe completion ${viewport.width}`, exact: true })).toBeVisible();
      await expect(dock).toHaveCount(0);

      // A separate tab has its own dismissal state; exercise the keyboard alternative.
      const other = await page.context().newPage();
      try {
        await other.goto('/');
        const otherDock = other.locator('.job-dock');
        await expect(otherDock).toContainText('Complete');
        await otherDock.getByRole('button', { name: 'Dismiss completed song notification' }).focus();
        await other.keyboard.press('Enter');
        await expect(otherDock).toHaveCount(0);
        await other.reload();
        await expect(other.getByRole('heading', { name: `Swipe completion ${viewport.width}`, exact: true })).toBeVisible();
        await expect(otherDock).toHaveCount(0);
      } finally { await other.close(); }
    } finally {
      await cdp.detach();
      await page.goto('about:blank');
      expect((await page.request.delete(`/api/songs/${songId}`, { headers: { Origin: process.env.E2E_BASE_URL! } })).status()).toBe(204);
    }
  });

  authenticatedTest(`View result opens the completed song, dismisses its dock, and stays dismissed after reload at ${viewport.width}px`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const songId = await seedCompletedSong(page, `View result fixture ${viewport.width}`);
    try {
      await page.goto('/');
      const dock = page.locator('.job-dock');
      await expect(dock).toContainText('Complete');
      await dock.getByRole('button', { name: 'View result', exact: true }).click();
      await expect(page.getByRole('heading', { name: `View result fixture ${viewport.width}`, exact: true })).toBeVisible();
      await expect(dock).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`view-result-dismissed-${viewport.width}.png`), animations: 'disabled' });

      await page.reload();
      await expect(page.getByRole('heading', { name: `View result fixture ${viewport.width}`, exact: true })).toBeVisible();
      await expect(dock).toHaveCount(0);
    } finally {
      await page.goto('about:blank');
      expect((await page.request.delete(`/api/songs/${songId}`, { headers: { Origin: process.env.E2E_BASE_URL! } })).status()).toBe(204);
    }
  });

  authenticatedTest(`opening the same completed song hides only its dock at ${viewport.width}px`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const otherSongId = await seedCompletedSong(page, `Different fixture ${viewport.width}`);
    const trackedSongId = await seedCompletedSong(page, `Direct-open fixture ${viewport.width}`);
    try {
      await page.goto('/');
      const dock = page.locator('.job-dock');
      await expect(dock).toContainText('Direct-open fixture');
      const history = page.getByRole('region', { name: 'History', exact: true });
      if (viewport.width === 390) await page.getByRole('button', { name: 'Library', exact: true }).click();
      await history.getByRole('button', { name: `Different fixture ${viewport.width}`, exact: true }).click();
      await expect(page.getByRole('heading', { name: `Different fixture ${viewport.width}`, exact: true })).toBeVisible();
      await expect(dock).toContainText('Complete');
      await expect(dock).toContainText('Direct-open fixture');
      if (viewport.width === 390) await page.getByRole('button', { name: 'Library', exact: true }).click();
      await history.getByRole('button', { name: `Direct-open fixture ${viewport.width}`, exact: true }).click();
      await expect(page.getByRole('heading', { name: `Direct-open fixture ${viewport.width}`, exact: true })).toBeVisible();
      await expect(dock).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`direct-song-dismissed-${viewport.width}.png`), animations: 'disabled' });

      await page.reload();
      await expect(page.getByRole('heading', { name: `Direct-open fixture ${viewport.width}`, exact: true })).toBeVisible();
      await expect(dock).toHaveCount(0);
    } finally {
      await page.goto('about:blank');
      for (const id of [otherSongId, trackedSongId]) {
        expect((await page.request.delete(`/api/songs/${id}`, { headers: { Origin: process.env.E2E_BASE_URL! } })).status()).toBe(204);
      }
    }
  });
}

authenticatedTest('a new queued job resurfaces after a completed job is acknowledged', async ({ page }) => {
  const songId = await seedCompletedSong(page, 'Acknowledged fixture');
  let queuedSongId: number | undefined;
  let queuedWorkId: number | undefined;
  try {
    await page.goto('/');
    const dock = page.locator('.job-dock');
    await expect(dock).toContainText('Complete');
    await dock.getByRole('button', { name: 'View result', exact: true }).click();
    await expect(dock).toHaveCount(0);
    const identity = await (await page.request.get('/api/auth/me')).json() as { id: string };
    [queuedSongId, queuedWorkId] = JSON.parse(execFileSync('uv', ['run', 'python', '-c', String.raw`
import json,sys
from backend import db
from separator.options import SeparationOptions
song_id,work_id=db.insert_job(sys.argv[1],"upload","New queued fixture",SeparationOptions())
with db._session() as c:
    c.execute("UPDATE jobs SET title=? WHERE id=?",("New queued fixture",work_id))
print(json.dumps([song_id,work_id]))
`, identity.id], {
      cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! }, encoding: 'utf8',
    }).trim()) as [number, number];
    await page.reload();
    await expect(dock).toContainText('New queued fixture');
    await expect(dock).toContainText('Queued · Waiting to start');
  } finally {
    await page.goto('about:blank');
    if (queuedWorkId !== undefined) {
      execFileSync('uv', ['run', 'python', '-c', 'import sys; from backend import db; db.mark_done(int(sys.argv[1]), [], None)', String(queuedWorkId)], {
        cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! },
      });
    }
    for (const id of [songId, queuedSongId].filter((value): value is number => value !== undefined)) {
      expect([204, 404]).toContain((await page.request.delete(`/api/songs/${id}`, { headers: { Origin: process.env.E2E_BASE_URL! } })).status());
    }
  }
});

authenticatedTest('an active processing dock remains visible', async ({ page }) => {
  const identity = await (await page.request.get('/api/auth/me')).json() as { id: string };
  const [songId, workId] = JSON.parse(execFileSync('uv', ['run', 'python', '-c', String.raw`
import json,sys,time
from backend import db
from separator.options import SeparationOptions
song_id,work_id=db.insert_job(sys.argv[1],"upload","Active processing fixture",SeparationOptions())
with db._session() as c:
    c.execute("UPDATE jobs SET title=?,status='running',started_at=? WHERE id=?",("Active processing fixture",int(time.time()),work_id))
print(json.dumps([song_id,work_id]))
`, identity.id], {
    cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! }, encoding: 'utf8',
  }).trim()) as [number, number];
  try {
    await page.goto('/');
    const dock = page.locator('.job-dock');
    await expect(dock).toContainText('Processing audio');
    await dock.getByRole('button', { name: 'View progress', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Active processing fixture', exact: true })).toBeVisible();
    await expect(dock).toContainText('Active processing fixture');
    await expect(dock.getByRole('button', { name: 'View progress', exact: true })).toBeVisible();
  } finally {
    await page.goto('about:blank');
    execFileSync('uv', ['run', 'python', '-c', 'import sys; from backend import db; db.mark_done(int(sys.argv[1]), [], None)', String(workId)], {
      cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! },
    });
    expect((await page.request.delete(`/api/songs/${songId}`, { headers: { Origin: process.env.E2E_BASE_URL! } })).status()).toBe(204);
  }

});

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  test(`real worker reports live phases and terminal states at ${viewport.width}px`, async ({ browser }, info) => {
    test.setTimeout(120_000);
    const directory = await mkdtemp(resolve(tmpdir(), 'job-phases-'));
    const reservation = createServer();
    await new Promise<void>(done => reservation.listen(0, '127.0.0.1', done));
    const address = reservation.address();
    if (!address || typeof address === 'string') throw new Error('Could not reserve fixture port');
    const origin = `http://127.0.0.1:${address.port}`;
    await new Promise<void>((done, reject) => reservation.close(error => error ? reject(error) : done()));
    const root = process.env.E2E_REPO_ROOT!;
    const environment = {
      ...process.env, DATA_DIR: directory, TMPDIR: directory, PYTHONPATH: root, QUEUE_CONCURRENCY: '1',
      AUTH_ORIGIN: origin, AUTH_OTP_SECRET: 'fixture-otp-secret-0123456789abcdef',
      AUTH_INVITE_SECRET: 'fixture-invite-secret-0123456789abcdef', TEST_PORT: String(address.port),
    };
    const provision = "from backend import auth_store,db; db.init_db(); email='phase-test@example.invalid'; _,invite=auth_store.create_invite(None); challenge=auth_store.start(email,invite,'127.0.0.1'); print(auth_store.verify(email,challenge[1],invite)[0])";
    const token = execFileSync('uv', ['run', 'python', '-c', provision], { cwd: root, env: environment, encoding: 'utf8' }).trim();
    const server = spawn('uv', ['run', 'python', 'tests/drain_http_worker.py'], { cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let serverLog = '';
    server.stdout.on('data', data => { serverLog += String(data); });
    server.stderr.on('data', data => { serverLog += String(data); });
    const exited = new Promise<void>(done => server.once('exit', () => done()));
    const context = await browser.newContext({ baseURL: origin, viewport, reducedMotion: 'reduce' });
    const errors: string[] = [];
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    try {
      await expect.poll(async () => {
        if (server.exitCode !== null) throw new Error(`Fixture server exited: ${serverLog}`);
        try { return (await fetch(`${origin}/health`)).ok; } catch { return false; }
      }, { timeout: 30_000 }).toBe(true);
      await context.addCookies([{ name: 'auth_session', value: token, url: origin, httpOnly: true, sameSite: 'Lax' }]);
      await page.goto('/');
      const source = await readFile(resolve(process.env.E2E_FIXTURE_DIR!, 'tone-fixture.wav'));
      await page.getByRole('button', { name: 'Upload audio', exact: true }).click();
      const input = page.getByLabel('Audio file', { exact: true });
      const analysis = page.waitForResponse(response => response.url().endsWith('/api/key-analysis') && response.request().method() === 'POST');
      await input.setInputFiles({ name: 'first-tone.wav', mimeType: 'audio/wav', buffer: source });
      expect((await analysis).ok()).toBe(true);
      await expect(page.getByRole('region', { name: 'Audio source', exact: true }).getByRole('status')).toHaveCount(0);
      await page.getByRole('checkbox', { name: 'Extract vocals', exact: true }).check();
      const firstPost = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Process audio', exact: true }).click();
      const firstResponse = await firstPost;
      expect(firstResponse.ok()).toBe(true);
      const firstId = (await firstResponse.json() as { work_id: number }).work_id;
      const dock = page.locator('.job-dock');
      await expect(dock).toContainText('Separating audio', { timeout: 30_000 });
      await expect.poll(async () => access(resolve(directory, 'polling')).then(() => true, () => false), { timeout: 30_000 }).toBe(true);
      await expect(dock.getByRole('list', { name: 'Processing steps' })).toContainText('Separating audio: Current');
      await expect(dock.getByRole('list', { name: 'Processing steps' })).not.toContainText('Detecting vocal pitch');
      await info.attach(`live-phase-${viewport.width}`, { body: await page.screenshot(), contentType: 'image/png' });
      await dock.getByRole('button', { name: 'View progress' }).click();
      const results = page.locator('.processing-results');
      await expect(results).toBeFocused();
      const fullSteps = results.getByRole('list', { name: 'Processing steps' });
      await expect(fullSteps).toContainText('Preparing source: Complete');
      await expect(fullSteps).toContainText('Detecting song key: Complete');
      await expect(fullSteps).toContainText('Separating audio: Current');
      await expect(fullSteps).toContainText('Preparing outputs: Pending');
      await expect(fullSteps).not.toContainText('Transcribing and aligning lyrics');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await info.attach(`live-expanded-${viewport.width}`, { body: await page.screenshot(), contentType: 'image/png' });
      await page.reload();
      await expect(dock).toContainText('first-tone.wav');
      await expect(dock).toContainText('Separating audio', { timeout: 30_000 });
      await dock.getByRole('button', { name: 'View progress' }).click();
      await expect(results).toBeFocused();
      await expect(fullSteps).toContainText('Separating audio: Current');
      await writeFile(resolve(directory, 'release'), '');
      await expect(dock).toContainText('Complete', { timeout: 30_000 });
      await expect(page.locator(`a[href^="/api/jobs/${firstId}/results/vocals"]`)).toBeVisible();
      await info.attach(`live-complete-${viewport.width}`, { body: await page.screenshot(), contentType: 'image/png' });

      await rm(resolve(directory, 'release'));
      await rm(resolve(directory, 'polling'), { force: true });
      await page.getByRole('button', { name: 'Upload audio', exact: true }).click();
      const secondAnalysis = page.waitForResponse(response => response.url().endsWith('/api/key-analysis') && response.request().method() === 'POST');
      await input.setInputFiles({ name: 'second-tone.wav', mimeType: 'audio/wav', buffer: Buffer.concat([source, Buffer.from('second')]) });
      expect((await secondAnalysis).ok()).toBe(true);
      await expect(page.getByRole('region', { name: 'Audio source', exact: true }).getByRole('status')).toHaveCount(0);
      await page.getByRole('checkbox', { name: 'Extract instruments', exact: true }).check();
      const secondPost = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Process audio', exact: true }).click();
      const secondResponse = await secondPost;
      expect(secondResponse.ok()).toBe(true);
      const secondId = (await secondResponse.json() as { work_id: number }).work_id;
      expect(secondId).not.toBe(firstId);
      await expect(dock).toContainText('Separating audio', { timeout: 30_000 });
      await expect.poll(async () => access(resolve(directory, 'polling')).then(() => true, () => false), { timeout: 30_000 }).toBe(true);
      if (viewport.width === 390) await page.getByRole('button', { name: 'Library', exact: true }).click();
      await page.getByRole('region', { name: 'History', exact: true }).getByRole('button', { name: 'first-tone.wav', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'first-tone.wav', exact: true })).toBeVisible();
      await writeFile(resolve(directory, 'fail'), '');
      await writeFile(resolve(directory, 'release'), '');
      await expect(dock).toContainText('Failed', { timeout: 30_000 });
      await expect(page.getByRole('heading', { name: 'first-tone.wav', exact: true })).toBeVisible();
      await dock.getByRole('button', { name: 'View error' }).click();
      await expect(page.getByRole('alert')).toContainText('Controlled inference failure');
      const retry = page.locator('.processing-results').getByRole('button', { name: 'Retry', exact: true });
      await expect(retry).toBeVisible();
      await retry.scrollIntoViewIfNeeded();
      const retryBox = (await retry.boundingBox())!;
      expect(retryBox.height).toBeGreaterThanOrEqual(44);
      expect(retryBox.x).toBeGreaterThanOrEqual(0);
      expect(retryBox.x + retryBox.width).toBeLessThanOrEqual(viewport.width);
      await retry.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(retry).toBeFocused();
      await expect(input).toHaveValue(/second-tone\.wav/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await info.attach(`live-failed-${viewport.width}`, { body: await page.screenshot(), contentType: 'image/png' });
      expect(errors).toEqual([]);
    } finally {
      await writeFile(resolve(directory, 'release'), '');
      await context.close();
      server.kill('SIGTERM');
      await Promise.race([exited, new Promise<void>(done => setTimeout(done, 10_000))]);
      if (server.exitCode === null) server.kill('SIGKILL');
      await info.attach('fixture-server-log', { body: serverLog, contentType: 'text/plain' });
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const width of [390, 1440]) {
  authenticatedTest(`saved YouTube sign-in failures keep upload recovery available at ${width}px`, async ({ page }, info) => {
    expect(process.env.QUEUE_CONCURRENCY).toBe('0');
    await page.setViewportSize({ width, height: 844 });
    const url = 'https://music.youtube.com/watch?v=kAPj9oP4q_w&si=synthetic-layout-context&drli=1';
    const accepted = await page.request.post('/api/jobs', {
      headers: { Origin: process.env.E2E_BASE_URL! }, multipart: { url },
    });
    expect(accepted.ok()).toBe(true);
    const { work_id: workId, song_id: songId } = await accepted.json() as { work_id: number; song_id: number };
    const original = 'Download failed: [youtube] kAPj9oP4q_w: Sign in to confirm you are not a bot. Use --cookies-from-browser or --cookies for the authentication.';
    try {
      execFileSync('uv', ['run', 'python', '-c', String.raw`
import json,os,sys
from pathlib import Path
from backend import config,db
assert config.QUEUE_CONCURRENCY == 0 and config.DATA_DIR.resolve() == Path(os.environ['E2E_DATA_DIR']).resolve()
(config.UPLOADS_DIR/str(sys.argv[1])).mkdir(parents=True,exist_ok=True)
db.mark_failed(int(sys.argv[1]),json.load(sys.stdin))
`, String(workId)], { cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! }, input: JSON.stringify(original) });
      const data = await (await page.request.get(`/api/jobs/${workId}`)).json();
      await page.goto('/');
      if (width < 1000) await page.getByRole('button', { name: 'Library', exact: true }).click();
      await page.getByRole('region', { name: 'History', exact: true }).getByRole('button', { name: data.title || url, exact: true }).click();
      const alert = page.getByRole('alert');
      await expect(alert.getByText('Download failed: YouTube requires an authorized session for this video. Upload the audio file instead, or ask the administrator to configure YouTube authentication.', { exact: true })).toBeVisible();
      await expect(alert).not.toContainText('--cookies');
      expect(data.status).toBe('failed');
      expect(data.has_original).toBe(false);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await info.attach(`youtube-session-required-${width}`, { body: await page.screenshot(), contentType: 'image/png' });
      await page.getByRole('button', { name: 'Start another job', exact: true }).click();
      await page.getByRole('button', { name: 'Upload audio', exact: true }).click();
      await expect(page.getByLabel('Audio file', { exact: true })).toBeVisible();
    } finally {
      await page.goto('about:blank');
      // The public deletion API intentionally requires a completed work item.
      // This isolated fixture never downloaded audio or ran a worker.
      execFileSync('uv', ['run', 'python', '-c', String.raw`
import os,sys
from pathlib import Path
from backend import auth_store,config,db
assert config.QUEUE_CONCURRENCY == 0 and config.DATA_DIR.resolve() == Path(os.environ['E2E_DATA_DIR']).resolve()
work_id,song_id=map(int,sys.argv[1:])
principal=auth_store.authenticate(os.environ['E2E_AUTH_SESSION'])
assert principal is not None
with db._session() as conn:
 conn.execute('BEGIN IMMEDIATE')
 rows=conn.execute('SELECT j.id,j.status,j.session_id,j.active_stage_key,j.modal_call_id FROM library_song_jobs m JOIN jobs j ON j.id=m.job_id WHERE m.song_id=?',(song_id,)).fetchall()
 assert [tuple(row) for row in rows] == [(work_id,'failed',principal.id,None,None)]
 conn.execute('DELETE FROM library_song_sources WHERE song_id=?',(song_id,))
 conn.execute('DELETE FROM library_song_jobs WHERE song_id=?',(song_id,))
 conn.execute('DELETE FROM jobs WHERE id=?',(work_id,))
 conn.execute('DELETE FROM library_songs WHERE id=?',(song_id,))
directory=config.UPLOADS_DIR/str(work_id)
assert not directory.is_symlink()
directory.rmdir()
`, String(workId), String(songId)], { cwd: process.env.E2E_REPO_ROOT!, env: { ...process.env, DATA_DIR: process.env.E2E_DATA_DIR! } });
    }
  });
}
