import * as Rx from 'rxjs'
import * as RxOp from 'rxjs/operators'

import { createScopedLogger } from '../../helpers/logger'
import { defaultThorchainV3Client, ThorchainV3Client } from './client'
import type { V3TrackResponse } from './types'

const logger = createScopedLogger('ThorchainV3Tracking')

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

export const createThorchainV3TransactionTrackingService = (client: ThorchainV3Client = defaultThorchainV3Client) => {
  const transactions$ = new Rx.BehaviorSubject<TrackedV3Swap[]>([])
  const pollSubscriptions = new Map<string, Rx.Subscription>()

  const stopPolling = (uuid: string) => {
    const sub = pollSubscriptions.get(uuid)
    if (sub) {
      sub.unsubscribe()
      pollSubscriptions.delete(uuid)
    }
  }

  const updateTransaction = (uuid: string, patch: Partial<TrackedV3Swap>) => {
    const next = transactions$.getValue().map((tx) => (tx.uuid === uuid ? { ...tx, ...patch } : tx))
    transactions$.next(next)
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
    transactions$.next([entry, ...transactions$.getValue()])

    // Poll /v3/track with strict { uuid, inboundTxHash } until terminal or MAX_POLL_DURATION_MS
    const startedAt = Date.now()
    const sub = Rx.timer(2_000, POLL_INTERVAL_MS)
      .pipe(
        RxOp.takeWhile(() => Date.now() - startedAt < MAX_POLL_DURATION_MS),
        RxOp.exhaustMap(() =>
          Rx.from(client.track({ uuid, inboundTxHash })).pipe(
            RxOp.catchError((error) => {
              logger.warn('Failed to poll /v3/track', {
                uuid,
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
          updateTransaction(uuid, {
            status: resp.status,
            isComplete: terminal,
            trackResponse: resp
          })
          if (terminal) {
            stopPolling(uuid)
          }
        },
        complete: () => {
          pollSubscriptions.delete(uuid)
        }
      })

    pollSubscriptions.set(uuid, sub)
  }

  const removeTransaction = (uuid: string) => {
    stopPolling(uuid)
    transactions$.next(transactions$.getValue().filter((tx) => tx.uuid !== uuid))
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
