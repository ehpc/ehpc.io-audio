import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { authenticateOutsider, test } from './auth-fixture';
import { jobLabel, lyricsJsonDownloadUrl, pitchDownloadUrl, pitchVocalsUrl, playbackUrl, resultUrl, type JobDTO, type SongDetail, type SubmitResult } from '../src/api';

const SOURCE_SHA256 = '0d277de969ce02959923ec32fd94897a6791cf183fd954198d5e02166e36fb04';

async function completedPitch(page: Page, submission: SubmitResult, pitch: number, tempo: number) {
  if (submission.work_id !== null) {
    await expect.poll(async () => {
      const response = await page.request.get(`/api/jobs/${submission.work_id}`, { headers: { Connection: 'close' } });
      expect(response.ok()).toBe(true);
      const work = await response.json() as JobDTO;
      if (work.status === 'failed') throw new Error(work.error_message ?? 'Pitch job failed');
      return work.status;
    }, { timeout: 25 * 60 * 1000, intervals: [500, 2000, 5000] }).toBe('done');
  }
  const response = await page.request.get(`/api/songs/${submission.song_id}`);
  expect(response.ok()).toBe(true);
  const detail = await response.json() as SongDetail;
  const variant = detail.variants.find(item => item.pitch_semitones === pitch && item.tempo_percent === tempo);
  expect(variant?.karaoke_work_id).not.toBeNull();
  expect(variant?.karaoke_work_id).toBeDefined();
  const id = variant!.karaoke_work_id!;
  const workResponse = await page.request.get(`/api/jobs/${id}`);
  expect(workResponse.ok()).toBe(true);
  const job = await workResponse.json() as JobDTO;
  expect(job.result_revision ?? null).toBe(variant!.karaoke_revision);
  return { detail, variant: variant!, id, job };
}

test('real full-song per-stem notes and sung words seek, zoom, persist and stay private on desktop and mobile', async ({ page, browser }, info) => {
  test.setTimeout(45 * 60 * 1000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const source = await readFile(resolve(process.env.E2E_REPO_ROOT!, 'tests/fixtures/auld-lang-syne-full.ogg'));
  expect(createHash('sha256').update(source).digest('hex')).toBe(SOURCE_SHA256);
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload audio', exact: true }).click();
  const keyResponse = page.waitForResponse(response => response.url().endsWith('/api/key-analysis'));
  await page.getByLabel('Audio file', { exact: true }).setInputFiles({ name: 'auld-lang-syne-full.ogg', mimeType: 'audio/ogg', buffer: source });
  expect((await keyResponse).ok()).toBe(true);
  await page.getByRole('checkbox', { name: 'Karaoke with pitches', exact: true }).check();
  await expect(page.getByRole('checkbox', { name: 'Extract lyrics', exact: true })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Extract vocals', exact: true })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Extract instruments', exact: true })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Split drums, bass & other instruments', exact: true })).toBeChecked();
  await page.getByRole('checkbox', { name: 'Split lead & backing vocals', exact: true }).check();
  await page.getByLabel('Pitch shift (semitones)', { exact: true }).fill('1.25');
  await page.getByLabel('Tempo (% of original)', { exact: true }).fill('125');
  const submitted = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Process audio', exact: true }).click();
  const submission = await (await submitted).json() as SubmitResult;
  const { detail, variant, id, job } = await completedPitch(page, submission, 1.25, 125);
  expect(detail.summary.original_work_id).not.toBeNull();
  const analysis = job!.pitch!;
  expect(analysis.tracks.map(track => track.label)).toEqual(['vocals', 'lead', 'backing', 'bass']);
  expect(analysis.source_duration_s).toBeGreaterThan(141);
  expect(analysis.source_duration_s).toBeLessThan(142);
  expect(analysis.duration_s).toBeCloseTo(analysis.source_duration_s / 1.25, 5);
  expect(analysis.pitch_shift_semitones).toBe(1.25);
  expect(analysis.timestamp_reference).toBe('output');
  const recognizedWords = analysis.words.map(word => word.text.toLocaleLowerCase()).join(' ');
  expect(recognizedWords).toContain('acquaintance be forgot');
  expect(recognizedWords).toContain('cup of kindness');
  expect(job!.transcript!.timestamp_reference).toBe('original');
  expect(job!.transcript!.reference).not.toBeNull();
  expect(job!.transcript!.words![0].start_s / 1.25).toBeCloseTo(analysis.words[0].start_s, 6);
  expect(variant.outputs.map(entry => entry.identity)).toEqual(expect.arrayContaining(['song', 'vocals', 'lead', 'backing', 'instruments', 'drums', 'bass', 'other-instruments', 'mix:drums,vocals']));
  if (detail.variants.filter(item => item.karaoke_work_id !== null).length > 1) {
    await page.getByLabel('Karaoke version', { exact: true }).selectOption('1.25:125');
  }
  const view = page.getByRole('region', { name: 'Karaoke with pitches', exact: true });
  await expect(view).toBeVisible();
  await expect(view.locator('.pitch-note')).toHaveCount(analysis.tracks[0].notes.length);
  await expect(view.locator('.pitch-note text').first()).toHaveText(analysis.tracks[0].notes[0].note);
  const acquaintanceIndex = analysis.words.findIndex(word => word.text.toLocaleLowerCase() === 'acquaintance');
  const noteIndex = analysis.tracks[0].notes.findIndex(note => note.word_indices.includes(acquaintanceIndex));
  const note = analysis.tracks[0].notes[noteIndex];
  const rectangle = view.locator('.pitch-note').nth(noteIndex);
  await rectangle.scrollIntoViewIfNeeded();
  await rectangle.click();
  const player = view.locator('audio:not([hidden])');
  await expect.poll(() => player.evaluate(element => (element as HTMLAudioElement).currentTime)).toBeCloseTo(note.start_s, 1);
  await player.evaluate(element => (element as HTMLAudioElement).play());
  await expect.poll(() => player.evaluate(element => (element as HTMLAudioElement).currentTime)).toBeGreaterThan(note.start_s + 0.3);
  await expect(view.locator('.pitch-selection')).toContainText(note.note);
  const playhead = Number(await view.locator('.pitch-playhead').getAttribute('x1')) / 100;
  expect(Math.abs(playhead - await player.evaluate(element => (element as HTMLAudioElement).currentTime))).toBeLessThan(0.6);
  // The new native player participates in the central playback guard too.
  const original = page.getByRole('link', { name: 'Download original', exact: true }).locator('..').locator('audio');
  await original.evaluate(element => (element as HTMLAudioElement).play());
  await expect.poll(() => player.evaluate(element => (element as HTMLAudioElement).paused)).toBe(true);
  await original.evaluate(element => (element as HTMLAudioElement).pause());

  const wordIndex = analysis.words.findIndex((_, index) => analysis.tracks[0].notes.filter(item => item.word_indices.includes(index)).length >= 2);
  expect(wordIndex).toBeGreaterThanOrEqual(0);
  const word = view.locator('.pitch-word').nth(wordIndex);
  await word.scrollIntoViewIfNeeded();
  await word.click();
  const linkedCount = analysis.tracks[0].notes.filter(item => item.word_indices.includes(wordIndex)).length;
  await expect(view.locator('.pitch-note-selected')).toHaveCount(linkedCount);
  await expect(view.locator('.pitch-selection')).toContainText(analysis.words[wordIndex].text);
  const selectedBackgroundUrl = await player.getAttribute('src');
  await view.getByLabel('Pitch vocal stem', { exact: true }).selectOption('lead');
  await expect(view.locator('.pitch-note')).toHaveCount(analysis.tracks[1].notes.length);
  await expect(player).toHaveAttribute('src', selectedBackgroundUrl!);
  const leadRef = variant.outputs.find(output => output.identity === 'lead')!;
  const leadBackground = view.getByRole('group', { name: 'Pitch background audio' }).getByRole('button', { name: leadRef.display_name, exact: true });
  await leadBackground.click();
  await expect(leadBackground).toHaveAttribute('aria-pressed', 'true');
  await expect(player).toHaveAttribute('src', playbackUrl(resultUrl(leadRef.work_id, leadRef.label, leadRef.revision)));
  await expect(view.locator('.pitch-note')).toHaveCount(analysis.tracks[1].notes.length);
  await expect.poll(() => player.evaluate(element => (element as HTMLAudioElement).paused)).toBe(true);
  await player.evaluate(element => (element as HTMLAudioElement).play());
  const leadStartedAt = await player.evaluate(element => (element as HTMLAudioElement).currentTime);
  await expect.poll(() => player.evaluate(element => (element as HTMLAudioElement).currentTime)).toBeGreaterThan(leadStartedAt + 0.2);
  await player.evaluate(element => (element as HTMLAudioElement).pause());
  await view.screenshot({ path: info.outputPath('pitch-desktop.png') });
  const downloaded = await page.request.get(pitchDownloadUrl(id, variant.karaoke_revision));
  expect(await downloaded.json()).toEqual(analysis);
  const originalResponse = await page.request.get(`/api/jobs/${detail.summary.original_work_id}/original`);
  expect(createHash('sha256').update(await originalResponse.body()).digest('hex')).toBe(SOURCE_SHA256);
  const lyricsJson = await page.request.get(lyricsJsonDownloadUrl(id, variant.karaoke_revision));
  expect(await lyricsJson.json()).toEqual(job!.transcript);
  const storageState = await page.context().storageState();
  const mobile = await browser.newContext({ storageState, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  const mobilePage = await mobile.newPage();
  await mobilePage.goto(process.env.E2E_BASE_URL!);
  await mobilePage.getByRole('button', { name: /^Library/ }).click();
  await mobilePage.getByRole('dialog', { name: 'Library', exact: true }).getByRole('button', { name: jobLabel(detail.summary), exact: true }).click();
  if (detail.variants.filter(item => item.karaoke_work_id !== null).length > 1) {
    await mobilePage.getByLabel('Karaoke version', { exact: true }).selectOption('1.25:125');
  }
  const mobileView = mobilePage.getByRole('region', { name: 'Karaoke with pitches', exact: true });
  await expect(mobileView).toBeVisible();
  // Compare against the configured device width, not an overflow-expanded innerWidth.
  expect(await mobilePage.evaluate(() => window.innerWidth)).toBe(mobilePage.viewportSize()!.width);
  expect(await mobilePage.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(mobilePage.viewportSize()!.width);
  const scroll = mobileView.getByRole('region', { name: 'Scrollable vocal melody timeline', exact: true });
  expect(await scroll.evaluate(element => element.scrollWidth > element.clientWidth * 10)).toBe(true);
  await scroll.evaluate(element => { element.scrollLeft = 1000; });
  await expect.poll(() => scroll.evaluate(element => element.scrollLeft)).toBeGreaterThan(500);
  const widthBefore = await mobileView.locator('.pitch-canvas').evaluate(element => element.clientWidth);
  await mobileView.getByRole('button', { name: 'Zoom in melody' }).click();
  expect(await mobileView.locator('.pitch-canvas').evaluate(element => element.clientWidth)).toBeGreaterThan(widthBefore);
  expect(await mobilePage.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(mobilePage.viewportSize()!.width);
  await mobileView.screenshot({ path: info.outputPath('pitch-mobile.png') });
  await mobileView.getByRole('slider', { name: 'Melody zoom', exact: true }).press('End');
  await expect(mobileView.getByRole('slider', { name: 'Melody zoom', exact: true })).toHaveValue('640');
  expect(await mobilePage.evaluate(() => window.innerWidth)).toBe(mobilePage.viewportSize()!.width);
  const shortestIndex = analysis.tracks[0].notes.reduce((best, item, index, all) =>
    item.word_indices.includes(acquaintanceIndex) && item.end_s - item.start_s < all[best].end_s - all[best].start_s ? index : best, noteIndex);
  const shortNote = analysis.tracks[0].notes[shortestIndex];
  const shortRectangle = mobileView.locator('.pitch-note').nth(shortestIndex);
  await shortRectangle.scrollIntoViewIfNeeded();
  await shortRectangle.click();
  await expect(mobileView.locator('.pitch-selection')).toContainText(shortNote.note);
  const shortGeometry = await shortRectangle.evaluate(element => ({
    rectangle: element.querySelector('rect')!.getBBox().width,
    label: element.querySelector('text')!.getComputedTextLength(),
    fontSize: getComputedStyle(element.querySelector('text')!).fontSize,
  }));
  expect(shortGeometry.rectangle).toBeGreaterThanOrEqual(shortGeometry.label + 2);
  const nearestTick = Math.round(shortNote.start_s * 4) / 4;
  const rulerLabel = `${Math.floor(nearestTick / 60)}:${(nearestTick % 60).toFixed(2).padStart(5, '0')}`;
  await scroll.scrollIntoViewIfNeeded();
  await expect(mobileView.locator('.pitch-ruler').getByText(rulerLabel, { exact: true })).toBeInViewport();
  expect(await mobilePage.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(mobilePage.viewportSize()!.width);
  await mobileView.screenshot({ path: info.outputPath('pitch-mobile-short-note-zoom.png') });
  await mobilePage.reload();
  await mobilePage.getByRole('button', { name: /^Library/ }).click();
  const history = mobilePage.getByRole('dialog', { name: 'Library', exact: true }).getByRole('region', { name: 'History', exact: true });
  const historyDateTime = await mobilePage.evaluate(createdAt => new Date(createdAt * 1000).toISOString(), detail.summary.created_at);
  const historyCard = history.getByRole('listitem')
    .filter({ has: mobilePage.getByRole('button', { name: `Delete ${jobLabel(detail.summary)}`, exact: true }) })
    .filter({ has: mobilePage.locator(`time[datetime="${historyDateTime}"]`) });
  await expect(historyCard.getByRole('button', { name: jobLabel(detail.summary), exact: true })).toBeVisible();
  await historyCard.getByRole('button', { name: jobLabel(detail.summary), exact: true }).click();
  await expect(mobilePage.getByRole('region', { name: 'Karaoke with pitches', exact: true })).toBeVisible();
  const foreign = await browser.newContext();
  await authenticateOutsider(foreign);
  const outsider = await foreign.newPage();
  await outsider.goto(process.env.E2E_BASE_URL!);
  expect((await outsider.request.get(`/api/jobs/${id}/pitch`)).status()).toBe(404);
  expect((await outsider.request.get(`/api/songs/${detail.summary.id}`)).status()).toBe(404);
  await foreign.close();
  await mobile.close();
  await writeFile(info.outputPath('pitch-proof.json'), JSON.stringify({ source_sha256: SOURCE_SHA256, job, linked_word: { text: analysis.words[wordIndex].text, notes: linkedCount }, shortest_word_note: { note: shortNote, zoom_px_per_second: 640, geometry: shortGeometry, visible_ruler_label: rulerLabel }, screenshots: ['pitch-desktop.png', 'pitch-mobile.png', 'pitch-mobile-short-note-zoom.png'] }, null, 2));
});

test('API pitch analysis publishes drums and vocals mix while retaining recoverable private vocals', async ({ page, browser }, info) => {
  test.setTimeout(25 * 60 * 1000);
  let analysisPostCount = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/jobs') {
      analysisPostCount += 1;
    }
  });
  const sourcePath = resolve(process.env.E2E_REPO_ROOT!, 'tests/fixtures/auld-lang-syne-30s.flac');
  const source = await readFile(sourcePath);
  const sourceMetadata = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', sourcePath,
  ], { encoding: 'utf8', timeout: 10_000 }));
  const sourceDuration = Number(sourceMetadata.format.duration);
  expect(Number.isFinite(sourceDuration)).toBe(true);
  await page.goto('/');
  // The form exposes more output choices; exercise the independent API request
  // and the cached private vocal prerequisite without a public vocal download.
  const submission = await page.evaluate(async bytes => {
    const form = new FormData();
    form.append('file', new File([new Uint8Array(bytes)], 'sung-excerpt.flac', { type: 'audio/flac' }));
    form.append('detect_pitch', 'true');
    const response = await fetch('/api/jobs', { method: 'POST', body: form, credentials: 'include' });
    if (!response.ok) throw new Error(`Pitch-only API submission failed: ${response.status}`);
    return await response.json() as SubmitResult;
  }, [...source]);
  const { detail, variant, id, job } = await completedPitch(page, submission, 0, 100);
  expect(detail.summary.original_work_id).not.toBeNull();
  const mix = variant.outputs.find(output => output.identity === 'mix:drums,vocals');
  expect(mix).toBeDefined();
  expect(job!.transcript).toBeNull();
  expect(job!.pitch!.tracks.map(track => track.label)).toEqual(['vocals', 'bass']);
  expect(job!.pitch!.tracks[0].notes.some(note => note.start_s < 4.5 && note.end_s > 2.5)).toBe(true);
  expect(job!.pitch!.word_alignment).toBeNull();
  await page.reload();
  await page.getByRole('region', { name: 'History', exact: true }).getByRole('listitem')
    .filter({ has: page.locator(`time[datetime="${new Date(detail.summary.created_at * 1000).toISOString()}"]`) })
    .getByRole('button', { name: jobLabel(detail.summary), exact: true }).click();
  if (detail.variants.filter(item => item.karaoke_work_id !== null).length > 1) {
    await page.getByLabel('Karaoke version', { exact: true }).selectOption('0:100');
  }
  const view = page.getByRole('region', { name: 'Karaoke with pitches', exact: true });
  await expect(view.getByRole('group', { name: 'Pitch background audio' }).getByRole('button', { name: 'Full song' })).toHaveAttribute('aria-pressed', 'true');
  expect((await page.request.get(`/api/jobs/${id}/results/vocals`)).status()).toBe(404);
  expect((await page.request.get(`/api/jobs/${id}/results/drums`)).status()).toBe(404);
  const mixResponse = await page.request.get(resultUrl(mix!.work_id, mix!.label, mix!.revision));
  expect(mixResponse.status()).toBe(200);
  expect(mixResponse.headers()['content-type']).toContain('audio/mpeg');
  const mixPath = info.outputPath('drums-vocals.mp3');
  await writeFile(mixPath, await mixResponse.body());
  const mixMetadata = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_name', '-of', 'json', mixPath,
  ], { encoding: 'utf8', timeout: 10_000 }));
  expect(mixMetadata.streams[0].codec_name).toBe('mp3');
  expect(Math.abs(Number(mixMetadata.format.duration) - sourceDuration)).toBeLessThan(0.1);
  const mixButton = view.getByRole('group', { name: 'Pitch background audio' }).getByRole('button', { name: mix!.label === 'drums-vocals' ? /^Drums \+ Vocals/ : mix!.display_name, exact: mix!.label !== 'drums-vocals' });
  await expect(mixButton).toBeEnabled();
  await mixButton.click();
  await expect(mixButton).toHaveAttribute('aria-pressed', 'true');
  const mixPlayer = view.locator('audio:not([hidden])');
  await expect(mixPlayer).toHaveAttribute('src', playbackUrl(resultUrl(mix!.work_id, mix!.label, mix!.revision)));
  await expect.poll(() => mixPlayer.evaluate(element => (element as HTMLAudioElement).paused && (element as HTMLAudioElement).duration > 20)).toBe(true);
  await mixPlayer.evaluate(element => (element as HTMLAudioElement).play());
  await expect.poll(() => mixPlayer.evaluate(element => (element as HTMLAudioElement).currentTime)).toBeGreaterThan(0.2);
  await mixPlayer.evaluate(element => (element as HTMLAudioElement).pause());
  const songButton = view.getByRole('group', { name: 'Pitch background audio' }).getByRole('button', { name: 'Full song' });
  await songButton.click();
  await expect(songButton).toHaveAttribute('aria-pressed', 'true');
  const original = await page.request.get(`/api/jobs/${detail.summary.original_work_id}/original`);
  expect(await original.body()).toEqual(source);
  expect(analysisPostCount).toBe(1);
  expect(job!.has_pitch_vocals).toBe(true);
  const modalCallId = () => JSON.parse(execFileSync('uv', [
    'run', 'python', '-c',
    'import json,sqlite3,sys; db=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro", uri=True); print(json.dumps(db.execute("SELECT modal_call_id FROM jobs WHERE id=?", (int(sys.argv[2]),)).fetchone()[0]))',
    resolve(process.env.E2E_DATA_DIR!, 'jobs.db'), String(id),
  ], { cwd: process.env.E2E_REPO_ROOT!, encoding: 'utf8' })) as string | null;
  const originalCallId = modalCallId();
  const originalPitch = await (await page.request.get(pitchDownloadUrl(id, variant.karaoke_revision))).json();
  const privateReference = await page.request.get(pitchVocalsUrl(id, variant.karaoke_revision));
  expect(privateReference.status()).toBe(200);
  expect(privateReference.headers()['content-type']).toContain('audio/mpeg');

  await rm(resolve(
    process.env.E2E_DATA_DIR!,
    'results',
    String(id),
    ...(job.result_revision ? ['generations', job.result_revision] : []),
    '.pitch-vocals.mp3',
  ));
  expect((await page.request.get(pitchVocalsUrl(id, variant.karaoke_revision))).status()).toBe(404);
  await page.reload();
  await page.getByRole('region', { name: 'History', exact: true }).getByRole('listitem')
    .filter({ has: page.locator(`time[datetime="${new Date(detail.summary.created_at * 1000).toISOString()}"]`) })
    .getByRole('button', { name: jobLabel(detail.summary), exact: true }).click();
  if (detail.variants.filter(item => item.karaoke_work_id !== null).length > 1) {
    await page.getByLabel('Karaoke version', { exact: true }).selectOption('0:100');
  }
  const recoveredView = page.getByRole('region', { name: 'Karaoke with pitches', exact: true });
  await expect(recoveredView).toBeVisible();
  await expect(recoveredView.getByRole('button', { name: 'Recover cached vocals', exact: true })).toBeVisible();

  const recovery = page.waitForResponse(response =>
    response.url().endsWith(`/api/jobs/${id}/pitch-reference/vocals`)
      && response.request().method() === 'POST',
    { timeout: 120_000 },
  );
  await recoveredView.getByRole('button', { name: 'Recover cached vocals', exact: true }).click();
  expect((await recovery).status()).toBe(204);
  await expect(recoveredView.getByRole('group', { name: 'Pitch background audio' }).getByRole('button', { name: 'Just vocals' })).toHaveAttribute('aria-pressed', 'true');
  expect((await page.request.get(pitchVocalsUrl(id, variant.karaoke_revision))).status()).toBe(200);
  const recoveredPlayer = recoveredView.locator('audio:not([hidden])');
  await expect(recoveredPlayer).toHaveAttribute('src', playbackUrl(pitchVocalsUrl(id, variant.karaoke_revision)));
  await expect.poll(() => recoveredPlayer.evaluate(element => (element as HTMLAudioElement).paused)).toBe(true);
  await recoveredPlayer.evaluate(element => (element as HTMLAudioElement).play());
  await expect.poll(() => recoveredPlayer.evaluate(element => {
    const audio = element as HTMLAudioElement;
    return audio.readyState >= 1 && audio.duration > 20 && audio.seekable.length > 0 && audio.currentTime > 0.2;
  })).toBe(true);
  await recoveredPlayer.evaluate(element => (element as HTMLAudioElement).pause());
  await expect.poll(() => recoveredPlayer.evaluate(element => (element as HTMLAudioElement).paused)).toBe(true);
  await recoveredPlayer.evaluate(element => { (element as HTMLAudioElement).currentTime = 1; });
  await expect.poll(() => recoveredPlayer.evaluate(element => (element as HTMLAudioElement).currentTime)).toBeGreaterThan(0.8);

  const recoveredJob = await (await page.request.get(`/api/jobs/${id}`)).json() as JobDTO;
  expect(recoveredJob.id).toBe(id);
  expect(recoveredJob.has_pitch_vocals).toBe(true);
  expect(recoveredJob.pitch).toEqual(job!.pitch);
  expect(recoveredJob.manifest).toEqual(job!.manifest);
  expect(await (await page.request.get(pitchDownloadUrl(id, variant.karaoke_revision))).json()).toEqual(originalPitch);
  expect((await page.request.get(`/api/jobs/${id}/results/vocals`)).status()).toBe(404);
  expect((await page.request.get(`/api/jobs/${id}/results/drums`)).status()).toBe(404);
  expect((await page.request.get(resultUrl(mix!.work_id, mix!.label, mix!.revision))).status()).toBe(200);
  expect(analysisPostCount).toBe(1);
  expect(modalCallId()).toBe(originalCallId);

  const foreign = await browser.newContext();
  await authenticateOutsider(foreign);
  expect((await foreign.request.get(resultUrl(mix!.work_id, mix!.label, mix!.revision))).status()).toBe(404);
  expect((await foreign.request.get(`/api/jobs/${id}/pitch-reference/vocals`)).status()).toBe(404);
  await foreign.close();
});

