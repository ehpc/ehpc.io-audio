import type { JobDTO, LyricViewMode, LyricViewResult } from '../src/api';

// Purpose-built UI text/geometry, never presented as acoustic or translation proof.
export const lyricCases = [
  { language: 'ja', label: 'Rōmaji', mode: 'romaji', words: ['今日', 'はじまる'], romanized: ['Kyō', 'hajimaru'], english: 'Today begins' },
  { language: 'zh', label: 'Pinyin', mode: 'pinyin', words: ['你好', '世界'], romanized: ['nǐ hǎo', 'shì jiè'], english: 'Hello world' },
  { language: 'ko', label: 'Revised Romanization', mode: 'revised', words: ['안녕', '세상'], romanized: ['annyeong', 'sesang'], english: 'Hello world' },
] as const;
export type LyricCase = typeof lyricCases[number];
const key = (text: string, context = text) => JSON.stringify([context, text]);

export function lyricFixture(original: JobDTO, language: LyricCase): JobDTO {
  const job = structuredClone(original);
  job.manifest ??= [];
  const text = language.words.join(' ');
  job.title = `Lyric display · ${language.language}`;
  job.original_key = job.output_key = 'Bb minor';
  job.options = { ...job.options, detect_pitch: true, extract_lyrics: true, extract_pitched_lyrics: true,
    pitch_semitones: 0, tempo_percent: 125 };
  job.transcript = {
    status: 'recognized', language: language.language, timestamp_reference: 'original', structure_model: null,
    sections: [], segments: [{ start_s: 5, end_s: 8.75, text }], timestamped_text: `[00:05] ${text}\n`,
    words: language.words.map((word, i) => ({ text: word, start_s: 5 + i * 1.875, end_s: 6.875 + i * 1.875, probability: null })),
    presentation_lines: [{ text, source_kind: 'segment', source_index: 0, canonical_line_index: null,
      onset_s: 5, end_s: 8.75, onset_source: 'acoustic', words: [{ word_index: 0, token_index: 0 }, { word_index: 1, token_index: 1 }] }],
  };
  const notes = language.words.map((_word, i) => ({ start_s: 4 + i * 1.5, end_s: 5.5 + i * 1.5,
    midi: 66, frequency_hz: 440 * 2 ** ((66 - 69) / 12), confidence: null, note: 'Gb4', cents: null, word_indices: [i] }));
  job.pitch = { version: 2, model: 'synthetic-ui-notes', source_duration_s: 45, duration_s: 36,
    beat_grid: { model: 'synthetic-empty-beat-grid', beats: [] },
    pitch_shift_semitones: 0, tempo_percent: 125, timestamp_reference: 'output', pitch_reference: 'output', word_alignment: 'synthetic-ui-timing',
    words: job.transcript.words!.map(word => ({ ...word, start_s: word.start_s / 1.25, end_s: word.end_s / 1.25 })),
    tracks: [{ label: 'vocals', notes, contour_model: 'synthetic-ui-contour',
      contour: Array.from({ length: 151 }, (_, i) => ({ time_s: 4 + i * .02,
        frequency_hz: i >= 65 && i <= 75 ? null : 440 * 2 ** ((66 + Math.sin(i * .3) * .3 - 69) / 12), confidence: .95 })) },
    { label: 'bass', notes: [{ ...notes[0], midi: 42, frequency_hz: 440 * 2 ** ((42 - 69) / 12), note: 'Gb2', start_s: 4.2, end_s: 6.8, word_indices: [] }] }],
  };
  job.pitched_lyrics = [{ label: 'vocals', text: `Gb4       Gb4\n[00:04] ${text}\n`, wide_characters: language.words.join('') }];
  const labels = new Set(job.manifest?.map(item => item.label));
  for (const label of ['bass', 'bass-vocals']) if (!labels.has(label)) job.manifest!.push({ label, filename: `${label}.mp3`,
    download_name: `${label}.mp3`, size_bytes: 1, duration_s: 36 });
  return job;
}

export function lyricFixtureResult(job: JobDTO, language: LyricCase, mode: LyricViewMode): LyricViewResult {
  const source = language.words.join(' ');
  const rendered = mode === 'english' ? language.english : language.romanized.join(' ');
  const values: Record<string, string> = { [key(source)]: rendered };
  language.words.forEach((word, i) => { values[key(word, source)] = language.romanized[i]; values[key(word)] = language.romanized[i]; });
  return { work_id: job.id, revision: job.result_revision, mode, model: 'openai/gpt-5.4-mini', language: language.language,
    values, rows: [{ source, prefix: '[00:05] ', key: key(source), text: rendered }],
    pitched_lyrics: mode === 'english' ? [] : [{ label: 'vocals', text: `Gb4       Gb4\n[00:04] ${rendered}\n`, wide_characters: '' }] };
}
