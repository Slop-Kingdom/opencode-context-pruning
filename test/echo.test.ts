import { test } from "node:test"
import assert from "node:assert/strict"
import { clean, EchoFilter, filterAll, hasEcho } from "../src/echo.ts"
import { reminderText, refTag, summaryBlock, previousReplyTag } from "../src/markup.ts"

const reminder = reminderText({
  percent: 62,
  usedTokens: 124_000,
  limitTokens: 200_000,
  urgent: true,
  suggestion: { fromRef: 3, toRef: 41, tokens: 58_000 },
})

const untagged = reminder.split("\n").slice(1, -1).join("\n")

const dcpScreenshot = [
  "I'll watch the log for progress bars.",
  "",
  "Evaluate the conversation for compressible ranges.",
  "If any messages are cleanly closed and unlikely to be needed again, use the compress tool on them.",
  "",
  "Compressed block context: 1 (@b22@)",
  "",
  "@393@",
].join("\n")

const samples: Array<{ name: string; input: string; expected: string }> = [
  { name: "plain text", input: "Hello there.\nSecond line with a < sign and an email a@b.c.", expected: "Hello there.\nSecond line with a < sign and an email a@b.c." },
  { name: "tagged reminder at the end", input: `All done.\n\n${reminder}`, expected: "All done." },
  { name: "untagged reminder at the end", input: `All done.\n\n${untagged}`, expected: "All done." },
  { name: "ref tag at the end", input: `Fixed it.\n${refTag(17)}`, expected: "Fixed it." },
  { name: "inline ref tag", input: `See ${previousReplyTag(4)} for details.`, expected: "See  for details." },
  { name: "summary block", input: `Okay.\n${summaryBlock(2, 3, 9, "stuff")}`, expected: "Okay." },
  { name: "DCP style echo from the screenshot", input: dcpScreenshot, expected: "I'll watch the log for progress bars." },
  { name: "code with decorators", input: "```java\n@Override\npublic void run() {}\n```", expected: "```java\n@Override\npublic void run() {}\n```" },
  { name: "line starting like a marker but normal", input: "If you need help, ask.\nContext matters here.", expected: "If you need help, ask.\nContext matters here." },
  { name: "html", input: "<div class=\"x\">hi</div>\n<context>not ours</context>", expected: "<div class=\"x\">hi</div>\n<context>not ours</context>" },
]

function splits(text: string, seed: number): string[] {
  const parts: string[] = []
  let x = seed
  let i = 0
  while (i < text.length) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    const n = 1 + (x % 9)
    parts.push(text.slice(i, i + n))
    i += n
  }
  return parts
}

for (const sample of samples) {
  test(`filter: ${sample.name}`, () => {
    assert.equal(filterAll([sample.input]), sample.expected)
    for (let at = 0; at <= sample.input.length; at++) {
      assert.equal(filterAll([sample.input.slice(0, at), sample.input.slice(at)]), sample.expected, `split at ${at}`)
    }
    for (let seed = 1; seed < 40; seed++) {
      assert.equal(filterAll(splits(sample.input, seed)), sample.expected, `seed ${seed}`)
    }
    assert.equal(filterAll([...sample.input]), sample.expected)
  })
}

test("clean removes every kind of echo and keeps normal text", () => {
  assert.equal(clean(`Done.\n\n${reminder}`), "Done.")
  assert.equal(clean(dcpScreenshot), "I'll watch the log for progress bars.")
  assert.equal(clean("Normal text."), "Normal text.")
  assert.equal(hasEcho("Normal text."), false)
  assert.equal(hasEcho(`Done.\n${refTag(3)}`), true)
})

test("streaming shows normal text without waiting for the end", () => {
  const filter = new EchoFilter()
  assert.equal(filter.push("Hello wor"), "Hello wor")
  assert.equal(filter.push("ld, all good"), "ld, all good")
  assert.equal(filter.push(".\n"), ".")
  assert.equal(filter.finish(), "")
})

test("an echo holds back the rest of the reply and drops it", () => {
  const filter = new EchoFilter()
  let out = filter.push("Done.\n\n<context-rem")
  out += filter.push("inder>\nContext window: 50% full (1k of 2k tokens).\n</context-reminder>")
  out += filter.finish()
  assert.equal(out, "Done.")
})
