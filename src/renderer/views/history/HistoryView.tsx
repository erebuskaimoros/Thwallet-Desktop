import { useCallback, useMemo } from 'react'

import * as RD from '@devexperts/remote-data-ts'
import clsx from 'clsx'
import { useObservableState } from 'observable-hooks'

import { ProviderIcon } from '../../components/swap/ProviderIcon'
import { Label } from '../../components/uielements/label'
import {
  TransactionItem,
  ChainflipTransactionItem,
  OneClickTransactionItem
} from '../../components/uielements/transactionProgress'
import { useChainflipContext } from '../../contexts/ChainflipContext'
import { useMayachainContext } from '../../contexts/MayachainContext'
import { useOneClickContext } from '../../contexts/OneClickContext'
import { useThorchainContext } from '../../contexts/ThorchainContext'
import { useThorchainV3Context } from '../../contexts/ThorchainV3Context'
import { v3ProviderToProtocol, type TrackedV3Swap } from '../../services/thorchainV3'

export const HistoryView = (): JSX.Element => {
  const { transactionTrackingService: thorchainTransactionTrackingService } = useThorchainContext()
  const { transactionTrackingService: mayachainTransactionTrackingService } = useMayachainContext()
  const { transactionTrackingService: chainflipTransactionTrackingService } = useChainflipContext()
  const { transactionTrackingService: oneClickTransactionTrackingService } = useOneClickContext()
  const { transactionTrackingService: v3TransactionTrackingService } = useThorchainV3Context()
  // Get transactions from all services
  const thorTransactionsRD = useObservableState(thorchainTransactionTrackingService.getTransactions$, RD.initial)
  const mayaTransactionsRD = useObservableState(mayachainTransactionTrackingService.getTransactions$, RD.initial)
  const chainflipTransactionsRD = useObservableState(chainflipTransactionTrackingService.getTransactions$, RD.initial)
  const oneClickTransactionsRD = useObservableState(oneClickTransactionTrackingService.getTransactions$, RD.initial)
  const v3Transactions = useObservableState(v3TransactionTrackingService.getTransactions$, [])

  // Combine and filter active transactions
  const [activeTxs, completedTxs] = useMemo(() => {
    const thorTransactions = RD.isSuccess(thorTransactionsRD) ? thorTransactionsRD.value : []
    const mayaTransactions = RD.isSuccess(mayaTransactionsRD) ? mayaTransactionsRD.value : []
    const chainflipTransactions = RD.isSuccess(chainflipTransactionsRD) ? chainflipTransactionsRD.value : []
    const oneClickTransactions = RD.isSuccess(oneClickTransactionsRD) ? oneClickTransactionsRD.value : []

    // Combine all transactions and filter for active ones
    const allTransactions = [
      ...thorTransactions.map((tx) => ({ ...tx, protocol: 'Thorchain' as const })),
      ...mayaTransactions.map((tx) => ({ ...tx, protocol: 'Mayachain' as const })),
      ...chainflipTransactions.map((tx) => ({ ...tx, txHash: tx.depositChannelId, protocol: 'Chainflip' as const })),
      ...oneClickTransactions.map((tx) => ({ ...tx, txHash: tx.depositAddress, protocol: 'OneClick' as const }))
    ]

    return [allTransactions.filter((tx) => !tx.isComplete), allTransactions.filter((tx) => tx.isComplete)]
  }, [thorTransactionsRD, mayaTransactionsRD, chainflipTransactionsRD, oneClickTransactionsRD])

  const handleRemoveTransaction = useCallback(
    (id: string, protocol: 'Thorchain' | 'Mayachain' | 'Chainflip' | 'OneClick') => {
      if (protocol === 'Thorchain') {
        thorchainTransactionTrackingService.removeTransaction(id)
      } else if (protocol === 'Mayachain') {
        mayachainTransactionTrackingService.removeTransaction(id)
      } else if (protocol === 'Chainflip') {
        chainflipTransactionTrackingService.removeTransaction(id)
      } else if (protocol === 'OneClick') {
        oneClickTransactionTrackingService.removeTransaction(id)
      }
    },
    [
      mayachainTransactionTrackingService,
      thorchainTransactionTrackingService,
      chainflipTransactionTrackingService,
      oneClickTransactionTrackingService
    ]
  )

  const [activeV3Txs, completedV3Txs] = useMemo(
    () => [v3Transactions.filter((tx) => !tx.isComplete), v3Transactions.filter((tx) => tx.isComplete)],
    [v3Transactions]
  )

  const handleRemoveV3Transaction = useCallback(
    (uuid: string) => {
      v3TransactionTrackingService.removeTransaction(uuid)
    },
    [v3TransactionTrackingService]
  )

  const renderV3Item = useCallback(
    (tx: TrackedV3Swap) => {
      const mappedProtocol = v3ProviderToProtocol(tx.provider) ?? 'Thorchain'
      const isActionRequired = tx.status.toLowerCase() === 'action_required'
      const pauseReason =
        tx.trackResponse?.meta?.pauseReason ?? tx.trackResponse?.legs?.find((l) => l.meta?.pauseReason)?.meta?.pauseReason
      return (
        <div
          key={`v3-${tx.uuid}`}
          className={clsx(
            'flex items-center justify-between rounded-md border px-3 py-2 text-xs',
            isActionRequired
              ? 'border-warning0 bg-warning0/10 text-warning0'
              : 'border-gray0 bg-bg1 text-text0 dark:border-gray0d dark:bg-bg1d dark:text-text0d'
          )}>
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <ProviderIcon protocol={mappedProtocol} className="h-3 w-3" />
              <span className="font-main-semi-bold">
                {tx.amount} {tx.fromAsset} → {tx.toAsset}
              </span>
              <span className="uppercase opacity-75">[{tx.provider}]</span>
              <span
                className={clsx(
                  'rounded px-1.5 py-0.5 text-[10px] uppercase',
                  isActionRequired ? 'bg-warning0 text-white' : 'bg-gray0/40 dark:bg-gray0d/40'
                )}>
                {tx.status}
              </span>
            </div>
            <div className="font-mono text-[11px] opacity-75">
              tx: {tx.inboundTxHash.slice(0, 12)}…{tx.inboundTxHash.slice(-6)} · uuid: {tx.uuid.slice(0, 8)}…
            </div>
            {pauseReason ? <div className="text-[11px] font-main-semi-bold">{pauseReason}</div> : null}
          </div>
          <button
            type="button"
            className="ml-3 rounded px-2 py-1 text-[11px] opacity-75 hover:opacity-100"
            onClick={() => handleRemoveV3Transaction(tx.uuid)}>
            ×
          </button>
        </div>
      )
    },
    [handleRemoveV3Transaction]
  )

  const totalActiveCount = activeTxs.length + activeV3Txs.length
  const totalCompletedCount = completedTxs.length + completedV3Txs.length

  if (totalActiveCount === 0 && totalCompletedCount === 0) {
    return (
      <div className="rounded-lg bg-bg0 p-4 dark:bg-bg0d">
        <Label size="big" align="center">
          No transactions found
        </Label>
      </div>
    )
  }

  return (
    <div className="rounded-lg bg-bg0 p-4 dark:bg-bg0d">
      {totalActiveCount ? (
        <Label className="mb-1" size="big">
          In Progress ({totalActiveCount})
        </Label>
      ) : null}
      <div className="flex flex-col space-y-1">
        {activeV3Txs.map(renderV3Item)}
        {activeTxs.map((transaction) => {
          const protocolIcon = <ProviderIcon protocol={transaction.protocol} className="h-3 w-3" />

          // Use appropriate component based on protocol
          return transaction.protocol === 'Chainflip' ? (
            <ChainflipTransactionItem
              key={transaction.id}
              protocol={protocolIcon}
              transaction={transaction}
              onRemove={(id) => handleRemoveTransaction(id, transaction.protocol)}
            />
          ) : transaction.protocol === 'OneClick' ? (
            <OneClickTransactionItem
              key={transaction.id}
              protocol={protocolIcon}
              transaction={transaction}
              onRemove={(id) => handleRemoveTransaction(id, transaction.protocol)}
            />
          ) : (
            <TransactionItem
              key={transaction.id}
              protocol={protocolIcon}
              transaction={transaction}
              onRemove={(id) => handleRemoveTransaction(id, transaction.protocol)}
            />
          )
        })}
      </div>
      {totalCompletedCount ? (
        <Label className={clsx('mb-1', { 'mt-4': totalActiveCount > 0 })} size="big">
          Completed ({totalCompletedCount})
        </Label>
      ) : null}
      <div className="flex flex-col space-y-1">
        {completedV3Txs.map(renderV3Item)}
        {completedTxs.map((transaction) => {
          const protocolIcon = <ProviderIcon protocol={transaction.protocol} className="h-3 w-3" />

          // Use appropriate component based on protocol
          return transaction.protocol === 'Chainflip' ? (
            <ChainflipTransactionItem
              key={transaction.id}
              protocol={protocolIcon}
              transaction={transaction}
              onRemove={(id) => handleRemoveTransaction(id, transaction.protocol)}
            />
          ) : transaction.protocol === 'OneClick' ? (
            <OneClickTransactionItem
              key={transaction.id}
              protocol={protocolIcon}
              transaction={transaction}
              onRemove={(id) => handleRemoveTransaction(id, transaction.protocol)}
            />
          ) : (
            <TransactionItem
              key={transaction.id}
              protocol={protocolIcon}
              transaction={transaction}
              onRemove={(id) => handleRemoveTransaction(id, transaction.protocol)}
            />
          )
        })}
      </div>
    </div>
  )
}
