import { defineQueryOptions, useQuery } from '@pinia/colada'
import { toValue, type MaybeRefOrGetter } from 'vue'

import {
  checkAvailableUpdate,
  checkAvailableUpdates,
  getAppDetails,
  getAppSummary,
  searchApps,
} from '@/api/apps'
import { getLibrary } from '@/api/library'
import { checkApplicationUpdate } from '@/api/application-update'
import { getHubcapUsage, getSettings } from '@/api/settings'
import {
  getColdClientDependencies,
  getColdClientStatus,
} from '@/api/cold-client'

export const appQueryKeys = {
  summary: (appId: number) => ['app-summary', appId] as const,
  details: (appId: number) => ['app', appId] as const,
  availableUpdate: (appId: number) => ['available-update', appId] as const,
}

export const libraryQueryKey = ['library'] as const
export const settingsQueryKey = ['settings'] as const
export const hubcapUsageQueryKey = ['hubcap-usage'] as const
export const applicationUpdateQueryKey = ['application-update'] as const
export const goldbergIniQueryKey = (appId: number) =>
  ['goldberg-ini', appId] as const
export const coldClientDependenciesQueryKey = [
  'cold-client-dependencies',
] as const
export const coldClientQueryKeys = {
  all: ['cold-client-status'] as const,
  status: (appId: number) => ['cold-client-status', appId] as const,
}
export const coldClientDependencyUpdateMutationKey = [
  'cold-client-dependency-update',
] as const

const appSummaryQuery = defineQueryOptions((appId: number) => ({
  key: appQueryKeys.summary(appId),
  query: () => getAppSummary(appId),
}))

export const appDetailsQuery = defineQueryOptions((appId: number) => ({
  key: appQueryKeys.details(appId),
  query: () => getAppDetails(appId),
}))

export const availableUpdateQuery = defineQueryOptions((appId: number) => ({
  key: appQueryKeys.availableUpdate(appId),
  query: () => fetchAvailableUpdate(appId),
}))

export async function fetchAvailableUpdate(appId: number) {
  try {
    return await checkAvailableUpdate(appId)
  } catch {
    return {
      status: 'error' as const,
      appId,
      message: 'Could not check this app for updates.',
      checkedAt: Date.now(),
    }
  }
}

export async function fetchAvailableUpdates(appIds: number[]) {
  try {
    return await checkAvailableUpdates(appIds)
  } catch {
    return appIds.map((appId) => ({
      status: 'error' as const,
      appId,
      message: 'Could not check this app for updates.',
      checkedAt: Date.now(),
    }))
  }
}

const libraryQuery = defineQueryOptions({
  key: libraryQueryKey,
  query: getLibrary,
})

const settingsQuery = defineQueryOptions({
  key: settingsQueryKey,
  query: getSettings,
})
const hubcapUsageQuery = defineQueryOptions({
  key: hubcapUsageQueryKey,
  query: getHubcapUsage,
})
const applicationUpdateQuery = defineQueryOptions({
  key: applicationUpdateQueryKey,
  query: checkApplicationUpdate,
})
const coldClientDependenciesQuery = defineQueryOptions({
  key: coldClientDependenciesQueryKey,
  query: getColdClientDependencies,
})
const coldClientStatusQuery = defineQueryOptions((appId: number) => ({
  key: coldClientQueryKeys.status(appId),
  query: () => getColdClientStatus(appId),
}))

export function useAppSearchQuery(
  term: MaybeRefOrGetter<string>,
  enabled: MaybeRefOrGetter<boolean>,
) {
  return useQuery(() => {
    const searchTerm = toValue(term)
    return {
      key: ['app-search', searchTerm],
      query: () => searchApps(searchTerm),
      enabled: toValue(enabled),
      // Unlike app details, search terms don't need a session-long cache.
      gcTime: 0,
    }
  })
}

export function useAppSummaryQuery(appId: MaybeRefOrGetter<number>) {
  return useQuery(() => appSummaryQuery(toValue(appId)))
}

export function useLibraryQuery() {
  return useQuery(libraryQuery)
}

export function useSettingsQuery() {
  return useQuery(settingsQuery)
}

export function useHubcapUsageQuery() {
  return useQuery(hubcapUsageQuery)
}

export function useApplicationUpdateQuery() {
  return useQuery(applicationUpdateQuery)
}

export function useColdClientDependenciesQuery() {
  return useQuery(coldClientDependenciesQuery)
}

export function useColdClientStatusQuery(appId: MaybeRefOrGetter<number>) {
  return useQuery(() => coldClientStatusQuery(toValue(appId)))
}
