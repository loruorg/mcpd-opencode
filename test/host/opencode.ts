// Runs a real opencode server of either version, in a home folder of its own.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type { AddressInfo } from 'node:net'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { environment } from './environment.ts'

export type Version = 1 | 2

export interface Opencode {
  /** Makes a folder with a git repository on the branch `topic/one`. */
  folder: (name: string) => string
  session: (folder: string) => Promise<string>
  prompt: (session: string, text: string, delivery?: 'steer' | 'queue') => Promise<void>
  interrupt: (session: string) => Promise<void>
  compact: (session: string) => Promise<void>
  log: () => string
  /** Stops the server as a user does, and gives the time that took. */
  stop: () => Promise<number>
}

const PASSWORD = 'test'
/** This folder, or the package that a user names, such as `github:loruorg/mcpd-opencode`. */
const plugin = process.env.OPENCODE_PLUGIN ?? resolve(import.meta.dirname, '../..')

/** What opencode 1 installs in the config folder of a new home. One download is enough for all tests. */
const installed = mkdtempSync(join(tmpdir(), 'opencode-mcpd-installed-'))
process.once('exit', () => rmSync(installed, { recursive: true, force: true }))

export async function startOpencode(
  version: Version,
  model: string,
  options: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<Opencode> {
  const binary = process.env[`OPENCODE_${version}`]
  if (!binary) throw new Error(`Set OPENCODE_${version} to the path of an opencode ${version} binary`)
  const home = realpathSync(mkdtempSync(join(tmpdir(), `opencode-mcpd-${version}-`)))
  const config = join(home, '.config', 'opencode')
  mkdirSync(config, { recursive: true })
  if (version === 1) cpSync(installed, config, { recursive: true })
  writeFileSync(join(config, 'opencode.json'), JSON.stringify(configuration(version, model, options)))

  const port = await freePort()
  const child = spawn(binary, ['serve', '--port', String(port), '--hostname', '127.0.0.1'], {
    cwd: home,
    env: {
      ...environment(home),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      OPENCODE_PASSWORD: PASSWORD,
      OPENCODE_SERVER_PASSWORD: PASSWORD,
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'ignore'],
    // On Windows this gives it a console of its own, which `interrupt` needs.
    windowsHide: true,
  })
  const url = `http://127.0.0.1:${port}`
  const folders = new Map<string, string>()

  const call = async (method: string, path: string, body?: unknown, limit = 60_000): Promise<unknown> => {
    const response = await fetch(url + path, {
      method,
      signal: AbortSignal.timeout(limit),
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text}`)
    return text ? JSON.parse(text) : undefined
  }
  const at = (session: string) => `?directory=${encodeURIComponent(folders.get(session) ?? '')}`
  // Without this, a test that fails before it stops opencode would keep the test process alive.
  child.unref()
  const kill = () => child.kill('SIGKILL')
  process.once('exit', kill)
  child.once('exit', () => process.off('exit', kill))
  const stop = async () => {
    const took = await exit(child)
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    return took
  }
  // A request that arrives while opencode 1 starts can stay without an answer.
  const up = () =>
    call('GET', version === 2 ? '/api/session?limit=1' : '/global/health', undefined, 1_000).then(
      () => true,
      () => false,
    )
  try {
    await until(up, 'the server to answer', 120_000)
  } catch (error) {
    await stop()
    throw error
  }

  return {
    folder: (name) => {
      const folder = join(home, name)
      mkdirSync(folder)
      execFileSync('git', ['init', '-q', '-b', 'topic/one'], { cwd: folder })
      return folder
    },
    session: async (folder) => {
      // The first session of opencode 1 waits for that install.
      const limit = 240_000
      const made =
        version === 2
          ? (
              (await call('POST', '/api/session', { location: { directory: folder } }, limit)) as {
                data: { id: string }
              }
            ).data
          : ((await call('POST', `/session?directory=${encodeURIComponent(folder)}`, {}, limit)) as {
              id: string
            })
      folders.set(made.id, folder)
      if (version === 1 && !existsSync(join(installed, 'node_modules')))
        for (const name of ['node_modules', 'package.json', 'package-lock.json'])
          cpSync(join(config, name), join(installed, name), { recursive: true })
      return made.id
    },
    prompt: async (session, text, delivery) => {
      if (version === 2)
        await call('POST', `/api/session/${session}/prompt`, { text, ...(delivery ? { delivery } : {}) })
      else
        await call('POST', `/session/${session}/prompt_async${at(session)}`, {
          parts: [{ type: 'text', text }],
        })
    },
    interrupt: async (session) => {
      if (version === 2) await call('POST', `/api/session/${session}/interrupt`)
      else await call('POST', `/session/${session}/abort${at(session)}`)
    },
    compact: async (session) => {
      if (version === 2) await call('POST', `/api/session/${session}/compact`, {})
      else
        await call('POST', `/session/${session}/summarize${at(session)}`, {
          providerID: 'stub',
          modelID: 'stub-1',
        })
    },
    log: () => readFileSync(join(home, '.local', 'share', 'opencode', 'log', 'opencode.log'), 'utf8'),
    stop,
  }
}

function configuration(version: Version, url: string, options: Record<string, unknown>) {
  const model = { name: 'Stub', limit: { context: 100_000, output: 8_000 } }
  return version === 2
    ? {
        model: 'stub/stub-1',
        providers: {
          stub: {
            package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: `${url}/v1`, apiKey: 'none' },
            models: {
              'stub-1': { ...model, cost: { input: 2, output: 10, cache: { read: 0.2, write: 0 } } },
            },
          },
        },
        permissions: [{ action: '*', resource: '*', effect: 'allow' }],
        plugins: [{ package: plugin, options }],
      }
    : {
        model: 'stub/stub-1',
        provider: {
          stub: {
            npm: '@ai-sdk/openai-compatible',
            options: { baseURL: `${url}/v1`, apiKey: 'none' },
            models: {
              'stub-1': { ...model, tool_call: true, cost: { input: 2, output: 10, cache_read: 0.2 } },
            },
          },
        },
        permission: 'allow',
        plugin: [[plugin, options]],
      }
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer()
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => done(port))
    })
  })
}

/** Gives the milliseconds from the interrupt to the end of the process. */
async function exit(child: ChildProcess): Promise<number> {
  if (child.exitCode !== null || child.signalCode !== null) return 0
  const ended = once(child, 'exit')
  const from = await interrupt(child)
  const force = setTimeout(() => child.kill('SIGKILL'), 20_000)
  await ended
  clearTimeout(force)
  return Date.now() - from
}

/** Does what Ctrl+C does, and gives the time of it. */
async function interrupt(child: ChildProcess): Promise<number> {
  if (process.platform !== 'win32') {
    child.kill('SIGINT')
    return Date.now()
  }
  const file = join(import.meta.dirname, 'interrupt.ps1')
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, String(child.pid)]
  const keyboard = spawn('powershell.exe', args, { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  const [line] = (await Promise.race([once(keyboard.stdout, 'data'), once(keyboard, 'exit')])) as unknown[]
  if (!(line instanceof Buffer)) throw new Error('interrupt.ps1 did not press Ctrl+C')
  return Date.now()
}

export async function until(test: () => boolean | Promise<boolean>, what: string, limit = 30_000) {
  const end = Date.now() + limit
  while (!(await test())) {
    if (Date.now() > end) throw new Error(`Waited ${limit} ms for ${what}`)
    await new Promise((done) => setTimeout(done, 50))
  }
}
