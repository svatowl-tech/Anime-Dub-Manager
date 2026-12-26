import React, { useRef, useState } from 'react';
import { Activity, CheckCircle, Check, MessageSquare, Clock, Mic, Trash2, Sliders, Scissors, AlertTriangle, Headphones, Layers, Save, BookOpen, UploadCloud, RotateCcw, X } from 'lucide-react';
import { STATUS_MAP } from '../../constants';
import { Track } from '../../types';
import { NormalizationMetrics } from '../../lib/qa/audioNormalizer';
import { BatchScanProgress, TrackUploadProgress } from '../../lib/qa/trackBatchTypes';

interface TrackSidebarProps {
  tracks: Track[];
  selectedTrackId: string | null;
  episodeId: string;
  setSelectedTrackId: (id: string | null) => void;
  handleApproveAll: () => void;
  handleFileUpload: (e: any, trackId: string, type?: 'DUBBER_FILE' | 'FIXES') => void;
  handleFileDelete?: (trackId: string, fileId: string) => void;
  onBatchFilesSelected?: (files: File[]) => void;
  uploadProgressByTrack?: Record<string, TrackUploadProgress>;
  batchScanProgress?: BatchScanProgress | null;
  onRetryTrackUpload?: (trackId: string) => void;
  onDismissTrackProgress?: (trackId: string) => void;
  setTracks: React.Dispatch<React.SetStateAction<Track[]>>;
  onGenerateFixesMessage?: () => void;
  onGenerateReminderMessage?: () => void;
  onExportSoundEngineer?: () => void;
  onOpenTimingPanel?: () => void;
  onSaveToTiming?: () => void;
  onGenerateSoundEngineerReport?: () => void;
  onBakeSubtitles?: () => void;
  isBaking?: boolean;
  bakeProgress?: number;
  bakeStatus?: string;
  isAutoNormalize?: boolean;
  onToggleAutoNormalize?: () => void;
  normalizationMetrics?: Record<string, NormalizationMetrics>;
  onOpenGapDetection?: () => void;
  onOpenScanConfig?: () => void;
  onOpenDictionaryDrawer?: () => void;
  isAnalyzingGaps?: boolean;
  detectedGapsCount?: number;
  gapsByTrack?: Record<string, number>;
  isSplitMultiTracks?: boolean;
  onToggleSplitMultiTracks?: () => void;
}

export const TrackSidebar: React.FC<TrackSidebarProps> = ({
  tracks,
  selectedTrackId,
  episodeId,
  setSelectedTrackId,
  handleApproveAll,
  handleFileUpload,
  handleFileDelete,
  onBatchFilesSelected,
  uploadProgressByTrack = {},
  batchScanProgress = null,
  onRetryTrackUpload,
  onDismissTrackProgress,
  setTracks,
  onGenerateFixesMessage,
  onGenerateReminderMessage,
  onExportSoundEngineer,
  onOpenTimingPanel,
  onSaveToTiming,
  onGenerateSoundEngineerReport,
  onBakeSubtitles,
  isBaking,
  bakeProgress,
  bakeStatus,
  isAutoNormalize = true,
  onToggleAutoNormalize,
  normalizationMetrics = {},
  onOpenGapDetection,
  onOpenScanConfig,
  onOpenDictionaryDrawer,
  isAnalyzingGaps = false,
  detectedGapsCount = 0,
  gapsByTrack = {},
  isSplitMultiTracks = true,
  onToggleSplitMultiTracks
}) => {
  const batchInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const handleBatchInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length > 0 && onBatchFilesSelected) {
      onBatchFilesSelected(files);
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!onBatchFilesSelected) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
      if (!isDragOver) setIsDragOver(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!onBatchFilesSelected) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (files.length > 0) {
      onBatchFilesSelected(files);
    }
  };

  return (
    <div
      className={`w-80 border-r border-neutral-800 flex flex-col relative transition-colors ${
        isDragOver ? 'bg-blue-950/20' : ''
      }`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="absolute inset-0 z-20 bg-blue-950/80 border-2 border-dashed border-blue-400/70 rounded-lg m-1.5 flex flex-col items-center justify-center gap-2 pointer-events-none text-center px-4">
          <UploadCloud className="w-8 h-8 text-blue-300" />
          <div className="text-xs font-bold text-white">Отпустите аудиофайлы</div>
          <div className="text-[11px] text-blue-200/80">
            Автоподбор даберов по никам, персонажам и таймингу
          </div>
        </div>
      )}

      <div className="p-4 border-b border-neutral-800 flex items-center justify-between gap-2">
        <h2 className="font-bold text-white truncate">Список дорожек</h2>
        <div className="flex items-center gap-1.5 shrink-0">
          {onBatchFilesSelected && (
            <>
              <input
                ref={batchInputRef}
                type="file"
                multiple
                accept="audio/*"
                className="hidden"
                onChange={handleBatchInputChange}
              />
              <button
                type="button"
                onClick={() => batchInputRef.current?.click()}
                disabled={Boolean(batchScanProgress?.active)}
                title="Пакетная загрузка дорожек с автоподбором даберов"
                className="px-2 py-1 rounded-md text-[10px] font-bold bg-blue-600/20 hover:bg-blue-600/35 text-blue-300 border border-blue-500/35 transition-colors flex items-center gap-1 disabled:opacity-50"
              >
                <UploadCloud className="w-3 h-3" />
                <span>Пакет</span>
              </button>
            </>
          )}
          <button 
            onClick={handleApproveAll}
            title="Одобрить все"
            className="p-1.5 hover:bg-green-600/20 text-green-500 rounded-md transition-colors"
          >
            <Check className="w-4 h-4" />
          </button>
          <span className="text-xs text-neutral-500">{tracks.length} ролей</span>
        </div>
      </div>

      {/* Batch scan progress strip (visible while analyzing ambiguous files before confirmation) */}
      {batchScanProgress?.active && (
        <div className="px-3 py-2 bg-blue-950/35 border-b border-blue-900/50 space-y-1">
          <div className="flex items-center justify-between text-[10px] text-blue-200 gap-2">
            <span className="truncate font-medium">
              Анализ {batchScanProgress.current}/{batchScanProgress.total}: {batchScanProgress.fileName}
            </span>
            <span className="font-mono shrink-0">{batchScanProgress.percent}%</span>
          </div>
          <div className="w-full h-1 rounded-full bg-neutral-800 overflow-hidden">
            <div
              className="h-full bg-blue-400 transition-all duration-200 ease-out"
              style={{ width: `${Math.max(4, Math.min(100, batchScanProgress.percent))}%` }}
            />
          </div>
          <div className="text-[10px] text-blue-300/80 truncate">{batchScanProgress.stageLabel}</div>
        </div>
      )}

      {/* Auto Normalization Toggle Header */}
      {onToggleAutoNormalize && (
        <div className="px-3 py-2 bg-neutral-900/90 border-b border-neutral-800 flex items-center justify-between text-xs">
          <div className="flex items-center gap-2 text-neutral-300">
            <Sliders className={`w-3.5 h-3.5 ${isAutoNormalize ? 'text-blue-400' : 'text-neutral-500'}`} />
            <span className="font-medium">Нормализация превью</span>
          </div>
          <button
            onClick={onToggleAutoNormalize}
            className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase transition-all tracking-wider ${
              isAutoNormalize
                ? 'bg-blue-600/20 text-blue-400 border border-blue-500/40 hover:bg-blue-600/30'
                : 'bg-neutral-800 text-neutral-400 border border-neutral-700 hover:bg-neutral-700 hover:text-white'
            }`}
            title={isAutoNormalize ? "Авто-нормализация громкости включена для QA превью (оригиналы на диске и в экспорте неизменны)" : "Нормализация отключена (воспроизведение в оригинальной громкости)"}
          >
            {isAutoNormalize ? 'Вкл' : 'Выкл'}
          </button>
        </div>
      )}

      {/* Split Multi-tracks / Versions Toggle */}
      {onToggleSplitMultiTracks && (
        <div className="px-3 py-1.5 bg-neutral-900/60 border-b border-neutral-800 flex items-center justify-between text-[11px]">
          <div className="flex items-center gap-1.5 text-neutral-300">
            <Layers className="w-3.5 h-3.5 text-purple-400" />
            <span>Версии / слои:</span>
          </div>
          <button
            onClick={onToggleSplitMultiTracks}
            className={`px-2 py-0.5 rounded text-[10px] font-bold border transition ${
              isSplitMultiTracks 
                ? 'bg-purple-950/80 text-purple-300 border-purple-800/80 shadow-sm' 
                : 'bg-neutral-800 text-neutral-400 border-neutral-700'
            }`}
            title={isSplitMultiTracks ? "Все версии и дубли импортируются как параллельные дорожки (для перекрытий)" : "Версии сгруппированы в выпадающий список"}
          >
            {isSplitMultiTracks ? 'Раздельно (2+ дор.)' : 'В списке'}
          </button>
        </div>
      )}

      {/* Gap Detection Quick Action Bar */}
      {onOpenGapDetection && (
        <div className="px-3 py-2 bg-amber-950/20 border-b border-amber-900/30 flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 text-amber-300 text-xs min-w-0">
            <Scissors className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="font-semibold truncate">Контроль QA</span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {onOpenDictionaryDrawer && (
              <button
                type="button"
                onClick={onOpenDictionaryDrawer}
                className="p-1.5 rounded-md bg-neutral-800/80 hover:bg-neutral-700 text-amber-300 border border-neutral-700/80 transition-colors"
                title="Словарь ударений и профили ролей"
              >
                <BookOpen className="w-3.5 h-3.5" />
              </button>
            )}
            {onOpenScanConfig && (
              <button
                type="button"
                onClick={onOpenScanConfig}
                className="p-1.5 rounded-md bg-neutral-800/80 hover:bg-neutral-700 text-neutral-300 hover:text-white border border-neutral-700/80 transition-colors"
                title="Настроить параметры и пороги QA детекторов"
              >
                <Sliders className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              onClick={onOpenGapDetection}
              disabled={isAnalyzingGaps}
              className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-all flex items-center gap-1 border shadow-sm whitespace-nowrap ${
                detectedGapsCount > 0
                  ? 'bg-amber-500 hover:bg-amber-400 text-neutral-950 border-amber-400 animate-pulse'
                  : 'bg-amber-900/40 hover:bg-amber-800/60 text-amber-200 border-amber-700/50'
              }`}
              title="Автоматический поиск пропусков, лишней речи, конфликтов и актёрских дефектов"
            >
              {isAnalyzingGaps ? (
                <span className="animate-pulse">Анализ...</span>
              ) : detectedGapsCount > 0 ? (
                <>
                  <AlertTriangle className="w-3 h-3" />
                  <span>{detectedGapsCount}</span>
                </>
              ) : (
                <span>Сканировать</span>
              )}
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-2 space-y-2">
        <button
          onClick={() => setSelectedTrackId('all')}
          className={`w-full p-3 rounded-lg text-left transition-all border ${
            selectedTrackId === 'all' 
              ? 'bg-blue-600/10 border-blue-500/50' 
              : 'bg-neutral-900/50 border-transparent hover:border-neutral-700'
          }`}
        >
          <div className="text-white font-bold flex items-center justify-between">
            <span className="flex items-center gap-2">
              <Activity className="w-4 h-4" />
              Отсмотреть всех
            </span>
            {isAutoNormalize && (
              <span className="text-[9px] px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-400 font-mono">
                Auto-Gain
              </span>
            )}
          </div>
          <div className="text-xs text-neutral-400 mt-1">Общий микс всех даберов</div>
        </button>
        
        <div className="h-px bg-neutral-800 my-2" />

        {tracks.map(track => {
          const norm = normalizationMetrics[track.id];
          const trackGaps = gapsByTrack[track.id] || 0;
          const uploadProg = uploadProgressByTrack[track.id];

          const progBarColor =
            uploadProg?.stage === 'error'
              ? 'bg-red-500'
              : uploadProg?.stage === 'completed'
                ? 'bg-emerald-400'
                : uploadProg?.isFix
                  ? 'bg-amber-400'
                  : 'bg-blue-400';

          const progTextColor =
            uploadProg?.stage === 'error'
              ? 'text-red-300'
              : uploadProg?.stage === 'completed'
                ? 'text-emerald-300'
                : uploadProg?.isFix
                  ? 'text-amber-300'
                  : 'text-blue-300';

          return (
            <div
              key={track.id}
              role="button"
              tabIndex={0}
              onClick={() => setSelectedTrackId(track.id)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedTrackId(track.id); } }}
              className={`w-full p-3 rounded-lg text-left transition-all border cursor-pointer ${
                selectedTrackId === track.id 
                  ? 'bg-blue-600/10 border-blue-500/50' 
                  : 'bg-neutral-900/50 border-transparent hover:border-neutral-700'
              }`}
            >
              <div className="flex justify-between items-start mb-1">
                <div className="flex items-center gap-1.5">
                  <span className={`text-[10px] font-bold uppercase tracking-wider ${
                    track.status === 'approved' ? 'text-green-400' :
                    track.status === 'rejected' ? 'text-red-400' :
                    track.status === 'fixes_needed' ? 'text-yellow-400' : 'text-blue-400'
                  }`}>
                    {STATUS_MAP[track.status.toUpperCase()]?.label || track.status}
                  </span>
                  {trackGaps > 0 && (
                    <span 
                      className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40"
                      title={`Внимание: обнаружено ${trackGaps} пропущенных реплик субтитров`}
                    >
                      {trackGaps} проп.
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  {track.id !== 'original' && track.files.length > 0 && norm && (
                    norm.status === 'analyzing' ? (
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-400 animate-pulse font-mono">
                        Анализ...
                      </span>
                    ) : norm.status === 'ready' ? (
                      <span 
                        className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${
                          isAutoNormalize 
                            ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30' 
                            : 'bg-neutral-800 text-neutral-500 border-neutral-700'
                        }`}
                        title={`Нормализация для превью: ${norm.gainDb > 0 ? '+' : ''}${norm.gainDb} dB (Пик: ${norm.peakDb} dBFS, Речь: ${norm.rmsDb} dBFS). Исходный файл не изменен.`}
                      >
                        {isAutoNormalize ? `${norm.gainDb > 0 ? '+' : ''}${norm.gainDb} dB` : 'Orig'}
                      </span>
                    ) : null
                  )}
                  {track.files.length > 0 && <CheckCircle className="w-3 h-3 text-green-500" />}
                </div>
              </div>
              <div className="text-white font-medium">{track.participant}</div>
              <div className="text-xs text-neutral-400">{track.character}</div>

              {uploadProg && (
                <div
                  className="mt-2 pt-2 border-t border-neutral-800/80 space-y-1"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <span className={`truncate font-medium ${progTextColor}`} title={uploadProg.label}>
                      {uploadProg.label}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      {uploadProg.stage !== 'error' && (
                        <span className="font-mono text-neutral-400">
                          {Math.round(uploadProg.percent)}%
                        </span>
                      )}
                      {uploadProg.stage === 'error' && onRetryTrackUpload && (
                        <button
                          type="button"
                          onClick={() => onRetryTrackUpload(track.id)}
                          className="p-0.5 rounded hover:bg-neutral-800 text-amber-300 hover:text-amber-200 transition-colors"
                          title="Повторить загрузку"
                        >
                          <RotateCcw className="w-3 h-3" />
                        </button>
                      )}
                      {(uploadProg.stage === 'error' || uploadProg.stage === 'completed') && onDismissTrackProgress && (
                        <button
                          type="button"
                          onClick={() => onDismissTrackProgress(track.id)}
                          className="p-0.5 rounded hover:bg-neutral-800 text-neutral-400 hover:text-white transition-colors"
                          title="Скрыть"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="w-full h-1 rounded-full bg-neutral-800 overflow-hidden">
                    <div
                      className={`h-full transition-all duration-200 ease-out ${progBarColor}`}
                      style={{ width: `${Math.max(4, Math.min(100, uploadProg.percent))}%` }}
                    />
                  </div>
                  {uploadProg.fileName && (
                    <div className="text-[9px] text-neutral-500 truncate" title={uploadProg.fileName}>
                      {uploadProg.fileName}
                    </div>
                  )}
                </div>
              )}
              
              {track.files.length > 0 && (
                <div className="mt-2 flex items-center gap-1 text-[10px] text-neutral-400">
                  <select 
                    className="bg-neutral-800 text-white rounded px-1 py-0.5 flex-1"
                    value={track.selectedFileId}
                    onChange={(e) => {
                      const newFileId = e.target.value;
                      localStorage.setItem(`selectedFile_${episodeId}_${track.id}`, newFileId);
                      setTracks(prev => prev.map(t => t.id === track.id ? { ...t, selectedFileId: newFileId } : t));
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {track.files.map((f, idx) => {
                      const sizeStr = f.size ? ` • ${(f.size / (1024 * 1024)).toFixed(1)} МБ` : '';
                      return (
                        <option key={f.id} value={f.id}>
                          {f.type === 'FIXES' ? 'Фикс' : 'Версия'} {idx + 1} ({new Date(f.createdAt).toLocaleTimeString()}{sizeStr})
                        </option>
                      );
                    })}
                  </select>
                  <button 
                    onClick={(e) => {
                      e.stopPropagation();
                      if (track.selectedFileId) {
                        handleFileDelete?.(track.id, track.selectedFileId);
                      }
                    }}
                    className="p-1 hover:bg-red-500/20 text-neutral-500 hover:text-red-400 rounded transition-colors"
                    title="Удалить выбранную дорожку"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
              
              <div className="mt-2 flex gap-2">
                <label className="flex-1 cursor-pointer text-[10px] bg-neutral-800 hover:bg-neutral-700 text-neutral-300 px-2 py-1 rounded block text-center transition-colors">
                  {track.files.length === 0 ? 'Загрузить аудио' : 'Добавить версию'}
                  <input 
                    type="file" 
                    className="hidden" 
                    accept="audio/*" 
                    onChange={(e) => {
                      handleFileUpload(e, track.id, 'DUBBER_FILE');
                      e.target.value = '';
                    }} 
                  />
                </label>
                {track.files.length > 0 && (
                  <label className="flex-1 cursor-pointer text-[10px] bg-amber-900/20 hover:bg-amber-900/40 text-amber-400 px-2 py-1 rounded block text-center border border-amber-900/50 transition-colors">
                    Загрузить фикс
                    <input 
                      type="file" 
                      className="hidden" 
                      accept="audio/*" 
                      onChange={(e) => {
                        handleFileUpload(e, track.id, 'FIXES');
                        e.target.value = '';
                      }} 
                    />
                  </label>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="p-4 border-t border-neutral-800 space-y-2">
        <button 
          onClick={onGenerateFixesMessage}
          className="w-full py-2 bg-yellow-600/20 hover:bg-yellow-600/40 text-yellow-400 rounded-lg text-xs font-bold transition-colors flex items-center justify-center gap-2"
        >
          <MessageSquare className="w-3.5 h-3.5" />
          Выписка фиксов
        </button>
        <button 
          onClick={onGenerateReminderMessage}
          className="w-full py-2 bg-blue-600/20 hover:bg-blue-600/40 text-blue-400 rounded-lg text-xs font-bold transition-colors flex items-center justify-center gap-2"
        >
          <Clock className="w-3.5 h-3.5" />
          Напомнить о сдаче
        </button>
        <button 
          onClick={onGenerateSoundEngineerReport}
          className="w-full py-2 bg-indigo-600/25 hover:bg-indigo-600/40 text-indigo-300 border border-indigo-500/30 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-2"
          title="Выписать звукорежиссеру подробный текстовый отчет о найденных наездах, конфликтах и рассинхроне"
        >
          <Headphones className="w-3.5 h-3.5 text-indigo-400" />
          Выписать звукорежиссеру
        </button>
        {onSaveToTiming && (detectedGapsCount || 0) > 0 && (
          <button 
            onClick={onSaveToTiming}
            className="w-full py-2 bg-amber-600/20 hover:bg-amber-600/35 text-amber-300 border border-amber-500/30 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-2 shadow-sm"
            title="Записать все найденные наезды, коллизии и проблемы в файл тайминга серии (timing_project.analysis.json)"
          >
            <Save className="w-3.5 h-3.5 text-amber-400" />
            Записать в тайминг
          </button>
        )}
        <button 
          onClick={onOpenTimingPanel}
          className="w-full py-2 bg-gradient-to-r from-amber-600/30 to-amber-500/20 hover:from-amber-600/50 hover:to-amber-500/30 text-amber-300 border border-amber-500/40 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-2 shadow-sm"
          title="Открыть интерактивную студию точного многодорожечного тайминга (автоматически синхронизирует замечания)"
        >
          <Clock className="w-3.5 h-3.5 text-amber-400" />
          Перейти в Тайминг видео
        </button>
        <button 
          onClick={onExportSoundEngineer}
          className="w-full py-2 bg-neutral-800 hover:bg-neutral-750 text-neutral-300 rounded-lg text-xs font-bold transition-colors flex items-center justify-center gap-2"
        >
          <Mic className="w-3.5 h-3.5 text-neutral-400" />
          Экспорт для звукача
        </button>
        <button 
          onClick={onBakeSubtitles}
          disabled={isBaking}
          className="w-full py-2 bg-purple-600/20 hover:bg-purple-600/40 text-purple-400 rounded-lg text-xs font-bold transition-colors flex items-center justify-center gap-2 disabled:opacity-50"
        >
          <Activity className="w-3.5 h-3.5" />
          {isBaking ? `Рендеринг ${Math.round(bakeProgress || 0)}%` : 'Вшить субтитры'}
        </button>
      </div>
    </div>
  );
};
