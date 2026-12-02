/**
 * Line-buffered parser for Python child process stdout streams.
 * Prevents large JSON payloads (RESULT: / ENV_STATUS:) or progress lines
 * from being silently corrupted when OS pipes split writes across chunks.
 */

const { StringDecoder } = require('string_decoder');

function createPythonStdoutParser({ onProgress, onLog, onResult, operationName = 'PythonProcess' } = {}) {
  const utf8Decoder = new StringDecoder('utf8');
  let lineRemainder = '';
  let fullStdout = '';
  let lastResult = null;

  const processLine = (rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line) return;

    if (line.startsWith('PROGRESS:')) {
      const payloadStr = line.slice('PROGRESS:'.length).trim();
      const colonIdx = payloadStr.indexOf(':');
      const numPart = colonIdx !== -1 ? payloadStr.slice(0, colonIdx).trim() : payloadStr;
      const msgPart = colonIdx !== -1 ? payloadStr.slice(colonIdx + 1).trim() : '';
      const pct = parseFloat(numPart);
      if (!isNaN(pct) && typeof onProgress === 'function') {
        onProgress({
          percent: Math.round(pct),
          message: msgPart || `${operationName}: ${Math.round(pct)}%`,
        });
      }
      return;
    }

    if (line.startsWith('LOG:')) {
      if (typeof onLog === 'function') {
        onLog(line.slice('LOG:'.length).trim(), 'info');
      }
      return;
    }

    if (line.startsWith('RESULT:') || line.startsWith('ENV_STATUS:')) {
      const jsonStr = line.replace(/^(RESULT|ENV_STATUS):/, '').trim();
      try {
        const parsed = JSON.parse(jsonStr);
        lastResult = parsed;
        if (typeof onResult === 'function') {
          onResult(parsed);
        }
      } catch {
        // Ignore malformed partial/non-JSON tail lines
      }
      return;
    }

    if (typeof onLog === 'function') {
      onLog(line, 'info');
    }
  };

  return {
    pushChunk(chunk) {
      const text = Buffer.isBuffer(chunk) ? utf8Decoder.write(chunk) : String(chunk || '');
      if (!text) return;
      fullStdout += text;

      const combined = lineRemainder + text;
      const parts = combined.split(/\r?\n/);
      lineRemainder = parts.pop() ?? '';

      for (const part of parts) {
        processLine(part);
      }
    },

    flush() {
      const trailingDecoded = utf8Decoder.end();
      if (trailingDecoded) {
        fullStdout += trailingDecoded;
        lineRemainder += trailingDecoded;
      }
      if (lineRemainder) {
        const tail = lineRemainder;
        lineRemainder = '';
        processLine(tail);
      }
      return {
        result: lastResult,
        stdout: fullStdout,
      };
    },

    getState() {
      return {
        result: lastResult,
        stdout: fullStdout,
        remainder: lineRemainder,
      };
    },
  };
}

module.exports = {
  createPythonStdoutParser,
};
