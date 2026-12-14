import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

let fixture: string;
let workspace: string;
let server: ChildProcess | undefined;
const baseURL = 'http://127.0.0.1:4319';
const password = 'files-fixture-password';
const entry = fileURLToPath(new URL('../../../runtime/bin/legion.js', import.meta.url));

async function start() {
  server = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      HOME: fixture,
      PORT: '4319',
      LEGION_WORKSPACE: fixture,
      LEGION_BOOTSTRAP_PASSWORD: password,
      LEGION_GUARDED_FILE_ROOTS: JSON.stringify([workspace]),
    },
    stdio: 'ignore',
  });
  await expect
    .poll(
      async () => {
        if (server?.exitCode != null) return false;
        try {
          return (await fetch(`${baseURL}/api/health`)).ok;
        } catch {
          return false;
        }
      },
      { timeout: 12000 },
    )
    .toBe(true);
}
async function stop() {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
  server = undefined;
}
async function signIn(page: Page) {
  const response = await page.request.post(`${baseURL}/api/auth/login`, {
    data: { name: 'Operator', password },
  });
  expect(response.ok()).toBe(true);
  const { token, participantId } = await response.json();
  await page.addInitScript(
    ({ token, participantId }) => {
      localStorage.setItem('legion-token', token);
      localStorage.setItem('legion-participant-id', participantId);
    },
    { token, participantId },
  );
  await page.goto(`${baseURL}/#/files`);
}

test.describe('guarded workspace Files', () => {
  test.skip(process.platform !== 'linux', 'Files enrollment requires Linux');
  test.beforeEach(async ({}, info) => {
    fixture = await mkdtemp(join(tmpdir(), 'legion-files-e2e-'));
    workspace = join(fixture, 'files');
    await mkdir(join(workspace, '.legion-files-stage'), { recursive: true, mode: 0o700 });
    await mkdir(join(fixture, '.legion'));
    await writeFile(
      join(fixture, '.legion/config.json'),
      JSON.stringify({ version: '2', server: { host: '127.0.0.1' } }),
    );
    await mkdir(join(workspace, 'Docs', 'Guides'), { recursive: true });
    await writeFile(join(workspace, 'Docs', 'Guides', 'guide.txt'), 'Nested guide');
    await writeFile(join(workspace, 'welcome.txt'), '\ufeffWelcome\r\nSample text\r\n');
    await start();
    if (info.title === 'does not open a denied workspace route') return;
    await stop();
    const participant = join(fixture, '.legion/collective/participants/operator.json');
    const current = JSON.parse(await readFile(participant, 'utf8'));
    current.workspaceRoot = workspace;
    const names = [
      'file_list',
      'file_read',
      ...(info.title.startsWith('edits')
        ? ['file_write', 'file_mkdir', 'file_rename', 'file_delete']
        : []),
    ];
    for (const name of names) current.tools[name] = 'auto';
    await writeFile(participant, JSON.stringify(current));
    await start();
  });
  test.afterEach(async () => {
    await stop();
    if (fixture) await rm(fixture, { recursive: true, force: true });
  });

  test('edits a real file and confirms deletion', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'welcome.txt', exact: true }).click();
    const text = page.getByRole('textbox', { name: 'File contents' });
    await expect(text).toHaveValue('Welcome\nSample text\n');
    await text.fill('Edited\nSample text\n');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('File saved.')).toBeVisible();
    expect(await readFile(join(workspace, 'welcome.txt'), 'utf8')).toBe(
      '\ufeffEdited\r\nSample text\r\n',
    );
    const deleteEntry = page.getByRole('button', { name: 'Delete welcome.txt' });
    const dialog = page.getByRole('dialog');
    for (const dismiss of ['Escape', 'Enter']) {
      await deleteEntry.focus();
      await page.keyboard.press('Enter');
      await expect(dialog).toContainText('"welcome.txt"');
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await page.keyboard.press(dismiss);
      await expect(dialog).toBeHidden();
      await expect(deleteEntry).toBeFocused();
    }
    await expect(page.getByRole('button', { name: 'welcome.txt', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Delete welcome.txt' }).click();
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByText('Entry deleted.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'welcome.txt', exact: true })).toHaveCount(0);
  });

  test('edits nested files in a full-width tree and creates in the selected folder', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1800, height: 950 });
    await signIn(page);
    const explorer = page.getByRole('complementary', { name: 'Workspace browser' });
    const navigation = page
      .getByRole('navigation')
      .filter({ has: page.getByRole('link', { name: 'Workspaces', exact: true }) });
    await expect(navigation.getByRole('link').nth(2)).toHaveAccessibleName('Processes');
    await expect(navigation.getByRole('link').nth(3)).toHaveAccessibleName('Workspaces');
    await expect(navigation.getByRole('link').nth(4)).toHaveAccessibleName('Config');
    await expect(page.getByRole('link', { name: 'Workspaces', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByRole('heading', { name: 'Files', exact: true })).toHaveCount(0);
    await expect(explorer.getByRole('button', { name: 'Refresh', exact: true })).toBeVisible();
    const docs = explorer
      .getByRole('list', { name: 'Workspace files' })
      .getByRole('button', { name: 'Docs', exact: true });
    await expect(docs).toHaveAttribute('aria-expanded', 'false');
    await docs.focus();
    await page.keyboard.press('Enter');
    await expect(docs).toHaveAttribute('aria-expanded', 'true');
    await explorer.getByRole('button', { name: 'Guides', exact: true }).click();
    await explorer.getByRole('button', { name: 'Refresh', exact: true }).hover();
    await expect(explorer.locator('[data-test="entry-Guides"]')).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)',
    );
    await expect(explorer.getByRole('button', { name: 'welcome.txt', exact: true })).toBeVisible();
    await explorer.getByRole('button', { name: 'guide.txt', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'File contents' })).toHaveValue('Nested guide');
    const panes = page.locator('.files-frame');
    const bounds = await panes.boundingBox();
    expect(bounds?.x).toBe(0);
    expect(bounds?.width).toBe(1800);
    expect((bounds?.y ?? 0) + (bounds?.height ?? 0)).toBe(950);
    await explorer.getByRole('button', { name: 'New file' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Docs/Guides');
    await dialog.getByRole('textbox', { name: 'Name' }).fill('new.txt');
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(explorer.getByRole('button', { name: 'new.txt', exact: true })).toBeVisible();
    expect(await readFile(join(workspace, 'Docs', 'Guides', 'new.txt'), 'utf8')).toBe('');
    await docs.click();
    await expect(explorer.getByRole('button', { name: 'guide.txt', exact: true })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'File contents' })).toHaveValue('Nested guide');
    await page.setViewportSize({ width: 1100, height: 265 });
    const scrollArea = page.locator('.files-page');
    expect(await scrollArea.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await page.getByRole('textbox', { name: 'File contents' }).scrollIntoViewIfNeeded();
    await expect(page.getByRole('textbox', { name: 'File contents' })).toBeInViewport();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await panes.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(
      await panes.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length),
    ).toBe(1);
  });

  test('edits a file at the UTF-8 limit through the real HTTP transport', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'welcome.txt', exact: true }).click();
    const text = page.getByRole('textbox', { name: 'File contents' });
    await expect(text).toHaveValue('Welcome\nSample text\n');
    // The original BOM contributes three bytes; quotes force the JSON envelope past 1 MiB.
    const draft = '"'.repeat(1024 * 1024 - 3);
    await text.fill(draft);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('File saved.')).toBeVisible();
    expect(await readFile(join(workspace, 'welcome.txt'), 'utf8')).toBe('\ufeff' + draft);
  });

  test('browses and finds text with read-only grants', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'welcome.txt', exact: true }).click();
    await page.getByRole('textbox', { name: 'Find in file' }).fill('Sample');
    await page.getByRole('button', { name: 'Find next' }).click();
    await expect(page.getByText('Match at character 9')).toBeVisible();
    await expect(
      page.getByRole('button', { name: /^(Save|New file|New folder|Move|Delete)/ }),
    ).toHaveCount(0);
  });

  test('does not open a denied workspace route', async ({ page }) => {
    const fileCalls: string[] = [];
    page.on('request', (req) => {
      if (!req.url().includes('/api/execute') || req.method() !== 'POST') return;
      const tool = req.postDataJSON()?.tool;
      if (typeof tool === 'string' && tool.startsWith('file_')) fileCalls.push(tool);
    });
    await signIn(page);
    await expect(
      page.getByText('Files requires direct permission to list and read files.'),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Workspaces', exact: true })).toHaveCount(0);
    expect(fileCalls).toEqual([]);
  });
});
