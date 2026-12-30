// A model server that speaks the OpenAI chat completions API and follows a script, so the tests run
// the real opencode without a model. The script is chosen by a [tag] in the prompt.
import { createServer } from 'node:http'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const textOf = (content) =>
  typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('')

/** The prompt that is being answered, and how many tool rounds it has had. */
function position(messages) {
  let index = messages.length - 1
  while (index >= 0) {
    if (messages[index].role === 'user' && /\[[a-z0-9]+\]/.test(textOf(messages[index].content))) break
    index--
  }
  const tag = index < 0 ? 'hello' : /\[([a-z0-9]+)\]/.exec(textOf(messages[index].content))[1]
  const rounds = messages
    .slice(index + 1)
    .filter((m) => m.role === 'assistant' && m.tool_calls?.length).length
  return { tag, rounds }
}

/** Shell, file and agent tools have different names in the versions of opencode. */
function tools(body) {
  const names = new Set((body.tools ?? []).map((tool) => tool.function.name))
  const shell = names.has('shell') ? 'shell' : 'bash'
  return {
    shell: (command) => ({ name: shell, args: { command, description: 'Run a command' } }),
    write: (path, content) =>
      names.has('shell')
        ? { name: 'write', args: { path, content } }
        : { name: 'write', args: { filePath: path, content } },
    read: (path) =>
      names.has('shell') ? { name: 'read', args: { path } } : { name: 'read', args: { filePath: path } },
    agent: (prompt) =>
      names.has('subagent')
        ? { name: 'subagent', args: { agent: 'general', description: 'Say hello', prompt } }
        : { name: 'task', args: { subagent_type: 'general', description: 'Say hello', prompt } },
  }
}

function script(tag, round, tool) {
  const scripts = {
    hello: [{ text: 'Hello from the stub.' }],
    edit: [
      {
        reasoning: 'First I look at the folder.',
        text: 'I list the files.',
        calls: [tool.shell('echo listed')],
      },
      { calls: [tool.write(process.env.STUB_FILE ?? 'note.txt', 'a note\n')] },
      { text: 'I wrote the note.' },
    ],
    parallel: [
      { calls: [tool.shell('sleep 1; echo one'), tool.shell('sleep 1; echo two')] },
      { text: 'Both commands ran.' },
    ],
    fail: [{ calls: [tool.read('/no/such/file.txt')] }, { text: 'The file is not there.' }],
    exit: [{ calls: [tool.shell('echo broken >&2; exit 3')] }, { text: 'The command failed.' }],
    agent: [{ calls: [tool.agent('[hello] Greet the parent.')] }, { text: 'The agent is done.' }],
    slow: [{ text: Array.from({ length: 80 }, (_, i) => `word${i} `).join(''), delay: 250 }],
    slowtool: [{ calls: [tool.shell('sleep 60')] }, { text: 'Awake.' }],
  }
  const steps = scripts[tag] ?? scripts.hello
  return steps[Math.min(round, steps.length - 1)]
}

export function startStub(port = 0) {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.method !== 'POST') return res.writeHead(200).end('{"data":[]}')
    const body = JSON.parse(raw)
    requests.push(body)
    const { tag, rounds } = position(body.messages)
    if (tag === 'refused') {
      res.writeHead(400, { 'content-type': 'application/json' })
      return res.end('{"error":{"message":"the stub refuses this prompt","type":"invalid_request_error"}}')
    }
    const step = body.tools?.length ? script(tag, rounds, tools(body)) : { text: 'A stub title' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta, finish = null, extra = {}) =>
      res.write(
        `data: ${JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`,
      )
    if (step.reasoning) send({ role: 'assistant', reasoning_content: step.reasoning })
    for (const word of (step.text ?? '').split(/(?<= )/)) {
      if (res.destroyed) return
      if (word) send({ content: word })
      if (step.delay) await sleep(step.delay)
    }
    for (const [index, call] of (step.calls ?? []).entries())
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
    send({}, step.calls ? 'tool_calls' : 'stop')
    res.write(
      `data: ${JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 400 }, completion_tokens_details: { reasoning_tokens: 10 } } })}\n\n`,
    )
    res.end('data: [DONE]\n\n')
  })
  return new Promise((resolve) =>
    server.listen(port, '127.0.0.1', () =>
      resolve({ url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() }),
    ),
  )
}

if (process.argv[1]?.endsWith('stub-model.mjs')) {
  const stub = await startStub(Number(process.argv[2] ?? 0))
  console.log(stub.url)
}
