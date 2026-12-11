import { XRPChain } from '@xchainjs/xchain-ripple'
import { AnyAsset, AssetType, Chain, getContractAddressFromAsset, TokenAsset } from '@xchainjs/xchain-util'
import BigNumber from 'bignumber.js'
import { option as O } from 'fp-ts'

import { parseSwapMemoDestination, swapDestinationMatches } from '../../helpers/memoHelper'
import { CHAIN_TO_V3_CHAIN_ID, isV3EvmChain } from './tokens'
import type { V3Execution, V3Route } from './types'

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const HEX_DATA_RE = /^0x[0-9a-fA-F]*$/
const STRICT_UINT_RE = /^(0x[0-9a-fA-F]+|\d+)$/
const MAX_UINT32 = 4294967295
const ZERO_BIGINT = BigInt(0)
const MIN_EVM_GAS_LIMIT = BigInt(21_000)
const MAX_EVM_GAS_LIMIT = BigInt(5_000_000)

/**
 * Dangerous 4-byte ERC-20 / Permit function selectors that must NEVER appear on a
 * server-supplied `signed_transaction` calldata payload (`transfer`, `approve`,
 * `transferFrom`, `increaseAllowance`, `permit`).
 */
const FORBIDDEN_EVM_SELECTORS = new Set([
  '0xa9059cbb', // transfer(address,uint256)
  '0x095ea7b3', // approve(address,uint256)
  '0x23b872dd', // transferFrom(address,address,uint256)
  '0x39509351', // increaseAllowance(address,uint256)
  '0xd505accf' // permit(...)
])

const SWAP_MEMO_FUNCTIONS = new Set(['=', 'swap', 's'])

export type ValidateCommittedV3SwapParams = {
  provider: string
  route: V3Route
  sourceAsset: AnyAsset
  sourceDecimal: number
  sender: string
  expectedDestination: string
  requestedSellAmount: BigNumber // human decimal amount (e.g. 0.5 ETH)
  quotedExpectedBuyAmount: BigNumber // human decimal amount shown to user before commit
  previewMinBuyAmount?: BigNumber // minBuyAmount from /v3/preview (commit must not downgrade it)
  expectedApprovalSpender?: string // consensus / previewed approval spender if applicable
  slipTolerancePercent: number // e.g. 3 for 3%
  nowMs?: number
}

export type ValidatedV3Execution = {
  method: 'thorchain_deposit' | 'transfer' | 'signed_transaction'
  execution: V3Execution
  /** Validated sell amount (human decimal); for transfer/memoless routes may be <= requestedSellAmount. */
  effectiveSellAmount: BigNumber
  /** Validated base-unit integer string for transfer/deposit amount (exact BigNumber scaling). */
  effectiveSellAmountBase: string
  /** Validated router address for EVM `thorchain_deposit`. */
  router?: string
  /** Validated XRP uint32 destinationTag for XRP `transfer`. */
  destinationTag?: number
  /** Normalized base-10 wei string for EVM `signed_transaction`. */
  valueWei?: string
  /** Normalized base-10 capped gas limit string for EVM `signed_transaction`. */
  gasLimit?: string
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

const parseStrictNonNegativeBigInt = (value: string | null | undefined): bigint | null => {
  if (value === null || value === undefined || value === '') return ZERO_BIGINT
  const trimmed = value.trim()
  if (!STRICT_UINT_RE.test(trimmed)) return null
  try {
    const parsed = BigInt(trimmed)
    return parsed >= ZERO_BIGINT ? parsed : null
  } catch {
    return null
  }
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
  return null
}

/**
 * Security-critical pre-sign validation for a committed THORChain Swap API v3 route.
 *
 * Refuses to sign if:
 * 1. Route or deposit expiry has elapsed or is unparseable.
 * 2. Any affiliate fee > 0 (or unparseable) is present in `route.fees` or swap memo.
 * 3. Committed `expectedBuyAmount` worsened past user's slippage tolerance or
 *    `minBuyAmount` was downgraded below `/v3/preview`.
 * 4. Execution method violates provider binding (e.g. downgrading THORCHAIN/MAYACHAIN to `transfer`)
 *    or targets a different chain than `sourceAsset.chain` (failing closed when missing on
 *    `signed_transaction` / `THORCHAIN_MEMOLESS`).
 * 5. `thorchain_deposit` spoofs `execution.protocol`, omits valid vault/router, redirects swap
 *    memo destination, or appends DEX-aggregator trailing fields (`parts[6+]`).
 * 6. `transfer` inflates amount above user-approved amount, omits amount on `THORCHAIN_MEMOLESS`,
 *    truncates/rounds sub-unit dust on memoless references, or carries an invalid XRP destinationTag.
 * 7. EVM `signed_transaction` has `transactions.length !== 1`, targets zero or source ERC-20
 *    contract, uses forbidden ERC-20/Permit selectors, mismatches `from`, has invalid hex/gas,
 *    or attaches unexpected native ETH value.
 */
export const validateCommittedV3Swap = ({
  provider,
  route,
  sourceAsset,
  sourceDecimal,
  sender,
  expectedDestination,
  requestedSellAmount,
  quotedExpectedBuyAmount,
  previewMinBuyAmount,
  expectedApprovalSpender,
  slipTolerancePercent,
  nowMs = Date.now()
}: ValidateCommittedV3SwapParams): ValidatedV3Execution => {
  const upperProvider = provider.trim().toUpperCase()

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

  // 2. Zero-affiliate fee guard (fail closed on unparseable or > 0 affiliate fees)
  for (const fee of route.fees ?? []) {
    if (fee.type?.toLowerCase() === 'affiliate') {
      const feeAmount = tryParseBigNumber(fee.amount ?? '0')
      if (!feeAmount || feeAmount.gt(0)) {
        throw new Error('Refused to sign swap: unexpected affiliate fee in committed route.')
      }
    }
  }

  // 3. Output / slippage drift & minBuyAmount floor guard
  const committedExpectedBuy = parsePositiveDecimal(route.expectedBuyAmount)
  if (!committedExpectedBuy) {
    throw new Error('Refused to sign swap: committed route is missing a positive expected output amount.')
  }
  if (quotedExpectedBuyAmount.isFinite() && quotedExpectedBuyAmount.gt(0)) {
    const safeSlip = Math.max(0, Math.min(slipTolerancePercent, 50))
    const minAcceptable = quotedExpectedBuyAmount.multipliedBy(new BigNumber(1).minus(new BigNumber(safeSlip).div(100)))
    if (committedExpectedBuy.lt(minAcceptable)) {
      throw new Error('Committed swap rate worsened beyond your slippage tolerance. Please re-quote.')
    }
  }
  if (previewMinBuyAmount && previewMinBuyAmount.isFinite() && previewMinBuyAmount.gt(0)) {
    const committedMinBuy = parsePositiveDecimal(route.minBuyAmount)
    if (committedMinBuy && committedMinBuy.lt(previewMinBuyAmount)) {
      throw new Error('Committed minimum output dropped below previewed minimum. Please re-quote.')
    }
  }

  // 4. Execution presence, provider-method binding, and chain binding
  const execution = route.execution
  if (!execution) {
    throw new Error('Refused to sign swap: committed route contains no execution instructions.')
  }

  const allowedMethods = allowedMethodsForProvider(upperProvider)
  if (allowedMethods && !allowedMethods.has(execution.method)) {
    throw new Error(
      `Refused to sign swap: execution method "${execution.method}" is not allowed for provider ${upperProvider}.`
    )
  }

  const requireChainField = execution.method === 'signed_transaction' || upperProvider === 'THORCHAIN_MEMOLESS'
  if (!executionChainMatchesSource(execution.chain, sourceAsset.chain, requireChainField)) {
    throw new Error(
      `Refused to sign swap: execution chain (${execution.chain ?? 'missing'}) does not match source chain (${sourceAsset.chain}).`
    )
  }

  if (execution.method === 'thorchain_deposit') {
    // Prevent execution.protocol spoofing (e.g. MAYACHAIN on a THORCHAIN route downgrading MsgDeposit to MsgSend)
    if (execution.protocol && execution.protocol.trim().length > 0) {
      const execProto = execution.protocol.trim().toUpperCase()
      const expectedProto = upperProvider.startsWith('MAYACHAIN') ? 'MAYACHAIN' : 'THORCHAIN'
      if (execProto !== expectedProto) {
        throw new Error(
          `Refused to sign swap: execution protocol (${execProto}) does not match selected protocol (${expectedProto}).`
        )
      }
    }

    if (execution.expiry !== null && execution.expiry !== undefined && execution.expiry !== '') {
      const expiryMs = parseExpiryMs(execution.expiry)
      if (expiryMs === null) {
        throw new Error('Refused to sign swap: invalid deposit expiry timestamp.')
      }
      if (nowMs > expiryMs) {
        throw new Error('Swap deposit memo expired before signing. Please refresh the quote.')
      }
    }

    const memo = execution.memo?.trim() ?? ''
    if (!memo) {
      throw new Error('Refused to sign swap: missing THORChain deposit memo.')
    }
    if (swapMemoHasAffiliate(memo)) {
      throw new Error('Refused to sign swap: unexpected affiliate fee in swap memo.')
    }
    if (swapMemoHasDexAggregatorTail(memo)) {
      throw new Error('Refused to sign swap: unexpected DEX aggregator parameters in swap memo.')
    }

    const oMemoDest = parseSwapMemoDestination(memo)
    if (O.isNone(oMemoDest) || !swapDestinationMatches(oMemoDest.value, expectedDestination)) {
      throw new Error('Refused to sign swap: swap memo destination does not match your recipient address.')
    }

    const inboundAddress = execution.inboundAddress?.trim() ?? ''
    const isNativeSettlementDeposit =
      ((upperProvider.startsWith('THORCHAIN') && sourceAsset.chain === 'THOR') ||
        (upperProvider.startsWith('MAYACHAIN') && sourceAsset.chain === 'MAYA')) &&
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
      method: 'thorchain_deposit',
      execution,
      effectiveSellAmount: requestedSellAmount,
      effectiveSellAmountBase,
      router: resolvedRouter
    }
  }

  if (execution.method === 'transfer') {
    const depositAddress = execution.depositAddress?.trim()
    if (!depositAddress) {
      throw new Error('Refused to sign swap: missing transfer deposit address.')
    }
    if (isV3EvmChain(sourceAsset.chain) && (!EVM_ADDRESS_RE.test(depositAddress) || depositAddress.toLowerCase() === ZERO_ADDRESS)) {
      throw new Error('Refused to sign swap: invalid EVM deposit address.')
    }

    // Never allow server to increase spend amount; for THORCHAIN_MEMOLESS require exact amount
    // with no sub-unit precision overflow (corrupting the memoless reference suffix loses funds).
    let effectiveSellAmount = requestedSellAmount
    const rawAmount = execution.amount?.trim() ?? ''
    if (upperProvider === 'THORCHAIN_MEMOLESS' && !rawAmount) {
      throw new Error('Refused to sign memoless swap: committed route is missing exact reference-encoded amount.')
    }
    if (rawAmount) {
      const commitAmount = parsePositiveDecimal(rawAmount)
      if (!commitAmount) {
        throw new Error('Refused to sign swap: invalid transfer amount in committed route.')
      }
      if (commitAmount.gt(requestedSellAmount)) {
        throw new Error('Refused to sign swap: committed transfer amount exceeds your approved swap amount.')
      }
      if (upperProvider === 'THORCHAIN_MEMOLESS' && (commitAmount.decimalPlaces() ?? 0) > sourceDecimal) {
        throw new Error('Refused to sign memoless swap: committed amount precision exceeds chain decimals.')
      }
      effectiveSellAmount = commitAmount
    }

    const effectiveSellAmountBase = effectiveSellAmount
      .shiftedBy(sourceDecimal)
      .integerValue(BigNumber.ROUND_FLOOR)
      .toFixed(0)

    // Validate optional memo / XRP destination tag
    let destinationTag: number | undefined
    if (execution.attachment) {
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
        const memoVal = execution.attachment.value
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
      }
    }

    return {
      method: 'transfer',
      execution,
      effectiveSellAmount,
      effectiveSellAmountBase,
      destinationTag
    }
  }

  if (execution.method === 'signed_transaction') {
    const txs = execution.transactions ?? []
    if (txs.length !== 1) {
      throw new Error(`Refused to sign swap: expected exactly 1 signable transaction, received ${txs.length}.`)
    }
    const primaryTx = txs[0]

    if (primaryTx.kind === 'evm') {
      if (!isV3EvmChain(sourceAsset.chain)) {
        throw new Error(`Refused to sign swap: EVM transaction returned for non-EVM chain ${sourceAsset.chain}.`)
      }
      const to = primaryTx.to?.trim() ?? ''
      if (!EVM_ADDRESS_RE.test(to) || to.toLowerCase() === ZERO_ADDRESS) {
        throw new Error('Refused to sign EVM swap: invalid target contract address.')
      }
      if (primaryTx.from && primaryTx.from.trim().toLowerCase() !== sender.trim().toLowerCase()) {
        throw new Error('Refused to sign EVM swap: transaction sender does not match your wallet address.')
      }
      const data = primaryTx.data?.trim() ?? '0x'
      if (!HEX_DATA_RE.test(data) || data.length % 2 !== 0) {
        throw new Error('Refused to sign EVM swap: malformed transaction calldata.')
      }

      // Block direct ERC-20 drain / approval hijacking via raw calldata
      if (data.length >= 10) {
        const selector = data.slice(0, 10).toLowerCase()
        if (FORBIDDEN_EVM_SELECTORS.has(selector)) {
          throw new Error(`Refused to sign EVM swap: forbidden ERC-20/permit calldata selector ${selector}.`)
        }
      }
      if (sourceAsset.type === AssetType.TOKEN) {
        const tokenContract = getContractAddressFromAsset(sourceAsset as TokenAsset)
        const normalizedContract = tokenContract.startsWith('0x') ? tokenContract.toLowerCase() : `0x${tokenContract.toLowerCase()}`
        if (to.toLowerCase() === normalizedContract) {
          throw new Error('Refused to sign ERC-20 swap: transaction target cannot be the token contract itself.')
        }
      }

      const txValueWei = parseStrictNonNegativeBigInt(primaryTx.value)
      if (txValueWei === null) {
        throw new Error('Refused to sign EVM swap: invalid native transaction value.')
      }
      if (sourceAsset.type === AssetType.NATIVE) {
        const requestedBase = requestedSellAmount
          .shiftedBy(sourceDecimal)
          .integerValue(BigNumber.ROUND_FLOOR)
          .toFixed(0)
        const maxWei = BigInt(requestedBase)
        if (txValueWei > maxWei) {
          throw new Error('Refused to sign EVM swap: transaction value exceeds your approved swap amount.')
        }
      } else if (txValueWei > ZERO_BIGINT) {
        throw new Error('Refused to sign ERC-20 swap: unexpected non-zero native ETH/gas value attached to token swap.')
      }

      let normalizedGasLimit: string | undefined
      if (primaryTx.gas !== null && primaryTx.gas !== undefined && primaryTx.gas.trim() !== '') {
        const parsedGas = parseStrictNonNegativeBigInt(primaryTx.gas)
        if (parsedGas === null || parsedGas < MIN_EVM_GAS_LIMIT || parsedGas > MAX_EVM_GAS_LIMIT) {
          throw new Error('Refused to sign EVM swap: transaction gas limit is invalid or exceeds safety ceiling.')
        }
        normalizedGasLimit = parsedGas.toString(10)
      }

      const effectiveSellAmountBase = requestedSellAmount
        .shiftedBy(sourceDecimal)
        .integerValue(BigNumber.ROUND_FLOOR)
        .toFixed(0)

      return {
        method: 'signed_transaction',
        execution,
        effectiveSellAmount: requestedSellAmount,
        effectiveSellAmountBase,
        valueWei: txValueWei.toString(10),
        gasLimit: normalizedGasLimit
      }
    }

    throw new Error(`Unsupported v3 signed_transaction kind "${primaryTx.kind}" for ${sourceAsset.chain}.`)
  }

  throw new Error(`Unsupported v3 execution method: ${execution.method}`)
}
