import type { EntityRegistryEntry } from '@/types/ha'
import type { HAWebSocketState } from './types'

/** An entity's own area wins, then its device's, then the parent device's (HA 2026.9+). */
export function resolveAreaId(
  state: HAWebSocketState,
  entry: EntityRegistryEntry
): string | undefined {
  if (entry.area_id) return entry.area_id
  const device = entry.device_id ? state.deviceRegistry.get(entry.device_id) : undefined
  if (device?.area_id) return device.area_id
  const parent = device?.parent_device_id
    ? state.deviceRegistry.get(device.parent_device_id)
    : undefined
  return parent?.area_id ?? undefined
}

/** Recompute which room every entity is in. Call after any area, device or entity change. */
export function rebuildEntityAreas(state: HAWebSocketState): void {
  const previous = state.entityAreas
  state.entityAreas = new Map()

  for (const [entityId, entry] of state.entityRegistry) {
    const areaId = resolveAreaId(state, entry)
    const areaName = areaId ? state.areaRegistry.get(areaId)?.name : undefined
    if (areaName) state.entityAreas.set(entityId, areaName)
  }

  // Clear only areas we set ourselves; some integrations report their own `area` attribute
  for (const entityId of previous.keys()) {
    if (!state.entityAreas.has(entityId)) delete state.entities.get(entityId)?.attributes.area
  }
  applyAreasToEntities(state)
}

/** Copies area name from entityAreas map into entity.attributes.area for convenience. */
export function applyAreasToEntities(state: HAWebSocketState): void {
  for (const [entityId, areaName] of state.entityAreas) {
    const entity = state.entities.get(entityId)
    if (entity) {
      entity.attributes.area = areaName
    }
  }
}
