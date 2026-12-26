import { describe, it, expect } from 'vitest';
import {
  generateStatusMessage,
  buildReminderMessage,
  LEGACY_DEFAULT_STATUS_TEMPLATE,
} from '../src/lib/templates';
import type { Episode, Participant, RoleAssignment } from '../src/types';

const participants: Participant[] = [
  { id: 'p-1', nickname: 'Алекса', telegram: 'aleksa_tg', tgChannel: '', vkLink: '', roles: ['dubber'] },
  { id: 'p-2', nickname: 'Борис', telegram: 'boris_tg', tgChannel: '', vkLink: '', roles: ['dubber'] },
  { id: 'p-3', nickname: 'Вера', telegram: 'vera_tg', tgChannel: '', vkLink: '', roles: ['dubber'] },
  { id: 'p-se', nickname: 'Звукарь', telegram: 'sound_eng', tgChannel: '', vkLink: '', roles: ['sound_engineer'] },
];

function makeAssignment(id: string, dubberId: string, characterName: string, status: string): RoleAssignment {
  return {
    id,
    projectId: 'proj-1',
    episodeId: 'ep-5',
    dubberId,
    characterName,
    status,
  } as RoleAssignment;
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep-5',
    projectId: 'proj-1',
    number: 5,
    status: 'DUBBING',
    deadline: '2026-12-28T18:00:00.000Z',
    fixesDeadline: '2026-12-30T18:00:00.000Z',
    uploads: [],
    assignments: [],
    project: {
      id: 'proj-1',
      title: 'Тестовый Тайтл',
      emoji: '🔥',
      soundEngineerId: 'p-se',
    } as Episode['project'],
    ...overrides,
  } as Episode;
}

describe('Dynamic reminder message generation', () => {
  it('Rule 1a: when no fixes are issued, omits fixes and fixes deadline completely', () => {
    const ep = makeEpisode({
      assignments: [
        makeAssignment('a-1', 'p-1', 'Героиня', 'PENDING'),
        makeAssignment('a-2', 'p-2', 'Герой', 'RECORDED'),
      ],
    });
    const now = new Date('2026-12-27T12:00:00.000Z');
    const msg = generateStatusMessage(ep, participants, { now });

    expect(msg).toContain('ДЕДЛАЙН СДАЧИ ДОРОЖЕК');
    expect(msg).toContain('@aleksa_tg');
    expect(msg).not.toContain('@boris_tg');
    expect(msg.toLowerCase()).not.toContain('фикс');
    expect(msg).not.toContain('⚠️');
  });

  it('Rule 1b: when main tracks deadline has passed and no fixes exist, shows overdue warning', () => {
    const ep = makeEpisode({
      assignments: [makeAssignment('a-1', 'p-1', 'Героиня', 'PENDING')],
    });
    const now = new Date('2026-12-29T12:00:00.000Z');
    const msg = generateStatusMessage(ep, participants, { now });

    expect(msg).toContain('ДЕДЛАЙН СДАЧИ ДОРОЖЕК');
    expect(msg).toContain('Дедлайн сдачи дорожек уже прошёл');
    expect(msg.toLowerCase()).not.toContain('фикс');
  });

  it('Rule 2 & 3: when all main tracks are submitted and only fixes remain, omits main tracks completely', () => {
    const ep = makeEpisode({
      status: 'FIXES',
      assignments: [
        makeAssignment('a-1', 'p-1', 'Героиня', 'APPROVED'),
        makeAssignment('a-2', 'p-2', 'Герой', 'FIXES_NEEDED'),
      ],
    });
    const nowOnTime = new Date('2026-12-29T12:00:00.000Z');
    const msgOnTime = generateStatusMessage(ep, participants, { now: nowOnTime });

    expect(msgOnTime).toContain('ДЕДЛАЙН ФИКСОВ');
    expect(msgOnTime).toContain('ЖДЕМ ИСПРАВЛЕНИЕ ФИКСОВ');
    expect(msgOnTime).toContain('@boris_tg');
    expect(msgOnTime).not.toContain('ЖДЕМ ДОРОЖКИ');
    expect(msgOnTime).not.toContain('ДЕДЛАЙН СДАЧИ ДОРОЖЕК');
    expect(msgOnTime).not.toContain('⚠️');

    // Overdue fixes deadline
    const nowLate = new Date('2026-12-31T12:00:00.000Z');
    const msgLate = generateStatusMessage(ep, participants, { now: nowLate });
    expect(msgLate).toContain('Дедлайн по фиксам уже прошёл');
    expect(msgLate).not.toContain('ЖДЕМ ДОРОЖКИ');
  });

  it('Rule 4: mixed state lists both pending tracks and pending fixes with both deadlines and accurate overdue warning', () => {
    const ep = makeEpisode({
      assignments: [
        makeAssignment('a-1', 'p-1', 'Героиня', 'PENDING'),
        makeAssignment('a-2', 'p-2', 'Герой', 'FIXES_NEEDED'),
        makeAssignment('a-3', 'p-3', 'Подруга', 'APPROVED'),
      ],
    });

    // Main overdue, fixes still on time
    const midNow = new Date('2026-12-29T12:00:00.000Z');
    const midMsg = buildReminderMessage(ep, participants, { now: midNow }).text;
    expect(midMsg).toContain('ДЕДЛАЙН СДАЧИ ДОРОЖЕК');
    expect(midMsg).toContain('ДЕДЛАЙН ФИКСОВ');
    expect(midMsg).toContain('Дедлайн сдачи дорожек уже прошёл');
    expect(midMsg).not.toContain('Дедлайн по фиксам уже прошёл');
    expect(midMsg).toContain('@aleksa_tg');
    expect(midMsg).toContain('@boris_tg');
    expect(midMsg).not.toContain('@vera_tg');

    // Both overdue
    const lateNow = new Date('2026-12-31T12:00:00.000Z');
    const lateMsg = buildReminderMessage(ep, participants, { now: lateNow }).text;
    expect(lateMsg).toContain('Дедлайны сдачи дорожек и фиксов уже прошли');
  });

  it('Legacy default saved statusMessageTemplate automatically upgrades to dynamic rules', () => {
    const ep = makeEpisode({
      statusMessageTemplate: LEGACY_DEFAULT_STATUS_TEMPLATE,
      assignments: [makeAssignment('a-1', 'p-1', 'Героиня', 'PENDING')],
    });
    const now = new Date('2026-12-27T12:00:00.000Z');
    const msg = generateStatusMessage(ep, participants, { now });

    expect(msg).toContain('ЖДЕМ ДОРОЖКИ');
    expect(msg.toLowerCase()).not.toContain('фикс');
  });
});
