function extractTelegramErrorCode(err) {
  if (!err) return 'UNKNOWN';
  const rawCode = err.errorMessage || err.code || '';
  if (typeof rawCode === 'string' && rawCode.trim()) {
    const trimmed = rawCode.trim().toUpperCase();
    if (/^[A-Z0-9_]+$/.test(trimmed)) return trimmed;
  }
  const msg = String(err.message || err || '');
  const rpcMatch = msg.match(/\b(FLOOD_WAIT_\d+|FLOOD_PREMIUM_WAIT_\d+|API_ID_PUBLISHED_FLOOD|API_ID_INVALID|API_ID_HASH_INVALID|PHONE_NUMBER_INVALID|PHONE_NUMBER_BANNED|PHONE_NUMBER_FLOOD|PHONE_NUMBER_UNOCCUPIED|PHONE_CODE_INVALID|PHONE_CODE_EXPIRED|PHONE_CODE_EMPTY|PHONE_CODE_HASH_EMPTY|SESSION_PASSWORD_NEEDED|PASSWORD_HASH_INVALID|PASSWORD_TOO_FRESH_\d+|AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|AUTH_TOKEN_EXPIRED|AUTH_TOKEN_INVALID|AUTH_TOKEN_ALREADY_ACCEPTED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED_BAN|USER_DEACTIVATED|CHANNEL_PRIVATE|CHANNEL_INVALID|CHANNEL_FORUM_MISSING|CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|CHAT_INVALID|USERNAME_NOT_OCCUPIED|USERNAME_INVALID|PEER_ID_INVALID|USER_NOT_MUTUAL_CONTACT|MSG_ID_INVALID|MESSAGE_TOO_LONG|TOPIC_CLOSED|ENETUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|EPIPE)\b/i);
  if (rpcMatch) return rpcMatch[1].toUpperCase();
  if (/timeout/i.test(msg)) return 'TIMEOUT';
  if (/can't parse entities/i.test(msg)) return 'ENTITY_PARSE_ERROR';
  if (/chat not found/i.test(msg)) return 'CHAT_NOT_FOUND';
  if (/bot was kicked|forbidden: bot/i.test(msg)) return 'BOT_FORBIDDEN';
  if (/socks|proxy|connect .* failed|502|407/i.test(msg)) return 'PROXY_ERROR';
  if (/401|unauthorized/i.test(msg)) return 'UNAUTHORIZED';
  return 'UNKNOWN';
}

function isSessionRevokedError(err) {
  const code = extractTelegramErrorCode(err);
  return [
    'AUTH_KEY_UNREGISTERED',
    'AUTH_KEY_INVALID',
    'AUTH_KEY_DUPLICATED',
    'SESSION_REVOKED',
    'SESSION_EXPIRED',
    'USER_DEACTIVATED',
    'USER_DEACTIVATED_BAN'
  ].includes(code);
}

function isTransientNetworkError(err) {
  const code = extractTelegramErrorCode(err);
  return [
    'ENETUNREACH',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'TIMEOUT',
    'EAI_AGAIN',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'EPIPE',
    'PROXY_ERROR'
  ].includes(code);
}

function isDefaultApiBlockedError(err) {
  const code = extractTelegramErrorCode(err);
  return code === 'API_ID_PUBLISHED_FLOOD' || code === 'API_ID_INVALID' || code === 'API_ID_HASH_INVALID';
}

function formatWaitDuration(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  if (s < 60) return `${s} сек.`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  if (mins < 60) return rem > 0 ? `${mins} мин. ${rem} сек.` : `${mins} мин.`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs} ч. ${remMins} мин.` : `${hrs} ч.`;
}

function translateTelegramError(err, context = {}) {
  const rawMessage = String(err?.errorMessage || err?.message || err || 'Неизвестная ошибка');
  const code = extractTelegramErrorCode(err);
  const floodMatch = code.match(/^FLOOD_(?:PREMIUM_)?WAIT_(\d+)$/);
  const waitSeconds = floodMatch ? Number(floodMatch[1]) : Number(err?.seconds || 0) || 0;

  if (floodMatch || waitSeconds > 0) {
    return {
      code,
      waitSeconds,
      category: 'rate_limit',
      userMessage: `Telegram временно ограничил запросы. Повторите попытку через ${formatWaitDuration(waitSeconds)}.`,
      actionHint: 'wait',
      rawMessage
    };
  }

  switch (code) {
    case 'API_ID_PUBLISHED_FLOOD':
      return {
        code,
        waitSeconds: 0,
        category: 'credentials',
        userMessage:
          'Встроенный публичный ключ API (2040) временно заблокирован Telegram для новых входов. Укажите собственные API ID и API Hash с сайта my.telegram.org.',
        actionHint: 'api_keys',
        rawMessage
      };
    case 'API_ID_INVALID':
    case 'API_ID_HASH_INVALID':
      return {
        code,
        waitSeconds: 0,
        category: 'credentials',
        userMessage:
          'Неверная пара API ID / API Hash. Проверьте значения в разделе API development tools на my.telegram.org.',
        actionHint: 'api_keys',
        rawMessage
      };
    case 'PHONE_NUMBER_INVALID':
      return {
        code,
        waitSeconds: 0,
        category: 'auth',
        userMessage: 'Некорректный номер телефона. Введите его в международном формате, например +79991234567.',
        actionHint: 'retry',
        rawMessage
      };
    case 'PHONE_NUMBER_BANNED':
      return {
        code,
        waitSeconds: 0,
        category: 'auth',
        userMessage: 'Этот номер телефона заблокирован в Telegram.',
        actionHint: 'support',
        rawMessage
      };
    case 'PHONE_NUMBER_FLOOD':
      return {
        code,
        waitSeconds: 0,
        category: 'rate_limit',
        userMessage: 'Слишком много попыток запроса кода для этого номера. Подождите несколько часов или войдите по QR-коду.',
        actionHint: 'qr',
        rawMessage
      };
    case 'PHONE_CODE_INVALID':
      return {
        code,
        waitSeconds: 0,
        category: 'auth',
        userMessage: 'Неверный код подтверждения. Проверьте цифры и попробуйте снова.',
        actionHint: 'retry',
        rawMessage
      };
    case 'PHONE_CODE_EXPIRED':
      return {
        code,
        waitSeconds: 0,
        category: 'auth',
        userMessage: 'Срок действия кода истёк. Запросите новый код подтверждения.',
        actionHint: 'resend',
        rawMessage
      };
    case 'SESSION_PASSWORD_NEEDED':
      return {
        code,
        waitSeconds: 0,
        category: '2fa',
        userMessage: 'На аккаунте включён облачный пароль (2FA). Введите его для завершения входа.',
        actionHint: 'password',
        rawMessage
      };
    case 'PASSWORD_HASH_INVALID':
      return {
        code,
        waitSeconds: 0,
        category: '2fa',
        userMessage: 'Неверный облачный пароль двухфакторной аутентификации (2FA).',
        actionHint: 'retry',
        rawMessage
      };
    case 'AUTH_TOKEN_EXPIRED':
    case 'AUTH_TOKEN_INVALID':
      return {
        code,
        waitSeconds: 0,
        category: 'qr',
        userMessage: 'QR-код истёк или стал недействителен. Сгенерируйте новый код.',
        actionHint: 'refresh_qr',
        rawMessage
      };
    case 'AUTH_KEY_UNREGISTERED':
    case 'AUTH_KEY_INVALID':
    case 'AUTH_KEY_DUPLICATED':
    case 'SESSION_REVOKED':
    case 'SESSION_EXPIRED':
      return {
        code,
        waitSeconds: 0,
        category: 'session',
        userMessage: 'Сессия Telegram устарела или была завершена на другом устройстве. Выполните повторный вход.',
        actionHint: 'reauth',
        rawMessage
      };
    case 'USER_DEACTIVATED':
    case 'USER_DEACTIVATED_BAN':
      return {
        code,
        waitSeconds: 0,
        category: 'session',
        userMessage: 'Аккаунт Telegram деактивирован или заблокирован.',
        actionHint: 'reauth',
        rawMessage
      };
    case 'CHANNEL_PRIVATE':
      return {
        code,
        waitSeconds: 0,
        category: 'access',
        userMessage: 'Нет доступа к этому каналу или группе (чат закрыт или аккаунт не состоит в нём).',
        actionHint: 'access',
        rawMessage
      };
    case 'CHAT_ADMIN_REQUIRED':
    case 'CHAT_WRITE_FORBIDDEN':
      return {
        code,
        waitSeconds: 0,
        category: 'access',
        userMessage: 'Недостаточно прав для отправки или закрепления сообщений в этом чате/канале.',
        actionHint: 'access',
        rawMessage
      };
    case 'USERNAME_NOT_OCCUPIED':
    case 'USERNAME_INVALID':
    case 'CHAT_NOT_FOUND':
      return {
        code,
        waitSeconds: 0,
        category: 'peer',
        userMessage: 'Чат или канал с таким @username или ID не найден. Проверьте адрес.',
        actionHint: 'retry',
        rawMessage
      };
    case 'TOPIC_CLOSED':
      return {
        code,
        waitSeconds: 0,
        category: 'access',
        userMessage: 'Выбранная тема форума закрыта для новых сообщений.',
        actionHint: 'retry',
        rawMessage
      };
    case 'ENTITY_PARSE_ERROR':
      return {
        code,
        waitSeconds: 0,
        category: 'format',
        userMessage: 'Ошибка HTML/Markdown разметки в тексте сообщения.',
        actionHint: 'retry',
        rawMessage
      };
    case 'BOT_FORBIDDEN':
      return {
        code,
        waitSeconds: 0,
        category: 'access',
        userMessage: 'Бот не добавлен в чат/канал или был удалён из него.',
        actionHint: 'access',
        rawMessage
      };
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
    case 'ECONNREFUSED':
    case 'ECONNRESET':
    case 'ETIMEDOUT':
    case 'TIMEOUT':
    case 'EAI_AGAIN':
    case 'ENOTFOUND':
    case 'EPIPE':
      return {
        code,
        waitSeconds: 0,
        category: 'network',
        userMessage: context.usingProxy
          ? `Нет соединения с Telegram через прокси (${code}). Проверьте адрес, порт и логин/пароль прокси или переключите транспорт.`
          : `Не удалось подключиться к серверам Telegram (${code}). Попробуйте включить режим WSS или настроить SOCKS5/HTTP прокси.`,
        actionHint: 'network',
        rawMessage
      };
    case 'PROXY_ERROR':
      return {
        code,
        waitSeconds: 0,
        category: 'network',
        userMessage: 'Ошибка подключения через прокси. Проверьте тип прокси (SOCKS5 / HTTP / MTProxy), хост, порт и данные авторизации.',
        actionHint: 'network',
        rawMessage
      };
    case 'UNAUTHORIZED':
      return {
        code,
        waitSeconds: 0,
        category: 'credentials',
        userMessage: 'Неверный токен Telegram-бота. Проверьте токен от @BotFather.',
        actionHint: 'bot_token',
        rawMessage
      };
    default:
      return {
        code,
        waitSeconds: 0,
        category: 'general',
        userMessage: rawMessage,
        actionHint: 'retry',
        rawMessage
      };
  }
}

function createTranslatedError(err, context = {}) {
  const info = translateTelegramError(err, context);
  const out = new Error(info.userMessage);
  out.code = info.code;
  out.errorMessage = err?.errorMessage || info.code;
  out.waitSeconds = info.waitSeconds;
  out.category = info.category;
  out.actionHint = info.actionHint;
  out.rawMessage = info.rawMessage;
  return out;
}

module.exports = {
  extractTelegramErrorCode,
  isSessionRevokedError,
  isTransientNetworkError,
  isDefaultApiBlockedError,
  translateTelegramError,
  createTranslatedError,
  formatWaitDuration
};
