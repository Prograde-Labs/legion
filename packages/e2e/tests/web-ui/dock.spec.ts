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

    // Arrange the tool-call conversation entirely via API: the mock provider
    // answers E2E_REASONING_SCENARIO by emitting a list_participants tool call.
    const sent = data<{ conversationId: string }>(
      await api.execute(token, 'communicate', {
        to: agent,
        message: 'E2E_REASONING_SCENARIO',
      }),
    );

    await page.goto(`/#/chat/${sent.conversationId}`);
    const summary = page.locator('[data-test="tool-group"] > summary');
    const chip = page.locator('[data-test="tool-chip"]').first();
    await expect(summary).toHaveText('1 tool call');
    await summary.click();
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-test="dock-root"]')).toBeHidden();

    await chip.click();
    const dock = page.locator('[data-test="dock-root"]');
    await expect(dock).toBeVisible();
    await expect(page.locator('[data-test="dock-tab"]').first()).toBeVisible();
    await expect(dock).toHaveAttribute('role', 'complementary');
    await expect(dock.locator('[data-test="readable-result"]')).toContainText('operator');
    const modelOutput = dock.locator('[data-test="model-output"]');
    const outputText = modelOutput.locator('pre');
    await expect(outputText).toBeHidden();
    await modelOutput.getByText('Model output', { exact: true }).click();
    await expect(outputText).toBeVisible();
    const modelText = await outputText.textContent();
    expect(JSON.parse(modelText!)).toMatchObject({ status: 'success', data: expect.anything() });
    await expect(modelOutput.getByRole('button', { name: 'Copy model output' })).toBeVisible();
    await modelOutput.getByText('Model output', { exact: true }).click();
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
    const phoneOutput = dialog.locator('[data-test="model-output"]');
    const phoneText = phoneOutput.locator('pre');
    await expect(phoneText).toBeHidden();
    await phoneOutput.getByText('Model output', { exact: true }).tap();
    await expect(phoneText).toBeVisible();
    expect(await phoneText.textContent()).toBe(modelText);
    expect(await phoneText.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
      await phoneText.evaluate((el) => el.clientWidth),
    );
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
                  toolCalls: [{ id: 'sub-chat', name: 'communicate', arguments: {} }],
                  toolResults: [
                    {
                      id: 'sub-chat',
                      name: 'communicate',
                      result: { status: 'success', data: child },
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
    await page.locator('[data-test="tool-chip"]').click();
    const subChat = page
      .getByRole('complementary', { name: 'Chat details' })
      .getByRole('region', { name: 'Conversation messages' });
    await expect(subChat.getByText('Sub-chat line 65.', { exact: true })).toBeInViewport();
    expect(await subChat.evaluate((el) => el.scrollHeight)).toBeGreaterThan(
      await subChat.evaluate((el) => el.clientHeight),
    );
    await subChat.evaluate((el) => (el.scrollTop = 0));
    await expect(subChat.getByText('Sub-chat line 1.', { exact: true })).toBeInViewport();
  });
});
