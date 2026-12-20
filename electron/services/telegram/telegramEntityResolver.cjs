const { Api } = require('telegram');
const bigInt = require('big-integer');
const { createTranslatedError, extractTelegramErrorCode, isSessionRevokedError } = require('./telegramErrorTranslator.cjs');

function toBigInt(value) {
  if (value === undefined || value === null || value === '') return bigInt(0);
  if (bigInt.isInstance(value)) return value;
  if (typeof value === 'bigint') return bigInt(value.toString());
  const str = String(value).trim();
  if (!/^-?\d+$/.test(str)) return bigInt(0);
  try {
    return bigInt(str);
  } catch {
    return bigInt(0);
  }
}

function normalizePeerInput(rawPeer) {
  if (!rawPeer) return '';
  const str = String(rawPeer).trim();
  const privateChannelMatch = str.match(
    /(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/c\/(\d+)(?:\/\d+)*\/?(?:\?.*)?$/i
  );
  if (privateChannelMatch && privateChannelMatch[1]) {
    return `-100${privateChannelMatch[1]}`;
  }
  if (/(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)/i.test(str)) {
    return str;
  }
  const tmeMatch = str.match(/(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/(?:s\/)?([a-zA-Z0-9_+]+)/i);
  if (tmeMatch && tmeMatch[1]) {
    const slug = tmeMatch[1];
    if (!slug.startsWith('+') && slug.toLowerCase() !== 'c' && slug.toLowerCase() !== 'joinchat') {
      return `@${slug}`;
    }
  }
  return str;
}

class TelegramEntityResolver {
  constructor(configStore) {
    this.configStore = configStore;
    this.dialogEntities = new Map();
    this.lastDialogsList = [];
  }

  clearCache() {
    this.dialogEntities.clear();
    this.lastDialogsList = [];
  }

  rememberEntity(dialogId, entity, forcedType = null) {
    if (!entity) return;
    const rawEntityId = entity.id !== undefined ? String(entity.id) : String(dialogId || '');
    const className = entity.className || '';
    const isChannel =
      forcedType === 'channel' ||
      className === 'Channel' ||
      Boolean(entity.broadcast) ||
      Boolean(entity.megagroup);
    const isChat = forcedType === 'chat' || className === 'Chat';
    const isUser = forcedType === 'user' || className === 'User';

    let canonicalDialogId = String(dialogId || rawEntityId);
    if (isChannel && !canonicalDialogId.startsWith('-100') && /^\d+$/.test(rawEntityId)) {
      canonicalDialogId = `-100${rawEntityId}`;
    } else if (isChat && !canonicalDialogId.startsWith('-') && /^\d+$/.test(rawEntityId)) {
      canonicalDialogId = `-${rawEntityId}`;
    }

    this.dialogEntities.set(canonicalDialogId, entity);
    this.dialogEntities.set(rawEntityId, entity);
    this.dialogEntities.set(canonicalDialogId.replace(/^-100/, '').replace(/^-/, ''), entity);

    const username = entity.username ? String(entity.username).replace(/^@/, '') : '';
    if (username) {
      this.dialogEntities.set(`@${username.toLowerCase()}`, entity);
      this.dialogEntities.set(username.toLowerCase(), entity);
    }

    const accessHash =
      entity.accessHash !== undefined && entity.accessHash !== null
        ? String(entity.accessHash)
        : null;

    const record = {
      id: canonicalDialogId,
      rawId: rawEntityId,
      accessHash,
      type: isChannel ? 'channel' : isChat ? 'chat' : isUser ? 'user' : 'channel',
      title:
        entity.title ||
        [entity.firstName, entity.lastName].filter(Boolean).join(' ') ||
        username ||
        canonicalDialogId,
      username,
      isForum: Boolean(entity.forum)
    };

    this.configStore.cachePeerRecord(canonicalDialogId, record);
    if (username) {
      this.configStore.cachePeerRecord(`@${username.toLowerCase()}`, record);
    }
  }

  buildInputPeerFromRecord(record) {
    if (!record || !record.id) return null;
    const idStr = String(record.id).trim();

    if (record.type === 'channel' || idStr.startsWith('-100')) {
      const cleanChannelId = idStr.replace(/^-100/, '').replace(/^-/, '');
      if (!/^\d+$/.test(cleanChannelId) || !record.accessHash) return null;
      return new Api.InputPeerChannel({
        channelId: toBigInt(cleanChannelId),
        accessHash: toBigInt(record.accessHash)
      });
    }

    if (record.type === 'chat' || (idStr.startsWith('-') && !idStr.startsWith('-100'))) {
      const cleanChatId = idStr.replace(/^-/, '');
      if (!/^\d+$/.test(cleanChatId)) return null;
      return new Api.InputPeerChat({
        chatId: toBigInt(cleanChatId)
      });
    }

    if (record.type === 'user' && record.accessHash) {
      const cleanUserId = idStr.replace(/^-/, '');
      if (!/^\d+$/.test(cleanUserId)) return null;
      return new Api.InputPeerUser({
        userId: toBigInt(cleanUserId),
        accessHash: toBigInt(record.accessHash)
      });
    }

    return null;
  }

  _lookupEntityInMemory(peerStr) {
    const lower = peerStr.toLowerCase();
    const strippedAt = lower.replace(/^@/, '');
    const strippedPrefix = peerStr.replace(/^-100/, '').replace(/^-/, '');
    const prefixedChannel = /^\d+$/.test(strippedPrefix) ? `-100${strippedPrefix}` : '';

    return (
      this.dialogEntities.get(peerStr) ||
      this.dialogEntities.get(lower) ||
      this.dialogEntities.get(strippedAt) ||
      this.dialogEntities.get(strippedPrefix) ||
      (prefixedChannel ? this.dialogEntities.get(prefixedChannel) : null) ||
      null
    );
  }

  async resolvePeer(client, rawPeer) {
    if (!client) {
      throw new Error('Telegram клиент не инициализирован');
    }

    const peerStr = normalizePeerInput(rawPeer);
    if (!peerStr) {
      throw new Error('Не указан идентификатор чата или канала');
    }

    if (peerStr === 'me' || peerStr === 'self') {
      return new Api.InputPeerSelf();
    }

    // 1. Check in-memory entity cache
    const directEntity = this._lookupEntityInMemory(peerStr);
    if (directEntity) {
      try {
        return await client.getInputEntity(directEntity);
      } catch {}
    }

    // 2. Check persistent peerCache
    const cachedRecord = this.configStore.getCachedPeerRecord(peerStr);
    if (cachedRecord) {
      const built = this.buildInputPeerFromRecord(cachedRecord);
      if (built) {
        return built;
      }
    }

    // 3. If @username, resolve via contacts.ResolveUsername
    if (peerStr.startsWith('@') || /^[a-zA-Z][a-zA-Z0-9_]{3,}$/.test(peerStr)) {
      const cleanUsername = peerStr.replace(/^@/, '');
      try {
        const resolved = await client.invoke(
          new Api.contacts.ResolveUsername({ username: cleanUsername })
        );
        const entity =
          (resolved.chats && resolved.chats[0]) || (resolved.users && resolved.users[0]);
        if (entity) {
          this.rememberEntity(null, entity);
          await this.configStore.save();
          return await client.getInputEntity(entity);
        }
      } catch (err) {
        if (isSessionRevokedError(err)) {
          throw createTranslatedError(err, {
            usingProxy: Boolean(this.configStore.settings.proxy?.enabled)
          });
        }
        const code = extractTelegramErrorCode(err);
        this.configStore.addLog(
          'warn',
          'Resolver',
          `Не удалось разрешить @${cleanUsername} через ResolveUsername (${code})`
        );
      }
    }

    // 4. Try GramJS getInputEntity directly
    try {
      if (/^-?\d+$/.test(peerStr)) {
        return await client.getInputEntity(toBigInt(peerStr));
      }
      return await client.getInputEntity(peerStr);
    } catch (err) {
      if (isSessionRevokedError(err)) {
        throw createTranslatedError(err, {
          usingProxy: Boolean(this.configStore.settings.proxy?.enabled)
        });
      }
      // 5. Warm up dialogs cache and retry
      this.configStore.addLog(
        'info',
        'Resolver',
        `Кэш для ${peerStr} пуст, подгружаем список диалогов...`
      );
      await this.getDialogs(client, 120);

      const warmedEntity = this._lookupEntityInMemory(peerStr);
      if (warmedEntity) {
        return await client.getInputEntity(warmedEntity);
      }

      const warmedRecord = this.configStore.getCachedPeerRecord(peerStr);
      if (warmedRecord) {
        const built = this.buildInputPeerFromRecord(warmedRecord);
        if (built) return built;
      }
    }

    throw new Error(
      `Не удалось найти чат или канал «${peerStr}». Убедитесь, что аккаунт состоит в этом чате или укажите публичный @username.`
    );
  }

  async getDialogs(client, limit = 100) {
    if (!client) {
      throw new Error('Telegram MTProto не подключен');
    }

    let dialogs;
    try {
      dialogs = await client.getDialogs({
        limit: Math.min(200, Math.max(20, Number(limit) || 100))
      });
    } catch (err) {
      throw createTranslatedError(err, {
        usingProxy: Boolean(this.configStore.settings.proxy?.enabled)
      });
    }

    const result = [];
    for (const d of dialogs || []) {
      try {
        if (!d) continue;
        const entity = d.entity;
        const dialogId = String(d.id ?? (entity && entity.id) ?? '').trim();
        if (!dialogId) continue;

        if (entity) {
          this.rememberEntity(dialogId, entity);
        }

        const isChannel = Boolean(d.isChannel && (!entity || !entity.megagroup));
        const isGroup = Boolean(d.isGroup || (entity && entity.megagroup));
        const isUser = Boolean(d.isUser);
        const isForum = Boolean(entity && entity.forum);

        let dateStr = '';
        const unixDate = Number(d.message?.date || d.date || 0);
        if (unixDate > 0) {
          const msgDate = new Date(unixDate * 1000);
          const now = new Date();
          if (msgDate.toDateString() === now.toDateString()) {
            dateStr = msgDate.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
          } else {
            dateStr = msgDate.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
          }
        }

        result.push({
          id: dialogId,
          title: d.title || d.name || entity?.title || entity?.username || 'Без названия',
          username: entity && entity.username ? String(entity.username) : '',
          isChannel,
          isGroup,
          isUser,
          isForum,
          unreadCount: Number(d.unreadCount || 0),
          type: isChannel ? 'channel' : isGroup ? 'group' : isUser ? 'user' : 'chat',
          lastMessage: d.message && d.message.message ? String(d.message.message).slice(0, 140) : '',
          date: dateStr
        });
      } catch (itemErr) {
        this.configStore.addLog('warn', 'Dialogs', `Пропущен некорректный диалог: ${itemErr.message}`);
      }
    }

    this.lastDialogsList = result;
    await this.configStore.save();
    this.configStore.addLog('info', 'Dialogs', `Загружено диалогов: ${result.length}`);
    return result;
  }

  async getForumTopics(client, chatPeer, limit = 100) {
    if (!client) {
      throw new Error('Telegram MTProto не подключен');
    }

    const inputPeer = await this.resolvePeer(client, chatPeer);
    try {
      const res = await client.invoke(
        new Api.channels.GetForumTopics({
          channel: inputPeer,
          offsetDate: 0,
          offsetId: 0,
          offsetTopic: 0,
          limit: Math.min(100, Number(limit) || 100)
        })
      );

      const topics = Array.isArray(res?.topics) ? res.topics : [];
      const mapped = topics
        .filter((t) => t && t.id !== undefined && t.title)
        .map((t) => ({
          id: Number(t.id),
          title: String(t.title || `Тема #${t.id}`),
          iconColor: t.iconColor || 0,
          iconEmojiId: t.iconEmojiId ? String(t.iconEmojiId) : undefined,
          unreadCount: Number(t.unreadCount || 0),
          isClosed: Boolean(t.closed),
          isPinned: Boolean(t.pinned)
        }));

      this.configStore.addLog(
        'info',
        'Topics',
        `Загружено тем форума для ${chatPeer}: ${mapped.length}`
      );
      return {
        success: true,
        isForum: mapped.length > 0,
        topics: mapped
      };
    } catch (err) {
      const code = extractTelegramErrorCode(err);
      if (
        code === 'CHANNEL_FORUM_MISSING' ||
        code === 'CHAT_INVALID' ||
        code === 'CHANNEL_INVALID' ||
        code === 'PEER_ID_INVALID'
      ) {
        return { success: true, isForum: false, topics: [] };
      }
      const translated = createTranslatedError(err, {
        usingProxy: Boolean(this.configStore.settings.proxy?.enabled)
      });
      this.configStore.addLog('warn', 'Topics', `Ошибка тем для ${chatPeer}: ${translated.message}`);
      throw translated;
    }
  }
}

module.exports = {
  TelegramEntityResolver,
  toBigInt,
  normalizePeerInput
};
