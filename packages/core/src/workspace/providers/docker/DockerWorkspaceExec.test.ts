import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProcessManager } from '../../../process/ProcessManager.js';
import { MemoryStorage } from '../../../storage/MemoryStorage.js';
import { DockerShellRunner } from './DockerShellRunner.js';
import { DockerWorkspaceExec } from './DockerWorkspaceExec.js';
import { createLocalDockerClient } from './test-support/FakeLocalDockerClient.js';

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'legion-docker-exec-'));
  const client = createLocalDockerClient(root);
  const pm = new ProcessManager({ storage: new MemoryStorage(), workspaceRoot: root });
  const shell = { program: '/bin/sh', args: ['-c'] };
  const runner = new DockerShellRunner(client, 'container-1', shell, { BASE: 'base' });
  const exec = new DockerWorkspaceExec(
    client,
    'container-1',
    root,
    '.',
    shell,
    { BASE: 'base' },
    pm,
    'ws-1',
    runner,
  );
  return { root, pm, exec };
}

it('runs direct and shell exec with merged env and string results', async () => {
  const { root, pm, exec } = await setup();
  try {
    const direct = await exec.exec('printf', { args: ['hello'], participantId: 'alice' });
    expect(direct).toMatchObject({ exitCode: 0, stdout: 'hello', stderr: '', timedOut: false });
    const shell = await exec.exec('printf', {
      args: ['$BASE-$ADDED'],
      shell: true,
      env: { ADDED: 'extra' },
      participantId: 'alice',
    });
    expect(shell.stdout).toBe('base-extra');
  } finally {
    await pm.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('starts a long-running process, accepts stdin/EOF, and scopes handles to the workspace', async () => {
  const { root, pm, exec } = await setup();
  try {
    const handle = await exec.start('sh', {
      args: ['-c', 'read line; printf "got:%s" "$line"'],
      participantId: 'alice',
    });
    expect(handle.workspaceId).toBe('ws-1');
    expect((await exec.list!()).map((h) => h.id)).toContain(handle.id);
    await exec.writeInput!(handle.id, 'hello\n', true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await exec.readOutput!(handle.id)).data.toString()).toContain('got:hello');
    expect((await exec.list!()).every((h) => h.workspaceId === 'ws-1')).toBe(true);
  } finally {
    await pm.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it('routes TTY combined output, resize, and stop signal escalation', async () => {
  const { root, pm, exec } = await setup();
  try {
    const tty = await exec.start('sh', {
      args: ['-c', 'printf out; printf err >&2; exec sleep 5'],
      tty: true,
      cols: 80,
      rows: 24,
      participantId: 'alice',
    });
    await pm.resize(tty.id, 100, 40);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const output = (await exec.readOutput!(tty.id)).data.toString();
    expect(output).toContain('out');
    expect(output).toContain('err');
    await exec.stop!(tty.id, { signal: 'SIGTERM', graceMs: 200 });
    expect((await pm.inspect(tty.id))?.status).toBe('killed');
  } finally {
    await pm.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
