import type { HAWebSocketState } from './types'
import { ensureLabel, updateLabels, withoutLabels } from './label-store'
import { COVER_INVERTED_LABEL, COVER_CLOSED_PRC_PREFIX } from '@/lib/constants'
import { DEFAULT_COVER_SETTINGS, type CoverSettings } from '@/lib/utils/cover'

/** Read per-cover Stuga overrides from the entity's labels. */
export function getCoverSettings(state: HAWebSocketState, entityId: string): CoverSettings {
  const entry = state.entityRegistry.get(entityId)
  if (!entry?.labels) return DEFAULT_COVER_SETTINGS

  let inverted = false
  let closedPrc = 0
  for (const labelId of entry.labels) {
    const label = state.labels.get(labelId)
    if (!label) continue
    if (label.name === COVER_INVERTED_LABEL) {
      inverted = true
    } else if (label.name.startsWith(COVER_CLOSED_PRC_PREFIX)) {
      const parsed = parseInt(label.name.slice(COVER_CLOSED_PRC_PREFIX.length), 10)
      if (!isNaN(parsed)) {
        closedPrc = Math.max(0, Math.min(100, parsed))
      }
    }
  }
  return { inverted, closedPrc }
}

export async function setCoverInverted(
  state: HAWebSocketState,
  entityId: string,
  inverted: boolean
): Promise<void> {
  if (!state.entityRegistry.has(entityId)) return

  const labelIds = inverted ? [await ensureLabel(state, COVER_INVERTED_LABEL)] : []
  await updateLabels(
    state,
    { kind: 'entity', id: entityId },
    (current) => [
      ...withoutLabels(state, current, (name) => name === COVER_INVERTED_LABEL),
      ...labelIds,
    ],
    { optimistic: true }
  )
}

/** Pass null to clear (default behavior, no remap). */
export async function setCoverClosedPrc(
  state: HAWebSocketState,
  entityId: string,
  prc: number | null
): Promise<void> {
  if (!state.entityRegistry.has(entityId)) return

  const labelIds: string[] = []
  if (prc !== null && prc > 0) {
    const clamped = Math.max(0, Math.min(100, Math.round(prc)))
    labelIds.push(await ensureLabel(state, `${COVER_CLOSED_PRC_PREFIX}${clamped}`))
  }
  await updateLabels(
    state,
    { kind: 'entity', id: entityId },
    (current) => [
      ...withoutLabels(state, current, (name) => name.startsWith(COVER_CLOSED_PRC_PREFIX)),
      ...labelIds,
    ],
    { optimistic: true }
  )
}
