import { Network } from '@xchainjs/xchain-client'
import { assetFromStringEx, AssetType } from '@xchainjs/xchain-util'
import BigNumber from 'bignumber.js'
import { describe, expect, it, vi } from 'vitest'

import {
  assetToV3Identifier,
  buildV3PreviewRequest,
  createThorchainV3TransactionTrackingService,
  DEFAULT_TOKENS_ALL_CACHE_TTL_MS,
  decimalStringToBaseAmount,
  findV3NativeToken,
  findV3TokenByAddress,
  isThorchainV3Enabled,
  isV3QuotableAsset,
  matchV3UnifiedToken,
  memoBuyAssetMatchesTarget,
  mergeV3RouteWithCommit,
  normalizeV3ChainFilter,
  parseMemoTradeLimit,
  parseRetryAfterMs,
  parseXrpDestinationTag,
  protocolsToV3Providers,
  sortV3Routes,
  swapMemoHasAffiliate,
  swapMemoHasDexAggregatorTail,
  ThorchainV3Client,
  V3CommitError,
  v3ProviderToProtocol,
  v3RouteToExtendedQuoteSwap,
  validateCommittedV3Swap,
  validateMemolessPreflightResponse,
  type V3Route,
  type V3UnifiedToken
} from './index'

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  })

describe('services/thorchainV3', () => {
  describe('isThorchainV3Enabled (graceful fallback policy)', () => {
    it('enables v3 only on Mainnet with a non-empty API key', () => {
      expect(isThorchainV3Enabled(Network.Mainnet, 'test-key')).toBe(true)
      expect(isThorchainV3Enabled(Network.Mainnet, '')).toBe(false)
      expect(isThorchainV3Enabled(Network.Mainnet, '   ')).toBe(false)
      expect(isThorchainV3Enabled(Network.Stagenet, 'test-key')).toBe(false)
      expect(isThorchainV3Enabled(Network.Testnet, 'test-key')).toBe(false)
    })
  })

  describe('tokens & provider mapping', () => {
    it('maps native and token assets to canonical v3 identifiers preserving Base58 case', () => {
      expect(assetToV3Identifier(assetFromStringEx('BTC.BTC')!)).toBe('BTC.BTC')
      expect(assetToV3Identifier(assetFromStringEx('THOR.RUNE')!)).toBe('THOR.RUNE')
      expect(assetToV3Identifier(assetFromStringEx('MAYA.CACAO')!)).toBe('MAYA.CACAO')
      expect(assetToV3Identifier(assetFromStringEx('GAIA.ATOM')!)).toBe('GAIA.ATOM')
      expect(assetToV3Identifier(assetFromStringEx('XRP.XRP')!)).toBe('XRP.XRP')
      expect(assetToV3Identifier(assetFromStringEx('ZEC.ZEC')!)).toBe('ZEC.ZEC')
      expect(assetToV3Identifier(assetFromStringEx('ETH.USDC-0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48')!)).toBe(
        'ETH.USDC-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
      )
      expect(assetToV3Identifier(assetFromStringEx('SOL.USDC-EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')!)).toBe(
        'SOL.USDC-EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
      )
      expect(assetToV3Identifier(assetFromStringEx('TRON.USDT-TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t')!)).toBe(
        'TRON.USDT-TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
      )
    })

    it('excludes Trade, Synth, and Secured assets so they stay on direct node quoting', () => {
      const tradeBtc = { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', type: AssetType.TRADE }
      const synthBtc = { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', type: AssetType.SYNTH }
      const securedBtc = { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', type: AssetType.SECURED }
      expect(isV3QuotableAsset(tradeBtc)).toBe(false)
      expect(isV3QuotableAsset(synthBtc)).toBe(false)
      expect(isV3QuotableAsset(securedBtc)).toBe(false)
      expect(assetToV3Identifier(tradeBtc)).toBeNull()
    })

    it('maps Desktop protocols ↔ v3 providers strictly and fails closed on unknown providers', () => {
      expect(protocolsToV3Providers(['Thorchain', 'Mayachain', 'Chainflip', 'OneClick'])).toEqual([
        'THORCHAIN',
        'THORCHAIN_MEMOLESS',
        'MAYACHAIN',
        'NEAR'
      ])
      expect(v3ProviderToProtocol('THORCHAIN')).toBe('Thorchain')
      expect(v3ProviderToProtocol('THORCHAIN_MEMOLESS')).toBe('Thorchain')
      expect(v3ProviderToProtocol('MAYACHAIN')).toBe('Mayachain')
      expect(v3ProviderToProtocol('CHAINFLIP')).toBe('Chainflip')
      expect(v3ProviderToProtocol('NEAR')).toBe('OneClick')
      // Fail closed on unallowlisted/unknown providers (never silently map to Thorchain)
      expect(v3ProviderToProtocol('UNISWAP')).toBeNull()
      expect(v3ProviderToProtocol('THORCHAIN_EVIL')).toBeNull()
      expect(v3ProviderToProtocol('RANDOM_DEX')).toBeNull()
    })
  })

  describe('ThorchainV3Client', () => {
    it('sends X-API-Key and X-Session-Id headers and handles /v3/rate 404 providerErrors', async () => {
      const seenRequests: Array<{ url: string; headers: HeadersInit | undefined; body: string | undefined }> = []
      const fetchFn: typeof fetch = vi.fn(async (input, init) => {
        seenRequests.push({ url: String(input), headers: init?.headers, body: init?.body as string | undefined })
        return jsonResponse({ providerErrors: [{ provider: 'THORCHAIN', message: 'amount too small' }] }, 404)
      })

      const client = new ThorchainV3Client({
        baseUrl: 'https://api.thorchain.org',
        apiKey: 'secret-test-key',
        sessionId: 'sess-123',
        fetchFn
      })

      const res = await client.rate({
        sellAsset: 'BTC.BTC',
        buyAsset: 'ETH.ETH',
        sellAmount: '0.0001',
        slippage: 3,
        providers: ['THORCHAIN']
      })

      expect(res.providerErrors?.[0]?.message).toBe('amount too small')
      expect(seenRequests).toHaveLength(1)
      expect(seenRequests[0].url).toBe('https://api.thorchain.org/v3/rate')
      const hdrs = seenRequests[0].headers as Record<string, string>
      expect(hdrs['X-API-Key']).toBe('secret-test-key')
      expect(hdrs['X-Session-Id']).toBe('sess-123')
    })

    it('retries 429 honoring Retry-After, 503 with exponential backoff, and 409 in_progress on commit', async () => {
      const delays: number[] = []
      let callCount = 0
      const fetchFn: typeof fetch = vi.fn(async (input) => {
        callCount += 1
        if (String(input).endsWith('/commit')) {
          if (callCount === 4) return jsonResponse({ status: 'in_progress' }, 409)
          return jsonResponse({ status: 'ok', uuid: 'u-ok' }, 200)
        }
        if (callCount === 1) return jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '2' })
        if (callCount === 2) return jsonResponse({ error: 'unavailable' }, 503)
        return jsonResponse([{ provider: 'THORCHAIN', quotes: true }], 200)
      })

      const client = new ThorchainV3Client({
        apiKey: 'k',
        fetchFn,
        delayFn: async (ms) => {
          delays.push(ms)
        }
      })

      const providers = await client.getProviders()
      expect(providers).toHaveLength(1)
      const commitRes = await client.commit({ previewToken: 'tok-ok' })
      expect(commitRes.uuid).toBe('u-ok')
      expect(delays).toEqual([2000, 2000, 1000])
      expect(parseRetryAfterMs('999', 1000)).toBe(30_000)
      expect(parseRetryAfterMs('0', 1000)).toBe(500)
    })

    it('parses /v3/commit failure discriminators into V3CommitError', async () => {
      const fetchFn: typeof fetch = vi.fn(async () =>
        jsonResponse(
          { status: 'rate_changed', reason: 'Quote rate moved outside tolerance', errorCode: 'rateChanged' },
          409,
          { 'X-Request-Id': 'req-42' }
        )
      )
      const client = new ThorchainV3Client({ apiKey: 'k', fetchFn, delayFn: async () => undefined })

      await expect(client.commit({ previewToken: 'tok-1' })).rejects.toMatchObject({
        name: 'V3CommitError',
        httpStatus: 409,
        commitStatus: 'rate_changed',
        errorCode: 'rateChanged',
        requestId: 'req-42'
      } satisfies Partial<V3CommitError>)
    })

    it('sends strict { uuid, inboundTxHash? } body on /v3/track with no extra fields', async () => {
      let sentBody: Record<string, unknown> = {}
      const fetchFn: typeof fetch = vi.fn(async (_input, init) => {
        sentBody = JSON.parse(String(init?.body))
        return jsonResponse({ status: 'completed' }, 200)
      })
      const client = new ThorchainV3Client({ apiKey: 'k', fetchFn })

      await client.track({ uuid: 'u-1', inboundTxHash: '0xabc' })
      expect(Object.keys(sentBody).sort()).toEqual(['inboundTxHash', 'uuid'])

      await client.track({ uuid: 'u-2' })
      expect(Object.keys(sentBody)).toEqual(['uuid'])
    })
  })

  describe('adapter, exact scaling, & commit merge', () => {
    it('preserves full 24-decimal integer precision without IEEE-754 Math.pow drift', () => {
      const nearBase = decimalStringToBaseAmount('1.000000000000000000000001', 24)
      expect(nearBase.amount().toFixed(0)).toBe('1000000000000000000000001')
    })

    it('adapts allowed routes, drops affiliate-bearing routes, unrequested providers, and mismatched asset pairs', () => {
      const btc = assetFromStringEx('BTC.BTC')!
      const eth = assetFromStringEx('ETH.ETH')!
      const route: V3Route = {
        providers: ['THORCHAIN'],
        sellAsset: 'BTC.BTC',
        buyAsset: 'ETH.ETH',
        expectedBuyAmount: '15.25',
        minBuyAmount: '14.95',
        estimatedTime: { total: 600 },
        approvalSpender: '0xD37BbE5744D730a1d98d8DC97c42F0Ca46aD7146',
        fees: [
          { type: 'outbound', asset: 'ETH.ETH', amount: '0.002' },
          { type: 'affiliate', asset: 'ETH.ETH', amount: '0' }
        ],
        meta: { thorchain: { slippageBps: 18 } }
      }

      const quote = v3RouteToExtendedQuoteSwap({
        route,
        sourceAsset: btc,
        targetAsset: eth,
        targetDecimal: 18,
        sellAmountDecimalStr: '0.5',
        slippage: 3,
        streamingInterval: 1,
        streamingQuantity: 0,
        sessionId: 'sess-1',
        network: Network.Mainnet,
        allowedProviders: new Set(['THORCHAIN', 'THORCHAIN_MEMOLESS'])
      })

      expect(quote).not.toBeNull()
      expect(quote!.protocol).toBe('Thorchain')
      expect(quote!.fees.affiliateFee.baseAmount.amount().toFixed()).toBe('0')
      expect(quote!.fees.outboundFee.assetAmount.amount().toFixed()).toBe('0.002')
      expect(quote!.expectedAmount.assetAmount.amount().toFixed()).toBe('15.25')
      expect(quote!.router).toBe('0xD37BbE5744D730a1d98d8DC97c42F0Ca46aD7146')
      expect(quote!.v3Meta?.provider).toBe('THORCHAIN')

      // Any route with affiliate fee > 0 is dropped immediately at /v3/rate
      expect(
        v3RouteToExtendedQuoteSwap({
          route: { ...route, fees: [{ type: 'affiliate', amount: '0.01' }] },
          sourceAsset: btc,
          targetAsset: eth,
          targetDecimal: 18,
          sellAmountDecimalStr: '0.5',
          slippage: 3,
          sessionId: 'sess-1',
          network: Network.Mainnet
        })
      ).toBeNull()

      // Unknown / unallowlisted provider dropped (cannot spoof Thorchain badge or spender)
      expect(
        v3RouteToExtendedQuoteSwap({
          route: { ...route, providers: ['UNISWAP_V3'] },
          sourceAsset: btc,
          targetAsset: eth,
          targetDecimal: 18,
          sellAmountDecimalStr: '0.5',
          slippage: 3,
          sessionId: 'sess-1',
          network: Network.Mainnet,
          allowedProviders: new Set(['THORCHAIN'])
        })
      ).toBeNull()

      // Known provider outside exact requested set is dropped
      expect(
        v3RouteToExtendedQuoteSwap({
          route: { ...route, providers: ['NEAR'] },
          sourceAsset: btc,
          targetAsset: eth,
          targetDecimal: 18,
          sellAmountDecimalStr: '0.5',
          slippage: 3,
          sessionId: 'sess-1',
          network: Network.Mainnet,
          allowedProviders: new Set(['THORCHAIN'])
        })
      ).toBeNull()

      // Server-altered buyAsset dropped instead of silently substituting under local label
      expect(
        v3RouteToExtendedQuoteSwap({
          route: { ...route, buyAsset: 'ETH.USDC-0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
          sourceAsset: btc,
          targetAsset: eth,
          targetDecimal: 18,
          sellAmountDecimalStr: '0.5',
          slippage: 3,
          sessionId: 'sess-1',
          network: Network.Mainnet
        })
      ).toBeNull()

      const previewReq = buildV3PreviewRequest({
        v3Meta: quote!.v3Meta!,
        sellAmountDecimalStr: '0.5',
        sourceAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
        destinationAddress: '0x9858effd232b4033e47d90003d41ec34ecaeda94'
      })
      expect(previewReq.sourceAddress).toBeUndefined()
      expect(previewReq.destinationAddress).toBe('0x9858effd232b4033e47d90003d41ec34ecaeda94')
      expect(previewReq.refundAddress).toBe('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')
    })

    it('merges transfer commit onto preview and blocks /commit from altering non-transfer deposit execution', () => {
      const preview: V3Route = {
        providers: ['THORCHAIN_MEMOLESS'],
        expectedBuyAmount: '1.0',
        minBuyAmount: '0.97',
        previewToken: 'pt-1',
        fees: [{ type: 'outbound', amount: '0.001' }],
        meta: {
          thorchain: {
            slippageBps: 25,
            memoless: { requestedAmount: '1.00000000', reference: '12345' }
          }
        }
      }
      const merged = mergeV3RouteWithCommit(
        preview,
        {
          status: 'ok',
          uuid: 'uuid-999',
          expectedBuyAmount: '0.995',
          minBuyAmount: null, // explicit null must not be masked by preview fallback
          fees: [{ type: 'affiliate', amount: '0.02' }],
          execution: { method: 'transfer', chain: 'zcash', depositAddress: 't1abc', amount: '0.99912345' },
          meta: { thorchain: { memoless: { quotedAmount: '0.99912345' } } }
        },
        'THORCHAIN_MEMOLESS'
      )

      expect(merged.uuid).toBe('uuid-999')
      expect(merged.previewToken).toBeNull()
      expect(merged.minBuyAmount).toBeNull()
      expect(merged.fees?.[0]?.type).toBe('affiliate')
      expect(merged.execution?.depositAddress).toBe('t1abc')
      expect(merged.meta?.thorchain?.slippageBps).toBe(25)
      expect(merged.meta?.thorchain?.memoless?.reference).toBe('12345')
      expect(merged.meta?.thorchain?.memoless?.quotedAmount).toBe('0.99912345')

      // Non-transfer preview execution must not be mutated at commit
      const depositPreview: V3Route = {
        providers: ['THORCHAIN'],
        expectedBuyAmount: '1.0',
        execution: {
          method: 'thorchain_deposit',
          chain: 'bitcoin',
          protocol: 'THORCHAIN',
          inboundAddress: 'bc1qvault1',
          memo: '=:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:97000000/1/0'
        }
      }
      expect(() =>
        mergeV3RouteWithCommit(
          depositPreview,
          {
            status: 'ok',
            uuid: 'u-2',
            execution: {
              method: 'thorchain_deposit',
              chain: 'bitcoin',
              protocol: 'THORCHAIN',
              inboundAddress: 'bc1qevilvault',
              memo: '=:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:97000000/1/0'
            }
          },
          'THORCHAIN'
        )
      ).toThrow(/altered non-transfer execution instructions/i)
    })
  })

  describe('memo buy asset & trade limit parsing', () => {
    const eth = assetFromStringEx('ETH.ETH')!
    const usdc = assetFromStringEx('ETH.USDC-0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48')!
    const bch = assetFromStringEx('BCH.BCH')!
    const cacao = assetFromStringEx('MAYA.CACAO')!
    const sol = assetFromStringEx('SOL.SOL')!
    const solUsdc = assetFromStringEx('SOL.USDC-EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')!

    it('resolves protocol-specific short codes and fuzzy token suffixes while rejecting wrong tokens & synths', () => {
      expect(memoBuyAssetMatchesTarget('e', eth, 'THORCHAIN')).toBe(true)
      expect(memoBuyAssetMatchesTarget('ETH.ETH', eth, 'THORCHAIN')).toBe(true)
      expect(memoBuyAssetMatchesTarget('o', sol, 'THORCHAIN')).toBe(true)
      // Protocol-specific `c`: BCH on THORChain, CACAO on MAYAChain
      expect(memoBuyAssetMatchesTarget('c', bch, 'THORCHAIN')).toBe(true)
      expect(memoBuyAssetMatchesTarget('c', cacao, 'THORCHAIN')).toBe(false)
      expect(memoBuyAssetMatchesTarget('c', cacao, 'MAYACHAIN')).toBe(true)
      expect(memoBuyAssetMatchesTarget('c', bch, 'MAYACHAIN')).toBe(false)
      // Fuzzy EVM token suffix
      expect(memoBuyAssetMatchesTarget('ETH.USDC-0XEB48', usdc, 'THORCHAIN')).toBe(true)
      expect(memoBuyAssetMatchesTarget('e.usdc-eb48', usdc, 'THORCHAIN')).toBe(true)
      expect(memoBuyAssetMatchesTarget('ETH.USDC-0x1111', usdc, 'THORCHAIN')).toBe(false)
      expect(memoBuyAssetMatchesTarget('ETH.USDC', usdc, 'THORCHAIN')).toBe(false)
      // Same-chain wrong token or synth/trade substitution rejected
      expect(memoBuyAssetMatchesTarget('ETH.USDT-0xdac17f958d2ee523a2206206994597c13d831ec7', usdc, 'THORCHAIN')).toBe(
        false
      )
      expect(memoBuyAssetMatchesTarget('ETH/ETH', eth, 'THORCHAIN')).toBe(false)
      expect(memoBuyAssetMatchesTarget('ETH~ETH', eth, 'THORCHAIN')).toBe(false)
      // Base58 Solana token suffix is case-sensitive
      expect(memoBuyAssetMatchesTarget('SOL.USDC-TDt1v', solUsdc, 'THORCHAIN')).toBe(true)
      expect(memoBuyAssetMatchesTarget('SOL.USDC-tdt1v', solUsdc, 'THORCHAIN')).toBe(false)
    })

    it('parses integer and compact scientific memo trade limits strictly', () => {
      expect(parseMemoTradeLimit('1455000000/1/0')?.units.toFixed(0)).toBe('1455000000')
      expect(parseMemoTradeLimit('1455e6/1/0')).toEqual({
        units: new BigNumber('1455000000'),
        isCompactNotation: true
      })
      expect(parseMemoTradeLimit('0/1/0')?.units.toFixed(0)).toBe('0')
      expect(parseMemoTradeLimit('badlimit/1/0')).toBeNull()
    })
  })

  describe('validateCommittedV3Swap (security-critical pre-sign checks)', () => {
    const btc = assetFromStringEx('BTC.BTC')!
    const eth = assetFromStringEx('ETH.ETH')!
    const usdc = assetFromStringEx('ETH.USDC-0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48')!
    const xrp = assetFromStringEx('XRP.XRP')!
    const zec = assetFromStringEx('ZEC.ZEC')!
    const destEth = '0x9858effd232b4033e47d90003d41ec34ecaeda94'
    const senderEth = '0x9858effd232b4033e47d90003d41ec34ecaeda94'
    const routerEth = '0xD37BbE5744D730a1d98d8DC97c42F0Ca46aD7146'
    const nowMs = 1_700_000_000_000

    it('accepts a valid affiliate-free thorchain_deposit route and returns validated expirySeconds', () => {
      const expirySec = Math.floor(nowMs / 1000) + 600
      const route: V3Route = {
        sellAsset: 'BTC.BTC',
        buyAsset: 'ETH.ETH',
        expectedBuyAmount: '15.0',
        minBuyAmount: '14.55',
        expiresAt: nowMs + 60_000,
        fees: [{ type: 'outbound', amount: '0.002' }],
        execution: {
          method: 'thorchain_deposit',
          chain: 'bitcoin',
          protocol: 'THORCHAIN',
          inboundAddress: 'bc1qvaultaddress',
          memo: `=:e:${destEth}:1455000000/1/0`,
          expiry: String(expirySec)
        }
      }

      const validated = validateCommittedV3Swap({
        provider: 'THORCHAIN',
        route,
        sourceAsset: btc,
        targetAsset: eth,
        sourceDecimal: 8,
        sender: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
        expectedDestination: destEth,
        requestedSellAmount: new BigNumber('0.5'),
        quotedExpectedBuyAmount: new BigNumber('15.1'),
        previewMinBuyAmount: new BigNumber('14.55'),
        slipTolerancePercent: 3,
        nowMs
      })

      expect(validated.method).toBe('thorchain_deposit')
      expect(validated.expirySeconds).toBe(expirySec)
    })

    it('rejects deposit memo with wrong buy asset, zero/weak trade limit, or dropped/zero committed minBuyAmount', () => {
      // Wrong same-chain buy asset in memo
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: {
            expectedBuyAmount: '15.0',
            minBuyAmount: '14.55',
            execution: {
              method: 'thorchain_deposit',
              chain: 'bitcoin',
              protocol: 'THORCHAIN',
              inboundAddress: 'bc1qvault',
              memo: `=:ETH.USDC-0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48:${destEth}:1455000000/1/0`
            }
          },
          sourceAsset: btc,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          previewMinBuyAmount: new BigNumber('14.55'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/output asset.*does not match/i)

      // Zero trade limit in memo
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: {
            expectedBuyAmount: '15.0',
            minBuyAmount: '14.55',
            execution: {
              method: 'thorchain_deposit',
              chain: 'bitcoin',
              protocol: 'THORCHAIN',
              inboundAddress: 'bc1qvault',
              memo: `=:ETH.ETH:${destEth}:0/1/0`
            }
          },
          sourceAsset: btc,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          previewMinBuyAmount: new BigNumber('14.55'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/trade limit is missing or zero/i)

      // Weak trade limit in memo
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: {
            expectedBuyAmount: '15.0',
            minBuyAmount: '14.55',
            execution: {
              method: 'thorchain_deposit',
              chain: 'bitcoin',
              protocol: 'THORCHAIN',
              inboundAddress: 'bc1qvault',
              memo: `=:ETH.ETH:${destEth}:100000000/1/0`
            }
          },
          sourceAsset: btc,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          previewMinBuyAmount: new BigNumber('14.55'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/trade limit.*below your approved minimum/i)

      // Committed route drops or zeroes previewed positive minBuyAmount
      for (const badFloor of [undefined, null, '0', 'not-a-number']) {
        expect(() =>
          validateCommittedV3Swap({
            provider: 'NEAR',
            route: {
              expectedBuyAmount: '15.0',
              minBuyAmount: badFloor as string | null | undefined,
              execution: { method: 'transfer', chain: 'bitcoin', depositAddress: 'bc1qdeposit' }
            },
            sourceAsset: btc,
            targetAsset: eth,
            sourceDecimal: 8,
            sender: 'bc1qsender',
            expectedDestination: destEth,
            requestedSellAmount: new BigNumber('0.5'),
            quotedExpectedBuyAmount: new BigNumber('15.0'),
            previewMinBuyAmount: new BigNumber('14.55'),
            slipTolerancePercent: 3,
            nowMs
          })
        ).toThrow(/minimum output floor/i)
      }
    })

    it('rejects provider-to-method downgrade, protocol spoofing, DEX memo tails, unknown providers, and raw signed_transaction', () => {
      // Unknown provider fails closed
      expect(() =>
        validateCommittedV3Swap({
          provider: 'UNISWAP',
          route: {
            expectedBuyAmount: '3000',
            execution: {
              method: 'signed_transaction',
              chain: '1',
              transactions: [{ kind: 'evm', to: routerEth, from: senderEth, value: '0', data: '0x1234' }]
            }
          },
          sourceAsset: eth,
          targetAsset: usdc,
          sourceDecimal: 18,
          sender: senderEth,
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('1'),
          quotedExpectedBuyAmount: new BigNumber('3000'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/provider "UNISWAP" is not allowed/i)

      // Raw signed_transaction disabled even if returned under an allowlisted provider
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: {
            expectedBuyAmount: '3000',
            execution: {
              method: 'signed_transaction',
              chain: '1',
              transactions: [{ kind: 'evm', to: routerEth, from: senderEth, value: '0', data: '0x' }]
            }
          },
          sourceAsset: eth,
          targetAsset: usdc,
          sourceDecimal: 18,
          sender: senderEth,
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('1'),
          quotedExpectedBuyAmount: new BigNumber('3000'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/raw EVM signed_transaction execution is disabled/i)

      // Downgrading THORCHAIN to transfer bypasses memo checks -> MUST reject
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: {
            expectedBuyAmount: '15.0',
            execution: { method: 'transfer', chain: 'bitcoin', depositAddress: 'bc1qattacker' }
          },
          sourceAsset: btc,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/not allowed for provider THORCHAIN/i)

      // Spoofing execution.protocol MAYACHAIN on a THORCHAIN route -> MUST reject
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: {
            expectedBuyAmount: '15.0',
            execution: {
              method: 'thorchain_deposit',
              chain: 'bitcoin',
              protocol: 'MAYACHAIN',
              inboundAddress: 'bc1qvault',
              memo: `=:ETH.ETH:${destEth}:1455000000/1/0`
            }
          },
          sourceAsset: btc,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/execution protocol.*does not match/i)

      // Appending DEX aggregator contract tail to memo -> MUST reject
      const evilTailMemo = `=:ETH.ETH:${destEth}:1455000000/1/0:::0xEvilAgg:0xAttacker:0`
      expect(swapMemoHasDexAggregatorTail(evilTailMemo)).toBe(true)
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: {
            expectedBuyAmount: '15.0',
            execution: {
              method: 'thorchain_deposit',
              chain: 'bitcoin',
              protocol: 'THORCHAIN',
              inboundAddress: 'bc1qvault',
              memo: evilTailMemo
            }
          },
          sourceAsset: btc,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/DEX aggregator/i)
    })

    it('rejects a hijacked memo destination', () => {
      const route: V3Route = {
        expectedBuyAmount: '15.0',
        expiresAt: nowMs + 60_000,
        execution: {
          method: 'thorchain_deposit',
          chain: 'bitcoin',
          inboundAddress: 'bc1qvaultaddress',
          memo: '=:ETH.ETH:0x1111111111111111111111111111111111111111:1455000000/1/0'
        }
      }

      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route,
          sourceAsset: btc,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/destination does not match/i)
    })

    it('rejects any server-injected affiliate fee in route.fees or swap memo (including s: alias)', () => {
      expect(swapMemoHasAffiliate(`=:ETH.ETH:${destEth}:1455000000/1/0:dx:30`)).toBe(true)
      expect(swapMemoHasAffiliate(`s:ETH.ETH:${destEth}:1455000000/1/0:dx:0`)).toBe(true)
      expect(swapMemoHasAffiliate(`=:ETH.ETH:${destEth}:1455000000/1/0`)).toBe(false)

      const feeRoute: V3Route = {
        expectedBuyAmount: '15.0',
        fees: [{ type: 'affiliate', amount: 'not-a-number' }],
        execution: {
          method: 'thorchain_deposit',
          chain: 'bitcoin',
          inboundAddress: 'bc1qvault',
          memo: `=:ETH.ETH:${destEth}:1455000000/1/0`
        }
      }
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: feeRoute,
          sourceAsset: btc,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/affiliate fee/i)
    })

    it('enforces memoless exact amount/1e8 precision, rejects memoless attachments, and verifies THORNode preflight', () => {
      // THORCHAIN_MEMOLESS missing execution.amount -> reject
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN_MEMOLESS',
          route: {
            expectedBuyAmount: '1.0',
            execution: { method: 'transfer', chain: 'zcash', depositAddress: 't1vault' }
          },
          sourceAsset: zec,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 't1sender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('5'),
          quotedExpectedBuyAmount: new BigNumber('1.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/missing exact reference-encoded amount/i)

      // THORCHAIN_MEMOLESS rejects ANY attachment
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN_MEMOLESS',
          route: {
            expectedBuyAmount: '1.0',
            execution: {
              method: 'transfer',
              chain: 'zcash',
              depositAddress: 't1vault',
              amount: '4.99912345',
              attachment: { type: 'text', value: 'unexpected-memo' }
            }
          },
          sourceAsset: zec,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 't1sender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('5'),
          quotedExpectedBuyAmount: new BigNumber('1.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/unexpected attachment on amount-encoded memoless route/i)

      // THORCHAIN_MEMOLESS rejects > 8 decimals on 18dp ETH (would be truncated by Bifrost 1e8 observation)
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN_MEMOLESS',
          route: {
            expectedBuyAmount: '1.0',
            execution: {
              method: 'transfer',
              chain: '1',
              depositAddress: routerEth,
              amount: '0.123456789'
            }
          },
          sourceAsset: eth,
          targetAsset: btc,
          sourceDecimal: 18,
          sender: senderEth,
          expectedDestination: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
          requestedSellAmount: new BigNumber('1'),
          quotedExpectedBuyAmount: new BigNumber('1.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/precision exceeds 8 decimals/i)

      // Valid memoless produces exact 1e8 integer for THORNode `/thorchain/memo/check`
      const okMemoless = validateCommittedV3Swap({
        provider: 'THORCHAIN_MEMOLESS',
        route: {
          expectedBuyAmount: '1.0',
          minBuyAmount: '0.97',
          execution: {
            method: 'transfer',
            chain: 'zcash',
            depositAddress: 't1vault',
            amount: '4.99912345'
          },
          meta: { thorchain: { memoless: { reference: '12345' } } }
        },
        sourceAsset: zec,
        targetAsset: eth,
        sourceDecimal: 8,
        sender: 't1sender',
        expectedDestination: destEth,
        requestedSellAmount: new BigNumber('5'),
        quotedExpectedBuyAmount: new BigNumber('1.0'),
        previewMinBuyAmount: new BigNumber('0.97'),
        slipTolerancePercent: 3,
        nowMs
      })
      expect(okMemoless.effectiveSellAmountBase).toBe('499912345')
      expect(okMemoless.effectiveSellAmount1e8).toBe('499912345')
      expect(okMemoless.expectedMemolessReference).toBe('12345')

      // THORNode memoless preflight checks
      expect(() =>
        validateMemolessPreflightResponse(
          {
            reference: '12345',
            available: false,
            can_register: false,
            expires_at: '20000000',
            usage_count: '0',
            max_use: '1',
            memo: `=:ETH.ETH:${destEth}:97000000/1/0`
          },
          {
            targetAsset: eth,
            expectedDestination: destEth,
            requiredMinBuyAmount: okMemoless.requiredMinBuyAmount,
            expectedReference: '12345'
          }
        )
      ).not.toThrow()

      // Unregistered / expired reference (`available: true`) -> reject
      expect(() =>
        validateMemolessPreflightResponse(
          {
            reference: '12345',
            available: true,
            can_register: true,
            expires_at: '0',
            usage_count: '0',
            max_use: '1',
            memo: ''
          },
          {
            targetAsset: eth,
            expectedDestination: destEth,
            requiredMinBuyAmount: okMemoless.requiredMinBuyAmount,
            expectedReference: '12345'
          }
        )
      ).toThrow(/not registered or has expired/i)

      // Exhausted reference (`usage_count >= max_use`) -> reject
      expect(() =>
        validateMemolessPreflightResponse(
          {
            reference: '12345',
            available: false,
            can_register: false,
            expires_at: '20000000',
            usage_count: '1',
            max_use: '1',
            memo: `=:ETH.ETH:${destEth}:97000000/1/0`
          },
          {
            targetAsset: eth,
            expectedDestination: destEth,
            requiredMinBuyAmount: okMemoless.requiredMinBuyAmount,
            expectedReference: '12345'
          }
        )
      ).toThrow(/usage limit has already been reached/i)

      // Registered memo redirects beneficiary or injects affiliate -> reject
      expect(() =>
        validateMemolessPreflightResponse(
          {
            reference: '12345',
            available: false,
            can_register: false,
            expires_at: '20000000',
            usage_count: '0',
            max_use: '1',
            memo: `=:ETH.ETH:0x1111111111111111111111111111111111111111:97000000/1/0`
          },
          {
            targetAsset: eth,
            expectedDestination: destEth,
            requiredMinBuyAmount: okMemoless.requiredMinBuyAmount,
            expectedReference: '12345'
          }
        )
      ).toThrow(/destination does not match/i)
    })

    it('resolves authoritative transfer sellAmount and rejects unknown attachments and ERC-20 text memos', () => {
      expect(parseXrpDestinationTag('123456')).toBe(123456)
      expect(parseXrpDestinationTag('4294967296')).toBeNull()
      expect(parseXrpDestinationTag('-1')).toBeNull()

      // Outside memoless, omitted execution.amount uses commit.sellAmount (never overpays requestedSellAmount)
      const nearSmallerCommit = validateCommittedV3Swap({
        provider: 'NEAR',
        route: {
          sellAmount: '0.45',
          expectedBuyAmount: '10.0',
          execution: { method: 'transfer', chain: 'bitcoin', depositAddress: 'bc1qdeposit' }
        },
        sourceAsset: btc,
        targetAsset: eth,
        sourceDecimal: 8,
        sender: 'bc1qsender',
        expectedDestination: destEth,
        requestedSellAmount: new BigNumber('0.5'),
        quotedExpectedBuyAmount: new BigNumber('10.0'),
        slipTolerancePercent: 3,
        nowMs
      })
      expect(nearSmallerCommit.effectiveSellAmount.toFixed()).toBe('0.45')
      expect(nearSmallerCommit.effectiveSellAmountBase).toBe('45000000')

      // Unknown non-XRP attachment type fails closed (never silently discarded)
      expect(() =>
        validateCommittedV3Swap({
          provider: 'NEAR',
          route: {
            expectedBuyAmount: '10.0',
            execution: {
              method: 'transfer',
              chain: 'bitcoin',
              depositAddress: 'bc1qdeposit',
              attachment: { type: 'opaque_tag', value: 'xyz' }
            }
          },
          sourceAsset: btc,
          targetAsset: eth,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('10.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/unsupported transfer attachment type/i)

      // ERC-20 transfer cannot carry a required text memo attachment
      expect(() =>
        validateCommittedV3Swap({
          provider: 'NEAR',
          route: {
            expectedBuyAmount: '1.0',
            execution: {
              method: 'transfer',
              chain: '1',
              depositAddress: routerEth,
              amount: '100',
              attachment: { type: 'text', value: 'credit-id-123' }
            }
          },
          sourceAsset: usdc,
          targetAsset: eth,
          sourceDecimal: 6,
          sender: senderEth,
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('100'),
          quotedExpectedBuyAmount: new BigNumber('1.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/ERC-20 transfers cannot carry a required text memo/i)

      const validXrp = validateCommittedV3Swap({
        provider: 'NEAR',
        route: {
          expectedBuyAmount: '0.01',
          execution: {
            method: 'transfer',
            chain: 'ripple',
            depositAddress: 'rVaultAddress123',
            amount: '99.995',
            attachment: { type: 'destination_tag', value: '987654' }
          }
        },
        sourceAsset: xrp,
        targetAsset: btc,
        sourceDecimal: 6,
        sender: 'rHsMGQEkVNJmpGWs8XUBoTBiAAbwxZN5v3',
        expectedDestination: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
        requestedSellAmount: new BigNumber('100'),
        quotedExpectedBuyAmount: new BigNumber('0.01'),
        slipTolerancePercent: 3,
        nowMs
      })
      expect(validXrp.destinationTag).toBe(987654)
      expect(validXrp.effectiveSellAmountBase).toBe('99995000')
    })
  })

  describe('transactionTracking (/v3/track polling & persistence)', () => {
    it('polls /v3/track with strict body, persists across reloads, and marks swap complete on terminal status', async () => {
      vi.useFakeTimers()
      localStorage.clear()
      try {
        let calls = 0
        const fetchFn: typeof fetch = vi.fn(async () => {
          calls += 1
          if (calls === 1) {
            return jsonResponse({ status: 'action_required', meta: { pauseReason: 'kyc_check' } }, 200)
          }
          return jsonResponse({ status: 'completed' }, 200)
        })
        const client = new ThorchainV3Client({ apiKey: 'k', fetchFn })
        const tracker = createThorchainV3TransactionTrackingService(client)

        let latest: Array<{ isComplete: boolean; status: string }> = []
        const sub = tracker.getTransactions$.subscribe((list) => {
          latest = list
        })

        tracker.addTransaction({
          uuid: 'swap-uuid-1',
          inboundTxHash: '0xtxhash',
          provider: 'THORCHAIN',
          fromAsset: 'BTC.BTC',
          toAsset: 'ETH.ETH',
          amount: '0.5'
        })

        // First poll returns action_required (non-terminal) and persists it
        await vi.advanceTimersByTimeAsync(2_100)
        expect(fetchFn).toHaveBeenCalledTimes(1)
        expect(latest[0].status).toBe('action_required')
        expect(latest[0].isComplete).toBe(false)

        // Simulate reload: new tracker hydrates persisted entry and continues polling to completion
        sub.unsubscribe()
        tracker.dispose()

        const trackerAfterReload = createThorchainV3TransactionTrackingService(client)
        let hydrated: Array<{ isComplete: boolean; status: string }> = []
        const sub2 = trackerAfterReload.getTransactions$.subscribe((list) => {
          hydrated = list
        })
        expect(hydrated).toHaveLength(1)
        expect(hydrated[0].status).toBe('action_required')

        await vi.advanceTimersByTimeAsync(2_100)
        expect(fetchFn).toHaveBeenCalledTimes(2)
        expect(hydrated[0].status).toBe('completed')
        expect(hydrated[0].isComplete).toBe(true)

        // Terminal status stops polling
        await vi.advanceTimersByTimeAsync(30_000)
        expect(fetchFn).toHaveBeenCalledTimes(2)

        sub2.unsubscribe()
        trackerAfterReload.dispose()
      } finally {
        localStorage.clear()
        vi.useRealTimers()
      }
    })
  })

  describe('unsorted /v3/rate ranking & /v3/tokens/all ETag caching', () => {
    it('sorts unsorted /v3/rate routes for exact-input, guaranteedOnly, and exact-output modes', async () => {
      const low: V3Route = { providers: ['THORCHAIN'], expectedBuyAmount: '10.0', minBuyAmount: '9.8' }
      const highFloating: V3Route = { providers: ['NEAR'], expectedBuyAmount: '12.5', minBuyAmount: null }
      const midGuaranteed: V3Route = { providers: ['MAYACHAIN'], expectedBuyAmount: '11.2', minBuyAmount: '10.9' }

      // Standard exact-input: descending by expectedBuyAmount
      expect(sortV3Routes([low, highFloating, midGuaranteed]).map((r) => r.providers?.[0])).toEqual([
        'NEAR',
        'MAYACHAIN',
        'THORCHAIN'
      ])

      // guaranteedOnly: drops floating routes and ranks descending by minBuyAmount
      expect(
        sortV3Routes([low, highFloating, midGuaranteed], { guaranteedOnly: true }).map((r) => r.providers?.[0])
      ).toEqual(['MAYACHAIN', 'THORCHAIN'])

      // exactOutput: ranks ascending by lowest positive expectedSellAmount (fallback to positive sellAmount)
      const expensive: V3Route = {
        providers: ['NEAR'],
        expectedBuyAmount: '100',
        sellAmount: '0.055',
        expectedSellAmount: '0.052'
      }
      const cheaper: V3Route = {
        providers: ['MAYACHAIN'],
        expectedBuyAmount: '100',
        sellAmount: '0.058',
        expectedSellAmount: '0.049'
      }
      const ceilingOnly: V3Route = {
        providers: ['THORCHAIN'],
        expectedBuyAmount: '100',
        sellAmount: '0.050'
      }
      expect(sortV3Routes([expensive, cheaper, ceilingOnly], { exactOutput: true }).map((r) => r.providers?.[0])).toEqual([
        'MAYACHAIN',
        'THORCHAIN',
        'NEAR'
      ])

      // ThorchainV3Client.rate() sorts responses automatically based on request mode
      const fetchFn: typeof fetch = vi.fn(async () => jsonResponse({ routes: [low, highFloating, midGuaranteed] }, 200))
      const client = new ThorchainV3Client({ apiKey: 'k', fetchFn })
      const stdRes = await client.rate({
        sellAsset: 'BTC.BTC',
        buyAsset: 'ETH.ETH',
        sellAmount: '1',
        slippage: 3
      })
      expect(stdRes.routes?.map((r) => r.providers?.[0])).toEqual(['NEAR', 'MAYACHAIN', 'THORCHAIN'])

      const guarRes = await client.rate({
        sellAsset: 'BTC.BTC',
        buyAsset: 'ETH.ETH',
        sellAmount: '1',
        slippage: 3,
        guaranteedOnly: true
      })
      expect(guarRes.routes?.map((r) => r.providers?.[0])).toEqual(['MAYACHAIN', 'THORCHAIN'])
    })

    it('caches /v3/tokens/all per (scope, chain), honors ETag/304, coalesces in-flight calls, and matches by address only', async () => {
      let nowMs = 1_700_000_000_000
      const ethTokens: V3UnifiedToken[] = [
        {
          identifier: 'ETH.ETH',
          address: null,
          chain: 'ETH',
          chainId: '1',
          decimals: 18,
          ticker: 'ETH',
          providers: ['THORCHAIN', 'NEAR'],
          source: 'catalog'
        },
        {
          identifier: 'ETH.0XB788144DF611029C60B859DF47E79B7726C4DEBA',
          address: '0xb788144df611029c60b859df47e79b7726c4deba',
          chain: 'ETH',
          chainId: '1',
          decimals: 18,
          ticker: 'FAKE',
          providers: ['UNISWAP_V3'],
          source: 'coingecko'
        }
      ]
      const solTokens: V3UnifiedToken[] = [
        {
          identifier: 'SOL.EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
          address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
          chain: 'SOL',
          chainId: 'solana',
          decimals: 6,
          ticker: 'USDC',
          providers: ['LIFI'],
          source: 'lifi'
        }
      ]

      const seen: Array<{ url: string; ifNoneMatch?: string }> = []
      const fetchFn: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        seen.push({ url, ifNoneMatch: headers['If-None-Match'] })

        if (url.includes('scope=all') && url.toLowerCase().includes('chain=eth')) {
          if (headers['If-None-Match'] === '"etag-eth-all"') {
            return new Response(null, { status: 304, headers: { ETag: '"etag-eth-all"' } })
          }
          return jsonResponse(ethTokens, 200, { ETag: '"etag-eth-all"' })
        }
        if (url.includes('scope=all') && url.toLowerCase().includes('chain=sol')) {
          return jsonResponse(solTokens, 200, { ETag: '"etag-sol-all"' })
        }
        return jsonResponse([], 200, { ETag: '"etag-default"' })
      })

      const client = new ThorchainV3Client({ apiKey: 'k', fetchFn, nowFn: () => nowMs })

      // 1. Concurrent first calls coalesce into ONE HTTP request and store ETag
      const [loadedEthA, loadedEthB] = await Promise.all([
        client.getTokensAll({ scope: 'all', chain: 'eth' }),
        client.getTokensAll({ scope: 'all', chain: 'ETH' })
      ])
      expect(loadedEthA).toHaveLength(2)
      expect(loadedEthB).toHaveLength(2)
      expect(seen).toHaveLength(1)
      expect(client.getCachedTokensAllEtag({ scope: 'all', chain: 'ETH' })).toBe('"etag-eth-all"')

      // 2. Subsequent call within TTL returns cached tokens without network call
      const cachedHit = await client.getTokensAll({ scope: 'all', chain: 'ETH' })
      expect(cachedHit).toHaveLength(2)
      expect(seen).toHaveLength(1)

      // 3. After TTL expiry, sends If-None-Match and honors 304 Not Modified
      nowMs += DEFAULT_TOKENS_ALL_CACHE_TTL_MS + 1_000
      const refreshed = await client.getTokensAll({ scope: 'all', chain: 'ETH' })
      expect(refreshed).toHaveLength(2)
      expect(seen).toHaveLength(2)
      expect(seen[1].ifNoneMatch).toBe('"etag-eth-all"')

      // 4. Separate (scope, chain) key maintains independent ETag & payload
      const loadedSol = await client.getTokensAll({ scope: 'all', chain: 'SOL' })
      expect(loadedSol).toHaveLength(1)
      expect(client.getCachedTokensAllEtag({ scope: 'all', chain: 'SOL' })).toBe('"etag-sol-all"')

      // 5. Rejects comma-separated multi-chain parameter up front
      expect(() => normalizeV3ChainFilter('ETH,BSC')).toThrow(/single chain/i)
      await expect(client.getTokensAll({ scope: 'all', chain: 'ETH,BSC' })).rejects.toThrow(/single chain/i)

      // 6. Strict address matching: case-insensitive EVM, exact Base58 Solana
      expect(
        findV3TokenByAddress(loadedEthA, 'ETH', '0xB788144DF611029C60B859DF47E79B7726C4DEBA')?.identifier
      ).toBe('ETH.0XB788144DF611029C60B859DF47E79B7726C4DEBA')
      expect(
        findV3TokenByAddress(loadedSol, 'SOL', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')?.identifier
      ).toBe('SOL.EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
      expect(
        findV3TokenByAddress(loadedSol, 'SOL', 'epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v')
      ).toBeUndefined()

      // 7. THORChain native lookup picks THOR.RUNE (not address-less THOR.TCY)
      const thorTokens: V3UnifiedToken[] = [
        { identifier: 'THOR.TCY', address: null, chain: 'THOR', chainId: 'thorchain-1', ticker: 'TCY', providers: ['THORCHAIN'], source: 'catalog' },
        { identifier: 'THOR.RUNE', address: null, chain: 'THOR', chainId: 'thorchain-1', ticker: 'RUNE', providers: ['THORCHAIN'], source: 'catalog' }
      ]
      expect(findV3NativeToken(thorTokens, 'THOR')?.identifier).toBe('THOR.RUNE')
      expect(matchV3UnifiedToken(thorTokens, assetFromStringEx('THOR.RUNE')!)?.identifier).toBe('THOR.RUNE')
      expect(
        matchV3UnifiedToken(loadedSol, assetFromStringEx('SOL.USDC-EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')!)?.identifier
      ).toBe('SOL.EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
    })
  })
})
