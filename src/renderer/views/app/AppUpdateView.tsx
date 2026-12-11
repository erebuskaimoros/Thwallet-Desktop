import { useEffect, useMemo } from 'react'

import * as RD from '@devexperts/remote-data-ts'

import { ExternalUrl } from '../../../shared/const'
import { AppUpdate, AppUpdateModalProps } from '../../components/app'
import { useAppUpdate } from '../../hooks/useAppUpdate'

const ONE_HOUR_PERIOD = 1000 * 60 * 60

export const AppUpdateView = () => {
  const { appUpdater, resetAppUpdater, checkForUpdates } = useAppUpdate()

  useEffect(() => {
    // check for updates at onMount
    checkForUpdates()
    // re-check for updates every 6 hours
    const interval = setInterval(checkForUpdates, ONE_HOUR_PERIOD * 6)

    return () => {
      clearInterval(interval)
    }
  }, [checkForUpdates])

  const updateModalProps = useMemo((): AppUpdateModalProps => {
    if (RD.isSuccess(appUpdater) && appUpdater.value.status === 'available') {
      const { version } = appUpdater.value
      return {
        isOpen: true,
        goToUpdates: () => window.apiUrl.openExternal(`${ExternalUrl.GITHUB_RELEASE}${version}`),
        version,
        close: resetAppUpdater
      }
    }
    return { isOpen: false }
  }, [appUpdater, resetAppUpdater])
  return <AppUpdate {...updateModalProps} />
}
