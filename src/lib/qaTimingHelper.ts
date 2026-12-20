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

/**
 * Clean and normalize dubber nickname for deduplication matching
 */
export function cleanDubberNick(rawNick: string): string {
  if (!rawNick) return '';
  return String(rawNick)
    .replace(/\[.*\]/g, '')
    .replace(/_?(дорожка|слой|take|layer|фикс|fix)\s*\d*/gi, '')
    .replace(/[^\w\d\s\u0400-\u04FF_-]/g, '')
    .trim();
}

/**
 * Normalizes string for key comparison
 */
export function normalizeKey(str: string): string {
  return cleanDubberNick(str).toLowerCase().replace(/[\s._-]+/g, '');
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

/**
 * Prepares and deduplicates QA tracks for Timing module.
 * 
 * Rules:
 * 1. Groups all files (DUBBER_FILE and FIXES) by actor/dubber.
 * 2. If multiple files of the same type exist, keeps strictly the newest one by createdAt.
 * 3. If a FIXES file exists alongside a DUBBER_FILE:
 *    - Full Fix (length/size >= 70% of original): DUBBER_FILE is COMPLETELY EXCLUDED,
 *      only the latest clean fix file is used as the single actor track.
 *    - Local Snippet (length/size < 70%): Original track remains main track,
 *      short fix is attached as patchSnippet with target QA timecodes.
 * 4. Result: EXACTLY ONE master track per unique actor/role (or per sub-track when splitMultiTracks is enabled).
 */
export function prepareQATracksForTiming(
  episode: Episode,
  manifestTracks: Array<{ id?: string; name?: string; path: string; size?: number; dubberNick?: string }> = [],
  splitMultiTracks: boolean = true
): Track[] {
  if (!episode) return [];

  const assignments: RoleAssignment[] = episode.assignments || [];
  const uploads: UploadedFile[] = episode.uploads || [];

  // Group actors and their metadata
  const actorMap = new Map<string, {
    normKey: string;
    dubberNick: string;
    dubberId?: string;
    assignmentIds: Set<string>;
    characters: Set<string>;
    comments: Comment[];
    assignmentStatus?: string;
  }>();

  const registerActor = (
    rawNick: string,
    dubberId?: string,
    charName?: string,
    assignmentId?: string,
    comments?: Comment[],
    status?: string
  ) => {
    let nick = cleanDubberNick(rawNick) || (rawNick ? rawNick.trim() : '');
    if (!nick) {
      if (charName) {
        nick = charName;
      } else if (dubberId) {
        nick = `Даббер (${dubberId.slice(0, 8)})`;
      } else {
        nick = 'Даббер';
      }
    }

    const normKey = normalizeKey(nick) || (dubberId ? normalizeKey(dubberId) : (assignmentId ? normalizeKey(assignmentId) : 'dubber_unknown'));
    if (!normKey) return;

    if (!actorMap.has(normKey)) {
      actorMap.set(normKey, {
        normKey,
        dubberNick: nick,
        dubberId,
        assignmentIds: new Set<string>(),
        characters: new Set<string>(),
        comments: [],
        assignmentStatus: status
      });
    }
    const entry = actorMap.get(normKey)!;
    if (dubberId && !entry.dubberId) entry.dubberId = dubberId;
    if (charName) {
      charName.split(/[,;\/]/).map(c => c.trim()).filter(Boolean).forEach(c => entry.characters.add(c));
    }
    if (assignmentId) entry.assignmentIds.add(assignmentId);
    if (comments && comments.length > 0) {
      entry.comments.push(...comments);
    }
    if (status && !entry.assignmentStatus) {
      entry.assignmentStatus = status;
    }
  };

  // 1. Collect actors from assignments
  assignments.forEach(as => {
    const dId = as.substituteId || as.dubberId;
    const rawNick = as.substitute?.nickname || as.dubber?.nickname || '';
    const parsedComments = as.comments
      ? safeJsonParse<Comment[]>(as.comments, [], `prepareQATracksForTiming:assignment(${as.id})`, CommentArraySchema)
      : [];
    registerActor(rawNick, dId, as.characterName, as.id, parsedComments, as.status);
  });

  // 2. Collect actors from uploads
  uploads.forEach(u => {
    if ((u.type === 'DUBBER_FILE' || u.type === 'FIXES') && u.path) {
      const anyU = u as UploadedFile & { dubberNick?: string; dubberName?: string; participantId?: string };
      const rawNick = anyU.uploadedBy?.nickname || anyU.dubberNick || anyU.dubberName || '';
      const dId = anyU.uploadedById || anyU.participantId || anyU.dubberId;
      if (rawNick || dId) {
        const matchedExisting = Array.from(actorMap.values()).find(
          entry =>
            (dId && entry.dubberId && String(entry.dubberId) === String(dId)) ||
            (u.assignmentId && entry.assignmentIds.has(u.assignmentId))
        );
        if (matchedExisting) {
          if (u.assignmentId) matchedExisting.assignmentIds.add(u.assignmentId);
          return;
        }
        registerActor(rawNick, dId, undefined, u.assignmentId);
      }
    }
  });

  const finalTracks: Track[] = [];

  Array.from(actorMap.values()).forEach(actor => {
    const { normKey, dubberNick, dubberId, assignmentIds } = actor;
    const charList = Array.from(actor.characters).filter(Boolean);
    const charStr = charList.join(', ') || dubberNick;
    const charNormKeys = charList.map(c => normalizeKey(c)).filter(c => c.length >= 4);

    // Filter uploads for this actor
    const actorUploads = uploads.filter(u => {
      if (!u.path || (u.type !== 'DUBBER_FILE' && u.type !== 'FIXES')) return false;
      const lowerP = u.path.toLowerCase();
      if (lowerP.includes('slice') || lowerP.includes('temp_')) return false;
      const anyU = u as UploadedFile & { dubberNick?: string; dubberName?: string; participantId?: string };
      if (u.assignmentId && assignmentIds.has(u.assignmentId)) return true;
      const uDubberId = anyU.uploadedById || anyU.participantId || anyU.dubberId;
      if (dubberId && uDubberId && String(uDubberId) === String(dubberId)) return true;
      const uNick = normalizeKey(cleanDubberNick(anyU.uploadedBy?.nickname || anyU.dubberNick || anyU.dubberName || ''));
      if (uNick && uNick === normKey) return true;
      // Безопасный фоллбэк по имени персонажа в названии файла, если у загрузки отсутствуют ID и никнейм
      if (!uDubberId && !uNick && charNormKeys.length > 0) {
        const fileNorm = normalizeKey(getFileBaseName(u.path));
        if (charNormKeys.some(cn => fileNorm.includes(cn))) return true;
      }
      return false;
    }).sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());

    // Filter manifest files for this actor
    const actorManifestFiles = manifestTracks.filter(mt => {
      const p = mt.path || '';
      const base = getFileBaseName(p);
      const lowerB = base.toLowerCase();
      if (lowerB.includes('slice') || lowerB.includes('temp_')) return false;
      const mtNick = normalizeKey(cleanDubberNick(mt.dubberNick || base));
      if (!mtNick || !normKey) return false;
      if (mtNick === normKey) return true;
      // Защита от ложного совпадения коротких ников (например, «РИ») с подстроками других ников
      const shorterLen = Math.min(mtNick.length, normKey.length);
      return shorterLen >= 5 && (mtNick.includes(normKey) || normKey.includes(mtNick));
    });

    const normalizePathForCompare = (p: string): string =>
      normalizeSlashes(p || '').trim().toLowerCase();

    // Helper to extract explicit track index (e.g. дорожка1, дорожка2, track1, layer2, фикс1, fix2).
    // Ignores Unix timestamps / long numeric IDs (e.g. fix_1796586170247.wav).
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

    const rawUploadOriginals: FileEntry[] = [];
    const rawUploadFixes: FileEntry[] = [];

    // 1. Primary source of truth: files explicitly uploaded in QA (DUBBER_FILE = дорожка, FIXES = фикс)
    actorUploads.filter(u => u.path).forEach(u => {
      const name = getFileBaseName(u.path) || 'Дорожка';
      const normPath = normalizePathForCompare(u.path);
      const lowerName = name.toLowerCase();
      const fixFlag = u.type === 'FIXES' || Boolean(u.isFix);
      // Optionally enrich file size from manifest if upload size was 0, NEVER overwriting u.path or u.type
      const matchedManifest = actorManifestFiles.find(
        m => normalizePathForCompare(m.path) === normPath || getFileBaseName(m.name || m.path).toLowerCase() === lowerName
      );
      const entry: FileEntry = {
        id: u.id || u.path,
        name,
        path: u.path,
        size: u.size || matchedManifest?.size || 0,
        createdAt: u.createdAt || '',
        type: fixFlag ? 'FIXES' : 'DUBBER_FILE',
        isFix: fixFlag,
        targetTrackId: u.targetTrackId,
        trackIndex: getExplicitTrackIndex(name)
      };
      const targetBucket = fixFlag ? rawUploadFixes : rawUploadOriginals;
      const existingIdx = targetBucket.findIndex(
        f => normalizePathForCompare(f.path) === normPath ||
             (f.name.toLowerCase() === lowerName && (f.size === 0 || entry.size === 0 || f.size === entry.size))
      );
      if (existingIdx !== -1) {
        // Keep newest metadata (actorUploads is sorted oldest -> newest)
        targetBucket[existingIdx] = {
          ...targetBucket[existingIdx],
          ...entry,
          size: entry.size || targetBucket[existingIdx].size,
        };
      } else {
        targetBucket.push(entry);
      }
    });

    // 2. Fallback and enrichment for any external files placed in folder
    if (actorManifestFiles.length > 0) {
      actorManifestFiles.filter(m => m.path).forEach(m => {
        const name = m.name || getFileBaseName(m.path) || 'Дорожка';
        const normPath = normalizePathForCompare(m.path);
        const lowerName = name.toLowerCase();
        const fixFlag = /(?:^|[_[\s-])(fix|фикс)(?:\d*|[_\]\s.-]|$)/i.test(name);
        const alreadyExists = [...rawUploadOriginals, ...rawUploadFixes].some(
          f => normalizePathForCompare(f.path) === normPath || f.name.toLowerCase() === lowerName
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
            trackIndex: getExplicitTrackIndex(name)
          };
          if (fixFlag) rawUploadFixes.push(entry);
          else if (rawUploadOriginals.length === 0) rawUploadOriginals.push(entry);
        }
      });
    }

    if (rawUploadOriginals.length === 0 && rawUploadFixes.length === 0) {
      const trackId = dubberId ? `${dubberId}__${normKey}` : `track_${normKey}`;
      const emptyTrack: Track = {
        id: trackId,
        projectId: episode.projectId,
        episodeId: episode.id,
        participant: dubberNick,
        character: charStr,
        dubberName: dubberNick,
        characterName: charStr,
        filePath: '',
        role: 'dubber',
        status: normalizeTrackStatus(actor.assignmentStatus || 'pending', false),
        files: [],
        comments: actor.comments || []
      };
      finalTracks.push(emptyTrack);
      return;
    }

    // Build tracks strictly from DUBBER_FILE originals (or from FIXES if only a fix was uploaded):
    // A second DUBBER_FILE is NEVER turned into a fix — if splitMultiTracks is true and there are 2+ DUBBER_FILEs,
    // each DUBBER_FILE is a separate main track (Дорожка 1, Дорожка 2), and FIXES attach only as fixes!
    const baseMainFiles = rawUploadOriginals.length > 0 ? rawUploadOriginals : [rawUploadFixes[rawUploadFixes.length - 1]];
    const availableFixes = rawUploadOriginals.length > 0 ? rawUploadFixes : [];

    if (splitMultiTracks && baseMainFiles.length > 1) {
      baseMainFiles.forEach((mainFile, idx) => {
        const trackNum = mainFile.trackIndex || (idx + 1);
        const trackLabel = `${dubberNick} (Дорожка ${trackNum})`;
        const trackId = dubberId ? `${dubberId}__${normKey}_${trackNum}` : `track_${normKey}_${trackNum}`;
        const baseTrackId = dubberId ? `${dubberId}__${normKey}` : `track_${normKey}`;

        // Find fixes bound to this specific track (or default to first track if unbound)
        const matchingFixes = availableFixes.filter(fx => {
          if (fx.targetTrackId && fx.targetTrackId === trackId) return true;
          if (fx.trackIndex !== null && fx.trackIndex === trackNum) return true;
          if (idx === 0 && (!fx.targetTrackId || fx.targetTrackId === baseTrackId || fx.targetTrackId === dubberId) && fx.trackIndex === null) {
            return true;
          }
          return false;
        });

        const latestFix = matchingFixes.length > 0 ? matchingFixes[matchingFixes.length - 1] : null;
        const allTrackFiles: TrackFileEntry[] = [mainFile, ...matchingFixes].map(f => ({
          id: f.id,
          name: f.name,
          path: f.path,
          size: f.size,
          createdAt: f.createdAt || new Date().toISOString(),
          type: f.type
        }));

        const trackItem: Track = {
          id: trackId,
          projectId: episode.projectId,
          episodeId: episode.id,
          participant: trackLabel,
          character: charStr,
          dubberName: dubberNick,
          characterName: charStr,
          subTrackIndex: trackNum,
          filePath: mainFile.path,
          role: 'dubber',
          status: normalizeTrackStatus(actor.assignmentStatus, Boolean(latestFix)),
          files: allTrackFiles,
          selectedFileId: mainFile.id,
          fileSize: mainFile.size,
          comments: actor.comments || [],
          patchSnippet: latestFix ? {
            id: latestFix.id,
            name: latestFix.name,
            path: latestFix.path,
            size: latestFix.size
          } : undefined,
          patchSnippets: matchingFixes.map(f => ({
            id: f.id,
            name: f.name,
            path: f.path,
            size: f.size,
            trackIndex: f.trackIndex
          }))
        };
        finalTracks.push(trackItem);
      });
    } else {
      // Single track (or grouped dropdown mode in QA)
      const selectedFile = baseMainFiles[baseMainFiles.length - 1];
      const latestFix = availableFixes.length > 0 ? availableFixes[availableFixes.length - 1] : null;
      const trackId = dubberId ? `${dubberId}__${normKey}` : `track_${normKey}`;

      const allTrackFiles: TrackFileEntry[] = [...baseMainFiles, ...availableFixes].map(f => ({
        id: f.id,
        name: f.name,
        path: f.path,
        size: f.size,
        createdAt: f.createdAt || new Date().toISOString(),
        type: f.type
      }));

      const singleTrack: Track = {
        id: trackId,
        projectId: episode.projectId,
        episodeId: episode.id,
        participant: dubberNick,
        character: charStr,
        dubberName: dubberNick,
        characterName: charStr,
        filePath: selectedFile.path,
        role: 'dubber',
        status: normalizeTrackStatus(actor.assignmentStatus, Boolean(latestFix)),
        files: allTrackFiles,
        selectedFileId: selectedFile.id,
        fileSize: selectedFile.size,
        comments: actor.comments || [],
        patchSnippet: latestFix ? {
          id: latestFix.id,
          name: latestFix.name,
          path: latestFix.path,
          size: latestFix.size
        } : undefined,
        patchSnippets: availableFixes.map(f => ({
          id: f.id,
          name: f.name,
          path: f.path,
          size: f.size,
          trackIndex: f.trackIndex
        }))
      };
      finalTracks.push(singleTrack);
    }
  });

  return finalTracks;
}
