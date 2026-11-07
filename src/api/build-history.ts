import { request } from '@/api/transport'

export function getBuildHistory(appId: number) {
  return request('getBuildHistory', { appId })
}

export function refreshBuildHistory(appId: number) {
  return request('refreshBuildHistory', { appId })
}

export function importBuildHistory(appId: number) {
  return request('importBuildHistory', { appId })
}

export function importBuildHistoryFromSteamDb(appId: number) {
  return request('importBuildHistoryFromSteamDb', { appId })
}
