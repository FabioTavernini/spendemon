import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('starter settings file', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'spendemon-settings-'))
    vi.resetModules()
    vi.stubEnv('SETTINGS_FILE_PATH', path.join(dir, 'settings.yaml'))
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })

  it('is never read half-written by concurrent first requests', async () => {
    const { parseSettings, readSettingsFile, readSettingsFileSync } = await import('../settings')

    for (let round = 0; round < 20; round += 1) {
      await rm(path.join(dir, 'settings.yaml'), { force: true })
      const contents = await Promise.all(
        Array.from({ length: 25 }, async (_, index) => {
          await new Promise((resolve) => setTimeout(resolve, index % 5))
          return readSettingsFile()
        }),
      )
      for (const content of [...contents, readSettingsFileSync()]) {
        expect(parseSettings(content).clusters.length).toBeGreaterThan(0)
      }
    }

    expect(await readdir(dir)).toEqual(['settings.yaml'])
  })

  it('is created by a synchronous read without leftovers', async () => {
    const { parseSettings, readSettingsFileSync } = await import('../settings')
    expect(parseSettings(readSettingsFileSync()).clusters.length).toBeGreaterThan(0)
    expect(await readdir(dir)).toEqual(['settings.yaml'])
  })

  it('does not replace an existing file', async () => {
    const content = 'clusters:\n  - name: mine\n    prometheusUrl: http://mine:9090\n'
    await writeFile(path.join(dir, 'settings.yaml'), content)
    const { readSettingsFile } = await import('../settings')
    expect(await readSettingsFile()).toBe(content)
  })
})
