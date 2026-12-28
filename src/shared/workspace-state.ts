/**
 * Connected machines whose workspace lists still need their initial load.
 * Existing machines stay untouched when another host connects.
 */
export function workspaceMachineIdsToLoad(
  connectedIds: readonly string[],
  loadedIds: ReadonlySet<string>,
): string[] {
  return connectedIds.filter((id) => !loadedIds.has(id))
}
