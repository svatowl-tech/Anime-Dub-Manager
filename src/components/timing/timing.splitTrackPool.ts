import { Track, SubtitleLine } from '../../types';
import { AudioClip } from './timing.types';
import { isFixTrack, normalizeName } from './timing.utils';

export interface SplitTrackCoverageGroups {
  groups: Map<string, Track[]>;
  trackToGroupKey: Map<string, string>;
}

function stripPartSuffix(raw: string): string {
  return normalizeName(raw || '')
    .replace(/\b(?:дорожка|слой|часть|part|track|layer|take|dub|фикс|fix)\s*\d*\b/gi, '')
    .replace(/[_-]+(?:part|track|layer|fix|\d+)$/gi, '')
    .trim();
}

/**
 * Вычисляет ключ логической группы покрытия для разделённых дорожек одного и того же даббера/роли.
 * Например, "Актёр (часть 1)" и "Актёр (часть 2)" с одной ролью попадут в одну группу.
 */
export function getSplitTrackGroupKey(track: Track): string {
  const actorBase = stripPartSuffix(track.dubberName || track.participant || 'dubber');
  const charBase = stripPartSuffix(track.character || track.characterName || 'character');
  return `${actorBase}::${charBase}`;
}

/**
 * Строит группы покрытия по всем не-фиксовым дорожкам.
 * Поддерживает произвольное количество частей N >= 2 для одного актёра/персонажа.
 */
export function buildSplitTrackCoverageGroups(tracks: Track[]): SplitTrackCoverageGroups {
  const groups = new Map<string, Track[]>();
  const trackToGroupKey = new Map<string, string>();

  for (const tr of tracks) {
    if (isFixTrack(tr)) continue;
    const key = getSplitTrackGroupKey(tr);
    const list = groups.get(key) || [];
    list.push(tr);
    groups.set(key, list);
    trackToGroupKey.set(tr.id, key);
  }

  return { groups, trackToGroupKey };
}

function measureWindowActivityRms(audioBuffer: AudioBuffer | undefined, startSec: number, endSec: number): number {
  if (!audioBuffer || typeof audioBuffer.getChannelData !== 'function') return 0;
  const sr = audioBuffer.sampleRate;
  const ch = audioBuffer.getChannelData(0);
  if (!ch || ch.length === 0 || sr <= 0) return 0;

  const sSample = Math.max(0, Math.floor(Math.max(0, startSec) * sr));
  const eSample = Math.min(ch.length, Math.ceil(Math.min(audioBuffer.duration, endSec) * sr));
  if (eSample <= sSample + 16) return 0;

  // Stride slightly on very long windows for speed without losing accuracy
  const step = eSample - sSample > 24000 ? 4 : 1;
  let sumSq = 0;
  let count = 0;
  for (let i = sSample; i < eSample; i += step) {
    const s = ch[i];
    sumSq += s * s;
    count++;
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

/**
 * Распределяет единый список субтитров по произвольному числу (N >= 2) разделённых дорожек одного даббера.
 * Если есть аудиобуферы, выбор дорожки определяется реальной акустической активностью в окне субтитра.
 * При отсутствии буферов субтитры не теряются (дорожка 3+ никогда не игнорируется).
 */
export function assignSubtitlesAcrossSplitTracks(
  mainTracks: Track[],
  matchedLines: SubtitleLine[],
  audioBuffers: Record<string, AudioBuffer | undefined>
): Record<string, SubtitleLine[]> {
  const result: Record<string, SubtitleLine[]> = {};
  mainTracks.forEach(t => {
    result[t.id] = [];
  });

  if (mainTracks.length === 0) return result;
  if (mainTracks.length === 1) {
    result[mainTracks[0].id] = [...matchedLines];
    return result;
  }

  const hasAnyBuffer = mainTracks.some(t => Boolean(audioBuffers[t.id]));
  const sorted = [...matchedLines].sort((a, b) => a.startSec - b.startSec);

  if (hasAnyBuffer) {
    // Compute baseline RMS thresholds per track to distinguish real speech from quiet room noise
    const minActiveRms = 0.015;
    for (const line of sorted) {
      const wStart = Math.max(0, line.startSec - 0.35);
      const wEnd = Math.max(wStart + 0.25, line.endSec + 0.35);

      let bestTrackIdx = -1;
      let bestRms = 0;
      const scores: number[] = mainTracks.map((tr, idx) => {
        const rms = measureWindowActivityRms(audioBuffers[tr.id], wStart, wEnd);
        if (rms > bestRms) {
          bestRms = rms;
          bestTrackIdx = idx;
        }
        return rms;
      });

      if (bestTrackIdx !== -1 && bestRms >= minActiveRms) {
        // Assign to the track with strongest vocal energy inside this subtitle window
        result[mainTracks[bestTrackIdx].id].push(line);
        // If another sibling track ALSO has strong speech (simultaneous split layer), mirror it there too
        for (let idx = 0; idx < mainTracks.length; idx++) {
          if (idx === bestTrackIdx) continue;
          if (scores[idx] >= bestRms * 0.55 && scores[idx] >= minActiveRms * 1.4) {
            result[mainTracks[idx].id].push(line);
          }
        }
      } else {
        // Fallback when this subtitle sits outside available audio activity: keep on primary track 0
        result[mainTracks[0].id].push(line);
      }
    }

    return result;
  }

  // Fallback without decoded buffers: assign overlapping lines cyclically across tracks 1..N-1,
  // ensuring every track from 0..N-1 receives valid reference lines instead of dropping track 2+
  const lastEndByTrack = mainTracks.map(() => -Infinity);
  for (const line of sorted) {
    let targetIdx = lastEndByTrack.findIndex(endSec => line.startSec >= endSec);
    if (targetIdx === -1) {
      // All tracks currently occupied — pick the track that ends earliest
      let earliestEnd = Infinity;
      targetIdx = 0;
      for (let i = 0; i < lastEndByTrack.length; i++) {
        if (lastEndByTrack[i] < earliestEnd) {
          earliestEnd = lastEndByTrack[i];
          targetIdx = i;
        }
      }
    }
    result[mainTracks[targetIdx].id].push(line);
    lastEndByTrack[targetIdx] = line.endSec;
  }

  return result;
}

/**
 * Проверяет, озвучен ли субтитр хотя бы одной из разделённых дорожек одного и того же даббера/роли.
 * Предотвращает ложные маркеры «Пропущено», когда одна запись разбита на 2+ файла при едином списке субтитров.
 */
export function isSubtitleCoveredInTrackGroup(params: {
  trackId: string;
  subIdStr: string;
  sub: SubtitleLine;
  tracks: Track[];
  clipsMap: Record<string, AudioClip[]>;
  rescuedSubKeys?: Set<string>;
  toleranceSec?: number;
}): { covered: boolean; coveringTrackId?: string } {
  const {
    trackId,
    subIdStr,
    sub,
    tracks,
    clipsMap,
    rescuedSubKeys,
    toleranceSec = 0.35,
  } = params;

  const { groups, trackToGroupKey } = buildSplitTrackCoverageGroups(tracks);
  const groupKey = trackToGroupKey.get(trackId);
  const siblingTracks = groupKey ? groups.get(groupKey) || [] : [];
  const candidates = siblingTracks.length > 0
    ? siblingTracks
    : tracks.filter(t => t.id === trackId);

  const subDur = Math.max(0.25, sub.endSec - sub.startSec);
  const minRequiredOverlap = Math.min(0.28, subDur * 0.35);

  for (const tr of candidates) {
    if (rescuedSubKeys?.has(`${tr.id}_${subIdStr}`)) {
      return { covered: true, coveringTrackId: tr.id };
    }
    const trClips = clipsMap[tr.id] || [];
    const hit = trClips.some(c => {
      if (c.coveredSubIds?.includes(subIdStr) || c.matchedSubId === subIdStr) return true;
      if (c.isPhysics || c.durationSec >= 90) return false;
      const cs = c.clipStartSec + (c.offsetSec || 0);
      const ce = cs + c.durationSec;
      const ov = Math.min(ce, sub.endSec + toleranceSec) - Math.max(cs, sub.startSec - toleranceSec);
      return ov >= minRequiredOverlap;
    });
    if (hit) {
      return { covered: true, coveringTrackId: tr.id };
    }
  }

  return { covered: false };
}
