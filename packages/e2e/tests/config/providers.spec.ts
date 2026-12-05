import { test, expect } from '../../fixtures/index.js';

test.describe('Config — Providers', () => {
  for (const width of [1280, 390]) {
    test(`keeps drafts and finds a saved provider at ${width}px`, async ({
      authPage,
      api,
      connInfo,
    }) => {
      const { page, token } = authPage;
      const name = `e2e-provider-${width}-${Date.now()}`;
      const baseUrl = `${connInfo.mockProviderUrl}/v1`;

      try {
        await page.setViewportSize({ width, height: 844 });
        await page.goto('/#/config');
        const navigation = page.getByRole('navigation', { name: 'Configuration sections' });
        const providers = navigation.getByRole('button', { name: /^Providers/ });
        const routing = navigation.getByRole('button', { name: /^Model routing/ });
        const mcp = navigation.getByRole('button', { name: /^MCP sources/ });

        await expect(providers).toHaveAttribute('aria-current', 'true');
        await page.getByRole('button', { name: '+ Add provider', exact: true }).click();
        await page.getByLabel('Name', { exact: true }).fill(name);
        await page.getByLabel('Base URL', { exact: true }).fill(baseUrl);
        await page.getByLabel('API key', { exact: true }).fill('test-key');
        await page.getByRole('button', { name: 'Save', exact: true }).click();

        const row = page.locator('[data-test="provider-row"]', { hasText: name });
        await expect(row).toBeVisible();
        await expect(row.getByText(baseUrl)).toBeVisible();
        const search = page.getByRole('searchbox', { name: 'Search providers' });
        await search.fill('provider-that-does-not-exist');
        await expect(row).toBeHidden();
        await page.getByRole('button', { name: 'Clear search' }).click();
        await search.fill(name);
        await expect(row).toBeVisible();
        expect(
          await page
            .locator('#config-providers')
            .evaluate((section) => section.scrollWidth <= section.clientWidth),
        ).toBe(true);

        await routing.press('Enter');
        await expect(routing).toHaveAttribute('aria-current', 'true');
        const scope = page.getByRole('region', { name: 'Workspace routing' });
        const model = scope.getByRole('textbox', { name: 'Model ID for workspace routing' });
        await model.fill('draft-model');
        await scope.getByRole('button', { name: '+ Add model', exact: true }).click();
        await scope
          .getByRole('combobox', { name: 'Add provider for draft-model' })
          .selectOption(name);
        await mcp.press('Enter');
        await expect(page.getByRole('region', { name: 'MCP sources' })).toBeVisible();
        await expect(scope).toBeHidden();
        await providers.press('Enter');
        await expect(search).toHaveValue(name);
        await routing.press('Enter');
        await expect(
          scope.locator('[data-test="routing-row"]', { hasText: 'draft-model' }),
        ).toContainText(name);
        expect(
          await page
            .locator('#config-routing')
            .evaluate((section) => section.scrollWidth <= section.clientWidth),
        ).toBe(true);
      } finally {
        await api.executeBuffered(token, 'delete_provider', { name }).catch(() => {});
      }
    });
  }
});
