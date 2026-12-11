import { Network } from '@xchainjs/xchain-client'

import { envOrDefault } from '../../../shared/utils/env'
import { createScopedLogger } from '../../helpers/logger'
import type {
  V3CommitRequest,
  V3CommitResponse,
  V3PreviewRequest,
  V3Provider,
  V3ProviderError,
  V3RateRequest,
  V3RateResponse,
  V3Route,
  V3SignedRequest,
  V3SignedResponse,
  V3TokensResponse,
  V3TrackRequest,
  V3TrackResponse
} from './types'

const logger = createScopedLogger('ThorchainV3')

const DEFAULT_BASE_URL = 'https://api.thorchain.org'
const REQUEST_TIMEOUT_MS = 20_000
const COMMIT_TIMEOUT_MS = 30_000
const MIN_RETRY_AFTER_MS = 500
const MAX_RETRY_AFTER_MS = 30_000

export class V3HttpError extends Error {
  readonly status: number
  readonly requestId?: string
  readonly body?: string

  constructor(message: string, status: number, requestId?: string, body?: string) {
    super(message)
    this.name = 'V3HttpError'
    this.status = status
    this.requestId = requestId
    this.body = body
  }
}

export class V3CommitError extends Error {
  readonly httpStatus?: number
  readonly commitStatus?: string
  readonly errorCode?: string
  readonly requestId?: string
  readonly providerError?: V3ProviderError

  constructor(opts: {
    message: string
    httpStatus?: number
    commitStatus?: string
    errorCode?: string
    requestId?: string
    providerError?: V3ProviderError
  }) {
    super(opts.message)
    this.name = 'V3CommitError'
    this.httpStatus = opts.httpStatus
    this.commitStatus = opts.commitStatus
    this.errorCode = opts.errorCode
    this.requestId = opts.requestId
    this.providerError = opts.providerError
  }
}

export const parseRetryAfterMs = (
  headerValue: string | null | undefined,
  defaultDelayMs: number,
  minDelayMs = MIN_RETRY_AFTER_MS,
  maxDelayMs = MAX_RETRY_AFTER_MS
): number => {
  const clamp = (v: number) => Math.max(minDelayMs, Math.min(v, maxDelayMs))
  if (!headerValue) return clamp(defaultDelayMs)
  const seconds = Number(headerValue.trim())
  if (!Number.isFinite(seconds) || seconds < 0) return clamp(defaultDelayMs)
  return clamp(seconds * 1000)
}

export const backoffDelayMs = (baseDelayMs: number, attempt: number): number => {
  const shift = Math.max(0, Math.min(attempt - 1, 10))
  return Math.min(baseDelayMs * Math.pow(2, shift), 16_000)
}

export type ThorchainV3ClientConfig = {
  baseUrl?: string
  apiKey?: string
  fetchFn?: typeof fetch
  delayFn?: (ms: number) => Promise<void>
  sessionId?: string
}

const defaultDelay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const generateSessionId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `tw-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

const normalizeV3BaseUrl = (rawBase: string): string => {
  const trimmed = rawBase.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/v3')) return trimmed
  return `${trimmed}/v3`
}

export const getConfiguredV3BaseUrl = (): string =>
  envOrDefault(import.meta.env.VITE_THORCHAIN_AGGREGATOR_BASE_URL, DEFAULT_BASE_URL)

export const getConfiguredV3ApiKey = (): string => {
  // Never pick up a developer's local `.env` live API key during automated Vitest runs;
  // unit tests pass explicit mock keys to `new ThorchainV3Client({ apiKey })` / `isThorchainV3Enabled(...)`.
  const mode = (import.meta.env as Record<string, string | undefined>).MODE
  if (mode === 'test' || (typeof process !== 'undefined' && Boolean(process.env?.VITEST))) return ''
  return envOrDefault(import.meta.env.VITE_THORCHAIN_AGGREGATOR_API_KEY, '').trim()
}

/**
 * THORChain Swap API v3 is active on Mainnet whenever an API key is configured.
 * When unset (or on Stagenet / Testnet), Thwallet falls back cleanly to direct
 * zero-affiliate `@xchainjs/xchain-aggregator` quoting.
 */
export const isThorchainV3Enabled = (network: Network, apiKey = getConfiguredV3ApiKey()): boolean =>
  network === Network.Mainnet && apiKey.trim().length > 0

export class ThorchainV3Client {
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly fetchFn: typeof fetch
  private readonly delayFn: (ms: number) => Promise<void>
  readonly sessionId: string

  constructor(config: ThorchainV3ClientConfig = {}) {
    this.baseUrl = normalizeV3BaseUrl(config.baseUrl ?? getConfiguredV3BaseUrl())
    this.apiKey = (config.apiKey ?? getConfiguredV3ApiKey()).trim()
    this.fetchFn = config.fetchFn ?? ((input, init) => fetch(input, init))
    this.delayFn = config.delayFn ?? defaultDelay
    this.sessionId = config.sessionId ?? generateSessionId()
  }

  isConfigured(network: Network = Network.Mainnet): boolean {
    return isThorchainV3Enabled(network, this.apiKey)
  }

  private buildHeaders(sessionId?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Session-Id': sessionId ?? this.sessionId
    }
    if (this.apiKey.length > 0) {
      headers['X-API-Key'] = this.apiKey
    }
    return headers
  }

  private buildSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal | undefined {
    const timeoutSignal =
      typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(timeoutMs) : undefined
    if (externalSignal && timeoutSignal) {
      if ('any' in AbortSignal && typeof AbortSignal.any === 'function') {
        return AbortSignal.any([externalSignal, timeoutSignal])
      }
      const controller = new AbortController()
      const onAbort = () => controller.abort(externalSignal.reason ?? timeoutSignal.reason)
      if (externalSignal.aborted || timeoutSignal.aborted) {
        onAbort()
      } else {
        externalSignal.addEventListener('abort', onAbort, { once: true })
        timeoutSignal.addEventListener('abort', onAbort, { once: true })
      }
      return controller.signal
    }
    return externalSignal ?? timeoutSignal
  }

  private async requestJson<T>(opts: {
    method: 'GET' | 'POST'
    path: string
    body?: unknown
    sessionId?: string
    signal?: AbortSignal
    timeoutMs?: number
    maxAttempts?: number
    allow404Json?: boolean
  }): Promise<T> {
    const {
      method,
      path,
      body,
      sessionId,
      signal,
      timeoutMs = REQUEST_TIMEOUT_MS,
      maxAttempts = 3,
      allow404Json = false
    } = opts
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`

    let attempt = 1
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Request aborted', 'AbortError')
      }
      const response = await this.fetchFn(url, {
        method,
        headers: this.buildHeaders(sessionId),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: this.buildSignal(timeoutMs, signal)
      })

      const requestId = response.headers.get('X-Request-Id') ?? undefined

      if (response.ok || (allow404Json && response.status === 404)) {
        const text = await response.text()
        if (!text.trim()) return {} as T
        return JSON.parse(text) as T
      }

      const errorBody = await response.text().catch(() => '')
      const retryable = response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504
      if (retryable && attempt < maxAttempts) {
        const waitMs =
          response.status === 429
            ? parseRetryAfterMs(response.headers.get('Retry-After'), backoffDelayMs(1_000, attempt))
            : backoffDelayMs(1_000, attempt)
        logger.warn(`v3 ${method} ${path} HTTP ${response.status} (attempt ${attempt}/${maxAttempts}, wait=${waitMs}ms)`, {
          requestId
        })
        await this.delayFn(waitMs)
        attempt += 1
        continue
      }

      logger.warn(`v3 ${method} ${path} failed HTTP ${response.status}`, { requestId })
      throw new V3HttpError(`THORChain v3 ${path} failed (${response.status})`, response.status, requestId, errorBody)
    }
  }

  async getProviders(): Promise<V3Provider[]> {
    return this.requestJson<V3Provider[]>({
      method: 'GET',
      path: '/providers',
      maxAttempts: 3
    })
  }

  async getTokens(provider: string): Promise<V3TokensResponse> {
    return this.requestJson<V3TokensResponse>({
      method: 'GET',
      path: `/tokens?provider=${encodeURIComponent(provider)}`,
      maxAttempts: 3
    })
  }

  async rate(request: V3RateRequest, sessionId?: string): Promise<V3RateResponse> {
    // 404 from /v3/rate returns `{ providerErrors }` when 0 routes match
    return this.requestJson<V3RateResponse>({
      method: 'POST',
      path: '/rate',
      body: request,
      sessionId,
      maxAttempts: 2,
      allow404Json: true
    })
  }

  async preview(request: V3PreviewRequest, sessionId?: string, signal?: AbortSignal): Promise<V3Route> {
    return this.requestJson<V3Route>({
      method: 'POST',
      path: '/preview',
      body: request,
      sessionId,
      signal,
      timeoutMs: COMMIT_TIMEOUT_MS,
      maxAttempts: 2
    })
  }

  async commit(request: V3CommitRequest, sessionId?: string, signal?: AbortSignal): Promise<V3CommitResponse> {
    const maxInProgressRetries = 2
    for (let inProgressAttempt = 0; inProgressAttempt <= maxInProgressRetries; inProgressAttempt++) {
      try {
        return await this.requestJson<V3CommitResponse>({
          method: 'POST',
          path: '/commit',
          body: request,
          sessionId,
          signal,
          timeoutMs: COMMIT_TIMEOUT_MS,
          maxAttempts: 2
        })
      } catch (error) {
        if (error instanceof V3HttpError) {
          let parsed: Record<string, unknown> | null = null
          if (error.body) {
            try {
              const candidate = JSON.parse(error.body)
              if (candidate && typeof candidate === 'object') {
                parsed = candidate as Record<string, unknown>
              }
            } catch {
              // non-JSON error body
            }
          }
          const commitStatus = typeof parsed?.status === 'string' ? parsed.status : undefined
          if (error.status === 409 && commitStatus === 'in_progress' && inProgressAttempt < maxInProgressRetries) {
            await this.delayFn(1_000)
            continue
          }
          const errorCode = typeof parsed?.errorCode === 'string' ? parsed.errorCode : undefined
          const reason =
            (typeof parsed?.reason === 'string' && parsed.reason) ||
            (typeof parsed?.error === 'string' && parsed.error) ||
            (typeof parsed?.message === 'string' && parsed.message) ||
            commitStatus ||
            error.message
          throw new V3CommitError({
            message: reason,
            httpStatus: error.status,
            commitStatus,
            errorCode,
            requestId: error.requestId,
            providerError: parsed ? (parsed as V3ProviderError) : undefined
          })
        }
        throw error
      }
    }
    throw new V3CommitError({ message: 'THORChain v3 /commit still in progress after retries', commitStatus: 'in_progress' })
  }

  async signed(request: V3SignedRequest, sessionId?: string): Promise<V3SignedResponse> {
    return this.requestJson<V3SignedResponse>({
      method: 'POST',
      path: '/signed',
      body: {
        uuid: request.uuid,
        inboundTxHash: request.inboundTxHash
      },
      sessionId,
      maxAttempts: 3
    })
  }

  async track(request: V3TrackRequest, sessionId?: string): Promise<V3TrackResponse> {
    // Strict schema: ONLY `uuid` and optional `inboundTxHash`. Extra keys cause HTTP 400.
    const body: V3TrackRequest = request.inboundTxHash
      ? { uuid: request.uuid, inboundTxHash: request.inboundTxHash }
      : { uuid: request.uuid }
    return this.requestJson<V3TrackResponse>({
      method: 'POST',
      path: '/track',
      body,
      sessionId,
      maxAttempts: 2
    })
  }
}

export const defaultThorchainV3Client = new ThorchainV3Client()
