import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './auth-fixture';
import type { JobDTO, SongDetail, SongOutputRef } from '../src/api';

test('opening karaoke requests only its selected audio before playback', async ({ page }) => {
  const bytes = await readFile(resolve(process.env.E2E_REPO_ROOT!, 'tests/fixtures/auld-lang-syne-full.ogg'));
  const output = (label: string): SongOutputRef => ({ identity: label, label, display_name: label,
    work_id: 9401, revision: 'r1', manifest: { label, filename: `${label}.ogg`, download_name: `${label}.ogg`, duration_s: 60, size_bytes: bytes.length } });
  const outputs = [output('song'), output('vocals'), output('instruments')];
  const job: JobDTO = {
    id: 9401, song_id: 9401, status: 'done', position: null, source_type: 'upload', source_value: 'song.ogg', title: 'Preload fixture',
    progress: { steps: [], current: null }, original_key: null, output_key: null, result_revision: 'r1',
    transcript: null, lyric_pitch_lines: null, error_message: null, created_at: 1, has_original: true, has_pitch_vocals: false,
    options: { extract_vocals: true, extract_instruments: true, extract_lyrics: false, detect_pitch: true,
      extract_pitched_lyrics: false, mixes: [], decrowd: false, decrowd_vocals: false, dereverb: false,
      genders: false, lead_backing: false, drums: false, pitch_semitones: 0, tempo_percent: 100 },
    manifest: outputs.map(ref => ref.manifest),
    pitch: { version: 1, model: 'fixture', source_duration_s: 60, duration_s: 60, pitch_shift_semitones: 0,
      beat_grid: { model: 'synthetic-empty-beat-grid', beats: [] },
      tempo_percent: 100, timestamp_reference: 'output', pitch_reference: 'output', word_alignment: null,
      words: [], tracks: [{ label: 'vocals', notes: [] }] },
  };
  const detail: SongDetail = {
    summary: { id: job.id, title: job.title, source_type: job.source_type, source_value: job.source_value,
      created_at: job.created_at, open_count: 0, original_key: null, has_original: true, original_work_id: job.id,
      status: 'done', latest_work_id: job.id, active_work_id: null, active_work_ids: [],
      availability: { audio: true, karaoke: true, lyrics: false, pitched_lyrics: false } },
    variants: [{ pitch_semitones: 0, tempo_percent: 100, outputs, karaoke_work_id: job.id, karaoke_revision: 'r1',
      lyrics_work_id: null, lyrics_revision: null, pitched_lyrics_work_id: null, pitched_lyrics_revision: null }],
  };
  const mediaRequests: string[] = [];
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
      mediaRequests.push(path);
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      return route.fulfill({ status: range ? 206 : 200, body: bytes.subarray(start, end + 1), contentType: 'audio/ogg',
        headers: { 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}) } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('/');
  const player = page.locator('.pitch-view audio:not([hidden])');
  await expect(player).toHaveAttribute('preload', 'auto');
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.readyState)).toBeGreaterThan(0);
  expect(await player.evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(true);
  expect(mediaRequests.length).toBeGreaterThan(0);
  expect(new Set(mediaRequests)).toEqual(new Set([`/api/jobs/${job.id}/results/song`]));
  await expect(page.locator('#song-audio audio[preload="auto"]')).toHaveCount(0);
});
