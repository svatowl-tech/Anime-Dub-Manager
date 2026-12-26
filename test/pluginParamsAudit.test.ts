import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SafeLoudnessDsp = require('../electron/services/mixing/SafeLoudnessDsp.cjs');

const read = (rel: string) => fs.readFileSync(path.resolve(rel), 'utf8');

describe('Plugin & Neural Parameter Audit Regressions', () => {
  it('keeps electron/services and electron/sidecars audio_ai_processor.py byte-identical', () => {
    const svc = fs.readFileSync(path.resolve('electron/services/audio_ai_processor.py'));
    const sidecar = fs.readFileSync(path.resolve('electron/sidecars/audio_ai_processor.py'));
    expect(svc.equals(sidecar)).toBe(true);
  });

  it('forwards modelId, modelPath, noiseReductionDb, and postFilter in neural IPC handlers', () => {
    const ctrl = read('electron/handlers/MixingController.cjs');
    const denoiseBlock = ctrl.slice(ctrl.indexOf("neural-process-denoise"), ctrl.indexOf("neural-process-dereverb"));
    expect(denoiseBlock).toContain('modelPath');
    expect(denoiseBlock).toContain('modelId');
    expect(denoiseBlock).toContain('noiseReductionDb');
    expect(denoiseBlock).toContain('postFilter');

    const dereverbBlock = ctrl.slice(ctrl.indexOf("neural-process-dereverb"), ctrl.indexOf("neural-process-separation"));
    expect(dereverbBlock).toContain('modelPath');
    expect(dereverbBlock).toContain('modelId');

    const sepBlock = ctrl.slice(ctrl.indexOf("neural-process-separation"), ctrl.indexOf("neural-process-pedalboard"));
    expect(sepBlock).toContain('modelPath');
    expect(sepBlock).toContain('modelId');
  });

  it('gates Airwindows parameters by mode in both AudioNeuralService and Python sidecar', () => {
    const neuralSvc = read('electron/services/AudioNeuralService.cjs');
    expect(neuralSvc).toContain('enableRestore');
    expect(neuralSvc).toContain('enableSaturate');
    expect(neuralSvc).toContain('const densityVal = enableSaturate ?');
    expect(neuralSvc).toContain('const deessVal = enableRestore ?');

    const py = read('electron/services/audio_ai_processor.py');
    expect(py).toContain('preferred_keys_by_plugin');
    expect(py).toContain('excluded_param_tokens');
    expect(py).toContain('if enable_restore and pop_intensity > 0.05:');
    expect(py).toContain('if enable_restore and deess_intensity > 0.05:');
    expect(py).toContain('if enable_restore and slew_intensity > 0.05:');
    expect(py).toContain('if enable_saturate and density_drive > 0.05:');
  });

  it('removes falsy-zero bugs (or default) for numeric args in Python sidecar', () => {
    const py = read('electron/services/audio_ai_processor.py');
    expect(py).not.toMatch(/getattr\(args,\s*['"]reverb_reduction['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]noise_reduction_db['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]sensitivity['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]wet_dry_blend['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]air_boost['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]saturation['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]clarity['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]match_intensity['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]sub_bass_cutoff['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]air_limit_db['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]smoothness['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]min_time_stretch['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]max_time_stretch['"][^)]*\)\s*or\s*/);
    expect(py).not.toMatch(/getattr\(args,\s*['"]max_drift_ms['"][^)]*\)\s*or\s*/);
  });

  it('uses monotonic tail dereverb in DeepFilterNet, shifts in MDX-Net ONNX, and TextGrid parsing in MFA', () => {
    const py = read('electron/services/audio_ai_processor.py');
    expect(py).toContain('import re');
    expect(py).not.toContain('enhanced_audio * decay + audio_data * (1.0 - decay) * 0.10');
    expect(py).toContain('tail_ratio = np.clip((env_slow - env_fast)');
    expect(py).toContain('for shift_idx in range(shifts_count):');
    expect(py).toContain('"engine": "mfa_textgrid"');
  });

  it('fixes dry/wet amix normalize=0, level=disabled, instBlend on instrumental, and deesser continuity across live & modular files', () => {
    for (const file of [
      'electron/services/MixingPipelineService.cjs',
      'electron/services/mixing/MixingVoiceCleanExecutors.cjs',
      'electron/services/mixing/MixingVocalDspExecutors.cjs',
    ]) {
      const content = read(file);
      // Every dry/wet amix must include normalize=0 so wet/dry blending never halves volume by -6 dB
      expect(content, `${file} should not contain amix without normalize=0`).not.toMatch(
        /amix=inputs=2:duration=first:dropout_transition=0(?!:normalize=0)/
      );
      expect(content, `${file} should not contain level=true`).not.toContain('level=true');
      expect(content, `${file} should not have discontinuous rawIntensity > 1.0`).not.toContain('rawIntensity > 1.0');
      expect(content, `${file} should not have discontinuous deess > 1.0`).not.toContain('deess > 1.0');
    }

    for (const file of [
      'electron/services/MixingPipelineService.cjs',
      'electron/services/mixing/MixingVoiceCleanExecutors.cjs',
    ]) {
      const content = read(file);
      expect(content).toContain('[orig_inst][to_inst]');
    }
  });

  it('honors frameLenMs, gaussSize, and compress in SafeLoudnessDsp compand leveler', () => {
    const base = SafeLoudnessDsp.buildSafePhraseLevelerFilter({
      stats: { noiseFloorDb: -48, speechRmsDb: -24 },
      maxBoostDb: 10.0,
      frameLenMs: 120,
      gaussSize: 9,
      compress: 4.0,
    });
    const dense = SafeLoudnessDsp.buildSafePhraseLevelerFilter({
      stats: { noiseFloorDb: -48, speechRmsDb: -24 },
      maxBoostDb: 10.0,
      frameLenMs: 420,
      gaussSize: 45,
      compress: 18.0,
    });
    expect(base.meta.engine).toBe('compand');
    expect(dense.meta.engine).toBe('compand');
    expect(base.coreFilter).not.toEqual(dense.coreFilter);
    expect(dense.meta.dynMaxGainDb).toBeGreaterThan(base.meta.dynMaxGainDb);
  });

  it('filters MFA timeStretchRatio averaging by confidenceThreshold & maxDriftMs', () => {
    for (const file of [
      'electron/services/MixingPipelineService.cjs',
      'electron/services/mixing/MixingAlignmentExecutors.cjs',
    ]) {
      const content = read(file);
      expect(content).toContain('const averageRatio = ratioSum / adjustedCount;');
    }
  });

  it('aligns UI targetProfile with studio_neutral and exposes mode / modeType selectors', () => {
    const paramsUi = read('src/components/mixing/MixingStepParams.tsx');
    expect(paramsUi).toContain('value="studio_neutral"');
    expect(paramsUi).not.toContain('value="studio_dub"');
    expect(paramsUi).toContain("paramKey === 'mode' && step.moduleId === 'phrase_norm'");
    expect(paramsUi).toContain("paramKey === 'modeType'");

    const specs = read('src/components/mixing/mixingParamSpecs.ts');
    expect(specs).toContain('frameLenMs:');
    expect(specs).toContain('gaussSize:');
    expect(specs).toContain('compress:');
    expect(specs).toContain('pauseAttenDb:');
  });
});
