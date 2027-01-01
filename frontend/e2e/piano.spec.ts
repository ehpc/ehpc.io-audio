import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { transform } from 'esbuild';
import { test } from './auth-fixture';
import { PIANO_WHITE_WIDTH } from '../src/lib/pianoLayout';

test.use({ hasTouch: true });

const seed = String.raw`
import json,os,subprocess,sys
from pathlib import Path
from backend import config,db
from backend.pitch_reference import persist_pitch_vocals
from backend.queue import _persist_results
from separator.pitch import pitch_from_json,pitch_to_json
from separator.stems import StemResult
assert config.QUEUE_CONCURRENCY == 0
assert config.DATA_DIR.resolve() == Path(os.environ['E2E_DATA_DIR']).resolve()
job=db.get_job(int(sys.argv[1]))
source=(config.UPLOADS_DIR / str(job.id) / job.source_value).read_bytes()
converted=subprocess.run(['ffmpeg','-hide_banner','-loglevel','error','-i','pipe:0','-t','20','-codec:a','libmp3lame','-f','mp3','pipe:1'],input=source,capture_output=True,check=True).stdout
persist_pitch_vocals(job,converted)
fixture=json.load(sys.stdin)
manifest=_persist_results(job,{'drums-bass-vocals': StemResult(converted, 20)} if fixture.get('three_stem') else {})
db.mark_done(job.id,manifest,None,pitch_to_json(pitch_from_json(json.dumps(fixture['pitch']))))
`;

for (const width of [390, 1440]) {
  test(`piano follows playback and accepts a held pointer at ${width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(() => {
      const contexts: AudioContext[] = [];
      Object.defineProperty(window, '__pianoContexts', { value: contexts });
      const NativeAudioContext = window.AudioContext;
      window.AudioContext = class extends NativeAudioContext {
        private monitor: AnalyserNode;
        constructor() {
          super();
          contexts.push(this);
          this.monitor = this.createAnalyser();
          this.monitor.fftSize = 2048;
          const silence = super.createGain();
          silence.gain.value = 0;
          this.monitor.connect(silence).connect(this.destination);
          Object.defineProperty(window, '__pianoMonitor', { value: this.monitor, configurable: true });
        }
        createGain(): GainNode {
          const gain = super.createGain();
          const connect = gain.connect.bind(gain);
          gain.connect = ((destination: AudioNode, ...ports: number[]) => {
            if (destination === this.destination && this.monitor) connect(this.monitor);
            return Reflect.apply(connect, gain, [destination, ...ports]);
          }) as typeof gain.connect;
          return gain;
        }
      };
    });
    await page.goto('/');
    const root = process.env.E2E_REPO_ROOT!;
    const source = await readFile(resolve(root, 'tests/fixtures/auld-lang-syne-full.ogg'));
    const fixture = JSON.parse(await readFile(resolve(root, 'frontend/e2e/fixtures/pitch-visual-window.json'), 'utf8'));
    fixture.pitch.tracks[0].notes = [
      { ...fixture.pitch.tracks[0].notes[0], start_s: 1, end_s: 4, midi: 60, note: 'C4' },
      { ...fixture.pitch.tracks[0].notes[0], start_s: 5, end_s: 8, midi: 84, note: 'C6' },
    ];
    fixture.pitch.tracks = [fixture.pitch.tracks[0]];
    const response = await page.request.post('/api/jobs', { headers: { Origin: process.env.E2E_BASE_URL! }, multipart: {
      file: { name: 'voice.ogg', mimeType: 'audio/ogg', buffer: Buffer.concat([source, randomBytes(16)]) }, detect_pitch: 'true', pitch_semitones: '1.25', tempo_percent: '125',
    } });
    expect(response.ok()).toBe(true);
    const id = (await response.json()).work_id as number;
    execFileSync('uv', ['run', 'python', '-c', seed, String(id)], { cwd: root, input: JSON.stringify(fixture), env: { ...process.env, UV_NO_SYNC: '1', DATA_DIR: process.env.E2E_DATA_DIR! } });
    await page.reload();
    const piano = page.getByRole('region', { name: 'Piano keyboard' });
    await expect(piano).toBeVisible();
    if (process.env.E2E_PIANO_SCREENSHOTS) {
      await piano.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${process.env.E2E_PIANO_SCREENSHOTS}/wide-${width}.png` });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(piano.getByRole('slider')).toHaveCount(0);
    const audio = page.getByRole('region', { name: 'Karaoke with pitches', exact: true }).locator('audio:not([hidden])');
    await audio.evaluate((element: HTMLAudioElement) => { element.volume = 0.37; });
    expect(await page.evaluate(() => (window as unknown as { __pianoContexts: AudioContext[] }).__pianoContexts.length)).toBe(0);
    const key = piano.getByRole('button', { name: 'Piano C4', exact: true });
    await key.scrollIntoViewIfNeeded();
    const box = (await key.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height - 8);
    await page.mouse.down();
    await expect(key).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __pianoContexts: AudioContext[] }).__pianoContexts[0]?.state)).toBe('running');
    const level = () => page.evaluate(() => {
      const analyser = (window as unknown as { __pianoMonitor: AnalyserNode }).__pianoMonitor;
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
    });
    // At the unchanged default level the held note sustains independently of backing audio.
    await page.waitForTimeout(450);
    await expect.poll(level).toBeGreaterThan(0.019);
    await expect.poll(level).toBeLessThan(0.029);
    expect(await audio.evaluate((element: HTMLAudioElement) => element.volume)).toBeCloseTo(0.37);
    await page.mouse.up();
    await expect(key).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(level).toBeLessThan(0.0001);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __pianoContexts: AudioContext[] }).__pianoContexts[0]?.state)).toBe('suspended');
    await key.scrollIntoViewIfNeeded();
    const again = (await key.boundingBox())!;
    await page.mouse.move(again.x + again.width / 2, again.y + again.height - 8);
    await page.mouse.down();
    await expect(key).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __pianoContexts: AudioContext[] }).__pianoContexts[0]?.state)).toBe('running');
    await expect.poll(level).toBeGreaterThan(0.002);
    await page.mouse.up();
    await expect(key).toHaveAttribute('aria-pressed', 'false');
    if (width === 390) {
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height - 8);
      await expect(key).toHaveAttribute('aria-pressed', 'false');
      const scroll = piano.locator('.piano-scroll');
      const bounds = (await scroll.boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      const point = (x: number) => ({ x, y: bounds.y + bounds.height - 15, id: 1 });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(bounds.x + bounds.width - 30)] });
      for (let x = bounds.x + bounds.width - 60; x > bounds.x + 35; x -= 30)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(x)] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect.poll(() => scroll.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
      await cdp.detach();
      await key.scrollIntoViewIfNeeded();
    }
    await key.focus();
    await page.keyboard.down('Space');
    await expect(key).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.up('Space');
    await expect(key).toHaveAttribute('aria-pressed', 'false');
    await audio.evaluate(async (element: HTMLAudioElement) => { element.currentTime = 1.2; await element.play(); });
    await expect(key).toHaveAttribute('aria-pressed', 'true');
    await audio.evaluate((element: HTMLAudioElement) => element.pause());
    await expect(key).toHaveAttribute('aria-pressed', 'false');
    const high = piano.getByRole('button', { name: 'Piano C6', exact: true });
    await audio.evaluate(async (element: HTMLAudioElement) => { element.currentTime = 5.2; await element.play(); });
    await expect(high).toHaveAttribute('aria-pressed', 'true');
    const visible = await high.evaluate(element => {
      const key = element.getBoundingClientRect();
      const viewport = element.closest('.piano-scroll')!.getBoundingClientRect();
      return key.left >= viewport.left && key.right <= viewport.right;
    });
    expect(visible).toBe(true);
    if (width === 390) {
      const scroll = piano.locator('.piano-scroll');
      const before = await scroll.evaluate(element => element.scrollLeft);
      const highBox = (await high.boundingBox())!;
      await page.mouse.move(highBox.x + highBox.width / 2, highBox.y + highBox.height - 8);
      await page.mouse.down();
      await audio.evaluate((element: HTMLAudioElement) => { element.currentTime = 1.2; });
      await expect(key).toHaveAttribute('aria-pressed', 'true');
      expect(await scroll.evaluate(element => element.scrollLeft)).toBe(before);
      await page.mouse.up();
      await expect.poll(() => scroll.evaluate(element => element.scrollLeft)).toBeLessThan(before);
    }
    await audio.evaluate((element: HTMLAudioElement) => element.pause());
    if (width === 1440) {
      await page.evaluate(async () => { await (window as unknown as { __pianoContexts: AudioContext[] }).__pianoContexts[0].close(); });
      await high.scrollIntoViewIfNeeded();
      const highBox = (await high.boundingBox())!;
      await page.mouse.move(highBox.x + highBox.width / 2, highBox.y + highBox.height - 8);
      await page.mouse.down();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __pianoContexts: AudioContext[] }).__pianoContexts[1]?.state)).toBe('running');
      await expect.poll(level).toBeGreaterThan(0.002);
      await page.mouse.up();
      await expect(high).toHaveAttribute('aria-pressed', 'false');
      await high.focus();
      await page.keyboard.down('Space');
      await expect(high).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('button', { name: 'Start another job' }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __pianoContexts: AudioContext[] }).__pianoContexts[1]?.state)).toBe('closed');
    }
    expect(await page.evaluate(() => (window as unknown as { __pianoContexts: AudioContext[] }).__pianoContexts.length)).toBe(width === 1440 ? 2 : 1);
  });
}

for (const width of [390, 1440]) {
  test(`detected beat grid and three-stem backing follow the output clock at ${width}px`, async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(() => {
      const NativeAudioContext = window.AudioContext;
      const gains: GainNode[] = [];
      Object.defineProperty(window, '__rhythmGains', { value: gains });
      window.AudioContext = class extends NativeAudioContext {
        override createGain() { const gain = super.createGain(); gains.push(gain); return gain; }
      };
    });
    await page.goto('/');
    const root = process.env.E2E_REPO_ROOT!;
    const source = await readFile(resolve(root, 'tests/fixtures/auld-lang-syne-full.ogg'));
    const fixture = JSON.parse(await readFile(resolve(root, 'frontend/e2e/fixtures/pitch-visual-window.json'), 'utf8'));
    fixture.three_stem = true;
    fixture.pitch.beat_grid = { model: 'fixture', beats: [1, 1.7, 2.4, 3.1, 3.8, 4.5, 5.2, 5.9, 6.6].map(time_s => ({
      time_s, is_downbeat: time_s === 1 || time_s === 3.8 || time_s === 5.9, confidence: null,
    })) };
    fixture.pitch.tracks[0].notes = [
      { ...fixture.pitch.tracks[0].notes[0], start_s: 1, end_s: 4, midi: 60, note: 'C4' },
      { ...fixture.pitch.tracks[0].notes[0], start_s: 5, end_s: 6, midi: 84, note: 'C6' },
      { ...fixture.pitch.tracks[0].notes[0], start_s: 6, end_s: 8, midi: 85, note: 'C#6' },
    ];
    fixture.pitch.tracks[0].contour = [
      { time_s: 1.2, frequency_hz: 523.25, confidence: 0.9 },
      { time_s: 1.3, frequency_hz: 659.25, confidence: 0.9 },
    ];
    fixture.pitch.tracks.push({ label: 'bass', notes: [{ ...fixture.pitch.tracks[0].notes[0], midi: 40, note: 'E2', word_indices: [] }] });
    const response = await page.request.post('/api/jobs', { headers: { Origin: process.env.E2E_BASE_URL! }, multipart: {
      file: { name: 'rhythm.ogg', mimeType: 'audio/ogg', buffer: Buffer.concat([source, randomBytes(16)]) }, detect_pitch: 'true', tempo_percent: '125',
    } });
    expect(response.ok()).toBe(true);
    const id = (await response.json()).work_id as number;
    execFileSync('uv', ['run', 'python', '-c', seed, String(id)], { cwd: root, input: JSON.stringify(fixture), env: { ...process.env, UV_NO_SYNC: '1', DATA_DIR: process.env.E2E_DATA_DIR! } });
    await page.reload();
    const timeline = page.getByRole('region', { name: 'Scrollable vocal melody timeline' });
    await expect(timeline.locator('.pitch-beat')).toHaveCount(9);
    await expect(timeline.locator('.pitch-beat-strong')).toHaveCount(3);
    const mix = page.getByRole('button', { name: 'Drums + Bass + Vocals' });
    const metronome = page.getByRole('button', { name: 'Metronome' });
    const microphone = page.getByRole('button', { name: 'Start microphone pitch detection' });
    await expect(metronome).toBeEnabled();
    expect(await metronome.evaluate((element, mic) => Boolean(element.compareDocumentPosition(mic) & Node.DOCUMENT_POSITION_FOLLOWING), await microphone.elementHandle())).toBe(true);
    await metronome.click();
    await expect(metronome).toHaveAttribute('aria-pressed', 'true');
    const indicators = page.getByRole('group', { name: 'Metronome beat indicators' });
    await expect(indicators.getByRole('img')).toHaveCount(4);
    const volume = page.getByRole('slider', { name: 'Metronome volume' });
    await volume.focus();
    await volume.press('End');
    for (let step = 0; step < 10; step++) await volume.press('ArrowLeft');
    await expect(volume).toHaveValue('150');
    expect(await page.evaluate(() => (window as Window & { __rhythmGains: GainNode[] }).__rhythmGains[0].gain.value)).toBeCloseTo(1.5);
    await expect(mix).toBeEnabled();
    await mix.click();
    await expect(mix).toHaveAttribute('aria-pressed', 'true');
    await expect(timeline.locator('.pitch-note-bass')).toHaveCount(1);
    const audio = page.locator('.pitch-view audio:not([hidden])');
    await audio.evaluate(async (element: HTMLAudioElement) => { element.currentTime = 1.2; await element.play(); });
    await expect.poll(() => timeline.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await page.waitForTimeout(350);
    const firstRegister = await timeline.evaluate(element => element.scrollTop);
    await audio.evaluate((element: HTMLAudioElement) => { element.currentTime = 1.3; });
    await page.waitForTimeout(350);
    expect(await timeline.evaluate(element => element.scrollTop)).toBe(firstRegister);
    await timeline.evaluate(element => {
      const audio = document.querySelector('.pitch-view audio:not([hidden])') as HTMLAudioElement;
      const samples: { time: number; top: number }[] = [];
      Object.defineProperty(element, '__registerSamples', { value: samples });
      element.addEventListener('scroll', () => samples.push({ time: audio.currentTime, top: element.scrollTop }));
    });
    await audio.evaluate((element: HTMLAudioElement) => { element.currentTime = 4.2; });
    await expect.poll(() => timeline.evaluate((element, previous) =>
      (element as HTMLElement & { __registerSamples: { time: number; top: number }[] }).__registerSamples
        .some(sample => sample.time >= 4.45 && sample.time < 5 && Math.abs(sample.top - previous) > 1), firstRegister)).toBe(true);
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(5);
    const highRegister = await timeline.evaluate(element => element.scrollTop);
    expect(highRegister).not.toBe(firstRegister);
    await expect(indicators.getByRole('img')).toHaveCount(3);
    await page.waitForFunction(() => document.querySelector(
      '[aria-label="Metronome beat indicators"] [aria-label="Beat 3"][data-active="true"]') !== null);
    await audio.evaluate((element: HTMLAudioElement) => { element.currentTime = 6.1; });
    await page.waitForTimeout(350);
    expect(await timeline.evaluate(element => element.scrollTop)).toBe(highRegister);
    await audio.evaluate((element: HTMLAudioElement) => element.pause());
    await expect(indicators.locator('[data-active="true"]')).toHaveCount(0);
    await expect(timeline.locator('.pitch-beat-strong').first()).toHaveAttribute('data-time', '1');
    await timeline.scrollIntoViewIfNeeded();
    await info.attach('detected-rhythm-and-trio', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' });
    await metronome.click();
    await expect(metronome).toHaveAttribute('aria-pressed', 'false');
    await expect(volume).toHaveCount(0);
    await page.getByRole('checkbox', { name: 'Show beat grid' }).uncheck();
    await expect(timeline.locator('.pitch-beat')).toHaveCount(0);
  });
}

for (const width of [390, 1440]) {
  test(`version 2 polyphonic voice notes remain truthful at ${width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    const root = process.env.E2E_REPO_ROOT!;
    const source = await readFile(resolve(root, 'tests/fixtures/auld-lang-syne-full.ogg'));
    const fixture = JSON.parse(await readFile(resolve(root, 'frontend/e2e/fixtures/pitch-visual-window.json'), 'utf8'));
    const base = fixture.pitch.tracks[0].notes[0];
    fixture.pitch.version = 2;
    fixture.pitch.model = 'MuScriptor/muscriptor-large';
    fixture.pitch.tracks = [{ label: 'vocals', notes: [
      { ...base, start_s: 1, end_s: 8, midi: 60, note: 'C4', frequency_hz: 261.625565, confidence: null, cents: null, word_indices: [] },
      { ...base, start_s: 2, end_s: 4, midi: 72, note: 'C5', frequency_hz: 523.25113, confidence: null, cents: null, word_indices: [] },
      { ...base, start_s: 2, end_s: 6, midi: 67, note: 'G4', frequency_hz: 391.9954, confidence: null, cents: null, word_indices: [] },
    ] }];
    const response = await page.request.post('/api/jobs', { headers: { Origin: process.env.E2E_BASE_URL! }, multipart: {
      file: { name: 'voice.ogg', mimeType: 'audio/ogg', buffer: Buffer.concat([source, randomBytes(16)]) },
      detect_pitch: 'true', pitch_semitones: '1.25', tempo_percent: '125',
    } });
    expect(response.ok()).toBe(true);
    const id = (await response.json()).work_id as number;
    execFileSync('uv', ['run', 'python', '-c', seed, String(id)], { cwd: root, input: JSON.stringify(fixture), env: { ...process.env, UV_NO_SYNC: '1', DATA_DIR: process.env.E2E_DATA_DIR! } });
    await page.reload();
    const view = page.getByRole('region', { name: 'Karaoke with pitches', exact: true });
    const piano = page.getByRole('region', { name: 'Piano keyboard' });
    const note = view.getByRole('button', { name: /^C4;/ });
    await expect(note).not.toHaveAttribute('aria-label', /confidence|cents|NaN/);
    await note.click();
    await expect(note).toHaveClass(/pitch-note-unverified/);
    await expect(view.locator('.pitch-selection')).toContainText('Estimated pitch, unverified');
    await expect(view.locator('.pitch-selection')).not.toContainText(/confidence|cents|NaN/);
    const audio = view.locator('audio:not([hidden])');
    await audio.evaluate(async (element: HTMLAudioElement) => { element.currentTime = 2.5; await element.play(); });
    const c4 = piano.getByRole('button', { name: 'Piano C4', exact: true });
    const c5 = piano.getByRole('button', { name: 'Piano C5', exact: true });
    const g4 = piano.getByRole('button', { name: 'Piano G4', exact: true });
    await expect(c4).toHaveAttribute('aria-pressed', 'true');
    await expect(c5).toHaveAttribute('aria-pressed', 'true');
    await expect(g4).toHaveAttribute('aria-pressed', 'true');
    if (process.env.E2E_PITCH_PROOF_DIR) await page.screenshot({ path: `${process.env.E2E_PITCH_PROOF_DIR}/polyphony-${width}.png`, fullPage: true });
    await audio.evaluate((element: HTMLAudioElement) => { element.currentTime = 4.5; });
    await expect(c5).toHaveAttribute('aria-pressed', 'false');
    await expect(c4).toHaveAttribute('aria-pressed', 'true');
    await expect(g4).toHaveAttribute('aria-pressed', 'true');
    await audio.evaluate((element: HTMLAudioElement) => { element.currentTime = 6.5; });
    await expect(g4).toHaveAttribute('aria-pressed', 'false');
    await expect(c4).toHaveAttribute('aria-pressed', 'true');
    await audio.evaluate((element: HTMLAudioElement) => element.pause());
  });
}

test('short song fills viewport and resizing preserves a held key', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 844 });
  await page.goto('/');
  const root = process.env.E2E_REPO_ROOT!;
  const source = await readFile(resolve(root, 'tests/fixtures/auld-lang-syne-full.ogg'));
  const fixture = JSON.parse(await readFile(resolve(root, 'frontend/e2e/fixtures/pitch-visual-window.json'), 'utf8'));
  fixture.pitch.tracks[0].notes = [
    { ...fixture.pitch.tracks[0].notes[0], start_s: 1, end_s: 4, midi: 60, note: 'C4' },
    { ...fixture.pitch.tracks[0].notes[0], start_s: 5, end_s: 8, midi: 64, note: 'E4' },
  ];
  fixture.pitch.tracks = [fixture.pitch.tracks[0]];
  const response = await page.request.post('/api/jobs', { headers: { Origin: process.env.E2E_BASE_URL! }, multipart: {
    file: { name: 'voice.ogg', mimeType: 'audio/ogg', buffer: Buffer.concat([source, randomBytes(16)]) }, detect_pitch: 'true', pitch_semitones: '1.25', tempo_percent: '125',
  } });
  expect(response.ok()).toBe(true);
  execFileSync('uv', ['run', 'python', '-c', seed, String((await response.json()).work_id)], { cwd: root, input: JSON.stringify(fixture), env: { ...process.env, UV_NO_SYNC: '1', DATA_DIR: process.env.E2E_DATA_DIR! } });
  await page.reload();
  const piano = page.getByRole('region', { name: 'Piano keyboard' });
  const keys = piano.locator('.piano-keys');
  const scroll = piano.locator('.piano-scroll');
  await expect(piano).toBeVisible();
  await expect(piano.getByRole('button', { name: 'Piano C4', exact: true })).toBeVisible();
  await expect(piano.getByRole('button', { name: 'Piano E4', exact: true })).toBeVisible();
  await expect.poll(() => keys.evaluate(element => element.parentElement!.clientWidth - element.clientWidth)).toBeLessThan(PIANO_WHITE_WIDTH);
  const dimensions = await keys.evaluate(element => ({ width: element.clientWidth, parent: element.parentElement!.clientWidth }));
  expect(dimensions.parent - dimensions.width).toBeGreaterThanOrEqual(0);
  const centers = await keys.evaluate(element => {
    const center = (box: DOMRect) => box.left + box.width / 2;
    return {
      keyboard: center(element.getBoundingClientRect()),
      song: (center(element.querySelector('[aria-label="Piano C4"]')!.getBoundingClientRect()) + center(element.querySelector('[aria-label="Piano E4"]')!.getBoundingClientRect())) / 2,
    };
  });
  expect(Math.abs(centers.keyboard - centers.song)).toBeLessThanOrEqual(PIANO_WHITE_WIDTH / 2);
  const outer = keys.locator('.piano-key-white').first();
  expect(await outer.getAttribute('aria-label')).not.toMatch(/^Piano (C4|E4)$/);
  await outer.scrollIntoViewIfNeeded();
  const geometry = () => keys.evaluate(element => ({
    scroll: element.parentElement!.scrollLeft,
    keys: Array.from(element.querySelectorAll('button'), button => ({
      label: button.getAttribute('aria-label'),
      left: button.getBoundingClientRect().left,
      width: button.getBoundingClientRect().width,
    })),
  }));
  const original = await geometry();
  const outerBox = (await outer.boundingBox())!;
  await page.mouse.move(outerBox.x + outerBox.width / 2, outerBox.y + outerBox.height - 8);
  await page.mouse.down();
  await expect(outer).toHaveAttribute('aria-pressed', 'true');
  expect(await geometry()).toEqual(original);
  await page.mouse.up();
  await expect(outer).toHaveAttribute('aria-pressed', 'false');
  const key = piano.getByRole('button', { name: 'Piano C4', exact: true });
  await key.scrollIntoViewIfNeeded();
  if (process.env.E2E_PIANO_SCREENSHOTS) await page.screenshot({ path: `${process.env.E2E_PIANO_SCREENSHOTS}/short-1440.png` });
  const box = (await key.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 8);
  await page.mouse.down();
  await expect(key).toHaveAttribute('aria-pressed', 'true');
  const before = await keys.locator('.piano-key-white').count();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(key).toHaveAttribute('aria-pressed', 'true');
  expect(await keys.locator('.piano-key-white').count()).toBe(before);
  await page.mouse.up();
  await expect(key).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => keys.locator('.piano-key-white').count()).toBeLessThan(before);
  const resized = await keys.evaluate(element => ({ width: element.clientWidth, parent: element.parentElement!.clientWidth }));
  expect(resized.parent - resized.width).toBeLessThan(PIANO_WHITE_WIDTH);
  expect(await scroll.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await key.focus();
  await page.keyboard.down('Space');
  const resizedBox = (await key.boundingBox())!;
  await page.mouse.move(resizedBox.x + resizedBox.width / 2, resizedBox.y + resizedBox.height - 8);
  await page.mouse.down();
  await page.mouse.up();
  await expect(key).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.up('Space');
  await expect(key).toHaveAttribute('aria-pressed', 'false');
  if (process.env.E2E_PIANO_SCREENSHOTS) { await piano.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.E2E_PIANO_SCREENSHOTS}/short-390-resized.png` }); }
});

test('real offline Web Audio has a pitched attack, sustain and release', async ({ page }) => {
  await page.goto('/');
  const source = await readFile(resolve(process.env.E2E_REPO_ROOT!, 'frontend/src/lib/pianoAudio.ts'), 'utf8');
  const compiled = await transform(source, { loader: 'ts', format: 'iife', globalName: 'PianoAudio' });
  await page.addScriptTag({ content: compiled.code });
  const result = await page.evaluate(async () => {
    const context = new OfflineAudioContext(1, 48000 * 2, 48000);
    const piano = (window as unknown as { PianoAudio: { createPianoVoice(context: BaseAudioContext, midi: number, destination: AudioNode, onEnd: () => void): { release(at: number): void } } }).PianoAudio;
    let ended = false;
    piano.createPianoVoice(context, 69, context.destination, () => { ended = true; }).release(1.2);
    const samples = (await context.startRendering()).getChannelData(0);
    await new Promise(resolve => setTimeout(resolve, 50));
    const rms = (start: number, end: number) => {
      let sum = 0;
      for (let i = start * 48000; i < end * 48000; i++) sum += samples[i] ** 2;
      return Math.sqrt(sum / ((end - start) * 48000));
    };
    let crossings = 0;
    for (let i = 24001; i < 48000; i++) if (samples[i - 1] <= 0 && samples[i] > 0) crossings++;
    return { attack: rms(0.02, 0.1), sustain: rms(0.8, 1.1), released: rms(1.5, 1.8), frequency: crossings * 2, ended };
  });
  expect(result.attack).toBeGreaterThan(result.sustain);
  expect(result.sustain).toBeGreaterThan(0.003);
  expect(result.released).toBeLessThan(0.00001);
  expect(result.frequency).toBeGreaterThan(435);
  expect(result.frequency).toBeLessThan(445);
  expect(result.ended).toBe(true);
});

test('real audio sustains long holds and damps promptly after short and fast releases', async ({ page }) => {
  await page.goto('/');
  const source = await readFile(resolve(process.env.E2E_REPO_ROOT!, 'frontend/src/lib/pianoAudio.ts'), 'utf8');
  const compiled = await transform(source, { loader: 'ts', format: 'iife', globalName: 'PianoAudio' });
  await page.addScriptTag({ content: compiled.code });
  const results = await page.evaluate(async () => {
    const piano = (window as unknown as { PianoAudio: { createPianoVoice(context: BaseAudioContext, midi: number, destination?: AudioNode): { release(at: number): void } } }).PianoAudio;
    const render = async (release: number) => {
      const context = new OfflineAudioContext(1, Math.ceil((release + 0.4) * 48000), 48000);
      piano.createPianoVoice(context, 69).release(release);
      const samples = (await context.startRendering()).getChannelData(0);
      const rms = (start: number, end: number) => {
        let sum = 0;
        const first = Math.floor(start * 48000), last = Math.floor(end * 48000);
        for (let i = first; i < last; i++) sum += samples[i] ** 2;
        return Math.sqrt(sum / (last - first));
      };
      return { held: rms(Math.max(0, release - 0.02), release), tail: rms(release + 0.01, release + 0.04), silent: rms(release + 0.2, release + 0.3) };
    };
    const holds = [await render(0.005), await render(0.4), await render(2)];
    const context = new OfflineAudioContext(2, 72000, 48000);
    const merger = context.createChannelMerger(2);
    merger.connect(context.destination);
    const left = context.createGain(), right = context.createGain();
    left.connect(merger, 0, 0);
    right.connect(merger, 0, 1);
    piano.createPianoVoice(context, 60, left).release(0.4);
    piano.createPianoVoice(context, 64, right).release(1.2);
    const audio = await context.startRendering();
    const energy = (channel: number) => {
      const samples = audio.getChannelData(channel);
      let sum = 0;
      for (let i = 28800; i < 48000; i++) sum += samples[i] ** 2;
      return Math.sqrt(sum / 19200);
    };
    return { holds, firstReleased: energy(0), secondHeld: energy(1) };
  });
  expect(results.holds[0].held).toBeGreaterThan(0.0005);
  expect(results.holds[1].held).toBeGreaterThan(0.003);
  expect(results.holds[2].held).toBeGreaterThan(0.003);
  expect(results.firstReleased).toBeLessThan(0.00001);
  expect(results.secondHeld).toBeGreaterThan(0.003);
  for (const result of results.holds) {
    expect(result.tail).toBeGreaterThan(0.0001);
    expect(result.silent).toBeLessThan(0.00001);
  }
});


test('default piano renders twice the former amplitude with headroom and natural release', async ({ page }) => {
  const source = await readFile(resolve(process.env.E2E_REPO_ROOT!, 'frontend/src/lib/pianoAudio.ts'), 'utf8');
  const compiled = await transform(source, { loader: 'ts', format: 'iife', globalName: 'PianoAudio' });
  await page.addScriptTag({ content: compiled.code });
  const result = await page.evaluate(async () => {
    interface PianoAudioModule {
      createPianoVoice(context: BaseAudioContext, midi: number): { release(at: number): void };
    }
    const piano = (window as unknown as { PianoAudio: PianoAudioModule }).PianoAudio;
    const render = async (notes: number[]) => {
      const context = new OfflineAudioContext(1, 96000, 48000);
      for (const midi of notes) piano.createPianoVoice(context, midi).release(1.2);
      const samples = (await context.startRendering()).getChannelData(0);
      const rms = (start: number, end: number) => {
        let sum = 0;
        for (let i = start * 48000; i < end * 48000; i++) sum += samples[i] ** 2;
        return Math.sqrt(sum / ((end - start) * 48000));
      };
      return { attack: rms(0.02, 0.1), sustain: rms(0.8, 1.1), released: rms(1.5, 1.8), peak: Math.max(...samples.map(Math.abs)) };
    };
    return { single: await render([69]), chord: await render([60, 64, 67]) };
  });
  // Former A4 100%-volume baseline, rendered at 48kHz with the same envelope.
  expect(result.single.attack).toBeCloseTo(2 * 0.027758366724963315, 4);
  expect(result.single.sustain).toBeCloseTo(2 * 0.011876966403457713, 4);
  expect(result.single.released).toBeLessThan(0.00001);
  expect(result.chord.peak).toBeLessThan(0.4);
});
