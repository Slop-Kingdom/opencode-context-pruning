import type { Plugin } from "@opencode/plugin"
import { run, type Live } from "./src/commands.ts"
import { compress } from "./src/compress.ts"
import { readConfig } from "./src/config.ts"
import { ResponsesCleaner, cleanResponse } from "./src/stream.ts"
import {
  COMMAND_NAME,
  META_KEY,
  PLUGIN_ID,
  reminderText,
  SYSTEM_GUIDANCE,
  TOOL_DESCRIPTION,
  TOOL_INPUT,
  TOOL_NAME,
  type ReminderInput,
} from "./src/markup.ts"
import { estimate, project, scrub, type Message } from "./src/project.ts"
import { decide, suggest } from "./src/reminder.ts"
import { Store } from "./src/state.ts"

export { PLUGIN_ID, TOOL_NAME, COMMAND_NAME }

type Registration = { dispose: () => Promise<void> }

type SessionLive = Live & { pending?: ReminderInput; subagent?: boolean }

export function appendReminder(messages: Message[], text: string): Message[] {
  const out = [...messages]
  const last = out.at(-1)
  if (last && last.role === "user") out[out.length - 1] = { ...last, content: [...last.content, { type: "text", text }] }
  else out.push({ role: "user", content: [{ type: "text", text }] })
  return out
}

const plugin: Plugin.Plugin = {
  id: PLUGIN_ID,
  async setup(ctx) {
    const config = readConfig(ctx.options as Record<string, unknown> | undefined)
    const store = new Store(ctx.storage as never)
    const sessions = new Map<string, SessionLive>()
    const limits = new Map<string, number>()
    const queues = new Map<string, Promise<unknown>>()
    const registrations: Registration[] = []
    let stepHook = false

    const live = (sessionID: string): SessionLive => {
      let entry = sessions.get(sessionID)
      if (!entry) {
        entry = {}
        sessions.set(sessionID, entry)
      }
      return entry
    }

    const serial = <T>(sessionID: string, work: () => Promise<T>): Promise<T> => {
      const previous = queues.get(sessionID) ?? Promise.resolve()
      const next = previous.then(work, work)
      queues.set(
        sessionID,
        next.catch(() => {}),
      )
      return next
    }

    const isSubagent = async (sessionID: string): Promise<boolean> => {
      const entry = live(sessionID)
      if (entry.subagent !== undefined) return entry.subagent
      try {
        const session = (await ctx.session.get({ sessionID } as never)) as { parentID?: string } | undefined
        entry.subagent = Boolean(session?.parentID)
      } catch {
        entry.subagent = false
      }
      return entry.subagent
    }

    const limitFor = async (model: { providerID?: string; id?: string } | undefined): Promise<number | undefined> => {
      if (!model?.providerID || !model.id) return undefined
      const key = `${model.providerID}/${model.id}`
      if (limits.has(key)) return limits.get(key)
      try {
        const listed = (await ctx.model.list()) as { data?: Array<{ id: string; providerID: string; limit?: { context?: number; input?: number } }> }
        for (const entry of listed?.data ?? []) {
          const limit = entry.limit?.input ?? entry.limit?.context
          if (typeof limit === "number" && limit > 0) limits.set(`${entry.providerID}/${entry.id}`, limit)
        }
      } catch {}
      return limits.get(key)
    }

    const tryHook = async (name: string, callback: (event: any) => unknown): Promise<boolean> => {
      try {
        const registration = (await (ctx.session.hook as any)(name, callback)) as Registration | undefined
        if (registration) registrations.push(registration)
        return true
      } catch {
        return false
      }
    }

    registrations.push(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: TOOL_NAME,
          description: TOOL_DESCRIPTION,
          input: TOOL_INPUT as never,
          options: { codemode: false },
          async execute(input: unknown, context: { sessionID: string }) {
            return serial(context.sessionID, async () => {
              const state = await store.load(context.sessionID)
              const result = compress(state, sessions.get(context.sessionID)?.snapshot, (input ?? {}) as never, Date.now())
              if (!result.ok) throw new Error(`Not compressed. ${result.text}`)
              await store.save(context.sessionID, state)
              return { content: result.text }
            })
          },
        } as never)
      }),
    )

    registrations.push(
      await ctx.command.transform((editor) => {
        editor.add({
          name: COMMAND_NAME,
          description: "Context pruning: status, now, restore <bN|all>, reminders on|off",
          execute: async (invocation) => {
            const sessionID = invocation.sessionID
            const text = String((invocation.prompt as { text?: unknown })?.text ?? "")
            const outcome = await serial(sessionID, async () => {
              const state = await store.load(sessionID)
              const result = run(text, state, config, sessions.get(sessionID))
              if (result.changed) await store.save(sessionID, state)
              return { result, state }
            })
            if (outcome.result.compressNow) {
              const entry = sessions.get(sessionID)
              const suggestion = entry?.snapshot ? suggest(entry.snapshot, 500) : undefined
              await ctx.session.synthetic({
                sessionID,
                text: reminderText({ urgent: false, manual: true, suggestion }),
                description: outcome.result.headline,
                metadata: { [META_KEY]: "reminder" },
                delivery: invocation.delivery,
                resume: true,
              } as never)
              return
            }
            await ctx.session.synthetic({
              sessionID,
              text: outcome.result.text,
              description: outcome.result.headline,
              metadata: { [META_KEY]: "status" },
              resume: false,
            } as never)
          },
        })
      }),
    )

    await tryHook("context", (event: any) =>
      serial(event.sessionID, async () => {
        const state = await store.load(event.sessionID)
        const entry = live(event.sessionID)
        const subagent = await isSubagent(event.sessionID)
        if (subagent && !config.subagents) {
          if (event.tools) delete event.tools[TOOL_NAME]
          event.messages = scrub(event.messages)
          return
        }
        const labels = Boolean(event.tools && TOOL_NAME in event.tools)
        const result = project({ messages: event.messages, state, config, labels })
        let messages = result.messages
        let changed = result.stateChanged
        if (labels && Array.isArray(event.system)) event.system.push({ type: "text", text: SYSTEM_GUIDANCE })
        const systemText = Array.isArray(event.system) ? event.system.map((part: { text?: string }) => part.text ?? "").join("\n") : ""
        const usedTokens = result.snapshot.messageTokens + estimate(systemText) + estimate(event.tools ?? {})
        const limitTokens = await limitFor(event.model)
        entry.snapshot = result.snapshot
        entry.usedTokens = usedTokens
        entry.limitTokens = limitTokens
        if (
          Math.round(usedTokens / 1000) !== Math.round((state.usage?.used ?? -1000) / 1000) ||
          (limitTokens ?? null) !== (state.usage?.limit ?? null)
        ) {
          state.usage = { used: usedTokens, limit: limitTokens ?? null }
          changed = true
        }
        if (labels) {
          const decision = decide(state, config, result.snapshot, usedTokens, limitTokens)
          const delivered = messages.some((message) => message.metadata?.[META_KEY] === "reminder")
          if (decision.reminder && !delivered) {
            if (stepHook) entry.pending = decision.reminder
            else {
              messages = appendReminder(messages, reminderText(decision.reminder))
              state.lastReminderPercent = decision.percent
              changed = true
            }
          }
        }
        event.messages = messages
        if (changed) await store.save(event.sessionID, state)
      }),
    )

    await tryHook("experimental.step", (event: any) =>
      serial(event.sessionID, async () => {
        stepHook = true
        const entry = live(event.sessionID)
        const pending = entry.pending
        entry.pending = undefined
        if (!pending || !Array.isArray(event.messages)) return
        const state = await store.load(event.sessionID)
        if (!state.reminders) return
        event.messages.push({ text: reminderText(pending), metadata: { [META_KEY]: "reminder" } })
        state.lastReminderPercent = pending.percent ?? state.lastReminderPercent
        await store.save(event.sessionID, state)
      }),
    )

    await tryHook("http.response", async (event: any) => {
      if (!event?.response || event.kind === "title") return
      try {
        event.response = await cleanResponse(event.response, String(event.request?.url ?? ""))
      } catch {}
    })

    const sockets = new Map<string, ResponsesCleaner>()
    await tryHook("experimental.ws.receive", (event: any) => {
      if (typeof event?.frame !== "string" || !event.frame.includes('"response.')) return
      let data: any
      try {
        data = JSON.parse(event.frame)
      } catch {
        return
      }
      let cleaner = sockets.get(event.sessionID)
      if (!cleaner) {
        cleaner = new ResponsesCleaner()
        sockets.set(event.sessionID, cleaner)
      }
      const result = cleaner.apply(data)
      if (result.changed) event.frame = JSON.stringify(result.data)
      if (data?.type === "response.completed" || data?.type === "response.done" || data?.type === "response.failed")
        sockets.delete(event.sessionID)
    })

    return async () => {
      for (const registration of registrations.splice(0)) await registration.dispose().catch(() => {})
      sessions.clear()
      limits.clear()
      queues.clear()
    }
  },
}

export default plugin
