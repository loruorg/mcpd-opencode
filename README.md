# opencode-mcpd

A plugin that records what [opencode](https://opencode.ai) does in [mcpd](https://mcpd.sh). Each prompt becomes one
trace with the model calls, the tool calls, the shell output, the file changes and the sub-agents, and with the
tokens, the time and the cost of each step.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="store/run-dark.png" />
  <img alt="A run of opencode in mcpd: six model calls and five tool calls on one timeline, with the edit that fixes a failing test open beside it" src="store/run.png" />
</picture>

mcpd is open source. You run it yourself as one binary, or use the hosted version. Model calls do not pass through
it, so opencode keeps working when mcpd is down.

## Install

The plugin supports opencode 2, and opencode 1 from 1.18.29.

Start mcpd on your machine:

```sh
docker run -p 4317:4317 -v mcpd-data:/data ghcr.io/loruorg/mcpd
```

With opencode 2, add the plugin:

```sh
opencode plugin add github:loruorg/mcpd-opencode
```

With opencode 1, add it to `~/.config/opencode/opencode.json`:

```json
{
  "plugin": ["github:loruorg/mcpd-opencode"]
}
```

The first start of opencode 1 with any plugin downloads a package of opencode, and the screen can stay empty meanwhile.
If it is still empty after a few minutes, quit opencode and start it again.

Send a prompt in opencode, then open http://localhost:4317/app.

## Settings

Without settings, the plugin sends to `http://localhost:4317` and uses no key. For another address or the hosted
mcpd, give the options in `opencode.json`. An ingest key of the hosted version comes from
[mcpd.sh/app](https://mcpd.sh/app).

opencode 2:

```json
{
  "plugins": [
    {
      "package": "github:loruorg/mcpd-opencode",
      "options": {
        "endpoint": "https://api.mcpd.sh",
        "apiKey": "{file:~/.config/mcpd/key}"
      }
    }
  ]
}
```

opencode 1:

```json
{
  "plugin": [
    [
      "github:loruorg/mcpd-opencode",
      {
        "endpoint": "https://api.mcpd.sh",
        "apiKey": "{file:~/.config/mcpd/key}"
      }
    ]
  ]
}
```

| Option     | Variable                | Default                 |                                                            |
| ---------- | ----------------------- | ----------------------- | ---------------------------------------------------------- |
| `endpoint` | `MCPD_ENDPOINT`         | `http://localhost:4317` | The address of mcpd                                        |
| `apiKey`   | `MCPD_API_KEY`          | none                    | An ingest key                                              |
| `project`  | `MCPD_PROJECT`          | `default`               | The project on your own mcpd. A hosted key has its project |
| `content`  | `MCPD_CAPTURE_PAYLOADS` | `true`                  | `false` leaves prompts, answers and tool data out          |

An option wins over its variable. The background service of opencode 2 does not see the variables of your shell. Give
it one with `opencode service set env MCPD_API_KEY <key>`.

## What it records

- The prompt, the last answer, the agent, the project folder and the git branch. Folder and branch are tags, so you
  can filter the runs by them.
- Each model call: the model, the provider, the answer with its reasoning, the tokens with the cached and the reasoning
  tokens, the cost, the time to the first token, the stop reason and the sampling settings.
- The first model call of a prompt holds the system prompt and all messages, and in opencode 2 the names of the tools. A
  later call holds the messages that are new and the number of messages before them.
- Each tool call: its input, its output or its error, the exit code of a command and the patch of a changed file.
- A sub-agent, under the tool call that started it.
- A prompt that you stop is `cancelled`. A step that fails keeps its error, and mcpd marks it as failed. A failed tool call does not fail the run, because the model reads the error and goes on.

The prompts of an opencode session have the same thread id, so mcpd shows the session as one conversation. The cost is
the one that opencode calculates. When opencode has no price for a model, mcpd uses its own price book.

The traces of opencode 2 also have the call that names a session and the tools that a Code Mode script calls. Those of
opencode 1 do not.

Pictures and other files in a prompt are named and not sent.

## Privacy

The plugin sends its data to the `endpoint` that you set and nowhere else. It has no telemetry. mcpd removes the secrets
that its [redaction rules](https://mcpd.sh/docs/privacy) know before it stores a run.

`"content": false` keeps the prompts, the answers, the tool inputs and outputs and the error texts on your machine. The
models, the tool names, the times, the tokens, the costs, the folder name and the branch are still sent.

## When no run appears

The plugin writes one line to the log of opencode when mcpd does not answer or refuses the key:

```sh
grep 'not recorded' ~/.local/share/opencode/log/opencode.log
```

It never stops opencode or waits for the network. It holds up to 2,000 steps in memory, and opencode waits up to two
seconds for the last ones when it exits.

## Develop

```sh
npm ci
npm run lint
npm run check
npm test
```

`npm run test:opencode` runs the plugin in the real opencode 1 and 2 against a model server that follows a script. Set
`OPENCODE_1` and `OPENCODE_2` to the two binaries, which are in the npm packages `opencode-ai` and `@opencode/cli`.

The [integration page](https://mcpd.sh/integrations/opencode) compares the plugin with the OpenTelemetry export of
opencode. Questions go to the [issues](https://github.com/loruorg/mcpd-opencode/issues) or to hi@mcpd.sh.

## Star History

<a href="https://gitdebt.com/loruorg/mcpd-opencode?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-opencode/chart.svg?theme=dark&animate=1" />
    <img alt="Cumulative GitHub stars for loruorg/mcpd-opencode over time" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-opencode/chart.svg?theme=light&animate=1" />
  </picture>
</a>

## Contributors

<a href="https://gitdebt.com/loruorg/mcpd-opencode?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-opencode/stats/contributors.svg?theme=dark&animate=1" />
    <img alt="Everyone who has landed commits in loruorg/mcpd-opencode, ranked by commit count" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-opencode/stats/contributors.svg?theme=light&animate=1" />
  </picture>
</a>

## License

[Apache-2.0](LICENSE)
