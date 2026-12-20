export interface CachedAudioBufferEntry<T = AudioBuffer> {
  buffer: T;
  fileSize: number;
  byteEstimate: number;
}

export interface AudioBufferLruCache<T = AudioBuffer> {
  get(filePath: string, fileSize?: number): CachedAudioBufferEntry<T> | null;
  set(filePath: string, fileSize: number, buffer: T): void;
  clear(): void;
  size(): number;
}

const DEFAULT_MAX_ENTRIES = 10;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024; // 256 MB estimated decoded PCM

export function buildAudioCacheKey(filePath: string, fileSize?: number): string {
  const normPath = String(filePath || '').trim();
  const sz = typeof fileSize === 'number' && fileSize > 0 ? fileSize : 0;
  return `${normPath}::${sz}`;
}

export function estimateAudioBufferBytes(buffer: unknown): number {
  if (!buffer || typeof buffer !== 'object') return 0;
  const b = buffer as { length?: number; numberOfChannels?: number; byteEstimate?: number };
  if (typeof b.byteEstimate === 'number' && b.byteEstimate > 0) return b.byteEstimate;
  const len = typeof b.length === 'number' ? b.length : 0;
  const ch = typeof b.numberOfChannels === 'number' ? b.numberOfChannels : 1;
  return Math.max(0, len * ch * 4);
}

export function createAudioBufferLruCache<T = AudioBuffer>(options?: {
  maxEntries?: number;
  maxBytes?: number;
  estimateBytes?: (buffer: T) => number;
}): AudioBufferLruCache<T> {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const estimateBytes = options?.estimateBytes ?? estimateAudioBufferBytes;

  const map = new Map<string, CachedAudioBufferEntry<T>>();
  let totalBytes = 0;

  const findFallbackByPath = (filePath: string): [string, CachedAudioBufferEntry<T>] | null => {
    const prefix = `${String(filePath || '').trim()}::`;
    // Iterate from oldest to newest and keep newest match
    let matched: [string, CachedAudioBufferEntry<T>] | null = null;
    for (const entry of map.entries()) {
      if (entry[0].startsWith(prefix)) {
        matched = entry;
      }
    }
    return matched;
  };

  return {
    get(filePath: string, fileSize?: number): CachedAudioBufferEntry<T> | null {
      if (!filePath) return null;
      const hasKnownSize = typeof fileSize === 'number' && fileSize > 0;
      const exactKey = buildAudioCacheKey(filePath, fileSize);
      let entryKey = exactKey;
      let entry = map.get(exactKey);

      if (!entry && !hasKnownSize) {
        const fallback = findFallbackByPath(filePath);
        if (fallback) {
          entryKey = fallback[0];
          entry = fallback[1];
        }
      }

      if (!entry) return null;
      // Touch LRU position
      map.delete(entryKey);
      map.set(entryKey, entry);
      return entry;
    },

    set(filePath: string, fileSize: number, buffer: T): void {
      if (!filePath || !buffer) return;
      const byteEstimate = estimateBytes(buffer);
      if (byteEstimate > maxBytes) {
        return;
      }

      const key = buildAudioCacheKey(filePath, fileSize);
      const existing = map.get(key);
      if (existing) {
        totalBytes -= existing.byteEstimate;
        map.delete(key);
      }

      map.set(key, { buffer, fileSize: fileSize || 0, byteEstimate });
      totalBytes += byteEstimate;

      while (map.size > maxEntries || totalBytes > maxBytes) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = map.get(oldestKey);
        if (oldest) totalBytes -= oldest.byteEstimate;
        map.delete(oldestKey);
      }
    },

    clear(): void {
      map.clear();
      totalBytes = 0;
    },

    size(): number {
      return map.size;
    }
  };
}

export const sharedAudioBufferCache = createAudioBufferLruCache<AudioBuffer>();

export function getCachedAudioBuffer(filePath: string, fileSize?: number) {
  return sharedAudioBufferCache.get(filePath, fileSize);
}

export function setCachedAudioBuffer(filePath: string, fileSize: number, buffer: AudioBuffer) {
  sharedAudioBufferCache.set(filePath, fileSize, buffer);
}

const DEFAULT_PEAKS_PER_SEC = 400;
const peaksPyramidCache = new WeakMap<AudioBuffer, Float32Array>();

/**
 * Downsamples PCM channel data into an interleaved [min0, max0, min1, max1, ...] Float32Array.
 */
export function computeWaveformPeaksFromChannelData(
  channelData: Float32Array,
  sampleRate: number,
  bucketsPerSec = DEFAULT_PEAKS_PER_SEC
): Float32Array {
  const safeRate = Math.max(1, sampleRate || 44100);
  const safeBps = Math.max(1, bucketsPerSec);
  const samplesPerBucket = Math.max(1, Math.floor(safeRate / safeBps));
  const totalBuckets = Math.max(1, Math.ceil(channelData.length / samplesPerBucket));
  const out = new Float32Array(totalBuckets * 2);

  for (let i = 0; i < totalBuckets; i++) {
    const start = i * samplesPerBucket;
    const end = Math.min(channelData.length, start + samplesPerBucket);
    let min = 1;
    let max = -1;
    if (start >= end) {
      min = 0;
      max = 0;
    } else {
      for (let j = start; j < end; j++) {
        const s = channelData[j];
        if (s < min) min = s;
        if (s > max) max = s;
      }
    }
    out[i * 2] = min;
    out[i * 2 + 1] = max;
  }

  return out;
}

export function getCachedWaveformPeaksPyramid(buffer: AudioBuffer): {
  peaks: Float32Array;
  bucketsPerSec: number;
} {
  let peaks = peaksPyramidCache.get(buffer);
  if (!peaks) {
    peaks = computeWaveformPeaksFromChannelData(
      buffer.getChannelData(0),
      buffer.sampleRate,
      DEFAULT_PEAKS_PER_SEC
    );
    peaksPyramidCache.set(buffer, peaks);
  }
  return { peaks, bucketsPerSec: DEFAULT_PEAKS_PER_SEC };
}
