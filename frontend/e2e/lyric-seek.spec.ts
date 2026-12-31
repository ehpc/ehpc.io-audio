import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './auth-fixture';
import type { JobDTO, SongDetail, SongOutputRef } from '../src/api';

test('lyric timestamps seek the correct native source clock without starting playback', async ({ page }) => {
  const bytes = await readFile(resolve(process.env.E2E_FIXTURE_DIR!, 'tone-fixture.wav'));
  const output: SongOutputRef = { identity: 'vocals', label: 'vocals', display_name: 'vocals', work_id: 9402, revision: 'r1',
    manifest: { label: 'vocals', filename: 'vocals.wav', download_name: 'vocals.wav', duration_s: 8, size_bytes: bytes.length } };
  const job: JobDTO = {
    id: 9402, song_id: 9402, status: 'done', position: null, source_type: 'upload', source_value: 'tone.wav', title: 'Seek fixture',
    progress: { steps: [], current: null }, original_key: null, output_key: null, result_revision: 'r1',
    transcript: { segments: [], sections: [], language: 'en', status: 'recognized', timestamp_reference: 'original', structure_model: null, presentation_lines: [], timestamped_text: '[00:05] Original\n[??:??] Unknown\n' },
    pitched_lyrics: [{ label: 'vocals', text: '        C4\n[00:04] Output\n[??:??] Unknown\n', wide_characters: '' }],
    lyric_pitch_lines: null, error_message: null, created_at: 1, has_original: true, has_pitch_vocals: false,
    options: { extract_vocals: true, extract_instruments: false, extract_lyrics: true, detect_pitch: true,
      extract_pitched_lyrics: true, mixes: [], decrowd: false, decrowd_vocals: false, dereverb: false,
      genders: false, lead_backing: false, drums: false, pitch_semitones: 0, tempo_percent: 125 },
    manifest: [output.manifest],
    pitch: { version: 1, model: 'fixture', source_duration_s: 8, duration_s: 6.4, pitch_shift_semitones: 0,
      beat_grid: { model: 'synthetic-empty-beat-grid', beats: [] },
      tempo_percent: 125, timestamp_reference: 'output', pitch_reference: 'output', word_alignment: null, words: [],
      tracks: [{ label: 'vocals', notes: [{ start_s: 0, end_s: 6, midi: 60, frequency_hz: 261.6, note: 'C4', cents: 0, confidence: 1, word_indices: [] }] }] },
  };
  const lyricsJob = { ...job, id: 9403, result_revision: 'lyrics' };
  const detail: SongDetail = { summary: { id: job.id, title: job.title, source_type: job.source_type, source_value: job.source_value, created_at: job.created_at,
    open_count: 0, original_key: null, has_original: true, original_work_id: job.id, status: 'done', latest_work_id: lyricsJob.id,
    active_work_id: null, active_work_ids: [], availability: { audio: true, karaoke: true, lyrics: true, pitched_lyrics: true } },
    variants: [{ pitch_semitones: 0, tempo_percent: 125, outputs: [output], karaoke_work_id: job.id, karaoke_revision: 'r1',
      lyrics_work_id: lyricsJob.id, lyrics_revision: 'lyrics', pitched_lyrics_work_id: lyricsJob.id, pitched_lyrics_revision: 'lyrics' }] };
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
    if (path === `/api/jobs/${lyricsJob.id}`) return route.fulfill({ json: lyricsJob });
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
  const player = page.locator('.pitch-view audio:not([hidden])');
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.readyState)).toBeGreaterThan(0);
  const pitched = page.getByRole('region', { name: 'Aligned pitch and lyric text' });
  await expect(pitched).toContainText('[??:??] Unknown');
  await expect(pitched.getByRole('button', { name: /\[\?\?:\?\?\]/ })).toHaveCount(0);
  const timestamp = pitched.getByRole('button', { name: '[00:04] — go to karaoke' });
  await timestamp.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#song-karaoke')).toBeFocused();
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeCloseTo(5, 1);
  expect(await player.evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(true);
  await page.getByRole('button', { name: '[00:05] — go to karaoke' }).click();
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeCloseTo(5, 1);
  expect(await player.evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(true);
});
