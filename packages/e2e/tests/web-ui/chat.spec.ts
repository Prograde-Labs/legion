import { test, expect } from '../../fixtures/index.js';

function data<T>(response: { result: { status: string; data?: T; error?: string } }): T {
  expect(response.result.status, response.result.error).toBe('success');
  return response.result.data as T;
}

test.describe('Chat UI', () => {
  let token: string;

  test.beforeAll(async ({ api, connInfo }) => {
    const login = await api.login('operator', connInfo.password);
    token = login.token;
    data(
      await api.execute(token, 'save_provider', {
        name: 'chat-e2e-provider',
        type: 'openai-compatible',
        baseUrl: `${connInfo.mockProviderUrl}/v1`,
        apiKey: 'test-key',
        priority: 10,
      }),
    );
  });

  test('landing route is /#/chat after login', async ({ authPage }) => {
    const { page } = authPage;
    await page.goto('/');
    await expect(page).toHaveURL(/#\/chat/);
  });

  test('send a message and see the mock assistant reply stream in', async ({ authPage, api }) => {
    const { page } = authPage;
    const agent = `chat-agent-${Date.now()}`;
    data(
      await api.execute(token, 'create_agent', {
        id: agent,
        name: agent,
        systemPrompt: 'You are a deterministic e2e agent.',
        model: { provider: 'chat-e2e-provider', model: 'mock-model' },
        tools: {},
      }),
    );

    await page.goto('/#/chat');
    const pickerInput = page.locator('[data-test="recipient-picker"] input');
    await pickerInput.click();
    await pickerInput.fill(agent);
    await page.locator('li[data-option]', { hasText: agent }).first().click();

    await page.locator('[data-test="composer-input"]').fill('hello collective');
    await page.keyboard.press('Enter');

    await expect(page.locator('[data-test="msg"]').last()).toBeVisible();
    // The mock provider never echoes the prompt; its canned reply is "mock response".
    await expect(page.locator('.md-content').last()).toContainText('mock response', {
      timeout: 15_000,
    });

    // Second send in the SAME conversation (final-review C1/I1 regression): the
    // non-draft path must render both the new user message and the fresh reply
    // without any navigation. The reply lands as the last article once the
    // stream completes.
    await page.locator('[data-test="composer-input"]').fill('second message');
    await expect(page.locator('[data-test="composer-send"]')).toBeEnabled();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-test="msg"]', { hasText: 'second message' })).toBeVisible();
    await expect(page.locator('.md-content').last()).toContainText('mock response', {
      timeout: 15_000,
    });
  });

  test('keeps reasoning open as a live reply becomes conversation history', async ({
    authPage,
    api,
  }) => {
    const { page } = authPage;
    const agent = `reasoning-agent-${Date.now()}`;
    data(
      await api.execute(token, 'create_agent', {
        id: agent,
        name: agent,
        systemPrompt: 'You are a deterministic e2e agent.',
        model: { provider: 'chat-e2e-provider', model: 'mock-model' },
        tools: { list_participants: 'auto' },
      }),
    );

    const { promise: savedThreadReady, resolve: unblockLoad } = Promise.withResolvers<void>();
    await page.route('**/api/execute?stream=false', async (route) => {
      if (route.request().postDataJSON()?.tool === 'get_conversation') await savedThreadReady;
      await route.continue();
    });

    await page.goto('/#/chat');
    const pickerInput = page.locator('[data-test="recipient-picker"] input');
    await pickerInput.click();
    await pickerInput.fill(agent);
    await page.locator('li[data-option]', { hasText: agent }).first().click();
    await page.locator('[data-test="composer-input"]').fill('E2E_REASONING_SCENARIO');
    await page.keyboard.press('Enter');

    const reasoning = page.locator('details[data-reasoning]', { hasText: 'final reasoning' });
    try {
      await reasoning.locator('summary').click();
      await expect(reasoning).toHaveJSProperty('open', true);
      await expect(page).toHaveURL(/#\/chat\/[^/]+$/);
      const liveReply = page.locator('[data-test="streaming-part"]', {
        has: reasoning,
      });
      await expect(liveReply.getByText('final reasoning answer', { exact: true })).toBeVisible();
      await expect(page.getByText('temporary preface', { exact: true })).toBeVisible();
      const composer = page.locator('[data-test="composer-input"]');
      await composer.fill('follow-up');
      await composer.press('Enter');
      await expect(composer).toHaveValue('follow-up');
      await expect(page.locator('[data-test="composer-send"]')).toBeDisabled();
    } finally {
      unblockLoad();
    }
    await expect(page.locator('[data-test="streaming-part"]')).toHaveCount(0);
    await expect(reasoning).toHaveJSProperty('open', true);
    await expect(page.getByText('final reasoning answer', { exact: true })).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'list_participants' })).toBeEnabled();
    await expect(page.locator('[data-test="composer-send"]')).toBeEnabled();
  });
});
