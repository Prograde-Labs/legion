import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
