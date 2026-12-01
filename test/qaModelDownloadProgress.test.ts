import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import Module, { createRequire } from 'node:module';
import { qaActingService } from '../src/services/qaActingService';
import { ipcRenderer } from '../src/lib/ipc';

const require = createRequire(import.meta.url);

function loadQAActingServiceWithMock(): any {
  const origLoad = (Module as any)._load;
  const fakeApp = {
    getPath: (name: string) => path.join(os.tmpdir(), `adm-qa-test-${name}`),
    getAppPath: () => process.cwd(),
  };
  const fakeLog = {
    info: () => {},
    warn: () => {},
    error: () => {},
  };

  (Module as any)._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'electron') {
      return { app: fakeApp };
    }
    if (request === 'electron-log') return fakeLog;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = path.resolve(process.cwd(), 'electron/services/QAActingAnalysisService.cjs');
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    (Module as any)._load = origLoad;
  }
}

describe('QA Model Download & Progress Pipeline', () => {
  describe('qaActingService listeners (subscribeProgress & subscribeLogs)', () => {
    let originalOn: any;

    beforeEach(() => {
      originalOn = ipcRenderer.on;
    });

    afterEach(() => {
      ipcRenderer.on = originalOn;
    });

    it('subscribeProgress handles single-argument payloads from preload.cjs without getting stuck at 0%', () => {
      let registeredHandler: ((...args: any[]) => void) | null = null;
      ipcRenderer.on = vi.fn((channel: string, callback: (...args: any[]) => void) => {
        if (channel === 'qa-acting-progress') {
          registeredHandler = callback;
        }
        return () => {
          registeredHandler = null;
        };
      }) as any;

      const received: any[] = [];
      const unsub = qaActingService.subscribeProgress((p) => {
        received.push(p);
      });

      expect(registeredHandler).not.toBeNull();

      // In electron/preload.cjs: contextBridge passes only (payload) to the callback:
      registeredHandler!({ stage: 'models', percent: 25, message: 'Загрузка Whisper Small 25% (4.2 МБ/с)' });
      registeredHandler!({ stage: 'models', percent: 60, message: 'Загрузка Wav2Vec2 60% (5.1 МБ/с)' });

      expect(received).toHaveLength(2);
      expect(received[0].percent).toBe(25);
      expect(received[0].message).toContain('4.2 МБ/с');
      expect(received[1].percent).toBe(60);

      // Unsubscribe cleanup
      unsub();
      expect(registeredHandler).toBeNull();
    });

    it('subscribeProgress handles two-argument (event, data) payloads from raw Electron ipcRenderer', () => {
      let registeredHandler: ((...args: any[]) => void) | null = null;
      ipcRenderer.on = vi.fn((channel: string, callback: (...args: any[]) => void) => {
        if (channel === 'qa-acting-progress') {
          registeredHandler = callback;
        }
        return () => {};
      }) as any;

      const received: any[] = [];
      qaActingService.subscribeProgress((p) => {
        received.push(p);
      });

      // Raw electron event + data
      const mockEvent = { sender: {} };
      registeredHandler!(mockEvent, { stage: 'models', percent: 99, message: 'Завершение скачивания' });

      expect(received).toHaveLength(1);
      expect(received[0].percent).toBe(99);
      expect(received[0].message).toBe('Завершение скачивания');
    });

    it('subscribeLogs receives streaming console logs with single or double args', () => {
      let registeredLogHandler: ((...args: any[]) => void) | null = null;
      ipcRenderer.on = vi.fn((channel: string, callback: (...args: any[]) => void) => {
        if (channel === 'qa-acting-log') {
          registeredLogHandler = callback;
        }
        return () => {};
      }) as any;

      const receivedLogs: any[] = [];
      qaActingService.subscribeLogs((logEntry) => {
        receivedLogs.push(logEntry);
      });

      // 1-arg delivery
      registeredLogHandler!({
        timestamp: new Date().toISOString(),
        message: 'openai/whisper-small: скачано 3/3 файлов',
        level: 'info',
      });

      // 2-arg delivery
      registeredLogHandler!({}, {
        timestamp: new Date().toISOString(),
        message: 'Предупреждение: скорость снизилась',
        level: 'warn',
      });

      expect(receivedLogs).toHaveLength(2);
      expect(receivedLogs[0].message).toContain('whisper-small');
      expect(receivedLogs[1].level).toBe('warn');
    });
  });

  describe('QAActingAnalysisService (Electron Backend)', () => {
    let service: any;

    beforeEach(() => {
      service = loadQAActingServiceWithMock();
    });

    it('initial download state is idle and safe', () => {
      const state = service.getActiveDownloadState();
      expect(state).toBeDefined();
      expect(state.isDownloading).toBe(false);
      expect(state.percent).toBe(0);
      expect(Array.isArray(state.recentLogs)).toBe(true);
    });

    it('cancelModelDownload gracefully handles case when no download is active', () => {
      const res = service.cancelModelDownload();
      expect(res.success).toBe(false);
      expect(res.message).toBe('Нет активной загрузки');
    });

    it('cancelModelDownload aborts active AbortController and records warn log', () => {
      // Simulate an active download controller
      const controller = new AbortController();
      let aborted = false;
      controller.signal.addEventListener('abort', () => {
        aborted = true;
      });

      service._activeDownloadController = controller;
      service._activeDownloadState = {
        isDownloading: true,
        percent: 45,
        message: 'Скачивание модели 45%...',
        profile: 'full_acting',
        recentLogs: [{ timestamp: new Date().toISOString(), message: 'Скачивание...', level: 'info' }],
      };

      const res = service.cancelModelDownload();
      expect(res.success).toBe(true);
      expect(res.cancelled).toBe(true);
      expect(aborted).toBe(true);
      expect(service._activeDownloadController).toBeNull();

      const nextState = service.getActiveDownloadState();
      expect(nextState.isDownloading).toBe(false);
      expect(nextState.message).toContain('отменена');
      expect(nextState.recentLogs.some((l: any) => l.message.includes('отменена'))).toBe(true);
    });
  });

  describe('RUAccent Cache & Timeout Configuration', () => {
    it('detects RUAccent in HuggingFace cache independently of python module import', async () => {
      const { spawnSync } = await import('node:child_process');
      const pyCode = `
import tempfile, os, sys
from pathlib import Path
tmp = tempfile.mkdtemp()
os.environ['HF_HOME'] = tmp
m_dir = Path(tmp) / 'hub' / 'models--ruaccent--turbo3.1' / 'snapshots' / 'abc'
m_dir.mkdir(parents=True)
(m_dir / 'model.onnx').write_text('fake')
sys.path.insert(0, 'electron/sidecars')
import qa_acting_analyzer
print('CACHED:' + str(qa_acting_analyzer._ruaccent_cached()))
`;
      const res = spawnSync('python3', ['-c', pyCode], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('CACHED:True');
    });

    it('ipcSafe has extended 7200000ms timeout for qa-acting-download-models to prevent false HANG warnings', async () => {
      const fs = await import('node:fs');
      const ipcSafeCode = fs.readFileSync('src/lib/ipcSafe.ts', 'utf8');
      expect(ipcSafeCode).toContain("'qa-acting-download-models': 7200000");
    });

    it('BridgeTqdm supports format_dict, set_description_str, set_postfix_str, locks, and iteration without AttributeError', async () => {
      const { spawnSync } = await import('node:child_process');
      const pyCode = `
import tempfile, os, sys, types
from pathlib import Path

tmp = tempfile.mkdtemp()
os.environ['HF_HOME'] = tmp
os.environ['ADM_AI_MODELS_DISABLE_MIRROR'] = '1'

fake_hf = types.ModuleType('huggingface_hub')
def fake_snapshot_download(repo_id=None, local_dir=None, tqdm_class=None, **kwargs):
    assert tqdm_class is not None, 'tqdm_class must be passed'
    lock = tqdm_class.get_lock()
    assert lock is not None
    with tqdm_class.external_write_mode():
        pass

    items = list(tqdm_class(['a', 'b'], desc='Fetching 2 files', total=2))
    assert items == ['a', 'b']

    tp = tqdm_class(desc='Downloading', total=10485760, unit='B', unit_scale=True, name='hf_xet')
    assert bool(tp) is True
    tp.update(5242880)
    rate = tp.format_dict.get('rate')
    tp.set_postfix_str(tp.format_sizeof(rate or 0, suffix='B/s'), refresh=False)
    tp.set_description_str('Download complete')
    tp.set_description('Download complete', refresh=True)
    tp.set_postfix(speed='10MB/s', refresh=False)
    tp.refresh()
    tp.close()

    if local_dir:
        Path(local_dir).mkdir(parents=True, exist_ok=True)
        (Path(local_dir) / 'hyperparams.yaml').write_text('ok')
    else:
        snap = Path(tmp) / 'hub' / ('models--' + repo_id.replace('/', '--')) / 'snapshots' / 'rev1'
        snap.mkdir(parents=True, exist_ok=True)
        (snap / 'config.json').write_text('{}')
        (snap / 'model.safetensors').write_text('weights')
        (snap / 'model.onnx').write_text('onnx')

fake_hf.snapshot_download = fake_snapshot_download
sys.modules['huggingface_hub'] = fake_hf

fake_ruaccent = types.ModuleType('ruaccent')
class FakeRUAccent:
    def load(self, **kwargs):
        pass
fake_ruaccent.RUAccent = FakeRUAccent
sys.modules['ruaccent'] = fake_ruaccent

sys.path.insert(0, 'electron/sidecars')
import qa_acting_analyzer
qa_acting_analyzer.cmd_download_models('fast_diction')
print('BRIDGE_OK')
`;
      const res = spawnSync('python3', ['-c', pyCode], { encoding: 'utf8' });
      if (res.status !== 0) {
        throw new Error(`Python exited ${res.status}: ${res.stderr}\n${res.stdout}`);
      }
      expect(res.stdout).toContain('BRIDGE_OK');
    }, 30000);
  });
});
