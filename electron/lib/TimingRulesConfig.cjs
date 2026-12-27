/**
 * Единый конфигурационный модуль стандартов и правил автотайминга Anime Dub Manager (ADM).
 * Импортируется напрямую и в главный процесс Electron (CommonJS), и в рендерер React/Vite (через Vite CJS-interop / shared facade).
 * Запрещено дублировать эти пороги в компонентах или сервисах.
 */

const TIMING_RULES = Object.freeze({
  /** Целевая точность попадания реальной атаки голоса в оригинал (±120 мс) */
  TARGET_ATTACK_ACCURACY_SEC: 0.12,

  /** Максимально допустимое опережение эталона атакой голоса (50 мс): фраза не должна идти впереди японской речи */
  MAX_EARLY_ATTACK_TOLERANCE_SEC: 0.05,

  /** Допуск естественного старта речи после начала .ass субтитра (300 мс) при отсутствии original_vocals.wav (учёт визуального lead-in Aegisub 100–250 мс) */
  ASS_LEAD_IN_GRACE_SEC: 0.30,

  /** Естественная задержка голоса сейю относительно старта .ass субтитра (100 мс) при подтяжке опоздавших фраз без original_vocals.wav */
  ASS_NATURAL_VOICE_LAG_SEC: 0.10,

  /** Максимальная величина pre-roll (speechOnsetOffsetSec), вычитаемая из точки якоря (180 мс), чтобы тихие начальные согласные не утягивали фразу влево */
  MAX_ONSET_PREROLL_SEC: 0.18,

  /** Максимальное окно сканирования original_vocals.wav ДО старта субтитра (60 мс — защита от захвата хвостов предыдущих реплик и вдохов) */
  VOCALS_ANCHOR_PRE_SUB_MAX_SEC: 0.06,

  /** Максимальное окно сканирования original_vocals.wav ПОСЛЕ конца субтитра (350 мс) */
  VOCALS_ANCHOR_POST_SUB_MAX_SEC: 0.35,

  /** Максимальный безопасный сдвиг от исходной записи при подтверждении по original_vocals.wav или Whisper (±1.25 с) */
  MAX_SAFE_SHIFT_WITH_VOCALS_SEC: 1.25,

  /** Максимальный безопасный сдвиг от исходной записи БЕЗ подтверждения вокала оригинала (±0.45 с) */
  MAX_SAFE_SHIFT_WITHOUT_VOCALS_SEC: 0.45,

  /** Порог крупного сдвига от исходника (> 0.50 с), требующего быстрой визуальной перепроверки */
  QUESTIONABLE_SHIFT_THRESHOLD_SEC: 0.50,

  /** Минимальный зазор между разными репликами на ОДНОЙ дорожке (60 мс) */
  MIN_SAME_TRACK_GAP_SEC: 0.06,

  /** Минимальный зазор при разведении случайных коллизий между РАЗНЫМИ дорожками (80 мс) */
  MIN_INTER_TRACK_GAP_SEC: 0.08,

  /** Порог абсолютного перекрытия (с), при котором наложение считается намеренным диалогом внахлёст (> 0.35 с) */
  INTENTIONAL_OVERLAP_MIN_SEC: 0.35,

  /** Порог относительного перекрытия (> 35% от длительности более короткой фразы) для признания наложения намеренным */
  INTENTIONAL_OVERLAP_SHORTER_RATIO: 0.35,

  /** Допуск при проверке одновременных/смежных реплик в .ass субтитрах */
  INTENTIONAL_OVERLAP_ASS_TOLERANCE_SEC: 0.02,

  /** Порог вылета хвоста речи сверх опоры (> 25%), при котором в сочетании с наездом включается Soft Time-Fit */
  SOFT_TIME_FIT_OVERHANG_RATIO: 0.25,

  /** Безопасный диапазон pitch-preserving ускорения (FFmpeg atempo / WebAudio playbackRate): 1.0x – 1.18x */
  SOFT_TIME_FIT_MIN_RATE: 1.0,
  SOFT_TIME_FIT_APPLY_FLOOR_RATE: 1.015,
  SOFT_TIME_FIT_MAX_RATE: 1.18,

  /** Максимально допустимый вылет хвоста для освобождения фразы от сдвига (min(25% длительности речи, 0.35 с)) */
  EXEMPT_TAIL_OVERHANG_RATIO: 0.25,
  EXEMPT_TAIL_MAX_SEC: 0.35,

  /** Порог значимого сдвига (40 мс), ниже которого микро-дрожание не применяется */
  MIN_EFFECTIVE_SHIFT_SEC: 0.04,

  /** Параметры умной синхронизации «Физики» (охи/вздохи) по ±1.0 с окну original_vocals.wav */
  PHYSICS_SEARCH_WINDOW_SEC: 1.0,
  PHYSICS_MIN_BURST_SEC: 0.12,
  PHYSICS_MAX_BURST_SEC: 2.50,

  /** Параметры адаптивной разрезки/сжатия внутренних пауз (Rule 2B — запрет разрыва фразы внутри саба при паузе <= 2.0 с) */
  MIN_INTRA_SUB_SPLIT_PAUSE_SEC: 2.0,
  INTERNAL_PAUSE_MIN_SEC: 2.0,
  INTERNAL_PAUSE_MAX_SEC: 8.0,
  INTERNAL_PAUSE_COMPRESS_TRIGGER_SEC: 2.0,
  INTERNAL_PAUSE_TARGET_SEC: 0.35,
  ORIG_VOCAL_PAUSE_MIN_SEC: 2.0,

  /** Параметры глобального детектора сдвига дорожки даббера (запись по другому ролику) */
  GLOBAL_OFFSET_MAX_SEARCH_SEC: 60.0,
  GLOBAL_OFFSET_MIN_APPLY_SEC: 0.65,
  GLOBAL_OFFSET_MIN_MATCHED_PHRASES: 3,
  GLOBAL_OFFSET_MIN_CONFIDENCE: 0.55,
  GLOBAL_OFFSET_BIN_SEC: 0.25,

  /** Параметры гейта целостности при вшитии фиксов */
  STITCH_MAX_ALLOWED_PHRASE_LOSS_RATIO: 0.30,

  /** Параметры детектора и автодотяжки резких обрывов громкости на краях клипов */
  EDGE_CUTOFF_WINDOW_SEC: 0.02,
  EDGE_CUTOFF_MAX_EXTEND_SEC: 0.35,
  EDGE_CUTOFF_NOISE_MARGIN_DB: 14,
  EDGE_CUTOFF_PEAK_DIFF_DB: 24,
  EDGE_CUTOFF_SAFE_TAIL_MARGIN_DB: 8,
  EDGE_CUTOFF_FADE_MS: 12,

  /** Параметры кросс-ролевого спасения пропущенных фраз (Rule 4) */
  CROSS_ROLE_SEARCH_WINDOW_SEC: 2.0,
  CROSS_ROLE_MAX_DUR_DIFF_RATIO: 0.40,
});

/**
 * Возвращает максимальный безопасный сдвиг (±1.25 с при подтверждении вокала / Whisper, ±0.45 с без него).
 * @param {boolean} hasVocalOrWhisperConfirmation
 * @returns {number}
 */
function getMaxSafeShiftSec(hasVocalOrWhisperConfirmation) {
  return hasVocalOrWhisperConfirmation
    ? TIMING_RULES.MAX_SAFE_SHIFT_WITH_VOCALS_SEC
    : TIMING_RULES.MAX_SAFE_SHIFT_WITHOUT_VOCALS_SEC;
}

/**
 * Вычисляет безопасную целевую точку старта клипа (targetClipStartSec) с защитой от опережения японской речи (Anti-Rush):
 * 1) Ограничивает вычитаемый pre-roll (speechOnsetOffsetSec) пределом MAX_ONSET_PREROLL_SEC (0.18 с),
 *    чтобы тихие начальные согласные/слоги русского языка не вычитались как тишина и не утягивали фразу влево.
 * 2) При отсутствии выделенного вокала оригинала (hasRefVocal === false, опора только на .ass субтитр)
 *    учитывает стандартный визуальный lead-in сабов Aegisub (ASS_NATURAL_VOICE_LAG_SEC = 100 мс),
 *    чтобы подтягиваемая фраза не вставала раньше японского сейю.
 */
function computeTargetClipStartSec(params) {
  const {
    anchorStartSec = 0,
    anchorEndSec,
    speechOnsetOffsetSec,
    onsetOffsetSec,
    hasRefVocal = true,
    currentStartSec,
  } = params || {};

  const rawPreRoll =
    typeof speechOnsetOffsetSec === 'number'
      ? speechOnsetOffsetSec
      : typeof onsetOffsetSec === 'number'
      ? onsetOffsetSec
      : 0;

  const effectivePreRollSec = Math.min(
    TIMING_RULES.MAX_ONSET_PREROLL_SEC,
    Math.max(0, rawPreRoll)
  );

  let targetVocalAttackSec = Math.max(0, anchorStartSec);
  if (!hasRefVocal) {
    if (typeof currentStartSec === 'number' && Number.isFinite(currentStartSec)) {
      const currentVocalAttackSec = currentStartSec + effectivePreRollSec;
      const diffFromSubStart = currentVocalAttackSec - anchorStartSec;
      if (diffFromSubStart >= -0.03 && diffFromSubStart <= TIMING_RULES.ASS_LEAD_IN_GRACE_SEC) {
        return Number(Math.max(0, currentStartSec).toFixed(3));
      }
    }
    const subDur = typeof anchorEndSec === 'number' && anchorEndSec > anchorStartSec
      ? anchorEndSec - anchorStartSec
      : 1.0;
    const assLeadInSec = subDur >= 0.55
      ? Math.min(TIMING_RULES.ASS_NATURAL_VOICE_LAG_SEC, subDur * 0.20)
      : 0.03;
    targetVocalAttackSec = anchorStartSec + assLeadInSec;
  }

  return Number(Math.max(0, targetVocalAttackSec - effectivePreRollSec).toFixed(3));
}

/**
 * Строгая асимметричная проверка, синхронна ли уже фраза с эталоном (с защитой от спешки впереди оригинала):
 * освобождается ТОЛЬКО если:
 *   a) Фраза НЕ спешит относительно эталона более чем на 50 мс (40 мс без вокала оригинала),
 *   b) Атака речи не опаздывает более чем на 120 мс по вокалу оригинала (или 300 мс по .ass сабу с учётом визуального lead-in), И
 *   c) Конец речи вылезает за anchorEndSec не более min(25% длительности речи, 0.35 с).
 */
function isPhraseTimingNotRequired(
  clipStartSec,
  clipDurationSec,
  anchorStartSec,
  anchorEndSec,
  speechOnsetOffsetSec = 0,
  speechOffsetSec,
  hasRefVocal = true
) {
  const effectivePreRollSec = Math.min(
    TIMING_RULES.MAX_ONSET_PREROLL_SEC,
    Math.max(0, speechOnsetOffsetSec || 0)
  );
  const actualSpeechStartSec = clipStartSec + effectivePreRollSec;
  const signedOnsetDiffSec = actualSpeechStartSec - anchorStartSec;
  const onsetDiffSec = Math.abs(signedOnsetDiffSec);

  const effectiveSpeechEndOffset =
    typeof speechOffsetSec === 'number' && speechOffsetSec > 0
      ? Math.min(clipDurationSec, speechOffsetSec)
      : clipDurationSec;
  const actualSpeechEndSec = clipStartSec + effectiveSpeechEndOffset;
  const phraseSpeechDurSec = Math.max(0.15, effectiveSpeechEndOffset - effectivePreRollSec);
  const maxAllowedTailExcess = Math.min(
    phraseSpeechDurSec * TIMING_RULES.EXEMPT_TAIL_OVERHANG_RATIO,
    TIMING_RULES.EXEMPT_TAIL_MAX_SEC
  );
  const tailExcessSec = actualSpeechEndSec - anchorEndSec;

  const maxEarlyToleranceSec = hasRefVocal === false
    ? 0.04
    : TIMING_RULES.MAX_EARLY_ATTACK_TOLERANCE_SEC;
  const maxLateToleranceSec = hasRefVocal === false
    ? TIMING_RULES.ASS_LEAD_IN_GRACE_SEC
    : TIMING_RULES.TARGET_ATTACK_ACCURACY_SEC;

  if (
    signedOnsetDiffSec >= -maxEarlyToleranceSec &&
    signedOnsetDiffSec <= maxLateToleranceSec &&
    tailExcessSec <= maxAllowedTailExcess
  ) {
    return {
      notRequired: true,
      onsetDiffSec,
      signedOnsetDiffSec,
      tailExcessSec,
      reason: `Атака голоса синхронна (${signedOnsetDiffSec >= 0 ? '+' : ''}${Math.round(signedOnsetDiffSec * 1000)} мс) и хвост в допуске — сдвиг не требуется`,
    };
  }

  return {
    notRequired: false,
    onsetDiffSec,
    signedOnsetDiffSec,
    tailExcessSec,
  };
}

const ASS_INTENTIONAL_OVERLAP_MIN_SEC = 0.05;

const SIGN_STYLE_OR_NAME_TOKENS = [
  'надпись', 'надписи', 'sign', 'signs', 'text', 'текст',
  'caption', 'captions', 'title', 'titles', 'info', 'logo',
  'credit', 'credits', 'typeset', 'тайпсет', 'оформление',
];

/**
 * Определяет, является ли строка .ass диалоговой репликой, а не экранной надписью / тайпсетом.
 */
function isDialogueSubtitleLine(sub) {
  if (!sub || typeof sub !== 'object') return false;
  const text = String(sub.text || '').trim();
  if (!text) return false;
  const name = String(sub.name || '').trim().toLowerCase();
  const style = String(sub.style || '').trim().toLowerCase();

  for (const kw of SIGN_STYLE_OR_NAME_TOKENS) {
    if ((name && (name === kw || name.includes(kw))) || (style && (style === kw || style.includes(kw)))) {
      return false;
    }
  }

  if (!name && /\\(?:pos|move)\s*\(/i.test(text)) {
    return false;
  }

  return true;
}

/**
 * Проверяет, пересекаются ли два набора .ass субтитров во времени (>= 50 мс) или ссылаются на одну и ту же реплику.
 * Последовательные стык-в-стык строки Aegisub (subOverlap === 0.00 с) пересечением НЕ считаются.
 */
function doSubtitleSpansOverlapInAss(subsA, subsB, minOverlapSec = ASS_INTENTIONAL_OVERLAP_MIN_SEC) {
  if (!Array.isArray(subsA) || !Array.isArray(subsB) || subsA.length === 0 || subsB.length === 0) {
    return false;
  }
  for (const sa of subsA) {
    if (!sa || typeof sa.startSec !== 'number' || typeof sa.endSec !== 'number') continue;
    for (const sb of subsB) {
      if (!sb || typeof sb.startSec !== 'number' || typeof sb.endSec !== 'number') continue;
      if (sa.id !== undefined && sb.id !== undefined && String(sa.id) === String(sb.id)) {
        return true;
      }
      const subOverlap = Math.min(sa.endSec, sb.endSec) - Math.max(sa.startSec, sb.startSec);
      if (subOverlap >= minOverlapSec - 1e-6) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Единое правило распознавания намеренного наложения (диалог внахлёст / фоновая реплика в .ass, не раздвигать):
 *   1) Если известны .ass субтитры для ОБЕИХ фраз (`sub1`/`subs1` и `sub2`/`subs2`) — .ass является строгим источником истины:
 *      - общий sub.id или перекрытие в .ass >= 0.05 с -> намеренное наложение (`true`, НЕ раздвигать);
 *      - последовательные непересекающиеся строки в .ass (даже при стыке ровно 0.00 с) -> случайный наезд (`false`, РАЗДВИГАТЬ даже при большом перекрытии!).
 *   2) Если хотя бы одна фраза не привязана к .ass — фоллбэк на диалоговый `hasGlobalAssOverlap` или эвристику (> 0.35 с / > 35%).
 */
function isIntentionalOverlapDecision(params) {
  const {
    overlapSec = 0,
    earlyDurSec = 0,
    lateDurSec = 0,
    sub1 = null,
    sub2 = null,
    subs1 = null,
    subs2 = null,
    hasGlobalAssOverlap = false,
  } = params || {};

  const spans1 = Array.isArray(subs1) && subs1.length > 0 ? subs1 : (sub1 ? [sub1] : []);
  const spans2 = Array.isArray(subs2) && subs2.length > 0 ? subs2 : (sub2 ? [sub2] : []);

  if (spans1.length > 0 && spans2.length > 0) {
    return doSubtitleSpansOverlapInAss(spans1, spans2);
  }

  if (hasGlobalAssOverlap) return true;

  const minClipDur = Math.max(0.05, Math.min(earlyDurSec || 0, lateDurSec || 0));
  if (overlapSec > TIMING_RULES.INTENTIONAL_OVERLAP_MIN_SEC) return true;
  if (overlapSec > minClipDur * TIMING_RULES.INTENTIONAL_OVERLAP_SHORTER_RATIO) return true;

  return false;
}

/**
 * Единая оценка необходимости автоматического мягкого сжатия темпа (Soft Time-Fit / atempo):
 * включается при вылете хвоста > 25% И наезде на следующую фразу.
 * Безопасный диапазон ускорения: 1.0x – 1.18x.
 */
function evaluateSoftTimeFit(params) {
  const {
    curStartSec,
    clipDurationSec,
    unscaledDurationSec,
    anchorStartSec,
    anchorEndSec,
    speechOffsetSec,
    nextPhraseCeilingSec,
    playbackRate = 1.0,
  } = params || {};

  const refDur = Math.max(0.25, (anchorEndSec || curStartSec) - (anchorStartSec || curStartSec));
  const effSpeechOffset =
    typeof speechOffsetSec === 'number' && speechOffsetSec > 0
      ? Math.min(clipDurationSec, speechOffsetSec)
      : clipDurationSec;
  const activeSpeechEndSec = curStartSec + effSpeechOffset;
  const tailOverhangRatio = (activeSpeechEndSec - anchorEndSec) / refDur;
  const hasOverhangOver25 = tailOverhangRatio > TIMING_RULES.SOFT_TIME_FIT_OVERHANG_RATIO;
  const collidesNext = curStartSec + clipDurationSec > nextPhraseCeilingSec + 0.01;
  const refEndLimit25 = anchorEndSec + Math.max(0.08, refDur * TIMING_RULES.SOFT_TIME_FIT_OVERHANG_RATIO);

  let recommendedRate = 1.0;
  let shouldApply = false;
  if (hasOverhangOver25 && collidesNext && nextPhraseCeilingSec > curStartSec + 0.25) {
    const targetCeiling = Math.min(nextPhraseCeilingSec, Math.max(curStartSec + 0.25, refEndLimit25));
    const targetDur = Math.max(0.25, targetCeiling - curStartSec);
    const baseDur = Math.max(0.25, unscaledDurationSec || clipDurationSec);
    const rawDesired = baseDur / targetDur;
    const clamped = Math.min(
      TIMING_RULES.SOFT_TIME_FIT_MAX_RATE,
      Math.max(TIMING_RULES.SOFT_TIME_FIT_MIN_RATE, rawDesired)
    );
    if (clamped >= TIMING_RULES.SOFT_TIME_FIT_APPLY_FLOOR_RATE) {
      recommendedRate = Number(clamped.toFixed(3));
      shouldApply = recommendedRate > (playbackRate || 1.0) + 0.004 || rawDesired >= TIMING_RULES.SOFT_TIME_FIT_APPLY_FLOOR_RATE;
    }
  }

  return {
    hasOverhangOver25,
    collidesNext,
    refEndLimit25,
    tailOverhangRatio,
    shouldApply,
    recommendedRate,
  };
}

/**
 * Определяет, является ли рано начинающийся клип (с предударной физикой: вздох/выдох/мычание перед репликой)
 * неразделившимся куском [физика + фраза], который фактически озвучивает субтитр [subStartSec .. subEndSec].
 * Также оценивает `shouldKeepInPlace`: если фраза внутри клипа уже накрывает окно субтитра, клип остаётся
 * на месте (без сдвига вправо), чтобы предударная физика не наползла на реплику оригинала.
 */
function evaluatePreSubPhysicsClipMatch(params) {
  const {
    clipStartSec,
    clipDurationSec,
    subStartSec,
    subEndSec,
    anchorStartSec,
    anchorEndSec,
    prevSubEndSec,
    hasDialogueSpeechInsideSub = true,
  } = params || {};

  if (!hasDialogueSpeechInsideSub) {
    return { matches: false, overlapWithSubSec: 0, shouldKeepInPlace: false };
  }

  const subDur = Math.max(0.25, subEndSec - subStartSec);
  const clipEndSec = clipStartSec + clipDurationSec;
  const preLeadSec = subStartSec - clipStartSec;
  const maxPrePhysicsLeadSec = Math.max(4.0, Math.min(8.0, subDur * 2.5));

  if (preLeadSec < 0.35 || preLeadSec > maxPrePhysicsLeadSec) {
    return { matches: false, overlapWithSubSec: 0, shouldKeepInPlace: false };
  }

  const overlapWithSubSec = Math.max(
    0,
    Math.min(clipEndSec, subEndSec + 0.25) - Math.max(clipStartSec, subStartSec - 0.10)
  );
  const requiredOverlapSec = Math.min(0.35, subDur * 0.45);
  if (overlapWithSubSec < requiredOverlapSec || clipEndSec < subStartSec + requiredOverlapSec) {
    return { matches: false, overlapWithSubSec, shouldKeepInPlace: false };
  }

  // Защита от захвата клипа, который относится к предыдущему субтитру
  if (typeof prevSubEndSec === 'number' && clipStartSec < prevSubEndSec - 0.10) {
    const prevTailOverlapSec = Math.max(0, prevSubEndSec - clipStartSec);
    if (overlapWithSubSec < prevTailOverlapSec * 1.5) {
      return { matches: false, overlapWithSubSec, shouldKeepInPlace: false };
    }
  }

  const effAnchorStart = typeof anchorStartSec === 'number' ? anchorStartSec : subStartSec;
  const effAnchorEnd = typeof anchorEndSec === 'number' ? anchorEndSec : subEndSec;
  const anchorDur = Math.max(0.25, effAnchorEnd - effAnchorStart);
  const inAnchorOverlap = Math.max(
    0,
    Math.min(clipEndSec, effAnchorEnd + 0.35) - Math.max(clipStartSec, effAnchorStart - 0.20)
  );

  // Если фраза внутри клипа уже накрывает субтитр и сдвиг начала вправо сдвинул бы конец за рамки субтитра — оставляем клип на месте
  const shouldKeepInPlace =
    effAnchorStart - clipStartSec >= 0.45 &&
    inAnchorOverlap >= Math.min(0.38, anchorDur * 0.45) &&
    (clipEndSec >= effAnchorEnd - 0.40 || clipDurationSec >= anchorDur + 0.40);

  return {
    matches: true,
    overlapWithSubSec: Number(overlapWithSubSec.toFixed(3)),
    shouldKeepInPlace,
  };
}

/**
 * Проверяет, покрывает ли непривязанный клип другого даббера (Actor B) пропущенную реплику Actor A
 * (например, при ошибке имени персонажа в .ass, когда нужный даббер сам подхватил и озвучил реплику).
 * Учитывает:
 *  1) Прямое акустическое перекрытие окна субтитра [subStartSec .. subEndSec] (без жёсткого отсечения > 40% длины);
 *  2) Слитный кусок [предударная физика + фраза], накрывающий окно субтитра;
 *  3) Сдвинутый в пределах ±2.0 с клип с близкой длительностью.
 * Отсеивает микрошумы/вздохи (< 0.22 с) и неразрезанные дорожки (>= 90 с).
 */
function evaluateCrossRoleClipMatch(params) {
  const {
    clipStartSec,
    clipDurationSec,
    speechOnsetOffsetSec = 0,
    speechOffsetSec,
    subStartSec,
    subEndSec,
    anchorStartSec,
    anchorEndSec,
    hasDialogueSpeechInsideSub = true,
  } = params || {};

  if (!clipDurationSec || clipDurationSec <= 0 || clipDurationSec >= 90) {
    return { matches: false, isDirectOverlap: false, shouldKeepInPlace: false, score: Infinity, overlapWithSubSec: 0 };
  }

  const subDur = Math.max(0.25, subEndSec - subStartSec);
  const effAnchorStart = typeof anchorStartSec === 'number' ? anchorStartSec : subStartSec;
  const effAnchorEnd = typeof anchorEndSec === 'number' ? anchorEndSec : subEndSec;
  const refDur = Math.max(0.20, effAnchorEnd - effAnchorStart);

  const onsetOffset = Math.max(0, speechOnsetOffsetSec || 0);
  const clipEndSec = clipStartSec + clipDurationSec;
  const vocalAttack = clipStartSec + onsetOffset;
  const speechDur =
    typeof speechOffsetSec === 'number' && speechOffsetSec > onsetOffset
      ? Math.max(0.12, speechOffsetSec - onsetOffset)
      : clipDurationSec;

  const minActiveSpeechDur = Math.max(0.22, Math.min(0.42, subDur * 0.28));
  if (speechDur < minActiveSpeechDur || clipDurationSec < 0.22) {
    return { matches: false, isDirectOverlap: false, shouldKeepInPlace: false, score: Infinity, overlapWithSubSec: 0 };
  }

  const overlapWithSubSec = Math.max(
    0,
    Math.min(clipEndSec, subEndSec + 0.30) - Math.max(clipStartSec, subStartSec - 0.30)
  );
  const minRequiredOverlap = Math.min(0.28, subDur * 0.35);

  const preSubCheck = evaluatePreSubPhysicsClipMatch({
    clipStartSec,
    clipDurationSec,
    subStartSec,
    subEndSec,
    anchorStartSec: effAnchorStart,
    anchorEndSec: effAnchorEnd,
    hasDialogueSpeechInsideSub,
  });

  const startDist = Math.abs(vocalAttack - effAnchorStart);
  const clipDiffRatio = Math.abs(clipDurationSec - refDur) / Math.max(0.25, refDur);
  const speechDiffRatio = Math.abs(speechDur - refDur) / Math.max(0.25, refDur);
  const minDurDiffRatio = Math.min(clipDiffRatio, speechDiffRatio);

  if (subDur >= 1.8 && speechDur < 0.28 && minDurDiffRatio > TIMING_RULES.CROSS_ROLE_MAX_DUR_DIFF_RATIO) {
    return { matches: false, isDirectOverlap: false, shouldKeepInPlace: false, score: Infinity, overlapWithSubSec: 0 };
  }

  const searchWin = TIMING_RULES.CROSS_ROLE_SEARCH_WINDOW_SEC;
  const directWindowMatch =
    hasDialogueSpeechInsideSub &&
    (preSubCheck.matches || (overlapWithSubSec >= minRequiredOverlap && startDist <= Math.max(searchWin, 2.5)));

  if (directWindowMatch) {
    const shouldKeepInPlace =
      Boolean(preSubCheck.matches && preSubCheck.shouldKeepInPlace) ||
      (overlapWithSubSec >= minRequiredOverlap && startDist <= TIMING_RULES.ASS_LEAD_IN_GRACE_SEC + 0.15);
    const score = startDist + Math.min(1.5, minDurDiffRatio) * 0.35 - Math.min(1.0, overlapWithSubSec) * 0.25;
    return {
      matches: true,
      isDirectOverlap: true,
      shouldKeepInPlace,
      score,
      overlapWithSubSec: Number(overlapWithSubSec.toFixed(3)),
    };
  }

  const inWindow =
    startDist <= searchWin &&
    clipEndSec >= subStartSec - searchWin &&
    clipStartSec <= subEndSec + searchWin;
  if (inWindow && minDurDiffRatio <= TIMING_RULES.CROSS_ROLE_MAX_DUR_DIFF_RATIO) {
    const score = startDist + minDurDiffRatio * 1.5;
    return {
      matches: true,
      isDirectOverlap: false,
      shouldKeepInPlace: false,
      score,
      overlapWithSubSec: Number(overlapWithSubSec.toFixed(3)),
    };
  }

  return { matches: false, isDirectOverlap: false, shouldKeepInPlace: false, score: Infinity, overlapWithSubSec: 0 };
}

module.exports = {
  TIMING_RULES,
  ASS_INTENTIONAL_OVERLAP_MIN_SEC,
  getMaxSafeShiftSec,
  computeTargetClipStartSec,
  isPhraseTimingNotRequired,
  isDialogueSubtitleLine,
  doSubtitleSpansOverlapInAss,
  isIntentionalOverlapDecision,
  evaluateSoftTimeFit,
  evaluatePreSubPhysicsClipMatch,
  evaluateCrossRoleClipMatch,
};
