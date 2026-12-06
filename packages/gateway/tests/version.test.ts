import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { GATEWAY_VERSION } from '../src/version'

describe('GATEWAY_VERSION', () => {
  it('is the version in package.json', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as {
      version: string
    }
    expect(GATEWAY_VERSION).toBe(pkg.version)
  })
})
