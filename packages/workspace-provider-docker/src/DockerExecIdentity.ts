import type { DockerExecSession } from './DockerClient.js';

export interface DockerExecIdentity {
  pid: number;
  ticks: string;
}

// Linux stat field 22 is the start time. Strip pid and the parenthesized
// command (which can itself contain spaces and parentheses) before splitting.
export const readStartTime = `start_time() {
  IFS= read -r stat < "/proc/$1/stat" || return 1
  set -f
  set -- \${stat##*) }
  ticks=\${20}
  case "$ticks" in ''|*[!0-9]*) return 1;; esac
}`;

// exec preserves both PID and start time. Pass argv positionally, never as
// shell source, and emit the identity before any user output (including TTY).
export function identifiedCommand(
  shell: { program: string; args: string[] },
  argv: string[],
): string[] {
  return [
    shell.program,
    ...shell.args,
    `${readStartTime}
start_time "$$" || exit 125
printf 'legion:%s:%s\\n' "$$" "$ticks" || exit 125
exec "$@"`,
    'legion-exec',
    ...argv,
  ];
}

export function readIdentity(session: DockerExecSession): Promise<DockerExecIdentity> {
  return new Promise((resolve, reject) => {
    const { stdout, stderr } = session;
    const timer = setTimeout(() => fail(new Error('Docker exec identity timeout')), 5000);
    let line = '';
    function cleanup() {
      clearTimeout(timer);
      stdout.off('readable', read).off('end', missing).off('close', missing).off('error', fail);
      stderr?.off('error', fail);
    }
    function fail(error: Error) {
      cleanup();
      session.close();
      reject(error);
    }
    function missing() {
      fail(new Error('Missing or invalid in-container Docker exec identity'));
    }
    function read() {
      let byte: Buffer | null;
      while ((byte = stdout.read(1)) !== null) {
        if (byte[0] === 10) {
          const match = /^legion:(\d{1,10}):(\d{1,20})\r?$/.exec(line);
          if (!match || Number(match[1]) <= 1) return missing();
          cleanup();
          resolve({ pid: Number(match[1]), ticks: match[2]! });
          return;
        }
        line += byte.toString('latin1');
        if (line.length > 48) return missing();
      }
    }
    stdout.on('readable', read).once('end', missing).once('close', missing).once('error', fail);
    stderr?.once('error', fail);
    read();
  });
}
