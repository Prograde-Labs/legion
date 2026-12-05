import { test, expect } from '../../fixtures/index.js';

function data<T>(response: { result: { status: string; data?: T; error?: string } }): T {
  expect(response.result.status, response.result.error).toBe('success');
  return response.result.data as T;
}

test.describe('Participants & users', () => {
  let token: string;

  test.beforeAll(async ({ api, connInfo }) => {
    const login = await api.login('operator', connInfo.password);
    token = login.token;
  });

  test('create a user, set a tool policy, then retire it via 2-click confirm', async ({
    authPage,
    api,
  }) => {
    const { page } = authPage;
    const username = `e2e-user-${Date.now()}`;
    await page.goto('/#/participants');

    // The roster controls whether an operator can set credentials. Keep its
    // response pending while typing to exercise the new user's initial load.
    const { promise: rosterReady, resolve: releaseRoster } = Promise.withResolvers<void>();
    await page.route('**/api/execute?stream=false', async (route) => {
      const body = route.request().postDataJSON();
      if (body?.tool === 'list_participants' && body.args?.status === 'all') await rosterReady;
      await route.continue();
    });
    const name = page.getByRole('textbox', { name: 'Name', exact: true });
    try {
      await page.locator('[data-test="new-user"]').click();
      await name.fill(username);
    } finally {
      releaseRoster();
    }
    await page.locator('input[name="new-password"]').fill('e2e-user-pass-1');
    await expect(name).toHaveValue(username);
    await page.locator('input[name="confirm-password"]').fill('e2e-user-pass-1');
    const authority = page.getByRole('button', { name: 'Approval authority', exact: true });
    await authority.click();
    await page.getByRole('combobox', { name: 'Approvable tools' }).fill('communicate');
    await page.getByRole('option', { name: 'communicate', exact: true }).click();
    await page.locator('[data-test="save"]').click();

    const row = page.locator('[data-test="participant-row"]', { hasText: username });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await authority.click();
    await expect(page.getByRole('list', { name: 'Approvable tools' })).toContainText('communicate');

    // Find a policy by name, save, and prove persistence.
    const tools = page.getByRole('button', { name: 'Tool policies', exact: true });
    await tools.click();
    const toolSearch = page.getByRole('searchbox', { name: 'Search tool policies' });
    await toolSearch.fill('communicate');
    const checkbox = page.getByRole('checkbox', { name: 'Allow communicate', exact: true });
    const initiallyChecked = await checkbox.isChecked();
    await checkbox.click();
    await page.locator('[data-test="save"]').click();
    await expect(page.locator('[data-test="editor-error"]')).toHaveCount(0);
    // Force an editor reload: visit another participant, then back.
    await page.locator('[data-test="participant-row"]').first().click();
    await row.click();
    await tools.click();
    await toolSearch.fill('communicate');
    await expect(checkbox).toBeChecked({ checked: !initiallyChecked });

    // Retire is a 2-click confirm.
    const retire = page.locator('[data-test="retire"]');
    await retire.click();
    await expect(retire).toHaveText('Confirm retire');
    await retire.click();
    await expect(page.locator('[data-test="editor-error"]')).toHaveCount(0);
    await expect
      .poll(async () => {
        const participant = data<{ status?: string }>(
          await api.execute(token, 'get_participant', { id: username }),
        );
        return participant.status;
      })
      .toBe('retired');
    await expect(row).toBeHidden();
    await page.getByText('Filters', { exact: true }).click();
    await page.getByLabel('Status', { exact: true }).selectOption('retired');
    await expect(row).toBeVisible();
  });

  test('keeps directory search and agent edits while navigating sections on mobile', async ({
    authPage,
    api,
  }) => {
    const { page, participantId } = authPage;
    const agent = `e2e-profile-${Date.now()}`;
    data(
      await api.execute(token, 'create_agent', {
        id: agent,
        name: 'Responsive profile',
        systemPrompt: 'Original prompt',
        model: { provider: 'openai', model: 'gpt-4o' },
        groups: ['Support'],
        contacts: [participantId],
      }),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#/participants');

    const search = page.getByRole('searchbox', { name: 'Search participants by name or ID' });
    await search.fill(agent);
    const row = page.locator('[data-test="participant-row"]', { hasText: 'Responsive profile' });
    await expect(row).toBeVisible();
    await row.click();
    const prompt = page.getByRole('textbox', { name: 'System prompt' });
    await expect(prompt).toHaveValue('Original prompt');
    await prompt.fill('Unsaved prompt');
    await page.getByRole('button', { name: 'Groups & contacts', exact: true }).click();
    await expect(page.getByRole('checkbox', { name: 'Restrict outbound contacts' })).toBeVisible();
    const outboundGroups = page.getByRole('combobox', { name: 'Outbound groups' });
    await outboundGroups.fill('support');
    await expect(page.getByRole('option')).toHaveText('Support');
    await outboundGroups.press('ArrowDown');
    await outboundGroups.press('Enter');
    await expect(page.getByRole('list', { name: 'Outbound groups' })).toContainText('Support');
    const removeContact = page.getByRole('button', { name: `Remove Operator (${participantId})` });
    await removeContact.click();
    const outbound = page.getByRole('combobox', { name: 'Outbound participants' });
    await outbound.fill(participantId);
    await page.getByRole('option', { name: /Operator/ }).click();
    await expect(removeContact).toBeVisible();
    await expect(prompt).toBeHidden();
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    await expect(prompt).toHaveValue('Unsaved prompt');
    await page.getByRole('button', { name: /Back to directory/ }).click();
    await expect(search).toHaveValue(agent);
    await expect(row).toBeVisible();

    await page.getByRole('button', { name: 'Live map' }).click();
    await expect(search).toBeHidden();
    await page.getByRole('searchbox', { name: 'Search the map' }).fill('support');
    await page.getByRole('button', { name: /^Support / }).click();
    await page.locator('[data-test="topo-node"]', { hasText: 'Responsive profile' }).click();
    await expect(page.getByText('Configured outbound contacts')).toBeVisible();
    await expect(page.getByRole('list', { name: 'Allowed targets' })).toContainText(participantId);
    await page.getByRole('button', { name: 'Open participant' }).click();
    await expect(prompt).toHaveValue('Original prompt');

    await page.getByRole('button', { name: 'Approval authority', exact: true }).click();
    await page.getByRole('combobox', { name: 'Approvable tools' }).fill('communicate');
    await page.getByRole('option', { name: 'communicate', exact: true }).click();
    await page.getByRole('button', { name: 'Save authority' }).click();
    await expect
      .poll(
        async () =>
          data<{ approvalAuthority?: unknown }>(
            await api.execute(token, 'get_participant', { id: agent }),
          ).approvalAuthority,
      )
      .toEqual({ tools: { communicate: true } });
  });

  test('operator cannot be retired from the editor', async ({ authPage }) => {
    const { page } = authPage;
    await page.goto('/#/participants');
    await page.locator('[data-test="participant-row"]', { hasText: 'Operator' }).first().click();

    await expect(page.locator('[data-test="user-name"]')).toHaveValue('Operator');
    // The operator is self and protected, so the retire affordance is unavailable
    // (hidden in the editor rather than a clickable disabled button).
    await expect(page.locator('[data-test="retire"]')).toHaveCount(0);
  });

  test('account slide-over password change round-trips and is restored', async ({
    authPage,
    api,
    connInfo,
  }) => {
    const { page, participantId: operatorId } = authPage;
    const newPassword = 'e2e-new-operator-pass';

    await page.goto('/#/chat');
    await page.locator('[data-test="avatar"]').click();
    await page.getByRole('button', { name: 'Account…' }).click();
    await page.locator('[data-test="account-new-password"]').fill(newPassword);
    await page.locator('[data-test="account-confirm-password"]').fill(newPassword);
    await page.locator('[data-test="account-submit"]').click();
    await expect(page.locator('[data-test="account-success"]')).toBeVisible();

    // The new password authenticates…
    await api.login('operator', newPassword);
    // …and the operator password is restored for every later spec.
    data(
      await api.execute(token, 'set_credential', {
        participantId: operatorId,
        secret: connInfo.password,
      }),
    );
    await api.login('operator', connInfo.password);
  });
});
