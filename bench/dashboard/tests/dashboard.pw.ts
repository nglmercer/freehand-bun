import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { readFileSync } from 'node:fs'
import type { Report } from '../src/report'

// These invented outcomes are for browser tests only; Vite never imports this file.
const fixture: Report = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8'))

const officialReport = {
  ...fixture,
  mode: 'live' as const,
  kind: 'live' as const,
  harness: { revision: 'example-live-revision' },
  models: fixture.models.map((row) => ({
    ...row,
    label: row.label + ' Live',
    provider: 'Test provider',
    ranked: row.id !== 'quill',
    pricingBasis: row.costPerAttemptUsd != null ? 'uncached-list' as const : null,
  })),
}

test('renders live-format charts and filters by task and model', async ({ page }) => {
  await page.route('**/leaderboard.json', (route) => route.fulfill({ json: officialReport }))
  await page.goto('/')
  await expect(page.getByText('Live results', { exact: true })).toBeVisible()
  await expect(page.getByRole('figure', { name: 'Success rate' })).toContainText('88.9%')
  await expect(page.getByRole('figure', { name: 'Cost per attempt' })).toContainText('$0.025')
  await expect(page.getByRole('region', { name: 'Model results table' })).toContainText('Not reported')
  const table = page.getByRole('region', { name: 'Model results table' })
  await page.getByLabel('Sort by').selectOption('speed')
  await expect(table.locator('tbody tr').first()).toContainText('Flint')
  await page.getByLabel('Sort by').selectOption('cost')
  await page.getByRole('combobox', { name: 'Task', exact: true }).selectOption('repair-csv')
  await expect(page.getByLabel('Sort by')).toHaveValue('quality')
  await expect(page.getByRole('figure', { name: 'Cost per attempt' })).toHaveCount(0)
  await page.getByRole('combobox', { name: 'Model', exact: true }).selectOption('flint')
  await expect(table.locator('tbody tr')).toHaveCount(1)
  await expect(table.locator('tbody tr')).toContainText('3 / 3')
  await expect(page.getByRole('region', { name: 'Task detail table' })).toContainText('Repair quoted CSV fields')
})

test('loads a static export and excludes unranked rows from the live charts', async ({ page }) => {
  await page.route('**/leaderboard.json', (route) => route.fulfill({ json: officialReport }))
  await page.goto('/')
  await expect(page.getByText('Live results', { exact: true })).toBeVisible()
  await expect(page.getByText('2 comparable configurations · leaderboard.json')).toBeVisible()
  await expect(page.getByRole('figure', { name: 'Success rate' })).not.toContainText('Quill Live')
  await expect(page.getByRole('region', { name: 'Model results table' })).toContainText('Unranked')
  await expect(page.getByText('List-rate estimates price every input token', { exact: false })).toBeVisible()
  await page.getByRole('combobox', { name: 'Model', exact: true }).selectOption('quill')
  await expect(page.getByText('No comparable models in this view.').first()).toBeVisible()
})

test('identifies a single-task run as a smoke test', async ({ page }) => {
  await page.route('**/leaderboard.json', (route) => route.fulfill({ json: {
    ...officialReport,
    suite: { ...officialReport.suite, tasks: officialReport.suite.tasks.slice(0, 1) },
    models: officialReport.models.map((model) => ({ ...model, byTask: model.byTask.slice(0, 1) })),
  } }))
  await page.goto('/')
  await expect(page.getByRole('status')).toContainText('Smoke test · 1 task')
})

test('imports JSON without uploading and never replaces live results with invalid or mock data', async ({ page }) => {
  await page.route('**/leaderboard.json', (route) => route.fulfill({ status: 404 }))
  const failures: string[] = []
  const writes: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  page.on('request', (request) => { if (request.method() !== 'GET') writes.push(request.url()) })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'No results yet' })).toBeVisible()
  const chooseFile = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Import JSON' }).click()
  await (await chooseFile).setFiles({
    name: 'verified-output.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(officialReport)),
  })
  await expect(page.getByText('2 comparable configurations · verified-output.json')).toBeVisible()
  await page.setViewportSize({ width: 320, height: 760 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  await page.locator('input[type=file]').setInputFiles({
    name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{"schemaVersion":2}'),
  })
  await expect(page.getByRole('alert')).toContainText('Expected a schema version 1 leaderboard.')
  await expect(page.getByText('Live results', { exact: true })).toBeVisible()
  await page.locator('input[type=file]').setInputFiles({
    name: 'mock.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ ...officialReport, mode: 'mock' })),
  })
  await expect(page.getByRole('alert')).toContainText('Only live benchmark reports are accepted.')
  await expect(page.getByRole('region', { name: 'Model results table' })).toContainText('Cedar Live')
  expect(failures).toEqual([])
  expect(writes).toEqual([])
})

test('mock exports and live reports with zero attempts show no model charts', async ({ page }) => {
  await page.route('**/leaderboard.json', (route) => route.fulfill({ json: { ...officialReport, mode: 'mock' } }))
  await page.goto('/')
  await expect(page.getByRole('alert')).toContainText('Only live benchmark reports are accepted.')
  await expect(page.getByRole('heading', { name: 'No results yet' })).toBeVisible()
  await expect(page.getByRole('figure')).toHaveCount(0)
  await page.locator('input[type=file]').setInputFiles({
    name: 'empty-live.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      ...officialReport,
      models: officialReport.models.map((m) => ({ ...m, passed: 0, attempts: 0, excluded: 0 })),
    })),
  })
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByText('This report contains no verified model results.', { exact: false })).toBeVisible()
  await expect(page.getByRole('figure')).toHaveCount(0)
})

test('empty state is accessible and fits desktop and mobile', async ({ page }, info) => {
  await page.route('**/leaderboard.json', (route) => route.fulfill({ status: 404 }))
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'No results yet' })).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 1010 })
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([])
  await page.screenshot({ path: info.outputPath('desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 375, height: 844 })
  const size = await page.evaluate(() => ({ available: innerWidth, width: document.documentElement.scrollWidth }))
  expect(size.width).toBe(size.available)
  await expect(page.getByRole('button', { name: 'Import JSON' })).toBeVisible()
  await expect(page.getByRole('figure')).toHaveCount(0)
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([])
  await page.screenshot({ path: info.outputPath('mobile.png'), fullPage: true })
})

test('live charts remain accessible at narrow viewports', async ({ page }) => {
  await page.route('**/leaderboard.json', (route) => route.fulfill({ json: officialReport }))
  await page.goto('/')
  await expect(page.getByText('Live results', { exact: true })).toBeVisible()
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([])
  }
  const charts = await page.getByRole('figure').all()
  const first = await charts[0]!.boundingBox()
  const second = await charts[1]!.boundingBox()
  expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height)
})
