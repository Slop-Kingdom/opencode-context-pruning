import { clean, EchoFilter } from "./echo.ts"

export type Format = "chat" | "anthropic" | "responses"

export function formatOf(url: string): Format | undefined {
  let path: string
  try {
    path = new URL(url).pathname
  } catch {
    return undefined
  }
  if (path.endsWith("/chat/completions")) return "chat"
  if (path.endsWith("/messages")) return "anthropic"
  if (path.endsWith("/responses")) return "responses"
  return undefined
}

type Event = { raw: string; event?: string; data?: string }

function parseEvent(raw: string): Event {
  const out: Event = { raw }
  const data: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("event:")) out.event = line.slice(6).trim()
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
  }
  if (data.length > 0) out.data = data.join("\n")
  return out
}

function serialize(event: string | undefined, data: unknown): string {
  return `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`
}

type Rewriter = {
  event(event: Event): string
  end(): string
}

function chatRewriter(): Rewriter {
  const filters = new Map<number, EchoFilter>()
  let template: Record<string, unknown> | undefined
  const flush = (index: number): string => {
    const filter = filters.get(index)
    if (!filter) return ""
    filters.delete(index)
    const rest = filter.finish()
    if (!rest || !template) return ""
    return serialize(undefined, { ...template, choices: [{ index, delta: { content: rest }, finish_reason: null }] })
  }
  return {
    event(event) {
      if (event.data === undefined || event.data === "[DONE]") {
        const pending = [...filters.keys()].map(flush).join("")
        return pending + event.raw + "\n\n"
      }
      let chunk: any
      try {
        chunk = JSON.parse(event.data)
      } catch {
        return event.raw + "\n\n"
      }
      if (!Array.isArray(chunk?.choices)) return event.raw + "\n\n"
      const { choices: _choices, usage: _usage, ...rest } = chunk
      template = rest
      let before = ""
      let changed = false
      for (const choice of chunk.choices) {
        const index = typeof choice?.index === "number" ? choice.index : 0
        const delta = choice?.delta
        if (delta && typeof delta.content === "string") {
          let filter = filters.get(index)
          if (!filter) {
            filter = new EchoFilter()
            filters.set(index, filter)
          }
          const out = filter.push(delta.content)
          if (out !== delta.content) {
            delta.content = out
            changed = true
          }
        }
        if ((delta && Array.isArray(delta.tool_calls)) || (choice?.finish_reason ?? null) !== null) {
          before += flush(index)
        }
      }
      return before + (changed ? serialize(event.event, chunk) : event.raw + "\n\n")
    },
    end() {
      return [...filters.keys()].map(flush).join("")
    },
  }
}

function anthropicRewriter(): Rewriter {
  const filters = new Map<number, EchoFilter>()
  const flush = (index: number): string => {
    const filter = filters.get(index)
    if (!filter) return ""
    filters.delete(index)
    const rest = filter.finish()
    if (!rest) return ""
    return serialize("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: rest } })
  }
  return {
    event(event) {
      if (event.data === undefined) return event.raw + "\n\n"
      let data: any
      try {
        data = JSON.parse(event.data)
      } catch {
        return event.raw + "\n\n"
      }
      const index = typeof data?.index === "number" ? data.index : 0
      if (data?.type === "content_block_start" && data.content_block?.type === "text") {
        const filter = new EchoFilter()
        filters.set(index, filter)
        const text = typeof data.content_block.text === "string" ? data.content_block.text : ""
        if (text) {
          data.content_block.text = filter.push(text)
          return serialize(event.event, data)
        }
        return event.raw + "\n\n"
      }
      if (data?.type === "content_block_delta" && data.delta?.type === "text_delta" && typeof data.delta.text === "string") {
        const filter = filters.get(index)
        if (!filter) return event.raw + "\n\n"
        const out = filter.push(data.delta.text)
        if (out === data.delta.text) return event.raw + "\n\n"
        if (!out) return ""
        data.delta.text = out
        return serialize(event.event, data)
      }
      if (data?.type === "content_block_stop") return flush(index) + event.raw + "\n\n"
      if (data?.type === "message_stop") return [...filters.keys()].map(flush).join("") + event.raw + "\n\n"
      return event.raw + "\n\n"
    },
    end() {
      return [...filters.keys()].map(flush).join("")
    },
  }
}

export class ResponsesCleaner {
  private filters = new Map<string, EchoFilter>()
  private emitted = new Map<string, string>()

  private key(data: any): string {
    return `${data?.item_id ?? data?.output_index ?? 0}:${data?.content_index ?? 0}`
  }

  private finalText(key: string, original: unknown): string {
    const filter = this.filters.get(key)
    if (filter) {
      this.filters.delete(key)
      const rest = filter.finish()
      this.emitted.set(key, (this.emitted.get(key) ?? "") + rest)
    }
    const emitted = this.emitted.get(key)
    if (emitted !== undefined) return emitted
    return typeof original === "string" ? clean(original) : ""
  }

  private fixItem(item: any): boolean {
    if (item?.type !== "message" || !Array.isArray(item.content)) return false
    let changed = false
    item.content.forEach((part: any, index: number) => {
      if (part?.type !== "output_text" || typeof part.text !== "string") return
      const key = `${item.id ?? 0}:${index}`
      const text = this.emitted.has(key) ? this.emitted.get(key)! : clean(part.text)
      if (text !== part.text) {
        part.text = text
        changed = true
      }
    })
    return changed
  }

  apply(data: any): { data: any; changed: boolean; before?: any } {
    const type = data?.type
    if (type === "response.output_text.delta" && typeof data.delta === "string") {
      const key = this.key(data)
      let filter = this.filters.get(key)
      if (!filter) {
        filter = new EchoFilter()
        this.filters.set(key, filter)
      }
      const out = filter.push(data.delta)
      this.emitted.set(key, (this.emitted.get(key) ?? "") + out)
      if (out === data.delta) return { data, changed: false }
      data.delta = out
      return { data, changed: true }
    }
    if (type === "response.output_text.done") {
      const key = this.key(data)
      const hadFilter = this.filters.has(key)
      const before = this.emitted.get(key) ?? ""
      const text = this.finalText(key, data.text)
      const rest = hadFilter ? text.slice(before.length) : ""
      const changed = text !== data.text
      data.text = text
      return {
        data,
        changed: changed || rest.length > 0,
        before: rest ? { ...data, type: "response.output_text.delta", delta: rest, text: undefined } : undefined,
      }
    }
    if (type === "response.content_part.done" && data.part?.type === "output_text") {
      const key = this.key(data)
      const text = this.finalText(key, data.part.text)
      const changed = text !== data.part.text
      data.part.text = text
      return { data, changed }
    }
    if (type === "response.output_item.done") return { data, changed: this.fixItem(data.item) }
    if (type === "response.completed" || type === "response.done") {
      let changed = false
      for (const item of data.response?.output ?? []) changed = this.fixItem(item) || changed
      return { data, changed }
    }
    return { data, changed: false }
  }
}

function responsesRewriter(): Rewriter {
  const cleaner = new ResponsesCleaner()
  return {
    event(event) {
      if (event.data === undefined) return event.raw + "\n\n"
      let data: any
      try {
        data = JSON.parse(event.data)
      } catch {
        return event.raw + "\n\n"
      }
      const result = cleaner.apply(data)
      const before = result.before ? serialize(event.event ? "response.output_text.delta" : undefined, result.before) : ""
      return before + (result.changed ? serialize(event.event, result.data) : event.raw + "\n\n")
    },
    end() {
      return ""
    },
  }
}

const rewriters: Record<Format, () => Rewriter> = {
  chat: chatRewriter,
  anthropic: anthropicRewriter,
  responses: responsesRewriter,
}

export function cleanEventStream(body: ReadableStream<Uint8Array>, format: Format): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const rewriter = rewriters[format]()
  let pending = ""
  const split = (final: boolean): string => {
    const normalized = pending.replace(/\r\n/g, "\n")
    const blocks = normalized.split("\n\n")
    pending = final ? "" : blocks.pop()!
    const events = final ? blocks.filter((block) => block.length > 0) : blocks
    let out = ""
    for (const block of events) {
      if (block.length === 0) continue
      try {
        out += rewriter.event(parseEvent(block))
      } catch {
        out += block + "\n\n"
      }
    }
    return out
  }
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true })
        const out = split(false)
        if (out) controller.enqueue(encoder.encode(out))
      },
      flush(controller) {
        pending += decoder.decode()
        let out = split(true)
        try {
          out += rewriter.end()
        } catch {}
        if (out) controller.enqueue(encoder.encode(out))
      },
    }),
  )
}

export function cleanJsonBody(json: any, format: Format): boolean {
  let changed = false
  const fix = (holder: any, key: string) => {
    if (typeof holder?.[key] !== "string") return
    const text = clean(holder[key])
    if (text !== holder[key]) {
      holder[key] = text
      changed = true
    }
  }
  if (format === "chat") for (const choice of json?.choices ?? []) fix(choice?.message, "content")
  if (format === "anthropic") for (const part of json?.content ?? []) if (part?.type === "text") fix(part, "text")
  if (format === "responses")
    for (const item of json?.output ?? [])
      if (item?.type === "message") for (const part of item.content ?? []) if (part?.type === "output_text") fix(part, "text")
  return changed
}

export async function cleanResponse(response: Response, url: string): Promise<Response> {
  const format = formatOf(url)
  if (!format || !response.body || !response.ok) return response
  const type = response.headers.get("content-type") ?? ""
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  if (type.includes("text/event-stream")) {
    return new Response(cleanEventStream(response.body, format), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
  if (type.includes("application/json")) {
    const text = await response.text()
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      return new Response(text, { status: response.status, statusText: response.statusText, headers })
    }
    const changed = cleanJsonBody(json, format)
    return new Response(changed ? JSON.stringify(json) : text, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
  return response
}
