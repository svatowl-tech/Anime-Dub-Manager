import { describe, it, expect } from 'vitest';
import {
  prepareQATracksForTiming,
  expandQATracksForTiming,
  computeQATimingDiff,
  isTempOrSliceFileName,
  cleanDubberNick,
} from '../src/lib/qaTimingHelper';
import { isFixTrack } from '../src/components/timing/timing.utils';
import type { Episode, RoleAssignment, UploadedFile, Track } from '../src/types';

function makeAssignment(id: string, dubberId: string, nickname: string, characterName: string): RoleAssignment {
  return {
    id,
    projectId: 'proj-1',
    episodeId: 'ep-9',
    dubberId,
    characterName,
    status: 'recorded',
    dubber: { id: dubberId, nickname, telegram: '', tgChannel: '', vkLink: '', roles: ['dubber'] },
  } as RoleAssignment;
}

function makeUpload(
  id: string,
  assignmentId: string,
  uploadedById: string,
  fileName: string,
  filePath: string,
  type: 'DUBBER_FILE' | 'FIXES' = 'DUBBER_FILE',
  extra: Partial<UploadedFile> = {}
): UploadedFile {
  return {
    id,
    projectId: 'proj-1',
    episodeId: 'ep-9',
    assignmentId,
    uploadedById,
    fileName,
    path: filePath,
    size: 1024,
    type,
    isFix: type === 'FIXES',
    createdAt: '2026-12-26T10:00:00.000Z',
    ...extra,
  } as UploadedFile;
}

describe('QA -> Timing track handoff regression', () => {
  it('preserves all 7 distinct main tracks without collapsing or reclassifying them as fixes', () => {
    const assignments: RoleAssignment[] = [
      makeAssignment('as-1', 'd-1', 'Алекса', 'Героиня'),
      makeAssignment('as-2', 'd-2', 'Александр', 'Злодей'),
      makeAssignment('as-3', 'd-3', 'Fixer', 'Механик'),
      makeAssignment('as-4', 'd-4', 'Мария', 'Учитель'),
      makeAssignment('as-5', 'd-5', 'МарияК', 'Подруга'),
      makeAssignment('as-6', 'd-6', 'Никита', 'Друг'),
      makeAssignment('as-7', 'd-7', 'Ольга', 'Диктор'),
    ];

    // Tricky paths: parent folder contains "Slice of Life" & "temp_folder",
    // filenames contain "fix" / "фикс", yet all 7 are uploaded into DUBBER_FILE slot.
    const baseDir = 'I:\\YandexDisk\\Slice of Life\\temp_folder\\Episode_9';
    const uploads: UploadedFile[] = [
      makeUpload('u-1', 'as-1', 'd-1', 'aleksa_ep9_final.wav', `${baseDir}\\aleksa_ep9_final.wav`, 'DUBBER_FILE'),
      makeUpload('u-2', 'as-2', 'd-2', 'aleksandr_ep9_fix_master.wav', `${baseDir}\\aleksandr_ep9_fix_master.wav`, 'DUBBER_FILE'),
      makeUpload('u-3', 'as-3', 'd-3', 'fixer_ep9.wav', `${baseDir}\\fixer_ep9.wav`, 'DUBBER_FILE'),
      makeUpload('u-4', 'as-4', 'd-4', 'maria_фикс_всё.wav', `${baseDir}\\maria_фикс_всё.wav`, 'DUBBER_FILE'),
      makeUpload('u-5', 'as-5', 'd-5', 'mariak_v2.wav', `${baseDir}\\mariak_v2.wav`, 'DUBBER_FILE'),
      makeUpload('u-6', 'as-6', 'd-6', 'nikita_ep9_fix.wav', `${baseDir}\\nikita_ep9_fix.wav`, 'DUBBER_FILE'),
      makeUpload('u-7', 'as-7', 'd-7', 'olga_ep9.wav', `${baseDir}\\olga_ep9.wav`, 'DUBBER_FILE'),
    ];

    // Dirty disk manifest tracks that used to steal/reclassify tracks in Timing
    const dirtyManifestTracks = [
      { id: 'm-1', name: 'aleksandr_fix.wav', path: `${baseDir}\\aleksandr_fix.wav`, dubberNick: 'Алекса' },
      { id: 'm-2', name: 'maria_fix.wav', path: `${baseDir}\\maria_fix.wav`, dubberNick: 'Мария' },
      { id: 'm-3', name: 'stray_orphan_fix.wav', path: `${baseDir}\\stray_orphan_fix.wav`, dubberNick: 'Fix' },
    ];

    const episode: Episode = {
      id: 'ep-9',
      projectId: 'proj-1',
      number: 9,
      assignments,
      uploads,
    } as Episode;

    const qaTracks = prepareQATracksForTiming(episode, dirtyManifestTracks, true);
    const expanded = expandQATracksForTiming(qaTracks);

    expect(qaTracks).toHaveLength(7);
    expect(expanded).toHaveLength(7);
    expect(expanded.every((t) => t.role === 'dubber' && t.type === 'DUBBER_FILE' && t.isFix === false)).toBe(true);
    expect(expanded.every((t) => !isFixTrack(t))).toBe(true);

    // Every single dubberId must be uniquely present with its exact uploaded path
    const byDubberId = new Map(expanded.map((t) => [t.dubberId, t]));
    expect(byDubberId.size).toBe(7);
    expect(byDubberId.get('d-1')?.filePath).toContain('aleksa_ep9_final.wav');
    expect(byDubberId.get('d-2')?.filePath).toContain('aleksandr_ep9_fix_master.wav');
    expect(byDubberId.get('d-3')?.filePath).toContain('fixer_ep9.wav');
    expect(byDubberId.get('d-4')?.filePath).toContain('maria_фикс_всё.wav');
    expect(byDubberId.get('d-5')?.filePath).toContain('mariak_v2.wav');
    expect(byDubberId.get('d-6')?.filePath).toContain('nikita_ep9_fix.wav');
    expect(byDubberId.get('d-7')?.filePath).toContain('olga_ep9.wav');
  });

  it('cleanDubberNick does not strip "fix", "take", or "layer" inside nicknames', () => {
    expect(cleanDubberNick('Fixer')).toBe('Fixer');
    expect(cleanDubberNick('TakeOver')).toBe('TakeOver');
    expect(cleanDubberNick('LayerBoy')).toBe('LayerBoy');
    expect(cleanDubberNick('Алекса (Дорожка 2)')).toBe('Алекса');
    expect(cleanDubberNick('Мария [фикс 1]')).toBe('Мария');
  });

  it('isFixTrack strictly trusts explicit QA slot metadata over string heuristics', () => {
    // Explicit main track with scary id/participant/path containing "fix"/"фикс"
    expect(
      isFixTrack({
        id: 'fix_d1__aleks_fix',
        participant: 'Alex (Фикс 1)',
        filePath: 'I:\\Fix\\aleks_fix_final.wav',
        role: 'dubber',
        type: 'DUBBER_FILE',
        isFix: false,
      })
    ).toBe(false);

    // Explicit fix track
    expect(isFixTrack({ id: 'd1__alex', participant: 'Alex', filePath: 'alex.wav', role: 'fix' })).toBe(true);
    expect(isFixTrack({ id: 'd1__alex', participant: 'Alex', filePath: 'alex.wav', type: 'FIXES' })).toBe(true);
    expect(isFixTrack({ id: 'd1__alex', participant: 'Alex', filePath: 'alex.wav', isFix: true })).toBe(true);

    // Legacy untyped track from disk still falls back cleanly on basename/id/bracketed label
    expect(isFixTrack({ id: 'd1_fix', participant: 'Alex', filePath: 'alex.wav' })).toBe(true);
    expect(isFixTrack({ id: 'd1', participant: 'Alex [фикс]', filePath: 'alex.wav' })).toBe(true);
    expect(isFixTrack({ id: 'd1', participant: 'Alex', filePath: 'C:\\Project\\alex_fix.wav' })).toBe(true);
    // Parent folder "fix" alone must NOT turn a legacy track into a fix
    expect(isFixTrack({ id: 'd1', participant: 'Alex', filePath: 'C:\\fix_folder\\alex_main.wav' })).toBe(false);
  });

  it('keeps real FIXES upload bound strictly to its own dubberId', () => {
    const assignments: RoleAssignment[] = [
      makeAssignment('as-1', 'd-1', 'Алекса', 'Героиня'),
      makeAssignment('as-2', 'd-2', 'Александр', 'Злодей'),
    ];
    const uploads: UploadedFile[] = [
      makeUpload('u-1', 'as-1', 'd-1', 'aleksa.wav', '/ep/aleksa.wav', 'DUBBER_FILE'),
      makeUpload('u-2', 'as-2', 'd-2', 'aleksandr.wav', '/ep/aleksandr.wav', 'DUBBER_FILE'),
      makeUpload('u-3', 'as-2', 'd-2', 'aleksandr_fix.wav', '/ep/aleksandr_fix.wav', 'FIXES'),
    ];
    const episode: Episode = { id: 'ep-9', projectId: 'proj-1', number: 9, assignments, uploads } as Episode;

    const expanded = expandQATracksForTiming(prepareQATracksForTiming(episode, [], true));
    const mainTracks = expanded.filter((t) => !isFixTrack(t));
    const fixTracks = expanded.filter((t) => isFixTrack(t));

    expect(mainTracks).toHaveLength(2);
    expect(fixTracks).toHaveLength(1);
    expect(fixTracks[0].dubberId).toBe('d-2');
    expect(fixTracks[0].filePath).toBe('/ep/aleksandr_fix.wav');
    expect((fixTracks[0] as Track & { targetMainTrackId?: string }).targetMainTrackId).toBe(
      mainTracks.find((t) => t.dubberId === 'd-2')?.id
    );
  });

  it('falls back to disk manifestTracks only when QA uploads are empty and matches exact nick only', () => {
    const assignments: RoleAssignment[] = [
      makeAssignment('as-1', 'd-1', 'Алекса', 'Героиня'),
      makeAssignment('as-2', 'd-2', 'Александр', 'Злодей'),
    ];
    const episode: Episode = { id: 'ep-9', projectId: 'proj-1', number: 9, assignments, uploads: [] } as Episode;

    const manifestTracks = [
      { id: 'm-1', name: 'Александр.wav', path: '/ep/Александр.wav', dubberNick: 'Александр' },
    ];

    const expanded = expandQATracksForTiming(prepareQATracksForTiming(episode, manifestTracks, true));
    const aleksa = expanded.find((t) => t.dubberId === 'd-1');
    const aleksandr = expanded.find((t) => t.dubberId === 'd-2');

    // "Алекса" must NOT steal "Александр.wav" via substring match!
    expect(aleksa?.filePath).toBe('');
    expect(aleksandr?.filePath).toBe('/ep/Александр.wav');
  });

  it('isTempOrSliceFileName checks basename only and ignores parent directories', () => {
    expect(isTempOrSliceFileName('I:\\YandexDisk\\Slice of Life\\Episode_1\\dub.wav')).toBe(false);
    expect(isTempOrSliceFileName('/projects/temp_work/hero_main.wav')).toBe(false);
    expect(isTempOrSliceFileName('I:\\Ep1\\slice_01.wav')).toBe(true);
    expect(isTempOrSliceFileName('I:\\Ep1\\temp_12345.wav')).toBe(true);
    expect(isTempOrSliceFileName('/ep1/whisper_slice_3.wav')).toBe(true);
    expect(isTempOrSliceFileName('/ep1/actor_slice_02.wav')).toBe(true);
  });

  it('computeQATimingDiff reports no diff when identical and detects added/removed/replaced/typeChanged', () => {
    const baseMain = (id: string, dubberId: string, name: string, filePath: string): Track => ({
      id,
      dubberId,
      projectId: 'p',
      episodeId: 'e',
      participant: name,
      dubberName: name,
      character: name,
      filePath,
      role: 'dubber',
      type: 'DUBBER_FILE',
      isFix: false,
      status: 'recorded',
    });

    const qa: Track[] = [
      baseMain('d-1__a', 'd-1', 'Алекса', '/ep/a.wav'),
      baseMain('d-2__b', 'd-2', 'Борис', '/ep/b_v2.wav'),
      baseMain('d-3__c', 'd-3', 'Вера', '/ep/c.wav'),
      {
        ...baseMain('d-4__g', 'd-4', 'Глеб', '/ep/g.wav'),
      },
    ];

    // Identical
    const identicalDiff = computeQATimingDiff(qa, qa);
    expect(identicalDiff.hasDiff).toBe(false);
    expect(identicalDiff.qaCount).toBe(4);
    expect(identicalDiff.savedCount).toBe(4);

    // Divergent saved timing_state
    const saved: Track[] = [
      baseMain('d-1__a', 'd-1', 'Алекса', '/ep/a.wav'),
      baseMain('d-2__b', 'd-2', 'Борис', '/ep/b_v1.wav'), // replaced
      {
        ...baseMain('d-4__g_fix', 'd-4', 'Глеб (Фикс)', '/ep/g.wav'),
        role: 'fix',
        type: 'FIXES',
        isFix: true,
      }, // type changed (fix -> main)
      baseMain('d-5__old', 'd-5', 'Удалённый', '/ep/old.wav'), // removed
    ];

    const diff = computeQATimingDiff(saved, qa);
    expect(diff.hasDiff).toBe(true);
    expect(diff.addedCount).toBe(1);
    expect(diff.removedCount).toBe(1);
    expect(diff.replacedCount).toBe(1);
    expect(diff.typeChangedCount).toBe(1);
  });
});
