import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import * as RD from '@devexperts/remote-data-ts'
import type { Protocol } from '@xchainjs/xchain-aggregator/lib/types'
import {
  AnyAsset,
  BaseAmount,
  baseAmount,
  baseToAsset,
  CryptoAmount,
  isSecuredAsset,
  isTradeAsset
} from '@xchainjs/xchain-util'
import BigNumber from 'bignumber.js'
import { function as FP, option as O } from 'fp-ts'
import { useObservableState } from 'observable-hooks'

import type { ExtendedQuoteSwap } from '../components/swap/Swap.types'
import { useChainflipContext } from '../contexts/ChainflipContext'
import { useMayachainQueryContext } from '../contexts/MayachainQueryContext'
import { useMidgardContext } from '../contexts/MidgardContext'
import { useMidgardMayaContext } from '../contexts/MidgardMayaContext'
import { useOneClickContext } from '../contexts/OneClickContext'
import { useThorchainQueryContext } from '../contexts/ThorchainQueryContext'
import { useThorchainV3Context } from '../contexts/ThorchainV3Context'
import { convertBaseAmountDecimal } from '../helpers/assetHelper'
import { createProtocolErrorMessage, validateProtocolsForAssets } from '../helpers/assetProtocolHelper'
import { quoteNeedsRouterApproval } from '../helpers/evmApprovalHelper'
import { resolveSwapHaltState } from '../helpers/haltedChains'
import { logger } from '../helpers/logger'
import {
  dropMayachainForBtcTaproot,
  filterQuotableProtocols,
  isBtcTaprootAddress
} from '../helpers/protocolTradingHalt'
import { dexTradeQuoteToAggregator, thorTradeQuoteToAggregator, tradeQuoteTolerance } from '../helpers/tradeQuote'
import { getCurrentNetworkState } from '../services/app/service'
import { getDecimalSync } from '../services/chain/decimal'
import {
  assetToV3Identifier,
  isV3MappedProtocol,
  isV3QuotableAsset,
  protocolsToV3Providers,
  v3RouteToExtendedQuoteSwap
} from '../services/thorchainV3'
import { useAggregator } from '../store/aggregator/hooks'
import { useThorchainMimirHalt } from './useMimirHalt'
import { useMayachainMimirHalt } from './useMimirHaltMaya'
import { pickSelectedQuote, sortQuotesByOutput } from './useSwapQuote.helpers'

type UseSwapQuoteParams = {
  sourceAsset: AnyAsset
  targetAsset: AnyAsset
  sourceAssetDecimal: number
  sourceWalletAddress: string
  destinationAddress: string
  quoteOnly: boolean
  streaming: { enabled: boolean; interval: number; quantity: number }
  slipTolerance: number
  affiliateBps: O.Option<boolean>
  /**
   * When set, only these protocols are quoted. Trade settlement passes the app protocol
   * so a Maya trade balance is not spent against a THORChain quote. Omitted for L1 swaps.
   */
  protocolFilter?: readonly Protocol[]
}

type UseSwapQuoteResult = {
  quotes: O.Option<ExtendedQuoteSwap[]>
  selectedQuote: O.Option<ExtendedQuoteSwap>
  quoteError: O.Option<Error>
  isFetching: boolean
  fetchQuote: (amount: BaseAmount) => Promise<void>
  selectQuote: (quote: ExtendedQuoteSwap) => void
  resetQuote: () => void
  /**
   * Content-stable signature of hook-owned quote inputs (halt-filtered protocols,
   * boost, network). Use in refresh effects instead of `fetchQuote` identity.
   */
  quoteRefreshKey: string
  // Derived
  canSwap: boolean
  slippage: number
  expiry: Date
  expectedAmount: CryptoAmount
}

export const useSwapQuote = ({
  sourceAsset,
  targetAsset,
  sourceAssetDecimal,
  sourceWalletAddress,
  destinationAddress,
  quoteOnly,
  streaming,
  slipTolerance,
  affiliateBps,
  protocolFilter
}: UseSwapQuoteParams): UseSwapQuoteResult => {
  const { estimateSwap, protocols, isBoostEnabled } = useAggregator()
  const network = getCurrentNetworkState()
  const { mayachainQuery } = useMayachainQueryContext()
  const { thorchainQuery } = useThorchainQueryContext()
  const { client: thorchainV3Client, isV3Enabled } = useThorchainV3Context()
  const { isOneClickSupportedAsset } = useOneClickContext()
  const { isChainflipSupportedAssetSync } = useChainflipContext()
  // Halts proven by mimir (also while the block height is unknown), no synthetic "unknown" flags
  const { confirmedMimirHalt: mimirHaltThor } = useThorchainMimirHalt()
  const { confirmedMimirHalt: mimirHaltMaya } = useMayachainMimirHalt()
  const {
    service: {
      pools: { haltedChains$: haltedChainsThor$ }
    }
  } = useMidgardContext()
  const {
    service: {
      pools: { haltedChains$: haltedChainsMaya$ }
    }
  } = useMidgardMayaContext()

  const haltedChainsThorRD = useObservableState(haltedChainsThor$, RD.initial)
  const haltedChainsMayaRD = useObservableState(haltedChainsMaya$, RD.initial)

  // Unknown halt status alone does not drop THOR / MAYA from the quote: the node quote decides.
  // Known halts (loaded mimir or loaded `inbound_addresses`) still filter the protocol out.
  const thorHalt = useMemo(
    () => resolveSwapHaltState(haltedChainsThorRD, mimirHaltThor),
    [haltedChainsThorRD, mimirHaltThor]
  )
  const mayaHalt = useMemo(
    () => resolveSwapHaltState(haltedChainsMayaRD, mimirHaltMaya),
    [haltedChainsMayaRD, mimirHaltMaya]
  )

  const haltState = useMemo(
    () => ({
      thor: { haltedChains: thorHalt.haltedChains, mimirHalt: thorHalt.mimirHalt },
      maya: { haltedChains: mayaHalt.haltedChains, mimirHalt: mayaHalt.mimirHalt }
    }),
    [thorHalt, mayaHalt]
  )

  const mayaBlockedByTaproot = isBtcTaprootAddress(sourceWalletAddress) || isBtcTaprootAddress(destinationAddress)

  const quotableProtocols: Protocol[] = useMemo(() => {
    const halted = dropMayachainForBtcTaproot(
      filterQuotableProtocols(protocols, sourceAsset, targetAsset, haltState),
      sourceWalletAddress,
      destinationAddress
    )
    if (!protocolFilter?.length) return halted
    return halted.filter((protocol) => protocolFilter.includes(protocol))
  }, [protocols, sourceAsset, targetAsset, haltState, sourceWalletAddress, destinationAddress, protocolFilter])

  // Read at response time so an in-flight quote cannot put Maya back after the address changed.
  const taprootAddressRef = useRef({ source: sourceWalletAddress, destination: destinationAddress })
  taprootAddressRef.current = { source: sourceWalletAddress, destination: destinationAddress }

  // Halt-filtered protocol set + boost/network — not fetchQuote identity.
  const quoteRefreshKey = useMemo(
    () => `${quotableProtocols.join(',')}|boost:${isBoostEnabled}|net:${network}`,
    [quotableProtocols, isBoostEnabled, network]
  )

  const requestIdRef = useRef(0)
  /** Sticky user/auto selection across background re-quotes (Chainflip stays Chainflip). */
  const preferredProtocolRef = useRef<Protocol | null>(null)
  const [quotes, setQuotes] = useState<O.Option<ExtendedQuoteSwap[]>>(O.none)
  const [selectedQuote, setSelectedQuote] = useState<O.Option<ExtendedQuoteSwap>>(O.none)
  const [quoteError, setQuoteError] = useState<O.Option<Error>>(O.none)
  const [isFetching, setIsFetching] = useState(false)
  // Aggregator QuoteSwap has no expiry field — capture a 15m window when a fetch lands.
  const [expiry, setExpiry] = useState<Date>(() => new Date())

  // Pair change invalidates any sticky protocol preference from the previous route.
  useEffect(() => {
    preferredProtocolRef.current = null
  }, [sourceAsset, targetAsset])

  // A Taproot sender or recipient must not stay stuck on a Maya quote from the previous address.
  useEffect(() => {
    if (!mayaBlockedByTaproot) return
    if (preferredProtocolRef.current === 'Mayachain') preferredProtocolRef.current = null
  }, [mayaBlockedByTaproot])

  const fetchQuote = useCallback(
    async (amount: BaseAmount) => {
      if (amount.amount().isZero()) {
        preferredProtocolRef.current = null
        setSelectedQuote(O.none)
        setQuoteError(O.none)
        setExpiry(new Date())
        return
      }

      // Don't fetch if we don't know whether to apply affiliate fees yet
      if (O.isNone(affiliateBps)) return
      const applyBps = FP.pipe(
        affiliateBps,
        O.getOrElse(() => false)
      )

      // Validate against halt-filtered protocols so a halted THOR/MAYA route is not
      // treated as a usable enabled protocol for this pair.
      const protocolValidation = validateProtocolsForAssets(
        sourceAsset,
        targetAsset,
        quotableProtocols,
        isChainflipSupportedAssetSync,
        isOneClickSupportedAsset
      )
      if (!protocolValidation.isValid) {
        const errorMessage = createProtocolErrorMessage(
          sourceAsset,
          targetAsset,
          protocolValidation.missingProtocols,
          isChainflipSupportedAssetSync,
          isOneClickSupportedAsset
        )
        setQuoteError(O.some(new Error(errorMessage)))
        preferredProtocolRef.current = null
        setSelectedQuote(O.none)
        setIsFetching(false)
        return
      }

      if (quotableProtocols.length === 0) {
        setQuoteError(O.some(new Error('No valid swap routes available')))
        preferredProtocolRef.current = null
        setSelectedQuote(O.none)
        setIsFetching(false)
        return
      }

      // Keep the current selection visible while fetching — clearing it caused the UI to
      // flash and then re-pick "best output", which could flip Chainflip → OneClick.
      setIsFetching(true)

      const currentRequestId = ++requestIdRef.current

      try {
        logger.debug('[useSwapQuote] fetchQuote amount:', {
          amountBase: amount.amount().toString(),
          amountDecimal: amount.decimal,
          sourceAsset: `${sourceAsset.chain}.${sourceAsset.symbol}`,
          protocols: quotableProtocols
        })

        // 1Click rejects BigNumber.toString() scientific notation (e.g. NEAR 24dp → "7.7e+24")
        // and non-integer strings. Always pass a pure integer digit string as base units.
        const amountForQuote = convertBaseAmountDecimal(amount, sourceAssetDecimal)
        const amountInteger = baseAmount(
          amountForQuote.amount().integerValue(BigNumber.ROUND_DOWN).toFixed(0),
          amountForQuote.decimal
        )
        const swapParams = {
          fromAsset: { ...sourceAsset, symbol: sourceAsset.symbol.toUpperCase() },
          destinationAsset: { ...targetAsset, symbol: targetAsset.symbol.toUpperCase() },
          amount: new CryptoAmount(amountInteger, {
            ...sourceAsset,
            symbol: sourceAsset.symbol.toUpperCase()
          }),
          fromAddress: isSecuredAsset(sourceAsset) ? undefined : sourceWalletAddress,
          destinationAddress: quoteOnly ? undefined : destinationAddress,
          streamingInterval: streaming.interval,
          streamingQuantity: streaming.quantity,
          liquidityToleranceBps: slipTolerance * 100,
          toleranceBps: undefined
        }

        // Trade assets quote the node directly, the same call TradeSwap uses.
        // The aggregator uppercases the contract (`USDC-0XA0B…`) and then runs an
        // ERC-20 router approval against `ETH~USDC`, which throws
        // "Can not estimate swap" before a quote exists.
        const quotingTrade = isTradeAsset(sourceAsset) || isTradeAsset(targetAsset)
        const dexTradeProtocol =
          quotingTrade && quotableProtocols.length === 1 && quotableProtocols[0] === 'Mayachain'
            ? 'Mayachain'
            : quotingTrade && quotableProtocols.length === 1 && quotableProtocols[0] === 'Thorchain'
              ? 'Thorchain'
              : null
        const tradeQuoteParams = {
          fromAsset: sourceAsset,
          destinationAsset: targetAsset,
          amount: new CryptoAmount(amountInteger, sourceAsset),
          destinationAddress: quoteOnly || !destinationAddress ? undefined : destinationAddress,
          streamingInterval: streaming.interval,
          streamingQuantity: streaming.quantity,
          ...tradeQuoteTolerance(slipTolerance)
        }

        const fetchDirectQuotes = async (targetProtocols: Protocol[] = quotableProtocols): Promise<ExtendedQuoteSwap[]> => {
          if (targetProtocols.length === 0) return []
          return (await estimateSwap({ ...swapParams, enableBoost: isBoostEnabled }, applyBps, targetProtocols)).map(
            (quote) =>
              ({
                ...quote,
                isBoostQuote: quote.protocol === 'Chainflip' && isBoostEnabled
              }) as ExtendedQuoteSwap
          )
        }

        const fetchV3QuotesOrFallback = async (): Promise<ExtendedQuoteSwap[]> => {
          if (!isV3Enabled(network) || !isV3QuotableAsset(sourceAsset) || !isV3QuotableAsset(targetAsset)) {
            return fetchDirectQuotes(quotableProtocols)
          }
          const sellAssetId = assetToV3Identifier(sourceAsset)
          const buyAssetId = assetToV3Identifier(targetAsset)
          const v3HandledProtocols = quotableProtocols.filter(isV3MappedProtocol)
          const directOnlyProtocols = quotableProtocols.filter((p) => !isV3MappedProtocol(p))
          const v3Providers = protocolsToV3Providers(v3HandledProtocols)
          if (!sellAssetId || !buyAssetId || v3Providers.length === 0) {
            return fetchDirectQuotes(quotableProtocols)
          }

          const sellAmountDecimalStr = baseToAsset(amountInteger).amount().toFixed()
          const directPromise: Promise<ExtendedQuoteSwap[]> =
            directOnlyProtocols.length > 0
              ? fetchDirectQuotes(directOnlyProtocols).catch((err) => {
                  logger.warn('Direct quote failed for non-v3 protocols', {
                    protocols: directOnlyProtocols,
                    error: err instanceof Error ? err.message : String(err)
                  })
                  return []
                })
              : Promise.resolve([])

          const v3Promise: Promise<ExtendedQuoteSwap[]> = (async () => {
            try {
              const rateResponse = await thorchainV3Client.rate({
                sellAsset: sellAssetId,
                buyAsset: buyAssetId,
                sellAmount: sellAmountDecimalStr,
                slippage: slipTolerance,
                providers: v3Providers,
                streamingInterval: streaming.enabled ? streaming.interval : 1,
                streamingQuantity: streaming.enabled ? streaming.quantity : 1
              })

              const targetDecimal = getDecimalSync(targetAsset)
              const allowedProviderSet = new Set(v3Providers.map((p) => p.toUpperCase()))
              const adapted: ExtendedQuoteSwap[] = []
              for (const route of rateResponse.routes ?? []) {
                const quote = v3RouteToExtendedQuoteSwap({
                  route,
                  sourceAsset,
                  targetAsset,
                  targetDecimal,
                  sellAmountDecimalStr,
                  slippage: slipTolerance,
                  streamingInterval: streaming.enabled ? streaming.interval : 1,
                  streamingQuantity: streaming.enabled ? streaming.quantity : 1,
                  sessionId: thorchainV3Client.sessionId,
                  network,
                  allowedProviders: allowedProviderSet
                })
                if (
                  quote &&
                  quote.v3Meta &&
                  allowedProviderSet.has(quote.v3Meta.provider.toUpperCase()) &&
                  v3HandledProtocols.includes(quote.protocol)
                ) {
                  adapted.push(quote)
                }
              }

              // Deduplicate per Protocol keeping the highest expected output so SwapRoute never hides siblings
              const bestByProtocol = new Map<Protocol, ExtendedQuoteSwap>()
              for (const q of adapted) {
                const prev = bestByProtocol.get(q.protocol)
                if (!prev || q.expectedAmount.assetAmount.amount().gt(prev.expectedAmount.assetAmount.amount())) {
                  bestByProtocol.set(q.protocol, q)
                }
              }
              const deduped = Array.from(bestByProtocol.values())

              if (deduped.length > 0) {
                logger.info(
                  `THORChain Swap API v3 returned ${deduped.length} route(s)`,
                  deduped.map((q) => q.v3Meta?.provider ?? q.protocol)
                )
                return deduped
              }

              logger.warn('THORChain Swap API v3 returned 0 routes; falling back to direct zero-affiliate aggregator', {
                sellAssetId,
                buyAssetId,
                providerErrors: rateResponse.providerErrors
              })
              return fetchDirectQuotes(v3HandledProtocols)
            } catch (v3Err) {
              logger.warn('THORChain Swap API v3 /rate failed; falling back to direct zero-affiliate aggregator', {
                error: v3Err instanceof Error ? v3Err.message : String(v3Err)
              })
              return fetchDirectQuotes(v3HandledProtocols)
            }
          })()

          const [v3Quotes, directOnlyQuotes] = await Promise.all([v3Promise, directPromise])
          return [...v3Quotes, ...directOnlyQuotes]
        }

        const allQuotes: ExtendedQuoteSwap[] =
          dexTradeProtocol === 'Mayachain'
            ? [dexTradeQuoteToAggregator(await mayachainQuery.quoteSwap(tradeQuoteParams))]
            : dexTradeProtocol === 'Thorchain'
              ? [thorTradeQuoteToAggregator(await thorchainQuery.quoteSwap(tradeQuoteParams))]
              : await fetchV3QuotesOrFallback()

        // Discard stale response if a newer request was fired
        if (currentRequestId !== requestIdRef.current) return

        const taprootNow = taprootAddressRef.current
        const blockMaya = isBtcTaprootAddress(taprootNow.source) || isBtcTaprootAddress(taprootNow.destination)
        if (blockMaya && preferredProtocolRef.current === 'Mayachain') preferredProtocolRef.current = null
        const quotesForSelection = blockMaya ? allQuotes.filter((quote) => quote.protocol !== 'Mayachain') : allQuotes

        // Prefer real canSwap quotes. If none, keep THOR/MAYA quotes blocked only by
        // missing router allowance so Swap can select them and run an on-chain
        // isApproved check (approval is not inferred from these error strings).
        const viableQuotes = quotesForSelection.filter((quote) => quote.canSwap)
        const approvalBlockedQuotes = quotesForSelection.filter(
          (quote) =>
            !quote.canSwap &&
            (quote.protocol === 'Thorchain' || quote.protocol === 'Mayachain') &&
            quoteNeedsRouterApproval(quote.errors)
        )

        const sortedQuotes = sortQuotesByOutput(viableQuotes)
        const sortedApprovalBlocked = sortQuotesByOutput(approvalBlockedQuotes)
        const nextSelected = pickSelectedQuote(sortedQuotes, sortedApprovalBlocked, preferredProtocolRef.current)

        setQuotes(O.some(quotesForSelection))
        // Use the selected v3 route's server-supplied `expiresAt` when valid; fall back to 15m for direct quotes.
        const computeExpiryForQuote = (quote: ExtendedQuoteSwap | undefined): Date => {
          const rawExpiry = quote?.v3Meta?.route.expiresAt
          if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry) && rawExpiry > 0) {
            const ms = rawExpiry >= 1e12 ? rawExpiry : rawExpiry * 1000
            if (ms > Date.now()) return new Date(ms)
          }
          return new Date(Date.now() + 15 * 60 * 1000)
        }
        setExpiry(computeExpiryForQuote(nextSelected))

        if (nextSelected) {
          // Only clear a sticky preference when that protocol disappeared from the new set.
          if (preferredProtocolRef.current && nextSelected.protocol !== preferredProtocolRef.current) {
            preferredProtocolRef.current = null
          }
          setSelectedQuote(O.some(nextSelected))
          setQuoteError(O.none)
        } else {
          preferredProtocolRef.current = null
          setSelectedQuote(O.none)
          const protocolErrors = quotesForSelection.flatMap((quote) =>
            quote.errors.filter((err) => err.length > 0).map((err) => `${quote.protocol}: ${err}`)
          )
          setQuoteError(
            O.some(new Error(protocolErrors.length > 0 ? protocolErrors.join(' | ') : 'No valid swap routes available'))
          )
        }

        logger.info(
          `Swap quotes fetched: ${quotesForSelection.length} routes`,
          quotesForSelection.map((q) => q.protocol)
        )
      } catch (err) {
        // Discard stale error if a newer request was fired
        if (currentRequestId !== requestIdRef.current) return

        logger.error('Failed to fetch estimate:', err)

        let errorToSet: Error
        if (err instanceof Error) {
          errorToSet = err
        } else if (typeof err === 'string') {
          errorToSet = new Error(err)
        } else if (err && typeof err === 'object' && 'message' in err) {
          errorToSet = new Error(String(err.message))
        } else {
          errorToSet = new Error('Failed to get swap estimate. Please try again.')
        }

        setQuoteError(O.some(errorToSet))
      }
      setIsFetching(false)
    },
    [
      affiliateBps,
      sourceAsset,
      sourceAssetDecimal,
      targetAsset,
      quotableProtocols,
      estimateSwap,
      sourceWalletAddress,
      quoteOnly,
      destinationAddress,
      streaming.interval,
      streaming.quantity,
      slipTolerance,
      isBoostEnabled,
      isOneClickSupportedAsset,
      isChainflipSupportedAssetSync,
      mayachainQuery,
      thorchainQuery,
      thorchainV3Client,
      isV3Enabled,
      streaming.enabled,
      network
    ]
  )

  const selectQuote = useCallback((quote: ExtendedQuoteSwap) => {
    const { source, destination } = taprootAddressRef.current
    if (quote.protocol === 'Mayachain' && (isBtcTaprootAddress(source) || isBtcTaprootAddress(destination))) return
    preferredProtocolRef.current = quote.protocol
    setSelectedQuote(O.some(quote))
    const rawExpiry = quote.v3Meta?.route.expiresAt
    if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry) && rawExpiry > 0) {
      const ms = rawExpiry >= 1e12 ? rawExpiry : rawExpiry * 1000
      setExpiry(new Date(ms))
    }
  }, [])

  const resetQuote = useCallback(() => {
    // Ignore a response already in flight so a direction change cannot apply the old side.
    requestIdRef.current += 1
    preferredProtocolRef.current = null
    setQuotes(O.none)
    setSelectedQuote(O.none)
    setQuoteError(O.none)
    setIsFetching(false)
    setExpiry(new Date())
  }, [])

  // Hide Maya on this render. The stored quote can still be Maya until the next response lands.
  const visibleQuotes = useMemo(
    () =>
      mayaBlockedByTaproot
        ? FP.pipe(
            quotes,
            O.map((list) => list.filter((quote) => quote.protocol !== 'Mayachain'))
          )
        : quotes,
    [mayaBlockedByTaproot, quotes]
  )

  const visibleSelected = useMemo(() => {
    if (!mayaBlockedByTaproot) return selectedQuote
    if (O.isSome(selectedQuote) && selectedQuote.value.protocol !== 'Mayachain') return selectedQuote
    if (O.isNone(visibleQuotes)) return O.none
    const viable = sortQuotesByOutput(visibleQuotes.value.filter((quote) => quote.canSwap))
    const picked = pickSelectedQuote(viable, [], null)
    return picked ? O.some(picked) : O.none
  }, [mayaBlockedByTaproot, selectedQuote, visibleQuotes])

  // Derived values from selected quote
  const canSwap: boolean = useMemo(
    () =>
      FP.pipe(
        visibleSelected,
        O.fold(
          () => false,
          (txDetails) => txDetails.canSwap
        )
      ),
    [visibleSelected]
  )

  const slippage: number = useMemo(
    () =>
      FP.pipe(
        visibleSelected,
        O.fold(
          () => 0,
          (txDetails) => txDetails.slipBasisPoints / 100
        )
      ),
    [visibleSelected]
  )

  const expectedAmount: CryptoAmount = useMemo(
    () =>
      FP.pipe(
        visibleSelected,
        O.fold(
          () => new CryptoAmount(baseAmount(0), targetAsset),
          (txDetails) => txDetails.expectedAmount
        )
      ),
    [visibleSelected, targetAsset]
  )

  // Re-fetch when assets change (if amount > 0 and affiliateBps is known)
  // This is driven from Swap.tsx via the fetchQuote call in its own useEffect

  return {
    quotes: visibleQuotes,
    selectedQuote: visibleSelected,
    quoteError,
    isFetching,
    fetchQuote,
    selectQuote,
    resetQuote,
    quoteRefreshKey,
    canSwap,
    slippage,
    expiry,
    expectedAmount
  }
}
