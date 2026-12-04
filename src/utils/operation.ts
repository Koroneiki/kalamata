import type {
  ActiveOperationState,
  OperationKind,
  OperationPhase,
  OperationState,
  PausedOperationState,
} from '../types/rpc.ts'

export function isCurrentOperation(
  state: OperationState,
): state is ActiveOperationState | PausedOperationState {
  return state.status === 'active' || state.status === 'paused'
}

export function isPausableOperationPhase(phase: OperationPhase): boolean {
  return ['staging', 'downloading', 'verifying', 'preparing-files'].includes(
    phase,
  )
}

export function operationCompletionMessage(
  kind: OperationKind,
  desiredDepotIds: number[],
): string {
  if (kind === 'download') return 'Finished installing'
  if (kind === 'reconcile' && desiredDepotIds.length === 0)
    return 'Finished uninstalling'
  if (kind === 'reconcile') return 'Finished updating'
  return 'Files have been verified'
}
