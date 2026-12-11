import { Client as AvaxClient, AVAXChain, defaultAvaxParams } from '@xchainjs/xchain-avax'
import { Client as BaseClient, BASEChain, defaultBaseParams } from '@xchainjs/xchain-base'
import { Client as BtcClient, BTCChain, defaultBTCParams } from '@xchainjs/xchain-bitcoin'
import { Client as BchClient, BCHChain, defaultBchParams } from '@xchainjs/xchain-bitcoincash'
import { Client as BscClient, BSCChain, defaultBscParams } from '@xchainjs/xchain-bsc'
import { Network } from '@xchainjs/xchain-client'
import { Client as CosmosClient, defaultClientConfig as defaultCosmosConfig } from '@xchainjs/xchain-cosmos'
import { Client as DogeClient, DOGEChain, defaultDogeParams } from '@xchainjs/xchain-doge'
import { Client as EthClient, ETHChain, defaultEthParams } from '@xchainjs/xchain-ethereum'
import { Client as LtcClient, LTCChain, defaultLtcParams } from '@xchainjs/xchain-litecoin'
import { Client as MayaClient, defaultClientConfig as defaultMayaConfig } from '@xchainjs/xchain-mayachain'
import { Client as XrpClient, XRPChain, defaultXRPParams } from '@xchainjs/xchain-ripple'
import { Client as SolClient, SOLChain, defaultSolanaParams } from '@xchainjs/xchain-solana'
import { Client as ThorClient, defaultClientConfig as defaultThorConfig } from '@xchainjs/xchain-thorchain'
import { Client as TronClient, TRONChain, defaultTRONParams } from '@xchainjs/xchain-tron'
import { Client as ZecClient, defaultZECParams } from '@xchainjs/xchain-zcash'

import { DEFAULT_KEYSTORE_CHAIN_HD_SETTINGS } from '../wallet/types'
import { GAIAChain, MAYAChain, THORChain, ZECChain } from './chainIds'
import { getChainDerivationPath, getKeystoreDerivation } from './derivationPath'

/**
 * Golden HD derivation parity suite across all 13 external THORChain chains + THOR + MAYA.
 *
 * Ensures that importing a BIP-39 mnemonic from Thwallet Mobile (Android / iOS) into
 * Thwallet Desktop recovers the exact same account-0, index-0 mainnet address across
 * every chain (with ZEC explicitly documented as transparent-only P2PKH in Desktop v1).
 */
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('Thwallet Mobile <-> Desktop 15-chain HD derivation parity', () => {
  it('derives identical account-0 index-0 mainnet addresses across all 15 THORChain-ecosystem chains', async () => {
    const derive = <T extends { getAddressAsync: (index?: number) => Promise<string> }>(
      chain: Parameters<typeof getKeystoreDerivation>[0],
      expectedPath: string,
      buildClient: (rootDerivationPaths: ReturnType<typeof getKeystoreDerivation>['rootDerivationPaths']) => T
    ) => {
      expect(getChainDerivationPath(chain, 0, 0, Network.Mainnet, DEFAULT_KEYSTORE_CHAIN_HD_SETTINGS.hdMode).path).toBe(
        expectedPath
      )
      const { rootDerivationPaths, walletIndex } = getKeystoreDerivation(chain, DEFAULT_KEYSTORE_CHAIN_HD_SETTINGS)
      expect(walletIndex).toBe(0)
      const client = buildClient(rootDerivationPaths)
      return client.getAddressAsync(walletIndex)
    }

    const addresses = {
      THOR: await derive(
        THORChain,
        "m/44'/931'/0'/0/0",
        (rootDerivationPaths) =>
          new ThorClient({ ...defaultThorConfig, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      MAYA: await derive(
        MAYAChain,
        "m/44'/931'/0'/0/0",
        (rootDerivationPaths) =>
          new MayaClient({ ...defaultMayaConfig, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      BTC: await derive(
        BTCChain,
        "m/84'/0'/0'/0/0",
        (rootDerivationPaths) =>
          new BtcClient({ ...defaultBTCParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      BCH: await derive(
        BCHChain,
        "m/44'/145'/0'/0/0",
        (rootDerivationPaths) =>
          new BchClient({ ...defaultBchParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      LTC: await derive(
        LTCChain,
        "m/84'/2'/0'/0/0",
        (rootDerivationPaths) =>
          new LtcClient({ ...defaultLtcParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      DOGE: await derive(
        DOGEChain,
        "m/44'/3'/0'/0/0",
        (rootDerivationPaths) =>
          new DogeClient({ ...defaultDogeParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      ETH: await derive(
        ETHChain,
        "m/44'/60'/0'/0/0",
        (rootDerivationPaths) =>
          new EthClient({ ...defaultEthParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      BSC: await derive(
        BSCChain,
        "m/44'/60'/0'/0/0",
        (rootDerivationPaths) =>
          new BscClient({ ...defaultBscParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      AVAX: await derive(
        AVAXChain,
        "m/44'/60'/0'/0/0",
        (rootDerivationPaths) =>
          new AvaxClient({ ...defaultAvaxParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      BASE: await derive(
        BASEChain,
        "m/44'/60'/0'/0/0",
        (rootDerivationPaths) =>
          new BaseClient({ ...defaultBaseParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      GAIA: await derive(
        GAIAChain,
        "m/44'/118'/0'/0/0",
        (rootDerivationPaths) =>
          new CosmosClient({
            ...defaultCosmosConfig,
            rootDerivationPaths,
            network: Network.Mainnet,
            phrase: TEST_MNEMONIC
          })
      ),
      XRP: await derive(
        XRPChain,
        "m/44'/144'/0'/0/0",
        (rootDerivationPaths) =>
          new XrpClient({ ...defaultXRPParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      TRON: await derive(
        TRONChain,
        "m/44'/195'/0'/0/0",
        (rootDerivationPaths) =>
          new TronClient({ ...defaultTRONParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      ),
      SOL: await derive(
        SOLChain,
        "m/44'/501'/0'/0'",
        (rootDerivationPaths) =>
          new SolClient({
            ...defaultSolanaParams,
            rootDerivationPaths,
            network: Network.Mainnet,
            phrase: TEST_MNEMONIC
          })
      ),
      ZEC: await derive(
        ZECChain,
        "m/44'/133'/0'/0/0",
        (rootDerivationPaths) =>
          new ZecClient({ ...defaultZECParams, rootDerivationPaths, network: Network.Mainnet, phrase: TEST_MNEMONIC })
      )
    }

    expect(addresses).toEqual({
      THOR: 'thor1gm00vwsfcp48enm4uv9e5dhm37jtd0ye27wrx0',
      MAYA: 'maya1gm00vwsfcp48enm4uv9e5dhm37jtd0ye2fs0sl',
      BTC: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
      BCH: 'qqyx49mu0kkn9ftfj6hje6g2wfer34yfnq5tahq3q6',
      LTC: 'ltc1qjmxnz78nmc8nq77wuxh25n2es7rzm5c2rkk4wh',
      DOGE: 'DBus3bamQjgJULBJtYXpEzDWQRwF5iwxgC',
      ETH: '0x9858effd232b4033e47d90003d41ec34ecaeda94',
      BSC: '0x9858effd232b4033e47d90003d41ec34ecaeda94',
      AVAX: '0x9858effd232b4033e47d90003d41ec34ecaeda94',
      BASE: '0x9858effd232b4033e47d90003d41ec34ecaeda94',
      GAIA: 'cosmos19rl4cm2hmr8afy4kldpxz3fka4jguq0auqdal4',
      XRP: 'rHsMGQEkVNJmpGWs8XUBoTBiAAbwxZN5v3',
      TRON: 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH',
      SOL: 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk',
      ZEC: 't1XVXWCvpMgBvUaed4XDqWtgQgJSu1Ghz7F'
    })
  })
})
