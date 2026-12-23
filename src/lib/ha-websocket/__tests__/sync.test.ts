import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeHomeAssistant } from '@/test/fake-home-assistant'
import { getValidAccessToken } from '@/lib/ha-oauth'

vi.mock('@/lib/connection-diagnostics', () => ({
  runConnectionDiagnostics: () => Promise.resolve({ errorType: 'network' }),
}))
vi.mock('@/lib/ha-oauth', () => ({ getValidAccessToken: vi.fn() }))

let ha: FakeHomeAssistant
let ws: typeof import('@/lib/ha-websocket')

const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const light = (id: string) => ({
  entity_id: id,
  state: 'on',
  attributes: {},
  last_changed: '',
  last_updated: '',
})
const labelsOf = (id: string) => ha.find('entity', id).labels as string[]
const areaOf = (id: string) => ws.getEntity(id)?.attributes.area

async function connect(url = 'http://home') {
  ws.configure(url, 'token')
  ws.connect()
  await settle()
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  ws = await import('@/lib/ha-websocket')

  ha = new FakeHomeAssistant()
  ha.install()
  ha.registries.label = [
    { label_id: 'mine', name: 'Mine' },
    { label_id: 'voice', name: 'Voice' },
  ]
  ha.registries.area = [
    { area_id: 'kitchen', name: 'Kitchen', labels: ['mine'] },
    { area_id: 'hall', name: 'Hall', labels: [] },
  ]
  ha.registries.device = [
    { id: 'strip', area_id: 'kitchen' },
    { id: 'outlet', area_id: null, parent_device_id: 'strip' },
  ]
  ha.registries.entity = [
    { entity_id: 'light.a', device_id: 'strip', area_id: null, labels: ['mine'] },
    { entity_id: 'light.b', device_id: 'outlet', area_id: null, labels: [] },
  ]
  ha.states = [light('light.a'), light('light.b')]
})

afterEach(() => {
  ws.disconnect()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('label writes', () => {
  beforeEach(() => connect())

  it('keeps an entity label that was added elsewhere without us hearing about it', async () => {
    ha.editElsewhere('entity', 'light.a', { labels: ['mine', 'voice'] }, { announce: false })
    void ws.addEntityToFavorites('light.a', 'entity')
    await settle()
    expect(labelsOf('light.a')).toEqual(['mine', 'voice', 'id_stuga-favorite-C-10'])
  })

  it('keeps an area label that was added elsewhere', async () => {
    ha.editElsewhere('area', 'kitchen', { labels: ['mine', 'voice'] }, { announce: false })
    void ws.setAreaOrder('kitchen', 5)
    await settle()
    expect(ha.find('area', 'kitchen').labels).toEqual(['mine', 'voice', 'id_stuga-room-order-05'])
  })

  it('replaces the old order label instead of adding a second one', async () => {
    void ws.setAreaOrder('kitchen', 10)
    await settle()
    void ws.setAreaOrder('kitchen', 20)
    await settle()
    expect(ha.find('area', 'kitchen').labels).toEqual(['mine', 'id_stuga-room-order-20'])
    expect(ws.getAreaOrder('kitchen')).toBe(20)
  })

  it('applies overlapping changes to one entity without losing either', async () => {
    void ws.addEntityToFavorites('light.a', 'entity')
    void ws.setEntityHiddenInStuga('light.a', true)
    void ws.setEntityOrder('light.a', 3)
    await settle()
    expect(new Set(labelsOf('light.a'))).toEqual(
      new Set(['mine', 'id_stuga-favorite-C-10', 'id_stuga-hidden', 'id_stuga-device-order-03'])
    )
  })

  it('creates a shared label once for concurrent changes', async () => {
    void ws.setEntityHiddenInStuga('light.a', true)
    void ws.setEntityHiddenInStuga('light.b', true)
    await settle()
    expect(ha.count('config/label_registry/create')).toBe(1)
    expect(labelsOf('light.a')).toContain('id_stuga-hidden')
    expect(labelsOf('light.b')).toContain('id_stuga-hidden')
  })

  it('uses a label another client already created', async () => {
    ha.registries.label.push({ label_id: 'theirs', name: 'stuga-hidden' })
    void ws.setEntityHiddenInStuga('light.a', true)
    await settle()
    expect(labelsOf('light.a')).toEqual(['mine', 'theirs'])
  })

  it('undoes an optimistic change and reports the error when HA refuses it', async () => {
    ha.failures.set('config/entity_registry/update', 'unauthorized')
    const result = expect(ws.setEntityHiddenInStuga('light.a', true)).rejects.toMatchObject({
      code: 'unauthorized',
    })
    await settle()
    await result
    expect(ws.isEntityHiddenInStuga('light.a')).toBe(false)
  })

  it('does not write when it cannot read the current labels', async () => {
    delete ha.find('entity', 'light.a').labels
    const result = expect(ws.setEntityOrder('light.a', 1)).rejects.toMatchObject({
      code: 'labels_unavailable',
    })
    await settle()
    await result
    expect(ha.count('config/entity_registry/update')).toBe(0)
  })
})

describe('registry changes made elsewhere', () => {
  beforeEach(() => connect())

  it('moves entities when a room is renamed', async () => {
    ha.editElsewhere('area', 'kitchen', { name: 'Kök' })
    await settle(600)
    expect(areaOf('light.a')).toBe('Kök')
  })

  it('forgets rooms that were deleted', async () => {
    ha.registries.area = ha.registries.area.filter((area) => area.area_id !== 'kitchen')
    ha.emit('area_registry_updated')
    await settle(600)
    expect(ws.getAreaRegistry().has('kitchen')).toBe(false)
    expect(areaOf('light.a')).toBeUndefined()
  })

  it('collapses a burst of events into one reload', async () => {
    const before = ha.count('config/entity_registry/list')
    for (let i = 0; i < 20; i++) ha.emit('entity_registry_updated')
    await settle(600)
    expect(ha.count('config/entity_registry/list')).toBe(before + 1)
  })
})

describe('rooms inherited from devices', () => {
  beforeEach(() => connect())

  it('follows the device, then the parent device', () => {
    expect(areaOf('light.a')).toBe('Kitchen')
    expect(areaOf('light.b')).toBe('Kitchen')
  })

  it('keeps the inherited room when only the icon changes', async () => {
    void ws.updateEntity('light.a', { icon: 'mdi:lamp' })
    await settle()
    expect(areaOf('light.a')).toBe('Kitchen')
  })
})

describe('connection', () => {
  it('stops after HA rejects the token, and says why', async () => {
    ha.acceptsToken = false
    const onError = vi.fn()
    ws.onConnectionError(onError)
    await connect()
    await settle(60000)
    expect(ha.count('auth')).toBe(1)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ errorType: 'auth' }))
  })

  it('retries when the OAuth refresh fails because of the network', async () => {
    vi.mocked(getValidAccessToken)
      .mockResolvedValueOnce({ status: 'network-error', haUrl: 'http://home' })
      .mockResolvedValue({ status: 'valid', token: 'fresh', haUrl: 'http://home' })
    ws.configure('http://home', 'old', true)
    ws.connect()
    await settle(6000)
    expect(ws.isConnected()).toBe(true)
  })

  it('stays disconnected after disconnect()', async () => {
    await connect()
    ws.disconnect()
    await settle(60000)
    expect(ha.sockets).toHaveLength(1)
  })

  it('reconnects after a drop and picks up what changed meanwhile', async () => {
    await connect()
    ha.socket.drop()
    ha.editElsewhere('area', 'kitchen', { name: 'Kök' }, { announce: false })
    ha.states = [light('light.a')]
    await settle(6000)
    expect(ws.isConnected()).toBe(true)
    expect([...ws.getEntities().keys()]).toEqual(['light.a'])
    expect(areaOf('light.a')).toBe('Kök')
  })

  it('fails pending and new commands at once when the connection drops', async () => {
    await connect()
    ha.silent.add('call_service')
    const pending = ws.callService('light', 'turn_on')
    ha.socket.drop()
    await expect(pending).resolves.toMatchObject({ error: { code: 'disconnected' } })
    await expect(ws.callService('light', 'turn_on')).resolves.toMatchObject({
      error: { code: 'not_connected' },
    })
  })

  it('replaces a socket that died silently when the app resumes', async () => {
    await connect()
    ha.socket.dead = true
    ws.checkConnection()
    await settle(10100)
    expect(ha.sockets).toHaveLength(2)
    expect(ws.isConnected()).toBe(true)
  })

  it('keeps a healthy socket when the app resumes', async () => {
    await connect()
    ws.checkConnection()
    await settle(60000)
    expect(ha.sockets).toHaveLength(1)
  })

  it('does not reconnect on resume after the token was rejected', async () => {
    ha.acceptsToken = false
    await connect()
    ws.checkConnection()
    await settle(60000)
    expect(ha.count('auth')).toBe(1)
  })

  it('fails a save within 10 seconds when the socket died silently', async () => {
    await connect()
    ha.socket.dead = true
    const result = expect(ws.updateEntity('light.a', { area_id: 'hall' })).rejects.toMatchObject({
      code: 'disconnected',
    })
    await settle(10100)
    await result
    expect(ws.isConnected()).toBe(true)
  })

  it('keeps waiting for a slow command while the connection is alive', async () => {
    await connect()
    ha.silent.add('call_service')
    const done = vi.fn()
    void ws.callService('script', 'turn_on').then(done)
    await settle(25000)
    expect(done).not.toHaveBeenCalled()
    expect(ha.sockets).toHaveLength(1)
  })

  it('does not mix two homes when the server changes', async () => {
    await connect()
    ws.disconnect()
    ha.registries.area = [{ area_id: 'cabin', name: 'Cabin', labels: [] }]
    ha.registries.entity = []
    ha.states = [light('light.cabin')]
    ws.configure('http://cabin', 'token')
    expect(ws.getEntities().size).toBe(0)
    ws.connect()
    await settle(10)
    expect([...ws.getEntities().keys()]).toEqual(['light.cabin'])
    expect([...ws.getAreaRegistry().keys()]).toEqual(['cabin'])
    expect(ws.isConnected()).toBe(true)
  })
})

describe('moving an entity to another room', () => {
  const updates = (kind: string) =>
    ha.received
      .filter((message) => message.type === `config/${kind}_registry/update`)
      .map(({ id: _id, type: _type, ...fields }) => fields)

  it('moves the device when the entity has no name of its own', async () => {
    Object.assign(ha.find('entity', 'light.a'), { name: null, original_name: null })
    await connect()
    await Promise.all([
      ws.updateEntity('light.a', { name: null, icon: null, area_id: 'hall' }),
      settle(),
    ])
    expect(updates('device')).toEqual([{ device_id: 'strip', area_id: 'hall' }])
    expect(updates('entity')).toEqual([{ entity_id: 'light.a', name: null, icon: null }])
    expect(areaOf('light.a')).toBe('Hall')
  })

  it('clears a leftover room on such an entity, so it follows the device', async () => {
    Object.assign(ha.find('entity', 'light.a'), { original_name: null, area_id: 'hall' })
    await connect()
    await Promise.all([ws.updateEntity('light.a', { area_id: 'kitchen' }), settle()])
    expect(updates('entity')).toEqual([{ entity_id: 'light.a', area_id: null }])
    expect(areaOf('light.a')).toBe('Kitchen')
  })

  it('moves only the entity when it has a name of its own', async () => {
    Object.assign(ha.find('entity', 'light.a'), { original_name: 'Left lamp' })
    await connect()
    await Promise.all([ws.updateEntity('light.a', { area_id: 'hall' }), settle()])
    expect(updates('device')).toEqual([])
    expect(updates('entity')).toEqual([{ entity_id: 'light.a', area_id: 'hall' }])
    expect(areaOf('light.a')).toBe('Hall')
  })

  it.each([null, 'Left lamp'])(
    'does not write an unchanged room (original name %s)',
    async (original_name) => {
      Object.assign(ha.find('entity', 'light.a'), { original_name })
      await connect()
      await Promise.all([
        ws.updateEntity('light.a', { icon: 'mdi:lamp', area_id: 'kitchen' }),
        settle(),
      ])
      expect(updates('device')).toEqual([])
      expect(updates('entity')).toEqual([{ entity_id: 'light.a', icon: 'mdi:lamp' }])
    }
  )

  it('changes nothing else when HA refuses to move the device', async () => {
    await connect()
    ha.failures.set('config/device_registry/update', 'unauthorized')
    const result = expect(
      ws.updateEntity('light.a', { icon: 'mdi:lamp', area_id: 'hall' })
    ).rejects.toMatchObject({ code: 'unauthorized' })
    await settle()
    await result
    expect(updates('entity')).toEqual([])
    expect(areaOf('light.a')).toBe('Kitchen')
  })
})
