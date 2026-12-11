import * as RD from '@devexperts/remote-data-ts'

import { baseAmount, isSecuredAsset, isSynthAsset, isTradeAsset } from '@xchainjs/xchain-util'
import { option as O } from 'fp-ts'
import * as Rx from 'rxjs'
import * as RxOp from 'rxjs/operators'

import { ASGARDEX_ONECLICK_API_KEY } from '../../../../shared/const'
import { THORChain } from '../../../../shared/utils/chainIds'
import { isCacaoAsset, isRuneNativeAsset } from '../../../helpers/assetHelper'
import { getAssetChain } from '../../../helpers/chainHelper'
import { logger } from '../../../helpers/logger'
import { liveData } from '../../../helpers/rx/liveData'
import { service as mayaMidgardService } from '../../midgard/mayaMidgard/service'
import { service as midgardService } from '../../midgard/thorMidgard/service'
import type { PoolAddress } from '../../midgard/midgardTypes'
import { getTxStatus$ } from '../../thorchain'
import { ErrorId } from '../../wallet/types'
import { ChainTxFeeOption } from '../const'
import {
  OneClickRegisterDeposit,
  SendTxParams,
  StreamingTxState,
  StreamingTxState$,
  SwapCFTxState$,
  SwapTxParams,
  SwapTxState$,
  SwapV3TxParams,
  V3RegisterSigned
} from '../types'
import { sendEvmContractCallTx$, sendPoolTx$, sendTx$ } from './common'

const { pools: midgardPoolsService, validateNode$ } = midgardService
const { pools: mayaMidgardPoolsService, validateNode$: mayaValidateNode$ } = mayaMidgardService

/**
 * Swap does 2 steps:
 *
 * 1. Validate pool address
 * 2. Send swap transaction
 */
export const swap$ = ({
  poolAddress: poolAddresses,
  asset,
  amount,
  memo,
  walletType,
  sender,
  walletAccount,
  walletIndex,
  hdMode,
  protocol,
  sendMax
}: SwapTxParams): SwapTxState$ => {
  const { chain } = getAssetChain(asset, protocol)
  const requests$ = Rx.of(poolAddresses).pipe(
    // 1. Validate pool address or node
    RxOp.switchMap((poolAddresses) =>
      Rx.iif(
        // Boolean condition to check if the asset type matches the chain requirements
        () =>
          protocol === THORChain
            ? isRuneNativeAsset(asset) || isSynthAsset(asset) || isTradeAsset(asset) || isSecuredAsset(asset)
            : isCacaoAsset(asset) || isSynthAsset(asset) || isTradeAsset(asset),

        // If the condition is true, validate the node based on the chain type
        protocol === THORChain ? validateNode$() : mayaValidateNode$(),

        // Use the appropriate pool validation service based on the chain
        protocol === THORChain
          ? midgardPoolsService.validatePool$(poolAddresses, chain)
          : mayaMidgardPoolsService.validatePool$(poolAddresses, chain)
      )
    ),
    // 2. Send swap transaction
    liveData.chain((_) =>
      sendPoolTx$({
        walletType,
        router: poolAddresses.router,
        asset,
        recipient: poolAddresses.address,
        amount,
        memo,
        feeOption: ChainTxFeeOption.SWAP,
        sender,
        walletAccount,
        walletIndex,
        hdMode,
        protocol,
        sendMax
      })
    ),
    // Map the result to the expected SwapTx structure
    RxOp.map((txHashRD) => ({ swapTx: txHashRD })),
    // Handle errors and map them to the expected SwapTx structure
    RxOp.catchError((error) => Rx.of({ swapTx: RD.failure(error) }))
  )

  return requests$
}

/**
 * CF Swaps do 1 step:
 *
 * 2. Send swap transaction
 */
export const swapCF$ = ({
  asset,
  amount,
  memo,
  walletType,
  sender,
  recipient,
  walletAccount,
  walletIndex,
  hdMode,
  sendMax
}: SendTxParams): SwapCFTxState$ => {
  return Rx.of(RD.pending).pipe(
    RxOp.switchMap(() => {
      return sendTx$({
        walletType,
        asset,
        recipient,
        amount,
        memo,
        feeOption: ChainTxFeeOption.SWAP,
        sender,
        walletAccount,
        walletIndex,
        hdMode,
        allowOwnerOffCurve: true,
        sendMax
      })
    }),
    RxOp.map((txHashRD) => {
      return { swapTx: txHashRD }
    }),
    RxOp.catchError((error) => {
      return Rx.of({ swapTx: RD.failure(error) })
    })
  )
}

/**
 * Fallback registration when callers do not pass Aggregator.submitOneClickDeposit.
 * Prefer the Aggregator method (3.2+) from useSwapExecution.
 */
const ONECLICK_SUBMIT_DEPOSIT_URL = 'https://1click.chaindefuser.com/v0/deposit/submit'
const ONECLICK_SUBMIT_DEPOSIT_TIMEOUT_MS = 15_000

const submitOneClickDepositHttp = async (txHash: string, depositAddress: string): Promise<void> => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (ASGARDEX_ONECLICK_API_KEY) headers['Authorization'] = `Bearer ${ASGARDEX_ONECLICK_API_KEY}`
  const resp = await fetch(ONECLICK_SUBMIT_DEPOSIT_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ txHash, depositAddress }),
    signal: AbortSignal.timeout(ONECLICK_SUBMIT_DEPOSIT_TIMEOUT_MS)
  })
  if (!resp.ok) throw new Error(`1Click submitDeposit failed: ${resp.status} ${resp.statusText}`)
}

/**
 * OneClick (NEAR Intents) swaps: 2 steps
 *
 * 1. Send a plain transfer to the deposit address from the wet quote (no memo).
 * 2. Register the deposit via Aggregator.submitOneClickDeposit (or HTTP fallback).
 *
 * If step 2 fails after step 1 succeeded, the tx hash is preserved because the
 * funds are already on the wire — retry registration with the same hash/address;
 * do not transfer again.
 */
export const swapOneClick$ = (
  { asset, amount, walletType, sender, recipient, walletAccount, walletIndex, hdMode, sendMax }: SendTxParams,
  registerDeposit: OneClickRegisterDeposit = submitOneClickDepositHttp
): SwapCFTxState$ => {
  return Rx.of(RD.pending).pipe(
    RxOp.switchMap(() =>
      sendTx$({
        walletType,
        asset,
        recipient,
        amount,
        memo: '',
        feeOption: ChainTxFeeOption.SWAP,
        sender,
        walletAccount,
        walletIndex,
        hdMode,
        allowOwnerOffCurve: true,
        sendMax
      })
    ),
    RxOp.switchMap((txHashRD) => {
      if (!RD.isSuccess(txHashRD)) return Rx.of({ swapTx: txHashRD })
      const txHash = txHashRD.value
      return Rx.from(registerDeposit(txHash, recipient)).pipe(
        RxOp.map(() => ({ swapTx: txHashRD })),
        RxOp.catchError((err) => {
          logger.warn('1Click submitDeposit failed; tx is on-chain but may need manual registration', {
            txHash,
            depositAddress: recipient,
            error: err instanceof Error ? err.message : String(err)
          })
          return Rx.of({ swapTx: txHashRD })
        })
      )
    }),
    RxOp.catchError((error) => Rx.of({ swapTx: RD.failure(error) }))
  )
}

/**
 * Executes a pre-validated THORChain Swap API v3 committed route:
 * - `thorchain_deposit` → `sendPoolTx$` (THOR/Maya MsgDeposit, EVM router depositWithExpiry, or L1 inbound send)
 * - `transfer` → `sendTx$` (deposit-address / memoless / XRP destination-tag transfer)
 * - `signed_transaction` (`evm`) → `sendEvmContractCallTx$` (raw EVM calldata across Keystore/Ledger/Vultisig)
 *
 * After broadcast succeeds, fires optional `registerSigned(txHash, uuid)` without ever
 * discarding the broadcast tx hash if reporting fails.
 */
export const swapV3$ = (
  {
    validated,
    uuid,
    asset,
    amount,
    walletType,
    sender,
    walletAccount,
    walletIndex,
    hdMode,
    protocol,
    sendMax
  }: SwapV3TxParams,
  registerSigned?: V3RegisterSigned
): SwapCFTxState$ => {
  const dispatch$ = (): ReturnType<typeof sendTx$> => {
    const { method, execution, effectiveSellAmountBase, destinationTag, router: validatedRouter, valueWei, gasLimit } =
      validated

    if (method === 'thorchain_deposit') {
      // Never allow server-supplied execution.protocol to override the user-selected protocol
      const router = validatedRouter ? O.some(validatedRouter) : O.none
      const recipient = execution.inboundAddress?.trim() ?? ''
      const memo = execution.memo?.trim() ?? ''
      const { chain } = getAssetChain(asset, protocol)

      const isSettlementNativeDeposit =
        protocol === THORChain
          ? isRuneNativeAsset(asset) || isSynthAsset(asset) || isTradeAsset(asset) || isSecuredAsset(asset)
          : isCacaoAsset(asset) || isSynthAsset(asset) || isTradeAsset(asset)

      // Verify live consensus vault & router via THORNode/MAYANode `/inbound_addresses`
      // (identical to direct `swap$`), blocking any compromised v3 API vault/router hijack.
      const committedPoolAddress: PoolAddress = {
        protocol,
        chain,
        address: recipient,
        router,
        halted: false
      }
      const consensusValidation$ = isSettlementNativeDeposit
        ? protocol === THORChain
          ? validateNode$()
          : mayaValidateNode$()
        : protocol === THORChain
          ? midgardPoolsService.validatePool$(committedPoolAddress, chain)
          : mayaMidgardPoolsService.validatePool$(committedPoolAddress, chain)

      return consensusValidation$.pipe(
        liveData.chain((_) =>
          sendPoolTx$({
            walletType,
            router,
            asset,
            recipient,
            amount,
            memo,
            feeOption: ChainTxFeeOption.SWAP,
            sender,
            walletAccount,
            walletIndex,
            hdMode,
            protocol,
            sendMax
          })
        )
      )
    }

    if (method === 'transfer') {
      const depositAddress = execution.depositAddress?.trim() ?? ''
      const memo = execution.attachment?.type === 'text' ? execution.attachment.value : ''
      // Use exact BigNumber-scaled integer base units (avoids IEEE-754 Math.pow precision loss on 24dp NEAR)
      const transferAmount = baseAmount(effectiveSellAmountBase, amount.decimal)

      return sendTx$({
        walletType,
        asset,
        recipient: depositAddress,
        amount: transferAmount,
        memo,
        feeOption: ChainTxFeeOption.SWAP,
        sender,
        walletAccount,
        walletIndex,
        hdMode,
        allowOwnerOffCurve: true,
        destinationTag,
        sendMax
      })
    }

    if (method === 'signed_transaction') {
      const primaryTx = execution.transactions?.[0]
      if (!primaryTx || primaryTx.kind !== 'evm' || !primaryTx.to || valueWei === undefined) {
        return Rx.of(
          RD.failure({
            errorId: ErrorId.SEND_TX,
            msg: `Unsupported v3 signed_transaction payload for ${asset.chain}`
          })
        )
      }

      return sendEvmContractCallTx$(asset.chain, {
        to: primaryTx.to.trim(),
        data: primaryTx.data?.trim() || '0x',
        valueWei,
        gasLimit,
        feeOption: ChainTxFeeOption.SWAP,
        walletAccount,
        walletIndex,
        hdMode,
        walletType
      })
    }

    return Rx.of(
      RD.failure({
        errorId: ErrorId.SEND_TX,
        msg: `Unsupported v3 execution method: ${method}`
      })
    )
  }

  return Rx.of(RD.pending).pipe(
    RxOp.switchMap(() => dispatch$()),
    RxOp.switchMap((txHashRD) => {
      if (!RD.isSuccess(txHashRD) || !uuid || !registerSigned) {
        return Rx.of({ swapTx: txHashRD })
      }
      const txHash = txHashRD.value
      return Rx.from(registerSigned(txHash, uuid)).pipe(
        RxOp.map(() => ({ swapTx: txHashRD })),
        RxOp.catchError((err) => {
          logger.warn('THORChain v3 /signed notification failed; tx is already broadcast', {
            txHash,
            uuid,
            error: err instanceof Error ? err.message : String(err)
          })
          return Rx.of({ swapTx: txHashRD })
        })
      )
    }),
    RxOp.catchError((error) =>
      Rx.of({
        swapTx: RD.failure({
          errorId: ErrorId.SEND_TX,
          msg: error instanceof Error ? error.message : String(error)
        })
      })
    )
  )
}

export const streamingSwap$ = (txhash: string): StreamingTxState$ => {
  return getTxStatus$(txhash).pipe(
    RxOp.map((txStagesRD): StreamingTxState => {
      return { streamingTx: txStagesRD }
    })
  )
}
