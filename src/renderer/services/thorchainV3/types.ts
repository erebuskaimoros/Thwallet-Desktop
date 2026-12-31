import { Network } from '@xchainjs/xchain-client'
import { AnyAsset } from '@xchainjs/xchain-util'

export type V3ProviderContacts = {
  email?: string | null
  telegram?: string | null
  twitter?: string | null
  website?: string | null
}

export type V3Provider = {
  provider: string
  name?: string | null
  count?: number | null
  quotes?: boolean
  supportedChainIds?: string[]
  executionType?: string | null
  splitSwaps?: boolean
  exactOutput?: boolean
  amlPolicy?: string | null
  amlPolicyDescription?: string | null
  contacts?: V3ProviderContacts | null
  suspended?: boolean
}

export type V3Token = {
  chain: string
  chainId: string
  address?: string | null
  identifier: string
  ticker?: string | null
  decimals?: number | null
}

export type V3TokensResponse = {
  tokens: V3Token[]
  supportedChainIds?: string[]
}

export type V3TokenListScope = 'catalog' | 'all'

export type V3TokenSource = 'catalog' | 'lifi' | 'coingecko'

export type V3UnifiedToken = {
  identifier: string
  address?: string | null
  chain: string
  chainId: string
  coingeckoId?: string | null
  decimals?: number | null
  logoURI?: string | null
  name?: string | null
  shortCode?: string | null
  ticker?: string | null
  providers: string[]
  source?: V3TokenSource | string | null
}

export type V3NetworkFee = {
  kind: 'legacy' | 'eip1559' | 'utxo' | 'solana'
  gasPrice?: string
  maxFeePerGas?: string
  maxPriorityFeePerGas?: string
  feeRate?: number
  computeUnitPrice?: number
}

export type V3RateRequest = {
  sellAsset: string
  buyAsset: string
  sellAmount?: string
  buyAmount?: string
  slippage: number
  providers?: string[]
  chainId?: string
  guaranteedOnly?: boolean
  streamingInterval?: number
  streamingQuantity?: number
}

export type V3PreviewRequest = {
  sellAsset: string
  buyAsset: string
  sellAmount?: string
  buyAmount?: string
  slippage: number
  provider: string
  destinationAddress: string
  refundAddress?: string
  sourceAddress?: string
  chainId?: string
  networkFee?: V3NetworkFee
  guaranteedOnly?: boolean
  streamingInterval?: number
  streamingQuantity?: number
  generateQR?: boolean
  destinationMemo?: string
}

export type V3CommitRequest = {
  previewToken: string
  inboundTxHash?: string
}

export type V3SignedRequest = {
  uuid: string
  inboundTxHash: string
}

/**
 * Strict `/v3/track` request schema — ONLY `uuid` and optional `inboundTxHash`.
 * Any extra key causes HTTP 400 on `https://api.thorchain.org/v3/track`.
 */
export type V3TrackRequest = {
  uuid: string
  inboundTxHash?: string
}

export type V3ProviderError = {
  provider?: string | null
  providerId?: string | null
  message?: string | null
  error?: string | null
  errorCode?: string | null
  minimumAmount?: string | number | null
  maximumAmount?: string | number | null
}

export type V3EstimatedTime = {
  total: number
  inbound?: number | null
  swap?: number | null
  outbound?: number | null
}

export type V3Fee = {
  type?: string | null
  protocol?: string | null
  chain?: string | null
  asset?: string | null
  amount?: string | null
}

export type V3Approval = {
  token?: string | null
  spender: string
  amount?: string | null
}

export type V3Attachment = {
  type: 'destination_tag' | 'text' | string
  value: string
}

export type V3SignableTx = {
  kind: 'evm' | 'utxo' | 'solana' | 'cosmos' | 'ripple' | 'tron' | string
  to?: string | null
  from?: string | null
  value?: string | null
  data?: string | null
  gas?: string | null
  gasPrice?: string | null
  maxFeePerGas?: string | null
  maxPriorityFeePerGas?: string | null
  psbt?: string | null
  message?: string | null
  xdr?: string | null
  tx?: unknown
}

export type V3Delivery = {
  kind: 'evm_contract_call' | 'utxo_op_return' | 'cosmos_memo' | string
  router?: string | null
  approval?: V3Approval | null
  shieldedMemoAddress?: string | null
  unsignedTx?: V3SignableTx | null
}

export type V3Execution = {
  method: 'signed_transaction' | 'transfer' | 'thorchain_deposit' | string
  chain?: string | null
  // signed_transaction
  transactions?: V3SignableTx[] | null
  approval?: V3Approval | null
  // transfer
  depositAddress?: string | null
  amount?: string | null
  asset?: string | null
  attachment?: V3Attachment | null
  unsignedTx?: V3SignableTx | null
  // thorchain_deposit
  protocol?: string | null
  inboundAddress?: string | null
  memo?: string | null
  delivery?: V3Delivery | null
  expiry?: string | null
}

export type V3RouteMeta = {
  near?: {
    minSellAmount?: string | number | null
    exactOutput?: boolean | null
  } | null
  thorchain?: {
    slippageBps?: number | null
    totalBps?: number | null
    memoless?: {
      requestedAmount?: string | null
      quotedAmount?: string | null
      maxReduction?: string | null
      reference?: string | null
      registrationHash?: string | null
    } | null
  } | null
}

export type V3Route = {
  sellAsset?: string | null
  buyAsset?: string | null
  expectedBuyAmount?: string | number | null
  minBuyAmount?: string | number | null
  estimatedTime?: V3EstimatedTime | null
  approvalSpender?: string | null
  execution?: V3Execution | null
  uuid?: string | null
  providers?: string[] | null
  sellAmount?: string | number | null
  expectedSellAmount?: string | number | null
  fees?: V3Fee[] | null
  amlPolicy?: string | null
  meta?: V3RouteMeta | null
  previewToken?: string | null
  stubDepositAddress?: string | null
  expiresAt?: number | null
}

export type V3RateResponse = {
  routes?: V3Route[] | null
  providerErrors?: V3ProviderError[] | null
}

export type V3CommitResponse = {
  status: string
  uuid?: string | null
  sellAmount?: string | number | null
  expectedSellAmount?: string | number | null
  expectedBuyAmount?: string | number | null
  minBuyAmount?: string | number | null
  expiresAt?: number | null
  replayed?: boolean
  fees?: V3Fee[] | null
  meta?: V3RouteMeta | null
  execution?: V3Execution | null
}

export type V3SignedResponse = {
  uuid: string
  status: string
  hash?: string | null
}

export type V3TrackLeg = {
  type: string
  status: string
  hash?: string | null
  chainId?: string | null
  fromAsset?: string | null
  fromAmount?: string | null
  fromAddress?: string | null
  toAsset?: string | null
  toAmount?: string | null
  toAddress?: string | null
  meta?: {
    refund?: boolean | null
    pauseReason?: string | null
  } | null
}

export type V3TrackResponse = {
  status: string
  type?: string | null
  hash?: string | null
  chainId?: string | null
  fromAsset?: string | null
  fromAmount?: string | null
  fromAddress?: string | null
  toAsset?: string | null
  toAmount?: string | null
  toAddress?: string | null
  legs?: V3TrackLeg[] | null
  meta?: {
    provider?: string | null
    sellAmountUsd?: string | number | null
    pauseReason?: string | null
  } | null
}

/**
 * Metadata attached to `ExtendedQuoteSwap.v3Meta` when a quote originates from
 * THORChain Swap API v3 (`https://api.thorchain.org/v3`).
 */
export type V3QuoteMeta = {
  provider: string
  sellAssetId: string
  buyAssetId: string
  sellAmount: string
  slippage: number
  streamingInterval?: number
  streamingQuantity?: number
  expectedBuyAmount: string
  minBuyAmount?: string
  approvalSpender?: string
  route: V3Route
  sessionId: string
  sourceAsset: AnyAsset
  targetAsset: AnyAsset
  network: Network
}
