export type ProcessOutputStream = 'stdout' | 'stderr' | 'combined';

export interface ProcessExitInfo {
  exitCode: number | null;
  signal?: string | null;
}

export interface ProcessBackendContext {
  /** Report output; ProcessManager writes the log, ring buffer, and events. */
  output(stream: ProcessOutputStream, chunk: Buffer): void;
  /** Report process exit exactly once; ProcessManager finalizes metadata. */
  exited(info: ProcessExitInfo): void;
  /** Report a backend failure; ProcessManager records it and emits an error event. */
  error(error: unknown): void;
}

export interface ProcessBackend {
  readonly pid: number;
  readonly backendIdentity?: string;
  writeInput(data: string, eof?: boolean): Promise<void>;
  resize?(cols: number, rows: number): Promise<void> | void;
  stop(opts?: { signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number }): Promise<void>;
}

export type ProcessBackendStarter = (context: ProcessBackendContext) => Promise<ProcessBackend>;
