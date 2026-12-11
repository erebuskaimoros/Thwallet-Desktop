import * as Rx from 'rxjs'
import * as RxOp from 'rxjs/operators'

import { createScopedLogger } from '../../helpers/logger'
import { defaultThorchainV3Client, ThorchainV3Client } from './client'
import type { V3TrackResponse } from './types'

const logger = createScopedLogger('ThorchainV3Tracking')

const STORAGE_KEY = 'thwallet-v3-tracked-swaps'
const MAX_PERSISTED_SWAPS = 50
const POLL_INTERVAL_MS = 15_000
const MAX_POLL_DURATION_MS = 2 * 60 * 60 * 1000 // Stop polling after 2h to prevent unbounded background timers
const TERMINAL_STATUSES = new Set(['completed', 'refunded', 'failed', 'expired'])

export type TrackedV3Swap = {
  id: string
  uuid: string
  inboundTxHash: string
  provider: string
  fromAsset: string
  toAsset: string
  amount: string
  startTime: number
  isComplete: boolean
  status: string
  trackResponse?: V3TrackResponse
}

export const isV3TrackTerminalStatus = (status: string | undefined): boolean =>
  typeof status === 'string' && TERMINAL_STATUSES.has(status.toLowerCase())

const readPersistedSwaps = (): TrackedV3Swap[] => {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is TrackedV3Swap =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof item.uuid === 'string' &&
        typeof item.inboundTxHash === 'string' &&
        typeof item.provider === 'string'
    )
  } catch {
    return []
  }
}

const persistSwaps = (swaps: TrackedV3Swap[]): void => {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(swaps.slice(0, MAX_PERSISTED_SWAPS)))
  } catch {
    // Ignore storage quota errors
  }
}

export const createThorchainV3TransactionTrackingService = (
  client: ThorchainV3Client = defaultThorchainV3Client,
  opts: { persist?: boolean } = {}
) => {
  const shouldPersist = opts.persist ?? true
  const initialSwaps = shouldPersist ? readPersistedSwaps() : []
  const transactions$ = new Rx.BehaviorSubject<TrackedV3Swap[]>(initialSwaps)
  const pollSubscriptions = new Map<string, Rx.Subscription>()

  const emitAndPersist = (next: TrackedV3Swap[]) => {
    const bounded = next.slice(0, MAX_PERSISTED_SWAPS)
    if (shouldPersist) persistSwaps(bounded)
    transactions$.next(bounded)
  }

  const stopPolling = (uuid: string) => {
    const sub = pollSubscriptions.get(uuid)
    if (sub) {
      sub.unsubscribe()
      pollSubscriptions.delete(uuid)
    }
  }

  const updateTransaction = (uuid: string, patch: Partial<TrackedV3Swap>) => {
    const next = transactions$.getValue().map((tx) => (tx.uuid === uuid ? { ...tx, ...patch } : tx))
    emitAndPersist(next)
  }

  const startPolling = (entry: TrackedV3Swap) => {
    if (pollSubscriptions.has(entry.uuid) || entry.isComplete) return
    const deadline = entry.startTime + MAX_POLL_DURATION_MS
    if (Date.now() >= deadline) return

    // Poll /v3/track with strict { uuid, inboundTxHash } until terminal or MAX_POLL_DURATION_MS
    const sub = Rx.timer(2_000, POLL_INTERVAL_MS)
      .pipe(
        RxOp.takeWhile(() => Date.now() < deadline),
        RxOp.exhaustMap(() =>
          Rx.from(client.track({ uuid: entry.uuid, inboundTxHash: entry.inboundTxHash })).pipe(
            RxOp.catchError((error) => {
              logger.warn('Failed to poll /v3/track', {
                uuid: entry.uuid,
                error: error instanceof Error ? error.message : String(error)
              })
              return Rx.EMPTY
            })
          )
        )
      )
      .subscribe({
        next: (resp) => {
          const terminal = isV3TrackTerminalStatus(resp.status)
          updateTransaction(entry.uuid, {
            status: resp.status,
            isComplete: terminal,
            trackResponse: resp
          })
          if (terminal) {
            stopPolling(entry.uuid)
          }
        },
        complete: () => {
          pollSubscriptions.delete(entry.uuid)
        }
      })

    pollSubscriptions.set(entry.uuid, sub)
  }

  // Resume tracking any persisted non-terminal swaps across app reloads
  for (const swap of initialSwaps) {
    if (!swap.isComplete) {
      startPolling(swap)
    }
  }

  const addTransaction = ({
    uuid,
    inboundTxHash,
    provider,
    fromAsset,
    toAsset,
    amount
  }: {
    uuid: string
    inboundTxHash: string
    provider: string
    fromAsset: string
    toAsset: string
    amount: string
  }) => {
    if (!uuid || !inboundTxHash) return

    const existing = transactions$.getValue().find((tx) => tx.uuid === uuid)
    if (existing) return

    const entry: TrackedV3Swap = {
      id: uuid,
      uuid,
      inboundTxHash,
      provider,
      fromAsset,
      toAsset,
      amount,
      startTime: Date.now(),
      isComplete: false,
      status: 'signed'
    }
    emitAndPersist([entry, ...transactions$.getValue()])
    startPolling(entry)
  }

  const removeTransaction = (uuid: string) => {
    stopPolling(uuid)
    emitAndPersist(transactions$.getValue().filter((tx) => tx.uuid !== uuid))
  }

  const dispose = () => {
    for (const uuid of Array.from(pollSubscriptions.keys())) {
      stopPolling(uuid)
    }
  }

  return {
    getTransactions$: transactions$.asObservable(),
    addTransaction,
    removeTransaction,
    dispose
  }
}

export type ThorchainV3TransactionTrackingService = ReturnType<typeof createThorchainV3TransactionTrackingService>
