import { Episode, RoleAssignment, UploadedFile, Track, Comment, FixSnippetEntry, TrackFileEntry } from '../types';
import { getFileBaseName, normalizeSlashes } from './pathUtils';
import { safeJsonParse, CommentArraySchema } from './validationSchemas';

export interface DeduplicatedActorTrack {
  actorKey: string;
  dubberNick: string;
  dubberId?: string;
  characterName: string;
  assignmentIds: string[];
  selectedFile: {
    id: string;
    name: string;
    path: string;
    isFix: boolean;
    type: 'DUBBER_FILE' | 'FIXES';
    createdAt?: string;
    size?: number;
  };
  patchSnippet?: FixSnippetEntry | null;
  patchSnippets?: FixSnippetEntry[];
  status: 'recorded' | 'approved' | 'fixes_needed' | 'pending';
}

export interface QATimingSyncDiff {
  hasDiff: boolean;
  qaCount: number;
  savedCount: number;
  addedCount: number;
  removedCount: number;
  replacedCount: number;
  typeChangedCount: number;
  details: string[];
}

/**
 * Clean nickname for display/key fallback without destroying nicknames that happen
 * to contain words like "fix", "take", "layer" inside them.
 */
export function cleanDubberNick(rawNick: string): string {
  if (!rawNick) return '';
  return String(rawNick)
    .replace(/\s*\((?:дорожка|фикс|слой)\s*\d*\)\s*$/gi, '')
    .replace(/\s*\[(?:fix|фикс|дорожка|слой)\s*\d*\]\s*$/gi, '')
    .replace(/[^\w\d\s\u0400-\u04FF_-]/g, '')
    .trim();
}

/**
 * Normalizes string for exact key comparison.
 */
export function normalizeKey(str: string): string {
  return cleanDubberNick(str)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[\s._-]+/g, '');
}

/**
 * Checks only the basename (never parent folder names like "Slice of Life"!)
 * to skip temporary or slice micro-files.
 */
export function isTempOrSliceFileName(filePathOrName: string): boolean {
  const base = getFileBaseName(filePathOrName || '').toLowerCase();
  if (!base) return false;
  return (
    base.startsWith('temp_') ||
    base.startsWith('whisper_slice') ||
    base.startsWith('slice_') ||
    base.startsWith('snippet_') ||
    base.includes('_slice_')
  );
}

function normalizeTrackStatus(rawStatus: string | undefined, hasFixes: boolean): Track['status'] {
  const lower = (rawStatus || '').toLowerCase();
  if (
    lower === 'pending' ||
    lower === 'approved' ||
    lower === 'rejected' ||
    lower === 'fixes_needed' ||
    lower === 'recorded'
  ) {
    return lower;
  }
  return hasFixes ? 'fixes_needed' : 'recorded';
}

function normalizePathForCompare(p: string): string {
  return normalizeSlashes(p || '').trim().toLowerCase();
}

/**
 * Strictly determines whether a QA upload belongs in the FIXES slot or main DUBBER_FILE slot.
 * Never overrides explicit QA upload type using filename keywords.
 */
function isQaUploadFix(u: UploadedFile): boolean {
  if (u.type === 'FIXES') return true;
  if (u.type === 'DUBBER_FILE') return u.isFix === true;
  return Boolean(u.isFix);
}

/**
 * Prepares QA tracks for both QA and Timing modules.
 *
 * Guarantees:
 * 1. If `episode.uploads` contains ANY valid QA audio uploads (DUBBER_FILE / FIXES),
 *    QA is the SOLE source of truth — disk `manifestTracks` are completely ignored so
 *    stale/misnamed files on disk can never steal or reclassify dubber tracks as fixes.
 * 2. Actors are keyed primarily by stable `dubberId` (never collapsing distinct dubbers
 *    with similar nicknames or words like "fix" in their name).
 * 3. Each QA upload keeps its exact slot type (`DUBBER_FILE` vs `FIXES`); filename regex
 *    never turns a main track into a fix.
 * 4. `slice` / `temp_` filtering inspects ONLY the filename basename, never project folders.
 * 5. Disk `manifestTracks` are used strictly as a fallback when QA has zero audio uploads.
 */
export function prepareQATracksForTiming(
  episode: Episode,
  manifestTracks: Array<{ id?: string; name?: string; path: string; size?: number; dubberNick?: string }> = [],
  splitMultiTracks: boolean = true
): Track[] {
  if (!episode) return [];

  const assignments: RoleAssignment[] = episode.assignments || [];
  const uploads: UploadedFile[] = episode.uploads || [];

  const validQaUploads = uploads.filter(
    (u) =>
      (u.type === 'DUBBER_FILE' || u.type === 'FIXES') &&
      Boolean(u.path) &&
      !isTempOrSliceFileName(u.path)
  );
  const hasQaUploads = validQaUploads.length > 0;
  // Strictly ignore disk manifestTracks whenever QA already has uploads
  const effectiveManifestTracks = hasQaUploads ? [] : manifestTracks;

  type ActorEntry = {
    actorKey: string;
    normKey: string;
    dubberNick: string;
    dubberId?: string;
    assignmentIds: Set<string>;
    characters: Set<string>;
    comments: Comment[];
    assignmentStatus?: string;
  };

  // Key actors primarily by stable dubberId so distinct dubbers can NEVER collapse
  const actorMap = new Map<string, ActorEntry>();

  const findActorById = (dubberId?: string): ActorEntry | undefined => {
    if (!dubberId) return undefined;
    const idStr = String(dubberId);
    for (const entry of actorMap.values()) {
      if (entry.dubberId && String(entry.dubberId) === idStr) return entry;
    }
    return undefined;
  };

  const findActorByAssignmentId = (assignmentId?: string): ActorEntry | undefined => {
    if (!assignmentId) return undefined;
    for (const entry of actorMap.values()) {
      if (entry.assignmentIds.has(assignmentId)) return entry;
    }
    return undefined;
  };

  const registerActor = (
    rawNick: string,
    dubberId?: string,
    charName?: string,
    assignmentId?: string,
    comments?: Comment[],
    status?: string
  ) => {
    const cleanNick = cleanDubberNick(rawNick) || (rawNick ? rawNick.trim() : '');
    const displayNick =
      cleanNick ||
      (charName ? charName.trim() : '') ||
      (dubberId ? `Даббер (${dubberId.slice(0, 8)})` : 'Даббер');

    const normNick = normalizeKey(displayNick);
    const idStr = dubberId ? String(dubberId).trim() : '';

    let entry = findActorById(idStr) || findActorByAssignmentId(assignmentId);
    if (!entry) {
      const actorKey = idStr
        ? `id:${idStr}`
        : normNick
          ? `nick:${normNick}`
          : assignmentId
            ? `as:${assignmentId}`
            : `unknown:${actorMap.size}`;
      entry = actorMap.get(actorKey);
      if (!entry) {
        entry = {
          actorKey,
          normKey: normNick || normalizeKey(idStr) || `actor${actorMap.size}`,
          dubberNick: displayNick,
          dubberId: idStr || undefined,
          assignmentIds: new Set<string>(),
          characters: new Set<string>(),
          comments: [],
          assignmentStatus: status,
        };
        actorMap.set(actorKey, entry);
      }
    }

    if (idStr && !entry.dubberId) entry.dubberId = idStr;
    if (cleanNick && entry.dubberNick.startsWith('Даббер (')) {
      entry.dubberNick = cleanNick;
      entry.normKey = normalizeKey(cleanNick) || entry.normKey;
    }
    if (charName) {
      charName
        .split(/[,;\/]/)
        .map((c) => c.trim())
        .filter(Boolean)
        .forEach((c) => entry!.characters.add(c));
    }
    if (assignmentId) entry.assignmentIds.add(assignmentId);
    if (comments && comments.length > 0) entry.comments.push(...comments);
    if (status && !entry.assignmentStatus) entry.assignmentStatus = status;
  };

  // 1. Collect actors from episode assignments
  assignments.forEach((as) => {
    const dId = as.substituteId || as.dubberId;
    const rawNick = as.substitute?.nickname || as.dubber?.nickname || '';
    const parsedComments = as.comments
      ? safeJsonParse<Comment[]>(as.comments, [], `prepareQATracksForTiming:assignment(${as.id})`, CommentArraySchema)
      : [];
    registerActor(rawNick, dId, as.characterName, as.id, parsedComments, as.status);
  });

  // 2. Ensure any orphaned QA uploads with explicit owner metadata also get a track
  validQaUploads.forEach((u) => {
    const anyU = u as UploadedFile & { dubberNick?: string; dubberName?: string; participantId?: string };
    const dId = anyU.uploadedById || anyU.participantId || anyU.dubberId;
    const rawNick = anyU.uploadedBy?.nickname || anyU.dubberNick || anyU.dubberName || '';

    const existing = findActorByAssignmentId(u.assignmentId) || findActorById(dId);
    if (existing) {
      if (u.assignmentId) existing.assignmentIds.add(u.assignmentId);
      return;
    }

    if (rawNick || dId) {
      registerActor(rawNick, dId, undefined, u.assignmentId);
    }
  });

  // 3. Assign each QA upload strictly to EXACTLY ONE actor (no multi-track stealing)
  const uploadsByActorKey = new Map<string, UploadedFile[]>();
  const sortedQaUploads = [...validQaUploads].sort(
    (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
  );

  for (const u of sortedQaUploads) {
    const anyU = u as UploadedFile & { dubberNick?: string; dubberName?: string; participantId?: string };
    const uDubberId = anyU.uploadedById || anyU.participantId || anyU.dubberId;
    const uNick = normalizeKey(anyU.uploadedBy?.nickname || anyU.dubberNick || anyU.dubberName || '');

    let owner: ActorEntry | undefined;
    // Priority 1: exact assignmentId
    if (u.assignmentId) {
      owner = findActorByAssignmentId(u.assignmentId);
    }
    // Priority 2: exact dubberId
    if (!owner && uDubberId) {
      owner = findActorById(uDubberId);
    }
    // Priority 3 (legacy uploads without ID): exact normalized nickname match (NO substring!)
    if (!owner && !uDubberId && uNick) {
      const exactMatches = Array.from(actorMap.values()).filter((a) => a.normKey === uNick);
      if (exactMatches.length === 1) owner = exactMatches[0];
    }
    // Priority 4 (legacy uploads with neither ID nor nick): unique character name in filename
    if (!owner && !uDubberId && !uNick) {
      const fileNorm = normalizeKey(getFileBaseName(u.path));
      const matchingActors = Array.from(actorMap.values()).filter((a) =>
        Array.from(a.characters).some((ch) => {
          const cn = normalizeKey(ch);
          return cn.length >= 4 && fileNorm.includes(cn);
        })
      );
      if (matchingActors.length === 1) owner = matchingActors[0];
    }

    if (!owner) continue;
    let bucket = uploadsByActorKey.get(owner.actorKey);
    if (!bucket) {
      bucket = [];
      uploadsByActorKey.set(owner.actorKey, bucket);
    }
    bucket.push(u);
  }

  const getExplicitTrackIndex = (nameOrPath: string): number | null => {
    const base = getFileBaseName(nameOrPath || '', true);
    const re = /(?:дорожка|слой|track|take|layer|фикс|fix)[_\s-]*(\d+)(?!\d)/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(base)) !== null) {
      const num = parseInt(match[1], 10);
      if (Number.isFinite(num) && num >= 1 && num <= 99) {
        return num;
      }
    }
    return null;
  };

  type FileEntry = {
    id: string;
    name: string;
    path: string;
    size: number;
    createdAt: string;
    type: 'DUBBER_FILE' | 'FIXES';
    isFix: boolean;
    targetTrackId?: string;
    trackIndex: number | null;
  };

  const finalTracks: Track[] = [];

  Array.from(actorMap.values()).forEach((actor) => {
    const { actorKey, normKey, dubberNick, dubberId } = actor;
    const charList = Array.from(actor.characters).filter(Boolean);
    const charStr = charList.join(', ') || dubberNick;
    const actorUploads = uploadsByActorKey.get(actorKey) || [];

    const rawUploadOriginals: FileEntry[] = [];
    const rawUploadFixes: FileEntry[] = [];

    // Primary source of truth: explicit QA uploads (slot type strictly preserved!)
    actorUploads.forEach((u) => {
      const name = (u.fileName || u.name || getFileBaseName(u.path) || 'Дорожка');
      const normPath = normalizePathForCompare(u.path);
      const fixFlag = isQaUploadFix(u);
      const entry: FileEntry = {
        id: u.id || u.path,
        name,
        path: u.path,
        size: u.size || 0,
        createdAt: u.createdAt || '',
        type: fixFlag ? 'FIXES' : 'DUBBER_FILE',
        isFix: fixFlag,
        targetTrackId: u.targetTrackId,
        trackIndex: getExplicitTrackIndex(name),
      };
      const targetBucket = fixFlag ? rawUploadFixes : rawUploadOriginals;
      const existingIdx = targetBucket.findIndex(
        (f) => normalizePathForCompare(f.path) === normPath
      );
      if (existingIdx !== -1) {
        targetBucket[existingIdx] = {
          ...targetBucket[existingIdx],
          ...entry,
          size: entry.size || targetBucket[existingIdx].size,
        };
      } else {
        targetBucket.push(entry);
      }
    });

    // Fallback ONLY when episode has ZERO QA uploads: exact normalized nick match on disk manifestTracks
    if (!hasQaUploads && effectiveManifestTracks.length > 0) {
      const actorManifestFiles = effectiveManifestTracks.filter((mt) => {
        const p = mt.path || '';
        if (!p || isTempOrSliceFileName(p)) return false;
        const base = getFileBaseName(p);
        const mtNick = normalizeKey(mt.dubberNick || base);
        return Boolean(mtNick && normKey && mtNick === normKey);
      });

      actorManifestFiles.forEach((m) => {
        const name = m.name || getFileBaseName(m.path) || 'Дорожка';
        const normPath = normalizePathForCompare(m.path);
        const fixFlag = /(?:^|[_[\s-])(?:fix|фикс)\d*(?:[_\]\s.-]|$)/i.test(name);
        const alreadyExists = [...rawUploadOriginals, ...rawUploadFixes].some(
          (f) => normalizePathForCompare(f.path) === normPath
        );
        if (!alreadyExists) {
          const entry: FileEntry = {
            id: m.id || m.path,
            name,
            path: m.path,
            size: m.size || 0,
            createdAt: '',
            type: fixFlag ? 'FIXES' : 'DUBBER_FILE',
            isFix: fixFlag,
            trackIndex: getExplicitTrackIndex(name),
          };
          if (fixFlag) rawUploadFixes.push(entry);
          else rawUploadOriginals.push(entry);
        }
      });
    }

    const baseTrackId = dubberId ? `${dubberId}__${normKey}` : `track_${normKey}`;

    if (rawUploadOriginals.length === 0 && rawUploadFixes.length === 0) {
      finalTracks.push({
        id: baseTrackId,
        dubberId,
        projectId: episode.projectId,
        episodeId: episode.id,
        participant: dubberNick,
        character: charStr,
        dubberName: dubberNick,
        characterName: charStr,
        filePath: '',
        role: 'dubber',
        type: 'DUBBER_FILE',
        isFix: false,
        status: normalizeTrackStatus(actor.assignmentStatus || 'pending', false),
        files: [],
        comments: actor.comments || [],
      });
      return;
    }

    // Main tracks are strictly DUBBER_FILE entries (or latest FIXES only if no DUBBER_FILE exists)
    const onlyFixesUploaded = rawUploadOriginals.length === 0;
    const baseMainFiles = onlyFixesUploaded
      ? [rawUploadFixes[rawUploadFixes.length - 1]]
      : rawUploadOriginals;
    const availableFixes = onlyFixesUploaded ? [] : rawUploadFixes;

    if (splitMultiTracks && baseMainFiles.length > 1) {
      baseMainFiles.forEach((mainFile, idx) => {
        const trackNum = mainFile.trackIndex || idx + 1;
        const trackLabel = `${dubberNick} (Дорожка ${trackNum})`;
        const trackId = dubberId
          ? `${dubberId}__${normKey}_${trackNum}`
          : `track_${normKey}_${trackNum}`;

        const matchingFixes = availableFixes.filter((fx) => {
          if (fx.targetTrackId && fx.targetTrackId === trackId) return true;
          if (fx.trackIndex !== null && fx.trackIndex === trackNum) return true;
          if (
            idx === 0 &&
            (!fx.targetTrackId ||
              fx.targetTrackId === baseTrackId ||
              (dubberId && fx.targetTrackId === dubberId)) &&
            fx.trackIndex === null
          ) {
            return true;
          }
          return false;
        });

        const latestFix = matchingFixes.length > 0 ? matchingFixes[matchingFixes.length - 1] : null;
        const allTrackFiles: TrackFileEntry[] = [mainFile, ...matchingFixes].map((f) => ({
          id: f.id,
          name: f.name,
          path: f.path,
          size: f.size,
          createdAt: f.createdAt || new Date().toISOString(),
          type: f.type,
        }));

        finalTracks.push({
          id: trackId,
          dubberId,
          projectId: episode.projectId,
          episodeId: episode.id,
          participant: trackLabel,
          character: charStr,
          dubberName: dubberNick,
          characterName: charStr,
          subTrackIndex: trackNum,
          filePath: mainFile.path,
          role: 'dubber',
          type: 'DUBBER_FILE',
          isFix: false,
          status: normalizeTrackStatus(actor.assignmentStatus, Boolean(latestFix)),
          files: allTrackFiles,
          selectedFileId: mainFile.id,
          fileSize: mainFile.size,
          comments: actor.comments || [],
          patchSnippet: latestFix
            ? {
                id: latestFix.id,
                name: latestFix.name,
                path: latestFix.path,
                size: latestFix.size,
              }
            : undefined,
          patchSnippets: matchingFixes.map((f) => ({
            id: f.id,
            name: f.name,
            path: f.path,
            size: f.size,
            trackIndex: f.trackIndex,
          })),
        });
      });
    } else {
      const selectedFile = baseMainFiles[baseMainFiles.length - 1];
      const latestFix = availableFixes.length > 0 ? availableFixes[availableFixes.length - 1] : null;

      const allTrackFiles: TrackFileEntry[] = [...baseMainFiles, ...availableFixes].map((f) => ({
        id: f.id,
        name: f.name,
        path: f.path,
        size: f.size,
        createdAt: f.createdAt || new Date().toISOString(),
        type: f.type,
      }));

      finalTracks.push({
        id: baseTrackId,
        dubberId,
        projectId: episode.projectId,
        episodeId: episode.id,
        participant: dubberNick,
        character: charStr,
        dubberName: dubberNick,
        characterName: charStr,
        filePath: selectedFile.path,
        role: 'dubber',
        type: 'DUBBER_FILE',
        isFix: false,
        status: normalizeTrackStatus(actor.assignmentStatus, Boolean(latestFix)),
        files: allTrackFiles,
        selectedFileId: selectedFile.id,
        fileSize: selectedFile.size,
        comments: actor.comments || [],
        patchSnippet: latestFix
          ? {
              id: latestFix.id,
              name: latestFix.name,
              path: latestFix.path,
              size: latestFix.size,
            }
          : undefined,
        patchSnippets: availableFixes.map((f) => ({
          id: f.id,
          name: f.name,
          path: f.path,
          size: f.size,
          trackIndex: f.trackIndex,
        })),
      });
    }
  });

  return finalTracks;
}

/**
 * Expands QA tracks (with attached patchSnippets) into the flat Timing timeline track list
 * preserving explicit dubberId, role, type, and isFix flags on every track.
 */
export function expandQATracksForTiming(qaTracks: Track[]): Track[] {
  const expanded: Track[] = [];
  for (const tr of qaTracks) {
    expanded.push({
      ...tr,
      role: 'dubber',
      type: 'DUBBER_FILE',
      isFix: false,
    });

    const rawSnippets: FixSnippetEntry[] =
      tr.patchSnippets && tr.patchSnippets.length > 0
        ? tr.patchSnippets
        : tr.patchSnippet && tr.patchSnippet.path
          ? [tr.patchSnippet]
          : [];

    const seenSnippetPaths = new Set<string>();
    const snippets = rawSnippets.filter((snip) => {
      if (!snip || !snip.path) return false;
      const normPath = normalizePathForCompare(snip.path);
      if (seenSnippetPaths.has(normPath)) return false;
      seenSnippetPaths.add(normPath);
      return true;
    });

    const usedFixIds = new Set<string>();
    snippets.forEach((snip, sIdx) => {
      const rawIdx = Number(snip.trackIndex);
      const fixNum = Number.isInteger(rawIdx) && rawIdx >= 1 && rawIdx <= 99 ? rawIdx : sIdx + 1;
      let fixId = snippets.length > 1 ? `${tr.id}_fix_${fixNum}` : `${tr.id}_fix`;
      if (usedFixIds.has(fixId)) fixId = `${tr.id}_fix_${sIdx + 1}`;
      usedFixIds.add(fixId);
      const fixLabel =
        snippets.length > 1 ? `${tr.participant} (Фикс ${fixNum})` : `${tr.participant} (Фикс)`;

      expanded.push({
        id: fixId,
        dubberId: tr.dubberId,
        targetMainTrackId: tr.id,
        subTrackIndex: fixNum,
        projectId: tr.projectId,
        episodeId: tr.episodeId,
        participant: fixLabel,
        character: tr.character,
        dubberName: tr.dubberName,
        characterName: tr.characterName,
        filePath: snip.path,
        role: 'fix',
        type: 'FIXES',
        isFix: true,
        status: 'fixes_needed',
        files: [
          {
            id: snip.id || `${fixId}_file`,
            name: snip.name,
            path: snip.path,
            createdAt: '',
            type: 'FIXES',
          },
        ],
        selectedFileId: snip.id || `${fixId}_file`,
        comments: tr.comments || [],
      } as Track & { targetMainTrackId: string });
    });
  }
  return expanded;
}

/**
 * Compares a restored timing_state track list against fresh expanded QA tracks
 * without silently mutating user work.
 */
export function computeQATimingDiff(savedTracks: Track[], freshQaExpandedTracks: Track[]): QATimingSyncDiff {
  const isTrackFix = (t: Track) => {
    if (t.role === 'fix' || t.isFix === true || t.type === 'FIXES') return true;
    if (t.role === 'dubber' || t.type === 'DUBBER_FILE' || t.isFix === false) return false;
    return false;
  };

  const trackKey = (t: Track) => {
    const idPart = t.dubberId
      ? `id:${t.dubberId}`
      : t.id && t.id.includes('__')
        ? `id:${t.id.split('__')[0]}`
        : `nick:${normalizeKey(t.dubberName || t.participant || '')}`;
    const subIdx = t.subTrackIndex || 1;
    const fixKind = isTrackFix(t) ? 'fix' : 'main';
    return `${idPart}__${subIdx}__${fixKind}`;
  };

  const savedWithFiles = savedTracks.filter((t) => Boolean(t.filePath));
  const freshWithFiles = freshQaExpandedTracks.filter((t) => Boolean(t.filePath));

  const savedMap = new Map<string, Track>();
  savedWithFiles.forEach((t) => savedMap.set(trackKey(t), t));

  const freshMap = new Map<string, Track>();
  freshWithFiles.forEach((t) => freshMap.set(trackKey(t), t));

  let addedCount = 0;
  let removedCount = 0;
  let replacedCount = 0;
  let typeChangedCount = 0;
  const details: string[] = [];

  for (const [key, freshTr] of freshMap.entries()) {
    const savedTr = savedMap.get(key);
    if (!savedTr) {
      // Check if same filePath exists under opposite type (main <-> fix)
      const normFreshPath = normalizePathForCompare(freshTr.filePath || '');
      const opposite = savedWithFiles.find(
        (s) => normalizePathForCompare(s.filePath || '') === normFreshPath && isTrackFix(s) !== isTrackFix(freshTr)
      );
      if (opposite) {
        typeChangedCount++;
        details.push(`Изменён тип дорожки «${freshTr.participant}»`);
      } else {
        addedCount++;
        details.push(`Добавлена в QA: «${freshTr.participant}»`);
      }
      continue;
    }

    if (normalizePathForCompare(savedTr.filePath || '') !== normalizePathForCompare(freshTr.filePath || '')) {
      replacedCount++;
      details.push(`Заменён файл: «${freshTr.participant}»`);
    }
  }

  for (const [key, savedTr] of savedMap.entries()) {
    if (freshMap.has(key)) continue;
    const normSavedPath = normalizePathForCompare(savedTr.filePath || '');
    const opposite = freshWithFiles.find(
      (f) => normalizePathForCompare(f.filePath || '') === normSavedPath && isTrackFix(f) !== isTrackFix(savedTr)
    );
    if (!opposite) {
      removedCount++;
      details.push(`Нет в текущем QA: «${savedTr.participant}»`);
    }
  }

  const hasDiff =
    addedCount > 0 ||
    removedCount > 0 ||
    replacedCount > 0 ||
    typeChangedCount > 0 ||
    savedWithFiles.length !== freshWithFiles.length;

  return {
    hasDiff,
    qaCount: freshWithFiles.length,
    savedCount: savedWithFiles.length,
    addedCount,
    removedCount,
    replacedCount,
    typeChangedCount,
    details,
  };
}
