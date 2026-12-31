// A model server that speaks the OpenAI chat completions API and follows a script, so the tests run
// the real opencode without a model. A [tag] in the prompt chooses the script.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

interface ChatMessage {
  role: string
  content?: string | { text?: string }[] | null
  tool_calls?: unknown[]
}

interface ChatRequest {
  model: string
  messages: ChatMessage[]
  tools?: { function: { name: string } }[]
}

interface Call {
  name: string
  args: Record<string, unknown>
}

interface Reply {
  reasoning?: string
  text?: string
  calls?: Call[]
  /** Milliseconds between two words. */
  delay?: number
}

export interface Stub {
  url: string
  requests: ChatRequest[]
  close: () => void
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const textOf = ({ content }: ChatMessage) =>
  typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('')

/** The prompt that is being answered, and how many tool rounds it has had. */
function position(messages: ChatMessage[]): { tag: string; round: number } {
  const index = messages.findLastIndex(
    (message) => message.role === 'user' && /\[[a-z0-9]+\]/.test(textOf(message)),
  )
  const message = messages[index]
  const tag = message ? (/\[([a-z0-9]+)\]/.exec(textOf(message))?.[1] ?? 'hello') : 'hello'
  return { tag, round: messages.slice(index + 1).filter((item) => item.tool_calls?.length).length }
}

/**
 * The tools for shell, files and agents have other names in version 1 and version 2 of opencode. The
 * commands work in a POSIX shell and in PowerShell, which opencode uses on Windows.
 */
function script(tag: string, round: number, names: Set<string>): Reply {
  const two = names.has('shell')
  const shell = (command: string): Call => ({
    name: two ? 'shell' : 'bash',
    args: { command, description: 'Run a command' },
  })
  const file = (path: string) => (two ? { path } : { filePath: path })
  const agent = (prompt: string): Call =>
    two
      ? { name: 'subagent', args: { agent: 'general', description: 'Say hello', prompt } }
      : { name: 'task', args: { subagent_type: 'general', description: 'Say hello', prompt } }
  const scripts: Record<string, Reply[]> = {
    hello: [{ text: 'Hello from the stub.' }],
    edit: [
      {
        reasoning: 'First I look at the folder.',
        text: 'I list the files.',
        calls: [shell('echo listed')],
      },
      { calls: [{ name: 'write', args: { ...file('note.txt'), content: 'a note\n' } }] },
      { text: 'I wrote the note.' },
    ],
    parallel: [
      { calls: [shell('sleep 1; echo one'), shell('sleep 1; echo two')] },
      { text: 'Both commands ran.' },
    ],
    missing: [
      { calls: [{ name: 'read', args: file('/no/such/file.txt') }] },
      { text: 'The file is not there.' },
    ],
    exit: [{ calls: [shell(`node -e "console.error('broken')"; exit 3`)] }, { text: 'The command failed.' }],
    agent: [{ calls: [agent('[hello] Greet the parent.')] }, { text: 'The agent is done.' }],
    script: [
      {
        calls: [{ name: 'execute', args: { code: 'return await tools.shell({ command: "echo nested" })' } }],
      },
      { text: 'The script ran.' },
    ],
    slow: [{ text: Array.from({ length: 80 }, (_, index) => `word${index} `).join(''), delay: 250 }],
    slowtool: [{ calls: [shell('sleep 60')] }, { text: 'Awake.' }],
  }
  const steps = scripts[tag] ?? scripts.hello ?? []
  return steps[Math.min(round, steps.length - 1)] ?? {}
}

export async function startStub(port = 0): Promise<Stub> {
  const requests: ChatRequest[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.method !== 'POST') {
      res.writeHead(200).end('{"data":[]}')
      return
    }
    const body = JSON.parse(raw) as ChatRequest
    requests.push(body)
    const { tag, round } = position(body.messages)
    if (tag === 'refused') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"the stub refuses this prompt","type":"invalid_request_error"}}')
      return
    }
    const names = new Set((body.tools ?? []).map((tool) => tool.function.name))
    // opencode asks for a summary with these headings when it shortens a session.
    const summary = textOf(body.messages.at(-1) ?? { role: 'user' }).includes('## Objective')
    const reply = summary
      ? { text: '## Objective\n- Greet the user.' }
      : names.size
        ? script(tag, round, names)
        : { text: 'A stub title' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const write = (choices: unknown[], extra = {}) =>
      res.write(
        `data: ${JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', created: 1, model: body.model, choices, ...extra })}\n\n`,
      )
    const send = (delta: object, finish: string | null = null) =>
      write([{ index: 0, delta, finish_reason: finish }])
    if (reply.reasoning) send({ role: 'assistant', reasoning_content: reply.reasoning })
    for (const word of (reply.text ?? '').split(/(?<= )/)) {
      if (res.destroyed) return
      if (word) send({ content: word })
      if (reply.delay) await sleep(reply.delay)
    }
    for (const [index, call] of (reply.calls ?? []).entries())
      send({
        tool_calls: [
          {
            index,
            id: `call_${requests.length}_${index}`,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          },
        ],
      })
    send({}, reply.calls ? 'tool_calls' : 'stop')
    write([], {
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 50,
        total_tokens: 1050,
        prompt_tokens_details: { cached_tokens: 400 },
        completion_tokens_details: { reasoning_tokens: 10 },
      },
    })
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  const { port: bound } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${bound}`,
    requests,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

if (import.meta.main) console.log((await startStub(Number(process.argv[2] ?? 0))).url)
