import { ipcSafe } from '../lib/ipcSafe';
import { ipcRenderer } from '../lib/ipc';
import {
  ActingModelsStatus,
  ActingResourceProfile,
  CharacterPersonaProfile,
  QAActingProgress,
  QADetectionSettings,
  StressDictionaryEntry,
} from '../lib/qa/detector/missingLinesTypes';

export interface QAAnalyzeEpisodeLinePayload {
  id: string;
  character: string;
  dubberId: string;
  text: string;
  startSec: number;
  endSec: number;
  trackId: string;
  trackFilePath?: string;
  precomputedRecognizedText?: string;
  precomputedWords?: Array<{ word: string; start: number; end: number; prob?: number }>;
}

export interface QAAnalyzeEpisodePayload {
  projectId?: string;
  projectTitle?: string;
  episodeId?: string;
  episode?: any;
  videoPath?: string;
  lines: QAAnalyzeEpisodeLinePayload[];
  trackPaths: Record<string, string>;
  settings: Partial<QADetectionSettings>;
  precomputedWhisperByLineId?: Record<
    string,
    {
      recognizedText?: string;
      words?: Array<{ word: string; start: number; end: number; prob?: number }>;
    }
  >;
}

export interface QABackendActingIssue {
  lineId: string;
  type: 'speech_disfluency' | 'diction_clarity' | 'emotion_mismatch' | 'stress_error' | 'persona_mismatch';
  severity: 'info' | 'warning';
  title: string;
  description: string;
  disfluencySubtype?: string;
  disfluencyDetails?: string;
  eventOffsetSec?: number;
  gopScore?: number;
  speechRateSyllablesPerSec?: number;
  originalSpeechRateSyllablesPerSec?: number;
  emotionDubberArousal?: number;
  emotionOrigArousal?: number;
  emotionDubberValence?: number;
  emotionOrigValence?: number;
  f0StdHz?: number;
  stressWord?: string;
  stressExpectedIndex?: number;
  stressActualIndex?: number;
  stressExpectedMarked?: string;
  stressActualMarked?: string;
  stressRuleSource?: 'dictionary' | 'ruaccent';
  personaExpectedAgeGroup?: string;
  personaDetectedAgeYears?: number;
  personaDetectedGender?: string;
  personaVoiceSimilarity?: number;
}

export interface QAAnalyzeEpisodeResponse {
  issues: QABackendActingIssue[];
  analyzedLines: number;
  originalVocalsPath: string | null;
}

export interface QAActingLogEntry {
  id?: string;
  timestamp?: string;
  time?: string;
  message: string;
  level: 'info' | 'warn' | 'error';
}

export interface ActiveModelDownloadState {
  isDownloading: boolean;
  percent: number;
  message: string;
  profile: string | null;
  recentLogs: QAActingLogEntry[];
}

export class QAActingService {
  async getDetectionSettings(): Promise<QADetectionSettings | null> {
    try {
      return await ipcSafe.invoke('qa-get-detection-settings');
    } catch {
      return null;
    }
  }

  async saveDetectionSettings(settings: Partial<QADetectionSettings>): Promise<any> {
    return await ipcSafe.invoke('qa-save-detection-settings', settings);
  }

  async getStressDictionary(projectId?: string | null): Promise<StressDictionaryEntry[]> {
    try {
      const res = await ipcSafe.invoke('qa-get-stress-dictionary', { projectId });
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  }

  async saveStressEntry(entry: Partial<StressDictionaryEntry>): Promise<StressDictionaryEntry> {
    return await ipcSafe.invoke('qa-save-stress-entry', entry);
  }

  async deleteStressEntry(id: string): Promise<{ success: boolean; id: string }> {
    return await ipcSafe.invoke('qa-delete-stress-entry', { id });
  }

  async getCharacterProfiles(projectId?: string | null): Promise<CharacterPersonaProfile[]> {
    try {
      const res = await ipcSafe.invoke('qa-get-character-profiles', { projectId });
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  }

  async saveCharacterProfile(profile: Partial<CharacterPersonaProfile>): Promise<CharacterPersonaProfile> {
    return await ipcSafe.invoke('qa-save-character-profile', profile);
  }

  async checkModels(profile: ActingResourceProfile = 'full_acting'): Promise<ActingModelsStatus> {
    return await ipcSafe.invoke('qa-acting-get-models-status', { profile });
  }

  async downloadModels(profile: ActingResourceProfile = 'full_acting'): Promise<any> {
    return await ipcSafe.invoke('qa-acting-download-models', { profile });
  }

  async getDownloadState(): Promise<ActiveModelDownloadState> {
    try {
      const state = await ipcSafe.invoke('qa-acting-get-download-state');
      if (state && typeof state === 'object') {
        return state;
      }
    } catch {}
    return {
      isDownloading: false,
      percent: 0,
      message: '',
      profile: null,
      recentLogs: [],
    };
  }

  async cancelDownload(): Promise<{ success: boolean; cancelled?: boolean; message?: string }> {
    try {
      return await ipcSafe.invoke('qa-acting-cancel-download');
    } catch (err: any) {
      return { success: false, message: err?.message || String(err) };
    }
  }

  async analyzeEpisode(payload: QAAnalyzeEpisodePayload): Promise<QAAnalyzeEpisodeResponse> {
    return await ipcSafe.invoke('qa-acting-analyze-episode', payload);
  }

  /**
   * Подписка на прогресс скачивания моделей и анализа.
   * Учитывает специфику preload.cjs, где callback вызывается с единственным аргументом payload.
   */
  subscribeProgress(callback: (progress: QAActingProgress) => void): () => void {
    const handler = (arg1: any, arg2?: any) => {
      const data = (arg2 !== undefined ? arg2 : arg1) as QAActingProgress;
      if (data && typeof data === 'object') {
        callback(data);
      }
    };
    return ipcRenderer.on('qa-acting-progress', handler);
  }

  /**
   * Подписка на потоковые логи скачивания моделей в реальном времени.
   */
  subscribeLogs(callback: (logEntry: QAActingLogEntry) => void): () => void {
    const handler = (arg1: any, arg2?: any) => {
      const data = (arg2 !== undefined ? arg2 : arg1) as QAActingLogEntry;
      if (data && typeof data === 'object' && data.message) {
        callback(data);
      }
    };
    return ipcRenderer.on('qa-acting-log', handler);
  }
}

export const qaActingService = new QAActingService();
