import * as RD from '@devexperts/remote-data-ts'
import type { IpcMain } from 'electron'
import { option as O } from 'fp-ts'

import { AppUpdateRD } from '../../shared/api/types'
import IPCMessages from '../ipc/messages'

/**
 * Auto-update checks are intentionally disabled in Thwallet Desktop until
 * Thwallet-owned signed release infrastructure is independently audited and
 * configured. This guarantees the app never polls upstream ASGARDEX releases.
 */
export const registerAppCheckUpdatedHandler = (ipcMain: Pick<IpcMain, 'handle'>, _isDev = false) => {
  ipcMain.handle(IPCMessages.APP_CHECK_FOR_UPDATE, (): Promise<AppUpdateRD> => Promise.resolve(RD.success(O.none)))
}
