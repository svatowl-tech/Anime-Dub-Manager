import { describe, it, expect } from 'vitest';
import {
  buildEpisodeDubberEntries,
  cyrillicToLatin,
  detectFixFromFilename,
  extractFilenameTokens,
  matchFilenameToDubbers,
  mergeFilenameAndTimingMatches,
  mergeParticipantAlias,
  scoreTimingOverlap,
  toPhoneticLatinSkeleton,
} from '../src/lib/qa/batchTrackMatcher';
import { Episode, Participant, SubtitleLine } from '../src/types';

function makeParticipant(id: string, nickname: string, filenameAliases?: string[]): Participant {
  return {
    id,
    nickname,
    telegram: '',
    tgChannel: '',
    vkLink: '',
    roles: [],
    filenameAliases,
  };
}

function makeEpisode(
  assignments: Array<{ dubberId: string; nickname: string; characterName: string; aliases?: string[] }>
): Episode {
  return {
    id: 'ep_1',
    projectId: 'proj_1',
    number: 1,
    status: 'RECORDING',
    assignments: assignments.map((a, idx) => ({
      id: `as_${idx}`,
      episodeId: 'ep_1',
      characterName: a.characterName,
      dubberId: a.dubberId,
      dubber: makeParticipant(a.dubberId, a.nickname, a.aliases),
      status: 'PENDING',
    })),
    uploads: [],
    createdAt: '',
    updatedAt: '',
  };
}

describe('batchTrackMatcher', () => {
  it('detects fix keywords (fix, фикс, правки, правка)', () => {
    expect(detectFixFromFilename('SvatOwl_FIX_2.wav').isFix).toBe(true);
    expect(detectFixFromFilename('Миша - фикс.flac').isFix).toBe(true);
    expect(detectFixFromFilename('Ksenia_правки_ep09.mp3').isFix).toBe(true);
    expect(detectFixFromFilename('[Дарк] правка 1.wav').isFix).toBe(true);
    expect(detectFixFromFilename('SvatOwl_ep09_final.wav').isFix).toBe(false);
    expect(detectFixFromFilename('prefix_test_audio.wav').isFix).toBe(false);
  });

  it('strips technical noise and extracts clean semantic tokens', () => {
    const tokens = extractFilenameTokens('00_timed_SvatOwl_ep09_48khz_24bit_2026-12-26_final.wav');
    expect(tokens.some((t) => t.toLowerCase().includes('svatowl'))).toBe(true);
    expect(tokens.some((t) => /48khz|24bit|2026|final|ep09/i.test(t))).toBe(false);
  });

  it('matches Cyrillic nicknames against Latin transliterated filenames and vice versa', () => {
    const participants = [
      makeParticipant('d1', 'СватОвл'),
      makeParticipant('d2', 'Ксения'),
      makeParticipant('d3', 'Миша'),
      makeParticipant('d4', 'Dark'),
    ];
    const episode = makeEpisode([
      { dubberId: 'd1', nickname: 'СватОвл', characterName: 'Рэн' },
      { dubberId: 'd2', nickname: 'Ксения', characterName: 'Айри' },
      { dubberId: 'd3', nickname: 'Миша', characterName: 'Кай' },
      { dubberId: 'd4', nickname: 'Dark', characterName: 'Злодей' },
    ]);
    const dubbers = buildEpisodeDubberEntries(episode, participants);

    expect(cyrillicToLatin('Ксения')).toBe('kseniya');
    expect(toPhoneticLatinSkeleton('Ксения')).toBe(toPhoneticLatinSkeleton('Ksenia'));

    const m1 = matchFilenameToDubbers('SvatOwl_09_48khz.wav', dubbers);
    expect(m1.bestDubberId).toBe('d1');
    expect(m1.confidence).toBe('high');

    const m2 = matchFilenameToDubbers('[Ksenia] ep9 final.flac', dubbers);
    expect(m2.bestDubberId).toBe('d2');
    expect(m2.confidence).toBe('high');

    const m3 = matchFilenameToDubbers('misha_правки.wav', dubbers);
    expect(m3.bestDubberId).toBe('d3');
    expect(m3.confidence).toBe('high');
    expect(m3.isFix).toBe(true);

    const m4 = matchFilenameToDubbers('Дарк_серия9.wav', dubbers);
    expect(m4.bestDubberId).toBe('d4');
    expect(m4.confidence).toBe('high');
  });

  it('prioritizes globally saved filenameAliases over fuzzy heuristics', () => {
    const participants = [
      makeParticipant('d1', 'Александр', ['Sashka_VO', 'AlexDub']),
      makeParticipant('d2', 'Алексей'),
    ];
    const episode = makeEpisode([
      { dubberId: 'd1', nickname: 'Александр', characterName: 'Герой', aliases: ['Sashka_VO', 'AlexDub'] },
      { dubberId: 'd2', nickname: 'Алексей', characterName: 'Друг' },
    ]);
    const dubbers = buildEpisodeDubberEntries(episode, participants);

    const m = matchFilenameToDubbers('AlexDub_ep03_фикс.wav', dubbers);
    expect(m.bestDubberId).toBe('d1');
    expect(m.primaryReason).toBe('alias');
    expect(m.confidence).toBe('high');
    expect(m.isFix).toBe(true);
  });

  it('deduplicates aliases cleanly regardless of case, ё/е, or punctuation', () => {
    const next1 = mergeParticipantAlias(['Svat_Owl'], 'svatowl');
    expect(next1).toEqual(['Svat_Owl']);

    const next2 = mergeParticipantAlias(['Ёжик'], 'ежик');
    expect(next2).toEqual(['Ёжик']);

    const next3 = mergeParticipantAlias(['Svat_Owl'], 'OwlVoice');
    expect(next3).toEqual(['Svat_Owl', 'OwlVoice']);
  });

  it('matches by character name and project characterAliases', () => {
    const participants = [
      makeParticipant('d1', 'Анна'),
      makeParticipant('d2', 'Дмитрий'),
    ];
    const episode = makeEpisode([
      { dubberId: 'd1', nickname: 'Анна', characterName: 'Сакура' },
      { dubberId: 'd2', nickname: 'Дмитрий', characterName: 'Наруто' },
    ]);
    const dubbers = buildEpisodeDubberEntries(episode, participants);

    const m = matchFilenameToDubbers('неизвестный_Лоботряс_фикс.wav', dubbers, {
      Лоботряс: 'Наруто',
    });
    expect(m.bestDubberId).toBe('d2');
    expect(m.primaryReason).toBe('character');
    expect(m.isFix).toBe(true);
  });

  it('matches ambiguous filenames using VAD speech phrase overlap with subtitle timecodes', () => {
    const participants = [
      makeParticipant('d1', 'Анна'),
      makeParticipant('d2', 'Дмитрий'),
    ];
    const episode = makeEpisode([
      { dubberId: 'd1', nickname: 'Анна', characterName: 'Сакура' },
      { dubberId: 'd2', nickname: 'Дмитрий', characterName: 'Наруто' },
    ]);
    const dubbers = buildEpisodeDubberEntries(episode, participants);

    const subLines: SubtitleLine[] = [
      { id: 1, start: '0:00:10.00', end: '0:00:14.00', startSec: 10, endSec: 14, style: 'Default', name: 'Сакура', text: 'Привет!', rawLineIndex: 0 },
      { id: 2, start: '0:00:20.00', end: '0:00:25.00', startSec: 20, endSec: 25, style: 'Default', name: 'Наруто', text: 'Ого!', rawLineIndex: 1 },
      { id: 3, start: '0:00:35.00', end: '0:00:40.00', startSec: 35, endSec: 40, style: 'Default', name: 'Наруто', text: 'Вперёд!', rawLineIndex: 2 },
    ];

    // Recording speaks only during Naruto's lines (e.g. generic filename "track_02.wav")
    const fnMatch = matchFilenameToDubbers('track_02.wav', dubbers);
    expect(fnMatch.confidence).toBe('unknown');

    const timingScores = scoreTimingOverlap({
      phrases: [
        { startSec: 20.1, endSec: 24.8 },
        { startSec: 35.2, endSec: 39.7 },
      ],
      subLines,
      dubbers,
    });

    const merged = mergeFilenameAndTimingMatches(fnMatch, timingScores);
    expect(merged.bestDubberId).toBe('d2');
    expect(merged.primaryReason).toBe('timing');
    expect(merged.confidence).toBe('high');
    expect((merged.timingOverlapPct || 0)).toBeGreaterThanOrEqual(90);
  });

  it('works for short fix snippets when speech falls cleanly inside one dubber lines', () => {
    const participants = [
      makeParticipant('d1', 'Анна'),
      makeParticipant('d2', 'Дмитрий'),
    ];
    const episode = makeEpisode([
      { dubberId: 'd1', nickname: 'Анна', characterName: 'Сакура' },
      { dubberId: 'd2', nickname: 'Дмитрий', characterName: 'Наруто' },
    ]);
    const dubbers = buildEpisodeDubberEntries(episode, participants);

    const subLines: SubtitleLine[] = [
      { id: 1, start: '0:00:10.00', end: '0:00:14.00', startSec: 10, endSec: 14, style: 'Default', name: 'Сакура', text: '1', rawLineIndex: 0 },
      { id: 2, start: '0:01:00.00', end: '0:01:05.00', startSec: 60, endSec: 65, style: 'Default', name: 'Сакура', text: '2', rawLineIndex: 1 },
      { id: 3, start: '0:02:00.00', end: '0:02:04.00', startSec: 120, endSec: 124, style: 'Default', name: 'Наруто', text: '3', rawLineIndex: 2 },
    ];

    const timingScores = scoreTimingOverlap({
      phrases: [{ startSec: 120.2, endSec: 123.5 }],
      subLines,
      dubbers,
    });

    expect(timingScores[0]?.dubberId).toBe('d2');
    expect(timingScores[0]?.timingOverlapPct).toBe(100);
  });
});
