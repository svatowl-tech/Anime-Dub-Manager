import React from 'react';
import { UploadCloud } from 'lucide-react';
import { StandaloneTabMode } from '../../types';

interface StandaloneDropOverlayProps {
  visible: boolean;
  mode: StandaloneTabMode;
  hasActiveSession: boolean;
}

const MODE_HINTS: Record<StandaloneTabMode, string> = {
  mixing: 'Аудиодорожки, видео или субтитры для сведения',
  cover: 'Картинка фона, логотип или видео для кадра',
  timing: 'Видео, субтитры и дорожки дабберов',
  qa: 'Субтитры, дорожки дабберов и видео',
  subtitles: 'Файл субтитров (.ass / .srt) и видео',
  'video-editor': 'Видео, субтитры и вставки'
};

export const StandaloneDropOverlay: React.FC<StandaloneDropOverlayProps> = ({
  visible,
  mode,
  hasActiveSession
}) => {
  if (!visible) return null;

  return (
    <div className="pointer-events-none fixed inset-0 z-[85] bg-neutral-950/75 backdrop-blur-xs flex items-center justify-center p-6">
      <div className="w-full max-w-lg rounded-2xl border-2 border-dashed border-blue-500 bg-neutral-900/95 p-8 text-center shadow-2xl space-y-3">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-blue-600/15 border border-blue-500/30 flex items-center justify-center">
          <UploadCloud className="w-7 h-7 text-blue-400" />
        </div>
        <h3 className="text-lg font-bold text-white">
          {hasActiveSession ? 'Отпустите файлы, чтобы добавить' : 'Отпустите файлы для быстрого запуска'}
        </h3>
        <p className="text-sm text-neutral-400">{MODE_HINTS[mode]}</p>
      </div>
    </div>
  );
};
