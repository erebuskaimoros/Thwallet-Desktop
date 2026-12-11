import { Network } from '@xchainjs/xchain-client'
import { AnyAsset, baseAmount, CryptoAmount } from '@xchainjs/xchain-util'
import BigNumber from 'bignumber.js'

import type { ExtendedQuoteSwap } from '../../components/swap/Swap.types'
import {
  assetToV3Identifier,
  SUPPORTED_V3_PROVIDERS,
  v3AssetIdentifiersMatch,
  v3NeedsSourceAddress,
  v3ProviderToProtocol
} from './tokens'
import type { V3CommitResponse, V3Execution, V3PreviewRequest, V3QuoteMeta, V3Route } from './types'

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

const tryParseBn = (v: string | number | null | undefined): BigNumber | null => {
  if (v === null || v === undefined || v === '') return null
  try {
    const bn = new BigNumber(v)
    return bn.isFinite() ? bn : null
  } catch {
    return null
  }
}

const toPositiveBn = (v: string | number | null | undefined): BigNumber => {
  const bn = tryParseBn(v)
  return bn && bn.gt(0) ? bn : new BigNumber(0)
}

/**
 * Exact BigNumber decimal-to-base-unit conversion (immune to IEEE-754 `Math.pow(10, 24)`
 * precision loss for 24-decimal NEAR and high-precision token amounts).
 */
export const decimalStringToBaseAmount = (
  amountStr: string | number | null | undefined,
  decimal: number
) => {
  const bn = toPositiveBn(amountStr)
  const scaled = bn.shiftedBy(decimal).integerValue(BigNumber.ROUND_DOWN).toFixed(0)
  return baseAmount(scaled, decimal)
}

const decimalToCryptoAmount = (amountStr: string | number | null | undefined, asset: AnyAsset, decimal: number) =>
  new CryptoAmount(decimalStringToBaseAmount(amountStr, decimal), asset)

export const extractApprovalSpender = (route: V3Route): string | undefined => {
  const raw =
    route.approvalSpender ??
    route.execution?.approval?.spender ??
    route.execution?.delivery?.approval?.spender ??
    route.execution?.delivery?.router ??
    undefined
  const trimmed = raw?.trim()
  if (!trimmed || !EVM_ADDRESS_RE.test(trimmed) || trimmed.toLowerCase() === ZERO_ADDRESS) {
    return undefined
  }
  return trimmed
}

const routeHasNonZeroAffiliateFee = (route: V3Route): boolean => {
  for (const fee of route.fees ?? []) {
    if (fee.type?.toLowerCase() === 'affiliate') {
      const bn = tryParseBn(fee.amount ?? '0')
      if (!bn || bn.gt(0)) return true
    }
  }
  return false
}

const extractOutboundFee = (route: V3Route, targetAsset: AnyAsset, targetDecimal: number): CryptoAmount => {
  // Match strictly `type === 'outbound'` (denominated in destination asset); never mis-label
  // source-chain `network` or `inbound` gas fees as target-asset outbound fees.
  const outbound = (route.fees ?? []).find((f) => f.type?.toLowerCase() === 'outbound')
  if (!outbound?.amount) {
    return new CryptoAmount(baseAmount(0, targetDecimal), targetAsset)
  }
  return decimalToCryptoAmount(outbound.amount, targetAsset, targetDecimal)
}

const computeSlippageBps = (route: V3Route): number => {
  if (typeof route.meta?.thorchain?.slippageBps === 'number' && Number.isFinite(route.meta.thorchain.slippageBps)) {
    return route.meta.thorchain.slippageBps
  }
  const expected = toPositiveBn(route.expectedBuyAmount)
  const minBuy = toPositiveBn(route.minBuyAmount)
  if (expected.gt(0) && minBuy.gt(0) && minBuy.lte(expected)) {
    return expected.minus(minBuy).div(expected).multipliedBy(10000).integerValue(BigNumber.ROUND_HALF_UP).toNumber()
  }
  return 0
}

/**
 * Converts a THORChain Swap API v3 `V3Route` into Desktop's `ExtendedQuoteSwap`
 * with `v3Meta` attached so `SwapRoute`, `Swap`, `TradingPanel`, and `useSwapExecution`
 * consume v3 routes seamlessly.
 *
 * Zero-affiliate policy: immediately discards any `/v3/rate` route reporting a
 * non-zero (or unparseable) affiliate fee.
 */
export const v3RouteToExtendedQuoteSwap = ({
  route,
  sourceAsset,
  targetAsset,
  targetDecimal,
  sellAmountDecimalStr,
  slippage,
  streamingInterval,
  streamingQuantity,
  sessionId,
  network,
  allowedProviders
}: {
  route: V3Route
  sourceAsset: AnyAsset
  targetAsset: AnyAsset
  targetDecimal: number
  sellAmountDecimalStr: string
  slippage: number
  streamingInterval?: number
  streamingQuantity?: number
  sessionId: string
  network: Network
  allowedProviders?: ReadonlySet<string>
}): ExtendedQuoteSwap | null => {
  if (routeHasNonZeroAffiliateFee(route)) return null

  const provider = route.providers?.[0]?.trim()
  if (!provider) return null
  const upperProvider = provider.toUpperCase()
  if (!SUPPORTED_V3_PROVIDERS.has(upperProvider)) return null
  if (allowedProviders && !allowedProviders.has(upperProvider)) return null

  const protocol = v3ProviderToProtocol(upperProvider)
  if (!protocol) return null

  const expectedBn = toPositiveBn(route.expectedBuyAmount)
  if (expectedBn.lte(0)) return null

  // Bind sellAsset and buyAsset strictly to the locally selected pair; never let
  // server-supplied asset IDs silently override the pair the UI displays.
  const sellAssetId = assetToV3Identifier(sourceAsset)
  const buyAssetId = assetToV3Identifier(targetAsset)
  if (!sellAssetId || !buyAssetId) return null
  if (route.sellAsset && !v3AssetIdentifiersMatch(route.sellAsset, sellAssetId, sourceAsset.chain)) {
    return null
  }
  if (route.buyAsset && !v3AssetIdentifiersMatch(route.buyAsset, buyAssetId, targetAsset.chain)) {
    return null
  }

  const approvalSpender = extractApprovalSpender(route)
  const expectedAmount = decimalToCryptoAmount(expectedBn.toFixed(), targetAsset, targetDecimal)
  const outboundFee = extractOutboundFee(route, targetAsset, targetDecimal)
  const affiliateFee = new CryptoAmount(baseAmount(0, targetDecimal), targetAsset)
  const totalSwapSeconds = route.estimatedTime?.total ?? 0
  const slipBasisPoints = computeSlippageBps(route)
  const toAddress =
    route.execution?.inboundAddress?.trim() ||
    route.execution?.depositAddress?.trim() ||
    route.stubDepositAddress?.trim() ||
    ''
  const memo = route.execution?.memo?.trim() || ''

  const v3Meta: V3QuoteMeta = {
    provider,
    sellAssetId,
    buyAssetId,
    sellAmount: sellAmountDecimalStr,
    slippage,
    streamingInterval,
    streamingQuantity,
    expectedBuyAmount: expectedBn.toFixed(),
    minBuyAmount: route.minBuyAmount !== null && route.minBuyAmount !== undefined ? String(route.minBuyAmount) : undefined,
    approvalSpender,
    route,
    sessionId,
    sourceAsset,
    targetAsset,
    network
  }

  return {
    protocol,
    toAddress,
    memo,
    expectedAmount,
    dustThreshold: new CryptoAmount(baseAmount(0, 8), sourceAsset),
    fees: {
      asset: targetAsset,
      affiliateFee,
      outboundFee
    },
    totalSwapSeconds,
    slipBasisPoints,
    maxStreamingQuantity: undefined,
    canSwap: true,
    errors: [],
    warning: '',
    router: approvalSpender,
    v3Meta
  }
}

/**
 * Builds the `/v3/preview` request body for a selected v3 quote right before `/v3/commit`.
 */
export const buildV3PreviewRequest = ({
  v3Meta,
  sellAmountDecimalStr,
  sourceAddress,
  destinationAddress
}: {
  v3Meta: V3QuoteMeta
  sellAmountDecimalStr: string
  sourceAddress: string
  destinationAddress: string
}): V3PreviewRequest => {
  const includeSource = v3NeedsSourceAddress(v3Meta.sourceAsset.chain, v3Meta.provider)
  return {
    sellAsset: v3Meta.sellAssetId,
    buyAsset: v3Meta.buyAssetId,
    sellAmount: sellAmountDecimalStr,
    slippage: v3Meta.slippage,
    provider: v3Meta.provider,
    destinationAddress,
    refundAddress: sourceAddress || undefined,
    sourceAddress: includeSource && sourceAddress ? sourceAddress : undefined,
    streamingInterval: v3Meta.streamingInterval,
    streamingQuantity: v3Meta.streamingQuantity
  }
}

const normalizeOpt = (v: string | null | undefined): string => v?.trim() ?? ''

const assertNonTransferExecutionUnchanged = (previewExec: V3Execution, commitExec: V3Execution): void => {
  const sameMethod = normalizeOpt(previewExec.method) === normalizeOpt(commitExec.method)
  const sameChain = normalizeOpt(previewExec.chain).toLowerCase() === normalizeOpt(commitExec.chain).toLowerCase()
  const sameProtocol =
    normalizeOpt(previewExec.protocol).toUpperCase() === normalizeOpt(commitExec.protocol).toUpperCase()
  const sameInbound = normalizeOpt(previewExec.inboundAddress) === normalizeOpt(commitExec.inboundAddress)
  const sameMemo = normalizeOpt(previewExec.memo) === normalizeOpt(commitExec.memo)
  const sameRouter =
    normalizeOpt(previewExec.delivery?.router).toLowerCase() ===
    normalizeOpt(commitExec.delivery?.router).toLowerCase()
  const sameExpiry = normalizeOpt(previewExec.expiry) === normalizeOpt(commitExec.expiry)

  if (!sameMethod || !sameChain || !sameProtocol || !sameInbound || !sameMemo || !sameRouter || !sameExpiry) {
    throw new Error(
      'Refused to sign swap: /v3/commit altered non-transfer execution instructions after /v3/preview.'
    )
  }
}

/**
 * Merges a `/v3/commit` response onto its preceding `/v3/preview` route,
 * preserving fields that `/v3/commit` omits (including `fees` and nested memoless metadata).
 *
 * Security: only transfer routes (`THORCHAIN_MEMOLESS` / `NEAR`, or a preview without
 * non-transfer execution) may receive finalized execution instructions from `/v3/commit`.
 * Non-transfer executions (e.g. `thorchain_deposit`) must remain unchanged from `/v3/preview`.
 */
export const mergeV3RouteWithCommit = (
  preview: V3Route,
  commit: V3CommitResponse,
  provider?: string
): V3Route => {
  const effectiveProvider = (provider ?? preview.providers?.[0] ?? '').trim().toUpperCase()
  const isTransferFinalizationProvider = effectiveProvider === 'THORCHAIN_MEMOLESS' || effectiveProvider === 'NEAR'

  let mergedExecution: V3Execution | null | undefined = preview.execution
  if (commit.execution) {
    if (preview.execution && preview.execution.method !== 'transfer') {
      assertNonTransferExecutionUnchanged(preview.execution, commit.execution)
      mergedExecution = preview.execution
    } else if (isTransferFinalizationProvider || !preview.execution || preview.execution.method === 'transfer') {
      if (commit.execution.method !== 'transfer' && preview.execution?.method === 'transfer') {
        throw new Error(
          `Refused to sign swap: /v3/commit changed transfer execution method to "${commit.execution.method}".`
        )
      }
      mergedExecution = commit.execution
    } else {
      throw new Error('Refused to sign swap: unexpected execution replacement from /v3/commit.')
    }
  }

  const mergedThorchain = (() => {
    const pTc = preview.meta?.thorchain
    const cTc = commit.meta?.thorchain
    if (!cTc) return pTc
    if (!pTc) return cTc
    return {
      ...pTc,
      ...cTc,
      slippageBps: cTc.slippageBps ?? pTc.slippageBps,
      totalBps: cTc.totalBps ?? pTc.totalBps,
      memoless: cTc.memoless || pTc.memoless ? { ...pTc.memoless, ...cTc.memoless } : undefined
    }
  })()

  return {
    ...preview,
    expectedBuyAmount: commit.expectedBuyAmount ?? preview.expectedBuyAmount,
    // Preserve explicit commit.minBuyAmount (even null/0/"") so validation catches a cleared floor
    minBuyAmount: commit.minBuyAmount !== undefined ? commit.minBuyAmount : preview.minBuyAmount,
    execution: mergedExecution,
    fees: commit.fees ?? preview.fees,
    uuid: commit.uuid ?? preview.uuid,
    sellAmount: commit.sellAmount ?? preview.sellAmount,
    expectedSellAmount: commit.expectedSellAmount ?? preview.expectedSellAmount,
    meta:
      commit.meta || preview.meta
        ? {
            ...preview.meta,
            ...commit.meta,
            thorchain: mergedThorchain
          }
        : undefined,
    previewToken: null,
    stubDepositAddress: null,
    expiresAt: commit.expiresAt ?? preview.expiresAt
  }
}
