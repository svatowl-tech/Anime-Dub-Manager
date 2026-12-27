import TimingRulesConfigRaw from '../electron/lib/TimingRulesConfig.cjs';

export interface TimingRulesConstants {
  readonly TARGET_ATTACK_ACCURACY_SEC: number;
  readonly MAX_EARLY_ATTACK_TOLERANCE_SEC: number;
  readonly ASS_LEAD_IN_GRACE_SEC: number;
  readonly ASS_NATURAL_VOICE_LAG_SEC: number;
  readonly MAX_ONSET_PREROLL_SEC: number;
  readonly VOCALS_ANCHOR_PRE_SUB_MAX_SEC: number;
  readonly VOCALS_ANCHOR_POST_SUB_MAX_SEC: number;
  readonly MAX_SAFE_SHIFT_WITH_VOCALS_SEC: number;
  readonly MAX_SAFE_SHIFT_WITHOUT_VOCALS_SEC: number;
  readonly QUESTIONABLE_SHIFT_THRESHOLD_SEC: number;
  readonly MIN_SAME_TRACK_GAP_SEC: number;
  readonly MIN_INTER_TRACK_GAP_SEC: number;
  readonly INTENTIONAL_OVERLAP_MIN_SEC: number;
  readonly INTENTIONAL_OVERLAP_SHORTER_RATIO: number;
  readonly INTENTIONAL_OVERLAP_ASS_TOLERANCE_SEC: number;
  readonly SOFT_TIME_FIT_OVERHANG_RATIO: number;
  readonly SOFT_TIME_FIT_MIN_RATE: number;
  readonly SOFT_TIME_FIT_APPLY_FLOOR_RATE: number;
  readonly SOFT_TIME_FIT_MAX_RATE: number;
  readonly EXEMPT_TAIL_OVERHANG_RATIO: number;
  readonly EXEMPT_TAIL_MAX_SEC: number;
  readonly MIN_EFFECTIVE_SHIFT_SEC: number;
  readonly PHYSICS_SEARCH_WINDOW_SEC: number;
  readonly PHYSICS_MIN_BURST_SEC: number;
  readonly PHYSICS_MAX_BURST_SEC: number;
  readonly MIN_INTRA_SUB_SPLIT_PAUSE_SEC: number;
  readonly INTERNAL_PAUSE_MIN_SEC: number;
  readonly INTERNAL_PAUSE_MAX_SEC: number;
  readonly INTERNAL_PAUSE_COMPRESS_TRIGGER_SEC: number;
  readonly INTERNAL_PAUSE_TARGET_SEC: number;
  readonly ORIG_VOCAL_PAUSE_MIN_SEC: number;
  readonly GLOBAL_OFFSET_MAX_SEARCH_SEC: number;
  readonly GLOBAL_OFFSET_MIN_APPLY_SEC: number;
  readonly GLOBAL_OFFSET_MIN_MATCHED_PHRASES: number;
  readonly GLOBAL_OFFSET_MIN_CONFIDENCE: number;
  readonly GLOBAL_OFFSET_BIN_SEC: number;
  readonly STITCH_MAX_ALLOWED_PHRASE_LOSS_RATIO: number;
  readonly EDGE_CUTOFF_WINDOW_SEC: number;
  readonly EDGE_CUTOFF_MAX_EXTEND_SEC: number;
  readonly EDGE_CUTOFF_NOISE_MARGIN_DB: number;
  readonly EDGE_CUTOFF_PEAK_DIFF_DB: number;
  readonly EDGE_CUTOFF_SAFE_TAIL_MARGIN_DB: number;
  readonly EDGE_CUTOFF_FADE_MS: number;
  readonly CROSS_ROLE_SEARCH_WINDOW_SEC: number;
  readonly CROSS_ROLE_MAX_DUR_DIFF_RATIO: number;
}

export interface PhraseTimingExemptResult {
  notRequired: boolean;
  reason?: string;
  onsetDiffSec: number;
  signedOnsetDiffSec?: number;
  tailExcessSec: number;
}

export interface TargetClipStartParams {
  anchorStartSec: number;
  anchorEndSec?: number;
  speechOnsetOffsetSec?: number;
  onsetOffsetSec?: number;
  hasRefVocal?: boolean;
  currentStartSec?: number;
}

export interface SubtitleSpanLike {
  id?: string | number;
  startSec: number;
  endSec: number;
  name?: string;
  style?: string;
  text?: string;
}

export interface IntentionalOverlapCheckParams {
  overlapSec: number;
  earlyDurSec: number;
  lateDurSec: number;
  sub1?: SubtitleSpanLike | null;
  sub2?: SubtitleSpanLike | null;
  subs1?: SubtitleSpanLike[] | null;
  subs2?: SubtitleSpanLike[] | null;
  hasGlobalAssOverlap?: boolean;
}

export interface SoftTimeFitEvaluationParams {
  curStartSec: number;
  clipDurationSec: number;
  unscaledDurationSec?: number;
  anchorStartSec: number;
  anchorEndSec: number;
  speechOffsetSec?: number;
  nextPhraseCeilingSec: number;
  playbackRate?: number;
}

export interface SoftTimeFitEvaluationResult {
  hasOverhangOver25: boolean;
  collidesNext: boolean;
  refEndLimit25: number;
  tailOverhangRatio: number;
  shouldApply: boolean;
  recommendedRate: number;
}

export interface PreSubPhysicsMatchParams {
  clipStartSec: number;
  clipDurationSec: number;
  subStartSec: number;
  subEndSec: number;
  anchorStartSec?: number;
  anchorEndSec?: number;
  prevSubEndSec?: number;
  hasDialogueSpeechInsideSub?: boolean;
}

export interface PreSubPhysicsMatchResult {
  matches: boolean;
  overlapWithSubSec: number;
  shouldKeepInPlace: boolean;
}

export interface CrossRoleClipMatchParams {
  clipStartSec: number;
  clipDurationSec: number;
  speechOnsetOffsetSec?: number;
  speechOffsetSec?: number;
  subStartSec: number;
  subEndSec: number;
  anchorStartSec?: number;
  anchorEndSec?: number;
  hasDialogueSpeechInsideSub?: boolean;
}

export interface CrossRoleClipMatchResult {
  matches: boolean;
  isDirectOverlap: boolean;
  shouldKeepInPlace: boolean;
  score: number;
  overlapWithSubSec: number;
}

interface TimingRulesModuleShape {
  TIMING_RULES: TimingRulesConstants;
  ASS_INTENTIONAL_OVERLAP_MIN_SEC: number;
  getMaxSafeShiftSec: (hasVocalOrWhisperConfirmation: boolean) => number;
  computeTargetClipStartSec: (params: TargetClipStartParams) => number;
  isPhraseTimingNotRequired: (
    clipStartSec: number,
    clipDurationSec: number,
    anchorStartSec: number,
    anchorEndSec: number,
    speechOnsetOffsetSec?: number,
    speechOffsetSec?: number,
    hasRefVocal?: boolean
  ) => PhraseTimingExemptResult;
  isDialogueSubtitleLine: (sub: Partial<SubtitleSpanLike> | null | undefined) => boolean;
  doSubtitleSpansOverlapInAss: (subsA: SubtitleSpanLike[], subsB: SubtitleSpanLike[], minOverlapSec?: number) => boolean;
  isIntentionalOverlapDecision: (params: IntentionalOverlapCheckParams) => boolean;
  evaluateSoftTimeFit: (params: SoftTimeFitEvaluationParams) => SoftTimeFitEvaluationResult;
  evaluatePreSubPhysicsClipMatch: (params: PreSubPhysicsMatchParams) => PreSubPhysicsMatchResult;
  evaluateCrossRoleClipMatch: (params: CrossRoleClipMatchParams) => CrossRoleClipMatchResult;
}

const TimingRulesConfig = TimingRulesConfigRaw as unknown as TimingRulesModuleShape;

export const TIMING_RULES = TimingRulesConfig.TIMING_RULES;
export const ASS_INTENTIONAL_OVERLAP_MIN_SEC = TimingRulesConfig.ASS_INTENTIONAL_OVERLAP_MIN_SEC;
export const getMaxSafeShiftSec = TimingRulesConfig.getMaxSafeShiftSec;
export const computeTargetClipStartSec = TimingRulesConfig.computeTargetClipStartSec;
export const isPhraseTimingNotRequired = TimingRulesConfig.isPhraseTimingNotRequired;
export const isDialogueSubtitleLine = TimingRulesConfig.isDialogueSubtitleLine;
export const doSubtitleSpansOverlapInAss = TimingRulesConfig.doSubtitleSpansOverlapInAss;
export const isIntentionalOverlapDecision = TimingRulesConfig.isIntentionalOverlapDecision;
export const evaluateSoftTimeFit = TimingRulesConfig.evaluateSoftTimeFit;
export const evaluatePreSubPhysicsClipMatch = TimingRulesConfig.evaluatePreSubPhysicsClipMatch;
export const evaluateCrossRoleClipMatch = TimingRulesConfig.evaluateCrossRoleClipMatch;
