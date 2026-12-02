const fs = require('fs');
const fsPromises = fs.promises;
const path = require('path');

const SAMPLE_RATE = 16000;
const CHANNELS = 1;
const BYTES_PER_SAMPLE = 2; // PCM S16LE

function createWavHeader(dataByteLength, sampleRate = SAMPLE_RATE, channels = CHANNELS, bitsPerSample = 16) {
  const header = Buffer.alloc(44);
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataByteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20);  // AudioFormat = 1 (PCM)
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataByteLength, 40);
  return header;
}

/**
 * Finds exact byte offset & length of the 'data' subchunk inside a WAV file.
 */
async function readWavDataChunkInfo(wavPath) {
  const handle = await fsPromises.open(wavPath, 'r');
  try {
    const stat = await handle.stat();
    const fileSize = stat.size;
    if (fileSize < 44) {
      return { dataOffset: 44, dataByteLength: 0, fileSize };
    }

    const head = Buffer.alloc(Math.min(fileSize, 4096));
    await handle.read(head, 0, head.length, 0);

    let offset = 12; // Skip 'RIFF' + size + 'WAVE'
    while (offset + 8 <= head.length) {
      const chunkId = head.toString('ascii', offset, offset + 4);
      const chunkSize = head.readUInt32LE(offset + 4);
      if (chunkId === 'data') {
        const dataOffset = offset + 8;
        const available = Math.max(0, fileSize - dataOffset);
        return {
          dataOffset,
          dataByteLength: chunkSize > 0 ? Math.min(chunkSize, available) : available,
          fileSize,
        };
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }

    return { dataOffset: 44, dataByteLength: Math.max(0, fileSize - 44), fileSize };
  } finally {
    await handle.close();
  }
}

async function runWithConcurrency(tasks, concurrency = 3) {
  const limit = Math.max(1, Number(concurrency) || 1);
  const results = new Array(tasks.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= tasks.length) break;
      results[idx] = await tasks[idx]();
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Pure deterministic segment timeline builder for timestamp demuxing.
 * Maps each requested speech window to exact offsets in the consolidated stream.
 */
function buildConsolidatedSegmentTimeline(items, padSec = 0.25) {
  const safePadSamples = Math.max(0, Math.round(Number(padSec || 0) * SAMPLE_RATE));
  const alignedPadBytes = safePadSamples * BYTES_PER_SAMPLE;
  let cursorByte = 0;

  return (items || []).map((item, idx) => {
    const startSec = Math.max(0, Number(item.startSec || 0));
    const endSec = Math.max(startSec + 0.1, Number(item.endSec || startSec + 0.1));
    const startSample = Math.round(startSec * SAMPLE_RATE);
    const endSample = Math.max(startSample + Math.round(0.1 * SAMPLE_RATE), Math.round(endSec * SAMPLE_RATE));
    const segSamples = endSample - startSample;
    const segBytes = segSamples * BYTES_PER_SAMPLE;

    const mergedStartSec = cursorByte / (SAMPLE_RATE * BYTES_PER_SAMPLE);
    const mergedEndSec = (cursorByte + segBytes) / (SAMPLE_RATE * BYTES_PER_SAMPLE);

    cursorByte += segBytes + alignedPadBytes;

    return {
      ...item,
      _seqIdx: idx,
      sourceStartSample: startSample,
      sourceEndSample: endSample,
      segmentSamples: segSamples,
      segmentBytes: segBytes,
      mergedStartSec,
      mergedEndSec,
      padBytes: alignedPadBytes,
    };
  });
}

/**
 * Consolidates segments from multiple audio files using at most one FFmpeg decode per unique file,
 * packing all voiced segments into a single sequential 16kHz mono PCM WAV with silence padding
 * and exact timestamp coordinates for deterministic reverse mapping.
 */
async function packSegmentsIntoSingleWav({
  segments,
  getFilePath,
  getWindow,
  decodedFileCache,
  outWavPath,
  padSec = 0.25,
}) {
  const validEntries = [];
  for (const seg of segments) {
    const srcPath = getFilePath(seg);
    const decoded = srcPath ? decodedFileCache.get(srcPath) : null;
    if (!decoded || !decoded.wavPath || decoded.dataByteLength <= 0) {
      validEntries.push({ seg, decoded: null, startByte: 0, copyBytes: 0 });
      continue;
    }

    const win = getWindow(seg);
    const startSec = Math.max(0, Number(win.startSec || 0));
    const endSec = Math.max(startSec + 0.1, Number(win.endSec || startSec + 0.1));

    let startByte = Math.round(startSec * SAMPLE_RATE) * BYTES_PER_SAMPLE;
    startByte = Math.min(startByte, decoded.dataByteLength);
    startByte = startByte - (startByte % BYTES_PER_SAMPLE);

    let endByte = Math.round(endSec * SAMPLE_RATE) * BYTES_PER_SAMPLE;
    endByte = Math.min(endByte, decoded.dataByteLength);
    endByte = endByte - (endByte % BYTES_PER_SAMPLE);

    const copyBytes = Math.max(0, endByte - startByte);
    validEntries.push({ seg, decoded, startByte, copyBytes });
  }

  const padBytes = Math.max(0, Math.round(padSec * SAMPLE_RATE)) * BYTES_PER_SAMPLE;
  const padZeroBuf = padBytes > 0 ? Buffer.alloc(padBytes, 0) : null;

  let totalDataBytes = 0;
  const mappedWindows = new Map();

  for (const entry of validEntries) {
    if (entry.copyBytes <= 0 || !entry.decoded) continue;
    const mergedStartSec = totalDataBytes / (SAMPLE_RATE * BYTES_PER_SAMPLE);
    const mergedEndSec = (totalDataBytes + entry.copyBytes) / (SAMPLE_RATE * BYTES_PER_SAMPLE);
    mappedWindows.set(entry.seg.id, { mergedStartSec, mergedEndSec });
    totalDataBytes += entry.copyBytes + padBytes;
  }

  if (totalDataBytes === 0) {
    return { wavPath: null, mappedWindows };
  }

  const outHandle = await fsPromises.open(outWavPath, 'w');
  const openReadHandles = new Map();

  try {
    const header = createWavHeader(totalDataBytes, SAMPLE_RATE, CHANNELS, 16);
    await outHandle.write(header, 0, header.length, 0);

    let writePos = 44;
    for (const entry of validEntries) {
      if (entry.copyBytes <= 0 || !entry.decoded) continue;

      let readHandle = openReadHandles.get(entry.decoded.wavPath);
      if (!readHandle) {
        readHandle = await fsPromises.open(entry.decoded.wavPath, 'r');
        openReadHandles.set(entry.decoded.wavPath, readHandle);
      }

      const sliceBuf = Buffer.allocUnsafe(entry.copyBytes);
      let bytesReadTotal = 0;
      while (bytesReadTotal < entry.copyBytes) {
        const { bytesRead } = await readHandle.read(
          sliceBuf,
          bytesReadTotal,
          entry.copyBytes - bytesReadTotal,
          entry.decoded.dataOffset + entry.startByte + bytesReadTotal
        );
        if (bytesRead <= 0) break;
        bytesReadTotal += bytesRead;
      }
      if (bytesReadTotal < entry.copyBytes) {
        sliceBuf.fill(0, bytesReadTotal);
      }

      await outHandle.write(sliceBuf, 0, entry.copyBytes, writePos);
      writePos += entry.copyBytes;

      if (padZeroBuf) {
        await outHandle.write(padZeroBuf, 0, padZeroBuf.length, writePos);
        writePos += padZeroBuf.length;
      }
    }
  } finally {
    await outHandle.close().catch(() => {});
    for (const rh of openReadHandles.values()) {
      await rh.close().catch(() => {});
    }
  }

  return { wavPath: outWavPath, mappedWindows };
}

/**
 * Decodes each unique source track at most ONCE via FFmpeg and packs all requested dubber (and optional original)
 * dialogue windows into consolidated 16kHz mono WAV files for single-read batch AI processing.
 */
async function consolidateAudioTracksToMergedWav({
  lines,
  trackPaths = {},
  originalVocalsPath = null,
  tempDialogueMap = null,
  workDir,
  runFfmpeg,
  padSec = 0.25,
  concurrency = 3,
  onProgress,
}) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return { mergedDubWavPath: null, mergedOrigWavPath: null, consolidatedLines: [] };
  }

  const uniqueSources = new Set();
  const normalizedLines = [];

  for (const line of lines) {
    const trackFile = line.trackFilePath || trackPaths[line.dubberId] || trackPaths[line.trackId] || null;
    if (!trackFile || !fs.existsSync(trackFile)) continue;
    uniqueSources.add(trackFile);
    normalizedLines.push({
      ...line,
      _resolvedTrackFile: trackFile,
    });
  }

  if (normalizedLines.length === 0) {
    return { mergedDubWavPath: null, mergedOrigWavPath: null, consolidatedLines: [] };
  }

  const hasOrigVocals = Boolean(originalVocalsPath && fs.existsSync(originalVocalsPath));
  if (hasOrigVocals) {
    uniqueSources.add(originalVocalsPath);
  }

  const sourceList = Array.from(uniqueSources);
  const decodedCache = new Map();
  const decodedTempFiles = [];

  if (typeof onProgress === 'function') {
    onProgress({
      stage: 'acting',
      percent: 4,
      message: `Однопроходное декодирование ${sourceList.length} аудиодорожек через FFmpeg...`,
    });
  }

  const decodeTasks = sourceList.map((srcPath, idx) => async () => {
    const outDecodedWav = path.join(workDir, `decoded_track_${idx}.wav`);
    decodedTempFiles.push(outDecodedWav);
    try {
      await runFfmpeg([
        '-y',
        '-i', srcPath,
        '-vn',
        '-acodec', 'pcm_s16le',
        '-ar', String(SAMPLE_RATE),
        '-ac', String(CHANNELS),
        outDecodedWav,
      ]);
      const info = await readWavDataChunkInfo(outDecodedWav);
      decodedCache.set(srcPath, {
        wavPath: outDecodedWav,
        dataOffset: info.dataOffset,
        dataByteLength: info.dataByteLength,
      });
    } catch {
      decodedCache.set(srcPath, null);
    }
  });

  await runWithConcurrency(decodeTasks, concurrency);

  try {
    const dubOutPath = path.join(workDir, 'merged_dub_16k.wav');
    const dubPack = await packSegmentsIntoSingleWav({
      segments: normalizedLines,
      getFilePath: (l) => l._resolvedTrackFile,
      getWindow: (l) => ({ startSec: l.startSec, endSec: l.endSec }),
      decodedFileCache: decodedCache,
      outWavPath: dubOutPath,
      padSec,
    });

    let origPack = { wavPath: null, mappedWindows: new Map() };
    if (hasOrigVocals) {
      const origOutPath = path.join(workDir, 'merged_orig_16k.wav');
      origPack = await packSegmentsIntoSingleWav({
        segments: normalizedLines,
        getFilePath: () => originalVocalsPath,
        getWindow: (l) => (tempDialogueMap && tempDialogueMap[l.id]) || { startSec: l.startSec, endSec: l.endSec },
        decodedFileCache: decodedCache,
        outWavPath: origOutPath,
        padSec,
      });
    }

    const consolidatedLines = [];
    for (const l of normalizedLines) {
      const dubWin = dubPack.mappedWindows.get(l.id);
      if (!dubWin) continue;
      const origWin = origPack.mappedWindows.get(l.id) || null;
      consolidatedLines.push({
        id: l.id,
        lineIndex: l.lineIndex,
        character: l.character || '',
        dubberId: l.dubberId || '',
        trackId: l.trackId || l.dubberId || '',
        text: l.text || '',
        startSec: Math.max(0, Number(l.startSec || 0)),
        endSec: Math.max(0, Number(l.endSec || 0)),
        mergedDubberWav: dubPack.wavPath,
        mergedDubStartSec: dubWin.mergedStartSec,
        mergedDubEndSec: dubWin.mergedEndSec,
        mergedOrigWav: origWin ? origPack.wavPath : null,
        mergedOrigStartSec: origWin ? origWin.mergedStartSec : null,
        mergedOrigEndSec: origWin ? origWin.mergedEndSec : null,
        precomputedWords: Array.isArray(l.precomputedWords) ? l.precomputedWords : undefined,
        precomputedRecognizedText: typeof l.precomputedRecognizedText === 'string' ? l.precomputedRecognizedText : undefined,
      });
    }

    return {
      mergedDubWavPath: dubPack.wavPath,
      mergedOrigWavPath: origPack.wavPath,
      consolidatedLines,
      decodedTrackCount: sourceList.length,
    };
  } finally {
    // Clean up full-track intermediate WAVs immediately to keep disk footprint tiny
    await Promise.all(decodedTempFiles.map((f) => fsPromises.unlink(f).catch(() => {})));
  }
}

module.exports = {
  SAMPLE_RATE,
  CHANNELS,
  BYTES_PER_SAMPLE,
  createWavHeader,
  readWavDataChunkInfo,
  buildConsolidatedSegmentTimeline,
  consolidateAudioTracksToMergedWav,
};
