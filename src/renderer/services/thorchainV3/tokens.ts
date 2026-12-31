import type { Protocol } from '@xchainjs/xchain-aggregator/lib/types'
import { ARBChain } from '@xchainjs/xchain-arbitrum'
import { AVAXChain } from '@xchainjs/xchain-avax'
import { BASEChain } from '@xchainjs/xchain-base'
import { BCHChain } from '@xchainjs/xchain-bitcoincash'
import { BSCChain } from '@xchainjs/xchain-bsc'
import { ETHChain } from '@xchainjs/xchain-ethereum'
import { NEARChain } from '@xchainjs/xchain-near'
import { XRPChain } from '@xchainjs/xchain-ripple'
import { SOLChain } from '@xchainjs/xchain-solana'
import { TRONChain } from '@xchainjs/xchain-tron'
import {
  AnyAsset,
  AssetType,
  Chain,
  isSecuredAsset,
  isSynthAsset,
  isTradeAsset
} from '@xchainjs/xchain-util'

import {
  BTCChain,
  DASHChain,
  DOGEChain,
  GAIAChain,
  LTCChain,
  MAYAChain,
  THORChain,
  ZECChain
} from '../../../shared/utils/chainIds'
import type { V3UnifiedToken } from './types'

/**
 * THORChain Swap API v3 chainId ↔ Desktop Chain mapping.
 * Matches Android `USwapProvider.chainIdBlockchainTypes` and iOS `USwapProvider`.
 */
export const V3_CHAIN_ID_TO_CHAIN: Readonly<Record<string, Chain>> = {
  '1': ETHChain,
  '56': BSCChain,
  '43114': AVAXChain,
  '42161': ARBChain,
  '8453': BASEChain,
  bitcoin: BTCChain,
  bitcoincash: BCHChain,
  litecoin: LTCChain,
  dogecoin: DOGEChain,
  dash: DASHChain,
  zcash: ZECChain,
  'thorchain-1': THORChain,
  'mayachain-mainnet-v1': MAYAChain,
  'cosmoshub-4': GAIAChain,
  ripple: XRPChain,
  solana: SOLChain,
  '728126428': TRONChain,
  near: NEARChain
}

export const CHAIN_TO_V3_CHAIN_ID: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(V3_CHAIN_ID_TO_CHAIN).map(([id, chain]) => [chain, id])
)

/**
 * Canonical THORChain / Swap API v3 chain prefix for each Desktop Chain.
 */
const CHAIN_TO_V3_PREFIX: Readonly<Record<string, string>> = {
  [THORChain]: 'THOR',
  [MAYAChain]: 'MAYA',
  [BTCChain]: 'BTC',
  [BCHChain]: 'BCH',
  [LTCChain]: 'LTC',
  [DOGEChain]: 'DOGE',
  [DASHChain]: 'DASH',
  [ZECChain]: 'ZEC',
  [ETHChain]: 'ETH',
  [BSCChain]: 'BSC',
  [AVAXChain]: 'AVAX',
  [ARBChain]: 'ARB',
  [BASEChain]: 'BASE',
  [GAIAChain]: 'GAIA',
  [XRPChain]: 'XRP',
  [SOLChain]: 'SOL',
  [TRONChain]: 'TRON',
  [NEARChain]: 'NEAR'
}

const EVM_CHAINS = new Set<Chain>([ETHChain, BSCChain, AVAXChain, ARBChain, BASEChain])

export const isV3EvmChain = (chain: Chain): boolean => EVM_CHAINS.has(chain)

/**
 * Whether an asset can be quoted via THORChain Swap API v3.
 * Trade, Synth, and Secured assets stay on direct node quoting (`thorchainQuery`/`mayachainQuery`).
 */
export const isV3QuotableAsset = (asset: AnyAsset): boolean => {
  if (isTradeAsset(asset) || isSynthAsset(asset) || isSecuredAsset(asset)) return false
  if (asset.type !== AssetType.NATIVE && asset.type !== AssetType.TOKEN) return false
  return Boolean(CHAIN_TO_V3_PREFIX[asset.chain])
}

/**
 * Converts a Desktop `AnyAsset` into the canonical THORChain Swap API v3 asset identifier
 * (e.g. `BTC.BTC`, `ETH.ETH`, `ETH.USDC-0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`,
 * `SOL.SOL`, `GAIA.ATOM`, `TRON.TRX`, `XRP.XRP`, `ZEC.ZEC`, `THOR.RUNE`, `MAYA.CACAO`).
 *
 * Case sensitivity matters for Base58 mints/contracts on Solana & TRON, so token
 * suffixes are preserved rather than blindly uppercased.
 */
export const assetToV3Identifier = (asset: AnyAsset): string | null => {
  if (!isV3QuotableAsset(asset)) return null
  const prefix = CHAIN_TO_V3_PREFIX[asset.chain]
  if (!prefix) return null

  if (asset.type === AssetType.NATIVE) {
    return `${prefix}.${asset.ticker.toUpperCase()}`
  }

  // Token asset: symbol is `<TICKER>-<CONTRACT>`
  const dashIdx = asset.symbol.indexOf('-')
  if (dashIdx <= 0) {
    return `${prefix}.${asset.symbol}`
  }
  const ticker = asset.symbol.slice(0, dashIdx).toUpperCase()
  const contract = asset.symbol.slice(dashIdx + 1)
  if (!contract) return `${prefix}.${ticker}`
  // EVM addresses are case-insensitive; preserve exact case for Base58 (SOL/TRON)
  const normalizedContract = isV3EvmChain(asset.chain) ? contract.toLowerCase() : contract
  return `${prefix}.${ticker}-${normalizedContract}`
}

/**
 * Whether a Desktop protocol is served by THORChain Swap API v3 (`api.thorchain.org/v3`).
 * Chainflip is not a v3 provider and is queried directly alongside v3 when enabled.
 */
export const isV3MappedProtocol = (protocol: Protocol): boolean =>
  protocol === 'Thorchain' || protocol === 'Mayachain' || protocol === 'OneClick'

/**
 * Maps Desktop enabled swap protocols to valid THORChain Swap API v3 provider identifiers
 * (verified against live `GET https://api.thorchain.org/v3/providers`).
 */
export const protocolsToV3Providers = (protocols: readonly Protocol[]): string[] => {
  const out = new Set<string>()
  for (const p of protocols) {
    switch (p) {
      case 'Thorchain':
        out.add('THORCHAIN')
        out.add('THORCHAIN_MEMOLESS')
        break
      case 'Mayachain':
        out.add('MAYACHAIN')
        break
      case 'OneClick':
        out.add('NEAR')
        break
      case 'Chainflip':
        // Not a v3 provider — handled in parallel via direct zero-affiliate aggregator
        break
    }
  }
  return Array.from(out)
}

/**
 * Exact set of THORChain Swap API v3 providers supported and audited for execution
 * in Thwallet Desktop. Any provider outside this allowlist must be rejected fail-closed.
 */
export const SUPPORTED_V3_PROVIDERS: ReadonlySet<string> = new Set([
  'THORCHAIN',
  'THORCHAIN_MEMOLESS',
  'MAYACHAIN',
  'NEAR'
])

/**
 * Compares a server-returned v3 asset identifier against a locally computed canonical
 * identifier (`assetToV3Identifier`). Case-insensitive for chain/ticker and EVM hex
 * contract addresses; exact-case for Base58 contracts (Solana SPL / TRON TRC-20).
 */
export const v3AssetIdentifiersMatch = (returned: string, expected: string, chain: Chain): boolean => {
  const left = returned.trim()
  const right = expected.trim()
  if (!left || !right) return false
  if (isV3EvmChain(chain)) {
    return left.toLowerCase() === right.toLowerCase()
  }
  const splitAsset = (id: string) => {
    const dot = id.indexOf('.')
    if (dot <= 0) return null
    const chainPart = id.slice(0, dot).toUpperCase()
    const rest = id.slice(dot + 1)
    const dash = rest.indexOf('-')
    if (dash < 0) return { chainPart, ticker: rest.toUpperCase(), contract: '' }
    return { chainPart, ticker: rest.slice(0, dash).toUpperCase(), contract: rest.slice(dash + 1) }
  }
  const l = splitAsset(left)
  const r = splitAsset(right)
  if (!l || !r) return false
  if (l.chainPart !== r.chainPart || l.ticker !== r.ticker) return false
  // Preserve Base58 case sensitivity for non-EVM token contracts (e.g. SOL / TRON)
  return l.contract === r.contract
}

/**
 * Maps a THORChain Swap API v3 provider identifier back to Desktop's `Protocol`
 * union so existing route cards, icons, and decentralization ratings stay seamless.
 *
 * Security: fail closed (`null`) for any unrecognized provider instead of silently
 * mapping it onto `'Thorchain'`.
 */
export const v3ProviderToProtocol = (provider: string): Protocol | null => {
  const upper = provider.trim().toUpperCase()
  if (upper === 'THORCHAIN' || upper === 'THORCHAIN_MEMOLESS') return 'Thorchain'
  if (upper === 'MAYACHAIN') return 'Mayachain'
  if (upper === 'CHAINFLIP') return 'Chainflip'
  if (upper === 'NEAR') return 'OneClick'
  return null
}

/**
 * Chains where `/v3/preview` should receive `sourceAddress` so the server can
 * build contract-call transactions or perform source-account checks.
 * Matches Android `USwapProvider.consumesServerBuiltTx`.
 */
export const v3NeedsSourceAddress = (chain: Chain, provider: string): boolean => {
  const upper = provider.trim().toUpperCase()
  if (upper === 'THORCHAIN_MEMOLESS') return false
  return isV3EvmChain(chain) || chain === TRONChain || chain === SOLChain
}

const NATIVE_V3_IDENTIFIER_BY_CHAIN: Readonly<Partial<Record<Chain, string>>> = {
  [THORChain]: 'THOR.RUNE',
  [MAYAChain]: 'MAYA.CACAO',
  [GAIAChain]: 'GAIA.ATOM'
}

/**
 * Validates and normalizes the optional `chain` query parameter for `GET /v3/tokens/all`.
 * The server accepts ONE chain code or chainId per request and rejects comma-separated
 * lists (e.g. `"ETH,BSC"`) with HTTP 400, so invalid filters fail fast client-side.
 */
export const normalizeV3ChainFilter = (chain?: string | null): string | undefined => {
  if (chain == null) return undefined
  const trimmed = chain.trim()
  if (!trimmed) return undefined
  if (trimmed.includes(',') || /\s/.test(trimmed)) {
    throw new Error(`GET /v3/tokens/all accepts a single chain code or chainId per request (got "${trimmed}")`)
  }
  return trimmed
}

export const chainToV3Filter = (chain: Chain): string | undefined => CHAIN_TO_V3_CHAIN_ID[chain]

/**
 * Matches a unified token entry strictly by contract/mint **address** (never by ticker,
 * per THORChain Swap API v3 outside-token safety guidance). Case-insensitive on EVM hex
 * addresses; exact Base58 case on Solana and TRON.
 */
export const findV3TokenByAddress = (
  tokens: readonly V3UnifiedToken[],
  chain: Chain,
  address: string
): V3UnifiedToken | undefined => {
  const targetChainId = CHAIN_TO_V3_CHAIN_ID[chain]
  const trimmedAddress = address.trim()
  if (!targetChainId || !trimmedAddress) return undefined
  const evm = isV3EvmChain(chain)
  const needle = evm ? trimmedAddress.toLowerCase() : trimmedAddress

  return tokens.find((entry) => {
    if (entry.chainId.trim().toLowerCase() !== targetChainId.toLowerCase()) return false
    const candidate = entry.address?.trim() ?? ''
    if (!candidate) return false
    return evm ? candidate.toLowerCase() === needle : candidate === needle
  })
}

/**
 * Finds the native coin entry for a chain in `/v3/tokens/all`.
 * Multi-asset address-less Cosmos/THOR/Maya chains match their canonical settlement coin
 * (`THOR.RUNE`, `MAYA.CACAO`, `GAIA.ATOM`) rather than returning an arbitrary address-less token.
 */
export const findV3NativeToken = (
  tokens: readonly V3UnifiedToken[],
  chain: Chain
): V3UnifiedToken | undefined => {
  const targetChainId = CHAIN_TO_V3_CHAIN_ID[chain]
  if (!targetChainId) return undefined
  const requiredIdentifier = NATIVE_V3_IDENTIFIER_BY_CHAIN[chain]

  return tokens.find((entry) => {
    if (entry.chainId.trim().toLowerCase() !== targetChainId.toLowerCase()) return false
    if (entry.address && entry.address.trim().length > 0) return false
    if (requiredIdentifier) {
      return entry.identifier.trim().toUpperCase() === requiredIdentifier
    }
    return true
  })
}

/**
 * Resolves a Desktop `AnyAsset` to its matching `/v3/tokens/all` entry strictly by native chain
 * or contract/mint address (never by ticker alone).
 */
export const matchV3UnifiedToken = (
  tokens: readonly V3UnifiedToken[],
  asset: AnyAsset
): V3UnifiedToken | undefined => {
  if (!isV3QuotableAsset(asset)) return undefined
  if (asset.type === AssetType.NATIVE) {
    return findV3NativeToken(tokens, asset.chain)
  }
  const dashIdx = asset.symbol.indexOf('-')
  if (dashIdx <= 0) return undefined
  const contract = asset.symbol.slice(dashIdx + 1).trim()
  if (!contract) return undefined
  return findV3TokenByAddress(tokens, asset.chain, contract)
}
