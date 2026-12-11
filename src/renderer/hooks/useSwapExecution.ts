import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import * as RD from '@devexperts/remote-data-ts'
import type { ChainflipDepositChannel } from '@xchainjs/xchain-aggregator'
import { Network } from '@xchainjs/xchain-client'

import {
  AnyAsset,
  BaseAmount,
  baseAmount,
  baseToAsset,
  CryptoAmount,
  isTokenAsset,
  isTradeAsset,
  isSynthAsset,
  isSecuredAsset
} from '@xchainjs/xchain-util'
import BigNumber from 'bignumber.js'
import { function as FP, option as O } from 'fp-ts'
import { useObservableState } from 'observable-hooks'
import * as Rx from 'rxjs'
import * as RxOp from 'rxjs/operators'
import { isTCYAsset, MAYAChain, THORChain } from '../../shared/utils/chainIds'

import type { ExtendedQuoteSwap } from '../components/swap/Swap.types'
import { capNativeRuneDeposit } from '../components/swap/Swap.utils'
import { useThorchainV3Context } from '../contexts/ThorchainV3Context'
import { useWalletContext } from '../contexts/WalletContext'
import { isMaxSweepAsset, isRujiAsset, isRuneNativeAsset } from '../helpers/assetHelper'
import {
  buildChainflipBroadcastParams,
  openChainflipChannelForSubmit,
  toChainflipQuoteAsset
} from '../helpers/chainflipSwapHelper'
import { sequenceTOption } from '../helpers/fpHelpers'
import { createScopedLogger } from '../helpers/logger'
import {
  applyStreamingToMemo,
  assertZeroAffiliateSwapMemo,
  updateMemo,
  updateMemoWithFullAsset
} from '../helpers/memoHelper'
import { isBtcTaprootAddress } from '../helpers/protocolTradingHalt'
import { poolAddressForQuote } from '../helpers/tradeQuote'
import { INITIAL_SWAP_STATE } from '../services/chain/const'
import { swapV3$ as defaultSwapV3$ } from '../services/chain/transaction/swap'
import {
  SwapTxParams,
  SwapTxState,
  SendTxParams,
  SwapHandler,
  SwapCFHandler,
  SwapOneClickHandler,
  SwapV3Handler,
  SwapFees
} from '../services/chain/types'
import { PoolAddress } from '../services/midgard/midgardTypes'
import {
  buildV3PreviewRequest,
  mergeV3RouteWithCommit,
  validateCommittedV3Swap,
  type V3QuoteMeta
} from '../services/thorchainV3'
import { ErrorId, WalletBalance, isStandaloneLedgerMode } from '../services/wallet/types'
import { HDMode, WalletType } from '../../shared/wallet/types'
import { useAggregator } from '../store/aggregator/hooks'
import { useSubscriptionState } from './useSubscriptionState'

const logger = createScopedLogger('SwapExecution')

export type V3SwapExecutionParams = {
  v3Meta: V3QuoteMeta
  asset: AnyAsset
  amount: BaseAmount
  sender: string
  walletType: WalletType
  walletAccount: number
  walletIndex: number
  hdMode: HDMode
  sendMax?: boolean
}

type UseSwapExecutionParams = {
  swap$: SwapHandler
  swapCF$: SwapCFHandler
  swapOneClick$: SwapOneClickHandler
  swapV3$?: SwapV3Handler
  selectedQuote: O.Option<ExtendedQuoteSwap>
  sourceAsset: AnyAsset
  /** Destination asset for Chainflip channel open (egress). */
  targetAsset: AnyAsset
  /** User egress address required by Chainflip openDepositChannel. */
  destinationAddress: O.Option<string>
  amountToSwap: BaseAmount
  sourceWalletBalance: O.Option<WalletBalance>
  sourceChainBalance: BaseAmount
  swapFees: SwapFees
  poolAddressThor: O.Option<PoolAddress>
  poolAddressMaya: O.Option<PoolAddress>
  network: Network
  isSendMax: boolean
  streamingInterval: number
  streamingQuantity: number
}

type UseSwapExecutionResult = {
  swapState: SwapTxState
  swapParams: O.Option<SwapTxParams>
  cfSwapParams: O.Option<SendTxParams>
  oneClickSwapParams: O.Option<SendTxParams>
  v3SwapParams: O.Option<V3SwapExecutionParams>
  submitSwap: () => void
  /** Opens a Chainflip deposit channel then broadcasts the transfer. */
  submitCFSwap: () => Promise<void>
  /** Fetches a wet OneClick deposit address then broadcasts the transfer. */
  submitOneClickSwap: () => Promise<void>
  /** Runs just-in-time `/v3/preview` → `/v3/commit` → pre-sign validation → broadcast → `/v3/signed`. */
  submitV3Swap: () => Promise<void>
  resetSwapState: () => void
  subscribeSwapState: (s: import('rxjs').Observable<SwapTxState>) => void
  swapStartTime: number
  lastTrackedTxHashRef: React.MutableRefObject<string | null>
  /** Set when a CF channel is opened for the in-flight submit (for tracker / modal). */
  lastCFChannelRef: React.MutableRefObject<ChainflipDepositChannel | null>
  /** Wet 1Click deposit address for the in-flight submit. Dry quotes leave `toAddress` empty. */
  lastOneClickDepositAddressRef: React.MutableRefObject<string | null>
}

export const useSwapExecution = ({
  swap$,
  swapCF$,
  swapOneClick$,
  swapV3$ = defaultSwapV3$,
  selectedQuote,
  sourceAsset,
  targetAsset,
  destinationAddress,
  amountToSwap,
  sourceWalletBalance,
  sourceChainBalance,
  swapFees,
  poolAddressThor,
  poolAddressMaya,
  network,
  isSendMax,
  streamingInterval,
  streamingQuantity
}: UseSwapExecutionParams): UseSwapExecutionResult => {
  const { appWalletService } = useWalletContext()
  const { client: thorchainV3Client, transactionTrackingService: v3TrackingService } = useThorchainV3Context()
  const { requestChainflipDepositAddress, requestOneClickDepositAddress, submitOneClickDeposit, isBoostEnabled } =
    useAggregator()
  const appWalletState = useObservableState(appWalletService.appWalletState$)
  const standaloneLedgerState = useObservableState(appWalletService.standaloneLedgerService.standaloneLedgerState$)

  const isSourceMaxSweep = useMemo(() => isMaxSweepAsset(sourceAsset), [sourceAsset])

  const {
    state: swapState,
    reset: rawResetSwapState,
    subscribe: subscribeSwapState
  } = useSubscriptionState<SwapTxState>(INITIAL_SWAP_STATE)

  const [swapStartTime, setSwapStartTime] = useState<number>(0)
  const lastTrackedTxHashRef = useRef<string | null>(null)
  const lastCFChannelRef = useRef<ChainflipDepositChannel | null>(null)
  const lastOneClickDepositAddressRef = useRef<string | null>(null)
  const v3SubmitGenRef = useRef<number>(0)
  const v3InFlightGenRef = useRef<number | null>(null)
  const v3AbortRef = useRef<AbortController | null>(null)

  const releaseV3Lock = useCallback((gen: number) => {
    if (v3InFlightGenRef.current === gen) {
      v3InFlightGenRef.current = null
    }
  }, [])

  const resetSwapState = useCallback(() => {
    // Cancel any in-flight /v3/preview, /v3/commit, or signing subscription so modal close / cancel / unmount
    // can never broadcast a transaction after the user cancelled.
    v3SubmitGenRef.current += 1
    v3InFlightGenRef.current = null
    v3AbortRef.current?.abort()
    v3AbortRef.current = null
    rawResetSwapState()
  }, [rawResetSwapState])

  useEffect(() => {
    return () => {
      v3SubmitGenRef.current += 1
      v3InFlightGenRef.current = null
      v3AbortRef.current?.abort()
      v3AbortRef.current = null
    }
  }, [])

  // Build swap params (THORChain / Maya)
  const swapParams: O.Option<SwapTxParams> = useMemo(() => {
    // The quote's inbound_address is the vault to pay. The cached pool address can
    // still name the previous Asgard vault for a few minutes after a rotation.
    const oPoolAddress: O.Option<PoolAddress> = FP.pipe(
      selectedQuote,
      O.chain((quoteSwap) => {
        // v3 quotes execute via submitV3Swap (mutually exclusive with direct swapParams)
        if (quoteSwap.v3Meta) return O.none
        const cached =
          quoteSwap.protocol === 'Thorchain'
            ? poolAddressThor
            : quoteSwap.protocol === 'Mayachain'
              ? poolAddressMaya
              : O.none
        return FP.pipe(
          cached,
          O.map((poolAddress) => poolAddressForQuote(poolAddress, quoteSwap))
        )
      })
    )

    return FP.pipe(
      sequenceTOption(oPoolAddress, sourceWalletBalance, selectedQuote),
      O.chain(([poolAddress, { walletType, walletAddress, walletAccount, walletIndex, hdMode }, quoteSwap]) => {
        let amountToSwapAdjusted = amountToSwap

        if (isRuneNativeAsset(sourceAsset)) {
          amountToSwapAdjusted = capNativeRuneDeposit(amountToSwapAdjusted, sourceChainBalance)
        } else if (
          !isTokenAsset(sourceAsset) &&
          !isTradeAsset(sourceAsset) &&
          !isSynthAsset(sourceAsset) &&
          !isSecuredAsset(sourceAsset) &&
          !isTCYAsset(sourceAsset) &&
          !isRujiAsset(sourceAsset)
        ) {
          if (sourceChainBalance.lt(amountToSwapAdjusted.plus(swapFees.inFee.amount))) {
            const adjusted = sourceChainBalance.minus(swapFees.inFee.amount)
            amountToSwapAdjusted = adjusted.gt(baseAmount(0, adjusted.decimal))
              ? adjusted
              : baseAmount(0, adjusted.decimal)
          }
        }

        // In standalone ledger mode, use the actual connected ledger's address info
        const finalWalletAddress =
          appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
            ? standaloneLedgerState.address.address
            : walletAddress
        const finalWalletAccount =
          appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
            ? standaloneLedgerState.address.walletAccount
            : walletAccount
        const finalWalletIndex =
          appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
            ? standaloneLedgerState.address.walletIndex
            : walletIndex
        const finalHDMode =
          appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
            ? standaloneLedgerState.address.hdMode
            : hdMode

        // MAYAChain loses funds sent to or from a BTC Taproot address.
        const destinationIsTaproot = O.isSome(destinationAddress) && isBtcTaprootAddress(destinationAddress.value)
        if (quoteSwap.protocol === 'Mayachain' && (isBtcTaprootAddress(finalWalletAddress) || destinationIsTaproot)) {
          return O.none
        }

        return O.some({
          poolAddress,
          asset: sourceAsset,
          amount: amountToSwapAdjusted,
          memo: applyStreamingToMemo(
            updateMemo(
              isTradeAsset(targetAsset) ? updateMemoWithFullAsset(quoteSwap.memo, targetAsset) : quoteSwap.memo,
              network
            ),
            streamingInterval,
            streamingQuantity
          ),
          walletType,
          sender: finalWalletAddress,
          walletAccount: finalWalletAccount,
          walletIndex: finalWalletIndex,
          hdMode: finalHDMode,
          protocol: poolAddress.protocol,
          sendMax: isSourceMaxSweep ? isSendMax : undefined
        })
      })
    )
  }, [
    poolAddressThor,
    poolAddressMaya,
    sourceWalletBalance,
    selectedQuote,
    amountToSwap,
    sourceAsset,
    targetAsset,
    network,
    sourceChainBalance,
    swapFees.inFee.amount,
    appWalletState,
    standaloneLedgerState?.address,
    isSourceMaxSweep,
    isSendMax,
    streamingInterval,
    streamingQuantity,
    destinationAddress
  ])

  // Build SendTxParams for the "vanilla transfer to a recipient" protocols (Chainflip, OneClick).
  // Filtered by protocol so the three param builders are mutually exclusive — callers can rely
  // on at most one being Some for a given selected quote.
  //
  // Chainflip: after aggregator 3.0, estimate quotes have empty `toAddress`. Recipient is filled
  // at submit time via requestChainflipDepositAddress. Params still exist so confirm modals can
  // detect a CF route (O.isSome) and carry wallet/amount metadata.
  const buildSendSwapParams = (allowedProtocols: ReadonlyArray<string>): O.Option<SendTxParams> =>
    FP.pipe(
      sequenceTOption(sourceWalletBalance, selectedQuote),
      O.chain(([{ walletType, walletAddress, walletAccount, walletIndex, hdMode }, quoteSwap]) => {
        if (quoteSwap.v3Meta || !allowedProtocols.includes(quoteSwap.protocol)) return O.none

        let amountToSwapAdjusted = amountToSwap

        if (isRuneNativeAsset(sourceAsset)) {
          amountToSwapAdjusted = capNativeRuneDeposit(amountToSwapAdjusted, sourceChainBalance)
        } else if (
          !isTokenAsset(sourceAsset) &&
          !isTradeAsset(sourceAsset) &&
          !isSynthAsset(sourceAsset) &&
          !isSecuredAsset(sourceAsset)
        ) {
          if (sourceChainBalance.lt(amountToSwapAdjusted.plus(swapFees.inFee.amount))) {
            const adjusted = sourceChainBalance.minus(swapFees.inFee.amount)
            amountToSwapAdjusted = adjusted.gt(baseAmount(0, adjusted.decimal))
              ? adjusted
              : baseAmount(0, adjusted.decimal)
          }
        }

        // In standalone ledger mode, use connected ledger's address info (same as THOR/Maya path)
        const finalWalletAddress =
          appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
            ? standaloneLedgerState.address.address
            : walletAddress
        const finalWalletAccount =
          appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
            ? standaloneLedgerState.address.walletAccount
            : walletAccount
        const finalWalletIndex =
          appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
            ? standaloneLedgerState.address.walletIndex
            : walletIndex
        const finalHDMode =
          appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
            ? standaloneLedgerState.address.hdMode
            : hdMode

        return O.some({
          asset: sourceAsset,
          amount: amountToSwapAdjusted,
          recipient: quoteSwap.toAddress,
          memo: quoteSwap.memo,
          walletType,
          sender: finalWalletAddress,
          walletAccount: finalWalletAccount,
          walletIndex: finalWalletIndex,
          hdMode: finalHDMode,
          sendMax: isSourceMaxSweep ? isSendMax : undefined
        })
      })
    )

  // Build Chainflip swap params
  const cfSwapParams: O.Option<SendTxParams> = useMemo(
    () => buildSendSwapParams(['Chainflip']),
    // buildSendSwapParams is a closure over the values below; listing them keeps the memo correct.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      sourceWalletBalance,
      selectedQuote,
      amountToSwap,
      sourceAsset,
      sourceChainBalance,
      swapFees.inFee.amount,
      appWalletState,
      standaloneLedgerState?.address,
      isSourceMaxSweep,
      isSendMax
    ]
  )

  // Build OneClick swap params — identical shape to Chainflip; recipient is 1Click's deposit address
  // and memo is empty (1Click doesn't use one — the deposit is identified by the address + post-tx
  // submitDeposit call made inside swapOneClick$).
  const oneClickSwapParams: O.Option<SendTxParams> = useMemo(
    () => buildSendSwapParams(['OneClick']),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      sourceWalletBalance,
      selectedQuote,
      amountToSwap,
      sourceAsset,
      sourceChainBalance,
      swapFees.inFee.amount,
      appWalletState,
      standaloneLedgerState?.address,
      isSourceMaxSweep,
      isSendMax
    ]
  )

  const assertQuoteHasZeroAffiliateFee = useCallback((quote: ExtendedQuoteSwap) => {
    const affBn = quote.fees?.affiliateFee?.baseAmount?.amount()
    if (affBn && (!affBn.isFinite() || affBn.gt(0))) {
      throw new Error('Refused to sign swap: unexpected affiliate fee on quote.')
    }
  }, [])

  const submitSwap = useCallback(() => {
    FP.pipe(
      swapParams,
      O.map((params) => {
        try {
          if (O.isSome(selectedQuote)) {
            assertQuoteHasZeroAffiliateFee(selectedQuote.value)
          }
          assertZeroAffiliateSwapMemo(params.memo)
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Refused to sign swap due to affiliate policy.'
          logger.error('Direct swap blocked by zero-affiliate guard', error)
          setSwapStartTime(Date.now())
          subscribeSwapState(Rx.of({ swapTx: RD.failure({ errorId: ErrorId.SEND_TX, msg }) }))
          return false
        }
        setSwapStartTime(Date.now())
        subscribeSwapState(swap$(params))
        return true
      })
    )
  }, [swapParams, selectedQuote, assertQuoteHasZeroAffiliateFee, subscribeSwapState, swap$])

  const publishCFSubmitFailure = useCallback(
    (error: unknown) => {
      const msg = error instanceof Error ? error.message : 'Chainflip swap submit failed'
      logger.error('Chainflip submit failed before broadcast', error)
      setSwapStartTime(Date.now())
      // Surface via SwapTxModal — channel open can fail before swapCF$ is subscribed.
      subscribeSwapState(Rx.of({ swapTx: RD.failure({ errorId: ErrorId.SEND_TX, msg }) }))
    },
    [subscribeSwapState]
  )

  const submitCFSwap = useCallback(async () => {
    if (O.isNone(cfSwapParams) || O.isNone(selectedQuote) || O.isNone(destinationAddress)) {
      const error = new Error('Missing Chainflip swap params, quote, or destination address')
      publishCFSubmitFailure(error)
      throw error
    }

    const params = cfSwapParams.value
    const quote = selectedQuote.value
    if (quote.protocol !== 'Chainflip') {
      const error = new Error('Selected quote is not a Chainflip route')
      publishCFSubmitFailure(error)
      throw error
    }
    try {
      assertQuoteHasZeroAffiliateFee(quote)
    } catch (error) {
      publishCFSubmitFailure(error)
      throw error
    }

    const fromAsset = toChainflipQuoteAsset(sourceAsset)
    const destinationAsset = toChainflipQuoteAsset(targetAsset)

    // Show SwapTxModal immediately (pending) while the deposit channel opens.
    // Channel open can take seconds on the broker path — do not leave a blank gap
    // after the password/Ledger confirm modal closes.
    setSwapStartTime(Date.now())
    subscribeSwapState(Rx.of({ swapTx: RD.pending }))

    logger.info('Opening Chainflip deposit channel before broadcast', {
      from: `${fromAsset.chain}.${fromAsset.symbol}`,
      to: `${destinationAsset.chain}.${destinationAsset.symbol}`,
      enableBoost: isBoostEnabled
    })

    let channel: ChainflipDepositChannel
    try {
      channel = await openChainflipChannelForSubmit({
        requestChainflipDepositAddress,
        quoteParams: {
          fromAsset: fromAsset as CryptoAmount['asset'],
          destinationAsset: destinationAsset as CryptoAmount['asset'],
          amount: new CryptoAmount(params.amount, fromAsset as CryptoAmount['asset']),
          fromAddress: params.sender,
          destinationAddress: destinationAddress.value,
          enableBoost: isBoostEnabled
        }
      })
    } catch (error) {
      publishCFSubmitFailure(error)
      throw error
    }

    lastCFChannelRef.current = channel
    logger.info('Chainflip channel opened', {
      depositChannelId: channel.depositChannelId,
      depositAddress: channel.depositAddress,
      expiresAt: channel.expiresAt.toISOString()
    })

    subscribeSwapState(swapCF$(buildChainflipBroadcastParams(params, channel)))
  }, [
    cfSwapParams,
    selectedQuote,
    destinationAddress,
    sourceAsset,
    targetAsset,
    isBoostEnabled,
    requestChainflipDepositAddress,
    publishCFSubmitFailure,
    subscribeSwapState,
    swapCF$
  ])

  const publishOneClickSubmitFailure = useCallback(
    (error: unknown) => {
      const msg = error instanceof Error ? error.message : 'OneClick swap submit failed'
      logger.error('OneClick submit failed before broadcast', error)
      setSwapStartTime(Date.now())
      subscribeSwapState(Rx.of({ swapTx: RD.failure({ errorId: ErrorId.SEND_TX, msg }) }))
    },
    [subscribeSwapState]
  )

  const submitOneClickSwap = useCallback(async () => {
    if (O.isNone(oneClickSwapParams) || O.isNone(selectedQuote) || O.isNone(destinationAddress)) {
      const error = new Error('Missing OneClick swap params, quote, or destination address')
      publishOneClickSubmitFailure(error)
      throw error
    }

    const params = oneClickSwapParams.value
    const quote = selectedQuote.value
    if (quote.protocol !== 'OneClick') {
      const error = new Error('Selected quote is not a OneClick route')
      publishOneClickSubmitFailure(error)
      throw error
    }
    try {
      assertQuoteHasZeroAffiliateFee(quote)
    } catch (error) {
      publishOneClickSubmitFailure(error)
      throw error
    }

    if (!params.sender) {
      const error = new Error('Missing OneClick sender address')
      publishOneClickSubmitFailure(error)
      throw error
    }

    // Show SwapTxModal immediately while the wet quote (deposit address) is fetched.
    setSwapStartTime(Date.now())
    subscribeSwapState(Rx.of({ swapTx: RD.pending }))

    logger.info('Requesting OneClick deposit address before broadcast', {
      from: `${sourceAsset.chain}.${sourceAsset.symbol}`,
      to: `${targetAsset.chain}.${targetAsset.symbol}`
    })

    lastOneClickDepositAddressRef.current = null
    let depositAddress: string
    try {
      const wet = await requestOneClickDepositAddress({
        fromAsset: sourceAsset,
        destinationAsset: targetAsset,
        amount: new CryptoAmount(params.amount, sourceAsset),
        fromAddress: params.sender,
        destinationAddress: destinationAddress.value
      })
      depositAddress = wet.depositAddress
      lastOneClickDepositAddressRef.current = depositAddress
      logger.info('OneClick deposit address ready', {
        depositAddress,
        expectedAmount: wet.expectedAmount.assetAmount.amount().toFixed(),
        correlationId: wet.correlationId
      })
    } catch (error) {
      publishOneClickSubmitFailure(error)
      throw error
    }

    subscribeSwapState(swapOneClick$({ ...params, recipient: depositAddress, memo: '' }, submitOneClickDeposit))
  }, [
    oneClickSwapParams,
    selectedQuote,
    destinationAddress,
    sourceAsset,
    targetAsset,
    requestOneClickDepositAddress,
    submitOneClickDeposit,
    publishOneClickSubmitFailure,
    subscribeSwapState,
    swapOneClick$
  ])

  // Build THORChain Swap API v3 params (mutually exclusive with swapParams / cfSwapParams / oneClickSwapParams)
  const v3SwapParams: O.Option<V3SwapExecutionParams> = useMemo(
    () =>
      FP.pipe(
        sequenceTOption(sourceWalletBalance, selectedQuote),
        O.chain(([{ walletType, walletAddress, walletAccount, walletIndex, hdMode }, quoteSwap]) => {
          if (!quoteSwap.v3Meta) return O.none

          let amountToSwapAdjusted = amountToSwap
          if (isRuneNativeAsset(sourceAsset)) {
            amountToSwapAdjusted = capNativeRuneDeposit(amountToSwapAdjusted, sourceChainBalance)
          } else if (
            !isTokenAsset(sourceAsset) &&
            !isTradeAsset(sourceAsset) &&
            !isSynthAsset(sourceAsset) &&
            !isSecuredAsset(sourceAsset) &&
            !isTCYAsset(sourceAsset) &&
            !isRujiAsset(sourceAsset)
          ) {
            if (sourceChainBalance.lt(amountToSwapAdjusted.plus(swapFees.inFee.amount))) {
              const adjusted = sourceChainBalance.minus(swapFees.inFee.amount)
              amountToSwapAdjusted = adjusted.gt(baseAmount(0, adjusted.decimal))
                ? adjusted
                : baseAmount(0, adjusted.decimal)
            }
          }

          const finalWalletAddress =
            appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
              ? standaloneLedgerState.address.address
              : walletAddress
          const finalWalletAccount =
            appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
              ? standaloneLedgerState.address.walletAccount
              : walletAccount
          const finalWalletIndex =
            appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
              ? standaloneLedgerState.address.walletIndex
              : walletIndex
          const finalHDMode =
            appWalletState && isStandaloneLedgerMode(appWalletState) && standaloneLedgerState?.address
              ? standaloneLedgerState.address.hdMode
              : hdMode

          const destinationIsTaproot = O.isSome(destinationAddress) && isBtcTaprootAddress(destinationAddress.value)
          if (quoteSwap.protocol === 'Mayachain' && (isBtcTaprootAddress(finalWalletAddress) || destinationIsTaproot)) {
            return O.none
          }

          return O.some({
            v3Meta: quoteSwap.v3Meta,
            asset: sourceAsset,
            amount: amountToSwapAdjusted,
            sender: finalWalletAddress,
            walletType,
            walletAccount: finalWalletAccount,
            walletIndex: finalWalletIndex,
            hdMode: finalHDMode,
            sendMax: isSourceMaxSweep ? isSendMax : undefined
          })
        })
      ),
    [
      sourceWalletBalance,
      selectedQuote,
      amountToSwap,
      sourceAsset,
      sourceChainBalance,
      swapFees.inFee.amount,
      appWalletState,
      standaloneLedgerState?.address,
      destinationAddress,
      isSourceMaxSweep,
      isSendMax
    ]
  )

  const publishV3SubmitFailure = useCallback(
    (error: unknown) => {
      const msg = error instanceof Error ? error.message : 'THORChain v3 swap commit failed'
      logger.error('THORChain v3 submit failed before broadcast', error)
      setSwapStartTime(Date.now())
      subscribeSwapState(Rx.of({ swapTx: RD.failure({ errorId: ErrorId.SEND_TX, msg }) }))
    },
    [subscribeSwapState]
  )

  const submitV3Swap = useCallback(async () => {
    if (v3InFlightGenRef.current !== null) {
      logger.warn('Ignoring duplicate THORChain v3 swap submit while commit or signing is already in flight')
      return
    }
    if (O.isNone(v3SwapParams) || O.isNone(destinationAddress)) {
      const error = new Error('Missing THORChain v3 swap params or destination address')
      publishV3SubmitFailure(error)
      throw error
    }

    const params = v3SwapParams.value
    const { v3Meta } = params
    const destAddr = destinationAddress.value

    const submitGen = ++v3SubmitGenRef.current
    v3InFlightGenRef.current = submitGen
    const abortController = new AbortController()
    v3AbortRef.current = abortController

    // Clear stale OneClick deposit address so non-NEAR or failed submits never reuse an old address
    lastOneClickDepositAddressRef.current = null

    setSwapStartTime(Date.now())
    subscribeSwapState(Rx.of({ swapTx: RD.pending }))

    const sellAmountDecimal = baseToAsset(params.amount).amount()
    const sellAmountDecimalStr = sellAmountDecimal.toFixed()

    logger.info('Previewing & committing THORChain Swap API v3 route', {
      provider: v3Meta.provider,
      sellAsset: v3Meta.sellAssetId,
      buyAsset: v3Meta.buyAssetId
    })

    const isStale = () => submitGen !== v3SubmitGenRef.current || abortController.signal.aborted

    let previewRoute
    let committedRoute
    let committedUuid: string
    try {
      const previewReq = buildV3PreviewRequest({
        v3Meta,
        sellAmountDecimalStr,
        sourceAddress: params.sender,
        destinationAddress: destAddr
      })
      previewRoute = await thorchainV3Client.preview(previewReq, v3Meta.sessionId, abortController.signal)
      if (isStale()) {
        releaseV3Lock(submitGen)
        return
      }

      // Strict commit gate (matching Android/iOS): require a non-empty previewToken,
      // require /v3/commit to return status === "ok" and a non-empty order UUID, and
      // only allow transfer finalization at commit.
      const previewToken = previewRoute.previewToken?.trim()
      if (!previewToken) {
        throw new Error('THORChain v3 /preview did not return a previewToken required for /v3/commit.')
      }

      const commitResp = await thorchainV3Client.commit({ previewToken }, v3Meta.sessionId, abortController.signal)
      if (isStale()) {
        releaseV3Lock(submitGen)
        return
      }

      const commitStatus = commitResp.status?.trim().toLowerCase()
      const uuidFromCommit = commitResp.uuid?.trim()
      if (commitStatus !== 'ok' || !uuidFromCommit) {
        throw new Error(
          `THORChain v3 /commit was not accepted (status="${commitResp.status ?? 'missing'}", uuid=${uuidFromCommit ? 'present' : 'missing'})`
        )
      }
      committedUuid = uuidFromCommit
      committedRoute = mergeV3RouteWithCommit(previewRoute, commitResp, v3Meta.provider)
    } catch (error) {
      releaseV3Lock(submitGen)
      if (isStale()) return
      publishV3SubmitFailure(error)
      throw error
    }

    if (isStale()) {
      releaseV3Lock(submitGen)
      return
    }

    const previewMinBuy =
      previewRoute.minBuyAmount !== null && previewRoute.minBuyAmount !== undefined
        ? new BigNumber(previewRoute.minBuyAmount)
        : undefined
    const protocolChain = v3Meta.provider.toUpperCase().startsWith('MAYACHAIN') ? MAYAChain : THORChain
    const consensusRouter =
      v3Meta.provider.toUpperCase() === 'THORCHAIN'
        ? FP.pipe(
            poolAddressThor,
            O.chain(({ router }) => router),
            O.toUndefined
          )
        : v3Meta.provider.toUpperCase() === 'MAYACHAIN'
          ? FP.pipe(
              poolAddressMaya,
              O.chain(({ router }) => router),
              O.toUndefined
            )
          : undefined

    let validated
    try {
      validated = validateCommittedV3Swap({
        provider: v3Meta.provider,
        route: committedRoute,
        sourceAsset: params.asset,
        targetAsset: v3Meta.targetAsset,
        sourceDecimal: params.amount.decimal,
        sender: params.sender,
        expectedDestination: destAddr,
        requestedSellAmount: sellAmountDecimal,
        quotedExpectedBuyAmount: new BigNumber(v3Meta.expectedBuyAmount),
        previewMinBuyAmount: previewMinBuy,
        expectedApprovalSpender: consensusRouter ?? v3Meta.approvalSpender,
        slipTolerancePercent: v3Meta.slippage
      })
    } catch (error) {
      releaseV3Lock(submitGen)
      publishV3SubmitFailure(error)
      throw error
    }

    if (isStale()) {
      releaseV3Lock(submitGen)
      return
    }

    if (v3Meta.provider.toUpperCase() === 'NEAR' && validated.execution.depositAddress) {
      lastOneClickDepositAddressRef.current = validated.execution.depositAddress.trim()
    }

    // Hold the generation-owned submit lock through signing/broadcast; release on terminal
    // state or subscription teardown (cancel / reset / unmount).
    subscribeSwapState(
      swapV3$(
        {
          validated,
          uuid: committedUuid,
          asset: params.asset,
          amount: params.amount,
          walletType: params.walletType,
          sender: params.sender,
          walletAccount: params.walletAccount,
          walletIndex: params.walletIndex,
          hdMode: params.hdMode,
          protocol: protocolChain,
          sendMax: params.sendMax
        },
        async (txHash, swapUuid) => {
          // Persist and begin /v3/track polling immediately upon broadcast, independent of /v3/signed
          v3TrackingService.addTransaction({
            uuid: swapUuid,
            inboundTxHash: txHash,
            provider: v3Meta.provider,
            fromAsset: v3Meta.sellAssetId,
            toAsset: v3Meta.buyAssetId,
            amount: sellAmountDecimalStr
          })
          await thorchainV3Client.signed({ uuid: swapUuid, inboundTxHash: txHash }, v3Meta.sessionId)
        }
      ).pipe(
        RxOp.tap(({ swapTx }) => {
          if (RD.isSuccess(swapTx) || RD.isFailure(swapTx)) {
            releaseV3Lock(submitGen)
          }
        }),
        RxOp.finalize(() => releaseV3Lock(submitGen))
      )
    )
  }, [
    v3SwapParams,
    destinationAddress,
    publishV3SubmitFailure,
    releaseV3Lock,
    subscribeSwapState,
    thorchainV3Client,
    poolAddressThor,
    poolAddressMaya,
    swapV3$,
    v3TrackingService
  ])

  return {
    swapState,
    swapParams,
    cfSwapParams,
    oneClickSwapParams,
    v3SwapParams,
    submitSwap,
    submitCFSwap,
    submitOneClickSwap,
    submitV3Swap,
    resetSwapState,
    subscribeSwapState,
    swapStartTime,
    lastTrackedTxHashRef,
    lastCFChannelRef,
    lastOneClickDepositAddressRef
  }
}
