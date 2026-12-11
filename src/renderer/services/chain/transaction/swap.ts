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
import { checkMemolessReference$, getTxStatus$ } from '../../thorchain'
import { validateMemolessPreflightResponse } from '../../thorchainV3/validation'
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
import { sendPoolTx$, sendTx$ } from './common'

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

// Track UUIDs already dispatched to a signer so a duplicate subscription or upstream re-emission
// can never trigger a second broadcast for the same committed order.
const dispatchedV3Uuids = new Set<string>()
const MAX_DISPATCHED_UUID_CACHE = 256

const rememberDispatchedUuid = (uuid: string): boolean => {
  if (dispatchedV3Uuids.has(uuid)) return false
  if (dispatchedV3Uuids.size >= MAX_DISPATCHED_UUID_CACHE) {
    const oldest = dispatchedV3Uuids.values().next().value
    if (oldest) dispatchedV3Uuids.delete(oldest)
  }
  dispatchedV3Uuids.add(uuid)
  return true
}

/**
 * Executes a pre-validated THORChain Swap API v3 committed route:
 * - `thorchain_deposit` → live consensus vault/router check (`validateAndResolvePool$`) → `sendPoolTx$`
 *   using the verified consensus address/router and validated expiry deadline.
 * - `transfer` (`THORCHAIN_MEMOLESS`) → live consensus vault check (`validateAndResolvePool$`) →
 *   THORNode `/thorchain/memo/check/{asset}/{amount1e8}` reference verification → exact-amount `sendTx$`
 *   (`sendMax: false`, `exactAmount: true`) using the verified consensus vault address.
 * - `transfer` (`NEAR`) → exact-amount `sendTx$` (`sendMax: false`, `exactAmount: true`).
 *
 * After broadcast succeeds, emits `RD.success(txHash)` immediately and fires optional
 * `registerSigned(txHash, uuid)` asynchronously in the background so an API outage can
 * never keep an already-broadcast swap stuck in pending state or invite a double-spend retry.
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
  return Rx.defer(() => {
    if (uuid && !rememberDispatchedUuid(uuid)) {
      return Rx.of({
        swapTx: RD.failure({
          errorId: ErrorId.SEND_TX,
          msg: `Swap order ${uuid} was already dispatched for signing.`
        })
      })
    }

    let signedReported = false

    const dispatch$ = (): ReturnType<typeof sendTx$> => {
      const {
        provider,
        method,
        execution,
        targetAsset,
        expectedDestination,
        requiredMinBuyAmount,
        effectiveSellAmountBase,
        effectiveSellAmount1e8,
        sourceV3AssetId,
        expectedMemolessReference,
        destinationTag,
        router: validatedRouter,
        expirySeconds
      } = validated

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

        if (isSettlementNativeDeposit) {
          const nodeCheck$ = protocol === THORChain ? validateNode$() : mayaValidateNode$()
          return nodeCheck$.pipe(
            RxOp.filter((rd): boolean => RD.isSuccess(rd) || RD.isFailure(rd)),
            RxOp.take(1),
            RxOp.startWith<RD.RemoteData<{ errorId: ErrorId; msg: string }, boolean>>(RD.pending),
            liveData.chain(() =>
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
                sendMax,
                expiry: expirySeconds
              })
            )
          )
        }

        // Verify live consensus vault & router via THORNode/MAYANode `/inbound_addresses`
        // and dispatch strictly to the verified consensus pool address & router.
        const committedPoolAddress: PoolAddress = {
          protocol,
          chain,
          address: recipient,
          router,
          halted: false
        }
        const consensusPool$ =
          protocol === THORChain
            ? midgardPoolsService.validateAndResolvePool$(committedPoolAddress, chain)
            : mayaMidgardPoolsService.validateAndResolvePool$(committedPoolAddress, chain)

        return consensusPool$.pipe(
          liveData.chain((verifiedPool) =>
            sendPoolTx$({
              walletType,
              router: verifiedPool.router,
              asset,
              recipient: verifiedPool.address,
              amount,
              memo,
              feeOption: ChainTxFeeOption.SWAP,
              sender,
              walletAccount,
              walletIndex,
              hdMode,
              protocol,
              sendMax,
              expiry: expirySeconds
            })
          )
        )
      }

      if (method === 'transfer') {
        const depositAddress = execution.depositAddress?.trim() ?? ''
        // Use exact BigNumber-scaled integer base units (avoids IEEE-754 Math.pow precision loss on 24dp NEAR)
        const transferAmount = baseAmount(effectiveSellAmountBase, amount.decimal)

        if (provider === 'THORCHAIN_MEMOLESS') {
          if (!sourceV3AssetId || !effectiveSellAmount1e8) {
            return Rx.of(
              RD.failure({
                errorId: ErrorId.SEND_TX,
                msg: 'Refused to sign memoless swap: missing source asset ID or 1e8 amount for THORNode verification.'
              })
            )
          }

          const { chain } = getAssetChain(asset, THORChain)
          const committedPoolAddress: PoolAddress = {
            protocol: THORChain,
            chain,
            address: depositAddress,
            router: O.none,
            halted: false
          }

          // 1. Verify depositAddress matches live THORChain inbound vault consensus.
          // 2. Verify THORNode `/thorchain/memo/check/{asset}/{amount1e8}` resolves to a live,
          //    non-exhausted, affiliate-free swap memo matching user's buy asset, destination, and min limit.
          // 3. Dispatch as an exact-amount transfer (`sendMax: false`, `exactAmount: true`) to the verified vault.
          return midgardPoolsService.validateAndResolvePool$(committedPoolAddress, chain).pipe(
            liveData.chain((verifiedPool) =>
              checkMemolessReference$(sourceV3AssetId, effectiveSellAmount1e8).pipe(
                liveData.mapLeft((error) => ({
                  errorId: ErrorId.SEND_TX,
                  msg: error?.message ?? String(error)
                })),
                liveData.chain((preflight) => {
                  try {
                    validateMemolessPreflightResponse(preflight, {
                      targetAsset,
                      expectedDestination,
                      requiredMinBuyAmount,
                      expectedReference: expectedMemolessReference
                    })
                  } catch (err) {
                    return Rx.of(
                      RD.failure({
                        errorId: ErrorId.SEND_TX,
                        msg: err instanceof Error ? err.message : String(err)
                      })
                    )
                  }
                  return sendTx$({
                    walletType,
                    asset,
                    recipient: verifiedPool.address,
                    amount: transferAmount,
                    memo: '',
                    feeOption: ChainTxFeeOption.SWAP,
                    sender,
                    walletAccount,
                    walletIndex,
                    hdMode,
                    allowOwnerOffCurve: true,
                    sendMax: false,
                    exactAmount: true,
                    useNodeFeeRate: true,
                    nodeFeeRateProtocol: THORChain
                  })
                })
              )
            )
          )
        }

        const memo = execution.attachment?.type === 'text' ? execution.attachment.value : ''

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
          // Committed transfer amounts must never be silently rewritten by UTXO transferMax or EVM fee-clamping
          sendMax: false,
          exactAmount: true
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
      RxOp.tap((txHashRD) => {
        if (!RD.isSuccess(txHashRD) || !uuid || !registerSigned || signedReported) return
        signedReported = true
        const txHash = txHashRD.value
        // Fire /v3/signed + tracker registration asynchronously so UI receives RD.success(txHash) immediately
        void Promise.resolve(registerSigned(txHash, uuid)).catch((err) => {
          logger.warn('THORChain v3 /signed notification failed; tx is already broadcast', {
            txHash,
            uuid,
            error: err instanceof Error ? err.message : String(err)
          })
        })
      }),
      RxOp.map((txHashRD) => ({ swapTx: txHashRD })),
      RxOp.catchError((error) =>
        Rx.of({
          swapTx: RD.failure({
            errorId: ErrorId.SEND_TX,
            msg: error instanceof Error ? error.message : String(error)
          })
        })
      )
    )
  })
}

export const streamingSwap$ = (txhash: string): StreamingTxState$ => {
  return getTxStatus$(txhash).pipe(
    RxOp.map((txStagesRD): StreamingTxState => {
      return { streamingTx: txStagesRD }
    })
  )
}
