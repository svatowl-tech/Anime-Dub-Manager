import React from 'react';
import { ArrowLeftRight, CheckCircle2, FileAudio, Plus, Play, Trash2, AlertCircle, ArrowLeft } from 'lucide-react';
import { ParsedTrackCandidate } from '../../types';

interface TrackMappingPreviewTableProps {
  tracks: ParsedTrackCandidate[];
  subtitleCharacters: string[];
  modeLabel: string;
  onChangeTracks: (next: ParsedTrackCandidate[]) => void;
  onAddMoreFiles: (files: File[]) => void;
  onConfirm: () => void;
  onBack: () => void;
}

export const TrackMappingPreviewTable: React.FC<TrackMappingPreviewTableProps> = ({
  tracks,
  subtitleCharacters,
  modeLabel,
  onChangeTracks,
  onAddMoreFiles,
  onConfirm,
  onBack
}) => {
  const handleSwapAll = () => {
    onChangeTracks(
      tracks.map((tr) => ({
        ...tr,
        dubberNick: tr.characterName || tr.dubberNick,
        characterName: tr.dubberNick || tr.characterName,
        matchedCharacter: subtitleCharacters.some(
          (c) => c.toLowerCase() === (tr.dubberNick || '').toLowerCase()
        )
      }))
    );
  };

  const handleUpdateField = (
    id: string,
    patch: Partial<Pick<ParsedTrackCandidate, 'dubberNick' | 'characterName' | 'isFix'>>
  ) => {
    onChangeTracks(
      tracks.map((tr) => {
        if (tr.id !== id) return tr;
        const nextChar = patch.characterName !== undefined ? patch.characterName : tr.characterName;
        const matched = subtitleCharacters.some(
          (c) => c.toLowerCase() === nextChar.trim().toLowerCase()
        );
        return {
          ...tr,
          ...patch,
          matchedCharacter: matched || tr.matchedCharacter
        };
      })
    );
  };

  const handleDeleteRow = (id: string) => {
    onChangeTracks(tracks.filter((tr) => tr.id !== id));
  };

  return (
    <div className="flex flex-col h-full min-h-0 bg-neutral-950 p-4 md:p-6 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3 bg-neutral-900 border border-neutral-800 rounded-xl px-4 py-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="p-2 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-300 transition-colors"
            title="Назад к выбору файлов"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div className="min-w-0">
            <h2 className="text-base font-bold text-white truncate">
              Проверка распознанных дорожек — {modeLabel}
            </h2>
            <p className="text-xs text-neutral-400">
              Проверьте или поправьте имена дабберов и персонажей перед запуском ({tracks.length} трек.)
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={handleSwapAll}
            className="px-3 py-2 rounded-lg bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-xs font-medium text-neutral-200 flex items-center gap-1.5 transition-colors"
            title="Поменять местами колонки Даббер и Персонаж для всех строк"
          >
            <ArrowLeftRight className="w-3.5 h-3.5 text-amber-400" />
            <span>Поменять Даббер ↔ Персонаж</span>
          </button>

          <label className="px-3 py-2 rounded-lg bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-xs font-medium text-neutral-200 flex items-center gap-1.5 cursor-pointer transition-colors">
            <Plus className="w-3.5 h-3.5 text-blue-400" />
            <span>Добавить файлы</span>
            <input
              type="file"
              multiple
              accept=".wav,.flac,.mp3,.ogg,.m4a,.aac,.ass,.srt,.vtt,.mp4,.mkv,.mov,.webm"
              className="hidden"
              onChange={(e) => {
                const list = e.target.files ? Array.from(e.target.files) : [];
                if (list.length > 0) onAddMoreFiles(list);
                e.target.value = '';
              }}
            />
          </label>

          <button
            type="button"
            onClick={onConfirm}
            disabled={tracks.length === 0}
            className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-bold text-white flex items-center gap-1.5 shadow-md transition-colors"
          >
            <Play className="w-3.5 h-3.5" />
            <span>Запустить {modeLabel}</span>
          </button>
        </div>
      </div>

      {subtitleCharacters.length > 0 && (
        <datalist id="standalone-subtitle-characters">
          {subtitleCharacters.map((ch) => (
            <option key={ch} value={ch} />
          ))}
        </datalist>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto bg-neutral-900 border border-neutral-800 rounded-xl">
        <table className="w-full text-left border-collapse">
          <thead className="sticky top-0 bg-neutral-900 border-b border-neutral-800 z-10 text-[11px] uppercase tracking-wider text-neutral-400">
            <tr>
              <th className="py-2.5 px-3 font-semibold">Файл</th>
              <th className="py-2.5 px-3 font-semibold">Даббер (Ник)</th>
              <th className="py-2.5 px-3 font-semibold">Персонаж / Роль</th>
              <th className="py-2.5 px-3 font-semibold w-28">Тип</th>
              <th className="py-2.5 px-3 font-semibold w-36">Статус</th>
              <th className="py-2.5 px-3 font-semibold w-12 text-right"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-800/80 text-xs">
            {tracks.map((tr) => (
              <tr key={tr.id} className="hover:bg-neutral-800/35 transition-colors">
                <td className="py-2.5 px-3 max-w-[240px]">
                  <div className="flex items-center gap-2 min-w-0">
                    <FileAudio className="w-4 h-4 text-blue-400 shrink-0" />
                    <span className="truncate text-neutral-200 font-mono" title={tr.fileName}>
                      {tr.fileName}
                    </span>
                  </div>
                </td>
                <td className="py-2 px-3">
                  <input
                    type="text"
                    value={tr.dubberNick}
                    onChange={(e) => handleUpdateField(tr.id, { dubberNick: e.target.value })}
                    placeholder="Ник даббера"
                    className="w-full bg-neutral-950 border border-neutral-700 focus:border-blue-500 rounded-lg px-2.5 py-1.5 text-neutral-100 outline-none"
                  />
                </td>
                <td className="py-2 px-3">
                  <input
                    type="text"
                    list="standalone-subtitle-characters"
                    value={tr.characterName}
                    onChange={(e) => handleUpdateField(tr.id, { characterName: e.target.value })}
                    placeholder="Имя персонажа"
                    className="w-full bg-neutral-950 border border-neutral-700 focus:border-blue-500 rounded-lg px-2.5 py-1.5 text-neutral-100 outline-none"
                  />
                </td>
                <td className="py-2 px-3">
                  <button
                    type="button"
                    onClick={() => handleUpdateField(tr.id, { isFix: !tr.isFix })}
                    className={`w-full px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors ${
                      tr.isFix
                        ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                        : 'bg-neutral-800 border-neutral-700 text-neutral-300 hover:bg-neutral-700'
                    }`}
                  >
                    {tr.isFix ? 'Фикс' : 'Основная'}
                  </button>
                </td>
                <td className="py-2 px-3">
                  {tr.matchedCharacter ? (
                    <span className="inline-flex items-center gap-1 text-emerald-400 text-[11px] font-medium">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      В субтитрах
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-neutral-400 text-[11px]">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
                      {tr.confidence === 'exact' ? 'По базе' : 'Авто'}
                    </span>
                  )}
                </td>
                <td className="py-2 px-3 text-right">
                  <button
                    type="button"
                    onClick={() => handleDeleteRow(tr.id)}
                    className="p-1.5 rounded-lg text-neutral-500 hover:text-red-400 hover:bg-neutral-800 transition-colors"
                    title="Убрать дорожку"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
