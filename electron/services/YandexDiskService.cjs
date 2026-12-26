const axios = require('axios');
const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const log = require('electron-log');

class YandexDiskService {
  constructor(clientId, clientSecret, redirectUri) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.redirectUri = redirectUri;
    this.baseUrl = 'https://cloud-api.yandex.net/v1/disk/resources';
  }

  getAuthUrl() {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
    });
    return `https://oauth.yandex.ru/authorize?${params.toString()}`;
  }

  async exchangeCodeForToken(code) {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code: code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });

    try {
      const response = await axios.post('https://oauth.yandex.ru/token', params.toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      });
      return response.data;
    } catch (error) {
      log.error('YandexDisk: Failed to exchange code for token', error.response?.data || error.message);
      throw error;
    }
  }

  async getFileMeta(token, remotePath) {
    try {
      log.info(`YandexDisk: Fetching meta for ${remotePath}`);
      const response = await axios.get(this.baseUrl, {
        params: { path: remotePath },
        headers: { Authorization: `OAuth ${token}` },
        timeout: 15000,
      });
      log.info(`YandexDisk: Successfully fetched meta for ${remotePath}`);
      return response.data;
    } catch (error) {
      if (error.response?.status === 404) {
        log.info(`YandexDisk: Resource not found (404) at ${remotePath}`);
        return null;
      }
      log.error(`YandexDisk: Failed to get file meta for ${remotePath}`, error.response?.data || error.message);
      throw error;
    }
  }

  async ensureFolder(token, remotePath) {
    let basePath = '';
    let foldersToCreate = [];

    log.info(`YandexDisk: Ensuring folder exists at ${remotePath}`);
    if (remotePath.startsWith('app:/')) {
      basePath = 'app:/';
      foldersToCreate = remotePath.replace('app:/', '').split('/').filter(Boolean);
    } else if (remotePath.startsWith('disk:/')) {
      basePath = 'disk:/';
      foldersToCreate = remotePath.replace('disk:/', '').split('/').filter(Boolean);
    } else {
      foldersToCreate = remotePath.split('/').filter(Boolean);
      // Optional: prefix with / if it was just implicit relative path, but let's stick to base
      basePath = '/';
    }

    let currentPath = basePath === '/' ? '' : basePath;
    
    for (const part of foldersToCreate) {
      if (currentPath && !currentPath.endsWith('/')) {
        currentPath += '/' + part;
      } else {
        currentPath += part;
      }
      
      try {
        log.info(`YandexDisk: Attempting to create folder part: ${currentPath}`);
        await axios.put(this.baseUrl, null, {
          params: { path: currentPath },
          headers: { Authorization: `OAuth ${token}` },
          timeout: 15000,
        });
        log.info(`YandexDisk: Successfully created folder ${currentPath}`);
      } catch (error) {
        if (error.response?.status !== 409) { // 409 means folder already exists
          log.error(`YandexDisk: Failed to create folder ${currentPath}:`, error.response?.data || error.message);
          throw error;
        } else {
          log.info(`YandexDisk: Folder ${currentPath} already exists.`);
        }
      }
    }
  }

  async listFolder(token, remotePath) {
    try {
      const response = await axios.get(this.baseUrl, {
        params: { path: remotePath, limit: 1000 },
        headers: { Authorization: `OAuth ${token}` },
        timeout: 20000,
      });
      return Array.isArray(response.data?._embedded?.items) ? response.data._embedded.items : [];
    } catch (error) {
      if (error.response?.status === 404) {
        return [];
      }
      log.error(`YandexDisk: Failed to list folder ${remotePath}`, error.response?.data || error.message);
      throw error;
    }
  }

  async cleanFolderExcept(token, remoteFolder, allowedFileNames = []) {
    await this.ensureFolder(token, remoteFolder);
    const items = await this.listFolder(token, remoteFolder);
    const allowedSet = new Set((allowedFileNames || []).map(name => String(name)));
    const deleted = [];
    for (const item of items) {
      if (!item || !item.name) continue;
      if (!allowedSet.has(item.name)) {
        const itemPath = item.path || `${remoteFolder.replace(/\/+$/, '')}/${item.name}`;
        try {
          await this.deleteResource(token, itemPath, true);
          deleted.push(item.name);
        } catch (err) {
          if (err.response?.status !== 404) {
            log.warn(`YandexDisk: Could not delete stale item ${itemPath}:`, err.response?.data || err.message);
          }
        }
      }
    }
    return deleted;
  }

  async publishAndGetPublicUrl(token, remotePath, retries = 5) {
    const pubData = await this.publishResource(token, remotePath);
    if (pubData && pubData.public_url) {
      return { publicUrl: pubData.public_url, meta: pubData };
    }

    for (let attempt = 0; attempt < retries; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      const meta = await this.getFileMeta(token, remotePath);
      if (meta && meta.public_url) {
        return { publicUrl: meta.public_url, meta };
      }
    }

    throw new Error('Яндекс.Диск не вернул публичную ссылку после публикации папки');
  }

  async uploadFile(token, localPath, remotePath, options = {}) {
    const stat = await fs.stat(localPath);
    const totalBytes = stat.size || 0;
    const onUploadProgress = typeof options.onUploadProgress === 'function' ? options.onUploadProgress : null;
    const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : 0;
    const stallTimeoutMs = options.stallTimeoutMs !== undefined ? options.stallTimeoutMs : 180000;
    const maxRetries = options.retries !== undefined ? Math.max(0, Number(options.retries) || 0) : 2;

    const isRetryableError = (err, stalledByWatchdog) => {
      if (options.signal?.aborted) return false;
      if (stalledByWatchdog) return true;
      const code = err?.code || '';
      if (['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code)) {
        return true;
      }
      const status = err?.response?.status;
      if (status && [408, 429, 500, 502, 503, 504].includes(status)) {
        return true;
      }
      return /timeout|socket hang up|network error/i.test(String(err?.message || ''));
    };

    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let readStream = null;
      let stallTimer = null;
      let stalledByWatchdog = false;
      const attemptController = new AbortController();

      const onExternalAbort = () => {
        attemptController.abort(options.signal?.reason);
      };
      if (options.signal) {
        if (options.signal.aborted) {
          throw options.signal.reason || new Error('Upload cancelled');
        }
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      const resetStallTimer = () => {
        if (stallTimer) clearTimeout(stallTimer);
        if (stallTimeoutMs > 0) {
          stallTimer = setTimeout(() => {
            stalledByWatchdog = true;
            const msg = `Загрузка зависла (нет прогресса ${Math.round(stallTimeoutMs / 1000)} сек): ${path.basename(localPath)}`;
            attemptController.abort(new Error(msg));
            if (readStream && !readStream.destroyed) {
              readStream.destroy(new Error(msg));
            }
          }, stallTimeoutMs);
        }
      };

      try {
        if (attempt > 0) {
          const delayMs = Math.min(15000, 2000 * attempt);
          log.warn(`YandexDisk: Retrying upload (${attempt}/${maxRetries}) for ${remotePath} in ${delayMs}ms...`);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (options.signal?.aborted) {
            throw options.signal.reason || new Error('Upload cancelled');
          }
        }

        log.info(`YandexDisk: Requesting upload URL for ${remotePath} (attempt ${attempt + 1}/${maxRetries + 1})`);
        // 1. Get fresh upload URL for each attempt
        const { data } = await axios.get(`${this.baseUrl}/upload`, {
          params: { path: remotePath, overwrite: true },
          headers: { Authorization: `OAuth ${token}` },
          timeout: 30000,
          signal: attemptController.signal,
        });

        log.info(`YandexDisk: Upload URL received, starting upload of ${localPath} (${totalBytes} bytes)`);
        // 2. Upload file with streaming byte progress and stall watchdog
        readStream = fsSync.createReadStream(localPath);
        let uploadedBytes = 0;
        let lastReportAt = 0;

        if (onUploadProgress) {
          onUploadProgress(0, totalBytes);
        }

        resetStallTimer();
        readStream.on('data', (chunk) => {
          uploadedBytes += chunk.length;
          resetStallTimer();
          if (onUploadProgress) {
            const now = Date.now();
            if (now - lastReportAt >= 200) {
              lastReportAt = now;
              onUploadProgress(Math.min(uploadedBytes, totalBytes), totalBytes);
            }
          }
        });
        readStream.on('end', () => {
          // Keep watchdog alive while Yandex.Disk finalizes large uploads server-side
          resetStallTimer();
        });

        await axios.put(data.href, readStream, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': totalBytes
          },
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
          timeout: timeoutMs,
          signal: attemptController.signal,
        });

        if (onUploadProgress) {
          onUploadProgress(totalBytes, totalBytes);
        }

        log.info(`YandexDisk: Successfully uploaded ${localPath} to ${remotePath}`);
        return true;
      } catch (error) {
        lastError = stalledByWatchdog
          ? new Error(`Таймаут неактивности при загрузке ${path.basename(localPath)} (нет передачи ${Math.round(stallTimeoutMs / 1000)} сек)`)
          : error;
        log.error(
          `YandexDisk: Failed to upload ${localPath} to ${remotePath} (attempt ${attempt + 1}/${maxRetries + 1})`,
          error.response?.data || lastError.message
        );
        if (attempt >= maxRetries || !isRetryableError(error, stalledByWatchdog)) {
          throw lastError;
        }
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
        if (readStream && !readStream.destroyed) {
          readStream.destroy();
        }
        if (options.signal) {
          options.signal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    throw lastError || new Error(`Failed to upload ${localPath}`);
  }

  async downloadFile(token, remotePath, localPath) {
    try {
      // 1. Get download URL
      const { data } = await axios.get(`${this.baseUrl}/download`, {
        params: { path: remotePath },
        headers: { Authorization: `OAuth ${token}` },
        timeout: 15000,
      });

      // 2. Download file
      const response = await axios.get(data.href, { responseType: 'arraybuffer', timeout: 30000 });
      await fs.writeFile(localPath, response.data);

      return true;
    } catch (error) {
      log.error(`YandexDisk: Failed to download ${remotePath} to ${localPath}`, error.response?.data || error.message);
      throw error;
    }
  }
  async getDiskInfo(token) {
    try {
      const response = await axios.get('https://cloud-api.yandex.net/v1/disk/', {
        headers: { Authorization: `OAuth ${token}` }
      });
      return response.data;
    } catch (error) {
      log.error('YandexDisk: Failed to get disk info', error.response?.data || error.message);
      throw error;
    }
  }

  async getFlatFilesList(token, limit = 20, offset = 0, media_type = null) {
    try {
      const params = { limit, offset };
      if (media_type) params.media_type = media_type;

      const response = await axios.get(`${this.baseUrl}/files`, {
        params,
        headers: { Authorization: `OAuth ${token}` }
      });
      return response.data;
    } catch (error) {
      log.error('YandexDisk: Failed to get flat files list', error.response?.data || error.message);
      throw error;
    }
  }

  async copyResource(token, from, toPath, overwrite = false) {
    try {
      const response = await axios.post(`${this.baseUrl}/copy`, null, {
        params: { from, path: toPath, overwrite },
        headers: { Authorization: `OAuth ${token}` }
      });
      return response.data;
    } catch (error) {
      log.error(`YandexDisk: Failed to copy resource from ${from} to ${toPath}`, error.response?.data || error.message);
      throw error;
    }
  }

  async moveResource(token, from, toPath, overwrite = false) {
    try {
      const response = await axios.post(`${this.baseUrl}/move`, null, {
        params: { from, path: toPath, overwrite },
        headers: { Authorization: `OAuth ${token}` }
      });
      return response.data;
    } catch (error) {
      log.error(`YandexDisk: Failed to move resource from ${from} to ${toPath}`, error.response?.data || error.message);
      throw error;
    }
  }

  async deleteResource(token, remotePath, permanently = false) {
    try {
      const response = await axios.delete(this.baseUrl, {
        params: { path: remotePath, permanently },
        headers: { Authorization: `OAuth ${token}` }
      });
      // 204 No Content for success without body, 202 Accepted for async
      return response.status === 202 ? response.data : true;
    } catch (error) {
      log.error(`YandexDisk: Failed to delete resource at ${remotePath}`, error.response?.data || error.message);
      throw error;
    }
  }

  async createFolder(token, remotePath) {
    try {
      const response = await axios.put(this.baseUrl, null, {
        params: { path: remotePath },
        headers: { Authorization: `OAuth ${token}` }
      });
      return response.data;
    } catch (error) {
       if (error.response?.status === 409) return null; // already exists
       log.error(`YandexDisk: Failed to create folder ${remotePath}`, error.response?.data || error.message);
       throw error;
    }
  }

  async publishResource(token, remotePath) {
    try {
      log.info(`YandexDisk: Attempting to publish resource ${remotePath}`);
      const response = await axios.put(`${this.baseUrl}/publish`, null, {
        params: { path: remotePath },
        headers: { Authorization: `OAuth ${token}` }
      });
      log.info(`YandexDisk: Successfully published resource ${remotePath}`);
      return response.data;
    } catch (error) {
      log.error(`YandexDisk: Failed to publish resource ${remotePath}`, error.response?.data || error.message);
      throw error;
    }
  }

  async unpublishResource(token, remotePath) {
    try {
      log.info(`YandexDisk: Attempting to unpublish resource ${remotePath}`);
      const response = await axios.put(`${this.baseUrl}/unpublish`, null, {
        params: { path: remotePath },
        headers: { Authorization: `OAuth ${token}` }
      });
      log.info(`YandexDisk: Successfully unpublished resource ${remotePath}`);
      return response.data;
    } catch (error) {
      log.error(`YandexDisk: Failed to unpublish resource ${remotePath}`, error.response?.data || error.message);
      throw error;
    }
  }

  async getPublicResourceMeta(publicKey, relativePath = null) {
    try {
      const params = { public_key: publicKey };
      if (relativePath) params.path = relativePath;
      
      const response = await axios.get('https://cloud-api.yandex.net/v1/disk/public/resources', {
        params
      });
      return response.data;
    } catch (error) {
      log.error(`YandexDisk: Failed to get public resource meta for ${publicKey}`, error.response?.data || error.message);
      throw error;
    }
  }

  async downloadPublicResource(publicKey, relativePath = null, localPath) {
    try {
      const params = { public_key: publicKey };
      if (relativePath) params.path = relativePath;

      const { data } = await axios.get('https://cloud-api.yandex.net/v1/disk/public/resources/download', {
        params
      });
      
      const response = await axios.get(data.href, { responseType: 'arraybuffer' });
      await fs.writeFile(localPath, response.data);
      return true;
    } catch (error) {
      log.error(`YandexDisk: Failed to download public resource ${publicKey}`, error.response?.data || error.message);
      throw error;
    }
  }

  async savePublicResourceToDisk(token, publicKey, relativePath = null, saveName = null) {
    try {
      const params = { public_key: publicKey };
      if (relativePath) params.path = relativePath;
      if (saveName) params.name = saveName;

      const response = await axios.post('https://cloud-api.yandex.net/v1/disk/public/resources/save-to-disk', null, {
        params,
        headers: { Authorization: `OAuth ${token}` }
      });
      return response.data;
    } catch (error) {
      log.error(`YandexDisk: Failed to save public resource to disk ${publicKey}`, error.response?.data || error.message);
      throw error;
    }
  }
}

module.exports = YandexDiskService;
