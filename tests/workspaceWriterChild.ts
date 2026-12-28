// A separate process has its own task scheduler and object graph. Synchronize
// on the actual open and approval instead of sleeping to guess startup time.
import { openStore } from '../server/store.ts'
import { createRuntime } from '../server/runtime.ts'

function run() {
  let store
  try {
    store = openStore(process.argv[2], false)
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'WorkspaceInUse') throw error
    process.send!('busy')
    process.disconnect!()
    return
  }
  const runtime = createRuntime({
    ...store,
    decrypt: () => '',
    generate: async () => {
      throw Error('unexpected model')
    },
  })
  process.on('message', (action) => {
    if (action === 'approve') {
      runtime.task(store.state.tasks[0].id, 'approve', 'child')
      process.send!('approved')
    }
    if (action === 'stop') {
      runtime.close()
      store.close()
      process.disconnect!()
    }
  })
  process.send!('ready')
}
run()
