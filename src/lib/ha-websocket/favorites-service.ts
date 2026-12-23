/**
 * Favorites Service
 *
 * Manages favorite labels for entities and areas in Home Assistant.
 * Favorites are stored as labels with the pattern:
 *   - stuga-favorite-A-XX for scenes
 *   - stuga-favorite-B-XX for rooms (areas)
 *   - stuga-favorite-C-XX for other entities
 *
 * The numeric suffix determines display order within each section.
 */

import type { FavoriteItem, FavoriteSection } from '@/types/ha'
import type { HAWebSocketState } from './types'
import { ensureLabel, updateLabels, withoutLabels, type LabelTarget } from './label-store'
import { notifyRegistryHandlers } from './message-router'
import {
  FAVORITE_LABEL_PREFIX,
  FAVORITE_SCENE_PREFIX,
  FAVORITE_ROOM_PREFIX,
  FAVORITE_ENTITY_PREFIX,
  ORDER_GAP,
} from '@/lib/constants'

/**
 * Parse a favorite label name and extract section and order.
 * Returns null if the label is not a favorite label.
 */
export function parseFavoriteLabel(
  labelName: string
): { section: FavoriteSection; order: number } | null {
  if (!labelName.startsWith(FAVORITE_LABEL_PREFIX)) {
    return null
  }

  if (labelName.startsWith(FAVORITE_SCENE_PREFIX)) {
    const orderStr = labelName.slice(FAVORITE_SCENE_PREFIX.length)
    const order = parseInt(orderStr, 10)
    if (!isNaN(order)) {
      return { section: 'scene', order }
    }
  } else if (labelName.startsWith(FAVORITE_ROOM_PREFIX)) {
    const orderStr = labelName.slice(FAVORITE_ROOM_PREFIX.length)
    const order = parseInt(orderStr, 10)
    if (!isNaN(order)) {
      return { section: 'room', order }
    }
  } else if (labelName.startsWith(FAVORITE_ENTITY_PREFIX)) {
    const orderStr = labelName.slice(FAVORITE_ENTITY_PREFIX.length)
    const order = parseInt(orderStr, 10)
    if (!isNaN(order)) {
      return { section: 'entity', order }
    }
  }

  return null
}

/**
 * Check if any favorites exist (entities or areas with favorite labels).
 */
export function hasFavorites(state: HAWebSocketState): boolean {
  // Check entity registry for favorite labels
  for (const entity of state.entityRegistry.values()) {
    if (!entity.labels) continue
    for (const labelId of entity.labels) {
      const label = state.labels.get(labelId)
      if (label && parseFavoriteLabel(label.name)) {
        return true
      }
    }
  }

  // Check area registry for favorite labels
  for (const area of state.areaRegistry.values()) {
    if (!area.labels) continue
    for (const labelId of area.labels) {
      const label = state.labels.get(labelId)
      if (label && parseFavoriteLabel(label.name)) {
        return true
      }
    }
  }

  return false
}

/**
 * Get favorite info for an entity.
 */
export function getEntityFavoriteInfo(
  state: HAWebSocketState,
  entityId: string
): FavoriteItem | null {
  const entity = state.entityRegistry.get(entityId)
  if (!entity?.labels) return null

  for (const labelId of entity.labels) {
    const label = state.labels.get(labelId)
    if (!label) continue
    const parsed = parseFavoriteLabel(label.name)
    if (parsed) {
      return {
        id: entityId,
        section: parsed.section,
        order: parsed.order,
        labelId,
      }
    }
  }

  return null
}

/**
 * Get favorite info for an area.
 */
export function getAreaFavoriteInfo(state: HAWebSocketState, areaId: string): FavoriteItem | null {
  const area = state.areaRegistry.get(areaId)
  if (!area?.labels) return null

  for (const labelId of area.labels) {
    const label = state.labels.get(labelId)
    if (!label) continue
    const parsed = parseFavoriteLabel(label.name)
    if (parsed) {
      return {
        id: areaId,
        section: parsed.section,
        order: parsed.order,
        labelId,
      }
    }
  }

  return null
}

/**
 * Get all favorite entity IDs grouped by section, sorted by order.
 */
export function getAllFavoriteEntityIds(state: HAWebSocketState): {
  scenes: string[]
  entities: string[]
} {
  const scenes: FavoriteItem[] = []
  const entities: FavoriteItem[] = []

  for (const entity of state.entityRegistry.values()) {
    if (!entity.labels) continue
    for (const labelId of entity.labels) {
      const label = state.labels.get(labelId)
      if (!label) continue
      const parsed = parseFavoriteLabel(label.name)
      if (parsed) {
        const item: FavoriteItem = {
          id: entity.entity_id,
          section: parsed.section,
          order: parsed.order,
          labelId,
        }
        if (parsed.section === 'scene') {
          scenes.push(item)
        } else if (parsed.section === 'entity') {
          entities.push(item)
        }
        break // Only one favorite label per entity
      }
    }
  }

  // Sort by order
  scenes.sort((a, b) => a.order - b.order)
  entities.sort((a, b) => a.order - b.order)

  return {
    scenes: scenes.map((s) => s.id),
    entities: entities.map((e) => e.id),
  }
}

/**
 * Get all favorite area IDs sorted by order.
 */
export function getAllFavoriteAreaIds(state: HAWebSocketState): string[] {
  const rooms: FavoriteItem[] = []

  for (const area of state.areaRegistry.values()) {
    if (!area.labels) continue
    for (const labelId of area.labels) {
      const label = state.labels.get(labelId)
      if (!label) continue
      const parsed = parseFavoriteLabel(label.name)
      if (parsed?.section === 'room') {
        rooms.push({
          id: area.area_id,
          section: parsed.section,
          order: parsed.order,
          labelId,
        })
        break // Only one favorite label per area
      }
    }
  }

  // Sort by order
  rooms.sort((a, b) => a.order - b.order)

  return rooms.map((r) => r.id)
}

/**
 * Get the next available order number for a section.
 */
function getNextOrder(state: HAWebSocketState, section: FavoriteSection): number {
  let maxOrder = 0

  // Check entities for scenes/entities
  if (section === 'scene' || section === 'entity') {
    for (const entity of state.entityRegistry.values()) {
      if (!entity.labels) continue
      for (const labelId of entity.labels) {
        const label = state.labels.get(labelId)
        if (!label) continue
        const parsed = parseFavoriteLabel(label.name)
        if (parsed?.section === section) {
          maxOrder = Math.max(maxOrder, parsed.order)
        }
      }
    }
  }

  // Check areas for rooms
  if (section === 'room') {
    for (const area of state.areaRegistry.values()) {
      if (!area.labels) continue
      for (const labelId of area.labels) {
        const label = state.labels.get(labelId)
        if (!label) continue
        const parsed = parseFavoriteLabel(label.name)
        if (parsed?.section === section) {
          maxOrder = Math.max(maxOrder, parsed.order)
        }
      }
    }
  }

  return maxOrder + ORDER_GAP
}

const SECTION_PREFIX: Record<FavoriteSection, string> = {
  scene: FAVORITE_SCENE_PREFIX,
  room: FAVORITE_ROOM_PREFIX,
  entity: FAVORITE_ENTITY_PREFIX,
}

/** Give an entity or area exactly one favorite label, or none when `favorite` is null. */
async function setFavoriteLabel(
  state: HAWebSocketState,
  target: LabelTarget,
  favorite: { section: FavoriteSection; order: number } | null,
  silent = false
): Promise<void> {
  const labelIds = favorite
    ? [
        await ensureLabel(
          state,
          `${SECTION_PREFIX[favorite.section]}${favorite.order.toString().padStart(2, '0')}`
        ),
      ]
    : []
  await updateLabels(
    state,
    target,
    (current) => [
      ...withoutLabels(state, current, (name) => parseFavoriteLabel(name) !== null),
      ...labelIds,
    ],
    { silent }
  )
}

/**
 * Add an entity to favorites.
 */
export async function addEntityToFavorites(
  state: HAWebSocketState,
  entityId: string,
  section: FavoriteSection
): Promise<void> {
  if (!state.entityRegistry.has(entityId) || getEntityFavoriteInfo(state, entityId)) return
  const order = getNextOrder(state, section)
  await setFavoriteLabel(state, { kind: 'entity', id: entityId }, { section, order })
}

/**
 * Add an area to favorites.
 */
export async function addAreaToFavorites(state: HAWebSocketState, areaId: string): Promise<void> {
  if (!state.areaRegistry.has(areaId) || getAreaFavoriteInfo(state, areaId)) return
  const order = getNextOrder(state, 'room')
  await setFavoriteLabel(state, { kind: 'area', id: areaId }, { section: 'room', order })
}

/**
 * Remove an entity from favorites.
 */
export async function removeEntityFromFavorites(
  state: HAWebSocketState,
  entityId: string
): Promise<void> {
  if (!getEntityFavoriteInfo(state, entityId)) return
  await setFavoriteLabel(state, { kind: 'entity', id: entityId }, null)
}

/**
 * Remove an area from favorites.
 */
export async function removeAreaFromFavorites(
  state: HAWebSocketState,
  areaId: string
): Promise<void> {
  if (!getAreaFavoriteInfo(state, areaId)) return
  await setFavoriteLabel(state, { kind: 'area', id: areaId }, null)
}

/**
 * Update the order of a favorited entity.
 */
export async function updateEntityFavoriteOrder(
  state: HAWebSocketState,
  entityId: string,
  order: number,
  silent = false
): Promise<void> {
  const favorite = getEntityFavoriteInfo(state, entityId)
  if (!favorite) return
  const { section } = favorite
  await setFavoriteLabel(state, { kind: 'entity', id: entityId }, { section, order }, silent)
}

/**
 * Batch update favorite entity orders. Only notifies once after all updates complete.
 */
export async function updateEntityFavoriteOrderBatch(
  state: HAWebSocketState,
  updates: { entityId: string; order: number }[]
): Promise<void> {
  await Promise.all(
    updates.map(({ entityId, order }) => updateEntityFavoriteOrder(state, entityId, order, true))
  )
  notifyRegistryHandlers(state)
}

/**
 * Update the order of a favorited area.
 */
export async function updateAreaFavoriteOrder(
  state: HAWebSocketState,
  areaId: string,
  order: number,
  silent = false
): Promise<void> {
  if (!getAreaFavoriteInfo(state, areaId)) return
  await setFavoriteLabel(state, { kind: 'area', id: areaId }, { section: 'room', order }, silent)
}

/**
 * Batch update favorite area orders. Only notifies once after all updates complete.
 */
export async function updateAreaFavoriteOrderBatch(
  state: HAWebSocketState,
  updates: { areaId: string; order: number }[]
): Promise<void> {
  await Promise.all(
    updates.map(({ areaId, order }) => updateAreaFavoriteOrder(state, areaId, order, true))
  )
  notifyRegistryHandlers(state)
}
