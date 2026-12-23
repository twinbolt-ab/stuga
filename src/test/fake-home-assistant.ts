import type { HAEntity } from '@/types/ha'

type Message = Record<string, any> & { type: string; id?: number }
type RegistryKind = 'label' | 'floor' | 'area' | 'device' | 'entity'

const ID_FIELD: Record<RegistryKind, string> = {
  label: 'label_id',
  floor: 'floor_id',
  area: 'area_id',
  device: 'id',
  entity: 'entity_id',
}

/**
 * In-memory Home Assistant server. Install with `fake.install()`, then use the real
 * WebSocket module against it. Replies arrive on the next microtask.
 */
export class FakeHomeAssistant {
  registries: Record<RegistryKind, Record<string, any>[]> = {
    label: [],
    floor: [],
    area: [],
    device: [],
    entity: [],
  }
  states: HAEntity[] = []
  acceptsToken = true
  /** Command types that fail with this error code */
  failures = new Map<string, string>()
  /** Command types that never get an answer */
  silent = new Set<string>()
  received: Message[] = []
  sockets: FakeSocket[] = []

  install(): void {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const server = this
    globalThis.WebSocket = class extends FakeSocket {
      constructor(url: string) {
        super(server, url)
      }
    } as unknown as typeof WebSocket
  }

  get socket(): FakeSocket {
    return this.sockets[this.sockets.length - 1]
  }

  count(type: string): number {
    return this.received.filter((message) => message.type === type).length
  }

  find(kind: RegistryKind, id: string): Record<string, any> {
    const entry = this.registries[kind].find((item) => item[ID_FIELD[kind]] === id)
    if (!entry) throw new Error(`No ${kind} ${id}`)
    return entry
  }

  /** Change a registry entry the way another client would. */
  editElsewhere(
    kind: RegistryKind,
    id: string,
    changes: Record<string, any>,
    { announce = true } = {}
  ): void {
    Object.assign(this.find(kind, id), changes)
    if (announce) this.emit(`${kind}_registry_updated`)
  }

  emit(eventType: string, data: Record<string, any> = {}): void {
    this.socket.emitEvent(eventType, data)
  }

  handle(socket: FakeSocket, message: Message): void {
    this.received.push(message)
    if (message.type === 'auth') {
      socket.receive({ type: this.acceptsToken ? 'auth_ok' : 'auth_invalid' })
      return
    }
    if (socket.dead || this.silent.has(message.type)) return
    if (message.type === 'ping') {
      socket.receive({ id: message.id, type: 'pong' })
      return
    }

    const failure = this.failures.get(message.type)
    if (failure) {
      this.fail(socket, message, failure)
      return
    }

    if (message.type === 'subscribe_events') {
      socket.subscriptions.add(message.event_type as string)
      this.succeed(socket, message, null)
      return
    }
    if (message.type === 'get_states') {
      this.succeed(socket, message, this.states)
      return
    }

    const match = /^config\/(\w+)_registry\/(\w+)$/.exec(message.type)
    if (!match) {
      this.succeed(socket, message, {})
      return
    }
    this.handleRegistry(socket, message, match[1] as RegistryKind, match[2])
  }

  private handleRegistry(
    socket: FakeSocket,
    message: Message,
    kind: RegistryKind,
    action: string
  ): void {
    const { id: _id, type: _type, ...fields } = message
    const items = this.registries[kind]
    // A device lists itself as `id`, but commands call it `device_id`
    const targetId = kind === 'device' ? message.device_id : message[ID_FIELD[kind]]
    const entry = items.find((item) => item[ID_FIELD[kind]] === targetId)

    if (action === 'list') {
      this.succeed(socket, message, items)
      return
    }
    if (action === 'create') {
      if (items.some((item) => item.name === message.name)) {
        this.fail(socket, message, 'invalid_info')
        return
      }
      const created = { ...fields, [ID_FIELD[kind]]: `id_${message.name}` }
      items.push(created)
      this.succeed(socket, message, created)
    } else if (!entry) {
      this.fail(socket, message, 'not_found')
      return
    } else if (action === 'get') {
      this.succeed(socket, message, entry)
      return
    } else if (action === 'delete') {
      items.splice(items.indexOf(entry), 1)
      this.succeed(socket, message, 'success')
    } else {
      Object.assign(entry, fields) // Like HA, `labels` replaces the whole list
      this.succeed(socket, message, kind === 'entity' ? { entity_entry: entry } : entry)
    }
    socket.emitEvent(`${kind}_registry_updated`, {})
  }

  private succeed(socket: FakeSocket, message: Message, result: unknown): void {
    socket.receive({ id: message.id, type: 'result', success: true, result })
  }

  private fail(socket: FakeSocket, message: Message, code: string): void {
    socket.receive({
      id: message.id,
      type: 'result',
      success: false,
      error: { code, message: code },
    })
  }
}

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  readyState = FakeSocket.CONNECTING
  /** The network is gone but nobody has noticed: still open, never answers */
  dead = false
  subscriptions = new Set<string>()
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: ((event: Event) => void) | null = null

  constructor(
    private server: FakeHomeAssistant,
    readonly url: string
  ) {
    server.sockets.push(this)
    queueMicrotask(() => {
      if (this.readyState !== FakeSocket.CONNECTING) return
      this.readyState = FakeSocket.OPEN
      this.onopen?.()
      this.receive({ type: 'auth_required' })
    })
  }

  send(data: string): void {
    this.server.handle(this, JSON.parse(data) as Message)
  }

  /** Like a browser, reports the close later, not from inside close(). */
  close(): void {
    this.readyState = FakeSocket.CLOSING
    setTimeout(() => {
      this.drop()
    }, 1)
  }

  /** The connection is lost. */
  drop(): void {
    this.readyState = FakeSocket.CLOSED
    this.onclose?.()
  }

  emitEvent(eventType: string, data: Record<string, any>): void {
    if (!this.subscriptions.has(eventType)) return
    this.receive({ type: 'event', event: { event_type: eventType, data } })
  }

  receive(message: Record<string, unknown>): void {
    const data = JSON.stringify(message)
    queueMicrotask(() => {
      if (this.readyState === FakeSocket.OPEN) this.onmessage?.({ data })
    })
  }
}
