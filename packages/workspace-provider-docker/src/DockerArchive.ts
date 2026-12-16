import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { posix } from 'node:path';
import * as tar from 'tar-stream';

export interface ArchiveEntry {
  name: string;
  type: 'file' | 'directory' | 'other';
  data: Buffer;
}

export interface ArchiveListEntry {
  name: string;
  type: 'file' | 'directory' | 'other';
}

async function collect(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    else if (typeof chunk === 'string') chunks.push(Buffer.from(chunk));
    else chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

function mapType(type: string): 'file' | 'directory' | 'other' {
  if (type === 'file') return 'file';
  if (type === 'directory') return 'directory';
  return 'other';
}

export async function packSingleFile(name: string, data: Buffer): Promise<Buffer> {
  const pack = tar.pack();
  pack.entry({ name, type: 'file', mode: 0o644, size: data.length }, data);
  pack.finalize();
  return collect(pack);
}

export async function archiveEntries(tarBuffer: Buffer): Promise<ArchiveEntry[]> {
  const extract = tar.extract();
  const entries: ArchiveEntry[] = [];
  const consuming = (async () => {
    for await (const entry of extract) {
      const name = entry.header.name;
      const type = mapType(entry.header.type);
      if (type === 'file') {
        const data = await collect(entry);
        entries.push({ name, type, data });
      } else {
        entry.resume();
        entries.push({ name, type, data: Buffer.alloc(0) });
      }
    }
  })();
  extract.end(tarBuffer);
  await consuming;
  return entries;
}

export async function extractFile(tarBuffer: Buffer): Promise<{ name: string; data: Buffer }> {
  const entries = await archiveEntries(tarBuffer);
  const file = entries.find((entry) => entry.type === 'file');
  if (!file) throw new Error('Archive contains no regular file');
  return { name: file.name, data: file.data };
}

export async function listArchive(
  source: Readable,
  directoryPath: string,
  { maxBytes = 512 * 1024 * 1024, maxEntries = 100_000, maxNameBytes = 16 * 1024 * 1024 } = {},
): Promise<ArchiveListEntry[]> {
  const rootName = posix.basename(posix.normalize(directoryPath));
  let bytes = 0;
  let count = 0;
  let nameBytes = 0;
  const extract = tar.extract();
  const segments = new Map<
    string,
    { ownType: ArchiveEntry['type'] | undefined; hasDescendant: boolean }
  >();
  extract.on('entry', (header, body, next) => {
    if (++count > maxEntries) {
      next(new Error('Directory listing limit exceeded: too many entries'));
      return;
    }
    nameBytes += Buffer.byteLength(header.name);
    if (nameBytes > maxNameBytes) {
      next(new Error('Directory listing limit exceeded: too much path metadata'));
      return;
    }
    record(header.name, mapType(header.type));
    body.on('end', next);
    body.resume();
  });
  await pipeline(
    source,
    async function* (chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > maxBytes)
          throw new Error('Directory listing limit exceeded: archive too large');
        yield chunk;
      }
    },
    extract,
  );
  function record(name: string, type: ArchiveEntry['type']) {
    if (name === rootName || name === rootName + '/') return;
    if (name.startsWith(rootName + '/')) name = name.slice(rootName.length + 1);
    const segment = name.split('/', 1)[0];
    if (!segment) return;
    const isOwnEntry = name === segment || name === segment + '/';
    const current = segments.get(segment) ?? { ownType: undefined, hasDescendant: false };
    if (isOwnEntry) {
      current.ownType = type;
    } else {
      current.hasDescendant = true;
    }
    segments.set(segment, current);
  }
  const result: ArchiveListEntry[] = [];
  for (const [name, info] of segments) {
    const type =
      info.ownType === 'directory' || info.hasDescendant ? 'directory' : (info.ownType ?? 'other');
    result.push({ name, type });
  }
  result.sort((a, b) => {
    const aDir = a.type === 'directory' ? 0 : 1;
    const bDir = b.type === 'directory' ? 0 : 1;
    return aDir - bDir || a.name.localeCompare(b.name);
  });
  return result;
}
