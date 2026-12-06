import { test, expect } from '../../fixtures/index.js';

function data<T>(response: { result: { status: string; data?: T; error?: string } }): T {
  expect(response.result.status, response.result.error).toBe('success');
  return response.result.data as T;
}

test.describe('Message forks', () => {
  let token: string;

  test.beforeAll(async ({ api, connInfo }) => {
    const login = await api.login('operator', connInfo.password);
    token = login.token;
    data(
      await api.execute(token, 'save_provider', {
        name: 'fork-e2e-provider',
        type: 'openai-compatible',
        baseUrl: `${connInfo.mockProviderUrl}/v1`,
        apiKey: 'test-key',
        priority: 10,
      }),
    );
  });

  test('editing a user message creates a sibling branch and the pager navigates it', async ({
    authPage,
    api,
  }) => {
    const { page } = authPage;
    const agent = `fork-agent-${Date.now()}`;
    data(
      await api.execute(token, 'create_agent', {
        id: agent,
        name: agent,
        systemPrompt: 'You are a deterministic e2e agent.',
        model: { provider: 'fork-e2e-provider', model: 'mock-model' },
        tools: {},
      }),
    );

    const sent = data<{ conversationId: string }>(
      await api.execute(token, 'communicate', {
        to: agent,
        message: 'FORK_ORIGINAL hello original',
      }),
    );

    await page.goto(`/#/chat/${sent.conversationId}`);
    const userMsg = page.locator('[data-test="msg"]', { hasText: 'FORK_ORIGINAL' }).first();
    await expect(userMsg).toBeVisible({ timeout: 15_000 });

    const actions = userMsg.getByRole('button', { name: 'Message actions' });
    const editor = page.getByRole('textbox', { name: 'Edit message' });
    const send = page.getByRole('button', { name: 'Send as new branch' });
    await actions.click();
    await page.getByRole('button', { name: 'Edit as new branch' }).click();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('FORK_ORIGINAL hello original');
    expect((await editor.boundingBox())?.width).toBeGreaterThan(400);
    await editor.press('Escape');
    await expect(actions).toBeFocused();
    await expect(editor).toHaveCount(0);

    await page.setViewportSize({ width: 375, height: 667 });
    await actions.click();
    await page.getByRole('button', { name: 'Edit as new branch' }).click();
    await expect(editor).toBeFocused();
    const mobileEditor = (await editor.boundingBox())!;
    expect(mobileEditor.width).toBeGreaterThan(250);
    expect(mobileEditor.x + mobileEditor.width).toBeLessThanOrEqual(375);
    await editor.fill('FORK_EDITED hello edited');
    await expect(send).toBeInViewport();
    await send.click();

    // Edited branch becomes active; pager proves two siblings exist.
    const pager = page.locator('[data-test="fork-pager"]').first();
    await expect(pager).toContainText('2/2', { timeout: 15_000 });
    await expect(
      page.locator('[data-test="msg"]', { hasText: 'FORK_EDITED' }).first(),
    ).toBeVisible();

    // Next arrow switches back to the original sibling (switch_conversation_branch).
    await page.locator('[data-test="fork-next"]').first().click();
    await expect(
      page.locator('[data-test="msg"]', { hasText: 'FORK_ORIGINAL' }).first(),
    ).toBeVisible();
    // The edited node remains in the tree (fork pager still shows 2 siblings).
    await expect(pager).toContainText('1/2');
    await actions.click();
    await page.getByRole('button', { name: 'Edit as new branch' }).click();
    await expect(pager).toBeHidden();
    await editor.press('Escape');
    await expect(pager).toBeVisible();
  });

  test('re-running an assistant message creates an alternative that survives reload', async ({
    authPage,
    api,
  }) => {
    const { page } = authPage;
    const agent = `rerun-agent-${Date.now()}`;
    data(
      await api.execute(token, 'create_agent', {
        id: agent,
        name: agent,
        systemPrompt: 'You are a deterministic e2e agent.',
        model: { provider: 'fork-e2e-provider', model: 'mock-model' },
        tools: {},
      }),
    );
    const { conversationId } = data<{ conversationId: string }>(
      await api.execute(token, 'communicate', { to: agent, message: 'Regenerate this answer' }),
    );
    const { messages } = data<{ messages: { id: string; role: string }[] }>(
      await api.execute(token, 'get_conversation', { conversationId }),
    );
    const original = messages.find((message) => message.role === 'assistant')!;
    const followUp = 'Original branch follow-up';
    data(await api.execute(token, 'communicate', { to: agent, message: followUp, conversationId }));
    await page.goto(`/#/chat/${conversationId}`);
    const originalRow = page.locator(`[data-message-id="${original.id}"]`);
    const followUpRow = page.locator('[data-test="bubble"]').getByText(followUp, { exact: true });
    await expect(followUpRow).toBeVisible();
    await originalRow.getByRole('button', { name: 'Message actions' }).click();
    await page.getByRole('button', { name: 'Re-run', exact: true }).click();

    const pager = page.locator('[data-test="fork-pager"]');
    await expect(pager).toContainText('2/2');
    await expect(originalRow).toHaveCount(0);
    await expect(followUpRow).toHaveCount(0);

    await page
      .locator('[data-test="msg"]')
      .filter({ has: pager })
      .getByRole('button', { name: 'Message actions' })
      .click();
    await page.getByRole('button', { name: 'Re-run', exact: true }).click();
    await expect(pager).toContainText('3/3');

    await page.reload();
    await expect(pager).toContainText('3/3');
    await page.locator('[data-test="fork-next"]').click();
    await expect(originalRow).toBeVisible();
    await expect(followUpRow).toBeVisible();
    await expect(pager).toContainText('1/3');
    await page
      .locator('[data-test="msg"]')
      .filter({ has: followUpRow })
      .getByRole('button', { name: 'Message actions' })
      .click();
    await page.getByRole('button', { name: 'Edit as new branch' }).click();
    await expect(pager).toBeHidden();
    await page.getByRole('textbox', { name: 'Edit message' }).press('Escape');
    await expect(pager).toBeVisible();
  });
});
