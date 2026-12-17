export type Config = {
  remindAt: number
  urgentAt: number
  protectRecent: number
  dedupe: boolean
  pruneFailedInputs: boolean
  failedInputAge: number
  subagents: boolean
}

export const DEFAULTS: Config = {
  remindAt: 0.5,
  urgentAt: 0.8,
  protectRecent: 4,
  dedupe: true,
  pruneFailedInputs: true,
  failedInputAge: 8,
  subagents: false,
}

const fraction = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1 ? value : fallback

const count = (value: unknown, fallback: number, min: number): number =>
  typeof value === "number" && Number.isInteger(value) && value >= min ? value : fallback

const flag = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback)

export function readConfig(options: Record<string, unknown> | undefined): Config {
  const o = options ?? {}
  const remindAt = fraction(o.remindAt, DEFAULTS.remindAt)
  const urgentAt = Math.max(remindAt, fraction(o.urgentAt, DEFAULTS.urgentAt))
  return {
    remindAt,
    urgentAt,
    protectRecent: count(o.protectRecent, DEFAULTS.protectRecent, 1),
    dedupe: flag(o.dedupe, DEFAULTS.dedupe),
    pruneFailedInputs: flag(o.pruneFailedInputs, DEFAULTS.pruneFailedInputs),
    failedInputAge: count(o.failedInputAge, DEFAULTS.failedInputAge, 1),
    subagents: flag(o.subagents, DEFAULTS.subagents),
  }
}
