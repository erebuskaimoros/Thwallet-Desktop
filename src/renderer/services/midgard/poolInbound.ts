import { ARBChain } from '@xchainjs/xchain-arbitrum'
import { AVAXChain } from '@xchainjs/xchain-avax'
import { BASEChain } from '@xchainjs/xchain-base'
import { BSCChain } from '@xchainjs/xchain-bsc'
import { ETHChain } from '@xchainjs/xchain-ethereum'
import { Chain } from '@xchainjs/xchain-util'
import { option as O } from 'fp-ts'

import { PoolAddress } from './midgardTypes'

const CASE_INSENSITIVE_EVM_CHAINS: ReadonlySet<Chain> = new Set([
  ETHChain,
  BSCChain,
  AVAXChain,
  ARBChain,
  BASEChain
])

/**
 * Chain-aware address equality for vault/router consensus checks.
 * Only EVM chains (EIP-55 hex) are compared case-insensitively; Base58 chains
 * (Solana, XRP, TRON, legacy UTXO) and canonical Bech32 addresses are compared
 * strictly case-sensitively so a case mutation on Solana Base58 can never pass.
 */
const sameAddress = (left: string, right: string, chain: Chain): boolean => {
  const l = left.trim()
  const r = right.trim()
  if (CASE_INSENSITIVE_EVM_CHAINS.has(chain)) {
    return l.toLowerCase() === r.toLowerCase()
  }
  return l === r
}

/** Blank router means this chain has none. */
const routerAddress = (router: O.Option<string>): string | undefined => {
  if (O.isNone(router)) return undefined
  const trimmed = router.value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const routersMatch = (left: O.Option<string>, right: O.Option<string>, chain: Chain): boolean => {
  const submitted = routerAddress(left)
  const current = routerAddress(right)
  if (submitted === undefined || current === undefined) return submitted === current
  return sameAddress(submitted, current, chain)
}

/**
 * Compare the address a swap will pay with the fresh inbound row.
 * Vault and router are checked separately. Halt, protocol, and fee fields are ignored:
 * the halt check already ran against the fresh row.
 * Returns null when both addresses match.
 */
export const poolInboundMismatch = (
  submitted: PoolAddress,
  current: O.Option<PoolAddress>,
  chain: Chain
): string | null => {
  if (O.isNone(current)) {
    return `No current ${chain} inbound address. Refresh and try again.`
  }

  const latest = current.value
  const vaultMatches = sameAddress(submitted.address, latest.address, chain)
  const routerMatches = routersMatch(submitted.router, latest.router, chain)
  if (vaultMatches && routerMatches) return null

  const parts: string[] = []
  if (!vaultMatches) {
    parts.push(
      `Vault address ${submitted.address} does not match the current ${chain} vault address (${latest.address})`
    )
  }
  if (!routerMatches) {
    const submittedRouter = routerAddress(submitted.router) ?? 'none'
    const currentRouter = routerAddress(latest.router) ?? 'none'
    parts.push(
      `Router address ${submittedRouter} does not match the current ${chain} router address (${currentRouter})`
    )
  }
  return `${parts.join('. ')}. Refresh and try again.`
}
