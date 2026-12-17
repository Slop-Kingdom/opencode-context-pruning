import type { Config } from "./config.ts"
import type { ReminderInput } from "./markup.ts"
import type { Snapshot, SnapshotUnit } from "./project.ts"
import type { SessionState } from "./state.ts"

const candidate = (unit: SnapshotUnit): boolean =>
  (unit.kind === "user" || unit.kind === "assistant") && !unit.protected && unit.removedBy === undefined && unit.ref !== undefined

export function suggest(snapshot: Snapshot, minTokens: number): ReminderInput["suggestion"] {
  const units = snapshot.units
  const span = (start: number, end: number) => {
    let first = -1
    let last = -1
    for (let i = start; i < end; i++) {
      if (!candidate(units[i]!)) continue
      if (first < 0) first = i
      last = i
    }
    if (first < 0) return undefined
    let tokens = 0
    for (let i = first; i <= last; i++) if (units[i]!.removedBy === undefined) tokens += units[i]!.tokens
    return { fromRef: units[first]!.ref!, toRef: units[last]!.ref!, tokens }
  }
  const split = snapshot.latestUser >= 0 ? snapshot.latestUser : units.length
  const earlier = span(0, split)
  if (earlier && earlier.tokens >= minTokens) return earlier
  const current = span(split + 1, units.length)
  if (current && current.tokens >= minTokens) return current
  return undefined
}

export type Decision = { reminder?: ReminderInput; percent: number }

export function decide(
  state: SessionState,
  config: Config,
  snapshot: Snapshot,
  usedTokens: number,
  limitTokens: number | undefined,
): Decision {
  if (!limitTokens || limitTokens <= 0) return { percent: 0 }
  const percent = Math.min(100, Math.round((usedTokens / limitTokens) * 100))
  if (!state.reminders) return { percent }
  if (percent < config.remindAt * 100) {
    state.lastReminderPercent = null
    return { percent }
  }
  const minTokens = Math.max(1500, Math.round(limitTokens * 0.04))
  const suggestion = suggest(snapshot, minTokens)
  if (!suggestion) return { percent }
  const urgent = percent >= config.urgentAt * 100
  const due = state.lastReminderPercent === null || percent - state.lastReminderPercent >= (urgent ? 5 : 10)
  if (!due) return { percent }
  return { percent, reminder: { percent, usedTokens, limitTokens, urgent, suggestion } }
}
