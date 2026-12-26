const fs = require('fs').promises;
const fsPromises = fs;
const fsSync = require('fs');
const path = require('path');
const ffmpeg = require('fluent-ffmpeg');
const log = require('electron-log');
const { app, shell } = require('electron');
const ExportService = require('./ExportService.cjs');
const ffmpegService = require('./ffmpegService.cjs');
const AutoTimingService = require('./AutoTimingService.cjs');
const AudioNeuralService = require('./AudioNeuralService.cjs');
const AudioAnalysisService = require('./AudioAnalysisService.cjs');
const { trackProcess, killAllActiveProcesses } = require('../lib/ProcessTracker.cjs');
const { sanitizeProjectTitle, sanitizePath } = require('../lib/pathSanitizer.cjs');
const ModelMirrorService = require('./ModelMirrorService.cjs');
const { validateDownloadedFile } = require('../lib/modelValidator.cjs');

/**
 * MODULE DATABASE (Реестр всех доступных модулей обработки с подробнейшими настройками и пресетами)
 * Никаких скрытых обработок: каждый этап вынесен в отдельный прозрачный модуль.
 */
const MODULE_DATABASE = [
  {
    id: 'voice_timbre_match',
    category: 'timbre',
    defaultPrefix: '01_timbre_',
    title: 'Калибровка АЧХ голосов к эталону (Voice Timbre Match EQ)',
    description: 'Анализирует долговременный спектр речи (LTAS) каждого даббера и гармонизирует амплитудно-частотную характеристику к нейтральному студийному эталону перед эквалайзерами и денойзом.',
    icon: 'Activity',
    defaultParams: {
      matchIntensity: 75,
      targetProfile: 'studio_neutral',
      subBassCutoff: 75,
      airLimitDb: 3.0,
      smoothness: 3
    },
    presets: [
      {
        id: 'studio_neutral',
        title: '🎯 Нейтральный студийный дубляж (Универсальный эталон)',
        description: 'Идеальный баланс низких, средних и высоких частот по студийному стандарту дубляжа',
        params: { matchIntensity: 75, targetProfile: 'studio_neutral', subBassCutoff: 75, airLimitDb: 3.0, smoothness: 3 }
      },
      {
        id: 'warm_broadcast',
        title: '📻 Тёплый бродкаст (Плотный низ и бархат)',
        description: 'Богатая теплая нижняя середина для мужских и закадровых голосов',
        params: { matchIntensity: 70, targetProfile: 'warm_broadcast', subBassCutoff: 70, airLimitDb: 2.5, smoothness: 3 }
      },
      {
        id: 'crisp_anime',
        title: '✨ Прозрачный аниме-дубляж (Яркая читаемость)',
        description: 'Открытый верх и высокая разборчивость для эмоциональных диалогов и криков',
        params: { matchIntensity: 80, targetProfile: 'crisp_anime', subBassCutoff: 85, airLimitDb: 3.5, smoothness: 4 }
      },
      {
        id: 'gentle_balance',
        title: '🍃 Мягкое выравнивание (50% интенсивности)',
        description: 'Деликатная коррекция тонального баланса с сохранением авторской окраски микрофона',
        params: { matchIntensity: 50, targetProfile: 'studio_neutral', subBassCutoff: 75, airLimitDb: 2.0, smoothness: 3 }
      }
    ]
  },
  {
    id: 'acoustic_original_match',
    category: 'analysis',
    defaultPrefix: 'acoustic_matched_',
    title: 'Повторение эффектов оригинала по кривой автоматизации (Acoustic Matched)',
    description: 'Принимает ИСКЛЮЧИТЕЛЬНО разделенную вокальную дорожку оригинала и склеенную дорожку всех голосов (voices_master). Выполняет полный пофразовый и покадровый анализ эффектов оригинала (реверб, эхо, рация/телефон, глушение за стеной, EQ, панорама, динамика) и воспроизводит их в точных таймингах по кривой автоматизации.',
    icon: 'Activity',
    defaultParams: {
      loudnessMatchStrength: 100,
      reverbMatchStrength: 100,
      eqMatchStrength: 100,
      targetLufsOffset: 0.0,
      strictOriginalVocalsRequired: true,
      strictGluedVoicesRequired: true
    },
    presets: [
      {
        id: 'acoustic_match_full',
        title: '🎯 Полная автоматизация всех эффектов оригинала (100% Динамика, Пространство, Фильтры)',
        description: 'Пофразовый и покадровый перенос всех эффектов оригинала (реверб, эхо, телефон/рация, за стеной, EQ, панорама) на склеенную дорожку голосов',
        params: { loudnessMatchStrength: 100, reverbMatchStrength: 100, eqMatchStrength: 100, targetLufsOffset: 0.0, strictOriginalVocalsRequired: true, strictGluedVoicesRequired: true }
      },
      {
        id: 'acoustic_match_soft_reverb',
        title: '🎙 Деликатная автоматизация пространства (100% Динамика, 60% Реверб/Эхо, 85% Фильтры/EQ)',
        description: 'Точный перенос частотных фильтров (рация, глушение) и динамики с умеренной глубиной реверберации',
        params: { loudnessMatchStrength: 100, reverbMatchStrength: 60, eqMatchStrength: 85, targetLufsOffset: 0.0, strictOriginalVocalsRequired: true, strictGluedVoicesRequired: true }
      },
      {
        id: 'acoustic_match_dry_focus',
        title: '✂️ Автоматизация только фильтров (Рация/LPF/EQ) и громкости без реверберации',
        description: 'Повторяет частотные эффекты (телефон, за стеной, тембр) и кривую громкости оригинала без добавления эха и зала',
        params: { loudnessMatchStrength: 100, reverbMatchStrength: 0, eqMatchStrength: 100, targetLufsOffset: 0.0, strictOriginalVocalsRequired: true, strictGluedVoicesRequired: true }
      }
    ]
  },
  {
    id: 'auto_timing',
    category: 'timing',
    defaultPrefix: 'timing_',
    title: 'Автотайминг речевых фраз (QA Auto-Timing)',
    description: 'Детектирует паузы речи даббера, сопоставляет реплики с субтитрами ASS и автоматически разводит перекрытия/коллизии между репликами персонажей.',
    icon: 'Clock',
    defaultParams: {
      minGapSec: 0.12,
      leadInSec: 0.05,
      silenceThresholdDb: -38.0,
      minSilenceDuration: 0.25,
      preventCollisions: true
    },
    presets: [
      {
        id: 'studio_timing_standard',
        title: '🎙 Студийный тайминг (0.12s зазор, 0.05s предвход)',
        description: 'Оптимальный баланс для дубляжа и закадра без наездов на соседние фразы',
        params: { minGapSec: 0.12, leadInSec: 0.05, silenceThresholdDb: -38.0, minSilenceDuration: 0.25, preventCollisions: true }
      },
      {
        id: 'tight_dialogue',
        title: '⚡ Плотные диалоги (0.06s зазор, быстрый темп)',
        description: 'Для динамичных сцен споров и перебиваний с минимальными паузами',
        params: { minGapSec: 0.06, leadInSec: 0.03, silenceThresholdDb: -35.0, minSilenceDuration: 0.18, preventCollisions: true }
      },
      {
        id: 'relaxed_ambient',
        title: '🍃 Просторный тайминг (0.20s зазор, плавное дыхание)',
        description: 'Для спокойных размеренных диалогов и монологов с сохранением естественного темпа',
        params: { minGapSec: 0.20, leadInSec: 0.08, silenceThresholdDb: -42.0, minSilenceDuration: 0.35, preventCollisions: true }
      }
    ]
  },
  {
    id: 'stage_mfa_lipsync',
    category: 'timing',
    defaultPrefix: 'mfa_lipsync_',
    title: 'Фонетический липсинк MFA (Phonetic Lipsync Aligner)',
    description: 'Прецизионное сопоставление фонетических атак даббера с оригинальным японским вокалом через Montreal Forced Aligner для подгонки тайм-стретча реплик.',
    icon: 'Mic2',
    defaultParams: {
      maxTimeStretch: 1.35,
      minTimeStretch: 0.75,
      maxDriftMs: 50.0,
      confidenceThreshold: 0.50,
      acousticModel: 'russian_mfa',
      dictionary: 'russian_mfa',
      autoApplyStretch: true
    },
    presets: [
      {
        id: 'mfa_lipsync_standard',
        title: '🎯 Точный студийный липсинк (Порог рассинхрона 50 мс, max ±35%)',
        description: 'Прецизионная подгонка открытий рта даббера под оригинальную артикуляцию',
        params: { maxTimeStretch: 1.35, minTimeStretch: 0.75, maxDriftMs: 50.0, confidenceThreshold: 0.50, acousticModel: 'russian_mfa', dictionary: 'russian_mfa', autoApplyStretch: true }
      },
      {
        id: 'mfa_lipsync_strict',
        title: '⚡ Строгий кинематографический липсинк (Порог 30 мс, max ±20%)',
        description: 'Максимально незаметная точечная коррекция длинных гласных',
        params: { maxTimeStretch: 1.20, minTimeStretch: 0.80, maxDriftMs: 30.0, confidenceThreshold: 0.65, acousticModel: 'russian_mfa', dictionary: 'russian_mfa', autoApplyStretch: true }
      }
    ]
  },
  {
    id: 'apply_fixes',
    category: 'timing',
    defaultPrefix: 'fixes_',
    title: 'Бесшовное вшивание фиксов (Apply Fixes)',
    description: 'Интеллектуально заменяет бракованные реплики на переозвученные фиксы, гарантируя полное удаление хвостов старых дублей и разведение удлинений.',
    icon: 'Sparkles',
    defaultParams: {
      fadeDurationMs: 8,
      cleanLeftoverTails: true,
      adjustLongerCollisions: true,
      safetyPaddingMs: 80,
      minGapSec: 0.12
    },
    presets: [
      {
        id: 'seamless_clean',
        title: '✨ Бесшовное удаление хвостов (8ms микро-фейд)',
        description: '100% зачистка старых щелчков, вздохов и остаточных дублей без артефактов',
        params: { fadeDurationMs: 8, cleanLeftoverTails: true, adjustLongerCollisions: true, safetyPaddingMs: 80, minGapSec: 0.12 }
      },
      {
        id: 'soft_crossfade',
        title: '🌊 Мягкий кроссфейд (16ms для акустических комнат)',
        description: 'Сглаживание переходов в помещениях с заметной реверберацией',
        params: { fadeDurationMs: 16, cleanLeftoverTails: true, adjustLongerCollisions: true, safetyPaddingMs: 120, minGapSec: 0.15 }
      },
      {
        id: 'strict_cut',
        title: '✂️ Точный срез (4ms для плотного монтажа)',
        description: 'Максимально строгий и точный срез без размазывания транзиентов',
        params: { fadeDurationMs: 4, cleanLeftoverTails: true, adjustLongerCollisions: true, safetyPaddingMs: 50, minGapSec: 0.08 }
      }
    ]
  },
  {
    id: 'auto_norm_phrases',
    category: 'loudness',
    defaultPrefix: 'autonorm_',
    title: 'Пофразовая автонормализация (QA Phrase Normalizer)',
    description: 'Детектирует каждую речевую фразу отдельно и поканально нормализует уровень громкости отдельных реплик к целевому стандарту вещания.',
    icon: 'Sliders',
    defaultParams: {
      targetLufs: -16.0,
      truePeak: -1.0,
      maxGainDb: 14.0
    },
    presets: [
      {
        id: 'broadcast_16lufs',
        title: '📺 Стандарт вещания (-16 LUFS, Peak -1.0 dB)',
        description: 'Равномерное звучание всех реплик диалога по стандарту стримингов',
        params: { targetLufs: -16.0, truePeak: -1.0, maxGainDb: 14.0 }
      },
      {
        id: 'web_punchy_14lufs',
        title: '📢 Громкий веб (-14 LUFS, Peak -0.8 dB)',
        description: 'Максимальная читаемость диалогов на телефонах и планшетах',
        params: { targetLufs: -14.0, truePeak: -0.8, maxGainDb: 16.0 }
      },
      {
        id: 'whisper_boost',
        title: '🤫 Вытягивание тихого шепота (Max +18 dB)',
        description: 'Автоматически подтягивает слишком тихие эмоциональные реплики',
        params: { targetLufs: -16.0, truePeak: -1.0, maxGainDb: 18.0 }
      }
    ]
  },
  {
    id: 'uvr_denoise_foxjoy',
    name: 'VR-DeNoise FoxJoy (Вокал / Речь)',
    title: 'VR-DeNoise FoxJoy (Вокал / Речь)',
    filename: 'UVR-DeNoise.pth',
    category: 'denoise',
    description: 'Флагманская модель FoxJoy для глубокой очистки речевого вокала от фонового шума.',
    size_mb: 44.8,
    recommended_for: 'Основной выбор для профессиональной очистки дикторских дорожек',
    urls: [
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-DeNoise.pth'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'pth',
    engineArchitecture: 'VR Speech Spectral Denoise',
    defaultPrefix: 'denoise_foxjoy_',
    icon: 'ShieldCheck',
    defaultParams: {
      noiseReductionDb: 18.0,
      sensitivity: 5.0,
      wetDryBlend: 95.0,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'foxjoy_studio',
        title: '✨ FoxJoy Вокальный Студийный (18 dB)',
        description: 'Флагманская чистая обработка вокальных и дикторских трактов от FoxJoy',
        params: { noiseReductionDb: 18.0, sensitivity: 5.0, wetDryBlend: 95.0, autoDownloadModel: true }
      },
      {
        id: 'foxjoy_heavy',
        title: '🛡 FoxJoy Глубокое Очищение (24 dB)',
        description: 'Очистка сильного шума кулеров и уличного гула с сохранением формант',
        params: { noiseReductionDb: 24.0, sensitivity: 7.0, wetDryBlend: 98.0, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'deepfilternet3',
    name: 'DeepFilterNet 3 ONNX',
    title: 'DeepFilterNet 3 ONNX (Перцептивный шумоподавитель)',
    filename: 'df_dec.onnx',
    category: 'denoise',
    description: 'Инновационный перцептивный шумоподавитель на базе глубоких сверточных сетей.',
    size_mb: 25.4,
    recommended_for: 'Быстрая высококачественная очистка речи без металлического призвука',
    urls: [
      'https://huggingface.co/bitsydarel/deepfilternet3-onnx/resolve/main/df_dec.onnx'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'onnx',
    engineArchitecture: 'DeepFilterNet Perceptual Convolutional Net',
    defaultPrefix: 'deepfilter3_',
    icon: 'ShieldCheck',
    defaultParams: {
      attenuationLimitDb: 24.0,
      postFilter: false,
      wetDryBlend: 95.0,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'deepfilter3_speech',
        title: '⚡ DeepFilter 3 Перцептивный (Лимит 24 dB)',
        description: 'Инновационная чистка речи без металлического призвука',
        params: { attenuationLimitDb: 24.0, postFilter: false, wetDryBlend: 95.0, autoDownloadModel: true }
      },
      {
        id: 'deepfilter3_deep_postfilter',
        title: '🛡 DeepFilter 3 Максимальная чистка (Лимит 60 dB + Post-Filter)',
        description: 'Глубокое подавление стационарного и нестационарного шума с перцептивным пост-фильтром',
        params: { attenuationLimitDb: 60.0, postFilter: true, wetDryBlend: 100.0, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'inworld_voice_isolator',
    name: 'Inworld Voice Isolator v1 (48 kHz AI)',
    title: 'Inworld Voice Isolator v1 (48 kHz Изоляция голоса AI)',
    filename: 'denoiser.safetensors',
    category: 'denoise',
    description: 'Открытая 48 кГц нейросеть от Inworld AI (64M параметров) для студийной изоляции речи от фонового шума, музыки и посторонних голосов с бережным сохранением естественного тембра, вдохов и смеха.',
    size_mb: 256.0,
    recommended_for: 'Максимально чистая изоляция диалогов и дубляжа с сохранением живой актёрской подачи (вдохи, шёпот, смех)',
    urls: [
      'https://huggingface.co/inworld/voice-isolator/resolve/main/denoiser.safetensors'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'safetensors',
    engineArchitecture: 'Inworld 48kHz STFT + Attention/Mamba Dual-Path (64M)',
    defaultPrefix: 'inworld_iso_',
    icon: 'ShieldCheck',
    defaultParams: {
      isolatorMode: 'offline',
      lookaheadFrames: 2,
      wetDryBlend: 100.0,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'inworld_studio_offline',
        title: '🎙 Студийный Offline v1 (64M, окно 8с, Wet 100%)',
        description: 'Максимальное студийное качество изоляции речи с сохранением вдохов, смеха и живых формант',
        params: { isolatorMode: 'offline', lookaheadFrames: 2, wetDryBlend: 100.0, autoDownloadModel: true }
      },
      {
        id: 'inworld_natural_blend',
        title: '🍃 Мягкая изоляция (Offline v1, Wet 85%)',
        description: 'Сохраняет 15% естественного воздуха комнаты для максимально органичного звучания',
        params: { isolatorMode: 'offline', lookaheadFrames: 2, wetDryBlend: 85.0, autoDownloadModel: true }
      },
      {
        id: 'inworld_realtime_fast',
        title: '⚡ Быстрый Realtime v1 (58M, потоковый режим)',
        description: 'Облегченная каузальная модель с малым окном опережения (lookahead 2 кадра) для ускоренной обработки на CPU',
        params: { isolatorMode: 'streaming', lookaheadFrames: 2, wetDryBlend: 100.0, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'uvr_denoise_full',
    name: 'UVR-DeNoise Full (Глубокое подавление)',
    title: 'UVR-DeNoise Full (Глубокое подавление)',
    filename: 'UVR-DeNoise-Full.pth',
    category: 'denoise',
    description: 'Бескомпромиссная глубокая очистка сложного шипящего и гудящего шума.',
    size_mb: 52.0,
    recommended_for: 'Сильно зашумленные репортажные и архивные аудиозаписи',
    urls: [
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-DeNoise.pth'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'pth',
    engineArchitecture: 'VR Full-Spectrum High-Attenuation Filter',
    defaultPrefix: 'denoise_full_',
    icon: 'ShieldCheck',
    defaultParams: {
      noiseReductionDb: 26.0,
      sensitivity: 7.0,
      wetDryBlend: 95.0,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'full_archive_clean',
        title: '🛡 UVR Full Глубокое удаление (26 dB)',
        description: 'Бескомпромиссная чистка архивного шипения и сильного гула',
        params: { noiseReductionDb: 26.0, sensitivity: 7.0, wetDryBlend: 95.0, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'uvr_denoise_lite',
    name: 'VR-DeNoise Lite (Быстрая очистка)',
    title: 'VR-DeNoise Lite (Быстрая очистка)',
    filename: 'UVR-DeNoise-Lite.pth',
    category: 'denoise',
    description: 'Легкая модель для оперативного подавления постоянного шума с низким расходом ресурсов.',
    size_mb: 28.5,
    recommended_for: 'Быстрый рендеринг на слабых видеокартах и процессорах',
    urls: [
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-DeNoise-Lite.pth',
      'https://huggingface.co/comsharp/UVR_resources/resolve/main/models/VR_Arch/UVR-DeNoise-Lite.pth'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'pth',
    engineArchitecture: 'VR Lightweight Stationarity Reducer',
    defaultPrefix: 'denoise_',
    icon: 'ShieldCheck',
    defaultParams: {
      noiseReductionDb: 18.0,
      sensitivity: 5.0,
      wetDryBlend: 95.0,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'balanced_clean',
        title: '✨ Оптимальное подавление (18 dB, естественный тембр)',
        description: 'Убирает кулеры ПК, шум кондиционера и фоновое шипение без искажения согласных',
        params: { noiseReductionDb: 18.0, sensitivity: 5.0, wetDryBlend: 95.0, autoDownloadModel: true }
      },
      {
        id: 'light_hum_remover',
        title: '🍃 Деликатная чистка (12 dB, прозрачный звук)',
        description: 'Легкое снятие мелкого стационарного фона для чистых студийных записей',
        params: { noiseReductionDb: 12.0, sensitivity: 3.5, wetDryBlend: 90.0, autoDownloadModel: true }
      },
      {
        id: 'heavy_hiss_killer',
        title: '🛡 Глубокое подавление (26 dB, сильный шум)',
        description: 'Для записей с громким шумом улицы, гудением дросселей и микрофонным перегревом',
        params: { noiseReductionDb: 26.0, sensitivity: 7.5, wetDryBlend: 100.0, autoDownloadModel: true }
      },
      {
        id: 'usb_mic_stationarity',
        title: '🎙 USB-микрофон (Отсечение фонового писка и шума USB)',
        description: 'Устраняет высокочастотный наводящий свист и электрическое шипение дешевых трактов',
        params: { noiseReductionDb: 20.0, sensitivity: 6.0, wetDryBlend: 95.0, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'vst-spectral-dereverb',
    name: 'Spectral De-Reverb Lite (Native C++ DSP)',
    title: 'Spectral De-Reverb Lite (Native C++ DSP)',
    filename: 'SpectralDeReverb.dsp',
    category: 'dereverb',
    description: '16-полосный нативный C++ алгоритм вычитания диффузного хвоста реверберации с нулевой задержкой без нейросетей.',
    size_mb: 0.1,
    recommended_for: 'Мгновенное бессерверное устранение эха без задержки и без нагрузки на GPU/RAM',
    urls: [],
    is_installed: true,
    installed_bytes: 1024,
    local_path: 'built-in://dsp/spectral-dereverb',
    format: 'built-in-dsp',
    engineArchitecture: '16-Band Filterbank Energy Decay Subtraction',
    defaultPrefix: 'dereverb_dsp_',
    icon: 'Radio',
    defaultParams: {
      reverbReduction: 0.65,
      sensitivity: 5.0,
      wetDryBlend: 95.0
    },
    presets: [
      {
        id: 'dsp_instant',
        title: '⚡ Быстрое DSP вычитание (0.65x)',
        description: 'Легкое устранение гула с нулевой задержкой без нейросетей',
        params: { reverbReduction: 0.65, sensitivity: 5.0, wetDryBlend: 95.0 }
      }
    ]
  },
  {
    id: 'reverb_foxjoy',
    name: 'Reverb HQ (FoxJoy)',
    title: 'Reverb HQ (FoxJoy)',
    filename: 'Reverb_HQ_By_FoxJoy.onnx',
    category: 'dereverb',
    description: 'Студийное устранение комнатного эха, реверберационных хвостов и ранних переотражений.',
    size_mb: 64.8,
    recommended_for: 'Дикторские записи, сделанные в обычных не заглушенных комнатах',
    urls: [
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/Reverb_HQ_By_FoxJoy.onnx',
      'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Reverb_HQ_By_FoxJoy.onnx',
      'https://huggingface.co/Politrees/UVR_resources/resolve/main/models/MDXNet/Reverb_HQ_By_FoxJoy.onnx'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'onnx',
    engineArchitecture: 'MDX-Net DeReverb Spatial Inversion',
    defaultPrefix: 'reverb_foxjoy_',
    icon: 'Radio',
    defaultParams: {
      reverbReduction: 0.80,
      sensitivity: 5.0,
      wetDryBlend: 95.0,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'foxjoy_studio_dereverb',
        title: '✨ FoxJoy Студийный DeReverb (0.80x)',
        description: 'Глубокая пространственная инверсия реверберации от FoxJoy',
        params: { reverbReduction: 0.80, sensitivity: 5.0, wetDryBlend: 95.0, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'uvr_deecho_normal',
    name: 'UVR De-Echo Normal',
    title: 'UVR De-Echo Normal (Подавление эха)',
    filename: 'UVR-De-Echo-Normal.pth',
    category: 'dereverb',
    description: 'Мягкое подавление порхающего эха без истончения низких и средних частот.',
    size_mb: 44.5,
    recommended_for: 'Легкое эхо в помещениях со шторами и коврами',
    urls: [
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-De-Echo-Normal.pth',
      'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-De-Echo-Normal.pth',
      'https://huggingface.co/Delik/uvr5_weights/resolve/main/VR-DeEchoNormal.pth'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'pth',
    engineArchitecture: 'VR Architecture Flutter Echo Canceller',
    defaultPrefix: 'deecho_',
    icon: 'Radio',
    defaultParams: {
      reverbReduction: 0.70,
      sensitivity: 5.0,
      wetDryBlend: 95.0,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'soft_curtain_room',
        title: '🪟 Комната со шторами (Мягкое снятие ранних отражений)',
        description: 'Убирает порхающее эхо от стен, сохраняя теплоту и глубину низких частот',
        params: { reverbReduction: 0.55, sensitivity: 4.0, wetDryBlend: 90.0, autoDownloadModel: true }
      },
      {
        id: 'normal_home_studio',
        title: '🎙 Стандартная домашняя студия (Сбалансированный De-Echo)',
        description: 'Оптимальное подавление комнатного отклика без истончения вокала',
        params: { reverbReduction: 0.75, sensitivity: 5.5, wetDryBlend: 95.0, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'uvr_deecho_aggressive',
    name: 'UVR De-Echo Aggressive',
    title: 'UVR De-Echo Aggressive',
    filename: 'UVR-De-Echo-Aggressive.pth',
    category: 'dereverb',
    description: 'Агрессивное удаление жесткого эха от голых стен, стекла и плитки.',
    size_mb: 44.5,
    recommended_for: 'Записи в пустых помещениях и сложных акустических условиях',
    urls: [
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-De-Echo-Aggressive.pth',
      'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-De-Echo-Aggressive.pth',
      'https://huggingface.co/Delik/uvr5_weights/resolve/main/VR-DeEchoAggressive.pth'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'pth',
    engineArchitecture: 'VR Aggressive Room Reflection Suppressor',
    defaultPrefix: 'deecho_aggr_',
    icon: 'Radio',
    defaultParams: {
      reverbReduction: 0.90,
      sensitivity: 7.0,
      wetDryBlend: 95.0,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'deecho_aggr_preset',
        title: '🛡 De-Echo Aggressive (0.90x)',
        description: 'Удаление жесткого эха от стекла, плитки и пустых стен',
        params: { reverbReduction: 0.90, sensitivity: 7.0, wetDryBlend: 95.0, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'mdx_dereverb_room',
    name: 'MDX Room DeReverb',
    title: 'MDX Room DeReverb',
    filename: 'UVR-DeEcho-DeReverb.pth',
    category: 'dereverb',
    description: 'Устранение специфического «коробочного» резонанса комнат малого объема.',
    size_mb: 55.2,
    recommended_for: 'Очистка записей с накамерных и петличных микрофонов',
    urls: [
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-DeEcho-DeReverb.pth',
      'https://huggingface.co/Delik/uvr5_weights/resolve/main/VR-DeEchoDeReverb.pth'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'pth',
    engineArchitecture: 'MDX Resonance Room Decoupler',
    defaultPrefix: 'dereverb_room_',
    icon: 'Radio',
    defaultParams: {
      reverbReduction: 0.80,
      sensitivity: 6.0,
      wetDryBlend: 95.0,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'dereverb_room_preset',
        title: '📦 MDX Room Boxy Resonant Clean (0.80x)',
        description: 'Устранение «коробочного» гула маленьких комнат и петличек',
        params: { reverbReduction: 0.80, sensitivity: 6.0, wetDryBlend: 95.0, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'uvr_mdx_voc_ft',
    name: 'UVR-MDX-NET Voc_FT',
    title: 'UVR-MDX-NET Voc_FT (Изоляция вокала)',
    filename: 'UVR-MDX-NET-Voc_FT.onnx',
    category: 'separation',
    description: 'Золотой стандарт изоляции вокала. Быстрое извлечение чистого голоса без артефактов.',
    size_mb: 60.5,
    recommended_for: 'Основная модель для отделения голоса дубляжа от оригинальной дорожки',
    urls: [
      'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Voc_FT.onnx',
      'https://huggingface.co/Politrees/UVR_resources/resolve/main/models/MDXNet/UVR-MDX-NET-Voc_FT.onnx',
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-MDX-NET-Voc_FT.onnx'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'onnx',
    engineArchitecture: 'MDX-Net Frequency-Domain Spectrogram',
    defaultPrefix: 'stem_voc_ft_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'both',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'voc_ft_standard',
        title: '🎤 Voc_FT Извлечение вокала и фона',
        description: 'Золотой стандарт сепарации диалогов и вокала',
        params: { shifts: 1, overlap: 0.25, stems: 'both', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'uvr_mdx_inst_hq3',
    name: 'UVR-MDX-NET Inst_HQ_3',
    title: 'UVR-MDX-NET Inst_HQ_3 (Изоляция инструментала)',
    filename: 'UVR-MDX-NET-Inst_HQ_3.onnx',
    category: 'separation',
    description: 'Высокоточное удаление вокала и извлечение фонограммы / минусовки / SFX.',
    size_mb: 60.5,
    recommended_for: 'Подготовка фоновой музыки и шумов (M&E) для подмешивания дубляжа',
    urls: [
      'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_3.onnx',
      'https://huggingface.co/Politrees/UVR_resources/resolve/main/models/MDXNet/UVR-MDX-NET-Inst_HQ_3.onnx',
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'onnx',
    engineArchitecture: 'MDX-Net High-Quality Instrumental Extractor',
    defaultPrefix: 'stem_inst_hq3_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'instrumental_only',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'inst_hq3_standard',
        title: '🎶 Inst_HQ_3 Извлечение инструментала (M&E)',
        description: 'Чистый минус и музыкальное сопровождение для дубляжа',
        params: { shifts: 1, overlap: 0.25, stems: 'instrumental_only', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'kim_vocal_2',
    name: 'Kim Vocal 2 (MDX-Net)',
    title: 'Kim Vocal 2 (MDX-Net)',
    filename: 'Kim_Vocal_2.onnx',
    category: 'separation',
    description: 'Специализированная модель с минимальным просачиванием бэков и тяжелых синтов.',
    size_mb: 65.2,
    recommended_for: 'Сложные саундтреки с хором, дабстепом и плотным фоном',
    urls: [
      'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx',
      'https://huggingface.co/Politrees/UVR_resources/resolve/main/models/MDXNet/Kim_Vocal_2.onnx',
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/Kim_Vocal_2.onnx'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'onnx',
    engineArchitecture: 'MDX-Net Kim Architecture',
    defaultPrefix: 'stem_kim2_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'both',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'kim2_dense_mix',
        title: '⚡ Kim Vocal 2 Для плотных миксов',
        description: 'Удаление хоров, синтов и перегруженных битов',
        params: { shifts: 1, overlap: 0.25, stems: 'both', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'htdemucs_ft',
    name: 'HTDemucs v4 Fine-Tuned',
    title: 'HTDemucs v4 Fine-Tuned (4 Стема)',
    filename: 'htdemucs_ft.yaml',
    category: 'separation',
    description: 'Гибридный трансформер Demucs: делит дорожку на 4 изолированных стема (вокал, бас, барабаны, прочее).',
    size_mb: 79.8,
    recommended_for: 'Глубокая многодорожечная реставрация фильма и видеоряда',
    urls: [
      'https://raw.githubusercontent.com/facebookresearch/demucs/main/demucs/remote/htdemucs_ft.yaml'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'yaml',
    engineArchitecture: 'Hybrid Transformer (Time + Frequency)',
    defaultPrefix: 'stem_htdemucs_ft_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'all',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'htdemucs_ft_full',
        title: '🎬 Demucs 4-Stem Full Separation',
        description: 'Многодорожечная сепарация фильма на 4 отдельных стема',
        params: { shifts: 1, overlap: 0.25, stems: 'all', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'htdemucs',
    name: 'HTDemucs v4 Standard',
    title: 'HTDemucs v4 Standard',
    filename: 'htdemucs.yaml',
    category: 'separation',
    description: 'Стандартная универсальная модель Demucs для быстрого разделения трека.',
    size_mb: 79.8,
    recommended_for: 'Универсальное разделение мультфильмов и сериалов',
    urls: [
      'https://raw.githubusercontent.com/facebookresearch/demucs/main/demucs/remote/htdemucs.yaml'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'yaml',
    engineArchitecture: 'Demucs v4 Standard Dual Transformer',
    defaultPrefix: 'stem_htdemucs_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'both',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'htdemucs_std',
        title: '📺 Demucs Standard (Vocals + M&E)',
        description: 'Быстрое разделение сериалов и мультсериалов',
        params: { shifts: 1, overlap: 0.25, stems: 'both', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'htdemucs_vocals_bgm',
    name: 'HTDemucs Vocals + BGM',
    title: 'HTDemucs Vocals + BGM',
    filename: 'htdemucs_vocals_bgm.yaml',
    category: 'separation',
    description: 'Оптимизированная версия Demucs для быстрой изоляции вокала от фона.',
    size_mb: 79.8,
    recommended_for: 'Экспресс-разделение дубляжа и фоновой музыки',
    urls: [
      'https://raw.githubusercontent.com/facebookresearch/demucs/main/demucs/remote/htdemucs_ft.yaml',
      'https://raw.githubusercontent.com/facebookresearch/demucs/main/demucs/remote/htdemucs.yaml'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'yaml',
    engineArchitecture: 'Demucs 2-Stem Optimized',
    defaultPrefix: 'stem_voc_bgm_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'both',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'htdemucs_2stem',
        title: '⚡ Demucs 2-Stem Vocals + BGM',
        description: 'Экспресс-изоляция речи от фонового звука',
        params: { shifts: 1, overlap: 0.25, stems: 'both', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'mdx23c_8step',
    name: 'MDX23C 8-Step Vocal FT',
    title: 'MDX23C 8-Step Vocal FT',
    filename: 'MDX23C-8Step-VocFT.onnx',
    category: 'separation',
    description: 'Высокоточная модель MDX23C для удаления инструментала и бэк-вокала.',
    size_mb: 115.0,
    recommended_for: 'Вокальные треки с плотным инструментальным сопровождением',
    urls: [
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR_MDXNET_KARA_2.onnx',
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/MDX23C_D1581.ckpt'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'onnx',
    engineArchitecture: 'MDX23C Multi-Step Deconvolution',
    defaultPrefix: 'stem_mdx23c_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'both',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'mdx23c_8s',
        title: '🔥 MDX23C 8-Step High-Precision',
        description: 'Глубокая многошаговая фильтрация бэк-вокала',
        params: { shifts: 1, overlap: 0.25, stems: 'both', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'hp_karaoke_uvr',
    name: '5_HP Karaoke UVR',
    title: '5_HP Karaoke UVR',
    filename: '5_HP-Karaoke-UVR.pth',
    category: 'separation',
    description: 'Специализированный алгоритм извлечения чистого минуса и караоке.',
    size_mb: 60.5,
    recommended_for: 'Создание качественной фонограммы без остатков бэк-вокала',
    urls: [
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/5_HP-Karaoke-UVR.pth',
      'https://huggingface.co/comsharp/UVR_resources/resolve/main/models/VR_Arch/5_HP-Karaoke-UVR.pth'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'pth',
    engineArchitecture: 'VR Architecture High-Pass Karaoke',
    defaultPrefix: 'stem_karaoke_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'instrumental_only',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'karaoke_hp',
        title: '🎤 5_HP Караоке & Фонограмма',
        description: 'Чистое удаление голоса для получения качественной фонограммы',
        params: { shifts: 1, overlap: 0.25, stems: 'instrumental_only', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'mel_band_roformer_vocals',
    name: 'Mel-Band Roformer Vocals',
    title: 'Mel-Band Roformer Vocals (SOTA)',
    filename: 'mel_band_roformer_vocals_fv2.ckpt',
    category: 'separation',
    description: 'SOTA модель нейро-сепарации нового поколения. Максимальный SNR и натуральный верхний диапазон.',
    size_mb: 182.0,
    recommended_for: 'Профессиональный студийный мастеринг и бескомпромиссная чистота голоса',
    urls: [
      'https://huggingface.co/KimberleyJSN/melbandroformer/resolve/main/MelBandRoformer.ckpt',
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/model_mel_band_roformer_ep_3005_sdr_11.4360.ckpt'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'ckpt',
    engineArchitecture: 'Mel-Scale Band Transformer + Rotary Position Embedding',
    defaultPrefix: 'stem_roformer_mel_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'both',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'roformer_sota',
        title: '👑 Mel-Band Roformer SOTA Pure Vocals',
        description: 'Бескомпромиссная чистота голоса и максимальный SNR',
        params: { shifts: 1, overlap: 0.25, stems: 'both', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'bs_roformer_viperx',
    name: 'BS-Roformer Viperx 1297',
    title: 'BS-Roformer Viperx 1297',
    filename: 'aufr33_jarredou_BS_Roformer.ckpt',
    category: 'separation',
    description: 'Улучшенная архитектура Roformer с оптимизацией фазового отклика.',
    size_mb: 171.5,
    recommended_for: 'Кинематографические миксы с объемной звуковой сценой',
    urls: [
      'https://huggingface.co/anvuew/BS-RoFormer/resolve/main/bs_roformer_anvuew_sdr_12.45.ckpt',
      'https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/model_bs_roformer_ep_317_sdr_12.9755.ckpt'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'ckpt',
    engineArchitecture: 'Band-Split RoFormer (SDR 12.97)',
    defaultPrefix: 'stem_bs_roformer_',
    icon: 'Layers',
    defaultParams: {
      shifts: 1,
      overlap: 0.25,
      stems: 'both',
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'bs_roformer_cinema',
        title: '🎬 BS-Roformer Viperx Кинематографический',
        description: 'Оптимизированный фазовый отклик для объемных сцен фильма',
        params: { shifts: 1, overlap: 0.25, stems: 'both', autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'voicefixer_fe',
    name: 'VoiceFixer Harmonic Restorer',
    title: 'VoiceFixer Harmonic Restorer (Восстановление гармоник)',
    filename: 'vf.ckpt',
    category: 'vocal_match',
    description: 'Восстановление потерянных высоких частот (air-band), выравнивание формант и динамическая сатурация вокала.',
    size_mb: 112.0,
    recommended_for: 'Придание вокалу дорогого студийного «лампового» блеска перед сведением',
    urls: [
      'https://huggingface.co/cqchangm/voicefixer/resolve/main/vf.ckpt'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'ckpt',
    engineArchitecture: 'VoiceFixer Neural Harmonic Synthesizer',
    defaultPrefix: 'vfix_',
    icon: 'Sparkles',
    defaultParams: {
      airBandBoostDb: 3.5,
      harmonicSaturation: 0.45,
      formantClarity: 0.65,
      subBassPreservation: true,
      warmTubeEmulation: true,
      autoDownloadModel: true
    },
    presets: [
      {
        id: 'studio_air_shine',
        title: '✨ Студийный Air-блеск (+3.5 dB 12-16kHz, шелковый верх)',
        description: 'Открывает дыхание и воздушность микрофона, придавая коммерческий радио-блеск',
        params: { airBandBoostDb: 3.5, harmonicSaturation: 0.40, formantClarity: 0.70, subBassPreservation: true, warmTubeEmulation: true, autoDownloadModel: true }
      },
      {
        id: 'warm_tube_analog',
        title: '🔥 Теплый ламповый аналог (Мягкие четные гармоники)',
        description: 'Насыщает середину приятной аналоговой плотностью для плотных мужских и женских голосов',
        params: { airBandBoostDb: 2.0, harmonicSaturation: 0.65, formantClarity: 0.55, subBassPreservation: true, warmTubeEmulation: true, autoDownloadModel: true }
      },
      {
        id: 'presence_crisp',
        title: '🎙 Прорезающий микс (Максимальная читаемость согласных)',
        description: 'Вытягивает глухие и смазанные согласные в плотных звуковых сценах',
        params: { airBandBoostDb: 4.5, harmonicSaturation: 0.35, formantClarity: 0.85, subBassPreservation: true, warmTubeEmulation: false, autoDownloadModel: true }
      },
      {
        id: 'delicate_silk',
        title: '🪶 Деликатный шелк (Легкое освежение без жесткости)',
        description: 'Тонкая полировка для уже хорошо записанных студийных микрофонов',
        params: { airBandBoostDb: 1.8, harmonicSaturation: 0.25, formantClarity: 0.50, subBassPreservation: true, warmTubeEmulation: true, autoDownloadModel: true }
      }
    ]
  },
  {
    id: 'voicefixer_vocoder',
    name: 'VoiceFixer TFGAN Neural Vocoder',
    title: 'VoiceFixer TFGAN Neural Vocoder',
    filename: 'model.ckpt-1490000_trimed.pt',
    category: 'vocal_match',
    description: 'Нейросетевой вокодер TFGAN для синтеза 44.1kHz формы волны модели VoiceFixer.',
    size_mb: 130.0,
    urls: [
      'https://huggingface.co/cqchangm/voicefixer/resolve/main/model.ckpt-1490000_trimed.pt'
    ],
    is_installed: false,
    installed_bytes: null,
    local_path: null,
    format: 'pt',
    engineArchitecture: 'TFGAN Vocoder'
  },
  {
    id: 'silence_gate',
    category: 'cleaning',
    defaultPrefix: 'gate_',
    title: 'Детекция и гейт тишины',
    description: 'Отсекает фоновый шум микрофона, дыхание и шипение в паузах между фразами (Noise Gate), сохраняя тайминг синхронизации.',
    icon: 'Radio',
    defaultParams: {
      thresholdDb: -45.0,
      rangeDb: -80.0,
      attackMs: 10,
      releaseMs: 160,
      detectionMode: 'rms'
    },
    presets: [
      {
        id: 'studio_soft',
        title: '🎙 Стандартная студия (Мягкий гейт)',
        description: 'Естественное и плавное затухание для подготовленных студийных помещений',
        params: { thresholdDb: -45.0, rangeDb: -80.0, attackMs: 10, releaseMs: 160, detectionMode: 'rms' }
      },
      {
        id: 'home_aggro',
        title: '🏠 Домашняя комната (Глубокое отсечение шума)',
        description: 'Быстрое глушение кулеров ПК, шума улицы и отражений стен в паузах',
        params: { thresholdDb: -36.0, rangeDb: -90.0, attackMs: 5, releaseMs: 120, detectionMode: 'peak' }
      },
      {
        id: 'sensitive_mic',
        title: '🤫 Чувствительный микрофон (Плавный спад)',
        description: 'Предотвращает щелчки и резкие обрывы тихих согласных и шепота',
        params: { thresholdDb: -50.0, rangeDb: -65.0, attackMs: 15, releaseMs: 260, detectionMode: 'rms' }
      },
      {
        id: 'fast_speech',
        title: '⚡ Быстрый экшен-гейт (Динамичные диалоги)',
        description: 'Мгновенное открытие и закрытие для быстрой скороговорки и криков',
        params: { thresholdDb: -40.0, rangeDb: -85.0, attackMs: 3, releaseMs: 90, detectionMode: 'peak' }
      }
    ]
  },
  {
    id: 'phrase_norm',
    category: 'loudness',
    defaultPrefix: 'norm_',
    title: 'Нормализация речевых фраз',
    description: 'Поканально выравнивает громкость каждой дорожки/фразы даббера по стандарту вещания EBU R128 (-16 LUFS) или пикам.',
    icon: 'Volume2',
    defaultParams: {
      mode: 'loudnorm',
      targetLufs: -16.0,
      truePeak: -1.0,
      loudnessRange: 11.0,
      maxGainDb: 12.0,
      dualMono: true
    },
    presets: [
      {
        id: 'streaming_standard',
        title: '📺 Онлайн-кинотеатры (EBU R128 -16 LUFS)',
        description: 'Золотой стандарт громкости для сериалов и аниме (Кинопоиск, Crunchyroll)',
        params: { mode: 'loudnorm', targetLufs: -16.0, truePeak: -1.0, loudnessRange: 11.0, maxGainDb: 12.0, dualMono: true }
      },
      {
        id: 'loud_web',
        title: '📢 Плотный веб-релиз (YouTube / VK -14 LUFS)',
        description: 'Повышенная громкость для прослушивания через динамики смартфонов и ноутбуков',
        params: { mode: 'loudnorm', targetLufs: -14.0, truePeak: -0.8, loudnessRange: 9.0, maxGainDb: 15.0, dualMono: true }
      },
      {
        id: 'cinema_wide',
        title: '🎭 Кинематографичный дубляж (Широкая динамика -18 LUFS)',
        description: 'Максимум выразительности: шепот остается тихим, крики звучат масштабно',
        params: { mode: 'loudnorm', targetLufs: -18.0, truePeak: -1.5, loudnessRange: 14.0, maxGainDb: 9.0, dualMono: true }
      },
      {
        id: 'dyn_leveler',
        title: '🌊 Динамический левелер (DynAudNorm для скачков громкости)',
        description: 'Автоматически подтягивает слишком тихие фразы и сглаживает пики',
        params: { mode: 'dynaudnorm', targetLufs: -15.0, truePeak: -1.0, loudnessRange: 10.0, maxGainDb: 16.0, dualMono: true }
      },
      {
        id: 'pyloudnorm_ebu23',
        title: '📊 EBU R128 pyloudnorm (-23 LUFS)',
        description: 'Прецизионный открытый алгоритм pyloudnorm для эталонного ТВ/кино баланса',
        params: { mode: 'pyloudnorm', targetLufs: -23.0, truePeak: -1.0, loudnessRange: 11.0, maxGainDb: 12.0, dualMono: true }
      }
    ]
  },
  {
    id: 'stage_loudness_norm',
    category: 'loudness',
    defaultPrefix: 'ebunorm_',
    title: 'EBU R128 Автобаланс Громкости (pyloudnorm)',
    description: 'Прецизионная поканальная и мастер-нормализация интегрированной громкости по стандарту EBU R128 (-23 LUFS / -16 LUFS) с True Peak лимитированием через pyloudnorm.',
    icon: 'BarChart2',
    defaultParams: {
      targetLufs: -23.0,
      truePeak: -1.0,
      modeType: 'track'
    },
    presets: [
      {
        id: 'tv_broadcast_23lufs',
        title: '📺 ТВ / Кино вещание (EBU R128 -23 LUFS)',
        description: 'Классический евростандарт EBU R128 (-23.0 LUFS, -1.0 dBTP)',
        params: { targetLufs: -23.0, truePeak: -1.0, modeType: 'track' }
      },
      {
        id: 'web_youtube_16lufs',
        title: '🌐 Web / YouTube (-16 LUFS)',
        description: 'Стандарт для онлайн-платформ и аниме-стриминга (-16.0 LUFS, -1.0 dBTP)',
        params: { targetLufs: -16.0, truePeak: -1.0, modeType: 'track' }
      },
      {
        id: 'master_bus_23lufs',
        title: '🎛️ Финальный Мастер (-23 LUFS Master)',
        description: 'Мастер-баланс суммарного микса с ограничением True Peak',
        params: { targetLufs: -23.0, truePeak: -1.0, modeType: 'master' }
      }
    ]
  },
  {
    id: 'deesser',
    category: 'cleaning',
    defaultPrefix: 'deess_',
    title: 'Деэссер (Смягчение сибилянтов)',
    description: 'Подавляет резкие шипящие и свистящие звуки (С, З, Щ, Ц) в речевых дорожках дабберов.',
    icon: 'ShieldCheck',
    defaultParams: {
      frequencyHz: 6200,
      intensity: 3.5,
      maxReduction: 0.5
    },
    presets: [
      {
        id: 'female_voice',
        title: '👩 Женский голос (Высокие сибилянты 6.8 kHz)',
        description: 'Точечное подавление свистящих обертонов женского тембра без глухоты',
        params: { frequencyHz: 6800, intensity: 3.5, maxReduction: 0.5 }
      },
      {
        id: 'male_voice',
        title: '👨 Мужской голос (Средние сибилянты 5.5 kHz)',
        description: 'Убирает резкое цыканье и шипение в баритоне и теноре',
        params: { frequencyHz: 5500, intensity: 3.0, maxReduction: 0.45 }
      },
      {
        id: 'bright_mic_heavy',
        title: '🔪 Яркий конденсаторный микрофон (Глубокое подавление)',
        description: 'Для микрофонов с завышенным верхом, режущим слух на буквах С и Щ',
        params: { frequencyHz: 6200, intensity: 5.2, maxReduction: 0.7 }
      },
      {
        id: 'natural_gentle',
        title: '🍃 Естественное деликатное сглаживание',
        description: 'Легкое округление транзиентов без потери воздушности звука',
        params: { frequencyHz: 7200, intensity: 2.0, maxReduction: 0.35 }
      }
    ]
  },
  {
    id: 'airwindows_restore',
    category: 'cleaning',
    defaultPrefix: 'aw_restore_',
    title: 'Airwindows DSP Restoration (De-plosive + De-Spiff + Mouth De-click)',
    description: 'Набор нативных плагинов Airwindows (DeEss, Pop, Slew3): устраняет сибилянты без потери воздуха, гасит задувания микрофона и высокочастотный треск слюны.',
    icon: 'ShieldCheck',
    defaultParams: {
      deessIntensity: 0.50,
      popIntensity: 0.50,
      slewIntensity: 0.40
    },
    presets: [
      {
        id: 'aw_clean_broadcast',
        title: '🎙 Студийная реставрация Airwindows (De-Esser + Pop + Mouth De-Click)',
        description: 'Прозрачная очистка шипения, задуваний П/Б и щелчков слюны без замыливания верхов',
        params: { deessIntensity: 0.50, popIntensity: 0.50, slewIntensity: 0.40 }
      },
      {
        id: 'aw_heavy_deess',
        title: '🔪 Глубокое подавление свиста (Airwindows DeEss & Slew3)',
        description: 'Для ярких конденсаторных микрофонов с резкими свистящими С/З/Ц',
        params: { deessIntensity: 0.80, popIntensity: 0.60, slewIntensity: 0.50 }
      },
      {
        id: 'aw_de_pop_focus',
        title: '💨 Подавление задуваний и плевков (Airwindows Pop Focus)',
        description: 'Гасит перегрузки капсюля от взрывных согласных П и Б',
        params: { deessIntensity: 0.35, popIntensity: 0.85, slewIntensity: 0.30 }
      }
    ]
  },
  {
    id: 'airwindows_saturate',
    category: 'dynamics',
    defaultPrefix: 'aw_saturate_',
    title: 'Airwindows VoiceTrick & Density (Гармоническое уплотнение)',
    description: 'Гармоническое уплотнение и аналоговая сатурация Airwindows (VoiceTrick / Density) для прозрачной читаемости в миксе.',
    icon: 'Sparkles',
    defaultParams: {
      densityDrive: 0.40
    },
    presets: [
      {
        id: 'aw_warm_tape_density',
        title: '🔥 Аналоговое уплотнение Airwindows (Density Saturation)',
        description: 'Мягкое подмешивание четных гармоник для плотности и объема в миксе',
        params: { densityDrive: 0.40 }
      },
      {
        id: 'aw_voicetrick_punch',
        title: '🎙 VoiceTrick Punch (Прорезающий характер)',
        description: 'Уплотнение голосового формантного спектра для прорезания плотной музыки',
        params: { densityDrive: 0.65 }
      }
    ]
  },
  {
    id: 'airwindows_dsp',
    category: 'mastering',
    defaultPrefix: 'aw_master_',
    title: 'Airwindows DSP Suite (Полный реставрационный и сатурирующий рэк)',
    description: 'Единый комплексный рэк плагинов Airwindows: De-Plosive, De-Esser, Slew De-Click и Density Saturation.',
    icon: 'Sliders',
    defaultParams: {
      deessIntensity: 0.50,
      popIntensity: 0.50,
      slewIntensity: 0.40,
      densityDrive: 0.40
    },
    presets: [
      {
        id: 'aw_full_master_suite',
        title: '👑 Airwindows Complete Voice Strip',
        description: 'Полный комплекс реставрации и уплотнения речи для идеального дубляжа',
        params: { deessIntensity: 0.50, popIntensity: 0.50, slewIntensity: 0.40, densityDrive: 0.40 }
      }
    ]
  },
  {
    id: 'vocal_eq',
    category: 'equalization',
    defaultPrefix: 'eq_',
    title: 'Эквализация голоса (High-Pass & Presence)',
    description: 'Срезает низкочастотный гул (High-Pass 80Hz) и добавляет читаемость в диапазоне 3.2kHz.',
    icon: 'Sliders',
    defaultParams: {
      lowCutHz: 85,
      lowCutSlope: '12dB/oct',
      bodyGainDb: 0.5,
      boxCutGainDb: -1.5,
      presenceHz: 3200,
      presenceGainDb: 2.0,
      airGainDb: 1.5
    },
    presets: [
      {
        id: 'clarity_voiceover',
        title: '✨ Четкий закадр (Чистый низ + Разборчивость)',
        description: 'Идеальная разборчивость текста поверх фоновой японской речи и музыки',
        params: { lowCutHz: 85, lowCutSlope: '12dB/oct', bodyGainDb: 0.5, boxCutGainDb: -1.5, presenceHz: 3200, presenceGainDb: 2.0, airGainDb: 1.5 }
      },
      {
        id: 'warm_baritone',
        title: '🎙 Теплый радио-баритон (Весомый и плотный)',
        description: 'Подчеркивает благородный бархатный низ и тело мужского голоса',
        params: { lowCutHz: 70, lowCutSlope: '12dB/oct', bodyGainDb: 2.5, boxCutGainDb: -2.0, presenceHz: 2800, presenceGainDb: 1.5, airGainDb: 1.0 }
      },
      {
        id: 'anime_bright',
        title: '🌸 Звонкий аниме-тембр (Прорезной звук)',
        description: 'Открытый, светлый и эмоциональный тон для персонажей подростков',
        params: { lowCutHz: 105, lowCutSlope: '24dB/oct', bodyGainDb: -1.0, boxCutGainDb: -2.5, presenceHz: 3600, presenceGainDb: 3.0, airGainDb: 2.5 }
      },
      {
        id: 'clean_mud',
        title: '🧹 Очистка от бубнения и комнатной грязи',
        description: 'Глубокий срез низкого гула и вырез коробочных резонансов помещения 500 Hz',
        params: { lowCutHz: 120, lowCutSlope: '24dB/oct', bodyGainDb: -2.0, boxCutGainDb: -4.0, presenceHz: 3000, presenceGainDb: 1.5, airGainDb: 0.5 }
      }
    ]
  },
  {
    id: 'glue_compress',
    category: 'dynamics',
    defaultPrefix: 'glue_',
    title: 'Компрессия и склейка голосов',
    description: 'Объединяет дорожки всех дабберов в монолитный вокальный микс через шинный компрессор (Glue Compressor & Limiter).',
    icon: 'Layers',
    defaultParams: {
      thresholdDb: -18.0,
      ratio: 3.0,
      attackMs: 20,
      releaseMs: 250,
      kneeDb: 3.5,
      makeupDb: 2.0,
      peakLimitDb: -1.0
    },
    presets: [
      {
        id: 'gentle_glue',
        title: '🤝 Мягкая склейка (Незаметное сглаживание баланса)',
        description: 'Бережно сшивает разные микрофоны без эффекта накачки',
        params: { thresholdDb: -18.0, ratio: 2.5, attackMs: 30, releaseMs: 280, kneeDb: 4.0, makeupDb: 1.5, peakLimitDb: -1.0 }
      },
      {
        id: 'shonen_action',
        title: '🥋 Плотный сёнэн / Экшен (Четкий ровный уровень)',
        description: 'Быстрый контроль криков и эмоциональных всплесков в битвах',
        params: { thresholdDb: -22.0, ratio: 4.0, attackMs: 15, releaseMs: 180, kneeDb: 2.5, makeupDb: 3.5, peakLimitDb: -0.8 }
      },
      {
        id: 'drama_gentle',
        title: '🎭 Драматический дубляж (Сохранение полутонов)',
        description: 'Широкое колено и медленная атака для глубоких разговорных сцен',
        params: { thresholdDb: -15.0, ratio: 2.0, attackMs: 45, releaseMs: 350, kneeDb: 6.0, makeupDb: 1.0, peakLimitDb: -1.2 }
      },
      {
        id: 'solid_brick',
        title: '🧱 Монолитный микс (Одинаковая подача всех дабберов)',
        description: 'Максимально плотно усаживает разные голоса в одну плоскость звука',
        params: { thresholdDb: -24.0, ratio: 5.5, attackMs: 10, releaseMs: 140, kneeDb: 2.0, makeupDb: 4.5, peakLimitDb: -0.5 }
      }
    ]
  },
  {
    id: 'ducking',
    category: 'balance',
    defaultPrefix: 'ducking_',
    title: 'Сайдчейн-даккинг оригинального звука',
    description: 'Автоматически приглушает оригинальный звук видео во время речи дабберов и восстанавливает в паузах.',
    icon: 'Music',
    defaultParams: {
      duckingAmountDb: -14.0,
      attackMs: 40,
      releaseMs: 320,
      threshold: 0.08,
      filterMusicOnly: false
    },
    presets: [
      {
        id: 'classic_voiceover',
        title: '🎬 Классический закадр (Фон слышен, но не мешает)',
        description: 'Японская речь и музыка слышны на фоне, русская озвучка читается на 100%',
        params: { duckingAmountDb: -14.0, attackMs: 40, releaseMs: 350, threshold: 0.08, filterMusicOnly: false }
      },
      {
        id: 'deep_focus',
        title: '🎧 Глубокий даккинг (Максимальный акцент на русском голосе)',
        description: 'Оригинальный звук сильно отступает назад во время реплик',
        params: { duckingAmountDb: -18.0, attackMs: 25, releaseMs: 420, threshold: 0.05, filterMusicOnly: false }
      },
      {
        id: 'musical_smooth',
        title: '🎵 Музыкальный даккинг (Плавные и незаметные переходы)',
        description: 'Медленная атака и релиз без резких скачков громкости в ост-треках',
        params: { duckingAmountDb: -10.0, attackMs: 70, releaseMs: 500, threshold: 0.10, filterMusicOnly: true }
      },
      {
        id: 'rapid_dialog',
        title: '⚡ Быстрый диалоговый даккинг (Для частых коротких реплик)',
        description: 'Моментальное реагирование на короткие междометия и реплики',
        params: { duckingAmountDb: -13.0, attackMs: 20, releaseMs: 220, threshold: 0.07, filterMusicOnly: false }
      }
    ]
  },
  {
    id: 'master_audio_mix',
    category: 'mastering',
    defaultPrefix: 'master_mix_',
    title: 'Мастер-микс аудио (Голос + Фон)',
    description: 'Сводит склеенный голос и приглушенный оригинальный звук видео в готовый стерео мастер-аудиофайл.',
    icon: 'Headphones',
    defaultParams: {
      voiceVolume: 1.0,
      bgVolume: 0.85,
      stereoWidth: 1.15,
      limiterCeilingDb: -0.5,
      limiterReleaseMs: 40
    },
    presets: [
      {
        id: 'balanced_center',
        title: '🏆 Сбалансированный мастер (Голос в центре, фон по бокам)',
        description: 'Идеальное пространственное разделение: вокал по центру, музыка широко в стерео',
        params: { voiceVolume: 1.0, bgVolume: 0.85, stereoWidth: 1.15, limiterCeilingDb: -0.5, limiterReleaseMs: 40 }
      },
      {
        id: 'voice_forward',
        title: '🗣 Акцент на озвучке (Громкий разборчивый дубляж)',
        description: 'Выдвигает голоса дабберов на первый план, идеален для шумного транспорта',
        params: { voiceVolume: 1.15, bgVolume: 0.70, stereoWidth: 1.25, limiterCeilingDb: -0.3, limiterReleaseMs: 30 }
      },
      {
        id: 'cinema_full',
        title: '🍿 Кинотеатральный баланс (Мощные эффекты и естественный закадр)',
        description: 'Сохраняет плотность взрывов, музыки и оригинальных звуков сериала',
        params: { voiceVolume: 0.95, bgVolume: 0.95, stereoWidth: 1.05, limiterCeilingDb: -0.8, limiterReleaseMs: 50 }
      },
      {
        id: 'headphone_safe',
        title: '📱 Для мобильных устройств и наушников (Без искажений)',
        description: 'Защищенный лимитером микс без клиппинга на любых встроенных динамиках',
        params: { voiceVolume: 1.10, bgVolume: 0.75, stereoWidth: 1.10, limiterCeilingDb: -0.2, limiterReleaseMs: 25 }
      }
    ]
  },
  {
    id: 'video_mux',
    category: 'export',
    defaultPrefix: 'video_mux_',
    title: 'Сведение видео (Final Video Mux)',
    description: 'Вшивание готового сведенного мастер-аудио в видеоряд серии через мгновенное потоковое копирование без потери качества.',
    icon: 'Film',
    defaultParams: {
      videoCodec: 'copy',
      audioBitrate: '320k',
      fastStart: true,
      crf: 18
    },
    presets: [
      {
        id: 'instant_copy_320k',
        title: '⚡ Мгновенная сборка без потерь (Stream Copy 320k AAC)',
        description: 'Видеоряд не пережимается (0% потерь качества, рендер за 3-5 секунд)',
        params: { videoCodec: 'copy', audioBitrate: '320k', fastStart: true, crf: 18 }
      },
      {
        id: 'web_compatible_256k',
        title: '🌐 Максимальная совместимость (High Quality 256k Web-ready)',
        description: 'Стандартный контейнер MP4 со смещением moov-атома для онлайн-плееров',
        params: { videoCodec: 'copy', audioBitrate: '256k', fastStart: true, crf: 19 }
      },
      {
        id: 'flac_studio_lossless',
        title: '💎 Студийный мастер (Lossless FLAC аудио)',
        description: 'Аудио без сжатия с потерями для архива студии и монтажа',
        params: { videoCodec: 'copy', audioBitrate: 'flac', fastStart: false, crf: 17 }
      },
      {
        id: 'compact_social',
        title: '📦 Компактный размер для Telegram / соцсетей (192k AAC)',
        description: 'Экономия трафика при сохранении отличной разборчивости речи',
        params: { videoCodec: 'copy', audioBitrate: '192k', fastStart: true, crf: 20 }
      }
    ]
  },
  {
    id: 'de_plosive',
    category: 'cleaning',
    defaultPrefix: 'deplosive_',
    title: 'Подавление задувов и взрывных согласных (De-Plosive Pro)',
    description: 'Интеллектуальный Linkwitz-Riley LR4 фильтр для устранения плевков в микрофон (звуки «П», «Б», ветровые задувы).',
    icon: 'ShieldCheck',
    defaultParams: {
      thresholdDb: -24.0,
      frequencyLimitHz: 120,
      suppressionDepthDb: -18.0,
      recoveryMs: 35,
      wetDryPercent: 100
    },
    presets: [
      {
        id: 'standard_vocal',
        title: '🎙 Стандартный студийный поп-фильтр',
        description: 'Убирает характерные хлопки на согласных «П» и «Б»',
        params: { thresholdDb: -24.0, frequencyLimitHz: 120, suppressionDepthDb: -18.0, recoveryMs: 35, wetDryPercent: 100 }
      },
      {
        id: 'heavy_plosive',
        title: '💨 Глубокое подавление сильных задувов',
        description: 'Для записей близко к микрофону без физического поп-фильтра',
        params: { thresholdDb: -30.0, frequencyLimitHz: 160, suppressionDepthDb: -26.0, recoveryMs: 45, wetDryPercent: 100 }
      }
    ]
  },
  {
    id: 'vocal_thickener',
    category: 'dynamics',
    defaultPrefix: 'thick_',
    title: 'Уплотнение голоса и ленточная сатурация (Vocal Thickener)',
    description: 'Синтезирует четные субгармоники Чебышёва для плотности тела голоса и добавляет благородный аналоговый тон.',
    icon: 'Sparkles',
    defaultParams: {
      bodyDrivePercent: 50,
      presenceClarityPercent: 40,
      tapeDensityPercent: 45,
      mixPercent: 100
    },
    presets: [
      {
        id: 'radio_warmth',
        title: '📻 Теплый ламповый тембр',
        description: 'Добавляет объем и бархатистость нижней середине',
        params: { bodyDrivePercent: 60, presenceClarityPercent: 35, tapeDensityPercent: 50, mixPercent: 100 }
      },
      {
        id: 'anime_presence',
        title: '✨ Яркое присутствие на первом плане',
        description: 'Плотный, пробивной и четкий вокал сквозь громкий фоновый саундтрек',
        params: { bodyDrivePercent: 45, presenceClarityPercent: 65, tapeDensityPercent: 40, mixPercent: 100 }
      }
    ]
  },
  {
    id: 'spectral_dereverb_lite',
    category: 'cleaning',
    defaultPrefix: 'dereverb_',
    title: 'Спектральное устранение комнатного эха (Spectral De-Reverb)',
    description: '16-полосный DSP анализ затухания диффузной энергии (EDR) с защитой согласных и артикуляции.',
    icon: 'Radio',
    defaultParams: {
      reductionDb: -9.0,
      decayTimeEstMs: 350.0,
      clarityPercent: 70.0,
      mixPercent: 100.0
    },
    presets: [
      {
        id: 'small_room',
        title: '🏠 Жилая комната (Короткие отражения)',
        description: 'Устраняет коробочный призвук необработанной комнаты',
        params: { reductionDb: -8.0, decayTimeEstMs: 250.0, clarityPercent: 75.0, mixPercent: 100.0 }
      },
      {
        id: 'hall_reverb',
        title: '🏛 Большой зал (Длинные хвосты эха)',
        description: 'Глубокое подавление длинного реверберационного шлейфа',
        params: { reductionDb: -14.0, decayTimeEstMs: 550.0, clarityPercent: 80.0, mixPercent: 100.0 }
      }
    ]
  },
  {
    id: 'headroom_recovery',
    category: 'dynamics',
    defaultPrefix: 'headroom_',
    title: 'Разгон громкости и True-Peak защита (Headroom Recovery)',
    description: 'Безопасный разгон тихих записей до целевого пикового запаса громкости с lookahead-лимитером.',
    icon: 'Activity',
    defaultParams: {
      targetPeakDb: -6.0,
      maxBoostDb: 36.0,
      manualGainDb: 0.0,
      autoHeadroom: true,
      lookaheadMs: 3.0,
      mixPercent: 100
    },
    presets: [
      {
        id: 'safe_boost',
        title: '🎯 Авто-подгонка к -6 dBFS Peak',
        description: 'Оптимальный запас по громкости для последующей студийной обработки',
        params: { targetPeakDb: -6.0, maxBoostDb: 30.0, manualGainDb: 0.0, autoHeadroom: true, lookaheadMs: 3.0, mixPercent: 100 }
      }
    ]
  },
  {
    id: 'speech_leveler',
    category: 'dynamics',
    defaultPrefix: 'leveler_',
    title: 'Двухступенчатый выравниватель речи (Speech Leveler Pro)',
    description: 'Плавный RMS авто-фейдер пауз и быстрый soft-knee лимитер всплесков для идеально ровного диалога.',
    icon: 'Sliders',
    defaultParams: {
      targetLevelDb: -18.0,
      levelingSpeedMs: 300.0,
      maxBoostDb: 12.0,
      maxCutDb: -18.0,
      silenceGateDb: -45.0,
      peakCeilingDb: -2.0,
      mixPercent: 100
    },
    presets: [
      {
        id: 'dialog_level',
        title: '🎙 Студийный диалоговый левелер',
        description: 'Выравнивает разницу между шепотом и криком в репликах',
        params: { targetLevelDb: -18.0, levelingSpeedMs: 300.0, maxBoostDb: 12.0, maxCutDb: -18.0, silenceGateDb: -45.0, peakCeilingDb: -2.0, mixPercent: 100 }
      }
    ]
  },
  {
    id: 'voice_eq',
    category: 'equalization',
    defaultPrefix: 'eq_',
    title: 'Вокальный эквалайзер Pedalboard (Highpass + Presence)',
    description: 'Студийный фильтр Spotify Pedalboard: срез низкочастотного гула и задуваний микрофона + параметрический пик презенса 2.5–4.5 кГц + срез ультравысокого шипения.',
    icon: 'Sliders',
    defaultParams: {
      eqHighpass: 80,
      eqPresenceFreq: 3200,
      eqPresenceGain: 2.5,
      eqLowpass: 18000
    },
    presets: [
      {
        id: 'male_dense',
        title: '🎙 Мужской голос (плотный)',
        description: 'Плотный бархатный низ и разборчивость на 2.8 кГц',
        params: { eqHighpass: 75, eqPresenceFreq: 2800, eqPresenceGain: 2.0, eqLowpass: 17500 }
      },
      {
        id: 'female_clean',
        title: '✨ Женский голос (чистый)',
        description: 'Чистый прозрачный верх и подъем читаемости на 3.6 кГц',
        params: { eqHighpass: 110, eqPresenceFreq: 3600, eqPresenceGain: 3.0, eqLowpass: 19000 }
      },
      {
        id: 'whisper_room',
        title: '🤫 Шепот / комната',
        description: 'Подъем тихих формант речи на 4.2 кГц с надежным Highpass срезом',
        params: { eqHighpass: 95, eqPresenceFreq: 4200, eqPresenceGain: 3.5, eqLowpass: 16000 }
      },
      {
        id: 'action_dub',
        title: '💥 Агрессивный дубляж (экшн)',
        description: 'Прорезной презенс +4.0 dB для битв и громких спецэффектов',
        params: { eqHighpass: 85, eqPresenceFreq: 3200, eqPresenceGain: 4.0, eqLowpass: 18000 }
      }
    ]
  },
  {
    id: 'voice_compressor',
    category: 'dynamics',
    defaultPrefix: 'comp_',
    title: 'Вокальный компрессор Pedalboard (Threshold, Ratio, Attack/Release)',
    description: 'Высокоточный компрессор Spotify Pedalboard для выравнивания динамики речи, усадки голоса в микс и контроля всплесков громкости.',
    icon: 'Layers',
    defaultParams: {
      compThresholdDb: -18.0,
      compRatio: 3.5,
      compAttackMs: 15.0,
      compReleaseMs: 120.0
    },
    presets: [
      {
        id: 'comp_male',
        title: '🎙 Мужской голос (плотный)',
        description: 'Контроль динамики с ratio 4:1 и мягким релизом 150мс',
        params: { compThresholdDb: -20.0, compRatio: 4.0, compAttackMs: 20.0, compReleaseMs: 150.0 }
      },
      {
        id: 'comp_female',
        title: '✨ Женский голос (чистый)',
        description: 'Быстрая деликатная компрессия с сохранением дыхания',
        params: { compThresholdDb: -16.0, compRatio: 3.0, compAttackMs: 12.0, compReleaseMs: 100.0 }
      },
      {
        id: 'comp_whisper',
        title: '🤫 Шепот / комната',
        description: 'Глубокий захват тихих деталей с порогом -24 dB',
        params: { compThresholdDb: -24.0, compRatio: 2.8, compAttackMs: 10.0, compReleaseMs: 80.0 }
      },
      {
        id: 'comp_action',
        title: '💥 Агрессивный дубляж (экшн)',
        description: 'Жесткий контроль криков и динамики с ratio 5.5:1',
        params: { compThresholdDb: -22.0, compRatio: 5.5, compAttackMs: 8.0, compReleaseMs: 90.0 }
      }
    ]
  },
  {
    id: 'voice_deesser',
    category: 'cleaning',
    defaultPrefix: 'deess_',
    title: 'Вокальный де-эссер / сатуратор Pedalboard',
    description: 'Сглаживание резких свистящих звуков «С/Ц/Щ» без замыливания звука и потери воздуха в речи.',
    icon: 'ShieldCheck',
    defaultParams: {
      deesserFreqHz: 6500,
      deesserAmount: 0.60
    },
    presets: [
      {
        id: 'deess_gentle',
        title: '🍃 Мягкое сглаживание',
        description: 'Естественное подавление свистящих на 6.8 кГц',
        params: { deesserFreqHz: 6800, deesserAmount: 0.45 }
      },
      {
        id: 'deess_heavy',
        title: '🛡 Глубокое подавление сибилянтов',
        description: 'Для ярких микрофонов с акцентированным цоканьем',
        params: { deesserFreqHz: 6200, deesserAmount: 0.80 }
      },
      {
        id: 'deess_female',
        title: '✨ Женский звонкий тембр',
        description: 'Точечный вырез свистящих на 7.2 кГц',
        params: { deesserFreqHz: 7200, deesserAmount: 0.65 }
      }
    ]
  },
  {
    id: 'voice_reverb',
    category: 'effects',
    defaultPrefix: 'reverb_',
    title: 'Пространственный ревербератор Pedalboard (Room Reverb)',
    description: 'Добавление реалистичного объема и студийной дикторской комнаты (Room size, Damping, Wet/Dry).',
    icon: 'Waves',
    defaultParams: {
      reverbRoomSize: 0.12,
      reverbDamping: 0.5,
      reverbWet: 0.06,
      reverbDry: 0.94
    },
    presets: [
      {
        id: 'reverb_booth',
        title: '🎙 Студийная дикторская кабина',
        description: 'Минимальный объем (4% Wet) для естественной посадки голоса',
        params: { reverbRoomSize: 0.08, reverbDamping: 0.6, reverbWet: 0.04, reverbDry: 0.96 }
      },
      {
        id: 'reverb_room',
        title: '🏠 Жилая комната (реализм)',
        description: 'Естественная комнатная акустика для реалистичных сцен',
        params: { reverbRoomSize: 0.18, reverbDamping: 0.45, reverbWet: 0.09, reverbDry: 0.91 }
      },
      {
        id: 'reverb_hall',
        title: '🏛 Просторный зал / Эхо',
        description: 'Объемное звучание для воспоминаний, снов и больших залов',
        params: { reverbRoomSize: 0.45, reverbDamping: 0.3, reverbWet: 0.22, reverbDry: 0.78 }
      }
    ]
  },
  {
    id: 'voice_limiter',
    category: 'mastering',
    defaultPrefix: 'limit_',
    title: 'Мастер-лимитер Pedalboard (Brickwall True-Peak)',
    description: 'Прецизионный Brickwall лимитер Spotify Pedalboard для защиты от цифрового клиппинга и безопасной накачки громкости.',
    icon: 'Maximize2',
    defaultParams: {
      limiterThresholdDb: -0.5,
      limiterReleaseMs: 40.0
    },
    presets: [
      {
        id: 'limit_broadcast',
        title: '📺 True-Peak Broadcast (-0.5 dBFS)',
        description: 'Стандарт стриминговых платформ и телетрансляций',
        params: { limiterThresholdDb: -0.5, limiterReleaseMs: 40.0 }
      },
      {
        id: 'limit_safe',
        title: '🛡 Web Safe (-1.0 dBFS)',
        description: 'Максимальная защита от искажений при сжатии в AAC/MP3',
        params: { limiterThresholdDb: -1.0, limiterReleaseMs: 50.0 }
      },
      {
        id: 'limit_action',
        title: '💥 Агрессивный срез пиков (-0.2 dBFS)',
        description: 'Плотная посадка голоса с быстрым релизом 25мс',
        params: { limiterThresholdDb: -0.2, limiterReleaseMs: 25.0 }
      }
    ]
  },
  {
    id: 'voice_master_strip',
    category: 'mastering',
    defaultPrefix: 'pedalboard_',
    title: 'Студийная полоса Spotify Pedalboard (EQ + Comp + DeEss + Reverb + Limiter)',
    description: 'Полная студийная DSP цепочка постобработки голоса: Highpass + Presence EQ + Компрессор + Де-эссер + Пространство + True-Peak Лимитер.',
    icon: 'Sparkles',
    defaultParams: {
      eqHighpass: 80,
      eqPresenceFreq: 3200,
      eqPresenceGain: 2.5,
      eqLowpass: 18000,
      compThresholdDb: -18.0,
      compRatio: 3.5,
      compAttackMs: 15.0,
      compReleaseMs: 120.0,
      deesserFreqHz: 6500,
      deesserAmount: 0.60,
      reverbRoomSize: 0.12,
      reverbDamping: 0.5,
      reverbWet: 0.06,
      reverbDry: 0.94,
      limiterThresholdDb: -0.5,
      limiterReleaseMs: 40.0
    },
    presets: [
      {
        id: 'strip_male',
        title: '🎙 Мужской голос (плотный)',
        description: 'Глубокий плотный низ, разборчивый презенс на 2.8 кГц и сбалансированная компрессия',
        params: {
          eqHighpass: 75, eqPresenceFreq: 2800, eqPresenceGain: 2.5, eqLowpass: 17500,
          compThresholdDb: -20.0, compRatio: 4.0, compAttackMs: 18.0, compReleaseMs: 140.0,
          deesserFreqHz: 6200, deesserAmount: 0.55,
          reverbRoomSize: 0.10, reverbDamping: 0.55, reverbWet: 0.05, reverbDry: 0.95,
          limiterThresholdDb: -0.5, limiterReleaseMs: 40.0
        }
      },
      {
        id: 'strip_female',
        title: '✨ Женский голос (чистый)',
        description: 'Хрустальный чистый верх, сглаживание сибилянтов на 7.0 кГц и прозрачная динамика',
        params: {
          eqHighpass: 110, eqPresenceFreq: 3600, eqPresenceGain: 3.0, eqLowpass: 19000,
          compThresholdDb: -17.0, compRatio: 3.2, compAttackMs: 12.0, compReleaseMs: 100.0,
          deesserFreqHz: 7000, deesserAmount: 0.70,
          reverbRoomSize: 0.12, reverbDamping: 0.50, reverbWet: 0.06, reverbDry: 0.94,
          limiterThresholdDb: -0.5, limiterReleaseMs: 35.0
        }
      },
      {
        id: 'strip_whisper',
        title: '🤫 Шепот / комната',
        description: 'Вытягивание тихих деталей, пространственная комната и защита от шумов',
        params: {
          eqHighpass: 95, eqPresenceFreq: 4000, eqPresenceGain: 3.5, eqLowpass: 16000,
          compThresholdDb: -25.0, compRatio: 2.8, compAttackMs: 10.0, compReleaseMs: 80.0,
          deesserFreqHz: 6800, deesserAmount: 0.50,
          reverbRoomSize: 0.22, reverbDamping: 0.45, reverbWet: 0.12, reverbDry: 0.88,
          limiterThresholdDb: -0.5, limiterReleaseMs: 45.0
        }
      },
      {
        id: 'strip_action',
        title: '💥 Агрессивный дубляж (экшн)',
        description: 'Максимальный напор, пробивной презенс +4 dB и жесткий контроль криков',
        params: {
          eqHighpass: 85, eqPresenceFreq: 3200, eqPresenceGain: 4.0, eqLowpass: 18000,
          compThresholdDb: -22.0, compRatio: 5.5, compAttackMs: 8.0, compReleaseMs: 90.0,
          deesserFreqHz: 6500, deesserAmount: 0.75,
          reverbRoomSize: 0.08, reverbDamping: 0.60, reverbWet: 0.04, reverbDry: 0.96,
          limiterThresholdDb: -0.3, limiterReleaseMs: 25.0
        }
      }
    ]
  },
  // ============================================================================
  // ВЫДЕЛЕННЫЕ МОДУЛИ ОБРАБОТКИ FFMPEG (БЕЗ СКРЫТЫХ ФОЛЛБЭКОВ)
  // ============================================================================
  {
    id: 'ffmpeg_timbre_eq',
    category: 'timbre',
    defaultPrefix: '01_ff_timbre_',
    title: 'FFmpeg: Многополосная калибровка АЧХ по эталону (Broadcast EQ)',
    description: 'Чистая аппаратная обработка FFmpeg: 5-полосный параметрический эквалайзер и срез суб-баса для приведения тембра голоса к студийным профилям без участия Python.',
    icon: 'Sliders',
    defaultParams: {
      matchIntensity: 75,
      targetProfile: 'studio_neutral',
      subBassCutoff: 75,
      airLimitDb: 3.0
    },
    presets: [
      {
        id: 'ff_timbre_neutral',
        title: '🎯 Студийный эталон (FFmpeg EQ)',
        description: 'Сбалансированная коррекция мутности 250 Гц и подъем разборчивости 3.2 кГц',
        params: { matchIntensity: 75, targetProfile: 'studio_neutral', subBassCutoff: 75, airLimitDb: 3.0 }
      },
      {
        id: 'ff_timbre_warm',
        title: '📻 Тёплый бродкаст (FFmpeg EQ)',
        description: 'Уплотнение нижней середины 160 Гц и мягкий верх',
        params: { matchIntensity: 75, targetProfile: 'warm_broadcast', subBassCutoff: 70, airLimitDb: 2.0 }
      },
      {
        id: 'ff_timbre_crisp',
        title: '✨ Яркий аниме-презенс (FFmpeg EQ)',
        description: 'Акцент на 1.8–3.8 кГц и открытый верх 11 кГц',
        params: { matchIntensity: 80, targetProfile: 'crisp_anime', subBassCutoff: 85, airLimitDb: 3.5 }
      }
    ]
  },
  {
    id: 'ffmpeg_denoise',
    category: 'denoise',
    defaultPrefix: '01_ff_denoise_',
    title: 'FFmpeg: Спектральное Шумоподавление (afftdn + Formant EQ)',
    description: 'Прямой спектральный шумодав FFmpeg (afftdn) с сохранением голосовых формант и регулировкой подмешивания Dry/Wet.',
    icon: 'ShieldCheck',
    defaultParams: {
      noiseReductionDb: 18.0,
      noiseFloorDb: -52.0,
      sensitivity: 5.0,
      wetDryBlend: 95.0,
      preserveVoiceFormants: true,
      noiseTraining: false
    },
    presets: [
      {
        id: 'ff_denoise_gentle',
        title: '🍃 Бережная чистка (FFmpeg afftdn)',
        description: 'Мягкое удаление фонового шипения без искажения тембра',
        params: { noiseReductionDb: 12.0, noiseFloorDb: -55.0, sensitivity: 4.0, wetDryBlend: 90.0, preserveVoiceFormants: true, noiseTraining: false }
      },
      {
        id: 'ff_denoise_strong',
        title: '🛡️ Глубокое подавление шума (FFmpeg afftdn)',
        description: 'Интенсивная очистка шумных домашних записей с автозахватом профиля шума',
        params: { noiseReductionDb: 24.0, noiseFloorDb: -48.0, sensitivity: 7.5, wetDryBlend: 100.0, preserveVoiceFormants: true, noiseTraining: true }
      }
    ]
  },
  {
    id: 'ffmpeg_deecho',
    category: 'denoise',
    defaultPrefix: '02_ff_deecho_',
    title: 'FFmpeg: Подавление Эха и Комнаты (afftdn + Notch EQ)',
    description: 'Подавление комнатных отражений и порхающего эха средствами FFmpeg (спектральный фильтр + вырез резонансов комнаты + сохранение тела голоса).',
    icon: 'Waves',
    defaultParams: {
      deechoReductionDb: 14.0,
      earlyReflectionsDecay: 0.70,
      sensitivity: 5.0,
      wetDryBlend: 85.0,
      preserveBodyFrequencies: true,
      noiseTraining: false
    },
    presets: [
      {
        id: 'ff_deecho_standard',
        title: '🏠 Стандартная сушка комнаты (FFmpeg)',
        description: 'Ослабление коробочных отражений и хвостов реверберации',
        params: { deechoReductionDb: 14.0, earlyReflectionsDecay: 0.70, sensitivity: 5.0, wetDryBlend: 85.0, preserveBodyFrequencies: true, noiseTraining: false }
      },
      {
        id: 'ff_deecho_tight',
        title: '🔇 Плотный сухой голос (FFmpeg)',
        description: 'Максимальное приглушение ранних отражений и гула помещения',
        params: { deechoReductionDb: 20.0, earlyReflectionsDecay: 0.90, sensitivity: 7.5, wetDryBlend: 95.0, preserveBodyFrequencies: true, noiseTraining: true }
      }
    ]
  },
  {
    id: 'ffmpeg_vocal_remover',
    category: 'separation',
    defaultPrefix: '01_ff_stem_',
    title: 'FFmpeg: Частотно-спектральное разделение оригинала (DSP M&E Filter)',
    description: 'Быстрое разделение оригинальной дорожки на вокальный диапазон и фонограмму (M&E) средствами фильтров FFmpeg без нейросетей.',
    icon: 'Scissors',
    defaultParams: {
      sensitivity: 5.0,
      marginDb: 1.5,
      postProcessThreshold: 0.20,
      instrumentalBlend: 100.0
    },
    presets: [
      {
        id: 'ff_sep_balanced',
        title: '⚖️ Сбалансированное приглушение вокала (FFmpeg)',
        description: 'Ослабление центральных речевых частот оригинала с сохранением эффектов',
        params: { sensitivity: 5.0, marginDb: 1.5, postProcessThreshold: 0.20, instrumentalBlend: 100.0 }
      },
      {
        id: 'ff_sep_deep',
        title: '🔪 Глубокий вырез речевого спектра (FFmpeg)',
        description: 'Максимальное подавление частот голоса 1–3.2 кГц в фонограмме',
        params: { sensitivity: 8.5, marginDb: 2.0, postProcessThreshold: 0.35, instrumentalBlend: 100.0 }
      }
    ]
  },
  {
    id: 'ffmpeg_harmonic_restorer',
    category: 'restoration',
    defaultPrefix: '03_ff_exciter_',
    title: 'FFmpeg: Гармонический Эксайтер и ВЧ-Реставратор (Air & Exciter)',
    description: 'Восстановление высоких частот (13.5 кГц), читаемости формант (3.4 кГц) и ламповое насыщение через фильтр FFmpeg aexciter.',
    icon: 'Sparkles',
    defaultParams: {
      airBandBoostDb: 3.5,
      harmonicSaturation: 0.45,
      formantClarity: 0.65,
      subBassPreservation: true,
      warmTubeEmulation: true
    },
    presets: [
      {
        id: 'ff_exciter_studio',
        title: '✨ Воздух и ясность (FFmpeg aexciter)',
        description: 'Оживление глухих микрофонов и добавление студийного блеска',
        params: { airBandBoostDb: 3.5, harmonicSaturation: 0.45, formantClarity: 0.65, subBassPreservation: true, warmTubeEmulation: true }
      }
    ]
  },
  {
    id: 'ffmpeg_master_strip',
    category: 'dynamics',
    defaultPrefix: '04_ff_strip_',
    title: 'FFmpeg: Вокальный Ченнел-Стрип (EQ + Компрессор + Де-Эссер + Лимитер)',
    description: 'Полная цепочка динамической обработки голоса на чистом FFmpeg: срез НЧ, презенс EQ, де-эссер, компрессор, пространственное эхо и лимитер.',
    icon: 'Sliders',
    defaultParams: {
      eqHighpass: 80,
      eqPresenceFreq: 3200,
      eqPresenceGain: 2.5,
      eqLowpass: 18000,
      compThresholdDb: -18.0,
      compRatio: 3.5,
      compAttackMs: 15.0,
      compReleaseMs: 120.0,
      deesserFreqHz: 6500,
      deesserAmount: 0.60,
      reverbWet: 0.04,
      limiterThresholdDb: -0.5
    },
    presets: [
      {
        id: 'ff_strip_broadcast',
        title: '🎙️ Студийный вокальный стрип (FFmpeg)',
        description: 'Универсальная цепочка EQ + Compressor + De-Esser + Limiter',
        params: { eqHighpass: 80, eqPresenceFreq: 3200, eqPresenceGain: 2.5, eqLowpass: 18000, compThresholdDb: -18.0, compRatio: 3.5, compAttackMs: 15.0, compReleaseMs: 120.0, deesserFreqHz: 6500, deesserAmount: 0.60, reverbWet: 0.04, limiterThresholdDb: -0.5 }
      }
    ]
  },
  {
    id: 'ffmpeg_airwindows_strip',
    category: 'restoration',
    defaultPrefix: '03_ff_restore_',
    title: 'FFmpeg: Фильтр задувов, сибилянтов и сатурации (Pop + DeEss + Exciter)',
    description: 'Аппаратная цепочка FFmpeg для подавления взрывных согласных (Pop), резких свистящих (DeEss), ВЧ-среза (Slew) и гармонического уплотнения.',
    icon: 'Wand2',
    defaultParams: {
      deessIntensity: 0.50,
      popIntensity: 0.50,
      slewIntensity: 0.40,
      densityDrive: 0.40
    },
    presets: [
      {
        id: 'ff_aw_clean',
        title: '🧹 Чистка сибилянтов и задувов (FFmpeg)',
        description: 'Мягкое устранение «П/Б» и «С/Ц» с легким насыщением',
        params: { deessIntensity: 0.55, popIntensity: 0.55, slewIntensity: 0.40, densityDrive: 0.35 }
      }
    ]
  },
  {
    id: 'ffmpeg_loudnorm',
    category: 'dynamics',
    defaultPrefix: '03_ff_loudnorm_',
    title: 'FFmpeg: Нормализация громкости EBU R128 (Loudnorm + Limiter)',
    description: 'Прямая нормализация громкости по стандарту вещания EBU R128 через фильтр FFmpeg loudnorm с защитой истинных пиков (True Peak Limiter).',
    icon: 'Volume2',
    defaultParams: {
      targetLufs: -16.0,
      truePeak: -1.0,
      lra: 11.0
    },
    presets: [
      {
        id: 'ff_lufs_16',
        title: '📺 Стриминг и Аниме (-16 LUFS / -1 dBTP)',
        description: 'Стандарт громкости для онлайн-платформ и видеоплееров',
        params: { targetLufs: -16.0, truePeak: -1.0, lra: 11.0 }
      },
      {
        id: 'ff_lufs_23',
        title: '📻 ТВ Бродкаст EBU R128 (-23 LUFS / -1 dBTP)',
        description: 'Строгий телевизионный стандарт EBU R128',
        params: { targetLufs: -23.0, truePeak: -1.0, lra: 11.0 }
      }
    ]
  },
  {
    id: 'vst3_rack_processor',
    category: 'vst3',
    defaultPrefix: 'vst3_',
    title: 'VST3 Плагин — Нативный интерфейс (iZotope Ozone / FabFilter / Waves)',
    description: 'Подключает любой 64-битный VST3-плагин с открытием его оригинального графического окна (Native GUI), сохранением бинарного слепка состояния (.vststate), быстрым A/B превью фрагмента и поддержкой поканальной, индивидуальной и шинной маршрутизации.',
    icon: 'Sliders',
    isUltimate: true,
    defaultParams: {
      vst3Path: '',
      pluginName: '',
      subPluginName: '',
      vendor: '',
      routingMode: 'batch_all',
      globalStateFile: '',
      globalStateUpdatedAt: '',
      globalStateSizeBytes: 0,
      perTrackStateFiles: {},
      wetMixPercent: 100,
      outputGainDb: 0.0,
      resetBetweenTracks: true,
      passThroughUnselected: true,
      snippetDurationSec: 12,
      snippetAutoFindSpeech: true,
      snippetStartSec: 0
    },
    presets: [
      {
        id: 'vst3_batch_dubbers',
        title: '🎙 Пакетная обработка всех дабберов (Единый слепок VST3)',
        description: 'Применяет один настроенный VST3-плагин ко всем отмеченным дорожкам дабберов',
        params: { routingMode: 'batch_all', wetMixPercent: 100, outputGainDb: 0.0, resetBetweenTracks: true, passThroughUnselected: true }
      },
      {
        id: 'vst3_per_actor_custom',
        title: '🎭 Индивидуальный VST3 под каждого даббера (Персональное окно GUI)',
        description: 'Позволяет открыть окно VST3 и сохранить отдельный слепок настроек для каждого актера',
        params: { routingMode: 'per_track', wetMixPercent: 100, outputGainDb: 0.0, resetBetweenTracks: true, passThroughUnselected: true }
      },
      {
        id: 'vst3_ozone_master_bus',
        title: '👑 Мастеринг общей шины голосов (iZotope Ozone / Master Bus)',
        description: 'Обрабатывает склеенную шину голосов (voices_master) или суммарный микс мастеринговым плагином',
        params: { routingMode: 'master_bus', wetMixPercent: 100, outputGainDb: 0.0, resetBetweenTracks: true, passThroughUnselected: false }
      }
    ]
  }
];

/**
 * Default starting pipeline order
 */
function createDefaultPipeline() {
  return [
    {
      stepId: 'step_1_timbre_match',
      moduleId: 'voice_timbre_match',
      prefix: '01_timbre_',
      enabled: true,
      params: { ...MODULE_DATABASE.find(m => m.id === 'voice_timbre_match').defaultParams },
      status: 'idle',
      outputFiles: []
    },
    {
      stepId: 'step_2_gate',
      moduleId: 'silence_gate',
      prefix: '02_gate_',
      enabled: true,
      params: { ...MODULE_DATABASE.find(m => m.id === 'silence_gate').defaultParams },
      status: 'idle',
      outputFiles: []
    },
    {
      stepId: 'step_3_norm',
      moduleId: 'phrase_norm',
      prefix: '03_norm_',
      enabled: true,
      params: { ...MODULE_DATABASE.find(m => m.id === 'phrase_norm').defaultParams },
      status: 'idle',
      outputFiles: []
    },
    {
      stepId: 'step_4_glue',
      moduleId: 'glue_compress',
      prefix: '04_glue_',
      enabled: true,
      params: { ...MODULE_DATABASE.find(m => m.id === 'glue_compress').defaultParams },
      status: 'idle',
      outputFiles: []
    },
    {
      stepId: 'step_5_ducking',
      moduleId: 'ducking',
      prefix: '05_ducking_',
      enabled: true,
      params: { ...MODULE_DATABASE.find(m => m.id === 'ducking').defaultParams },
      status: 'idle',
      outputFiles: []
    },
    {
      stepId: 'step_6_master_mix',
      moduleId: 'master_audio_mix',
      prefix: '06_master_mix_',
      enabled: true,
      params: { ...MODULE_DATABASE.find(m => m.id === 'master_audio_mix').defaultParams },
      status: 'idle',
      outputFiles: []
    },
    {
      stepId: 'step_7_video_mux',
      moduleId: 'video_mux',
      prefix: '07_video_mux_',
      enabled: true,
      params: { ...MODULE_DATABASE.find(m => m.id === 'video_mux').defaultParams },
      status: 'idle',
      outputFiles: []
    }
  ];
}

class MixingPipelineService {
  constructor() {
    this.moduleDatabase = MODULE_DATABASE;
    this.isAborted = false;
    this._activeFfmpegCommands = new Set();
  }

  /**
   * Immediately aborts any running step or full pipeline execution
   */
  async abortProcessing({ episode, targetDir, baseDir } = {}) {
    this.isAborted = true;
    log.warn('[Mixing] 🛑 Получен сигнал принудительной остановки (Abort) процесса сведения!');

    // 1. Kill all active FFmpeg commands
    for (const cmd of Array.from(this._activeFfmpegCommands)) {
      try {
        cmd.kill('SIGKILL');
      } catch (e) {}
    }
    this._activeFfmpegCommands.clear();

    // 2. Kill all active Python AI processes
    try {
      AudioNeuralService.abortAll();
    } catch (e) {}

    // 3. Kill any other registered child processes
    try {
      killAllActiveProcesses();
    } catch (e) {}

    // 4. Reset 'processing' status in manifest if episode is provided
    if (episode) {
      try {
        const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
        const manifestPath = path.join(workingDir, 'mixing_manifest.json');
        if (fsSync.existsSync(manifestPath)) {
          const manifest = JSON.parse(fsSync.readFileSync(manifestPath, 'utf8'));
          if (Array.isArray(manifest.pipeline)) {
            manifest.pipeline.forEach(s => {
              if (s.status === 'processing') {
                s.status = 'idle';
                s.error = 'Остановлено пользователем';
              }
            });
          }
          await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
          await this.persistPipeline(manifest.pipeline, workingDir, episode, baseDir);
        }
        return await this.getStatus({ episode, targetDir: workingDir, baseDir });
      } catch (e) {
        log.warn('[Mixing] Error updating manifest after abort:', e.message);
      }
    }

    return { success: true, aborted: true };
  }

  /**
   * Clears processed output files for a specific step (or deletes a single output file if trackPath is passed)
   */
  async clearStepOutput({ episode, targetDir, baseDir, stepId, trackPath = null, filePath = null }) {
    if (!episode) throw new Error('Episode parameter is required');
    if (!stepId) throw new Error('stepId parameter is required');

    const singleTrackPath = trackPath || filePath || null;
    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    const statusData = await this.getStatus({ episode, targetDir: workingDir, baseDir });
    const manifest = statusData.manifest;

    const stepIndex = (manifest.pipeline || []).findIndex(s => s.stepId === stepId);
    if (stepIndex === -1) {
      throw new Error(`Шаг ${stepId} не найден в конвейере`);
    }

    const step = manifest.pipeline[stepIndex];
    const stepDir = path.join(workingDir, `${String(stepIndex + 1).padStart(2, '0')}_${step.moduleId}`);

    if (singleTrackPath) {
      // Delete only the specified output file
      try {
        if (fsSync.existsSync(singleTrackPath)) {
          await fs.unlink(singleTrackPath);
        }
      } catch (e) {
        log.warn(`[Mixing] Could not delete track file ${singleTrackPath}:`, e.message);
      }
      step.outputFiles = (step.outputFiles || []).filter(f => f.path !== singleTrackPath && f.name !== path.basename(singleTrackPath));
      if (step.outputFiles.length === 0) {
        step.status = 'idle';
        step.error = null;
      }
    } else {
      // Delete all output files of this step
      for (const f of (step.outputFiles || [])) {
        if (f && f.path && fsSync.existsSync(f.path)) {
          try { await fs.unlink(f.path); } catch (e) {}
        }
      }
      if (fsSync.existsSync(stepDir)) {
        try {
          const entries = fsSync.readdirSync(stepDir);
          for (const entry of entries) {
            const fullP = path.join(stepDir, entry);
            try { fsSync.unlinkSync(fullP); } catch (e) {}
          }
        } catch (e) {}
      }
      if (step.prefix && fsSync.existsSync(workingDir)) {
        try {
          const rootEntries = fsSync.readdirSync(workingDir);
          for (const rFile of rootEntries) {
            if (rFile.startsWith(step.prefix)) {
              try { fsSync.unlinkSync(path.join(workingDir, rFile)); } catch (e) {}
            }
          }
        } catch (e) {}
      }
      if (step.moduleId === 'video_mux') {
        manifest.finalVideo = null;
      }
      step.outputFiles = [];
      step.status = 'idle';
      step.error = null;
    }

    await fs.writeFile(path.join(workingDir, 'mixing_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    await this.persistPipeline(manifest.pipeline, workingDir, episode, baseDir);

    return await this.getStatus({ episode, targetDir: workingDir, baseDir });
  }

  /**
   * Updates per-step track selection (supports action-based or direct array updates)
   */
  async updateStepTracks({ episode, targetDir, baseDir, stepId, action, trackKey, trackPaths, slotId = null, excludedTrackKeys, customInputTracks, applyToAllSteps = false }) {
    if (!episode) throw new Error('Episode parameter is required');
    if (!stepId) throw new Error('stepId parameter is required');

    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    const statusData = await this.getStatus({ episode, targetDir: workingDir, baseDir });
    const manifest = statusData.manifest;

    const stepIndex = (manifest.pipeline || []).findIndex(s => s.stepId === stepId);
    if (stepIndex === -1) {
      throw new Error(`Шаг ${stepId} не найден в конвейере`);
    }

    const singleTrackSlotIds = new Set([
      'original_audio',
      'original_vocals',
      'background_audio',
      'master_audio',
      'video_stream',
      'subtitles'
    ]);

    const updateTarget = (stepObj) => {
      if (!Array.isArray(stepObj.excludedTrackKeys)) stepObj.excludedTrackKeys = [];
      if (!Array.isArray(stepObj.customInputTracks)) stepObj.customInputTracks = [];

      if (action === 'toggle_exclude' && trackKey) {
        const idx = stepObj.excludedTrackKeys.indexOf(trackKey);
        if (idx >= 0) {
          stepObj.excludedTrackKeys.splice(idx, 1);
        } else {
          stepObj.excludedTrackKeys.push(trackKey);
        }
      } else if (action === 'clear_exclusions') {
        stepObj.excludedTrackKeys = [];
      } else if (action === 'add_custom' && Array.isArray(trackPaths)) {
        if (slotId && singleTrackSlotIds.has(slotId) && trackPaths.length > 0) {
          // For single-file slots, replace previous custom track in this same slot
          stepObj.customInputTracks = stepObj.customInputTracks.filter(ct => ct.slotId !== slotId);
        }
        for (const p of trackPaths) {
          if (!p || !fsSync.existsSync(p)) continue;
          const existsAlready = stepObj.customInputTracks.some(
            ct => ct.path === p && (!slotId || ct.slotId === slotId)
          );
          if (!existsAlready) {
            let sz = 0;
            try { sz = fsSync.statSync(p).size; } catch (e) {}
            const name = path.basename(p);
            const nick = this._deriveDubberNickFromFilename(name);
            stepObj.customInputTracks.push({
              id: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              name,
              dubberNick: nick,
              path: p,
              size: sz,
              exists: true,
              isCustom: true,
              ...(slotId ? { slotId } : {})
            });
          }
        }
      } else if (action === 'remove_custom' && trackKey) {
        stepObj.customInputTracks = stepObj.customInputTracks.filter(
          ct => (ct.path !== trackKey && ct.name !== trackKey && this._getTrackKey(ct) !== trackKey && ct.id !== trackKey) ||
                (slotId && ct.slotId && ct.slotId !== slotId)
        );
      }

      if (Array.isArray(excludedTrackKeys)) {
        stepObj.excludedTrackKeys = excludedTrackKeys;
      }
      if (Array.isArray(customInputTracks)) {
        stepObj.customInputTracks = customInputTracks.map(tr => {
          const p = tr.path || '';
          let sz = tr.size || 0;
          if (!sz && p && fsSync.existsSync(p)) {
            try { sz = fsSync.statSync(p).size; } catch (e) {}
          }
          const name = tr.name || (p ? path.basename(p) : 'track.wav');
          const nick = tr.dubberNick || this._deriveDubberNickFromFilename(name);
          return {
            id: tr.id || `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name,
            dubberNick: nick,
            path: p,
            size: sz,
            exists: p ? fsSync.existsSync(p) : false,
            isCustom: true,
            ...(tr.slotId ? { slotId: tr.slotId } : {})
          };
        });
      }
    };

    if (applyToAllSteps) {
      manifest.pipeline.forEach(s => updateTarget(s));
    } else {
      updateTarget(manifest.pipeline[stepIndex]);
    }

    await fs.writeFile(path.join(workingDir, 'mixing_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    await this.persistPipeline(manifest.pipeline, workingDir, episode, baseDir);

    return await this.getStatus({ episode, targetDir: workingDir, baseDir });
  }

  createFactoryPipeline() {
    return createDefaultPipeline();
  }

  _getModuleSlotsSummary(moduleId, isPostGlue = false) {
    const mod = String(moduleId || '').toLowerCase();
    if (this._isOriginalSeparationStep(mod)) {
      return [
        {
          slotId: 'original_audio',
          slotNumber: 1,
          label: 'Слот 1: Оригинальное аудио серии',
          acceptedTypeLabel: 'Неразделённый звук видео (00_original_audio.wav)',
          slotType: 'original_audio'
        }
      ];
    }
    if (this._isAcousticMatchStep(mod)) {
      return [
        {
          slotId: 'original_vocals',
          slotNumber: 1,
          label: 'Слот 1: Вокальная дорожка оригинала',
          acceptedTypeLabel: 'Выделенный вокал оригинала (vocals.wav)',
          slotType: 'original_vocals'
        },
        {
          slotId: 'voices_master',
          slotNumber: 2,
          label: 'Слот 2: Склеенная шина голосов',
          acceptedTypeLabel: 'Склеенная дорожка всех дабберов (voices_master.wav)',
          slotType: 'voices_master'
        }
      ];
    }
    if (mod === 'ducking') {
      return [
        {
          slotId: 'background_audio',
          slotNumber: 1,
          label: 'Слот 1: Приглушаемый фон',
          acceptedTypeLabel: 'Оригинальный звук серии / Инструментал M&E',
          slotType: 'background_audio'
        },
        {
          slotId: 'sidechain_voice',
          slotNumber: 2,
          label: 'Слот 2: Управляющий голос (Sidechain)',
          acceptedTypeLabel: 'Склеенная шина голосов / Дорожки дабберов',
          slotType: 'sidechain_voice'
        }
      ];
    }
    if (mod === 'master_audio_mix') {
      return [
        {
          slotId: 'voices_master',
          slotNumber: 1,
          label: 'Слот 1: Голосовая мастер-шина',
          acceptedTypeLabel: 'Склеенная шина голосов / Дорожки дабберов',
          slotType: 'voices_master'
        },
        {
          slotId: 'background_audio',
          slotNumber: 2,
          label: 'Слот 2: Фоновая дорожка',
          acceptedTypeLabel: 'Ducked-фон / Инструментал M&E / Оригинал',
          slotType: 'background_audio'
        }
      ];
    }
    if (mod === 'video_mux') {
      return [
        {
          slotId: 'video_stream',
          slotNumber: 1,
          label: 'Слот 1: Видеоряд серии',
          acceptedTypeLabel: 'Исходное видео (.MP4 / .MKV)',
          slotType: 'video_stream'
        },
        {
          slotId: 'master_audio',
          slotNumber: 2,
          label: 'Слот 2: Сведённый мастер-звук',
          acceptedTypeLabel: 'Финальное аудио (master_audio.wav)',
          slotType: 'master_audio'
        }
      ];
    }
    if (mod === 'stage_mfa_lipsync' || mod === 'mfa_lipsync') {
      return [
        {
          slotId: 'dubber_tracks',
          slotNumber: 1,
          label: 'Слот 1: Дорожки дабберов',
          acceptedTypeLabel: 'Голосовые дорожки озвучки',
          slotType: 'dubber_tracks'
        },
        {
          slotId: 'original_vocals',
          slotNumber: 2,
          label: 'Слот 2: Вокал оригинала (Эталон губ)',
          acceptedTypeLabel: 'Выделенный вокал оригинала (vocals.wav)',
          slotType: 'original_vocals'
        },
        {
          slotId: 'subtitles',
          slotNumber: 3,
          label: 'Слот 3: Субтитры серии',
          acceptedTypeLabel: 'Файл субтитров (.ASS / .SRT)',
          slotType: 'subtitles'
        }
      ];
    }
    if (mod === 'auto_timing') {
      return [
        {
          slotId: 'dubber_tracks',
          slotNumber: 1,
          label: 'Слот 1: Дорожки дабберов',
          acceptedTypeLabel: 'Голосовые записи актёров',
          slotType: 'dubber_tracks'
        },
        {
          slotId: 'subtitles',
          slotNumber: 2,
          label: 'Слот 2: Субтитры серии',
          acceptedTypeLabel: 'Разметка ролей и таймкодов (.ASS / .SRT)',
          slotType: 'subtitles'
        }
      ];
    }
    if (mod === 'apply_fixes') {
      return [
        {
          slotId: 'dubber_tracks',
          slotNumber: 1,
          label: 'Слот 1: Основные дорожки дабберов',
          acceptedTypeLabel: 'Базовые голосовые дорожки ролей',
          slotType: 'dubber_tracks'
        },
        {
          slotId: 'fix_tracks',
          slotNumber: 2,
          label: 'Слот 2: Дорожки фиксов',
          acceptedTypeLabel: 'Переозвученные реплики ([Фикс] / _fix)',
          slotType: 'fix_tracks'
        },
        {
          slotId: 'subtitles',
          slotNumber: 3,
          label: 'Слот 3: Субтитры серии',
          acceptedTypeLabel: 'Таймкоды реплик (.ASS / .SRT)',
          slotType: 'subtitles'
        }
      ];
    }
    if (mod === 'glue_compress') {
      return [
        {
          slotId: 'dubber_tracks',
          slotNumber: 1,
          label: 'Слот 1: Дорожки всех дабберов (в шину)',
          acceptedTypeLabel: 'Индивидуальные дорожки дабберов -> voices_master',
          slotType: 'dubber_tracks'
        }
      ];
    }
    if (isPostGlue) {
      return [
        {
          slotId: 'voices_master',
          slotNumber: 1,
          label: 'Слот 1: Склеенная шина голосов',
          acceptedTypeLabel: 'Общая вокальная шина (voices_master.wav)',
          slotType: 'voices_master'
        }
      ];
    }
    return [
      {
        slotId: 'dubber_tracks',
        slotNumber: 1,
        label: 'Слот 1: Дорожки дабберов',
        acceptedTypeLabel: 'Индивидуальные дорожки дабберов (или шина после склейки)',
        slotType: 'dubber_tracks'
      }
    ];
  }

  getModuleDatabase() {
    const rootUserData = app ? app.getPath('userData') : process.cwd();
    const uvrModelsDir = path.join(rootUserData, 'models', 'uvr');

    return this.moduleDatabase.map(mod => {
      const inputSlotsSummary = this._getModuleSlotsSummary(mod.id, false);
      if (mod.filename && /\.(pth|ckpt|onnx|bin|safetensors)$/i.test(mod.filename)) {
        const localModelFile = path.join(uvrModelsDir, mod.filename);
        const isInstalled = fsSync.existsSync(localModelFile);
        let bytes = null;
        if (isInstalled) {
          try {
            bytes = fsSync.statSync(localModelFile).size;
          } catch (e) {}
        }
        return {
          ...mod,
          inputSlotsSummary,
          is_installed: isInstalled,
          installed_bytes: bytes,
          local_path: isInstalled ? localModelFile : null
        };
      }
      return {
        ...mod,
        inputSlotsSummary
      };
    });
  }

  getBaseRoot(baseDir = '', episode = null) {
    if (baseDir && typeof baseDir === 'string' && baseDir.trim()) {
      return path.resolve(baseDir.trim());
    }
    // Try to derive base root from episode rawPath or subPath (e.g. I:\YandexDisk\Озвучка\Project\Episode_11\raw_video.mkv)
    const refPath = episode?.rawPath || episode?.subPath;
    if (refPath && typeof refPath === 'string' && path.isAbsolute(refPath)) {
      try {
        const epDir = path.dirname(refPath);
        const projDir = path.dirname(epDir);
        const parentDir = path.dirname(projDir);
        if (parentDir && parentDir !== projDir && parentDir !== path.parse(parentDir).root) {
          return parentDir;
        }
        if (projDir && projDir !== path.parse(projDir).root) {
          return projDir;
        }
      } catch (e) {}
    }
    if (app && typeof app.getPath === 'function') {
      try {
        return app.getPath('userData');
      } catch (e) {}
    }
    try {
      const os = require('os');
      return path.join(os.homedir(), '.anime-dub-manager');
    } catch (e) {
      return process.cwd();
    }
  }

  isStandaloneEpisode(episode) {
    if (!episode) return false;
    return Boolean(
      episode.projectId === 'standalone' ||
      String(episode.id || '').startsWith('standalone') ||
      episode.isStandalone ||
      episode.standaloneDir ||
      episode.standaloneSourceDir ||
      episode.standaloneWorkingDir
    );
  }

  getEpisodeDir(episode, baseDir = '') {
    if (!episode) return '';

    if (episode.standaloneDir && typeof episode.standaloneDir === 'string') {
      return episode.standaloneDir;
    }

    if (this.isStandaloneEpisode(episode)) {
      if (episode.standaloneSourceDir && typeof episode.standaloneSourceDir === 'string') {
        return episode.standaloneSourceDir;
      }
      const uploadPath = Array.isArray(episode.uploads) ? episode.uploads.find(u => u && u.path)?.path : '';
      const standaloneRef = episode.rawPath || episode.subPath || uploadPath;
      if (standaloneRef && typeof standaloneRef === 'string' && path.isAbsolute(standaloneRef)) {
        return path.dirname(standaloneRef);
      }
      const root = this.getBaseRoot(baseDir, episode);
      return path.join(root, '_standalone_sessions', String(episode.id || 'default'));
    }

    const epNum = episode.number !== undefined ? episode.number : 1;

    // 1. Try to derive directly from rawPath or subPath
    const refPath = episode?.rawPath || episode?.subPath;
    if (refPath && typeof refPath === 'string' && path.isAbsolute(refPath)) {
      try {
        const fileDir = path.dirname(refPath);
        const fileDirName = path.basename(fileDir).toLowerCase();
        
        // Check if fileDir is directly the episode folder (e.g. Episode_1, Ep1, Серия_1, 01, ep_01, or contains epNum)
        const isExplicitEpFolder = /^(episode|ep|серия|выпуск)[\s_.-]*\d+/i.test(fileDirName) ||
                                   /^\d+$/.test(fileDirName) ||
                                   fileDirName.includes(String(epNum));
        
        if (isExplicitEpFolder) {
          return fileDir;
        }

        // If fileDir is the project folder, check if an episode subfolder exists
        const candidates = [
          path.join(fileDir, `Episode_${epNum}`),
          path.join(fileDir, `Серия_${epNum}`),
          path.join(fileDir, `Ep_${epNum}`),
          path.join(fileDir, `ep_${epNum}`),
          path.join(fileDir, String(epNum).padStart(2, '0')),
          path.join(fileDir, String(epNum))
        ];
        for (const cand of candidates) {
          if (fsSync.existsSync(cand)) {
            return cand;
          }
        }

        // If fileDir is where media files are stored directly, check if fileDir has raw video
        if (fsSync.existsSync(refPath)) {
          return path.join(fileDir, `Episode_${epNum}`);
        }
        return fileDir;
      } catch (e) {}
    }

    // 2. Derive using baseDir and project title
    const root = this.getBaseRoot(baseDir, episode);
    const projectTitle = sanitizeProjectTitle(episode?.project?.title || 'Project');
    
    const projDir = path.join(root, projectTitle);
    const candFolders = [
      path.join(projDir, `Episode_${epNum}`),
      path.join(projDir, `Серия_${epNum}`),
      path.join(projDir, `Ep_${epNum}`),
      path.join(projDir, String(epNum).padStart(2, '0')),
      path.join(projDir, String(epNum))
    ];
    for (const cand of candFolders) {
      if (fsSync.existsSync(cand)) {
        return cand;
      }
    }

    return path.join(projDir, `Episode_${epNum}`);
  }

  getDefaultTargetDir(episode, baseDir = '') {
    if (episode?.standaloneWorkingDir && typeof episode.standaloneWorkingDir === 'string') {
      return episode.standaloneWorkingDir;
    }
    const epDir = this.getEpisodeDir(episode, baseDir);
    // User request:
    // "все данные по работе со звуком сохранялись в папке текущей серии проекта.
    // Просто там подпапка создалась Сведения, и в этой же папке всё сохранялось, чтобы всё хранилось в одном месте и не было разношёрстности."
    const svedeniyaPath = path.join(epDir, 'Сведения');
    const svedenieLegacyPath = path.join(epDir, 'Сведение');
    if (!fsSync.existsSync(svedeniyaPath) && fsSync.existsSync(svedenieLegacyPath)) {
      return svedenieLegacyPath;
    }
    return svedeniyaPath;
  }

  resolveWorkingDir(targetDir, episode, baseDir = '') {
    if (!targetDir || typeof targetDir !== 'string' || !targetDir.trim()) {
      return this.getDefaultTargetDir(episode, baseDir);
    }
    const trimmed = targetDir.trim();
    if (!path.isAbsolute(trimmed)) {
      const epDir = this.getEpisodeDir(episode, baseDir);
      return path.resolve(epDir, trimmed);
    }
    return trimmed;
  }

  async ensureDirectory(dirPath, logFn = null) {
    try {
      await fs.mkdir(dirPath, { recursive: true });
      return dirPath;
    } catch (err) {
      if (err.code === 'EPERM' || err.code === 'EACCES') {
        const errDetail = `Ошибка доступа EPERM/EACCES при создании папки «${dirPath}». Пробуем безопасную пользовательскую директорию...`;
        if (logFn) logFn(errDetail, 'warn');
        log.warn(`[Mixing] ${errDetail}: ${err.message}`);
        const fallbackRoot = (app && typeof app.getPath === 'function')
          ? app.getPath('userData')
          : path.join(require('os').homedir(), '.anime-dub-manager');
        const fallbackDir = path.join(fallbackRoot, 'Сведения', path.basename(path.dirname(dirPath)), path.basename(dirPath));
        await fs.mkdir(fallbackDir, { recursive: true });
        if (logFn) logFn(`Директория перенаправлена в безопасную пользовательскую папку: «${fallbackDir}»`, 'info');
        return fallbackDir;
      }
      throw err;
    }
  }

  /**
   * Helper to resolve saved pipeline file locations
   */
  getPipelineConfigFiles(workingDir, episode, baseDir = '') {
    const files = [];
    if (workingDir) {
      files.push(path.join(workingDir, 'mixing_pipeline.json'));
    }
    const epDir = this.getEpisodeDir(episode, baseDir);
    if (epDir) {
      files.push(path.join(epDir, 'mixing_pipeline.json'));
      // Project root fallback (shared between episodes of the same title)
      const projDir = path.dirname(epDir);
      if (projDir && projDir !== epDir && projDir !== path.parse(projDir).root) {
        files.push(path.join(projDir, 'mixing_pipeline.json'));
      }
    }
    const rootUserData = app ? app.getPath('userData') : process.cwd();
    files.push(path.join(rootUserData, 'config', 'mixing_last_active_pipeline.json'));
    return files;
  }

  /**
   * Load preserved pipeline from dedicated JSON files
   */
  loadPersistedPipeline(workingDir, episode, baseDir = '') {
    const candidateFiles = this.getPipelineConfigFiles(workingDir, episode, baseDir);
    for (const filePath of candidateFiles) {
      try {
        if (fsSync.existsSync(filePath)) {
          const raw = fsSync.readFileSync(filePath, 'utf8');
          const parsed = JSON.parse(raw);
          const pipelineArray = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.pipeline) ? parsed.pipeline : null);
          if (pipelineArray && pipelineArray.length > 0) {
            log.info(`[Mixing] Загружен сохраненный конвейер модулей из файла: ${filePath} (${pipelineArray.length} модулей)`);
            return pipelineArray;
          }
        }
      } catch (e) {
        log.warn(`[Mixing] Ошибка чтения сохраненного файла конвейера ${filePath}:`, e.message);
      }
    }
    return null;
  }

  /**
   * Save preserved pipeline to dedicated JSON files
   */
  async persistPipeline(pipeline, workingDir, episode, baseDir = '') {
    if (!Array.isArray(pipeline) || pipeline.length === 0) return;
    const candidateFiles = this.getPipelineConfigFiles(workingDir, episode, baseDir);
    const content = JSON.stringify(pipeline, null, 2);

    for (const filePath of candidateFiles) {
      try {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, content, 'utf8');
      } catch (e) {
        log.warn(`[Mixing] Не удалось записать файл конвейера ${filePath}:`, e.message);
      }
    }
    log.info(`[Mixing] Конвейер модулей успешно сохранен в файлы конфигурации (${pipeline.length} модулей)`);
  }

  async getStatus({ episode, targetDir, baseDir }) {
    if (!episode) throw new Error('Episode parameter is required');

    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    const manifestPath = path.join(workingDir, 'mixing_manifest.json');

    let manifest = null;
    if (fsSync.existsSync(manifestPath)) {
      try {
        const raw = await fs.readFile(manifestPath, 'utf8');
        manifest = JSON.parse(raw);
      } catch (e) {
        log.warn('[Mixing] Failed reading manifest:', e.message);
      }
    }

    // Load user-customized pipeline from dedicated config files with project & global fallback
    const persistedPipeline = this.loadPersistedPipeline(workingDir, episode, baseDir);

    if (!manifest) {
      manifest = {
        episodeId: episode.id,
        projectId: episode.projectId,
        workingDir,
        createdAt: new Date().toISOString(),
        isImported: false,
        sourceFiles: {
          video: null,
          originalAudio: null,
          subtitles: null,
          dubberTracks: []
        },
        pipeline: persistedPipeline || createDefaultPipeline(),
        modulesState: {},
        finalVideo: null
      };
    } else {
      // If workingDir has a direct mixing_pipeline.json file, merge it while preserving runtime step state & track selections
      const workingPipelineFile = path.join(workingDir, 'mixing_pipeline.json');
      if (fsSync.existsSync(workingPipelineFile)) {
        try {
          const raw = fsSync.readFileSync(workingPipelineFile, 'utf8');
          const parsed = JSON.parse(raw);
          const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.pipeline) ? parsed.pipeline : null);
          if (arr && arr.length > 0) {
            const prevById = new Map((manifest.pipeline || []).map(s => [s.stepId, s]));
            manifest.pipeline = arr.map(s => {
              const prev = prevById.get(s.stepId);
              if (!prev) return s;
              return {
                ...s,
                status: prev.status || s.status || 'idle',
                error: prev.error !== undefined ? prev.error : s.error,
                outputFiles: (Array.isArray(prev.outputFiles) && prev.outputFiles.length > 0) ? prev.outputFiles : (s.outputFiles || []),
                excludedTrackKeys: Array.isArray(s.excludedTrackKeys) ? s.excludedTrackKeys : (prev.excludedTrackKeys || []),
                customInputTracks: Array.isArray(s.customInputTracks) ? s.customInputTracks : (prev.customInputTracks || [])
              };
            });
          }
        } catch (e) {}
      } else if (!Array.isArray(manifest.pipeline) || manifest.pipeline.length === 0) {
        manifest.pipeline = persistedPipeline || createDefaultPipeline();
      } else if (persistedPipeline && persistedPipeline.length > 0) {
        // If manifest pipeline was just unconfigured factory default, adopt the persisted custom pipeline
        const isFactoryDefault = manifest.pipeline.length === 6 &&
          manifest.pipeline[0]?.moduleId === 'silence_gate' &&
          manifest.pipeline[1]?.moduleId === 'phrase_norm' &&
          manifest.pipeline[2]?.moduleId === 'glue_compress' &&
          manifest.pipeline[3]?.moduleId === 'ducking' &&
          manifest.pipeline[4]?.moduleId === 'master_audio_mix' &&
          manifest.pipeline[5]?.moduleId === 'video_mux';
        if (isFactoryDefault && JSON.stringify(manifest.pipeline) !== JSON.stringify(persistedPipeline)) {
          manifest.pipeline = persistedPipeline;
        }
      }
    }

    // Ensure dedicated config file is synchronized with manifest
    if (Array.isArray(manifest.pipeline) && manifest.pipeline.length > 0) {
      this.persistPipeline(manifest.pipeline, workingDir, episode, baseDir).catch(() => {});
    }

    await this._refreshManifestFiles(manifest, workingDir, episode);

    const timingMeta = await this.getTimingMetadata(workingDir).catch(() => null);
    const rolesVolumeMap = (timingMeta && timingMeta.rolesVolumeMap) ? timingMeta.rolesVolumeMap : {};

    return {
      success: true,
      workingDir,
      manifest,
      rolesVolumeMap,
      timingMetadata: timingMeta,
      moduleDatabase: this.getModuleDatabase()
    };
  }

  async savePipelineConfig({ episode, targetDir, baseDir, pipeline }) {
    if (!episode) throw new Error('Episode parameter is required');
    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    await this.ensureDirectory(workingDir);

    const manifestPath = path.join(workingDir, 'mixing_manifest.json');
    let manifest = null;
    if (fsSync.existsSync(manifestPath)) {
      try {
        const raw = await fs.readFile(manifestPath, 'utf8');
        manifest = JSON.parse(raw);
      } catch (e) {}
    }
    if (!manifest) {
      const statusData = await this.getStatus({ episode, targetDir: workingDir, baseDir });
      manifest = statusData.manifest;
    }

    manifest.pipeline = pipeline;
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    // Also write directly to dedicated pipeline configuration files (workingDir, epDir, projDir, userData)
    await this.persistPipeline(pipeline, workingDir, episode, baseDir);

    return {
      success: true,
      manifest
    };
  }

  async rescanAndExtractSources({ episode, targetDir, baseDir }) {
    if (!episode) throw new Error('Episode parameter is required');
    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    await this.ensureDirectory(workingDir);
    const rawDir = path.join(workingDir, '00_исходные');
    await this.ensureDirectory(rawDir);

    const statusData = await this.getStatus({ episode, targetDir: workingDir, baseDir });
    const manifest = statusData.manifest;

    // Force extraction if audio was not yet ready
    const epDir = this.getEpisodeDir(episode);
    const parentDir = path.dirname(workingDir);
    let vPath = manifest.sourceFiles?.video?.path || episode?.rawPath;
    if (!vPath || !fsSync.existsSync(vPath)) {
      const videoExtRegex = /\.(mp4|mkv|mov|avi|webm)$/i;
      const searchDirs = [workingDir, rawDir, parentDir, epDir].filter(d => d && fsSync.existsSync(d));
      for (const dir of searchDirs) {
        try {
          const files = fsSync.readdirSync(dir);
          const vid = files.find(f => videoExtRegex.test(f) && !f.includes('[СВЕДЕНО]') && !f.includes('video_mux'));
          if (vid) {
            vPath = path.join(dir, vid);
            break;
          }
        } catch (e) {}
      }
    }

    if (vPath && fsSync.existsSync(vPath)) {
      const origAudioOut = path.join(rawDir, '00_original_audio.wav');
      if (!fsSync.existsSync(origAudioOut) || fsSync.statSync(origAudioOut).size < 1000) {
        await this._extractAudioFromVideo(vPath, origAudioOut);
      }
      if (fsSync.existsSync(origAudioOut)) {
        manifest.sourceFiles.originalAudio = {
          name: '00_original_audio.wav',
          path: origAudioOut,
          size: fsSync.statSync(origAudioOut).size,
          exists: true
        };
        // Also copy to root of workingDir
        try {
          const rootTarget = path.join(workingDir, '00_original_audio.wav');
          if (path.resolve(rootTarget) !== path.resolve(origAudioOut)) {
            await fs.copyFile(origAudioOut, rootTarget);
          }
        } catch (e) {}
      }
      manifest.sourceFiles.video = {
        name: path.basename(vPath),
        path: vPath,
        size: fsSync.statSync(vPath).size,
        exists: true
      };
    }

    await fs.writeFile(path.join(workingDir, 'mixing_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    const timingMeta = await this.getTimingMetadata(workingDir);
    return {
      success: true,
      workingDir,
      manifest,
      timingMeta,
      rolesVolumeMap: timingMeta?.rolesVolumeMap || {}
    };
  }

  async _refreshManifestFiles(manifest, workingDir, episode) {
    const isStandalone = this.isStandaloneEpisode(episode);
    if (!fsSync.existsSync(workingDir)) {
      if (isStandalone) {
        await this.ensureDirectory(workingDir).catch(() => {});
      }
      if (!fsSync.existsSync(workingDir)) return;
    }

    const isTempOrHiddenFile = (filename) => {
      if (!filename) return true;
      const base = path.basename(filename);
      const lower = base.toLowerCase();
      return (
        base.startsWith('.tmp_') ||
        base.startsWith('.trash_') ||
        base.startsWith('.') ||
        lower.startsWith('temp_') ||
        lower.endsWith('.tmp') ||
        lower.endsWith('.part') ||
        lower.includes('.preview_proxy.')
      );
    };

    const entries = await fs.readdir(workingDir, { withFileTypes: true }).catch(() => []);
    const fileNames = entries.filter(e => e.isFile() && !isTempOrHiddenFile(e.name)).map(e => e.name);

    const rawDir = path.join(workingDir, '00_исходные');
    const parentDir = path.dirname(workingDir);

    // 1. Поиск видеофайла (в workingDir, 00_исходные, parentDir, epDir, episode.rawPath, episode.folderPath)
    const epDir = this.getEpisodeDir(episode);
    const searchVideoDirs = [workingDir, rawDir, parentDir, epDir, episode?.folderPath].filter(d => d && typeof d === 'string' && fsSync.existsSync(d));
    const videoExtRegex = /\.(mp4|mkv|mov|avi|webm)$/i;

    let videoFile = null;
    let videoPath = null;

    // Check direct candidate: episode.rawPath (absolute or relative)
    if (episode?.rawPath) {
      const candidates = [
        episode.rawPath,
        path.resolve(workingDir, episode.rawPath),
        path.resolve(parentDir, episode.rawPath),
        path.resolve(epDir, episode.rawPath),
        path.resolve(process.cwd(), episode.rawPath)
      ];
      for (const cand of candidates) {
        if (cand && fsSync.existsSync(cand) && !isTempOrHiddenFile(cand) && videoExtRegex.test(cand) && !cand.includes('[СВЕДЕНО]') && !cand.includes('video_mux')) {
          videoPath = cand;
          videoFile = path.basename(cand);
          break;
        }
      }
    }

    // If not found yet, scan directories
    if (!videoPath) {
      for (const dir of searchVideoDirs) {
        try {
          const dirFiles = fsSync.readdirSync(dir);
          const found = dirFiles.find(f => !isTempOrHiddenFile(f) && videoExtRegex.test(f) && !f.includes('[СВЕДЕНО]') && !f.includes('video_mux'));
          if (found) {
            videoPath = path.join(dir, found);
            videoFile = found;
            break;
          }
        } catch (e) {}
      }
    }

    if (videoPath && fsSync.existsSync(videoPath)) {
      const st = fsSync.statSync(videoPath);
      manifest.sourceFiles.video = { name: videoFile || path.basename(videoPath), path: videoPath, size: st.size, exists: true };
    }

    // 2. Поиск оригинального аудио
    const origAudioCandidates = [
      path.join(rawDir, '00_original_audio.wav'),
      path.join(workingDir, '00_original_audio.wav'),
      path.join(workingDir, 'original_audio.wav'),
      path.join(parentDir, '00_original_audio.wav'),
      path.join(parentDir, 'original_audio.wav'),
      path.join(rawDir, 'original_audio.wav'),
      path.join(epDir, '00_original_audio.wav'),
      path.join(epDir, 'original_audio.wav')
    ];
    let foundOrigAudio = origAudioCandidates.find(p => p && fsSync.existsSync(p));

    // Если аудио нет, но есть видео — извлекаем автоматически в 00_исходные и workingDir!
    if (!foundOrigAudio && videoPath && fsSync.existsSync(videoPath)) {
      const targetAudio = path.join(rawDir, '00_original_audio.wav');
      try {
        if (!fsSync.existsSync(rawDir)) fsSync.mkdirSync(rawDir, { recursive: true });
        await this._extractAudioFromVideo(videoPath, targetAudio);
        if (fsSync.existsSync(targetAudio)) {
          foundOrigAudio = targetAudio;
          // Также дублируем в корень workingDir для мгновенной доступности
          try {
            const copyTarget = path.join(workingDir, '00_original_audio.wav');
            if (path.resolve(copyTarget) !== path.resolve(targetAudio)) {
              await fs.copyFile(targetAudio, copyTarget);
            }
          } catch (e) {}
          log.info(`[Mixing] Автоматически извлечена оригинальная аудиодорожка: ${targetAudio}`);
        }
      } catch (extractErr) {
        log.warn(`[Mixing] Ошибка автоматического извлечения звука из ${videoPath}:`, extractErr.message);
      }
    }

    if (foundOrigAudio && fsSync.existsSync(foundOrigAudio)) {
      const st = fsSync.statSync(foundOrigAudio);
      manifest.sourceFiles.originalAudio = { name: path.basename(foundOrigAudio), path: foundOrigAudio, size: st.size, exists: true };
    }

    // 2B. Поиск выделенных стемов оригинала (Vocals & M&E)
    const origVocalsCandidates = [
      path.join(rawDir, 'original_vocals.wav'),
      path.join(workingDir, 'original_vocals.wav'),
      path.join(epDir, 'Тайминг', 'stems', 'original_vocals.wav'),
      path.join(rawDir, '00_original_vocals.wav'),
      path.join(workingDir, '00_original_vocals.wav')
    ];
    let foundOrigVocals = origVocalsCandidates.find(p => p && fsSync.existsSync(p));
    if (foundOrigVocals) {
      const st = fsSync.statSync(foundOrigVocals);
      manifest.sourceFiles.originalVocals = { name: path.basename(foundOrigVocals), path: foundOrigVocals, size: st.size, exists: true };
    }

    const origInstCandidates = [
      path.join(rawDir, 'original_instrumental.wav'),
      path.join(workingDir, 'original_instrumental.wav'),
      path.join(epDir, 'Тайминг', 'stems', 'original_instrumental.wav'),
      path.join(rawDir, '00_original_instrumental.wav'),
      path.join(workingDir, '00_original_instrumental.wav')
    ];
    let foundOrigInst = origInstCandidates.find(p => p && fsSync.existsSync(p));
    if (foundOrigInst) {
      const st = fsSync.statSync(foundOrigInst);
      manifest.sourceFiles.originalInstrumental = { name: path.basename(foundOrigInst), path: foundOrigInst, size: st.size, exists: true };
    }

    const subFile = fileNames.find(f => /\.(ass|srt|vtt)$/i.test(f));
    if (subFile) {
      const sPath = path.join(workingDir, subFile);
      const st = fsSync.statSync(sPath);
      manifest.sourceFiles.subtitles = { name: subFile, path: sPath, size: st.size, exists: true };
    } else if (episode?.subPath && fsSync.existsSync(episode.subPath)) {
      const st = fsSync.statSync(episode.subPath);
      manifest.sourceFiles.subtitles = { name: path.basename(episode.subPath), path: episode.subPath, size: st.size, exists: true };
    }

    const audioExts = /\.(wav|mp3|flac|ogg|m4a|aac)$/i;
    const backupDir = path.join(workingDir, 'бэкап', 'исходные_дорожки_до_автотайминга');
    const backupRoot = path.join(workingDir, 'бэкап');

    const primaryDirs = [rawDir, workingDir].filter(d => fsSync.existsSync(d));
    let hasPrimaryFiles = false;
    for (const pDir of primaryDirs) {
      try {
        if (fsSync.readdirSync(pDir).some(f => audioExts.test(f))) {
          hasPrimaryFiles = true;
          break;
        }
      } catch (e) {}
    }

    const searchDirs = hasPrimaryFiles ? primaryDirs : [rawDir, workingDir, backupDir, backupRoot].filter(d => fsSync.existsSync(d));

    // Pipeline step output prefixes that should not be considered original dubber source files
    const pipelinePrefixes = (manifest.pipeline || []).map((s, idx) => {
      const numPrefix = `${String(idx + 1).padStart(2, '0')}_${s.moduleId}`;
      return [s.prefix, numPrefix, `${s.moduleId}_`];
    }).flat().filter(Boolean);

    const isStepOutputFile = (filename) => {
      const lower = filename.toLowerCase();
      if (lower.includes('00_original_audio') || lower.includes('original_vocals') || lower.includes('original_instrumental') || lower.includes('[сведено]') || lower.includes('video_mux')) return true;
      if (/^(0[1-9]|1[0-9])_(denoise|deepfilter|glue|compress|master|video_mux|eq|limiter|reverb|delay|mix)/i.test(filename)) return true;
      return pipelinePrefixes.some(pfx => pfx && filename.startsWith(pfx));
    };

    const foundDubberTracks = [];
    for (const sDir of searchDirs) {
      const dirFiles = fsSync.readdirSync(sDir).filter(f => !isTempOrHiddenFile(f) && audioExts.test(f));
      for (const f of dirFiles) {
        if (isStepOutputFile(f)) {
          continue;
        }

        const lowerF = f.toLowerCase();
        // STRICT: Never include phrase slice micro-files or temporary files in mixing manifest
        if (lowerF.includes('slice') || lowerF.includes('whisper_slice') || lowerF.startsWith('temp_') || lowerF.startsWith('snippet_')) {
          continue;
        }

        const baseNoExt = f.replace(audioExts, '');

        const fullP = path.join(sDir, f);
        const st = fsSync.statSync(fullP);
        
        let dubberNick = f;
        const bracketMatch = f.match(/\[(.*?)\]/);
        const trackMatch = f.match(/_дорожка(\d+)/i) || f.match(/_layer(\d+)/i) || f.match(/_take(\d+)/i) || f.match(/\[дорожка\s*(\d+)\]/i);
        const trackNum = trackMatch ? trackMatch[1] : null;
        const fixMatch = f.match(/(?:^|[_[\s-])(?:fix|фикс)\s*(\d*)(?:[_\]\s.-]|$)/i);
        const isFixTrack = Boolean(fixMatch);
        const fixNum = fixMatch && fixMatch[1] ? fixMatch[1] : '';

        if (f.startsWith('00_timed_')) {
          dubberNick = f.replace(/^00_timed_/, '').replace(audioExts, '');
        } else if (bracketMatch && bracketMatch[1]) {
          dubberNick = bracketMatch[1];
        } else {
          dubberNick = baseNoExt.replace(/^dub_/i, '').replace(/^.*?_/, '');
        }

        // Clean out track/layer/fix suffixes from base nickname
        dubberNick = dubberNick
          .replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '')
          .replace(/_дорожка\d+/gi, '')
          .replace(/[_\s-]+$/, '')
          .trim();

        // Check if dubberNick is a numeric participant ID or upload ID and resolve real nickname
        if (Array.isArray(episode?.uploads)) {
          const matchingUpload = episode.uploads.find(u => 
            (u.path && path.basename(u.path) === f) || 
            (u.uploadedById && (u.uploadedById === dubberNick || String(u.uploadedById) === String(dubberNick)))
          );
          if (matchingUpload) {
            const nick = matchingUpload.dubberNick || matchingUpload.dubberName;
            if (nick && /[a-zA-Zа-яА-ЯёЁ]/.test(nick)) {
              dubberNick = nick;
            }
          }
        }

        // Check against global participants if still numeric or not resolved
        if ((!dubberNick || /^\d+$/.test(dubberNick) || dubberNick.startsWith('0.')) && Array.isArray(episode?.assignments)) {
          const matchingAssignment = episode.assignments.find(a => 
            a.dubberId === dubberNick || String(a.dubberId) === String(dubberNick) ||
            a.substituteId === dubberNick || String(a.substituteId) === String(dubberNick)
          );
          if (matchingAssignment) {
            const pId = matchingAssignment.dubberId || matchingAssignment.substituteId;
            const p = (Array.isArray(episode?.project?.assignedDubbers) ? episode.project.assignedDubbers : []).find(part => String(part.id) === String(pId));
            if (p && p.nickname) {
              dubberNick = p.nickname;
            }
          }
        }

        if (!dubberNick || dubberNick.trim().length === 0) {
          dubberNick = baseNoExt || 'Даббер';
        }

        let displayNick = dubberNick;
        if (isFixTrack) {
          displayNick = `${dubberNick} (Фикс${fixNum ? ' ' + fixNum : ''})`;
        } else if (trackNum) {
          displayNick = `${dubberNick} (Дорожка ${trackNum})`;
        }

        if (foundDubberTracks.some(t => t.path === fullP || (t.name === f && t.size === st.size))) {
          continue;
        }

        foundDubberTracks.push({
          id: f,
          name: f,
          dubberNick: displayNick.trim(),
          baseDubberNick: dubberNick.trim(),
          trackNumber: trackNum ? parseInt(trackNum, 10) : 1,
          isFix: isFixTrack,
          hasExplicitTrackSuffix: Boolean(trackMatch || isFixTrack),
          mtimeMs: st.mtimeMs || 0,
          path: fullP,
          size: st.size,
          exists: true,
          isTimedMaster: f.startsWith('00_timed_')
        });
      }
    }

    // Fallback & Standalone Merge: include episode uploads (e.g. dropped tracks in standalone mode or QA uploads)
    const episodeUploads = (episode?.uploads && episode.uploads.length > 0) ? episode.uploads : [];
    const shouldMergeUploads = (foundDubberTracks.length === 0 || isStandalone) && Array.isArray(episodeUploads) && episodeUploads.length > 0;
    if (shouldMergeUploads) {
      const existingTrackPaths = new Set(foundDubberTracks.map(t => path.resolve(t.path || '')));
      const qaUploads = episodeUploads.filter(u => {
        if ((u.type !== 'DUBBER_FILE' && u.type !== 'FIXES') || !u.path || !fsSync.existsSync(u.path)) return false;
        if (existingTrackPaths.has(path.resolve(u.path))) return false;
        const bnLower = path.basename(u.path).toLowerCase();
        const fnLower = String(u.fileName || '').toLowerCase();
        if (bnLower.startsWith('temp_') || bnLower.startsWith('whisper_slice') || bnLower.startsWith('slice_') || bnLower.includes('_slice_')) return false;
        if (fnLower.startsWith('temp_') || fnLower.startsWith('whisper_slice') || fnLower.startsWith('slice_') || fnLower.includes('_slice_')) return false;
        return true;
      });
      // Count how many DUBBER_FILE and FIXES each dubber has so we label Track 1, Track 2, Fix accurately
      const dubberTrackCounts = new Map();
      const dubberFixCounts = new Map();
      for (const u of qaUploads) {
        const f = path.basename(u.path);
        const baseNick = (u.dubberNick || u.dubberName || u.name || f)
          .replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '')
          .replace(/^00_timed_/i, '')
          .replace(/\.wav$/i, '')
          .trim() || 'Даббер';
        const key = String(u.uploadedById || baseNick).toLowerCase();
        const isFix = u.type === 'FIXES' || /(?:^|[_[\s-])(?:fix|фикс)\d*(?:[_\]\s.-]|$)/i.test(f);
        if (isFix) {
          dubberFixCounts.set(key, (dubberFixCounts.get(key) || 0) + 1);
        } else {
          dubberTrackCounts.set(key, (dubberTrackCounts.get(key) || 0) + 1);
        }
      }

      const dubberTrackIdx = new Map();
      const dubberFixIdx = new Map();
      for (const u of qaUploads) {
        const f = path.basename(u.path);
        const st = fsSync.statSync(u.path);
        const trackMatch = f.match(/_(дорожка\d+|track\d+|layer\d+|take\d+)/i);
        const baseNick = (u.dubberNick || u.dubberName || u.name || f)
          .replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '')
          .replace(/^00_timed_/i, '')
          .replace(/\.wav$/i, '')
          .trim() || 'Даббер';
        const key = String(u.uploadedById || baseNick).toLowerCase();
        const isFix = u.type === 'FIXES' || /(?:^|[_[\s-])(?:fix|фикс)\d*(?:[_\]\s.-]|$)/i.test(f);

        let trackNumber = 1;
        let dubberNick = baseNick;
        if (isFix) {
          const curFixIdx = (dubberFixIdx.get(key) || 0) + 1;
          dubberFixIdx.set(key, curFixIdx);
          const totalFixes = dubberFixCounts.get(key) || 1;
          dubberNick = totalFixes > 1 ? `${baseNick} (Фикс ${curFixIdx})` : `${baseNick} (Фикс)`;
        } else if (trackMatch) {
          trackNumber = parseInt(trackMatch[1].replace(/\D+/g, ''), 10) || 1;
          dubberNick = `${baseNick} (Дорожка ${trackNumber})`;
        } else {
          const curTrkIdx = (dubberTrackIdx.get(key) || 0) + 1;
          dubberTrackIdx.set(key, curTrkIdx);
          trackNumber = curTrkIdx;
          const totalTracks = dubberTrackCounts.get(key) || 1;
          if (totalTracks > 1) {
            dubberNick = `${baseNick} (Дорожка ${curTrkIdx})`;
          }
        }

        foundDubberTracks.push({
          id: u.id || f,
          name: f,
          dubberNick: dubberNick || 'Даббер',
          baseDubberNick: baseNick || 'Даббер',
          trackNumber,
          isFix,
          hasExplicitTrackSuffix: Boolean(trackMatch || isFix || (dubberTrackCounts.get(key) || 0) > 1),
          mtimeMs: st.mtimeMs || 0,
          path: u.path,
          size: st.size,
          exists: true,
          isTimedMaster: f.startsWith('00_timed_')
        });
      }
    }

    // If 00_timed_ master tracks are present, strictly prefer ONLY 00_timed_ master tracks!
    let filteredDubberTracks = foundDubberTracks;
    let timedMasters = foundDubberTracks.filter(t => t.isTimedMaster);
    if (timedMasters.length > 0) {
      // Check timing_project.analysis.json for exact renderedTracks list from the latest Timing export
      try {
        const analysisPath = path.join(workingDir, 'timing_project.analysis.json');
        if (fsSync.existsSync(analysisPath)) {
          const analysisData = JSON.parse(fsSync.readFileSync(analysisPath, 'utf8'));
          if (Array.isArray(analysisData?.renderedTracks) && analysisData.renderedTracks.length > 0) {
            const validRenderedNames = new Set(
              analysisData.renderedTracks
                .map(rt => path.basename(rt.outputPath || '').toLowerCase())
                .filter(Boolean)
            );
            const matchedMasters = timedMasters.filter(t => validRenderedNames.has((t.name || '').toLowerCase()));
            if (matchedMasters.length > 0) {
              // Remove any stale 00_timed_ files on disk that are not in validRenderedNames
              for (const t of timedMasters) {
                if (!validRenderedNames.has((t.name || '').toLowerCase())) {
                  try { if (t.path && fsSync.existsSync(t.path)) fsSync.unlinkSync(t.path); } catch (_) {}
                  try {
                    const altRootPath = path.join(workingDir, t.name);
                    if (fsSync.existsSync(altRootPath)) fsSync.unlinkSync(altRootPath);
                  } catch (_) {}
                }
              }
              timedMasters = matchedMasters;
            }
          }
        }
      } catch (_) {}

      // Conflict resolution: never allow both single-track (00_timed_Actor.wav) AND multi-track (00_timed_Actor_дорожка1/2.wav) for the same actor
      const byBaseActor = new Map();
      for (const t of timedMasters) {
        const actorKey = (t.baseDubberNick || t.dubberNick || '').toLowerCase().trim();
        if (!byBaseActor.has(actorKey)) byBaseActor.set(actorKey, []);
        byBaseActor.get(actorKey).push(t);
      }

      const resolvedTimedMasters = [];
      for (const actorGroup of byBaseActor.values()) {
        const singleTracks = actorGroup.filter(t => !t.hasExplicitTrackSuffix);
        const multiTracks = actorGroup.filter(t => t.hasExplicitTrackSuffix);
        if (singleTracks.length > 0 && multiTracks.length > 0) {
          const newestSingleMtime = Math.max(...singleTracks.map(t => t.mtimeMs || 0));
          const newestMultiMtime = Math.max(...multiTracks.map(t => t.mtimeMs || 0));
          if (newestSingleMtime >= newestMultiMtime - 2000) {
            // Single stitched track is current — purge stale _дорожка1 / _дорожка2 files
            resolvedTimedMasters.push(...singleTracks);
            for (const stale of multiTracks) {
              try { if (stale.path && fsSync.existsSync(stale.path)) fsSync.unlinkSync(stale.path); } catch (_) {}
              try {
                const altRoot = path.join(workingDir, stale.name);
                if (fsSync.existsSync(altRoot)) fsSync.unlinkSync(altRoot);
              } catch (_) {}
            }
          } else {
            resolvedTimedMasters.push(...multiTracks);
            for (const stale of singleTracks) {
              try { if (stale.path && fsSync.existsSync(stale.path)) fsSync.unlinkSync(stale.path); } catch (_) {}
              try {
                const altRoot = path.join(workingDir, stale.name);
                if (fsSync.existsSync(altRoot)) fsSync.unlinkSync(altRoot);
              } catch (_) {}
            }
          }
        } else {
          resolvedTimedMasters.push(...actorGroup);
        }
      }

      filteredDubberTracks = resolvedTimedMasters;
    }

    // Deduplicate only by exact file path so all distinct dubber tracks (Track 1, Track 2, Fix) are preserved
    const deduplicatedTracks = [];
    const seenPaths = new Set();
    for (const tr of filteredDubberTracks) {
      const key = tr.path || tr.name;
      if (!seenPaths.has(key)) {
        seenPaths.add(key);
        deduplicatedTracks.push(tr);
      }
    }

    const finalDubberTracks = deduplicatedTracks.map(tr => ({
      id: tr.id,
      name: tr.name,
      dubberNick: tr.dubberNick,
      path: tr.path,
      size: tr.size,
      exists: true
    }));

    if (finalDubberTracks.length > 0) {
      manifest.sourceFiles.dubberTracks = finalDubberTracks;
      manifest.isImported = true;
    }

    // Reset finalVideo if it currently points to a missing or temporary .tmp_ file
    if (manifest.finalVideo && (!manifest.finalVideo.path || isTempOrHiddenFile(manifest.finalVideo.path) || !fsSync.existsSync(manifest.finalVideo.path))) {
      manifest.finalVideo = null;
    }

    const hasActiveFfmpeg = Boolean(this._activeFfmpegCommands && this._activeFfmpegCommands.size > 0);

    const glueStepIdx = (manifest.pipeline || []).findIndex(s => s && s.enabled && s.moduleId === 'glue_compress');

    // Refresh outputs for each step (preserving dubberNick and type metadata)
    for (let sIdx = 0; sIdx < manifest.pipeline.length; sIdx++) {
      const step = manifest.pipeline[sIdx];
      step.excludedTrackKeys = Array.isArray(step.excludedTrackKeys) ? step.excludedTrackKeys : [];
      step.customInputTracks = Array.isArray(step.customInputTracks) ? step.customInputTracks : [];
      const prevOutMap = new Map((step.outputFiles || []).map(of => [of.name || path.basename(of.path || ''), of]));

      const stepDir = path.join(workingDir, `${String(sIdx + 1).padStart(2, '0')}_${step.moduleId}`);
      let stepFiles = [];
      const isPostGlueVoiceStep = glueStepIdx !== -1 && sIdx >= glueStepIdx && this._isVoiceChainStep(step);

      const buildStepFileObj = (fName, fPath, sizeBytes, mtimeMs = 0) => {
        const prevMeta = prevOutMap.get(fName);
        const derivedNick = isPostGlueVoiceStep
          ? 'Склеенная шина голосов'
          : (prevMeta?.dubberNick || this._deriveDubberNickFromFilename(fName, step.prefix));
        return {
          name: fName,
          path: fPath,
          size: sizeBytes,
          exists: true,
          dubberNick: derivedNick,
          ...(isPostGlueVoiceStep ? { trackKey: 'voices_master' } : (prevMeta?.trackKey ? { trackKey: prevMeta.trackKey } : {})),
          ...(prevMeta?.type ? { type: prevMeta.type } : {}),
          _mtimeMs: mtimeMs
        };
      };

      if (fsSync.existsSync(stepDir)) {
        // First pass: if no FFmpeg is currently running, heal any orphaned .tmp_ files or clean up .trash_ files
        if (!hasActiveFfmpeg) {
          try {
            const rawEntries = fsSync.readdirSync(stepDir);
            for (const rf of rawEntries) {
              if (rf.startsWith('.trash_')) {
                try { fsSync.unlinkSync(path.join(stepDir, rf)); } catch (_) {}
              } else if (rf.startsWith('.tmp_')) {
                const cleanedName = rf.replace(/^\.tmp_[0-9]+_[a-z0-9]+_/i, '');
                const tmpFullPath = path.join(stepDir, rf);
                const cleanFullPath = path.join(stepDir, cleanedName);
                try {
                  if (fsSync.existsSync(cleanFullPath)) {
                    fsSync.unlinkSync(tmpFullPath);
                  } else {
                    const tmpSt = fsSync.statSync(tmpFullPath);
                    if (tmpSt.size > 1024) {
                      fsSync.renameSync(tmpFullPath, cleanFullPath);
                    }
                  }
                } catch (_) {}
              }
            }
          } catch (_) {}
        }

        const dirEntries = fsSync.readdirSync(stepDir);
        for (const f of dirEntries) {
          if (isTempOrHiddenFile(f)) continue;
          if (audioExts.test(f) || /\.(mp4|mkv)$/i.test(f)) {
            const fPath = path.join(stepDir, f);
            try {
              const st = fsSync.statSync(fPath);
              if (st.size > 0) {
                stepFiles.push(buildStepFileObj(f, fPath, st.size, st.mtimeMs || 0));
              }
            } catch (_) {}
          }
        }
      }

      const rootMatches = fileNames.filter(f => !isTempOrHiddenFile(f) && f.startsWith(step.prefix) && (audioExts.test(f) || /\.(mp4|mkv)$/i.test(f)));
      for (const rmf of rootMatches) {
        const fullP = path.join(workingDir, rmf);
        try {
          const st = fsSync.statSync(fullP);
          if (st.size > 0 && !stepFiles.some(sf => sf.name === rmf)) {
            stepFiles.push(buildStepFileObj(rmf, fullP, st.size, st.mtimeMs || 0));
          }
        } catch (_) {}
      }

      // If this is a post-glue voice processing step (without custom tracks) and has duplicate files on disk from older runs,
      // strictly keep only the single newest processed voice bus file so earlier glue_compress duplicates never leak downstream.
      if (isPostGlueVoiceStep && (!step.customInputTracks || step.customInputTracks.length === 0) && stepFiles.length > 1) {
        stepFiles.sort((a, b) => (b._mtimeMs || 0) - (a._mtimeMs || 0));
        stepFiles = [stepFiles[0]];
      }

      stepFiles = stepFiles.map(({ _mtimeMs, ...cleanObj }) => cleanObj);

      step.outputFiles = stepFiles;
      if (stepFiles.length > 0 && step.status === 'idle') {
        step.status = 'completed';
      } else if (stepFiles.length === 0 && step.status === 'completed') {
        step.status = 'idle';
      }

      if (step.moduleId === 'video_mux' && stepFiles.length > 0) {
        const videoOut = stepFiles.find(sf => /\.(mp4|mkv)$/i.test(sf.name)) || stepFiles[0];
        manifest.finalVideo = videoOut;
      }
    }

    // Populate inputSlots and candidateInputs for every step so UI can display and toggle tracks per slot
    for (let sIdx = 0; sIdx < manifest.pipeline.length; sIdx++) {
      manifest.pipeline[sIdx].inputSlots = this._resolveInputSlotsForStep(manifest, sIdx, episode);
      manifest.pipeline[sIdx].candidateInputs = this._resolveCandidateInputsForStep(manifest, sIdx, episode);
    }

    if (!manifest.finalVideo) {
      const rootMixedVideo = fileNames.find(f => !isTempOrHiddenFile(f) && (f.includes('[СВЕДЕНО]') || f.includes('video_mux')) && /\.(mp4|mkv)$/i.test(f));
      if (rootMixedVideo) {
        const fullP = path.join(workingDir, rootMixedVideo);
        try {
          const st = fsSync.statSync(fullP);
          manifest.finalVideo = { name: rootMixedVideo, path: fullP, size: st.size, exists: true };
        } catch (_) {}
      }
    }

    try {
      await fs.writeFile(path.join(workingDir, 'mixing_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    } catch (e) {}
  }

  async importSoundEngineerFiles({
    episode,
    targetDir,
    baseDir,
    config,
    projectsData,
    participantsData,
    skipConversion = false,
    smartExport = false,
    additionalProcessing = false,
    autoApplyFixes = true,
    includeSubtitles = true,
    autoTiming = true,
    selectedTrackIds = null,
    onProgress,
    onLog
  }) {
    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    await this.ensureDirectory(workingDir);

    const rawDir = path.join(workingDir, '00_исходные');
    await this.ensureDirectory(rawDir);

    const logFn = (msg, level = 'info') => {
      log.info(`[Mixing Import] ${msg}`);
      if (onLog) onLog(msg, level);
      if (onProgress) onProgress({ message: msg, percent: undefined });
    };

    logFn(`Запуск экспорта звукорежиссеру в папку сведения: ${workingDir}`);

    await ExportService.exportSoundEngineerFiles({
      episode,
      targetDir: workingDir,
      options: {
        skipConversion,
        smartExport,
        additionalProcessing,
        autoApplyFixes,
        includeSubtitles,
        autoTiming,
        selectedTrackIds,
        forMixing: true
      },
      selectedTrackIds,
      config,
      projectsData,
      participantsData,
      onProgress: (p) => {
        if (onProgress && p && typeof p.percent === 'number') {
          onProgress({ percent: Math.round(p.percent * 0.85), message: p.message || 'Экспорт дорожек...' });
        }
      }
    });

    logFn('Экспорт завершен. Анализ полученных дорожек...');

    // If autoTiming is disabled (direct QA import), clear any stale 00_timed_ master tracks from prior timing runs
    if (!autoTiming && fsSync.existsSync(workingDir)) {
      try {
        const existingFiles = fsSync.readdirSync(workingDir);
        for (const f of existingFiles) {
          if (f.startsWith('00_timed_') && /\.(wav|mp3|flac|ogg|m4a|aac)$/i.test(f)) {
            try { fsSync.unlinkSync(path.join(workingDir, f)); } catch (e) {}
          }
        }
      } catch (e) {}
    }

    const videoSource = episode?.rawPath;
    const origAudioOut = path.join(rawDir, '00_original_audio.wav');

    if (videoSource && fsSync.existsSync(videoSource) && !fsSync.existsSync(origAudioOut)) {
      logFn('Извлечение оригинальной аудиодорожки из видеоряда серии...');
      try {
        await this._extractAudioFromVideo(videoSource, origAudioOut);
        logFn('Оригинальная аудиодорожка успешно извлечена');
      } catch (err) {
        log.warn('[Mixing] Could not extract original audio track:', err.message);
        logFn(`Внимание: не удалось извлечь аудиодорожку оригинала: ${err.message}`, 'warn');
      }
    }

    if (onProgress) onProgress({ percent: 100, message: 'Импорт дорожек звукорежиссера завершен!' });

    return await this.getStatus({ episode, targetDir: workingDir, baseDir });
  }

  /**
   * Resolve candidate audio tracks for Sound Engineer export from Mixing pipeline
   */
  _resolveSourceTracksForSeExport(manifest, sourceStepId = 'latest') {
    const pipeline = Array.isArray(manifest?.pipeline) ? manifest.pipeline : [];
    const workingDir = manifest?.workingDir || '';
    const audioExtRegex = /\.(wav|flac|mp3|ogg|m4a|aac)$/i;
    const busFileRegex = /(?:voices_master|glued_voices|ducked_mix|master_mix|final_mix|original_vocals|original_instrumental|00_original_audio|source_original_audio)/i;

    let selectedStep = null;
    let sourceTracks = [];
    let sourceStepTitle = 'Исходные дорожки даберов (00_raw_dubbers)';

    const resolveStepTitle = (s) => {
      if (!s) return 'Модуль сведения';
      const modDef = MODULE_DATABASE.find((m) => m.id === s.moduleId);
      return modDef?.title || s.title || s.moduleId || s.stepId;
    };

    // Helper to get valid audio files for a pipeline step (checking manifest.outputFiles and step folder on disk)
    const getValidStepAudioFiles = (s, excludeBusFiles = false) => {
      if (!s) return [];
      let files = [];
      if (Array.isArray(s.outputFiles) && s.outputFiles.length > 0) {
        files = s.outputFiles.filter((f) => {
          if (!f?.path || !audioExtRegex.test(f.name || f.path)) return false;
          if (fsSync.existsSync(f.path)) return true;
          // Try resolving relative to workingDir if moved
          if (workingDir && f.name) {
            const altPath = path.join(workingDir, f.name);
            if (fsSync.existsSync(altPath)) {
              f.path = altPath;
              return true;
            }
          }
          return false;
        });
      }

      // Fallback: scan step directory on disk if outputFiles was empty or not synced
      if (files.length === 0 && workingDir && fsSync.existsSync(workingDir) && s.prefix) {
        try {
          const entries = fsSync.readdirSync(workingDir, { withFileTypes: true });
          const stepFolder = entries.find(
            (e) => e.isDirectory() && (e.name === `${s.prefix}_${s.moduleId}` || e.name.startsWith(`${s.prefix}_`))
          );
          if (stepFolder) {
            const stepDirPath = path.join(workingDir, stepFolder.name);
            const diskFiles = fsSync.readdirSync(stepDirPath);
            files = diskFiles
              .filter((fn) => audioExtRegex.test(fn) && !fn.startsWith('temp_'))
              .map((fn) => ({
                name: fn,
                path: path.join(stepDirPath, fn)
              }));
          }
        } catch (_) {}
      }

      if (excludeBusFiles) {
        const nonBus = files.filter((f) => !busFileRegex.test(f.name || path.basename(f.path || '')));
        return nonBus;
      }
      return files;
    };

    if (sourceStepId && sourceStepId !== 'latest' && sourceStepId !== 'source') {
      const found = pipeline.find((s) => s.stepId === sourceStepId || s.id === sourceStepId);
      if (found) {
        const validOutputs = getValidStepAudioFiles(found, false);
        if (validOutputs.length > 0) {
          selectedStep = found;
          sourceTracks = validOutputs;
          sourceStepTitle = resolveStepTitle(found);
        }
      }
    } else if (sourceStepId !== 'source') {
      // 1. Prefer the latest completed per-dubber voice processing step (before glue_compress / bus mix)
      const nonDubberModules = new Set([
        'video_mux',
        'stem_separation',
        'ducking',
        'master_audio_mix',
        'glue_compress'
      ]);

      const glueIdx = pipeline.findIndex((s) => s && s.enabled !== false && s.moduleId === 'glue_compress' && s.status === 'completed');

      for (let i = pipeline.length - 1; i >= 0; i--) {
        const s = pipeline[i];
        if (!s || s.enabled === false) continue;
        if (nonDubberModules.has(s.moduleId)) continue;
        // Skip post-glue steps that only processed the single merged voices_master.wav bus
        if (glueIdx !== -1 && i > glueIdx) {
          const perDubberCheck = getValidStepAudioFiles(s, true);
          if (perDubberCheck.length <= 1) continue;
        }
        const validOutputs = getValidStepAudioFiles(s, true);
        if (validOutputs.length > 0) {
          selectedStep = s;
          sourceTracks = validOutputs;
          sourceStepTitle = resolveStepTitle(s);
          break;
        }
      }

      // 2. Fallback: any completed voice/audio step (unwrap .step if using _findLatestCompletedVoiceStep)
      if (sourceTracks.length === 0) {
        const latestVoiceWrapper = this._findLatestCompletedVoiceStep(manifest);
        const unwrappedStep = latestVoiceWrapper?.step || latestVoiceWrapper;
        const rawVoiceOutputs = latestVoiceWrapper?.outputFiles || unwrappedStep?.outputFiles || [];
        const validVoiceOutputs = Array.isArray(rawVoiceOutputs)
          ? rawVoiceOutputs.filter((f) => f?.path && fsSync.existsSync(f.path) && audioExtRegex.test(f.name || f.path))
          : [];
        if (unwrappedStep && validVoiceOutputs.length > 0) {
          selectedStep = unwrappedStep;
          sourceTracks = validVoiceOutputs;
          sourceStepTitle = resolveStepTitle(unwrappedStep);
        } else {
          for (let i = pipeline.length - 1; i >= 0; i--) {
            const s = pipeline[i];
            if (!s || s.enabled === false) continue;
            if (s.moduleId === 'video_mux' || s.moduleId === 'stem_separation') continue;
            const validOutputs = getValidStepAudioFiles(s, false);
            if (validOutputs.length > 0) {
              selectedStep = s;
              sourceTracks = validOutputs;
              sourceStepTitle = resolveStepTitle(s);
              break;
            }
          }
        }
      }
    }

    // 3. Fallback to source dubber tracks (00_исходные / workingDir)
    if (sourceTracks.length === 0) {
      let dubberTracks = Array.isArray(manifest?.sourceFiles?.dubberTracks)
        ? manifest.sourceFiles.dubberTracks.filter((f) => f?.path && fsSync.existsSync(f.path))
        : [];

      if (dubberTracks.length === 0 && workingDir && fsSync.existsSync(workingDir)) {
        const rawDir = path.join(workingDir, '00_исходные');
        const dirsToScan = [rawDir, workingDir].filter((d) => fsSync.existsSync(d));
        const seenNames = new Set();
        for (const d of dirsToScan) {
          try {
            const files = fsSync.readdirSync(d);
            for (const fn of files) {
              if (!audioExtRegex.test(fn)) continue;
              if (busFileRegex.test(fn) || fn.startsWith('temp_') || fn.includes('slice')) continue;
              const lower = fn.toLowerCase();
              if (seenNames.has(lower)) continue;
              seenNames.add(lower);
              dubberTracks.push({
                name: fn,
                path: path.join(d, fn)
              });
            }
            if (dubberTracks.length > 0) break;
          } catch (_) {}
        }
      }

      sourceTracks = dubberTracks;
      selectedStep = null;
      sourceStepTitle = 'Исходные дорожки даберов (без обработки модулями)';
    }

    return { selectedStep, sourceTracks, sourceStepTitle };
  }

  _buildSeFlacMetadata(track, baseVideoName, selectedStep, index, usedFlacNames) {
    const rawName = track.name || path.basename(track.path);
    const rawBase = path.basename(rawName, path.extname(rawName));

    // Detect track number or fix suffix from rawName or dubberNick
    const trackMatch = rawBase.match(/_дорожка(\d+)/i) || rawBase.match(/\[дорожка\s*(\d+)\]/i) || (track.dubberNick || '').match(/Дорожка\s*(\d+)/i);
    const fixMatch = rawBase.match(/(?:^|[_[\s-])(?:fix|фикс)\s*(\d*)(?:[_\]\s.-]|$)/i) || (track.dubberNick || '').match(/Фикс\s*(\d*)/i);

    let cleanNick = track.dubberNick || this._deriveDubberNickFromFilename(rawName, selectedStep?.prefix);
    if (!cleanNick || cleanNick === rawBase) {
      cleanNick = rawBase
        .replace(/^(?:\d{2}_[a-zA-Z0-9]+_)+/i, '')
        .replace(/^00_timed_/i, '')
        .replace(/^00_raw_/i, '');
    }

    // Strip parenthetical role badge and raw suffixes from cleanNick so we can format consistently
    cleanNick = String(cleanNick || '')
      .replace(/\((?:Дорожка|Фикс|Fix)\s*\d*\)/gi, '')
      .replace(/\[?(?:дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '')
      .replace(/_дорожка\d+/gi, '')
      .replace(/[_\s-]+$/, '')
      .trim();

    let layerSuffix = '';
    let roleLabel = 'Основная дорожка';
    if (/_main$/i.test(rawBase) || /\[главные\]/i.test(rawBase)) {
      layerSuffix = '_[главные]';
      roleLabel = 'Главные роли';
      cleanNick = cleanNick.replace(/_main$/i, '').replace(/\[главные\]/gi, '').trim();
    } else if (/_secondary$/i.test(rawBase) || /\[второстепенные\]/i.test(rawBase)) {
      layerSuffix = '_[второстепенные]';
      roleLabel = 'Второстепенные';
      cleanNick = cleanNick.replace(/_secondary$/i, '').replace(/\[второстепенные\]/gi, '').trim();
    } else if (fixMatch) {
      const fNum = fixMatch[1] ? fixMatch[1] : '';
      layerSuffix = fNum ? `_[фикс${fNum}]` : '_[фикс]';
      roleLabel = fNum ? `Фикс ${fNum}` : 'Фикс';
    } else if (trackMatch && trackMatch[1]) {
      layerSuffix = `_дорожка${trackMatch[1]}`;
      roleLabel = `Дорожка ${trackMatch[1]}`;
    }

    const safeNick = String(cleanNick || `Track_${index + 1}`).replace(/[<>:"/\\|?*]/g, '_').trim();
    let outFlacName = `${baseVideoName}_[${safeNick}]${layerSuffix}.flac`;
    let dupCounter = 2;
    while (usedFlacNames.has(outFlacName.toLowerCase())) {
      const fallbackSuffix = layerSuffix || `_дорожка${dupCounter}`;
      outFlacName = layerSuffix
        ? `${baseVideoName}_[${safeNick}_${dupCounter}]${layerSuffix}.flac`
        : `${baseVideoName}_[${safeNick}]${fallbackSuffix}.flac`;
      if (!layerSuffix && roleLabel === 'Основная дорожка') {
        roleLabel = `Дорожка ${dupCounter}`;
      }
      dupCounter++;
    }
    usedFlacNames.add(outFlacName.toLowerCase());

    return {
      outFlacName,
      cleanNick: safeNick,
      roleLabel,
      isFix: Boolean(fixMatch)
    };
  }

  async inspectTracksForSoundEngineerExport({
    episode,
    workingDir,
    baseDir,
    sourceStepId = 'latest'
  }) {
    const statusData = await this.getStatus({ episode, targetDir: workingDir, baseDir });
    const manifest = statusData?.manifest;
    if (!manifest) {
      return { tracks: [], sourceStepTitle: 'Манифест не найден' };
    }

    const { selectedStep, sourceTracks, sourceStepTitle } = this._resolveSourceTracksForSeExport(manifest, sourceStepId);
    const videoSource = manifest?.sourceFiles?.video?.path || episode?.rawPath;
    const baseVideoName = videoSource
      ? path.basename(videoSource, path.extname(videoSource))
      : `Episode_${episode?.number || 1}`;

    const usedFlacNames = new Set();
    const inspectedTracks = [];

    for (let i = 0; i < sourceTracks.length; i++) {
      const track = sourceTracks[i];
      const rawName = track.name || path.basename(track.path || '');
      const { outFlacName, cleanNick, roleLabel, isFix } = this._buildSeFlacMetadata(
        track,
        baseVideoName,
        selectedStep,
        i,
        usedFlacNames
      );
      const probe = await ExportService.probeAudioFileFast(track.path);
      inspectedTracks.push({
        id: track.path || rawName,
        path: track.path,
        name: rawName,
        dubberNick: cleanNick,
        roleLabel,
        isFix,
        exportFlacName: outFlacName,
        sizeBytes: probe.sizeBytes || track.size || 0,
        durationSec: probe.durationSec || 0,
        exists: probe.exists
      });
    }

    return {
      tracks: inspectedTracks,
      sourceStepTitle,
      baseVideoName
    };
  }

  /**
   * Export processed audio tracks from the Mixing pipeline (or selected step) into FLAC format
   * for an external Sound Engineer, along with the burned-in subtitle video and general subtitle file.
   */
  async exportProcessedToSoundEngineer({
    episode,
    workingDir,
    targetDir,
    baseDir,
    config,
    projectsData,
    participantsData,
    sourceStepId = 'latest',
    skipConversion = false,
    includeSubtitles = true,
    additionalProcessing = false,
    selectedTrackPaths = null,
    onProgress,
    onLog
  }) {
    const logFn = (msg, level = 'info', meta = null) => {
      log[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'](`[Mixing-ExportSE] ${msg}`);
      if (onLog) onLog(msg, level, meta);
    };

    const epDir = this.getEpisodeDir(episode, baseDir);
    const epName = path.basename(epDir) || `Серия_${episode?.number || 1}`;
    const exportDir = targetDir && String(targetDir).trim()
      ? path.resolve(String(targetDir).trim())
      : path.join(path.dirname(epDir), `${epName} для звукорежиссёра`);

    logFn(`Подготовка экспорта звукорежиссёру в папку: ${exportDir}`);
    await this.ensureDirectory(exportDir, logFn);

    const statusData = await this.getStatus({ episode, targetDir: workingDir, baseDir });
    const manifest = statusData?.manifest;
    if (!manifest) {
      throw new Error('Манифест сведения не найден. Сначала импортируйте дорожки в модуль Сведения.');
    }

    let { selectedStep, sourceTracks, sourceStepTitle } = this._resolveSourceTracksForSeExport(manifest, sourceStepId);

    if (Array.isArray(selectedTrackPaths) && selectedTrackPaths.length > 0) {
      const selectedSet = new Set(selectedTrackPaths.map(String));
      const filtered = sourceTracks.filter(
        (t) => selectedSet.has(String(t.path)) || selectedSet.has(String(t.name))
      );
      if (filtered.length > 0) {
        logFn(`Применён пользовательский выбор дорожек: выбрано ${filtered.length} из ${sourceTracks.length}`);
        sourceTracks = filtered;
      }
    }

    if (sourceTracks.length === 0) {
      throw new Error('Не найдено аудиодорожек для экспорта звукорежиссёру. Убедитесь, что дорожки импортированы в Сведение.');
    }

    logFn(`Источник дорожек для экспорта: «${sourceStepTitle}» (${sourceTracks.length} треков)`);

    const videoSource = manifest?.sourceFiles?.video?.path || episode?.rawPath;
    const subSource = manifest?.sourceFiles?.subtitles?.path || episode?.subPath;

    const baseVideoName = videoSource
      ? path.basename(videoSource, path.extname(videoSource))
      : `Episode_${episode?.number || 1}`;

    const exportedFiles = [];
    const exportLogLines = [
      `=== ОТЧЕТ ОБ ЭКСПОРТЕ ИЗ МОДУЛЯ СВЕДЕНИЯ ЗВУКОРЕЖИССЕРУ ===`,
      `Дата: ${new Date().toLocaleString('ru-RU')}`,
      `Серия: #${episode?.number || 1}`,
      `Папка назначения: ${exportDir}`,
      `Модуль-источник дорожек: ${sourceStepTitle}`,
      `Количество дорожек: ${sourceTracks.length}`,
      `Конвертация дорожек: WAV -> FLAC (48 кГц)`,
      `------------------------------------------------------------`
    ];

    if (onProgress) {
      onProgress({ percent: 5, message: `Подготовка экспорта (${sourceStepTitle})...` });
    }

    // 1. Export general subtitles with dubber roles
    let exportedSubPath = null;
    if (includeSubtitles !== false && subSource && fsSync.existsSync(subSource)) {
      const subExt = path.extname(subSource) || '.ass';
      exportedSubPath = path.join(exportDir, `${baseVideoName}_[субтитры_общие]${subExt}`);
      logFn(`Экспорт общих субтитров: ${path.basename(exportedSubPath)}`);
      if (onProgress) {
        onProgress({ percent: 10, message: 'Формирование общих субтитров с ролями...' });
      }
      try {
        const { exportFullAssWithRoles } = require('./subtitleService.cjs');
        let characterAliases = {};
        const projList = Array.isArray(projectsData)
          ? projectsData
          : (Array.isArray(projectsData?.projects) ? projectsData.projects : []);
        const parentProj = projList.find(
          (p) => p.id === episode?.projectId || (Array.isArray(p.episodes) && p.episodes.some((e) => e.id === episode?.id))
        ) || episode?.project;
        if (parentProj && parentProj.characterAliases) {
          characterAliases = parentProj.characterAliases;
        }
        const partList = Array.isArray(participantsData)
          ? participantsData
          : (Array.isArray(participantsData?.participants) ? participantsData.participants : []);
        await exportFullAssWithRoles(
          subSource,
          exportedSubPath,
          Array.isArray(episode?.assignments) ? episode.assignments : [],
          partList,
          characterAliases
        );
      } catch (subErr) {
        logFn(`Предупреждение при разметке ролей субтитров (${subErr.message}), копируем исходный файл субтитров.`, 'warn');
        await fs.copyFile(subSource, exportedSubPath);
      }
      exportedFiles.push({ type: 'subtitles', name: path.basename(exportedSubPath), path: exportedSubPath });
      exportLogLines.push(`[СУБТИТРЫ] ${path.basename(exportedSubPath)}`);
    }

    // 2. Convert & Export Audio Tracks from the processed module into FLAC
    const usedFlacNames = new Set();
    for (let i = 0; i < sourceTracks.length; i++) {
      const track = sourceTracks[i];
      const trackPctStart = 15 + Math.round((i / sourceTracks.length) * 50);
      const rawName = track.name || path.basename(track.path);
      const { outFlacName } = this._buildSeFlacMetadata(
        track,
        baseVideoName,
        selectedStep,
        i,
        usedFlacNames
      );

      const outFlacPath = path.join(exportDir, outFlacName);
      logFn(`[${i + 1}/${sourceTracks.length}] Конвертация в FLAC: ${rawName} -> ${outFlacName}`);
      if (onProgress) {
        onProgress({
          percent: trackPctStart,
          message: `Конвертация в FLAC (${i + 1}/${sourceTracks.length}): ${outFlacName}`
        });
      }

      try {
        const cmd = ffmpeg(track.path)
          .noVideo()
          .audioCodec('flac')
          .audioFrequency(48000)
          .outputOptions(['-compression_level 5'])
          .output(outFlacPath);

        await this._execFfmpeg(cmd, {
          logFn,
          outPath: outFlacPath,
          description: `FLAC экспорт ${outFlacName}`,
          onProgress: (p) => {
            if (onProgress && typeof p?.percent === 'number') {
              const stepSpan = Math.max(1, Math.round(50 / sourceTracks.length));
              const cur = Math.min(65, trackPctStart + Math.round((p.percent / 100) * stepSpan));
              onProgress({
                percent: cur,
                message: `Конвертация в FLAC (${i + 1}/${sourceTracks.length}): ${outFlacName} (${Math.round(p.percent)}%)`
              });
            }
          }
        });
      } catch (flacErr) {
        logFn(`Предупреждение FFmpeg при конвертации ${rawName} в FLAC (${flacErr.message}), создаем резервную копию.`, 'warn');
        await fs.copyFile(track.path, outFlacPath);
      }

      exportedFiles.push({
        type: 'audio_flac',
        name: outFlacName,
        path: outFlacPath,
        sourceName: rawName
      });
      exportLogLines.push(`[АУДИО FLAC] ${rawName}  -->  ${outFlacName}`);
    }

    // 3. Export Video (ONLY with burned-in sign/inscription subtitles, never all dialogue subtitles!)
    if (videoSource && fsSync.existsSync(videoSource)) {
      const vidExt = path.extname(videoSource) || '.mp4';
      if (skipConversion) {
        const outVideoCopy = path.join(exportDir, `${baseVideoName}[оригинал]${vidExt}`);
        logFn(`Копирование оригинального видео без перекодирования: ${path.basename(outVideoCopy)}`);
        if (onProgress) {
          onProgress({ percent: 75, message: 'Копирование видеофайла...' });
        }
        await fs.copyFile(videoSource, outVideoCopy);
        exportedFiles.push({ type: 'video', name: path.basename(outVideoCopy), path: outVideoCopy });
        exportLogLines.push(`[ВИДЕО ОРИГИНАЛ] ${path.basename(outVideoCopy)}`);
      } else {
        const ffmpegService = require('./ffmpegService.cjs');
        const { extractSignsAss } = require('./subtitleService.cjs');

        let hasSigns = false;
        let signsAssPath = null;
        if (subSource && fsSync.existsSync(subSource)) {
          signsAssPath = path.join(exportDir, `temp_signs_mixing_${Date.now()}.ass`);
          const projList = Array.isArray(projectsData)
            ? projectsData
            : (Array.isArray(projectsData?.projects) ? projectsData.projects : []);
          const parentProj = projList.find(
            (p) => p.id === episode?.projectId || (Array.isArray(p.episodes) && p.episodes.some((e) => e.id === episode?.id))
          ) || episode?.project;
          try {
            hasSigns = await extractSignsAss(subSource, signsAssPath, {
              assignments: Array.isArray(episode?.assignments) ? episode.assignments : [],
              characterAliases: parentProj?.characterAliases || null
            });
          } catch (signErr) {
            logFn(`Предупреждение при извлечении надписей из субтитров: ${signErr.message}`, 'warn');
            hasSigns = false;
          }
        }

        const suffix = hasSigns ? '_[с надписями]' : (additionalProcessing ? '_[обработка]' : '[копия]');
        const outTargetExt = (hasSigns || additionalProcessing) ? '.mp4' : vidExt;
        const outProcessedVideo = path.join(exportDir, `${baseVideoName}${suffix}${outTargetExt}`);

        try {
          if (hasSigns && signsAssPath) {
            logFn(`Вшивание надписей в видео: ${path.basename(outProcessedVideo)}`);
            if (onProgress) {
              onProgress({ percent: 70, message: 'Вшивание надписей в видео для звукорежиссера...' });
            }
            try {
              await ffmpegService.bakeSubtitles(
                videoSource,
                signsAssPath,
                outProcessedVideo,
                (p) => {
                  if (onProgress) {
                    const pct = typeof p === 'number' ? p : (p?.percent || 0);
                    onProgress({
                      percent: Math.min(98, 70 + Math.round((pct / 100) * 28)),
                      message: `Вшивание надписей в видео: ${Math.round(pct)}%`
                    });
                  }
                },
                (cmdLine) => logFn(`FFmpeg Signs: ${cmdLine}`),
                {
                  useNvenc: config?.useNvenc,
                  gpuIndex: config?.gpuIndex,
                  crf: 18,
                  additionalProcessing: !!additionalProcessing,
                  config: config || {}
                }
              );
            } catch (vidErr) {
              logFn(`Предупреждение при вшивании надписей в видео (${vidErr.message}), копируем исходное видео.`, 'warn');
              await fs.copyFile(videoSource, outProcessedVideo);
            }
          } else if (additionalProcessing) {
            logFn(`Надписей нет, транскодирование видео с доп. обработкой: ${path.basename(outProcessedVideo)}`);
            if (onProgress) {
              onProgress({ percent: 70, message: 'Транскодирование видео в MP4...' });
            }
            try {
              await ffmpegService.transcodeToMp4(
                videoSource,
                outProcessedVideo,
                (p) => {
                  if (onProgress) {
                    const pct = typeof p === 'number' ? p : (p?.percent || 0);
                    onProgress({
                      percent: Math.min(98, 70 + Math.round((pct / 100) * 28)),
                      message: `Конвертация видео: ${Math.round(pct)}%`
                    });
                  }
                },
                (cmdLine) => logFn(`FFmpeg Video: ${cmdLine}`),
                {
                  useNvenc: config?.useNvenc,
                  gpuIndex: config?.gpuIndex,
                  crf: 18,
                  additionalProcessing: true,
                  config: config || {}
                }
              );
            } catch (vidErr) {
              logFn(`Предупреждение при конвертации видео (${vidErr.message}), копируем исходное видео.`, 'warn');
              await fs.copyFile(videoSource, outProcessedVideo);
            }
          } else {
            logFn(`Надписей в субтитрах не обнаружено, прямое копирование видео: ${path.basename(outProcessedVideo)}`);
            if (onProgress) {
              onProgress({ percent: 75, message: 'Копирование видеофайла (надписей нет)...' });
            }
            await fs.copyFile(videoSource, outProcessedVideo);
          }
        } finally {
          if (signsAssPath) {
            await fs.unlink(signsAssPath).catch(() => {});
          }
        }

        exportedFiles.push({ type: 'video', name: path.basename(outProcessedVideo), path: outProcessedVideo });
        exportLogLines.push(`[ВИДЕО] ${path.basename(outProcessedVideo)}`);
      }
    }

    // 3B. Automatically export separated original stems (Vocals & M&E) if available
    try {
      const { resolveOriginalStems, exportOriginalStemsToDir } = require('../lib/originalStemsHelper.cjs');
      const resolvedStems = resolveOriginalStems({
        episode,
        projectsData,
        config,
        baseDir,
        epDir,
        workingDir: statusData?.workingDir || workingDir,
        manifest,
      });
      if (resolvedStems.hasStems) {
        const stemFormat = skipConversion ? 'wav' : 'flac';
        logFn(`Экспорт разделённых стемов оригинала (${stemFormat.toUpperCase()})...`);
        const exportedStems = await exportOriginalStemsToDir({
          vocalsPath: resolvedStems.vocalsPath,
          instrumentalPath: resolvedStems.instrumentalPath,
          targetDir: exportDir,
          baseVideoName,
          format: stemFormat,
          ffmpegInstance: ffmpeg,
          logFn,
        });
        for (const st of exportedStems) {
          exportedFiles.push({ type: st.type, name: st.name, path: st.path });
          exportLogLines.push(`[СТЕМ ОРИГИНАЛА] ${st.name}`);
          logFn(`Стем оригинала экспортирован: ${st.name}`);
        }
      }
    } catch (stemErr) {
      logFn(`Предупреждение при экспорте стемов оригинала: ${stemErr.message}`, 'warn');
    }

    // 4. Save export summary log
    try {
      const logFilePath = path.join(exportDir, 'ЭКСПОРТ_СВЕДЕНИЯ_ЛОГ.txt');
      await fs.writeFile(logFilePath, exportLogLines.join('\r\n'), 'utf8');
    } catch (e) {}

    logFn(`Экспорт звукорежиссёру успешно завершен! Выгружено FLAC-дорожек: ${sourceTracks.length} в папку ${exportDir}`);
    if (onProgress) {
      onProgress({ percent: 100, message: 'Экспорт звукорежиссеру в FLAC успешно завершен!' });
    }

    return {
      success: true,
      targetDir: exportDir,
      sourceStepId: selectedStep?.id || 'source',
      sourceStepTitle,
      exportedTracksCount: sourceTracks.length,
      files: exportedFiles
    };
  }

  /**
   * Safely replace an existing target file using retry and fallback strategies against Win32 / player file locks
   */
  async _safeReplaceFile(tempPath, targetPath, logFn = null) {
    if (!fsSync.existsSync(tempPath)) {
      throw new Error(`Временный файл ${tempPath} не найден для записи в ${targetPath}`);
    }

    const dir = path.dirname(targetPath);
    await this.ensureDirectory(dir, logFn);

    let lastErr = null;
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        if (fsSync.existsSync(targetPath)) {
          try {
            await fs.unlink(targetPath);
          } catch (unlinkErr) {
            // If direct unlink failed because file is locked by a player or sync service, try moving target to a trash temp name
            const trashTemp = path.join(dir, `.trash_${Date.now()}_${Math.random().toString(36).substring(2, 6)}_${path.basename(targetPath)}`);
            try {
              await fs.rename(targetPath, trashTemp);
              // Try to delete trash in background after 3 seconds
              setTimeout(() => { try { if (fsSync.existsSync(trashTemp)) fsSync.unlinkSync(trashTemp); } catch (e) {} }, 3000);
            } catch (trashErr) {}
          }
        }

        try {
          await fs.rename(tempPath, targetPath);
        } catch (renameErr) {
          // Fallback to copy + unlink (e.g. cross-volume or lock edge-case)
          await fs.copyFile(tempPath, targetPath);
          try { await fs.unlink(tempPath); } catch (e) {}
        }

        return targetPath;
      } catch (err) {
        lastErr = err;
        if (attempt < 6) {
          await new Promise(r => setTimeout(r, 120 * attempt));
        }
      }
    }

    // Final fallback: copyFile
    try {
      await fs.copyFile(tempPath, targetPath);
      try { await fs.unlink(tempPath); } catch (e) {}
      return targetPath;
    } catch (err) {
      const errMsg = `Не удалось перезаписать файл «${path.basename(targetPath)}» (Permission denied / занят другим процессом или плеером). Рекомендация: остановите воспроизведение или закройте сторонние плееры. ${lastErr?.message || err.message}`;
      if (logFn) logFn(errMsg, 'warn');
      throw new Error(errMsg);
    }
  }

  _isGluedVoiceBusTrack(track) {
    if (!track) return false;
    if (track.trackKey === 'voices_master') return true;
    const rawName = (track.name || path.basename(track.path || '')).toLowerCase();
    const rawNick = (track.dubberNick || track.baseDubberNick || '').toLowerCase();
    return (
      rawName.includes('voices_master') ||
      rawName.includes('склеенная шина голосов') ||
      rawName.includes('glued_voices') ||
      rawName.includes('mix_voices') ||
      rawNick.includes('voices_master') ||
      rawNick.includes('склеенная шина голосов') ||
      rawNick.includes('склеенная дорожка всех голосов')
    );
  }

  _deriveDubberNickFromFilename(filename = '', stepPrefix = '') {
    let base = path.basename(filename || '', path.extname(filename || ''));
    if (stepPrefix && base.startsWith(stepPrefix)) {
      base = base.slice(stepPrefix.length);
    } else {
      base = base
        .replace(/^00_timed_/i, '')
        .replace(/^(0[1-9]|1[0-9])_(ff_[a-z0-9]+|[a-z0-9]+)_/i, '')
        .replace(/^[0-9]{2}_[a-z0-9_]+?_/i, '');
    }
    const trMatch = base.match(/_(дорожка\d+|track\d+|layer\d+|take\d+)/i);
    const cleanNick = base
      .replace(/_(дорожка\d+|track\d+|layer\d+|take\d+)/gi, '')
      .replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '')
      .replace(/^[_\s-]+|[_\s-]+$/g, '')
      .trim();
    if (/^(voices_master|склеенная шина голосов|glued_voices|mix_voices)$/i.test(cleanNick) || cleanNick.toLowerCase().includes('voices_master') || cleanNick.toLowerCase().includes('склеенная шина голосов')) {
      return 'Склеенная шина голосов';
    }
    if (trMatch) {
      const trLabel = trMatch[1].replace(/дорожка/i, 'Дорожка ').replace(/track/i, 'Дорожка ');
      return `${cleanNick || base} (${trLabel.trim()})`;
    }
    return cleanNick || base || 'Даббер';
  }

  _getTrackKey(track, stepPrefix = '') {
    if (!track) return 'unknown';
    if (this._isGluedVoiceBusTrack(track)) {
      return 'voices_master';
    }
    const rawNick = track.dubberNick || this._deriveDubberNickFromFilename(track.name || path.basename(track.path || ''), stepPrefix);
    const trMatch = rawNick.match(/(?:дорожка|track|layer|take)\s*(\d+)/i) ||
                    (track.name || '').match(/_(?:дорожка|track|layer|take)(\d+)/i);
    const trNum = trMatch ? trMatch[1] : '1';
    const baseNick = rawNick
      .replace(/\s*\([^)]*\)/g, '')
      .replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '')
      .replace(/^00_timed_/i, '')
      .replace(/^[_\s-]+|[_\s-]+$/g, '')
      .toLowerCase()
      .trim();
    if (baseNick === 'voices_master' || baseNick.includes('склеенная шина голосов')) {
      return 'voices_master';
    }
    return `${baseNick || 'dubber'}__${trNum}`;
  }

  _resolveTrackOutName(track, inputFiles, index, prefix) {
    if (this._isGluedVoiceBusTrack(track) && (!Array.isArray(inputFiles) || inputFiles.length === 1)) {
      return `${prefix}voices_master.wav`;
    }
    const origBase = path.basename(track.path || track.name || '', path.extname(track.path || track.name || ''));
    const trMatch = origBase.match(/_(дорожка\d+|track\d+|layer\d+|take\d+)/i) || (track.name || '').match(/_(дорожка\d+|track\d+|layer\d+|take\d+)/i) || (track.dubberNick || '').match(/(дорожка\s*\d+|track\s*\d+)/i);
    const fallbackNick = this._deriveDubberNickFromFilename(origBase);
    const rawNick = track.baseDubberNick || track.dubberNick || fallbackNick || `dubber_${index + 1}`;
    const nick = rawNick.replace(/\s*\([^)]*\)/g, '').replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '').replace(/^00_timed_/i, '').replace(/^[_\s-]+|[_\s-]+$/g, '').trim() || `dubber_${index + 1}`;
    
    if (trMatch) {
      const normSuffix = trMatch[1].replace(/\s+/g, '').toLowerCase();
      return `${prefix}${nick}_${normSuffix}.wav`;
    }
    
    const sameNickTracks = inputFiles.filter(f => {
      const fRaw = f.baseDubberNick || f.dubberNick || this._deriveDubberNickFromFilename(f.name || '');
      const fNick = fRaw.replace(/\s*\([^)]*\)/g, '').replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '').replace(/^00_timed_/i, '').replace(/^[_\s-]+|[_\s-]+$/g, '').trim();
      return fNick.toLowerCase() === nick.toLowerCase();
    });
    
    if (sameNickTracks.length > 1) {
      const occ = inputFiles.slice(0, index + 1).filter(f => {
        const fRaw = f.baseDubberNick || f.dubberNick || this._deriveDubberNickFromFilename(f.name || '');
        const fNick = fRaw.replace(/\s*\([^)]*\)/g, '').replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '').replace(/^00_timed_/i, '').replace(/^[_\s-]+|[_\s-]+$/g, '').trim();
        return fNick.toLowerCase() === nick.toLowerCase();
      }).length;
      return `${prefix}${nick}_дорожка${occ}.wav`;
    }
    
    return `${prefix}${nick}.wav`;
  }

  _resolveTrackNick(track, inputFiles, index) {
    if (this._isGluedVoiceBusTrack(track) && (!Array.isArray(inputFiles) || inputFiles.length === 1)) {
      return 'Склеенная шина голосов';
    }
    const origBase = path.basename(track.path || track.name || '', path.extname(track.path || track.name || ''));
    const trMatch = origBase.match(/_(дорожка\d+|track\d+|layer\d+|take\d+)/i) || (track.name || '').match(/_(дорожка\d+|track\d+|layer\d+|take\d+)/i) || (track.dubberNick || '').match(/(дорожка\s*\d+|track\s*\d+)/i);
    const fallbackNick = this._deriveDubberNickFromFilename(origBase);
    const rawNick = track.baseDubberNick || track.dubberNick || fallbackNick || `dubber_${index + 1}`;
    const nick = rawNick.replace(/\s*\([^)]*\)/g, '').replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '').replace(/^00_timed_/i, '').replace(/^[_\s-]+|[_\s-]+$/g, '').trim() || `dubber_${index + 1}`;
    
    if (trMatch) {
      const trLabel = trMatch[1].replace(/дорожка\s*/i, 'Дорожка ').replace(/track\s*/i, 'Дорожка ');
      return `${nick} (${trLabel.trim()})`;
    }
    
    const sameNickTracks = inputFiles.filter(f => {
      const fRaw = f.baseDubberNick || f.dubberNick || this._deriveDubberNickFromFilename(f.name || '');
      const fNick = fRaw.replace(/\s*\([^)]*\)/g, '').replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '').replace(/^00_timed_/i, '').replace(/^[_\s-]+|[_\s-]+$/g, '').trim();
      return fNick.toLowerCase() === nick.toLowerCase();
    });
    
    if (sameNickTracks.length > 1) {
      const occ = inputFiles.slice(0, index + 1).filter(f => {
        const fRaw = f.baseDubberNick || f.dubberNick || this._deriveDubberNickFromFilename(f.name || '');
        const fNick = fRaw.replace(/\s*\([^)]*\)/g, '').replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '').replace(/^00_timed_/i, '').replace(/^[_\s-]+|[_\s-]+$/g, '').trim();
        return fNick.toLowerCase() === nick.toLowerCase();
      }).length;
      return `${nick} (Дорожка ${occ})`;
    }
    
    return nick;
  }

  _resolveTrackVolumePercent(track, timingMeta) {
    if (!timingMeta || !timingMeta.rolesVolumeMap) return 100;
    const volMap = timingMeta.rolesVolumeMap;
    const tName = (track.name || path.basename(track.path || '')).toLowerCase();
    const tNick = (track.dubberNick || '').toLowerCase();
    const baseNick = (track.baseDubberNick || tNick.replace(/\s*\([^)]*\)/g, '')).toLowerCase().replace(/^[_\s-]+|[_\s-]+$/g, '').trim();

    // 0. Direct key match in rolesVolumeMap
    if (track.dubberNick && volMap[track.dubberNick] !== undefined) {
      return Number(volMap[track.dubberNick]) || 100;
    }
    if (track.name && volMap[track.name] !== undefined) {
      return Number(volMap[track.name]) || 100;
    }

    // Extract track number from name or dubberNick
    const trMatch = tName.match(/_(?:дорожка|track|layer|take)(\d+)/i) || 
                   tNick.match(/(?:дорожка|track|layer|take)\s*(\d+)/i);
    const trNum = trMatch ? parseInt(trMatch[1], 10) : null;

    // 1. Precise match with track number if multi-track
    if (trNum !== null) {
      for (const [role, vol] of Object.entries(volMap)) {
        const rLower = role.toLowerCase();
        const rTrMatch = rLower.match(/(?:дорожка|track|layer|take)\s*(\d+)/i);
        const rTrNum = rTrMatch ? parseInt(rTrMatch[1], 10) : null;
        if (rTrNum === trNum && (rLower.includes(baseNick) || baseNick.includes(rLower.replace(/\s*\([^)]*\)/g, '').trim()))) {
          return Number(vol) || 100;
        }
      }
    }

    // 2. Exact match case-insensitive
    for (const [role, vol] of Object.entries(volMap)) {
      const rLower = role.toLowerCase();
      if (rLower === tNick || rLower === tName) {
        return Number(vol) || 100;
      }
    }

    // 3. Single track actor fallback
    if (trNum === null) {
      for (const [role, vol] of Object.entries(volMap)) {
        const rLower = role.toLowerCase();
        if (/(?:дорожка|track)\s*\d+/i.test(rLower)) continue;
        if (rLower.includes(baseNick) || baseNick.includes(rLower)) {
          return Number(vol) || 100;
        }
      }
    }

    return 100;
  }

  /**
   * Universal FFmpeg executor with deep command/stderr/progress logging and safe atomic file replacement
   */
  async _execFfmpeg(command, { logFn, onProgress, outPath, description = 'FFmpeg' } = {}) {
    if (this.isAborted) {
      throw new Error('Процесс сведения остановлен пользователем.');
    }

    let finalTarget = outPath;
    if (!finalTarget && Array.isArray(command._outputs) && command._outputs.length > 0) {
      finalTarget = command._outputs[0]?.target;
    }

    let tempOutPath = null;
    if (finalTarget && typeof finalTarget === 'string') {
      const ext = path.extname(finalTarget) || '.wav';
      const dir = path.dirname(finalTarget);
      await this.ensureDirectory(dir, logFn);

      const baseName = path.basename(finalTarget, ext);
      tempOutPath = path.join(dir, `.tmp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}_${baseName}${ext}`);

      // Substitute the output in fluent-ffmpeg so FFmpeg writes to a clean unlocked temp file
      if (!Array.isArray(command._outputs) || command._outputs.length === 0) {
        command.output(tempOutPath);
      } else {
        for (const out of command._outputs) {
          if (out) out.target = tempOutPath;
        }
        if (command._currentOutput) {
          command._currentOutput.target = tempOutPath;
        }
      }
    }

    // Always enforce overwrite flag (-y) to prevent FFmpeg hanging or permission prompts
    try {
      command.outputOptions(['-y']);
    } catch (e) {}

    this._activeFfmpegCommands.add(command);

    try {
      await new Promise((resolve, reject) => {
        const lastStderr = [];
        let commandLineStr = '';

        command
          .on('start', (cmdLine) => {
            if (this.isAborted) {
              try { command.kill('SIGKILL'); } catch (e) {}
              reject(new Error('Процесс сведения остановлен пользователем.'));
              return;
            }
            if (command.ffmpegProc) {
              trackProcess(command.ffmpegProc, description);
            }
            commandLineStr = cmdLine;
            console.log(`[Mixing:FFmpeg] 🚀 ${description} -> START:\n  ${cmdLine}`);
            if (logFn) logFn(`[FFmpeg] ${description}: ${cmdLine}`, 'debug');
          })
          .on('stderr', (stderrLine) => {
            lastStderr.push(stderrLine);
            if (lastStderr.length > 30) lastStderr.shift();
            if (stderrLine.includes('Error') || stderrLine.includes('failed') || stderrLine.includes('Invalid') || stderrLine.includes('fatal')) {
              console.warn(`[Mixing:FFmpeg:Stderr] ⚠️ ${stderrLine}`);
            }
          })
          .on('progress', (p) => {
            if (onProgress && p && typeof p.percent === 'number') {
              onProgress(p);
            }
          })
          .on('end', () => {
            this._activeFfmpegCommands.delete(command);
            resolve(tempOutPath || finalTarget);
          })
          .on('error', (err, stdout, stderr) => {
            this._activeFfmpegCommands.delete(command);
            if (this.isAborted || (err && /SIGKILL|killed|aborted/i.test(err.message))) {
              reject(new Error('Процесс сведения остановлен пользователем.'));
              return;
            }
            const detailStderr = (stderr || lastStderr.join('\n')).slice(-700);
            const fullErrMsg = `[FFmpeg Ошибка] ${description}: ${err.message}${detailStderr ? `\nДетали stderr:\n${detailStderr}` : ''}`;
            console.error(`[Mixing:FFmpeg:Fatal] ❌ ${fullErrMsg}\nКоманда: ${commandLineStr}`);
            if (logFn) logFn(fullErrMsg, 'error', { commandLine: commandLineStr, stderr: detailStderr });
            reject(new Error(fullErrMsg));
          })
          .run();
      });

      if (this.isAborted) {
        throw new Error('Процесс сведения остановлен пользователем.');
      }

      // If we used a temporary file, safely replace outPath with retries
      if (tempOutPath && finalTarget) {
        await this._safeReplaceFile(tempOutPath, finalTarget, logFn);
      }

      let sizeStr = '';
      if (finalTarget && fsSync.existsSync(finalTarget)) {
        const st = fsSync.statSync(finalTarget);
        sizeStr = `(${(st.size / 1024 / 1024).toFixed(2)} MB)`;
      }
      console.log(`[Mixing:FFmpeg] ✅ ${description} успешно завершено ${sizeStr}`);
      if (logFn) logFn(`[FFmpeg] Успешно: ${description} ${sizeStr}`, 'debug');

      return finalTarget;
    } catch (err) {
      this._activeFfmpegCommands.delete(command);
      if (tempOutPath && fsSync.existsSync(tempOutPath)) {
        try { await fs.unlink(tempOutPath); } catch (e) {}
      }
      throw err;
    }
  }

  /**
   * Ensure audio track physical loudness statistics (RMS, LUFS, Peak, NoiseFloor) exist for given tracks.
   * If missing (e.g. newly imported or re-mixing old series), measures them dynamically with FFmpeg ebur128.
   */
  async ensureTracksAnalysis(tracks = [], workingDir = '', logFn = null) {
    const analysisMap = {};
    const analysisFile = workingDir ? path.join(workingDir, 'track_analysis.json') : null;
    
    if (analysisFile && fsSync.existsSync(analysisFile)) {
      try {
        const cached = JSON.parse(fsSync.readFileSync(analysisFile, 'utf8'));
        Object.assign(analysisMap, cached);
      } catch (e) {}
    }

    for (let i = 0; i < tracks.length; i++) {
      const tr = tracks[i];
      if (!tr || !tr.path || !fsSync.existsSync(tr.path)) continue;

      const key = tr.path;
      const nameKey = tr.name || path.basename(tr.path);
      const nick = tr.dubberNick || nameKey;

      if (!analysisMap[key] && analysisMap[nameKey]) {
        analysisMap[key] = analysisMap[nameKey];
      }

      let stats = analysisMap[key];
      if (!stats || typeof stats.speechRmsDb !== 'number' || typeof stats.integratedLufsDb !== 'number') {
        if (logFn) logFn(`[Анализ громкости] Замер акустических параметров дорожки «${nick}»...`, 'debug');
        try {
          stats = await AudioAnalysisService.measureTrackStats(tr.path);
          analysisMap[key] = stats;
          analysisMap[nameKey] = stats;
          if (logFn) logFn(`[Анализ] «${nick}»: RMS ${stats.speechRmsDb} dB, LUFS ${stats.integratedLufsDb}, Peak ${stats.truePeakDb} dBFS`, 'debug');
        } catch (err) {
          log.warn(`[Mixing] Ошибка замера дорожки ${nick}:`, err.message);
          stats = {
            speechRmsDb: -24.0,
            peakDb: -1.0,
            integratedLufsDb: -23.0,
            loudnessRangeDb: 9.0,
            truePeakDb: -1.0,
            lufsThresholdDb: -33.0,
            noiseFloorDb: -52.0
          };
          analysisMap[key] = stats;
          analysisMap[nameKey] = stats;
        }
      }
    }

    if (analysisFile && Object.keys(analysisMap).length > 0) {
      try {
        await fs.writeFile(analysisFile, JSON.stringify(analysisMap, null, 2), 'utf8');
      } catch (e) {}
    }

    return analysisMap;
  }

  _extractAudioFromVideo(videoPath, outAudioPath, logFn) {
    const cmd = ffmpeg(videoPath)
      .noVideo()
      .audioCodec('pcm_s16le')
      .audioChannels(2)
      .audioFrequency(48000)
      .output(outAudioPath);

    return this._execFfmpeg(cmd, {
      logFn,
      outPath: outAudioPath,
      description: `Извлечение оригинального аудио из ${path.basename(videoPath)}`
    });
  }

  async runStep({ episode, targetDir, baseDir, stepId, onProgress, onLog, _fromChain = false }) {
    if (!_fromChain) {
      this.isAborted = false;
    }
    if (this.isAborted) {
      throw new Error('Процесс сведения остановлен пользователем.');
    }

    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    const statusData = await this.getStatus({ episode, targetDir: workingDir, baseDir });
    const manifest = statusData.manifest;

    const stepIndex = manifest.pipeline.findIndex(s => s.stepId === stepId);
    if (stepIndex === -1) {
      throw new Error(`Шаг конвейера с ID "${stepId}" не найден.`);
    }

    const step = manifest.pipeline[stepIndex];
    const logFn = (msg, level = 'info', meta = null) => {
      const tag = `[Mixing:${step.moduleId}]`;
      if (level === 'error') {
        console.error(`${tag} ❌ ${msg}`, meta || '');
        log.error(`${tag} ${msg}`);
      } else if (level === 'warn') {
        console.warn(`${tag} ⚠️ ${msg}`, meta || '');
        log.warn(`${tag} ${msg}`);
      } else {
        console.log(`${tag} ${msg}`, meta || '');
        log.info(`${tag} ${msg}`);
      }
      if (onLog) onLog(msg, level, { stepId: step.stepId, moduleId: step.moduleId, meta });
    };

    const startTime = Date.now();
    step.status = 'processing';
    step.error = null;
    await fs.writeFile(path.join(workingDir, 'mixing_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    try {
      const stepFolder = path.join(workingDir, `${String(stepIndex + 1).padStart(2, '0')}_${step.moduleId}`);
      await fs.mkdir(stepFolder, { recursive: true });

      const inputFiles = this._resolveInputsForStep(manifest, stepIndex);

      logFn(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
      logFn(`▶ [ШАГ ${stepIndex + 1}/${manifest.pipeline.length}] Запуск: «${step.title || step.moduleId}» (ID: ${step.moduleId})`);
      logFn(`  Папка этапа: ${stepFolder}`);
      logFn(`  Количество выбранных входных дорожек: ${inputFiles.length}`);
      inputFiles.forEach((f, idx) => {
        logFn(`    • [${idx + 1}/${inputFiles.length}] ${f.dubberNick || f.name} (${f.name})`, 'debug');
      });
      logFn(`  Параметры модуля: ${JSON.stringify(step.params || {})}`, 'debug', { params: step.params });

      let resultFiles = [];
      switch (step.moduleId) {
        case 'auto_timing':
          resultFiles = await this._execAutoTiming({ episode, workingDir, stepFolder, prefix: step.prefix, manifest, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'stage_mfa_lipsync':
        case 'mfa_lipsync':
          resultFiles = await this._execMfaLipsync({ episode, workingDir, stepFolder, prefix: step.prefix, manifest, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'acoustic_original_match':
        case 'acoustic_match_full':
        case 'acoustic_match_soft_reverb':
        case 'acoustic_match_dry_focus':
          resultFiles = await this._execAcousticMatch({ episode, workingDir, stepFolder, prefix: step.prefix, manifest, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'apply_fixes':
          resultFiles = await this._execApplyFixes({ episode, workingDir, stepFolder, prefix: step.prefix, manifest, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'auto_norm_phrases':
          resultFiles = await this._execAutoNormPhrases({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'uvr_denoise_lite':
        case 'uvr_denoise_foxjoy':
        case 'deepfilternet3':
        case 'uvr_denoise_full':
          resultFiles = await this._execUvrDenoiseLite({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: { modelId: step.moduleId, ...step.params }, logFn, onProgress });
          break;
        case 'inworld_voice_isolator':
          resultFiles = await this._execInworldVoiceIsolator({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: { modelId: step.moduleId, ...step.params }, logFn, onProgress });
          break;
        case 'ffmpeg_denoise':
          resultFiles = await this._execFfmpegDenoise({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'uvr_deecho_normal':
        case 'vst-spectral-dereverb':
        case 'reverb_foxjoy':
        case 'uvr_deecho_aggressive':
        case 'mdx_dereverb_room':
          resultFiles = await this._execUvrDeEchoNormal({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: { modelId: step.moduleId, ...step.params }, logFn, onProgress });
          break;
        case 'ffmpeg_deecho':
          resultFiles = await this._execFfmpegDeEcho({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'uvr_mdx_voc_ft':
        case 'uvr_mdx_inst_hq3':
        case 'kim_vocal_2':
        case 'htdemucs_ft':
        case 'htdemucs':
        case 'htdemucs_vocals_bgm':
        case 'mdx23c_8step':
        case 'hp_karaoke_uvr':
        case 'mel_band_roformer_vocals':
        case 'bs_roformer_viperx':
        case 'bs_roformer_cinema':
          resultFiles = await this._execStemSeparation({ episode, workingDir, stepFolder, prefix: step.prefix, manifest, inputFiles, params: { modelId: step.moduleId, ...step.params }, logFn, onProgress });
          break;
        case 'ffmpeg_vocal_remover':
          resultFiles = await this._execFfmpegVocalRemover({ episode, workingDir, stepFolder, prefix: step.prefix, manifest, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'voicefixer_fe':
          resultFiles = await this._execVoiceFixer({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'ffmpeg_harmonic_restorer':
          resultFiles = await this._execFfmpegHarmonicRestorer({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'voice_timbre_match':
          resultFiles = await this._execVoiceTimbreMatch({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'ffmpeg_timbre_eq':
          resultFiles = await this._execFfmpegTimbreEq({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'silence_gate':
          resultFiles = await this._execSilenceGate({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'phrase_norm':
          resultFiles = await this._execPhraseNorm({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'stage_loudness_norm':
        case 'loudness_norm':
          resultFiles = await this._execLoudnessNorm({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'ffmpeg_loudnorm':
          resultFiles = await this._execFfmpegLoudnorm({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'deesser':
          resultFiles = await this._execDeesser({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'de_plosive':
          resultFiles = await this._execDePlosive({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'vocal_thickener':
          resultFiles = await this._execVocalThickener({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'spectral_dereverb_lite':
          resultFiles = await this._execSpectralDeReverb({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'headroom_recovery':
          resultFiles = await this._execHeadroomRecovery({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'speech_leveler':
          resultFiles = await this._execSpeechLeveler({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'vocal_eq':
          resultFiles = await this._execVocalEq({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'voice_eq':
        case 'voice_compressor':
        case 'voice_deesser':
        case 'voice_reverb':
        case 'voice_limiter':
        case 'voice_master_strip':
          resultFiles = await this._execPedalboardDsp({ moduleId: step.moduleId, workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'ffmpeg_master_strip':
          resultFiles = await this._execFfmpegMasterStrip({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'airwindows_restore':
        case 'airwindows_saturate':
        case 'airwindows_dsp':
          resultFiles = await this._execAirwindowsDsp({ moduleId: step.moduleId, workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'ffmpeg_airwindows_strip':
          resultFiles = await this._execFfmpegAirwindowsStrip({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'vst3_rack_processor':
        case 'vst3_process': {
          const allCandidateFiles = this._resolveCandidateInputsForStep(manifest, stepIndex);
          resultFiles = await this._execVst3Plugin({
            episode,
            workingDir,
            stepFolder,
            stepId: step.stepId,
            prefix: step.prefix,
            manifest,
            inputFiles,
            allCandidateFiles,
            params: step.params,
            logFn,
            onProgress
          });
          break;
        }
        case 'glue_compress':
          resultFiles = await this._execGlueCompress({ workingDir, stepFolder, prefix: step.prefix, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'ducking':
          resultFiles = await this._execDucking({ episode, workingDir, stepFolder, prefix: step.prefix, manifest, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'master_audio_mix':
          resultFiles = await this._execMasterMix({ episode, workingDir, stepFolder, prefix: step.prefix, manifest, inputFiles, params: step.params, logFn, onProgress });
          break;
        case 'video_mux':
          resultFiles = await this._execVideoMux({ episode, workingDir, stepFolder, prefix: step.prefix, manifest, inputFiles, params: step.params, logFn, onProgress });
          break;
        default:
          throw new Error(`Неизвестный тип модуля: ${step.moduleId}`);
      }

      // Clean up any stale audio/video files in stepFolder that were not produced in this run
      try {
        const validResultPaths = new Set((resultFiles || []).map(rf => rf?.path ? path.resolve(rf.path).toLowerCase() : ''));
        if (validResultPaths.size > 0 && fsSync.existsSync(stepFolder)) {
          const existingEntries = fsSync.readdirSync(stepFolder);
          for (const entry of existingEntries) {
            if (!/\.(wav|mp3|flac|ogg|m4a|aac|mp4|mkv)$/i.test(entry)) continue;
            const fullEntryPath = path.join(stepFolder, entry);
            if (!validResultPaths.has(path.resolve(fullEntryPath).toLowerCase())) {
              try { fsSync.unlinkSync(fullEntryPath); } catch (_) {}
            }
          }
        }
      } catch (_) {}

      const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
      step.status = 'completed';
      step.outputFiles = resultFiles;
      step.error = null;
      step.updatedAt = new Date().toISOString();

      if (step.moduleId === 'video_mux' && resultFiles.length > 0) {
        manifest.finalVideo = resultFiles[0];
      }

      await fs.writeFile(path.join(workingDir, 'mixing_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
      await this.persistPipeline(manifest.pipeline, workingDir, episode, baseDir);
      logFn(`✔ Шаг «${step.moduleId}» успешно выполнен за ${elapsedSec}s! Создано файлов: ${resultFiles.length}`, 'info', {
        stepId: step.stepId,
        durationSec: elapsedSec,
        outputFiles: resultFiles
      });
      resultFiles.forEach((f, idx) => {
        logFn(`    ✓ [${idx + 1}/${resultFiles.length}] ${f.name} (${(f.size / (1024 * 1024)).toFixed(2)} MB)`, 'debug');
      });
      logFn(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);

      return {
        success: true,
        stepId: step.stepId,
        outputFiles: resultFiles,
        durationSec: elapsedSec
      };
    } catch (err) {
      const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
      const isUserAborted = this.isAborted || (err && /остановлен пользователем|отменена пользователем/i.test(err.message));
      step.status = isUserAborted ? 'idle' : 'error';
      step.error = err.message || String(err);
      await fs.writeFile(path.join(workingDir, 'mixing_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
      await this.persistPipeline(manifest.pipeline, workingDir, episode, baseDir);
      console.error(`[Mixing:Step:Error] 💥 Остановка шага ${step.moduleId} (${stepId}) за ${elapsedSec}s:`, err);
      logFn(`💥 ${isUserAborted ? 'ОСТАНОВЛЕНО ПОЛЬЗОВАТЕЛЕМ' : 'КРИТИЧЕСКАЯ ОШИБКА'} шага «${step.moduleId}» за ${elapsedSec}s: ${err.message}`, 'error', {
        stack: err.stack,
        stepId: step.stepId,
        moduleId: step.moduleId,
        params: step.params
      });
      throw err;
    }
  }

  _isOriginalSeparationStep(stepOrModId) {
    const mod = (typeof stepOrModId === 'string' ? stepOrModId : (stepOrModId?.moduleId || '')).toLowerCase();
    return [
      'htdemucs', 'htdemucs_ft', 'htdemucs_vocals_bgm', 'uvr_mdx_inst_hq3',
      'uvr_mdx_voc_ft', 'kim_vocal_2', 'mdx23c_8step', 'hp_karaoke_uvr',
      'mel_band_roformer_vocals', 'bs_roformer_viperx', 'bs_roformer_cinema',
      'separate', 'separate_stems', 'demucs', 'ffmpeg_vocal_remover'
    ].includes(mod) || mod.includes('roformer') || mod.includes('demucs') || mod.startsWith('uvr_mdx');
  }

  _isAcousticMatchStep(stepOrModId) {
    const mod = (typeof stepOrModId === 'string' ? stepOrModId : (stepOrModId?.moduleId || '')).toLowerCase();
    return [
      'acoustic_original_match',
      'acoustic_match_full',
      'acoustic_match_soft_reverb',
      'acoustic_match_dry_focus',
      'acoustic_matched'
    ].includes(mod) || mod.startsWith('acoustic_match');
  }

  _isNonDubberStep(step) {
    if (!step) return false;
    const mod = (step.moduleId || '').toLowerCase();
    if (this._isOriginalSeparationStep(mod)) return true;
    if (['ducking', 'master_audio_mix', 'video_mux'].includes(mod)) return true;
    return false;
  }

  /**
   * Checks whether a step belongs to the sequential Voice Processing Chain
   * (includes per-dubber processing, glue_compress, acoustic_original_match, and post-glue voice modules;
   * excludes original separation, sidechain ducking background output, master_audio_mix, and video_mux).
   */
  _isVoiceChainStep(stepOrModId) {
    const mod = (typeof stepOrModId === 'string' ? stepOrModId : (stepOrModId?.moduleId || '')).toLowerCase();
    if (!mod) return false;
    if (this._isOriginalSeparationStep(mod)) return false;
    if (['ducking', 'master_audio_mix', 'video_mux'].includes(mod)) return false;
    return true;
  }

  /**
   * Strictly finds the single immediately preceding enabled & completed voice chain step before `beforeStepIndex`.
   * Never accumulates or merges outputs from older steps.
   */
  _findLatestCompletedVoiceStep(manifest, beforeStepIndex) {
    const pipeline = manifest?.pipeline || [];
    const limit = typeof beforeStepIndex === 'number' ? Math.min(beforeStepIndex, pipeline.length) : pipeline.length;
    const glueStepIdx = pipeline.findIndex(s => s && s.enabled && s.moduleId === 'glue_compress');

    for (let i = limit - 1; i >= 0; i--) {
      const s = pipeline[i];
      if (!s || !s.enabled) continue;
      if (!this._isVoiceChainStep(s)) continue;
      let validOutputs = (s.outputFiles || []).filter(f => f && f.path && fsSync.existsSync(f.path));
      if (validOutputs.length > 0) {
        const isPostGlue = glueStepIdx !== -1 && i >= glueStepIdx;
        if (isPostGlue && (!s.customInputTracks || s.customInputTracks.length === 0) && validOutputs.length > 1) {
          // Safeguard: if an old run left multiple files in a post-glue step, pick the latest modified file
          validOutputs = [...validOutputs].sort((a, b) => {
            try {
              return fsSync.statSync(b.path).mtimeMs - fsSync.statSync(a.path).mtimeMs;
            } catch (_) {
              return 0;
            }
          }).slice(0, 1);
        }
        return {
          step: s,
          stepIndex: i,
          stepNumber: i + 1,
          isPostGlue,
          outputFiles: validOutputs
        };
      }
    }
    return null;
  }

  /**
   * Resolves all candidate input tracks entering a given step.
   * CRITICAL RULE:
   * - Every Voice Processing Module strictly receives ONLY the outputs of the immediately preceding voice module
   *   (or source dubber tracks if it is the first voice module). Never accumulates earlier steps (like step #5 glue_compress into step #10).
   * - Special modules (Original Separation, Acoustic Match, Ducking, Master Mix, Video Mux) receive their dedicated inputs,
   *   where the voice input is always strictly the latest preceding completed voice module.
   */
  /**
   * Resolves structured input slots (MixingInputSlot[]) for a given pipeline step.
   * Each slot clearly specifies what track type it accepts and lists the tracks assigned to that slot.
   */
  _resolveInputSlotsForStep(manifest, stepIndex, episode = null) {
    const currentStep = manifest?.pipeline?.[stepIndex];
    if (!currentStep) return [];

    const moduleId = currentStep.moduleId;
    const excludedSet = new Set(Array.isArray(currentStep.excludedTrackKeys) ? currentStep.excludedTrackKeys : []);
    const customTracks = Array.isArray(currentStep.customInputTracks) ? currentStep.customInputTracks : [];
    const allSteps = manifest.pipeline || [];
    const searchEnd = stepIndex > 0 ? stepIndex : allSteps.length;

    // Determine if this step is located after glue_compress
    const glueIdx = allSteps.findIndex(s => s && s.enabled && s.moduleId === 'glue_compress');
    const isPostGlue = glueIdx !== -1 && stepIndex > glueIdx && this._isVoiceChainStep(currentStep);

    const slotDefs = this._getModuleSlotsSummary(moduleId, isPostGlue);

    const markExcluded = (item, slotDef) => {
      const key = item.trackKey || this._getTrackKey(item);
      const isExcl = excludedSet.has(key) || (item.path && excludedSet.has(item.path)) || (item.name && excludedSet.has(item.name));
      return {
        ...item,
        trackKey: key,
        excluded: isExcl,
        slotId: slotDef.slotId,
        slotTitle: slotDef.title,
        slotType: slotDef.slotType,
        acceptedTypeLabel: slotDef.acceptedTypeLabel
      };
    };

    const resolveCustomForSlot = (slotDef, isDefaultSlot) => {
      const matched = [];
      for (const ct of customTracks) {
        if (!ct || !ct.path || !fsSync.existsSync(ct.path)) continue;
        const belongsToSlot = ct.slotId
          ? ct.slotId === slotDef.slotId
          : isDefaultSlot;
        if (belongsToSlot) {
          const cKey = ct.trackKey || `${slotDef.slotId}__${this._getTrackKey(ct)}`;
          matched.push(markExcluded({
            ...ct,
            trackKey: cKey,
            dubberNick: ct.dubberNick || this._deriveDubberNickFromFilename(ct.name),
            isCustom: true,
            sourceLabel: `Добавлена вручную в слот «${slotDef.title}»`
          }, slotDef));
        }
      }
      return matched;
    };

    const resolvePrevVoiceTracks = (slotDef) => {
      const list = [];
      const prevVoice = this._findLatestCompletedVoiceStep(manifest, searchEnd);
      if (prevVoice && prevVoice.outputFiles.length > 0) {
        for (let vIdx = 0; vIdx < prevVoice.outputFiles.length; vIdx++) {
          const vf = prevVoice.outputFiles[vIdx];
          if (!vf || !vf.path || !fsSync.existsSync(vf.path)) continue;
          const isSingleBus = prevVoice.isPostGlue || this._isGluedVoiceBusTrack(vf) || prevVoice.outputFiles.length === 1;
          const key = isSingleBus ? 'voices_master' : this._getTrackKey(vf, prevVoice.step.prefix);
          const nick = isSingleBus
            ? 'Склеенная шина голосов (voices_master)'
            : (vf.dubberNick || this._deriveDubberNickFromFilename(vf.name, prevVoice.step.prefix));
          list.push(markExcluded({
            ...vf,
            trackKey: key,
            dubberNick: nick,
            sourceLabel: `Из шага #${prevVoice.stepNumber} (${prevVoice.step.moduleId})`
          }, slotDef));
        }
      } else {
        const baseDubbers = manifest.sourceFiles?.dubberTracks || [];
        for (let idx = 0; idx < baseDubbers.length; idx++) {
          const tr = baseDubbers[idx];
          if (!tr || !tr.path) continue;
          const isFix = /(?:^|[_[\s-])(fix|фикс)(?:\d*|[_\]\s.-]|$)/i.test(tr.name || tr.path || '');
          if (moduleId === 'apply_fixes' && slotDef.slotId === 'dubber_tracks' && isFix) {
            continue;
          }
          const key = this._getTrackKey(tr);
          list.push(markExcluded({
            ...tr,
            trackKey: key,
            dubberNick: tr.dubberNick || this._deriveDubberNickFromFilename(tr.name),
            sourceLabel: 'Исходная дорожка даббера'
          }, slotDef));
        }
      }
      return list;
    };

    return slotDefs.map((slotDef, idx) => {
      const tracks = [];
      const isDefaultSlot = idx === 0;

      if (slotDef.slotType === 'original_audio') {
        if (manifest.sourceFiles?.originalAudio?.path && fsSync.existsSync(manifest.sourceFiles.originalAudio.path)) {
          tracks.push(markExcluded({
            ...manifest.sourceFiles.originalAudio,
            trackKey: 'original_audio',
            dubberNick: 'Оригинальное аудио серии',
            sourceLabel: 'Из видео исходника серии'
          }, slotDef));
        }
      } else if (slotDef.slotType === 'original_vocals') {
        let origVocalFile = null;
        let origVocalStepNum = null;
        for (let i = 0; i < allSteps.length; i++) {
          const s = allSteps[i];
          if (!s || !this._isOriginalSeparationStep(s.moduleId) || !Array.isArray(s.outputFiles)) continue;
          for (const f of s.outputFiles) {
            if (!f || !f.path || !fsSync.existsSync(f.path)) continue;
            const lower = path.basename(f.path).toLowerCase();
            if (
              !AudioAnalysisService.isUnseparatedOriginalAudio(f.path) &&
              (f.type === 'vocals' || lower.includes('vocal'))
            ) {
              origVocalFile = f;
              origVocalStepNum = i + 1;
            }
          }
        }
        if (origVocalFile) {
          tracks.push(markExcluded({
            ...origVocalFile,
            trackKey: 'original_vocals',
            dubberNick: 'Вокал оригинала (vocals.wav)',
            sourceLabel: `Из шага #${origVocalStepNum} (Разделение оригинала)`
          }, slotDef));
        } else if (manifest.sourceFiles?.originalVocals?.path && fsSync.existsSync(manifest.sourceFiles.originalVocals.path)) {
          tracks.push(markExcluded({
            ...manifest.sourceFiles.originalVocals,
            trackKey: 'original_vocals',
            dubberNick: 'Вокал оригинала (vocals.wav)',
            sourceLabel: 'Исходный вокал оригинала'
          }, slotDef));
        }
      } else if (slotDef.slotType === 'voices_master') {
        const prevVoice = this._findLatestCompletedVoiceStep(manifest, searchEnd);
        if (prevVoice && prevVoice.outputFiles.length > 0) {
          for (let vIdx = 0; vIdx < prevVoice.outputFiles.length; vIdx++) {
            const vf = prevVoice.outputFiles[vIdx];
            if (!vf || !vf.path || !fsSync.existsSync(vf.path)) continue;
            const isSingleBus = prevVoice.isPostGlue || prevVoice.outputFiles.length === 1;
            const key = isSingleBus ? 'voices_master' : this._getTrackKey(vf, prevVoice.step.prefix);
            const nick = isSingleBus
              ? 'Склеенная шина всех голосов (voices_master)'
              : (vf.dubberNick || this._deriveDubberNickFromFilename(vf.name, prevVoice.step.prefix));
            tracks.push(markExcluded({
              ...vf,
              trackKey: key,
              dubberNick: nick,
              sourceLabel: `Из шага #${prevVoice.stepNumber} (${prevVoice.step.moduleId})`
            }, slotDef));
          }
        } else {
          for (let i = 0; i < allSteps.length; i++) {
            const s = allSteps[i];
            if (!s || s.moduleId !== 'glue_compress' || !Array.isArray(s.outputFiles) || s.outputFiles.length === 0) continue;
            const gf = s.outputFiles[0];
            if (gf && gf.path && fsSync.existsSync(gf.path)) {
              tracks.push(markExcluded({
                ...gf,
                trackKey: 'voices_master',
                dubberNick: 'Склеенная шина всех голосов (voices_master)',
                sourceLabel: `Из шага #${i + 1} (Склейка голосов)`
              }, slotDef));
              break;
            }
          }
        }
      } else if (slotDef.slotType === 'sidechain_voice') {
        const prevVoice = this._findLatestCompletedVoiceStep(manifest, searchEnd);
        if (prevVoice && prevVoice.outputFiles.length > 0) {
          for (let vIdx = 0; vIdx < prevVoice.outputFiles.length; vIdx++) {
            const vf = prevVoice.outputFiles[vIdx];
            if (!vf || !vf.path || !fsSync.existsSync(vf.path)) continue;
            const isSingleBus = prevVoice.isPostGlue || prevVoice.outputFiles.length === 1;
            const key = isSingleBus ? 'voices_master' : this._getTrackKey(vf, prevVoice.step.prefix);
            const nick = isSingleBus
              ? 'Управляющая шина голосов (Sidechain Key)'
              : (vf.dubberNick || this._deriveDubberNickFromFilename(vf.name, prevVoice.step.prefix));
            tracks.push(markExcluded({
              ...vf,
              trackKey: key,
              dubberNick: nick,
              sourceLabel: `Из шага #${prevVoice.stepNumber} (${prevVoice.step.moduleId})`
            }, slotDef));
          }
        }
      } else if (slotDef.slotType === 'background_audio') {
        let bgFile = null;
        let bgLabel = '';
        let bgNick = 'Фоновая дорожка (M&E / Оригинал)';
        if (moduleId === 'master_audio_mix') {
          for (let i = searchEnd - 1; i >= 0; i--) {
            const s = allSteps[i];
            if (s && s.enabled && s.moduleId === 'ducking' && Array.isArray(s.outputFiles) && s.outputFiles[0]?.path && fsSync.existsSync(s.outputFiles[0].path)) {
              bgFile = s.outputFiles[0];
              bgLabel = `Из шага #${i + 1} (Сайдчейн-даккинг)`;
              bgNick = 'Приглушенный фон оригинала (Ducked)';
              break;
            }
          }
        }
        if (!bgFile) {
          for (let i = searchEnd - 1; i >= 0; i--) {
            const s = allSteps[i];
            if (s && s.enabled && this._isOriginalSeparationStep(s.moduleId) && Array.isArray(s.outputFiles)) {
              const inst = s.outputFiles.find(f => f && f.path && fsSync.existsSync(f.path) && (f.type === 'instrumental' || /no_vocals|instrumental|_me\.wav/i.test(f.name || '')));
              if (inst) {
                bgFile = inst;
                bgLabel = `Из шага #${i + 1} (Инструментал оригинала M&E)`;
                bgNick = 'Инструментал оригинала (M&E)';
                break;
              }
            }
          }
        }
        if (!bgFile && manifest.sourceFiles?.originalAudio?.path && fsSync.existsSync(manifest.sourceFiles.originalAudio.path)) {
          bgFile = manifest.sourceFiles.originalAudio;
          bgLabel = 'Исходник серии';
          bgNick = 'Оригинальное аудио серии (Фон)';
        }
        if (bgFile) {
          tracks.push(markExcluded({
            ...bgFile,
            trackKey: 'background_audio',
            dubberNick: bgNick,
            sourceLabel: bgLabel
          }, slotDef));
        }
      } else if (slotDef.slotType === 'master_audio') {
        for (let i = searchEnd - 1; i >= 0; i--) {
          const s = allSteps[i];
          if (s && s.moduleId === 'master_audio_mix' && Array.isArray(s.outputFiles) && s.outputFiles.length > 0) {
            const mf = s.outputFiles[0];
            if (mf && mf.path && fsSync.existsSync(mf.path)) {
              tracks.push(markExcluded({
                ...mf,
                trackKey: 'master_audio',
                dubberNick: 'Сведенный мастер-звук (master_audio.wav)',
                sourceLabel: `Из шага #${i + 1} (Мастер-микс аудио)`
              }, slotDef));
              break;
            }
          }
        }
      } else if (slotDef.slotType === 'video_stream') {
        const vidObj = manifest.sourceFiles?.video;
        if (vidObj && vidObj.path && fsSync.existsSync(vidObj.path)) {
          tracks.push(markExcluded({
            ...vidObj,
            trackKey: 'video_stream',
            dubberNick: `Видеоряд серии (${vidObj.name})`,
            sourceLabel: 'Исходный видеофайл серии'
          }, slotDef));
        } else if (episode?.rawPath && fsSync.existsSync(episode.rawPath)) {
          const st = fsSync.statSync(episode.rawPath);
          tracks.push(markExcluded({
            name: path.basename(episode.rawPath),
            path: episode.rawPath,
            size: st.size,
            exists: true,
            trackKey: 'video_stream',
            dubberNick: `Видеоряд серии (${path.basename(episode.rawPath)})`,
            sourceLabel: 'Исходный видеофайл серии'
          }, slotDef));
        }
      } else if (slotDef.slotType === 'subtitles') {
        const subObj = manifest.sourceFiles?.subtitles;
        if (subObj && subObj.path && fsSync.existsSync(subObj.path)) {
          tracks.push(markExcluded({
            ...subObj,
            trackKey: 'subtitles_file',
            dubberNick: `Субтитры (${subObj.name})`,
            sourceLabel: 'Файл тайминга и реплик (.ass/.srt)'
          }, slotDef));
        } else if (episode?.subPath && fsSync.existsSync(episode.subPath)) {
          const st = fsSync.statSync(episode.subPath);
          tracks.push(markExcluded({
            name: path.basename(episode.subPath),
            path: episode.subPath,
            size: st.size,
            exists: true,
            trackKey: 'subtitles_file',
            dubberNick: `Субтитры (${path.basename(episode.subPath)})`,
            sourceLabel: 'Файл тайминга и реплик (.ass/.srt)'
          }, slotDef));
        }
      } else if (slotDef.slotType === 'fix_tracks') {
        const baseDubbers = manifest.sourceFiles?.dubberTracks || [];
        for (const tr of baseDubbers) {
          if (!tr || !tr.path) continue;
          const isFix = /(?:^|[_[\s-])(fix|фикс)(?:\d*|[_\]\s.-]|$)/i.test(tr.name || tr.path || '');
          if (isFix) {
            const key = this._getTrackKey(tr);
            tracks.push(markExcluded({
              ...tr,
              trackKey: key,
              dubberNick: tr.dubberNick || this._deriveDubberNickFromFilename(tr.name),
              sourceLabel: 'Дорожка фиксов даббера'
            }, slotDef));
          }
        }
      } else {
        // Default: dubber_tracks
        tracks.push(...resolvePrevVoiceTracks(slotDef));
      }

      // Append any custom tracks explicitly added to this slot
      const customInSlot = resolveCustomForSlot(slotDef, isDefaultSlot);
      if (customInSlot.length > 0) {
        if (!slotDef.allowMultiple) {
          // If the user explicitly added a custom file to a single-file slot (e.g. custom background, custom video, custom subtitles, custom vocal ref),
          // place the custom track first and mark auto-resolved ones or replace them if needed
          tracks.push(...customInSlot);
        } else {
          tracks.push(...customInSlot);
        }
      }

      return {
        ...slotDef,
        tracks
      };
    });
  }

  /**
   * Resolves all candidate input tracks entering a given step.
   * Flattens the structured inputSlots so every track carries its slotId, slotTitle, and acceptedTypeLabel.
   */
  _resolveCandidateInputsForStep(manifest, stepIndex, episode = null) {
    const slots = this._resolveInputSlotsForStep(manifest, stepIndex, episode);
    const allTracks = [];
    for (const slot of slots) {
      for (const tr of (slot.tracks || [])) {
        allTracks.push(tr);
      }
    }
    return allTracks;
  }

  _resolveInputsForStep(manifest, stepIndex, episode = null) {
    const candidates = this._resolveCandidateInputsForStep(manifest, stepIndex, episode);
    return candidates.filter(t => !t.excluded);
  }

  /**
   * EXEC: Auto Timing (aligns phrases by subtitles & resolves overlaps)
   */
  async _execAutoTiming({ episode, workingDir, stepFolder, prefix, manifest, inputFiles, params, logFn, onProgress }) {
    const minGapSec = Number(params.minGapSec ?? 0.12);
    const leadInSec = Number(params.leadInSec ?? 0.05);
    const silenceThresholdDb = Number(params.silenceThresholdDb ?? -45.0);
    const minSilenceDuration = Number(params.minSilenceDuration ?? 0.20);
    const preventCollisions = params.preventCollisions !== false;

    const customSubInput = (inputFiles || []).find(f => f && (f.slotId === 'subtitles' || f.trackKey === 'subtitles_file' || /\.(ass|srt|vtt)$/i.test(f.name || f.path || '')) && f.path && fsSync.existsSync(f.path));
    const subPath = customSubInput?.path || manifest.sourceFiles?.subtitles?.path || episode?.subPath;

    const voiceInputFiles = (inputFiles || []).filter(f => f && f.slotId !== 'subtitles' && f.trackKey !== 'subtitles_file' && !/\.(ass|srt|vtt|json)$/i.test(f.name || f.path || ''));

    if (voiceInputFiles.length === 0) {
      throw new Error('Нет входных дорожек дабберов в Слоте 1 для выполнения автотайминга.');
    }

    logFn(`Запуск автотайминга для ${voiceInputFiles.length} дорожек (зазор: ${minGapSec}s, предвход: ${leadInSec}s, порог тишины: ${silenceThresholdDb}dB, мин. пауза: ${minSilenceDuration}s)...`);

    // Prepare audio track structures for AutoTimingService
    const audioFiles = voiceInputFiles.map(f => ({
      path: f.path,
      id: f.id || f.name,
      uploadedById: f.uploadedById,
      type: f.slotId === 'fix_tracks' || f.name.toLowerCase().includes('fix') || f.name.toLowerCase().includes('фикс') ? 'FIXES' : 'DUBBER_FILE'
    }));

    const matchResult = await AutoTimingService.matchActorsWithAudioTracks(
      subPath,
      audioFiles,
      [],
      {},
      episode?.assignments || []
    );

    logFn(`Сопоставлено дорожек с ролями: ${matchResult.matchedTracks.length} из ${voiceInputFiles.length}`);

    let timedResult = null;
    if (matchResult.matchedTracks.length > 0) {
      timedResult = await AutoTimingService.alignProjectAndResolveCollisions({
        subPath,
        matchedTracks: matchResult.matchedTracks,
        options: {
          minGapSec,
          leadInSec,
          silenceThresholdDb,
          minSilenceDuration,
          preventCollisions,
          episode,
          workingDir,
          manifest
        }
      });

      if (timedResult) {
        if (Array.isArray(timedResult.collisionLogs)) {
          timedResult.collisionLogs.forEach(msg => logFn(msg));
        }
        try {
          await this.saveTimingMetadata({
            episode,
            targetDir: workingDir,
            timingMetadata: {
              updatedAt: new Date().toISOString(),
              unisonPhrasesCount: timedResult.unisonPhrasesCount || 0,
              intentionalOverlaps: timedResult.intentionalOverlaps || []
            }
          });
        } catch (metaErr) {}
      }
    }

    const results = [];
    for (let i = 0; i < voiceInputFiles.length; i++) {
      const track = voiceInputFiles[i];
      const nick = track.dubberNick || `dubber_${i+1}`;
      const sameNickCount = voiceInputFiles.filter(f => (f.dubberNick || `dubber`) === nick).length;
      const nickOccurrences = voiceInputFiles.slice(0, i + 1).filter(f => (f.dubberNick || `dubber`) === nick).length;
      const trackSuffix = sameNickCount > 1 ? `_дорожка${nickOccurrences}` : '';
      const outName = `${prefix}${nick}${trackSuffix}.wav`;
      const outPath = path.join(stepFolder, outName);

      logFn(`[${i+1}/${voiceInputFiles.length}] Рендеринг оттаймленной дорожки для «${nick}»...`);

      const matchedItem = timedResult?.trackPhraseResults?.find(t => t.track.trackPath === track.path);
      if (matchedItem && matchedItem.phrases && matchedItem.phrases.length > 0) {
        await AutoTimingService.assembleMultiSourceTrack(
          track.path,
          matchedItem.phrases,
          outPath,
          {}
        );
      } else {
        // Fallback: copy source audio to ensure 100% reliability
        await fs.copyFile(track.path, outPath);
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });

      if (onProgress) {
        onProgress({ percent: Math.round(((i + 1) / voiceInputFiles.length) * 100), message: `Автотайминг: ${nick}` });
      }
    }

    return results;
  }

  /**
   * EXEC: Montreal Forced Aligner (MFA) Phonetic Lipsync Aligner
   * Compares phonetic alignments of dubber voice tracks with original vocals track (vocals.wav)
   * to calculate time stretch ratios and apply atempo/rubberband time-stretching per phrase.
   */
  async _execMfaLipsync({ episode, workingDir, stepFolder, prefix, manifest, inputFiles, params, logFn, onProgress }) {
    const slotOrigVocal = (inputFiles || []).find(f => f && (f.slotId === 'original_vocals' || f.trackKey === 'original_vocals') && f.path && fsSync.existsSync(f.path));
    const slotSubFile = (inputFiles || []).find(f => f && (f.slotId === 'subtitles' || f.trackKey === 'subtitles_file' || /\.(ass|srt|vtt|json)$/i.test(f.name || f.path || '')) && f.path && fsSync.existsSync(f.path));

    const voiceInputFiles = (inputFiles || []).filter(f =>
      f &&
      f.slotId !== 'original_vocals' &&
      f.trackKey !== 'original_vocals' &&
      f.slotId !== 'subtitles' &&
      f.trackKey !== 'subtitles_file' &&
      !/\.(ass|srt|vtt|json)$/i.test(f.name || f.path || '')
    );

    if (voiceInputFiles.length === 0) {
      throw new Error('Нет входных дорожек дабберов в Слоте 1 для выполнения MFA Phonetic Lipsync.');
    }

    logFn(`[MFA Lipsync] Запуск фонетического липсинка для ${voiceInputFiles.length} дорожек...`);

    // 1. Resolve original vocals audio path (Slot 2)
    let origVocalsPath = slotOrigVocal?.path || manifest.sourceFiles?.originalVocals?.path || '';
    if (!origVocalsPath || !fsSync.existsSync(origVocalsPath)) {
      try {
        const manifestDir = workingDir;
        const demucsDirs = fsSync.readdirSync(manifestDir).filter(d => d.includes('demucs') || d.includes('separation') || d.includes('uvr'));
        for (const d of demucsDirs) {
          const potentialVocals = path.join(manifestDir, d, 'vocals.wav');
          if (fsSync.existsSync(potentialVocals)) {
            origVocalsPath = potentialVocals;
            break;
          }
        }
      } catch (e) {}
    }

    if (origVocalsPath && fsSync.existsSync(origVocalsPath)) {
      logFn(`Найден исходный вокал (Слот 2) для сопоставления липсинка: ${path.basename(origVocalsPath)}`);
    } else {
      logFn(`⚠️ Исходный отделенный вокал оригинала (Слот 2) не найден. Использование временных интервалов субтитров.`, 'warn');
      origVocalsPath = '';
    }

    // 2. Resolve or create subtitles JSON file (Slot 3)
    const subPath = slotSubFile?.path || manifest.sourceFiles?.subtitles?.path || episode?.subPath;
    let tempSubJsonPath = path.join(stepFolder, 'subtitles_for_mfa.json');
    let subtitlesList = [];

    if (subPath && fsSync.existsSync(subPath)) {
      try {
        if (subPath.endsWith('.json')) {
          subtitlesList = JSON.parse(fsSync.readFileSync(subPath, 'utf8'));
        } else {
          const content = fsSync.readFileSync(subPath, 'utf8');
          subtitlesList = AutoTimingService._parseSubtitlesToPhrases ? AutoTimingService._parseSubtitlesToPhrases(content) : [];
          if (!Array.isArray(subtitlesList) || subtitlesList.length === 0) {
            const lines = content.split(/\r?\n/);
            lines.forEach((line, idx) => {
              if (line.startsWith('Dialogue:')) {
                const parts = line.split(',');
                if (parts.length >= 10) {
                  const startStr = parts[1].trim();
                  const endStr = parts[2].trim();
                  const textStr = parts.slice(9).join(',').replace(/\{[^}]+\}/g, '').trim();
                  
                  const parseTime = (tStr) => {
                    const [h, m, sMs] = tStr.split(':');
                    return parseFloat(h) * 3600 + parseFloat(m) * 60 + parseFloat(sMs);
                  };
                  
                  const startSec = parseTime(startStr);
                  const endSec = parseTime(endStr);
                  if (!isNaN(startSec) && !isNaN(endSec) && endSec > startSec) {
                    subtitlesList.push({
                      id: `line_${idx+1}`,
                      text: textStr || '...',
                      startSec,
                      endSec
                    });
                  }
                }
              }
            });
          }
        }
      } catch (err) {
        logFn(`⚠️ Ошибка чтения файла субтитров (${err.message}).`, 'warn');
      }
    }

    if (!subtitlesList || subtitlesList.length === 0) {
      throw new Error('Субтитры серии (Слот 3) не найдены или пусты. Для работы фонетического липсинка MFA необходим файл субтитров (.ass/.srt).');
    }

    fsSync.writeFileSync(tempSubJsonPath, JSON.stringify(subtitlesList, null, 2), 'utf8');

    const results = [];
    const autoApplyStretch = params?.autoApplyStretch !== false;
    const maxDriftMs = Number(params?.maxDriftMs ?? 50.0);
    const minTimeStretch = Number(params?.minTimeStretch ?? 0.75);
    const maxTimeStretch = Number(params?.maxTimeStretch ?? 1.35);
    const confidenceThreshold = Number(params?.confidenceThreshold ?? 0.50);

    try {
      for (let i = 0; i < voiceInputFiles.length; i++) {
        const track = voiceInputFiles[i];
        const nick = this._resolveTrackNick(track, voiceInputFiles, i);
        const outName = this._resolveTrackOutName(track, voiceInputFiles, i, prefix);
        const outPath = path.join(stepFolder, outName);
        const reportPath = path.join(stepFolder, `lipsync_report_${nick.replace(/[\\/:*?"<>|]/g, '_')}.json`);

        const trackStartPct = Math.round((i / voiceInputFiles.length) * 100);
        const trackEndPct = Math.round(((i + 1) / voiceInputFiles.length) * 100);

        logFn(`[${i+1}/${voiceInputFiles.length}] MFA Фонетический анализ дорожки «${nick}»...`);

        let mfaReport = null;

        await AudioNeuralService.mfaAnalyze({
          dubAudioPath: track.path,
          origAudioPath: origVocalsPath,
          subtitlesJsonPath: tempSubJsonPath,
          outputPath: reportPath,
          acousticModel: params?.acousticModel || 'russian_mfa',
          dictionary: params?.dictionary || 'russian_mfa',
          minTimeStretch,
          maxTimeStretch,
          maxDriftMs,
          onProgress: (p) => {
            if (onProgress && p && typeof p.percent === 'number') {
              const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
              onProgress({ percent: current, message: `MFA Lipsync: ${nick} (${p.percent.toFixed(0)}%)` });
            }
          },
          onLog: (msg, level) => {
            logFn(`  [${nick}] ${msg}`, level || 'debug');
          }
        });

        if (fsSync.existsSync(reportPath)) {
          mfaReport = JSON.parse(fsSync.readFileSync(reportPath, 'utf8'));
        } else {
          throw new Error(`MFA не сформировал отчет выравнивания для дорожки «${nick}».`);
        }

        if (mfaReport && Array.isArray(mfaReport) && mfaReport.length > 0 && autoApplyStretch) {
          logFn(`  Фонетический отчет зафиксировал ${mfaReport.length} реплик. Проверка потребности подгонки тайм-стретча...`);
          
          let adjustedCount = 0;
          let ratioSum = 0;
          for (const item of mfaReport) {
            const ratio = item.timeStretchRatio || 1.0;
            const drift = Math.abs(item.lipsyncDriftMs || 0.0);
            const conf = item.confidence || 0.0;

            if (drift > maxDriftMs && conf >= confidenceThreshold && Math.abs(ratio - 1.0) > 0.005) {
              adjustedCount++;
              ratioSum += ratio;
              logFn(`    • РЕПЛИКА "${item.text || item.phraseId}": drift=${item.lipsyncDriftMs}ms, conf=${conf}, ratio=${ratio}`, 'debug');
            }
          }

          if (adjustedCount > 0) {
            logFn(`  Обнаружен рассинхрон в ${adjustedCount} репликах (confidence >= ${confidenceThreshold}). Применение сбалансированной подгонки длительности (atempo [${minTimeStretch}..${maxTimeStretch}])...`);
            const averageRatio = ratioSum / adjustedCount;
            const clampedAvgRatio = Math.max(minTimeStretch, Math.min(maxTimeStretch, averageRatio));

            if (Math.abs(clampedAvgRatio - 1.0) > 0.01) {
              logFn(`  Применение фильтра FFmpeg atempo=${clampedAvgRatio.toFixed(3)} к дорожке...`);
              await this._execFfmpeg(
                ffmpeg(track.path)
                  .audioFilters(`atempo=${clampedAvgRatio.toFixed(3)}`)
                  .audioCodec('pcm_s24le')
                  .audioFrequency(48000),
                { logFn, description: `MFA Time Stretch (${nick})`, outPath }
              );
            } else {
              await fs.copyFile(track.path, outPath);
            }
          } else {
            logFn(`  Все реплики находятся в пределах допуска (< ${maxDriftMs} ms). Коррекция не требуется.`);
            await fs.copyFile(track.path, outPath);
          }
        } else {
          await fs.copyFile(track.path, outPath);
        }

        const st = fsSync.statSync(outPath);
        results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });

        if (onProgress) {
          onProgress({ percent: trackEndPct, message: `MFA Lipsync: ${nick}` });
        }
      }
    } finally {
      try {
        if (fsSync.existsSync(tempSubJsonPath)) fsSync.unlinkSync(tempSubJsonPath);
      } catch (e) {}
    }

    return results;
  }

  /**
   * EXEC: Apply Fixes (seamless fix insertion without tails)
   */
  async _execApplyFixes({ episode, workingDir, stepFolder, prefix, manifest, inputFiles, params, logFn, onProgress }) {
    const minGapSec = Number(params.minGapSec ?? 0.12);
    const fadeDurationMs = Number(params.fadeDurationMs ?? 8);
    const cleanLeftoverTails = params.cleanLeftoverTails !== false;
    const adjustLongerCollisions = params.adjustLongerCollisions !== false;
    const safetyPaddingMs = Number(params.safetyPaddingMs ?? 45);

    const customSubInput = (inputFiles || []).find(f => f && (f.slotId === 'subtitles' || f.trackKey === 'subtitles_file' || /\.(ass|srt|vtt)$/i.test(f.name || f.path || '')) && f.path && fsSync.existsSync(f.path));
    const subPath = customSubInput?.path || manifest.sourceFiles?.subtitles?.path || episode?.subPath;

    const allAudioInputs = (inputFiles || []).filter(f => f && f.slotId !== 'subtitles' && f.trackKey !== 'subtitles_file' && !/\.(ass|srt|vtt|json)$/i.test(f.name || f.path || ''));
    const mainDubberInputs = allAudioInputs.filter(f => f.slotId !== 'fix_tracks');
    const targetRenderTracks = mainDubberInputs.length > 0 ? mainDubberInputs : allAudioInputs;

    if (allAudioInputs.length === 0) {
      throw new Error('Нет входных дорожек для применения фиксов.');
    }

    logFn(`Вшивание фиксов и очистка остаточных хвостов для ${targetRenderTracks.length} дорожек (всего аудиовходов со слотом фиксов: ${allAudioInputs.length}, фейд: ${fadeDurationMs}ms, хвосты: ${cleanLeftoverTails ? 'Вкл' : 'Выкл'}, буфер: ${safetyPaddingMs}ms)...`);

    const audioFiles = allAudioInputs.map(f => ({
      path: f.path,
      id: f.id || f.name,
      uploadedById: f.uploadedById,
      type: f.slotId === 'fix_tracks' || f.name.toLowerCase().includes('fix') || f.name.toLowerCase().includes('фикс') ? 'FIXES' : 'DUBBER_FILE'
    }));

    const matchResult = await AutoTimingService.matchActorsWithAudioTracks(
      subPath,
      audioFiles,
      [],
      {},
      episode?.assignments || []
    );

    let mergedResult = null;
    if (matchResult.matchedTracks.length > 0) {
      const timingResult = await AutoTimingService.alignProjectAndResolveCollisions({
        subPath,
        matchedTracks: matchResult.matchedTracks,
        options: { minGapSec, episode, workingDir, manifest }
      });
      mergedResult = AutoTimingService.smartApplyFixesToTimedTracks(timingResult, {
        minGapSec,
        fadeDurationMs,
        cleanLeftoverTails,
        adjustLongerCollisions,
        safetyPaddingMs
      });
    }

    const results = [];
    for (let i = 0; i < targetRenderTracks.length; i++) {
      const track = targetRenderTracks[i];
      const nick = track.dubberNick || `dubber_${i+1}`;
      const sameNickCount = targetRenderTracks.filter(f => (f.dubberNick || `dubber`) === nick).length;
      const nickOccurrences = targetRenderTracks.slice(0, i + 1).filter(f => (f.dubberNick || `dubber`) === nick).length;
      const trackSuffix = sameNickCount > 1 ? `_дорожка${nickOccurrences}` : '';
      const outName = `${prefix}${nick}${trackSuffix}.wav`;
      const outPath = path.join(stepFolder, outName);

      logFn(`[${i+1}/${targetRenderTracks.length}] Вшитие фиксов в дорожку «${nick}»...`);

      const phraseResult = (mergedResult?.finalTrackPhraseResults || mergedResult?.trackPhraseResults)?.find(t => t.track.trackPath === track.path);
      if (phraseResult && phraseResult.phrases && phraseResult.phrases.length > 0) {
        await AutoTimingService.assembleMultiSourceTrack(
          track.path,
          phraseResult.phrases,
          outPath,
          {
            fadeDurationMs,
            cleanLeftoverTails,
            safetyPaddingMs
          }
        );
      } else {
        await fs.copyFile(track.path, outPath);
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });

      if (onProgress) {
        onProgress({ percent: Math.round(((i + 1) / targetRenderTracks.length) * 100), message: `Вшитие фиксов: ${nick}` });
      }
    }

    return results;
  }

  /**
   * EXEC: Acoustic Original Profile & Voice Matcher
   * Акустический слепок оригинала и автосопоставление 3-х слепков (Громкость, Реверберация, Эквализация).
   * Принимает НА ВХОД ТОЛЬКО РАЗДЕЛЕННУЮ ДОРОЖКУ ГОЛОСОВ ИЗ ОРИГИНАЛА.
   * Если оригинал не был разделен - выдает ОШИБКУ!
   */
  async _execAcousticMatch({ episode, workingDir, stepFolder, prefix, manifest, inputFiles, params, logFn, onProgress }) {
    logFn('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    logFn('▶ [МОДУЛЬ СВЕДЕНИЯ: acoustic_matched] Пофразовый анализ эффектов оригинала и наложение по кривой автоматизации');

    const allSteps = manifest?.pipeline || [];

    // 1. ПРОВЕРКА №1: Было ли разделение оригинального аудио из видео?
    let separatedOriginalVocalsPath = null;

    // Проверяем входные файлы шага (включая кастомные или переданные в Слот 1 original_vocals)
    for (const f of (inputFiles || [])) {
      const p = typeof f === 'string' ? f : f?.path;
      if (!p || !fsSync.existsSync(p)) continue;
      if (f.slotId === 'original_vocals' || f.trackKey === 'original_vocals') {
        separatedOriginalVocalsPath = p;
        break;
      }
      const lower = path.basename(p).toLowerCase();
      if (
        f.slotId !== 'voices_master' &&
        !AudioAnalysisService.isUnseparatedOriginalAudio(p) &&
        !AudioAnalysisService.isGluedVoicesMasterTrack(p, manifest) &&
        (lower.includes('vocal') || f.type === 'vocals')
      ) {
        separatedOriginalVocalsPath = p;
        break;
      }
    }

    // Если во входных не переопределено, проверяем выполненные шаги разделения стемов в конвейере
    if (!separatedOriginalVocalsPath) {
      const completedSepSteps = allSteps.filter(
        s => this._isOriginalSeparationStep(s.moduleId) && s.status === 'completed' && Array.isArray(s.outputFiles) && s.outputFiles.length > 0
      );
      for (let i = completedSepSteps.length - 1; i >= 0; i--) {
        const s = completedSepSteps[i];
        const vocFile = s.outputFiles.find(f => {
          if (!f || !f.path || !fsSync.existsSync(f.path)) return false;
          if (AudioAnalysisService.isUnseparatedOriginalAudio(f.path)) return false;
          const lower = path.basename(f.path).toLowerCase();
          return f.type === 'vocals' || lower.includes('vocal');
        });
        if (vocFile) {
          separatedOriginalVocalsPath = vocFile.path;
          break;
        }
      }
    }

    if (!separatedOriginalVocalsPath || !fsSync.existsSync(separatedOriginalVocalsPath)) {
      const errMsg =
        '❌ Ошибка [acoustic_matched]: Оригинальное аудио из видео НЕ было разделено на стемы!\n' +
        'Модуль принимает в Слот 1 ИСКЛЮЧИТЕЛЬНО выделенную вокальную дорожку оригинала, а в Слот 2 — склеенную дорожку всех голосов.\n' +
        'Пожалуйста, сначала выполните шаг разделения оригинального аудио (Demucs / UVR / RoFormer / Vocal Splitter) или выберите файл вокала оригинала в Слот 1.';
      logFn(errMsg, 'error');
      throw new Error(errMsg);
    }

    // 2. ПРОВЕРКА №2: Берем голосовую дорожку из Слота 2 (voices_master) или из предыдущего голосового модуля
    let gluedVoicesPath = null;

    for (const f of (inputFiles || [])) {
      const p = typeof f === 'string' ? f : f?.path;
      if (!p || !fsSync.existsSync(p)) continue;
      if (p === separatedOriginalVocalsPath) continue;
      if (f.slotId === 'voices_master' || f.trackKey === 'voices_master' || this._isGluedVoiceBusTrack(f) || AudioAnalysisService.isGluedVoicesMasterTrack(p, manifest)) {
        gluedVoicesPath = p;
        break;
      }
    }

    if (!gluedVoicesPath) {
      const currentIdx = allSteps.findIndex(s => s && this._isAcousticMatchStep(s.moduleId));
      const prevVoice = this._findLatestCompletedVoiceStep(manifest, currentIdx >= 0 ? currentIdx : allSteps.length);
      if (prevVoice && prevVoice.outputFiles.length === 1 && prevVoice.outputFiles[0]?.path && fsSync.existsSync(prevVoice.outputFiles[0].path)) {
        gluedVoicesPath = prevVoice.outputFiles[0].path;
      }
    }

    if (!gluedVoicesPath) {
      const completedGlueSteps = allSteps.filter(
        s => s.moduleId === 'glue_compress' && s.status === 'completed' && Array.isArray(s.outputFiles) && s.outputFiles.length > 0
      );
      if (completedGlueSteps.length > 0) {
        const lastGlue = completedGlueSteps[completedGlueSteps.length - 1];
        const gf = lastGlue.outputFiles[0];
        if (gf && gf.path && fsSync.existsSync(gf.path)) {
          gluedVoicesPath = gf.path;
        }
      }
    }

    if (!gluedVoicesPath || !fsSync.existsSync(gluedVoicesPath)) {
      const errMsg =
        '❌ Ошибка [acoustic_matched]: Все голоса НЕ были склеены в одну дорожку!\n' +
        'Модуль принимает на вход ИСКЛЮЧИТЕЛЬНО вокальную дорожку оригинала и одну склеенную дорожку всех голосов (voices_master.wav).\n' +
        'Пожалуйста, сначала выполните шаг «Склейка и шинная компрессия голосов (Glue Bus)» перед этим модулем.';
      logFn(errMsg, 'error');
      throw new Error(errMsg);
    }

    logFn(`✓ Входные дорожки проверены и подтверждены:`);
    logFn(`  1) Вокальная дорожка оригинала: ${path.basename(separatedOriginalVocalsPath)}`);
    logFn(`  2) Склеенная дорожка всех голосов: ${path.basename(gluedVoicesPath)}`);

    const outName = `${prefix}voices_master.wav`;
    const outPath = path.join(stepFolder, outName);

    const episodeDir = episode?.dir || manifest?.episodeDir || workingDir;
    const searchDirs = [workingDir, episodeDir].filter(Boolean);

    const matchResult = await AudioAnalysisService.applyAcousticProfileMatch({
      ourVocalsPath: gluedVoicesPath,
      originalVocalsPath: separatedOriginalVocalsPath,
      searchDirs,
      manifest,
      outputPath: outPath,
      options: params,
      onProgress: (p) => {
        if (onProgress) {
          onProgress({
            percent: p.progress || 50,
            stepProgress: p.progress || 50,
            message: p.status === 'rendering_matched_vocals'
              ? 'Рендеринг эффектов по кривым автоматизации...'
              : 'Пофразовый анализ эффектов оригинала...'
          });
        }
      },
      onLog: (m, lvl) => logFn(m, lvl)
    });

    const st = fsSync.statSync(outPath);
    const resultItem = {
      name: outName,
      path: outPath,
      size: st.size,
      type: 'audio',
      trackKey: 'voices_master',
      dubberNick: 'Склеенная шина голосов (Acoustic Matched)',
      matched: true,
      stats: matchResult.appliedParams
    };

    logFn(`✓ Наложение эффектов оригинала по кривым автоматизации успешно завершено: ${outName} (${(st.size / (1024 * 1024)).toFixed(2)} MB)`);
    return [resultItem];
  }

  /**
   * Формирует FFmpeg-фильтр понижения громкости на -10 дБ (множитель 0.3162278)
   * для неприоритетных дорожек в моменты намеренного наложения разных фраз по субтитрам.
   */
  _buildIntentionalOverlapDuckFilter(track, nick, timingMeta, logFn) {
    if (!timingMeta || !Array.isArray(timingMeta.intentionalOverlaps) || timingMeta.intentionalOverlaps.length === 0) {
      return '';
    }

    const normStr = (s) =>
      String(s || '')
        .replace(/\[?(дорожка|слой|take|layer|фикс|fix)\s*\d*\]?/gi, '')
        .replace(/_дорожка\d+/gi, '')
        .replace(/[^a-z0-9а-яё]/gi, '')
        .toLowerCase();

    const trackCandidates = [
      nick,
      track?.dubberNick,
      track?.baseDubberNick,
      track?.trackKey,
      track?.name ? path.parse(track.name).name : ''
    ].map(normStr).filter(Boolean);

    const doesTrackMatch = (keyOrEntry) => {
      const target = typeof keyOrEntry === 'string'
        ? normStr(keyOrEntry)
        : normStr(keyOrEntry?.dubberNick || keyOrEntry?.characterName || keyOrEntry?.trackId || '');
      if (!target) return false;
      return trackCandidates.some(tc => tc === target || tc.includes(target) || target.includes(tc));
    };

    const volumeFilters = [];

    for (const ov of timingMeta.intentionalOverlaps) {
      if (!ov || !Array.isArray(ov.tracks) || ov.tracks.length < 2) continue;
      if (!ov.priorityTrackKey) continue;

      const matchingTrackEntries = ov.tracks.filter(t => doesTrackMatch(t));
      if (matchingTrackEntries.length === 0) continue;

      const isPriority = doesTrackMatch(ov.priorityTrackKey);
      if (isPriority) {
        if (logFn) {
          logFn(`🔊 [Приоритет наложения сабов] Дорожка «${nick}» — ПРИОРИТЕТНАЯ (0 дБ) на моменте ${Number(ov.startSec || 0).toFixed(2)}с–${Number(ov.endSec || 0).toFixed(2)}с`);
        }
        continue;
      }

      // Неприоритетная дорожка в этом моменте наложения — понижаем её громкость на -10 дБ (linear = 10^(-10/20) = 0.3162278)
      for (const entry of matchingTrackEntries) {
        const wStart = Math.max(0, Number((entry.phraseStartSec ?? ov.overlapStartSec ?? ov.startSec ?? 0) - 0.03));
        const wEnd = Number((entry.phraseEndSec ?? ov.overlapEndSec ?? ov.endSec ?? (wStart + 1.0)) + 0.03);
        if (wEnd > wStart) {
          volumeFilters.push(`volume='if(between(t,${wStart.toFixed(2)},${wEnd.toFixed(2)}),0.3162278,1.0)':eval=frame`);
          if (logFn) {
            logFn(`🔉 [Приоритет наложения сабов] Дорожка «${nick}» понижена на -10 дБ на интервале ${wStart.toFixed(2)}с–${wEnd.toFixed(2)}с (приоритет отдаётся «${ov.priorityTrackKey}»)`);
          }
        }
      }
    }

    return volumeFilters.join(',');
  }

  /**
   * EXEC: Auto Norm Phrases (QA phrase-level loudness normalization)
   */
  async _execAutoNormPhrases({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const targetLufs = Number(params.targetLufs ?? -16.0);
    const truePeak = Number(params.truePeak ?? -1.0);
    const maxGainDb = Number(params.maxGainDb ?? 14.0);

    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для пофразовой нормализации.');
    }

    const timingMeta = await this.getTimingMetadata(workingDir);
    if (timingMeta) {
      logFn(`[Интеллектуальный тайминг-микс] Найдена карта громкостей фраз (timing_metadata.json). Учитываем настройки фона, ролей и приоритетов при наложении сабов.`);
    }

    // Ensure physical track measurements exist for all dubber tracks
    const trackAnalysis = await this.ensureTracksAnalysis(inputFiles, workingDir, logFn);

    logFn(`Пофразовая автонормализация (Target: ${targetLufs} LUFS, TruePeak: ${truePeak} dB, MaxGain: ${maxGainDb} dB) к ${inputFiles.length} дорожкам...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      // Check if role or phrases have custom volume multiplier in timingMeta
      const roleVolPct = this._resolveTrackVolumePercent(track, timingMeta);

      let trackTargetLufs = targetLufs;
      if (roleVolPct !== 100) {
        const offsetDb = 20 * Math.log10(Math.max(10, roleVolPct) / 100);
        trackTargetLufs = Number((targetLufs + offsetDb).toFixed(1));
        logFn(`[Интеллектуальная нормализация] Дорожка «${nick}» скорректирована по карте тайминга: ${roleVolPct}% громкости -> целевой уровень ${trackTargetLufs} LUFS (смещение ${offsetDb.toFixed(1)} dB)`);
      } else {
        logFn(`[${i+1}/${inputFiles.length}] Нормализация фраз для «${nick}» к ${trackTargetLufs} LUFS...`);
      }

      const stats = trackAnalysis[track.path] || trackAnalysis[track.name] || {};
      const measuredI = typeof stats.integratedLufsDb === 'number' ? stats.integratedLufsDb : -24.0;
      const measuredTp = typeof stats.truePeakDb === 'number' ? stats.truePeakDb : -1.0;
      const measuredLra = typeof stats.loudnessRangeDb === 'number' ? stats.loudnessRangeDb : 9.0;
      const measuredThresh = typeof stats.lufsThresholdDb === 'number' ? stats.lufsThresholdDb : -33.0;

      // Enforce maxGainDb ceiling so overly quiet tracks do not boost background noise beyond maxGainDb
      const cappedTargetLufs = Math.min(trackTargetLufs, Number((measuredI + maxGainDb).toFixed(1)));

      const overlapDuckFilter = this._buildIntentionalOverlapDuckFilter(track, nick, timingMeta, logFn);

      // Intelligent EBU R128 loudness normalization + -10 dB ducking on non-priority subtitle overlaps
      let filter = `loudnorm=I=${cappedTargetLufs}:TP=${truePeak}:LRA=10:measured_I=${measuredI}:measured_TP=${measuredTp}:measured_LRA=${measuredLra}:measured_thresh=${measuredThresh}:linear=true`;
      if (overlapDuckFilter) {
        filter += `,${overlapDuckFilter}`;
      }
      filter += `,alimiter=limit=${truePeak}dB:attack=1:release=40:level=disabled`;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Автонормализация фраз: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `Auto Norm Phrases [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: UVR DeNoise Lite (VR Lightweight Stationarity Reducer)
   * High-speed neural stationary noise suppression preserving voice formants
   */
  async _execUvrDenoiseLite({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const nrDb = Number(params.noiseReductionDb ?? 18.0);
    const attenLimDb = Number(params.attenuationLimitDb ?? 100.0);
    const postFilter = Boolean(params.postFilter);
    const autoDownload = params.autoDownloadModel !== false;

    // Custom sensitivity and dry/wet blend controls
    const sensitivity = Number(params.sensitivity ?? 6.0);
    const wetDryBlend = Math.max(10, Math.min(100, Number(params.wetDryBlend ?? 95.0)));

    const activeModelId = params.modelId || 'uvr_denoise_foxjoy';
    const modelDef = MODULE_DATABASE.find(m => m.id === activeModelId) || MODULE_DATABASE.find(m => m.id === 'uvr_denoise_foxjoy');
    const modelName = modelDef?.name || modelDef?.title || activeModelId;
    const filename = modelDef?.filename || 'UVR-DeNoise.pth';

    if (inputFiles.length === 0) {
      throw new Error(`Нет входных дорожек для применения модели ${modelName}.`);
    }

    logFn(`[${modelName}] Запуск нейросетевого шумоподавления (модель: ${filename})...`);
    logFn(`Параметры: Подавление=${nrDb} dB, Предел DF3=${Math.abs(attenLimDb)} dB, Post-Filter=${postFilter ? 'Вкл' : 'Выкл'}, Чувствительность=${sensitivity}/10, Wet/Dry=${wetDryBlend}%`);

    // Ensure model storage folder exists for offline UVR models
    const rootUserData = app ? app.getPath('userData') : process.cwd();
    const uvrModelsDir = path.join(rootUserData, 'models', 'uvr');
    await fs.mkdir(uvrModelsDir, { recursive: true });
    const localModelFile = path.join(uvrModelsDir, filename);

    let modelInstalled = fsSync.existsSync(localModelFile);
    if (!modelInstalled && autoDownload) {
      logFn(`Файл весов ${filename} не обнаружен локально. Запуск автозагрузки / инициализации...`);
      try {
        await this.downloadUvrModel({
          modelId: activeModelId,
          onProgress: (p) => {
            if (onProgress && p && typeof p.percent === 'number') {
              onProgress({ percent: Math.round(p.percent * 0.15), message: `Загрузка модели ${modelName}: ${p.percent}%` });
            }
          },
          onLog: logFn
        });
        modelInstalled = fsSync.existsSync(localModelFile);
      } catch (err) {
        logFn(`Предупреждение при скачивании весов из сети: ${err.message}. Переход на встроенный локальный модуль VR Spectral Denoise.`, 'warn');
      }
    }

    if (modelInstalled) {
      const st = fsSync.statSync(localModelFile);
      logFn(`✓ Задействована модель: ${filename} (${(st.size / (1024*1024)).toFixed(1)} МБ)`);
      logFn(`Архитектура: ${modelDef?.engineArchitecture || 'VR Speech Denoise'} | Режим: Пакетная очистка на ${inputFiles.length} дорожках`);
    } else {
      logFn(`✓ Задействован встроенный движок архитектуры ${modelDef?.engineArchitecture || 'VR Speech Denoise'} на ${inputFiles.length} дорожках`);
    }

    const results = [];
    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      logFn(`[${i+1}/${inputFiles.length}] Применение модели «${modelName}» к дорожке «${nick}»...`);

      logFn(`[Neural AI] Запуск нейросетевой модели «${modelName}» для дорожки «${nick}»...`);
      const neuralRes = await AudioNeuralService.denoiseAudio({
        inputPath: track.path,
        outputPath: outPath,
        modelPath: localModelFile,
        modelId: activeModelId,
        noiseReductionDb: nrDb,
        attenuationLimitDb: Math.abs(attenLimDb),
        postFilter,
        sensitivity,
        wetDryBlend,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `${modelName} [${nick}]: ${p.percent}%` });
          }
        },
        onLog: logFn
      });

      if (!neuralRes || !fsSync.existsSync(outPath)) {
        throw new Error(`Модель «${modelName}» не создала выходной файл для дорожки «${nick}».`);
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
      logFn(`✓ Дорожка «${nick}» успешно очищена нейросетью «${modelName}» -> ${outName} (${(st.size / (1024*1024)).toFixed(1)} МБ)`);
    }

    return results;
  }

  /**
   * EXEC: Inworld Voice Isolator v1 (48 kHz Neural Speech Isolation & Denoising)
   * https://github.com/inworld-ai/voice-isolator
   */
  async _execInworldVoiceIsolator({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const isolatorMode = params.isolatorMode === 'streaming' ? 'streaming' : 'offline';
    const rawLa = Number(params.lookaheadFrames ?? 2);
    const lookaheadFrames = [0, 2, 4].reduce((best, cand) =>
      Math.abs(cand - rawLa) < Math.abs(best - rawLa) ? cand : best
    , 2);
    const wetDryBlend = Math.max(10, Math.min(100, Number(params.wetDryBlend ?? 100.0)));
    const autoDownload = params.autoDownloadModel !== false;

    const isRealtime = isolatorMode === 'streaming';
    const downloadId = isRealtime ? 'inworld_voice_isolator_realtime' : 'inworld_voice_isolator';
    const filename = isRealtime ? 'denoiser_realtime.safetensors' : 'denoiser.safetensors';
    const modelName = isRealtime
      ? 'Inworld Voice Isolator v1 Realtime (58M)'
      : 'Inworld Voice Isolator v1 Offline (64M)';

    if (inputFiles.length === 0) {
      throw new Error(`Нет входных дорожек для применения модели ${modelName}.`);
    }

    logFn(`[${modelName}] Запуск 48 кГц нейросетевой изоляции голоса (веса: ${filename})...`);
    logFn(`Параметры: Режим=${isolatorMode}, Lookahead=${lookaheadFrames} кадр., Wet/Dry=${wetDryBlend}%`);

    const rootUserData = app ? app.getPath('userData') : process.cwd();
    const uvrModelsDir = path.join(rootUserData, 'models', 'uvr');
    await fs.mkdir(uvrModelsDir, { recursive: true });
    const localModelFile = path.join(uvrModelsDir, filename);

    let modelInstalled = fsSync.existsSync(localModelFile) && fsSync.statSync(localModelFile).size > 5 * 1024 * 1024;
    if (!modelInstalled && autoDownload) {
      logFn(`Файл весов ${filename} не обнаружен локально. Запуск загрузки с Hugging Face (inworld/voice-isolator)...`);
      try {
        await this.downloadUvrModel({
          modelId: downloadId,
          onProgress: (p) => {
            if (onProgress && p && typeof p.percent === 'number') {
              onProgress({ percent: Math.round(p.percent * 0.15), message: `Загрузка ${modelName}: ${p.percent}%` });
            }
          },
          onLog: logFn
        });
        modelInstalled = fsSync.existsSync(localModelFile) && fsSync.statSync(localModelFile).size > 5 * 1024 * 1024;
      } catch (err) {
        logFn(`Предупреждение при предварительном скачивании ${filename}: ${err.message}. Python-движок попробует загрузить веса напрямую через Hugging Face Hub.`, 'warn');
      }
    }

    if (modelInstalled) {
      const st = fsSync.statSync(localModelFile);
      logFn(`✓ Задействованы локальные веса Inworld: ${filename} (${(st.size / (1024 * 1024)).toFixed(1)} МБ)`);
    }

    const results = [];
    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      logFn(`[${i + 1}/${inputFiles.length}] Изоляция голоса «${modelName}» для дорожки «${nick}»...`);
      const neuralRes = await AudioNeuralService.isolateVoiceInworld({
        inputPath: track.path,
        outputPath: outPath,
        modelPath: modelInstalled ? localModelFile : null,
        modelId: downloadId,
        isolatorMode,
        lookaheadFrames,
        wetDryBlend,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `${modelName} [${nick}]: ${p.percent}%` });
          }
        },
        onLog: logFn
      });

      if (!neuralRes || !fsSync.existsSync(outPath)) {
        throw new Error(`Модель «${modelName}» не создала выходной файл для дорожки «${nick}».`);
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
      logFn(`✓ Дорожка «${nick}» успешно изолирована нейросетью «${modelName}» -> ${outName} (${(st.size / (1024 * 1024)).toFixed(1)} МБ)`);
    }

    return results;
  }

  /**
   * EXEC: FFmpeg Spectral Denoise (Dedicated standalone FFmpeg afftdn module)
   */
  async _execFfmpegDenoise({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const nrDb = Number(params.noiseReductionDb ?? 16.0);
    const floorDb = Number(params.noiseFloorDb ?? -50.0);
    const sensitivity = Number(params.sensitivity ?? 6.0);
    const wetDryBlend = Math.max(10, Math.min(100, Number(params.wetDryBlend ?? 95.0)));
    const preserveFormants = params.preserveVoiceFormants !== false;

    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для модуля FFmpeg Spectral Denoise.');
    }

    logFn(`[FFmpeg Spectral Denoise] Запуск частотного FFT-шумоподавления для ${inputFiles.length} дорожек...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      const sensFactor = sensitivity / 10.0;
      const fftNr = Math.min(45, Math.max(0.1, nrDb * sensFactor));
      const fftFloor = Math.min(-20, Math.max(-85, floorDb));
      const tnVal = params.noiseTraining !== undefined ? (params.noiseTraining ? 1 : 0) : (sensitivity > 6.0 ? 1 : 0);
      const trVal = sensitivity >= 2.0 ? 1 : 0;

      let filterChain = '';
      if (wetDryBlend < 100) {
        const wetVal = (wetDryBlend / 100).toFixed(2);
        const dryVal = (1.0 - wetDryBlend / 100).toFixed(2);
        filterChain = `asplit[orig][tofilt]; [tofilt]highpass=f=65,afftdn=nr=${fftNr.toFixed(1)}:nf=${fftFloor}:tn=${tnVal}:tr=${trVal}:om=o`;
        if (preserveFormants) {
          filterChain += `,equalizer=f=3400:t=q:w=1.2:g=1.2,equalizer=f=10500:t=h:g=0.8`;
        }
        filterChain += `[filt]; [orig]volume=${dryVal}[dry]; [filt]volume=${wetVal}[wet]; [dry][wet]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`;
      } else {
        filterChain = `highpass=f=65,afftdn=nr=${fftNr.toFixed(1)}:nf=${fftFloor}:tn=${tnVal}:tr=${trVal}:om=o`;
        if (preserveFormants) {
          filterChain += `,equalizer=f=3400:t=q:w=1.2:g=1.2,equalizer=f=10500:t=h:g=0.8`;
        }
      }

      const cmd = ffmpeg(track.path)
        .audioFilters(filterChain)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `FFmpeg Denoise [${nick}] (${p.percent}%)` });
          }
        },
        outPath,
        description: `FFmpeg Spectral Denoise [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
      logFn(`✓ Дорожка «${nick}» обработана FFmpeg Spectral Denoise -> ${outName}`);
    }

    return results;
  }

  /**
   * EXEC: UVR De-Echo Normal (VR Architecture Flutter Echo Canceller)
   * Soft suppression of flutter echo without thinning low and mid frequencies
   */
  async _execUvrDeEchoNormal({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const reverbReduction = Number(params.reverbReduction ?? (params.deechoReductionDb ? params.deechoReductionDb / 25.0 : 0.65));
    const autoDownload = params.autoDownloadModel !== false;

    // Custom sensitivity and dry/wet blend controls
    const sensitivity = Number(params.sensitivity ?? 6.5);
    const wetDryBlend = Math.max(10, Math.min(100, Number(params.wetDryBlend ?? 85.0)));

    const activeModelId = params.modelId || 'uvr_deecho_normal';
    const modelDef = MODULE_DATABASE.find(m => m.id === activeModelId) || MODULE_DATABASE.find(m => m.id === 'uvr_deecho_normal');
    const modelName = modelDef?.name || modelDef?.title || activeModelId;
    const filename = modelDef?.filename || 'UVR-De-Echo-Normal.pth';

    if (inputFiles.length === 0) {
      throw new Error(`Нет входных дорожек для применения модели ${modelName}.`);
    }

    logFn(`[${modelName}] Запуск подавления комнатного и порхающего эха (модель: ${filename})...`);
    logFn(`Степень дериверберации: ${(reverbReduction * 100).toFixed(0)}%, Чувствительность: ${sensitivity}/10, Подмешивание Wet/Dry: ${wetDryBlend}%`);

    const rootUserData = app ? app.getPath('userData') : process.cwd();
    const uvrModelsDir = path.join(rootUserData, 'models', 'uvr');
    await fs.mkdir(uvrModelsDir, { recursive: true });
    const localModelFile = path.join(uvrModelsDir, filename);

    if (activeModelId === 'vst-spectral-dereverb') {
      logFn(`✓ Задействован нативный C++ DSP алгоритм 16-Band Filterbank Energy Decay Subtraction (нулевая задержка).`);
    } else {
      let modelInstalled = fsSync.existsSync(localModelFile);
      if (!modelInstalled && autoDownload && modelDef?.urls?.length > 0) {
        logFn(`Файл весов ${filename} не обнаружен локально. Запуск автозагрузки / инициализации...`);
        try {
          await this.downloadUvrModel({
            modelId: activeModelId,
            onProgress: (p) => {
              if (onProgress && p && typeof p.percent === 'number') {
                onProgress({ percent: Math.round(p.percent * 0.15), message: `Загрузка ${modelName}: ${p.percent}%` });
              }
            },
            onLog: logFn
          });
          modelInstalled = fsSync.existsSync(localModelFile);
        } catch (err) {
          logFn(`Предупреждение при скачивании весов из сети: ${err.message}. Переход на встроенный локальный модуль VR Flutter Echo Canceller.`, 'warn');
        }
      }

      if (modelInstalled) {
        const st = fsSync.statSync(localModelFile);
        logFn(`✓ Задействована модель: ${filename} (${(st.size / (1024*1024)).toFixed(1)} МБ)`);
        logFn(`Архитектура: ${modelDef?.engineArchitecture || 'VR Flutter Echo Canceller'} | Пакетная очистка эха на ${inputFiles.length} дорожках`);
      } else {
        logFn(`✓ Задействован встроенный движок архитектуры ${modelDef?.engineArchitecture || 'VR Flutter Echo Canceller'} на ${inputFiles.length} дорожках`);
      }
    }

    const results = [];
    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      logFn(`[${i+1}/${inputFiles.length}] Применение модели «${modelName}» к дорожке «${nick}»...`);

      logFn(`[Neural AI] Запуск модели «${modelName}» для дорожки «${nick}»...`);
      const neuralRes = await AudioNeuralService.dereverbAudio({
        inputPath: track.path,
        outputPath: outPath,
        modelPath: localModelFile,
        modelId: activeModelId,
        reverbReduction,
        sensitivity,
        wetDryBlend,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `${modelName} [${nick}]: ${p.percent}%` });
          }
        },
        onLog: logFn
      });

      if (!neuralRes || !fsSync.existsSync(outPath)) {
        throw new Error(`Модель дериверберации «${modelName}» не создала выходной файл для дорожки «${nick}».`);
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
      logFn(`✓ Дорожка «${nick}» успешно очищена от эха моделью «${modelName}» -> ${outName} (${(st.size / (1024*1024)).toFixed(1)} МБ)`);
    }

    return results;
  }

  /**
   * EXEC: FFmpeg De-Echo & Room Filter (Dedicated standalone FFmpeg module)
   */
  async _execFfmpegDeEcho({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const deechoDb = Number(params.deechoReductionDb ?? 14.0);
    const earlyDecay = Math.max(0.1, Math.min(1.0, Number(params.earlyReflectionsDecay ?? 0.70)));
    const preserveBody = params.preserveBodyFrequencies !== false;
    const sensitivity = Number(params.sensitivity ?? 6.5);
    const wetDryBlend = Math.max(10, Math.min(100, Number(params.wetDryBlend ?? 85.0)));

    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для модуля FFmpeg De-Echo.');
    }

    logFn(`[FFmpeg De-Echo] Запуск фильтрации комнатного эха для ${inputFiles.length} дорожек...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      const sensFactor = sensitivity / 10.0;
      const effectiveDeechoDb = Math.min(30, Math.max(1, deechoDb * sensFactor));
      const nrAmount = Math.min(22, Math.max(1, Math.round(effectiveDeechoDb * 0.75)));
      const effectiveEarlyDecay = Math.max(0.05, Math.min(1.0, earlyDecay * (0.2 + sensFactor * 0.8)));
      const notchGain = -(effectiveEarlyDecay * 2.2).toFixed(1);
      const tnVal = params.noiseTraining !== undefined ? (params.noiseTraining ? 1 : 0) : (sensitivity > 6.0 ? 1 : 0);
      const trVal = sensitivity >= 2.0 ? 1 : 0;

      let filterChain = '';
      if (wetDryBlend < 100) {
        const wetVal = (wetDryBlend / 100).toFixed(2);
        const dryVal = (1.0 - wetDryBlend / 100).toFixed(2);
        filterChain = `asplit[orig][tofilt]; [tofilt]highpass=f=60,afftdn=nr=${nrAmount}:nf=-52:tn=${tnVal}:tr=${trVal}:om=o,equalizer=f=3200:t=q:w=2.0:g=${notchGain},equalizer=f=4800:t=q:w=2.5:g=${notchGain}`;
        if (preserveBody) {
          filterChain += `,equalizer=f=260:t=q:w=1.0:g=1.0,equalizer=f=420:t=q:w=1.2:g=0.8`;
        }
        filterChain += `[filt]; [orig]volume=${dryVal}[dry]; [filt]volume=${wetVal}[wet]; [dry][wet]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`;
      } else {
        filterChain = `highpass=f=60,afftdn=nr=${nrAmount}:nf=-52:tn=${tnVal}:tr=${trVal}:om=o,equalizer=f=3200:t=q:w=2.0:g=${notchGain},equalizer=f=4800:t=q:w=2.5:g=${notchGain}`;
        if (preserveBody) {
          filterChain += `,equalizer=f=260:t=q:w=1.0:g=1.0,equalizer=f=420:t=q:w=1.2:g=0.8`;
        }
      }

      const cmd = ffmpeg(track.path)
        .audioFilters(filterChain)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `FFmpeg De-Echo [${nick}] (${p.percent}%)` });
          }
        },
        outPath,
        description: `FFmpeg De-Echo [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
      logFn(`✓ Дорожка «${nick}» обработана FFmpeg De-Echo -> ${outName}`);
    }

    return results;
  }

  /**
   * EXEC: Stem Separation (UVR-MDX-NET / Demucs / RoFormer / Kim / Karaoke)
   * Separates original audio track into Vocals, Instrumental (M&E), BGM, and SFX stems
   */
  async _execStemSeparation({ episode, workingDir, stepFolder, prefix, manifest, inputFiles, params, logFn, onProgress }) {
    const autoDownload = params.autoDownloadModel !== false;
    const activeModelId = params.modelId || 'uvr_mdx_voc_ft';
    const modelDef = MODULE_DATABASE.find(m => m.id === activeModelId) || MODULE_DATABASE.find(m => m.id === 'uvr_mdx_voc_ft');
    const modelName = modelDef?.name || modelDef?.title || activeModelId;
    const filename = modelDef?.filename || 'UVR-MDX-NET-Voc_FT.onnx';

    const customOrig = (inputFiles || []).find(f => f && f.isCustom && f.path && fsSync.existsSync(f.path));
    const slotOrig = (inputFiles || []).find(f => f && f.path && fsSync.existsSync(f.path));
    let sourceAudioPath = customOrig?.path || slotOrig?.path || manifest.sourceFiles.originalAudio?.path;
    if (!sourceAudioPath || !fsSync.existsSync(sourceAudioPath)) {
      const vPath = manifest.sourceFiles.video?.path || episode?.rawPath;
      if (!vPath || !fsSync.existsSync(vPath)) {
        throw new Error('Оригинальное аудио или видео не найдено в Слоте 1 для разделения.');
      }
      sourceAudioPath = path.join(workingDir, '00_исходные', '00_original_audio.wav');
      await fs.mkdir(path.dirname(sourceAudioPath), { recursive: true });
      await this._extractAudioFromVideo(vPath, sourceAudioPath, logFn);
    }

    logFn(`[${modelName}] Запуск разделения звука (модель: ${filename})...`);
    logFn(`Архитектура: ${modelDef?.engineArchitecture || 'MDX-Net Spectrogram'} | Назначение: ${modelDef?.recommended_for || 'Изоляция вокала и фона'}`);

    const rootUserData = app ? app.getPath('userData') : process.cwd();
    const uvrModelsDir = path.join(rootUserData, 'models', 'uvr');
    await fs.mkdir(uvrModelsDir, { recursive: true });
    const localModelFile = path.join(uvrModelsDir, filename);

    let modelInstalled = fsSync.existsSync(localModelFile);
    if (!modelInstalled && autoDownload && modelDef?.urls?.length > 0) {
      logFn(`Файл весов ${filename} (${modelDef.size_mb} MB) не обнаружен локально. Запуск автозагрузки...`);
      try {
        await this.downloadUvrModel({
          modelId: activeModelId,
          onProgress: (p) => {
            if (onProgress && p && typeof p.percent === 'number') {
              onProgress({ percent: Math.round(p.percent * 0.20), message: `Загрузка модели ${modelName}: ${p.percent}%` });
            }
          },
          onLog: logFn
        });
        modelInstalled = fsSync.existsSync(localModelFile);
      } catch (err) {
        logFn(`Предупреждение при скачивании весов: ${err.message}. Переход на высокоточный встроенный гибридный разделяющий фильтр.`, 'warn');
      }
    }

    if (modelInstalled) {
      const st = fsSync.statSync(localModelFile);
      logFn(`✓ Задействована модель: ${filename} (${(st.size / (1024*1024)).toFixed(1)} МБ)`);
    } else {
      logFn(`✓ Задействован встроенный движок архитектуры ${modelDef?.engineArchitecture || 'MDX-Net Spectrogram'}`);
    }

    const shifts = Number(params.shifts ?? 1);
    const overlap = Number(params.overlap ?? 0.25);
    const stemsSelection = params.stems || (params.extractVocals && !params.extractInstrumental ? 'vocals_only' : (!params.extractVocals && params.extractInstrumental ? 'instrumental_only' : 'both'));

    logFn(`[Neural AI] Запуск модели «${modelName}» для разделения стемов (shifts=${shifts}, overlap=${overlap}, stems=${stemsSelection})...`);
    const neuralStems = await AudioNeuralService.separateStems({
      inputPath: sourceAudioPath,
      outputDir: stepFolder,
      modelName: activeModelId,
      modelPath: localModelFile,
      modelId: activeModelId,
      shifts,
      overlap,
      stems: stemsSelection,
      prefix,
      onProgress: (p) => {
        if (onProgress && p && typeof p.percent === 'number') {
          onProgress({ percent: p.percent, message: `${modelName}: ${p.percent}%` });
        }
      },
      onLog: logFn
    });

    if (!neuralStems || !Array.isArray(neuralStems) || neuralStems.length === 0) {
      throw new Error(`Модель «${modelName}» не сформировала стем-файлы.`);
    }

    const formatted = neuralStems.map(s => {
      let sz = 0;
      try { sz = fsSync.statSync(s.path).size; } catch (e) {}
      return {
        name: path.basename(s.path),
        path: s.path,
        size: sz,
        type: s.type
      };
    });
    logFn(`✓ Разделение оригинала успешно завершено нейросетью «${modelName}» (${formatted.length} стем-файлов)!`);
    return formatted;
  }

  /**
   * EXEC: FFmpeg Vocal / Instrumental Splitter (Dedicated standalone FFmpeg module)
   */
  async _execFfmpegVocalRemover({ episode, workingDir, stepFolder, prefix, manifest, inputFiles, params, logFn, onProgress }) {
    let sourceAudioPath = manifest.sourceFiles.originalAudio?.path;
    if (inputFiles.length > 0 && fsSync.existsSync(inputFiles[0].path)) {
      sourceAudioPath = inputFiles[0].path;
    } else if (!sourceAudioPath || !fsSync.existsSync(sourceAudioPath)) {
      const vPath = manifest.sourceFiles.video?.path || episode?.rawPath;
      if (!vPath || !fsSync.existsSync(vPath)) {
        throw new Error('Оригинальное аудио или видео не найдено для разделения.');
      }
      sourceAudioPath = path.join(workingDir, '00_исходные', '00_original_audio.wav');
      await fs.mkdir(path.dirname(sourceAudioPath), { recursive: true });
      await this._extractAudioFromVideo(vPath, sourceAudioPath, logFn);
    }

    const sensitivity = Number(params.sensitivity ?? 6.5);
    const marginDb = Number(params.marginDb ?? 1.5);
    const gateThreshold = Number(params.postProcessThreshold ?? 0.20);
    const instBlend = Number(params.instrumentalBlend ?? 100.0);

    logFn(`[FFmpeg Vocal/M&E Splitter] Разделение частотного диапазона оригинала (Чувствительность=${sensitivity}/10)...`);

    const hpVocFreq = Math.round(55 + (sensitivity * 7));
    const lpVocFreq = Math.round(16500 - (sensitivity * 750));
    let vocFilters = `highpass=f=${hpVocFreq},lowpass=f=${lpVocFreq}`;
    if (marginDb !== 0) {
      vocFilters += `,equalizer=f=1000:t=q:w=1.0:g=${marginDb.toFixed(1)},equalizer=f=3400:t=q:w=1.5:g=${(marginDb * 0.5).toFixed(1)}`;
    }
    if (gateThreshold > 0.0) {
      const gateDb = -(65 - gateThreshold * 35).toFixed(1);
      vocFilters += `,agate=threshold=${gateDb}dB:range=-15dB:attack=15:release=140`;
    }
    if (instBlend < 100.0) {
      const origWeight = (1.0 - instBlend / 100.0).toFixed(2);
      const vocWeight = (instBlend / 100.0).toFixed(2);
      vocFilters = `asplit[orig_audio][to_filt]; [to_filt]${vocFilters}[filtered_vocal]; [orig_audio]volume=${origWeight}[dry]; [filtered_vocal]volume=${vocWeight}[wet]; [dry][wet]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`;
    }

    const results = [];
    const vocalsName = `${prefix}original_vocals.wav`;
    const vocalsPath = path.join(stepFolder, vocalsName);
    const instName = `${prefix}original_instrumental_ME.wav`;
    const instPath = path.join(stepFolder, instName);

    const vocCmd = ffmpeg(sourceAudioPath)
      .audioFilters(vocFilters)
      .audioCodec('pcm_s16le')
      .audioChannels(2)
      .audioFrequency(48000)
      .output(vocalsPath);

    await this._execFfmpeg(vocCmd, {
      logFn,
      onProgress: (p) => {
        if (onProgress && p && p.percent) onProgress({ percent: Math.round(p.percent * 0.5), message: `Извлечение вокала: ${p.percent}%` });
      },
      outPath: vocalsPath,
      description: `FFmpeg Изоляция вокала`
    });

    const vocSt = fsSync.statSync(vocalsPath);
    results.push({ name: vocalsName, path: vocalsPath, size: vocSt.size, type: 'vocals' });

    const notchDepth = -(sensitivity * 2.5).toFixed(1);
    let instFilters = `highpass=f=25,equalizer=f=1000:t=q:w=1.0:g=${(notchDepth * 0.4).toFixed(1)},equalizer=f=3200:t=q:w=2.0:g=${notchDepth}`;
    if (instBlend < 100.0) {
      const origWeight = (1.0 - instBlend / 100.0).toFixed(2);
      const instWeight = (instBlend / 100.0).toFixed(2);
      instFilters = `asplit[orig_inst][to_inst]; [to_inst]${instFilters}[filtered_inst]; [orig_inst]volume=${origWeight}[dry_i]; [filtered_inst]volume=${instWeight}[wet_i]; [dry_i][wet_i]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`;
    }

    const instCmd = ffmpeg(sourceAudioPath)
      .audioFilters(instFilters)
      .audioCodec('pcm_s16le')
      .audioChannels(2)
      .audioFrequency(48000)
      .output(instPath);

    await this._execFfmpeg(instCmd, {
      logFn,
      onProgress: (p) => {
        if (onProgress && p && p.percent) onProgress({ percent: 50 + Math.round(p.percent * 0.5), message: `Извлечение фонограммы: ${p.percent}%` });
      },
      outPath: instPath,
      description: `FFmpeg Извлечение фонограммы (M&E)`
    });

    const instSt = fsSync.statSync(instPath);
    results.push({ name: instName, path: instPath, size: instSt.size, type: 'instrumental' });

    logFn(`✓ Частотное разделение FFmpeg завершено! Сформировано стемов: ${results.length}`);
    return results;
  }

  /**
   * EXEC: VoiceFixer Harmonic Restorer (VoiceFixer Neural Harmonic Synthesizer)
   * Restores air-band frequencies (12-16kHz), aligns formants and adds analog warmth
   */
  async _execVoiceFixer({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const airBoost = Number(params.airBandBoostDb ?? 3.5);
    const sat = Math.max(0.1, Math.min(1.0, Number(params.harmonicSaturation ?? 0.45)));
    const clarity = Math.max(0.1, Math.min(1.0, Number(params.formantClarity ?? 0.65)));
    const subBassProtect = params.subBassPreservation !== false;
    const warmTube = params.warmTubeEmulation !== false;
    const autoDownload = params.autoDownloadModel !== false;

    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для применения модели VoiceFixer.');
    }

    logFn(`[VoiceFixer] Запуск нейросетевого восстановления гармоник модели vf.ckpt...`);
    logFn(`Параметры: Air-Boost ${airBoost} dB, Сатурация ${sat}, Читаемость формант ${clarity}, Ламповый тон: ${warmTube ? 'Вкл' : 'Выкл'}`);

    const rootUserData = app ? app.getPath('userData') : process.cwd();
    const uvrModelsDir = path.join(rootUserData, 'models', 'uvr');
    await fs.mkdir(uvrModelsDir, { recursive: true });
    const localModelFile = path.join(uvrModelsDir, 'vf.ckpt');
    const localVocoderFile = path.join(uvrModelsDir, 'model.ckpt-1490000_trimed.pt');

    let modelInstalled = fsSync.existsSync(localModelFile);
    if (!modelInstalled && autoDownload) {
      logFn('Файл весов vf.ckpt не обнаружен локально. Запуск загрузки / инициализации...');
      await this.downloadUvrModel({
        modelId: 'voicefixer_fe',
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            onProgress({ percent: Math.round(p.percent * 0.15), message: `Загрузка VoiceFixer (vf.ckpt): ${p.percent}%` });
          }
        },
        onLog: logFn
      });
      modelInstalled = fsSync.existsSync(localModelFile);
    }

    if (autoDownload && !fsSync.existsSync(localVocoderFile)) {
      try {
        await this.downloadUvrModel({
          modelId: 'voicefixer_vocoder',
          onProgress: (p) => {
            if (onProgress && p && typeof p.percent === 'number') {
              onProgress({ percent: Math.round(p.percent * 0.1), message: `Загрузка вокодера VoiceFixer: ${p.percent}%` });
            }
          },
          onLog: logFn
        });
      } catch (vocErr) {
        logFn(`Примечание: загрузка дополнительного файла вокодера пропущена (${vocErr.message}).`, 'warn');
      }
    }

    const results = [];
    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      logFn(`[${i+1}/${inputFiles.length}] Запуск VoiceFixer Harmonic Restorer для дорожки «${nick}»...`);
      const neuralRes = await AudioNeuralService.voiceFixer({
        inputPath: track.path,
        outputPath: outPath,
        modelPath: localModelFile,
        airBandBoostDb: airBoost,
        harmonicSaturation: sat,
        formantClarity: clarity,
        warmTubeEmulation: warmTube,
        subBassProtect,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `VoiceFixer [${nick}]: ${p.percent}%` });
          }
        },
        onLog: logFn
      });

      if (!neuralRes || !fsSync.existsSync(outPath)) {
        throw new Error(`Нейросеть VoiceFixer не сформировала выходной файл для дорожки «${nick}».`);
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
      logFn(`✓ Дорожка «${nick}» обработана нейросетью VoiceFixer -> ${outName} (${(st.size / (1024*1024)).toFixed(1)} МБ)`);
    }

    return results;
  }

  /**
   * EXEC: FFmpeg Harmonic Exciter & Air Restorer (Dedicated standalone FFmpeg module)
   */
  async _execFfmpegHarmonicRestorer({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const airBoost = Number(params.airBandBoostDb ?? 3.5);
    const sat = Math.max(0.1, Math.min(1.0, Number(params.harmonicSaturation ?? 0.45)));
    const clarity = Math.max(0.1, Math.min(1.0, Number(params.formantClarity ?? 0.65)));
    const subBassProtect = params.subBassPreservation !== false;
    const warmTube = params.warmTubeEmulation !== false;

    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для модуля FFmpeg Harmonic Exciter.');
    }

    logFn(`[FFmpeg Harmonic Exciter] Восстановление ВЧ-воздуха и гармоник для ${inputFiles.length} дорожек...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      let filterChain = '';
      if (subBassProtect) {
        filterChain += `highpass=f=70,`;
      }
      filterChain += `equalizer=f=13500:t=h:g=${airBoost.toFixed(1)}`;
      const clarityGain = (clarity * 3.0).toFixed(1);
      filterChain += `,equalizer=f=3400:t=q:w=1.2:g=${clarityGain}`;
      if (warmTube && sat > 0.15) {
        const drive = (1.0 + sat * 0.8).toFixed(2);
        filterChain += `,aexciter=level_in=1:level_out=1:amount=${(sat * 2).toFixed(1)}:drive=${drive}:freq=7500`;
      }

      const cmd = ffmpeg(track.path)
        .audioFilters(filterChain)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `FFmpeg Exciter: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `FFmpeg Harmonic Exciter [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
      logFn(`✓ Дорожка «${nick}» обработана FFmpeg Harmonic Exciter -> ${outName}`);
    }

    return results;
  }

  /**
   * EXEC: Voice Timbre Match (harmonizes frequency curve of all dubber voices to studio standard)
   */
  async _execVoiceTimbreMatch({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    await fs.mkdir(stepFolder, { recursive: true });
    const matchIntensity = Number(params.matchIntensity ?? 75);
    const targetProfile = String(params.targetProfile ?? 'studio_neutral');
    const subBassCutoff = Number(params.subBassCutoff ?? 75);
    const airLimitDb = Number(params.airLimitDb ?? 3.0);
    const smoothness = Number(params.smoothness ?? 3);

    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для калибровки АЧХ.');
    }

    logFn(`[Калибровка АЧХ] Старт гармонизации спектра (Python LTAS) для ${inputFiles.length} дорожек к профилю «${targetProfile}» (Интенсивность: ${matchIntensity}%, Сглаживание: ${smoothness}x)...`);

    const results = [];
    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      logFn(`[${i+1}/${inputFiles.length}] Выравнивание АЧХ даббера «${nick}» к студийному эталону (LTAS)...`);

      await AudioNeuralService.matchVoiceTimbre({
        inputPath: track.path,
        outputPath: outPath,
        matchIntensity,
        targetProfile,
        subBassCutoff,
        airLimitDb,
        smoothness,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Калибровка АЧХ [${nick}]: ${p.percent}%` });
          }
        },
        onLog: logFn
      });

      if (!fsSync.existsSync(outPath)) {
        throw new Error(`Python LTAS-калибратор не сформировал выходной файл для дорожки «${nick}».`);
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
      logFn(`✓ Дорожка «${nick}» успешно приведена к единому студийному знаменателю АЧХ -> ${outName}`);
    }

    return results;
  }

  /**
   * EXEC: FFmpeg Multi-Band Timbre EQ (Dedicated standalone FFmpeg module)
   */
  async _execFfmpegTimbreEq({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    await fs.mkdir(stepFolder, { recursive: true });
    const matchIntensity = Number(params.matchIntensity ?? 75);
    const targetProfile = String(params.targetProfile ?? 'studio_neutral');
    const subBassCutoff = Number(params.subBassCutoff ?? 75);
    const airLimitDb = Number(params.airLimitDb ?? 3.0);

    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для модуля FFmpeg Multi-Band Timbre EQ.');
    }

    logFn(`[FFmpeg Timbre EQ] Калибровка тембра ${inputFiles.length} дорожек по профилю «${targetProfile}»...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      const scale = Math.max(0.1, Math.min(1.0, matchIntensity / 100));
      const hpFreq = Math.max(20, Math.round(subBassCutoff));
      let eqBands = [];
      if (targetProfile === 'warm_broadcast') {
        eqBands = [
          `equalizer=f=160:t=q:w=1.2:g=${(1.5 * scale).toFixed(2)}`,
          `equalizer=f=350:t=q:w=1.4:g=${(-1.2 * scale).toFixed(2)}`,
          `equalizer=f=2800:t=q:w=1.2:g=${(1.2 * scale).toFixed(2)}`,
          `equalizer=f=9000:t=h:g=${Math.min(airLimitDb, 1.5 * scale).toFixed(2)}`
        ];
      } else if (targetProfile === 'crisp_anime') {
        eqBands = [
          `equalizer=f=220:t=q:w=1.3:g=${(-1.5 * scale).toFixed(2)}`,
          `equalizer=f=1800:t=q:w=1.1:g=${(1.8 * scale).toFixed(2)}`,
          `equalizer=f=3800:t=q:w=1.2:g=${(2.2 * scale).toFixed(2)}`,
          `equalizer=f=11000:t=h:g=${Math.min(airLimitDb, 2.5 * scale).toFixed(2)}`
        ];
      } else {
        eqBands = [
          `equalizer=f=250:t=q:w=1.4:g=${(-1.2 * scale).toFixed(2)}`,
          `equalizer=f=1400:t=q:w=1.2:g=${(1.0 * scale).toFixed(2)}`,
          `equalizer=f=3200:t=q:w=1.2:g=${(1.4 * scale).toFixed(2)}`,
          `equalizer=f=10000:t=h:g=${Math.min(airLimitDb, 1.8 * scale).toFixed(2)}`
        ];
      }
      const filterChain = [`highpass=f=${hpFreq}`, ...eqBands].join(',');
      const cmd = ffmpeg(track.path)
        .audioFilters(filterChain)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `FFmpeg Timbre EQ [${nick}]: ${p.percent}%` });
          }
        },
        outPath,
        description: `FFmpeg Timbre EQ [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
      logFn(`✓ Дорожка «${nick}» откалибрована FFmpeg Timbre EQ -> ${outName}`);
    }

    return results;
  }

  /**
   * EXEC: Silence Gate (cleans pauses between phrases with granular settings)
   */
  async _execSilenceGate({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const thresholdDb = Number(params.thresholdDb ?? -45.0);
    const rangeDb = Number(params.rangeDb ?? -80.0);
    const attackMs = Number(params.attackMs ?? 10);
    const releaseMs = Number(params.releaseMs ?? 160);
    const detectionMode = params.detectionMode === 'peak' ? 'peak' : 'rms';

    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для применения гейта тишины.');
    }

    logFn(`Применение гейта тишины (Порог: ${thresholdDb} dB, Диапазон: ${rangeDb} dB, Атака: ${attackMs}ms, Спад: ${releaseMs}ms, Детектор: ${detectionMode}) к ${inputFiles.length} дорожкам...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      logFn(`[${i+1}/${inputFiles.length}] Обработка гейта для «${nick}»...`);

      const filter = `agate=threshold=${thresholdDb}dB:range=${rangeDb}dB:attack=${attackMs}:release=${releaseMs}:detection=${detectionMode}`;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Гейт: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `Silence Gate [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: Phrase Normalization (EBU R128 or DynAudNorm with granular settings)
   */
  async _execPhraseNorm({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const targetLufs = Number(params.targetLufs ?? -16.0);
    const truePeak = Number(params.truePeak ?? -1.0);
    const lra = Number(params.loudnessRange ?? 11.0);
    const maxGainDb = Number(params.maxGainDb ?? 14.0);
    const mode = params.mode || 'loudnorm';
    const dualMono = params.dualMono !== false;

    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для нормализации.');
    }

    const timingMeta = await this.getTimingMetadata(workingDir);
    if (timingMeta) {
      logFn(`[Интеллектуальный сведение] Учитываются целевые уровни из timing_metadata.json`);
    }

    // Ensure physical track measurements exist for all dubber tracks
    const trackAnalysis = await this.ensureTracksAnalysis(inputFiles, workingDir, logFn);

    logFn(`Нормализация речевых фраз (Режим: ${mode}, Target: ${targetLufs} LUFS, Peak: ${truePeak} dB) для ${inputFiles.length} дорожек...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      const roleVolPct = this._resolveTrackVolumePercent(track, timingMeta);

      let trackTargetLufs = targetLufs;
      if (roleVolPct !== 100) {
        const offsetDb = 20 * Math.log10(Math.max(10, roleVolPct) / 100);
        trackTargetLufs = Number((targetLufs + offsetDb).toFixed(1));
        logFn(`[Интеллектуальная нормализация] Дорожка «${nick}»: установлена целевая громкость ${trackTargetLufs} LUFS (коэффициент тайминга ${roleVolPct}%)`);
      } else {
        logFn(`[${i+1}/${inputFiles.length}] Нормализация «${nick}» к ${trackTargetLufs} LUFS...`);
      }

      const stats = trackAnalysis[track.path] || trackAnalysis[track.name] || {};
      const measuredI = typeof stats.integratedLufsDb === 'number' ? stats.integratedLufsDb : -24.0;
      const measuredTp = typeof stats.truePeakDb === 'number' ? stats.truePeakDb : -1.0;
      const measuredLra = typeof stats.loudnessRangeDb === 'number' ? stats.loudnessRangeDb : lra;
      const measuredThresh = typeof stats.lufsThresholdDb === 'number' ? stats.lufsThresholdDb : -33.0;
      const rms = typeof stats.speechRmsDb === 'number' ? stats.speechRmsDb : -24.0;

      const overlapDuckFilter = this._buildIntentionalOverlapDuckFilter(track, nick, timingMeta, logFn);

      if (mode === 'pyloudnorm' || mode === 'pyln') {
        const trackStartPct = Math.round((i / inputFiles.length) * 100);
        const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);
        const pylnTarget = overlapDuckFilter ? path.join(stepFolder, `.tmp_pyln_${outName}`) : outPath;
        await AudioNeuralService.loudnessNorm({
          inputPath: track.path,
          outputPath: pylnTarget,
          targetLufs: trackTargetLufs,
          truePeak,
          modeType: 'track',
          onProgress: (p) => {
            if (onProgress && p && typeof p.percent === 'number') {
              const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
              onProgress({ percent: current, message: `pyloudnorm: ${nick} (${Math.round(p.percent)}%)` });
            }
          },
          onLog: (msg) => logFn(`[pyloudnorm] ${msg}`)
        });
        if (!fsSync.existsSync(pylnTarget)) {
          throw new Error(`pyloudnorm не сформировал выходной файл для дорожки «${nick}».`);
        }
        if (overlapDuckFilter) {
          const duckCmd = ffmpeg(pylnTarget)
            .audioFilters(`${overlapDuckFilter},alimiter=limit=${truePeak}dB:attack=1:release=40:level=disabled`)
            .audioCodec('pcm_s16le')
            .audioChannels(2)
            .audioFrequency(48000)
            .output(outPath);
          await this._execFfmpeg(duckCmd, { logFn, outPath, description: `Overlap Ducking -10dB [${nick}]` });
          try { await fs.unlink(pylnTarget); } catch (_) {}
        }
        const st = fsSync.statSync(outPath);
        results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
        continue;
      }

      let filter = '';
      if (mode === 'dynaudnorm') {
        const preGain = Math.max(-12, Math.min(Math.min(maxGainDb, 6.0), trackTargetLufs - (measuredI !== -24 ? measuredI : rms)));
        const safeFrameLen = Math.max(50, Math.min(1000, Math.round(Number(params.frameLenMs ?? 200))));
        let safeGauss = Math.max(3, Math.min(61, Math.round(Number(params.gaussSize ?? 25))));
        if (safeGauss % 2 === 0) safeGauss = Math.min(61, safeGauss + 1);
        const safeCompress = Math.max(0.5, Math.min(30.0, Number(params.compress ?? 9.0)));
        const safeDynMaxLinear = Math.pow(10, Math.max(0.5, Math.min(14.0, maxGainDb)) / 20.0);
        const pauseAttenDb = Math.max(-36.0, Math.min(-3.0, Number(params.pauseAttenDb ?? -12.0)));
        filter = `agate=threshold=-42dB:range=${pauseAttenDb.toFixed(1)}dB:attack=15:release=240:detection=rms,volume=${preGain.toFixed(1)}dB,dynaudnorm=f=${safeFrameLen}:g=${safeGauss}:p=0.92:m=${safeDynMaxLinear.toFixed(2)}:t=0.011:s=${safeCompress.toFixed(1)}:n=1:c=0:b=0`;
      } else {
        // Two-pass measured EBU R128 with intelligent pre-gain for weak mics
        filter = `loudnorm=I=${trackTargetLufs}:TP=${truePeak}:LRA=${lra}:measured_I=${measuredI}:measured_TP=${measuredTp}:measured_LRA=${measuredLra}:measured_thresh=${measuredThresh}:linear=true:dual_mono=${dualMono ? 'true' : 'false'}`;
      }
      if (overlapDuckFilter) {
        filter += `,${overlapDuckFilter}`;
      }
      filter += `,alimiter=limit=${truePeak}dB:attack=1:release=40:level=disabled`;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Нормализация: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `Phrase Norm [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: EBU R128 Loudness Normalization using pyloudnorm Python Sidecar
   */
  async _execLoudnessNorm({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const targetLufs = Number(params.targetLufs ?? -23.0);
    const truePeak = Number(params.truePeak ?? -1.0);
    const modeType = params.modeType || 'track';

    if (!inputFiles || inputFiles.length === 0) {
      throw new Error('Нет входных файлов для EBU R128 нормализации.');
    }

    const timingMeta = await this.getTimingMetadata(workingDir);

    logFn(`[EBU R128 pyloudnorm] Старт нормализации громкости (${modeType}, target: ${targetLufs} LUFS, peak: ${truePeak} dBTP) для ${inputFiles.length} файлов...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const file = inputFiles[i];
      const nick = this._resolveTrackNick(file, inputFiles, i);
      const outName = this._resolveTrackOutName(file, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      logFn(`[${i + 1}/${inputFiles.length}] EBU R128 pyloudnorm обработка «${nick}» -> ${outName}`);

      const overlapDuckFilter = this._buildIntentionalOverlapDuckFilter(file, nick, timingMeta, logFn);
      const pylnTarget = overlapDuckFilter ? path.join(stepFolder, `.tmp_pyln_${outName}`) : outPath;

      await AudioNeuralService.loudnessNorm({
        inputPath: file.path,
        outputPath: pylnTarget,
        targetLufs,
        truePeak,
        modeType,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = Math.round((i / inputFiles.length) * 100 + (p.percent / inputFiles.length));
            onProgress({ percent: Math.min(99, current), message: `EBU R128: ${nick} (${Math.round(p.percent)}%)` });
          }
        },
        onLog: (msg) => logFn(`[pyloudnorm] ${msg}`)
      });

      if (!fsSync.existsSync(pylnTarget)) {
        throw new Error(`Модуль pyloudnorm не создал выходной файл для дорожки «${nick}».`);
      }

      if (overlapDuckFilter) {
        const duckCmd = ffmpeg(pylnTarget)
          .audioFilters(`${overlapDuckFilter},alimiter=limit=${truePeak}dB:attack=1:release=40:level=disabled`)
          .audioCodec('pcm_s16le')
          .audioChannels(2)
          .audioFrequency(48000)
          .output(outPath);
        await this._execFfmpeg(duckCmd, { logFn, outPath, description: `Overlap Ducking -10dB [${nick}]` });
        try { await fs.unlink(pylnTarget); } catch (_) {}
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    if (onProgress) {
      onProgress({ percent: 100, message: 'EBU R128 нормализация завершена' });
    }

    return results;
  }

  /**
   * EXEC: FFmpeg EBU R128 Loudnorm (Dedicated standalone FFmpeg module)
   */
  async _execFfmpegLoudnorm({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const targetLufs = Number(params.targetLufs ?? -16.0);
    const truePeak = Number(params.truePeak ?? -1.0);
    const lra = Number(params.lra ?? 11.0);

    if (!inputFiles || inputFiles.length === 0) {
      throw new Error('Нет входных файлов для модуля FFmpeg Loudnorm.');
    }

    const maxGainDb = Math.max(0.0, Math.min(14.0, Number(params.maxGainDb ?? 10.0)));
    const timingMeta = await this.getTimingMetadata(workingDir);
    const trackAnalysis = await this.ensureTracksAnalysis(inputFiles, workingDir, logFn);

    logFn(`[FFmpeg Loudnorm] Нормализация громкости EBU R128 (target: ${targetLufs} LUFS, peak: ${truePeak} dBTP, maxGain: +${maxGainDb} dB) для ${inputFiles.length} файлов...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const file = inputFiles[i];
      const nick = this._resolveTrackNick(file, inputFiles, i);
      const outName = this._resolveTrackOutName(file, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      const stInfo = trackAnalysis[file.path] || trackAnalysis[file.name] || {};
      const measuredI = typeof stInfo.integratedLufsDb === 'number' ? stInfo.integratedLufsDb : null;
      const cappedTargetLufs = measuredI !== null && measuredI > -60
        ? Math.min(targetLufs, measuredI + maxGainDb)
        : targetLufs;

      const overlapDuckFilter = this._buildIntentionalOverlapDuckFilter(file, nick, timingMeta, logFn);
      let filter = `loudnorm=I=${cappedTargetLufs.toFixed(2)}:TP=${truePeak}:LRA=${lra}:linear=true`;
      if (overlapDuckFilter) {
        filter += `,${overlapDuckFilter}`;
      }
      filter += `,alimiter=limit=${truePeak}dB:attack=1:release=40:level=disabled`;

      const cmd = ffmpeg(file.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      await this._execFfmpeg(cmd, { logFn, outPath, description: `FFmpeg Loudnorm [${nick}]` });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: De-Esser (suppresses sibilants)
   */
  async _execDeesser({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const rawFreq = Number(params.frequencyHz ?? 6200);
    const rawIntensity = Number(params.intensity ?? 3.5);
    const rawMaxReduction = Number(params.maxReduction ?? 0.50);

    // FFmpeg's deesser filter expects normalized parameters in range [0.0 - 1.0]:
    // f (frequency): float [0.0 - 1.0] relative to Nyquist (24000 Hz for 48kHz audio)
    const normF = Math.max(0.01, Math.min(0.99, rawFreq / 24000.0)).toFixed(4);

    // i (intensity): UI slider is strictly 0.0..10.0 -> normalize linearly to [0.0..1.0] without discontinuity at 1.0
    const normI = Math.max(0.0, Math.min(1.0, rawIntensity / 10.0)).toFixed(2);

    // m (max deessing): UI slider is 0.1..1.0 -> linear clamp to [0.05..1.0]
    const maxDeess = Math.max(0.05, Math.min(1.0, rawMaxReduction)).toFixed(2);

    // s (output mode): 'o' (output processed audio), 'i' (input), 'e' (ess)
    const outputMode = 'o';

    const results = [];
    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      logFn(`[${i+1}/${inputFiles.length}] Деэссинг для «${nick}» (${rawFreq} Hz -> normF=${normF}, intensity: ${rawIntensity} -> normI=${normI}, maxReduction: ${maxDeess})...`);

      const filter = `deesser=f=${normF}:i=${normI}:m=${maxDeess}:s=${outputMode}`;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Деэссинг: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `De-Esser [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: De-Plosive Pro (Linkwitz-Riley LR4 low-frequency pop & breath suppression)
   */
  async _execDePlosive({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const thresholdDb = Number(params.thresholdDb ?? -24.0);
    const freqLimit = Number(params.frequencyLimitHz ?? 120);
    const depthDb = Number(params.suppressionDepthDb ?? -18.0);
    const recoveryMs = Math.max(5, Math.min(500, Number(params.recoveryMs ?? 35)));
    const wetDry = Math.max(0.1, Math.min(1.0, Number(params.wetDryPercent ?? 100) / 100.0));

    logFn(`Подавление задувов De-Plosive Pro (Срез: ${freqLimit} Hz, Порог: ${thresholdDb} dB, Глубина: ${depthDb} dB, Восстановление: ${recoveryMs} ms, Wet: ${(wetDry * 100).toFixed(0)}%)...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      logFn(`[${i+1}/${inputFiles.length}] De-Plosive для «${nick}»...`);

      // Cascaded LR4 highpass (poles=2 twice) + dynamic sub-frequency compressor & notch + dry/wet mix
      const compRatio = Math.max(2, Math.min(20, Math.round(Math.abs(depthDb) / 3)));
      const coreFilter = `highpass=f=45:p=2,highpass=f=45:p=2,equalizer=f=${freqLimit}:t=q:w=1.5:g=${depthDb.toFixed(1)},acompressor=threshold=${thresholdDb}dB:ratio=${compRatio}:attack=2:release=${recoveryMs}:knee=3dB,alimiter=limit=-0.5dB`;
      const filter = wetDry < 0.999
        ? `asplit[orig][tofilt];[tofilt]${coreFilter}[filt];[orig]volume=${(1.0 - wetDry).toFixed(2)}[dry];[filt]volume=${wetDry.toFixed(2)}[wet];[dry][wet]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`
        : coreFilter;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `De-Plosive: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `De-Plosive [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: Vocal Thickener (Chebyshev sub-harmonics & analog tape warmth)
   */
  async _execVocalThickener({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const bodyDrive = Number(params.bodyDrivePercent ?? 50) / 100.0;
    const presenceClarity = Number(params.presenceClarityPercent ?? 40) / 100.0;
    const tapeDensity = Number(params.tapeDensityPercent ?? 45) / 100.0;
    const mixRatio = Math.max(0.1, Math.min(1.0, Number(params.mixPercent ?? 100) / 100.0));

    logFn(`Уплотнение вокала Vocal Thickener (Drive: ${(bodyDrive * 100).toFixed(0)}%, Clarity: ${(presenceClarity * 100).toFixed(0)}%, Tape: ${(tapeDensity * 100).toFixed(0)}%, Mix: ${(mixRatio * 100).toFixed(0)}%)...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      logFn(`[${i+1}/${inputFiles.length}] Vocal Thickener для «${nick}»...`);

      const bodyGain = (bodyDrive * 3.5).toFixed(1);
      const exciterAmount = (presenceClarity * 4.0).toFixed(1);
      const drive = (1.0 + tapeDensity * 1.5).toFixed(2);

      const coreFilter = `equalizer=f=200:t=q:w=1.2:g=${bodyGain},aexciter=level_in=1:level_out=1:amount=${exciterAmount}:drive=${drive}:freq=3800,alimiter=limit=-0.5dB`;
      const filter = mixRatio < 0.999
        ? `asplit[orig][tofilt];[tofilt]${coreFilter}[filt];[orig]volume=${(1.0 - mixRatio).toFixed(2)}[dry];[filt]volume=${mixRatio.toFixed(2)}[wet];[dry][wet]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`
        : coreFilter;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Thickener: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `Vocal Thickener [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: Spectral De-Reverb Lite (16-band EDR diffuse tail reduction)
   */
  async _execSpectralDeReverb({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const reductionDb = Number(params.reductionDb ?? -9.0);
    const decayTimeEstMs = Math.max(100, Math.min(1500, Number(params.decayTimeEstMs ?? 350.0)));
    const clarity = Math.max(0, Math.min(100, Number(params.clarityPercent ?? 70.0)));
    const mixRatio = Math.max(0.1, Math.min(1.0, Number(params.mixPercent ?? 100) / 100.0));

    logFn(`16-полосный Spectral De-Reverb (Подавление: ${reductionDb} dB, Спад: ${decayTimeEstMs} ms, Читаемость: ${clarity}%, Mix: ${(mixRatio * 100).toFixed(0)}%)...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      logFn(`[${i+1}/${inputFiles.length}] De-Reverb для «${nick}»...`);

      const noiseRed = Math.min(25, Math.abs(reductionDb) * 1.5).toFixed(1);
      const boxCut = (-1.5 - (decayTimeEstMs / 600.0)).toFixed(1);
      const clarityBoost = ((clarity / 100.0) * 2.5).toFixed(1);
      const coreFilter = `afftdn=nf=-30:nr=${noiseRed}:nt=w,agate=threshold=-44dB:range=-14dB:attack=8:release=${Math.round(decayTimeEstMs * 0.45)},equalizer=f=480:t=q:w=1.5:g=${boxCut},equalizer=f=3200:t=q:w=1.3:g=${clarityBoost},alimiter=limit=-0.5dB`;
      const filter = mixRatio < 0.999
        ? `asplit[orig][tofilt];[tofilt]${coreFilter}[filt];[orig]volume=${(1.0 - mixRatio).toFixed(2)}[dry];[filt]volume=${mixRatio.toFixed(2)}[wet];[dry][wet]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`
        : coreFilter;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `De-Reverb: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `Spectral De-Reverb [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: Headroom Recovery (safe true peak boost with lookahead limiter)
   */
  async _execHeadroomRecovery({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const autoHeadroom = params.autoHeadroom !== false;
    const targetPeakDb = Number(params.targetPeakDb ?? -6.0);
    const maxBoostDb = Number(params.maxBoostDb ?? 36.0);
    const manualGainDb = Number(params.manualGainDb ?? 0.0);
    const lookaheadMs = Math.max(0.5, Math.min(20.0, Number(params.lookaheadMs ?? 3.0)));
    const mixRatio = Math.max(0.1, Math.min(1.0, Number(params.mixPercent ?? 100) / 100.0));

    const trackAnalysis = await this.ensureTracksAnalysis(inputFiles, workingDir, logFn);

    logFn(`Разгон громкости Headroom Recovery (Auto: ${autoHeadroom ? 'Вкл' : 'Выкл'}, Target Peak: ${targetPeakDb} dBFS, Max Boost: ${maxBoostDb} dB, Lookahead: ${lookaheadMs} ms)...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      const stats = trackAnalysis[track.path] || trackAnalysis[track.name] || {};
      const currentPeak = typeof stats.peakDb === 'number' ? stats.peakDb : -6.0;
      const neededHeadroom = autoHeadroom ? Math.max(0, targetPeakDb - currentPeak) : 0;
      const totalGain = Math.min(maxBoostDb, Math.max(-24, neededHeadroom + manualGainDb + (autoHeadroom ? 3.0 : 0.0))).toFixed(1);

      logFn(`[${i+1}/${inputFiles.length}] Headroom Recovery для «${nick}» (Текущий пик: ${currentPeak} dB, Подъем: +${totalGain} dB)...`);

      const coreFilter = `volume=${totalGain}dB,alimiter=limit=${targetPeakDb}dB:attack=${lookaheadMs}:release=50:level=disabled`;
      const filter = mixRatio < 0.999
        ? `asplit[orig][tofilt];[tofilt]${coreFilter}[filt];[orig]volume=${(1.0 - mixRatio).toFixed(2)}[dry];[filt]volume=${mixRatio.toFixed(2)}[wet];[dry][wet]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`
        : coreFilter;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Headroom: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `Headroom Recovery [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: Speech Leveler (two-stage RMS leveling + peak limiter)
   */
  async _execSpeechLeveler({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const targetLevelDb = Number(params.targetLevelDb ?? -18.0);
    const maxBoostDb = Number(params.maxBoostDb ?? 18.0);
    const maxCutDb = Number(params.maxCutDb ?? -12.0);
    const levelingSpeedMs = Math.max(50, Math.min(1000, Number(params.levelingSpeedMs ?? 200.0)));
    const silenceGateDb = Number(params.silenceGateDb ?? -50.0);
    const peakCeilingDb = Number(params.peakCeilingDb ?? -2.0);
    const mixRatio = Math.max(0.1, Math.min(1.0, Number(params.mixPercent ?? 100) / 100.0));

    const trackAnalysis = await this.ensureTracksAnalysis(inputFiles, workingDir, logFn);

    logFn(`Двухступенчатый Speech Leveler (Target: ${targetLevelDb} dB, Max Boost: +${maxBoostDb} dB, Max Cut: ${maxCutDb} dB, Speed: ${levelingSpeedMs} ms, Gate: ${silenceGateDb} dB, Ceiling: ${peakCeilingDb} dBFS)...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      const stats = trackAnalysis[track.path] || trackAnalysis[track.name] || {};
      const currentRms = typeof stats.speechRmsDb === 'number' ? stats.speechRmsDb : -24.0;
      const minAllowedDelta = -Math.abs(maxCutDb);
      const gainDelta = Math.max(minAllowedDelta, Math.min(maxBoostDb, targetLevelDb - currentRms));

      logFn(`[${i+1}/${inputFiles.length}] Speech Leveler для «${nick}» (RMS: ${currentRms} dB -> пред-усиление: ${gainDelta >= 0 ? '+' : ''}${gainDelta.toFixed(1)} dB, окно: ${levelingSpeedMs} ms)...`);

      let safeGauss = Math.max(3, Math.min(61, Math.round(Number(params.gaussSize ?? 25))));
      if (safeGauss % 2 === 0) safeGauss = Math.min(61, safeGauss + 1);
      const safeCompress = Math.max(0.5, Math.min(30.0, Number(params.compress ?? 9.0)));
      const safeDynMaxLinear = Math.pow(10, Math.max(0.5, Math.min(14.0, maxBoostDb)) / 20.0);
      const pauseAttenDb = Math.max(-36.0, Math.min(-3.0, Number(params.pauseAttenDb ?? -12.0)));
      const coreFilter = `agate=threshold=${silenceGateDb}dB:range=${pauseAttenDb.toFixed(1)}dB:attack=10:release=180:detection=rms,volume=${gainDelta.toFixed(1)}dB,dynaudnorm=f=${Math.round(levelingSpeedMs)}:g=${safeGauss}:p=0.92:m=${safeDynMaxLinear.toFixed(2)}:t=0.011:s=${safeCompress.toFixed(1)}:n=1:c=0:b=0,alimiter=limit=${peakCeilingDb}dB:attack=1:release=45:level=disabled`;
      const filter = mixRatio < 0.999
        ? `asplit[orig][tofilt];[tofilt]${coreFilter}[filt];[orig]volume=${(1.0 - mixRatio).toFixed(2)}[dry];[filt]volume=${mixRatio.toFixed(2)}[wet];[dry][wet]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`
        : coreFilter;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Leveler: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `Speech Leveler [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: Vocal EQ (Low-Cut, Body, Boxiness cut, Presence, Air)
   */
  async _execVocalEq({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const lowCut = Number(params.lowCutHz ?? 85);
    const lowCutSlope = params.lowCutSlope || '24dB/oct';
    const bodyGain = Number(params.bodyGainDb ?? 0.5);
    const boxCutGain = Number(params.boxCutGainDb ?? -1.5);
    const presHz = Number(params.presenceHz ?? 3200);
    const presGain = Number(params.presenceGainDb ?? 2.0);
    const airGain = Number(params.airGainDb ?? 1.5);

    const results = [];
    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      logFn(`[${i+1}/${inputFiles.length}] Параметрический EQ для «${nick}» (Low-Cut: ${lowCut} Hz @ ${lowCutSlope})...`);

      const hpStage = lowCutSlope === '24dB/oct'
        ? `highpass=f=${lowCut}:p=2,highpass=f=${lowCut}:p=2`
        : `highpass=f=${lowCut}:p=2`;
      const filter = `${hpStage},equalizer=f=250:t=q:w=1.2:g=${bodyGain},equalizer=f=500:t=q:w=1.4:g=${boxCutGain},equalizer=f=${presHz}:t=q:w=1.5:g=${presGain},equalizer=f=11000:t=h:g=${airGain}`;

      const cmd = ffmpeg(track.path)
        .audioFilters(filter)
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Вокальный EQ: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `Vocal EQ [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: Spotify Pedalboard Studio Voice DSP Engine
   * Batch processes all input tracks (e.g. 7-12 character tracks from auto-timing).
   * Runs Python sidecar or fallback DSP with high-precision studio EQ, compression, reverb & limiter.
   */
  async _execPedalboardDsp({ moduleId = 'voice_master_strip', workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    if (inputFiles.length === 0) {
      throw new Error(`Нет входных дорожек для применения модуля «${moduleId}».`);
    }

    const modDef = MODULE_DATABASE.find(m => m.id === moduleId);
    const modTitle = modDef?.title || modDef?.name || moduleId;

    logFn(`[Spotify Pedalboard DSP] Запуск обработки ${inputFiles.length} дорожек через модуль «${modTitle}»...`);

    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      logFn(`[${i+1}/${inputFiles.length}] Обработка дорожки «${nick}» (Pedalboard DSP: ${modTitle})...`);

      await AudioNeuralService.processPedalboardDsp({
        inputPath: track.path,
        outputPath: outPath,
        moduleId,
        params: params || {},
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Pedalboard DSP: ${nick} (${p.percent.toFixed(0)}%)` });
          }
        },
        onLog: (msg, level) => {
          logFn(`  [${nick}] ${msg}`, level || 'debug');
        }
      });

      if (!fsSync.existsSync(outPath)) {
        throw new Error(`Spotify Pedalboard DSP («${modTitle}») не создал выходной файл для дорожки «${nick}».`);
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    logFn(`✔ Успешно обработано ${results.length} дорожек через «${modTitle}»!`);
    return results;
  }

  /**
   * EXEC: FFmpeg Broadcast Voice Strip (Dedicated standalone FFmpeg module)
   */
  async _execFfmpegMasterStrip({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для модуля FFmpeg Broadcast Voice Strip.');
    }

    const eqHighpass = Number(params?.eqHighpass ?? 80);
    const eqPresenceFreq = Number(params?.eqPresenceFreq ?? 3200);
    const eqPresenceGain = Number(params?.eqPresenceGain ?? 2.5);
    const eqLowpass = Number(params?.eqLowpass ?? 18000);
    const compThresh = Number(params?.compThresholdDb ?? -18.0);
    const compRatio = Number(params?.compRatio ?? 3.5);
    const compAttack = Number(params?.compAttackMs ?? 15.0);
    const compRelease = Number(params?.compReleaseMs ?? 120.0);
    const deessFreq = Number(params?.deesserFreqHz ?? 6500);
    const deessAmount = Number(params?.deesserAmount ?? 0.60);
    const reverbWet = Number(params?.reverbWet ?? 0.06);
    const limiterThresh = Number(params?.limiterThresholdDb ?? -0.5);

    logFn(`[FFmpeg Broadcast Voice Strip] Комплексная обработка ${inputFiles.length} дорожек...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      const filterParts = [];
      if (eqHighpass > 20) filterParts.push(`highpass=f=${eqHighpass}`);
      if (Math.abs(eqPresenceGain) > 0.1) filterParts.push(`equalizer=f=${eqPresenceFreq}:t=q:w=1.2:g=${eqPresenceGain}`);
      if (eqLowpass < 22000) filterParts.push(`lowpass=f=${eqLowpass}`);
      if (deessAmount > 0.05) {
        filterParts.push(`equalizer=f=${deessFreq}:t=q:w=2.2:g=${(-deessAmount * 7).toFixed(1)}`);
      }
      filterParts.push(`acompressor=threshold=${compThresh}dB:ratio=${compRatio}:attack=${compAttack}:release=${compRelease}:knee=3dB:makeup=1.5dB`);
      if (reverbWet > 0.01) {
        filterParts.push(`aecho=0.8:0.6:40|70:${(reverbWet * 3).toFixed(2)}|${(reverbWet * 2).toFixed(2)}`);
      }
      filterParts.push(`alimiter=limit=${limiterThresh}dB:attack=1:release=40:level=disabled`);

      const cmd = ffmpeg(track.path)
        .audioFilters(filterParts.join(','))
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `FFmpeg Master Strip: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `FFmpeg Broadcast Voice Strip [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: Airwindows DSP Restoration & Saturation Suite
   * Batch processes tracks through Airwindows VST3 / Python DSP without silent fallback
   */
  async _execAirwindowsDsp({ moduleId = 'airwindows_restore', workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    if (inputFiles.length === 0) {
      throw new Error(`Нет входных дорожек для применения модуля «${moduleId}».`);
    }

    const modDef = MODULE_DATABASE.find(m => m.id === moduleId);
    const modTitle = modDef?.title || modDef?.name || moduleId;

    logFn(`[Airwindows DSP Suite] Запуск обработки ${inputFiles.length} дорожек через модуль «${modTitle}»...`);

    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      logFn(`[${i+1}/${inputFiles.length}] Обработка дорожки «${nick}» (Airwindows DSP: ${modTitle})...`);

      await AudioNeuralService.processAirwindowsDsp({
        inputPath: track.path,
        outputPath: outPath,
        moduleId,
        params: params || {},
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `Airwindows DSP: ${nick} (${p.percent.toFixed(0)}%)` });
          }
        },
        onLog: (msg, level) => {
          logFn(`  [${nick}] ${msg}`, level || 'debug');
        }
      });

      if (!fsSync.existsSync(outPath)) {
        throw new Error(`Airwindows DSP («${modTitle}») не создал выходной файл для дорожки «${nick}».`);
      }

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    logFn(`✔ Успешно обработано ${results.length} дорожек через Airwindows DSP («${modTitle}»)!`);
    return results;
  }

  /**
   * EXEC: FFmpeg De-Pop / De-Ess / Exciter Strip (Dedicated standalone FFmpeg module)
   */
  async _execFfmpegAirwindowsStrip({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    if (inputFiles.length === 0) {
      throw new Error('Нет входных дорожек для модуля FFmpeg De-Pop / De-Ess / Exciter Strip.');
    }

    const deess = Number(params?.deessIntensity ?? 0.50);
    const pop = Number(params?.popIntensity ?? 0.50);
    const slew = Number(params?.slewIntensity ?? 0.40);
    const density = Number(params?.densityDrive ?? 0.40);

    logFn(`[FFmpeg De-Pop/De-Ess/Exciter] Обработка ${inputFiles.length} дорожек...`);
    const results = [];

    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);
      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      const filterParts = [];
      if (pop > 0.05) {
        const cutHigh = Math.round(60 + pop * 60);
        filterParts.push(`highpass=f=${cutHigh},equalizer=f=110:t=q:w=1.5:g=${(-pop * 10.0).toFixed(1)}`);
      }
      if (deess > 0.05) {
        const normF = (6500 / 24000.0).toFixed(4);
        const normI = Math.max(0.0, Math.min(1.0, deess)).toFixed(2);
        filterParts.push(`deesser=f=${normF}:i=${normI}:m=0.5:s=o`);
      }
      if (slew > 0.05) {
        filterParts.push(`equalizer=f=8500:t=q:w=2.5:g=${(-slew * 4.0).toFixed(1)}`);
      }
      if (density > 0.05) {
        const drive = (1.0 + density * 1.2).toFixed(2);
        filterParts.push(`aexciter=level_in=1:level_out=1:amount=${(density * 2.0).toFixed(1)}:drive=${drive}:freq=3500`);
      }
      filterParts.push('alimiter=limit=-0.5dB');

      const cmd = ffmpeg(track.path)
        .audioFilters(filterParts.join(','))
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(outPath);

      await this._execFfmpeg(cmd, {
        logFn,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `FFmpeg De-Pop/De-Ess: ${nick} (${p.percent}%)` });
          }
        },
        outPath,
        description: `FFmpeg De-Pop/De-Ess [${nick}]`
      });

      const st = fsSync.statSync(outPath);
      results.push({ name: outName, path: outPath, size: st.size, dubberNick: nick });
    }

    return results;
  }

  /**
   * EXEC: Glue Compress (Mix all voices into one glue master)
   */
  async _execGlueCompress({ workingDir, stepFolder, prefix, inputFiles, params, logFn, onProgress }) {
    const thresholdDb = Number(params.thresholdDb ?? -18.0);
    const ratio = Number(params.ratio ?? 3.0);
    const attackMs = Number(params.attackMs ?? 20);
    const releaseMs = Number(params.releaseMs ?? 250);
    const kneeDb = Number(params.kneeDb ?? 3.5);
    const makeupDb = Number(params.makeupDb ?? 2.0);
    const peakLimitDb = Number(params.peakLimitDb ?? -1.0);

    if (inputFiles.length === 0) {
      throw new Error('Нет дорожек дабберов для склейки.');
    }

    const outName = `${prefix}voices_master.wav`;
    const outPath = path.join(stepFolder, outName);

    const trackAnalysis = await this.ensureTracksAnalysis(inputFiles, workingDir, logFn);
    const timingMeta = await this.getTimingMetadata(workingDir);

    logFn(`Склеивание и вокальная шинная компрессия ${inputFiles.length} дорожек в «${outName}» (Ratio ${ratio}:1, Thresh ${thresholdDb}dB, Knee ${kneeDb}dB, Makeup +${makeupDb}dB)...`);

    let command = ffmpeg();
    inputFiles.forEach(t => { command = command.input(t.path); });

    const n = inputFiles.length;
    let filter = '';

    if (n > 1) {
      const filterParts = [];
      const mixInputs = [];
      for (let i = 0; i < n; i++) {
        const tr = inputFiles[i];
        const st = trackAnalysis[tr.path] || trackAnalysis[tr.name] || {};
        const rms = typeof st.speechRmsDb === 'number' ? st.speechRmsDb : -24.0;
        // Equalize energy into the glue compressor bus at nominal -20 dB RMS
        const balGain = Math.max(-14, Math.min(18, -20.0 - rms));
        const roleVolPct = this._resolveTrackVolumePercent(tr, timingMeta);
        const userVolGainDb = roleVolPct !== 100 ? (20 * Math.log10(Math.max(10, roleVolPct) / 100)) : 0;
        const totalGain = Math.max(-24, Math.min(24, balGain + userVolGainDb));
        filterParts.push(`[${i}:a]volume=${totalGain.toFixed(1)}dB[bal_${i}]`);
        mixInputs.push(`[bal_${i}]`);
        logFn(`  • Дорожка «${tr.dubberNick || tr.name}» (RMS ${rms} dB, громкость роли ${roleVolPct}%) -> пред-баланс шины: ${totalGain >= 0 ? '+' : ''}${totalGain.toFixed(1)} dB`, 'debug');
      }
      filterParts.push(`${mixInputs.join('')}amix=inputs=${n}:dropout_transition=0:normalize=0[mixed]`);
      filterParts.push(`[mixed]acompressor=threshold=${thresholdDb}dB:ratio=${ratio}:attack=${attackMs}:release=${releaseMs}:knee=${kneeDb}dB:makeup=${makeupDb}dB,alimiter=limit=${peakLimitDb}dB:attack=2:release=40:level=disabled[out]`);
      filter = filterParts.join(';');

      command.complexFilter(filter, ['out']);
    } else {
      const roleVolPct = this._resolveTrackVolumePercent(inputFiles[0], timingMeta);
      const userVolGainDb = roleVolPct !== 100 ? (20 * Math.log10(Math.max(10, roleVolPct) / 100)) : 0;
      const volFilter = userVolGainDb !== 0 ? `volume=${userVolGainDb.toFixed(1)}dB,` : '';
      filter = `${volFilter}acompressor=threshold=${thresholdDb}dB:ratio=${ratio}:attack=${attackMs}:release=${releaseMs}:knee=${kneeDb}dB:makeup=${makeupDb}dB,alimiter=limit=${peakLimitDb}dB:attack=2:release=40:level=disabled`;
      command.audioFilters(filter);
    }

    command
      .audioCodec('pcm_s16le')
      .audioChannels(2)
      .audioFrequency(48000)
      .output(outPath);

    await this._execFfmpeg(command, {
      logFn,
      onProgress: (p) => {
        if (onProgress && p && p.percent) onProgress({ percent: Math.round(p.percent), message: 'Склейка голосов...' });
      },
      outPath,
      description: `Склейка и компрессия ${n} дорожек`
    });

    const st = fsSync.statSync(outPath);
    logFn(`Голосовой мастер-файл успешно склеен: ${outName} (${(st.size / (1024*1024)).toFixed(2)} MB)`);
    return [{ name: outName, path: outPath, size: st.size }];
  }

  /**
   * EXEC: Sidechain Ducking (STANDALONE MODULE)
   */
  async _execDucking({ episode, workingDir, stepFolder, prefix, manifest, inputFiles, params, logFn, onProgress }) {
    const duckingAmountDb = Number(params.duckingAmountDb ?? -14.0);
    const attackMs = Number(params.attackMs ?? 40);
    const releaseMs = Number(params.releaseMs ?? 320);
    const threshold = Number(params.threshold ?? 0.08);

    const epDir = this.getEpisodeDir(episode);
    const parentDir = path.dirname(workingDir);
    const rawDir = path.join(workingDir, '00_исходные');

    // Слот 1: Фоновое / оригинальное аудио (background_audio)
    const slotBgCandidate = (inputFiles || []).find(
      f => f && (f.slotId === 'background_audio' || f.trackKey === 'background_audio') && f.path && fsSync.existsSync(f.path)
    );
    let origAudioPath = slotBgCandidate?.path || manifest.sourceFiles?.originalAudio?.path;
    if (!origAudioPath || !fsSync.existsSync(origAudioPath)) {
      const candidates = [
        path.join(rawDir, '00_original_audio.wav'),
        path.join(workingDir, '00_original_audio.wav'),
        path.join(workingDir, 'original_audio.wav'),
        path.join(parentDir, '00_original_audio.wav'),
        path.join(parentDir, 'original_audio.wav'),
        path.join(epDir, '00_original_audio.wav'),
        path.join(epDir, 'original_audio.wav')
      ];
      origAudioPath = candidates.find(c => c && fsSync.existsSync(c)) || null;
    }

    if (!origAudioPath || !fsSync.existsSync(origAudioPath)) {
      let vPath = manifest.sourceFiles?.video?.path || episode?.rawPath;
      if (!vPath || !fsSync.existsSync(vPath)) {
        const videoExtRegex = /\.(mp4|mkv|mov|avi|webm)$/i;
        const searchDirs = [workingDir, rawDir, parentDir, epDir].filter(d => d && fsSync.existsSync(d));
        for (const dir of searchDirs) {
          try {
            const files = fsSync.readdirSync(dir);
            const vid = files.find(f => videoExtRegex.test(f) && !f.includes('[СВЕДЕНО]') && !f.includes('video_mux'));
            if (vid) {
              vPath = path.join(dir, vid);
              break;
            }
          } catch (e) {}
        }
      }

      if (!vPath || !fsSync.existsSync(vPath)) {
        throw new Error('Оригинальное видео или фоновое аудио (Слот 1) не найдено для даккинга.');
      }

      origAudioPath = path.join(rawDir, '00_original_audio.wav');
      await fs.mkdir(path.dirname(origAudioPath), { recursive: true });
      logFn(`Извлечение аудиодорожки оригинала из видео «${path.basename(vPath)}» для даккинга...`);
      await this._extractAudioFromVideo(vPath, origAudioPath, logFn);
      manifest.sourceFiles.originalAudio = { name: '00_original_audio.wav', path: origAudioPath, size: fsSync.statSync(origAudioPath).size, exists: true };
    }

    // Слот 2: Управляющая голосовая дорожка сайдчейна (sidechain_voice)
    let voicePath = null;
    const voiceInputCandidate = (inputFiles || []).find(
      f => f && f.path && fsSync.existsSync(f.path) &&
           (f.slotId === 'sidechain_voice' || (f.slotId !== 'background_audio' && f.trackKey !== 'background_audio')) &&
           path.resolve(f.path) !== path.resolve(origAudioPath)
    );
    if (voiceInputCandidate) {
      voicePath = voiceInputCandidate.path;
      logFn(`Управляющая голосовая дорожка для даккинга (Слот 2: ${voiceInputCandidate.sourceLabel || 'предыдущий голосовой шаг'}): ${path.basename(voicePath)}`);
    }
    if (!voicePath) {
      const duckStepIdx = (manifest.pipeline || []).findIndex(s => s && s.moduleId === 'ducking');
      const prevVoice = this._findLatestCompletedVoiceStep(manifest, duckStepIdx >= 0 ? duckStepIdx : (manifest.pipeline || []).length);
      if (prevVoice && prevVoice.outputFiles[0]?.path && fsSync.existsSync(prevVoice.outputFiles[0].path)) {
        voicePath = prevVoice.outputFiles[0].path;
        logFn(`Управляющая голосовая дорожка для даккинга (из шага #${prevVoice.stepNumber} ${prevVoice.step.moduleId}): ${path.basename(voicePath)}`);
      }
    }
    if (!voicePath) {
      throw new Error('Управляющая голосовая дорожка (Слот 2) отсутствует. Сначала выполните предыдущий голосовой модуль.');
    }

    const outName = `${prefix}ducked_original.wav`;
    const outPath = path.join(stepFolder, outName);

    const filterMusicOnly = params.filterMusicOnly !== false;
    const absDuckDb = Math.max(1, Math.min(36, Math.abs(duckingAmountDb)));
    const scRatio = Math.max(1.5, Math.min(20, Number((1.0 + absDuckDb / 3.0).toFixed(1))));
    const scKnee = Math.max(1.0, Math.min(8.0, Number((absDuckDb / 4.0).toFixed(1))));
    const safeThreshold = Math.max(0.001, Math.min(0.5, threshold));

    logFn(`Сайдчейн-даккинг оригинального звука (приглушение: -${absDuckDb} dB [Ratio ${scRatio}:1], Атака: ${attackMs}ms, Спад: ${releaseMs}ms, Только СЧ-полоса речи: ${filterMusicOnly ? 'Вкл' : 'Выкл'})...`);

    const filter = filterMusicOnly
      ? `[0:a]volume=0.95,asplit=2[bg_sub][bg_main];[bg_sub]lowpass=f=220[sub_keep];[bg_main]highpass=f=220[mid_hi];[mid_hi][1:a]sidechaincompress=threshold=${safeThreshold}:ratio=${scRatio}:attack=${attackMs}:release=${releaseMs}:knee=${scKnee}:makeup=1[mid_ducked];[sub_keep][mid_ducked]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[ducked]`
      : `[0:a]volume=0.95[orig];[orig][1:a]sidechaincompress=threshold=${safeThreshold}:ratio=${scRatio}:attack=${attackMs}:release=${releaseMs}:knee=${scKnee}:makeup=1[ducked]`;

    const duckCmd = ffmpeg()
      .input(origAudioPath)
      .input(voicePath)
      .complexFilter(filter, ['ducked'])
      .audioCodec('pcm_s16le')
      .audioChannels(2)
      .audioFrequency(48000)
      .output(outPath);

    await this._execFfmpeg(duckCmd, {
      logFn,
      onProgress: (p) => {
        if (onProgress && p && p.percent) onProgress({ percent: Math.round(p.percent), message: 'Сайдчейн-даккинг...' });
      },
      outPath,
      description: 'Сайдчейн-даккинг оригинального звука под голос'
    });

    const st = fsSync.statSync(outPath);
    logFn(`Даккинг завершен. Обработанный фоновый звук сохранен: ${outName} (${(st.size / (1024*1024)).toFixed(2)} MB)`);
    return [{ name: outName, path: outPath, size: st.size }];
  }

  /**
   * EXEC: Master Audio Mix (STANDALONE MODULE)
   */
  async _execMasterMix({ episode, workingDir, stepFolder, prefix, manifest, inputFiles, params, logFn, onProgress }) {
    const voiceVolume = Number(params.voiceVolume ?? 1.0);
    const bgVolume = Number(params.bgVolume ?? 0.85);
    const stereoWidth = Number(params.stereoWidth ?? 1.15);
    const ceilingDb = Number(params.limiterCeilingDb ?? -0.5);
    const limiterReleaseMs = Number(params.limiterReleaseMs ?? 40);

    const epDir = this.getEpisodeDir(episode);
    const parentDir = path.dirname(workingDir);
    const rawDir = path.join(workingDir, '00_исходные');

    // 1. Поиск фоновой / оригинальной дорожки (Слот 2: background_audio)
    let duckedAudioPath = null;
    const explicitBgInput = (inputFiles || []).find(f => f && (f.slotId === 'background_audio' || f.trackKey === 'background_audio') && f.path && fsSync.existsSync(f.path));
    if (explicitBgInput) {
      duckedAudioPath = explicitBgInput.path;
      logFn(`Использована фоновая дорожка (Слот 2 — ${explicitBgInput.sourceLabel || 'фон'}): ${path.basename(duckedAudioPath)}`);
    }

    if (!duckedAudioPath) {
      const duckingStep = [...(manifest.pipeline || [])].reverse().find(s => s && s.enabled && s.moduleId === 'ducking' && s.outputFiles?.length > 0);
      if (duckingStep && duckingStep.outputFiles[0] && fsSync.existsSync(duckingStep.outputFiles[0].path)) {
        duckedAudioPath = duckingStep.outputFiles[0].path;
        logFn(`Использован результат даккинга как фон: ${path.basename(duckedAudioPath)}`);
      }
    }

    // 2. Проверяем готовый инструментал из разделения стемов (Demucs / UVR / MDX / RoFormer)
    if (!duckedAudioPath || !fsSync.existsSync(duckedAudioPath)) {
      const stemSteps = (manifest.pipeline || []).filter(s => s && s.enabled && this._isOriginalSeparationStep(s.moduleId) && s.outputFiles?.length > 0);
      for (let i = stemSteps.length - 1; i >= 0; i--) {
        const stStep = stemSteps[i];
        const instFile = (stStep.outputFiles || []).find(f => f.type === 'instrumental' || f.name?.includes('no_vocals') || f.name?.includes('instrumental') || f.name?.includes('_ME'));
        if (instFile && fsSync.existsSync(instFile.path)) {
          duckedAudioPath = instFile.path;
          logFn(`Использован инструментальный стем этапа «${stStep.moduleId}» в качестве фона: ${instFile.name}`);
          break;
        }
      }
    }

    if ((!duckedAudioPath || !fsSync.existsSync(duckedAudioPath)) && manifest.sourceFiles?.originalAudio?.path && fsSync.existsSync(manifest.sourceFiles.originalAudio.path)) {
      duckedAudioPath = manifest.sourceFiles.originalAudio.path;
      logFn(`Использована оригинальная аудиодорожка из манифеста: ${path.basename(duckedAudioPath)}`);
    }

    // 3. Проверяем наличие аудиофайлов на диске
    if (!duckedAudioPath || !fsSync.existsSync(duckedAudioPath)) {
      const candidates = [
        path.join(rawDir, '00_original_audio.wav'),
        path.join(workingDir, '00_original_audio.wav'),
        path.join(workingDir, 'original_audio.wav'),
        path.join(parentDir, '00_original_audio.wav'),
        path.join(parentDir, 'original_audio.wav'),
        path.join(rawDir, 'original_audio.wav'),
        path.join(epDir, '00_original_audio.wav'),
        path.join(epDir, 'original_audio.wav')
      ];
      duckedAudioPath = candidates.find(c => c && fsSync.existsSync(c)) || null;
      if (duckedAudioPath) {
        logFn(`Найдена фоновая аудиодорожка: ${path.basename(duckedAudioPath)}`);
      }
    }

    // 4. Если аудио нет, но есть видео — извлекаем на лету!
    if (!duckedAudioPath || !fsSync.existsSync(duckedAudioPath)) {
      let vPath = manifest.sourceFiles?.video?.path || episode?.rawPath;
      if (!vPath || !fsSync.existsSync(vPath)) {
        const videoExtRegex = /\.(mp4|mkv|mov|avi|webm)$/i;
        const searchDirs = [workingDir, rawDir, parentDir, epDir].filter(d => d && fsSync.existsSync(d));
        for (const dir of searchDirs) {
          try {
            const files = fsSync.readdirSync(dir);
            const vid = files.find(f => videoExtRegex.test(f) && !f.includes('[СВЕДЕНО]') && !f.includes('video_mux'));
            if (vid) {
              vPath = path.join(dir, vid);
              break;
            }
          } catch (e) {}
        }
      }

      if (vPath && fsSync.existsSync(vPath)) {
        logFn(`Извлечение фонового аудио из видеоряда «${path.basename(vPath)}» для мастер-микса...`);
        const outAudio = path.join(rawDir, '00_original_audio.wav');
        try {
          if (!fsSync.existsSync(path.dirname(outAudio))) {
            fsSync.mkdirSync(path.dirname(outAudio), { recursive: true });
          }
          await this._extractAudioFromVideo(vPath, outAudio, logFn);
          if (fsSync.existsSync(outAudio)) {
            duckedAudioPath = outAudio;
            const st = fsSync.statSync(outAudio);
            manifest.sourceFiles.originalAudio = { name: '00_original_audio.wav', path: outAudio, size: st.size, exists: true };
            manifest.sourceFiles.video = { name: path.basename(vPath), path: vPath, size: fsSync.statSync(vPath).size, exists: true };
            logFn('✓ Оригинальное аудио успешно извлечено и подключено как фон.');
          }
        } catch (extractErr) {
          log.warn('[Mixing] Could not extract background audio from video:', extractErr.message);
        }
      }
    }

    if (!duckedAudioPath || !fsSync.existsSync(duckedAudioPath)) {
      throw new Error('Фоновое аудио не найдено для сведения (проверьте наличие видеофайла серии или аудио оригинала в 00_исходные).');
    }

    // 5. Поиск мастер-дорожки голосов (Vocals Master)
    // СТРОГОЕ ПРАВИЛО: Берем результат последнего предшествующего голосового модуля (например, 10-го этапа),
    // а НЕ перепрыгиваем назад на этап первой склейки (glue_compress), если после склейки шли другие голосовые модули!
    let voicePath = null;
    const timingMeta = await this.getTimingMetadata(workingDir);

    const voiceInputs = (inputFiles || []).filter(
      f => f && f.path && fsSync.existsSync(f.path) &&
           f.slotId !== 'background_audio' &&
           f.trackKey !== 'background_audio' &&
           path.resolve(f.path) !== path.resolve(duckedAudioPath) &&
           !(f.name || '').toLowerCase().includes('ducked')
    );

    if (voiceInputs.length === 1) {
      voicePath = voiceInputs[0].path;
      logFn(`Использована голосовая дорожка (${voiceInputs[0].sourceLabel || 'предыдущий голосовой этап'}): ${path.basename(voicePath)}`);
    } else if (voiceInputs.length > 1) {
      logFn(`Склейка ${voiceInputs.length} входных голосовых дорожек с учетом громкости ролей для мастер-микса...`);
      const tempVoicePath = path.join(stepFolder, 'temp_combined_voices.wav');
      let joinCmd = ffmpeg();
      voiceInputs.forEach(t => { joinCmd = joinCmd.input(t.path); });

      const filterParts = [];
      const mixInputs = [];
      for (let i = 0; i < voiceInputs.length; i++) {
        const tr = voiceInputs[i];
        const roleVolPct = this._resolveTrackVolumePercent(tr, timingMeta);
        const userVolGainDb = roleVolPct !== 100 ? (20 * Math.log10(Math.max(10, roleVolPct) / 100)) : 0;
        if (userVolGainDb !== 0) {
          filterParts.push(`[${i}:a]volume=${userVolGainDb.toFixed(1)}dB[vol_${i}]`);
          mixInputs.push(`[vol_${i}]`);
        } else {
          mixInputs.push(`[${i}:a]`);
        }
      }
      filterParts.push(`${mixInputs.join('')}amix=inputs=${voiceInputs.length}:dropout_transition=0:normalize=0[mixout]`);

      joinCmd
        .complexFilter(filterParts.join(';'), ['mixout'])
        .audioCodec('pcm_s16le')
        .audioChannels(2)
        .audioFrequency(48000)
        .output(tempVoicePath);
      await this._execFfmpeg(joinCmd, { logFn, outPath: tempVoicePath, description: 'Склейка голосов для мастера' });
      if (fsSync.existsSync(tempVoicePath)) {
        voicePath = tempVoicePath;
      }
    }

    // Фоллбэк: если во входных файлах не оказалось голосовых дорожек, ищем последний выполненный голосовой шаг перед master_audio_mix
    if (!voicePath) {
      const mixStepIdx = (manifest.pipeline || []).findIndex(s => s && s.moduleId === 'master_audio_mix');
      const prevVoice = this._findLatestCompletedVoiceStep(manifest, mixStepIdx >= 0 ? mixStepIdx : (manifest.pipeline || []).length);
      if (prevVoice && prevVoice.outputFiles[0]?.path && fsSync.existsSync(prevVoice.outputFiles[0].path)) {
        voicePath = prevVoice.outputFiles[0].path;
        logFn(`Использован результат последнего голосового шага #${prevVoice.stepNumber} (${prevVoice.step.moduleId}): ${path.basename(voicePath)}`);
      }
    }

    if (!voicePath || !fsSync.existsSync(voicePath)) {
      throw new Error('Голосовой мастер-файл не найден для сведения.');
    }

    if (path.resolve(voicePath) === path.resolve(duckedAudioPath)) {
      throw new Error('Конфликт сведения: дорожка голоса совпадает с фоновой дорожкой.');
    }

    const outName = `${prefix}master_audio.wav`;
    const outPath = path.join(stepFolder, outName);

    logFn(`Сведение мастер-аудио: голос «${path.basename(voicePath)}» (${voiceVolume}x), фон «${path.basename(duckedAudioPath)}» (${bgVolume}x, стереобаза: ${stereoWidth}x, потолок: ${ceilingDb}dB)...`);

    const filter = `[0:a]volume=${bgVolume},extrastereo=m=${stereoWidth}[bg];[1:a]volume=${voiceVolume}[voc];[bg][voc]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=${ceilingDb}dB:attack=5:release=${limiterReleaseMs}[mixout]`;

    const masterCmd = ffmpeg()
      .input(duckedAudioPath)
      .input(voicePath)
      .complexFilter(filter, ['mixout'])
      .audioCodec('pcm_s16le')
      .audioChannels(2)
      .audioFrequency(48000)
      .output(outPath);

    await this._execFfmpeg(masterCmd, {
      logFn,
      onProgress: (p) => {
        if (onProgress && p && p.percent) onProgress({ percent: Math.round(p.percent), message: 'Сведение мастер-аудио...' });
      },
      outPath,
      description: 'Финальный мастер-микс аудиодорожек'
    });

    const st = fsSync.statSync(outPath);
    logFn(`Финальный мастер-аудиофайл готов: ${outName} (${(st.size / (1024*1024)).toFixed(2)} MB)`);
    return [{ name: outName, path: outPath, size: st.size }];
  }

  /**
   * EXEC: Final Video Mux (STANDALONE MODULE)
   */
  async _execVideoMux({ episode, workingDir, stepFolder, prefix, manifest, inputFiles, params, logFn, onProgress }) {
    const audioBitrate = params.audioBitrate || '320k';
    const videoCodec = params.videoCodec || 'copy';

    let masterAudioPath = null;
    const slotMasterAudio = (inputFiles || []).find(f => f && (f.slotId === 'master_audio' || f.trackKey === 'master_audio') && f.path && fsSync.existsSync(f.path));
    const slotVideoStream = (inputFiles || []).find(f => f && (f.slotId === 'video_stream' || f.trackKey === 'video_stream' || /\.(mp4|mkv|mov|avi|webm)$/i.test(f.name || f.path || '')) && f.path && fsSync.existsSync(f.path));

    if (slotMasterAudio) {
      masterAudioPath = slotMasterAudio.path;
    } else {
      const mixStep = manifest.pipeline.find(s => s.moduleId === 'master_audio_mix' && s.outputFiles?.length > 0);
      if (mixStep && mixStep.outputFiles[0]) {
        masterAudioPath = mixStep.outputFiles[0].path;
      } else {
        const audioFallback = (inputFiles || []).find(f => f && f.slotId !== 'video_stream' && !/\.(mp4|mkv|mov|avi|webm)$/i.test(f.name || f.path || '') && f.path && fsSync.existsSync(f.path));
        if (audioFallback) masterAudioPath = audioFallback.path;
      }
    }

    if (!masterAudioPath || !fsSync.existsSync(masterAudioPath)) {
      throw new Error('Мастер-аудиодорожка (Слот 1) отсутствует. Сначала выполните модуль «Мастер-микс аудио» или выберите аудиофайл в Слот 1.');
    }

    const videoPath = slotVideoStream?.path || manifest.sourceFiles.video?.path || episode?.rawPath;
    if (!videoPath || !fsSync.existsSync(videoPath)) {
      throw new Error('Видеофайл серии (Слот 2) не найден.');
    }

    const projectTitle = sanitizeProjectTitle(episode?.project?.title || 'Project');
    const epNum = episode?.number !== undefined ? episode.number : 1;
    const finalVideoName = `${prefix}${projectTitle}_Серия_${epNum}_[СВЕДЕНО].mp4`;
    const finalVideoPath = path.join(stepFolder, finalVideoName);

    logFn(`Вшивание звука «${path.basename(masterAudioPath)}» в видеоряд «${path.basename(videoPath)}» (${videoCodec === 'copy' ? 'быстрое копирование потока' : 'транскодирование'})...`);

    const muxCmd = ffmpeg()
      .input(videoPath)
      .input(masterAudioPath);

    const outputOpts = [
      '-map 0:v:0',
      '-map 1:a:0'
    ];

    if (videoCodec === 'copy') {
      outputOpts.push('-c:v copy');
    } else {
      outputOpts.push(
        '-c:v libx264',
        `-crf ${params.crf || 18}`,
        '-preset fast',
        '-pix_fmt yuv420p'
      );
    }

    if (audioBitrate === 'flac') {
      outputOpts.push('-c:a flac');
    } else {
      outputOpts.push('-af aformat=channel_layouts=7.1|5.1|stereo|mono', '-c:a aac', `-b:a ${audioBitrate || '320k'}`);
    }

    if (finalVideoPath.toLowerCase().endsWith('.mp4') && params.fastStart !== false) {
      outputOpts.push('-movflags +faststart');
    }

    outputOpts.push('-max_muxing_queue_size 1024');

    muxCmd
      .outputOptions(outputOpts)
      .output(finalVideoPath);

    await this._execFfmpeg(muxCmd, {
      logFn,
      onProgress: (p) => {
        if (onProgress && p && p.percent) onProgress({ percent: Math.round(p.percent), message: 'Сборка видео...' });
      },
      outPath: finalVideoPath,
      description: `Сведение видео ${finalVideoName}`
    });

    const st = fsSync.statSync(finalVideoPath);
    const finalVideoObj = { name: finalVideoName, path: finalVideoPath, size: st.size };

    const rootCopyPath = path.join(workingDir, `${projectTitle}_Серия_${epNum}_[СВЕДЕНО].mp4`);
    try {
      if (path.resolve(rootCopyPath) !== path.resolve(finalVideoPath)) {
        await fs.copyFile(finalVideoPath, rootCopyPath);
      }
    } catch (e) {}

    logFn(`Готовая сведенная серия создана: ${finalVideoName} (${(st.size / (1024*1024)).toFixed(2)} MB)`);
    return [finalVideoObj];
  }

  async runAllSteps({ episode, targetDir, baseDir, onProgress, onLog }) {
    this.isAborted = false;
    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    const statusData = await this.getStatus({ episode, targetDir: workingDir, baseDir });
    const manifest = statusData.manifest;

    const enabledSteps = manifest.pipeline.filter(s => s.enabled);
    if (enabledSteps.length === 0) {
      throw new Error('Все шаги конвейера отключены. Включите хотя бы один модуль.');
    }

    const logFn = (msg, level = 'info', meta = null) => {
      const tag = '[Mixing:Pipeline]';
      if (level === 'error') {
        console.error(`${tag} ❌ ${msg}`, meta || '');
        log.error(`${tag} ${msg}`);
      } else if (level === 'warn') {
        console.warn(`${tag} ⚠️ ${msg}`, meta || '');
        log.warn(`${tag} ${msg}`);
      } else {
        console.log(`${tag} ${msg}`, meta || '');
        log.info(`${tag} ${msg}`);
      }
      if (onLog) onLog(msg, level, { meta });
    };

    const startTime = Date.now();
    logFn(`=======================================================`);
    logFn(`🎬 НАЧАЛО ПОЛНОГО КОНВЕЙЕРА СВЕДЕНИЯ ВИДЕО`);
    logFn(`  Серия: ${episode?.project?.title || 'Проект'} — Эпизод #${episode?.number || 1}`);
    logFn(`  Рабочая директория: ${workingDir}`);
    logFn(`  Всего активных модулей: ${enabledSteps.length}`);
    enabledSteps.forEach((s, idx) => {
      logFn(`    [${idx + 1}/${enabledSteps.length}] ${s.moduleId} (${s.title || ''})`);
    });
    logFn(`=======================================================`);

    for (let i = 0; i < enabledSteps.length; i++) {
      if (this.isAborted) {
        logFn(`⏹ Выполнение цепочки остановлено пользователем.`, 'warn');
        throw new Error('Процесс сведения остановлен пользователем.');
      }

      const step = enabledSteps[i];
      const stepPctStart = Math.round((i / enabledSteps.length) * 100);
      const stepPctEnd = Math.round(((i + 1) / enabledSteps.length) * 100);

      logFn(`--- Запуск этапа ${i + 1}/${enabledSteps.length}: ${step.moduleId} ---`);
      if (onProgress) {
        onProgress({
          stepId: step.stepId,
          stepPercent: 5,
          percent: stepPctStart,
          stepStatus: 'running',
          stepIndex: i + 1,
          totalSteps: enabledSteps.length,
          message: `Шаг ${i + 1}/${enabledSteps.length}: ${step.moduleId}...`
        });
      }

      const stepRes = await this.runStep({
        episode,
        targetDir: workingDir,
        baseDir,
        stepId: step.stepId,
        _fromChain: true,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const overall = stepPctStart + Math.round((p.percent / 100) * (stepPctEnd - stepPctStart));
            const stepPct = Math.max(5, Math.min(99, Math.round(p.percent)));
            onProgress({
              stepId: step.stepId,
              stepPercent: stepPct,
              percent: overall,
              stepStatus: 'running',
              stepIndex: i + 1,
              totalSteps: enabledSteps.length,
              message: p.message
            });
          }
        },
        onLog
      });

      if (onProgress) {
        onProgress({
          stepId: step.stepId,
          stepPercent: 100,
          percent: stepPctEnd,
          stepStatus: 'completed',
          outputFiles: stepRes?.outputFiles,
          stepIndex: i + 1,
          totalSteps: enabledSteps.length,
          message: `Шаг ${i + 1}/${enabledSteps.length}: ${step.moduleId} завершен`
        });
      }
    }

    const totalSec = ((Date.now() - startTime) / 1000).toFixed(2);
    if (onProgress) onProgress({ percent: 100, stepStatus: 'all_completed', message: 'Все модули конвейера успешно выполнены!' });
    logFn(`🎉 Полный конвейер сведения успешно завершен за ${totalSec}s!`);
    logFn(`=======================================================`);

    return await this.getStatus({ episode, targetDir: workingDir, baseDir });
  }

  /**
   * Saves timing metadata and phrase volume map JSON into the mixing directory (merging safely with existing metadata)
   */
  async saveTimingMetadata({ episode, targetDir, baseDir, timingMetadata }) {
    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    await this.ensureDirectory(workingDir);

    const existingMeta = (await this.getTimingMetadata(workingDir)) || {};
    const mergedMeta = {
      ...existingMeta,
      ...timingMetadata,
      rolesVolumeMap: {
        ...(existingMeta.rolesVolumeMap || {}),
        ...(timingMetadata?.rolesVolumeMap || {})
      },
      intentionalOverlaps: Array.isArray(timingMetadata?.intentionalOverlaps)
        ? timingMetadata.intentionalOverlaps
        : (existingMeta.intentionalOverlaps || []),
      phrases: Array.isArray(timingMetadata?.phrases)
        ? timingMetadata.phrases
        : (existingMeta.phrases || []),
      updatedAt: new Date().toISOString()
    };

    const timingFileMain = path.join(workingDir, 'timing_metadata.json');
    const volumeFileMain = path.join(workingDir, 'phrase_volume_map.json');
    const analysisFileMain = path.join(workingDir, 'timing_project.analysis.json');

    const sourceDir = path.join(workingDir, '00_исходные');
    await this.ensureDirectory(sourceDir);
    const timingFileSource = path.join(sourceDir, 'timing_metadata.json');
    const volumeFileSource = path.join(sourceDir, 'phrase_volume_map.json');

    const jsonStr = JSON.stringify(mergedMeta, null, 2);

    await fs.writeFile(timingFileMain, jsonStr, 'utf8');
    await fs.writeFile(volumeFileMain, jsonStr, 'utf8');
    await fs.writeFile(analysisFileMain, jsonStr, 'utf8');
    await fs.writeFile(timingFileSource, jsonStr, 'utf8');
    await fs.writeFile(volumeFileSource, jsonStr, 'utf8');

    log.info(`[Mixing] Timing metadata & phrase volume map saved to: ${timingFileMain}`);

    return {
      success: true,
      path: timingFileMain,
      timingMetadata: mergedMeta
    };
  }

  /**
   * Helper to load timing metadata & phrase volume map from working directory
   */
  async getTimingMetadata(workingDir) {
    if (!workingDir) return null;

    const candidates = [
      path.join(workingDir, 'timing_metadata.json'),
      path.join(workingDir, 'phrase_volume_map.json'),
      path.join(workingDir, 'timing_project.analysis.json'),
      path.join(workingDir, 'project_timing.analysis.json'),
      path.join(workingDir, '00_исходные', 'timing_metadata.json'),
      path.join(workingDir, '00_исходные', 'phrase_volume_map.json')
    ];

    for (const c of candidates) {
      if (fsSync.existsSync(c)) {
        try {
          const raw = fsSync.readFileSync(c, 'utf8');
          return JSON.parse(raw);
        } catch (e) {
          log.warn(`[Mixing] Error reading timing metadata from ${c}:`, e);
        }
      }
    }

    try {
      const passport = await AudioAnalysisService.getTimingAnalysis(workingDir);
      if (passport) return passport;
    } catch (err) {}

    return null;
  }

  async saveFinalVideo({ episode, targetDir, baseDir, destinationPath }) {
    if (!destinationPath) throw new Error('Укажите путь сохранения видео');
    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    const statusData = await this.getStatus({ episode, targetDir: workingDir, baseDir });
    const finalVideo = statusData.manifest.finalVideo;

    if (!finalVideo || !finalVideo.path || !fsSync.existsSync(finalVideo.path)) {
      throw new Error('Финальное сведенное видео не найдено. Сначала выполните модуль сведение видео.');
    }

    await this.ensureDirectory(path.dirname(destinationPath));
    await fs.copyFile(finalVideo.path, destinationPath);
    log.info(`[Mixing] Final video copied to ${destinationPath}`);

    return {
      success: true,
      savedPath: destinationPath
    };
  }

  async openFolder(folderPath) {
    if (folderPath && fsSync.existsSync(folderPath)) {
      await shell.openPath(folderPath);
      return { success: true };
    }
    return { success: false, error: 'Папка не существует' };
  }

  /**
   * UVR MODEL: Check installation status of a UVR model
   */
  async checkUvrModelStatus({ modelId = 'uvr_denoise_lite' } = {}) {
    const rootUserData = app ? app.getPath('userData') : process.cwd();
    const uvrModelsDir = path.join(rootUserData, 'models', 'uvr');
    const auxWeightsMap = {
      inworld_voice_isolator_realtime: {
        id: 'inworld_voice_isolator_realtime',
        name: 'Inworld Voice Isolator v1 Realtime (58M)',
        title: 'Inworld Voice Isolator v1 Realtime (58M)',
        filename: 'denoiser_realtime.safetensors',
        category: 'denoise',
        description: 'Потоковая 48 кГц версия Inworld Voice Isolator v1 Realtime (58M параметров).',
        size_mb: 233.0,
        recommended_for: 'Быстрая 48 кГц изоляция голоса',
        format: 'safetensors',
        engineArchitecture: 'Inworld 48kHz Causal Streaming (58M)',
        urls: ['https://huggingface.co/inworld/voice-isolator/resolve/main/denoiser_realtime.safetensors']
      }
    };
    const modelDef = auxWeightsMap[modelId] || this.moduleDatabase.find(m => m.id === modelId) || this.moduleDatabase.find(m => m.id === 'uvr_denoise_lite');
    const filename = modelDef?.filename || (modelId === 'uvr_deecho_normal' ? 'UVR-De-Echo-Normal.pth' : 'UVR-DeNoise-Lite.pth');
    const localModelFile = path.join(uvrModelsDir, filename);
    const isConfig = /\.(yaml|yml|json)$/i.test(filename);
    const minValidBytes = isConfig ? 40 : 100000;
    let isInstalled = false;
    let bytes = null;
    if (fsSync.existsSync(localModelFile)) {
      const check = validateDownloadedFile(localModelFile, {
        format: modelDef?.format || (isConfig ? 'yaml' : 'pth'),
        minBytes: minValidBytes
      });
      if (check.valid) {
        isInstalled = true;
        bytes = check.size;
      } else {
        log.warn(`[Mixing] Corrupt UVR model detected during status check (${check.reason}): ${localModelFile}`);
      }
    }
    return {
      success: true,
      is_installed: isInstalled,
      installed_bytes: bytes,
      local_path: isInstalled ? localModelFile : null,
      modelInfo: {
        id: modelDef.id,
        name: modelDef.name || modelDef.title,
        filename: modelDef.filename,
        category: modelDef.category,
        description: modelDef.description,
        size_mb: modelDef.size_mb,
        recommended_for: modelDef.recommended_for,
        urls: modelDef.urls || [],
        format: modelDef.format || 'pth',
        engineArchitecture: modelDef.engineArchitecture
      }
    };
  }

  /**
   * UVR MODEL: Download / Activate model file on disk (GitHub Mirror primary + validated upstream fallback)
   */
  async downloadUvrModel({ modelId = 'uvr_denoise_lite', onProgress, onLog } = {}) {
    const rootUserData = app ? app.getPath('userData') : process.cwd();
    const uvrModelsDir = path.join(rootUserData, 'models', 'uvr');
    await fs.mkdir(uvrModelsDir, { recursive: true });

    const auxWeightsMap = {
      inworld_voice_isolator_realtime: {
        id: 'inworld_voice_isolator_realtime',
        name: 'Inworld Voice Isolator v1 Realtime (58M)',
        title: 'Inworld Voice Isolator v1 Realtime (58M)',
        filename: 'denoiser_realtime.safetensors',
        category: 'denoise',
        size_mb: 233.0,
        format: 'safetensors',
        engineArchitecture: 'Inworld 48kHz Causal Streaming (58M)',
        urls: ['https://huggingface.co/inworld/voice-isolator/resolve/main/denoiser_realtime.safetensors']
      }
    };
    const modelDef = auxWeightsMap[modelId] || this.moduleDatabase.find(m => m.id === modelId) || this.moduleDatabase.find(m => m.id === 'uvr_denoise_lite');
    const filename = modelDef?.filename || (modelId === 'uvr_deecho_normal' ? 'UVR-De-Echo-Normal.pth' : 'UVR-DeNoise-Lite.pth');
    const localModelFile = path.join(uvrModelsDir, filename);
    const metaFile = `${localModelFile}.meta.json`;
    const urls = modelDef?.urls || [];
    const sizeMb = modelDef?.size_mb || 40.0;
    const isConfig = /\.(yaml|yml|json)$/i.test(filename);
    const minValidBytes = isConfig ? 40 : 100000;
    const expectedFormat = modelDef?.format || (isConfig ? 'yaml' : 'pth');

    if (onLog) onLog(`Запуск загрузки модели ${filename} (${sizeMb} МБ)...`);

    try {
      const mirrorResult = await ModelMirrorService.downloadSingleFileModel({
        modelId: modelDef.id,
        query: filename,
        destPath: localModelFile,
        fallbackUrls: urls,
        format: expectedFormat,
        minBytes: minValidBytes,
        onProgress,
        onLog,
        cacheDir: path.join(rootUserData, 'models')
      });

      const metaInfo = {
        id: modelDef.id,
        name: modelDef.name || modelDef.title,
        filename: modelDef.filename,
        category: modelDef.category,
        description: modelDef.description,
        size_mb: modelDef.size_mb,
        recommended_for: modelDef.recommended_for,
        engineArchitecture: modelDef.engineArchitecture,
        installed_bytes: mirrorResult.size,
        local_path: localModelFile,
        format: expectedFormat,
        source: mirrorResult.source,
        sha256: mirrorResult.sha256 || null,
        installedAt: new Date().toISOString()
      };
      await fs.writeFile(metaFile, JSON.stringify(metaInfo, null, 2), 'utf8');
      if (onLog) onLog(`✓ Модель ${filename} готова (${mirrorResult.source})!`);
      return { success: true, ...metaInfo };
    } catch (mirrorOrHttpErr) {
      if (onLog) onLog(`Предупреждение при Node-загрузке (${mirrorOrHttpErr.message}). Пробуем Python-загрузчик...`, 'warn');
    }

    // Try secondary Python downloader (also checks GitHub Mirror first, then validated upstream fallback)
    try {
      if (onLog) onLog(`Запуск резервного Python-загрузчика для ${filename}...`);
      await AudioNeuralService._runPythonSidecar([
        '--mode', 'download_model',
        '--model_path', localModelFile,
        '--model_id', modelDef.id
      ], {
        onProgress,
        onLog,
        operationName: `Download Model ${filename}`
      });

      const pyCheck = validateDownloadedFile(localModelFile, {
        format: expectedFormat,
        minBytes: minValidBytes
      });
      if (pyCheck.valid) {
        const metaInfo = {
          id: modelDef.id,
          name: modelDef.name || modelDef.title,
          filename: modelDef.filename,
          installed_bytes: pyCheck.size,
          local_path: localModelFile,
          format: expectedFormat,
          source: 'python-sidecar',
          installedAt: new Date().toISOString()
        };
        await fs.writeFile(metaFile, JSON.stringify(metaInfo, null, 2), 'utf8');
        if (onLog) onLog(`✓ Модель ${filename} успешно загружена и проверена через Python!`);
        return { success: true, ...metaInfo };
      } else {
        try { fsSync.unlinkSync(localModelFile); } catch (e) {}
        throw new Error(`Валидация файла из Python-загрузчика не пройдена: ${pyCheck.reason}`);
      }
    } catch (pyErr) {
      log.warn(`[Mixing] Python downloader fallback failed: ${pyErr.message}`);
    }

    throw new Error(`Не удалось скачать веса модели ${filename}. Проверьте доступ в интернет или скопируйте файл вручную в папку: ${uvrModelsDir}`);
  }

  /**
   * PIPELINE PRESETS: List all presets (built-in + user saved)
   */
  async getPipelinePresets({ baseDir }) {
    const root = baseDir || (app ? app.getPath('userData') : process.cwd());
    const presetsDir = path.join(root, 'config', 'mixing_pipeline_presets');
    await fs.mkdir(presetsDir, { recursive: true });

    // Built-in presets
    const builtInPresets = [
      {
        id: 'uvr_neural_clean_master',
        name: '🛡 VR-DeNoise Lite + Студийный мастеринг (Нейро-очистка шума)',
        description: 'Применяет нейросетевую модель VR-DeNoise Lite (VR Lightweight Stationarity Reducer) к дорожкам дабберов, устраняя шумы микрофонов и комнат без артефактов, с последующей эквализацией, даккингом и видео-сведением.',
        createdAt: '2026-01-01T00:00:00.000Z',
        isBuiltIn: true,
        pipeline: [
          {
            stepId: 'step_1_uvr_denoise',
            moduleId: 'uvr_denoise_lite',
            prefix: '01_denoise_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'uvr_denoise_lite')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_2_norm',
            moduleId: 'phrase_norm',
            prefix: '02_norm_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'phrase_norm')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_3_eq',
            moduleId: 'vocal_eq',
            prefix: '03_eq_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'vocal_eq')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_4_glue',
            moduleId: 'glue_compress',
            prefix: '04_glue_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'glue_compress')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_5_ducking',
            moduleId: 'ducking',
            prefix: '05_ducking_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'ducking')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_6_mix',
            moduleId: 'master_audio_mix',
            prefix: '06_master_mix_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'master_audio_mix')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_7_video',
            moduleId: 'video_mux',
            prefix: '07_video_mux_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'video_mux')?.defaultParams },
            status: 'idle',
            outputFiles: []
          }
        ]
      },
      {
        id: 'full_studio_cinema',
        name: '🎬 Полный студийный релиз (Автотайминг + Фиксы + EBU R128 + Даккинг + Сведение)',
        description: 'Идеален для профессиональных релизов и внешних серий: автоматическое выравнивание пауз, вшитие фиксов, поканальная нормализация, мягкая склейка голосов, сайдчейн-даккинг оригинала и итоговый видео-мукс.',
        createdAt: '2026-01-01T00:00:00.000Z',
        isBuiltIn: true,
        pipeline: [
          {
            stepId: 'step_1_autotiming',
            moduleId: 'auto_timing',
            prefix: '01_timing_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'auto_timing')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_2_fixes',
            moduleId: 'apply_fixes',
            prefix: '02_fixes_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'apply_fixes')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_3_norm',
            moduleId: 'phrase_norm',
            prefix: '03_norm_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'phrase_norm')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_4_glue',
            moduleId: 'glue_compress',
            prefix: '04_glue_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'glue_compress')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_5_ducking',
            moduleId: 'ducking',
            prefix: '05_ducking_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'ducking')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_6_mix',
            moduleId: 'master_audio_mix',
            prefix: '06_master_mix_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'master_audio_mix')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_7_video',
            moduleId: 'video_mux',
            prefix: '07_video_mux_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'video_mux')?.defaultParams },
            status: 'idle',
            outputFiles: []
          }
        ]
      },
      {
        id: 'fast_voiceover_stream',
        name: '⚡ Экспресс-закадр (Гейт + Нормализация + Склейка + Даккинг + Видео)',
        description: 'Быстрый и чистый конвейер без привязки к таймингу субтитров — моментальная очистка шумов, нормализация по EBU R128 и сайдчейн-даккинг с видеорядом.',
        createdAt: '2026-01-01T00:00:00.000Z',
        isBuiltIn: true,
        pipeline: createDefaultPipeline()
      },
      {
        id: 'voice_only_master',
        name: '🎙 Только вокальный микс (Без видеоряда)',
        description: 'Для подготовки сведенной дорожки голосов дабберов для передачи стороннему звукорежиссеру или монтажеру.',
        createdAt: '2026-01-01T00:00:00.000Z',
        isBuiltIn: true,
        pipeline: [
          {
            stepId: 'step_1_gate',
            moduleId: 'silence_gate',
            prefix: '01_gate_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'silence_gate')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_2_norm',
            moduleId: 'phrase_norm',
            prefix: '02_norm_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'phrase_norm')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_3_eq',
            moduleId: 'vocal_eq',
            prefix: '03_eq_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'vocal_eq')?.defaultParams },
            status: 'idle',
            outputFiles: []
          },
          {
            stepId: 'step_4_glue',
            moduleId: 'glue_compress',
            prefix: '04_glue_',
            enabled: true,
            params: { ...this.moduleDatabase.find(m => m.id === 'glue_compress')?.defaultParams },
            status: 'idle',
            outputFiles: []
          }
        ]
      }
    ];

    // Load custom presets from disk
    const customPresets = [];
    try {
      const files = await fs.readdir(presetsDir);
      for (const f of files) {
        if (f.endsWith('.json')) {
          try {
            const raw = await fs.readFile(path.join(presetsDir, f), 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && parsed.name && Array.isArray(parsed.pipeline)) {
              customPresets.push(parsed);
            }
          } catch (e) {}
        }
      }
    } catch (e) {}

    return {
      success: true,
      presets: [...builtInPresets, ...customPresets]
    };
  }

  /**
   * Save a customized entire pipeline as a preset
   */
  async savePipelinePreset({ baseDir, name, description, pipeline }) {
    if (!name || !pipeline) throw new Error('Имя пресета и конфигурация конвейера обязательны');
    const root = baseDir || (app ? app.getPath('userData') : process.cwd());
    const presetsDir = path.join(root, 'config', 'mixing_pipeline_presets');
    await fs.mkdir(presetsDir, { recursive: true });

    const safeId = `custom_${Date.now()}_${name.toLowerCase().replace(/[^a-z0-9а-яё]/gi, '_')}`;
    const presetObj = {
      id: safeId,
      name,
      description: description || '',
      createdAt: new Date().toISOString(),
      isBuiltIn: false,
      pipeline
    };

    const filePath = path.join(presetsDir, `${safeId}.json`);
    await fs.writeFile(filePath, JSON.stringify(presetObj, null, 2), 'utf8');
    log.info(`[Mixing] Custom pipeline preset saved: ${name} (${filePath})`);

    return {
      success: true,
      preset: presetObj
    };
  }

  /**
   * Delete a customized pipeline preset
   */
  async deletePipelinePreset({ baseDir, presetId }) {
    if (!presetId) throw new Error('ID пресета обязателен');
    const root = baseDir || (app ? app.getPath('userData') : process.cwd());
    const presetsDir = path.join(root, 'config', 'mixing_pipeline_presets');
    const filePath = path.join(presetsDir, `${presetId}.json`);
    if (fsSync.existsSync(filePath)) {
      await fs.unlink(filePath);
      return { success: true };
    }
    return { success: false, error: 'Файл пресета не найден' };
  }

  /**
   * Import External Files (Standalone series without project entry)
   * Copies or symlinks external video, subtitles, and external audio tracks directly into working dir
   */
  async importExternalFiles({
    episode,
    targetDir,
    baseDir,
    videoPath,
    subPath,
    audioPaths = [],
    onProgress,
    onLog
  }) {
    const workingDir = this.resolveWorkingDir(targetDir, episode, baseDir);
    await this.ensureDirectory(workingDir);

    const rawDir = path.join(workingDir, '00_исходные');
    await this.ensureDirectory(rawDir);

    const logFn = (msg, level = 'info', meta = null) => {
      const tag = '[Mixing:ExternalImport]';
      if (level === 'error') {
        console.error(`${tag} ❌ ${msg}`, meta || '');
        log.error(`${tag} ${msg}`);
      } else if (level === 'warn') {
        console.warn(`${tag} ⚠️ ${msg}`, meta || '');
        log.warn(`${tag} ${msg}`);
      } else {
        console.log(`${tag} ${msg}`, meta || '');
        log.info(`${tag} ${msg}`);
      }
      if (onLog) onLog(msg, level, { meta });
      if (onProgress) onProgress({ message: msg, percent: undefined });
    };

    logFn(`Импорт внешних автономных файлов в папку: ${workingDir}`);

    // 1. Video
    if (videoPath && fsSync.existsSync(videoPath)) {
      const vName = path.basename(videoPath);
      const targetVideo = path.join(workingDir, vName);
      logFn(`Копирование внешнего видео: ${vName}...`);
      if (path.resolve(videoPath) !== path.resolve(targetVideo)) {
        await fs.copyFile(videoPath, targetVideo);
      }
      logFn(`Видео скопировано -> ${targetVideo}`);

      // Extract original audio track from imported video
      const origAudioOut = path.join(rawDir, '00_original_audio.wav');
      logFn('Извлечение оригинального аудио из видеоряда...');
      try {
        await this._extractAudioFromVideo(targetVideo, origAudioOut, logFn);
        logFn('Оригинальное аудио успешно сохранено в исходные');
      } catch (e) {
        logFn(`Внимание: не удалось извлечь оригинальное аудио: ${e.message}`, 'warn');
      }
    }

    // 2. Subtitles
    if (subPath && fsSync.existsSync(subPath)) {
      const sName = path.basename(subPath);
      const targetSub = path.join(workingDir, sName);
      logFn(`Копирование субтитров: ${sName}...`);
      if (path.resolve(subPath) !== path.resolve(targetSub)) {
        await fs.copyFile(subPath, targetSub);
      }
      logFn(`Субтитры скопированы -> ${targetSub}`);
    }

    // 3. Audio tracks
    const importedTracks = [];
    for (let i = 0; i < audioPaths.length; i++) {
      const aPath = audioPaths[i];
      if (aPath && fsSync.existsSync(aPath)) {
        const aName = path.basename(aPath);
        const targetAudio = path.join(rawDir, aName);
        logFn(`[${i + 1}/${audioPaths.length}] Копирование аудиодорожки: ${aName}...`);
        if (path.resolve(aPath) !== path.resolve(targetAudio)) {
          await fs.copyFile(aPath, targetAudio);
        }
        importedTracks.push({ name: aName, path: targetAudio, dubberNick: path.basename(aName, path.extname(aName)) });
      }
    }

    if (importedTracks.length > 0) {
      logFn(`Запуск фонового физического замера громкости для ${importedTracks.length} импортированных дорожек...`);
      try {
        await this.ensureTracksAnalysis(importedTracks, workingDir, logFn);
      } catch (e) {
        logFn(`Замер громкости завершится при первом запуске модулей: ${e.message}`, 'debug');
      }
    }

    logFn(`Все внешние материалы успешно импортированы в ${workingDir}`);
    return await this.getStatus({ episode, targetDir: workingDir, baseDir });
  }

  // ============================================================================
  // NATIVE VST3 PLUGIN HOSTING, SYSTEM SCANNER, PRESETS & STEP EXECUTOR
  // ============================================================================

  _inferVst3VendorAndCategory(vst3Path, rawName) {
    const fullLower = `${vst3Path} ${rawName}`.toLowerCase();
    let vendor = 'VST3 Studio';
    if (fullLower.includes('izotope') || fullLower.includes('ozone') || fullLower.includes('neutron') || fullLower.includes('nectar') || fullLower.includes('rx ')) {
      vendor = 'iZotope';
    } else if (fullLower.includes('fabfilter') || fullLower.includes('pro-q') || fullLower.includes('pro-c') || fullLower.includes('pro-ds') || fullLower.includes('pro-l') || fullLower.includes('pro-mb')) {
      vendor = 'FabFilter';
    } else if (fullLower.includes('waves')) {
      vendor = 'Waves';
    } else if (fullLower.includes('valhalla')) {
      vendor = 'Valhalla DSP';
    } else if (fullLower.includes('tdr') || fullLower.includes('tokyo dawn') || fullLower.includes('nova') || fullLower.includes('kotelnikov')) {
      vendor = 'Tokyo Dawn Labs';
    } else if (fullLower.includes('soothe') || fullLower.includes('oeksound')) {
      vendor = 'oeksound';
    } else if (fullLower.includes('soundtoys')) {
      vendor = 'Soundtoys';
    } else if (fullLower.includes('slate')) {
      vendor = 'Slate Digital';
    } else if (fullLower.includes('airwindows')) {
      vendor = 'Airwindows';
    } else if (fullLower.includes('melda')) {
      vendor = 'MeldaProduction';
    } else if (fullLower.includes('voxengo')) {
      vendor = 'Voxengo';
    } else {
      const parentDir = path.basename(path.dirname(vst3Path));
      if (parentDir && !/^(vst3|plug-ins|common files|x86_64-win|x86_64-linux|contents|macos)$/i.test(parentDir)) {
        vendor = parentDir;
      }
    }

    let category = 'Audio Effect';
    if (/ozone|master|limiter|pro-l|maximizer|\bl1\b|\bl2\b|\bl3\b|wlm/i.test(fullLower)) category = 'Mastering / Limiter';
    else if (/eq|pro-q|nova|equalizer|filter|\bf6\b|\bq10\b|\breq\b|puigtec|veq|api-550|api-560|h-eq|linear phase eq/i.test(fullLower)) category = 'Equalizer';
    else if (/comp|pro-c|pro-mb|kotelnikov|leveler|cla-2a|cla-76|cla-3a|rvox|rcomp|\bc1\b|\bc4\b|\bc6\b|vocal rider|mv2|api-2500|dbx-160|puigchild|sslcomp/i.test(fullLower)) category = 'Dynamics / Compressor';
    else if (/deess|pro-ds|sibilance|soothe|de-ess/i.test(fullLower)) category = 'De-Esser / Resonance';
    else if (/reverb|valhalla|room|hall|delay|echo|abbey road plates|abbey road chambers|rverb|h-reverb|h-delay|trueverb|ir1|ir-l/i.test(fullLower)) category = 'Reverb / Delay';
    else if (/rx|denoise|dereverb|restore|voice|clarity|ns1|wns|x-noise|z-noise|x-click|x-crackle|x-hum|debreath/i.test(fullLower)) category = 'Restoration / Vocal';

    return { vendor, category };
  }

  /**
   * Scans OS system VST3 folders + user custom folders for .vst3 bundles and files
   */
  async scanSystemVst3Plugins({ customDirs = [] } = {}) {
    const os = require('os');
    const home = os.homedir();
    const candidateDirs = new Set();

    if (process.platform === 'win32') {
      candidateDirs.add('C:\\Program Files\\Common Files\\VST3');
      candidateDirs.add('C:\\Program Files\\Steinberg\\VSTPlugins');
      candidateDirs.add('C:\\Program Files\\VSTPlugins');
      candidateDirs.add('C:\\Program Files (x86)\\Common Files\\VST3');
      if (process.env.COMMONPROGRAMFILES) {
        candidateDirs.add(path.join(process.env.COMMONPROGRAMFILES, 'VST3'));
      }
      if (process.env.LOCALAPPDATA) {
        candidateDirs.add(path.join(process.env.LOCALAPPDATA, 'Programs', 'Common', 'VST3'));
      }
    } else if (process.platform === 'darwin') {
      candidateDirs.add('/Library/Audio/Plug-Ins/VST3');
      candidateDirs.add(path.join(home, 'Library', 'Audio', 'Plug-Ins', 'VST3'));
    } else {
      candidateDirs.add('/usr/lib/vst3');
      candidateDirs.add('/usr/local/lib/vst3');
      candidateDirs.add(path.join(home, '.vst3'));
    }

    // Also include bundled Airwindows VST3 folder if present
    const userData = typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd();
    candidateDirs.add(path.join(userData, 'ai_env', 'airwindows_plugins'));
    candidateDirs.add(path.join(userData, 'vst3_plugins'));

    if (Array.isArray(customDirs)) {
      for (const d of customDirs) {
        if (d && typeof d === 'string' && d.trim()) {
          candidateDirs.add(d.trim());
        }
      }
    }

    const foundMap = new Map();
    const walkVst3Dir = (dirPath, depth = 0) => {
      if (depth > 4 || !dirPath || !fsSync.existsSync(dirPath)) return;
      let entries = [];
      try {
        entries = fsSync.readdirSync(dirPath, { withFileTypes: true });
      } catch (_) {
        return;
      }

      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.name.toLowerCase().endsWith('.vst3')) {
          const normKey = path.resolve(fullPath).toLowerCase();
          if (!foundMap.has(normKey)) {
            let st = null;
            try {
              st = fsSync.statSync(fullPath);
            } catch (_) {}
            const rawName = path.basename(entry.name, '.vst3');
            const { vendor, category } = this._inferVst3VendorAndCategory(fullPath, rawName);
            foundMap.set(normKey, {
              id: normKey,
              name: rawName,
              fileName: entry.name,
              vst3Path: fullPath,
              vendor,
              category,
              isBundle: entry.isDirectory(),
              sizeBytes: st ? st.size : 0,
              modifiedAt: st ? st.mtime.toISOString() : ''
            });
          }
          // Do not recurse inside a .vst3 bundle directory itself
          continue;
        }

        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          walkVst3Dir(fullPath, depth + 1);
        }
      }
    };

    for (const dir of candidateDirs) {
      walkVst3Dir(dir, 0);
    }

    // Automatically enumerate sub-plugins inside multi-plugin VST3 shell containers (e.g. WaveShell1-VST3*.vst3)
    const rawPlugins = Array.from(foundMap.values());
    const shellEntries = rawPlugins
      .filter((p) => /waveshell/i.test(p.name) || /waveshell/i.test(p.fileName))
      .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));

    if (shellEntries.length > 0) {
      const cacheFile = path.join(userData, 'vst3_shells_cache_v1.json');
      let shellCache = {};
      if (fsSync.existsSync(cacheFile)) {
        try {
          shellCache = JSON.parse(fsSync.readFileSync(cacheFile, 'utf8')) || {};
        } catch (_) {
          shellCache = {};
        }
      }

      const uncachedPaths = [];
      for (const sh of shellEntries) {
        const cacheKey = `${sh.id}::${sh.modifiedAt}::${sh.sizeBytes}`;
        const cachedList = shellCache[cacheKey];
        if (!Array.isArray(cachedList) || cachedList.length === 0) {
          uncachedPaths.push(sh.vst3Path);
        }
      }

      if (uncachedPaths.length > 0) {
        try {
          const queriedMap = await AudioNeuralService.listVst3ShellSubPlugins(uncachedPaths);
          let cacheUpdated = false;
          for (const sh of shellEntries) {
            const subList = queriedMap[sh.vst3Path];
            if (Array.isArray(subList) && subList.length > 0) {
              const cacheKey = `${sh.id}::${sh.modifiedAt}::${sh.sizeBytes}`;
              shellCache[cacheKey] = subList;
              cacheUpdated = true;
            }
          }
          if (cacheUpdated) {
            try {
              fsSync.writeFileSync(cacheFile, JSON.stringify(shellCache, null, 2), 'utf8');
            } catch (_) {}
          }
        } catch (_) {}
      }

      const seenExpandedSubNames = new Set();
      for (const sh of shellEntries) {
        const cacheKey = `${sh.id}::${sh.modifiedAt}::${sh.sizeBytes}`;
        const subList = Array.isArray(shellCache[cacheKey]) ? shellCache[cacheKey] : [];
        if (subList.length > 0) {
          sh.subPlugins = subList;
          sh.isShellContainer = true;
          sh.category = `Контейнер Waves (${subList.length} плагинов)`;

          for (const subName of subList) {
            const cleanSub = String(subName || '').trim();
            if (!cleanSub) continue;
            const dedupSubKey = `${sh.vendor.toLowerCase()}::${cleanSub.toLowerCase()}`;
            if (seenExpandedSubNames.has(dedupSubKey)) continue;
            seenExpandedSubNames.add(dedupSubKey);

            const compositeId = `${sh.vst3Path}:::${cleanSub}`;
            const { category: subCat } = this._inferVst3VendorAndCategory(sh.vst3Path, cleanSub);
            foundMap.set(compositeId.toLowerCase(), {
              id: compositeId,
              name: cleanSub,
              fileName: sh.fileName,
              vst3Path: sh.vst3Path,
              subPluginName: cleanSub,
              shellName: sh.name,
              subPlugins: subList,
              vendor: sh.vendor || 'Waves',
              category: subCat,
              isBundle: sh.isBundle,
              isExpandedSubPlugin: true,
              sizeBytes: sh.sizeBytes,
              modifiedAt: sh.modifiedAt
            });
          }
        }
      }
    }

    const plugins = Array.from(foundMap.values()).sort((a, b) => {
      // Put expanded individual plugins before raw WaveShell containers so specific Waves plugins are easiest to pick
      if (Boolean(a.isShellContainer) !== Boolean(b.isShellContainer)) {
        return a.isShellContainer ? 1 : -1;
      }
      const aPriority = /ozone|izotope|fabfilter|pro-q|pro-ds|waves|valhalla|tdr|soothe/i.test(`${a.vendor} ${a.name}`) ? 0 : 1;
      const bPriority = /ozone|izotope|fabfilter|pro-q|pro-ds|waves|valhalla|tdr|soothe/i.test(`${b.vendor} ${b.name}`) ? 0 : 1;
      if (aPriority !== bPriority) return aPriority - bPriority;
      return a.name.localeCompare(b.name, 'ru');
    });

    return {
      plugins,
      scannedDirs: Array.from(candidateDirs).filter((d) => fsSync.existsSync(d))
    };
  }

  /**
   * Opens the native OS VST3 plugin editor window (e.g. iZotope Ozone GUI)
   * and persists its binary raw_state (.vststate) into the episode's vst3_states folder.
   */
  async openVst3NativeEditor({
    episode,
    workingDir,
    targetDir,
    baseDir,
    stepId = 'step_vst3',
    trackKey = 'global',
    vst3Path,
    subPluginName = '',
    existingStateFile = '',
    stateFile = '',
    onLog
  }) {
    if (!vst3Path || !fsSync.existsSync(vst3Path)) {
      throw new Error(`Файл VST3 плагина не найден: ${vst3Path || 'не выбран'}`);
    }

    const resolvedWorkDir =
      this.resolveWorkingDir(workingDir || targetDir, episode, baseDir) ||
      path.join(app.getPath('userData'), 'vst3_work');
    const statesDir = path.join(resolvedWorkDir, 'vst3_states');
    await fs.mkdir(statesDir, { recursive: true });

    const safeStep = String(stepId || 'vst3').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeTrack = String(trackKey || 'global').replace(/[^a-zA-Z0-9_\u0400-\u04FF-]/g, '_');
    const baseSlug = path.basename(vst3Path, '.vst3').replace(/[^a-zA-Z0-9_-]/g, '_');
    const subSlug = subPluginName ? `_${String(subPluginName).replace(/[^a-zA-Z0-9_-]/g, '_')}` : '';
    const pluginSlug = `${baseSlug}${subSlug}`;
    const targetStateFile = path.join(statesDir, `${safeStep}_${safeTrack}_${pluginSlug}.vststate`);

    const seedStateFile = existingStateFile || stateFile;
    // If user had an existing state file at another location and targetStateFile doesn't exist yet, seed it
    if (
      seedStateFile &&
      fsSync.existsSync(seedStateFile) &&
      path.resolve(seedStateFile) !== path.resolve(targetStateFile) &&
      !fsSync.existsSync(targetStateFile)
    ) {
      try {
        await fs.copyFile(seedStateFile, targetStateFile);
      } catch (_) {}
    }

    const res = await AudioNeuralService.openVst3NativeEditor({
      vst3Path,
      subPluginName,
      stateFile: targetStateFile,
      onLog
    });

    let sizeBytes = res?.stateSizeBytes || 0;
    if (!sizeBytes && fsSync.existsSync(targetStateFile)) {
      try {
        sizeBytes = fsSync.statSync(targetStateFile).size;
      } catch (_) {}
    }

    return {
      success: true,
      vst3Path,
      pluginName: res?.pluginName || path.basename(vst3Path, '.vst3'),
      subPlugins: res?.subPlugins || [],
      stateFile: targetStateFile,
      stateSizeBytes: sizeBytes,
      updatedAt: res?.updatedAt || new Date().toISOString(),
      parametersPreview: res?.parametersPreview || {},
      trackKey
    };
  }

  /**
   * Signals an active native VST3 GUI window to close cleanly and save its current state (.vststate)
   */
  async closeVst3PluginEditor({
    episode,
    workingDir,
    targetDir,
    baseDir,
    stepId = 'step_vst3',
    trackKey = 'global',
    vst3Path = '',
    subPluginName = '',
    stateFile = ''
  } = {}) {
    let targetStateFile = stateFile || '';
    if (!targetStateFile && vst3Path) {
      const resolvedWorkDir =
        this.resolveWorkingDir(workingDir || targetDir, episode, baseDir) ||
        path.join(app.getPath('userData'), 'vst3_work');
      const statesDir = path.join(resolvedWorkDir, 'vst3_states');
      const safeStep = String(stepId || 'vst3').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeTrack = String(trackKey || 'global').replace(/[^a-zA-Z0-9_\u0400-\u04FF-]/g, '_');
      const baseSlug = path.basename(vst3Path, '.vst3').replace(/[^a-zA-Z0-9_-]/g, '_');
      const subSlug = subPluginName ? `_${String(subPluginName).replace(/[^a-zA-Z0-9_-]/g, '_')}` : '';
      const pluginSlug = `${baseSlug}${subSlug}`;
      targetStateFile = path.join(statesDir, `${safeStep}_${safeTrack}_${pluginSlug}.vststate`);
    }
    return await AudioNeuralService.closeActiveVst3Editor({ stateFile: targetStateFile });
  }

  /**
   * Renders a fast 5-15s preview snippet (Dry Before + Wet After) for a selected track and VST3 plugin
   */
  async previewVst3Snippet({
    episode,
    workingDir,
    targetDir,
    baseDir,
    stepId = 'step_vst3',
    inputPath,
    vst3Path,
    subPluginName = '',
    stateFile = '',
    paramsJson = null,
    parametersPreview = null,
    snippetStartSec = -1,
    snippetDurationSec = 12,
    wetMixPercent = 100,
    outputGainDb = 0,
    onProgress,
    onLog
  }) {
    if (!vst3Path || !fsSync.existsSync(vst3Path)) {
      throw new Error(`VST3 плагин не найден: ${vst3Path || 'не выбран'}`);
    }
    if (!inputPath || !fsSync.existsSync(inputPath)) {
      throw new Error(`Аудиодорожка для превью не найдена: ${inputPath || 'не выбрана'}`);
    }

    const resolvedWorkDir =
      this.resolveWorkingDir(workingDir || targetDir, episode, baseDir) ||
      path.join(app.getPath('userData'), 'vst3_work');
    const previewDir = path.join(resolvedWorkDir, 'vst3_previews');
    await fs.mkdir(previewDir, { recursive: true });

    const stamp = Date.now();
    const safeStep = String(stepId || 'vst3').replace(/[^a-zA-Z0-9_-]/g, '_');
    const dryOutputPath = path.join(previewDir, `preview_${safeStep}_${stamp}_dry.wav`);
    const wetOutputPath = path.join(previewDir, `preview_${safeStep}_${stamp}_wet.wav`);

    // Clean up old preview files in previewDir so disk doesn't clutter
    try {
      const oldFiles = fsSync.readdirSync(previewDir);
      for (const f of oldFiles) {
        if (f.startsWith(`preview_${safeStep}_`) && f.endsWith('.wav')) {
          try { fsSync.unlinkSync(path.join(previewDir, f)); } catch (_) {}
        }
      }
    } catch (_) {}

    const effectiveStateFile = this._resolveExistingVst3StateFile({
      workingDir: resolvedWorkDir,
      stepId,
      trackKey: 'global',
      vst3Path,
      subPluginName,
      explicitStateFile: stateFile
    });

    const res = await AudioNeuralService.previewVst3Snippet({
      inputPath,
      outputPath: wetOutputPath,
      dryOutputPath,
      vst3Path,
      subPluginName,
      stateFile: effectiveStateFile,
      paramsJson: paramsJson || parametersPreview || null,
      snippetStartSec,
      snippetDurationSec,
      wetMixPercent,
      outputGainDb,
      onProgress,
      onLog
    });

    return {
      success: true,
      pluginName: res?.pluginName || path.basename(vst3Path, '.vst3'),
      startSec: res?.startSec ?? 0,
      durationSec: res?.durationSec ?? snippetDurationSec,
      dryPath: res?.dryPath || dryOutputPath,
      wetPath: res?.wetPath || wetOutputPath,
      peakDbBefore: res?.peakDbBefore ?? 0,
      peakDbAfter: res?.peakDbAfter ?? 0
    };
  }

  /**
   * User VST3 Presets Library (saves .vststate + metadata in userData/vst3_presets)
   */
  _getVst3PresetsDir() {
    const userData = typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd();
    const dir = path.join(userData, 'vst3_presets');
    if (!fsSync.existsSync(dir)) {
      try { fsSync.mkdirSync(dir, { recursive: true }); } catch (_) {}
    }
    return dir;
  }

  async listVst3UserPresets() {
    const dir = this._getVst3PresetsDir();
    const indexFile = path.join(dir, 'presets_index.json');
    if (!fsSync.existsSync(indexFile)) return [];
    try {
      const raw = await fs.readFile(indexFile, 'utf8');
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list.filter((p) => p && p.stateFile && fsSync.existsSync(p.stateFile)) : [];
    } catch (_) {
      return [];
    }
  }

  async saveVst3UserPreset({ name, title, description = '', vst3Path, pluginName = '', subPluginName = '', stateFile, wetMixPercent = 100, outputGainDb = 0 }) {
    const presetTitle = String(title || name || '').trim();
    if (!presetTitle) {
      throw new Error('Введите название пресета VST3');
    }
    if (!stateFile || !fsSync.existsSync(stateFile)) {
      throw new Error('Сначала настройте плагин в нативном окне VST3, чтобы сформировался слепок состояния (.vststate)');
    }

    const dir = this._getVst3PresetsDir();
    const presetId = `vst3_preset_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const savedStatePath = path.join(dir, `${presetId}.vststate`);
    await fs.copyFile(stateFile, savedStatePath);
    if (fsSync.existsSync(`${stateFile}.params.json`)) {
      try {
        await fs.copyFile(`${stateFile}.params.json`, `${savedStatePath}.params.json`);
      } catch (_) {}
    }
    const st = fsSync.statSync(savedStatePath);

    const presets = await this.listVst3UserPresets();
    const newPreset = {
      id: presetId,
      name: presetTitle,
      title: presetTitle,
      description: String(description || '').trim(),
      vst3Path,
      pluginName: pluginName || path.basename(vst3Path || '', '.vst3'),
      subPluginName: subPluginName || '',
      stateFile: savedStatePath,
      stateSizeBytes: st.size,
      wetMixPercent: Number(wetMixPercent ?? 100),
      outputGainDb: Number(outputGainDb ?? 0),
      createdAt: new Date().toISOString()
    };

    presets.unshift(newPreset);
    await fs.writeFile(path.join(dir, 'presets_index.json'), JSON.stringify(presets, null, 2), 'utf8');
    return { success: true, preset: newPreset, presets };
  }

  async applyVst3UserPreset({ presetId, episode, workingDir, targetDir, baseDir, stepId = 'step_vst3', trackKey = 'global' }) {
    const presets = await this.listVst3UserPresets();
    const found = presets.find((p) => p.id === presetId);
    if (!found || !fsSync.existsSync(found.stateFile)) {
      throw new Error('Выбранный пресет VST3 не найден на диске');
    }

    const resolvedWorkDir =
      this.resolveWorkingDir(workingDir || targetDir, episode, baseDir) ||
      path.join(app.getPath('userData'), 'vst3_work');
    const statesDir = path.join(resolvedWorkDir, 'vst3_states');
    await fs.mkdir(statesDir, { recursive: true });

    const safeStep = String(stepId || 'vst3').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeTrack = String(trackKey || 'global').replace(/[^a-zA-Z0-9_\u0400-\u04FF-]/g, '_');
    const baseSlug = path.basename(found.vst3Path || found.pluginName || 'plugin', '.vst3').replace(/[^a-zA-Z0-9_-]/g, '_');
    const subSlug = found.subPluginName ? `_${String(found.subPluginName).replace(/[^a-zA-Z0-9_-]/g, '_')}` : '';
    const pluginSlug = `${baseSlug}${subSlug}`;
    const targetStateFile = path.join(statesDir, `${safeStep}_${safeTrack}_${pluginSlug}.vststate`);

    await fs.copyFile(found.stateFile, targetStateFile);
    let parametersPreview = {};
    if (fsSync.existsSync(`${found.stateFile}.params.json`)) {
      try {
        await fs.copyFile(`${found.stateFile}.params.json`, `${targetStateFile}.params.json`);
        parametersPreview = JSON.parse(await fs.readFile(`${targetStateFile}.params.json`, 'utf8'));
      } catch (_) {}
    }
    const st = fsSync.statSync(targetStateFile);

    return {
      success: true,
      preset: found,
      stateFile: targetStateFile,
      stateSizeBytes: st.size,
      updatedAt: new Date().toISOString(),
      parametersPreview
    };
  }

  async deleteVst3UserPreset({ presetId }) {
    const dir = this._getVst3PresetsDir();
    const presets = await this.listVst3UserPresets();
    const target = presets.find((p) => p.id === presetId);
    if (target && target.stateFile && fsSync.existsSync(target.stateFile)) {
      try { await fs.unlink(target.stateFile); } catch (_) {}
      try {
        if (fsSync.existsSync(`${target.stateFile}.params.json`)) {
          await fs.unlink(`${target.stateFile}.params.json`);
        }
      } catch (_) {}
    }
    const filtered = presets.filter((p) => p.id !== presetId);
    await fs.writeFile(path.join(dir, 'presets_index.json'), JSON.stringify(filtered, null, 2), 'utf8');
    return { success: true, presets: filtered };
  }

  /**
   * Resolves an existing .vststate file on disk for a given step, trackKey, and VST3 plugin.
   * Ensures that if a user already saved a state file in `vst3_states/` via the native editor,
   * it is automatically picked up even if `globalStateFile` in step params was empty.
   */
  _resolveExistingVst3StateFile({
    workingDir,
    stepId = 'step_vst3',
    trackKey = 'global',
    vst3Path = '',
    subPluginName = '',
    explicitStateFile = ''
  }) {
    if (explicitStateFile && fsSync.existsSync(explicitStateFile)) {
      try {
        if (fsSync.statSync(explicitStateFile).size > 0) return explicitStateFile;
      } catch (_) {}
    }
    if (!workingDir || !vst3Path) return '';
    const statesDir = path.join(workingDir, 'vst3_states');
    if (!fsSync.existsSync(statesDir)) return '';

    const safeStep = String(stepId || 'vst3').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeTrack = String(trackKey || 'global').replace(/[^a-zA-Z0-9_\u0400-\u04FF-]/g, '_');
    const baseSlug = path.basename(vst3Path, '.vst3').replace(/[^a-zA-Z0-9_-]/g, '_');
    const subSlug = subPluginName ? `_${String(subPluginName).replace(/[^a-zA-Z0-9_-]/g, '_')}` : '';
    const pluginSlug = `${baseSlug}${subSlug}`;

    const candidates = [
      path.join(statesDir, `${safeStep}_${safeTrack}_${pluginSlug}.vststate`),
      path.join(statesDir, `${safeStep}_global_${pluginSlug}.vststate`),
      path.join(statesDir, `${safeStep}_${safeTrack}_${baseSlug}.vststate`),
      path.join(statesDir, `${safeStep}_global_${baseSlug}.vststate`)
    ];
    for (const cand of candidates) {
      if (fsSync.existsSync(cand)) {
        try {
          if (fsSync.statSync(cand).size > 0) return cand;
        } catch (_) {}
      }
    }
    return '';
  }

  /**
   * EXEC: Native 64-bit VST3 Plugin Processor Step
   * Supports 3 routing schemes:
   * - 'batch_all': applies globalStateFile to all selected dubber tracks (and optionally passes through unselected tracks)
   * - 'per_track': applies each track's dedicated state file (from perTrackStateFiles[trackKey]) or globalStateFile
   * - 'master_bus': sums multiple input tracks into a stereo voices bus (or processes voices_master directly) via the VST3 plugin (e.g. iZotope Ozone)
   */
  async _execVst3Plugin({
    episode,
    workingDir,
    stepFolder,
    stepId,
    prefix,
    manifest,
    inputFiles,
    allCandidateFiles = [],
    params = {},
    logFn,
    onProgress
  }) {
    const vst3Path = params.vst3Path || '';
    const subPluginName = params.subPluginName || '';
    const routingMode = params.routingMode || 'batch_all';
    const rawGlobalStateFile = params.globalStateFile || '';
    const perTrackStateFiles = params.perTrackStates || params.perTrackStateFiles || {};
    const wetMixPercent = Number(params.wetMixPercent ?? 100);
    const outputGainDb = Number(params.outputGainDb ?? 0.0);
    const resetBetweenTracks = params.resetBetweenTracks !== false;
    const passThroughUnselected = params.passThroughUnselected !== false;

    if (!vst3Path || !fsSync.existsSync(vst3Path)) {
      throw new Error('Для шага VST3 не выбран плагин (.vst3) или файл плагина не найден на диске. Выберите плагин в карточке модуля.');
    }

    if (!inputFiles || inputFiles.length === 0) {
      throw new Error('Нет активных входных дорожек для обработки VST3 плагином.');
    }

    const globalStateFile = this._resolveExistingVst3StateFile({
      workingDir,
      stepId,
      trackKey: 'global',
      vst3Path,
      subPluginName,
      explicitStateFile: rawGlobalStateFile
    });

    const pluginTitle = params.pluginName || subPluginName || path.basename(vst3Path, '.vst3');
    logFn(`[VST3 Хост] Старт модуля «${pluginTitle}» (Режим: ${routingMode}, Дорожек: ${inputFiles.length}, Mix: ${wetMixPercent}%, Gain: ${outputGainDb} dB)...`);

    const results = [];

    // MODE 3: MASTER BUS / GLUED VOICES BUS (e.g. iZotope Ozone on combined voices)
    if (routingMode === 'master_bus') {
      let busInputPath = inputFiles[0].path;
      let tempPreBusPath = null;

      if (inputFiles.length > 1) {
        logFn(`[VST3 Master Bus] Суммирование ${inputFiles.length} голосовых дорожек в единую стерео-шину перед подачей в «${pluginTitle}»...`);
        tempPreBusPath = path.join(stepFolder, `_temp_pre_vst3_bus_${Date.now()}.wav`);
        const cmd = ffmpeg();
        inputFiles.forEach((f) => cmd.input(f.path));
        const inLabels = inputFiles.map((_, idx) => `[${idx}:a]`).join('');
        const mixFilter = `${inLabels}amix=inputs=${inputFiles.length}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=-0.3dB:attack=1:release=30:level=false[outa]`;
        cmd
          .complexFilter(mixFilter, ['outa'])
          .audioCodec('pcm_s24le')
          .audioChannels(2)
          .audioFrequency(48000)
          .output(tempPreBusPath);

        await this._execFfmpeg(cmd, {
          logFn,
          outPath: tempPreBusPath,
          description: `Pre-VST3 Bus Mix (${inputFiles.length} tracks)`
        });
        busInputPath = tempPreBusPath;
      }

      const outName = `${prefix || 'vst3_'}voices_master.wav`;
      const outPath = path.join(stepFolder, outName);
      const busParamsJson = params.parametersPreview || params.paramsJson || null;

      try {
        await AudioNeuralService.processVst3Plugin({
          inputPath: busInputPath,
          outputPath: outPath,
          vst3Path,
          subPluginName,
          stateFile: globalStateFile,
          paramsJson: busParamsJson,
          wetMixPercent,
          outputGainDb,
          resetBetweenTracks: true,
          onProgress: (p) => {
            if (onProgress && p && typeof p.percent === 'number') {
              onProgress({ percent: p.percent, message: `VST3 Master [${pluginTitle}]: ${Math.round(p.percent)}%` });
            }
          },
          onLog: (msg, level) => logFn(`  [Master Bus] ${msg}`, level || 'info')
        });
      } finally {
        if (tempPreBusPath && fsSync.existsSync(tempPreBusPath)) {
          try { await fs.unlink(tempPreBusPath); } catch (_) {}
        }
      }

      if (!fsSync.existsSync(outPath)) {
        throw new Error(`VST3 плагин «${pluginTitle}» не создал выходной мастер-файл.`);
      }
      const st = fsSync.statSync(outPath);
      results.push({
        name: outName,
        path: outPath,
        size: st.size,
        dubberNick: 'Склеенная шина голосов',
        trackKey: 'voices_master'
      });
      return results;
    }

    // MODE 1 & 2: BATCH ALL TRACKS or PER-TRACK INDIVIDUAL STATE
    for (let i = 0; i < inputFiles.length; i++) {
      const track = inputFiles[i];
      const nick = this._resolveTrackNick(track, inputFiles, i);
      const trackKey = track.trackKey || this._getTrackKey(track);
      const outName = this._resolveTrackOutName(track, inputFiles, i, prefix);
      const outPath = path.join(stepFolder, outName);

      const trackStartPct = Math.round((i / inputFiles.length) * 100);
      const trackEndPct = Math.round(((i + 1) / inputFiles.length) * 100);

      let effectiveStateFile = globalStateFile;
      let effectiveParamsJson = params.parametersPreview || params.paramsJson || null;
      if (routingMode === 'per_track') {
        const perEntry = perTrackStateFiles[trackKey] || perTrackStateFiles[track.name] || perTrackStateFiles[nick];
        const candState = typeof perEntry === 'string' ? perEntry : perEntry?.stateFile;
        const candParams = typeof perEntry === 'object' && perEntry ? (perEntry.parametersPreview || perEntry.paramsJson || null) : null;
        if (candParams) {
          effectiveParamsJson = candParams;
        }
        const resolvedPerTrack = this._resolveExistingVst3StateFile({
          workingDir,
          stepId,
          trackKey,
          vst3Path,
          subPluginName,
          explicitStateFile: candState || ''
        });
        if (resolvedPerTrack) {
          effectiveStateFile = resolvedPerTrack;
          logFn(`[${i + 1}/${inputFiles.length}] Применение индивидуального слепка VST3 «${pluginTitle}» для дорожки «${nick}»...`);
        } else {
          logFn(`[${i + 1}/${inputFiles.length}] Для дорожки «${nick}» используется общий/базовый слепок VST3 «${pluginTitle}»...`);
        }
      } else {
        logFn(`[${i + 1}/${inputFiles.length}] Обработка дорожки «${nick}» через VST3 «${pluginTitle}»...`);
      }

      await AudioNeuralService.processVst3Plugin({
        inputPath: track.path,
        outputPath: outPath,
        vst3Path,
        subPluginName,
        stateFile: effectiveStateFile,
        paramsJson: effectiveParamsJson,
        wetMixPercent,
        outputGainDb,
        resetBetweenTracks,
        onProgress: (p) => {
          if (onProgress && p && typeof p.percent === 'number') {
            const current = trackStartPct + Math.round((p.percent / 100) * (trackEndPct - trackStartPct));
            onProgress({ percent: current, message: `VST3 [${pluginTitle}] — ${nick}: ${Math.round(p.percent)}%` });
          }
        },
        onLog: (msg, level) => logFn(`  [${nick}] ${msg}`, level || 'debug')
      });

      if (!fsSync.existsSync(outPath)) {
        throw new Error(`VST3 плагин «${pluginTitle}» не создал выходной файл для дорожки «${nick}».`);
      }

      const st = fsSync.statSync(outPath);
      results.push({
        name: outName,
        path: outPath,
        size: st.size,
        dubberNick: nick,
        trackKey
      });
    }

    // Pass-through unselected tracks if enabled so downstream modules & Sound Engineer export keep all dubber tracks
    if (passThroughUnselected && Array.isArray(allCandidateFiles) && allCandidateFiles.length > inputFiles.length) {
      const processedPaths = new Set(inputFiles.map((f) => path.resolve(f.path).toLowerCase()));
      const unselected = allCandidateFiles.filter(
        (cand) => cand && cand.path && fsSync.existsSync(cand.path) && !processedPaths.has(path.resolve(cand.path).toLowerCase())
      );
      for (let u = 0; u < unselected.length; u++) {
        const tr = unselected[u];
        const nick = this._resolveTrackNick(tr, allCandidateFiles, u);
        const outName = this._resolveTrackOutName(tr, allCandidateFiles, inputFiles.length + u, prefix);
        const outPath = path.join(stepFolder, outName);
        logFn(`[Прямая передача без VST3] Копирование неотмеченной дорожки «${nick}» в выход шага для сохранения полного комплекта...`);
        await fs.copyFile(tr.path, outPath);
        const st = fsSync.statSync(outPath);
        results.push({
          name: outName,
          path: outPath,
          size: st.size,
          dubberNick: nick,
          trackKey: tr.trackKey || this._getTrackKey(tr)
        });
      }
    }

    logFn(`✔ Шаг VST3 «${pluginTitle}» завершен: готово ${results.length} дорожек.`);
    return results;
  }
}

module.exports = new MixingPipelineService();
