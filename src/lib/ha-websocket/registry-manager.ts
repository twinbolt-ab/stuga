import type { HAEntity, HALabel, HAFloor, AreaRegistryEntry, EntityRegistryEntry } from '@/types/ha'
import type { DeviceRegistryEntry, HAConfig, HAWebSocketState, RegistryKind } from './types'
import { notifyMessageHandlers, notifyRegistryHandlers } from './message-router'
import { applyAreasToEntities, rebuildEntityAreas } from './entity-areas'
import { clearOptimisticState } from './entity-service'
import { request } from './request'
import { REGISTRY_RELOAD_DELAY } from '@/lib/constants'
import { logger } from '@/lib/logger'

// Large homes on slow links can take a while to send their registries
const LOAD_TIMEOUT = 120000

const REGISTRY_KINDS: RegistryKind[] = ['label', 'floor', 'area', 'device', 'entity']

/** Replace the contents of a map, so entries deleted in HA disappear here too. */
function replaceAll<T>(map: Map<string, T>, items: T[], getId: (item: T) => string): void {
  map.clear()
  for (const item of items) map.set(getId(item), item)
}

/** Request something large, marking the connection as busy until it has arrived. */
async function requestLoad<T>(state: HAWebSocketState, type: string): Promise<T> {
  state.pendingLoads++
  try {
    return await request<T>(state, { type }, LOAD_TIMEOUT)
  } finally {
    state.pendingLoads--
  }
}

async function loadRegistry(state: HAWebSocketState, kind: RegistryKind): Promise<void> {
  const items = await requestLoad<unknown[]>(state, `config/${kind}_registry/list`)

  switch (kind) {
    case 'label':
      replaceAll(state.labels, items as HALabel[], (label) => label.label_id)
      break
    case 'floor':
      replaceAll(state.floors, items as HAFloor[], (floor) => floor.floor_id)
      break
    case 'area':
      replaceAll(state.areaRegistry, items as AreaRegistryEntry[], (area) => area.area_id)
      break
    case 'device':
      replaceAll(state.deviceRegistry, items as DeviceRegistryEntry[], (device) => device.id)
      break
    case 'entity':
      replaceAll(state.entityRegistry, items as EntityRegistryEntry[], (entry) => entry.entity_id)
      break
  }
  logger.debug('HA WS', 'Loaded', items.length, `${kind} registry entries`)

  if (kind === 'area' || kind === 'device' || kind === 'entity') {
    rebuildEntityAreas(state)
    if (state.entities.size > 0) notifyMessageHandlers(state)
  }
  notifyRegistryHandlers(state)
}

async function loadConfig(state: HAWebSocketState): Promise<void> {
  state.config = await requestLoad<HAConfig>(state, 'get_config')
  logger.debug('HA WS', 'Loaded config, temperature unit:', state.config.unit_system?.temperature)
}

async function loadStates(state: HAWebSocketState): Promise<void> {
  const entities = await requestLoad<HAEntity[]>(state, 'get_states')
  replaceAll(state.entities, entities, (entity) => entity.entity_id)
  applyAreasToEntities(state)
  notifyMessageHandlers(state)
}

function runInBackground(task: Promise<unknown>, description: string): void {
  task.catch((error: unknown) => {
    logger.warn('HA WS', `Failed to ${description}:`, error)
  })
}

/**
 * Called after auth. Subscribes before loading, so nothing that changes in between is missed.
 */
export function startSync(state: HAWebSocketState): void {
  const events = ['state_changed', ...REGISTRY_KINDS.map((kind) => `${kind}_registry_updated`)]
  for (const event of events) {
    runInBackground(
      request(state, { type: 'subscribe_events', event_type: event }),
      `subscribe to ${event}`
    )
  }

  runInBackground(loadConfig(state), 'load config')
  for (const kind of REGISTRY_KINDS) {
    runInBackground(loadRegistry(state, kind), `load ${kind} registry`)
  }
  runInBackground(loadStates(state), 'load states')
}

/**
 * Reload a registry that changed in HA. Returns false if the event is not a registry event.
 * Bursts (bulk edits, integrations starting up) are collapsed into one reload.
 */
export function handleRegistryEvent(state: HAWebSocketState, eventType: string): boolean {
  const kind = REGISTRY_KINDS.find((candidate) => eventType === `${candidate}_registry_updated`)
  if (!kind) return false

  if (!state.registryReloadTimers.has(kind)) {
    const timer = setTimeout(() => {
      state.registryReloadTimers.delete(kind)
      runInBackground(loadRegistry(state, kind), `reload ${kind} registry`)
    }, REGISTRY_RELOAD_DELAY)
    state.registryReloadTimers.set(kind, timer)
  }
  return true
}

export function handleStateChange(
  state: HAWebSocketState,
  entityId: string,
  newState: HAEntity | null
): void {
  // Clear optimistic state since real state has arrived
  clearOptimisticState(state, entityId)

  if (newState) {
    // Apply area info if we have it
    const areaName = state.entityAreas.get(entityId)
    if (areaName) {
      newState.attributes.area = areaName
    }
    state.entities.set(entityId, newState)
  } else {
    state.entities.delete(entityId)
  }
  notifyMessageHandlers(state)
}
