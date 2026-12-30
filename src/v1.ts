import type { Hooks, PluginInput, PluginOptions } from '@opencode-ai/plugin'
import { connect } from './client.ts'
import { Project } from './project.ts'
import { type Message, parameters } from './prompt.ts'
import { type Failure, type Session, Tracker } from './tracker.ts'

type HostEvent = Parameters<NonNullable<Hooks['event']>>[0]['event']
type Of<T extends HostEvent['type']> = Extract<HostEvent, { type: T }>['properties']
type Info = Of<'message.updated'>['info']
type Assistant = Extract<Info, { role: 'assistant' }>
type Part = Of<'message.part.updated'>['part']
type Entry = Parameters<NonNullable<Hooks['experimental.chat.messages.transform']>>[1]['messages'][number]

/** What only version 1 of opencode needs to know about a session. */
interface Extra {
  /** Prompts that wait for the model call that answers them, by the id of their message. */
  prompts: Map<string, { at: number; text: string; synthetic: boolean }>
  busy: boolean
  messages?: Message[]
  system: string[]
  /** When the model stopped sending. opencode reports the end of a call after its tools are done. */
  sent: Map<string, number>
  ended: Set<string>
}

export async function server(input: PluginInput, options: PluginOptions = {}): Promise<Hooks> {
  // The interface owns the terminal, so the line goes to the log file of opencode.
  const warn = (line: string) => {
    void input.client.app
      .log({ body: { service: 'mcpd', level: 'warn', message: line } })
      .catch(() => undefined)
  }
  const { client, content, close } = connect(options, undefined, warn)
  const folder = input.worktree && input.worktree !== '/' ? input.worktree : input.directory
  const recorder = new Recorder(new Tracker(client, new Project(folder), content))
  /** A fault of the plugin must never reach opencode. */
  const guard = async (work: () => void) => {
    try {
      work()
    } catch (error) {
      warn(`mcpd: could not record a step: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    event: ({ event }) => guard(() => recorder.event(event)),
    'chat.message': (_, { message, parts }) => guard(() => recorder.prompt(message, parts)),
    'experimental.chat.messages.transform': (_, { messages }) => guard(() => recorder.messages(messages)),
    'experimental.chat.system.transform': ({ sessionID }, { system }) =>
      guard(() => {
        if (sessionID) recorder.system(sessionID, system)
      }),
    'chat.params': ({ sessionID, agent }, output) =>
      guard(() => {
        // The call that names a session runs beside the turn, and opencode reports nothing about it.
        if (agent !== 'title')
          recorder.request(sessionID, { ...output, seed: undefined }, output.maxOutputTokens)
      }),
    dispose: close,
  }
}

class Recorder {
  readonly #tracker: Tracker
  readonly #extras = new WeakMap<Session, Extra>()

  constructor(tracker: Tracker) {
    this.#tracker = tracker
  }

  #session(id: string): { session: Session; extra: Extra } {
    const session = this.#tracker.session(id)
    let extra = this.#extras.get(session)
    if (!extra) {
      extra = { prompts: new Map(), busy: false, system: [], sent: new Map(), ended: new Set() }
      this.#extras.set(session, extra)
    }
    return { session, extra }
  }

  prompt(
    message: { id: string; sessionID: string; agent?: string; time: { created: number } },
    parts: Part[],
  ) {
    const { session, extra } = this.#session(message.sessionID)
    const text = parts.flatMap((part) =>
      part.type === 'text' && !part.synthetic ? [part.text] : media(part),
    )
    const synthetic = !text.length
    const prompt = {
      at: message.time.created,
      text: text.join('\n\n'),
      synthetic,
    }
    session.agent = message.agent ?? session.agent
    // While the agent works, opencode holds a prompt back until the next model call.
    if (extra.busy) extra.prompts.set(message.id, prompt)
    else session.prompt(prompt)
    extra.busy = true
  }

  messages(entries: Entry[]): void {
    const id = entries[0]?.info.sessionID
    if (id) this.#session(id).extra.messages = entries.flatMap(messages)
  }

  system(id: string, system: string[]): void {
    this.#session(id).extra.system.push(system.join('\n\n'))
  }

  request(id: string, options: Record<string, unknown>, maxTokens: unknown): void {
    const { session, extra } = this.#session(id)
    // The prompt of the call that names the session can wait here too, and it is the short one.
    const system = extra.system.sort((a, b) => b.length - a.length)[0]
    extra.system = []
    const settings = parameters(options, maxTokens)
    session.modelInput(undefined, {
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...(extra.messages ?? [])],
      ...(settings ? { parameters: settings } : {}),
    })
  }

  event(event: HostEvent): void {
    switch (event.type) {
      case 'session.created': {
        const { id, parentID } = event.properties.info
        if (parentID) this.#tracker.session(id).startedBy(this.#tracker.session(parentID))
        return
      }
      case 'message.updated':
        if (event.properties.info.role === 'assistant') this.#assistant(event.properties.info)
        return
      case 'message.part.updated':
        this.#part(event.properties.part)
        return
      case 'session.status': {
        const { sessionID, status } = event.properties
        const { session, extra } = this.#session(sessionID)
        extra.busy = status.type !== 'idle'
        if (status.type === 'retry') session.retry(undefined, status.attempt, status.message)
        return
      }
      case 'session.error': {
        const { sessionID, error } = event.properties
        if (sessionID && error) this.#tracker.session(sessionID).fail(failure(error))
        return
      }
      case 'session.idle':
        this.#session(event.properties.sessionID).session.end(Date.now())
        return
    }
  }

  #assistant(info: Assistant): void {
    const { session, extra } = this.#session(info.sessionID)
    if (extra.ended.has(info.id)) return
    const prompt = extra.prompts.get(info.parentID)
    if (prompt) {
      extra.prompts.delete(info.parentID)
      session.prompt({ ...prompt, at: Math.max(prompt.at, info.time.created) })
    }
    session.modelStart(info.id, {
      at: info.time.created,
      model: info.modelID,
      provider: info.providerID,
      ...(info.summary ? { name: 'compaction' } : {}),
    })
    if (info.time.completed === undefined) return
    extra.ended.add(info.id)
    const at = extra.sent.get(info.id) ?? info.time.completed
    extra.sent.delete(info.id)
    session.modelEnd(info.id, {
      at,
      tokens: info.tokens,
      cost: info.cost,
      finish: info.finish,
      continues: info.finish === 'tool-calls',
      ...(info.error ? { failure: failure(info.error) } : {}),
    })
  }

  #part(part: Part): void {
    const { session, extra } = this.#session(part.sessionID)
    switch (part.type) {
      case 'text':
      case 'reasoning':
        if (part.time?.start) session.firstToken(part.messageID, part.time.start)
        if (part.text) session[part.type](part.messageID, part.id, part.text)
        return
      case 'tool': {
        const { state, callID, messageID, tool } = part
        if (state.status === 'pending') return
        const { start } = state.time
        session.firstToken(messageID, start)
        extra.sent.set(messageID, Math.max(start, extra.sent.get(messageID) ?? 0))
        session.toolStart(callID, { at: start, name: tool, input: state.input, model: messageID })
        const child = state.metadata?.sessionId
        if (typeof child === 'string' && state.status === 'running')
          this.#tracker.session(child).startedBy(session, callID)
        if (state.status === 'running') return
        const exit = state.metadata?.exit
        session.toolEnd(callID, {
          at: state.time.end,
          ...(typeof exit === 'number' ? { exit } : {}),
          ...(state.status === 'completed'
            ? { output: output(state.output, state.metadata) }
            : {
                failure: {
                  kind: 'tool',
                  message: state.error,
                  cancelled: state.metadata?.interrupted === true,
                },
              }),
        })
        return
      }
    }
  }
}

function failure(error: NonNullable<Assistant['error']>): Failure {
  const { message } = error.data as { message?: unknown }
  return {
    kind: error.name,
    message: typeof message === 'string' ? message : error.name,
    cancelled: error.name === 'MessageAbortedError',
  }
}

/** Media is named and left out: a picture would be stored again with each prompt. */
function media(part: Part): string[] {
  return part.type === 'file' ? [`[file: ${part.filename ?? part.mime}]`] : []
}

function messages({ info, parts }: Entry): Message[] {
  if (info.role === 'user')
    return [
      {
        role: 'user',
        content: parts
          .flatMap((part) => (part.type === 'text' && !part.ignored ? [part.text] : media(part)))
          .join('\n\n'),
      },
    ]
  const text = parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
  const reasoning = parts.flatMap((part) => (part.type === 'reasoning' ? [part.text] : []))
  const tools = parts.filter((part) => part.type === 'tool')
  if (!text.length && !reasoning.length && !tools.length) return []
  return [
    {
      role: 'assistant',
      content: text.join('\n\n'),
      ...(reasoning.length ? { reasoning: reasoning.join('\n\n') } : {}),
      ...(tools.length
        ? {
            tool_calls: tools.map(({ callID, tool, state }) => ({
              id: callID,
              name: tool,
              arguments: state.input,
            })),
          }
        : {}),
    },
    ...tools.map(({ callID, tool, state }) => ({
      role: 'tool',
      name: tool,
      tool_call_id: callID,
      content: state.status === 'completed' ? state.output : state.status === 'error' ? state.error : '',
    })),
  ]
}

/** The text that the model reads, with the patch of the file that the tool changed. */
function output(text: string, metadata: Record<string, unknown>): unknown {
  const { diff } = metadata
  return typeof diff === 'string' && diff ? { content: text, diff } : text
}
