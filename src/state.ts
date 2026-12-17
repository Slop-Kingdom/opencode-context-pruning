export type Block = {
  id: number
  from: string
  to: string
  fromRef: number
  toRef: number
  summary: string
  tokens: number
  created: number
  children: Block[]
}

export type SessionState = {
  version: 1
  refs: Record<string, number>
  nextRef: number
  nextBlock: number
  blocks: Block[]
  reminders: boolean
  lastReminderPercent: number | null
  compressions: number
  usage: { used: number; limit: number | null } | null
}

export const emptyState = (): SessionState => ({
  version: 1,
  refs: {},
  nextRef: 1,
  nextBlock: 1,
  blocks: [],
  reminders: true,
  lastReminderPercent: null,
  compressions: 0,
  usage: null,
})

export type Storage = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: any) => Promise<void>
}

function valid(value: unknown): value is SessionState {
  const v = value as SessionState
  return (
    typeof v === "object" &&
    v !== null &&
    v.version === 1 &&
    typeof v.refs === "object" &&
    typeof v.nextRef === "number" &&
    typeof v.nextBlock === "number" &&
    Array.isArray(v.blocks)
  )
}

export class Store {
  private cache = new Map<string, SessionState>()
  private storage: Storage | undefined

  constructor(storage: Storage | undefined) {
    this.storage = storage
  }

  private key(sessionID: string): string {
    return `session/${sessionID}`
  }

  async load(sessionID: string): Promise<SessionState> {
    const cached = this.cache.get(sessionID)
    if (cached) return cached
    let state = emptyState()
    try {
      const stored = await this.storage?.get(this.key(sessionID))
      if (valid(stored)) state = { ...emptyState(), ...structuredClone(stored) }
    } catch {}
    this.cache.set(sessionID, state)
    return state
  }

  async save(sessionID: string, state: SessionState): Promise<void> {
    this.cache.set(sessionID, state)
    try {
      await this.storage?.set(this.key(sessionID), JSON.parse(JSON.stringify(state)))
    } catch {}
  }

  forget(sessionID: string): void {
    this.cache.delete(sessionID)
  }
}

export function allBlocks(blocks: Block[]): Block[] {
  return blocks.flatMap((block) => [block, ...allBlocks(block.children)])
}
