import {
  Episode,
  ParsedTrackCandidate,
  Participant,
  StandaloneOutputFile,
  StandaloneSessionRecord,
  StandaloneTabMode,
  UploadedFile
} from '../../types';
import { ipcSafe, isWeb } from '../ipcSafe';
import { IngestStandaloneResult } from './standaloneUploadService';
import { buildStandaloneAssignmentsAndUploads, parseTrackFilename } from './trackFilenameParser';

export function isStandaloneEpisodeClient(episode: Episode | null | undefined): boolean {
  if (!episode) return false;
  return Boolean(
    episode.isStandalone ||
      episode.projectId === 'standalone' ||
      (typeof episode.id === 'string' && episode.id.startsWith('standalone'))
  );
}

export async function emitStandaloneEpisodeUpdate(
  updatedEpisode: Episode,
  mode?: StandaloneTabMode
): Promise<void> {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('standalone-episode-updated', { detail: updatedEpisode }));
  }
  const resolvedMode = mode || updatedEpisode.standaloneMode;
  if (resolvedMode) {
    await saveStandaloneSession(updatedEpisode, resolvedMode);
  }
}

export function buildStandaloneEpisodeFromIngest(params: {
  mode: StandaloneTabMode;
  ingest: IngestStandaloneResult;
  parsedTracks?: ParsedTrackCandidate[];
  participants?: Participant[];
  title?: string;
}): Episode {
  const { mode, ingest, parsedTracks, participants = [], title } = params;
  const episodeId = `standalone-${ingest.sessionId}`;

  const videoFile = ingest.files.find((f) => f.kind === 'video');
  const subFile = ingest.files.find((f) => f.kind === 'subtitle');
  const imageFiles = ingest.files.filter((f) => f.kind === 'image');
  const audioFiles = ingest.files.filter((f) => f.kind === 'audio');

  const resolvedTracks: ParsedTrackCandidate[] =
    parsedTracks && parsedTracks.length > 0
      ? parsedTracks
      : audioFiles.map((af) =>
          parseTrackFilename(
            { id: af.id, name: af.name, path: af.path, size: af.size },
            { participants }
          )
        );

  const { assignments, uploads } = buildStandaloneAssignmentsAndUploads(
    resolvedTracks,
    episodeId,
    participants
  );

  const baseSourceDir = ingest.sourceDir || ingest.sessionDir || '';
  const workingDirForMixing = baseSourceDir
    ? `${baseSourceDir.replace(/[\\/]+$/, '')}${baseSourceDir.includes('\\') && !baseSourceDir.includes('/') ? '\\' : '/'}Сведения`
    : undefined;

  const displayTitle =
    title ||
    (videoFile?.name ? videoFile.name.replace(/\.[^.]+$/, '') : '') ||
    (subFile?.name ? subFile.name.replace(/\.[^.]+$/, '') : '') ||
    (audioFiles[0]?.name ? audioFiles[0].name.replace(/\.[^.]+$/, '') : '') ||
    (imageFiles[0]?.name ? imageFiles[0].name.replace(/\.[^.]+$/, '') : '') ||
    'Быстрая обработка';

  const now = new Date().toISOString();

  return {
    id: episodeId,
    projectId: 'standalone',
    number: 1,
    title: displayTitle,
    status: mode === 'qa' ? 'QA' : mode === 'mixing' ? 'SOUND_ENGINEERING' : 'ROLES',
    rawPath: videoFile?.path || '',
    subPath: subFile?.path || '',
    assignments,
    uploads,
    createdAt: now,
    updatedAt: now,
    isStandalone: true,
    standaloneMode: mode,
    standaloneDir: baseSourceDir,
    standaloneSourceDir: baseSourceDir,
    standaloneWorkingDir: mode === 'mixing' ? workingDirForMixing : baseSourceDir,
    standaloneSessionDir: ingest.sessionDir,
    standaloneImagePaths: imageFiles.map((img) => img.path),
    project: {
      id: 'standalone',
      title: displayTitle,
      status: 'ACTIVE',
      lastActiveEpisode: 1,
      totalEpisodes: 1,
      assignedDubberIds: [],
      episodes: [],
      releaseType: 'VOICEOVER',
      createdAt: now,
      updatedAt: now
    }
  };
}

export function mergeIngestedFilesIntoStandaloneEpisode(
  existing: Episode,
  ingest: IngestStandaloneResult,
  parsedTracks?: ParsedTrackCandidate[],
  participants: Participant[] = []
): Episode {
  const videoFile = ingest.files.find((f) => f.kind === 'video');
  const subFile = ingest.files.find((f) => f.kind === 'subtitle');
  const imageFiles = ingest.files.filter((f) => f.kind === 'image');
  const audioFiles = ingest.files.filter((f) => f.kind === 'audio');

  const resolvedTracks: ParsedTrackCandidate[] =
    parsedTracks && parsedTracks.length > 0
      ? parsedTracks
      : audioFiles.map((af) =>
          parseTrackFilename(
            { id: af.id, name: af.name, path: af.path, size: af.size },
            { participants }
          )
        );

  const { assignments: newAssignments, uploads: newUploads } = buildStandaloneAssignmentsAndUploads(
    resolvedTracks,
    existing.id,
    participants
  );

  const mergedAssignments = [...(existing.assignments || [])];
  for (const na of newAssignments) {
    if (!mergedAssignments.some((ea) => ea.id === na.id)) {
      mergedAssignments.push(na);
    }
  }

  const mergedUploads: UploadedFile[] = [...(existing.uploads || [])];
  for (const nu of newUploads) {
    if (!mergedUploads.some((eu) => eu.path === nu.path)) {
      mergedUploads.push(nu);
    }
  }

  const mergedImages = Array.from(
    new Set([...(existing.standaloneImagePaths || []), ...imageFiles.map((i) => i.path)])
  );

  return {
    ...existing,
    rawPath: videoFile?.path || existing.rawPath,
    subPath: subFile?.path || existing.subPath,
    assignments: mergedAssignments,
    uploads: mergedUploads,
    standaloneImagePaths: mergedImages,
    updatedAt: new Date().toISOString()
  };
}

export async function listStandaloneSessions(): Promise<StandaloneSessionRecord[]> {
  try {
    const res = await ipcSafe.invoke('standalone-list-sessions');
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function saveStandaloneSession(
  episode: Episode,
  mode: StandaloneTabMode
): Promise<StandaloneSessionRecord | null> {
  if (!episode || !episode.id) return null;
  const sessionId = episode.id.replace(/^standalone-/, '');
  const record: StandaloneSessionRecord = {
    id: sessionId,
    mode,
    title: episode.title || episode.project?.title || 'Быстрая обработка',
    sourceDir: episode.standaloneSourceDir || episode.standaloneDir || '',
    workingDir: episode.standaloneWorkingDir || episode.standaloneDir || '',
    sessionDir: episode.standaloneSessionDir || '',
    isServerSession: Boolean(episode.standaloneSessionDir),
    filesCount:
      (episode.rawPath ? 1 : 0) +
      (episode.subPath ? 1 : 0) +
      (episode.uploads?.length || 0) +
      (episode.standaloneImagePaths?.length || 0),
    hasVideo: Boolean(episode.rawPath),
    hasSubtitles: Boolean(episode.subPath),
    audioCount: episode.uploads?.length || 0,
    createdAt: episode.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    episode: {
      ...episode,
      standaloneMode: mode
    }
  };

  try {
    const saved = await ipcSafe.invoke('standalone-save-session', record);
    return (saved as StandaloneSessionRecord) || record;
  } catch {
    return null;
  }
}

export async function deleteStandaloneSession(sessionId: string): Promise<StandaloneSessionRecord[]> {
  const res: any = await ipcSafe.invoke('standalone-delete-session', sessionId);
  return Array.isArray(res?.sessions) ? res.sessions : [];
}

export async function listStandaloneOutputs(episode: Episode | null): Promise<StandaloneOutputFile[]> {
  if (!episode) return [];
  const extraPaths = [
    episode.rawPath,
    episode.subPath,
    ...(episode.standaloneImagePaths || [])
  ].filter(Boolean) as string[];

  try {
    const res: any = await ipcSafe.invoke('standalone-list-outputs', {
      workingDir: episode.standaloneWorkingDir || episode.standaloneDir,
      sourceDir: episode.standaloneSourceDir || episode.standaloneDir,
      extraPaths
    });
    return Array.isArray(res?.files) ? res.files : [];
  } catch {
    return [];
  }
}

export function triggerBrowserFileDownload(filePath: string) {
  const url = `/api/files/download?path=${encodeURIComponent(filePath)}`;
  const a = document.createElement('a');
  a.href = url;
  a.download = filePath.split(/[\\/]/).pop() || 'file';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export function triggerBrowserZipDownload(params: { dir?: string; paths?: string[]; zipName?: string }) {
  const query = new URLSearchParams();
  if (params.dir) query.set('dir', params.dir);
  if (params.paths && params.paths.length > 0) query.set('paths', params.paths.join(','));
  if (params.zipName) query.set('zipName', params.zipName);

  const a = document.createElement('a');
  a.href = `/api/files/download-zip?${query.toString()}`;
  a.download = params.zipName || 'standalone_results.zip';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export async function exportStandaloneResults(params: {
  episode: Episode;
  files: StandaloneOutputFile[];
  asZip?: boolean;
}) {
  const { episode, files, asZip = false } = params;
  const targetFiles = files.filter((f) => f.category !== 'source');
  const exportList = targetFiles.length > 0 ? targetFiles : files;
  const paths = exportList.map((f) => f.path);
  const safeTitle = (episode.title || 'standalone').replace(/[^\w\dа-яА-ЯёЁ_-]+/g, '_');

  if (!isWeb && typeof window !== 'undefined' && window.electronAPI) {
    return await ipcSafe.invoke('standalone-export-desktop', {
      paths,
      defaultDir: episode.standaloneWorkingDir || episode.standaloneSourceDir,
      asZip,
      zipName: `${safeTitle}_results.zip`
    });
  }

  // Server/Browser mode: download single file directly or ZIP bundle
  if (!asZip && paths.length === 1) {
    triggerBrowserFileDownload(paths[0]);
    return { canceled: false, downloaded: 1 };
  }

  triggerBrowserZipDownload({
    paths,
    zipName: `${safeTitle}_results.zip`
  });
  return { canceled: false, downloaded: paths.length, asZip: true };
}
