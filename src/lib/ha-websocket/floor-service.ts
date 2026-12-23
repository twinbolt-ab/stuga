import type { HAFloor } from '@/types/ha'
import { isHAFloor } from '@/types/ha'
import type { HAWebSocketState } from './types'
import { notifyRegistryHandlers } from './message-router'
import { request } from './request'
import { DEFAULT_ORDER, ORDER_GAP } from '@/lib/constants'
import { logger } from '@/lib/logger'

export function getFloors(state: HAWebSocketState): Map<string, HAFloor> {
  return state.floors
}

export function getFloor(state: HAWebSocketState, floorId: string): HAFloor | undefined {
  return state.floors.get(floorId)
}

/** Returns the floor's level field, used for sorting floors in the UI. */
export function getFloorOrder(state: HAWebSocketState, floorId: string): number {
  const floor = state.floors.get(floorId)
  return floor?.level ?? DEFAULT_ORDER
}

export async function updateFloor(
  state: HAWebSocketState,
  floorId: string,
  updates: { name?: string; icon?: string | null }
): Promise<void> {
  if (!state.floors.has(floorId)) throw new Error('Floor not found')

  const result = await request<Partial<HAFloor> | null>(state, {
    type: 'config/floor_registry/update',
    floor_id: floorId,
    ...updates,
  })

  const floor = state.floors.get(floorId)
  if (!floor) return // Deleted elsewhere in the meantime

  const updatedFloor: HAFloor = { ...floor, ...result }
  // Explicitly apply our updates in case they're not in the result
  if (updates.name !== undefined) updatedFloor.name = updates.name
  if (updates.icon !== undefined) updatedFloor.icon = updates.icon || undefined
  state.floors.set(floorId, updatedFloor)
  notifyRegistryHandlers(state)
}

/** Updates HA's built-in level field to persist floor ordering. */
export async function setFloorOrder(
  state: HAWebSocketState,
  floorId: string,
  order: number
): Promise<void> {
  await setFloorOrderSilent(state, floorId, order)
  notifyRegistryHandlers(state)
}

export async function createFloor(state: HAWebSocketState, name: string): Promise<string> {
  const floor = await request(state, { type: 'config/floor_registry/create', name })
  if (!isHAFloor(floor)) throw new Error('Failed to create floor')

  state.floors.set(floor.floor_id, floor)
  notifyRegistryHandlers(state)
  return floor.floor_id
}

export async function deleteFloor(state: HAWebSocketState, floorId: string): Promise<void> {
  await request(state, { type: 'config/floor_registry/delete', floor_id: floorId })
  state.floors.delete(floorId)
  notifyRegistryHandlers(state)
}

/**
 * Sets floor level without triggering registry notification.
 * Used by saveFloorOrderBatch to batch multiple updates.
 */
async function setFloorOrderSilent(
  state: HAWebSocketState,
  floorId: string,
  order: number
): Promise<void> {
  if (!state.floors.has(floorId)) return

  await request(state, {
    type: 'config/floor_registry/update',
    floor_id: floorId,
    level: order,
  })
  const floor = state.floors.get(floorId)
  if (floor) floor.level = order
}

/**
 * Saves floor order to Home Assistant for floors that have changed position.
 * Compares orderedFloors against originalFloors and only updates floors whose index changed.
 * Batches registry notification to fire only once after all updates complete.
 */
export async function saveFloorOrderBatch(
  state: HAWebSocketState,
  orderedFloors: HAFloor[],
  originalFloors: HAFloor[]
): Promise<void> {
  let hasChanges = false

  for (let i = 0; i < orderedFloors.length; i++) {
    const floor = orderedFloors[i]
    const originalIndex = originalFloors.findIndex((f) => f.floor_id === floor.floor_id)
    if (originalIndex !== i) {
      try {
        await setFloorOrderSilent(state, floor.floor_id, i * ORDER_GAP)
        hasChanges = true
      } catch (error) {
        logger.error('FloorService', 'Failed to save floor order:', error)
      }
    }
  }

  // Notify once after all updates complete
  if (hasChanges) {
    notifyRegistryHandlers(state)
  }
}
