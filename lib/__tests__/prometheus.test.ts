import { describe, expect, it } from 'vitest'

import { escapePromQLString } from '../prometheus'

describe('escapePromQLString', () => {
  it('leaves valid Kubernetes names unchanged', () => {
    expect(escapePromQLString('my-app-7d9f.example')).toBe('my-app-7d9f.example')
  })

  it('escapes quotes so a value cannot close the string', () => {
    expect(escapePromQLString('x"} or up{a="')).toBe(String.raw`x\"} or up{a=\"`)
  })

  it('escapes backslashes before quotes', () => {
    expect(escapePromQLString(String.raw`x\"`)).toBe(String.raw`x\\\"`)
  })

  it('escapes newlines', () => {
    expect(escapePromQLString('a\nb')).toBe(String.raw`a\nb`)
  })
})
