import React, { createContext, useContext, useMemo } from 'react'

import {
  createThorchainV3TransactionTrackingService,
  defaultThorchainV3Client,
  isThorchainV3Enabled,
  ThorchainV3Client,
  ThorchainV3TransactionTrackingService
} from '../services/thorchainV3'

export type ThorchainV3ContextValue = {
  client: ThorchainV3Client
  isV3Enabled: typeof isThorchainV3Enabled
  transactionTrackingService: ThorchainV3TransactionTrackingService
}

const defaultTrackingService = createThorchainV3TransactionTrackingService(defaultThorchainV3Client)

const initialContext: ThorchainV3ContextValue = {
  client: defaultThorchainV3Client,
  isV3Enabled: isThorchainV3Enabled,
  transactionTrackingService: defaultTrackingService
}

const ThorchainV3Context = createContext<ThorchainV3ContextValue>(initialContext)

/**
 * Provides the shared THORChain Swap API v3 client and swap tracker.
 * Note: does not dispose the module-level singleton on unmount so React StrictMode
 * double-mounts never cancel active background swap tracking polls.
 */
export const ThorchainV3Provider = ({ children }: { children: React.ReactNode }): JSX.Element => {
  const value = useMemo<ThorchainV3ContextValue>(
    () => ({
      client: defaultThorchainV3Client,
      isV3Enabled: isThorchainV3Enabled,
      transactionTrackingService: defaultTrackingService
    }),
    []
  )

  return <ThorchainV3Context.Provider value={value}>{children}</ThorchainV3Context.Provider>
}

export const useThorchainV3Context = (): ThorchainV3ContextValue => useContext(ThorchainV3Context)
