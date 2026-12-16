import * as tar from 'tar-stream';
import { extractFile, listArchive, packSingleFile } from './DockerArchive.js';

async function packEntries(
  entries: Array<{ name: string; type: 'file' | 'directory'; data: Buffer }>,
): Promise<Buffer> {
  const pack = tar.pack();
  for (const entry of entries) {
    if (entry.type === 'directory') {
      pack.entry({ name: entry.name, type: 'directory', mode: 0o755 });
    } else {
      pack.entry(
        { name: entry.name, type: 'file', mode: 0o644, size: entry.data.length },
        entry.data,
      );
    }
  }
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

it('packs and extracts a single file', async () => {
  const tarBuffer = await packSingleFile('note.txt', Buffer.from('hello'));
  await expect(extractFile(tarBuffer)).resolves.toEqual({
    name: 'note.txt',
    data: Buffer.from('hello'),
  });
});

it('lists top-level archive entries sorted with directories first', async () => {
  const tarBuffer = await packEntries([
    { name: 'dir/', type: 'directory', data: Buffer.alloc(0) },
    { name: 'dir/file.txt', type: 'file', data: Buffer.from('x') },
    { name: 'a.txt', type: 'file', data: Buffer.from('a') },
  ]);
  const entries = await listArchive(tarBuffer, '/workspace');
  expect(entries).toEqual([
    { name: 'dir', type: 'directory' },
    { name: 'a.txt', type: 'file' },
  ]);
});
