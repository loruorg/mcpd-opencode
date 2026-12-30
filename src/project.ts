import { readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

/** The project folder a session works in. */
export class Project {
  readonly folder: string
  readonly #directory: string

  constructor(directory: string) {
    this.#directory = directory
    this.folder = basename(directory) || directory
  }

  /** The branch that is checked out now, or the short commit of a detached head. No git process is started. */
  branch(): string | undefined {
    const head = readHead(this.#directory)
    if (!head) return undefined
    return head.startsWith('ref: ') ? head.replace(/^ref: (refs\/heads\/)?/, '') : head.slice(0, 7)
  }
}

function readHead(directory: string): string | undefined {
  const git = resolve(directory, '.git')
  const head = read(resolve(git, 'HEAD'))
  if (head) return head
  // In a worktree or a submodule, `.git` is a file that names the real folder.
  const link = read(git)?.match(/^gitdir: (.+)$/m)?.[1]
  if (link) return read(resolve(directory, link, 'HEAD'))
  const parent = dirname(directory)
  return parent === directory ? undefined : readHead(parent)
}

function read(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    // The file is absent or is a folder. Both mean that there is no answer here.
    return undefined
  }
}
