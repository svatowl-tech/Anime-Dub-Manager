import { Participant, ParsedTrackCandidate, RoleAssignment, UploadedFile } from '../../types';
import { SIGN_KEYWORDS } from '../../constants';

export interface ParseTrackFilenameOptions {
  subtitleCharacters?: string[];
  participants?: Participant[];
  episodeId?: string;
}

function normalizeToken(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\w\d\u0400-\u04FF]+/g, '')
    .trim();
}

function cleanSegment(seg: string): string {
  return seg
    .replace(/[`'"]/g, '')
    .replace(/^[\s_\-–—.]+|[\s_\-–—.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function findMatchingSubtitleCharacter(candidate: string, subtitleCharacters: string[]): string | null {
  if (!candidate || subtitleCharacters.length === 0) return null;
  const normCand = normalizeToken(candidate);
  if (!normCand) return null;

  // 1. Exact normalized match
  for (const ch of subtitleCharacters) {
    if (normalizeToken(ch) === normCand) return ch;
  }

  // 2. Substring match (e.g. "Казума Сато" vs "Казума")
  if (normCand.length >= 3) {
    for (const ch of subtitleCharacters) {
      const normCh = normalizeToken(ch);
      if (!normCh || normCh.length < 3) continue;
      if (normCh.includes(normCand) || normCand.includes(normCh)) {
        return ch;
      }
    }
  }
  return null;
}

function findMatchingParticipant(candidate: string, participants: Participant[]): Participant | null {
  if (!candidate || participants.length === 0) return null;
  const normCand = normalizeToken(candidate);
  if (!normCand) return null;

  for (const p of participants) {
    if (p.nickname && normalizeToken(p.nickname) === normCand) {
      return p;
    }
  }
  return null;
}

/**
 * Deterministically extracts dubber nickname, character name, fix flag, and track index
 * from an audio track filename. Zero AI/LLM dependencies.
 */
export function parseTrackFilename(
  fileInput: { name: string; path?: string; size?: number; id?: string },
  options: ParseTrackFilenameOptions = {}
): ParsedTrackCandidate {
  const subtitleCharacters = options.subtitleCharacters || [];
  const participants = options.participants || [];
  const rawName = fileInput.name || (fileInput.path ? fileInput.path.split(/[\\/]/).pop() || '' : '') || 'track.wav';

  const extMatch = rawName.match(/\.[a-z0-9]+$/i);
  const baseWithTags = extMatch ? rawName.slice(0, -extMatch[0].length) : rawName;

  // Detect fix marker
  const isFix = /(?:^|[_[\s(-])(?:fix|фикс|правка)\s*\d*(?:[_\]\s).-]|$)/i.test(baseWithTags);

  // Detect track/layer/take number
  const trackNumMatch = baseWithTags.match(/(?:дорожка|track|layer|take|слой)[_\s-]*(\d+)/i);
  const trackNumber = trackNumMatch ? Math.max(1, parseInt(trackNumMatch[1], 10) || 1) : 1;

  // Clean technical prefixes/suffixes while keeping meaningful separators
  let cleaned = baseWithTags
    .replace(/^00_timed_/i, '')
    .replace(/^(?:dub|rec|raw)_/i, '')
    .replace(/\[?(?:дорожка|слой|take|layer|track)\s*_?\s*\d+\]?/gi, ' ')
    .replace(/\[?(?:fix|фикс|правка)\s*_?\s*\d*\]?/gi, ' ')
    .replace(/\(\s*(?:дорожка|слой|take|layer|track|fix|фикс)\s*_?\s*\d*\s*\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Extract two semantic parts (Dubber & Character) from common patterns
  let partA = '';
  let partB = '';
  let parsedPattern: 'bracket' | 'dash' | 'parens' | 'underscore' | 'single' = 'single';

  // Pattern 1: [PartA] PartB  OR  PartA [PartB]
  const leadingBracket = cleaned.match(/^\[([^\]]+)\]\s*(.+)$/);
  const trailingBracket = cleaned.match(/^(.+?)\s*\[([^\]]+)\]$/);
  // Pattern 2: PartA - PartB / PartA — PartB / PartA – PartB
  const dashSplit = cleaned.match(/^(.+?)\s+[-–—]\s+(.+)$/) || cleaned.match(/^([^-–—_]+)[–—]([^-–—_]+)$/);
  // Pattern 3: PartA (PartB)
  const parensSplit = cleaned.match(/^(.+?)\s*\(([^)]+)\)\s*$/);

  if (leadingBracket) {
    partA = cleanSegment(leadingBracket[1]);
    partB = cleanSegment(leadingBracket[2]);
    parsedPattern = 'bracket';
  } else if (trailingBracket) {
    partA = cleanSegment(trailingBracket[1]);
    partB = cleanSegment(trailingBracket[2]);
    parsedPattern = 'bracket';
  } else if (dashSplit) {
    partA = cleanSegment(dashSplit[1]);
    partB = cleanSegment(dashSplit[2]);
    parsedPattern = 'dash';
  } else if (parensSplit) {
    partA = cleanSegment(parensSplit[1]);
    partB = cleanSegment(parensSplit[2]);
    parsedPattern = 'parens';
  } else if (cleaned.includes('_')) {
    const underscoreParts = cleaned
      .split('_')
      .map(cleanSegment)
      .filter(Boolean)
      .filter((p) => !/^(?:\d+|ep\d+|s\d+e\d+|wav|flac|mp3)$/i.test(p));
    if (underscoreParts.length >= 2) {
      partA = underscoreParts[0];
      partB = underscoreParts.slice(1).join(' ');
      parsedPattern = 'underscore';
    } else if (underscoreParts.length === 1) {
      partA = underscoreParts[0];
    }
  } else {
    partA = cleanSegment(cleaned);
  }

  let dubberNick = partA || cleanSegment(baseWithTags) || 'Даббер';
  let characterName = partB || '';
  let matchedCharacter = false;
  let confidence: ParsedTrackCandidate['confidence'] = 'fallback';
  let matchedParticipant: Participant | null = null;

  if (partA && partB) {
    const charMatchA = findMatchingSubtitleCharacter(partA, subtitleCharacters);
    const charMatchB = findMatchingSubtitleCharacter(partB, subtitleCharacters);
    const partMatchA = findMatchingParticipant(partA, participants);
    const partMatchB = findMatchingParticipant(partB, participants);

    if (charMatchB && !charMatchA) {
      dubberNick = partA;
      characterName = charMatchB;
      matchedCharacter = true;
      matchedParticipant = partMatchA;
      confidence = 'exact';
    } else if (charMatchA && !charMatchB) {
      // Filename was [Character] Dubber or Character - Dubber
      dubberNick = partB;
      characterName = charMatchA;
      matchedCharacter = true;
      matchedParticipant = partMatchB;
      confidence = 'exact';
    } else if (partMatchA && !partMatchB) {
      dubberNick = partMatchA.nickname;
      characterName = partB;
      matchedParticipant = partMatchA;
      confidence = 'exact';
    } else if (partMatchB && !partMatchA) {
      dubberNick = partMatchB.nickname;
      characterName = partA;
      matchedParticipant = partMatchB;
      confidence = 'exact';
    } else {
      // Heuristic defaults by pattern:
      // "[Dubber] Character", "Dubber - Character", "Dubber_Character" -> A is Dubber, B is Character
      // "Character (Dubber)" -> A is Character, B is Dubber
      if (parsedPattern === 'parens') {
        characterName = partA;
        dubberNick = partB;
      } else {
        dubberNick = partA;
        characterName = partB;
      }
      confidence = 'heuristic';
    }
  } else if (partA) {
    const charMatchA = findMatchingSubtitleCharacter(partA, subtitleCharacters);
    const partMatchA = findMatchingParticipant(partA, participants);

    if (partMatchA) {
      dubberNick = partMatchA.nickname;
      matchedParticipant = partMatchA;
      characterName = charMatchA || partA;
      matchedCharacter = Boolean(charMatchA);
      confidence = 'exact';
    } else if (charMatchA) {
      characterName = charMatchA;
      dubberNick = partA;
      matchedCharacter = true;
      confidence = 'exact';
    } else {
      dubberNick = partA;
      characterName = partA;
      confidence = 'fallback';
    }
  }

  return {
    id: fileInput.id || `track_${Math.random().toString(36).slice(2, 10)}`,
    fileName: rawName,
    path: fileInput.path || rawName,
    size: fileInput.size || 0,
    dubberNick: dubberNick || 'Даббер',
    characterName: characterName || dubberNick || 'Персонаж',
    isFix,
    trackNumber,
    matchedCharacter,
    matchedParticipantId: matchedParticipant?.id,
    confidence
  };
}

/**
 * Lightweight browser-side ASS/SRT actor parser so the preview mapping table
 * can immediately match audio filenames against subtitle roles without blocking on IPC.
 */
export function parseSubtitleActorsFromText(subText: string): string[] {
  if (!subText || typeof subText !== 'string') return [];
  const actors = new Set<string>();
  const lines = subText.split(/\r?\n/);

  let nameColIndex = 4; // standard ASS Dialogue format index
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('Format:')) {
      const cols = line.slice(7).split(',').map((c) => c.trim().toLowerCase());
      const foundIdx = cols.findIndex((c) => c === 'name' || c === 'actor');
      if (foundIdx !== -1) nameColIndex = foundIdx;
    } else if (line.startsWith('Dialogue:')) {
      const rest = line.slice(9);
      const parts = rest.split(',');
      if (parts.length > nameColIndex) {
        const actor = parts[nameColIndex].trim();
        if (actor) {
          const lower = actor.toLowerCase();
          const isSign = SIGN_KEYWORDS.some((kw) => lower === kw.toLowerCase() || lower.includes(kw.toLowerCase()));
          if (!isSign) {
            actors.add(actor);
          }
        }
      }
    }
  }
  return Array.from(actors);
}

/**
 * Builds RoleAssignment[] and UploadedFile[] from reviewed ParsedTrackCandidate[]
 * so QAPanel, TimingPanel, and MixingPipelineService can process standalone tracks natively.
 */
export function buildStandaloneAssignmentsAndUploads(
  tracks: ParsedTrackCandidate[],
  episodeId: string,
  participants: Participant[] = []
): { assignments: RoleAssignment[]; uploads: UploadedFile[] } {
  const assignmentsByKey = new Map<string, RoleAssignment>();
  const uploads: UploadedFile[] = [];
  const now = new Date().toISOString();

  for (const tr of tracks) {
    const nick = (tr.dubberNick || 'Даббер').trim();
    const charName = (tr.characterName || nick).trim();
    const normDubberKey = normalizeToken(nick) || 'dubber';
    const dubberId = tr.matchedParticipantId || `standalone_dubber_${normDubberKey}`;
    const matchedParticipant = participants.find((p) => p.id === dubberId) || {
      id: dubberId,
      nickname: nick,
      telegram: '',
      tgChannel: '',
      vkLink: '',
      roles: []
    };

    const assignKey = `${dubberId}__${normalizeToken(charName) || 'char'}`;
    let assignment = assignmentsByKey.get(assignKey);
    if (!assignment) {
      assignment = {
        id: `sa_assign_${assignKey}`,
        episodeId,
        characterName: charName,
        dubberId,
        dubber: matchedParticipant,
        status: 'RECORDED',
        comments: '[]',
        isMain: !tr.isFix
      };
      assignmentsByKey.set(assignKey, assignment);
    }

    uploads.push({
      id: tr.id,
      episodeId,
      assignmentId: assignment.id,
      type: tr.isFix ? 'FIXES' : 'DUBBER_FILE',
      path: tr.path,
      size: tr.size,
      uploadedById: dubberId,
      uploadedBy: matchedParticipant,
      dubberId,
      dubberNick: nick,
      dubberName: nick,
      name: tr.fileName,
      fileName: tr.fileName,
      isFix: tr.isFix,
      createdAt: now
    });
  }

  return {
    assignments: Array.from(assignmentsByKey.values()),
    uploads
  };
}
