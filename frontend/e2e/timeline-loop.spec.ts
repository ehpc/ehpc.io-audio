import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { test } from './auth-fixture';
import type { JobDTO, SongDetail, SongOutputRef } from '../src/api';

async function openTimeline(page: Page) {
  const bytes = await readFile(resolve(process.env.E2E_FIXTURE_DIR!, 'tone-fixture.wav'));
  const output: SongOutputRef = { identity: 'vocals', label: 'vocals', display_name: 'vocals', work_id: 9402, revision: 'r1',
    manifest: { label: 'vocals', filename: 'vocals.wav', download_name: 'vocals.wav', duration_s: 8, size_bytes: bytes.length } };
  const job: JobDTO = {
    id: 9402, song_id: 9402, status: 'done', position: null, source_type: 'upload', source_value: 'tone.wav', title: 'Loop fixture',
    progress: { steps: [], current: null }, original_key: null, output_key: null, result_revision: 'r1', transcript: null,
    lyric_pitch_lines: null, error_message: null, created_at: 1, has_original: true, has_pitch_vocals: false,
    options: { extract_vocals: true, extract_instruments: false, extract_lyrics: false, detect_pitch: true,
      extract_pitched_lyrics: false, mixes: [], decrowd: false, decrowd_vocals: false, dereverb: false,
      genders: false, lead_backing: false, drums: false, pitch_semitones: 0, tempo_percent: 125 },
    manifest: [output.manifest],
    pitch: { version: 1, model: 'fixture', source_duration_s: 8, duration_s: 6.4, pitch_shift_semitones: 0,
      beat_grid: { model: 'synthetic-empty-beat-grid', beats: [] },
      tempo_percent: 125, timestamp_reference: 'output', pitch_reference: 'output', word_alignment: null, words: [],
      tracks: [{ label: 'vocals', notes: [{ start_s: 0, end_s: 6, midi: 60, frequency_hz: 261.6, note: 'C4', cents: 0, confidence: 1, word_indices: [] }] }] },
  };
  const detail: SongDetail = {
    summary: { id: job.id, title: job.title, source_type: job.source_type, source_value: job.source_value, created_at: job.created_at,
      open_count: 0, original_key: null, has_original: true, original_work_id: job.id, status: 'done', latest_work_id: job.id,
      active_work_id: null, active_work_ids: [], availability: { audio: true, karaoke: true, lyrics: false, pitched_lyrics: false } },
    variants: [{ pitch_semitones: 0, tempo_percent: 125, outputs: [output], karaoke_work_id: job.id, karaoke_revision: 'r1',
      lyrics_work_id: null, lyrics_revision: null, pitched_lyrics_work_id: null, pitched_lyrics_revision: null }],
  };
  await page.route('**/api/songs**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/songs/current') return route.fulfill({ json: detail.summary });
    if (path === '/api/songs') return route.fulfill({ json: [detail.summary] });
    if (path === `/api/songs/${job.id}`) return route.fulfill({ json: detail });
    return route.fulfill({ status: 404 });
  });
  await page.route('**/api/jobs**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/jobs/${job.id}`) return route.fulfill({ json: job });
    if (path.startsWith(`/api/jobs/${job.id}/`)) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      return route.fulfill({ status: range ? 206 : 200, body: bytes.subarray(start, end + 1), contentType: 'audio/wav',
        headers: { 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}) } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  // Pin the transformed variant and its source clock explicitly: the default
  // selection already is 125%, but the wrap math below depends on it.
  await page.getByLabel('Karaoke version').selectOption({ label: 'Pitch +0 · Tempo 125%' });
  const player = page.locator('.pitch-view audio:not([hidden])');
  await expect(player).toHaveAttribute('src', /\/original\?playback=1$/);
  await expect(page.locator('.pitch-view audio:not([hidden])').first()).toHaveAttribute('aria-label', /Original full song/);
  const ruler = page.getByRole('slider', { name: 'Pitch timeline position' });
  await ruler.scrollIntoViewIfNeeded();
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.readyState)).toBeGreaterThan(0);
  await page.getByLabel('Follow playback').uncheck();
  return ruler;
}

async function drag(page: Page, start: number, end: number) {
  const ruler = page.getByRole('slider', { name: 'Pitch timeline position' });
  await ruler.scrollIntoViewIfNeeded();
  const rect = (await ruler.boundingBox())!;
  await page.mouse.move(rect.x + 54 + start * 100, rect.y + 15);
  await page.mouse.down();
  await page.mouse.move(rect.x + 54 + end * 100, rect.y + 15, { steps: 5 });
  await page.mouse.up();
}

test('ruler loop wraps the real player, maps source tempo, and a click clears it', async ({ page }) => {
  const ruler = await openTimeline(page);
  const player = page.locator('.pitch-view audio:not([hidden])');
  await drag(page, 2, 1);
  await expect(page.locator('.pitch-loop-overlay')).toBeVisible();
  await expect(page.locator('.pitch-loop-status')).toContainText('0:01.00–0:02.00');
  expect(await player.evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(true);
  if (process.env.E2E_VISUAL_RUNTIME) {
    await expect(page.locator('.pitch-viewport')).toHaveScreenshot('karaoke-selected-loop.png');
  }
  await page.getByRole('button', { name: 'Play', exact: true }).first().click();
  // Default 1 s polling aliases this 1 s loop and can miss every wrap.
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime), { timeout: 6000, intervals: [50] }).toBeGreaterThan(2.2);
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime), { timeout: 4000, intervals: [50] }).toBeLessThan(1.8);
  await page.getByRole('button', { name: 'Pause', exact: true }).first().click();
  await ruler.scrollIntoViewIfNeeded();
  // The ruler element spans the full canvas (wider than the viewport on
  // narrow layouts), so target a point inside the visible viewport instead
  // of the element box and derive the clicked output time from its geometry.
  const target = await page.evaluate(() => {
    const viewport = document.querySelector('.pitch-viewport')!;
    const ruler = document.querySelector('.pitch-ruler')!;
    const vp = viewport.getBoundingClientRect();
    const box = ruler.getBoundingClientRect();
    const x = Math.min(vp.left + 54 + 300, vp.right - 20);
    return { x, y: box.top + box.height / 2, seconds: (x - box.left - 54) / 100 };
  });
  await page.mouse.click(target.x, target.y);
  await expect(page.locator('.pitch-loop-overlay')).toHaveCount(0);
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeCloseTo(target.seconds * 1.25, 1);
});

test('cancelled drags leave the loop intact, source swap preserves it, and reload clears it', async ({ page }) => {
  const ruler = await openTimeline(page);
  await drag(page, 0.5, 1.5);
  const rect = (await ruler.boundingBox())!;
  await page.mouse.move(rect.x + 254, rect.y + 15);
  await page.mouse.down();
  await page.mouse.move(rect.x + 304, rect.y + 15);
  await ruler.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse' });
  await page.mouse.up();
  await expect(page.locator('.pitch-loop-status')).toContainText('0:00.50–0:01.50');
  await page.getByRole('button', { name: /Just vocals/ }).first().click();
  await expect(page.getByRole('button', { name: /Just vocals/ }).first()).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.pitch-loop-overlay')).toBeVisible();
  expect(await page.locator('.pitch-view audio:not([hidden])').evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(true);
  await page.reload();
  await expect(page.locator('.pitch-loop-overlay')).toHaveCount(0);
});

test('selection clamps at the media end and playback restarts there', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const ruler = await openTimeline(page);
  await drag(page, 5.8, 7);
  await expect(page.locator('.pitch-loop-status')).toContainText('0:05.80–0:06.40');
  await ruler.focus();
  await ruler.press('End');
  await ruler.press('ArrowLeft');
  const player = page.locator('.pitch-view audio:not([hidden])');
  await page.getByRole('button', { name: 'Play', exact: true }).first().click();
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime), { timeout: 4000 }).toBeGreaterThan(7.7);
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime), { timeout: 4000 }).toBeLessThan(7.6);
  expect(await player.evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(false);
});

test('touch dragging the ruler selects a loop without starting playback', async ({ page, context }) => {
  const ruler = await openTimeline(page);
  await ruler.scrollIntoViewIfNeeded();
  const rect = (await ruler.boundingBox())!;
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rect.x + 104, y: rect.y + 15 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: rect.x + 204, y: rect.y + 15 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(page.locator('.pitch-loop-status')).toContainText('0:00.50–0:01.50');
  expect(await page.locator('.pitch-view audio:not([hidden])').evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(true);
  await cdp.detach();
});
