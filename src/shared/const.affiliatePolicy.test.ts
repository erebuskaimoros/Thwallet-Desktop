import fs from 'fs'
import path from 'path'

import * as RD from '@devexperts/remote-data-ts'
import { Network } from '@xchainjs/xchain-client'
import { assetFromStringEx } from '@xchainjs/xchain-util'

import { registerAppCheckUpdatedHandler } from '../main/api/appUpdate'
import {
  Action,
  assertZeroAffiliateSwapMemo,
  getProtocolPoolMemo,
  getSwapMemo,
  hasSwapMemoAffiliate,
  updateMemo
} from '../renderer/helpers/memoHelper'
import {
  ASGARDEX_ADDRESS,
  ASGARDEX_AFFILIATE_BROKERS_ADDRESS,
  ASGARDEX_AFFILIATE_FEE,
  ASGARDEX_AFFILIATE_FEE_MIN,
  ASGARDEX_ONECLICK_AFFILIATE_FEE,
  ASGARDEX_ONECLICK_ANY_INPUT_ADDRESS,
  ASGARDEX_THORNAME,
  ExternalUrl,
  getAsgardexAffiliateFee,
  getAsgardexThorname
} from './const'

/**
 * Thwallet Desktop Zero-Affiliate & Upstream Isolation Policy Guard.
 *
 * Equivalent to `ThorChainAffiliatePolicyTest` on Android/iOS. Treat any
 * upstream merge that reintroduces `dx`, affiliate bps, Chainflip broker
 * commissions, OneClick fee pots, or upstream auto-update/release targets
 * as a release blocker.
 */
describe('Thwallet Desktop zero-affiliate policy', () => {
  it('zeros all affiliate constants and getters across all networks', () => {
    expect(ASGARDEX_ADDRESS).toBe('')
    expect(ASGARDEX_AFFILIATE_FEE).toBe(0)
    expect(ASGARDEX_ONECLICK_AFFILIATE_FEE).toBe(0)
    expect(ASGARDEX_THORNAME).toBeUndefined()
    expect(ASGARDEX_AFFILIATE_BROKERS_ADDRESS).toBe('')
    expect(ASGARDEX_ONECLICK_ANY_INPUT_ADDRESS).toBe('')
    expect(ASGARDEX_AFFILIATE_FEE_MIN).toBe(Number.POSITIVE_INFINITY)

    for (const network of [Network.Mainnet, Network.Stagenet, Network.Testnet]) {
      expect(getAsgardexThorname(network)).toBeUndefined()
      expect(getAsgardexAffiliateFee(network)).toBeUndefined()
    }
  })

  it('produces affiliate-free swap and protocol-pool memos', () => {
    const eth = assetFromStringEx('ETH.ETH')!
    const swapMemo = getSwapMemo({
      targetAsset: eth,
      targetAddress: '0x9858effd232b4033e47d90003d41ec34ecaeda94',
      streamingInterval: 1,
      streamingQuantity: 0,
      affiliateName: undefined,
      affiliateBps: undefined
    })
    expect(swapMemo).toBe('=:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:0/1/0')
    expect(swapMemo).not.toContain(':dx')

    const poolWithdraw = getProtocolPoolMemo({
      action: Action.withdraw,
      bps: 10000,
      network: Network.Mainnet
    })
    expect(poolWithdraw).toBe('POOL-:10000')
    expect(poolWithdraw).not.toContain(':dx')
    expect(poolWithdraw.endsWith(':')).toBe(false)
  })

  it('strips any legacy :dx:<bps> suffix on all networks as defense in depth', () => {
    const mainnet = updateMemo('=:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:100/1/0:dx:30', Network.Mainnet)
    expect(mainnet).toBe('=:e:0x9858effd232b4033e47d90003d41ec34ecaeda94:100/1/0')
    expect(mainnet).not.toContain(':dx')

    const stagenet = updateMemo('=:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:100/1/0:dx:0', Network.Stagenet)
    expect(stagenet).toBe('=:e:0x9858effd232b4033e47d90003d41ec34ecaeda94:100/1/0')
  })

  it('points ExternalUrl repository and release links to Thwallet-Desktop, not upstream ASGARDEX', () => {
    expect(ExternalUrl.GITHUB_REPO).toBe('https://github.com/erebuskaimoros/Thwallet-Desktop')
    expect(ExternalUrl.GITHUB_RELEASE).toContain('erebuskaimoros/Thwallet-Desktop')
    expect(ExternalUrl.LICENSE).toContain('erebuskaimoros/Thwallet-Desktop')
    expect(ExternalUrl.GITHUB_REPO).not.toContain('asgardex/asgardex-desktop')
  })

  it('verifies swap/aggregator source files do not reintroduce affiliate params or upstream referrals', () => {
    const repoRoot = path.resolve(__dirname, '../..')
    const guardedFiles = [
      'src/renderer/store/aggregator/actions.ts',
      'src/renderer/store/aggregator/client.ts',
      'src/renderer/hooks/useSwapFees.ts',
      'src/renderer/hooks/useSwapQuote.ts',
      'src/renderer/components/swap/TradeSwap.tsx',
      'src/renderer/components/deposit/add/SymDeposit.tsx'
    ]

    for (const relPath of guardedFiles) {
      const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf-8')
      expect(content, `${relPath} must not reference ASGARDEX_THORNAME`).not.toContain('ASGARDEX_THORNAME')
      expect(content, `${relPath} must not reference ASGARDEX_AFFILIATE_FEE`).not.toContain('ASGARDEX_AFFILIATE_FEE')
      expect(content, `${relPath} must not pass oneClickReferral: 'asgardex'`).not.toContain("oneClickReferral: 'asgardex'")
      expect(content, `${relPath} must not set affiliateAddress`).not.toMatch(/affiliateAddress\s*:/)
      expect(content, `${relPath} must not set affiliateBps: 0`).not.toMatch(/affiliateBps\s*:\s*\d/)
    }
  })

  it('rejects arbitrary affiliate swap memos (not just :dx:<bps>) at execution time', () => {
    expect(hasSwapMemoAffiliate('=:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:100/1/0')).toBe(false)
    expect(hasSwapMemoAffiliate('=:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:100/1/0:ss:50')).toBe(true)
    expect(hasSwapMemoAffiliate('s:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:100/1/0::15')).toBe(true)
    expect(() =>
      assertZeroAffiliateSwapMemo('=:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:100/1/0:customaff:25')
    ).toThrow(/affiliate fee/i)
    expect(() =>
      assertZeroAffiliateSwapMemo('=:ETH.ETH:0x9858effd232b4033e47d90003d41ec34ecaeda94:100/1/0')
    ).not.toThrow()
  })

  it('isolates Vultisig storage to Thwallet VULTISIG_DIR and never mounts or auto-imports ~/.vultisig', () => {
    const repoRoot = path.resolve(__dirname, '../..')
    const sdkSrc = fs.readFileSync(path.join(repoRoot, 'src/main/api/mpc/sdk.ts'), 'utf-8')
    const migrationSrc = fs.readFileSync(path.join(repoRoot, 'src/main/api/storageMigration.ts'), 'utf-8')
    const builderCfg = fs.readFileSync(path.join(repoRoot, '.electronbuildrc.config.js'), 'utf-8')

    expect(sdkSrc).toContain('new FileStorage({ basePath: VULTISIG_DIR })')
    expect(sdkSrc).not.toContain('if (isFlatpak())')
    expect(migrationSrc).not.toContain("'.vultisig'")
    expect(builderCfg).not.toContain('--filesystem=~/.vultisig')
  })

  it('returns an explicit disabled status from the app updater instead of claiming up-to-date', async () => {
    let handler: (() => Promise<unknown>) | undefined
    registerAppCheckUpdatedHandler({
      handle: (_channel: string, fn: () => Promise<unknown>) => {
        handler = fn
      }
    } as unknown as Parameters<typeof registerAppCheckUpdatedHandler>[0])

    expect(handler).toBeDefined()
    const result = await handler!()
    expect(result).toEqual(RD.success({ status: 'disabled' }))
  })
})
