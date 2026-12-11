import { createAsyncThunk } from '@reduxjs/toolkit'
import type { QuoteSwapParams } from '@xchainjs/xchain-aggregator'
import type { Protocol } from '@xchainjs/xchain-aggregator/lib/types'
import { Client as ArbClient } from '@xchainjs/xchain-arbitrum'
import { Client as AvaxClient } from '@xchainjs/xchain-avax'
import { Client as BaseClient } from '@xchainjs/xchain-base'
import { Client as BscClient } from '@xchainjs/xchain-bsc'
import { Network } from '@xchainjs/xchain-client'
import { Client as EthClient } from '@xchainjs/xchain-ethereum'
import { Wallet } from '@xchainjs/xchain-wallet'

import { defaultArbParams } from '../../../shared/arb/const'
import { defaultAvaxParams } from '../../../shared/avax/const'
import { defaultBaseParams } from '../../../shared/base/const'
import { defaultBscParams } from '../../../shared/bsc/const'
import { ASGARDEX_BROKER_URL, ASGARDEX_ONECLICK_API_KEY } from '../../../shared/const'
import { defaultEthParams } from '../../../shared/ethereum/const'
import { liquifyAggregatorConfig } from '../../helpers/liquifyEndpoints'
import { logger } from '../../helpers/logger'
import { hasSwapMemoAffiliate } from '../../helpers/memoHelper'
import { getAggregator } from './client'

export const getEstimate = createAsyncThunk(
  'aggregator/estimate',
  async ({
    protocols,
    params,
    useAffiliate: _useAffiliate,
    network
  }: {
    protocols: Protocol[]
    params: QuoteSwapParams
    useAffiliate: boolean
    network: Network
  }) => {
    try {
      const aggregator = await getAggregator()
      const wallet = new Wallet({
        ETH: new EthClient({
          ...defaultEthParams
        }),
        BSC: new BscClient({
          ...defaultBscParams
        }),
        AVAX: new AvaxClient({
          ...defaultAvaxParams
        }),
        ARB: new ArbClient({
          ...defaultArbParams
        }),
        BASE: new BaseClient({
          ...defaultBaseParams
        })
      })

      const brokerUrl =
        typeof ASGARDEX_BROKER_URL === 'string' && ASGARDEX_BROKER_URL.trim() !== '' ? ASGARDEX_BROKER_URL : ''

      // Thwallet zero-affiliate policy: omit `affiliate` completely and pass empty
      // `affiliateBrokers` so THORChain/MAYAChain/Chainflip/OneClick build fee-free memos
      // with no upstream affiliate name or bps.
      const config = {
        protocols,
        wallet,
        network,
        affiliateBrokers: [],
        ...liquifyAggregatorConfig(network),
        ...(brokerUrl && { brokerUrl }),
        ...(ASGARDEX_ONECLICK_API_KEY && { oneClickApiKey: ASGARDEX_ONECLICK_API_KEY })
      }

      aggregator.setConfiguration(config)

      const estimate = await aggregator.estimateSwap(params)

      // Zero-affiliate enforcement on returned direct SDK quotes (defense-in-depth
      // against upstream SDK or provider regressions reintroducing an affiliate charge).
      return estimate.filter((quote) => {
        const affBn = quote.fees?.affiliateFee?.baseAmount?.amount()
        if (affBn && (!affBn.isFinite() || affBn.gt(0))) {
          logger.warn('Dropped direct aggregator quote reporting non-zero affiliate fee', {
            protocol: quote.protocol,
            affiliateFee: affBn.toFixed()
          })
          return false
        }
        if (quote.memo && hasSwapMemoAffiliate(quote.memo)) {
          logger.warn('Dropped direct aggregator quote carrying affiliate swap memo', {
            protocol: quote.protocol
          })
          return false
        }
        return true
      })
    } catch (error) {
      logger.error(error)
      throw error
    }
  }
)
