import { BTCChain } from '@xchainjs/xchain-bitcoin'
import { Network } from '@xchainjs/xchain-client'
import { ETHChain } from '@xchainjs/xchain-ethereum'
import { SOLChain } from '@xchainjs/xchain-solana'
import { THORChain } from './chainIds'

import { getChainDerivationPath, getKeystoreDerivation } from './derivationPath'

describe('shared/utils/derivationPath — getKeystoreDerivation', () => {
  it('THOR default account/index → standard prefix + index 0', () => {
    const { rootDerivationPaths, walletIndex } = getKeystoreDerivation(THORChain, {
      hdMode: 'default',
      account: 0,
      index: 0
    })
    expect(rootDerivationPaths[Network.Mainnet]).toBe("m/44'/931'/0'/0/")
    expect(walletIndex).toBe(0)
  })

  it('THOR account 2 / index 5 → account in prefix, index returned', () => {
    const { rootDerivationPaths, walletIndex } = getKeystoreDerivation(THORChain, {
      hdMode: 'default',
      account: 2,
      index: 5
    })
    expect(rootDerivationPaths[Network.Mainnet]).toBe("m/44'/931'/2'/0/")
    expect(walletIndex).toBe(5)
  })

  it('ETH metamask mode → shared-account prefix', () => {
    const { rootDerivationPaths } = getKeystoreDerivation(ETHChain, { hdMode: 'metamask', account: 3, index: 1 })
    // metamask uses a fixed account segment (m/44'/60'/0'/0/)
    expect(rootDerivationPaths[Network.Mainnet]).toBe("m/44'/60'/0'/0/")
  })

  it('ETH ledgerlive mode → account varies in the path', () => {
    const { rootDerivationPaths } = getKeystoreDerivation(ETHChain, { hdMode: 'ledgerlive', account: 3, index: 1 })
    expect(rootDerivationPaths[Network.Mainnet]).toBe("m/44'/60'/3'/0/")
  })

  it('BTC testnet honors coin-type 1', () => {
    const { rootDerivationPaths } = getKeystoreDerivation(BTCChain, { hdMode: 'p2wpkh', account: 0, index: 0 })
    expect(rootDerivationPaths[Network.Testnet]).toBe("m/84'/1'/0'/0/")
    expect(rootDerivationPaths[Network.Mainnet]).toBe("m/84'/0'/0'/0/")
  })

  it('customPath wins: prefix + trailing index extracted', () => {
    const { rootDerivationPaths, walletIndex } = getKeystoreDerivation(ETHChain, {
      hdMode: 'default',
      account: 0,
      index: 0,
      customPath: "m/44'/60'/7'/0/9"
    })
    expect(rootDerivationPaths[Network.Mainnet]).toBe("m/44'/60'/7'/0/")
    expect(walletIndex).toBe(9)
  })

  it('rejects custom paths with a hardened final segment on secp256k1 chains', () => {
    expect(() =>
      getKeystoreDerivation(ETHChain, {
        hdMode: 'default',
        account: 0,
        index: 0,
        customPath: "m/44'/60'/0'/0/9'"
      })
    ).toThrow(/Hardened final path segment/)
  })

  it('SOL default account/index → m/44\'/501\'/0\'/0\' (Thwallet Mobile parity)', () => {
    expect(getChainDerivationPath(SOLChain, 0, 0).path).toBe("m/44'/501'/0'/0'")
    const { rootDerivationPaths, walletIndex } = getKeystoreDerivation(SOLChain, {
      hdMode: 'default',
      account: 0,
      index: 0
    })
    expect(rootDerivationPaths[Network.Mainnet]).toBe("m/44'/501'/0'/")
    expect(walletIndex).toBe(0)
  })

  it('SOL customPath supports legacy 3-segment hardened path and rejects unhardened final segment', () => {
    const legacy = getKeystoreDerivation(SOLChain, {
      hdMode: 'default',
      account: 0,
      index: 0,
      customPath: "m/44'/501'/0'"
    })
    expect(legacy.rootDerivationPaths[Network.Mainnet]).toBe("m/44'/501'/")
    expect(legacy.walletIndex).toBe(0)

    expect(() =>
      getKeystoreDerivation(SOLChain, {
        hdMode: 'default',
        account: 0,
        index: 0,
        customPath: "m/44'/501'/0'/0"
      })
    ).toThrow(/Hardened final path segment is required/)

    expect(() =>
      getKeystoreDerivation(SOLChain, {
        hdMode: 'default',
        account: 0,
        index: 0,
        customPath: "m/44'/501'/0/0'"
      })
    ).toThrow(/Hardened final path segment is required/)
  })
})
