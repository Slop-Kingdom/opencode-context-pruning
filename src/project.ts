import type { Config } from "./config.ts"
import { clean, hasEcho } from "./echo.ts"
import { formatRef, META_KEY, previousReplyTag, refTag, summaryBlock } from "./markup.ts"
import type { Block, SessionState } from "./state.ts"

export type Part = { type: string; [key: string]: any }

export type Message = {
  id?: string
  role: string
  content: Part[]
  metadata?: Record<string, unknown>
  [key: string]: any
}

export type UnitKind = "user" | "assistant" | "system" | "plugin" | "other"

export type Unit = {
  kind: UnitKind
  messages: number[]
  id?: string
  ref?: number
  tokens: number
  protected: boolean
  removedBy?: number
  hasTools: boolean
}

export type SnapshotUnit = Pick<Unit, "kind" | "id" | "ref" | "tokens" | "protected" | "removedBy" | "hasTools">

export type Snapshot = {
  units: SnapshotUnit[]
  latestUser: number
  messageTokens: number
  prunedTokens: number
  prunedResults: number
}

export const estimateText = (text: string): number => Math.ceil(text.length / 4)

export function estimate(value: unknown): number {
  if (typeof value === "string") return estimateText(value)
  if (value === undefined || value === null) return 0
  try {
    return estimateText(JSON.stringify(value))
  } catch {
    return 0
  }
}

function partTokens(part: Part): number {
  switch (part.type) {
    case "text":
    case "reasoning":
      return estimateText(String(part.text ?? ""))
    case "media":
      return 1000
    case "tool-call":
      return 10 + estimate(part.input)
    case "tool-result":
      return 10 + estimate(part.result?.value)
    default:
      return estimate(part)
  }
}

export const messageTokens = (message: Message): number =>
  4 + (Array.isArray(message.content) ? message.content.reduce((sum, part) => sum + partTokens(part), 0) : 0)

const metaKind = (message: Message): unknown => message.metadata?.[META_KEY]

function lastIndex<T>(items: readonly T[], test: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) if (test(items[i]!)) return i
  return -1
}

export function scrub(messages: Message[]): Message[] {
  const lastAssistant = lastIndex(messages, (message) => message.role === "assistant")
  const out: Message[] = []
  messages.forEach((message, index) => {
    const kind = metaKind(message)
    if (kind === "status") return
    if (kind === "reminder" && index < lastAssistant) return
    if (
      message.role === "assistant" &&
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === "text" && typeof part.text === "string" && hasEcho(part.text))
    ) {
      const content = message.content
        .map((part) => (part.type === "text" && typeof part.text === "string" ? { ...part, text: clean(part.text) } : part))
        .filter((part) => !(part.type === "text" && part.text === ""))
      if (content.length > 0) out.push({ ...message, content })
      return
    }
    out.push(message)
  })
  return out
}

export function buildUnits(messages: Message[]): Unit[] {
  const units: Unit[] = []
  messages.forEach((message, index) => {
    const tokens = messageTokens(message)
    if (message.role === "tool") {
      const last = units.at(-1)
      if (last && last.kind === "assistant") {
        last.messages.push(index)
        last.tokens += tokens
        return
      }
      units.push({ kind: "other", messages: [index], tokens, protected: false, hasTools: false })
      return
    }
    const kind: UnitKind =
      message.role === "system"
        ? "system"
        : metaKind(message) === "reminder"
          ? "plugin"
          : message.role === "user"
            ? "user"
            : message.role === "assistant"
              ? "assistant"
              : "other"
    units.push({
      kind,
      messages: [index],
      id: kind === "user" || kind === "assistant" ? message.id : undefined,
      tokens,
      protected: false,
      hasTools: kind === "assistant" && message.content.some((part) => part.type === "tool-call"),
    })
  })
  return units
}

const isContent = (unit: Pick<Unit, "kind">): boolean => unit.kind === "user" || unit.kind === "assistant"

export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`)
      .join(",")}}`
  return JSON.stringify(value) ?? "null"
}

function withTag(part: Part, tag: string): Part {
  const result = part.result
  if (!result || typeof result !== "object") return part
  if (result.type === "text") return { ...part, result: { type: "text", value: `${String(result.value ?? "")}\n\n${tag}` } }
  if (result.type === "json") return { ...part, result: { type: "text", value: `${JSON.stringify(result.value)}\n\n${tag}` } }
  if (result.type === "error" && typeof result.value === "string")
    return { ...part, result: { type: "error", value: `${result.value}\n\n${tag}` } }
  if (result.type === "content" && Array.isArray(result.value))
    return { ...part, result: { type: "content", value: [...result.value, { type: "text", text: tag }] } }
  return part
}

function shrink(value: unknown, saved: { tokens: number }): unknown {
  if (typeof value === "string") {
    if (value.length <= 500) return value
    saved.tokens += estimateText(value)
    return `[${value.length} characters removed because this call failed]`
  }
  if (Array.isArray(value)) return value.map((item) => shrink(item, saved))
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shrink(item, saved)]))
  return value
}

export type ProjectInput = {
  messages: Message[]
  state: SessionState
  config: Config
  labels: boolean
}

export type ProjectOutput = {
  messages: Message[]
  snapshot: Snapshot
  stateChanged: boolean
}

export function project(input: ProjectInput): ProjectOutput {
  const { state, config } = input
  const messages = scrub(input.messages)
  const units = buildUnits(messages)
  let stateChanged = false

  for (const unit of units) {
    if (!isContent(unit) || !unit.id) continue
    let ref = state.refs[unit.id]
    if (ref === undefined) {
      ref = state.nextRef++
      state.refs[unit.id] = ref
      stateChanged = true
    }
    unit.ref = ref
  }

  const contentIndexes = units.flatMap((unit, index) => (isContent(unit) ? [index] : []))
  const tailStart =
    contentIndexes.length > 0 ? contentIndexes[Math.max(0, contentIndexes.length - config.protectRecent)]! : units.length
  for (let i = tailStart; i < units.length; i++) units[i]!.protected = true
  const latestUser = lastIndex(units, (unit) => unit.kind === "user")
  if (latestUser >= 0) units[latestUser]!.protected = true

  const applied: Array<{ block: Block; from: number; to: number }> = []
  for (const block of [...state.blocks].sort((a, b) => a.fromRef - b.fromRef)) {
    const from = units.findIndex((unit) => unit.id === block.from)
    const to = units.findIndex((unit) => unit.id === block.to)
    if (from < 0 || to < from) continue
    let usable = true
    for (let i = from; i <= to; i++) if (units[i]!.protected || units[i]!.removedBy !== undefined) usable = false
    if (!usable) continue
    for (let i = from; i <= to; i++) if (units[i]!.kind !== "system") units[i]!.removedBy = block.id
    applied.push({ block, from, to })
  }

  const work = [...messages]
  const cloned = new Set<number>()
  const edit = (index: number): Message => {
    if (!cloned.has(index)) {
      work[index] = { ...work[index]!, content: [...work[index]!.content] }
      cloned.add(index)
    }
    return work[index]!
  }
  const live = (unit: Unit): boolean => unit.kind === "assistant" && unit.removedBy === undefined

  const findResult = (unit: Unit, callID: string): { message: number; part: number } | undefined => {
    for (let k = unit.messages.length - 1; k >= 0; k--) {
      const index = unit.messages[k]!
      const message = messages[index]!
      if (message.role !== "tool") continue
      const part = lastIndex(message.content, (item) => item.type === "tool-result" && item.id === callID)
      if (part >= 0) return { message: index, part }
    }
    return undefined
  }

  let prunedTokens = 0
  let prunedResults = 0

  if (config.dedupe) {
    type Call = { unit: number; message: number; part: number; id: string; key: string }
    const calls: Call[] = []
    units.forEach((unit, unitIndex) => {
      if (!live(unit)) return
      for (const index of unit.messages) {
        const message = messages[index]!
        if (message.role !== "assistant") continue
        message.content.forEach((part, partIndex) => {
          if (part.type === "tool-call" && typeof part.id === "string")
            calls.push({ unit: unitIndex, message: index, part: partIndex, id: part.id, key: `${part.name}\u0000${stable(part.input)}` })
        })
      }
    })
    const latest = new Map<string, Call>()
    for (const call of calls) latest.set(call.key, call)
    for (const call of calls) {
      const last = latest.get(call.key)!
      if (last === call || units[call.unit]!.protected) continue
      const found = findResult(units[call.unit]!, call.id)
      if (!found) continue
      const part = messages[found.message]!.content[found.part]!
      if (part.result?.type === "error") continue
      const size = estimate(part.result?.value)
      if (size < 75) continue
      const laterRef = units[last.unit]!.ref
      edit(found.message).content[found.part] = {
        ...part,
        result: {
          type: "text",
          value: `[Output removed: the same call was made again later${laterRef ? ` (see ${formatRef(laterRef)})` : ""}, so this result is out of date.]`,
        },
      }
      prunedTokens += size
      prunedResults++
    }
  }

  if (config.pruneFailedInputs) {
    const cutoff = contentIndexes.length - config.failedInputAge
    units.forEach((unit, unitIndex) => {
      if (!live(unit) || unit.protected) return
      if (contentIndexes.indexOf(unitIndex) >= cutoff) return
      const assistantIndex = unit.messages.find((index) => messages[index]!.role === "assistant")
      if (assistantIndex === undefined) return
      for (const index of unit.messages) {
        const message = messages[index]!
        if (message.role !== "tool") continue
        for (const result of message.content) {
          if (result.type !== "tool-result" || result.result?.type !== "error") continue
          const callIndex = (work[assistantIndex] ?? messages[assistantIndex]!).content.findIndex(
            (part) => part.type === "tool-call" && part.id === result.id,
          )
          if (callIndex < 0) continue
          const call = (work[assistantIndex] ?? messages[assistantIndex]!).content[callIndex]!
          const saved = { tokens: 0 }
          const input = shrink(call.input, saved)
          if (saved.tokens === 0) continue
          edit(assistantIndex).content[callIndex] = { ...call, input }
          prunedTokens += saved.tokens
        }
      }
    })
  }

  if (input.labels) {
    let previous: Unit | undefined
    for (const unit of units) {
      if (unit.removedBy !== undefined) {
        previous = undefined
        continue
      }
      if (unit.kind === "user") {
        const tags: string[] = []
        if (previous && previous.kind === "assistant" && !previous.hasTools && previous.ref !== undefined)
          tags.push(previousReplyTag(previous.ref))
        if (unit.ref !== undefined) tags.push(refTag(unit.ref))
        if (tags.length > 0) edit(unit.messages[0]!).content.push({ type: "text", text: tags.join("\n") })
      } else if (unit.kind === "assistant" && unit.hasTools && unit.ref !== undefined) {
        const toolIndex = [...unit.messages].reverse().find((index) => messages[index]!.role === "tool")
        if (toolIndex !== undefined) {
          const message = edit(toolIndex)
          const partIndex = lastIndex(message.content, (part) => part.type === "tool-result")
          if (partIndex >= 0) message.content[partIndex] = withTag(message.content[partIndex]!, refTag(unit.ref))
        }
      }
      if (isContent(unit)) previous = unit
    }
  }

  const starts = new Map(applied.map((entry) => [entry.from, entry]))
  const out: Message[] = []
  units.forEach((unit, index) => {
    const start = starts.get(index)
    if (start) {
      const { block } = start
      out.push({
        role: "user",
        content: [{ type: "text", text: summaryBlock(block.id, block.fromRef, block.toRef, block.summary) }],
      })
    }
    if (unit.removedBy !== undefined) return
    for (const message of unit.messages) out.push(work[message]!)
  })

  return {
    messages: out,
    stateChanged,
    snapshot: {
      units: units.map(({ kind, id, ref, tokens, protected: isProtected, removedBy, hasTools }) => ({
        kind,
        id,
        ref,
        tokens,
        protected: isProtected,
        removedBy,
        hasTools,
      })),
      latestUser,
      messageTokens: out.reduce((sum, message) => sum + messageTokens(message), 0),
      prunedTokens,
      prunedResults,
    },
  }
}
