import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { execSync } from 'node:child_process';

const require = createRequire(import.meta.url);

function loadVideoEditorService(userDataDir: string) {
  const origLoad = (Module as any)._load;
  const fakeApp = {
    getPath: () => userDataDir,
    getAppPath: () => process.cwd(),
  };
  const fakeLog = {
    info: () => {},
    warn: () => {},
    error: () => {},
  };

  (Module as any)._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'electron') return { app: fakeApp };
    if (request === 'electron-log') return fakeLog;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = path.resolve(process.cwd(), 'electron/services/VideoEditorService.cjs');
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    (Module as any)._load = origLoad;
  }
}

describe('VideoEditorService Timeline & Frame-Accurate Subtitle Sync', () => {
  let tmpDir: string;
  let VideoEditorService: any;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-ve-sync-'));
    VideoEditorService = loadVideoEditorService(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeAss = (dialogues: string[]) =>
    [
      '[Script Info]',
      'Title: Test',
      'ScriptType: v4.00+',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      ...dialogues,
    ].join('\n');

  it('keeps subtitles unshifted when only trimming the end, and removes/clips lines beyond trimEndSec', async () => {
    const subIn = path.join(tmpDir, 'end_trim.ass');
    const subOut = path.join(tmpDir, 'end_trim_out.ass');
    fs.writeFileSync(
      subIn,
      makeAss([
        'Dialogue: 0,0:00:02.00,0:00:05.00,Default,Hero,0,0,0,,Line 1 stays intact',
        'Dialogue: 0,0:00:08.00,0:00:12.00,Default,Hero,0,0,0,,Line 2 gets clipped at 10s',
        'Dialogue: 0,0:00:13.00,0:00:15.00,Default,Hero,0,0,0,,Line 3 removed',
      ]),
      'utf8'
    );

    const plan = VideoEditorService.buildTimelinePlan(20, { trimStartSec: 0, trimEndSec: 10 });
    const stats = await VideoEditorService.recalculateSubtitles(subIn, subOut, plan, () => {}, false);

    expect(stats.shiftedLines).toBe(0);
    expect(stats.removedLines).toBe(1);
    expect(stats.trimmedLines).toBe(1);

    const out = fs.readFileSync(subOut, 'utf8');
    expect(out).toContain('Dialogue: 0,0:00:02.00,0:00:05.00,Default,Hero,0,0,0,,Line 1 stays intact');
    expect(out).toContain('Dialogue: 0,0:00:08.00,0:00:10.00,Default,Hero,0,0,0,,Line 2 gets clipped at 10s');
    expect(out).not.toContain('Line 3 removed');
  });

  it('shifts subtitles earlier by exact start-trim amount and shifts forward for start & mid images', async () => {
    const subIn = path.join(tmpDir, 'combo.ass');
    const subOut = path.join(tmpDir, 'combo_out.ass');
    fs.writeFileSync(
      subIn,
      makeAss([
        'Dialogue: 0,0:00:01.00,0:00:04.00,Default,A,0,0,0,,Cut before trim',
        'Dialogue: 0,0:00:07.00,0:00:09.00,Default,A,0,0,0,,Before mid insert',
        'Dialogue: 0,0:00:12.00,0:00:15.00,Default,B,0,0,0,,After mid insert',
      ]),
      'utf8'
    );

    // Trim start 5s (5..30s), insert 4s image at start, insert 3s image at 10s
    const plan = VideoEditorService.buildTimelinePlan(30, {
      trimStartSec: 5,
      trimEndSec: 30,
      startImages: [{ id: 's1', filePath: '/tmp/s.png', durationSec: 4, enabled: true }],
      midImages: [{ id: 'm1', filePath: '/tmp/m.png', insertAtOriginalSec: 10, durationSec: 3, enabled: true }],
    });

    await VideoEditorService.recalculateSubtitles(subIn, subOut, plan, () => {}, false);
    const out = fs.readFileSync(subOut, 'utf8');

    expect(out).not.toContain('Cut before trim');
    // Line 7..9 -> (7-5)+4 = 6.00 .. (9-5)+4 = 8.00
    expect(out).toContain('Dialogue: 0,0:00:06.00,0:00:08.00,Default,A,0,0,0,,Before mid insert');
    // Line 12..15 -> (12-5)+4+3 = 14.00 .. (15-5)+4+3 = 17.00
    expect(out).toContain('Dialogue: 0,0:00:14.00,0:00:17.00,Default,B,0,0,0,,After mid insert');
  });

  it('renders frame-accurate start-trim on sparse-keyframe MP4 so output duration and ASS timestamps stay synced', async () => {
    const srcVideo = path.join(tmpDir, 'sparse_src.mp4');
    const srcAss = path.join(tmpDir, 'sparse_src.ass');
    const imgPath = path.join(tmpDir, 'card.png');

    // Create 12s test MP4 with keyframes only every 5s (g=120 at 24fps)
    execSync(
      `ffmpeg -y -f lavfi -i testsrc=duration=12:size=320x180:rate=24 -f lavfi -i sine=frequency=440:duration=12:sample_rate=48000 -c:v libx264 -g 120 -keyint_min 120 -sc_threshold 0 -c:a aac "${srcVideo}"`,
      { stdio: 'pipe' }
    );
    execSync(`ffmpeg -y -f lavfi -i color=c=blue:s=320x180:d=1 -frames:v 1 "${imgPath}"`, { stdio: 'pipe' });

    fs.writeFileSync(
      srcAss,
      makeAss([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Default,A,0,0,0,,Removed intro',
        'Dialogue: 0,0:00:05.00,0:00:07.00,Default,A,0,0,0,,Synced start line',
        'Dialogue: 0,0:00:08.00,0:00:09.50,Default,B,0,0,0,,Synced late line',
      ]),
      'utf8'
    );

    const getData = async (key: string) => {
      if (key === 'config.json') return { baseDir: tmpDir };
      return [];
    };
    const saveData = async () => {};

    // Case 1: Trim start 3.0s -> 10.0s (wanted duration = 7.00s)
    const res1 = await VideoEditorService.renderEditedVideo(
      {
        videoPath: srcVideo,
        subPath: srcAss,
        operations: { trimStartSec: 3, trimEndSec: 10 },
      },
      getData,
      saveData
    );

    const probe1 = await VideoEditorService.probeMediaFile(res1.videoPath);
    expect(Math.abs(probe1.durationSec - 7.0)).toBeLessThan(0.15);
    const updatedAss1 = fs.readFileSync(res1.subPath, 'utf8');
    expect(updatedAss1).not.toContain('Removed intro');
    expect(updatedAss1).toContain('Dialogue: 0,0:00:02.00,0:00:04.00,Default,A,0,0,0,,Synced start line');
    expect(updatedAss1).toContain('Dialogue: 0,0:00:05.00,0:00:06.50,Default,B,0,0,0,,Synced late line');

    // Case 2: Start image 2s + trim start 2s (2..10s) + mid image 2s at 6s -> total 2 + 4 + 2 + 4 = 12.0s
    const srcAss2 = path.join(tmpDir, 'sparse_src2.ass');
    fs.writeFileSync(
      srcAss2,
      makeAss([
        'Dialogue: 0,0:00:03.00,0:00:04.00,Default,A,0,0,0,,First part',
        'Dialogue: 0,0:00:07.00,0:00:09.00,Default,B,0,0,0,,Second part',
      ]),
      'utf8'
    );

    const res2 = await VideoEditorService.renderEditedVideo(
      {
        videoPath: srcVideo,
        subPath: srcAss2,
        operations: {
          trimStartSec: 2,
          trimEndSec: 10,
          startImages: [{ id: 's1', filePath: imgPath, durationSec: 2, enabled: true }],
          midImages: [{ id: 'm1', filePath: imgPath, insertAtOriginalSec: 6, durationSec: 2, enabled: true }],
        },
      },
      getData,
      saveData
    );

    const probe2 = await VideoEditorService.probeMediaFile(res2.videoPath);
    expect(Math.abs(probe2.durationSec - 12.0)).toBeLessThan(0.2);
    const updatedAss2 = fs.readFileSync(res2.subPath, 'utf8');
    // 3..4 with -2s trim +2s startImg = 3..4
    expect(updatedAss2).toContain('Dialogue: 0,0:00:03.00,0:00:04.00,Default,A,0,0,0,,First part');
    // 7..9 with -2s trim +2s startImg +2s midImg = 9..11
    expect(updatedAss2).toContain('Dialogue: 0,0:00:09.00,0:00:11.00,Default,B,0,0,0,,Second part');
  }, 30000);
});
