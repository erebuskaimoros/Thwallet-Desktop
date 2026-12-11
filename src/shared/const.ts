import { Network } from '@xchainjs/xchain-client'

import pkg from '../../package.json'
import { DEFAULT_USER_ASSETS } from '../renderer/const'
import { AssetFavouritesStorageEncoded, PoolsStorageEncoded } from './api/io'
import {
  StoreFilesContent,
  UserAssetStorage,
  UserBondProvidersStorage,
  UserChainStorage,
  UserNodesStorage,
  UserTrustedAddressStorage
} from './api/types'
import { DEFAULT_ARB_RPC_URLS } from './arb/const'
import { DEFAULT_AVAX_RPC_URLS } from './avax/const'
import { DEFAULT_BASE_RPC_URLS } from './base/const'
import { DEFAULT_BSC_RPC_URLS } from './bsc/const'
import { DEFAULT_ETH_RPC_URLS } from './ethereum/const'
import { DEFAULT_EVM_HD_MODE } from './evm/types'
import { DEFAULT_LOCALE } from './i18n/const'
import { DEFAULT_MAYANODE_API_URLS, DEFAULT_MAYANODE_RPC_URLS } from './mayachain/const'
import { DEFAULT_MIDGARD_MAYA_URLS } from './mayaMidgard/const'
import { DEFAULT_MIDGARD_URLS } from './midgard/const'
import { DEFAULT_THORNODE_API_URLS, DEFAULT_THORNODE_RPC_URLS } from './thorchain/const'
import { DEFAULT_ENABLED_CHAINS, EnabledChain } from './utils/chain'
import { envOrDefault } from './utils/env'

// Thwallet Desktop zero-affiliate policy:
// Direct THORChain, MAYAChain, Chainflip, and OneClick swaps MUST NOT charge
// a wallet affiliate fee or attach an upstream affiliate THORName (`dx`).
// Network, liquidity, outbound, slip, and gas costs still apply.
export const ASGARDEX_ADDRESS = ''
// Lowercase productName; same identity as main-process APP_NAME.
export const ASGARDEX_NAME = pkg.productName.toLowerCase()

/** Wallet affiliate fee in basis points — always 0 in Thwallet Desktop. */
export const ASGARDEX_AFFILIATE_FEE = 0
export const ASGARDEX_ONECLICK_AFFILIATE_FEE = 0
export const ASGARDEX_THORNAME: string | undefined = undefined

// Chainflip broker URL (optional; affiliate brokers are permanently disabled)
export const ASGARDEX_BROKER_URL = envOrDefault(import.meta.env.VITE_ASGARDEX_BROKER_URL, '')
export const ASGARDEX_AFFILIATE_BROKERS_ADDRESS = '' as const

// OneClick (NEAR Intents) optional API key (anonymous works; no affiliate fee pot)
export const ASGARDEX_ONECLICK_API_KEY = envOrDefault(import.meta.env.VITE_ASGARDEX_ONECLICK_API_KEY, '')
export const ASGARDEX_ONECLICK_ANY_INPUT_ADDRESS = ''

export const getAsgardexThorname = (_network: Network): string | undefined => undefined

export const getAsgardexAffiliateFee = (_network: Network): number | undefined => undefined

// Affiliate Fee min apply value (never triggered under zero-affiliate policy)
export const ASGARDEX_AFFILIATE_FEE_MIN = Number.POSITIVE_INFINITY

export enum ExternalUrl {
  DOCSTHOR = 'https://docs.thorchain.org',
  DOCSMAYA = 'https://docs.mayaprotocol.com/',
  DISCORD = 'https://github.com/erebuskaimoros/Thwallet-Desktop',
  GITHUB_REPO = `https://github.com/erebuskaimoros/Thwallet-Desktop`,
  GITHUB_RELEASE = `https://github.com/erebuskaimoros/Thwallet-Desktop/releases/tag/v`,
  TWITTER = 'https://github.com/erebuskaimoros/Thwallet-Desktop',
  ASGARDEX = 'https://github.com/erebuskaimoros/Thwallet-Desktop',
  LICENSE = 'https://github.com/erebuskaimoros/Thwallet-Desktop/blob/main/LICENSE'
}

export const INVALID_PATH_SEGMENT = /[\\/]|\.\./
export const VALID_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/

// increase it by `1` if you want to ignore previous version of `UserNodesStorage`
const USER_NODES_STORAGE_VERSION = '1'

export const USER_NODES_STORAGE_DEFAULT: UserNodesStorage = {
  version: USER_NODES_STORAGE_VERSION,
  mainnet: [],
  stagenet: [],
  testnet: []
}
// increase it by `1` if you want to ignore previous version of `UserNodesStorage`
const USER_BOND_PROVIDERS_STORAGE_VERSION = '1'

export const USER_BOND_PROVIDERS_STORAGE_DEFAULT: UserBondProvidersStorage = {
  version: USER_BOND_PROVIDERS_STORAGE_VERSION,
  mainnet: [],
  stagenet: [],
  testnet: []
}

// increase it by `1` if you want to ignore previous version of `common` storage
const CHAINS_STORAGE_VERSION = '3'

export const CHAINS_STORAGE_DEFAULT: UserChainStorage = {
  version: CHAINS_STORAGE_VERSION,
  chains: Object.keys(DEFAULT_ENABLED_CHAINS) as EnabledChain[]
}

const ADDRESS_STORAGE_VERSION = '1'

export const ADDRESS_STORAGE_DEFAULT: UserTrustedAddressStorage = {
  version: ADDRESS_STORAGE_VERSION,
  addresses: []
}
/// increase it by `1` if you want to ignore previous version of `common` storage
const ASSETS_STORAGE_VERSION = '3'

export const ASSETS_STORAGE_DEFAULT: UserAssetStorage = {
  version: ASSETS_STORAGE_VERSION,
  assets: DEFAULT_USER_ASSETS
}
// increase it by `1` if you want to ignore previous version of `common` storage
const POOLS_STORAGE_VERSION = '1'

const POOLS_STORAGE_DEFAULT: PoolsStorageEncoded = {
  version: POOLS_STORAGE_VERSION,
  watchlists: {
    mainnet: [],
    stagenet: [],
    testnet: []
  }
}

const ASSET_FAVOURITES_STORAGE_VERSION = '1'

const ASSET_FAVOURITES_STORAGE_DEFAULT: AssetFavouritesStorageEncoded = {
  version: ASSET_FAVOURITES_STORAGE_VERSION,
  favourites: {
    mainnet: [],
    stagenet: [],
    testnet: []
  }
}

// Default gas multiplier (1x = normal gas price)
export const DEFAULT_EVM_GAS_MULTIPLIER = 1 as const

/**
 * Bounded transport creation for Ledger devices. Without this,
 * `TransportNodeHidSingleton.default.create()` hangs forever when the device is on a
 * power-only USB cable, locked, busy with another app, or otherwise unresponsive.
 */
export const LEDGER_TRANSPORT_TIMEOUT_MS = 10_000

/**
 * Renderer-side ceiling for the full IPC round-trip. Derived from the main-process
 * transport timeout so the inner timeout always wins the race and surfaces the more
 * specific error to the user.
 */
export const LEDGER_IPC_TIMEOUT_MS = LEDGER_TRANSPORT_TIMEOUT_MS + 10_000

// increase it by `1` if you want to ignore previous version of `common` storage
const COMMON_STORAGE_VERSION = '1'
/**
 * When adding a new store file do not forget to expose
 * public api for it at src/main/preload.ts
 */
export const DEFAULT_STORAGES: StoreFilesContent = {
  common: {
    version: COMMON_STORAGE_VERSION,
    evmDerivationMode: DEFAULT_EVM_HD_MODE,
    locale: DEFAULT_LOCALE,
    midgard: DEFAULT_MIDGARD_URLS,
    midgardMaya: DEFAULT_MIDGARD_MAYA_URLS,
    thornodeApi: DEFAULT_THORNODE_API_URLS,
    thornodeRpc: DEFAULT_THORNODE_RPC_URLS,
    mayanodeApi: DEFAULT_MAYANODE_API_URLS,
    mayanodeRpc: DEFAULT_MAYANODE_RPC_URLS,
    ethRpc: DEFAULT_ETH_RPC_URLS,
    bscRpc: DEFAULT_BSC_RPC_URLS,
    arbRpc: DEFAULT_ARB_RPC_URLS,
    avaxRpc: DEFAULT_AVAX_RPC_URLS,
    baseRpc: DEFAULT_BASE_RPC_URLS,
    evmGasMultiplier: DEFAULT_EVM_GAS_MULTIPLIER
  },
  userChains: CHAINS_STORAGE_DEFAULT,
  userAddresses: ADDRESS_STORAGE_DEFAULT,
  userAssets: ASSETS_STORAGE_DEFAULT,
  userNodes: USER_NODES_STORAGE_DEFAULT,
  userBondProviders: USER_BOND_PROVIDERS_STORAGE_DEFAULT,
  pools: POOLS_STORAGE_DEFAULT,
  assetFavourites: ASSET_FAVOURITES_STORAGE_DEFAULT
}
