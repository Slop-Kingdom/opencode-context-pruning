import { DEFAULTS, type Config } from "../src/config.ts"
import type { Message } from "../src/project.ts"

export const config = (overrides: Partial<Config> = {}): Config => ({ ...DEFAULTS, ...overrides })

export const user = (id: string, text: string): Message => ({ id, role: "user", content: [{ type: "text", text }] })

export const reply = (id: string, text: string): Message => ({ id, role: "assistant", content: [{ type: "text", text }] })

export const call = (id: string, callID: string, name: string, input: unknown): Message => ({
  id,
  role: "assistant",
  content: [{ type: "tool-call", id: callID, name, input }],
})

export const result = (callID: string, name: string, value: string, type = "text"): Message => ({
  role: "tool",
  content: [{ type: "tool-result", id: callID, name, result: { type, value } }],
})

export const filler = (label: string, size = 2000): string => `${label} `.repeat(Math.ceil(size / (label.length + 1))).slice(0, size)

export function conversation(): Message[] {
  return [
    { role: "system", content: [{ type: "text", text: "You are a coding agent." }] },
    user("u1", "Read the config files."),
    call("a1", "c1", "read", { path: "a.txt" }),
    result("c1", "read", filler("alpha")),
    call("a2", "c2", "read", { path: "b.txt" }),
    result("c2", "read", filler("beta")),
    reply("a3", "Both files are read."),
    user("u2", "Now fix the bug."),
    call("a4", "c3", "read", { path: "a.txt" }),
    result("c3", "read", filler("alpha again")),
    call("a5", "c4", "edit", { path: "a.txt", text: "x".repeat(800) }),
    result("c4", "edit", "patch did not apply", "error"),
    reply("a6", "Working on it."),
    call("a7", "c5", "read", { path: "c.txt" }),
    result("c5", "read", filler("gamma")),
  ]
}

export const texts = (messages: Message[]): string =>
  messages
    .map((message) =>
      message.content
        .map((part) => {
          if (part.type === "text") return part.text
          if (part.type === "tool-call") return `CALL ${part.name} ${JSON.stringify(part.input)}`
          if (part.type === "tool-result") return `RESULT ${typeof part.result?.value === "string" ? part.result.value : JSON.stringify(part.result?.value)}`
          return part.type
        })
        .join(" | "),
    )
    .join("\n")
