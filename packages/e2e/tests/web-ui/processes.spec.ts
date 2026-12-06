import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from '../../fixtures/index.js';

test.beforeEach(async ({ authPage, api }) => {
  const { participantId, token } = authPage;
  for (const tool of [
    'list_processes',
    'get_process',
    'start_process',
    'read_process_output',
    'watch_process',
    'cancel_stream',
    'write_process_input',
    'stop_process',
    'delete_process',
  ]) {
    const { result } = await api.execute(token, 'set_tool_policy', {
      participantId,
      policy: 'auto',
      tool,
    });
    expect(result.status, result.error).toBe('success');
  }
});

test('accepts terminal input and replays output after a socket reconnect', async ({
  authPage,
  api,
  connInfo,
}) => {
  test.skip(process.platform === 'win32', 'Uses a Bash fixture');
  const { page, token } = authPage;
  await writeFile(
    join(connInfo.workspaceDir, 'tty-fixture.cjs'),
    String.raw`
      const { stdin, stdout } = process;
      stdin.setRawMode(true);
      stdout.write('\x1b[?1049h\x1b[2J');
      function paint() {
        stdout.write('\x1b[H\x1b[2K\x1b[32mSize ' + stdout.columns + ' x ' + stdout.rows + '\x1b[0m');
      }
      stdout.on('resize', paint);
      paint();
      stdin.on('data', (data) => {
        if (data.includes(3)) {
          stdout.write('\x1b[?1049l');
          process.exit(0);
        }
        if (data.includes(122)) stdout.write('\r\nReplay marker');
      });
    `,
  );

  let disconnect: (() => Promise<void>) | undefined;
  await page.routeWebSocket('**/ws', (route) => {
    const server = route.connectToServer();
    disconnect ??= async () => {
      await route.close({ code: 1001 });
      await server.close({ code: 1001 });
    };
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/processes');
  await page.getByRole('link', { name: 'New process' }).click();
  await page.getByLabel('Command', { exact: true }).fill('bash');
  for (const arg of ['--noprofile', '--norc']) {
    await page.getByRole('button', { name: 'Add argument' }).click();
    await page.locator('[data-test="process-argument"]').last().fill(arg);
  }
  await page.getByText('Interactive terminal (TTY)', { exact: true }).click();
  await page.getByRole('button', { name: 'Start process' }).click();
  const lines = page.locator('[data-test="process-terminal"] .xterm-rows');
  await expect(lines).toContainText(/bash-.*[#$]/);
  const input = page.getByLabel('Terminal input');
  await page.locator('[data-test="process-terminal"] .xterm').click();

  await page.keyboard.type('printf testx');
  await input.press('Backspace');
  await input.press('Enter');
  await expect(lines).toContainText(/testbash-/);
  await input.press('ArrowUp');
  await input.press('Enter');
  await expect(lines.getByText(/testbash-/)).toHaveCount(2);
  await input.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', "printf 'café ┌─┐ 中文 🙂\\n'");
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData }));
  });
  await input.press('Enter');
  await expect(lines.getByText('café ┌─┐ 中文 🙂', { exact: true })).toBeVisible();
  await page.keyboard.type('node ./tty-fixture.cjs');
  await input.press('Enter');
  await expect(lines).toContainText(/Size \d+ x \d+/);
  await input.press('Escape');
  await input.press('Tab');
  await expect(page.getByRole('button', { name: 'Esc', exact: true })).toBeFocused();
  await input.focus();
  const original = (await lines.innerText()).match(/Size \d+ x \d+/)?.[0];
  await page.setViewportSize({ width: 1000, height: 640 });
  await expect
    .poll(async () => (await lines.innerText()).match(/Size \d+ x \d+/)?.[0])
    .not.toBe(original);

  await page.getByRole('link', { name: 'New process' }).click();
  await expect(lines).toHaveCount(0);
  await page.getByRole('link', { name: /bash.*Running/ }).click();
  await expect(lines).toContainText(/Size \d+ x \d+/);

  const processId = page.url().split('/').at(-1)!;
  await disconnect!();
  const result = await api.execute(token, 'write_process_input', { id: processId, data: 'z' });
  expect(result.result.status, result.result.error).toBe('success');
  await expect(lines.getByText('Replay marker', { exact: true })).toHaveCount(1);
  await input.press('Control+c');
  await expect(lines).toContainText(/bash-.*[#$]/);
  await input.press('Control+d');
  await expect(page.getByText('Exit code 0', { exact: true })).toBeVisible();
});

test('launches and manages ordinary output on mobile', async ({ authPage }) => {
  const { page } = authPage;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/processes');
  await page.getByRole('link', { name: 'New process' }).click();
  await page.getByLabel('Command', { exact: true }).fill('node');
  await page.getByLabel('Name (optional)').fill('Mobile output');
  for (const value of [
    '-e',
    'console.log(process.argv[1]); setInterval(() => {}, 1000)',
    'café ┌─┐ 中文 🙂',
  ]) {
    await page.getByRole('button', { name: 'Add argument' }).click();
    await page.locator('[data-test="process-argument"]').last().fill(value);
  }
  await page.getByRole('button', { name: 'Start process' }).click();
  const output = page.getByLabel('Process output');
  await expect(output).toContainText('café ┌─┐ 中文 🙂');
  await expect(page.getByRole('searchbox', { name: 'Search processes' })).toBeHidden();
  await page.getByRole('link', { name: 'All processes' }).click();
  await page.getByRole('searchbox', { name: 'Search processes' }).fill('mobile output');
  await page.getByLabel('Process status').selectOption('running');
  await page.getByRole('link', { name: /Mobile output/ }).focus();
  await page.keyboard.press('Enter');
  await expect(output).toContainText('café ┌─┐ 中文 🙂');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Permanently delete this process and its output?')).toBeVisible();
  await page.getByRole('button', { name: 'Delete process', exact: true }).click();
  await page.getByLabel('Process status').selectOption('all');
  await expect(page.getByRole('link', { name: /Mobile output/ })).toHaveCount(0);
  await expect(page.getByRole('searchbox', { name: 'Search processes' })).toHaveValue(
    'mobile output',
  );
});
