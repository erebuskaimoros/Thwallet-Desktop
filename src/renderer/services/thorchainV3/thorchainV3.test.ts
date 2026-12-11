import { Network } from '@xchainjs/xchain-client'
import { assetFromStringEx, AssetType } from '@xchainjs/xchain-util'
import BigNumber from 'bignumber.js'
import { describe, expect, it, vi } from 'vitest'

import {
  assetToV3Identifier,
  buildV3PreviewRequest,
  createThorchainV3TransactionTrackingService,
  decimalStringToBaseAmount,
  isThorchainV3Enabled,
  isV3QuotableAsset,
  mergeV3RouteWithCommit,
  parseRetryAfterMs,
  parseXrpDestinationTag,
  protocolsToV3Providers,
  swapMemoHasAffiliate,
  swapMemoHasDexAggregatorTail,
  ThorchainV3Client,
  V3CommitError,
  v3ProviderToProtocol,
  v3RouteToExtendedQuoteSwap,
  validateCommittedV3Swap,
  type V3Route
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

    it('maps Desktop protocols ↔ v3 providers cleanly (excluding non-v3 Chainflip)', () => {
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
          return jsonResponse({ status: 'committed', uuid: 'u-ok' }, 200)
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

    it('adapts a v3 route to ExtendedQuoteSwap with zero affiliate fee and drops affiliate-bearing /rate routes', () => {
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
        network: Network.Mainnet
      })

      expect(quote).not.toBeNull()
      expect(quote!.protocol).toBe('Thorchain')
      expect(quote!.fees.affiliateFee.baseAmount.amount().toFixed()).toBe('0')
      expect(quote!.fees.outboundFee.assetAmount.amount().toFixed()).toBe('0.002')
      expect(quote!.expectedAmount.assetAmount.amount().toFixed()).toBe('15.25')
      expect(quote!.router).toBe('0xD37BbE5744D730a1d98d8DC97c42F0Ca46aD7146')
      expect(quote!.v3Meta?.provider).toBe('THORCHAIN')

      // Any route with affiliate fee > 0 is dropped immediately at /v3/rate
      const taintedQuote = v3RouteToExtendedQuoteSwap({
        route: { ...route, fees: [{ type: 'affiliate', amount: '0.01' }] },
        sourceAsset: btc,
        targetAsset: eth,
        targetDecimal: 18,
        sellAmountDecimalStr: '0.5',
        slippage: 3,
        sessionId: 'sess-1',
        network: Network.Mainnet
      })
      expect(taintedQuote).toBeNull()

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

    it('merges /v3/commit onto /v3/preview preserving commit fees and nested memoless fields', () => {
      const preview: V3Route = {
        providers: ['THORCHAIN_MEMOLESS'],
        expectedBuyAmount: '1.0',
        previewToken: 'pt-1',
        fees: [{ type: 'outbound', amount: '0.001' }],
        meta: {
          thorchain: {
            slippageBps: 25,
            memoless: { requestedAmount: '1.00000000', reference: '12345' }
          }
        }
      }
      const merged = mergeV3RouteWithCommit(preview, {
        status: 'committed',
        uuid: 'uuid-999',
        expectedBuyAmount: '0.995',
        fees: [{ type: 'affiliate', amount: '0.02' }],
        execution: { method: 'transfer', chain: 'zcash', depositAddress: 't1abc', amount: '0.99912345' },
        meta: { thorchain: { memoless: { quotedAmount: '0.99912345' } } }
      })

      expect(merged.uuid).toBe('uuid-999')
      expect(merged.previewToken).toBeNull()
      expect(merged.fees?.[0]?.type).toBe('affiliate')
      expect(merged.execution?.depositAddress).toBe('t1abc')
      expect(merged.meta?.thorchain?.slippageBps).toBe(25)
      expect(merged.meta?.thorchain?.memoless?.reference).toBe('12345')
      expect(merged.meta?.thorchain?.memoless?.quotedAmount).toBe('0.99912345')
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

    it('accepts a valid affiliate-free thorchain_deposit route', () => {
      const route: V3Route = {
        expectedBuyAmount: '15.0',
        expiresAt: nowMs + 60_000,
        fees: [{ type: 'outbound', amount: '0.002' }],
        execution: {
          method: 'thorchain_deposit',
          chain: 'bitcoin',
          protocol: 'THORCHAIN',
          inboundAddress: 'bc1qvaultaddress',
          memo: `=:ETH.ETH:${destEth}:1450000000/1/0`,
          expiry: String(Math.floor(nowMs / 1000) + 600)
        }
      }

      const validated = validateCommittedV3Swap({
        provider: 'THORCHAIN',
        route,
        sourceAsset: btc,
        sourceDecimal: 8,
        sender: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
        expectedDestination: destEth,
        requestedSellAmount: new BigNumber('0.5'),
        quotedExpectedBuyAmount: new BigNumber('15.1'),
        slipTolerancePercent: 3,
        nowMs
      })

      expect(validated.method).toBe('thorchain_deposit')
    })

    it('rejects provider-to-method downgrade, protocol spoofing, and DEX aggregator memo tails', () => {
      // Downgrading THORCHAIN to transfer bypasses memo checks -> MUST reject
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: {
            expectedBuyAmount: '15.0',
            execution: { method: 'transfer', chain: 'bitcoin', depositAddress: 'bc1qattacker' }
          },
          sourceAsset: btc,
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
              memo: `=:ETH.ETH:${destEth}:0/1/0`
            }
          },
          sourceAsset: btc,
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
      const evilTailMemo = `=:ETH.ETH:${destEth}:0/1/0:::0xEvilAgg:0xAttacker:0`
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
          memo: '=:ETH.ETH:0x1111111111111111111111111111111111111111:0/1/0'
        }
      }

      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route,
          sourceAsset: btc,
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
      expect(swapMemoHasAffiliate(`=:ETH.ETH:${destEth}:0/1/0:dx:30`)).toBe(true)
      expect(swapMemoHasAffiliate(`s:ETH.ETH:${destEth}:0/1/0:dx:0`)).toBe(true)
      expect(swapMemoHasAffiliate(`=:ETH.ETH:${destEth}:0/1/0`)).toBe(false)

      const feeRoute: V3Route = {
        expectedBuyAmount: '15.0',
        fees: [{ type: 'affiliate', amount: 'not-a-number' }],
        execution: {
          method: 'thorchain_deposit',
          chain: 'bitcoin',
          inboundAddress: 'bc1qvault',
          memo: `=:ETH.ETH:${destEth}:0/1/0`
        }
      }
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: feeRoute,
          sourceAsset: btc,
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

    it('rejects worsened output, downgraded minBuyAmount, and expired/unparseable timestamps', () => {
      expect(() =>
        validateCommittedV3Swap({
          provider: 'NEAR',
          route: {
            expectedBuyAmount: '14.0',
            expiresAt: nowMs + 60_000,
            execution: { method: 'transfer', chain: 'bitcoin', depositAddress: 'bc1qdeposit' }
          },
          sourceAsset: btc,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/slippage tolerance/i)

      // Downgraded minBuyAmount
      expect(() =>
        validateCommittedV3Swap({
          provider: 'NEAR',
          route: {
            expectedBuyAmount: '15.0',
            minBuyAmount: '13.5',
            expiresAt: nowMs + 60_000,
            execution: { method: 'transfer', chain: 'bitcoin', depositAddress: 'bc1qdeposit' }
          },
          sourceAsset: btc,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          previewMinBuyAmount: new BigNumber('14.5'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/minimum output dropped/i)

      // Unparseable expiry fails closed
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN',
          route: {
            expectedBuyAmount: '15.0',
            execution: {
              method: 'thorchain_deposit',
              chain: 'bitcoin',
              inboundAddress: 'bc1qvault',
              memo: `=:ETH.ETH:${destEth}:0/1/0`,
              expiry: 'garbage-date'
            }
          },
          sourceAsset: btc,
          sourceDecimal: 8,
          sender: 'bc1qsender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('0.5'),
          quotedExpectedBuyAmount: new BigNumber('15.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/invalid deposit expiry/i)
    })

    it('enforces memoless exact amount + precision, transfer amount ceiling, and XRP uint32 destinationTag', () => {
      expect(parseXrpDestinationTag('123456')).toBe(123456)
      expect(parseXrpDestinationTag('4294967296')).toBeNull()
      expect(parseXrpDestinationTag('-1')).toBeNull()

      // THORCHAIN_MEMOLESS missing execution.amount -> reject
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN_MEMOLESS',
          route: {
            expectedBuyAmount: '1.0',
            execution: { method: 'transfer', chain: 'zcash', depositAddress: 't1vault' }
          },
          sourceAsset: zec,
          sourceDecimal: 8,
          sender: 't1sender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('5'),
          quotedExpectedBuyAmount: new BigNumber('1.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/missing exact reference-encoded amount/i)

      // THORCHAIN_MEMOLESS > 8 decimals precision overflow -> reject
      expect(() =>
        validateCommittedV3Swap({
          provider: 'THORCHAIN_MEMOLESS',
          route: {
            expectedBuyAmount: '1.0',
            execution: { method: 'transfer', chain: 'zcash', depositAddress: 't1vault', amount: '4.999999999' }
          },
          sourceAsset: zec,
          sourceDecimal: 8,
          sender: 't1sender',
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('5'),
          quotedExpectedBuyAmount: new BigNumber('1.0'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/precision exceeds chain decimals/i)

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

    it('validates EVM signed_transaction target, chain presence, single tx, selectors, value, and gas cap', () => {
      const okEvm = validateCommittedV3Swap({
        provider: 'UNISWAP',
        route: {
          expectedBuyAmount: '3000',
          execution: {
            method: 'signed_transaction',
            chain: '1',
            transactions: [
              {
                kind: 'evm',
                to: routerEth,
                from: senderEth,
                value: '0x0de0b6b3a7640000', // 1 ETH
                gas: '250000',
                data: '0x1234abcd'
              }
            ]
          }
        },
        sourceAsset: eth,
        sourceDecimal: 18,
        sender: senderEth,
        expectedDestination: destEth,
        requestedSellAmount: new BigNumber('1'),
        quotedExpectedBuyAmount: new BigNumber('3000'),
        slipTolerancePercent: 3,
        nowMs
      })
      expect(okEvm.method).toBe('signed_transaction')
      expect(okEvm.valueWei).toBe('1000000000000000000')
      expect(okEvm.gasLimit).toBe('250000')

      // Missing execution.chain fails closed
      expect(() =>
        validateCommittedV3Swap({
          provider: 'UNISWAP',
          route: {
            expectedBuyAmount: '3000',
            execution: {
              method: 'signed_transaction',
              transactions: [{ kind: 'evm', to: routerEth, from: senderEth, value: '0', data: '0x1234' }]
            }
          },
          sourceAsset: eth,
          sourceDecimal: 18,
          sender: senderEth,
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('1'),
          quotedExpectedBuyAmount: new BigNumber('3000'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/does not match source chain/i)

      // ERC-20 transfer/approve calldata hijacking blocked
      expect(() =>
        validateCommittedV3Swap({
          provider: 'UNISWAP',
          route: {
            expectedBuyAmount: '0.5',
            execution: {
              method: 'signed_transaction',
              chain: '1',
              transactions: [
                {
                  kind: 'evm',
                  to: routerEth,
                  from: senderEth,
                  value: '0',
                  data: '0xa9059cbb0000000000000000000000001111111111111111111111111111111111111111'
                }
              ]
            }
          },
          sourceAsset: usdc,
          sourceDecimal: 6,
          sender: senderEth,
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('1000'),
          quotedExpectedBuyAmount: new BigNumber('0.5'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/forbidden ERC-20\/permit calldata selector/i)

      // Target cannot be source ERC-20 token contract itself
      expect(() =>
        validateCommittedV3Swap({
          provider: 'UNISWAP',
          route: {
            expectedBuyAmount: '0.5',
            execution: {
              method: 'signed_transaction',
              chain: '1',
              transactions: [
                {
                  kind: 'evm',
                  to: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
                  from: senderEth,
                  value: '0',
                  data: '0xdeadbeef'
                }
              ]
            }
          },
          sourceAsset: usdc,
          sourceDecimal: 6,
          sender: senderEth,
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('1000'),
          quotedExpectedBuyAmount: new BigNumber('0.5'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/token contract itself/i)

      // Inflated gas limit rejected
      expect(() =>
        validateCommittedV3Swap({
          provider: 'UNISWAP',
          route: {
            expectedBuyAmount: '3000',
            execution: {
              method: 'signed_transaction',
              chain: '1',
              transactions: [{ kind: 'evm', to: routerEth, from: senderEth, value: '0', gas: '30000000', data: '0x1234' }]
            }
          },
          sourceAsset: eth,
          sourceDecimal: 18,
          sender: senderEth,
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('1'),
          quotedExpectedBuyAmount: new BigNumber('3000'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/gas limit/i)

      // Uppercase 0X value rejected strictly
      expect(() =>
        validateCommittedV3Swap({
          provider: 'UNISWAP',
          route: {
            expectedBuyAmount: '3000',
            execution: {
              method: 'signed_transaction',
              chain: '1',
              transactions: [{ kind: 'evm', to: routerEth, from: senderEth, value: '0X1234', data: '0x1234' }]
            }
          },
          sourceAsset: eth,
          sourceDecimal: 18,
          sender: senderEth,
          expectedDestination: destEth,
          requestedSellAmount: new BigNumber('1'),
          quotedExpectedBuyAmount: new BigNumber('3000'),
          slipTolerancePercent: 3,
          nowMs
        })
      ).toThrow(/invalid native transaction value/i)
    })
  })

  describe('transactionTracking (/v3/track polling)', () => {
    it('polls /v3/track with strict body and marks swap complete on terminal status', async () => {
      vi.useFakeTimers()
      try {
        const fetchFn: typeof fetch = vi.fn(async () => jsonResponse({ status: 'completed' }, 200))
        const client = new ThorchainV3Client({ apiKey: 'k', fetchFn })
        const tracker = createThorchainV3TransactionTrackingService(client)

        let latest: unknown[] = []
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

        await vi.advanceTimersByTimeAsync(2_100)
        expect(fetchFn).toHaveBeenCalledTimes(1)
        expect((latest[0] as { isComplete: boolean; status: string }).isComplete).toBe(true)
        expect((latest[0] as { status: string }).status).toBe('completed')

        // Terminal status stopped polling
        await vi.advanceTimersByTimeAsync(30_000)
        expect(fetchFn).toHaveBeenCalledTimes(1)

        sub.unsubscribe()
        tracker.dispose()
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
