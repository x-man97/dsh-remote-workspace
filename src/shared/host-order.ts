/** Where a dragged host should be inserted relative to the drop target. */
export type HostDropPosition = 'before' | 'after'

/**
 * Sort hosts by their saved order. Hosts missing from the saved list keep their
 * discovery order and follow the explicitly ordered hosts.
 */
export function applyHostOrder<T extends { id: string }>(machines: readonly T[], order: readonly string[]): T[] {
  if (order.length === 0) return [...machines]
  const rank = new Map<string, number>()
  for (const id of order) {
    if (!rank.has(id)) rank.set(id, rank.size)
  }
  if (rank.size === 0) return [...machines]
  return machines
    .map((machine, index) => ({ machine, index }))
    .sort((a, b) => {
      const aRank = rank.get(a.machine.id)
      const bRank = rank.get(b.machine.id)
      if (aRank !== undefined && bRank !== undefined) return aRank - bRank
      if (aRank !== undefined) return -1
      if (bRank !== undefined) return 1
      return a.index - b.index
    })
    .map((entry) => entry.machine)
}

/** Move one host before or after another host without mutating the input list. */
export function moveHostId(
  ids: readonly string[],
  sourceId: string,
  targetId: string,
  position: HostDropPosition,
): string[] {
  if (sourceId === targetId || !ids.includes(sourceId) || !ids.includes(targetId)) return [...ids]
  const next = ids.filter((id) => id !== sourceId)
  const targetIndex = next.indexOf(targetId)
  next.splice(targetIndex + (position === 'after' ? 1 : 0), 0, sourceId)
  return next
}
