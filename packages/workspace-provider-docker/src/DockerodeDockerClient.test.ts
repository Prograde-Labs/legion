import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import { vi } from 'vitest';
import type Docker from 'dockerode';
import { DockerodeDockerClient } from './DockerodeDockerClient.js';

function collect(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function tarHeader(
  name: string,
  typeflag: string | number,
  size: number,
  mtimeSeconds: number,
): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'latin1');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'latin1');
  header.write(`${mtimeSeconds.toString(8).padStart(11, '0')}\0`, 136, 12, 'latin1');
  header[156] = typeof typeflag === 'number' ? typeflag : typeflag.charCodeAt(0);
  return header;
}

it('maps container create options and returns null for missing containers', async () => {
  const createContainer = vi.fn(async () => ({ id: 'container-1' }));
  const inspect = vi.fn(async () => {
    throw Object.assign(new Error('no such container'), { statusCode: 404 });
  });
  const fakeDocker = {
    createContainer,
    getContainer: vi.fn(() => ({ inspect })),
  } as unknown as Docker;
  const client = new DockerodeDockerClient('/tmp/docker.sock', () => fakeDocker);

  await expect(
    client.createContainer({
      name: 'legion-ws-key',
      image: 'img:1',
      workingDir: '/workspace',
      env: ['A=1'],
      labels: { 'legion.workspace.managed': 'true' },
      entrypoint: [],
      command: ['/bin/sh', '-c', 'keepalive'],
      exposedPorts: ['80/tcp'],
      hostConfig: { AutoRemove: false, NetworkMode: 'none' },
    }),
  ).resolves.toEqual({ id: 'container-1' });
  expect(createContainer).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'legion-ws-key',
      Image: 'img:1',
      WorkingDir: '/workspace',
      Env: ['A=1'],
      Labels: { 'legion.workspace.managed': 'true' },
      Entrypoint: [],
      Cmd: ['/bin/sh', '-c', 'keepalive'],
      ExposedPorts: { '80/tcp': {} },
      HostConfig: { AutoRemove: false, NetworkMode: 'none' },
    }),
  );
  await expect(client.inspectContainer('missing')).resolves.toBeNull();
});

it('treats status 304 on start as success and 404 on remove as success', async () => {
  const start = vi.fn(async () => {
    throw Object.assign(new Error('already started'), { statusCode: 304 });
  });
  const remove = vi.fn(async () => {
    throw Object.assign(new Error('no such container'), { statusCode: 404 });
  });
  const fakeDocker = {
    getContainer: vi.fn(() => ({ start, remove })),
  } as unknown as Docker;
  const client = new DockerodeDockerClient('/tmp/docker.sock', () => fakeDocker);

  await expect(client.startContainer('container-1')).resolves.toBeUndefined();
  await expect(client.removeContainer('container-1')).resolves.toBeUndefined();
  expect(remove).toHaveBeenCalledWith({ force: false, v: false });
});

it('demuxes non-TTY exec frames split across chunks', async () => {
  const source = new PassThrough();
  const start = vi.fn(async () => source);
  const fakeDocker = {
    getExec: vi.fn(() => ({ start })),
  } as unknown as Docker;
  const client = new DockerodeDockerClient('/tmp/docker.sock', () => fakeDocker);

  const session = await client.startExec('exec-1', { tty: false, stdin: false });
  expect(session.stderr).toBeDefined();
  const stdoutPromise = collect(session.stdout);
  const stderrPromise = collect(session.stderr!);

  const combined = Buffer.concat([
    Buffer.from([1, 0, 0, 0, 0, 0, 0, 5]),
    Buffer.from('hello'),
    Buffer.from([2, 0, 0, 0, 0, 0, 0, 3]),
    Buffer.from('err'),
  ]);
  source.write(combined.subarray(0, 3));
  source.write(combined.subarray(3, 10));
  source.write(combined.subarray(10, 16));
  source.write(combined.subarray(16));
  source.end();

  await expect(stdoutPromise).resolves.toEqual(Buffer.from('hello'));
  await expect(stderrPromise).resolves.toEqual(Buffer.from('err'));
  expect(start).toHaveBeenCalledWith({ hijack: true, stdin: false, Tty: false });
});

it('parses the first tar header in headArchive and does not read the payload', async () => {
  const source = new PassThrough();
  const getArchive = vi.fn(async () => source);
  const fakeDocker = {
    getContainer: vi.fn(() => ({ getArchive })),
  } as unknown as Docker;
  const client = new DockerodeDockerClient('/tmp/docker.sock', () => fakeDocker);

  const resultPromise = client.headArchive('container-1', '/workspace/file.txt');
  setImmediate(() => {
    source.write(tarHeader('file.txt', '0', 10, 15));
    source.write(Buffer.alloc(1024));
  });

  await expect(resultPromise).resolves.toEqual({ type: 'file', size: 10, mtimeMs: 15000 });
  expect(getArchive).toHaveBeenCalledWith({ path: '/workspace/file.txt' });
  expect(source.destroyed).toBe(true);
});

it('maps headArchive directory headers and missing archives', async () => {
  const directorySource = new PassThrough();
  const getContainer = vi.fn((id: string) => ({
    getArchive: vi.fn(async () => {
      if (id === 'missing') {
        throw Object.assign(new Error('no such container'), { statusCode: 404 });
      }
      setImmediate(() => directorySource.end(tarHeader('dir/', '5', 0, 20)));
      return directorySource;
    }),
  }));
  const fakeDocker = { getContainer } as unknown as Docker;
  const client = new DockerodeDockerClient('/tmp/docker.sock', () => fakeDocker);

  await expect(client.headArchive('container-1', '/workspace/dir')).resolves.toEqual({
    type: 'directory',
    size: 0,
    mtimeMs: 20000,
  });
  await expect(client.headArchive('missing', '/workspace/dir')).resolves.toBeNull();
});
