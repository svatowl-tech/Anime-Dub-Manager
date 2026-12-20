import React, { useEffect, useRef } from 'react';
import { getCachedWaveformPeaksPyramid } from './audioBufferCache';

export interface ClipWaveformProps {
  audioBuffer: AudioBuffer | null;
  sourceStartSec: number;
  sourceEndSec: number;
  width: number;
  height: number;
  color?: string;
  volumePercent?: number;
}

/**
 * Real Audio Waveform Canvas Component for Individual Speech Clips
 * Renders real PCM peaks from a WeakMap-cached downsampled peak pyramid between sourceStartSec and sourceEndSec.
 */
export const ClipWaveform: React.FC<ClipWaveformProps> = React.memo(({
  audioBuffer,
  sourceStartSec,
  sourceEndSec,
  width,
  height,
  color = '#818cf8',
  volumePercent = 100
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0 || height <= 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, width, height);

    const centerY = height / 2;
    const volMult = Math.min(2.0, Math.max(0.1, (volumePercent || 100) / 100));

    if (audioBuffer && typeof audioBuffer.getChannelData === 'function') {
      const { peaks, bucketsPerSec } = getCachedWaveformPeaksPyramid(audioBuffer);
      const totalBuckets = peaks.length >> 1;
      const startBucket = Math.max(0, Math.floor(sourceStartSec * bucketsPerSec));
      const endBucket = Math.min(totalBuckets, Math.max(startBucket + 1, Math.ceil(sourceEndSec * bucketsPerSec)));
      const bucketSpan = Math.max(1, endBucket - startBucket);

      const barWidth = 2.0;
      const barGap = 1.2;
      const step = barWidth + barGap;
      const numBars = Math.max(2, Math.floor(width / step));
      const bucketsPerBar = bucketSpan / numBars;

      ctx.fillStyle = color;

      for (let i = 0; i < numBars; i++) {
        const bStart = startBucket + Math.floor(i * bucketsPerBar);
        const bEnd = Math.min(endBucket, Math.max(bStart + 1, startBucket + Math.floor((i + 1) * bucketsPerBar)));
        let maxPeak = 0;
        for (let b = bStart; b < bEnd; b++) {
          const minV = peaks[b * 2];
          const maxV = peaks[b * 2 + 1];
          const absV = Math.max(Math.abs(minV), Math.abs(maxV));
          if (absV > maxPeak) maxPeak = absV;
        }

        const barHeight = Math.max(1.5, Math.min(centerY - 1, (centerY - 2) * maxPeak * 2.4 * volMult));
        const x = i * step;
        ctx.fillRect(x, centerY - barHeight, barWidth, barHeight * 2);
      }
    } else {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, centerY);
      ctx.lineTo(width, centerY);
      ctx.stroke();
    }
  }, [audioBuffer, sourceStartSec, sourceEndSec, width, height, color, volumePercent]);

  return <canvas ref={canvasRef} width={width} height={height} className="w-full h-full pointer-events-none" />;
});

ClipWaveform.displayName = 'ClipWaveform';
