import { describe, it, expect } from 'vitest';
import { isFixTrack } from '../src/components/timing/timing.utils';
import { validatePostStitchIntegrity } from '../src/components/timing/timing.stitchIntegrity';
import { prepareQATracksForTiming } from '../src/lib/qaTimingHelper';
import type { Episode, Track } from '../src/types';
import type { AudioClip } from '../src/components/timing/timing.types';

const makeClip = (trackId: string, idx: number, isFix = false, sourceAudioPath?: string): AudioClip => ({
  id: isFix ? `clip_${trackId}_fullfix_${idx}` : `clip_${trackId}_${idx}`,
  trackId,
  dubberName: trackId,
  characterName: 'Персонаж',
  clipStartSec: idx * 5,
  durationSec: 2,
  sourceStartSec: idx * 5,
  sourceEndSec: idx * 5 + 2,
  sourceAudioPath,
  text: `Фраза ${idx + 1}`,
  volumePercent: 100,
  isFix,
  offsetSec: 0,
});

describe('Fix stitching regression (Episode #9: 4 -> 1 tracks collapse & duplicate timestamp fixes)', () => {
  it('keeps role="dubber" main tracks classified as main even when filePath points to a fix file', () => {
    const replacedMainTrack: Track = {
      id: 'dub1__genshen',
      projectId: 'p1',
      episodeId: 'e9',
      participant: 'Женьшень',
      character: 'Персонаж 1',
      dubberName: 'Женьшень',
      characterName: 'Персонаж 1',
      filePath: 'I:\\YandexDisk\\Озвучка\\Некий ITEM тёмной стороны\\Episode_9\\Fixes\\Женьшень_fix_1796586170247.wav',
      role: 'dubber',
      status: 'recorded',
      files: [],
      comments: [],
    };
    expect(isFixTrack(replacedMainTrack)).toBe(false);

    const realFixTrack: Track = {
      ...replacedMainTrack,
      id: 'dub1__genshen_fix_1',
      participant: 'Женьшень (Фикс 1)',
      role: 'fix',
    };
    expect(isFixTrack(realFixTrack)).toBe(true);

    const untypedLegacyFix = {
      id: 'legacy_1',
      participant: 'Legacy',
      filePath: 'I:\\audio\\actor_fix_v2.wav',
    };
    expect(isFixTrack(untypedLegacyFix)).toBe(true);
  });

  it('passes post-stitch integrity (4 -> 4) when 3 of 4 main tracks undergo Scenario 1 full replacement', () => {
    const actors = [
      { id: 'dub1__genshen', name: 'Женьшень', count: 31, replaced: true },
      { id: 'dub2__vorobeika', name: 'Воробейка', count: 20, replaced: false },
      { id: 'dub3__bonique', name: 'Bonique', count: 14, replaced: true },
      { id: 'dub4__kitsune', name: 'Kitsune', count: 100, replaced: true },
    ];

    const tracksBefore: Track[] = [];
    const clipsBefore: Record<string, AudioClip[]> = {};
    const tracksAfter: Track[] = [];
    const clipsAfter: Record<string, AudioClip[]> = {};
    const replacedFullTrackIds = new Set<string>();

    for (const actor of actors) {
      const mainTrack: Track = {
        id: actor.id,
        projectId: 'p1',
        episodeId: 'e9',
        participant: actor.name,
        character: actor.name,
        dubberName: actor.name,
        characterName: actor.name,
        filePath: `I:\\YandexDisk\\Episode_9\\${actor.name}.wav`,
        role: 'dubber',
        status: 'recorded',
        files: [],
        comments: [],
      };
      tracksBefore.push(mainTrack);
      clipsBefore[actor.id] = Array.from({ length: actor.count }, (_, i) => makeClip(actor.id, i, false));

      if (actor.replaced) {
        const fixPath = `I:\\YandexDisk\\Episode_9\\Fixes\\${actor.name}_fix_1796586170247.wav`;
        tracksBefore.push({
          ...mainTrack,
          id: `${actor.id}_fix`,
          participant: `${actor.name} (Фикс)`,
          filePath: fixPath,
          role: 'fix',
        });
        clipsBefore[`${actor.id}_fix`] = Array.from({ length: actor.count }, (_, i) =>
          makeClip(`${actor.id}_fix`, i, true, fixPath)
        );
        tracksAfter.push({
          ...mainTrack,
          filePath: fixPath,
          role: 'dubber',
        });
        clipsAfter[actor.id] = Array.from({ length: actor.count }, (_, i) =>
          makeClip(actor.id, i, true, fixPath)
        );
        replacedFullTrackIds.add(actor.id);
      } else {
        tracksAfter.push(mainTrack);
        clipsAfter[actor.id] = clipsBefore[actor.id];
      }
    }

    const result = validatePostStitchIntegrity({
      tracksBefore,
      clipsBefore,
      tracksAfter,
      clipsAfter,
      replacedFullTrackIds,
    });

    expect(result.ok).toBe(true);
    expect(result.details.mainTracksBefore).toBe(4);
    expect(result.details.mainTracksAfter).toBe(4);
    expect(result.reasons).toEqual([]);
  });

  it('ignores Unix timestamps in fix filenames and deduplicates duplicate fix paths across slashes and case', () => {
    const episode: Episode = {
      id: 'ep9',
      projectId: 'proj1',
      episodeNumber: 9,
      status: 'in_progress',
      assignments: [
        {
          id: 'a1',
          episodeId: 'ep9',
          characterName: 'Персонаж 1',
          dubberId: 'd1',
          dubber: { id: 'd1', nickname: 'Женьшень', role: 'dubber' } as any,
          status: 'fixes_needed',
        },
      ],
      uploads: [
        {
          id: 'u_main',
          episodeId: 'ep9',
          assignmentId: 'a1',
          type: 'DUBBER_FILE',
          path: 'I:\\YandexDisk\\Episode_9\\Женьшень.wav',
          size: 4600000,
          createdAt: '2026-12-19T10:00:00.000Z',
          uploadedById: 'd1',
        } as any,
        {
          id: 'u_fix_1',
          episodeId: 'ep9',
          assignmentId: 'a1',
          type: 'FIXES',
          isFix: true,
          path: 'I:\\YandexDisk\\Episode_9\\Fixes\\Женьшень_fix_1796586170247.wav',
          size: 4600000,
          createdAt: '2026-12-20T10:00:00.000Z',
          uploadedById: 'd1',
        } as any,
        {
          id: 'u_fix_dup',
          episodeId: 'ep9',
          assignmentId: 'a1',
          type: 'FIXES',
          isFix: true,
          path: 'i:/yandexdisk/episode_9/fixes/женьшень_fix_1796586170247.wav',
          size: 4600000,
          createdAt: '2026-12-20T10:05:00.000Z',
          uploadedById: 'd1',
        } as any,
      ],
    } as any;

    const manifestTracks = [
      {
        id: 'm1',
        name: 'Женьшень_fix_1796586170247.wav',
        path: 'I:/YandexDisk/Episode_9/Fixes/Женьшень_fix_1796586170247.wav',
        size: 4600000,
        dubberNick: 'Женьшень',
      },
    ];

    const result = prepareQATracksForTiming(episode, manifestTracks);
    expect(result).toHaveLength(1);
    const snippets = result[0].patchSnippets || [];
    expect(snippets).toHaveLength(1);
    expect(snippets[0].trackIndex).toBeNull();
  });

  it('extracts valid small sub-track index even when preceded by a timestamp', () => {
    const episode: Episode = {
      id: 'ep9',
      projectId: 'proj1',
      episodeNumber: 9,
      status: 'in_progress',
      assignments: [
        {
          id: 'a1',
          episodeId: 'ep9',
          characterName: 'Персонаж 1',
          dubberId: 'd1',
          dubber: { id: 'd1', nickname: 'Женьшень', role: 'dubber' } as any,
          status: 'fixes_needed',
        },
      ],
      uploads: [
        {
          id: 'u_main',
          episodeId: 'ep9',
          assignmentId: 'a1',
          type: 'DUBBER_FILE',
          path: 'I:\\Episode_9\\Женьшень.wav',
          size: 5000000,
          createdAt: '2026-12-19T10:00:00.000Z',
          uploadedById: 'd1',
        } as any,
        {
          id: 'u_fix_sub2',
          episodeId: 'ep9',
          assignmentId: 'a1',
          type: 'FIXES',
          isFix: true,
          path: 'I:\\Episode_9\\Fixes\\Женьшень_fix_1796586170247_дорожка2.wav',
          size: 2000000,
          createdAt: '2026-12-20T10:00:00.000Z',
          uploadedById: 'd1',
        } as any,
      ],
    } as any;

    const result = prepareQATracksForTiming(episode, []);
    expect(result[0].patchSnippets).toHaveLength(1);
    expect(result[0].patchSnippets?.[0].trackIndex).toBe(2);
  });
});
