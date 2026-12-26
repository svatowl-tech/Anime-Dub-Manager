export type ReleaseTemplateType = 'TG' | 'TG_ARTICLE' | 'VK' | 'FINAL_TG';

export interface QuickUploadLink {
  id?: string;
  name: string;
  title?: string;
  url: string;
}

export type TelegramTransportMode = 'auto' | 'tcp' | 'wss';
export type TelegramSenderMode = 'auto' | 'mtproto' | 'bot';
export type TelegramProxyType = 'none' | 'socks5' | 'http' | 'mtproxy';

export interface TelegramProxyConfig {
  enabled: boolean;
  type: TelegramProxyType;
  host: string;
  port: number;
  username?: string;
  password?: string;
  secret?: string;
}

export interface TelegramNetworkProbeResult {
  success?: boolean;
  transportMode: TelegramTransportMode;
  proxyEnabled: boolean;
  proxyType: TelegramProxyType;
  proxyReachable: { ok: boolean; latencyMs: number; error: string | null } | null;
  mtprotoTcp: { ok: boolean; latencyMs: number; error: string | null } | null;
  mtprotoWss: { ok: boolean; latencyMs: number; error: string | null } | null;
  botApi: { ok: boolean; statusCode?: number; latencyMs: number; error: string | null } | null;
  recommendedTransport: TelegramTransportMode;
  summary: string;
}

export interface TelegramMTProtoSettings {
  apiId: number | string;
  apiHash: string;
  phoneNumber: string;
  botToken?: string;
  defaultChannelId: string;
  autoPin: boolean;
  autoNotify: boolean;
  parseMode: 'html' | 'md';
  transportMode?: TelegramTransportMode;
  senderMode?: TelegramSenderMode;
  proxy?: TelegramProxyConfig;
  isUsingDefaultApi?: boolean;
  headerTemplate: string;
  footerTemplate: string;
  startNoticeTemplate?: string;
  reminderTemplate?: string;
  fixNoticeTemplate?: string;
  trackReceivedTemplate?: string;
  hasSession?: boolean;
}

export interface TelegramMTProtoMe {
  id: string;
  firstName: string;
  lastName: string;
  username: string;
  phone: string;
}

export interface TelegramMTProtoStatus {
  status: 'disconnected' | 'code_sent' | 'password_required' | 'connected';
  me: TelegramMTProtoMe | null;
  transport?: string;
  botConnected?: boolean;
  botMe?: {
    id: number;
    username: string;
    firstName: string;
  } | null;
  passwordHint?: string;
  settings: TelegramMTProtoSettings;
}

export interface TelegramMTProtoDialog {
  id: string;
  title: string;
  username: string;
  isChannel: boolean;
  isGroup: boolean;
  isUser: boolean;
  isForum?: boolean;
  unreadCount: number;
  type: 'channel' | 'group' | 'user' | 'chat';
  lastMessage?: string;
  date?: string;
}

export interface TelegramMTProtoPostParams {
  targetPeer: string;
  topicId?: number;
  text: string;
  parseMode?: 'html' | 'md';
  silent?: boolean;
  pin?: boolean;
  scheduleDate?: string;
  mediaPath?: string;
}

export interface ProjectLinks {
  tg?: string;
  vk?: string;
  anime365?: string;
  shikimori?: string;
  kodik?: string;
  quickUploadLinks?: QuickUploadLink[];
  [key: string]: any;
}

export interface ReleaseTypePreset {
  releaseType: ReleaseType;
  name: string;
  defaultTemplateType: ReleaseTemplateType;
  tgPostTemplate: string;
  tgArticleTemplate: string;
  vkPostTemplate: string;
  finalTgPostTemplate: string;
  linksTemplate: string;
  quickUploadLinks: QuickUploadLink[];
  defaultPlatformLinks: {
    tg?: string;
    vk?: string;
    anime365?: string;
    shikimori?: string;
    kodik?: string;
    [key: string]: string | undefined;
  };
}

export interface Participant {
  id: string;
  nickname: string;
  telegram: string;
  tgChannel: string;
  vkLink: string;
  roles: string[];
  filenameAliases?: string[];
}

declare global {
  interface Window {
    electronAPI: {
      invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
      send: (channel: string, ...args: unknown[]) => void;
      on: (channel: string, callback: (...args: any[]) => void) => () => void;
      getPathForFile?: (file: File) => string;
    };
  }
}

export type EpisodeStatus = "UPLOAD" | "ROLES" | "RECORDING" | "QA" | "FIXES" | "SOUND_ENGINEERING" | "FINISHED";
export type ReleaseType = "VOICEOVER" | "RECAST" | "REDUB";

export interface Episode {
  id: string;
  projectId: string;
  project?: Project;
  number: number;
  title?: string;
  airingDate?: string;
  status: EpisodeStatus;
  deadline?: string;
  fixesDeadline?: string;
  rawPath?: string;
  subPath?: string;
  originalRawPath?: string;
  originalSubPath?: string;
  isHardsub?: boolean;
  tgPostTemplate?: string;
  tgArticleTemplate?: string;
  vkPostTemplate?: string;
  finalTgPostTemplate?: string;
  linksTemplate?: string;
  startMessageTemplate?: string;
  soundEngineerMessageTemplate?: string;
  fixesMessageTemplate?: string;
  statusMessageTemplate?: string;
  tgPostLink?: string;
  vkPostLink?: string;
  yandexUrl?: string;
  yandexUrlDubbers?: string;
  yandexUrlSoundEngineer?: string;
  assignments: RoleAssignment[];
  uploads: UploadedFile[];
  statusHistory?: { status: EpisodeStatus; timestamp: string }[];
  createdAt: string;
  updatedAt: string;
  isStandalone?: boolean;
  standaloneMode?: StandaloneTabMode;
  standaloneDir?: string;
  standaloneSourceDir?: string;
  standaloneWorkingDir?: string;
  standaloneSessionDir?: string;
  standaloneImagePaths?: string[];
}

export interface RoleAssignment {
  id: string;
  episodeId: string;
  characterName: string;
  dubberId?: string;
  dubber?: Participant;
  substituteId?: string;
  substitute?: Participant;
  status: string; // "PENDING", "RECORDED", "APPROVED", "REJECTED", "FIXES_NEEDED"
  comments?: string; // JSON string
  lineCount?: number;
  isMain?: boolean;
  deadline?: string; // Custom deadline for this specific dubber / role
}

export interface UploadedFile {
  id: string;
  episodeId: string;
  assignmentId?: string;
  type: "DUBBER_FILE" | "FIXES" | "SOUND_ENGINEER_FILE";
  path: string;
  size?: number;
  uploadedById: string;
  uploadedBy?: Participant;
  dubberId?: string;
  dubberNick?: string;
  dubberName?: string;
  name?: string;
  fileName?: string;
  isFix?: boolean;
  targetTrackId?: string;
  role?: string; // e.g. "SOUND_ENGINEER"
  createdAt: string;
}

export interface Project {
  id: string;
  title: string;
  originalTitle?: string;
  status: "ACTIVE" | "COMPLETED";
  isArchived?: boolean;
  archivedAt?: string;
  lastActiveEpisode: number;
  totalEpisodes: number;
  assignedDubberIds: string[];
  soundEngineerId?: string;
  releaseType?: ReleaseType;
  defaultTemplateType?: ReleaseTemplateType;
  emoji?: string;
  isOngoing?: boolean;
  synopsis?: string;
  posterUrl?: string;
  anime365Id?: number | null;
  airedEpisodes?: number;
  links?: string; // JSON string
  globalMapping?: string; // JSON string
  characterAliases?: string; // JSON string: Record<string, string> (alias -> mainName)
  nameStresses?: string; // JSON string: Record<string, string> (name -> stressed name)
  characters?: string; // JSON string: string[]
  coverSettings?: string; // JSON string
  typeAndSeason?: string; // e.g. "TV1", "Movie", "OVA"
  tgReleaseChannelId?: string;
  tgWorkGroupId?: string;
  tgStartTemplate?: string;
  tgReminderTemplate?: string;
  tgFixTemplate?: string;
  tgTrackReceivedTemplate?: string;
  autoTriggersConfig?: string;
  tgPostTemplate?: string;
  tgArticleTemplate?: string;
  vkPostTemplate?: string;
  finalTgPostTemplate?: string;
  linksTemplate?: string;
  startMessageTemplate?: string;
  soundEngineerMessageTemplate?: string;
  fixesMessageTemplate?: string;
  statusMessageTemplate?: string;
  nextEpisodeDate?: string;
  deadline?: string; // Overall project deadline / final release target date
  defaultEpisodeDeadlineDays?: number; // Standard days allocated for episode completion in this project (e.g. 2, 3, 5, 7)
  defaultEpisodeDeadlineHour?: number; // Target hour of the day (e.g. 20 for 20:00)
  defaultEpisodeDeadlineMinute?: number; // Target minute of the day (e.g. 0)
  soundEngineer?: Participant;
  assignedDubbers?: Participant[];
  episodes: Episode[];
  createdAt: string;
  updatedAt: string;
}

export interface TaskMetadata {
  title?: string;
  episodeId?: string;
  projectId?: string;
  fileName?: string;
  targetDir?: string;
  [key: string]: any;
}

export interface Task {
  id: string;
  type: string;
  metadata: TaskMetadata;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'aborted';
  progress: number;
  eta: number | null;
  step?: string;
  logs?: string[];
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface Comment {
  id: string;
  text: string;
  timestamp: number;
  author: string;
  subId?: string;
}

export interface SubtitleLine {
  id: number;
  start: string;
  end: string;
  startSec: number;
  endSec: number;
  style: string;
  name: string;
  text: string;
  rawLineIndex: number;
}

export interface SubtitleData {
  lines: SubtitleLine[];
  actors: string[];
}

export interface FixSnippetEntry {
  id: string;
  name: string;
  path: string;
  size?: number;
  trackIndex?: number | null;
}

export interface TrackFileEntry {
  id: string;
  name?: string;
  path: string;
  createdAt: string;
  type?: 'DUBBER_FILE' | 'FIXES' | 'SOUND_ENGINEER_FILE';
  size?: number;
}

export interface Track {
  id: string;
  dubberId?: string;
  participant: string;
  character: string;
  dubberName?: string;
  characterName?: string;
  subTrackIndex?: number;
  filePath?: string;
  fileSize?: number;
  projectId?: string;
  episodeId?: string;
  role?: string;
  type?: 'DUBBER_FILE' | 'FIXES' | 'SOUND_ENGINEER_FILE';
  isFix?: boolean;
  status: 'pending' | 'approved' | 'rejected' | 'fixes_needed' | 'recorded';
  files?: TrackFileEntry[];
  selectedFileId?: string;
  comments?: Comment[];
  patchSnippet?: FixSnippetEntry;
  patchSnippets?: FixSnippetEntry[];
}

export interface MixingFileItem {
  id?: string;
  name: string;
  path: string;
  size?: number;
  duration?: number;
  exists?: boolean;
  dubberNick?: string;
  characterName?: string;
  trackKey?: string;
  excluded?: boolean;
  isCustom?: boolean;
  sourceLabel?: string;
  type?: string;
  slotId?: string;
  slotTitle?: string;
  slotType?: string;
  acceptedTypeLabel?: string;
}

export interface MixingInputSlot {
  slotId: string;
  slotNumber: number;
  title: string;
  acceptedTypeLabel: string;
  description: string;
  slotType:
    | 'dubber_tracks'
    | 'fix_tracks'
    | 'voices_master'
    | 'original_audio'
    | 'original_vocals'
    | 'background_audio'
    | 'sidechain_voice'
    | 'master_audio'
    | 'video_stream'
    | 'subtitles';
  fileDialogType: 'audio' | 'video' | 'subtitles';
  allowMultiple: boolean;
  required: boolean;
  emptyHint?: string;
  tracks: MixingFileItem[];
}

export interface MixingModuleState {
  status: 'idle' | 'processing' | 'completed' | 'error';
  progress?: number;
  outputFiles: MixingFileItem[];
  params?: Record<string, any>;
  error?: string;
  updatedAt?: string;
}

export interface MixingModulePreset {
  id: string;
  title: string;
  description?: string;
  params: Record<string, any>;
}

export interface MixingModuleDef {
  id: string;
  name?: string;
  category: 'timbre' | 'timing' | 'cleaning' | 'denoise' | 'dereverb' | 'separation' | 'vocal_match' | 'loudness' | 'dynamics' | 'equalization' | 'effects' | 'balance' | 'mastering' | 'export' | 'analysis' | 'restoration' | 'vst3' | string;
  defaultPrefix: string;
  title: string;
  description: string;
  filename?: string;
  size_mb?: number;
  recommended_for?: string;
  urls?: string[];
  is_installed?: boolean;
  installed_bytes?: number | null;
  local_path?: string | null;
  format?: string;
  engineArchitecture?: string;
  defaultParams: Record<string, any>;
  presets?: MixingModulePreset[];
  icon?: string;
  inputSlotsSummary?: {
    slotId: string;
    slotNumber: number;
    label: string;
    acceptedTypeLabel: string;
    slotType: string;
  }[];
}

export interface PipelineStep {
  stepId: string;
  moduleId: string;
  prefix: string;
  enabled: boolean;
  params: Record<string, any>;
  status: 'idle' | 'processing' | 'completed' | 'error';
  progress?: number;
  outputFiles: MixingFileItem[];
  inputSlots?: MixingInputSlot[];
  candidateInputs?: MixingFileItem[];
  excludedTrackKeys?: string[];
  customInputTracks?: MixingFileItem[];
  excludedTracks?: string[];
  customTracks?: MixingFileItem[];
  error?: string;
  updatedAt?: string;
}

export interface PipelinePreset {
  id: string;
  name: string;
  description?: string;
  createdAt: string;
  isBuiltIn?: boolean;
  pipeline: PipelineStep[];
}

export interface MixingManifest {
  episodeId: string;
  projectId?: string;
  workingDir: string;
  createdAt: string;
  isImported: boolean;
  sourceFiles: {
    video: MixingFileItem | null;
    originalAudio: MixingFileItem | null;
    subtitles: MixingFileItem | null;
    dubberTracks: MixingFileItem[];
  };
  pipeline: PipelineStep[];
  modulesState: Record<string, MixingModuleState>;
  finalVideo: MixingFileItem | null;
}

export type StandaloneTabMode =
  | 'mixing'
  | 'cover'
  | 'timing'
  | 'qa'
  | 'subtitles'
  | 'video-editor';

export interface ParsedTrackCandidate {
  id: string;
  fileName: string;
  path: string;
  size: number;
  dubberNick: string;
  characterName: string;
  isFix: boolean;
  trackNumber: number;
  matchedCharacter: boolean;
  matchedParticipantId?: string;
  confidence: 'exact' | 'heuristic' | 'fallback';
}

export interface StandaloneSessionRecord {
  id: string;
  mode: StandaloneTabMode;
  title: string;
  sourceDir?: string;
  workingDir?: string;
  sessionDir?: string;
  isServerSession?: boolean;
  filesCount?: number;
  hasVideo?: boolean;
  hasSubtitles?: boolean;
  audioCount?: number;
  createdAt: string;
  updatedAt: string;
  episode: Episode;
}

export interface StandaloneOutputFile {
  name: string;
  path: string;
  relativePath: string;
  size: number;
  mtime: string;
  mtimeMs?: number;
  ext: string;
  category: 'final_video' | 'cover' | 'subtitles' | 'report' | 'step_audio' | 'video' | 'source' | 'other';
}

export interface SnapshotCounts {
  projects: number;
  archivedProjects: number;
  episodes: number;
  participants: number;
  aliasesCount: number;
  templatesCount: number;
}

export interface SnapshotRecord {
  id: string;
  createdAt: string;
  trigger: 'shutdown' | 'manual' | 'pre-restore' | string;
  location: 'userData' | 'baseDir' | string;
  locationLabel: string;
  snapshotDir: string;
  files: string[];
  counts: SnapshotCounts;
}

export interface StartupAnomalyResult {
  hasAnomaly: boolean;
  dismissed?: boolean;
  reason?: string | null;
  differences?: string[];
  currentCounts?: SnapshotCounts;
  snapshotCounts?: SnapshotCounts;
  recommendedSnapshot?: SnapshotRecord | null;
}


