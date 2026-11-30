import { describe, expect, it } from 'vitest';
import {
  buildStandaloneAssignmentsAndUploads,
  parseSubtitleActorsFromText,
  parseTrackFilename
} from '../trackFilenameParser';
import { Participant } from '../../../types';

const SAMPLE_PARTICIPANTS: Participant[] = [
  {
    id: 'p_jam',
    nickname: 'Jam',
    telegram: '@jam',
    tgChannel: '',
    vkLink: '',
    roles: []
  },
  {
    id: 'p_mori',
    nickname: 'Mori',
    telegram: '@mori',
    tgChannel: '',
    vkLink: '',
    roles: []
  }
];

describe('parseTrackFilename', () => {
  it('parses [Dubber] Character format with subtitle match', () => {
    const res = parseTrackFilename(
      { name: '[Jam] Казума.wav', size: 1024 },
      { subtitleCharacters: ['Казума', 'Аква'], participants: SAMPLE_PARTICIPANTS }
    );
    expect(res.dubberNick).toBe('Jam');
    expect(res.characterName).toBe('Казума');
    expect(res.matchedCharacter).toBe(true);
    expect(res.matchedParticipantId).toBe('p_jam');
    expect(res.isFix).toBe(false);
    expect(res.confidence).toBe('exact');
  });

  it('swaps [Character] Dubber automatically when subtitle character is in brackets', () => {
    const res = parseTrackFilename(
      { name: '[Аква] Mori.flac', size: 2048 },
      { subtitleCharacters: ['Казума', 'Аква'], participants: SAMPLE_PARTICIPANTS }
    );
    expect(res.dubberNick).toBe('Mori');
    expect(res.characterName).toBe('Аква');
    expect(res.matchedCharacter).toBe(true);
    expect(res.matchedParticipantId).toBe('p_mori');
  });

  it('parses Dubber - Character and Character (Dubber) patterns', () => {
    const dash = parseTrackFilename(
      { name: 'Анкорд - Наруто.wav' },
      { subtitleCharacters: ['Наруто'] }
    );
    expect(dash.dubberNick).toBe('Анкорд');
    expect(dash.characterName).toBe('Наруто');

    const parens = parseTrackFilename({ name: 'Саске (Ника).mp3' });
    expect(parens.characterName).toBe('Саске');
    expect(parens.dubberNick).toBe('Ника');
  });

  it('detects fix markers and track numbers cleanly', () => {
    const res = parseTrackFilename({
      name: '[Jam] Казума_fix_дорожка2.wav'
    });
    expect(res.isFix).toBe(true);
    expect(res.trackNumber).toBe(2);
    expect(res.dubberNick).toBe('Jam');
    expect(res.characterName).toBe('Казума');
  });

  it('extracts subtitle actors excluding sign styles', () => {
    const assText = `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Default,Казума,0,0,0,,Привет!
Dialogue: 0,0:00:04.00,0:00:06.00,Default,Надпись,0,0,0,,Заголовок
Dialogue: 0,0:00:07.00,0:00:09.00,Default,Аква,0,0,0,,Ой!`;

    const actors = parseSubtitleActorsFromText(assText);
    expect(actors).toEqual(['Казума', 'Аква']);
  });

  it('builds deterministic RoleAssignment[] and UploadedFile[] for QA/Timing/Mixing', () => {
    const parsed = [
      parseTrackFilename(
        { id: 't1', name: '[Jam] Казума.wav', path: '/tmp/[Jam] Казума.wav', size: 100 },
        { subtitleCharacters: ['Казума'], participants: SAMPLE_PARTICIPANTS }
      ),
      parseTrackFilename(
        { id: 't2', name: '[Jam] Казума_фикс.wav', path: '/tmp/[Jam] Казума_фикс.wav', size: 50 },
        { subtitleCharacters: ['Казума'], participants: SAMPLE_PARTICIPANTS }
      )
    ];

    const { assignments, uploads } = buildStandaloneAssignmentsAndUploads(
      parsed,
      'standalone-1',
      SAMPLE_PARTICIPANTS
    );

    expect(assignments).toHaveLength(1);
    expect(assignments[0].dubberId).toBe('p_jam');
    expect(assignments[0].characterName).toBe('Казума');
    expect(uploads).toHaveLength(2);
    expect(uploads[0].type).toBe('DUBBER_FILE');
    expect(uploads[1].type).toBe('FIXES');
    expect(uploads[1].isFix).toBe(true);
    expect(uploads[0].assignmentId).toBe(assignments[0].id);
  });
});
