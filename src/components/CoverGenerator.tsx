import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Download, LayoutTemplate, Image as ImageIcon, Sparkles, Palette, Type, Save } from 'lucide-react';
import { toast } from 'sonner';
import { Episode } from '../types';
import { CoverSettings, DEFAULT_COVER_SETTINGS } from '../lib/cover/coverTypes';
import { renderCoverToCanvas } from '../lib/cover/coverDrawing';
import {
  fileToDataUrl,
  loadImageFromDataUrl,
  parseCoverSettings,
  saveProjectCoverSettings,
  getSavedWatermark,
  saveWatermark,
  removeSavedWatermark,
  getSavedWatermarkTransform,
  saveWatermarkTransform,
} from '../lib/cover/coverStorage';
import { CoverTabImages } from './cover/CoverTabImages';
import { CoverTabText } from './cover/CoverTabText';
import { CoverTabEffects } from './cover/CoverTabEffects';
import { CoverTabBacking } from './cover/CoverTabBacking';
import { CoverTabLogo } from './cover/CoverTabLogo';
import { resolveLocalPath, getFileFromCache } from '../lib/webFileSystem';
import { ipcSafe } from '../lib/ipcSafe';
import { emitStandaloneEpisodeUpdate, isStandaloneEpisodeClient } from '../lib/standalone/standaloneSessionManager';
import { classifyFileKind, getElectronFilePath } from '../lib/standalone/standaloneUploadService';

const STANDALONE_COVER_SETTINGS_KEY = 'standalone_cover_settings';

interface CoverGeneratorProps {
  currentEpisode: Episode | null;
  onRefresh?: () => void;
}

export default function CoverGenerator({ currentEpisode, onRefresh }: CoverGeneratorProps) {
  // Active Tab
  const [activeTab, setActiveTab] = useState<'images' | 'text' | 'effects' | 'backing' | 'logo'>('images');

  // Images state
  const [bgImage, setBgImage] = useState<HTMLImageElement | null>(null);
  const [watermarkImage, setWatermarkImage] = useState<HTMLImageElement | null>(null);

  // Title and Episode texts
  const [title, setTitle] = useState(currentEpisode?.project?.title || 'ТАЙТЛ');
  const [episodeNumber, setEpisodeNumber] = useState(currentEpisode ? `${currentEpisode.number} серия` : '1 серия');

  // Typography Settings
  const [fontFamily, setFontFamily] = useState(DEFAULT_COVER_SETTINGS.fontFamily);
  const [titleSize, setTitleSize] = useState(DEFAULT_COVER_SETTINGS.titleSize);
  const [episodeSize, setEpisodeSize] = useState(DEFAULT_COVER_SETTINGS.episodeSize);
  const [titleColor, setTitleColor] = useState(DEFAULT_COVER_SETTINGS.titleColor);
  const [episodeColor, setEpisodeColor] = useState(DEFAULT_COVER_SETTINGS.episodeColor);
  const [fontBold, setFontBold] = useState(DEFAULT_COVER_SETTINGS.fontBold);
  const [fontItalic, setFontItalic] = useState(DEFAULT_COVER_SETTINGS.fontItalic);
  const [textTransform, setTextTransform] = useState<'none' | 'uppercase'>(DEFAULT_COVER_SETTINGS.textTransform);

  // Text Coordinates and Spacing
  const [textX, setTextX] = useState(DEFAULT_COVER_SETTINGS.textX);
  const [textY, setTextY] = useState(DEFAULT_COVER_SETTINGS.textY);
  const [lineSpacing, setLineSpacing] = useState(DEFAULT_COVER_SETTINGS.lineSpacing);

  // Diagonal Backing Cut
  const [cutTopXPercent, setCutTopXPercent] = useState(DEFAULT_COVER_SETTINGS.cutTopXPercent);
  const [cutBottomXPercent, setCutBottomXPercent] = useState(DEFAULT_COVER_SETTINGS.cutBottomXPercent);
  const [cutColor, setCutColor] = useState(DEFAULT_COVER_SETTINGS.cutColor);
  const [cutOpacity, setCutOpacity] = useState(DEFAULT_COVER_SETTINGS.cutOpacity);

  // Divider
  const [dividerStyle, setDividerStyle] = useState(DEFAULT_COVER_SETTINGS.dividerStyle);
  const [dividerColor, setDividerColor] = useState(DEFAULT_COVER_SETTINGS.dividerColor);

  // Text Stroke
  const [strokeEnabled, setStrokeEnabled] = useState(DEFAULT_COVER_SETTINGS.strokeEnabled);
  const [strokeColor, setStrokeColor] = useState(DEFAULT_COVER_SETTINGS.strokeColor);
  const [strokeWidth, setStrokeWidth] = useState(DEFAULT_COVER_SETTINGS.strokeWidth);

  // Shadows
  const [shadowColor, setShadowColor] = useState(DEFAULT_COVER_SETTINGS.shadowColor);
  const [shadowBlur, setShadowBlur] = useState(DEFAULT_COVER_SETTINGS.shadowBlur);
  const [shadowOffsetX, setShadowOffsetX] = useState(DEFAULT_COVER_SETTINGS.shadowOffsetX);
  const [shadowOffsetY, setShadowOffsetY] = useState(DEFAULT_COVER_SETTINGS.shadowOffsetY);

  // Custom Logo State & Template Persistence
  const [customTitleLogo, setCustomTitleLogo] = useState<HTMLImageElement | null>(null);
  const [customTitleLogoData, setCustomTitleLogoData] = useState<string | null>(null);
  const [logoX, setLogoX] = useState(DEFAULT_COVER_SETTINGS.logoX);
  const [logoY, setLogoY] = useState(DEFAULT_COVER_SETTINGS.logoY);
  const [logoWidth, setLogoWidth] = useState(DEFAULT_COVER_SETTINGS.logoWidth);
  const [logoRotation, setLogoRotation] = useState(DEFAULT_COVER_SETTINGS.logoRotation);
  const [hideTitleWhenLogoPresent, setHideTitleWhenLogoPresent] = useState<boolean>(true);

  // Studio Watermark Position & Size State
  const [watermarkX, setWatermarkX] = useState<number>(
    () => getSavedWatermarkTransform()?.watermarkX ?? DEFAULT_COVER_SETTINGS.watermarkX
  );
  const [watermarkY, setWatermarkY] = useState<number>(
    () => getSavedWatermarkTransform()?.watermarkY ?? DEFAULT_COVER_SETTINGS.watermarkY
  );
  const [watermarkSize, setWatermarkSize] = useState<number>(
    () => getSavedWatermarkTransform()?.watermarkSize ?? DEFAULT_COVER_SETTINGS.watermarkSize
  );
  const [watermarkOpacity, setWatermarkOpacity] = useState<number>(
    () => getSavedWatermarkTransform()?.watermarkOpacity ?? DEFAULT_COVER_SETTINGS.watermarkOpacity
  );

  // Video Frame Extraction
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [videoDuration, setVideoDuration] = useState(0);
  const [videoTime, setVideoTime] = useState(120);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [isDragOverCanvas, setIsDragOverCanvas] = useState(false);

  // Load Saved Watermark from LocalStorage on mount
  useEffect(() => {
    const saved = getSavedWatermark();
    if (saved) {
      loadImageFromDataUrl(saved)
        .then((img) => setWatermarkImage(img))
        .catch((err) => console.warn('Could not load saved watermark', err));
    }
  }, []);

  // Persist watermark transform in localStorage whenever adjusted
  useEffect(() => {
    saveWatermarkTransform({
      watermarkX,
      watermarkY,
      watermarkSize,
      watermarkOpacity,
    });
  }, [watermarkX, watermarkY, watermarkSize, watermarkOpacity]);

  const applyLoadedSettings = useCallback((settings: CoverSettings) => {
    setFontFamily(settings.fontFamily);
    setTitleSize(settings.titleSize);
    setEpisodeSize(settings.episodeSize);
    setTitleColor(settings.titleColor);
    setEpisodeColor(settings.episodeColor);
    setFontBold(settings.fontBold);
    setFontItalic(settings.fontItalic);
    setTextTransform(settings.textTransform);
    setCutTopXPercent(settings.cutTopXPercent);
    setCutBottomXPercent(settings.cutBottomXPercent);
    setCutColor(settings.cutColor);
    setCutOpacity(settings.cutOpacity);
    setDividerStyle(settings.dividerStyle);
    setDividerColor(settings.dividerColor);
    setStrokeEnabled(settings.strokeEnabled);
    setStrokeColor(settings.strokeColor);
    setStrokeWidth(settings.strokeWidth);
    setShadowColor(settings.shadowColor);
    setShadowBlur(settings.shadowBlur);
    setShadowOffsetX(settings.shadowOffsetX);
    setShadowOffsetY(settings.shadowOffsetY);
    setLogoX(settings.logoX);
    setLogoY(settings.logoY);
    setLogoWidth(settings.logoWidth);
    setLogoRotation(settings.logoRotation);
    setTextX(settings.textX);
    setTextY(settings.textY);
    setLineSpacing(settings.lineSpacing);
    setHideTitleWhenLogoPresent(
      settings.hideTitleWhenLogoPresent !== undefined ? settings.hideTitleWhenLogoPresent : true
    );
    if (settings.customTitleLogoData) {
      setCustomTitleLogoData(settings.customTitleLogoData);
      loadImageFromDataUrl(settings.customTitleLogoData)
        .then((img) => setCustomTitleLogo(img))
        .catch(() => setCustomTitleLogo(null));
    } else {
      setCustomTitleLogo(null);
      setCustomTitleLogoData(null);
    }
  }, []);

  // Load Project or Standalone Cover Settings on episode change
  useEffect(() => {
    if (!currentEpisode || isStandaloneEpisodeClient(currentEpisode)) {
      const savedRaw = localStorage.getItem(STANDALONE_COVER_SETTINGS_KEY);
      if (savedRaw) {
        const { settings, loadedTitle } = parseCoverSettings(savedRaw);
        applyLoadedSettings(settings);
        if (loadedTitle && !currentEpisode?.title) {
          setTitle(loadedTitle);
        }
      }
      if (currentEpisode) {
        setTitle(currentEpisode.title || currentEpisode.project?.title || 'ТАЙТЛ');
        setEpisodeNumber(`${currentEpisode.number || 1} серия`);
        if (currentEpisode.rawPath) {
          extractFrameFromVideo(currentEpisode.rawPath, videoTime);
        }
      }
      return;
    }

    let baseTitle = currentEpisode.project?.title || 'ТАЙТЛ';

    // Parse and apply cover settings
    const { settings, loadedTitle } = parseCoverSettings(currentEpisode.project?.coverSettings);
    applyLoadedSettings(settings);

    if (currentEpisode.project?.coverSettings) {
      const savedTransform = getSavedWatermarkTransform();
      setWatermarkX(settings.watermarkX ?? savedTransform?.watermarkX ?? DEFAULT_COVER_SETTINGS.watermarkX);
      setWatermarkY(settings.watermarkY ?? savedTransform?.watermarkY ?? DEFAULT_COVER_SETTINGS.watermarkY);
      setWatermarkSize(settings.watermarkSize ?? savedTransform?.watermarkSize ?? DEFAULT_COVER_SETTINGS.watermarkSize);
      setWatermarkOpacity(settings.watermarkOpacity ?? savedTransform?.watermarkOpacity ?? DEFAULT_COVER_SETTINGS.watermarkOpacity);
    }

    if (loadedTitle) {
      baseTitle = loadedTitle;
    }
    setTitle(baseTitle);
    setEpisodeNumber(`${currentEpisode.number} серия`);

    if (currentEpisode.rawPath) {
      extractFrameFromVideo(currentEpisode.rawPath, videoTime);
    }
  }, [currentEpisode?.id, currentEpisode?.project?.id, currentEpisode?.rawPath, applyLoadedSettings]);

  // Auto-load first dropped image in standalone mode
  const standaloneBgPath = currentEpisode?.standaloneImagePaths?.[0];
  useEffect(() => {
    if (!standaloneBgPath) return;
    let cancelled = false;
    (async () => {
      try {
        const fileName = standaloneBgPath.replace(/\\/g, '/').split('/').pop() || standaloneBgPath;
        const cached = getFileFromCache(standaloneBgPath) || getFileFromCache(fileName);
        let imgSrc = '';
        if (cached) {
          imgSrc = await fileToDataUrl(cached);
        } else {
          const resolved = await resolveLocalPath(standaloneBgPath);
          imgSrc = resolved;
        }
        if (!imgSrc || cancelled) return;
        const img = await loadImageFromDataUrl(imgSrc);
        if (!cancelled) {
          setBgImage(img);
        }
      } catch (err) {
        console.warn('Could not load standalone cover background:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [standaloneBgPath]);

  // Video Frame Extractor
  const extractFrameFromVideo = (videoPath: string, timeSec: number) => {
    if (!videoRef.current) {
      videoRef.current = document.createElement('video');
      videoRef.current.crossOrigin = 'anonymous';

      videoRef.current.onloadedmetadata = () => {
        setVideoDuration(videoRef.current?.duration || 0);
      };

      videoRef.current.onseeked = () => {
        const video = videoRef.current;
        if (!video) return;
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
          const img = new window.Image();
          img.src = dataUrl;
          img.onload = () => setBgImage(img);
        }
      };

      videoRef.current.onerror = () => {
        console.warn('Could not auto-extract frame from video path:', videoPath);
      };
    }

    if (!videoRef.current.src || videoRef.current.src === '') {
      (async () => {
        let src = videoPath;
        if (!window.electronAPI) {
          const cleanName = videoPath.replace(/\\/g, '/').split('/').pop() || videoPath;
          const cached = (window as any).getFileFromCache?.(cleanName);
          if (cached) {
            src = URL.createObjectURL(cached);
          } else {
            try {
              const resolved = await resolveLocalPath(videoPath);
              if (resolved) src = resolved;
            } catch (err) {}
          }
        } else {
          if (!src.startsWith('http') && !src.startsWith('file://') && !src.startsWith('blob:')) {
            src = `file://${src}`;
          }
        }
        if (videoRef.current && videoRef.current.src !== src) {
          videoRef.current.src = src;
        }
      })();
    }
    videoRef.current.currentTime = timeSec;
  };

  const handleVideoTimeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = Number(e.target.value);
    setVideoTime(time);
    if (currentEpisode?.rawPath) {
      extractFrameFromVideo(currentEpisode.rawPath, time);
    }
  };

  // Google Fonts Loader
  useEffect(() => {
    const loadFont = async (font: string) => {
      try {
        const url = `https://fonts.googleapis.com/css2?family=${font.replace(/ /g, '+')}:wght@400;700&display=swap`;
        const link = document.createElement('link');
        link.href = url;
        link.rel = 'stylesheet';
        document.head.appendChild(link);
      } catch (e) {
        console.error('Font loading error:', e);
      }
    };
    if (fontFamily && !['Arial', 'Times New Roman', 'Impact'].includes(fontFamily)) {
      loadFont(fontFamily);
    }
  }, [fontFamily]);

  // Current compiled settings object
  const currentSettings: CoverSettings = {
    fontFamily,
    titleSize,
    episodeSize,
    titleColor,
    episodeColor,
    fontBold,
    fontItalic,
    textTransform,
    cutTopXPercent,
    cutBottomXPercent,
    cutColor,
    cutOpacity,
    dividerStyle,
    dividerColor,
    strokeEnabled,
    strokeColor,
    strokeWidth,
    shadowColor,
    shadowBlur,
    shadowOffsetX,
    shadowOffsetY,
    logoX,
    logoY,
    logoWidth,
    logoRotation,
    watermarkX,
    watermarkY,
    watermarkSize,
    watermarkOpacity,
    textX,
    textY,
    lineSpacing,
    customTitleLogoData,
    hideTitleWhenLogoPresent,
  };

  // Render Canvas Callback
  const renderCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    renderCoverToCanvas({
      canvas,
      bgImage,
      watermarkImage,
      customTitleLogo,
      title,
      episodeNumber,
      settings: currentSettings,
    });
  }, [
    bgImage,
    watermarkImage,
    customTitleLogo,
    title,
    episodeNumber,
    fontFamily,
    titleSize,
    episodeSize,
    titleColor,
    episodeColor,
    cutColor,
    cutOpacity,
    dividerStyle,
    dividerColor,
    shadowColor,
    shadowBlur,
    shadowOffsetX,
    shadowOffsetY,
    cutTopXPercent,
    cutBottomXPercent,
    fontBold,
    fontItalic,
    textTransform,
    strokeEnabled,
    strokeColor,
    strokeWidth,
    logoX,
    logoY,
    logoWidth,
    logoRotation,
    watermarkX,
    watermarkY,
    watermarkSize,
    watermarkOpacity,
    textX,
    textY,
    lineSpacing,
    hideTitleWhenLogoPresent,
  ]);

  useEffect(() => {
    document.fonts.ready.then(() => {
      renderCanvas();
    });
    const t = setTimeout(renderCanvas, 150);
    return () => clearTimeout(t);
  }, [renderCanvas]);

  // Save Settings as Project Template (or local standalone preset)
  const saveProjectSettings = async () => {
    if (!currentEpisode?.project || isStandaloneEpisodeClient(currentEpisode)) {
      try {
        localStorage.setItem(
          STANDALONE_COVER_SETTINGS_KEY,
          JSON.stringify({ ...currentSettings, savedTitle: title })
        );
        toast.success('✓ Шаблон обложки сохранен в быстрые настройки приложения!');
      } catch (e: any) {
        toast.error('Ошибка сохранения шаблона: ' + (e?.message || String(e)));
      }
      return;
    }

    try {
      await saveProjectCoverSettings(currentEpisode.project, currentSettings, title);
      onRefresh?.();
      toast.success(
        customTitleLogo
          ? '✓ Шаблон обложки и кастомный логотип сохранены для проекта!'
          : '✓ Шаблон обложки успешно сохранен для проекта!'
      );
    } catch (e: any) {
      console.error('Failed to save coverSettings', e);
      toast.error('Ошибка сохранения настроек шаблона: ' + (e.message || String(e)));
    }
  };

  // Background Image Upload
  const handleBgUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const dataUrl = await fileToDataUrl(file);
        const img = await loadImageFromDataUrl(dataUrl);
        setBgImage(img);
        toast.success('Фоновое изображение успешно загружено');
      } catch (err) {
        toast.error('Ошибка загрузки фонового изображения');
      }
    }
  };

  // Watermark Upload and Removal
  const handleWatermarkUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const dataUrl = await fileToDataUrl(file);
        const img = await loadImageFromDataUrl(dataUrl);
        setWatermarkImage(img);
        saveWatermark(dataUrl);
        toast.success('Водяной знак сохранен в память приложения');
      } catch (err) {
        toast.error('Ошибка загрузки водяного знака');
      }
    }
  };

  const handleRemoveWatermark = () => {
    setWatermarkImage(null);
    removeSavedWatermark();
    toast.info('Водяной знак удален');
  };

  // Custom Logo Upload and Removal
  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const dataUrl = await fileToDataUrl(file);
        const img = await loadImageFromDataUrl(dataUrl);
        setCustomTitleLogo(img);
        setCustomTitleLogoData(dataUrl);
        toast.success(
          'Логотип тайтла загружен! Текстовое название автоматически скрыто с обложки.'
        );
      } catch (err) {
        toast.error('Ошибка загрузки файла логотипа');
      }
    }
  };

  const handleRemoveLogo = () => {
    setCustomTitleLogo(null);
    setCustomTitleLogoData(null);
    toast.info('Логотип удален. Текстовое название снова отображается на обложке.');
  };

  // Download Cover (PNG HD) & persist inside standalone session if active
  const downloadImage = async () => {
    if (!canvasRef.current) return;
    const dataUrl = canvasRef.current.toDataURL('image/png');
    const safeTitle = title.replace(/\n/g, '_').replace(/[^a-zA-Z0-9а-яА-ЯёЁ_ -]/g, '');
    const fileName = `Cover_${safeTitle || 'Anime'}_${episodeNumber.replace(/[^a-zA-Z0-9а-яА-ЯёЁ]/g, '')}.png`;

    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = fileName;
    a.click();

    if (isStandaloneEpisodeClient(currentEpisode) && currentEpisode) {
      try {
        const res: any = await ipcSafe.invoke('standalone-save-cover-png', {
          dataUrl,
          targetDir: currentEpisode.standaloneWorkingDir || currentEpisode.standaloneSourceDir,
          fileName,
          sessionId: currentEpisode.id.replace(/^standalone-/, '')
        });
        if (res?.path) {
          const updated: Episode = {
            ...currentEpisode,
            standaloneImagePaths: Array.from(new Set([...(currentEpisode.standaloneImagePaths || []), res.path])),
            updatedAt: new Date().toISOString()
          };
          await emitStandaloneEpisodeUpdate(updated, 'cover');
        }
      } catch (err) {
        console.warn('Could not save cover PNG into standalone session:', err);
      }
    }

    toast.success('Обложка экспортирована в формате PNG (1920x1080)');
  };

  // Direct drag-and-drop on Cover Generator canvas/panel
  const handleDirectDrop = async (e: React.DragEvent) => {
    const list = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    const relevant = list.filter((f) => {
      const k = classifyFileKind(f.name);
      return k === 'image' || k === 'video';
    });
    if (relevant.length === 0) return;

    e.preventDefault();
    e.stopPropagation();
    setIsDragOverCanvas(false);

    for (const file of relevant) {
      const kind = classifyFileKind(file.name);
      if (kind === 'image') {
        try {
          const dataUrl = await fileToDataUrl(file);
          const img = await loadImageFromDataUrl(dataUrl);
          if (activeTab === 'logo') {
            setCustomTitleLogo(img);
            setCustomTitleLogoData(dataUrl);
            toast.success(`Логотип «${file.name}» загружен`);
          } else {
            setBgImage(img);
            toast.success(`Фон «${file.name}» загружен`);
          }
        } catch {
          toast.error(`Не удалось загрузить изображение ${file.name}`);
        }
      } else if (kind === 'video') {
        const realPath = getElectronFilePath(file);
        const videoSource = realPath || URL.createObjectURL(file);
        if (videoRef.current) {
          videoRef.current.src = '';
        }
        extractFrameFromVideo(videoSource, videoTime);
        toast.success(`Извлечение кадра из «${file.name}»`);
      }
    }
  };

  return (
    <div
      className={`p-4 md:p-6 h-full flex flex-col gap-4 md:gap-5 overflow-hidden relative ${
        isDragOverCanvas ? 'ring-2 ring-inset ring-pink-500/80 bg-pink-950/10' : ''
      }`}
      id="cover_generator_root"
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setIsDragOverCanvas(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setIsDragOverCanvas(false);
        }
      }}
      onDrop={(e) => void handleDirectDrop(e)}
    >
      {/* Header */}
      <div className="flex justify-between items-center bg-neutral-900 px-4 py-3 rounded-xl border border-neutral-800 shrink-0" id="cover_head">
        <h1 className="text-xl md:text-2xl font-bold text-white flex items-center gap-3">
          <ImageIcon className="w-5 h-5 md:w-6 md:h-6 text-pink-500" />
          <span>Генератор обложек серии</span>
        </h1>
        {currentEpisode?.project && (
          <span className="text-xs bg-neutral-800 text-neutral-300 px-3 py-1 rounded-full border border-neutral-700 font-medium">
            {currentEpisode.project.title}
          </span>
        )}
      </div>

      {/* Main Grid: Controls Left, Preview Right */}
      <div className="flex-1 grid grid-cols-1 lg:grid-cols-3 xl:grid-cols-4 gap-4 md:gap-6 min-h-0 overflow-hidden" id="cover_body_grid">
        
        {/* Controls Panel */}
        <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-4 flex flex-col min-h-0 lg:col-span-1" id="cover_controls">
          
          {/* Navigation Tabs */}
          <div className="flex bg-neutral-950 p-1 rounded-lg border border-neutral-800 gap-1 shrink-0 mb-4" id="cover_tabs">
            <button
              type="button"
              id="tab_images"
              onClick={() => setActiveTab('images')}
              className={`flex-1 flex flex-col items-center gap-1 py-1.5 px-1 rounded-md text-[10px] sm:text-xs font-semibold transition-all ${
                activeTab === 'images'
                  ? 'bg-blue-600 text-white shadow-md'
                  : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/50'
              }`}
            >
              <ImageIcon className="w-3.5 h-3.5" />
              <span>Фон/Вода</span>
            </button>
            <button
              type="button"
              id="tab_text"
              onClick={() => setActiveTab('text')}
              className={`flex-1 flex flex-col items-center gap-1 py-1.5 px-1 rounded-md text-[10px] sm:text-xs font-semibold transition-all ${
                activeTab === 'text'
                  ? 'bg-blue-600 text-white shadow-md'
                  : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/50'
              }`}
            >
              <Type className="w-3.5 h-3.5" />
              <span>Текст</span>
            </button>
            <button
              type="button"
              id="tab_effects"
              onClick={() => setActiveTab('effects')}
              className={`flex-1 flex flex-col items-center gap-1 py-1.5 px-1 rounded-md text-[10px] sm:text-xs font-semibold transition-all ${
                activeTab === 'effects'
                  ? 'bg-blue-600 text-white shadow-md'
                  : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/50'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Эффекты</span>
            </button>
            <button
              type="button"
              id="tab_backing"
              onClick={() => setActiveTab('backing')}
              className={`flex-1 flex flex-col items-center gap-1 py-1.5 px-1 rounded-md text-[10px] sm:text-xs font-semibold transition-all ${
                activeTab === 'backing'
                  ? 'bg-blue-600 text-white shadow-md'
                  : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/50'
              }`}
            >
              <Palette className="w-3.5 h-3.5" />
              <span>Срез</span>
            </button>
            <button
              type="button"
              id="tab_logo"
              onClick={() => setActiveTab('logo')}
              className={`flex-1 flex flex-col items-center gap-1 py-1.5 px-1 rounded-md text-[10px] sm:text-xs font-semibold transition-all ${
                activeTab === 'logo'
                  ? 'bg-blue-600 text-white shadow-md'
                  : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/50'
              }`}
            >
              <LayoutTemplate className="w-3.5 h-3.5" />
              <span>Лого</span>
            </button>
          </div>

          {/* Tab Content (Scrollable Container) */}
          <div className="flex-1 overflow-y-auto pr-1 space-y-4" id="tab_content_wrapper">
            {activeTab === 'images' && (
              <CoverTabImages
                currentEpisode={currentEpisode}
                bgImage={bgImage}
                watermarkImage={watermarkImage}
                videoDuration={videoDuration}
                videoTime={videoTime}
                onBgUpload={handleBgUpload}
                onWatermarkUpload={handleWatermarkUpload}
                onRemoveWatermark={handleRemoveWatermark}
                onVideoTimeChange={handleVideoTimeChange}
                watermarkX={watermarkX}
                setWatermarkX={setWatermarkX}
                watermarkY={watermarkY}
                setWatermarkY={setWatermarkY}
                watermarkSize={watermarkSize}
                setWatermarkSize={setWatermarkSize}
                watermarkOpacity={watermarkOpacity}
                setWatermarkOpacity={setWatermarkOpacity}
              />
            )}

            {activeTab === 'text' && (
              <CoverTabText
                fontFamily={fontFamily}
                setFontFamily={setFontFamily}
                fontBold={fontBold}
                setFontBold={setFontBold}
                fontItalic={fontItalic}
                setFontItalic={setFontItalic}
                textTransform={textTransform}
                setTextTransform={setTextTransform}
                episodeNumber={episodeNumber}
                setEpisodeNumber={setEpisodeNumber}
                episodeSize={episodeSize}
                setEpisodeSize={setEpisodeSize}
                episodeColor={episodeColor}
                setEpisodeColor={setEpisodeColor}
                title={title}
                setTitle={setTitle}
                titleSize={titleSize}
                setTitleSize={setTitleSize}
                titleColor={titleColor}
                setTitleColor={setTitleColor}
                textX={textX}
                setTextX={setTextX}
                textY={textY}
                setTextY={setTextY}
                lineSpacing={lineSpacing}
                setLineSpacing={setLineSpacing}
                hasCustomLogo={Boolean(customTitleLogo)}
                hideTitleWhenLogoPresent={hideTitleWhenLogoPresent}
                setHideTitleWhenLogoPresent={setHideTitleWhenLogoPresent}
              />
            )}

            {activeTab === 'effects' && (
              <CoverTabEffects
                strokeEnabled={strokeEnabled}
                setStrokeEnabled={setStrokeEnabled}
                strokeWidth={strokeWidth}
                setStrokeWidth={setStrokeWidth}
                strokeColor={strokeColor}
                setStrokeColor={setStrokeColor}
                shadowBlur={shadowBlur}
                setShadowBlur={setShadowBlur}
                shadowOffsetX={shadowOffsetX}
                setShadowOffsetX={setShadowOffsetX}
                shadowOffsetY={shadowOffsetY}
                setShadowOffsetY={setShadowOffsetY}
                shadowColor={shadowColor}
                setShadowColor={setShadowColor}
              />
            )}

            {activeTab === 'backing' && (
              <CoverTabBacking
                dividerStyle={dividerStyle}
                setDividerStyle={setDividerStyle}
                cutTopXPercent={cutTopXPercent}
                setCutTopXPercent={setCutTopXPercent}
                cutBottomXPercent={cutBottomXPercent}
                setCutBottomXPercent={setCutBottomXPercent}
                dividerColor={dividerColor}
                setDividerColor={setDividerColor}
                cutColor={cutColor}
                setCutColor={setCutColor}
                cutOpacity={cutOpacity}
                setCutOpacity={setCutOpacity}
              />
            )}

            {activeTab === 'logo' && (
              <CoverTabLogo
                customTitleLogo={customTitleLogo}
                onLogoUpload={handleLogoUpload}
                onRemoveLogo={handleRemoveLogo}
                logoX={logoX}
                setLogoX={setLogoX}
                logoY={logoY}
                setLogoY={setLogoY}
                logoWidth={logoWidth}
                setLogoWidth={setLogoWidth}
                logoRotation={logoRotation}
                setLogoRotation={setLogoRotation}
                hideTitleWhenLogoPresent={hideTitleWhenLogoPresent}
                setHideTitleWhenLogoPresent={setHideTitleWhenLogoPresent}
              />
            )}
          </div>
        </div>

        {/* Preview and Actions Right Panel */}
        <div className="lg:col-span-2 xl:col-span-3 bg-neutral-900 border border-neutral-800 rounded-xl p-4 md:p-5 flex flex-col gap-3 md:gap-4 min-h-0 overflow-hidden" id="cover_preview">
          <div className="flex justify-between items-center shrink-0" id="preview_header">
            <h2 className="text-sm md:text-base font-semibold text-white">
              Предпросмотр результатов
            </h2>
            <div className="flex items-center gap-2">
              {customTitleLogo && (
                <span className="text-[11px] bg-emerald-950 text-emerald-300 border border-emerald-800 px-2.5 py-0.5 rounded-full font-medium">
                  ✓ Логотип активен {hideTitleWhenLogoPresent ? '(текст скрыт)' : ''}
                </span>
              )}
              <span className="text-xs bg-neutral-800 text-neutral-400 px-2 py-1 rounded font-mono">
                1920x1080
              </span>
            </div>
          </div>

          {/* Canvas Viewport */}
          <div className="flex-1 bg-black rounded-lg border border-neutral-800 overflow-hidden flex items-center justify-center relative shadow-inner min-h-0" id="canvas_container">
            <canvas
              ref={canvasRef}
              width={1920}
              height={1080}
              className="max-w-full max-h-full object-contain shadow-2xl"
              id="generator_canvas"
            />
          </div>

          {/* Action Buttons */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 shrink-0 pt-1" id="cover_actions">
            <button
              type="button"
              id="btn_save_settings"
              onClick={saveProjectSettings}
              className="w-full bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white font-semibold py-2.5 px-4 rounded-xl flex items-center justify-center gap-2 transition-all shadow-md cursor-pointer text-sm"
              title="Сохранить эти настройки шрифтов, теней, разделителей и логотипа как шаблон для проекта"
            >
              <Save className="w-4 h-4" />
              <span>Сохранить шаблон для проекта</span>
            </button>
            <button
              type="button"
              id="btn_download_cover"
              onClick={downloadImage}
              className="w-full bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white font-semibold py-2.5 px-4 rounded-xl flex items-center justify-center gap-2 transition-all shadow-md cursor-pointer text-sm"
            >
              <Download className="w-4 h-4" />
              <span>Экспортировать (PNG, HD)</span>
            </button>
          </div>
        </div>

      </div>
    </div>
  );
}
