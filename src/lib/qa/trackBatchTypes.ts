export type TrackUploadStage =
  | 'queued'
  | 'copying'
  | 'analyzing_meta'
  | 'measuring_volume'
  | 'detecting_speech'
  | 'segmenting_phrases'
  | 'saving'
  | 'completed'
  | 'error';

export interface TrackUploadProgress {
  trackId: string;
  fileName: string;
  stage: TrackUploadStage;
  label: string;
  percent: number;
  isFix?: boolean;
  error?: string;
  audioPath?: string;
  updatedAt: number;
}

export interface BatchScanProgress {
  active: boolean;
  current: number;
  total: number;
  fileName: string;
  stageLabel: string;
  percent: number;
}

export type BatchMatchReason =
  | 'alias'
  | 'nickname'
  | 'translit'
  | 'fuzzy_nick'
  | 'character'
  | 'timing'
  | 'unknown';

export type BatchMatchConfidence = 'high' | 'medium' | 'unknown';

export interface SpeechPhraseInterval {
  startSec: number;
  endSec: number;
  durationSec?: number;
}

export interface CachedTrackAnalysis {
  version?: string;
  audioPath?: string;
  audioMeta?: {
    durationSec: number;
    sampleRate: number;
    channels: number;
    fileSize?: number;
    mtimeMs?: number;
  };
  energyProfile?: Record<string, number>;
  phrases: SpeechPhraseInterval[];
  [key: string]: unknown;
}

export interface BatchCandidateScore {
  dubberId: string;
  nickname: string;
  score: number;
  reason: BatchMatchReason;
  detail: string;
  timingOverlapPct?: number;
  matchedCharacter?: string;
  matchedToken?: string;
}

export interface BatchTrackItem {
  id: string;
  file: File;
  fileName: string;
  sourcePath?: string;
  size: number;
  selected: boolean;
  isFix: boolean;
  detectedFixKeyword: string | null;
  tokens: string[];
  suggestedAliasToken: string;
  matchedDubberId: string;
  autoMatchedDubberId: string;
  confidence: BatchMatchConfidence;
  primaryReason: BatchMatchReason;
  primaryDetail: string;
  timingOverlapPct?: number;
  candidates: BatchCandidateScore[];
  rememberAlias: boolean;
  aliasValue: string;
  manualOverride: boolean;
  precomputedAnalysis?: CachedTrackAnalysis | null;
  analysisStatus: 'idle' | 'pending' | 'done' | 'skipped' | 'error';
  analysisError?: string;
}
