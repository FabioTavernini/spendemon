// Shared Prometheus query layer.
//
// Every page load fans out a large number of Prometheus queries (the cost
// report alone issues 6+ per cluster) and the API routes are all
// `dynamic = 'force-dynamic'`, so nothing is cached by Next. To avoid
// hammering a slow Prometheus on multi-cluster setups this module adds three
// things on top of the raw HTTP query:
//
//   1. A short-TTL in-memory cache keyed by credentials and request URL. The URL
//      encodes the cluster (host) and the query (which carries any namespace /
//      pod filter), so identical queries across overlapping requests are
//      served from memory.
//   2. In-flight coalescing: concurrent callers asking for the same URL share a
//      single outbound request instead of each issuing their own.
//   3. A per-host concurrency cap so the fan-out cannot open an unbounded
//      number of simultaneous connections to one Prometheus.
//
// TTL and concurrency are configurable via environment variables:
//   SPENDEMON_PROMETHEUS_CACHE_TTL_SECONDS  (default 15, 0 disables caching)
//   SPENDEMON_PROMETHEUS_MAX_CONCURRENCY    (default 8, per Prometheus host)

import type { PrometheusAuth } from '@/lib/settings-config'

/** Where to send a query, and how to authenticate. A cluster can be passed as is. */
export type PrometheusTarget = {
  prometheusUrl: string
  auth?: PrometheusAuth
}

export type PrometheusVectorResult = {
  metric: Record<string, string | undefined>
  value: [number | string, string]
}

export type PrometheusRangeResult = {
  metric: Record<string, string>
  values: [number, string][]
}

export type PrometheusQueryOutcome<Result> = {
  success: boolean
  results: Result[]
}

type PrometheusResponse<Result> = {
  status?: string
  data?: {
    result?: Result[]
  }
}

const DEFAULT_TTL_MS = 15_000
const DEFAULT_MAX_CONCURRENCY = 8

function cacheTtlMs(): number {
  const raw = Number(process.env.SPENDEMON_PROMETHEUS_CACHE_TTL_SECONDS)
  if (Number.isFinite(raw) && raw >= 0) {
    return raw * 1000
  }
  return DEFAULT_TTL_MS
}

function maxConcurrency(): number {
  const raw = Number(process.env.SPENDEMON_PROMETHEUS_MAX_CONCURRENCY)
  if (Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw)
  }
  return DEFAULT_MAX_CONCURRENCY
}

// ---------------------------------------------------------------------------
// Per-host concurrency limiting
// ---------------------------------------------------------------------------

type HostLimiter = {
  active: number
  queue: (() => void)[]
}

const limiters = new Map<string, HostLimiter>()

function hostKey(prometheusUrl: string): string {
  try {
    return new URL(prometheusUrl).origin
  } catch {
    return prometheusUrl
  }
}

async function withHostLimit<T>(
  prometheusUrl: string,
  run: () => Promise<T>
): Promise<T> {
  const key = hostKey(prometheusUrl)
  const limit = maxConcurrency()

  let limiter = limiters.get(key)
  if (!limiter) {
    limiter = { active: 0, queue: [] }
    limiters.set(key, limiter)
  }

  // Acquire a slot. If one is free we take it directly; otherwise we wait for a
  // running request to hand its slot over to us (active is not decremented on a
  // hand-off, so it always reflects running + reserved slots).
  if (limiter.active < limit) {
    limiter.active += 1
  } else {
    await new Promise<void>((resolve) => limiter!.queue.push(resolve))
  }

  try {
    return await run()
  } finally {
    const next = limiter.queue.shift()
    if (next) {
      next()
    } else {
      limiter.active -= 1
    }
  }
}

// ---------------------------------------------------------------------------
// TTL cache + in-flight coalescing
// ---------------------------------------------------------------------------

type CacheEntry = {
  expiresAt: number
  outcome: Promise<PrometheusQueryOutcome<unknown>>
}

const cache = new Map<string, CacheEntry>()

function getCached<Result>(
  key: string,
  run: () => Promise<PrometheusQueryOutcome<Result>>
): Promise<PrometheusQueryOutcome<Result>> {
  const now = Date.now()
  const existing = cache.get(key)

  if (existing && existing.expiresAt > now) {
    return existing.outcome as Promise<PrometheusQueryOutcome<Result>>
  }

  const ttl = cacheTtlMs()
  const outcome = run()
    .then((result) => {
      // Never cache a failure for the full TTL — evict it so the next caller
      // retries. Concurrent callers still share this in-flight promise.
      if (!result.success || ttl === 0) {
        cache.delete(key)
      }
      return result
    })
    .catch((error) => {
      cache.delete(key)
      throw error
    })

  cache.set(key, { expiresAt: now + ttl, outcome })
  return outcome
}

// ---------------------------------------------------------------------------
// Raw fetch (shared by instant and range queries)
// ---------------------------------------------------------------------------

function authorizationHeader(auth: PrometheusAuth | undefined): string | undefined {
  if (!auth) {
    return undefined
  }

  return auth.type === 'basic'
    ? `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`
    : `Bearer ${auth.token}`
}

/** Append an API path, keeping any path prefix such as `/prometheus`. */
function buildApiUrl(prometheusUrl: string, path: string): URL {
  const url = new URL(prometheusUrl)
  const prefix = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname
  url.pathname = `${prefix}${path}`
  url.search = ''
  url.hash = ''
  return url
}

function runQuery<Result>(
  requestUrl: string,
  { prometheusUrl, auth }: PrometheusTarget,
  logPrefix: string
): Promise<PrometheusQueryOutcome<Result>> {
  const authorization = authorizationHeader(auth)

  // Credentials can decide which data a URL returns, so never share across them.
  return getCached(`${authorization ?? ''}\n${requestUrl}`, () =>
    fetchPrometheus<Result>(requestUrl, prometheusUrl, authorization, logPrefix)
  )
}

async function fetchPrometheus<Result>(
  requestUrl: string,
  prometheusUrl: string,
  authorization: string | undefined,
  logPrefix: string
): Promise<PrometheusQueryOutcome<Result>> {
  return withHostLimit(prometheusUrl, async () => {
    let response: Response

    try {
      response = await fetch(requestUrl, {
        cache: 'no-store',
        ...(authorization ? { headers: { authorization } } : {}),
      })
    } catch (error) {
      console.warn(
        `[${logPrefix}] Failed to query Prometheus at "${prometheusUrl}":`,
        error
      )
      return { success: false, results: [] }
    }

    if (response.status === 401 || response.status === 403) {
      console.warn(
        `[${logPrefix}] Prometheus at "${prometheusUrl}" denied access (HTTP ${response.status}). Check this cluster's "auth" settings.`
      )
      return { success: false, results: [] }
    }

    let payload: PrometheusResponse<Result>

    try {
      payload = (await response.json()) as PrometheusResponse<Result>
    } catch (error) {
      console.warn(
        `[${logPrefix}] Invalid Prometheus response from "${prometheusUrl}":`,
        error
      )
      return { success: false, results: [] }
    }

    if (!response.ok || payload.status !== 'success') {
      return { success: false, results: [] }
    }

    return { success: true, results: payload.data?.result ?? [] }
  })
}

// ---------------------------------------------------------------------------
// Public query helpers
// ---------------------------------------------------------------------------

export type PrometheusQueryOptions = {
  /** Prefix used in warning logs, e.g. "cost-reporting" or "nodes". */
  logPrefix?: string
}

/**
 * Escape a value for use inside a double-quoted PromQL string, so untrusted
 * input cannot close the string and alter the query.
 */
export function escapePromQLString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
}

/**
 * Run an instant (vector) query against `/api/v1/query`. Results are cached and
 * coalesced by request URL. Never throws — failures resolve to
 * `{ success: false, results: [] }`.
 */
export function queryPrometheusVector<Result = PrometheusVectorResult>(
  target: PrometheusTarget,
  query: string,
  options: PrometheusQueryOptions = {}
): Promise<PrometheusQueryOutcome<Result>> {
  const logPrefix = options.logPrefix ?? 'prometheus'
  let requestUrl: string

  try {
    const url = buildApiUrl(target.prometheusUrl, '/api/v1/query')
    url.search = `?query=${encodeURIComponent(query)}`
    requestUrl = url.toString()
  } catch (error) {
    console.warn(
      `[${logPrefix}] Invalid Prometheus URL "${target.prometheusUrl}":`,
      error
    )
    return Promise.resolve({ success: false, results: [] })
  }

  return runQuery<Result>(requestUrl, target, logPrefix)
}

/**
 * Run a range query against `/api/v1/query_range`. Results are cached and
 * coalesced by request URL (which includes start/end/step). Never throws.
 */
export function queryPrometheusRange<Result = PrometheusRangeResult>(
  target: PrometheusTarget,
  query: string,
  start: number,
  end: number,
  step: string,
  options: PrometheusQueryOptions = {}
): Promise<PrometheusQueryOutcome<Result>> {
  const logPrefix = options.logPrefix ?? 'prometheus'
  let requestUrl: string

  try {
    const url = buildApiUrl(target.prometheusUrl, '/api/v1/query_range')
    url.searchParams.set('query', query)
    url.searchParams.set('start', String(start))
    url.searchParams.set('end', String(end))
    url.searchParams.set('step', step)
    requestUrl = url.toString()
  } catch (error) {
    console.warn(
      `[${logPrefix}] Invalid Prometheus URL "${target.prometheusUrl}":`,
      error
    )
    return Promise.resolve({ success: false, results: [] })
  }

  return runQuery<Result>(requestUrl, target, logPrefix)
}

/** Clear the query cache and concurrency state. Intended for tests. */
export function clearPrometheusCache(): void {
  cache.clear()
  limiters.clear()
}
