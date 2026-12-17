import { blockTag, formatRef, formatTokens } from "./markup.ts"
import { estimate, estimateText, type Snapshot } from "./project.ts"
import type { Block, SessionState } from "./state.ts"

export function parseRef(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
  if (typeof value !== "string") return undefined
  const tagged = /\bm(\d+)\b/i.exec(value)
  if (tagged) return Number(tagged[1])
  const bare = /^\s*(\d+)\s*$/.exec(value)
  return bare ? Number(bare[1]) : undefined
}

export type CompressResult = { ok: true; block: Block; text: string } | { ok: false; text: string }

const fail = (text: string): CompressResult => ({ ok: false, text })

export function compress(
  state: SessionState,
  snapshot: Snapshot | undefined,
  input: { from?: unknown; to?: unknown; summary?: unknown },
  now: number,
): CompressResult {
  if (!snapshot) return fail("Nothing to compress yet: the conversation has not been seen by the plugin. Try again on the next step.")
  const fromRef = parseRef(input.from)
  const toRef = parseRef(input.to)
  if (fromRef === undefined || toRef === undefined)
    return fail('`from` and `to` must be message labels such as "m3" and "m41", taken from <context-ref id="..."/> tags.')
  const summary = typeof input.summary === "string" ? input.summary.trim() : ""
  if (!summary) return fail("The summary is empty. Write a summary that keeps what later steps need.")

  const units = snapshot.units
  let from = units.findIndex((unit) => unit.ref === fromRef)
  let to = units.findIndex((unit) => unit.ref === toRef)
  if (from < 0) return fail(`${formatRef(fromRef)} is not a message label in this conversation.`)
  if (to < 0) return fail(`${formatRef(toRef)} is not a message label in this conversation.`)
  if (from > to) [from, to] = [to, from]

  if (snapshot.latestUser >= from && snapshot.latestUser <= to) {
    const task = units[snapshot.latestUser]!
    const after = units.findIndex(
      (unit, index) => index > snapshot.latestUser && unit.ref !== undefined && !unit.protected && unit.removedBy === undefined,
    )
    return fail(
      `${formatRef(task.ref ?? fromRef)} is the user's latest message, which always stays visible.` +
        (after >= 0 && after <= to ? ` Start the range at ${formatRef(units[after]!.ref!)} instead.` : " Choose a range before or after it."),
    )
  }
  const firstProtected = units.findIndex((unit, index) => index >= from && index <= to && unit.protected)
  if (firstProtected >= 0) {
    let lastAllowed: number | undefined
    for (let i = firstProtected - 1; i >= from; i--) {
      const unit = units[i]!
      if (unit.ref !== undefined && unit.removedBy === undefined && !unit.protected) {
        lastAllowed = unit.ref
        break
      }
    }
    return fail(
      `${formatRef(units[firstProtected]!.ref ?? toRef)} is one of the most recent messages, which stay uncompressed.` +
        (lastAllowed !== undefined ? ` End the range at ${formatRef(lastAllowed)} or earlier.` : " Choose an older range."),
    )
  }

  const contained: Block[] = []
  const covered = new Set<number>()
  for (const block of state.blocks) {
    const start = units.findIndex((unit) => unit.id === block.from)
    const end = units.findIndex((unit) => unit.id === block.to)
    if (start < 0 || end < 0) continue
    for (let i = start; i <= end; i++) covered.add(i)
    const inside = start >= from && end <= to
    const outside = end < from || start > to
    if (inside) contained.push(block)
    else if (!outside)
      return fail(
        `The range cuts through compressed block ${blockTag(block.id)} (${formatRef(block.fromRef)} to ${formatRef(block.toRef)}). Include all of it or none of it.`,
      )
  }

  const fresh = units.filter(
    (unit, index) => index >= from && index <= to && !covered.has(index) && unit.removedBy === undefined && unit.kind !== "system",
  )
  if (fresh.length === 0 && contained.length < 2)
    return fail(`That range is already compressed${contained.length === 1 ? ` as ${blockTag(contained[0]!.id)}` : ""}.`)

  const rangeTokens =
    fresh.reduce((sum, unit) => sum + unit.tokens, 0) + contained.reduce((sum, block) => sum + estimate(block.summary) + 20, 0)
  const summaryTokens = estimateText(summary)
  if (summaryTokens >= rangeTokens)
    return fail(
      `The summary (about ${formatTokens(summaryTokens)} tokens) is not shorter than the range it would replace (about ${formatTokens(rangeTokens)} tokens). Compress a larger range or write a shorter summary.`,
    )

  const first = units[from]!
  const last = units[to]!
  if (!first.id || !last.id || first.ref === undefined || last.ref === undefined)
    return fail("The range must start and end at labelled messages.")

  const block: Block = {
    id: state.nextBlock++,
    from: first.id,
    to: last.id,
    fromRef: first.ref,
    toRef: last.ref,
    summary,
    tokens: rangeTokens,
    created: now,
    children: contained,
  }
  state.blocks = [...state.blocks.filter((candidate) => !contained.includes(candidate)), block]
  state.compressions++
  state.lastReminderPercent = null
  const messages = units.slice(from, to + 1).filter((unit) => unit.kind === "user" || unit.kind === "assistant").length
  return {
    ok: true,
    block,
    text:
      `Compressed ${formatRef(first.ref)} to ${formatRef(last.ref)} (${messages} messages, about ${formatTokens(rangeTokens)} tokens) into block ${blockTag(block.id)} (about ${formatTokens(summaryTokens)} tokens).` +
      (contained.length > 0 ? ` It replaces ${contained.map((b) => blockTag(b.id)).join(", ")}.` : "") +
      " From your next step on, the summary stands in for those messages.",
  }
}

export function restore(state: SessionState, target: string): string {
  const all = target.trim().toLowerCase() === "all"
  if (all) {
    const count = state.blocks.length
    state.blocks = []
    state.lastReminderPercent = null
    return count === 0 ? "There are no compressed blocks to restore." : `Restored ${count} compressed block${count === 1 ? "" : "s"}.`
  }
  const id = Number(/^\s*b?(\d+)\s*$/i.exec(target)?.[1])
  if (!Number.isInteger(id)) return "Give a block such as b3, or `all`."
  const block = state.blocks.find((candidate) => candidate.id === id)
  if (!block) return `${blockTag(id)} is not an active compressed block.`
  state.blocks = [...state.blocks.filter((candidate) => candidate !== block), ...block.children]
  state.lastReminderPercent = null
  return `Restored ${blockTag(id)} (${formatRef(block.fromRef)} to ${formatRef(block.toRef)}).` +
    (block.children.length > 0 ? ` Blocks inside it are active again: ${block.children.map((b) => blockTag(b.id)).join(", ")}.` : "")
}
