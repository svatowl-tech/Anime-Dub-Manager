import { Track } from '../../types';
import { AudioClip } from './timing.types';
import { TIMING_RULES } from './timing.rules';
import { isFixTrack, normalizeName } from './timing.utils';

export interface FixTrackMatchResult {
  mainTrack: Track | null;
  matchReason: string;
}

export interface PostStitchIntegrityResult {
  ok: boolean;
  reasons: string[];
  details: {
    mainTracksBefore: number;
    mainTracksAfter: number;
    dialoguePhrasesBefore: number;
    dialoguePhrasesAfter: number;
  };
}

/**
 * Строгое сопоставление дорожки фикса со своей основной дорожкой.
 * Исключает опасный fallback на mainTracks[0], из-за которого при вшитии 4 дорожки могли схлопываться в 1.
 */
export function matchFixTrackToMainTrack(params: {
  fixTrack: Track;
  mainTracks: Track[];
  audioBuffers: Record<string, AudioBuffer | undefined>;
  clipsMap: Record<string, AudioClip[]>;
}): FixTrackMatchResult {
  const { fixTrack, mainTracks, audioBuffers, clipsMap } = params;
  if (mainTracks.length === 0) {
    return { mainTrack: null, matchReason: 'Нет подходящей основной дорожки для фикса' };
  }

  const targetId = (fixTrack as Track & { targetMainTrackId?: string }).targetMainTrackId;
  if (targetId) {
    const exact = mainTracks.find(mt => mt.id === targetId);
    if (exact) return { mainTrack: exact, matchReason: 'targetMainTrackId' };
  }

  const strippedId = fixTrack.id.replace(/_fix(?:_\d+)?$/i, '');
  const byStripped = mainTracks.find(mt => mt.id === strippedId);
  if (byStripped) return { mainTrack: byStripped, matchReason: 'stripped_id' };

  const fixIdxMatch = fixTrack.id.match(/_fix_(\d+)$/i);
  const fixTrackNum = fixIdxMatch
    ? parseInt(fixIdxMatch[1], 10)
    : (fixTrack as Track & { subTrackIndex?: number }).subTrackIndex;
  if (fixTrackNum !== undefined) {
    const bySubIdx = mainTracks.filter(mt => (mt as Track & { subTrackIndex?: number }).subTrackIndex === fixTrackNum);
    if (bySubIdx.length === 1) {
      return { mainTrack: bySubIdx[0], matchReason: 'subTrackIndex' };
    }
  }

  if (mainTracks.length === 1) {
    return { mainTrack: mainTracks[0], matchReason: 'single_actor_main_track' };
  }

  // Match by normalized character name + closest duration when actor owns multiple main tracks
  const fixChar = normalizeName(fixTrack.character || fixTrack.characterName || '');
  const sameCharTracks = fixChar
    ? mainTracks.filter(mt => normalizeName(mt.character || mt.characterName || '') === fixChar)
    : [];

  if (sameCharTracks.length === 1) {
    return { mainTrack: sameCharTracks[0], matchReason: 'unique_character_match' };
  }

  const pool = sameCharTracks.length > 1 ? sameCharTracks : [];
  if (pool.length === 0) {
    // Ambiguous across multiple tracks of different characters — do NOT silently pick mainTracks[0]
    return {
      mainTrack: null,
      matchReason: `Не удалось однозначно сопоставить фикс «${fixTrack.participant || fixTrack.id}» среди ${mainTracks.length} основных дорожек`,
    };
  }

  const fixBuf = audioBuffers[fixTrack.id];
  const fixClips = clipsMap[fixTrack.id] || [];
  const fixDuration = fixBuf ? fixBuf.duration : (fixClips[fixClips.length - 1]?.clipStartSec || 0);

  let best: Track | null = null;
  let bestDiff = Infinity;
  let secondDiff = Infinity;
  for (const mt of pool) {
    const buf = audioBuffers[mt.id];
    const mtClips = clipsMap[mt.id] || [];
    const dur = buf ? buf.duration : (mtClips[mtClips.length - 1]?.clipStartSec || 0);
    const diff = Math.abs(dur - fixDuration);
    if (diff < bestDiff) {
      secondDiff = bestDiff;
      bestDiff = diff;
      best = mt;
    } else if (diff < secondDiff) {
      secondDiff = diff;
    }
  }

  if (best && (secondDiff - bestDiff >= 0.5 || bestDiff <= 1.0)) {
    return { mainTrack: best, matchReason: 'character_and_duration_match' };
  }

  return {
    mainTrack: null,
    matchReason: `Неоднозначное соответствие фикса «${fixTrack.participant || fixTrack.id}» — требуется ручная проверка`,
  };
}

/**
 * Пост-гейт целостности после вшития фиксов.
 * Блокирует результат и инициирует атомарный откат при потере дорожек, опустении дорожки или потере >30% фраз.
 */
export function validatePostStitchIntegrity(params: {
  tracksBefore: Track[];
  clipsBefore: Record<string, AudioClip[]>;
  tracksAfter: Track[];
  clipsAfter: Record<string, AudioClip[]>;
  replacedFullTrackIds?: Set<string>;
  maxAllowedLossRatio?: number;
}): PostStitchIntegrityResult {
  const {
    tracksBefore,
    clipsBefore,
    tracksAfter,
    clipsAfter,
    replacedFullTrackIds = new Set<string>(),
    maxAllowedLossRatio = TIMING_RULES.STITCH_MAX_ALLOWED_PHRASE_LOSS_RATIO,
  } = params;

  const reasons: string[] = [];
  const mainBefore = tracksBefore.filter(t => !isFixTrack(t));
  const mainAfter = tracksAfter.filter(t => !isFixTrack(t));
  const afterTrackIds = new Set(tracksAfter.map(t => t.id));

  let dialoguePhrasesBefore = 0;
  let dialoguePhrasesAfter = 0;

  if (mainAfter.length < mainBefore.length) {
    reasons.push(
      `Потеряны основные дорожки при вшитии: было ${mainBefore.length}, стало ${mainAfter.length}.`
    );
  }

  for (const mt of mainBefore) {
    const label = mt.participant || mt.dubberName || mt.id;
    const beforeList = clipsBefore[mt.id] || [];
    const afterList = clipsAfter[mt.id] || [];

    const beforeDialogue = beforeList.filter(c => !c.isPhysics).length;
    const afterDialogue = afterList.filter(c => !c.isPhysics).length;
    dialoguePhrasesBefore += beforeDialogue;
    dialoguePhrasesAfter += afterDialogue;

    if (!afterTrackIds.has(mt.id)) {
      reasons.push(`Основная дорожка «${label}» исчезла из списка дорожек.`);
      continue;
    }

    if (beforeList.length > 0 && afterList.length === 0) {
      reasons.push(`Основная дорожка «${label}» полностью опустела (было клипов: ${beforeList.length}).`);
      continue;
    }

    if (beforeDialogue >= 3 && !replacedFullTrackIds.has(mt.id)) {
      const lossRatio = (beforeDialogue - afterDialogue) / beforeDialogue;
      if (lossRatio > maxAllowedLossRatio) {
        const lostPct = Math.round(lossRatio * 100);
        reasons.push(
          `На дорожке «${label}» пропало ${lostPct}% речевых фраз (${beforeDialogue} → ${afterDialogue}).`
        );
      }
    } else if (beforeDialogue >= 3 && replacedFullTrackIds.has(mt.id)) {
      // Even in full-replacement mode, refuse catastrophic collapse below 70%
      if (afterDialogue < Math.ceil(beforeDialogue * (1 - maxAllowedLossRatio))) {
        reasons.push(
          `Полная замена дорожки «${label}» содержит подозрительно мало фраз (${afterDialogue} вместо ${beforeDialogue}).`
        );
      }
    }
  }

  for (const [clipTrackId, clipList] of Object.entries(clipsAfter)) {
    if ((clipList || []).length > 0 && !afterTrackIds.has(clipTrackId)) {
      reasons.push(`Обнаружены клипы (${clipList.length}), ссылающиеся на несуществующую дорожку.`);
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    details: {
      mainTracksBefore: mainBefore.length,
      mainTracksAfter: mainAfter.length,
      dialoguePhrasesBefore,
      dialoguePhrasesAfter,
    },
  };
}
