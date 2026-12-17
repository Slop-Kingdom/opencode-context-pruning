import assert from "node:assert/strict"
import { test } from "node:test"
import { cleanEventStream, cleanJsonBody, cleanResponse, formatOf, type Format } from "../src/stream.ts"

const ECHO = 'The fix is in place.\n\n<context-reminder>\nContext window: 71% full (91k of 128k tokens).\n</context-reminder>\n<context-ref id="m12"/>'
const CLEAN = "The fix is in place."

const pieces = (text: string, size: number): string[] => {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

const sse = (events: Array<{ event?: string; data: unknown }>): string =>
  events.map(({ event, data }) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("")

async function pipe(body: string, format: Format, chunk: number): Promise<string> {
  const bytes = new TextEncoder().encode(body)
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunk) controller.enqueue(bytes.slice(i, i + chunk))
      controller.close()
    },
  })
  return new Response(cleanEventStream(input, format)).text()
}

const events = (body: string): any[] =>
  body
    .split("\n\n")
    .flatMap((block) => block.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)))
    .filter((data) => data !== "[DONE]")
    .map((data) => JSON.parse(data))

test("formatOf recognises the three wire formats", () => {
  assert.equal(formatOf("https://opencode.ai/zen/go/v1/chat/completions"), "chat")
  assert.equal(formatOf("https://api.anthropic.com/v1/messages"), "anthropic")
  assert.equal(formatOf("https://api.openai.com/v1/responses"), "responses")
  assert.equal(formatOf("https://example.com/v1/models"), undefined)
})

for (const chunk of [1, 7, 64, 100000]) {
  test(`chat completions stream is cleaned (chunk ${chunk})`, async () => {
    const body = sse([
      ...pieces(ECHO, 5).map((content) => ({ data: { choices: [{ index: 0, delta: { content } }] } })),
      { data: { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } },
      { data: "[DONE]" },
    ])
    const out = await pipe(body, "chat", chunk)
    const text = events(out).map((event) => event.choices?.[0]?.delta?.content ?? "").join("")
    assert.equal(text, CLEAN)
    assert.match(out, /"finish_reason":"stop"/)
    assert.match(out, /data: \[DONE\]/)
  })

  test(`anthropic stream is cleaned (chunk ${chunk})`, async () => {
    const body = sse([
      { event: "message_start", data: { type: "message_start", message: { id: "x", content: [] } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      ...pieces(ECHO, 6).map((text) => ({ event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } })),
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "read", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"<context-ref id=\\"m1\\"/>"}' } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      { event: "message_stop", data: { type: "message_stop" } },
    ])
    const out = await pipe(body, "anthropic", chunk)
    const parsed = events(out)
    const text = parsed.filter((event) => event.delta?.type === "text_delta").map((event) => event.delta.text).join("")
    assert.equal(text, CLEAN)
    assert.ok(parsed.some((event) => event.delta?.partial_json?.includes("context-ref")))
    assert.equal(parsed.at(-1).type, "message_stop")
    assert.match(out, /event: content_block_stop\ndata: \{"type":"content_block_stop","index":0\}/)
  })

  test(`responses stream is cleaned (chunk ${chunk})`, async () => {
    const base = { item_id: "msg_1", output_index: 0, content_index: 0 }
    const item = { id: "msg_1", type: "message", content: [{ type: "output_text", text: ECHO }] }
    const body = sse([
      ...pieces(ECHO, 4).map((delta) => ({ event: "response.output_text.delta", data: { type: "response.output_text.delta", ...base, delta } })),
      { event: "response.output_text.done", data: { type: "response.output_text.done", ...base, text: ECHO } },
      { event: "response.content_part.done", data: { type: "response.content_part.done", ...base, part: { type: "output_text", text: ECHO } } },
      { event: "response.output_item.done", data: { type: "response.output_item.done", output_index: 0, item } },
      { event: "response.completed", data: { type: "response.completed", response: { output: [item] } } },
    ])
    const out = await pipe(body, "responses", chunk)
    const parsed = events(out)
    assert.equal(parsed.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join(""), CLEAN)
    assert.equal(parsed.find((event) => event.type === "response.output_text.done").text, CLEAN)
    assert.equal(parsed.find((event) => event.type === "response.content_part.done").part.text, CLEAN)
    assert.equal(parsed.find((event) => event.type === "response.output_item.done").item.content[0].text, CLEAN)
    assert.equal(parsed.find((event) => event.type === "response.completed").response.output[0].content[0].text, CLEAN)
  })
}

test("clean streams pass through byte for byte", async () => {
  const body = sse([
    { data: { choices: [{ index: 0, delta: { content: "Plain " } }] } },
    { data: { choices: [{ index: 0, delta: { content: "answer with <b>html</b> and @decorator use." } }] } },
    { data: { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } },
    { data: "[DONE]" },
  ])
  const out = await pipe(body, "chat", 3)
  assert.equal(events(out).map((event) => event.choices[0].delta.content ?? "").join(""), "Plain answer with <b>html</b> and @decorator use.")
  assert.equal(events(out).length, 3)
  assert.match(out, /data: \[DONE\]\n\n$/)
})

test("tool call arguments are never touched", async () => {
  const body = sse([
    { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"from":"m2","to":"m9","summary":"<context-ref id=\\"m2\\"/>"}' } }] } }] } },
    { data: { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] } },
    { data: "[DONE]" },
  ])
  assert.equal(await pipe(body, "chat", 5), body)
})

test("non-streaming bodies are cleaned", () => {
  const chat = { choices: [{ message: { role: "assistant", content: ECHO } }] }
  assert.equal(cleanJsonBody(chat, "chat"), true)
  assert.equal(chat.choices[0]!.message.content, CLEAN)
  const anthropic = { content: [{ type: "text", text: ECHO }, { type: "tool_use", input: {} }] }
  assert.equal(cleanJsonBody(anthropic, "anthropic"), true)
  assert.equal(anthropic.content[0]!.text, CLEAN)
  const responses = { output: [{ type: "message", content: [{ type: "output_text", text: ECHO }] }] }
  assert.equal(cleanJsonBody(responses, "responses"), true)
  assert.equal(responses.output[0]!.content[0]!.text, CLEAN)
  assert.equal(cleanJsonBody({ choices: [{ message: { content: CLEAN } }] }, "chat"), false)
})

test("cleanResponse rewrites only matching provider responses", async () => {
  const json = new Response(JSON.stringify({ choices: [{ message: { content: ECHO } }] }), {
    headers: { "content-type": "application/json", "content-length": "999" },
  })
  const cleaned = await cleanResponse(json, "https://opencode.ai/zen/go/v1/chat/completions")
  assert.equal((await cleaned.json()).choices[0].message.content, CLEAN)
  assert.equal(cleaned.headers.get("content-length"), null)
  const other = new Response("hello", { headers: { "content-type": "text/plain" } })
  assert.equal(await cleanResponse(other, "https://example.com/v1/models"), other)
  const stream = new Response(sse([{ data: { choices: [{ index: 0, delta: { content: ECHO } }] } }, { data: "[DONE]" }]), {
    headers: { "content-type": "text/event-stream" },
  })
  const streamed = await (await cleanResponse(stream, "https://x/v1/chat/completions")).text()
  assert.equal(events(streamed).map((event) => event.choices[0].delta.content ?? "").join(""), CLEAN)
})
