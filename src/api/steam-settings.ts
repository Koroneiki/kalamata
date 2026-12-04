import { request } from './transport'

export function getSteamStatsSignIn() {
  return request('getSteamStatsSignIn', {})
}

export function startSteamStatsSignIn(credentials: {
  accountName: string
  password: string
}) {
  return request('startSteamStatsSignIn', credentials)
}

export function submitSteamStatsGuardCode(code: string) {
  return request('submitSteamStatsGuardCode', { code })
}

export function cancelSteamStatsSignIn() {
  return request('cancelSteamStatsSignIn', {})
}

export function signOutSteamStats() {
  return request('signOutSteamStats', {})
}

export function generateSteamSettings(appId: number) {
  return request('generateSteamSettings', { appId })
}

export function refreshGoldberg(appId: number) {
  return request('refreshGoldberg', { appId })
}

export function getGoldbergIni(appId: number) {
  return request('getGoldbergIni', { appId })
}

export function saveGoldbergIni(
  payload: Parameters<typeof request<'saveGoldbergIni'>>[1],
) {
  return request('saveGoldbergIni', payload)
}
