import { Episode, Participant, SubtitleLine } from '../../types';
import {
  BatchCandidateScore,
  BatchMatchConfidence,
  BatchMatchReason,
  SpeechPhraseInterval,
} from './trackBatchTypes';

export interface EpisodeDubberEntry {
  dubberId: string;
  nickname: string;
  characters: string[];
  aliases: string[];
  inEpisode: boolean;
}

export interface FilenameMatchResult {
  isFix: boolean;
  detectedFixKeyword: string | null;
  tokens: string[];
  suggestedAliasToken: string;
  bestDubberId: string;
  confidence: BatchMatchConfidence;
  primaryReason: BatchMatchReason;
  primaryDetail: string;
  candidates: BatchCandidateScore[];
}

export interface TimingScoreInput {
  phrases: SpeechPhraseInterval[];
  subLines: SubtitleLine[];
  dubbers: EpisodeDubberEntry[];
  characterAliases?: Record<string, string>;
  toleranceSec?: number;
}

const CYR_TO_LAT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh',
  з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu',
  я: 'ya',
};

const LAT_MULTI_TO_CYR: Array<[RegExp, string]> = [
  [/shch/g, 'щ'],
  [/sch/g, 'щ'],
  [/zh/g, 'ж'],
  [/kh/g, 'х'],
  [/ts/g, 'ц'],
  [/ch/g, 'ч'],
  [/sh/g, 'ш'],
  [/yu/g, 'ю'],
  [/iu/g, 'ю'],
  [/ya/g, 'я'],
  [/ia/g, 'я'],
  [/yo/g, 'е'],
  [/ye/g, 'е'],
  [/ph/g, 'ф'],
  [/th/g, 'т'],
  [/ck/g, 'к'],
  [/qu/g, 'к'],
];

const LAT_CHAR_TO_CYR: Record<string, string> = {
  a: 'а', b: 'б', c: 'к', d: 'д', e: 'е', f: 'ф', g: 'г', h: 'х',
  i: 'и', j: 'ж', k: 'к', l: 'л', m: 'м', n: 'н', o: 'о', p: 'п',
  q: 'к', r: 'р', s: 'с', t: 'т', u: 'у', v: 'в', w: 'в', x: 'кс',
  y: 'й', z: 'з',
};

const NOISE_WORDS = new Set([
  'wav', 'flac', 'mp3', 'ogg', 'm4a', 'aac', 'wma', 'aiff', 'pcm',
  'raw', 'dub', 'rec', 'voice', 'vocal', 'vocals', 'audio', 'sound', 'track',
  'layer', 'take', 'ver', 'version', 'vers', 'final', 'fin', 'master', 'mix',
  'mixed', 'clean', 'cleaned', 'denoise', 'denoised', 'eq', 'mono', 'stereo',
  'export', 'ready', 'done', 'new', 'old', 'copy', 'full', 'part', 'ep', 'eps',
  'episode', 'seria', 'seriya', 'ser', 'season', 's', 'дорожка', 'слой', 'дубль',
  'версия', 'финал', 'чистовик', 'черновик', 'звук', 'аудио', 'голос', 'озвучка',
  'серия', 'сер', 'эпизод', 'сезон', 'моно', 'стерео', 'новая', 'новый', 'копия',
  'часть', 'тест', 'test', 'draft', 'backup', 'edit', 'edited', 'timed', 'timing',
  'тайминг', 'норм', 'norm', 'normalized', 'loud', 'quiet',
]);

const FIX_KEYWORD_REGEX =
  /(?:^|[^\p{L}\p{N}])(fix(?:ed|es)?|фикс(?:ы|ов|а|у|ом)?|правк[аиуе]|правок|исправл(?:ение|ения|ено|енная)?)(?:[\s_.-]*\d+)?(?=$|[^\p{L}\p{N}])/iu;

export const AUDIO_FILE_EXTENSIONS = new Set([
  'wav', 'flac', 'mp3', 'ogg', 'm4a', 'aac', 'opus', 'wma', 'aif', 'aiff',
]);

export function isAudioFileName(fileName: string): boolean {
  if (!fileName) return false;
  const idx = fileName.lastIndexOf('.');
  if (idx === -1) return false;
  return AUDIO_FILE_EXTENSIONS.has(fileName.slice(idx + 1).toLowerCase());
}

/**
 * Detects fix marker words: fix, фикс, правки, правка, etc.
 */
export function detectFixFromFilename(fileName: string): { isFix: boolean; keyword: string | null } {
  const base = stripExtension(fileName);
  const match = base.match(FIX_KEYWORD_REGEX);
  if (!match) return { isFix: false, keyword: null };
  return { isFix: true, keyword: match[1] };
}

export function stripExtension(fileName: string): string {
  if (!fileName) return '';
  return fileName.replace(/\.[a-z0-9]{1,6}$/i, '');
}

/**
 * Lowercase, replace ё->е, keep only Unicode letters and digits.
 */
export function normalizeForMatch(value: string): string {
  if (!value) return '';
  return String(value)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

export function cyrillicToLatin(value: string): string {
  const lower = String(value || '').toLowerCase().replace(/ё/g, 'е');
  let out = '';
  for (const ch of lower) {
    out += CYR_TO_LAT[ch] !== undefined ? CYR_TO_LAT[ch] : ch;
  }
  return out.replace(/[^a-z0-9]+/g, '');
}

export function latinToCyrillic(value: string): string {
  let s = String(value || '').toLowerCase();
  for (const [re, repl] of LAT_MULTI_TO_CYR) {
    s = s.replace(re, repl);
  }
  let out = '';
  for (const ch of s) {
    out += LAT_CHAR_TO_CYR[ch] !== undefined ? LAT_CHAR_TO_CYR[ch] : ch;
  }
  return out.replace(/[^\u0400-\u04FF0-9]+/g, '');
}

/**
 * Phonetic skeleton collapsing common spelling variations between transliterations
 * (e.g. Kseniya/Ksenia/Ksenija, Shch/Sch, SvatOwl/СватОвл, ee/i, oo/u, double letters).
 */
export function toPhoneticLatinSkeleton(value: string): string {
  let s = cyrillicToLatin(value);
  s = s
    .replace(/shch|sch/g, 'sh')
    .replace(/ph/g, 'f')
    .replace(/kh/g, 'h')
    .replace(/ck/g, 'k')
    .replace(/qu/g, 'k')
    .replace(/ts/g, 'c')
    .replace(/iya|ia|ya/g, 'ia')
    .replace(/iyu|iu|yu/g, 'iu')
    .replace(/yo|ye/g, 'e')
    .replace(/iy|yi|ij|ji|ie|ei/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/ee/g, 'i')
    .replace(/w/g, 'v')
    .replace(/j/g, 'y')
    .replace(/q/g, 'k')
    .replace(/y/g, 'i')
    .replace(/(.)\1+/g, '$1');
  return s;
}

function hasCyrillic(value: string): boolean {
  return /[\u0400-\u04FF]/.test(value);
}

function hasLatin(value: string): boolean {
  return /[a-zA-Z]/.test(value);
}

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);

  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

export function normalizedSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  return Math.max(0, 1 - levenshteinDistance(a, b) / maxLen);
}

/**
 * Cleans technical noise from a filename and returns semantic tokens + compound phrases.
 */
export function extractFilenameTokens(fileName: string): string[] {
  let base = stripExtension(fileName);

  // Strip common technical markers (dates, timestamps, bitrates, sample rates, episode codes)
  // First strip leading 00_timed_ and normalize underscores/brackets so \b boundaries work reliably
  base = base
    .replace(/^00_timed_/i, ' ')
    .replace(/[#@]+/g, ' ')
    .replace(/[\[\](){}<>«»"'`]+/g, ' | ')
    .replace(/_+/g, ' | ')
    .replace(/\b\d{4}[-.]\d{2}[-.]\d{2}\b/g, ' ')
    .replace(/\b\d{2}[-.]\d{2}[-.]\d{4}\b/g, ' ')
    .replace(/\b\d{2}[:.-]\d{2}[:.-]\d{2}\b/g, ' ')
    .replace(/\b\d{2,3}\s*(?:khz|hz|bit|kbps|fps)\b/gi, ' ')
    .replace(/\b(?:44100|48000|96000|16bit|24bit|32bit|320kbps|192kbps|128kbps)\b/gi, ' ')
    .replace(/\b[se]\d{1,2}[ex]\d{1,3}\b/gi, ' ')
    .replace(/\b(?:ep|eps|episode|серия|сер|эп|эпизод|take|layer|track|дорожка|слой|ver|v)\s*[_.-]*\d+\b/gi, ' ')
    .replace(new RegExp(FIX_KEYWORD_REGEX.source, 'giu'), ' ')
    .replace(/[\-–—./\\,;:+*=!~]+/g, ' | ');

  const rawChunks = base
    .split('|')
    .map((c) => c.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const tokens: string[] = [];
  const seenNorm = new Set<string>();

  const pushToken = (tok: string) => {
    const cleaned = tok.replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    const norm = normalizeForMatch(cleaned);
    if (!norm || norm.length < 2) return;
    if (/^\d+$/.test(norm)) return;
    if (NOISE_WORDS.has(cleaned.toLowerCase()) || NOISE_WORDS.has(norm)) return;
    if (seenNorm.has(norm)) return;
    seenNorm.add(norm);
    tokens.push(cleaned);
  };

  for (const chunk of rawChunks) {
    // Keep multi-word chunk if it contains non-noise words (useful for full character names or compound nicks)
    const words = chunk.split(/\s+/).filter(Boolean);
    const filteredWords = words.filter((w) => {
      const wn = normalizeForMatch(w);
      return wn.length >= 2 && !/^\d+$/.test(wn) && !NOISE_WORDS.has(w.toLowerCase()) && !NOISE_WORDS.has(wn);
    });

    if (filteredWords.length >= 2) {
      pushToken(filteredWords.join(' '));
    }
    for (const w of filteredWords) {
      pushToken(w);
      // Also split camelCase sub-tokens for long words only when no conflict (e.g. "SvatOwlNaruto")
      if (/[a-zа-яё][A-ZА-ЯЁ]/.test(w)) {
        const camelParts = w.split(/(?<=[a-zа-яё])(?=[A-ZА-ЯЁ])/);
        if (camelParts.length >= 2 && camelParts.every((p) => normalizeForMatch(p).length >= 3)) {
          for (const cp of camelParts) pushToken(cp);
        }
      }
    }
  }

  return tokens;
}

/**
 * Picks the cleanest candidate token from a filename to suggest as a global dubber alias.
 */
export function pickBestAliasToken(tokens: string[], fallbackFileName: string): string {
  const meaningful = tokens.filter((t) => {
    const n = normalizeForMatch(t);
    return n.length >= 2 && !/^\d+$/.test(n);
  });
  if (meaningful.length > 0) {
    // Prefer single-word token if first token is multi-word sentence; otherwise first token
    const first = meaningful[0];
    if (first.includes(' ') && meaningful.length > 1) {
      return meaningful[1];
    }
    return first;
  }
  return stripExtension(fallbackFileName).trim();
}

/**
 * Deduplicates and appends a new alias to a participant's global filenameAliases list.
 */
export function mergeParticipantAlias(existingAliases: string[] | undefined, newAlias: string): string[] {
  const cleanNew = newAlias.trim();
  const base = Array.isArray(existingAliases) ? existingAliases.filter((a) => typeof a === 'string' && a.trim()) : [];
  if (!cleanNew) return base;

  const normNew = normalizeForMatch(cleanNew);
  if (!normNew) return base;

  const exists = base.some((a) => normalizeForMatch(a) === normNew);
  if (exists) return base;

  return [...base, cleanNew];
}

/**
 * Builds deduplicated dubber entries for matching (episode participants prioritized).
 */
export function buildEpisodeDubberEntries(
  episode: Episode | null | undefined,
  allParticipants: Participant[] = []
): EpisodeDubberEntry[] {
  const map = new Map<string, EpisodeDubberEntry>();
  const participantById = new Map<string, Participant>();

  for (const p of allParticipants) {
    if (p && p.id) participantById.set(p.id, p);
  }

  for (const a of episode?.assignments || []) {
    const dubberId = a.substituteId || a.dubberId;
    if (!dubberId) continue;

    const fullParticipant = participantById.get(dubberId) || a.substitute || a.dubber;
    const nickname = (fullParticipant?.nickname || a.substitute?.nickname || a.dubber?.nickname || '').trim() || dubberId;
    const aliases = fullParticipant?.filenameAliases || [];

    let entry = map.get(dubberId);
    if (!entry) {
      entry = {
        dubberId,
        nickname,
        characters: [],
        aliases: [...aliases],
        inEpisode: true,
      };
      map.set(dubberId, entry);
    }

    if (a.characterName) {
      const charTrim = a.characterName.trim();
      if (charTrim && !entry.characters.some((c) => normalizeForMatch(c) === normalizeForMatch(charTrim))) {
        entry.characters.push(charTrim);
      }
    }
  }

  // Also include project-assigned or remaining participants so curator can manually assign & learn aliases
  for (const p of allParticipants) {
    if (!p?.id || map.has(p.id)) continue;
    map.set(p.id, {
      dubberId: p.id,
      nickname: (p.nickname || p.id).trim(),
      characters: [],
      aliases: [...(p.filenameAliases || [])],
      inEpisode: false,
    });
  }

  return Array.from(map.values());
}

interface CompareResult {
  score: number;
  kind: 'exact' | 'translit' | 'fuzzy' | 'none';
}

function compareStringsForMatch(token: string, target: string): CompareResult {
  const nt = normalizeForMatch(token);
  const ng = normalizeForMatch(target);
  if (!nt || !ng || nt.length < 2 || ng.length < 2) {
    return { score: 0, kind: 'none' };
  }

  // 1. Exact normalized match
  if (nt === ng) {
    return { score: 100, kind: 'exact' };
  }

  // 2. Transliteration & phonetic skeleton match
  const lt = cyrillicToLatin(token);
  const lg = cyrillicToLatin(target);
  const pt = toPhoneticLatinSkeleton(token);
  const pg = toPhoneticLatinSkeleton(target);
  const crossScript = (hasCyrillic(token) && hasLatin(target)) || (hasLatin(token) && hasCyrillic(target));

  if (lt && lg && lt === lg) {
    return { score: crossScript ? 96 : 98, kind: 'translit' };
  }

  if (pt && pg && pt.length >= 3 && pt === pg) {
    return { score: 92, kind: 'translit' };
  }

  // 3. Substring containment (e.g. "SvatOwl2025" containing "SvatOwl", or "Мишаня" containing "Миша")
  const minContainsLen = 4;
  if (ng.length >= minContainsLen && nt.includes(ng) && ng.length / nt.length >= 0.45) {
    return { score: 86, kind: 'exact' };
  }
  if (nt.length >= minContainsLen && ng.includes(nt) && nt.length / ng.length >= 0.55) {
    return { score: 80, kind: 'exact' };
  }
  if (pg.length >= minContainsLen && pt.includes(pg) && pg.length / pt.length >= 0.45) {
    return { score: 84, kind: 'translit' };
  }
  if (pt.length >= minContainsLen && pg.includes(pt) && pt.length / pg.length >= 0.55) {
    return { score: 78, kind: 'translit' };
  }

  // 4. Bounded Levenshtein fuzzy match (never match very short 2-3 char tokens fuzzily)
  if (pt.length >= 4 && pg.length >= 4) {
    const sim = normalizedSimilarity(pt, pg);
    const dist = levenshteinDistance(pt, pg);
    const maxAllowedDist = Math.max(pt.length, pg.length) >= 8 ? 2 : 1;
    if (dist <= maxAllowedDist && sim >= 0.72) {
      return { score: Math.round(52 + sim * 26), kind: 'fuzzy' };
    }
  }

  return { score: 0, kind: 'none' };
}

/**
 * Principle 1 + Character portion of Principle 2:
 * Matches an audio filename against global aliases, dubber nicknames (with transliteration),
 * and episode character names (including project characterAliases).
 */
export function matchFilenameToDubbers(
  fileName: string,
  dubbers: EpisodeDubberEntry[],
  characterAliases: Record<string, string> = {}
): FilenameMatchResult {
  const { isFix, keyword: detectedFixKeyword } = detectFixFromFilename(fileName);
  const tokens = extractFilenameTokens(fileName);
  const suggestedAliasToken = pickBestAliasToken(tokens, fileName);

  // Build normalized alias -> canonical character name map
  const charAliasMap = new Map<string, string>();
  for (const [alias, canonical] of Object.entries(characterAliases || {})) {
    const na = normalizeForMatch(alias);
    if (na && canonical) charAliasMap.set(na, canonical);
  }

  // Also test the full stripped stem against compact nicknames (e.g. "SvatOwl_01.wav")
  const rawBaseNorm = normalizeForMatch(
    stripExtension(fileName).replace(new RegExp(FIX_KEYWORD_REGEX.source, 'giu'), ' ')
  );
  const candidateTokens = [...tokens];
  if (rawBaseNorm && rawBaseNorm.length >= 3 && !candidateTokens.some((t) => normalizeForMatch(t) === rawBaseNorm)) {
    candidateTokens.push(rawBaseNorm);
  }

  const candidateScores: BatchCandidateScore[] = [];

  for (const entry of dubbers) {
    let bestScore = 0;
    let bestReason: BatchMatchReason = 'unknown';
    let bestDetail = '';
    let bestMatchedChar: string | undefined;
    let bestToken: string | undefined;

    // Prioritize episode dubbers slightly only when scores tie
    const epBonus = entry.inEpisode ? 3 : 0;

    // A) Global saved filenameAliases (highest priority)
    for (const alias of entry.aliases) {
      for (const tok of candidateTokens) {
        const cmp = compareStringsForMatch(tok, alias);
        if (cmp.kind === 'none') continue;
        const score = (cmp.kind === 'exact' ? 112 : cmp.kind === 'translit' ? 106 : 0) + epBonus;
        if (score > bestScore) {
          bestScore = score;
          bestReason = 'alias';
          bestDetail = `Алиас «${alias}»`;
          bestToken = tok;
        }
      }
    }

    // B) Nickname (exact, translit, phonetic, fuzzy)
    for (const tok of candidateTokens) {
      const cmp = compareStringsForMatch(tok, entry.nickname);
      if (cmp.kind === 'none') continue;
      const base =
        cmp.kind === 'exact'
          ? cmp.score
          : cmp.kind === 'translit'
            ? cmp.score
            : cmp.score;
      const score = base + epBonus;
      if (score > bestScore) {
        bestScore = score;
        bestReason = cmp.kind === 'exact' ? 'nickname' : cmp.kind === 'translit' ? 'translit' : 'fuzzy_nick';
        bestDetail =
          cmp.kind === 'exact'
            ? `Ник «${entry.nickname}»`
            : cmp.kind === 'translit'
              ? `Транслит «${entry.nickname}»`
              : `Похож на ник «${entry.nickname}»`;
        bestToken = tok;
      }
    }

    // C) Character names (and project characterAliases)
    for (const charName of entry.characters) {
      const charTargets = [charName];
      // Add any project alias pointing to this character
      for (const [alias, canonical] of Object.entries(characterAliases || {})) {
        if (normalizeForMatch(canonical) === normalizeForMatch(charName)) {
          charTargets.push(alias);
        }
      }

      for (const target of charTargets) {
        for (const tok of candidateTokens) {
          const cmp = compareStringsForMatch(tok, target);
          if (cmp.kind === 'none') continue;
          const mappedChar = charAliasMap.get(normalizeForMatch(target)) || charName;
          const score =
            (cmp.kind === 'exact' ? 88 : cmp.kind === 'translit' ? 84 : Math.max(0, cmp.score - 8)) + epBonus;
          if (score > bestScore) {
            bestScore = score;
            bestReason = 'character';
            bestDetail = `Персонаж «${mappedChar}»`;
            bestMatchedChar = mappedChar;
            bestToken = tok;
          }
        }
      }
    }

    if (bestScore > 0) {
      candidateScores.push({
        dubberId: entry.dubberId,
        nickname: entry.nickname,
        score: bestScore,
        reason: bestReason,
        detail: bestDetail,
        matchedCharacter: bestMatchedChar,
        matchedToken: bestToken,
      });
    }
  }

  candidateScores.sort((a, b) => b.score - a.score);

  const top = candidateScores[0];
  const second = candidateScores[1];
  const margin = top && second ? top.score - second.score : top ? top.score : 0;

  let confidence: BatchMatchConfidence = 'unknown';
  let bestDubberId = '';
  let primaryReason: BatchMatchReason = 'unknown';
  let primaryDetail = 'Не определено по названию';

  if (top) {
    primaryReason = top.reason;
    primaryDetail = top.detail;

    if (
      (top.reason === 'alias' || top.reason === 'nickname' || top.reason === 'translit') &&
      top.score >= 82 &&
      (!second || margin >= 8)
    ) {
      confidence = 'high';
      bestDubberId = top.dubberId;
    } else if (top.reason === 'character' && top.score >= 82 && (!second || margin >= 8)) {
      confidence = 'medium';
      bestDubberId = top.dubberId;
    } else if (top.score >= 66 && (!second || margin >= 10)) {
      confidence = 'medium';
      bestDubberId = top.dubberId;
    } else {
      confidence = 'unknown';
      bestDubberId = '';
      if (second && margin < 10) {
        primaryDetail = `Неоднозначно: ${top.nickname} / ${second.nickname}`;
      }
    }
  }

  return {
    isFix,
    detectedFixKeyword,
    tokens,
    suggestedAliasToken,
    bestDubberId,
    confidence,
    primaryReason,
    primaryDetail,
    candidates: candidateScores.slice(0, 6),
  };
}

function mergeIntervals(intervals: Array<{ start: number; end: number }>): Array<{ start: number; end: number }> {
  if (intervals.length <= 1) return intervals;
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.start <= prev.end) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function computeOverlapDuration(
  a: Array<{ start: number; end: number }>,
  b: Array<{ start: number; end: number }>
): number {
  let i = 0;
  let j = 0;
  let total = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i].start, b[j].start);
    const end = Math.min(a[i].end, b[j].end);
    if (end > start) total += end - start;
    if (a[i].end < b[j].end) i++;
    else j++;
  }
  return total;
}

/**
 * Principle 2 (Timing part):
 * Scores how well VAD speech phrases from an uploaded audio track align with each dubber's
 * subtitle line timecodes in the episode.
 */
export function scoreTimingOverlap({
  phrases,
  subLines,
  dubbers,
  characterAliases = {},
  toleranceSec = 0.4,
}: TimingScoreInput): BatchCandidateScore[] {
  if (!phrases || phrases.length === 0 || !subLines || subLines.length === 0) {
    return [];
  }

  const speechIntervals = mergeIntervals(
    phrases
      .filter((p) => Number.isFinite(p.startSec) && Number.isFinite(p.endSec) && p.endSec > p.startSec)
      .map((p) => ({ start: p.startSec, end: p.endSec }))
  );
  const totalSpeechSec = speechIntervals.reduce((acc, s) => acc + (s.end - s.start), 0);
  if (totalSpeechSec < 0.2) return [];

  // Map normalized character name -> dubberId(s)
  const charToDubbers = new Map<string, string[]>();
  for (const d of dubbers) {
    if (!d.inEpisode) continue;
    for (const ch of d.characters) {
      const nc = normalizeForMatch(ch);
      if (!nc) continue;
      const list = charToDubbers.get(nc) || [];
      if (!list.includes(d.dubberId)) list.push(d.dubberId);
      charToDubbers.set(nc, list);
    }
  }

  // Group subtitle intervals by dubberId
  const dubberSubIntervals = new Map<string, Array<{ start: number; end: number }>>();
  for (const line of subLines) {
    const rawName = (line.name || '').trim();
    if (!rawName) continue;
    const resolvedName = characterAliases[rawName] || rawName;
    const normChar = normalizeForMatch(resolvedName);
    const ownerIds = charToDubbers.get(normChar);
    if (!ownerIds || ownerIds.length === 0) continue;

    const lStart = typeof line.startSec === 'number' ? line.startSec : 0;
    const lEnd = typeof line.endSec === 'number' ? line.endSec : 0;
    if (!Number.isFinite(lStart) || !Number.isFinite(lEnd) || lEnd <= lStart) continue;

    const expanded = {
      start: Math.max(0, lStart - toleranceSec),
      end: lEnd + toleranceSec,
    };

    for (const id of ownerIds) {
      let list = dubberSubIntervals.get(id);
      if (!list) {
        list = [];
        dubberSubIntervals.set(id, list);
      }
      list.push(expanded);
    }
  }

  const results: BatchCandidateScore[] = [];
  for (const d of dubbers) {
    const rawSubs = dubberSubIntervals.get(d.dubberId);
    if (!rawSubs || rawSubs.length === 0) continue;

    const mergedSubs = mergeIntervals(rawSubs);
    const totalSubSec = mergedSubs.reduce((acc, s) => acc + (s.end - s.start), 0);
    if (totalSubSec <= 0) continue;

    const overlapSec = computeOverlapDuration(speechIntervals, mergedSubs);
    if (overlapSec <= 0.05) continue;

    // Precision: how much of this track's speech falls inside this dubber's lines
    const precision = Math.min(1, overlapSec / totalSpeechSec);
    // Recall: how much of this dubber's subtitle time is covered by this track
    const recall = Math.min(1, overlapSec / totalSubSec);
    // Harmonic-ish balance that still works well for short fix snippets (high precision, low recall)
    const combined = precision * 0.72 + recall * 0.28;
    const overlapPct = Math.round(precision * 100);

    if (overlapPct < 20) continue;

    results.push({
      dubberId: d.dubberId,
      nickname: d.nickname,
      score: Math.round(combined * 95),
      reason: 'timing',
      detail: `Тайминг: ${overlapPct}% речи в репликах`,
      timingOverlapPct: overlapPct,
    });
  }

  results.sort((a, b) => b.score - a.score);
  return results;
}

/**
 * Merges filename/alias/character candidates with timing-overlap candidates.
 */
export function mergeFilenameAndTimingMatches(
  filenameMatch: FilenameMatchResult,
  timingScores: BatchCandidateScore[]
): {
  bestDubberId: string;
  confidence: BatchMatchConfidence;
  primaryReason: BatchMatchReason;
  primaryDetail: string;
  timingOverlapPct?: number;
  candidates: BatchCandidateScore[];
} {
  if (!timingScores || timingScores.length === 0) {
    return {
      bestDubberId: filenameMatch.bestDubberId,
      confidence: filenameMatch.confidence,
      primaryReason: filenameMatch.primaryReason,
      primaryDetail: filenameMatch.primaryDetail,
      candidates: filenameMatch.candidates,
    };
  }

  const byDubber = new Map<string, BatchCandidateScore>();
  for (const c of filenameMatch.candidates) {
    byDubber.set(c.dubberId, { ...c });
  }

  for (const t of timingScores) {
    const existing = byDubber.get(t.dubberId);
    if (existing) {
      // Combine signals: character/fuzzy + timing reinforces confidence strongly
      const boosted = Math.round(existing.score * 0.65 + t.score * 0.65);
      const timingInfo = t.timingOverlapPct !== undefined ? ` • тайминг ${t.timingOverlapPct}%` : '';
      byDubber.set(t.dubberId, {
        ...existing,
        score: boosted,
        timingOverlapPct: t.timingOverlapPct,
        detail: `${existing.detail}${timingInfo}`,
      });
    } else {
      byDubber.set(t.dubberId, { ...t });
    }
  }

  const merged = Array.from(byDubber.values()).sort((a, b) => b.score - a.score);
  const top = merged[0];
  const second = merged[1];
  const margin = top && second ? top.score - second.score : top ? top.score : 0;

  if (!top) {
    return {
      bestDubberId: '',
      confidence: 'unknown',
      primaryReason: 'unknown',
      primaryDetail: 'Не определено',
      candidates: [],
    };
  }

  let confidence: BatchMatchConfidence = 'unknown';
  let bestDubberId = '';

  if (
    (top.reason === 'alias' || top.reason === 'nickname' || top.reason === 'translit') &&
    top.score >= 82 &&
    (!second || margin >= 8)
  ) {
    confidence = 'high';
    bestDubberId = top.dubberId;
  } else if (top.reason === 'character' && top.timingOverlapPct && top.timingOverlapPct >= 45 && margin >= 10) {
    confidence = 'high';
    bestDubberId = top.dubberId;
  } else if (top.reason === 'timing' && (top.timingOverlapPct || 0) >= 60 && margin >= 15) {
    confidence = 'high';
    bestDubberId = top.dubberId;
  } else if (top.reason === 'timing' && (top.timingOverlapPct || 0) >= 40 && margin >= 10) {
    confidence = 'medium';
    bestDubberId = top.dubberId;
  } else if (top.score >= 68 && (!second || margin >= 10)) {
    confidence = 'medium';
    bestDubberId = top.dubberId;
  }

  return {
    bestDubberId,
    confidence,
    primaryReason: top.reason,
    primaryDetail:
      confidence === 'unknown' && second && margin < 10
        ? `Неоднозначно: ${top.nickname} / ${second.nickname}`
        : top.detail,
    timingOverlapPct: top.timingOverlapPct,
    candidates: merged.slice(0, 6),
  };
}
