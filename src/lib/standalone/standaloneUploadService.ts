import { isWeb } from '../ipcSafe';
import { registerFileInCache } from '../webFileSystem';

export type StandaloneMediaKind = 'video' | 'audio' | 'subtitle' | 'image' | 'unknown';

export interface IngestedStandaloneFile {
  id: string;
  name: string;
  path: string;
  size: number;
  kind: StandaloneMediaKind;
  file?: File;
}

export interface StandaloneUploadProgress {
  fileIndex: number;
  totalFiles: number;
  fileName: string;
  percent: number;
  loadedBytes: number;
  totalBytes: number;
}

export interface IngestStandaloneResult {
  sessionId: string;
  isServerSession: boolean;
  sourceDir?: string;
  sessionDir?: string;
  workingDir?: string;
  files: IngestedStandaloneFile[];
  subtitleTextSample?: string;
}

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.avi', '.webm', '.m4v', '.ts']);
const AUDIO_EXTS = new Set(['.wav', '.flac', '.mp3', '.ogg', '.m4a', '.aac', '.opus']);
const SUB_EXTS = new Set(['.ass', '.srt', '.vtt', '.ssa']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

export function classifyFileKind(fileName: string): StandaloneMediaKind {
  const match = fileName.toLowerCase().match(/\.[a-z0-9]+$/);
  const ext = match ? match[0] : '';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (SUB_EXTS.has(ext)) return 'subtitle';
  if (IMAGE_EXTS.has(ext)) return 'image';
  return 'unknown';
}

export function getElectronFilePath(file: File): string {
  try {
    if (typeof window !== 'undefined' && window.electronAPI?.getPathForFile) {
      const p = window.electronAPI.getPathForFile(file);
      if (p && typeof p === 'string') return p;
    }
  } catch {}
  const legacyPath = (file as File & { path?: string }).path;
  return legacyPath ? String(legacyPath) : '';
}

export function getDirname(filePath: string): string {
  if (!filePath) return '';
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) return '';
  const rawSlice = filePath.slice(0, idx);
  return rawSlice;
}

export function computeCommonParentDir(paths: string[]): string {
  const dirs = paths.map(getDirname).filter(Boolean);
  if (dirs.length === 0) return '';
  if (dirs.length === 1) return dirs[0];

  const sep = dirs[0].includes('\\') && !dirs[0].includes('/') ? '\\' : '/';
  const splitDirs = dirs.map((d) => d.replace(/\\/g, '/').split('/').filter(Boolean));
  const minLen = Math.min(...splitDirs.map((parts) => parts.length));
  const commonParts: string[] = [];

  for (let i = 0; i < minLen; i++) {
    const segment = splitDirs[0][i];
    if (splitDirs.every((parts) => parts[i] === segment)) {
      commonParts.push(segment);
    } else {
      break;
    }
  }

  if (commonParts.length === 0) return dirs[0];
  const isUnixRoot = dirs[0].startsWith('/');
  const joined = commonParts.join(sep);
  return isUnixRoot ? `/${joined}` : joined;
}

function uploadSingleFileToServer(
  file: File,
  targetDir: string,
  convertSubtitles: boolean,
  onProgress: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<{ path: string; fileName: string; size: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files/upload', true);
    xhr.withCredentials = true;

    if (signal) {
      if (signal.aborted) {
        reject(new DOMException('Upload aborted', 'AbortError'));
        return;
      }
      const abortHandler = () => {
        xhr.abort();
        reject(new DOMException('Upload aborted', 'AbortError'));
      };
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        onProgress(ev.loaded, ev.total);
      }
    };

    xhr.onload = () => {
      try {
        const json = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300 && json.success && json.data?.path) {
          resolve({
            path: json.data.path,
            fileName: json.data.fileName || file.name,
            size: json.data.size || file.size
          });
        } else {
          reject(new Error(json.error || `Ошибка загрузки (${xhr.status})`));
        }
      } catch {
        reject(new Error(`Некорректный ответ сервера (${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error('Сетевая ошибка при загрузке файла на сервер'));

    const formData = new FormData();
    formData.append('targetDir', targetDir);
    formData.append('fileName', file.name);
    if (convertSubtitles) {
      formData.append('convertSubtitles', 'true');
    }
    formData.append('file', file);
    xhr.send(formData);
  });
}

export async function ingestStandaloneFiles(
  rawFiles: File[],
  options: {
    sessionId?: string;
    existingSessionDir?: string;
    onProgress?: (p: StandaloneUploadProgress) => void;
    signal?: AbortSignal;
  } = {}
): Promise<IngestStandaloneResult> {
  const validFiles = rawFiles.filter((f) => classifyFileKind(f.name) !== 'unknown');
  if (validFiles.length === 0) {
    throw new Error('Не найдено поддерживаемых медиа-файлов (видео, аудио, субтитры или изображения)');
  }

  const sessionId = options.sessionId || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const ingested: IngestedStandaloneFile[] = [];
  let subtitleTextSample: string | undefined;

  // Read subtitle preview text locally first (instant, zero backend round-trip)
  for (const f of validFiles) {
    if (classifyFileKind(f.name) === 'subtitle' && !subtitleTextSample) {
      try {
        subtitleTextSample = await f.text();
      } catch {}
    }
    registerFileInCache(f.name, f);
  }

  const hasElectronPaths = !isWeb && validFiles.every((f) => Boolean(getElectronFilePath(f)));

  if (hasElectronPaths) {
    // Desktop Electron mode: zero-copy native local file paths directly!
    const allPaths: string[] = [];
    for (let i = 0; i < validFiles.length; i++) {
      const f = validFiles[i];
      const realPath = getElectronFilePath(f);
      allPaths.push(realPath);
      ingested.push({
        id: `sf_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
        name: f.name,
        path: realPath,
        size: f.size,
        kind: classifyFileKind(f.name),
        file: f
      });
      options.onProgress?.({
        fileIndex: i + 1,
        totalFiles: validFiles.length,
        fileName: f.name,
        percent: 100,
        loadedBytes: f.size,
        totalBytes: f.size
      });
    }

    const sourceDir = computeCommonParentDir(allPaths);
    return {
      sessionId,
      isServerSession: false,
      sourceDir,
      workingDir: sourceDir,
      files: ingested,
      subtitleTextSample
    };
  }

  // Web / Server mode: upload into isolated server session folder _standalone_sessions/<sessionId>
  const targetDir = options.existingSessionDir || `_standalone_sessions/${sessionId}`;
  let resolvedSessionDir = '';

  for (let i = 0; i < validFiles.length; i++) {
    const f = validFiles[i];
    const kind = classifyFileKind(f.name);
    const shouldConvertSub = kind === 'subtitle' && /\.(srt|vtt|ssa)$/i.test(f.name);

    const uploaded = await uploadSingleFileToServer(
      f,
      targetDir,
      shouldConvertSub,
      (loaded, total) => {
        const overallPct = Math.min(
          100,
          Math.round(((i + (total > 0 ? loaded / total : 0)) / validFiles.length) * 100)
        );
        options.onProgress?.({
          fileIndex: i + 1,
          totalFiles: validFiles.length,
          fileName: f.name,
          percent: overallPct,
          loadedBytes: loaded,
          totalBytes: total
        });
      },
      options.signal
    );

    if (!resolvedSessionDir) {
      resolvedSessionDir = getDirname(uploaded.path);
    }

    registerFileInCache(uploaded.path, f);

    ingested.push({
      id: `sf_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
      name: uploaded.fileName,
      path: uploaded.path,
      size: uploaded.size,
      kind,
      file: f
    });
  }

  return {
    sessionId,
    isServerSession: true,
    sourceDir: resolvedSessionDir,
    sessionDir: resolvedSessionDir,
    workingDir: resolvedSessionDir,
    files: ingested,
    subtitleTextSample
  };
}
