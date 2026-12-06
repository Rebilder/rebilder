/**
 * runtime.test.ts — the real Node runtime, for the one thing the fake cannot
 * show: `--out` into a folder the project does not have yet.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createNodeRuntime } from '../src/runtime'

describe('createNodeRuntime', () => {
  it('writes a file into a folder that does not exist yet', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rebilder-cli-'))
    try {
      const target = join(root, 'lib', 'gateway-config.ts')
      await createNodeRuntime().writeFile(target, 'export {}\n')
      expect(await readFile(target, 'utf8')).toBe('export {}\n')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
