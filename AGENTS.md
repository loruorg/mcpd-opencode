# opencode-mcpd

- `src/v2.ts` and `src/v1.ts` translate the events of opencode 2 and opencode 1. `src/tracker.ts` turns both into spans.
  It knows nothing of opencode, so a rule about turns, steps or times belongs there.
- opencode runs the TypeScript in `src` as it is. There is no build, and imports name the `.ts` file.
- The plugin has one runtime dependency, `mcpd-sdk`. The packages of opencode are for types only: import them with
  `import type`.
- Nothing may throw into opencode, wait for the network in a hook or write to the terminal of opencode 1.
- A change of what is recorded needs a test in `test/host/opencode.test.ts`, which runs the real opencode 1 and 2.
- `tracker.ts`, `prompt.ts`, `project.ts` and `client.ts` are the same files in
  [mcpd-pi](https://github.com/loruorg/mcpd-pi). Change both.
