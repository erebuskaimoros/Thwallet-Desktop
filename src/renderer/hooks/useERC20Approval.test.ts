import { act, createElement } from 'react'

import * as RD from '@devexperts/remote-data-ts'
import { Network } from '@xchainjs/xchain-client'
import { baseAmount } from '@xchainjs/xchain-util'
import { option as O } from 'fp-ts'
import { createRoot } from 'react-dom/client'
import * as Rx from 'rxjs'
import { describe, expect, it, vi } from 'vitest'

import { WalletType } from '../../shared/wallet/types'
import { ApproveParams, IsApproveParams } from '../services/evm/types'
import { useERC20Approval } from './useERC20Approval'

describe('useERC20Approval', () => {
  it('preserves finite approval amount through both isApproved check and approve submission', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const exactAmount = baseAmount('250000000', 6) // 250 USDC
    const checkedParams: IsApproveParams[] = []
    const submittedParams: ApproveParams[] = []

    const isApprovedERC20Token$ = vi.fn((params: IsApproveParams) => {
      checkedParams.push(params)
      return Rx.of(RD.success(false))
    })

    const approveERC20Token$ = vi.fn((params: ApproveParams) => {
      submittedParams.push(params)
      return Rx.of(RD.success('0xapprovetxhash'))
    })

    const oApproveParams: O.Option<ApproveParams> = O.some({
      network: Network.Mainnet,
      walletType: WalletType.Keystore,
      walletAccount: 1,
      walletIndex: 2,
      hdMode: 'metamask',
      contractAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      spenderAddress: '0xD37BbE5744D730a1d98d8DC97c42F0Ca46aD7146',
      fromAddress: '0x9858effd232b4033e47d90003d41ec34ecaeda94',
      amount: exactAmount
    })

    let hookApi: ReturnType<typeof useERC20Approval> | undefined
    const Harness = () => {
      hookApi = useERC20Approval({
        isApprovedERC20Token$,
        approveERC20Token$,
        oApproveParams,
        network: Network.Mainnet
      })
      return null
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(createElement(Harness))
      })

      expect(checkedParams).toHaveLength(1)
      expect(checkedParams[0].amount?.amount().toFixed(0)).toBe('250000000')

      await act(async () => {
        hookApi?.submitApproveTx()
      })

      expect(submittedParams).toHaveLength(1)
      expect(submittedParams[0].amount?.amount().toFixed(0)).toBe('250000000')
      expect(submittedParams[0].walletAccount).toBe(1)
      expect(submittedParams[0].walletIndex).toBe(2)
      expect(submittedParams[0].hdMode).toBe('metamask')
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })
})
