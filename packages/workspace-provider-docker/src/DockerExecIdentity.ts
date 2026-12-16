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
// shell source. No user code runs until the client returns the exact identity.
// A detached PTY may never deliver EOF: bound its read and suppress ACK echo.
export function identifiedCommand(
  shell: { program: string; args: string[] },
  argv: string[],
): string[] {
  return [
    shell.program,
    ...shell.args,
    `${readStartTime}
start_time "$$" || exit 125
terminal=''
if [ -t 0 ]; then
  terminal=$(stty -g) && stty -echo -icanon min 0 time 60 || exit 125
fi
printf 'legion:%s:%s\\n' "$$" "$ticks" || exit 125
IFS= read -r ack && [ "$ack" = "start:$$:$ticks" ] || exit 125
if [ -n "$terminal" ]; then stty "$terminal" || exit 125; fi
exec "$@"`,
    'legion-exec',
    ...argv,
  ];
}

// Only release the shim once identity negotiation has succeeded and the
// caller has attached its output/error handlers. The ACK precedes user stdin.
export function releaseCommand(
  session: DockerExecSession,
  identity: DockerExecIdentity,
  keepStdin: boolean,
): void {
  const ack = `start:${identity.pid}:${identity.ticks}\n`;
  if (keepStdin) session.stdin.write(ack);
  else session.stdin.end(ack);
}

export function readIdentity(session: DockerExecSession): Promise<DockerExecIdentity> {
  return new Promise((resolve, reject) => {
    const { stdout, stderr } = session;
    const timer = setTimeout(() => fail(new Error('Docker exec identity timeout')), 5000);
    let line = '';
    let settled = false;
    function cleanup() {
      settled = true;
      clearTimeout(timer);
      stdout.off('readable', read).off('end', missing).off('close', missing);
    }
    function fail(error: Error) {
      // Dockerode destroys both output streams with the transport error.
      // Leave the other once-listener in place until teardown completes.
      if (settled) return;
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
          stdout.off('error', fail);
          stderr?.off('error', fail);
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
