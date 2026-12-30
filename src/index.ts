import type { Plugin as V2 } from '@opencode/plugin'
import type { Plugin as V1 } from '@opencode-ai/plugin'
import { server } from './v1.ts'
import { setup } from './v2.ts'

/** Version 2 of opencode calls `setup`, and version 1 calls `server`. */
const plugin: V2.Plugin & { server: V1 } = { id: 'mcpd', setup, server }

export default plugin
