import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

describe('GitHub Actions macOS Release Resilience', () => {
  it('parses release.yml and routes macOS desktop builds to Intel pool with Apple Silicon fallback', () => {
    const releasePath = path.resolve('.github/workflows/release.yml');
    const raw = fs.readFileSync(releasePath, 'utf8');
    const doc = yaml.load(raw) as any;

    expect(doc).toBeTruthy();
    expect(doc.jobs).toBeTruthy();

    // workflow_dispatch exposes macos_runner choice
    const dispatchInputs = doc.on?.workflow_dispatch?.inputs;
    expect(dispatchInputs?.macos_runner?.default).toBe('auto');
    expect(dispatchInputs?.macos_runner?.options).toContain('macos-15-intel');
    expect(dispatchInputs?.macos_runner?.options).toContain('macos-15');

    // build_ai_env pins Apple Silicon to macos-15 rather than bleeding-edge macos-latest
    const aiEnvPlatforms = doc.jobs.build_ai_env?.strategy?.matrix?.platform || [];
    const macArmAi = aiEnvPlatforms.find((p: any) => p.tag === 'macos_arm64');
    expect(macArmAi).toBeTruthy();
    expect(macArmAi.os).toBe('macos-15');

    // build_binaries no longer depends on macos-latest ARM64 queue
    const desktopPlatforms = doc.jobs.build_binaries?.strategy?.matrix?.platform || [];
    expect(desktopPlatforms.some((p: any) => String(p.os).includes('macos'))).toBe(false);

    // Primary macOS job defaults to macos-15-intel (immune to macOS arm64 capacity outage)
    const primary = doc.jobs.build_macos_primary;
    expect(primary).toBeTruthy();
    expect(primary['runs-on']).toContain('macos-15-intel');

    // Fallback macOS job automatically runs on failure of primary
    const fallback = doc.jobs.build_macos_fallback;
    expect(fallback).toBeTruthy();
    expect(fallback.needs).toEqual(['prepare_release', 'build_macos_primary']);
    expect(fallback.if).toContain("needs.build_macos_primary.result == 'failure'");
    expect(fallback.if).toContain('!cancelled()');
    expect(fallback['runs-on']).toContain('macos-15');
  });

  it('parses composite build-macos-desktop action cleanly with bash shells and x64+arm64 packaging', () => {
    const actionPath = path.resolve('.github/actions/build-macos-desktop/action.yml');
    const raw = fs.readFileSync(actionPath, 'utf8');
    const action = yaml.load(raw) as any;

    expect(action?.runs?.using).toBe('composite');
    const steps: any[] = action?.runs?.steps || [];
    expect(steps.length).toBeGreaterThanOrEqual(8);

    for (const step of steps) {
      if (step.run) {
        expect(step.shell, `Composite step "${step.name}" must define shell`).toBe('bash');
      }
    }

    const ebStep = steps.find((s) => String(s.run || '').includes('electron-builder'));
    expect(ebStep).toBeTruthy();
    expect(ebStep.run).toContain('--mac --x64 --arm64');
  });

  it('supports universal (x86_64 + arm64) FFmpeg/FFprobe creation via lipo on darwin', () => {
    const scriptPath = path.resolve('scripts/download-ffmpeg.js');
    const content = fs.readFileSync(scriptPath, 'utf8');
    expect(content).toContain('darwin-x64');
    expect(content).toContain('darwin-arm64');
    expect(content).toContain("'lipo'");
    expect(content).toContain('isUniversalMachO');
  });

  it('skips host brew/apt installs during portable CI AI_env builds', () => {
    const releasePath = path.resolve('.github/workflows/release.yml');
    const doc = yaml.load(fs.readFileSync(releasePath, 'utf8')) as any;
    const aiSteps: any[] = doc.jobs?.build_ai_env?.steps || [];
    const buildSteps = aiSteps.filter((s) => String(s.run || '').includes('build-ai-env.py'));
    expect(buildSteps.length).toBeGreaterThanOrEqual(3);
    for (const s of buildSteps) {
      expect(s.run).toContain('--skip-system-deps');
    }

    const scriptContent = fs.readFileSync(path.resolve('scripts/build-ai-env.py'), 'utf8');
    expect(scriptContent).toContain('is_ci_env');
    expect(scriptContent).toContain('HOMEBREW_NO_AUTO_UPDATE');
  });
});
