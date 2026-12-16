import { spawn } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import * as tar from 'tar-stream';
import type { DockerClient, DockerExecSpec, DockerExecSession } from '../DockerClient.js';

interface FakeExec {
  spec: DockerExecSpec;
  running: boolean;
  exitCode: number | null;
  pid: number;
}

async function packTree(path: string): Promise<Buffer> {
  const pack = tar.pack();
  const info = await lstat(path);
  const root = basename(path);
  const add = async (abs: string, name: string) => {
    const current = await lstat(abs);
    if (current.isDirectory()) {
      pack.entry({ name: `${name}/`, type: 'directory', mode: 0o755 });
      for (const child of await readdir(abs)) await add(join(abs, child), `${name}/${child}`);
    } else if (current.isSymbolicLink()) {
      pack.entry({ name, type: 'symlink', linkname: await readFile(abs, 'utf8').catch(() => '') });
    } else {
      pack.entry({ name, type: 'file', mode: 0o644, size: current.size }, await readFile(abs));
    }
  };
  if (info.isDirectory()) {
    pack.entry({ name: `${root}/`, type: 'directory', mode: 0o755 });
    for (const child of await readdir(path)) await add(join(path, child), `${root}/${child}`);
  } else {
    await add(path, root);
  }
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    else if (typeof chunk === 'string') chunks.push(Buffer.from(chunk));
    else chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

async function unpackTo(directory: string, tarBuffer: Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const extract = tar.extract();
    extract.on('entry', (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: unknown) =>
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)),
      );
      stream.on('end', () => {
        void (async () => {
          const target = join(directory, header.name.replace(/^\/+/, ''));
          if (header.type === 'directory') {
            await mkdir(target, { recursive: true });
          } else if (header.type === 'file') {
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, Buffer.concat(chunks));
          }
          next();
        })().catch(reject);
      });
      stream.resume();
    });
    extract.on('finish', resolve);
    extract.on('error', reject);
    Readable.from(tarBuffer).pipe(extract);
  });
}

export function createLocalDockerClient(root: string): DockerClient {
  const execs = new Map<string, FakeExec>();
  let sequence = 0;
  const unsupported = async (): Promise<never> => {
    throw new Error(`unsupported fake DockerClient operation for ${root}`);
  };
  return {
    ping: unsupported,
    inspectImage: unsupported,
    pullImage: unsupported,
    createContainer: unsupported,
    inspectContainer: unsupported,
    startContainer: unsupported,
    stopContainer: unsupported,
    removeContainer: unsupported,
    createVolume: unsupported,
    inspectVolume: unsupported,
    removeVolume: unsupported,
    resizeExec: async () => undefined,
    async createExec(spec) {
      const id = `exec-${++sequence}`;
      execs.set(id, { spec, running: false, exitCode: null, pid: 0 });
      return { id };
    },
    async startExec(id, opts): Promise<DockerExecSession> {
      const record = execs.get(id)!;
      const env = { ...process.env };
      for (const pair of record.spec.env ?? []) {
        const index = pair.indexOf('=');
        if (index > 0) env[pair.slice(0, index)] = pair.slice(index + 1);
      }
      const child = spawn(record.spec.cmd[0]!, record.spec.cmd.slice(1), {
        cwd: record.spec.workingDir ?? root,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      record.pid = child.pid ?? 0;
      record.running = true;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      if (opts.tty) {
        child.stdout.on('data', (chunk: Buffer) => stdout.write(chunk));
        child.stderr.on('data', (chunk: Buffer) => stdout.write(chunk));
      } else {
        child.stdout.pipe(stdout);
        child.stderr.pipe(stderr);
      }
      child.on('error', (error) => {
        record.running = false;
        stdout.destroy(error);
        stderr.destroy(error);
      });
      child.on('exit', (code) => {
        record.running = false;
        record.exitCode = code;
      });
      child.on('close', (code) => {
        record.running = false;
        record.exitCode = code;
        stdout.end();
        stderr.end();
      });
      return {
        stdin: child.stdin,
        stdout,
        ...(opts.tty ? {} : { stderr }),
        close() {
          stdout.destroy();
          stderr.destroy();
          if (record.running) child.kill('SIGKILL');
        },
      };
    },
    async inspectExec(id) {
      const record = execs.get(id)!;
      return { id, running: record.running, exitCode: record.exitCode, pid: record.pid };
    },
    async streamArchive(_containerId, path) {
      return Readable.from(await packTree(path));
    },
    async getArchive(_containerId, path) {
      return packTree(path);
    },
    async putArchive(_containerId, path, tarBuffer) {
      await unpackTo(path, tarBuffer);
    },
    async headArchive(_containerId, path) {
      try {
        const info = await lstat(path);
        return {
          type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
          size: info.size,
          mtimeMs: info.mtimeMs,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
  };
}
