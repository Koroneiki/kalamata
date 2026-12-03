import { request } from '@/api/transport'

export function searchApps(term: string) {
  return request('searchApps', { term })
}

export function getAppSummary(appId: number) {
  return request('getAppSummary', { appId })
}

export function getAppDetails(appId: number) {
  return request('getAppDetails', { appId })
}

export function getAppDetailsBatch(appIds: number[]) {
  return request('getAppDetailsBatch', { appIds })
}

export function checkAvailableUpdate(appId: number) {
  return request('checkAvailableUpdate', { appId })
}

export function checkAvailableUpdates(appIds: number[]) {
  return request('checkAvailableUpdates', { appIds })
}

export function openInstallDirectory(appId: number) {
  return request('openInstallDirectory', { appId })
}

export function acquireManifest(
  appId: number,
  depotId: number,
  manifestId: string,
  approveLowQuotaHubcap?: boolean,
  parentAppId = appId,
) {
  return request('acquireManifest', {
    appId,
    parentAppId,
    depotId,
    manifestId,
    approveLowQuotaHubcap,
  })
}

export function acquireDepotKeys(
  appId: number,
  depotIds: number[],
  options?: { approveLowQuotaHubcap?: boolean; automatic?: boolean },
) {
  return request('acquireDepotKeys', {
    appId,
    depotIds,
    ...options,
  })
}
