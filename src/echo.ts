import { REMINDER_LINES } from "./markup.ts"

const ECHO_LINES: RegExp[] = [
  ...Object.values(REMINDER_LINES),
  /^Evaluate the conversation for compressible ranges\./,
  /^Compressed block context:/,
  /^Message priority context:/,
  /^- Active compressed blocks in this session:/,
]

const LINE_MARKERS = [
  "Context window: ",
  "Oldest work that looks finished:",
  "If you no longer need",
  "The context window is nearly full.",
  "This note comes from the context-pruning plugin.",
  "The user asked you to compress finished work now.",
  "Evaluate the conversation for compressible ranges",
  "Compressed block context:",
  "Message priority context:",
  "- Active compressed blocks in this session",
]

const BLOCK_TAGS = [
  "<context-reminder",
  "</context-reminder",
  "<compressed-context",
  "</compressed-context",
  "<context-pruning",
  "</context-pruning",
  "<dcp",
  "</dcp",
]

const INLINE_TAGS = ["<context-ref", "</context-ref"]

const LINE_START_CHARS = new Set(LINE_MARKERS.map((marker) => marker[0]))

export function isEchoLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.length > 0 && ECHO_LINES.some((pattern) => pattern.test(trimmed))
}

export function clean(text: string): string {
  const stripped = text
    .replace(/<context-reminder\b[^>]*>[\s\S]*?(?:<\/context-reminder>|$)/g, "")
    .replace(/<compressed-context\b[^>]*>[\s\S]*?(?:<\/compressed-context>|$)/g, "")
    .replace(/<context-pruning\b[^>]*>[\s\S]*?(?:<\/context-pruning>|$)/g, "")
    .replace(/<\/?context-ref\b[^>]*>/g, "")
    .replace(/<(dcp[\w-]*)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g, "")
    .replace(/<\/?dcp[\w-]*\b[^>]*>/g, "")
    .replace(/@(?:b?\d+|blocked)@(?: \[(?:low|medium|high)\])?/g, "")
  const lines = stripped.split("\n")
  const first = lines.findIndex(isEchoLine)
  const kept = first === -1 ? lines : lines.slice(0, first)
  return kept
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()
}

export function hasEcho(text: string): boolean {
  return clean(text) !== text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trimEnd()
}

type Verdict = { kind: "echo"; tagged: boolean } | { kind: "wait" } | { kind: "none" } | { kind: "drop"; length: number }

function prefixOf(held: string, tag: string): boolean {
  return held.length < tag.length && tag.startsWith(held)
}

function classify(held: string, atLineStart: boolean): Verdict {
  if (held.startsWith("<")) {
    for (const tag of BLOCK_TAGS) {
      if (prefixOf(held, tag)) return { kind: "wait" }
      if (held.startsWith(tag)) return { kind: "echo", tagged: true }
    }
    for (const tag of INLINE_TAGS) {
      if (prefixOf(held, tag)) return { kind: "wait" }
      if (held.startsWith(tag)) {
        const close = held.indexOf(">")
        if (close !== -1) return { kind: "drop", length: close + 1 }
        return held.length > 200 ? { kind: "none" } : { kind: "wait" }
      }
    }
    return { kind: "none" }
  }
  if (held.startsWith("@")) {
    const match = /^@(?:b?\d+|blocked)@/.exec(held)
    if (match) return { kind: "drop", length: match[0].length }
    if (/^@b?\d*$/.test(held) || prefixOf(held, "@blocked@")) return { kind: "wait" }
    return { kind: "none" }
  }
  if (!atLineStart) return { kind: "none" }
  const marker = LINE_MARKERS.find((candidate) => prefixOf(held, candidate) || held.startsWith(candidate))
  if (!marker) return { kind: "none" }
  const newline = held.indexOf("\n")
  if (newline === -1 && held.length < 400) return { kind: "wait" }
  const line = newline === -1 ? held : held.slice(0, newline)
  return isEchoLine(line) ? { kind: "echo", tagged: false } : { kind: "none" }
}

function candidate(text: string, atLineStart: boolean): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === "<" || ch === "@") return i
    const lineStart = i === 0 ? atLineStart : text[i - 1] === "\n"
    if (lineStart && LINE_START_CHARS.has(ch)) return i
  }
  return -1
}

export class EchoFilter {
  private held = ""
  private space = ""
  private echo: "none" | "tagged" | "lines" = "none"
  private last = "\n"

  private emit(text: string): string {
    if (text.length === 0) return ""
    const trailing = /\s*$/.exec(text)![0]
    const body = text.slice(0, text.length - trailing.length)
    if (body.length === 0) {
      this.space += text
      this.last = text[text.length - 1]!
      return ""
    }
    const out = this.space + body
    this.space = trailing
    this.last = text[text.length - 1]!
    return out
  }

  push(delta: string): string {
    if (!delta) return ""
    this.held += delta
    if (this.echo !== "none") return ""
    let out = ""
    while (this.held.length > 0) {
      const at = candidate(this.held, this.last === "\n")
      if (at === -1) {
        out += this.emit(this.held)
        this.held = ""
        break
      }
      if (at > 0) {
        out += this.emit(this.held.slice(0, at))
        this.held = this.held.slice(at)
      }
      const verdict = classify(this.held, this.last === "\n")
      if (verdict.kind === "echo") {
        this.echo = verdict.tagged ? "tagged" : "lines"
        break
      }
      if (verdict.kind === "wait") break
      if (verdict.kind === "drop") {
        this.held = this.held.slice(verdict.length)
        continue
      }
      out += this.emit(this.held[0]!)
      this.held = this.held.slice(1)
    }
    return out
  }

  finish(): string {
    const rest = this.echo === "lines" ? "" : clean(this.held)
    this.held = ""
    if (rest.trim().length === 0) {
      this.space = ""
      return ""
    }
    const out = this.space + rest
    this.space = ""
    return out
  }
}

export function filterAll(chunks: string[]): string {
  const filter = new EchoFilter()
  return chunks.map((chunk) => filter.push(chunk)).join("") + filter.finish()
}
