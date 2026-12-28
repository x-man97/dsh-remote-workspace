import type { OperationSnapshot } from './types.js'

/** Machines that currently have a running operation, in first-seen order. */
export function runningOperationMachineIds(
  operations: readonly OperationSnapshot[],
  kind?: OperationSnapshot['kind'],
): string[] {
  const ids: string[] = []
  for (const operation of operations) {
    if (operation.state !== 'running' || operation.machineId === undefined) continue
    if (kind !== undefined && operation.kind !== kind) continue
    if (!ids.includes(operation.machineId)) ids.push(operation.machineId)
  }
  return ids
}

/** Whether any tracked operation is still running. */
export function hasRunningOperation(operations: readonly OperationSnapshot[]): boolean {
  return operations.some((operation) => operation.state === 'running')
}
