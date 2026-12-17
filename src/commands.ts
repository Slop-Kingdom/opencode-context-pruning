import type { Config } from "./config.ts"
import { restore } from "./compress.ts"
import { blockTag, COMMAND_NAME, formatRef, formatTokens } from "./markup.ts"
import { estimateText, type Snapshot } from "./project.ts"
import type { SessionState } from "./state.ts"

export type Live = {
  snapshot?: Snapshot
  usedTokens?: number
  limitTokens?: number
}

export type CommandResult = { text: string; headline: string; changed: boolean; compressNow: boolean }

const firstLine = (text: string, max = 70): string => {
  const line = text.split("\n").find((candidate) => candidate.trim().length > 0)?.trim() ?? ""
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export function status(state: SessionState, config: Config, live: Live | undefined): string {
  const lines = ["Context pruning"]
  const used = live?.usedTokens ?? state.usage?.used
  const limit = live?.usedTokens !== undefined ? live.limitTokens : (state.usage?.limit ?? undefined)
  if (used !== undefined && limit) {
    lines.push(`Context: about ${formatTokens(used)} of ${formatTokens(limit)} tokens (${Math.round((used / limit) * 100)}%) in the last request`)
  } else if (used !== undefined) {
    lines.push(`Context: about ${formatTokens(used)} tokens in the last request`)
  } else {
    lines.push("Context: not measured yet in this session")
  }
  if (state.blocks.length === 0) lines.push("Compressed blocks: none")
  else {
    lines.push(`Compressed blocks: ${state.blocks.length}`)
    for (const block of [...state.blocks].sort((a, b) => a.fromRef - b.fromRef))
      lines.push(
        `  ${blockTag(block.id)}  ${formatRef(block.fromRef)} to ${formatRef(block.toRef)}  ${formatTokens(block.tokens)} → ${formatTokens(estimateText(block.summary))} tokens  ${firstLine(block.summary)}`,
      )
  }
  if (live?.snapshot && live.snapshot.prunedTokens > 0)
    lines.push(`Automatic pruning: about ${formatTokens(live.snapshot.prunedTokens)} tokens of repeated or failed tool data left out`)
  lines.push(
    state.reminders
      ? `Reminders: on, from ${Math.round(config.remindAt * 100)}% full, urgent from ${Math.round(config.urgentAt * 100)}%`
      : "Reminders: off for this session",
  )
  lines.push(`Commands: /${COMMAND_NAME} now · /${COMMAND_NAME} restore b1 · /${COMMAND_NAME} restore all · /${COMMAND_NAME} reminders on|off`)
  return lines.join("\n")
}

export function headline(state: SessionState, live: Live | undefined): string {
  const used = live?.usedTokens ?? state.usage?.used
  const limit = live?.usedTokens !== undefined ? live.limitTokens : (state.usage?.limit ?? undefined)
  const usage =
    used !== undefined && limit
      ? `${Math.round((used / limit) * 100)}% of ${formatTokens(limit)} used`
      : used !== undefined
        ? `about ${formatTokens(used)} tokens used`
        : "not measured yet"
  const sorted = [...state.blocks].sort((a, b) => a.fromRef - b.fromRef)
  const shown = sorted.slice(0, 3).map((block) => `${blockTag(block.id)} (${formatRef(block.fromRef)} to ${formatRef(block.toRef)})`)
  if (sorted.length > 3) shown.push(`+${sorted.length - 3} more`)
  const blocks = sorted.length === 0 ? "no compressed blocks" : `${sorted.length === 1 ? "1 block" : `${sorted.length} blocks`}: ${shown.join(", ")}`
  return `Context pruning: ${usage} · ${blocks} · reminders ${state.reminders ? "on" : "off"}`
}

const result = (text: string, changed: boolean, compressNow = false): CommandResult => ({
  text: text.charAt(0).toUpperCase() + text.slice(1),
  headline: `Context pruning: ${text.charAt(0).toLowerCase()}${text.slice(1)}`,
  changed,
  compressNow,
})

export function run(input: string, state: SessionState, config: Config, live: Live | undefined): CommandResult {
  const words = input
    .trim()
    .replace(new RegExp(`^/?${COMMAND_NAME}\\b`), "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  const [verb = "status", ...rest] = words.map((word) => word.toLowerCase())
  if (verb === "status" || verb === "stats")
    return { text: status(state, config, live), headline: headline(state, live), changed: false, compressNow: false }
  if (verb === "restore" || verb === "decompress") return result(restore(state, rest.join(" ")), true)
  if (verb === "reminders") {
    const value = rest[0]
    if (value !== "on" && value !== "off") return result(`use /${COMMAND_NAME} reminders on or /${COMMAND_NAME} reminders off.`, false)
    state.reminders = value === "on"
    state.lastReminderPercent = null
    return result(`reminders are ${value} for this session.`, true)
  }
  if (verb === "now" || verb === "compress") return result("asked the agent to compress finished work.", false, true)
  return result(`unknown subcommand "${verb}". Try /${COMMAND_NAME} status, now, restore <bN|all> or reminders on|off.`, false)
}
