import { test, expect } from '../../fixtures/index.js';

function data<T>(response: { result: { status: string; data?: T; error?: string } }): T {
  expect(response.result.status, response.result.error).toBe('success');
  return response.result.data as T;
}

test.describe('Tool dock', () => {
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
    const chip = page.locator('[data-test="tool-chip"]').first();
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-test="dock-root"]')).toBeHidden();

    await chip.click();
    const dock = page.locator('[data-test="dock-root"]');
    await expect(dock).toBeVisible();
    await expect(page.locator('[data-test="dock-tab"]').first()).toBeVisible();
    await expect(dock).toHaveAttribute('role', 'complementary');
    const width = (await dock.boundingBox())!.width;
    await page.getByRole('separator', { name: 'Resize chat details' }).press('ArrowLeft');
    expect((await dock.boundingBox())!.width).toBeGreaterThan(width);
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeInViewport();
    await page.screenshot({ path: info.outputPath('desktop-details.png') });

    await page.setViewportSize({ width: 390, height: 740 });
    const dialog = page.getByRole('dialog', { name: 'Chat details' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Close chat details' })).toBeFocused();
    await expect(dialog.locator('[data-test="panel-tool"]')).toContainText('list_participants');
    await page.screenshot({ path: info.outputPath('phone-details.png') });
    await page.keyboard.press('Escape');
    await expect(dock).toBeHidden();
    await expect(chip).toBeFocused();
    await chip.click();
    await dialog.locator('[data-test="dock-tab-close"]').first().click();
    await expect(dialog).toBeHidden();
  });
});
