import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearPrometheusCache,
  escapePromQLString,
  queryPrometheusRange,
  queryPrometheusVector,
} from '../prometheus'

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

describe('Prometheus requests', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    clearPrometheusCache()
    fetchMock.mockReset()
    fetchMock.mockImplementation(async () =>
      Response.json({ status: 'success', data: { result: [] } })
    )
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const sentAuth = (call: number) =>
    new Headers(fetchMock.mock.calls[call][1]?.headers).get('authorization')

  it('sends basic, bearer or no credentials', async () => {
    const prometheusUrl = 'https://host'
    await queryPrometheusVector({ prometheusUrl }, 'up')
    await queryPrometheusVector(
      { prometheusUrl, auth: { type: 'basic', username: 'me', password: 'pä:ss' } },
      'up'
    )
    await queryPrometheusRange(
      { prometheusUrl, auth: { type: 'bearer', token: 'abc' } },
      'up',
      0,
      1,
      '5m'
    )
    expect(sentAuth(0)).toBeNull()
    expect(sentAuth(1)).toBe(`Basic ${Buffer.from('me:pä:ss').toString('base64')}`)
    expect(sentAuth(2)).toBe('Bearer abc')
  })

  it('does not share cached results between credentials', async () => {
    const prometheusUrl = 'https://host'
    const a = { prometheusUrl, auth: { type: 'bearer', token: 'a' } as const }
    const b = { prometheusUrl, auth: { type: 'bearer', token: 'b' } as const }
    await queryPrometheusVector(a, 'up')
    await queryPrometheusVector(a, 'up')
    await queryPrometheusVector(b, 'up')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['https://host', 'https://host/api/v1/query?query=up'],
    ['https://host/', 'https://host/api/v1/query?query=up'],
    ['https://host/prometheus', 'https://host/prometheus/api/v1/query?query=up'],
    ['https://host/a/b/', 'https://host/a/b/api/v1/query?query=up'],
  ])('builds the query URL from %s', async (prometheusUrl, expected) => {
    await queryPrometheusVector({ prometheusUrl }, 'up')
    expect(fetchMock.mock.calls[0][0]).toBe(expected)
  })

  it('reports denied access without logging credentials', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockImplementation(async () => new Response('denied', { status: 401 }))
    const outcome = await queryPrometheusVector(
      { prometheusUrl: 'https://host', auth: { type: 'bearer', token: 'hunter2' } },
      'up'
    )
    expect(outcome.success).toBe(false)
    expect(JSON.stringify(warn.mock.calls)).toContain('401')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hunter2')
  })
})
