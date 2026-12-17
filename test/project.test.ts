import assert from "node:assert/strict"
import { test } from "node:test"
import { compress, restore } from "../src/compress.ts"
import { META_KEY } from "../src/markup.ts"
import { project, scrub } from "../src/project.ts"
import { decide, suggest } from "../src/reminder.ts"
import { emptyState } from "../src/state.ts"
import { call, config, conversation, reply, result, texts, user } from "./fixtures.ts"

test("labels user messages and tool rounds with stable refs", () => {
  const state = emptyState()
  const first = project({ messages: conversation(), state, config: config(), labels: true })
  assert.equal(first.stateChanged, true)
  const out = texts(first.messages)
  assert.match(out, /Read the config files\. \| <context-ref id="m1"\/>/)
  assert.match(out, /<context-ref id="m2"\/>/)
  assert.match(out, /Now fix the bug\. \| <context-ref id="m4" of="your previous reply"\/>\n<context-ref id="m5"\/>/)
  const again = project({ messages: conversation(), state, config: config(), labels: true })
  assert.equal(again.stateChanged, false)
  assert.equal(texts(again.messages), texts(project({ messages: conversation(), state, config: config(), labels: true }).messages))
})

test("leaves messages untouched when labels are off and nothing is pruned", () => {
  const messages = [user("u1", "hi"), reply("a1", "hello"), user("u2", "bye")]
  const out = project({ messages, state: emptyState(), config: config(), labels: false })
  assert.deepEqual(out.messages, messages)
})

test("does not mutate the input messages", () => {
  const messages = conversation()
  const copy = structuredClone(messages)
  project({ messages, state: emptyState(), config: config({ protectRecent: 1, failedInputAge: 0 }), labels: true })
  assert.deepEqual(messages, copy)
})

test("removes older results of repeated identical calls", () => {
  const out = project({ messages: conversation(), state: emptyState(), config: config({ protectRecent: 1 }), labels: false })
  const text = texts(out.messages)
  assert.match(text, /RESULT \[Output removed: the same call was made again later \(see m\d+\), so this result is out of date\.\]/)
  assert.match(text, /alpha again/)
  assert.equal(out.snapshot.prunedResults, 1)
})

test("keeps repeated results inside the protected tail", () => {
  const out = project({ messages: conversation(), state: emptyState(), config: config({ protectRecent: 20 }), labels: false })
  assert.equal(out.snapshot.prunedResults, 0)
})

test("shrinks large inputs of old failed calls", () => {
  const out = project({ messages: conversation(), state: emptyState(), config: config({ protectRecent: 1, failedInputAge: 0 }), labels: false })
  assert.match(texts(out.messages), /\[800 characters removed because this call failed\]/)
  const off = project({ messages: conversation(), state: emptyState(), config: config({ protectRecent: 1, failedInputAge: 0, pruneFailedInputs: false }), labels: false })
  assert.doesNotMatch(texts(off.messages), /characters removed/)
})

test("scrubs plugin notes and echoed text from history", () => {
  const messages = [
    user("u1", "hi"),
    { role: "user", content: [{ type: "text", text: "<context-reminder>old</context-reminder>" }], metadata: { [META_KEY]: "reminder" } },
    reply("a1", 'Done.\n\n<context-reminder>\nContext window: 70% full.\n</context-reminder> <context-ref id="m3"/>'),
    { role: "user", content: [{ type: "text", text: "Context pruning\nCompressed blocks: none" }], metadata: { [META_KEY]: "status" } },
    { role: "user", content: [{ type: "text", text: "<context-reminder>new</context-reminder>" }], metadata: { [META_KEY]: "reminder" } },
  ]
  const out = scrub(messages)
  assert.equal(out.length, 3)
  assert.equal(out[1]!.content[0]!.text, "Done.")
  assert.match(out[2]!.content[0]!.text, /new/)
})

test("compress replaces a finished range with a summary block", () => {
  const state = emptyState()
  const cfg = config({ protectRecent: 2 })
  const first = project({ messages: conversation(), state, config: cfg, labels: true })
  const done = compress(state, first.snapshot, { from: "m1", to: "m3", summary: "Read a.txt and b.txt; both hold filler." }, 1)
  assert.equal(done.ok, true)
  const after = project({ messages: conversation(), state, config: cfg, labels: true })
  const text = texts(after.messages)
  assert.match(text, /<compressed-context id="b1" from="m1" to="m3">\nRead a\.txt and b\.txt; both hold filler\.\n<\/compressed-context>/)
  assert.doesNotMatch(text, /Read the config files/)
  assert.doesNotMatch(text, /beta/)
  assert.match(text, /Now fix the bug\. \| <context-ref id="m4" of="your previous reply"\/>\n<context-ref id="m5"\/>/)
  assert.ok(after.snapshot.messageTokens < first.snapshot.messageTokens)
  assert.match(restore(state, "b1"), /b1/)
  assert.match(texts(project({ messages: conversation(), state, config: cfg, labels: true }).messages), /Read the config files/)
})

test("compress rejects bad ranges with useful messages", () => {
  const state = emptyState()
  const snapshot = project({ messages: conversation(), state, config: config({ protectRecent: 2 }), labels: true }).snapshot
  const attempt = (from: string, to: string, summary = "short") => compress(state, snapshot, { from, to, summary }, 1)
  assert.match((attempt("m1", "m99") as { text: string }).text, /m99 is not a message label/)
  assert.match((attempt("m3", "m5") as { text: string }).text, /m5 is the user's latest message/)
  assert.match((attempt("m7", "m9") as { text: string }).text, /m8 is one of the most recent messages.*End the range at m7 or earlier/)
  assert.match((attempt("m1", "m2", "") as { text: string }).text, /summary is empty/)
  assert.match((attempt("m1", "m2", "x".repeat(20000)) as { text: string }).text, /shorter/)
  assert.equal(compress(state, undefined, { from: "m1", to: "m2", summary: "s" }, 1).ok, false)
  assert.equal(attempt("m2", "m1").ok, true)
  assert.match((attempt("m1", "m2") as { text: string }).text, /already compressed as b1/)
})

test("a larger range absorbs earlier blocks and restore all clears them", () => {
  const messages = [
    user("u1", "one"),
    call("a1", "c1", "read", { path: "1" }),
    result("c1", "read", "x".repeat(4000)),
    call("a2", "c2", "read", { path: "2" }),
    result("c2", "read", "y".repeat(4000)),
    reply("a3", "two"),
    user("u2", "three"),
    reply("a4", "four"),
  ]
  const state = emptyState()
  const cfg = config({ protectRecent: 2 })
  let snapshot = project({ messages, state, config: cfg, labels: true }).snapshot
  assert.equal(compress(state, snapshot, { from: "m2", to: "m3", summary: "read 1 and 2" }, 1).ok, true)
  snapshot = project({ messages, state, config: cfg, labels: true }).snapshot
  assert.match((compress(state, snapshot, { from: "m3", to: "m4", summary: "two" }, 2) as { text: string }).text, /cuts through compressed block b1/)
  const wider = compress(state, snapshot, { from: "m1", to: "m4", summary: "read 1 and 2" }, 2)
  assert.match((wider as { text: string }).text, /It replaces b1\./)
  assert.equal(state.blocks.length, 1)
  assert.equal(state.blocks[0]!.children.length, 1)
  const text = texts(project({ messages, state, config: cfg, labels: true }).messages)
  assert.match(text, /<compressed-context id="b2" from="m1" to="m4">/)
  assert.doesNotMatch(text, /b1/)
  restore(state, "all")
  assert.equal(state.blocks.length, 0)
})

test("reminders are suggested for finished work and spaced out", () => {
  const state = emptyState()
  const snapshot = project({ messages: conversation(), state, config: config({ protectRecent: 2 }), labels: true }).snapshot
  assert.deepEqual(suggest(snapshot, 100), { fromRef: 1, toRef: 4, tokens: snapshot.units.slice(1, 5).reduce((sum, unit) => sum + unit.tokens, 0) })
  assert.equal(suggest(snapshot, 1_000_000), undefined)
  const cfg = config()
  assert.equal(decide(state, cfg, snapshot, 4000, 10000).reminder, undefined)
  const first = decide(state, cfg, snapshot, 6000, 10000)
  assert.equal(first.reminder, undefined)
  const big = decide(state, cfg, snapshot, 60000, 100000)
  assert.equal(big.reminder, undefined)
  const room = { ...snapshot, units: snapshot.units.map((unit) => ({ ...unit, tokens: unit.tokens * 10 })) }
  const due = decide(state, cfg, room, 60000, 100000)
  assert.equal(due.reminder?.urgent, false)
  state.lastReminderPercent = 60
  assert.equal(decide(state, cfg, room, 65000, 100000).reminder, undefined)
  assert.ok(decide(state, cfg, room, 70000, 100000).reminder)
  state.lastReminderPercent = 82
  assert.equal(decide(state, cfg, room, 85000, 100000).reminder, undefined)
  assert.equal(decide(state, cfg, room, 87000, 100000).reminder?.urgent, true)
  state.reminders = false
  assert.equal(decide(state, cfg, room, 99000, 100000).reminder, undefined)
  state.reminders = true
  decide(state, cfg, room, 10000, 100000)
  assert.equal(state.lastReminderPercent, null)
})

test("commands report status in one line and change state", async () => {
  const { run } = await import("../src/commands.ts")
  const state = emptyState()
  const cfg = config({ protectRecent: 2 })
  const snapshot = project({ messages: conversation(), state, config: cfg, labels: true }).snapshot
  compress(state, snapshot, { from: "m1", to: "m3", summary: "Read the config files." }, 1)
  const live = { snapshot, usedTokens: 6400, limitTokens: 10000 }
  const shown = run("/prune", state, cfg, live)
  assert.equal(shown.headline, "Context pruning: 64% of 10k used · 1 block: b1 (m1 to m3) · reminders on")
  assert.match(shown.text, /b1  m1 to m3/)
  state.usage = { used: 3000, limit: 8000 }
  assert.match(run("status", state, cfg, undefined).headline, /38% of 8.0k used/)
  const off = run("reminders off", state, cfg, live)
  assert.equal(off.headline, "Context pruning: reminders are off for this session.")
  assert.equal(off.text, "Reminders are off for this session.")
  assert.equal(state.reminders, false)
  assert.equal(run("restore b1", state, cfg, live).headline, "Context pruning: restored b1 (m1 to m3).")
  assert.equal(state.blocks.length, 0)
  assert.equal(run("now", state, cfg, live).compressNow, true)
  assert.match(run("bogus", state, cfg, live).text, /Unknown subcommand "bogus"/)
})
