const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');

/**
 * Pure Node.js POSIX USTAR / PAX `.tar.gz` extractor with path-traversal protection.
 * Works across Windows, macOS, and Linux without requiring external `tar` CLI or native addons.
 */
function parseOctal(buf, start, end) {
  const str = buf.subarray(start, end).toString('utf8').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  const val = parseInt(str, 8);
  return Number.isFinite(val) ? val : 0;
}

function parsePaxHeaders(buf) {
  const result = {};
  const text = buf.toString('utf8');
  let offset = 0;
  while (offset < text.length) {
    const spaceIdx = text.indexOf(' ', offset);
    if (spaceIdx === -1) break;
    const len = parseInt(text.slice(offset, spaceIdx), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(offset, offset + len);
    const eqIdx = record.indexOf('=', spaceIdx - offset + 1);
    if (eqIdx !== -1) {
      const key = record.slice(spaceIdx - offset + 1, eqIdx);
      const val = record.slice(eqIdx + 1).replace(/\n$/, '');
      result[key] = val;
    }
    offset += len;
  }
  return result;
}

function resolveSafeDestPath(destRoot, relPath) {
  const normalizedRel = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!normalizedRel || normalizedRel === '.' || normalizedRel === './') {
    return null;
  }
  const parts = normalizedRel.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..' || p.includes('\0'))) {
    throw new Error(`Unsafe tar entry path rejected: ${relPath}`);
  }
  const targetPath = path.resolve(destRoot, ...parts);
  const resolvedRoot = path.resolve(destRoot);
  if (targetPath !== resolvedRoot && !targetPath.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Path traversal rejected for tar entry: ${relPath}`);
  }
  return targetPath;
}

async function extractTarGz(archivePath, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  const resolvedDest = path.resolve(destDir);

  const gunzip = zlib.createGunzip();
  const readStream = fs.createReadStream(archivePath);

  let leftover = Buffer.alloc(0);
  let remainingFileBytes = 0;
  let remainingPadding = 0;
  let currentFileStream = null;
  let specialEntryType = null;
  let specialChunks = [];
  let nextPaxPath = null;
  let nextLongName = null;
  const extractedFiles = [];

  const finalizeCurrentWrite = async () => {
    if (currentFileStream) {
      await new Promise((resolve, reject) => {
        currentFileStream.end((err) => (err ? reject(err) : resolve()));
      });
      currentFileStream = null;
    }
    if (specialEntryType) {
      const buf = Buffer.concat(specialChunks);
      if (specialEntryType === 'x') {
        const pax = parsePaxHeaders(buf);
        if (pax.path) nextPaxPath = pax.path;
      } else if (specialEntryType === 'L') {
        nextLongName = buf.toString('utf8').replace(/\0.*$/, '');
      }
      specialEntryType = null;
      specialChunks = [];
    }
  };

  try {
    readStream.pipe(gunzip);
    readStream.on('error', (err) => gunzip.destroy(err));

    for await (const rawChunk of gunzip) {
      let buf = leftover.length > 0 ? Buffer.concat([leftover, rawChunk]) : rawChunk;
      let cursor = 0;

      while (cursor < buf.length) {
        if (remainingFileBytes > 0) {
          const take = Math.min(remainingFileBytes, buf.length - cursor);
          const slice = buf.subarray(cursor, cursor + take);
          cursor += take;
          remainingFileBytes -= take;
          if (currentFileStream) {
            if (!currentFileStream.write(slice)) {
              await new Promise((r) => currentFileStream.once('drain', r));
            }
          } else if (specialEntryType) {
            specialChunks.push(slice);
          }
          if (remainingFileBytes === 0) {
            await finalizeCurrentWrite();
          }
          continue;
        }

        if (remainingPadding > 0) {
          const skip = Math.min(remainingPadding, buf.length - cursor);
          cursor += skip;
          remainingPadding -= skip;
          continue;
        }

        if (buf.length - cursor < 512) {
          break;
        }

        const header = buf.subarray(cursor, cursor + 512);
        cursor += 512;

        // End of archive (zero block)
        if (header.every((b) => b === 0)) {
          continue;
        }

        const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
        const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
        const size = parseOctal(header, 124, 136);
        const typeFlag = String.fromCharCode(header[156] || 0);

        let entryName = nextPaxPath || nextLongName || (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
        nextPaxPath = null;
        nextLongName = null;

        remainingPadding = (512 - (size % 512)) % 512;

        if (typeFlag === 'x' || typeFlag === 'L') {
          specialEntryType = typeFlag;
          specialChunks = [];
          remainingFileBytes = size;
          continue;
        }

        if (typeFlag === 'g' || typeFlag === 'V') {
          remainingFileBytes = size;
          continue;
        }

        const destPath = resolveSafeDestPath(resolvedDest, entryName);
        if (!destPath) {
          remainingFileBytes = size;
          continue;
        }

        if (typeFlag === '5' || entryName.endsWith('/')) {
          await fsp.mkdir(destPath, { recursive: true });
          remainingFileBytes = size;
          continue;
        }

        if (typeFlag === '0' || typeFlag === '\0') {
          await fsp.mkdir(path.dirname(destPath), { recursive: true });
          currentFileStream = fs.createWriteStream(destPath);
          remainingFileBytes = size;
          extractedFiles.push(destPath);
          if (size === 0) {
            await finalizeCurrentWrite();
          }
          continue;
        }

        // Skip symlinks/hardlinks or other unsupported types safely without failing
        remainingFileBytes = size;
      }

      leftover = cursor < buf.length ? Buffer.from(buf.subarray(cursor)) : Buffer.alloc(0);
    }

    await finalizeCurrentWrite();
    return extractedFiles;
  } catch (err) {
    if (currentFileStream) {
      try { currentFileStream.destroy(); } catch {}
    }
    throw err;
  }
}

module.exports = {
  extractTarGz,
};
