import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'adm-prod-boot-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function fetchJson(url: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode || 0, body: JSON.parse(raw) });
          } catch {
            resolve({ status: res.statusCode || 0, body: raw });
          }
        });
      })
      .on('error', reject);
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Umbrel / Docker Production Server Boot & Tini Config', () => {
  it('has zero static top-level imports of devDependencies in server.ts or server/*.ts', () => {
    const rootDir = process.cwd();
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const devDeps = new Set(Object.keys(pkg.devDependencies || {}));
    const runtimeDeps = new Set(Object.keys(pkg.dependencies || {}));

    const tsFiles = [
      path.join(rootDir, 'server.ts'),
      ...fs
        .readdirSync(path.join(rootDir, 'server'))
        .filter((f) => f.endsWith('.ts'))
        .map((f) => path.join(rootDir, 'server', f)),
    ];

    const staticImportRegex = /^\s*import\s+(?!type\b)[^;]*?\sfrom\s+['"]([^./][^'"]*)['"]/gm;

    for (const filePath of tsFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      let match: RegExpExecArray | null;
      while ((match = staticImportRegex.exec(content)) !== null) {
        const spec = match[1];
        const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
        if (devDeps.has(pkgName) && !runtimeDeps.has(pkgName)) {
          throw new Error(`DevDependency "${pkgName}" is statically imported in ${path.relative(rootDir, filePath)}`);
        }
      }
    }

    const serverContent = fs.readFileSync(path.join(rootDir, 'server.ts'), 'utf8');
    expect(serverContent).toContain("await import('vite')");
  });

  it('configures tini with -s subreaper flag in Dockerfile to silence PID 1 warnings under Compose init: true', () => {
    const dockerfile = fs.readFileSync(path.join(process.cwd(), 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/ENTRYPOINT\s*\[\s*"\/usr\/bin\/tini"\s*,\s*"-s"\s*,\s*"--"\s*\]/);
  });

  it('boots server.ts --server --prod and responds healthy on /api/health even when vite package cannot be resolved', async () => {
    const rootDir = process.cwd();
    const dataDir = makeTempDir('adm-data-');
    const hookDir = makeTempDir('adm-hook-');
    const port = await getFreePort();

    // Register a Node ESM loader hook that actively rejects any attempt to import 'vite'
    const loaderPath = path.join(hookDir, 'block-vite-loader.mjs');
    fs.writeFileSync(
      loaderPath,
      `export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vite' || specifier.startsWith('vite/')) {
    const err = new Error("Cannot find package 'vite' (blocked in prod boot test)");
    err.code = 'ERR_MODULE_NOT_FOUND';
    throw err;
  }
  return nextResolve(specifier, context);
}\n`,
      'utf8'
    );

    const registerPath = path.join(hookDir, 'register-block-vite.mjs');
    fs.writeFileSync(
      registerPath,
      `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(${JSON.stringify(loaderPath)}, pathToFileURL('./'));\n`,
      'utf8'
    );

    const tsxBin = path.join(
      rootDir,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
    );

    const child = spawn(
      tsxBin,
      ['--import', registerPath, 'server.ts', '--server', '--prod', '--port', String(port)],
      {
        cwd: rootDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          ADM_SERVER_MODE: 'true',
          ADM_DATA_DIR: dataDir,
          ADM_HOST: '127.0.0.1',
          PORT: String(port),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
      }
    );

    let logs = '';
    child.stdout?.on('data', (d) => (logs += d.toString()));
    child.stderr?.on('data', (d) => (logs += d.toString()));

    try {
      let healthy: { status: number; body: any } | null = null;
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`Server exited prematurely with code ${child.exitCode}.\nLogs:\n${logs}`);
        }
        try {
          const res = await fetchJson(`http://127.0.0.1:${port}/api/health`);
          if (res.status === 200 && res.body?.ok === true) {
            healthy = res;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 200));
      }

      expect(healthy).not.toBeNull();
      expect(healthy?.body?.ok).toBe(true);
      expect(healthy?.body?.serverMode).toBe(true);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            resolve(undefined);
          }, 3000);
          child.once('exit', () => {
            clearTimeout(t);
            resolve(undefined);
          });
        });
      }
    }
  }, 20000);
});
