// Settings entry points show a gear. The icon used to be a circle with rays, which read as a sun.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/64-settings-gear-icon.spec.ts

import { test, expect } from '@playwright/test'
import { ensureLoggedIn } from '../helpers/auth'

test('the project row settings button and the project dashboard Project Settings button show the gear', async ({ page }) => {
  await ensureLoggedIn(page)
  await page.goto('/projects')
  const rowGear = page.locator('[data-action="row-project-settings"]').first()
  await expect(rowGear).toBeVisible({ timeout: 60_000 })
  await expect(rowGear.locator('svg[data-icon="gear"]')).toHaveCount(1)

  await page.locator('[data-project-row]').first().click()
  const settings = page.locator('[data-action="project-settings"]')
  await expect(settings).toBeVisible({ timeout: 60_000 })
  await expect(settings.locator('svg[data-icon="gear"]')).toHaveCount(1)
})
