import * as RD from '@devexperts/remote-data-ts'
import { ARBChain } from '@xchainjs/xchain-arbitrum'
import { AVAXChain } from '@xchainjs/xchain-avax'
import { BASEChain } from '@xchainjs/xchain-base'
import { BCHChain } from '@xchainjs/xchain-bitcoincash'
import { BSCChain } from '@xchainjs/xchain-bsc'
import { ADAChain } from '@xchainjs/xchain-cardano'
import { TxHash } from '@xchainjs/xchain-client'

import { DOGEChain } from '@xchainjs/xchain-doge'
import { ETHChain } from '@xchainjs/xchain-ethereum'
import { LTCChain } from '@xchainjs/xchain-litecoin'

import { NEARChain } from '@xchainjs/xchain-near'
import { XRPChain } from '@xchainjs/xchain-ripple'
import { CompatibleAsset, SOLChain } from '@xchainjs/xchain-solana'
import { SUIChain } from '@xchainjs/xchain-sui'

import { TRONChain } from '@xchainjs/xchain-tron'
import { Address, AssetType, Chain } from '@xchainjs/xchain-util'
import { function as FP, option as O } from 'fp-ts'
import * as Rx from 'rxjs'
import * as RxOp from 'rxjs/operators'

import { isSupportedChain } from '../../../../shared/utils/chain'
import {
  THORChain,
  AssetCacao,
  MAYAChain,
  GAIAChain,
  BTCChain,
  DASHChain,
  ZECChain
} from '../../../../shared/utils/chainIds'
import { DEFAULT_FEE_OPTION } from '../../../components/wallet/txs/send/Send.const'
import { getAssetChain } from '../../../helpers/chainHelper'
import { LiveData, liveData } from '../../../helpers/rx/liveData'
import * as ARB from '../../arb'
import * as AVAX from '../../avax'
import * as BASE from '../../base'
import * as BCH from '../../bitcoincash'
import * as BSC from '../../bsc'
import * as ADA from '../../cardano'
import * as COSMOS from '../../cosmos'
import * as DOGE from '../../doge'
import * as ETH from '../../ethereum'
import * as LTC from '../../litecoin'
import * as MAYA from '../../mayachain'
import * as NEAR from '../../near'
import * as XRP from '../../ripple'
import * as SOL from '../../solana'
import * as SUI from '../../sui'
import * as THOR from '../../thorchain'
import * as TRON from '../../tron'
import { ApiError, ErrorId, TxHashLD, TxLD } from '../../wallet/types'
import { utxoFeeRate$ } from '../fees/nodeapi'
import * as BTC from '../lazyBitcoin'
import * as DASH from '../lazyDash'
import * as ZEC from '../lazyZcash'
import { SendContractCallTxParams } from '../../evm/types'
import { SendPoolTxParams, SendTxParams } from '../types'

// shared error mapper for UTXO fee-rate resolution
const feeRateError = (error: Error): ApiError => ({
  errorId: ErrorId.GET_FEES,
  msg: error?.message ?? error.toString()
})

// helper to create `RemoteData<ApiError, never>` observable
const txFailure$ = (msg: string): LiveData<ApiError, never> =>
  Rx.of(
    RD.failure({
      errorId: ErrorId.SEND_TX,
      msg
    })
  )

// Consume exactly one terminal fee emission (Success or Failure) before invoking a signer,
// preventing live fee-reload or client-refresh streams from re-dispatching a transaction.
const takeFirstTerminalFee = <E, A>(source$: LiveData<E, A>): LiveData<E, A> =>
  source$.pipe(
    RxOp.filter((rd) => RD.isSuccess(rd) || RD.isFailure(rd)),
    RxOp.take(1),
    RxOp.startWith(RD.pending)
  )

export const sendTx$ = ({
  walletType,
  asset,
  sender,
  recipient,
  amount,
  memo,
  feeOption = DEFAULT_FEE_OPTION,
  walletAccount,
  walletIndex,
  hdMode,
  allowOwnerOffCurve,
  destinationTag,
  sendMax,
  exactAmount,
  selectedUtxos,
  utxoSelectionPreferences,
  useNodeFeeRate = false,
  nodeFeeRateProtocol
}: SendTxParams): TxHashLD => {
  const { chain } =
    asset.type === AssetType.SYNTH ? AssetCacao : asset.type === AssetType.SECURED ? { chain: THORChain } : asset
  if (!isSupportedChain(chain)) return txFailure$(`${chain} is not supported for 'sendTx$'`)
  switch (chain) {
    case BTCChain:
      return FP.pipe(
        takeFirstTerminalFee(BTC.feesWithRates$(sender, memo)),
        liveData.mapLeft((error) => ({
          errorId: ErrorId.GET_FEES,
          msg: error?.message ?? error.toString()
        })),
        liveData.chain(({ rates }) =>
          FP.pipe(
            takeFirstTerminalFee(utxoFeeRate$(BTCChain, rates[feeOption], useNodeFeeRate, nodeFeeRateProtocol)),
            liveData.mapLeft(feeRateError),
            liveData.chain((feeRate) =>
              BTC.sendTx({
                walletType,
                recipient,
                asset,
                amount,
                feeOption,
                feeRate,
                memo,
                walletAccount,
                walletIndex,
                hdMode,
                sender,
                sendMax,
                selectedUtxos,
                utxoSelectionPreferences
              })
            )
          )
        )
      )

    case ETHChain:
      return ETH.sendTx({
        walletType,
        asset,
        recipient,
        amount,
        memo,
        feeOption,
        walletAccount,
        walletIndex,
        hdMode,
        exactAmount
      })

    case ARBChain:
      return ARB.sendTx({
        walletType,
        asset,
        recipient,
        amount,
        memo,
        feeOption,
        walletAccount,
        walletIndex,
        hdMode,
        exactAmount
      })

    case AVAXChain:
      return AVAX.sendTx({
        walletType,
        asset,
        recipient,
        amount,
        memo,
        feeOption,
        walletAccount,
        walletIndex,
        hdMode,
        exactAmount
      })

    case BASEChain:
      return BASE.sendTx({
        walletType,
        asset,
        recipient,
        amount,
        memo,
        feeOption,
        walletAccount,
        walletIndex,
        hdMode,
        exactAmount
      })

    case SOLChain:
      return FP.pipe(
        takeFirstTerminalFee(
          SOL.fees$({ recipient: recipient, amount, asset: asset as CompatibleAsset, memo, allowOwnerOffCurve })
        ),
        liveData.mapLeft((error) => ({
          errorId: ErrorId.GET_FEES,
          msg: error?.message ?? error.toString()
        })),
        liveData.chain((fees) => {
          return SOL.sendTx({
            walletType,
            sender,
            recipient,
            amount,
            asset,
            memo,
            walletAccount,
            walletIndex,
            hdMode,
            priorityFee: fees[feeOption],
            allowOwnerOffCurve
          })
        })
      )
    case BSCChain:
      return BSC.sendTx({
        walletType,
        asset,
        recipient,
        amount,
        memo,
        feeOption,
        walletAccount,
        walletIndex,
        hdMode,
        exactAmount
      })

    case THORChain:
      return THOR.sendTx({ walletType, amount, asset, memo, recipient, walletAccount, walletIndex, hdMode })
    case MAYAChain:
      return MAYA.sendTx({ walletType, amount, asset, memo, recipient, walletAccount, walletIndex, hdMode })
    case ADAChain:
      return ADA.sendTx({ walletType, amount, asset, memo, recipient, walletAccount, walletIndex, hdMode, sendMax })
    case XRPChain:
      return XRP.sendTx({
        walletType,
        amount,
        asset,
        memo,
        recipient,
        sender,
        walletAccount,
        walletIndex,
        hdMode,
        destinationTag
      })

    case GAIAChain:
      return FP.pipe(
        takeFirstTerminalFee(COSMOS.fees$()),
        liveData.mapLeft((error) => ({
          errorId: ErrorId.GET_FEES,
          msg: error?.message ?? error.toString()
        })),
        liveData.chain((fees) =>
          // fees for COSMOS are FLAT fees for now - different `feeOption` based still on same fee amount
          // If needed, we can change it later to have fee options (similar to Keplr wallet - search for `gasPriceStep` there)
          COSMOS.sendTx({
            walletType,
            sender,
            recipient,
            amount,
            asset,
            memo,
            walletAccount,
            walletIndex,
            hdMode,
            feeAmount: fees[feeOption]
          })
        )
      )

    case DOGEChain:
      return FP.pipe(
        takeFirstTerminalFee(DOGE.feesWithRates$(sender, memo)),
        // Error -> ApiError
        liveData.mapLeft((error) => ({
          errorId: ErrorId.GET_FEES,
          msg: error?.message ?? error.toString()
        })),
        liveData.chain(({ rates }) =>
          FP.pipe(
            takeFirstTerminalFee(utxoFeeRate$(DOGEChain, rates[feeOption], useNodeFeeRate, nodeFeeRateProtocol)),
            liveData.mapLeft(feeRateError),
            liveData.chain((feeRate) =>
              DOGE.sendTx({
                walletType,
                recipient,
                asset,
                amount,
                feeOption,
                feeRate,
                memo,
                walletAccount,
                walletIndex,
                hdMode,
                sender,
                sendMax,
                selectedUtxos,
                utxoSelectionPreferences
              })
            )
          )
        )
      )

    case BCHChain:
      return FP.pipe(
        takeFirstTerminalFee(BCH.feesWithRates$(sender, memo)),
        liveData.mapLeft((error) => ({
          errorId: ErrorId.GET_FEES,
          msg: error?.message ?? error.toString()
        })),
        liveData.chain(({ rates }) =>
          FP.pipe(
            takeFirstTerminalFee(utxoFeeRate$(BCHChain, rates[feeOption], useNodeFeeRate, nodeFeeRateProtocol)),
            liveData.mapLeft(feeRateError),
            liveData.chain((feeRate) =>
              BCH.sendTx({
                walletType,
                recipient,
                asset,
                amount,
                feeOption,
                feeRate,
                memo,
                walletAccount,
                walletIndex,
                hdMode,
                sender,
                sendMax,
                selectedUtxos,
                utxoSelectionPreferences
              })
            )
          )
        )
      )
    case LTCChain:
      return FP.pipe(
        takeFirstTerminalFee(LTC.feesWithRates$(sender, memo)),
        liveData.mapLeft((error) => ({
          errorId: ErrorId.GET_FEES,
          msg: error?.message ?? error.toString()
        })),
        liveData.chain(({ rates }) =>
          FP.pipe(
            // replaces `Math.floor`, which turned LTC's sub-1 estimates into a 0 fee rate
            takeFirstTerminalFee(utxoFeeRate$(LTCChain, rates[feeOption], useNodeFeeRate, nodeFeeRateProtocol)),
            liveData.mapLeft(feeRateError),
            liveData.chain((feeRate) =>
              LTC.sendTx({
                walletType,
                recipient,
                asset,
                amount,
                feeOption,
                feeRate,
                memo,
                walletAccount,
                walletIndex,
                hdMode,
                sender,
                sendMax,
                selectedUtxos,
                utxoSelectionPreferences
              })
            )
          )
        )
      )
    case DASHChain:
      return FP.pipe(
        takeFirstTerminalFee(DASH.feesWithRates$(sender, memo)),
        liveData.mapLeft((error) => ({
          errorId: ErrorId.GET_FEES,
          msg: error?.message ?? error.toString()
        })),
        liveData.chain(({ rates }) =>
          FP.pipe(
            takeFirstTerminalFee(utxoFeeRate$(DASHChain, rates[feeOption], useNodeFeeRate, nodeFeeRateProtocol)),
            liveData.mapLeft(feeRateError),
            liveData.chain((feeRate) =>
              DASH.sendTx({
                walletType,
                recipient,
                asset,
                amount,
                feeOption,
                feeRate,
                memo,
                walletAccount,
                walletIndex,
                hdMode,
                sender,
                sendMax,
                selectedUtxos,
                utxoSelectionPreferences
              })
            )
          )
        )
      )
    case ZECChain:
      return FP.pipe(
        takeFirstTerminalFee(ZEC.feesWithRates$(sender, memo)),
        liveData.mapLeft((error) => ({
          errorId: ErrorId.GET_FEES,
          msg: error?.message ?? error.toString()
        })),
        liveData.chain(({ rates }) => {
          return ZEC.sendTx({
            walletType,
            recipient,
            asset,
            amount,
            feeOption,
            feeRate: rates[feeOption],
            memo,
            walletAccount,
            walletIndex,
            hdMode,
            sender,
            sendMax,
            selectedUtxos,
            utxoSelectionPreferences
          })
        })
      )
    case TRONChain:
      return TRON.sendTx({ walletType, asset, recipient, amount, memo, feeOption, walletAccount, walletIndex, hdMode })

    case SUIChain:
      return SUI.sendTx({ walletType, sender, asset, recipient, amount, memo, walletAccount, walletIndex, hdMode })

    case NEARChain:
      return NEAR.sendTx({ walletType, sender, asset, recipient, amount, memo, walletAccount, walletIndex, hdMode })

    default:
      return txFailure$(`${chain} is not supported for 'sendPoolTx$'`)
  }
}

export const sendPoolTx$ = ({
  sender,
  walletType,
  walletAccount,
  walletIndex,
  hdMode,
  router,
  asset,
  recipient,
  amount,
  memo,
  feeOption = DEFAULT_FEE_OPTION,
  protocol,
  sendMax,
  expiry
}: SendPoolTxParams): TxHashLD => {
  const { chain } = getAssetChain(asset, protocol)
  if (!isSupportedChain(chain)) return txFailure$(`${chain} is not enabled`)

  switch (chain) {
    case ETHChain:
      return ETH.sendPoolTx$({
        walletType,
        router,
        recipient,
        asset,
        amount,
        memo,
        walletAccount,
        walletIndex,
        hdMode,
        feeOption,
        expiry
      })
    case ARBChain:
      return ARB.sendPoolTx$({
        walletType,
        router,
        recipient,
        asset,
        amount,
        memo,
        walletAccount,
        walletIndex,
        hdMode,
        feeOption,
        expiry
      })
    case AVAXChain:
      return AVAX.sendPoolTx$({
        walletType,
        router,
        recipient,
        asset,
        amount,
        memo,
        walletAccount,
        walletIndex,
        hdMode,
        feeOption,
        expiry
      })
    case BASEChain:
      return BASE.sendPoolTx$({
        walletType,
        router,
        recipient,
        asset,
        amount,
        memo,
        walletAccount,
        walletIndex,
        hdMode,
        feeOption,
        expiry
      })
    case BSCChain:
      return BSC.sendPoolTx$({
        walletType,
        router,
        recipient,
        asset,
        amount,
        memo,
        walletAccount,
        walletIndex,
        hdMode,
        feeOption,
        expiry
      })

    case THORChain:
      return protocol === THORChain
        ? THOR.sendPoolTx$({ walletType, amount, asset, memo, walletAccount, walletIndex, hdMode })
        : THOR.sendTx({ sender, walletType, asset, recipient, amount, memo, walletAccount, walletIndex, hdMode })

    case MAYAChain:
      return protocol === MAYAChain
        ? MAYA.sendPoolTx$({ walletType, amount, asset, memo, walletAccount, walletIndex, hdMode })
        : MAYA.sendTx({ sender, walletType, asset, recipient, amount, memo, walletAccount, walletIndex, hdMode })

    case BTCChain:
    case BCHChain:
    case DOGEChain:
    case LTCChain:
    case DASHChain:
    case ZECChain:
    case GAIAChain:
    case ADAChain:
    case XRPChain:
    case SOLChain:
    case SUIChain:
    case NEARChain:
    case TRONChain:
      return sendTx$({
        sender,
        walletType,
        asset,
        recipient,
        amount,
        memo,
        feeOption,
        walletAccount,
        walletIndex,
        hdMode,
        sendMax,
        // inbounds must not be sent below the vault's recommended `gas_rate`
        useNodeFeeRate: true,
        nodeFeeRateProtocol: protocol
      })
    default:
      return txFailure$(`${chain} is not supported for 'sendPoolTx$'`)
  }
}
export const sendEvmContractCallTx$ = (chain: Chain, params: SendContractCallTxParams): TxHashLD => {
  switch (chain) {
    case ETHChain:
      return ETH.sendContractCallTx$(params)
    case BSCChain:
      return BSC.sendContractCallTx$(params)
    case AVAXChain:
      return AVAX.sendContractCallTx$(params)
    case ARBChain:
      return ARB.sendContractCallTx$(params)
    case BASEChain:
      return BASE.sendContractCallTx$(params)
    default:
      return txFailure$(`${chain} is not supported for 'sendEvmContractCallTx$'`)
  }
}

export const txStatusByChain$: (params: { txHash: TxHash; chain: Chain }) => TxLD = ({ txHash, chain }) => {
  if (!isSupportedChain(chain)) {
    return Rx.of(
      RD.failure({
        errorId: ErrorId.GET_TX,
        msg: `${chain} is not enabled`
      })
    )
  }

  switch (chain) {
    case BTCChain:
      return BTC.txStatus$(txHash, O.none)
    case ETHChain:
      return ETH.txStatus$(txHash, O.none)
    case ARBChain:
      return ARB.txStatus$(txHash, O.none)
    case AVAXChain:
      return AVAX.txStatus$(txHash, O.none)
    case BASEChain:
      return BASE.txStatus$(txHash, O.none)
    case BSCChain:
      return BSC.txStatus$(txHash, O.none)
    case THORChain:
      return THOR.txStatus$(txHash, O.none)
    case MAYAChain:
      return MAYA.txStatus$(txHash, O.none)
    case GAIAChain:
      return COSMOS.txStatus$(txHash, O.none)
    case DOGEChain:
      return DOGE.txStatus$(txHash, O.none)
    case BCHChain:
      return BCH.txStatus$(txHash, O.none)
    case LTCChain:
      return LTC.txStatus$(txHash, O.none)
    case DASHChain:
      return DASH.txStatus$(txHash, O.none)
    case ADAChain:
      return ADA.txStatus$(txHash, O.none)
    case XRPChain:
      return XRP.txStatus$(txHash, O.none)
    case SOLChain:
      return SOL.txStatus$(txHash, O.none)
    case ZECChain:
      return ZEC.txStatus$(txHash, O.none)
    case TRONChain:
      return TRON.txStatus$(txHash, O.none)
    case SUIChain:
      return SUI.txStatus$(txHash, O.none)
    case NEARChain:
      return NEAR.txStatus$(txHash, O.none)
    default:
      return Rx.of(
        RD.failure({
          errorId: ErrorId.GET_TX,
          msg: `${chain} is not supported by 'txStatusByChain$'`
        })
      )
  }
}

const getTxStatusByChain = ({
  txHash,
  chain,
  assetAddress
}: {
  txHash: TxHash
  chain: Chain
  assetAddress: O.Option<Address>
}): TxLD => {
  switch (chain) {
    case ETHChain:
      return ETH.txStatus$(txHash, assetAddress)
    case ARBChain:
      return ARB.txStatus$(txHash, assetAddress)
    case AVAXChain:
      return AVAX.txStatus$(txHash, assetAddress)
    case BASEChain:
      return BASE.txStatus$(txHash, assetAddress)
    case BSCChain:
      return BSC.txStatus$(txHash, assetAddress)
    default:
      return txStatusByChain$({ txHash, chain })
  }
}

export const poolTxStatusByChain$: (params: {
  txHash: TxHash
  chain: Chain
  assetAddress: O.Option<Address>
}) => TxLD = ({ txHash, chain, assetAddress }) => {
  if (!isSupportedChain(chain)) {
    return Rx.of(
      RD.failure({
        errorId: ErrorId.GET_TX,
        msg: `${chain} is not supported for 'poolTxStatusByChain$'`
      })
    )
  }

  return getTxStatusByChain({ txHash, chain, assetAddress })
}
