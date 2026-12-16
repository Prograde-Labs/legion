import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileReadTool, fileWriteTool, fileEditTool, fileListTool } from './file-tools.js';
import type { ToolContext } from './Tool.js';

function ctx(workspaceRoot: string): ToolContext {
  return {
    workspaceRoot,
    participant: { id: 'p', name: 'P', type: 'mock', tools: {}, responses: [] },
  } as unknown as ToolContext;
}

describe('file tools', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-files-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('preserves conflicts from an independently loaded provider error class', async () => {
    class ExternalConflict extends Error {
      readonly code = 'conflict';
    }
    const context = {
      ...ctx(dir),
      workspace: {
        rootPath: dir,
        fs: {
          async conditionalWrite() {
            throw new ExternalConflict('changed');
          },
        },
      },
    } as unknown as ToolContext;
    await expect(
      fileWriteTool.execute(
        { path: 'note', mode: 'conditional', revision: 'r1', content: 'new' },
        context,
      ),
    ).resolves.toMatchObject({ status: 'error', error: 'changed', data: { code: 'conflict' } });
  });
  it('file_write then file_read round-trips', async () => {
    const w = await fileWriteTool.execute({ path: 'notes/a.txt', content: 'hello' }, ctx(dir));
    expect(w.status).toBe('success');
    const r = await fileReadTool.execute({ path: 'notes/a.txt' }, ctx(dir));
    expect(r.status).toBe('success');
    expect(r.data).toEqual({ path: 'notes/a.txt', offset: 1, lineCount: 1, content: 'hello' });
    expect(r.content).toBe('Read file notes/a.txt, lines 1-1\n1: hello');
  });

  it('file_read returns an error for a missing file', async () => {
    const r = await fileReadTool.execute({ path: 'missing.txt' }, ctx(dir));
    expect(r.status).toBe('error');
  });

  describe('file_list', () => {
    it('returns typed entries sorted directories first', async () => {
      await mkdir(join(dir, 'd', 'sub'), { recursive: true });
      await writeFile(join(dir, 'd', 'b.txt'), '');
      await writeFile(join(dir, 'd', 'a.txt'), '');
      const r = await fileListTool.execute({ path: 'd' }, ctx(dir));
      expect(r.status).toBe('success');
      expect(r.data).toEqual({
        path: 'd',
        entries: [
          { name: 'sub', type: 'directory' },
          { name: 'a.txt', type: 'file' },
          { name: 'b.txt', type: 'file' },
        ],
      });
      expect(r.content).toBe('Read directory d, 3 entries\nsub/\na.txt\nb.txt');
    });

    it('returns zero entries for an empty directory', async () => {
      await mkdir(join(dir, 'empty'), { recursive: true });
      const r = await fileListTool.execute({ path: 'empty' }, ctx(dir));
      expect(r.data).toEqual({ path: 'empty', entries: [] });
      expect(r.content).toBe('Read directory empty, 0 entries');
    });

    it('reports a missing directory', async () => {
      const r = await fileListTool.execute({ path: 'nope' }, ctx(dir));
      expect(r.error).toBe('Directory not found: nope');
    });

    it('reports a path that is a file', async () => {
      await writeFile(join(dir, 'f.txt'), 'x');
      const r = await fileListTool.execute({ path: 'f.txt' }, ctx(dir));
      expect(r.error).toBe('Path is not a directory: f.txt');
    });
  });

  it('rejects path traversal outside the workspace', async () => {
    const r = await fileReadTool.execute({ path: '../../etc/passwd' }, ctx(dir));
    expect(r.status).toBe('error');
    expect(r.error).toMatch(/outside|invalid path/i);
  });

  it('accepts an absolute path inside the workspace root', async () => {
    await mkdir(join(dir, 'inside'), { recursive: true });
    await writeFile(join(dir, 'inside', 'a.txt'), 'hello');
    const r = await fileReadTool.execute({ path: join(dir, 'inside', 'a.txt') }, ctx(dir));
    expect(r.status).toBe('success');
    expect((r.data as { content: string }).content).toBe('hello');
  });

  it('rejects an absolute path outside the workspace root', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'legion-outside-'));
    try {
      await writeFile(join(outside, 'a.txt'), 'outside');
      const r = await fileReadTool.execute({ path: join(outside, 'a.txt') }, ctx(dir));
      expect(r.status).toBe('error');
      expect(r.error).toMatch(/outside/i);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects an absolute path that escapes with ..', async () => {
    const r = await fileReadTool.execute({ path: `${dir}/../escape.txt` }, ctx(dir));
    expect(r.status).toBe('error');
    expect(r.error).toMatch(/outside/i);
  });

  describe('file_read', () => {
    it('returns structured data and numbered model content', async () => {
      await writeFile(join(dir, 'a.txt'), 'one\ntwo\n');
      const r = await fileReadTool.execute({ path: 'a.txt' }, ctx(dir));
      expect(r.status).toBe('success');
      expect(r.data).toEqual({ path: 'a.txt', offset: 1, lineCount: 2, content: 'one\ntwo' });
      expect(r.content).toBe('Read file a.txt, lines 1-2\n1: one\n2: two');
    });

    it('pages with offset and limit and sets next when lines remain', async () => {
      await writeFile(join(dir, 'n.txt'), 'a\nb\nc\nd\n');
      const r = await fileReadTool.execute({ path: 'n.txt', offset: 2, limit: 2 }, ctx(dir));
      expect(r.data).toEqual({
        path: 'n.txt',
        offset: 2,
        lineCount: 2,
        next: 4,
        content: 'b\nc',
      });
      expect(r.content).toBe(
        'Read file n.txt, lines 2-3\n2: b\n3: c\n[Output truncated. Continue reading with offset: 4]',
      );
    });

    it('does not count a trailing newline as an extra line', async () => {
      await writeFile(join(dir, 't.txt'), 'only\n');
      const r = await fileReadTool.execute({ path: 't.txt' }, ctx(dir));
      expect((r.data as { lineCount: number }).lineCount).toBe(1);
    });

    it('returns zero lines for an empty file', async () => {
      await writeFile(join(dir, 'e.txt'), '');
      const r = await fileReadTool.execute({ path: 'e.txt' }, ctx(dir));
      expect(r.data).toEqual({ path: 'e.txt', offset: 1, lineCount: 0, content: '' });
      expect(r.content).toBe('Read file e.txt, 0 lines');
    });

    it('reports an offset past the end', async () => {
      await writeFile(join(dir, 'p.txt'), 'a\nb\n');
      const r = await fileReadTool.execute({ path: 'p.txt', offset: 5 }, ctx(dir));
      expect(r.data).toEqual({ path: 'p.txt', offset: 5, lineCount: 0, content: '' });
      expect(r.content).toBe(
        'Read file p.txt, 0 lines (offset 5 is past the end; the file has 2 lines)',
      );
    });

    it('clamps very long lines', async () => {
      await writeFile(join(dir, 'long.txt'), 'x'.repeat(2500));
      const r = await fileReadTool.execute({ path: 'long.txt' }, ctx(dir));
      expect(r.content).toContain('... (line truncated to 2000 chars)');
      expect((r.data as { content: string }).content).toBe(
        `${'x'.repeat(2000)}... (line truncated to 2000 chars)`,
      );
    });

    it('truncates output over 50 KB on a line boundary and sets next', async () => {
      const line = 'y'.repeat(40);
      await writeFile(join(dir, 'big.txt'), Array.from({ length: 3000 }, () => line).join('\n'));
      const r = await fileReadTool.execute({ path: 'big.txt' }, ctx(dir));
      expect(r.status).toBe('success');
      const data = r.data as { lineCount: number; next?: number };
      expect(data.next).toBeGreaterThan(1);
      expect(data.lineCount).toBeLessThan(3000);
      expect(r.content).toContain('[Output truncated. Continue reading with offset:');
      expect(Buffer.byteLength(r.content as string, 'utf8')).toBeLessThanOrEqual(50 * 1024);
    });

    it('caps limit at 2000 lines even when a larger limit is requested', async () => {
      await writeFile(join(dir, 'many.txt'), Array.from({ length: 3000 }, () => 'z').join('\n'));
      const r = await fileReadTool.execute({ path: 'many.txt', limit: 5000 }, ctx(dir));
      expect(r.status).toBe('success');
      const data = r.data as { lineCount: number; next?: number };
      expect(data.lineCount).toBeLessThanOrEqual(2000);
      expect(data.next).toBeDefined();
    });

    it('rejects binary files', async () => {
      await writeFile(join(dir, 'bin.txt'), 'abc\u0000def');
      const r = await fileReadTool.execute({ path: 'bin.txt' }, ctx(dir));
      expect(r.error).toBe('Cannot read binary file: bin.txt');
    });

    it('reports a missing file', async () => {
      const r = await fileReadTool.execute({ path: 'missing.txt' }, ctx(dir));
      expect(r.error).toBe('File not found: missing.txt');
    });

    it('reports a directory and points at file_list', async () => {
      await mkdir(join(dir, 'd'), { recursive: true });
      const r = await fileReadTool.execute({ path: 'd' }, ctx(dir));
      expect(r.error).toBe('Path is a directory, use file_list: d');
    });

    it('rejects invalid offset and limit', async () => {
      const badOffset = await fileReadTool.execute({ path: 'x', offset: 0 }, ctx(dir));
      expect(badOffset.error).toBe('offset must be at least 1');
      const badLimit = await fileReadTool.execute({ path: 'x', limit: 0 }, ctx(dir));
      expect(badLimit.error).toBe('limit must be at least 1');
    });

    it('rejects non-integer offset and limit', async () => {
      await writeFile(join(dir, 'n.txt'), 'a\nb\nc\n');
      const fractionalOffset = await fileReadTool.execute({ path: 'n.txt', offset: 1.5 }, ctx(dir));
      expect(fractionalOffset.error).toBe('offset must be a positive integer');
      const fractionalLimit = await fileReadTool.execute({ path: 'n.txt', limit: 2.5 }, ctx(dir));
      expect(fractionalLimit.error).toBe('limit must be a positive integer');
      const nanOffset = await fileReadTool.execute({ path: 'n.txt', offset: Number.NaN }, ctx(dir));
      expect(nanOffset.error).toBe('offset must be a positive integer');
      const nanLimit = await fileReadTool.execute({ path: 'n.txt', limit: Number.NaN }, ctx(dir));
      expect(nanLimit.error).toBe('limit must be a positive integer');
    });

    it('caps an oversized limit at exactly 2000 lines and reports next 2001', async () => {
      await writeFile(join(dir, 'many.txt'), Array.from({ length: 3000 }, () => 'z').join('\n'));
      const r = await fileReadTool.execute({ path: 'many.txt', limit: 5000 }, ctx(dir));
      expect(r.status).toBe('success');
      expect(r.data).toMatchObject({ lineCount: 2000, next: 2001 });
    });

    it('rejects non-regular files', async () => {
      await symlink('/dev/null', join(dir, 'dev'));
      const r = await fileReadTool.execute({ path: 'dev' }, ctx(dir));
      expect(r.error).toBe('Path is not a regular file: dev');
    });

    describe('plain exact mode', () => {
      it('rejects invalid UTF-8 with a structured unsupported error', async () => {
        const bytes = Buffer.from([0x61, 0xff, 0x62]);
        await writeFile(join(dir, 'bad.txt'), bytes);
        const r = await fileReadTool.execute({ path: 'bad.txt', mode: 'exact' }, ctx(dir));
        expect(r).toMatchObject({ status: 'error', data: { code: 'unsupported' } });
        expect(await readFile(join(dir, 'bad.txt'))).toEqual(bytes);
      });

      it('enforces the 1 MiB bound', async () => {
        await writeFile(join(dir, 'big.txt'), 'a'.repeat(1024 * 1024 + 1));
        const r = await fileReadTool.execute({ path: 'big.txt', mode: 'exact' }, ctx(dir));
        expect(r).toMatchObject({ status: 'error', data: { code: 'unsupported' } });
      });

      it('reads exactly 1 MiB of valid UTF-8 text', async () => {
        const source = 'a'.repeat(1024 * 1024);
        await writeFile(join(dir, 'limit.txt'), source);
        const r = await fileReadTool.execute({ path: 'limit.txt', mode: 'exact' }, ctx(dir));
        expect(r).toMatchObject({ status: 'success', data: { text: source } });
      });
    });
  });

  describe('file_edit', () => {
    it('replaces a unique exact match', async () => {
      await writeFile(join(dir, 'a.txt'), 'const x = 1;\nconst y = 2;\n');
      const r = await fileEditTool.execute(
        { path: 'a.txt', oldString: 'const x = 1;', newString: 'const x = 10;' },
        ctx(dir),
      );
      expect(r.status).toBe('success');
      expect(r.data).toEqual({ path: 'a.txt', replacements: 1 });
      expect(r.content).toBe('Edited a.txt (1 replacement)');
      expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('const x = 10;\nconst y = 2;\n');
    });

    it('replaces every occurrence when replaceAll is true', async () => {
      await writeFile(join(dir, 'a.txt'), 'foo\nfoo\nfoo\n');
      const r = await fileEditTool.execute(
        { path: 'a.txt', oldString: 'foo', newString: 'bar', replaceAll: true },
        ctx(dir),
      );
      expect(r.status).toBe('success');
      expect(r.data).toEqual({ path: 'a.txt', replacements: 3 });
      expect(r.content).toBe('Edited a.txt (3 replacements)');
      expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('bar\nbar\nbar\n');
    });

    it('fails when oldString is not found', async () => {
      await writeFile(join(dir, 'a.txt'), 'hello\n');
      const r = await fileEditTool.execute(
        { path: 'a.txt', oldString: 'missing', newString: 'x' },
        ctx(dir),
      );
      expect(r.error).toBe(
        'Could not find oldString in a.txt. It must match exactly, including whitespace and indentation.',
      );
    });

    it('fails on multiple matches without replaceAll', async () => {
      await writeFile(join(dir, 'a.txt'), 'foo foo\n');
      const r = await fileEditTool.execute(
        { path: 'a.txt', oldString: 'foo', newString: 'bar' },
        ctx(dir),
      );
      expect(r.error).toBe(
        'Found 2 matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true.',
      );
    });

    it('fails when oldString and newString are identical', async () => {
      await writeFile(join(dir, 'a.txt'), 'hello\n');
      const r = await fileEditTool.execute(
        { path: 'a.txt', oldString: 'hello', newString: 'hello' },
        ctx(dir),
      );
      expect(r.error).toBe('No changes to apply: oldString and newString are identical.');
    });

    it('fails when oldString is empty', async () => {
      await writeFile(join(dir, 'a.txt'), 'hello\n');
      const r = await fileEditTool.execute(
        { path: 'a.txt', oldString: '', newString: 'x' },
        ctx(dir),
      );
      expect(r.error).toBe(
        'oldString must not be empty. Use file_write to create or overwrite a file.',
      );
    });

    it('reports a missing file', async () => {
      const r = await fileEditTool.execute(
        { path: 'missing.txt', oldString: 'a', newString: 'b' },
        ctx(dir),
      );
      expect(r.error).toBe('File not found: missing.txt');
    });

    it('reports a directory', async () => {
      await mkdir(join(dir, 'd'), { recursive: true });
      const r = await fileEditTool.execute({ path: 'd', oldString: 'a', newString: 'b' }, ctx(dir));
      expect(r.error).toBe('Path is a directory: d');
    });

    it('preserves indentation around the replacement', async () => {
      await writeFile(join(dir, 'ind.txt'), '  if (x) {\n    y();\n  }\n');
      const r = await fileEditTool.execute(
        { path: 'ind.txt', oldString: '    y();', newString: '    z();' },
        ctx(dir),
      );
      expect(r.status).toBe('success');
      expect(await readFile(join(dir, 'ind.txt'), 'utf8')).toBe('  if (x) {\n    z();\n  }\n');
    });

    it('matches CRLF only when oldString contains CRLF', async () => {
      await writeFile(join(dir, 'crlf.txt'), 'a\r\nb\r\n');
      const ok = await fileEditTool.execute(
        { path: 'crlf.txt', oldString: 'a\r\nb', newString: 'A\r\nB' },
        ctx(dir),
      );
      expect(ok.status).toBe('success');
      const bad = await fileEditTool.execute(
        { path: 'crlf.txt', oldString: 'A\nB', newString: 'x' },
        ctx(dir),
      );
      expect(bad.status).toBe('error');
    });

    it('rejects binary files', async () => {
      await writeFile(join(dir, 'bin.txt'), 'abc\u0000def');
      const r = await fileEditTool.execute(
        { path: 'bin.txt', oldString: 'abc', newString: 'x' },
        ctx(dir),
      );
      expect(r.error).toBe('Cannot edit binary file: bin.txt');
    });

    it('rejects malformed arguments before touching the file', async () => {
      await writeFile(join(dir, 'a.txt'), 'hello\n');

      const badPath = await fileEditTool.execute(
        { path: 42, oldString: 'hello', newString: 'x' },
        ctx(dir),
      );
      expect(badPath.error).toBe('path must be a string');

      const badOld = await fileEditTool.execute(
        { path: 'a.txt', oldString: 42, newString: 'x' },
        ctx(dir),
      );
      expect(badOld.error).toBe('oldString must be a string');

      const badNew = await fileEditTool.execute(
        { path: 'a.txt', oldString: 'hello', newString: 42 },
        ctx(dir),
      );
      expect(badNew.error).toBe('newString must be a string');

      const badReplaceAll = await fileEditTool.execute(
        { path: 'a.txt', oldString: 'hello', newString: 'x', replaceAll: 'yes' },
        ctx(dir),
      );
      expect(badReplaceAll.error).toBe('replaceAll must be a boolean');

      expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('hello\n');
    });

    it('rejects invalid UTF-8 and leaves the bytes unchanged', async () => {
      const bytes = Buffer.from([0x61, 0xff, 0x62]);
      await writeFile(join(dir, 'bad.txt'), bytes);
      const r = await fileEditTool.execute(
        { path: 'bad.txt', oldString: 'a', newString: 'A' },
        ctx(dir),
      );
      expect(r.error).toBe('File is not valid UTF-8: bad.txt');
      expect(await readFile(join(dir, 'bad.txt'))).toEqual(bytes);
    });

    it('rejects non-regular files', async () => {
      await symlink('/dev/null', join(dir, 'dev'));
      const r = await fileEditTool.execute(
        { path: 'dev', oldString: 'a', newString: 'b' },
        ctx(dir),
      );
      expect(r.error).toBe('Path is not a regular file: dev');
    });
  });

  describe('file_write', () => {
    it('reports created true for new files and false for overwrites', async () => {
      const first = await fileWriteTool.execute({ path: 'notes/a.txt', content: 'one' }, ctx(dir));
      expect(first.data).toEqual({ path: 'notes/a.txt', created: true });
      expect(first.content).toBe('Created file successfully: notes/a.txt');

      const second = await fileWriteTool.execute({ path: 'notes/a.txt', content: 'two' }, ctx(dir));
      expect(second.data).toEqual({ path: 'notes/a.txt', created: false });
      expect(second.content).toBe('Wrote file successfully: notes/a.txt');
    });

    it('enforces the 1 MiB bound for a plain conditional save', async () => {
      await writeFile(join(dir, 'note.txt'), 'original');
      const read = await fileReadTool.execute({ path: 'note.txt', mode: 'exact' }, ctx(dir));
      const revision = (read.data as { revision: string }).revision;
      const oversized = await fileWriteTool.execute(
        { path: 'note.txt', mode: 'conditional', revision, content: 'a'.repeat(1024 * 1024 + 1) },
        ctx(dir),
      );
      expect(oversized).toMatchObject({ status: 'error', data: { code: 'unsupported' } });
      expect(await readFile(join(dir, 'note.txt'), 'utf8')).toBe('original');

      const malformed = await fileWriteTool.execute(
        { path: 'note.txt', mode: 'conditional', revision, content: '\ud800' },
        ctx(dir),
      );
      expect(malformed).toMatchObject({ status: 'error', data: { code: 'unsupported' } });
      expect(await readFile(join(dir, 'note.txt'), 'utf8')).toBe('original');

      const exact = await fileWriteTool.execute(
        { path: 'note.txt', mode: 'conditional', revision, content: 'a'.repeat(1024 * 1024) },
        ctx(dir),
      );
      expect(exact.status).toBe('success');
    });
  });
});

const enrollmentEnv = 'LEGION_GUARDED_FILE_ROOTS';

describe.runIf(process.platform === 'linux')('guarded workspace boundary', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legion-guarded-'));
    vi.stubEnv(enrollmentEnv, JSON.stringify([dir]));
    vi.resetModules();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it('never falls back to legacy mutation for a root with missing staging', async () => {
    const { fileWriteTool, fileEditTool } = await import('./file-tools.js');
    await writeFile(join(dir, 'note'), 'original');
    expect(
      (await fileWriteTool.execute({ path: 'note', content: 'changed' }, ctx(dir))).status,
    ).toBe('error');
    expect(
      (
        await fileEditTool.execute(
          { path: 'note', oldString: 'original', newString: 'changed' },
          ctx(dir),
        )
      ).status,
    ).toBe('error');
    expect(
      (await fileWriteTool.execute({ path: 'note', content: 'changed' }, ctx(`${dir}/.`))).status,
    ).toBe('error');
    expect(await readFile(join(dir, 'note'), 'utf8')).toBe('original');
    const other = await mkdtemp(join(tmpdir(), 'legion-unconfigured-'));
    try {
      expect(
        (await fileWriteTool.execute({ path: 'note', content: 'unconfigured' }, ctx(other))).status,
      ).toBe('success');
      expect(await readFile(join(other, 'note'), 'utf8')).toBe('unconfigured');
      expect(
        (
          await fileEditTool.execute(
            { path: 'note', oldString: 'unconfigured', newString: 'edited' },
            ctx(other),
          )
        ).status,
      ).toBe('success');
      expect(await readFile(join(other, 'note'), 'utf8')).toBe('edited');
      await symlink(dir, join(other, 'alias'));
      expect(
        (
          await fileWriteTool.execute(
            { path: 'note', content: 'aliased' },
            ctx(join(other, 'alias')),
          )
        ).status,
      ).toBe('error');
      expect(await readFile(join(dir, 'note'), 'utf8')).toBe('original');
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it('resolves only at the queue head and releases ownership after a refusal', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    await mkdir(join(dir, 'parent'));
    await writeFile(join(dir, 'parent/file'), 'sentinel');
    const { guardedOperation, guardedPath } = await import('./workspace-path.js');
    const first = guardedOperation(dir, undefined, async () => {
      await rename(join(dir, 'parent'), join(dir, 'moved'));
      await symlink('moved', join(dir, 'parent'));
    });
    const refused = guardedOperation(dir, undefined, (root) =>
      guardedPath(root, 'parent/file', 'file'),
    );
    const next = guardedOperation(dir, undefined, (root) =>
      guardedPath(root, 'moved/file', 'file'),
    );
    await first;
    await expect(refused).rejects.toMatchObject({ code: 'invalid_path' });
    expect(await readFile((await next).target, 'utf8')).toBe('sentinel');
  });

  it('lists hidden and unsupported entries without granting access to them', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    await writeFile(join(dir, '.hidden'), 'text');
    await symlink('missing', join(dir, 'link'));
    await writeFile(Buffer.concat([Buffer.from(dir + '/'), Buffer.from([255])]), 'text');
    const { fileListTool } = await import('./file-tools.js');
    const listed = await fileListTool.execute({ path: '.', mode: 'guarded' }, ctx(dir));
    expect(listed.data).toMatchObject({
      rootId: expect.any(String),
      entries: expect.arrayContaining([
        { name: '.hidden', type: 'file', path: '.hidden', deleteToken: expect.any(String) },
        { name: 'link', type: 'other' },
        { name: '.legion-files-stage', type: 'directory' },
        { name: '\ufffd', type: 'file' },
      ]),
    });
    expect(
      await fileListTool.execute({ path: '.', mode: 'guarded', rootId: 'obsolete' }, ctx(dir)),
    ).toMatchObject({ status: 'error', data: { code: 'workspace_changed' } });
    expect(
      await fileListTool.execute({ path: '.legion-files-stage', mode: 'guarded' }, ctx(dir)),
    ).toMatchObject({ status: 'error' });
  });

  it('reads complete bounded UTF-8 text and supplies a revision', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    const { fileReadTool } = await import('./file-tools.js');
    const open = () => fileReadTool.execute({ path: 'note', mode: 'exact' }, ctx(dir));
    for (const source of [
      '',
      '\ufeff',
      '\ufeff' + 'é'.repeat(3000) + '\r\nend \r\n',
      'a'.repeat(1024 * 1024),
    ]) {
      await writeFile(join(dir, 'note'), source);
      expect(await open()).toMatchObject({
        status: 'success',
        data: {
          text: source.replace(/^\ufeff/, '').replaceAll('\r\n', '\n'),
          revision: expect.any(String),
          bom: source.startsWith('\ufeff'),
          eol: source.includes('\r\n') ? 'crlf' : 'lf',
        },
      });
    }
    for (const invalid of [
      Buffer.from([255]),
      '\0',
      '\ufeff\ufeff',
      'a\rb',
      'a\r\nb\n',
      'a'.repeat(1024 * 1024 + 1),
    ]) {
      await writeFile(join(dir, 'note'), invalid);
      expect(await open()).toMatchObject({ status: 'error', data: { code: 'unsupported' } });
    }
  });

  it('publishes a complete conditional save and returns a fresh caller-bound revision', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    await writeFile(join(dir, 'note'), 'original', { mode: 0o750 });
    const { fileReadTool, fileWriteTool } = await import('./file-tools.js');
    const read = await fileReadTool.execute({ path: 'note', mode: 'exact' }, ctx(dir));
    const write = (revision: unknown, content: string, caller = ctx(dir)) =>
      fileWriteTool.execute({ path: 'note', mode: 'conditional', revision, content }, caller);
    const original = (read.data as { revision: string }).revision;
    const different = ctx(dir);
    different.participant.id = 'different';
    expect(await write(original, 'not authorized', different)).toMatchObject({
      status: 'error',
      data: { code: 'conflict' },
    });
    const tampered = original.split('.')[0] + '.' + Buffer.alloc(32).toString('base64url');
    expect(await write(tampered, 'tampered')).toMatchObject({
      status: 'error',
      data: { code: 'conflict' },
    });
    expect(await readFile(join(dir, 'note'), 'utf8')).toBe('original');
    const saved = await write(original, 'new\r\n');
    expect(saved).toMatchObject({ status: 'success', data: { revision: expect.any(String) } });
    expect((await stat(join(dir, 'note'))).mode & 0o777).toBe(0o750);
    expect(await write(original, 'stale')).toMatchObject({
      status: 'error',
      data: { code: 'conflict' },
    });
    expect(await readFile(join(dir, 'note'), 'utf8')).toBe('new\r\n');
    expect((await write((saved.data as { revision: string }).revision, 'again')).status).toBe(
      'success',
    );
    expect(await readFile(join(dir, 'note'), 'utf8')).toBe('again');
  });

  it('rejects an enrolled root replacement before using its entries', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    const { fileListTool } = await import('./file-tools.js');
    const moved = `${dir}-old`;
    await rename(dir, moved);
    try {
      await mkdir(dir);
      await writeFile(join(dir, 'replacement'), 'must not list');
      expect(await fileListTool.execute({ path: '.', mode: 'guarded' }, ctx(dir))).toMatchObject({
        status: 'error',
        data: { code: 'workspace_unavailable' },
      });
    } finally {
      await rm(moved, { recursive: true, force: true });
    }
  });

  it('loops over actual staged byte counts and refuses a partial stage when writing fails', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    await writeFile(join(dir, 'note'), 'original');
    const fs = await import('node:fs/promises');
    let fail = true;
    vi.doMock('node:fs/promises', () => ({
      ...fs,
      open: async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args);
        if (args[1] === 'wx') {
          const write = handle.write.bind(handle);
          vi.spyOn(handle, 'write').mockImplementation((async (
            buffer: Buffer,
            offset: number,
            length: number,
            position: number,
          ) => {
            if (offset > 0 && fail) throw new Error('secret draft and absolute path');
            return write(buffer, offset, Math.min(length, 2), position);
          }) as typeof handle.write);
        }
        return handle;
      },
    }));
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { fileReadTool, fileWriteTool } = await import('./file-tools.js');
      const open = await fileReadTool.execute({ path: 'note', mode: 'exact' }, ctx(dir));
      const revision = (open.data as { revision: string }).revision;
      const save = () =>
        fileWriteTool.execute(
          { path: 'note', mode: 'conditional', revision, content: 'complete' },
          ctx(dir),
        );
      const failed = await save();
      expect(failed).toMatchObject({ status: 'error', data: { code: 'unexpected' } });
      expect(JSON.stringify(failed)).not.toContain('secret draft');
      expect(JSON.stringify(failed)).not.toContain(dir);
      expect(await readFile(join(dir, 'note'), 'utf8')).toBe('original');
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('secret draft');
      expect(await fs.readdir(join(dir, '.legion-files-stage'))).toEqual([]);
      const create = () =>
        fileWriteTool.execute({ mode: 'create', path: 'new', content: 'complete' }, ctx(dir));
      expect(await create()).toMatchObject({ status: 'error', data: { code: 'unexpected' } });
      await expect(stat(join(dir, 'new'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readdir(join(dir, '.legion-files-stage'))).toEqual([]);
      fail = false;
      expect(await create()).toMatchObject({ status: 'success' });
      expect(await readFile(join(dir, 'new'), 'utf8')).toBe('complete');
      expect((await save()).status).toBe('success');
      expect(await readFile(join(dir, 'note'), 'utf8')).toBe('complete');
    } finally {
      diagnostic.mockRestore();
      vi.doUnmock('node:fs/promises');
    }
  });

  it('rejects special metadata and distinguishes a committed save with a lost result', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    const path = join(dir, 'note');
    await writeFile(path, 'original');
    await chmod(path, 0o1700);
    const fs = await import('node:fs/promises');
    let published = false;
    vi.doMock('node:fs/promises', () => ({
      ...fs,
      rename: async (source: string, target: string) => {
        await fs.rename(source, target);
        published = true;
      },
      open: async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args);
        if (args[1] === 'wx') {
          const getStat = handle.stat.bind(handle);
          vi.spyOn(handle, 'stat').mockImplementation(((...input: Parameters<typeof getStat>) => {
            if (published) return Promise.reject(new Error('secret absolute path'));
            return getStat(...input);
          }) as typeof getStat);
        }
        return handle;
      },
    }));
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { fileReadTool, fileWriteTool } = await import('./file-tools.js');
      const open = () => fileReadTool.execute({ path: 'note', mode: 'exact' }, ctx(dir));
      const revisionOf = async () => ((await open()).data as { revision: string }).revision;
      const save = (revision: string) =>
        fileWriteTool.execute(
          { path: 'note', mode: 'conditional', revision, content: 'updated' },
          ctx(dir),
        );
      expect(await save(await revisionOf())).toMatchObject({
        status: 'error',
        data: { code: 'metadata_not_preservable' },
      });
      expect(await readFile(path, 'utf8')).toBe('original');
      await chmod(path, 0o700);
      const revision = await revisionOf();
      expect(await save(revision)).toMatchObject({
        status: 'error',
        data: { code: 'outcome_unknown' },
      });
      expect(await readFile(path, 'utf8')).toBe('updated');
      expect(await save(revision)).toMatchObject({ status: 'error', data: { code: 'conflict' } });
      expect((await open()).status).toBe('success');
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('secret absolute path');
    } finally {
      diagnostic.mockRestore();
      vi.doUnmock('node:fs/promises');
    }
  });

  it('keeps the original and disables staging when cleanup itself fails', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    const target = join(dir, 'note');
    await writeFile(target, 'original');
    await chmod(target, 0o1700);
    const fs = await import('node:fs/promises');
    vi.doMock('node:fs/promises', () => ({
      ...fs,
      unlink: async () => {
        throw new Error('private staging path');
      },
    }));
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { fileReadTool, fileWriteTool, fileListTool } = await import('./file-tools.js');
      const open = () => fileReadTool.execute({ mode: 'exact', path: 'note' }, ctx(dir));
      const save = (revision: string) =>
        fileWriteTool.execute(
          { mode: 'conditional', path: 'note', revision, content: 'draft' },
          ctx(dir),
        );
      expect(await save(((await open()).data as { revision: string }).revision)).toMatchObject({
        status: 'error',
        data: { code: 'metadata_not_preservable' },
      });
      expect(await readFile(target, 'utf8')).toBe('original');
      await chmod(target, 0o700);
      expect(await save(((await open()).data as { revision: string }).revision)).toMatchObject({
        status: 'error',
        data: { code: 'staging_unavailable' },
      });
      expect((await fileListTool.execute({ mode: 'guarded', path: '.' }, ctx(dir))).status).toBe(
        'success',
      );
      expect(await fs.readdir(join(dir, '.legion-files-stage'))).toHaveLength(1);
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('private staging path');
    } finally {
      diagnostic.mockRestore();
      vi.doUnmock('node:fs/promises');
    }
  });

  it('counts the BOM in the save limit and preserves CRLF bytes and ordinary metadata', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    const target = join(dir, 'note');
    await writeFile(target, 'original');
    await chmod(target, 0o751);
    const before = await stat(target);
    const { fileReadTool, fileWriteTool } = await import('./file-tools.js');
    const read = await fileReadTool.execute({ mode: 'exact', path: 'note' }, ctx(dir));
    const revision = (read.data as { revision: string }).revision;
    const save = (content: string) =>
      fileWriteTool.execute({ mode: 'conditional', path: 'note', revision, content }, ctx(dir));
    const exact = '\ufeff' + 'a'.repeat(1024 * 1024 - 5) + '\r\n';
    expect(await save(exact + 'b')).toMatchObject({
      status: 'error',
      data: { code: 'unsupported' },
    });
    expect(await readFile(target, 'utf8')).toBe('original');
    expect((await save(exact)).status).toBe('success');
    expect(await readFile(target)).toEqual(Buffer.from(exact));
    const after = await stat(target);
    expect([after.uid, after.gid, after.mode]).toEqual([before.uid, before.gid, before.mode]);
  });

  it('creates text without replacing an existing destination', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    const { fileWriteTool } = await import('./file-tools.js');
    const create = (content: string) =>
      fileWriteTool.execute({ mode: 'create', path: 'note', content }, ctx(dir));
    const [first, second] = await Promise.all([create('first'), create('second')]);
    expect(first.status).toBe('success');
    expect(second).toMatchObject({ status: 'error', data: { code: 'collision' } });
    expect(await readFile(join(dir, 'note'), 'utf8')).toBe('first');
    expect((await stat(join(dir, 'note'))).nlink).toBe(1);
  });

  it('makes only one directory and does not create missing parents', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    const { fileTools } = await import('./file-tools.js');
    const make = (path: string) =>
      fileTools.find((tool) => tool.name === 'file_mkdir')?.execute({ path }, ctx(dir));
    expect(await make('missing/child')).toMatchObject({
      status: 'error',
      data: { code: 'missing' },
    });
    expect(await stat(join(dir, 'missing')).catch(() => null)).toBeNull();
    expect(await make('new')).toMatchObject({ status: 'success' });
    expect((await stat(join(dir, 'new'))).isDirectory()).toBe(true);
    expect(await make('new')).toMatchObject({ status: 'error', data: { code: 'collision' } });
  });

  it('moves only to absent destinations with the first queued move winning', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    await mkdir(join(dir, 'into'));
    await writeFile(join(dir, 'first'), 'first');
    await writeFile(join(dir, 'second'), 'second');
    const { fileTools } = await import('./file-tools.js');
    const move = (path: string, destination: string) =>
      fileTools
        .find((tool) => tool.name === 'file_rename')
        ?.execute({ path, destination }, ctx(dir));
    const [first, second] = await Promise.all([
      move('first', 'into/target'),
      move('second', 'into/target'),
    ]);
    expect(first).toMatchObject({ status: 'success', data: { moved: true } });
    expect(second).toMatchObject({ status: 'error', data: { code: 'collision' } });
    expect(await readFile(join(dir, 'into/target'), 'utf8')).toBe('first');
    expect(await readFile(join(dir, 'second'), 'utf8')).toBe('second');
    expect(await move('second', 'second')).toMatchObject({
      status: 'success',
      data: { moved: false },
    });
    expect(await move('gone', 'gone')).toMatchObject({ status: 'error' });
  });

  it('does not delete replacements or nonempty directories', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    await mkdir(join(dir, 'nonempty'));
    await writeFile(join(dir, 'nonempty/sentinel'), 'kept');
    await writeFile(join(dir, 'entry'), 'A');
    await writeFile(join(dir, 'replacement'), 'B');
    const { fileTools, fileListTool } = await import('./file-tools.js');
    const tool = (name: string) => fileTools.find((tool) => tool.name === name)!;
    const tokens = async () =>
      (
        (await fileListTool.execute({ path: '.', mode: 'guarded' }, ctx(dir))).data as {
          entries: { path: string; deleteToken: string }[];
        }
      ).entries;
    const token = (entries: Awaited<ReturnType<typeof tokens>>, path: string) =>
      entries.find((entry) => entry.path === path)?.deleteToken;
    const entries = await tokens();
    const remove = (path: string, deleteToken: unknown) =>
      tool('file_delete').execute({ path, deleteToken }, ctx(dir));
    const other = ctx(dir);
    other.participant.id = 'other';
    expect(
      await tool('file_delete').execute(
        { path: 'entry', deleteToken: token(entries, 'entry') },
        other,
      ),
    ).toMatchObject({ status: 'error', data: { code: 'conflict' } });
    expect(await readFile(join(dir, 'entry'), 'utf8')).toBe('A');
    expect(await remove('entry', undefined)).toMatchObject({
      status: 'error',
      data: { code: 'conflict' },
    });
    expect(await remove('nonempty', token(entries, 'nonempty'))).toMatchObject({
      status: 'error',
      data: { code: 'not_empty' },
    });
    expect(
      (await tool('file_rename').execute({ path: 'entry', destination: 'old' }, ctx(dir))).status,
    ).toBe('success');
    expect(
      (await tool('file_rename').execute({ path: 'replacement', destination: 'entry' }, ctx(dir)))
        .status,
    ).toBe('success');
    expect(await remove('entry', token(entries, 'entry'))).toMatchObject({
      status: 'error',
      data: { code: 'conflict' },
    });
    expect(await readFile(join(dir, 'entry'), 'utf8')).toBe('B');
    expect(await readFile(join(dir, 'nonempty/sentinel'), 'utf8')).toBe('kept');
    expect(await remove('entry', token(await tokens(), 'entry'))).toMatchObject({
      status: 'success',
    });
    await expect(stat(join(dir, 'entry'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports baseline freshness only for an immediate child of the listed folder', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    await mkdir(join(dir, 'folder'));
    await writeFile(join(dir, 'folder/note'), 'original');
    const { fileReadTool, fileListTool, fileWriteTool } = await import('./file-tools.js');
    const read = await fileReadTool.execute({ mode: 'exact', path: 'folder/note' }, ctx(dir));
    const baseline = (read.data as { revision: string }).revision;
    const list = (path: string) =>
      fileListTool.execute(
        { mode: 'guarded', path, watchedPath: 'folder/note', baseline },
        ctx(dir),
      );
    expect((await list('.')).data).not.toHaveProperty('baselineCurrent');
    expect((await list('folder')).data).toMatchObject({ baselineCurrent: true });
    expect(
      (
        await fileWriteTool.execute(
          { mode: 'conditional', path: 'folder/note', revision: baseline, content: 'new' },
          ctx(dir),
        )
      ).status,
    ).toBe('success');
    expect((await list('folder')).data).toMatchObject({ baselineCurrent: false });
  });

  it('refuses hard-linked files for guarded reads and mutations', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    const { fileReadTool, fileWriteTool, fileListTool } = await import('./file-tools.js');
    await writeFile(join(dir, 'note'), 'original');
    const revision = (
      (await fileReadTool.execute({ mode: 'exact', path: 'note' }, ctx(dir))).data as {
        revision: string;
      }
    ).revision;
    await link(join(dir, 'note'), join(dir, 'hard'));
    expect(await fileReadTool.execute({ mode: 'exact', path: 'note' }, ctx(dir))).toMatchObject({
      status: 'error',
      data: { code: 'unsupported' },
    });
    expect(
      await fileWriteTool.execute(
        { mode: 'conditional', path: 'note', revision, content: 'changed' },
        ctx(dir),
      ),
    ).toMatchObject({ status: 'error', data: { code: 'conflict' } });
    const entries = (
      (await fileListTool.execute({ mode: 'guarded', path: '.' }, ctx(dir))).data as {
        entries: { name: string; type: string; path?: string }[];
      }
    ).entries;
    expect(entries.find((entry) => entry.name === 'note')).toMatchObject({ type: 'file' });
    expect(entries.find((entry) => entry.name === 'note')?.path).toBeUndefined();
    expect(entries.find((entry) => entry.name === 'hard')?.path).toBeUndefined();
    expect(await readFile(join(dir, 'note'), 'utf8')).toBe('original');
  });

  it('deletes an empty directory', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    await mkdir(join(dir, 'empty'));
    const { fileListTool, fileTools } = await import('./file-tools.js');
    const entries = (
      (await fileListTool.execute({ mode: 'guarded', path: '.' }, ctx(dir))).data as {
        entries: { name: string; deleteToken?: string }[];
      }
    ).entries;
    const token = entries.find((entry) => entry.name === 'empty')?.deleteToken;
    expect(
      await fileTools
        .find((tool) => tool.name === 'file_delete')!
        .execute({ path: 'empty', deleteToken: token }, ctx(dir)),
    ).toMatchObject({ status: 'success' });
    await expect(stat(join(dir, 'empty'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('moves a directory subtree and rejects moving a folder into itself', async () => {
    await mkdir(join(dir, '.legion-files-stage'), { mode: 0o700 });
    await mkdir(join(dir, 'dir', 'sub'), { recursive: true });
    await writeFile(join(dir, 'dir', 'sub', 'note'), 'kept');
    const { fileTools } = await import('./file-tools.js');
    const rename = fileTools.find((tool) => tool.name === 'file_rename')!;
    expect(await rename.execute({ path: 'dir', destination: 'dir/sub' }, ctx(dir))).toMatchObject({
      status: 'error',
      data: { code: 'invalid_destination' },
    });
    expect(
      await rename.execute({ path: 'dir', destination: 'dir/../other' }, ctx(dir)),
    ).toMatchObject({ status: 'error', data: { code: 'invalid_path' } });
    expect(await readFile(join(dir, 'dir', 'sub', 'note'), 'utf8')).toBe('kept');
    expect(await rename.execute({ path: 'dir', destination: 'moved' }, ctx(dir))).toMatchObject({
      status: 'success',
      data: { moved: true },
    });
    expect(await readFile(join(dir, 'moved', 'sub', 'note'), 'utf8')).toBe('kept');
    await expect(stat(join(dir, 'dir'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects malformed nonempty configuration when loading file tools', async () => {
    vi.stubEnv(enrollmentEnv, '["relative"]');
    await expect(import('./file-tools.js')).rejects.toThrow(enrollmentEnv);
  });
});
