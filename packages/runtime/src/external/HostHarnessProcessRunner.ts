import { spawn } from 'node:child_process';
import { DEFAULT_HARNESS_MAX_OUTPUT_BYTES, HarnessTurnError } from '@legion-collective/core';
import type {
  HarnessProcessResult,
  HarnessProcessRunner,
  HarnessProcessSpec,
} from '@legion-collective/core';

export class HostHarnessProcessRunner implements HarnessProcessRunner {
  async run(spec: HarnessProcessSpec): Promise<HarnessProcessResult> {
    const maxOutputBytes = spec.maxOutputBytes ?? DEFAULT_HARNESS_MAX_OUTPUT_BYTES;
    return await new Promise<HarnessProcessResult>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let outputLimitExceeded = false;
      let timer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });

      const terminateTree = () => {
        if (!child.pid) return;
        if (process.platform !== 'win32') {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {
            child.kill('SIGTERM');
          }
        } else {
          child.kill('SIGTERM');
        }
        killTimer = setTimeout(() => {
          if (settled || !child.pid) return;
          if (process.platform !== 'win32') {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          } else {
            child.kill('SIGKILL');
          }
        }, 2000);
        killTimer.unref?.();
      };

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        spec.signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        if (settled) return;
        aborted = true;
        terminateTree();
      };

      if (spec.signal.aborted) onAbort();
      else spec.signal.addEventListener('abort', onAbort, { once: true });

      if (spec.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          terminateTree();
        }, spec.timeoutMs);
      }

      child.stdout.on('data', (chunk: Buffer) => {
        if (outputLimitExceeded) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxOutputBytes) {
          outputLimitExceeded = true;
          terminateTree();
          return;
        }
        stdout.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (outputLimitExceeded) return;
        stderrBytes += chunk.length;
        if (stderrBytes > maxOutputBytes) {
          outputLimitExceeded = true;
          terminateTree();
          return;
        }
        stderr.push(chunk);
      });
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new HarnessTurnError(
            `Failed to spawn harness '${spec.command}': ${err.message}`,
            'spawn_failed',
          ),
        );
      });
      child.once('close', (exitCode, signal) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          timedOut,
          aborted,
          outputLimitExceeded,
        });
      });
    });
  }
}
