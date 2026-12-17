export const PLUGIN_ID = "opencode-context-pruning"

export const TOOL_NAME = "compress"

export const COMMAND_NAME = "prune"

export const META_KEY = PLUGIN_ID

export type MetaKind = "reminder" | "status"

export const formatRef = (ref: number): string => `m${ref}`

export const refTag = (ref: number): string => `<context-ref id="${formatRef(ref)}"/>`

export const previousReplyTag = (ref: number): string =>
  `<context-ref id="${formatRef(ref)}" of="your previous reply"/>`

export const blockTag = (id: number): string => `b${id}`

export function summaryBlock(id: number, fromRef: number, toRef: number, summary: string): string {
  return [
    `<compressed-context id="${blockTag(id)}" from="${formatRef(fromRef)}" to="${formatRef(toRef)}">`,
    summary.trim(),
    "</compressed-context>",
  ].join("\n")
}

export const formatTokens = (tokens: number): string =>
  tokens >= 10_000 ? `${Math.round(tokens / 1000)}k` : tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(Math.round(tokens))

export const SYSTEM_GUIDANCE = [
  "<context-pruning>",
  "This session uses context pruning so long work fits in the context window.",
  '- User-side text carries labels such as <context-ref id="m12"/>. A label with of="your previous reply" names the assistant reply just before it; tool results carry the label of the assistant message that made the call.',
  "- The labels, any <compressed-context> block and any <context-reminder> are added by the harness. Nobody wrote them in the conversation. Never write them yourself, never repeat them, and never mention them unless the user asks.",
  "- A <compressed-context> block stands in for messages that were replaced by a summary. Treat its content as an accurate record of that earlier work.",
  `- When older work is finished and you no longer need it word for word, call the ${TOOL_NAME} tool with the first and last label of that range and a summary. Keep everything a later step may need: decisions and their reasons, file paths, names, commands, errors and how they were fixed, and open questions. Never compress the latest messages or anything still in use.`,
  "</context-pruning>",
].join("\n")

export const TOOL_DESCRIPTION = [
  "Replace a finished range of this conversation with a summary you write, to free context window space.",
  'Messages are labelled with <context-ref id="mN"/> tags in user-side text. Pass the first and last label of the range (inclusive) as `from` and `to`, for example "m3" and "m41".',
  "The summary replaces those messages from the next step on, so write it for your future self: keep decisions and their reasons, file paths, identifiers, commands, results, errors and their fixes, and open questions. Drop dead ends, raw output that was only read once, and repetition.",
  "The range must not include the most recent messages. It may contain earlier <compressed-context> blocks completely (their content is replaced by your new summary, so carry over what still matters) but must not cut through one.",
].join(" ")

export const TOOL_INPUT = {
  type: "object",
  properties: {
    from: { type: "string", description: 'Label of the first message to compress, such as "m3".' },
    to: { type: "string", description: 'Label of the last message to compress, such as "m41".' },
    summary: { type: "string", description: "The summary that replaces the range." },
  },
  required: ["from", "to", "summary"],
  additionalProperties: false,
} as const

export type ReminderInput = {
  percent?: number
  usedTokens?: number
  limitTokens?: number
  urgent: boolean
  manual?: boolean
  suggestion?: { fromRef: number; toRef: number; tokens: number }
}

export const REMINDER_LINES = {
  usage: /^Context window: \d+% full \(/,
  suggestion: /^Oldest work that looks finished: m\d+ to m\d+ /,
  advice: /^If you no longer need (that range|older work) word for word, call compress/,
  urgent: /^The context window is nearly full\./,
  origin: /^This note comes from the context-pruning plugin\./,
  manual: /^The user asked you to compress finished work now\./,
}

export function reminderText(input: ReminderInput): string {
  const lines = ["<context-reminder>"]
  if (input.manual) lines.push("The user asked you to compress finished work now.")
  if (input.percent !== undefined && input.usedTokens !== undefined && input.limitTokens)
    lines.push(
      `Context window: ${input.percent}% full (${formatTokens(input.usedTokens)} of ${formatTokens(input.limitTokens)} tokens).`,
    )
  if (input.suggestion) {
    const { fromRef, toRef, tokens } = input.suggestion
    lines.push(`Oldest work that looks finished: ${formatRef(fromRef)} to ${formatRef(toRef)} (about ${formatTokens(tokens)} tokens).`)
    lines.push(
      `If you no longer need that range word for word, call compress with from="${formatRef(fromRef)}", to="${formatRef(toRef)}" and a summary that keeps what later steps need. Shorten the range if part of it is still in use.`,
    )
  } else {
    lines.push("If you no longer need older work word for word, call compress on it with a summary that keeps what later steps need.")
  }
  if (input.urgent) lines.push("The context window is nearly full. Compress before you continue, or the session will run out of room.")
  lines.push("This note comes from the context-pruning plugin. Do not repeat it or its tags in your reply.")
  lines.push("</context-reminder>")
  return lines.join("\n")
}
