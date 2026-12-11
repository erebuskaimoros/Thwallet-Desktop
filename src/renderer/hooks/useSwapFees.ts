import { useMemo, useRef } from 'react'

import * as RD from '@devexperts/remote-data-ts'
import { Network } from '@xchainjs/xchain-client'

import {
  AnyAsset,
  BaseAmount,
  baseAmount,
  baseToAsset,
  formatAssetAmountCurrency,
  CryptoAmount,
  AssetType,
  Address
} from '@xchainjs/xchain-util'
import { function as FP, option as O } from 'fp-ts'
import { useObservableState } from 'observable-hooks'
import * as RxOp from 'rxjs/operators'

import { isChainOfThor } from '../../shared/utils/chain'
import { AssetRuneNative, AssetCacao } from '../../shared/utils/chainIds'
import * as Utils from '../components/swap/Swap.utils'
import { isUSDAsset } from '../helpers/assetHelper'
import { eqAsset } from '../helpers/fp/eq'
import { getSwapMemo } from '../helpers/memoHelper'
import * as PoolHelpers from '../helpers/poolHelper'
import * as PoolHelpersMaya from '../helpers/poolHelperMaya'
import { emptyString, loadingString } from '../helpers/stringHelper'

import { getZeroSwapFees } from '../services/chain/fees/swap'
import { SwapFeesHandler, SwapFees, SwapFeesRD } from '../services/chain/types'
import type { PoolDetails as PoolDetailsMaya } from '../services/midgard/mayaMidgard/types'
import type { PoolDetails } from '../services/midgard/midgardTypes'
import { usePricePool } from './usePricePool'
import { usePricePoolMaya } from './usePricePoolMaya'

type UseSwapFeesParams = {
  sourceAsset: AnyAsset
  targetAsset: AnyAsset
  /** Spender address. BTC inbound fees scan this wallet's UTXOs. */
  sourceAddress?: string
  fees$: SwapFeesHandler
  destinationAddress: O.Option<Address>
  streaming: { interval: number; quantity: number }
  network: Network
  sourceBalance: BaseAmount
  poolDetailsThor: PoolDetails
  poolDetailsMaya: PoolDetailsMaya
  lockedWallet: boolean
  quoteOnly: boolean
  lockedAssetAmount: BaseAmount
  amountToSwap: BaseAmount
  maxAmountToSwapOverride?: BaseAmount
}

type UseSwapFeesResult = {
  swapFeesRD: SwapFeesRD
  swapFees: SwapFees
  maxAmountToSwap: BaseAmount
  affiliateBps: O.Option<boolean>
  inFeeLabel: string
  oPriceSwapInFee: O.Option<CryptoAmount>
  swapMemo: string
}

/**
 * Hook for fee subscription, max swap amount, affiliate BPS check, and inbound fee pricing.
 *
 * Quote-dependent values (outbound fee label, affiliate fee label) are intentionally
 * NOT included here — they depend on `selectedQuote` from `useSwapQuote`, and including
 * them would create a circular dependency. Compute those in the consuming component
 * using `selectedQuote` + the values returned here.
 */
export const useSwapFees = ({
  sourceAsset,
  targetAsset,
  sourceAddress,
  fees$,
  destinationAddress,
  streaming,
  network,
  sourceBalance,
  poolDetailsThor,
  poolDetailsMaya,
  lockedWallet,
  quoteOnly,
  lockedAssetAmount,
  amountToSwap,
  maxAmountToSwapOverride
}: UseSwapFeesParams): UseSwapFeesResult => {
  const pricePoolThor = usePricePool()
  const pricePoolMaya = usePricePoolMaya()

  const prevChainFees = useRef<O.Option<SwapFees>>(O.none)

  const zeroSwapFees = useMemo(
    () => getZeroSwapFees({ inAsset: sourceAsset, outAsset: targetAsset }),
    [sourceAsset, targetAsset]
  )

  // Compute fee-estimation swap memo without any affiliate fields (zero-affiliate policy)
  const swapMemo = useMemo(() => {
    return O.fold(
      () => '',
      (recipientAddress: string) =>
        getSwapMemo({
          targetAsset,
          targetAddress: recipientAddress,
          streamingInterval: streaming.interval,
          streamingQuantity: streaming.quantity,
          affiliateName: undefined,
          affiliateBps: undefined
        })
    )(destinationAddress)
  }, [destinationAddress, targetAsset, streaming.interval, streaming.quantity])

  const [swapFeesRD] = useObservableState<SwapFeesRD>(() => {
    return FP.pipe(
      fees$({
        inAsset: sourceAsset,
        memo: swapMemo,
        outAsset: targetAsset,
        sender: sourceAddress || undefined
      }),
      RxOp.map((chainFees) => {
        if (RD.isSuccess(chainFees)) {
          prevChainFees.current = O.some(chainFees.value)
        }
        return chainFees
      })
    )
  }, RD.success(zeroSwapFees))

  const swapFees: SwapFees = useMemo(
    () =>
      FP.pipe(
        swapFeesRD,
        RD.toOption,
        O.alt(() => prevChainFees.current),
        O.getOrElse(() => zeroSwapFees)
      ),
    [swapFeesRD, zeroSwapFees]
  )

  // Max amount to swap
  const maxAmountToSwap: BaseAmount = useMemo(() => {
    if (maxAmountToSwapOverride) return maxAmountToSwapOverride
    if (lockedWallet || quoteOnly) {
      return lockedAssetAmount
    }
    return Utils.maxAmountToSwap({
      asset: sourceAsset,
      balanceAmount: sourceBalance,
      feeAmount: swapFees.inFee.amount
    })
  }, [
    maxAmountToSwapOverride,
    lockedAssetAmount,
    lockedWallet,
    quoteOnly,
    sourceAsset,
    sourceBalance,
    swapFees.inFee.amount
  ])

  // Price of swap IN fee (does NOT depend on selectedQuote)
  const oPriceSwapInFee: O.Option<CryptoAmount> = useMemo(() => {
    const assetAmt = new CryptoAmount(swapFees.inFee.amount, swapFees.inFee.asset)
    const usdValueOption = isChainOfThor(assetAmt.asset.chain)
      ? PoolHelpers.getUSDValue({
          balance: { asset: assetAmt.asset, amount: assetAmt.baseAmount },
          poolDetails: poolDetailsThor,
          pricePool: pricePoolThor
        })
      : PoolHelpersMaya.getUSDValue({
          balance: { asset: assetAmt.asset, amount: assetAmt.baseAmount },
          poolDetails: poolDetailsMaya,
          pricePool: pricePoolMaya
        })

    return FP.pipe(
      usdValueOption,
      O.map((result) => new CryptoAmount(result, pricePoolThor.asset))
    )
  }, [poolDetailsMaya, poolDetailsThor, pricePoolMaya, pricePoolThor, swapFees.inFee.amount, swapFees.inFee.asset])

  // In fee label (does NOT depend on selectedQuote)
  const inFeeLabel = useMemo(() => {
    if (!swapFees) return loadingString

    const {
      inFee: { amount, asset: feeAsset }
    } = swapFees

    const fee = formatAssetAmountCurrency({
      amount: baseToAsset(amount),
      asset: feeAsset,
      decimal: isUSDAsset(feeAsset) ? 2 : 6,
      trimZeros: !isUSDAsset(feeAsset)
    })

    const price = FP.pipe(
      oPriceSwapInFee,
      O.map(({ assetAmount, asset }) => {
        if (eqAsset.equals(feeAsset, asset)) return emptyString
        const isVerySmallUSDAmount = isUSDAsset(asset) && assetAmount.amount().lt(0.01)
        const decimalPlaces = isUSDAsset(asset) ? (isVerySmallUSDAmount ? 6 : 2) : 6
        return formatAssetAmountCurrency({
          amount: assetAmount,
          asset: asset,
          decimal: decimalPlaces,
          trimZeros: !isUSDAsset(asset) || isVerySmallUSDAmount
        })
      }),
      O.getOrElse(() => emptyString)
    )
    return price ? `${price} (${fee})` : fee
  }, [oPriceSwapInFee, swapFees])

  // Zero-affiliate policy: affiliate fees are never applied.
  const affiliateBps: O.Option<boolean> = useMemo(
    () => (amountToSwap.amount().isZero() ? O.none : O.some(false)),
    [amountToSwap]
  )

  return {
    swapFeesRD,
    swapFees,
    maxAmountToSwap,
    affiliateBps,
    inFeeLabel,
    oPriceSwapInFee,
    swapMemo
  }
}
