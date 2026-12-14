import { test, expect } from '../../fixtures/index.js';
import type { WebSocketRoute } from '@playwright/test';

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

  test('keeps reasoning and tool activity open as a live reply becomes history', async ({
    authPage,
    api,
  }, info) => {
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
    const toolGroup = page.locator('[data-test="tool-group"]');
    const toolSummary = toolGroup.locator(':scope > summary');
    const chip = toolGroup.locator('[data-test="tool-chip"]');
    try {
      await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled();
      await page.screenshot({ path: info.outputPath('desktop-streaming.png') });
      await reasoning.locator('summary').click();
      await expect(reasoning).toHaveJSProperty('open', true);
      await expect(page).toHaveURL(/#\/chat\/[^/]+$/);
      const liveReply = page.locator('[data-test="streaming-part"]', {
        has: reasoning,
      });
      await expect(liveReply.getByText('final reasoning answer', { exact: true })).toBeVisible();
      await expect(page.getByText('temporary preface', { exact: true })).toBeVisible();
      await expect(toolSummary).toContainText('1 tool call');
      await expect(chip).toBeHidden();
      await toolSummary.press('Enter');
      await expect(toolGroup).toHaveJSProperty('open', true);
      await expect(chip).toBeVisible();
      await expect(chip).toBeDisabled();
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
    await expect(toolGroup).toHaveJSProperty('open', true);
    await expect(toolSummary).toHaveText('1 tool call');
    await expect(chip).toBeVisible();
    await expect(chip).toBeEnabled();
    await expect(page.locator('[data-test="composer-send"]')).toBeEnabled();

    await page.reload();
    await expect(toolSummary).toHaveText('1 tool call');
    await expect(chip).toBeHidden();
    await toolSummary.press('Space');
    await expect(chip).toBeVisible();
    await toolSummary.press('Space');
    await expect(chip).toBeHidden();
  });

  test('keeps a desktop reader in place through a second reply', async ({
    authPage,
    api,
  }, info) => {
    const { page } = authPage;
    await page.setViewportSize({ width: 1440, height: 900 });
    const agent = `reading-agent-${Date.now()}`;
    data(
      await api.execute(token, 'create_agent', {
        id: agent,
        name: 'Reading agent',
        systemPrompt: 'You are a deterministic e2e agent.',
        model: { provider: 'chat-e2e-provider', model: 'mock-model' },
        tools: {},
      }),
    );
    const { conversationId } = data<{ conversationId: string }>(
      await api.execute(token, 'communicate', {
        to: agent,
        message: [
          ...Array.from({ length: 65 }, (_, i) => `Paragraph ${i + 1} for the reading test.`),
          `\`\`\`text\n${'a long code line '.repeat(80)}\n\`\`\``,
          `| ${'Wide heading '.repeat(20)} | Value |\n| --- | --- |\n| One | Two |`,
        ].join('\n\n'),
      }),
    );
    await page.goto(`/#/chat/${conversationId}`);
    const transcript = page.getByRole('region', { name: 'Conversation messages' });
    const jump = page.getByRole('button', { name: /Jump to latest/ });
    await expect(transcript.getByText('Paragraph 1 for the reading test.')).toBeAttached();
    expect(await transcript.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
      await transcript.evaluate((el) => el.clientWidth),
    );
    await transcript.evaluate((el) => (el.scrollTop = 90));
    await expect(jump).toBeVisible();
    const input = page.getByRole('textbox', { name: 'Message' });
    await input.fill('A second message\nwith another line');
    await page.screenshot({ path: info.outputPath('desktop-multiline.png') });
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(transcript.getByText('mock response', { exact: true })).toHaveCount(2);
    await expect(page.locator('[data-test="streaming-part"]')).toHaveCount(0);
    expect(await transcript.evaluate((el) => el.scrollTop)).toBe(90);
    await jump.click();
    await expect(jump).toBeHidden();
    await expect(transcript.getByText('mock response', { exact: true }).last()).toBeInViewport();
  });

  test('keeps the draft and interruption notice while visiting Participants', async ({
    authPage,
    api,
  }) => {
    const { page } = authPage;
    const agent = `interrupted-agent-${Date.now()}`;
    data(
      await api.execute(token, 'create_agent', {
        id: agent,
        name: 'Interrupted agent',
        systemPrompt: 'You are a deterministic e2e agent.',
        model: { provider: 'chat-e2e-provider', model: 'mock-model' },
        tools: {},
      }),
    );
    const { conversationId } = data<{ conversationId: string }>(
      await api.execute(token, 'communicate', { to: agent, message: 'Initial message' }),
    );
    const socket = Promise.withResolvers<WebSocketRoute>();
    await page.routeWebSocket('**/ws', (route) => {
      route.connectToServer();
      socket.resolve(route);
    });
    let sends = 0;
    page.on('request', (request) => {
      if (
        request.url().endsWith('/api/execute') &&
        request.postDataJSON()?.tool === 'communicate'
      ) {
        sends++;
      }
    });

    await page.goto(`/#/chat/${conversationId}`);
    const input = page.getByRole('textbox', { name: 'Message' });
    await input.fill('E2E_REASONING_SCENARIO');
    const send = page.getByRole('button', { name: 'Send', exact: true });
    await send.click();
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled();
    await input.fill('Follow-up written during the reply');
    await page.getByRole('link', { name: 'Participants' }).click();
    await expect(page).toHaveURL(/#\/participants$/);
    await (await socket.promise).close({ code: 1011, reason: 'Test connection interruption' });
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    await page.locator(`[data-id="${conversationId}"] button`).first().click();

    const recovery = page.locator('[data-test="send-recovery"]');
    await expect(recovery).toContainText('The connection was interrupted.');
    await expect(input).toHaveValue('Follow-up written during the reply');
    await expect(send).toBeDisabled();
    await recovery.getByRole('button', { name: 'Refresh conversation', exact: true }).click();
    await expect(send).toBeEnabled();
    await expect(recovery.getByRole('button', { name: 'Dismiss', exact: true })).toHaveCount(0);
    await recovery.getByRole('button', { name: 'Put earlier text back in draft' }).click();
    await expect(input).toHaveValue('E2E_REASONING_SCENARIO\n\nFollow-up written during the reply');
    expect(sends).toBe(1);
  });

  test.describe('phone chat', () => {
    test.use({
      viewport: { width: 390, height: 740 },
      isMobile: true,
      hasTouch: true,
    });

    test('switches drafts, recovers a failed send, and fits landscape', async ({
      authPage,
      api,
    }, info) => {
      const { page } = authPage;
      const agent = `phone-agent-${Date.now()}`;
      data(
        await api.execute(token, 'create_agent', {
          id: agent,
          name: 'Phone agent',
          systemPrompt: 'You are a deterministic e2e agent.',
          model: { provider: 'chat-e2e-provider', model: 'mock-model' },
          tools: {},
        }),
      );
      const first = data<{ conversationId: string }>(
        await api.execute(token, 'communicate', { to: agent, message: 'First phone thread' }),
      );
      const second = data<{ conversationId: string }>(
        await api.execute(token, 'communicate', { to: agent, message: 'Second phone thread' }),
      );
      await page.goto(`/#/chat/${first.conversationId}`);
      const input = page.getByRole('textbox', { name: 'Message' });
      await expect(input).toBeInViewport();
      await page.screenshot({ path: info.outputPath('phone-empty-composer.png') });
      await input.fill('first draft\nsecond line');
      await page.getByRole('button', { name: 'Open conversations' }).tap();
      const directory = page.getByRole('dialog', { name: 'Conversations' });
      await expect(directory.getByRole('heading')).toBeFocused();
      await expect(
        directory.getByRole('searchbox', { name: 'Search conversations' }),
      ).toBeVisible();
      await expect(directory.locator(`[data-id="${first.conversationId}"]`)).toContainText(
        'Phone agent',
      );
      await page.screenshot({ path: info.outputPath('phone-directory.png') });
      await page.locator(`[data-id="${second.conversationId}"] button`).first().tap();
      await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
      await expect(input).toBeEmpty();
      await input.fill('different draft');
      await page.getByRole('button', { name: 'Open conversations' }).tap();
      await page.locator(`[data-id="${first.conversationId}"] button`).first().tap();
      await expect(input).toHaveValue('first draft\nsecond line');

      let sends = 0;
      await page.route('**/api/execute', async (route) => {
        if (route.request().postDataJSON()?.tool === 'communicate') {
          sends++;
          await route.abort('connectionreset');
        } else await route.continue();
      });
      const send = page.getByRole('button', { name: 'Send', exact: true });
      await send.tap();
      await expect(
        page.getByText('Delivery could not be confirmed.', { exact: false }),
      ).toBeVisible();
      await expect(send).toBeDisabled();
      await expect(input).toHaveValue('first draft\nsecond line');
      await page.getByRole('button', { name: 'Refresh conversation', exact: true }).tap();
      await expect(send).toBeEnabled();
      expect(sends).toBe(1);
      await page.getByRole('button', { name: 'Dismiss', exact: true }).tap();

      await page.setViewportSize({ width: 740, height: 320 });
      await expect(input).toBeInViewport();
      await expect(send).toBeInViewport();
      await page.screenshot({ path: info.outputPath('phone-landscape.png') });
    });
  });
});
