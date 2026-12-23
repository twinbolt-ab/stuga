import type { AreaRegistryEntry } from '@/types/ha'
import { isAreaRegistryEntry } from '@/types/ha'
import type { HAWebSocketState } from './types'
import { ensureLabel, updateLabels, withoutLabels } from './label-store'
import { notifyMessageHandlers, notifyRegistryHandlers } from './message-router'
import { rebuildEntityAreas } from './entity-areas'
import { request } from './request'
import {
  ROOM_ORDER_LABEL_PREFIX,
  TEMPERATURE_SENSOR_LABEL_PREFIX,
  DEFAULT_ORDER,
} from '@/lib/constants'

/** Order is stored in HA labels with a special prefix (e.g., "stuga-room-order-05"). */
export function getAreaOrder(state: HAWebSocketState, areaId: string): number {
  const area = state.areaRegistry.get(areaId)
  if (!area?.labels) return DEFAULT_ORDER

  for (const labelId of area.labels) {
    const label = state.labels.get(labelId)
    if (label?.name.startsWith(ROOM_ORDER_LABEL_PREFIX)) {
      const orderStr = label.name.slice(ROOM_ORDER_LABEL_PREFIX.length)
      const order = parseInt(orderStr, 10)
      if (!isNaN(order)) return order
    }
  }
  return DEFAULT_ORDER
}

export function getAreaIcon(state: HAWebSocketState, areaId: string): string | undefined {
  return state.areaRegistry.get(areaId)?.icon
}

/** Temperature sensor is stored in HA labels (e.g., "stuga-temp-sensor.bedroom_temperature"). */
export function getAreaTemperatureSensor(
  state: HAWebSocketState,
  areaId: string
): string | undefined {
  const area = state.areaRegistry.get(areaId)
  if (!area?.labels) return undefined

  for (const labelId of area.labels) {
    const label = state.labels.get(labelId)
    if (label?.name.startsWith(TEMPERATURE_SENSOR_LABEL_PREFIX)) {
      // Extract entity_id from label name (e.g., "stuga-temp-sensor.bedroom_temperature" -> "sensor.bedroom_temperature")
      return label.name.slice(TEMPERATURE_SENSOR_LABEL_PREFIX.length)
    }
  }
  return undefined
}

export async function setAreaOrder(
  state: HAWebSocketState,
  areaId: string,
  order: number
): Promise<void> {
  if (!state.areaRegistry.has(areaId)) return

  const orderLabelId = await ensureLabel(
    state,
    `${ROOM_ORDER_LABEL_PREFIX}${order.toString().padStart(2, '0')}`
  )
  await updateLabels(state, { kind: 'area', id: areaId }, (current) => [
    ...withoutLabels(state, current, (name) => name.startsWith(ROOM_ORDER_LABEL_PREFIX)),
    orderLabelId,
  ])
}

/** Pass null to clear the selected sensor. */
export async function setAreaTemperatureSensor(
  state: HAWebSocketState,
  areaId: string,
  sensorEntityId: string | null
): Promise<void> {
  if (!state.areaRegistry.has(areaId)) return

  const sensorLabelIds = sensorEntityId
    ? [await ensureLabel(state, `${TEMPERATURE_SENSOR_LABEL_PREFIX}${sensorEntityId}`)]
    : []
  await updateLabels(state, { kind: 'area', id: areaId }, (current) => [
    ...withoutLabels(state, current, (name) => name.startsWith(TEMPERATURE_SENSOR_LABEL_PREFIX)),
    ...sensorLabelIds,
  ])
}

export async function updateArea(
  state: HAWebSocketState,
  areaId: string,
  updates: { name?: string; floor_id?: string | null; icon?: string | null }
): Promise<void> {
  if (!state.areaRegistry.has(areaId)) throw new Error('Area not found')

  const result = await request<Partial<AreaRegistryEntry> | null>(state, {
    type: 'config/area_registry/update',
    area_id: areaId,
    ...updates,
  })

  const area = state.areaRegistry.get(areaId)
  if (!area) return // Deleted elsewhere in the meantime

  const updatedArea: AreaRegistryEntry = { ...area, ...result }
  // Explicitly apply our updates in case they're not in the result
  if (updates.name !== undefined) updatedArea.name = updates.name
  if (updates.floor_id !== undefined) updatedArea.floor_id = updates.floor_id || undefined
  if (updates.icon !== undefined) updatedArea.icon = updates.icon || undefined
  state.areaRegistry.set(areaId, updatedArea)

  if (updatedArea.name !== area.name) {
    rebuildEntityAreas(state)
    notifyMessageHandlers(state)
  }
  notifyRegistryHandlers(state)
}

export async function createArea(
  state: HAWebSocketState,
  name: string,
  floorId?: string
): Promise<string> {
  const area = await request(state, {
    type: 'config/area_registry/create',
    name,
    ...(floorId ? { floor_id: floorId } : {}),
  })
  if (!isAreaRegistryEntry(area)) throw new Error('Failed to create area')

  state.areaRegistry.set(area.area_id, area)
  notifyRegistryHandlers(state)
  return area.area_id
}

export async function deleteArea(state: HAWebSocketState, areaId: string): Promise<void> {
  await request(state, { type: 'config/area_registry/delete', area_id: areaId })
  state.areaRegistry.delete(areaId)
  rebuildEntityAreas(state)
  notifyMessageHandlers(state)
  notifyRegistryHandlers(state)
}
