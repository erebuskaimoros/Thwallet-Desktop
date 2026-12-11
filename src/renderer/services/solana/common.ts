import * as RD from '@devexperts/remote-data-ts'
import { Network } from '@xchainjs/xchain-client'
import { Client as SolClient, SOLChain, defaultSolanaParams } from '@xchainjs/xchain-solana'
import { function as FP, option as O } from 'fp-ts'
import * as Rx from 'rxjs'
import * as RxOp from 'rxjs/operators'

import { getKeystoreDerivation } from '../../../shared/utils/derivationPath'
import { envOrDefault } from '../../../shared/utils/env'
import { isError } from '../../../shared/utils/guard'
import { DEFAULT_KEYSTORE_CHAIN_HD_SETTINGS } from '../../../shared/wallet/types'
import { logger } from '../../helpers/logger'
import { clientNetwork$ } from '../app/service'
import * as C from '../clients'
import { keystoreService } from '../wallet/keystore'
import { keystoreChainHDSettings$ } from '../wallet/keystoreHDSettings'
import { getPhrase } from '../wallet/util'
import { Client$, ClientState, ClientState$ } from './types'

const solApiKey = envOrDefault(import.meta.env.VITE_SOL_API_KEY, '')

const defaultClientUrls = (): Record<Network, string[]> => {
  const heliusMain = solApiKey ? [`https://mainnet.helius-rpc.com/?api-key=${solApiKey}`] : []
  const heliusDev = solApiKey ? [`https://devnet.helius-rpc.com/?api-key=${solApiKey}`] : []
  return {
    [Network.Testnet]: ['https://api.testnet.solana.com'],
    [Network.Stagenet]: ['https://api.devnet.solana.com', ...heliusDev],
    [Network.Mainnet]: ['https://api.mainnet-beta.solana.com', ...heliusMain]
  }
}

const hdSettings$ = keystoreChainHDSettings$(SOLChain)

/**
 * Stream to create an observable `SolClient` depending on existing phrase in keystore
 *
 * Whenever a phrase has been added to keystore, a new `SolClient` will be created.
 * By the other hand: Whenever a phrase has been removed, `ClientState` is set to `initial`
 * A `SolClient` will never be created as long as no phrase is available
 */
const clientState$: ClientState$ = FP.pipe(
  Rx.combineLatest([keystoreService.keystoreState$, clientNetwork$, hdSettings$]),
  RxOp.switchMap(([keystore, network, hdSettings]): ClientState$ =>
    Rx.of(
      FP.pipe(
        getPhrase(keystore),
        O.map<string, ClientState>((phrase) => {
          try {
            const { rootDerivationPaths } = getKeystoreDerivation(SOLChain, hdSettings)
            const solInitParams = {
              ...defaultSolanaParams,
              rootDerivationPaths,
              network: network,
              phrase: phrase,
              clientUrls: defaultClientUrls()
            }
            const client = new SolClient(solInitParams)
            return RD.success(client)
          } catch (error) {
            logger.error('Failed to create SOL client', error)
            return RD.failure<Error>(isError(error) ? error : new Error('Unknown error'))
          }
        }),
        // Set back to `initial` if no phrase is available (locked wallet)
        O.getOrElse<ClientState>(() => RD.initial)
      )
    ).pipe(RxOp.startWith(RD.pending))
  ),
  RxOp.startWith<ClientState>(RD.initial),
  RxOp.shareReplay(1)
)

const client$: Client$ = clientState$.pipe(RxOp.map(RD.toOption), RxOp.shareReplay(1))

/**
 * Read-only SOL client for balance queries without requiring keystore
 * This client can be used for standalone ledger mode to query balances
 */
const readOnlyClientState$: ClientState$ = FP.pipe(
  clientNetwork$,
  RxOp.map((network): ClientState => {
    try {
      // Create client without phrase - only for balance queries
      const solInitParams = {
        ...defaultSolanaParams,
        network: network,
        clientUrls: defaultClientUrls()
        // No phrase - this limits functionality to read-only operations
      }
      const client = new SolClient(solInitParams)
      return RD.success(client)
    } catch (error) {
      logger.error('Failed to create read-only SOL client', error)
      return RD.failure<Error>(isError(error) ? error : new Error('Failed to create read-only SOL client'))
    }
  }),
  RxOp.startWith<ClientState>(RD.pending),
  RxOp.shareReplay(1)
)

const readOnlyClient$: Client$ = readOnlyClientState$.pipe(RxOp.map(RD.toOption), RxOp.shareReplay(1))

const addressHDSettings$ = hdSettings$.pipe(
  RxOp.map((s) => {
    const { walletIndex } = getKeystoreDerivation(SOLChain, s ?? DEFAULT_KEYSTORE_CHAIN_HD_SETTINGS)
    return { hdMode: s.hdMode, account: s.account, index: walletIndex }
  })
)

/**
 * `Address`
 */
const address$: C.WalletAddress$ = C.address$(client$, SOLChain, addressHDSettings$)

/**
 * `Address`
 */
const addressUI$: C.WalletAddress$ = C.addressUI$(client$, SOLChain, addressHDSettings$)

/**
 * Explorer url depending on selected network
 */
const explorerUrl$: C.ExplorerUrl$ = C.explorerUrl$(client$)

export { client$, clientState$, readOnlyClient$, address$, addressUI$, explorerUrl$ }
