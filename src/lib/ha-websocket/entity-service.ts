import type { HAEntity, HALabel, EntityRegistryEntry } from '@/types/ha'
import type { DeviceRegistryEntry, HAWebSocketState, OptimisticOverride } from './types'
import { ensureLabel, updateLabels, withoutLabels } from './label-store'
import { notifyMessageHandlers, notifyRegistryHandlers } from './message-router'
import { rebuildEntityAreas, resolveAreaId } from './entity-areas'
import { HARequestError, request } from './request'
import {
  DEVICE_ORDER_LABEL_PREFIX,
  DEFAULT_ORDER,
  OPTIMISTIC_DURATION,
  STUGA_HIDDEN_LABEL,
} from '@/lib/constants'
import { getDevModeSync } from '@/lib/dev-mode'

// Timer references for optimistic state cleanup
const optimisticTimers = new Map<string, NodeJS.Timeout>()

/** Set optimistic state for immediate UI feedback */
export function setOptimisticState(
  state: HAWebSocketState,
  entityId: string,
  newState: string,
  brightness?: number
): void {
  // Clear any existing timer
  const existingTimer = optimisticTimers.get(entityId)
  if (existingTimer) {
    clearTimeout(existingTimer)
  }

  // In demo mode, use a much longer duration (5 minutes) since no real state will arrive
  const { isDevMode } = getDevModeSync()
  const duration = isDevMode ? 300000 : OPTIMISTIC_DURATION

  // Set the override
  const override: OptimisticOverride = {
    state: newState,
    brightness,
    expiresAt: Date.now() + duration,
  }
  state.optimisticOverrides.set(entityId, override)

  // Schedule cleanup
  const timer = setTimeout(() => {
    state.optimisticOverrides.delete(entityId)
    optimisticTimers.delete(entityId)
    notifyMessageHandlers(state)
  }, duration)
  optimisticTimers.set(entityId, timer)

  // Notify immediately so UI updates
  notifyMessageHandlers(state)
}

/** Clear optimistic state (called when real state arrives) */
export function clearOptimisticState(state: HAWebSocketState, entityId: string): void {
  const existingTimer = optimisticTimers.get(entityId)
  if (existingTimer) {
    clearTimeout(existingTimer)
    optimisticTimers.delete(entityId)
  }
  state.optimisticOverrides.delete(entityId)
}

export function getEntities(state: HAWebSocketState): Map<string, HAEntity> {
  return state.entities
}

export function getEntity(state: HAWebSocketState, entityId: string): HAEntity | undefined {
  return state.entities.get(entityId)
}

export function getEntityRegistry(state: HAWebSocketState): Map<string, EntityRegistryEntry> {
  return state.entityRegistry
}

export function getLabels(state: HAWebSocketState): Map<string, HALabel> {
  return state.labels
}

/** Returns icon from entity registry first, falling back to state attributes. */
export function getEntityIcon(state: HAWebSocketState, entityId: string): string | undefined {
  const registryEntry = state.entityRegistry.get(entityId)
  if (registryEntry?.icon) return registryEntry.icon

  const entity = state.entities.get(entityId)
  if (entity?.attributes.icon && typeof entity.attributes.icon === 'string') {
    return entity.attributes.icon
  }

  return undefined
}

/** Order is stored in HA labels with a special prefix (e.g., "stuga-device-order-05"). */
export function getEntityOrder(state: HAWebSocketState, entityId: string): number {
  const entity = state.entityRegistry.get(entityId)
  if (!entity?.labels) return DEFAULT_ORDER

  for (const labelId of entity.labels) {
    const label = state.labels.get(labelId)
    if (label?.name.startsWith(DEVICE_ORDER_LABEL_PREFIX)) {
      const orderStr = label.name.slice(DEVICE_ORDER_LABEL_PREFIX.length)
      const order = parseInt(orderStr, 10)
      if (!isNaN(order)) return order
    }
  }
  return DEFAULT_ORDER
}

export async function setEntityOrder(
  state: HAWebSocketState,
  entityId: string,
  order: number
): Promise<void> {
  if (!state.entityRegistry.has(entityId)) return

  const orderLabelId = await ensureLabel(
    state,
    `${DEVICE_ORDER_LABEL_PREFIX}${order.toString().padStart(2, '0')}`
  )
  await updateLabels(state, { kind: 'entity', id: entityId }, (current) => [
    ...withoutLabels(state, current, (name) => name.startsWith(DEVICE_ORDER_LABEL_PREFIX)),
    orderLabelId,
  ])
}

/**
 * Decide where a new room has to be stored.
 *
 * An entity without a name of its own represents its device, and since 2026.10 HA rejects
 * a room on such an entity: the room belongs on the device. Other entities on that device
 * without a room of their own move along with it.
 */
function planAreaChange(
  state: HAWebSocketState,
  entry: EntityRegistryEntry | undefined,
  updates: { name?: string | null; area_id?: string | null }
): { entityAreaId?: string | null; device?: { id: string; areaId: string | null } } {
  const { area_id: areaId } = updates
  if (areaId === undefined) return {}
  if (!entry) return { entityAreaId: areaId }

  const isUnchanged = (resolveAreaId(state, entry) ?? null) === areaId
  const ownName = (updates.name === undefined ? entry.name : updates.name) || entry.original_name
  if (!entry.device_id || ownName) {
    // Writing an unchanged room would pin an entity that follows its device
    return isUnchanged ? {} : { entityAreaId: areaId }
  }

  return {
    entityAreaId: entry.area_id ? null : undefined,
    device: isUnchanged && !entry.area_id ? undefined : { id: entry.device_id, areaId },
  }
}

export async function updateEntity(
  state: HAWebSocketState,
  entityId: string,
  updates: {
    name?: string | null
    area_id?: string | null
    icon?: string | null
    device_class?: string | null
  }
): Promise<void> {
  // Entity might not be in registry (e.g., YAML-defined scenes), but we can still try to update it
  const { area_id: _areaId, ...fields } = updates
  const { entityAreaId, device } = planAreaChange(
    state,
    state.entityRegistry.get(entityId),
    updates
  )
  const changes = entityAreaId === undefined ? fields : { ...fields, area_id: entityAreaId }

  // The device goes first: if HA refuses the move, nothing has been changed
  if (device) {
    const updatedDevice = await request<Partial<DeviceRegistryEntry> | null>(state, {
      type: 'config/device_registry/update',
      device_id: device.id,
      area_id: device.areaId,
    })
    state.deviceRegistry.set(device.id, {
      ...state.deviceRegistry.get(device.id),
      ...updatedDevice,
      id: device.id,
      area_id: device.areaId,
    })
  }

  const result =
    Object.keys(changes).length > 0
      ? await request<{ entity_entry?: Partial<EntityRegistryEntry> } | null>(state, {
          type: 'config/entity_registry/update',
          entity_id: entityId,
          ...changes,
        })
      : null

  const updatedEntity: EntityRegistryEntry = {
    ...state.entityRegistry.get(entityId),
    ...result?.entity_entry,
    entity_id: entityId,
  }
  // Explicitly apply our updates in case they're not in the result
  if (updates.name !== undefined) updatedEntity.name = updates.name || undefined
  if (entityAreaId !== undefined) updatedEntity.area_id = entityAreaId || undefined
  if (updates.icon !== undefined) updatedEntity.icon = updates.icon || undefined
  if (updates.device_class !== undefined)
    updatedEntity.device_class = updates.device_class || undefined
  state.entityRegistry.set(entityId, updatedEntity)
  rebuildEntityAreas(state)

  // Update device_class in entity attributes if changed
  const stateEntity = state.entities.get(entityId)
  if (updates.device_class !== undefined && stateEntity) {
    if (updates.device_class) {
      stateEntity.attributes.device_class = updates.device_class
    } else {
      delete stateEntity.attributes.device_class
    }
  }

  notifyMessageHandlers(state)
  notifyRegistryHandlers(state)
}

/** Uses HA's native hidden_by registry field. */
export function isEntityHidden(state: HAWebSocketState, entityId: string): boolean {
  const entity = state.entityRegistry.get(entityId)
  return !!entity?.hidden_by
}

/**
 * Checks if an entity has entity_category 'config' or 'diagnostic'.
 * These are auxiliary entities (e.g., UniFi PoE ports, diagnostic sensors)
 * that shouldn't be shown in the main device view.
 */
export function isEntityAuxiliary(state: HAWebSocketState, entityId: string): boolean {
  const entity = state.entityRegistry.get(entityId)
  return entity?.entity_category === 'config' || entity?.entity_category === 'diagnostic'
}

export function getHiddenEntities(state: HAWebSocketState): Set<string> {
  const hidden = new Set<string>()
  for (const [entityId, entity] of state.entityRegistry) {
    if (entity.hidden_by) {
      hidden.add(entityId)
    }
  }
  return hidden
}

/** Sets HA's native hidden_by field to 'user' or null. */
export async function setEntityHidden(
  state: HAWebSocketState,
  entityId: string,
  hidden: boolean
): Promise<void> {
  // Check if already in desired state
  if (isEntityHidden(state, entityId) === hidden) return

  await request(state, {
    type: 'config/entity_registry/update',
    entity_id: entityId,
    hidden_by: hidden ? 'user' : null,
  })
  const entity = state.entityRegistry.get(entityId)
  if (entity) entity.hidden_by = hidden ? 'user' : undefined
  notifyRegistryHandlers(state)
}

/** Check if entity has the stuga-hidden label (hidden in Stuga only) */
export function isEntityHiddenInStuga(state: HAWebSocketState, entityId: string): boolean {
  const entity = state.entityRegistry.get(entityId)
  if (!entity?.labels) return false

  for (const labelId of entity.labels) {
    const label = state.labels.get(labelId)
    if (label?.name === STUGA_HIDDEN_LABEL) {
      return true
    }
  }
  return false
}

/** Get all entities with the stuga-hidden label */
export function getStugaHiddenEntities(state: HAWebSocketState): Set<string> {
  const hidden = new Set<string>()
  for (const [entityId, entity] of state.entityRegistry) {
    if (!entity.labels) continue
    for (const labelId of entity.labels) {
      const label = state.labels.get(labelId)
      if (label?.name === STUGA_HIDDEN_LABEL) {
        hidden.add(entityId)
        break
      }
    }
  }
  return hidden
}

/** Hide/show entity in Stuga only (via label), optionally also in HA */
export async function setEntityHiddenInStuga(
  state: HAWebSocketState,
  entityId: string,
  hidden: boolean,
  alsoHideInHA = false
): Promise<void> {
  if (!state.entityRegistry.has(entityId)) return

  if (isEntityHiddenInStuga(state, entityId) !== hidden) {
    const labelIds = hidden ? [await ensureLabel(state, STUGA_HIDDEN_LABEL)] : []
    await updateLabels(
      state,
      { kind: 'entity', id: entityId },
      (current) => [
        ...withoutLabels(state, current, (name) => name === STUGA_HIDDEN_LABEL),
        ...labelIds,
      ],
      { optimistic: true }
    )
  }

  if (alsoHideInHA) {
    await setEntityHidden(state, entityId, hidden)
  }
}

/** Sync all Stuga-hidden entities to/from HA hidden state */
export async function syncStugaHiddenToHA(
  state: HAWebSocketState,
  hideInHA: boolean
): Promise<void> {
  const stugaHidden = getStugaHiddenEntities(state)

  for (const entityId of stugaHidden) {
    await setEntityHidden(state, entityId, hideInHA)
  }
}

export async function deleteScene(state: HAWebSocketState, entityId: string): Promise<void> {
  await request(state, {
    type: 'call_service',
    domain: 'scene',
    service: 'delete',
    service_data: { entity_id: entityId },
  })
  state.entities.delete(entityId)
  state.entityRegistry.delete(entityId)
  state.entityAreas.delete(entityId)
  notifyMessageHandlers(state)
  notifyRegistryHandlers(state)
}

/** Never rejects: failures, including being offline, come back as `success: false`. */
export async function callService(
  state: HAWebSocketState,
  domain: string,
  service: string,
  data?: Record<string, unknown>
): Promise<{ success: boolean; error?: { code: string; message: string } }> {
  try {
    await request(state, { type: 'call_service', domain, service, service_data: data })
    return { success: true }
  } catch (error) {
    if (error instanceof HARequestError) {
      return { success: false, error: { code: error.code, message: error.message } }
    }
    return { success: false, error: { code: 'unknown_error', message: String(error) } }
  }
}
