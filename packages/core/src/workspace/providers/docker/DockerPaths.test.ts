import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  lexicalContainerPath,
  resolveContainerEntryPath,
  resolveContainerPath,
  resolveWorkspaceRoot,
} from './DockerPaths.js';
import type { DockerCommandResult, DockerCommandRunner } from './DockerShellRunner.js';

function localRunner(): DockerCommandRunner {
  return {
    async run(script, opts): Promise<DockerCommandResult> {
      return new Promise((resolve) => {
        const child = spawn('/bin/sh', ['-c', script], {
          cwd: opts?.cwd,
          env: { ...process.env, ...opts?.env },
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on('data', (c: Buffer) => stdout.push(c));
        child.stderr.on('data', (c: Buffer) => stderr.push(c));
        child.on('close', (code) =>
          resolve({
            exitCode: code,
            stdout: Buffer.concat(stdout),
            stderr: Buffer.concat(stderr),
            timedOut: false,
            pid: child.pid ?? 0,
          }),
        );
      });
    },
    async signal() {},
  };
}

it('normalizes lexical paths and rejects escapes', () => {
  expect(lexicalContainerPath('/workspace', 'a/../b')).toBe('/workspace/b');
  expect(lexicalContainerPath('/workspace', '/workspace/x')).toBe('/workspace/x');
  expect(() => lexicalContainerPath('/workspace', '../etc')).toThrow('outside workspace');
  expect(() => lexicalContainerPath('/workspace', '/etc/passwd')).toThrow('outside workspace');
});

it('resolves workspace roots and rejects symlink escapes while allowing internal symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-paths-'));
  try {
    const workspace = join(root, 'ws');
    const outside = join(root, 'outside');
    await mkdir(join(workspace, 'inside'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret'), 'x');
    await writeFile(join(workspace, 'inside', 'ok'), 'ok');
    await symlink(outside, join(workspace, 'escape'));
    await symlink(join(workspace, 'inside'), join(workspace, 'internal'));
    await symlink(join(workspace, 'inside', 'ok'), join(workspace, 'filelink'));
    const runner = localRunner();
    const canonicalRoot = await resolveWorkspaceRoot(runner, workspace);
    expect(canonicalRoot).toBe(workspace);
    await expect(resolveContainerPath(runner, canonicalRoot, 'internal/ok')).resolves.toBe(
      join(workspace, 'inside', 'ok'),
    );
    await expect(resolveContainerPath(runner, canonicalRoot, 'escape/secret')).rejects.toThrow(
      'outside workspace',
    );
    await expect(resolveContainerPath(runner, canonicalRoot, 'escape/new/deep')).rejects.toThrow(
      'outside workspace',
    );
    await expect(resolveContainerEntryPath(runner, canonicalRoot, 'filelink')).resolves.toBe(
      join(workspace, 'filelink'),
    );
    await expect(resolveContainerEntryPath(runner, canonicalRoot, 'internal')).resolves.toBe(
      join(workspace, 'internal'),
    );
    await expect(resolveContainerEntryPath(runner, canonicalRoot, 'escape')).rejects.toThrow(
      'outside workspace',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
