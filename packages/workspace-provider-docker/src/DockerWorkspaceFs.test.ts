import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WorkspaceCapabilityError,
  WorkspaceProviderUnavailableError,
} from '@legion-collective/core';
import type { DockerClient } from './DockerClient.js';
import { DockerShellRunner } from './DockerShellRunner.js';
import { DockerWorkspaceFs } from './DockerWorkspaceFs.js';
import { createLocalDockerClient } from './test-support/FakeLocalDockerClient.js';

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'legion-docker-fs-'));
  const client = createLocalDockerClient(root);
  const runner = new DockerShellRunner(client, 'container-1', { program: '/bin/sh', args: ['-c'] });
  return { root, client, runner, fs: new DockerWorkspaceFs(client, 'container-1', root, runner) };
}

it('supports write/read/list/stat/rename/delete/mkdir with workspace-relative paths', async () => {
  const { root, fs } = await setup();
  try {
    await expect(fs.write('a/b.txt', 'hello')).resolves.toEqual({ created: true });
    expect((await fs.read('a/b.txt')).data.toString()).toBe('hello');
    expect((await fs.list('.')).map((e) => [e.name, e.type])).toEqual([['a', 'directory']]);
    expect((await fs.stat('a/b.txt')).type).toBe('file');
    await fs.mkdir('empty');
    await fs.rename('a/b.txt', 'a/c.txt');
    await expect(fs.read('a/b.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.delete('a')).rejects.toThrow();
    await fs.delete('a/c.txt');
    await fs.delete('empty');
    expect(await readFile(join(root, 'a', 'b.txt')).catch(() => null)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('supports revision-safe and concurrent conditional writes', async () => {
  const { root, fs } = await setup();
  try {
    await fs.write('note.txt', 'one');
    const revision = await fs.revision!('note.txt');
    await fs.conditionalWrite!('note.txt', 'two', revision);
    expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('two');
    await expect(fs.conditionalWrite!('note.txt', 'three', revision)).rejects.toMatchObject({
      code: 'conflict',
    });
    const current = await fs.revision!('note.txt');
    const results = await Promise.allSettled([
      fs.conditionalWrite!('note.txt', 'a', current),
      fs.conditionalWrite!('note.txt', 'b', current),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'conflict' }),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('falls back to exec stdin when archive writes fail on a read-only nested mount', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-docker-fs-'));
  const base = createLocalDockerClient(root);
  const cacheDir = join(root, 'cache');
  let rejectedArchiveWrites = 0;
  const client: DockerClient = {
    ...base,
    async putArchive(containerId, path, tar) {
      if (path === cacheDir) {
        rejectedArchiveWrites += 1;
        throw Object.assign(new Error('mounted volume is marked read-only'), { statusCode: 400 });
      }
      await base.putArchive(containerId, path, tar);
    },
  };
  const runner = new DockerShellRunner(client, 'container-1', { program: '/bin/sh', args: ['-c'] });
  const fs = new DockerWorkspaceFs(client, 'container-1', root, runner, '/tmp/docker.sock');
  try {
    await expect(fs.write('cache/entry.txt', 'first')).resolves.toEqual({ created: true });
    expect(await readFile(join(cacheDir, 'entry.txt'), 'utf8')).toBe('first');
    const revision = await fs.revision!('cache/entry.txt');
    await expect(
      fs.conditionalWrite!('cache/entry.txt', 'second', revision),
    ).resolves.toMatchObject({
      created: false,
      revision: expect.any(String),
    });
    expect(await readFile(join(cacheDir, 'entry.txt'), 'utf8')).toBe('second');
    expect(await readdir(cacheDir)).toEqual(['entry.txt']);
    expect(rejectedArchiveWrites).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('still rejects writes when the exec fallback targets a read-only location', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-docker-fs-'));
  const readonlyDir = join(root, 'readonly');
  await mkdir(readonlyDir);
  await writeFile(join(readonlyDir, 'locked.txt'), 'original');
  await chmod(readonlyDir, 0o555);
  const base = createLocalDockerClient(root);
  const client: DockerClient = {
    ...base,
    async putArchive(containerId, path, tar) {
      if (path === readonlyDir) {
        throw Object.assign(new Error('mounted volume is marked read-only'), { statusCode: 400 });
      }
      await base.putArchive(containerId, path, tar);
    },
  };
  const runner = new DockerShellRunner(client, 'container-1', { program: '/bin/sh', args: ['-c'] });
  const fs = new DockerWorkspaceFs(client, 'container-1', root, runner, '/tmp/docker.sock');
  try {
    await expect(fs.write('readonly/locked.txt', 'changed')).rejects.toMatchObject({
      code: expect.stringMatching(/^(EROFS|EACCES|EIO)$/),
    });
    expect(await readFile(join(readonlyDir, 'locked.txt'), 'utf8')).toBe('original');
    expect(await readdir(readonlyDir)).toEqual(['locked.txt']);
  } finally {
    await chmod(readonlyDir, 0o755);
    await rm(root, { recursive: true, force: true });
  }
});

it('deletes and renames symlinks themselves without dereferencing targets', async () => {
  const { root, fs } = await setup();
  const outside = await mkdtemp(join(tmpdir(), 'legion-outside-'));
  try {
    await fs.write('target.txt', 'target');
    await fs.mkdir('dir');
    await fs.write('dir/keep.txt', 'keep');
    await symlink('target.txt', join(root, 'link'));
    await symlink('dir', join(root, 'linkdir'));
    await fs.rename('link', 'moved-link');
    expect(await readFile(join(root, 'target.txt'), 'utf8')).toBe('target');
    expect(await readlink(join(root, 'moved-link'))).toBe('target.txt');
    await expect(lstat(join(root, 'link'))).rejects.toThrow();
    await fs.delete('moved-link');
    await expect(lstat(join(root, 'moved-link'))).rejects.toThrow();
    expect(await readFile(join(root, 'target.txt'), 'utf8')).toBe('target');

    await fs.rename('linkdir', 'moved-dir-link');
    expect((await fs.read('moved-dir-link/keep.txt')).data.toString()).toBe('keep');
    await fs.delete('moved-dir-link');
    expect((await fs.stat('dir')).type).toBe('directory');
    expect((await fs.read('dir/keep.txt')).data.toString()).toBe('keep');

    await symlink(outside, join(root, 'escape'));
    await expect(fs.delete('escape')).rejects.toThrow('outside workspace');
    await expect(fs.rename('escape', 'escaped')).rejects.toThrow('outside workspace');
    await expect(fs.rename('dir/keep.txt', 'escape')).rejects.toThrow('outside workspace');
    expect((await fs.read('dir/keep.txt')).data.toString()).toBe('keep');
    await expect(fs.delete('missing')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

it('maps raw Docker client failures to structured workspace errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-docker-fs-'));
  await writeFile(join(root, 'existing.txt'), 'data');
  const base = createLocalDockerClient(root);
  const runner = new DockerShellRunner(base, 'container-1', {
    program: '/bin/sh',
    args: ['-c'],
  });
  try {
    const notFound: DockerClient = {
      ...base,
      async getArchive() {
        throw Object.assign(new Error('No such file'), { statusCode: 404 });
      },
    };
    const notFoundFs = new DockerWorkspaceFs(
      notFound,
      'container-1',
      root,
      runner,
      '/tmp/docker.sock',
    );
    await expect(notFoundFs.read('existing.txt')).rejects.toMatchObject({
      code: 'ENOENT',
      message: expect.stringContaining('read existing.txt'),
    });

    const invalid: DockerClient = {
      ...base,
      async putArchive() {
        throw Object.assign(new Error('invalid parameter'), { statusCode: 400 });
      },
    };
    const invalidFs = new DockerWorkspaceFs(
      invalid,
      'container-1',
      root,
      runner,
      '/tmp/docker.sock',
    );
    await expect(invalidFs.write('new.txt', 'x')).rejects.toBeInstanceOf(WorkspaceCapabilityError);

    const unavailable: DockerClient = {
      ...base,
      async headArchive() {
        throw Object.assign(new Error('connect ENOENT /tmp/docker.sock'), { code: 'ENOENT' });
      },
    };
    const unavailableFs = new DockerWorkspaceFs(
      unavailable,
      'container-1',
      root,
      runner,
      '/tmp/docker.sock',
    );
    await expect(unavailableFs.stat('existing.txt')).rejects.toBeInstanceOf(
      WorkspaceProviderUnavailableError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects symlink and lexical escapes', async () => {
  const { root, client, runner } = await setup();
  const outside = await mkdtemp(join(tmpdir(), 'legion-outside-'));
  try {
    await writeFile(join(outside, 'secret'), 'x');
    await mkdir(join(root, 'ws'), { recursive: true });
    const nested = new DockerWorkspaceFs(client, 'container-1', join(root, 'ws'), runner);
    await symlink(outside, join(root, 'ws', 'escape'));
    await expect(nested.read('escape/secret')).rejects.toThrow('outside workspace');
    await expect(nested.read('../escape')).rejects.toThrow('outside workspace');
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
