import assert from 'node:assert/strict'
import { EOL } from 'node:os'
import { after, before, describe, type TestContext, test } from 'node:test'
import { type Opencode, startOpencode, until, type Version } from './opencode.ts'
import { type Receiver, startReceiver, type WireSpan } from './receiver.ts'
import { type Stub, startStub } from './stub-model.ts'

const of = (spans: WireSpan[], kind: string, name?: string) =>
  spans.filter((span) => span.kind === kind && (!name || span.name === name))

const only = <T>(items: T[]): T => {
  assert.equal(items.length, 1)
  return items[0] as T
}

for (const version of [1, 2] satisfies Version[]) {
  describe(`opencode ${version}`, () => {
    let stub: Stub
    let mcpd: Receiver
    let host: Opencode
    let folder: string

    before(async () => {
      stub = await startStub()
      mcpd = await startReceiver()
      host = await startOpencode(version, stub.url, { endpoint: mcpd.url, apiKey: 'key-1', project: 'shop' })
      folder = host.folder('shop-site')
    })
    after(async () => {
      await host?.stop()
      stub?.close()
      mcpd?.close()
    })

    /** Sends a prompt and waits until the trace has ended with `answers` answers of the model. */
    const run = async (text: string, answers: number, session?: string) => {
      const id = session ?? (await host.session(folder))
      await host.prompt(id, text)
      await until(() => {
        const spans = mcpd.trace(text)
        return (
          of(spans, 'model_generation', 'chat stub-1').length >= answers &&
          spans.every((span) => span.end_time)
        )
      }, `the trace of ${text}`)
      return { id, spans: mcpd.trace(text) }
    }

    test('records a turn with its model calls and tools', async () => {
      const { id, spans } = await run('[edit] Write a note.', 3)
      const root = only(spans.filter((span) => span.is_root))
      assert.equal(root.kind, 'agent_run')
      assert.equal(root.name, 'opencode')
      assert.equal(root.status, 'ok')
      assert.equal(root.output, 'I wrote the note.')
      assert.deepEqual(root.tags, ['shop-site', 'topic/one'])
      assert.deepEqual(root.metadata, { folder: 'shop-site', branch: 'topic/one', session: id })
      assert.deepEqual(mcpd.keys, new Set(['Bearer key-1']))
      for (const { correlation, trace_id } of spans) {
        assert.equal(trace_id, root.trace_id)
        assert.equal(correlation.project, 'shop')
        assert.equal(correlation.session_id, id)
        assert.equal(correlation.thread_id, id)
        assert.equal(correlation.service_name, 'opencode')
      }

      const [first, second, third] = of(spans, 'model_generation', 'chat stub-1') as [
        WireSpan,
        WireSpan,
        WireSpan,
      ]
      assert.equal(first.parent_span_id, root.span_id)
      assert.equal(first.model, 'stub-1')
      assert.equal(first.provider, 'stub')
      assert.equal(first.usage?.input_tokens, 1000)
      assert.equal(first.usage?.output_tokens, 50)
      assert.equal(first.usage?.input_details.cache_read, 400)
      assert.equal(first.usage?.output_details.reasoning, 10)
      assert.equal(first.cost?.total_cost.toFixed(5), '0.00178')
      assert.equal(first.model_parameters?.max_tokens, 8_000)
      assert.deepEqual(first.attributes?.['gen_ai.response.finish_reasons'], ['tool-calls'])
      assert.equal(typeof first.attributes?.['mcpd.time_to_first_token_ms'], 'number')
      const prompt = first.input as { messages: { role: string; content: string }[] }
      assert.deepEqual(
        prompt.messages.map((message) => message.role),
        ['system', 'user'],
      )
      assert.match(prompt.messages[1]?.content ?? '', /\[edit\] Write a note\./)
      const answer = first.output as Record<string, unknown>
      assert.equal(answer.content, 'I list the files.')
      assert.equal(answer.reasoning, 'First I look at the folder.')
      const later = second.input as { earlier_messages: number; messages: { role: string }[] }
      assert.equal(later.earlier_messages, 2)
      assert.deepEqual(
        later.messages.map((message) => message.role),
        ['assistant', 'tool'],
      )
      assert.deepEqual(third.attributes?.['gen_ai.response.finish_reasons'], ['stop'])

      const [shell, write] = of(spans, 'tool_call') as [WireSpan, WireSpan]
      assert.equal((shell.input as { command: string }).command, 'echo listed')
      assert.equal(shell.output, `listed${EOL}`)
      assert.equal(shell.attributes?.exit_code, 0)
      assert.equal(shell.parent_span_id, root.span_id)
      assert.equal(write.name, 'write')
      assert.equal(write.status, 'ok')
      // The model had finished before its tool ran to the end.
      assert.ok((first.end_time ?? '') <= (shell.end_time ?? ''))
    })

    test('puts the prompts of a session in one conversation', async () => {
      const first = await run('[hello] One.', 1)
      const second = await run('[hello] Two.', 1, first.id)
      assert.notEqual(first.spans[0]?.trace_id, second.spans[0]?.trace_id)
      assert.equal(second.spans[0]?.correlation.thread_id, first.id)
      const call = only(of(second.spans, 'model_generation', 'chat stub-1'))
      const { messages } = call.input as { messages: unknown[] }
      assert.equal(messages.length, 4, 'the first call of a turn holds the full prompt')
    })

    test('records tools that run at the same time', async () => {
      const { spans } = await run('[parallel] Go.', 2)
      const [one, two] = of(spans, 'tool_call') as [WireSpan, WireSpan]
      assert.deepEqual([one.output, two.output].sort(), [`one${EOL}`, `two${EOL}`])
      assert.ok(two.start_time < (one.end_time ?? ''))
    })

    test('records the error of a tool', async () => {
      const { spans } = await run('[missing] Read it.', 2)
      const read = only(of(spans, 'tool_call'))
      assert.equal(read.status, 'ok', 'the model reads the error, so the run goes on')
      assert.match(read.error?.message ?? '', /File not found: .*[\\/]no[\\/]such[\\/]file\.txt/)
      assert.equal(spans.find((span) => span.is_root)?.status, 'ok')
    })

    test('records the exit code of a command', async () => {
      const { spans } = await run('[exit] Run it.', 2)
      const shell = only(of(spans, 'tool_call'))
      assert.equal(shell.attributes?.exit_code, 3)
      assert.match(String(shell.output), /broken/)
    })

    test('records the error of a model call', async () => {
      const { spans } = await run('[refused] No.', 1)
      const root = only(spans.filter((span) => span.is_root))
      const call = only(of(spans, 'model_generation', 'chat stub-1'))
      assert.equal(root.status, 'error')
      assert.equal(call.status, 'error')
      assert.match(call.error?.message ?? '', /the stub refuses this prompt/)
      assert.equal(call.usage, undefined)
    })

    test('nests a sub-agent under the tool that starts it', async () => {
      const { id, spans } = await run('[agent] Ask an agent.', 3)
      const tool = only(of(spans, 'tool_call', version === 2 ? 'subagent' : 'task'))
      const child = only(of(spans, 'agent_run', 'general'))
      assert.equal(child.parent_span_id, tool.span_id)
      assert.equal(child.output, 'Hello from the stub.')
      assert.equal(child.correlation.thread_id, id)
      assert.notEqual(child.metadata?.session, id)
      assert.equal(spans.filter((span) => span.parent_span_id === child.span_id).length, 1)
    })

    test('marks a turn that someone stops', async () => {
      const id = await host.session(folder)
      await host.prompt(id, '[slow] Count.')
      await until(
        () => of(mcpd.trace('[slow] Count.'), 'model_generation', 'chat stub-1').length > 0,
        'the model call',
      )
      await host.interrupt(id)
      await until(() => mcpd.trace('[slow] Count.').every((span) => span.end_time), 'the end of the turn')
      const spans = mcpd.trace('[slow] Count.')
      assert.equal(spans.find((span) => span.is_root)?.status, 'cancelled')
      assert.equal(only(of(spans, 'model_generation', 'chat stub-1')).status, 'cancelled')
    })

    test('marks a command that someone stops', async () => {
      const id = await host.session(folder)
      await host.prompt(id, '[slowtool] Wait.')
      await until(() => of(mcpd.trace('[slowtool] Wait.'), 'tool_call').length > 0, 'the command')
      await host.interrupt(id)
      await until(() => mcpd.trace('[slowtool] Wait.').every((span) => span.end_time), 'the end of the turn')
      const spans = mcpd.trace('[slowtool] Wait.')
      const command = only(of(spans, 'tool_call'))
      if (version === 2) assert.equal(command.status, 'cancelled')
      // opencode 1 ends the call as usual and says it in the output.
      else assert.match(String(command.output), /User aborted the command/)
      assert.equal(spans.find((span) => span.is_root)?.status, 'cancelled')
    })

    test('keeps two sessions in two folders apart', async () => {
      const other = host.folder('other-site')
      const ids = [await host.session(folder), await host.session(other)] as const
      const texts = ['[parallel] Left.', '[parallel] Right.'] as const
      await Promise.all(ids.map((id, index) => host.prompt(id, texts[index] ?? '')))
      await until(
        () =>
          texts.every((text) => {
            const spans = mcpd.trace(text)
            return (
              of(spans, 'model_generation', 'chat stub-1').length === 2 &&
              spans.every((span) => span.end_time)
            )
          }),
        'both traces',
      )
      for (const [index, text] of texts.entries()) {
        const spans = mcpd.trace(text)
        assert.equal(of(spans, 'tool_call').length, 2)
        assert.equal(spans.filter((span) => span.is_root).length, 1)
        assert.ok(spans.every((span) => span.correlation.thread_id === ids[index]))
        assert.equal(spans[0]?.metadata?.folder, ['shop-site', 'other-site'][index])
      }
      const roots = mcpd.spans().filter((span) => span.is_root && span.input === texts[0])
      assert.equal(roots.length, 1, 'each session is recorded once')
    })

    test('records a compaction', async () => {
      const { id } = await run('[hello] Remember this.', 1)
      await host.compact(id)
      const calls = () => of(mcpd.trace('[hello] Remember this.'), 'model_generation', 'compaction')
      await until(() => calls().some((span) => span.end_time), 'the compaction')
      const call = only(calls())
      assert.equal(call.status, 'ok')
      assert.equal(call.usage?.input_tokens, 1000)
      const root = mcpd.trace('[hello] Remember this.').find((span) => span.is_root)
      assert.equal(root?.output, 'Hello from the stub.')
    })

    if (version === 2) {
      test('records the call that names the session', async () => {
        const { spans } = await run('[hello] Name me.', 1)
        await until(
          () => of(mcpd.trace('[hello] Name me.'), 'model_generation', 'title').length > 0,
          'the title',
        )
        assert.equal(spans.length > 0, true)
        const title = only(of(mcpd.trace('[hello] Name me.'), 'model_generation', 'title'))
        assert.equal(title.usage?.input_tokens, 1000)
        assert.equal(title.cost?.total_cost.toFixed(5), '0.00178')
      })

      test('records the tools that a script calls', async () => {
        const { spans } = await run('[script] Run a script.', 2)
        const execute = only(of(spans, 'tool_call', 'execute'))
        const nested = only(of(spans, 'tool_call', 'shell'))
        assert.equal(nested.parent_span_id, execute.span_id)
        assert.match(JSON.stringify(nested.output), /nested/)
      })

      test('gives a queued prompt a trace of its own', async () => {
        const id = await host.session(folder)
        await host.prompt(id, '[parallel] First.')
        await host.prompt(id, '[hello] Second.', 'queue')
        await until(
          () => mcpd.trace('[hello] Second.').some((span) => span.is_root && span.end_time),
          'the second trace',
        )
        const first = mcpd.trace('[parallel] First.')
        assert.equal(of(first, 'model_generation', 'chat stub-1').length, 2)
        assert.equal(first.find((span) => span.is_root)?.output, 'Both commands ran.')
        assert.equal(of(mcpd.trace('[hello] Second.'), 'model_generation', 'chat stub-1').length, 1)
      })
    }
  })

  describe(`opencode ${version} with a mcpd that does not work`, () => {
    let stub: Stub
    before(async () => {
      stub = await startStub()
    })
    after(() => stub?.close())

    /** Starts opencode for one test, and stops it also when the test fails. */
    const start = async (t: TestContext, options: Record<string, unknown>) => {
      const host = await startOpencode(version, stub.url, options)
      t.after(() => host.stop())
      return host
    }

    /** Runs one prompt and gives the lines that the plugin wrote to the log. */
    const lines = async (host: Opencode) => {
      const before = stub.requests.length
      await host.prompt(await host.session(host.folder('shop-site')), '[edit] Write a note.')
      await until(() => stub.requests.length >= before + 3, 'the three requests of the turn', 90_000)
      await until(() => host.log().includes('runs are not recorded'), 'the line in the log')
      // A second line would come with the next batch.
      await new Promise((done) => setTimeout(done, 2_000))
      return host
        .log()
        .split('\n')
        .filter((line) => line.includes('runs are not recorded'))
    }

    test('says once that the daemon is down', async (t) => {
      const line = only(await lines(await start(t, { endpoint: 'http://127.0.0.1:9' })))
      assert.match(line, /no answer from http:\/\/127\.0\.0\.1:9\. Start mcpd, or set endpoint/)
    })

    test('says once that the key is wrong', async (t) => {
      const mcpd = await startReceiver()
      t.after(() => mcpd.close())
      mcpd.mode = 'refuse'
      const line = only(await lines(await start(t, { endpoint: mcpd.url, apiKey: 'not-the-key' })))
      assert.match(line, /refused the key\. Set apiKey to an ingest key/)
      assert.doesNotMatch(line, /not-the-key/)
    })

    test('works and stops when the daemon never answers', async (t) => {
      const mcpd = await startReceiver()
      t.after(() => mcpd.close())
      mcpd.mode = 'hang'
      const host = await start(t, { endpoint: mcpd.url })
      const before = stub.requests.length
      await host.prompt(await host.session(host.folder('shop-site')), '[edit] Write a note.')
      await until(() => stub.requests.length >= before + 3, 'the three requests of the turn', 90_000)
      const took = await host.stop()
      assert.ok(took < 8_000, `opencode took ${took} ms to stop`)
    })

    test('leaves the content out', async (t) => {
      const mcpd = await startReceiver()
      t.after(() => mcpd.close())
      const host = await start(t, { endpoint: mcpd.url, content: false })
      const id = await host.session(host.folder('shop-site'))
      for (const text of ['[edit] Keep this secret.', '[missing] And this.']) {
        const calls = of(mcpd.spans(), 'model_generation', 'chat stub-1').length
        await host.prompt(id, text)
        await until(
          () =>
            of(mcpd.spans(), 'model_generation', 'chat stub-1').length > calls + 1 &&
            mcpd.spans().every((span) => span.end_time),
          'the turn',
        )
      }
      await host.stop()
      const sent = mcpd.bodies.join('\n')
      for (const text of ['Keep this secret', 'I wrote the note', 'echo listed', 'note.txt', 'file.txt'])
        assert.ok(!sent.includes(text), `${text} was sent`)
      const spans = mcpd.spans()
      assert.ok(spans.every((span) => span.input === undefined && span.output === undefined))
      assert.equal(of(spans, 'model_generation', 'chat stub-1')[0]?.usage?.input_tokens, 1000)
      assert.ok(only(spans.filter((span) => span.name === 'read')).error)
    })
  })
}
