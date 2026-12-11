import * as RD from '@devexperts/remote-data-ts'
import type { IpcMain } from 'electron'

import { AppUpdateRD } from '../../shared/api/types'
import IPCMessages from '../ipc/messages'

/**
 * Auto-update checks are intentionally disabled in Thwallet Desktop until
 * Thwallet-owned signed release infrastructure is independently audited and
 * configured. Returns an explicit `disabled` status so Settings never misleads
 * users with "No update available".
 */
export const registerAppCheckUpdatedHandler = (ipcMain: Pick<IpcMain, 'handle'>, _isDev = false) => {
  ipcMain.handle(
    IPCMessages.APP_CHECK_FOR_UPDATE,
    (): Promise<AppUpdateRD> => Promise.resolve(RD.success({ status: 'disabled' }))
  )
}
