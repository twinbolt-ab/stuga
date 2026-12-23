/**
 * Label Service
 *
 * Cleanup operations on the Home Assistant label registry.
 * To add or change labels on an entity or area, use label-store.ts.
 */

import type { HAWebSocketState } from './types'
import { notifyRegistryHandlers } from './message-router'
import { updateLabels, type LabelTarget } from './label-store'
import { request } from './request'

/** Delete a label from the Home Assistant label registry. */
export async function deleteLabel(state: HAWebSocketState, labelId: string): Promise<void> {
  await request(state, { type: 'config/label_registry/delete', label_id: labelId })
  state.labels.delete(labelId)
  notifyRegistryHandlers(state)
}

/** Take the given labels off an entity or area, leaving its other labels alone. */
export async function removeLabels(
  state: HAWebSocketState,
  target: LabelTarget,
  labelIds: ReadonlySet<string>
): Promise<void> {
  await updateLabels(state, target, (current) => current.filter((id) => !labelIds.has(id)))
}
