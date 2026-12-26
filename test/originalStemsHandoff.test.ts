import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const {
  resolveOriginalStems,
  writeOriginalStemsMeta,
  exportOriginalStemsToDir,
} = require('../electron/lib/originalStemsHelper.cjs');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeWav(filePath: string, bytes = 2048): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 1));
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Original stems handoff (QA -> Timing -> Mixing -> SE Export)', () => {
  it('resolves separated QA stems from epDir/Тайминг/stems and reads metadata modelId without Electron app', async () => {
    const rootDir = makeTempDir('adm_stems_root_');
    const epDir = path.join(rootDir, 'Episode_9');
    const stemsDir = path.join(epDir, 'Тайминг', 'stems');
    const vocalsPath = writeFakeWav(path.join(stemsDir, 'original_vocals.wav'));
    const instPath = writeFakeWav(path.join(stemsDir, 'original_instrumental.wav'));

    await writeOriginalStemsMeta(stemsDir, {
      modelId: 'uvr_mdx_voc_ft',
      source: 'qa',
      hasVocals: true,
      hasInstrumental: true,
    });

    const resolved = resolveOriginalStems({
      epDir,
      episode: { id: 'ep-9', number: 9, projectId: 'p-1' },
      projectsData: [{ id: 'p-1', title: 'Test Show' }],
      baseDir: rootDir,
    });

    expect(resolved.hasStems).toBe(true);
    expect(resolved.vocalsPath).toBe(vocalsPath);
    expect(resolved.instrumentalPath).toBe(instPath);
    expect(resolved.modelId).toBe('uvr_mdx_voc_ft');
    expect(resolved.source).toBe('qa');
  });

  it('prefers explicit stems and falls back to manifest.sourceFiles and workingDir', () => {
    const rootDir = makeTempDir('adm_stems_prio_');
    const explicitVocals = writeFakeWav(path.join(rootDir, 'explicit', 'v.wav'));
    const manifestInst = writeFakeWav(path.join(rootDir, 'manifest', 'original_instrumental.wav'));
    const fallbackVocals = writeFakeWav(path.join(rootDir, 'ep', 'Тайминг', 'stems', 'original_vocals.wav'));

    const resolved = resolveOriginalStems({
      epDir: path.join(rootDir, 'ep'),
      explicitStems: { vocalsPath: explicitVocals, modelId: 'htdemucs' },
      manifest: {
        sourceFiles: {
          originalInstrumental: { path: manifestInst },
        },
      },
    });

    expect(resolved.hasStems).toBe(true);
    expect(resolved.vocalsPath).toBe(explicitVocals);
    expect(resolved.vocalsPath).not.toBe(fallbackVocals);
    expect(resolved.instrumentalPath).toBe(manifestInst);
    expect(resolved.modelId).toBe('htdemucs');
  });

  it('exports both stems with canonical SE filenames (WAV) and avoids overwriting self', async () => {
    const rootDir = makeTempDir('adm_stems_export_');
    const vocalsSrc = writeFakeWav(path.join(rootDir, 'src', 'original_vocals.wav'), 4096);
    const instSrc = writeFakeWav(path.join(rootDir, 'src', 'original_instrumental.wav'), 3072);
    const outDir = path.join(rootDir, 'out_se');

    const exported = await exportOriginalStemsToDir({
      vocalsPath: vocalsSrc,
      instrumentalPath: instSrc,
      targetDir: outDir,
      baseVideoName: 'Show_9',
      format: 'wav',
    });

    expect(exported).toHaveLength(2);
    expect(exported[0].name).toBe('Show_9_[00_Голоса_оригинала_Vocals].wav');
    expect(exported[1].name).toBe('Show_9_[00_Фон_оригинала_ME].wav');
    expect(fs.statSync(exported[0].path).size).toBe(4096);
    expect(fs.statSync(exported[1].path).size).toBe(3072);
  });

  it('copies stems cleanly into 00_исходные and workingDir root when forMixing=true', async () => {
    const rootDir = makeTempDir('adm_stems_mix_');
    const vocalsSrc = writeFakeWav(path.join(rootDir, 'qa_stems', 'original_vocals.wav'), 2500);
    const instSrc = writeFakeWav(path.join(rootDir, 'qa_stems', 'original_instrumental.wav'), 2600);
    const mixingDir = path.join(rootDir, 'mixing');

    const exported = await exportOriginalStemsToDir({
      vocalsPath: vocalsSrc,
      instrumentalPath: instSrc,
      targetDir: mixingDir,
      forMixing: true,
    });

    expect(exported).toHaveLength(2);
    expect(fs.existsSync(path.join(mixingDir, '00_исходные', 'original_vocals.wav'))).toBe(true);
    expect(fs.existsSync(path.join(mixingDir, '00_исходные', 'original_instrumental.wav'))).toBe(true);
    expect(fs.existsSync(path.join(mixingDir, 'original_vocals.wav'))).toBe(true);
    expect(fs.existsSync(path.join(mixingDir, 'original_instrumental.wav'))).toBe(true);
  });

  it('ExportService does not reference undefined electron app and wires originalStemsHelper across QA/Timing/Mixing', () => {
    const exportServiceSrc = fs.readFileSync(path.resolve('electron/services/ExportService.cjs'), 'utf8');
    expect(exportServiceSrc).not.toMatch(/app\?\.getPath/);
    expect(exportServiceSrc).toContain('resolveOriginalStems');
    expect(exportServiceSrc).toContain('exportOriginalStemsToDir');

    const exportControllerSrc = fs.readFileSync(path.resolve('electron/handlers/ExportController.cjs'), 'utf8');
    expect(exportControllerSrc).toContain("timing-discover-original-stems");
    expect(exportControllerSrc).toContain('exportOriginalStemsToDir');

    const mixingServiceSrc = fs.readFileSync(path.resolve('electron/services/MixingPipelineService.cjs'), 'utf8');
    expect(mixingServiceSrc).toContain('resolveOriginalStems');
    expect(mixingServiceSrc).toContain('exportOriginalStemsToDir');
  });
});
