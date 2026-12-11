import { XRPChain } from '@xchainjs/xchain-ripple'
import { AnyAsset, AssetType, Chain } from '@xchainjs/xchain-util'
import BigNumber from 'bignumber.js'
import { option as O } from 'fp-ts'

import { parseSwapMemoDestination, swapDestinationMatches } from '../../helpers/memoHelper'
import {
  assetToV3Identifier,
  CHAIN_TO_V3_CHAIN_ID,
  isV3EvmChain,
  SUPPORTED_V3_PROVIDERS,
  v3AssetIdentifiersMatch
} from './tokens'
import type { V3Execution, V3Route } from './types'

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const MAX_UINT32 = 4294967295
const SWAP_MEMO_FUNCTIONS = new Set(['=', 'swap', 's'])

/**
 * THORChain official L1 pool short codes (verified against live `/thorchain/pools` + native RUNE).
 */
const THORCHAIN_NATIVE_SHORT_CODES: Readonly<Record<string, string>> = {
  r: 'THOR.RUNE',
  b: 'BTC.BTC',
  e: 'ETH.ETH',
  g: 'GAIA.ATOM',
  d: 'DOGE.DOGE',
  l: 'LTC.LTC',
  c: 'BCH.BCH',
  a: 'AVAX.AVAX',
  s: 'BSC.BNB',
  f: 'BASE.ETH',
  x: 'XRP.XRP',
  tr: 'TRON.TRX',
  o: 'SOL.SOL',
  z: 'ZEC.ZEC'
}

const THORCHAIN_CHAIN_SHORT_CODES: Readonly<Record<string, string>> = {
  r: 'THOR',
  b: 'BTC',
  e: 'ETH',
  g: 'GAIA',
  d: 'DOGE',
  l: 'LTC',
  c: 'BCH',
  a: 'AVAX',
  s: 'BSC',
  f: 'BASE',
  x: 'XRP',
  tr: 'TRON',
  o: 'SOL',
  z: 'ZEC'
}

/**
 * MAYAChain official L1 pool short codes (`common/asset.go`).
 * Note: `c`, `a`, `d`, `x` differ from THORChain (`MAYA.CACAO`, `ARB.ETH`, `DASH.DASH`, `XRD.XRD`).
 */
const MAYACHAIN_NATIVE_SHORT_CODES: Readonly<Record<string, string>> = {
  c: 'MAYA.CACAO',
  b: 'BTC.BTC',
  e: 'ETH.ETH',
  r: 'THOR.RUNE',
  d: 'DASH.DASH',
  k: 'KUJI.KUJI',
  a: 'ARB.ETH',
  z: 'ZEC.ZEC',
  x: 'XRD.XRD'
}

const MAYACHAIN_CHAIN_SHORT_CODES: Readonly<Record<string, string>> = {
  c: 'MAYA',
  b: 'BTC',
  e: 'ETH',
  r: 'THOR',
  d: 'DASH',
  k: 'KUJI',
  a: 'ARB',
  z: 'ZEC',
  x: 'XRD'
}

export type ValidateCommittedV3SwapParams = {
  provider: string
  route: V3Route
  sourceAsset: AnyAsset
  targetAsset: AnyAsset
  sourceDecimal: number
  sender: string
  expectedDestination: string
  requestedSellAmount: BigNumber // human decimal amount (e.g. 0.5 ETH)
  quotedExpectedBuyAmount: BigNumber // human decimal amount shown to user before commit
  previewMinBuyAmount?: BigNumber // minBuyAmount from /v3/preview (commit must not downgrade or drop it)
  expectedApprovalSpender?: string // consensus / previewed approval spender if applicable
  slipTolerancePercent: number // e.g. 3 for 3%
  nowMs?: number
}

export type ValidatedV3Execution = {
  provider: string
  method: 'thorchain_deposit' | 'transfer'
  execution: V3Execution
  targetAsset: AnyAsset
  expectedDestination: string
  /** User-approved minimum buy amount (human decimal) enforced on memos & memoless preflight. */
  requiredMinBuyAmount: BigNumber
  /** Validated sell amount (human decimal); for transfer/memoless routes may be <= requestedSellAmount. */
  effectiveSellAmount: BigNumber
  /** Validated base-unit integer string for chain transfer/deposit amount (exact BigNumber scaling). */
  effectiveSellAmountBase: string
  /** Validated THORChain 1e8 integer string for memoless `/thorchain/memo/check/{asset}/{amount}`. */
  effectiveSellAmount1e8?: string
  /** Canonical THORChain v3 source asset identifier (e.g. `BTC.BTC`, `ETH.USDC-0x...`). */
  sourceV3AssetId?: string
  /** Expected 5-digit memoless reference from `route.meta.thorchain.memoless.reference`, if supplied. */
  expectedMemolessReference?: string
  /** Validated router address for EVM `thorchain_deposit`. */
  router?: string
  /** Validated deposit expiry as Unix timestamp in seconds (used to cap EVM depositWithExpiry). */
  expirySeconds?: number
  /** Validated XRP uint32 destinationTag for XRP `transfer`. */
  destinationTag?: number
}

/**
 * Checks whether a THORChain/MAYAChain swap memo (`=`, `swap`, `s`) contains an
 * affiliate name or non-zero affiliate bps in fields 5–6 (`=:ASSET:DEST:LIM:AFFILIATE:BPS`).
 */
export const swapMemoHasAffiliate = (memo: string): boolean => {
  const trimmed = memo.trim()
  if (!trimmed) return false
  const parts = trimmed.split(':')
  const fn = parts[0]?.trim().toLowerCase() ?? ''
  if (!SWAP_MEMO_FUNCTIONS.has(fn)) return false
  const affiliateField = parts[4]?.trim() ?? ''
  const bpsField = parts[5]?.trim() ?? ''
  if (affiliateField.length > 0) return true
  if (bpsField.length > 0 && bpsField !== '0') return true
  return false
}

/**
 * Checks whether a swap memo carries unexpected DEX-aggregator trailing fields (`parts[6+]`),
 * which could redirect swap outputs to an attacker's aggregator contract even when `parts[2]` matches.
 */
export const swapMemoHasDexAggregatorTail = (memo: string): boolean => {
  const parts = memo.trim().split(':')
  if (parts.length <= 6) return false
  return parts.slice(6).some((seg) => seg.trim().length > 0)
}

/**
 * Parses an unsigned 32-bit XRP destination tag string strictly.
 */
export const parseXrpDestinationTag = (raw: string): number | null => {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number(trimmed)
  if (!Number.isSafeInteger(num) || num < 0 || num > MAX_UINT32) return null
  return num
}

const tryParseBigNumber = (value: string | number | null | undefined): BigNumber | null => {
  if (value === null || value === undefined || value === '') return null
  try {
    const bn = new BigNumber(value)
    return bn.isFinite() ? bn : null
  } catch {
    return null
  }
}

const parsePositiveDecimal = (value: string | number | null | undefined): BigNumber | null => {
  const bn = tryParseBigNumber(value)
  return bn && bn.gt(0) ? bn : null
}

const parseExpiryMs = (raw: string | number | null | undefined): number | null => {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    return raw >= 1e12 ? raw : raw * 1000
  }
  const trimmed = raw.trim()
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed)
    if (!Number.isFinite(num) || num <= 0) return null
    return num >= 1e12 ? num : num * 1000
  }
  const parsedDate = Date.parse(trimmed)
  return Number.isFinite(parsedDate) ? parsedDate : null
}

const executionChainMatchesSource = (
  execChain: string | null | undefined,
  sourceChain: Chain,
  requirePresent: boolean
): boolean => {
  if (!execChain || !execChain.trim()) return !requirePresent
  const normalized = execChain.trim().toLowerCase()
  const expectedChainId = CHAIN_TO_V3_CHAIN_ID[sourceChain]?.toLowerCase()
  return normalized === sourceChain.toLowerCase() || (expectedChainId !== undefined && normalized === expectedChainId)
}

const allowedMethodsForProvider = (provider: string): ReadonlySet<string> | null => {
  const upper = provider.trim().toUpperCase()
  if (upper === 'THORCHAIN' || upper === 'MAYACHAIN') return new Set(['thorchain_deposit'])
  if (upper === 'THORCHAIN_MEMOLESS' || upper === 'NEAR') return new Set(['transfer'])
  // Fail closed for any unrecognized provider
  return null
}

/**
 * Verifies that a THORChain / MAYAChain swap memo's output asset field (`parts[1]`)
 * resolves to the exact locally selected L1 `targetAsset`.
 *
 * Supports:
 * - Protocol-specific native short codes (e.g. `e` → `ETH.ETH`, `c` → `BCH.BCH` on THOR / `MAYA.CACAO` on MAYA)
 * - Full canonical L1 identifiers (`ETH.ETH`, `ETH.USDC-0xA0b8...`, `SOL.USDC-EPjF...`)
 * - UTXO shortened token memos with chain (or chain short code), ticker, and >=4-char contract suffix
 *   (e.g. `ETH.USDC-0XEB48`, `ETH.USDC-EB48`, `e.usdc-eb48`)
 *
 * Rejects synth (`/`), trade (`~`), same-chain different tokens, and unrecognized abbreviations.
 */
export const memoBuyAssetMatchesTarget = (
  rawMemoAsset: string,
  targetAsset: AnyAsset,
  protocol: 'THORCHAIN' | 'MAYACHAIN'
): boolean => {
  const trimmed = rawMemoAsset.trim()
  if (!trimmed) return false
  // Reject synth (`/`) or trade (`~`) asset substitutions on L1 swaps
  if (trimmed.includes('/') || trimmed.includes('~')) return false

  const expectedId = assetToV3Identifier(targetAsset)
  if (!expectedId) return false

  const nativeShortCodes = protocol === 'MAYACHAIN' ? MAYACHAIN_NATIVE_SHORT_CODES : THORCHAIN_NATIVE_SHORT_CODES
  const chainShortCodes = protocol === 'MAYACHAIN' ? MAYACHAIN_CHAIN_SHORT_CODES : THORCHAIN_CHAIN_SHORT_CODES

  // Single-token short code (e.g. `e`, `b`, `r`, `tr`, `z`)
  if (!trimmed.includes('.')) {
    if (targetAsset.type !== AssetType.NATIVE) return false
    const resolved = nativeShortCodes[trimmed.toLowerCase()]
    if (!resolved) return false
    return v3AssetIdentifiersMatch(resolved, expectedId, targetAsset.chain)
  }

  const dotIdx = trimmed.indexOf('.')
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return false
  const rawChain = trimmed.slice(0, dotIdx).trim()
  const rawSym = trimmed.slice(dotIdx + 1).trim()
  if (!rawChain || !rawSym) return false

  const expectedChainPrefix = expectedId.slice(0, expectedId.indexOf('.')).toUpperCase()
  const resolvedChain = chainShortCodes[rawChain.toLowerCase()] ?? rawChain.toUpperCase()
  if (resolvedChain !== expectedChainPrefix) return false

  if (targetAsset.type === AssetType.NATIVE) {
    if (rawSym.includes('-')) return false
    return rawSym.toUpperCase() === targetAsset.ticker.toUpperCase()
  }

  if (targetAsset.type === AssetType.TOKEN) {
    const dashIdx = rawSym.indexOf('-')
    if (dashIdx <= 0 || dashIdx === rawSym.length - 1) return false
    const memoTicker = rawSym.slice(0, dashIdx).trim().toUpperCase()
    const memoContract = rawSym.slice(dashIdx + 1).trim()
    if (memoTicker !== targetAsset.ticker.toUpperCase() || !memoContract) return false

    const targetDashIdx = targetAsset.symbol.indexOf('-')
    if (targetDashIdx <= 0) return false
    const targetContract = targetAsset.symbol.slice(targetDashIdx + 1).trim()
    if (!targetContract) return false

    if (isV3EvmChain(targetAsset.chain)) {
      const mc = memoContract.replace(/^0x/i, '').toLowerCase()
      const tc = targetContract.replace(/^0x/i, '').toLowerCase()
      if (!mc || !tc) return false
      return mc === tc || (mc.length >= 4 && tc.endsWith(mc))
    }

    // Non-EVM Base58 contracts (SOL/TRON) are strictly case-sensitive
    return memoContract === targetContract || (memoContract.length >= 4 && targetContract.endsWith(memoContract))
  }

  return false
}

/**
 * Parses `LIM` from `parts[3]` (`LIM[/INTERVAL[/QUANTITY]]`) supporting plain base-10
 * integers and THORChain compact scientific notation (`123e4`).
 * Returns `null` on malformed syntax.
 */
export const parseMemoTradeLimit = (
  rawLimitField: string | undefined
): { units: BigNumber; isCompactNotation: boolean } | null => {
  const limPart = (rawLimitField ?? '').split('/')[0]?.trim() ?? ''
  if (!limPart) {
    return { units: new BigNumber(0), isCompactNotation: false }
  }
  if (/^\d+$/.test(limPart)) {
    return { units: new BigNumber(limPart), isCompactNotation: false }
  }
  const sciMatch = /^(\d+)[eE](\d+)$/.exec(limPart)
  if (sciMatch) {
    const exp = Number(sciMatch[2])
    if (!Number.isInteger(exp) || exp < 0 || exp > 30) return null
    return { units: new BigNumber(sciMatch[1]).shiftedBy(exp), isCompactNotation: true }
  }
  return null
}

/**
 * Validates a THORChain or MAYAChain swap memo (`=:ASSET:DEST:LIM[/INT/QTY]`) before signing.
 * Shared by both `thorchain_deposit` and `THORCHAIN_MEMOLESS` (after resolving the registered
 * memo via THORNode `/thorchain/memo/check/{asset}/{amount}`).
 */
export const validateSwapMemo = (
  memo: string,
  {
    protocol,
    targetAsset,
    expectedDestination,
    requiredMinBuyAmount
  }: {
    protocol: 'THORCHAIN' | 'MAYACHAIN'
    targetAsset: AnyAsset
    expectedDestination: string
    requiredMinBuyAmount: BigNumber
  }
): void => {
  const trimmed = memo.trim()
  if (!trimmed) {
    throw new Error('Refused to sign swap: missing swap memo.')
  }
  const parts = trimmed.split(':')
  const fn = parts[0]?.trim().toLowerCase() ?? ''
  if (!SWAP_MEMO_FUNCTIONS.has(fn)) {
    throw new Error(`Refused to sign swap: unexpected memo function "${parts[0] ?? ''}".`)
  }
  if (swapMemoHasAffiliate(trimmed)) {
    throw new Error('Refused to sign swap: unexpected affiliate fee in swap memo.')
  }
  if (swapMemoHasDexAggregatorTail(trimmed)) {
    throw new Error('Refused to sign swap: unexpected DEX aggregator parameters in swap memo.')
  }

  const rawBuyAsset = parts[1]?.trim() ?? ''
  if (!memoBuyAssetMatchesTarget(rawBuyAsset, targetAsset, protocol)) {
    throw new Error(
      `Refused to sign swap: swap memo output asset "${rawBuyAsset || 'missing'}" does not match selected target asset.`
    )
  }

  const oMemoDest = parseSwapMemoDestination(trimmed)
  if (O.isNone(oMemoDest) || !swapDestinationMatches(oMemoDest.value, expectedDestination)) {
    throw new Error('Refused to sign swap: swap memo destination does not match your recipient address.')
  }

  // Protocol base-unit decimals for trade limit: MAYA.CACAO is 1e10 on MAYAChain; all others are 1e8.
  const protocolDecimals =
    protocol === 'MAYACHAIN' && targetAsset.chain === 'MAYA' && targetAsset.ticker.toUpperCase() === 'CACAO' ? 10 : 8
  const requiredMinUnits =
    requiredMinBuyAmount.isFinite() && requiredMinBuyAmount.gt(0)
      ? requiredMinBuyAmount.shiftedBy(protocolDecimals).integerValue(BigNumber.ROUND_FLOOR)
      : new BigNumber(0)

  const parsedLimit = parseMemoTradeLimit(parts[3])
  if (!parsedLimit) {
    throw new Error(`Refused to sign swap: malformed trade limit in swap memo (${parts[3] ?? ''}).`)
  }

  if (requiredMinUnits.gt(0)) {
    if (parsedLimit.units.lte(0)) {
      throw new Error('Refused to sign swap: swap memo trade limit is missing or zero.')
    }
    const minAcceptableUnits = parsedLimit.isCompactNotation
      ? BigNumber.max(new BigNumber(1), requiredMinUnits.multipliedBy('0.995').integerValue(BigNumber.ROUND_FLOOR))
      : BigNumber.max(new BigNumber(1), requiredMinUnits.minus(1))
    if (parsedLimit.units.lt(minAcceptableUnits)) {
      throw new Error(
        `Refused to sign swap: swap memo trade limit (${parsedLimit.units.toFixed(0)}) is below your approved minimum (${requiredMinUnits.toFixed(0)}).`
      )
    }
  }
}

export type MemolessReferencePreflightResponse = {
  reference: string
  available: boolean
  can_register: boolean
  expires_at: string
  usage_count: string
  max_use: string
  memo?: string
}

/**
 * Validates the live THORNode `/thorchain/memo/check/{asset}/{amount1e8}` preflight response
 * for a `THORCHAIN_MEMOLESS` swap before signing:
 * - Reference must be currently registered and active (`available === false`)
 * - Reference must not have exhausted its usage limit (`max_use === "0"` or `usage_count < max_use`)
 * - If the v3 route metadata declared a reference ID, it must match THORNode's extracted reference
 * - The registered swap memo must pass `validateSwapMemo` (buy asset, destination, min trade limit,
 *   zero affiliate, no DEX aggregator tail)
 */
export const validateMemolessPreflightResponse = (
  preflight: MemolessReferencePreflightResponse,
  {
    targetAsset,
    expectedDestination,
    requiredMinBuyAmount,
    expectedReference
  }: {
    targetAsset: AnyAsset
    expectedDestination: string
    requiredMinBuyAmount: BigNumber
    expectedReference?: string
  }
): void => {
  if (preflight.available !== false) {
    throw new Error(
      `Refused to sign memoless swap: reference "${preflight.reference || 'unknown'}" is not registered or has expired on THORChain.`
    )
  }

  const resolvedRef = preflight.reference?.trim() ?? ''
  if (!resolvedRef) {
    throw new Error('Refused to sign memoless swap: THORNode returned an empty reference ID.')
  }
  if (expectedReference && expectedReference.trim()) {
    const exp = expectedReference.trim()
    // Normalize numeric zero-padding differences if both are pure digits (e.g. "123" vs "00123")
    const bothDigits = /^\d+$/.test(resolvedRef) && /^\d+$/.test(exp)
    const refMatches = bothDigits ? BigInt(resolvedRef) === BigInt(exp) : resolvedRef === exp
    if (!refMatches) {
      throw new Error(
        `Refused to sign memoless swap: THORNode reference "${resolvedRef}" does not match committed reference "${exp}".`
      )
    }
  }

  const maxUseRaw = preflight.max_use?.trim() ?? '0'
  const usageCountRaw = preflight.usage_count?.trim() ?? '0'
  if (!/^\d+$/.test(maxUseRaw) || !/^\d+$/.test(usageCountRaw)) {
    throw new Error('Refused to sign memoless swap: invalid reference usage counters from THORNode.')
  }
  const maxUse = BigInt(maxUseRaw)
  const usageCount = BigInt(usageCountRaw)
  if (maxUse > BigInt(0) && usageCount >= maxUse) {
    throw new Error('Refused to sign memoless swap: reference memo usage limit has already been reached.')
  }

  const registeredMemo = preflight.memo?.trim() ?? ''
  if (!registeredMemo) {
    throw new Error('Refused to sign memoless swap: THORNode returned no registered memo for this amount.')
  }

  validateSwapMemo(registeredMemo, {
    protocol: 'THORCHAIN',
    targetAsset,
    expectedDestination,
    requiredMinBuyAmount
  })
}

/**
 * Security-critical pre-sign validation for a committed THORChain Swap API v3 route.
 *
 * Refuses to sign if:
 * 1. Provider is outside the audited `SUPPORTED_V3_PROVIDERS` allowlist (`THORCHAIN`,
 *    `THORCHAIN_MEMOLESS`, `MAYACHAIN`, `NEAR`).
 * 2. Route or deposit expiry has elapsed or is unparseable.
 * 3. Any affiliate fee > 0 (or unparseable) is present in `route.fees` or swap memo.
 * 4. Route `sellAsset`/`buyAsset` mismatch the user's selected pair.
 * 5. Committed `expectedBuyAmount` worsened past user's slippage tolerance or `minBuyAmount`
 *    was dropped, zeroed, malformed, or downgraded below `/v3/preview`.
 * 6. Execution method violates provider binding (fail-closed; raw `signed_transaction` disabled)
 *    or targets a different chain than `sourceAsset.chain`.
 * 7. `thorchain_deposit` spoofs `execution.protocol`, omits valid vault/router, or has a memo
 *    whose buy asset, destination, trade limit, affiliate fields, or DEX tail fail `validateSwapMemo`.
 * 8. `transfer` inflates amount above user-approved amount or `commit.sellAmount`, omits exact
 *    reference-encoded amount on `THORCHAIN_MEMOLESS`, truncates sub-unit or sub-1e8 dust on
 *    memoless, attaches any memo/tag to `THORCHAIN_MEMOLESS`, carries an unknown attachment type,
 *    attaches a text memo to an ERC-20 transfer (which drops memos), or has an invalid XRP tag.
 */
export const validateCommittedV3Swap = ({
  provider,
  route,
  sourceAsset,
  targetAsset,
  sourceDecimal,
  expectedDestination,
  requestedSellAmount,
  quotedExpectedBuyAmount,
  previewMinBuyAmount,
  expectedApprovalSpender,
  slipTolerancePercent,
  nowMs = Date.now()
}: ValidateCommittedV3SwapParams): ValidatedV3Execution => {
  const upperProvider = provider.trim().toUpperCase()

  // 0. Provider allowlist (fail closed)
  if (!SUPPORTED_V3_PROVIDERS.has(upperProvider)) {
    throw new Error(`Refused to sign swap: provider "${upperProvider || 'unknown'}" is not allowed.`)
  }

  // 1. Route expiry guard (fail closed if set and unparseable or elapsed)
  if (route.expiresAt !== null && route.expiresAt !== undefined) {
    const expiresAtMs = parseExpiryMs(route.expiresAt)
    if (expiresAtMs === null) {
      throw new Error('Refused to sign swap: invalid quote expiry timestamp.')
    }
    if (nowMs > expiresAtMs) {
      throw new Error('Swap quote expired before signing. Please refresh the quote and try again.')
    }
  }

  // 2. Pair binding (if server echoed sellAsset / buyAsset, verify exact match to user's pair)
  const expectedSellId = assetToV3Identifier(sourceAsset)
  const expectedBuyId = assetToV3Identifier(targetAsset)
  if (!expectedSellId || !expectedBuyId) {
    throw new Error('Refused to sign swap: selected asset pair is not supported for v3 execution.')
  }
  if (route.sellAsset && !v3AssetIdentifiersMatch(route.sellAsset, expectedSellId, sourceAsset.chain)) {
    throw new Error(`Refused to sign swap: committed sellAsset (${route.sellAsset}) does not match ${expectedSellId}.`)
  }
  if (route.buyAsset && !v3AssetIdentifiersMatch(route.buyAsset, expectedBuyId, targetAsset.chain)) {
    throw new Error(`Refused to sign swap: committed buyAsset (${route.buyAsset}) does not match ${expectedBuyId}.`)
  }

  // 3. Zero-affiliate fee guard (fail closed on unparseable or > 0 affiliate fees)
  for (const fee of route.fees ?? []) {
    if (fee.type?.toLowerCase() === 'affiliate') {
      const feeAmount = tryParseBigNumber(fee.amount ?? '0')
      if (!feeAmount || feeAmount.gt(0)) {
        throw new Error('Refused to sign swap: unexpected affiliate fee in committed route.')
      }
    }
  }

  // 4. Output / slippage drift & minBuyAmount floor guard
  const committedExpectedBuy = parsePositiveDecimal(route.expectedBuyAmount)
  if (!committedExpectedBuy) {
    throw new Error('Refused to sign swap: committed route is missing a positive expected output amount.')
  }
  const safeSlip = Math.max(0, Math.min(slipTolerancePercent, 50))
  const slipMultiplier = new BigNumber(1).minus(new BigNumber(safeSlip).div(100))
  if (quotedExpectedBuyAmount.isFinite() && quotedExpectedBuyAmount.gt(0)) {
    const minAcceptable = quotedExpectedBuyAmount.multipliedBy(slipMultiplier)
    if (committedExpectedBuy.lt(minAcceptable)) {
      throw new Error('Committed swap rate worsened beyond your slippage tolerance. Please re-quote.')
    }
  }

  const hasExplicitCommittedMinBuy =
    route.minBuyAmount !== null && route.minBuyAmount !== undefined && String(route.minBuyAmount).trim() !== ''
  const parsedCommittedMinBuy = hasExplicitCommittedMinBuy ? tryParseBigNumber(route.minBuyAmount) : null
  if (hasExplicitCommittedMinBuy && (!parsedCommittedMinBuy || parsedCommittedMinBuy.lt(0))) {
    throw new Error('Refused to sign swap: committed route contains a malformed minimum output floor.')
  }

  if (previewMinBuyAmount && previewMinBuyAmount.isFinite() && previewMinBuyAmount.gt(0)) {
    if (!parsedCommittedMinBuy || parsedCommittedMinBuy.lte(0)) {
      throw new Error('Refused to sign swap: committed route dropped or zeroed the previewed minimum output floor.')
    }
    if (parsedCommittedMinBuy.lt(previewMinBuyAmount)) {
      throw new Error('Committed minimum output dropped below previewed minimum. Please re-quote.')
    }
  }

  const committedMinBuy = parsedCommittedMinBuy && parsedCommittedMinBuy.gt(0) ? parsedCommittedMinBuy : null
  const requiredMinBuyAmount = BigNumber.max(
    committedExpectedBuy.multipliedBy(slipMultiplier),
    previewMinBuyAmount && previewMinBuyAmount.isFinite() && previewMinBuyAmount.gt(0)
      ? previewMinBuyAmount
      : new BigNumber(0),
    committedMinBuy ?? new BigNumber(0)
  )

  // 5. Execution presence, strict provider-method binding, and chain binding
  const execution = route.execution
  if (!execution) {
    throw new Error('Refused to sign swap: committed route contains no execution instructions.')
  }

  if (execution.method === 'signed_transaction') {
    throw new Error(
      `Refused to sign swap: raw EVM signed_transaction execution is disabled for provider ${upperProvider}.`
    )
  }

  const allowedMethods = allowedMethodsForProvider(upperProvider)
  if (!allowedMethods || !allowedMethods.has(execution.method)) {
    throw new Error(
      `Refused to sign swap: execution method "${execution.method}" is not allowed for provider ${upperProvider}.`
    )
  }

  const requireChainField = upperProvider === 'THORCHAIN_MEMOLESS'
  if (!executionChainMatchesSource(execution.chain, sourceAsset.chain, requireChainField)) {
    throw new Error(
      `Refused to sign swap: execution chain (${execution.chain ?? 'missing'}) does not match source chain (${sourceAsset.chain}).`
    )
  }

  if (execution.method === 'thorchain_deposit') {
    const expectedProto: 'THORCHAIN' | 'MAYACHAIN' = upperProvider === 'MAYACHAIN' ? 'MAYACHAIN' : 'THORCHAIN'
    // Prevent execution.protocol spoofing (e.g. MAYACHAIN on a THORCHAIN route downgrading MsgDeposit to MsgSend)
    if (execution.protocol && execution.protocol.trim().length > 0) {
      const execProto = execution.protocol.trim().toUpperCase()
      if (execProto !== expectedProto) {
        throw new Error(
          `Refused to sign swap: execution protocol (${execProto}) does not match selected protocol (${expectedProto}).`
        )
      }
    }

    let expirySeconds: number | undefined
    if (execution.expiry !== null && execution.expiry !== undefined && execution.expiry !== '') {
      const expiryMs = parseExpiryMs(execution.expiry)
      if (expiryMs === null) {
        throw new Error('Refused to sign swap: invalid deposit expiry timestamp.')
      }
      if (nowMs > expiryMs) {
        throw new Error('Swap deposit memo expired before signing. Please refresh the quote.')
      }
      expirySeconds = Math.floor(expiryMs / 1000)
    }

    const memo = execution.memo?.trim() ?? ''
    validateSwapMemo(memo, {
      protocol: expectedProto,
      targetAsset,
      expectedDestination,
      requiredMinBuyAmount
    })

    const inboundAddress = execution.inboundAddress?.trim() ?? ''
    const isNativeSettlementDeposit =
      ((expectedProto === 'THORCHAIN' && sourceAsset.chain === 'THOR') ||
        (expectedProto === 'MAYACHAIN' && sourceAsset.chain === 'MAYA')) &&
      !inboundAddress
    if (!isNativeSettlementDeposit && !inboundAddress) {
      throw new Error('Refused to sign swap: missing inbound vault address.')
    }

    let resolvedRouter: string | undefined
    if (isV3EvmChain(sourceAsset.chain)) {
      if (!EVM_ADDRESS_RE.test(inboundAddress) || inboundAddress.toLowerCase() === ZERO_ADDRESS) {
        throw new Error('Refused to sign EVM swap: invalid inbound vault address.')
      }
      const router = execution.delivery?.router?.trim() || route.approvalSpender?.trim() || ''
      if (!EVM_ADDRESS_RE.test(router) || router.toLowerCase() === ZERO_ADDRESS) {
        throw new Error('Refused to sign EVM swap: invalid or missing router address.')
      }
      if (expectedApprovalSpender && router.toLowerCase() !== expectedApprovalSpender.trim().toLowerCase()) {
        throw new Error('Refused to sign EVM swap: committed router does not match approved spender.')
      }
      resolvedRouter = router
    }

    const effectiveSellAmountBase = requestedSellAmount
      .shiftedBy(sourceDecimal)
      .integerValue(BigNumber.ROUND_FLOOR)
      .toFixed(0)

    return {
      provider: upperProvider,
      method: 'thorchain_deposit',
      execution,
      targetAsset,
      expectedDestination,
      requiredMinBuyAmount,
      effectiveSellAmount: requestedSellAmount,
      effectiveSellAmountBase,
      sourceV3AssetId: expectedSellId,
      router: resolvedRouter,
      expirySeconds
    }
  }

  if (execution.method === 'transfer') {
    const depositAddress = execution.depositAddress?.trim()
    if (!depositAddress) {
      throw new Error('Refused to sign swap: missing transfer deposit address.')
    }
    if (
      isV3EvmChain(sourceAsset.chain) &&
      (!EVM_ADDRESS_RE.test(depositAddress) || depositAddress.toLowerCase() === ZERO_ADDRESS)
    ) {
      throw new Error('Refused to sign swap: invalid EVM deposit address.')
    }

    const isMemoless = upperProvider === 'THORCHAIN_MEMOLESS'

    // Authoritative transfer amount resolution:
    // - Memoless: MUST have explicit `execution.amount` with precision <= min(sourceDecimal, 8)
    //   (no chain rounding AND no THORChain 1e8 Bifrost observation rounding).
    // - Non-memoless (NEAR): prefer `execution.amount`, otherwise `route.sellAmount` (never silently
    //   overpay `requestedSellAmount` when `commit.sellAmount` specifies a smaller deposit).
    let effectiveSellAmount = requestedSellAmount
    const rawExecAmount = execution.amount?.trim() ?? ''
    const hasRouteSellAmount =
      route.sellAmount !== null && route.sellAmount !== undefined && String(route.sellAmount).trim() !== ''
    const parsedRouteSellAmount = hasRouteSellAmount ? parsePositiveDecimal(route.sellAmount) : null
    if (hasRouteSellAmount) {
      if (!parsedRouteSellAmount) {
        throw new Error('Refused to sign swap: invalid commit sellAmount.')
      }
      if (parsedRouteSellAmount.gt(requestedSellAmount)) {
        throw new Error('Refused to sign swap: committed sellAmount exceeds your approved swap amount.')
      }
    }

    if (isMemoless && !rawExecAmount) {
      throw new Error('Refused to sign memoless swap: committed route is missing exact reference-encoded amount.')
    }

    if (rawExecAmount) {
      const commitAmount = parsePositiveDecimal(rawExecAmount)
      if (!commitAmount) {
        throw new Error('Refused to sign swap: invalid transfer amount in committed route.')
      }
      if (commitAmount.gt(requestedSellAmount)) {
        throw new Error('Refused to sign swap: committed transfer amount exceeds your approved swap amount.')
      }
      if (parsedRouteSellAmount && commitAmount.gt(parsedRouteSellAmount)) {
        throw new Error('Refused to sign swap: execution amount exceeds committed sellAmount.')
      }
      if (isMemoless) {
        const maxMemolessDecimals = Math.min(sourceDecimal, 8)
        if ((commitAmount.decimalPlaces() ?? 0) > maxMemolessDecimals) {
          throw new Error(
            `Refused to sign memoless swap: committed amount precision exceeds ${maxMemolessDecimals} decimals.`
          )
        }
      }
      effectiveSellAmount = commitAmount
    } else if (parsedRouteSellAmount) {
      effectiveSellAmount = parsedRouteSellAmount
    }

    const effectiveSellAmountBase = effectiveSellAmount
      .shiftedBy(sourceDecimal)
      .integerValue(BigNumber.ROUND_FLOOR)
      .toFixed(0)

    const effectiveSellAmount1e8 = isMemoless
      ? effectiveSellAmount.shiftedBy(8).integerValue(BigNumber.ROUND_FLOOR).toFixed(0)
      : undefined

    // Fail-closed attachment validation
    let destinationTag: number | undefined
    if (execution.attachment) {
      if (isMemoless) {
        throw new Error('Refused to sign memoless swap: unexpected attachment on amount-encoded memoless route.')
      }
      if (sourceAsset.chain === XRPChain) {
        if (execution.attachment.type !== 'destination_tag') {
          throw new Error(`Refused to sign XRP swap: unsupported attachment type "${execution.attachment.type}".`)
        }
        const parsedTag = parseXrpDestinationTag(execution.attachment.value)
        if (parsedTag === null) {
          throw new Error('Refused to sign XRP swap: destination tag is invalid or out of uint32 range.')
        }
        destinationTag = parsedTag
      } else if (execution.attachment.type === 'text') {
        if (isV3EvmChain(sourceAsset.chain) && sourceAsset.type === AssetType.TOKEN) {
          throw new Error(
            'Refused to sign ERC-20 transfer swap: ERC-20 transfers cannot carry a required text memo attachment.'
          )
        }
        const memoVal = execution.attachment.value?.trim() ?? ''
        if (!memoVal) {
          throw new Error('Refused to sign swap: empty text attachment on transfer route.')
        }
        if (swapMemoHasAffiliate(memoVal)) {
          throw new Error('Refused to sign swap: unexpected affiliate fee in transfer memo.')
        }
        const oMemoDest = parseSwapMemoDestination(memoVal)
        if (O.isSome(oMemoDest)) {
          if (swapMemoHasDexAggregatorTail(memoVal)) {
            throw new Error('Refused to sign swap: unexpected DEX aggregator parameters in transfer memo.')
          }
          if (!swapDestinationMatches(oMemoDest.value, expectedDestination)) {
            throw new Error('Refused to sign swap: transfer memo destination does not match your recipient address.')
          }
        }
      } else {
        throw new Error(
          `Refused to sign swap: unsupported transfer attachment type "${execution.attachment.type}" on ${sourceAsset.chain}.`
        )
      }
    }

    return {
      provider: upperProvider,
      method: 'transfer',
      execution,
      targetAsset,
      expectedDestination,
      requiredMinBuyAmount,
      effectiveSellAmount,
      effectiveSellAmountBase,
      effectiveSellAmount1e8,
      sourceV3AssetId: expectedSellId,
      expectedMemolessReference: isMemoless
        ? route.meta?.thorchain?.memoless?.reference?.trim() || undefined
        : undefined,
      destinationTag
    }
  }

  throw new Error(`Unsupported v3 execution method: ${execution.method}`)
}
