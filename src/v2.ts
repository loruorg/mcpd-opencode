import { appendFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Plugin } from '@opencode/plugin'
import type { SessionContext } from '@opencode/plugin/promise/session'
import { connect } from './client.ts'
import { Project } from './project.ts'
import { type Message, type Prompt, parameters } from './prompt.ts'
import { type Failure, type Session, type Tokens, Tracker } from './tracker.ts'

type Context = Parameters<Plugin.Plugin['setup']>[0]
type HostEvent = ReturnType<Context['event']['subscribe']> extends AsyncIterable<infer E> ? E : never

interface Place {
  readonly directory: string
  readonly workspaceID?: string | undefined
}

/** What only version 2 of opencode needs to know about a session. */
interface Extra {
  inbox: Map<string, { text: string; synthetic: boolean }>
  prompt?: Prompt
  /** The provider has sent its whole answer. Tools can still run after it. */
  streamed: Map<string, number>
  model?: { id: string; providerID: string }
  /** The tokens and the cost of the session so far, which also count the call that names it. */
  total?: { tokens: Tokens; cost: number }
  /** Tokens that a step reported and that one of the next totals will add. */
  expected: number[]
  compaction?: number
  title?: { from: number; model: { id: string; providerID: string } }
  named?: (title: string) => void
}

export async function setup(ctx: Context): Promise<() => Promise<void>> {
  const { client, content, close } = connect(ctx.options, ctx.app.version, warn)
  const tracker = new Tracker(client, new Project(ctx.location.directory), content)
  const recorder = new Recorder(tracker, ctx.location)
  const stop = new AbortController()

  await ctx.session.hook('context', (event) => guard(() => recorder.context(event)))
  await ctx.session.hook('title', (event) => guard(() => recorder.title(event)))
  await ctx.tool.hook('execute.before', (event) => guard(() => recorder.nestedStart(event)))
  await ctx.tool.hook('execute.after', (event) => guard(() => recorder.nestedEnd(event)))

  const events = ctx.event.subscribe({ signal: stop.signal })
  const reading = (async () => {
    for await (const event of events) guard(() => recorder.event(event))
  })().catch((error: unknown) => warn(`mcpd: opencode closed the event stream: ${String(error)}`))

  return async () => {
    stop.abort()
    await reading
    await close()
  }
}

/** A fault of the plugin must never reach opencode. */
function guard(work: () => void): void {
  try {
    work()
  } catch (error) {
    warn(`mcpd: could not record a step: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * The background service of opencode throws its output away, so the line also goes to the log file that
 * its documentation names.
 */
function warn(line: string): void {
  console.warn(line)
  const file = join(
    process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'),
    'opencode/log/opencode.log',
  )
  try {
    if (existsSync(file))
      appendFileSync(
        file,
        `timestamp=${new Date().toISOString()} level=WARN message=${JSON.stringify(line)} role=server\n`,
      )
  } catch {
    // The console has the line.
  }
}

const NOTHING = { tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }

class Recorder {
  readonly #tracker: Tracker
  readonly #here: Place
  readonly #extras = new WeakMap<Session, Extra>()

  constructor(tracker: Tracker, here: Place) {
    this.#tracker = tracker
    this.#here = here
  }

  /**
   * opencode runs the plugin once for each open folder and gives each one the events of all of them.
   * Some events name no folder, and those count for the sessions that were seen here before.
   */
  #concerns(event: HostEvent): boolean {
    const { location } = event
    if (location) {
      const workspace = 'workspaceID' in location ? location.workspaceID : undefined
      return location.directory === this.#here.directory && workspace === this.#here.workspaceID
    }
    return 'sessionID' in event.data && this.#tracker.has(String(event.data.sessionID))
  }

  #session(id: string): { session: Session; extra: Extra } {
    const session = this.#tracker.session(id)
    let extra = this.#extras.get(session)
    if (!extra) {
      extra = { inbox: new Map(), streamed: new Map(), expected: [] }
      this.#extras.set(session, extra)
    }
    return { session, extra }
  }

  /** Runs right before a request, so it sees the prompt as the model gets it. */
  context(event: SessionContext): void {
    const { session, extra } = this.#session(event.sessionID)
    session.agent = event.agent
    const system = event.system.map((part) => part.text).join('\n\n')
    const settings = parameters(event.options, event.options.maxTokens)
    extra.prompt = {
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        ...event.messages.flatMap((message) => messages(message)),
      ],
      tools: Object.keys(event.tools),
      ...(settings ? { parameters: settings } : {}),
    }
  }

  title(event: { sessionID: string; model: { id: string; providerID: string } }): void {
    const { extra } = this.#session(event.sessionID)
    extra.title = { from: Date.now(), model: event.model }
    // The first session of a folder can exist before the plugin listens. Without an answer yet, it has cost nothing.
    if (!extra.prompt?.messages.some((message) => message.role === 'assistant')) extra.total ??= NOTHING
  }

  /** The tools that a script of the `execute` tool calls. The event stream does not report them. */
  nestedStart(event: {
    codemode: boolean
    sessionID: string
    id: string
    tool: string
    input: unknown
  }): void {
    if (!event.codemode) return
    const { session } = this.#session(event.sessionID)
    const within = session.openTool('execute')
    session.toolStart(event.id, {
      at: Date.now(),
      name: event.tool,
      input: event.input,
      ...(within ? { within } : {}),
    })
  }

  nestedEnd(
    event: { codemode: boolean; sessionID: string; id: string } & (
      | { status: 'completed'; result: { output?: unknown; content?: unknown } }
      | { status: 'error'; error: { message: string } }
    ),
  ): void {
    if (!event.codemode) return
    const { session } = this.#session(event.sessionID)
    session.toolEnd(event.id, {
      at: Date.now(),
      ...(event.status === 'completed'
        ? { output: event.result.output ?? event.result.content }
        : { failure: { kind: 'tool', message: event.error.message } }),
    })
  }

  event(event: HostEvent): void {
    if (!this.#concerns(event)) return
    const at = event.created
    switch (event.type) {
      case 'session.created': {
        const { data } = event
        const { session, extra } = this.#session(data.sessionID)
        session.agent = data.agent
        extra.total = NOTHING
        if (data.parentID) session.startedBy(this.#tracker.session(data.parentID))
        return
      }
      case 'session.agent.selected':
        this.#session(event.data.sessionID).session.agent = event.data.agent
        return
      case 'session.inbox.enqueued': {
        const { item, inboxID, sessionID } = event.data
        if (item.type !== 'user' && item.type !== 'synthetic') return
        const files = item.type === 'user' ? (item.payload.files ?? []) : []
        this.#session(sessionID).extra.inbox.set(inboxID, {
          text: [item.payload.text, ...files.map((file) => `[file: ${file.name ?? file.mime}]`)].join('\n'),
          synthetic: item.type === 'synthetic',
        })
        return
      }
      case 'session.inbox.cancelled':
        this.#session(event.data.sessionID).extra.inbox.delete(event.data.inboxID)
        return
      case 'session.inbox.delivered': {
        const { session, extra } = this.#session(event.data.sessionID)
        const item = extra.inbox.get(event.data.inboxID)
        extra.inbox.delete(event.data.inboxID)
        if (item) session.prompt({ at, ...item })
        return
      }
      case 'session.execution.succeeded':
        this.#session(event.data.sessionID).session.end(at)
        return
      case 'session.execution.failed':
        this.#session(event.data.sessionID).session.end(at, failure(event.data.error))
        return
      case 'session.execution.interrupted':
        this.#session(event.data.sessionID).session.end(at, {
          kind: event.data.reason,
          message: `interrupted: ${event.data.reason}`,
          cancelled: true,
        })
        return
      case 'session.step.started': {
        const { sessionID, assistantMessageID, model, agent, started } = event.data
        const { session, extra } = this.#session(sessionID)
        session.agent = agent
        extra.model = model
        session.modelStart(assistantMessageID, {
          at: started,
          model: model.id,
          provider: model.providerID,
          variant: model.variant,
        })
        if (extra.prompt) session.modelInput(assistantMessageID, extra.prompt)
        delete extra.prompt
        return
      }
      case 'session.step.first-token':
        this.#session(event.data.sessionID).session.firstToken(event.data.assistantMessageID, at)
        return
      case 'session.text.ended': {
        const { sessionID, assistantMessageID, ordinal, text } = event.data
        this.#session(sessionID).session.text(assistantMessageID, String(ordinal), text)
        return
      }
      case 'session.reasoning.ended': {
        const { sessionID, assistantMessageID, ordinal, text } = event.data
        this.#session(sessionID).session.reasoning(assistantMessageID, String(ordinal), text)
        return
      }
      case 'session.step.streamed':
        this.#session(event.data.sessionID).extra.streamed.set(event.data.assistantMessageID, at)
        return
      case 'session.retry.scheduled': {
        const { sessionID, assistantMessageID, attempt, error } = event.data
        this.#session(sessionID).session.retry(assistantMessageID, attempt, error.message)
        return
      }
      case 'session.step.ended':
      case 'session.step.failed': {
        const { data } = event
        const { session, extra } = this.#session(data.sessionID)
        const streamed = extra.streamed.get(data.assistantMessageID)
        extra.streamed.delete(data.assistantMessageID)
        if (data.tokens) extra.expected.push(count(data.tokens))
        session.modelEnd(data.assistantMessageID, {
          at: streamed ?? at,
          tokens: data.tokens,
          cost: data.cost,
          finish: data.finish,
          continues: data.finish === 'tool-calls',
          ...('error' in data ? { failure: failure(data.error) } : {}),
        })
        return
      }
      case 'session.tool.input.started':
        this.#names.set(event.data.id, event.data.name)
        return
      case 'session.tool.called': {
        const { sessionID, assistantMessageID, id, input } = event.data
        const name = this.#names.get(id) ?? 'tool'
        this.#names.delete(id)
        this.#session(sessionID).session.toolStart(id, { at, name, input, model: assistantMessageID })
        return
      }
      case 'session.tool.progress': {
        const { sessionID, id, metadata } = event.data
        const child = metadata.sessionID
        if (typeof child === 'string' && child !== sessionID)
          this.#tracker.session(child).startedBy(this.#tracker.session(sessionID), id)
        return
      }
      case 'session.tool.success': {
        const { sessionID, id, content, metadata } = event.data
        const exit = metadata?.exit
        this.#session(sessionID).session.toolEnd(id, {
          at,
          output: result(content, metadata),
          ...(typeof exit === 'number' ? { exit } : {}),
        })
        return
      }
      case 'session.tool.failed': {
        const { sessionID, id, content, metadata, error } = event.data
        this.#session(sessionID).session.toolEnd(id, {
          at,
          ...(content ? { output: result(content, metadata) } : {}),
          // A command that someone stops ends as an error with this mark.
          failure: { ...failure(error), ...(metadata?.interrupted === true ? { cancelled: true } : {}) },
        })
        return
      }
      case 'session.compaction.started':
        this.#session(event.data.sessionID).extra.compaction = at
        return
      case 'session.compaction.ended':
      case 'session.compaction.failed': {
        const { data } = event
        const { session, extra } = this.#session(data.sessionID)
        if (data.tokens) extra.expected.push(count(data.tokens))
        const used = ('model' in data ? data.model : undefined) ?? extra.model
        if (used)
          session.aside('compaction', {
            from: extra.compaction ?? at,
            at,
            model: used.id,
            provider: used.providerID,
            cost: data.cost,
            tokens: data.tokens,
            ...('text' in data ? { output: data.text } : { failure: failure(data.error) }),
          })
        delete extra.compaction
        return
      }
      case 'session.usage.updated': {
        const { sessionID, cost, tokens } = event.data
        const { session, extra } = this.#session(sessionID)
        const before = extra.total
        extra.total = { cost, tokens }
        if (!before) return
        const added = subtract(tokens, before.tokens)
        const own = extra.expected.indexOf(count(added))
        if (own >= 0) extra.expected.splice(own, 1)
        if (own >= 0 || !extra.title) return
        // Totals that grow without a step hold the call that names the session.
        extra.named = session.aside('title', {
          from: extra.title.from,
          at,
          model: extra.title.model.id,
          provider: extra.title.model.providerID,
          cost: cost - before.cost,
          tokens: added,
        })
        delete extra.title
        return
      }
      case 'session.renamed': {
        const { extra } = this.#session(event.data.sessionID)
        extra.named?.(event.data.title)
        delete extra.named
        return
      }
    }
  }

  readonly #names = new Map<string, string>()
}

function failure(error: { type: string; message: string }): Failure {
  return {
    kind: error.type,
    message: error.message,
    cancelled: error.type === 'aborted' || error.type === 'tool.interrupted',
  }
}

function count({ input, output, reasoning, cache }: Tokens): number {
  return input + output + reasoning + cache.read + cache.write
}

function subtract(a: Tokens, b: Tokens): Tokens {
  return {
    input: a.input - b.input,
    output: a.output - b.output,
    reasoning: a.reasoning - b.reasoning,
    cache: { read: a.cache.read - b.cache.read, write: a.cache.write - b.cache.write },
  }
}

type Part = SessionContext['messages'][number]['content'][number]

/** Media is named and left out: a picture would be stored again with each prompt. */
function plain(part: { type: string; text?: unknown; mediaType?: unknown; mime?: unknown; name?: unknown }) {
  if (typeof part.text === 'string') return part.text
  return `[${part.type}: ${part.name ?? part.mediaType ?? part.mime ?? 'no name'}]`
}

function messages(message: { role: string; content: readonly Part[] }): Message[] {
  const text: string[] = []
  const reasoning: string[] = []
  const calls: NonNullable<Message['tool_calls']> = []
  const results: Message[] = []
  for (const part of message.content) {
    if (part.type === 'reasoning') reasoning.push(part.text)
    else if (part.type === 'tool-call') calls.push({ id: part.id, name: part.name, arguments: part.input })
    else if (part.type === 'tool-result')
      results.push({ role: 'tool', name: part.name, tool_call_id: part.id, content: value(part.result) })
    else text.push(plain(part))
  }
  if (!text.length && !reasoning.length && !calls.length) return results
  return [
    {
      role: message.role,
      content: text.join('\n\n'),
      ...(reasoning.length ? { reasoning: reasoning.join('\n\n') } : {}),
      ...(calls.length ? { tool_calls: calls } : {}),
    },
    ...results,
  ]
}

function value(result: { type: string; value: unknown }): string {
  if (typeof result.value === 'string') return result.value
  if (Array.isArray(result.value)) return result.value.map(plain).join('\n')
  return JSON.stringify(result.value) ?? ''
}

/** The text that the model reads, with the patch of each file that the tool changed. */
function result(
  content: readonly { type: string; text?: string }[],
  metadata: Readonly<Record<string, unknown>> | undefined,
): unknown {
  const text = content.map(plain).join('\n')
  const files = metadata?.files
  return Array.isArray(files) && files.length ? { content: text, files } : text
}
