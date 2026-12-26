import { Episode, Participant, Project, RoleAssignment } from '../../types';
import { formatDeadline, getFixesDeadlineDate } from './templateParserAndTableFormatter.service';

export type ReminderMode = 'roads_only' | 'fixes_only' | 'mixed' | 'done';

export interface ReminderParticipantItem {
  id: string;
  mention: string;
  nickname: string;
  characters: string[];
}

export interface ReminderState {
  mode: ReminderMode;
  hasPendingRoads: boolean;
  hasPendingFixes: boolean;
  hasIssuedFixes: boolean;
  pendingRoads: ReminderParticipantItem[];
  pendingFixes: ReminderParticipantItem[];
  mainDeadlineDate: Date | null;
  fixesDeadlineDate: Date | null;
  mainDeadlineText: string;
  fixesDeadlineText: string;
  isMainOverdue: boolean;
  isFixesOverdue: boolean;
  deadlineLines: string[];
  warningLines: string[];
  roadsMentions: string;
  fixesMentions: string;
  sectionsText: string;
  smartDeadlineValue: string;
}

export interface BuildReminderOptions {
  now?: Date;
  project?: Partial<Project>;
  useMarkdown?: boolean;
  includeRoles?: boolean;
}

const parseDateSafe = (dateStr?: string | null): Date | null => {
  if (!dateStr) return null;
  const d = dateStr.includes('T') ? new Date(dateStr) : new Date(`${dateStr}T12:00:00`);
  return isNaN(d.getTime()) ? null : d;
};

const formatMention = (participant?: Partial<Participant> | null, fallbackName?: string): string => {
  const tg = (participant?.telegram || '').trim();
  if (tg) {
    return tg.startsWith('@') ? tg : `@${tg}`;
  }
  const nick = (participant?.nickname || fallbackName || 'Даббер').trim();
  return nick.startsWith('@') ? nick : `@${nick}`;
};

const hasMainTrackUpload = (episode: Episode, assignment: RoleAssignment, dubberId: string): boolean => {
  const uploads = episode.uploads || [];
  return uploads.some((u) => {
    if (!u || u.type !== 'DUBBER_FILE') return false;
    if (u.assignmentId) {
      return u.assignmentId === assignment.id;
    }
    return Boolean(dubberId && u.uploadedById === dubberId);
  });
};

const hasFixTrackUpload = (episode: Episode, assignment: RoleAssignment, dubberId: string): boolean => {
  const uploads = episode.uploads || [];
  return uploads.some((u) => {
    if (!u || u.type !== 'FIXES') return false;
    if (u.assignmentId) {
      return u.assignmentId === assignment.id;
    }
    return Boolean(dubberId && u.uploadedById === dubberId);
  });
};

/**
 * Computes the exact reminder state for an episode according to the 4 rules:
 * 1. No fixes issued yet -> never mention fixes or fixes deadline; show only main tracks deadline + overdue warning.
 * 2. Fixes issued alongside main tracks -> include both sections, both deadlines, and overdue warning(s).
 * 3. All main tracks submitted and only fixes remain -> never mention main tracks or main tracks deadline; show only fixes + fixes deadline + overdue warning.
 * 4. Everything submitted and checked -> no overdue warnings, clean completion / SE status message.
 */
export const analyzeReminderState = (
  episode: Episode,
  participants: Participant[] = [],
  options: { now?: Date; project?: Partial<Project>; includeRoles?: boolean } = {}
): ReminderState => {
  const now = options.now instanceof Date ? options.now : new Date();
  const assignments: RoleAssignment[] = episode.assignments || [];
  const includeRoles = Boolean(options.includeRoles);

  const pendingRoadsMap = new Map<string, ReminderParticipantItem>();
  const pendingFixesMap = new Map<string, ReminderParticipantItem>();

  let hasAnyApprovedOrRecordedWithFixes = false;

  for (const as of assignments) {
    const dubberId = String(as.substituteId || as.dubberId || '').trim();
    const resolvedPart =
      participants.find((p) => p.id === dubberId) ||
      as.substitute ||
      as.dubber ||
      null;
    const key = dubberId || `char:${as.characterName || as.id}`;
    const mention = formatMention(resolvedPart, as.characterName);
    const nickname = (resolvedPart?.nickname || as.characterName || 'Даббер').trim();
    const charName = (as.characterName || '').trim();

    const addToMap = (map: Map<string, ReminderParticipantItem>) => {
      const existing = map.get(key);
      if (existing) {
        if (charName && !existing.characters.includes(charName)) {
          existing.characters.push(charName);
        }
      } else {
        map.set(key, {
          id: key,
          mention,
          nickname,
          characters: charName ? [charName] : [],
        });
      }
    };

    const status = String(as.status || '').toUpperCase();
    const mainUploaded = hasMainTrackUpload(episode, as, dubberId);

    if (status === 'REJECTED' || (status === 'PENDING' && !mainUploaded)) {
      addToMap(pendingRoadsMap);
    } else if (status === 'FIXES_NEEDED') {
      addToMap(pendingFixesMap);
    } else if (hasFixTrackUpload(episode, as, dubberId)) {
      hasAnyApprovedOrRecordedWithFixes = true;
    }
  }

  const pendingRoads = Array.from(pendingRoadsMap.values());
  const pendingFixes = Array.from(pendingFixesMap.values());

  const hasPendingRoads = pendingRoads.length > 0;
  const hasPendingFixes = pendingFixes.length > 0;
  const hasIssuedFixes = hasPendingFixes || hasAnyApprovedOrRecordedWithFixes;

  let mode: ReminderMode = 'done';
  if (hasPendingRoads && hasPendingFixes) {
    mode = 'mixed';
  } else if (hasPendingRoads) {
    mode = 'roads_only';
  } else if (hasPendingFixes) {
    mode = 'fixes_only';
  }

  const mainDeadlineDate = parseDateSafe(episode.deadline);
  const fixesDeadlineDate = getFixesDeadlineDate(episode.deadline, episode.fixesDeadline);
  const mainDeadlineText = formatDeadline(episode.deadline);
  const fixesDeadlineText = fixesDeadlineDate ? formatDeadline(fixesDeadlineDate.toISOString()) : 'не указан';

  const isMainOverdue = Boolean(
    hasPendingRoads && mainDeadlineDate && mainDeadlineDate.getTime() < now.getTime()
  );
  const isFixesOverdue = Boolean(
    hasPendingFixes && fixesDeadlineDate && fixesDeadlineDate.getTime() < now.getTime()
  );

  const formatItemLine = (item: ReminderParticipantItem) => {
    if (includeRoles && item.characters.length > 0) {
      return `• ${item.mention} — ${item.characters.join(', ')}`;
    }
    return `• ${item.mention}`;
  };

  const roadsMentions = hasPendingRoads ? pendingRoads.map(formatItemLine).join('\n') : '';
  const fixesMentions = hasPendingFixes ? pendingFixes.map(formatItemLine).join('\n') : '';

  const deadlineLines: string[] = [];
  const warningLines: string[] = [];
  const sectionBlocks: string[] = [];
  let smartDeadlineValue = mainDeadlineText;

  if (mode === 'roads_only') {
    deadlineLines.push(`📅 ДЕДЛАЙН СДАЧИ ДОРОЖЕК: ${mainDeadlineText}`);
    if (isMainOverdue) {
      warningLines.push('⚠️ Дедлайн сдачи дорожек уже прошёл! Пожалуйста, сдайте дорожки как можно скорее.');
    }
    sectionBlocks.push(`🎙 ЖДЕМ ДОРОЖКИ:\n${roadsMentions}`);
    smartDeadlineValue = mainDeadlineText;
  } else if (mode === 'fixes_only') {
    deadlineLines.push(`📅 ДЕДЛАЙН ФИКСОВ: ${fixesDeadlineText}`);
    if (isFixesOverdue) {
      warningLines.push('⚠️ Дедлайн по фиксам уже прошёл! Пожалуйста, сдайте фиксы как можно скорее.');
    }
    sectionBlocks.push(`✏️ ЖДЕМ ИСПРАВЛЕНИЕ ФИКСОВ:\n${fixesMentions}`);
    smartDeadlineValue = fixesDeadlineText;
  } else if (mode === 'mixed') {
    deadlineLines.push(`📅 ДЕДЛАЙН СДАЧИ ДОРОЖЕК: ${mainDeadlineText}`);
    deadlineLines.push(`📅 ДЕДЛАЙН ФИКСОВ: ${fixesDeadlineText}`);
    if (isMainOverdue && isFixesOverdue) {
      warningLines.push('⚠️ Дедлайны сдачи дорожек и фиксов уже прошли! Пожалуйста, сдайте материалы как можно скорее.');
    } else if (isMainOverdue) {
      warningLines.push('⚠️ Дедлайн сдачи дорожек уже прошёл! Пожалуйста, сдайте дорожки как можно скорее.');
    } else if (isFixesOverdue) {
      warningLines.push('⚠️ Дедлайн по фиксам уже прошёл! Пожалуйста, сдайте фиксы как можно скорее.');
    }
    sectionBlocks.push(`🎙 ЖДЕМ ДОРОЖКИ:\n${roadsMentions}`);
    sectionBlocks.push(`✏️ ЖДЕМ ИСПРАВЛЕНИЕ ФИКСОВ:\n${fixesMentions}`);
    smartDeadlineValue = `${mainDeadlineText} (с фиксами ${fixesDeadlineText})`;
  } else {
    const project = options.project || episode.project;
    if (episode.status === 'SOUND_ENGINEERING') {
      const se = participants.find((part) => part.id === project?.soundEngineerId);
      const seMention = se ? formatMention(se, 'звукорежиссер') : 'звукорежиссер';
      sectionBlocks.push(`🔊 Серия уже на этапе звукорежиссуры у ${seMention}. Готовимся к релизу! 🚀`);
    } else if (hasIssuedFixes) {
      sectionBlocks.push('🎉 Все дорожки и фиксы сданы и проверены!');
    } else {
      sectionBlocks.push('🎉 Все дорожки сданы!');
    }
    smartDeadlineValue = mainDeadlineText;
  }

  return {
    mode,
    hasPendingRoads,
    hasPendingFixes,
    hasIssuedFixes,
    pendingRoads,
    pendingFixes,
    mainDeadlineDate,
    fixesDeadlineDate,
    mainDeadlineText,
    fixesDeadlineText,
    isMainOverdue,
    isFixesOverdue,
    deadlineLines,
    warningLines,
    roadsMentions,
    fixesMentions,
    sectionsText: sectionBlocks.join('\n\n'),
    smartDeadlineValue,
  };
};

export const buildReminderMessage = (
  episode: Episode,
  participants: Participant[] = [],
  options: BuildReminderOptions = {}
): { text: string; state: ReminderState } => {
  const project = options.project || episode.project;
  const state = analyzeReminderState(episode, participants, options);
  const emoji = project?.emoji || '❤️';
  const title = project?.title || 'Проект';
  const bold = (s: string) => (options.useMarkdown ? `**${s}**` : s);

  const lines: string[] = [
    `${emoji} ${bold(title)}`,
    `👾 Серия: ${bold(String(episode.number ?? 1))}`,
  ];

  if (state.deadlineLines.length > 0) {
    lines.push(...state.deadlineLines);
  }

  lines.push('━━━━━━ ◦ ❖ ◦ ━━━━━━');

  if (state.warningLines.length > 0) {
    lines.push('');
    lines.push(...state.warningLines);
  }

  lines.push('');
  lines.push(state.sectionsText);
  lines.push('━━━━━━ ◦ ❖ ◦ ━━━━━━');

  return {
    text: lines.join('\n'),
    state,
  };
};
