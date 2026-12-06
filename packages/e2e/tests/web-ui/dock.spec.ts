import { test, expect } from '../../fixtures/index.js';

function data<T>(response: { result: { status: string; data?: T; error?: string } }): T {
  expect(response.result.status, response.result.error).toBe('success');
  return response.result.data as T;
}

test.describe('Tool dock', () => {
  test.use({ hasTouch: true });
  let token: string;

  test.beforeAll(async ({ api, connInfo }) => {
    const login = await api.login('operator', connInfo.password);
    token = login.token;
    data(
      await api.execute(token, 'save_provider', {
        name: 'dock-e2e-provider',
        type: 'openai-compatible',
        baseUrl: `${connInfo.mockProviderUrl}/v1`,
        apiKey: 'test-key',
        priority: 10,
      }),
    );
  });

  test('tool details resize on desktop and become a modal at narrower widths', async ({
    authPage,
    api,
  }, info) => {
    const { page } = authPage;
    await page.setViewportSize({ width: 1440, height: 900 });
    const agent = `dock-agent-${Date.now()}`;
    data(
      await api.execute(token, 'create_agent', {
        id: agent,
        name: agent,
        systemPrompt: 'You are a deterministic e2e agent.',
        model: { provider: 'dock-e2e-provider', model: 'mock-model' },
        tools: { list_participants: 'auto' },
      }),
    );

    await page.goto('/#/chat');
    const picker = page.locator('[data-test="recipient-picker"] input');
    await picker.fill(agent);
    await page.locator('li[data-option]', { hasText: agent }).first().click();
    await page.locator('[data-test="composer-input"]').fill('E2E_REASONING_SCENARIO');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page).toHaveURL(/#\/chat\/[^/]+$/);
    const summary = page.locator('[data-test="tool-group"] > summary');
    const chip = page.locator('[data-test="tool-chip"]').first();
    await expect(summary).toHaveText('1 tool call');
    await summary.click();
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await expect(chip).toBeEnabled();
    await expect(page.locator('[data-test="dock-root"]')).toBeHidden();

    await chip.click();
    const dock = page.locator('[data-test="dock-root"]');
    await expect(dock).toBeVisible();
    await expect(page.locator('[data-test="dock-tab"]').first()).toBeVisible();
    await expect(dock).toHaveAttribute('role', 'complementary');
    const result = dock.locator('[data-test="readable-result"]');
    await expect(result).toBeVisible();
    await expect(result).toContainText('operator');
    const resultText = await result.textContent();
    await expect(dock.getByRole('button', { name: 'Copy raw result' })).toBeVisible();
    const width = (await dock.boundingBox())!.width;
    await page.getByRole('separator', { name: 'Resize chat details' }).press('ArrowLeft');
    expect((await dock.boundingBox())!.width).toBeGreaterThan(width);
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeInViewport();
    await page.screenshot({ path: info.outputPath('desktop-details.png') });

    await summary.press('Enter');
    await expect(chip).toBeHidden();
    await page.getByRole('button', { name: 'Chat details', exact: true }).press('Enter');
    await expect(dock).toBeHidden();
    await expect(summary).toBeFocused();
    await summary.press('Enter');
    await chip.click();

    await page.setViewportSize({ width: 1200, height: 800 });
    const resize = page.getByRole('separator', { name: 'Resize chat details' });
    await expect(resize).toHaveAttribute('aria-valuemax', '432');
    await resize.press('ArrowLeft');
    expect((await dock.boundingBox())!.width).toBe(432);
    await expect(resize).toHaveAttribute('aria-valuenow', '432');

    await page.setViewportSize({ width: 390, height: 740 });
    const dialog = page.getByRole('dialog', { name: 'Chat details' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Close chat details' })).toBeFocused();
    await expect(dialog.locator('[data-test="panel-tool"]')).toContainText('list_participants');
    await expect(result).toBeVisible();
    expect(await result.textContent()).toBe(resultText);
    await page.screenshot({ path: info.outputPath('phone-details.png') });
    await page.keyboard.press('Escape');
    await expect(dock).toBeHidden();
    await expect(chip).toBeFocused();
    await summary.tap();
    await expect(chip).toBeHidden();
    await summary.tap();
    await expect(chip).toBeVisible();
    await chip.click();
    await dialog.locator('[data-test="dock-tab-close"]').first().click();
    await expect(dialog).toBeHidden();

    await page.reload();
    await summary.tap();
    await chip.tap();
    await expect(result).toBeVisible();
    expect(await result.textContent()).toBe(resultText);
  });

  test('scrolls a long sub-chat inside the details pane', async ({ authPage, api }) => {
    const { page } = authPage;
    await page.setViewportSize({ width: 1360, height: 700 });
    const agent = `subchat-agent-${Date.now()}`;
    data(
      await api.execute(token, 'create_agent', {
        id: agent,
        name: 'Sub-chat agent',
        systemPrompt: 'You are a deterministic e2e agent.',
        model: { provider: 'dock-e2e-provider', model: 'mock-model' },
        tools: {},
      }),
    );
    const child = data<{ conversationId: string }>(
      await api.execute(token, 'communicate', {
        to: agent,
        message: Array.from({ length: 65 }, (_, i) => `Sub-chat line ${i + 1}.`).join('\n\n'),
      }),
    );
    const parent = 'subchat-test-parent';
    await page.route('**/api/execute?stream=false', async (route) => {
      const { tool, args } = route.request().postDataJSON();
      if (tool !== 'get_conversation' || args?.conversationId !== parent) {
        await route.continue();
        return;
      }
      await route.fulfill({
        json: {
          result: {
            status: 'success',
            data: {
              id: parent,
              messages: [
                {
                  id: 'parent-reply',
                  role: 'assistant',
                  senderId: agent,
                  recipientId: 'operator',
                  content: 'See the sub-chat.',
                  toolCalls: [
                    { id: 'sub-chat', name: 'communicate', arguments: { to: 'operator' } },
                    { id: 'failed-sub-chat', name: 'communicate', arguments: {} },
                    { id: 'failed-without-message', name: 'communicate', arguments: {} },
                  ],
                  toolResults: [
                    {
                      id: 'sub-chat',
                      name: 'communicate',
                      result: { status: 'success', data: child },
                    },
                    {
                      id: 'failed-sub-chat',
                      name: 'communicate',
                      result: { status: 'error', error: 'Recipient unavailable' },
                    },
                    {
                      id: 'failed-without-message',
                      name: 'communicate',
                      result: { status: 'error' },
                    },
                  ],
                },
              ],
            },
          },
        },
      });
    });
    await page.goto(`/#/chat/${parent}`);
    await page.locator('[data-test="tool-group"] > summary').click();
    const chips = page.locator('[data-test="tool-chip"]');
    await chips.first().click();
    const dock = page.getByRole('complementary', { name: 'Chat details' });
    const subChat = dock.getByRole('region', { name: 'Conversation messages' });
    await expect(subChat.getByText('Sub-chat line 65.', { exact: true })).toBeInViewport();
    expect(await subChat.evaluate((el) => el.scrollHeight)).toBeGreaterThan(
      await subChat.evaluate((el) => el.clientHeight),
    );
    await subChat.evaluate((el) => (el.scrollTop = 0));
    await expect(subChat.getByText('Sub-chat line 1.', { exact: true })).toBeInViewport();
    const inputs = dock.getByText('Inputs', { exact: true });
    await inputs.click();
    await expect(dock.locator('details').first().locator('pre')).toContainText('"to": "operator"');
    await inputs.click();
    const toolResult = dock.locator('[data-test="tool-result-details"]');
    await toolResult.getByText('Tool Result', { exact: true }).click();
    await expect(toolResult.getByRole('button', { name: 'Copy raw result' })).toBeVisible();

    await expect(toolResult.locator('pre')).toContainText(child.conversationId);

    await chips.nth(1).click();
    await expect(dock.getByText('Recipient unavailable', { exact: true })).toBeVisible();
    await expect(dock.locator('[data-test="subchat-empty"]')).toBeHidden();
    await expect(toolResult.getByRole('button', { name: 'Copy raw result' })).toBeVisible();

    await chips.nth(2).click();
    await expect(toolResult.locator('pre')).toBeVisible();
    await expect(toolResult.locator('pre')).toContainText('"status": "error"');
    await expect(dock.locator('[data-test="subchat-empty"]')).toBeHidden();
  });

  test('refreshes a restored result and fits long tool text at both widths', async ({
    authPage,
  }) => {
    const { page } = authPage;
    await page.setViewportSize({ width: 1440, height: 900 });
    const id = 'formatted-tool-result';
    const tool = 'mcp__filesystem__list_directory';
    const content = `  Files:\n${'long-filename-'.repeat(90)}\n`;
    const pending = { status: 'pending_approval', approvalId: 'waiting' };
    await page.addInitScript(
      ({ id, tool, pending }) => {
        const tabId = `turn-call:${JSON.stringify(['tool-reply', 'ls'])}`;
        localStorage.setItem(
          `legion-dock-${id}`,
          JSON.stringify({
            activeId: tabId,
            tabs: [
              {
                id: tabId,
                kind: 'tool-detail',
                title: tool,
                icon: '🔧',
                payload: { tool, messageId: 'tool-reply', callId: 'ls', args: {}, result: pending },
              },
            ],
          }),
        );
      },
      { id, tool, pending },
    );
    await page.route('**/api/execute?stream=false', async (route) => {
      const request = route.request().postDataJSON();
      if (request.tool !== 'get_conversation' || request.args?.conversationId !== id) {
        await route.continue();
        return;
      }
      await route.fulfill({
        json: {
          result: {
            status: 'success',
            data: {
              id,
              messages: [
                {
                  id: 'tool-reply',
                  role: 'assistant',
                  content: '',
                  toolCalls: [{ id: 'ls', name: tool, arguments: {} }],
                  toolResults: [
                    {
                      id: 'ls',
                      name: tool,
                      result: {
                        status: 'success',
                        content,
                        data: [{ name: 'notes.txt', type: 'file' }],
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      });
    });
    await page.goto(`/#/chat/${id}`);
    await expect(page.locator('[data-test="tool-group"] > summary')).toBeVisible();
    await page.getByRole('button', { name: 'Chat details', exact: true }).click();

    const dock = page.locator('[data-test="dock-root"]');
    const text = dock.locator('[data-test="readable-result"] pre');
    await expect(dock.locator('[data-test="panel-status"]')).toHaveText('success');
    await expect(text).toBeVisible();
    expect(await text.textContent()).toBe(content);
    expect(await text.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await dock.getByText('Tool data', { exact: true }).click();
    await expect(dock.getByText('notes.txt', { exact: true })).toBeVisible();

    await page.setViewportSize({ width: 390, height: 740 });
    await expect(page.getByRole('dialog', { name: 'Chat details' })).toBeVisible();
    await expect(text).toBeVisible();
    expect(await text.textContent()).toBe(content);
    expect(await text.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  });
});
