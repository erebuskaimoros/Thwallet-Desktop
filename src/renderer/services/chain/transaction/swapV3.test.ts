import * as RD from '@devexperts/remote-data-ts'
import { assetFromStringEx, baseAmount } from '@xchainjs/xchain-util'
import BigNumber from 'bignumber.js'
import { option as O } from 'fp-ts'
import * as Rx from 'rxjs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { THORChain } from '../../../../shared/utils/chainIds'
import { WalletType } from '../../../../shared/wallet/types'
import { validateCommittedV3Swap } from '../../thorchainV3/validation'

const mocks = vi.hoisted(() => ({
  sendTx$: vi.fn(),
  sendPoolTx$: vi.fn(),
  thorValidateAndResolvePool$: vi.fn(),
  mayaValidateAndResolvePool$: vi.fn(),
  checkMemolessReference$: vi.fn()
}))

vi.mock('./common', () => ({
  sendTx$: mocks.sendTx$,
  sendPoolTx$: mocks.sendPoolTx$
}))

vi.mock('../../midgard/thorMidgard/service', () => ({
  service: {
    pools: {
      validatePool$: vi.fn(),
      validateAndResolvePool$: mocks.thorValidateAndResolvePool$
    },
    validateNode$: vi.fn(() => Rx.of(RD.success(true)))
  }
}))

vi.mock('../../midgard/mayaMidgard/service', () => ({
  service: {
    pools: {
      validatePool$: vi.fn(),
      validateAndResolvePool$: mocks.mayaValidateAndResolvePool$
    },
    validateNode$: vi.fn(() => Rx.of(RD.success(true)))
  }
}))

vi.mock('../../thorchain', () => ({
  checkMemolessReference$: mocks.checkMemolessReference$,
  getTxStatus$: vi.fn()
}))

import { swapV3$ } from './swap'

const collectEmissions = <T>(obs$: Rx.Observable<T>): Promise<T[]> =>
  new Promise((resolve, reject) => {
    const out: T[] = []
    obs$.subscribe({
      next: (v) => out.push(v),
      error: reject,
      complete: () => resolve(out)
    })
  })

describe('services/chain/transaction/swapV3$', () => {
  const btc = assetFromStringEx('BTC.BTC')!
  const eth = assetFromStringEx('ETH.ETH')!
  const destEth = '0x9858effd232b4033e47d90003d41ec34ecaeda94'

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('runs live vault consensus + THORNode memoless preflight, dispatches exact amount with sendMax=false, and emits txHash without waiting on /signed', async () => {
    const validated = validateCommittedV3Swap({
      provider: 'THORCHAIN_MEMOLESS',
      route: {
        expectedBuyAmount: '1.0',
        minBuyAmount: '0.97',
        execution: {
          method: 'transfer',
          chain: 'bitcoin',
          depositAddress: 'bc1qconsensusvault',
          amount: '0.10012345'
        },
        meta: { thorchain: { memoless: { reference: '12345' } } }
      },
      sourceAsset: btc,
      targetAsset: eth,
      sourceDecimal: 8,
      sender: 'bc1qsender',
      expectedDestination: destEth,
      requestedSellAmount: new BigNumber('0.2'),
      quotedExpectedBuyAmount: new BigNumber('1.0'),
      previewMinBuyAmount: new BigNumber('0.97'),
      slipTolerancePercent: 3
    })

    mocks.thorValidateAndResolvePool$.mockReturnValue(
      Rx.of(
        RD.success({
          protocol: THORChain,
          chain: 'BTC',
          address: 'bc1qconsensusvault',
          router: O.none,
          halted: false
        })
      )
    )
    mocks.checkMemolessReference$.mockReturnValue(
      Rx.of(
        RD.success({
          reference: '12345',
          available: false,
          can_register: false,
          expires_at: '20000000',
          usage_count: '0',
          max_use: '1',
          memo: `=:ETH.ETH:${destEth}:97000000/1/0`
        })
      )
    )
    mocks.sendTx$.mockReturnValue(Rx.of(RD.success('0xbroadcastedhash')))

    // Simulate a /v3/signed call that never resolves — swapV3$ must STILL emit RD.success immediately
    let signedArgs: [string, string] | null = null
    const hangingRegisterSigned = vi.fn((txHash: string, uuid: string) => {
      signedArgs = [txHash, uuid]
      return new Promise<void>(() => undefined)
    })

    const emissions = await collectEmissions(
      swapV3$(
        {
          validated,
          uuid: 'uuid-memoless-1',
          asset: btc,
          amount: baseAmount('20000000', 8),
          walletType: WalletType.Keystore,
          sender: 'bc1qsender',
          walletAccount: 0,
          walletIndex: 0,
          hdMode: 'p2wpkh',
          protocol: THORChain,
          // Even when UI had sendMax=true, committed transfers MUST force sendMax:false & exactAmount:true
          sendMax: true
        },
        hangingRegisterSigned
      )
    )

    expect(mocks.thorValidateAndResolvePool$).toHaveBeenCalledTimes(1)
    expect(mocks.checkMemolessReference$).toHaveBeenCalledWith('BTC.BTC', '10012345')
    expect(mocks.sendTx$).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient: 'bc1qconsensusvault',
        sendMax: false,
        exactAmount: true,
        memo: ''
      })
    )
    expect(mocks.sendTx$.mock.calls[0][0].amount.amount().toFixed(0)).toBe('10012345')
    expect(emissions.some((s) => RD.isSuccess(s.swapTx) && s.swapTx.value === '0xbroadcastedhash')).toBe(true)
    expect(signedArgs).toEqual(['0xbroadcastedhash', 'uuid-memoless-1'])

    // Re-dispatching the same committed UUID is blocked one-shot
    const dupEmissions = await collectEmissions(
      swapV3$({
        validated,
        uuid: 'uuid-memoless-1',
        asset: btc,
        amount: baseAmount('20000000', 8),
        walletType: WalletType.Keystore,
        sender: 'bc1qsender',
        walletAccount: 0,
        walletIndex: 0,
        hdMode: 'p2wpkh',
        protocol: THORChain
      })
    )
    expect(mocks.sendTx$).toHaveBeenCalledTimes(1)
    expect(RD.isFailure(dupEmissions[0].swapTx)).toBe(true)
  })

  it('refuses to sign memoless transfer when THORNode memo/check resolves to a hijacked destination', async () => {
    const validated = validateCommittedV3Swap({
      provider: 'THORCHAIN_MEMOLESS',
      route: {
        expectedBuyAmount: '1.0',
        minBuyAmount: '0.97',
        execution: {
          method: 'transfer',
          chain: 'bitcoin',
          depositAddress: 'bc1qconsensusvault',
          amount: '0.10012345'
        }
      },
      sourceAsset: btc,
      targetAsset: eth,
      sourceDecimal: 8,
      sender: 'bc1qsender',
      expectedDestination: destEth,
      requestedSellAmount: new BigNumber('0.2'),
      quotedExpectedBuyAmount: new BigNumber('1.0'),
      previewMinBuyAmount: new BigNumber('0.97'),
      slipTolerancePercent: 3
    })

    mocks.thorValidateAndResolvePool$.mockReturnValue(
      Rx.of(
        RD.success({
          protocol: THORChain,
          chain: 'BTC',
          address: 'bc1qconsensusvault',
          router: O.none,
          halted: false
        })
      )
    )
    mocks.checkMemolessReference$.mockReturnValue(
      Rx.of(
        RD.success({
          reference: '12345',
          available: false,
          can_register: false,
          expires_at: '20000000',
          usage_count: '0',
          max_use: '1',
          memo: '=:ETH.ETH:0x1111111111111111111111111111111111111111:97000000/1/0'
        })
      )
    )

    const emissions = await collectEmissions(
      swapV3$({
        validated,
        uuid: 'uuid-memoless-hijack',
        asset: btc,
        amount: baseAmount('20000000', 8),
        walletType: WalletType.Keystore,
        sender: 'bc1qsender',
        walletAccount: 0,
        walletIndex: 0,
        hdMode: 'p2wpkh',
        protocol: THORChain
      })
    )

    expect(mocks.sendTx$).not.toHaveBeenCalled()
    const last = emissions[emissions.length - 1]
    expect(RD.isFailure(last.swapTx)).toBe(true)
    if (RD.isFailure(last.swapTx)) {
      expect(last.swapTx.error.msg).toMatch(/destination does not match/i)
    }
  })

  it('dispatches verified consensus vault/router and validated expiry on thorchain_deposit', async () => {
    const expirySec = Math.floor(Date.now() / 1000) + 300
    const routerEth = '0xD37BbE5744D730a1d98d8DC97c42F0Ca46aD7146'
    const vaultEth = '0x1234567890abcdef1234567890abcdef12345678'

    const validated = validateCommittedV3Swap({
      provider: 'THORCHAIN',
      route: {
        expectedBuyAmount: '0.5',
        minBuyAmount: '0.485',
        execution: {
          method: 'thorchain_deposit',
          chain: '1',
          protocol: 'THORCHAIN',
          inboundAddress: vaultEth.toUpperCase().replace('0X', '0x'),
          memo: '=:b:bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu:48500000/1/0',
          delivery: { kind: 'evm_contract_call', router: routerEth.toLowerCase() },
          expiry: String(expirySec)
        }
      },
      sourceAsset: eth,
      targetAsset: btc,
      sourceDecimal: 18,
      sender: destEth,
      expectedDestination: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
      requestedSellAmount: new BigNumber('10'),
      quotedExpectedBuyAmount: new BigNumber('0.5'),
      previewMinBuyAmount: new BigNumber('0.485'),
      slipTolerancePercent: 3
    })

    mocks.thorValidateAndResolvePool$.mockReturnValue(
      Rx.of(
        RD.success({
          protocol: THORChain,
          chain: 'ETH',
          address: vaultEth,
          router: O.some(routerEth),
          halted: false
        })
      )
    )
    mocks.sendPoolTx$.mockReturnValue(Rx.of(RD.success('0xdepositTx')))

    const emissions = await collectEmissions(
      swapV3$({
        validated,
        uuid: 'uuid-deposit-1',
        asset: eth,
        amount: baseAmount('10000000000000000000', 18),
        walletType: WalletType.Keystore,
        sender: destEth,
        walletAccount: 0,
        walletIndex: 0,
        hdMode: 'ledgerlive',
        protocol: THORChain
      })
    )

    expect(mocks.sendPoolTx$).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient: vaultEth,
        router: O.some(routerEth),
        expiry: expirySec
      })
    )
    expect(emissions.some((s) => RD.isSuccess(s.swapTx) && s.swapTx.value === '0xdepositTx')).toBe(true)
  })
})
