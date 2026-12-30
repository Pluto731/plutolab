import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'

const ts = createRequire(import.meta.url)('typescript')
const source = readFileSync(
  new URL('../src/components/agents/run-monitor.tsx', import.meta.url),
  'utf8',
)
const file = ts.createSourceFile(
  'monitor.tsx',
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
)
const callbacks = {}
function visit(node) {
  if (
    ts.isFunctionDeclaration(node) &&
    ['cancel', 'rerun', 'selectRun', 'nodeErrorLabel'].includes(node.name?.text)
  )
    callbacks[node.name.text] = node.getText(file)
  if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'labels')
    callbacks.labels = node.initializer.getText(file)
  if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'loadDetail')
    callbacks.loadDetail = node.initializer.arguments[0].getText(file)
  if (ts.isCallExpression(node) && node.expression.getText(file) === 'useEffect') {
    const callback = node.arguments[0].getText(file)
    if (callback.includes('if (selectedId)')) callbacks.selection = callback
    if (callback.includes('streamRunEvents(')) callbacks.stream = callback
  }
  ts.forEachChild(node, visit)
}
visit(file)

function harness(api) {
  const details = []
  const sandbox = {
    exports: {},
    agentRunsApi: api,
    actionRequest: { current: 0 },
    detailRequest: { current: 0 },
    sequence: { current: 0 },
    selectedId: 'new-run',
    setSelectedId: (value) => {
      sandbox.selectedId = value
    },
    busy: false,
    setBusy: (value) => {
      sandbox.busy = value
    },
    setMessage: (value) => {
      sandbox.message = value
    },
    loadList: async () => {},
    routes: [],
    router: { push: (url) => sandbox.routes.push(url) },
    detail: null,
    setDetail: (value) => {
      details.push(value)
      sandbox.detail = value
    },
    setEvents: (value) => {
      sandbox.events = value
    },
    setError: (value) => {
      sandbox.error = value
    },
    setDetailLoading: () => {},
    setItems: () => {},
    setStreamState: () => {},
    active: (state) => ['pending', 'running'].includes(state),
    RunRequestError: Error,
    AbortController,
    setTimeout,
    clearTimeout,
  }
  for (const [name, callback] of Object.entries(callbacks)) {
    const code = `const ${name} = ${callback}; exports.${name} = ${name}`
    vm.runInNewContext(
      ts.transpileModule(code, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText,
      sandbox,
    )
  }
  sandbox.loadDetail = sandbox.exports.loadDetail
  return { sandbox, details, ...sandbox.exports }
}

test('node failures use the matching event summary and keep legacy provider errors', () => {
  const { labels, nodeErrorLabel } = harness({})
  const events = [
    { node_id: 'a', event_type: 'node_finished', summary: 'provider_auth_401' },
    { node_id: 'b', event_type: 'node_finished', summary: 'provider_auth_403' },
    { node_id: 'c', event_type: 'node_finished', summary: 'provider_balance_402' },
  ]
  assert.equal(nodeErrorLabel('provider_auth', 'a', events), 'provider_auth_401')
  assert.equal(nodeErrorLabel('provider_auth', 'b', events), 'provider_auth_403')
  assert.equal(nodeErrorLabel('provider_auth', 'c', events), 'provider_auth')
  assert.equal(nodeErrorLabel('provider_invalid', 'a', events), 'provider_invalid')
  assert.equal(nodeErrorLabel('provider_invalid', 'c', []), 'provider_invalid')
  const code = nodeErrorLabel('provider_invalid', 'c', events)
  assert.equal(code, 'provider_balance_402')
  assert.match(labels[code], /余额不足.*402/)
  for (const event of events) assert.doesNotMatch(labels[event.summary], /OpenAI/)
})

test('a terminal event arriving between snapshot and event reads refreshes stale running detail', async () => {
  let reads = 0
  const h = harness({
    get: async () =>
      ++reads === 1
        ? { id: 'new-run', state: 'running', event_sequence: 1 }
        : { id: 'new-run', state: 'succeeded', event_sequence: 2 },
    events: async () => ({ items: [{ sequence: 2, state: 'succeeded' }], latest_sequence: 2 }),
  })
  await h.loadDetail('new-run')
  assert.equal(h.details.at(-1).state, 'succeeded')
  assert.equal(reads, 2)
})

test('clearing selection invalidates outstanding detail requests', async () => {
  let resolve
  const h = harness({
    get: () =>
      new Promise((done) => {
        resolve = done
      }),
    events: () => assert.fail('stale request must stop'),
  })
  const cleanup = h.selection()
  assert.equal(typeof cleanup, 'function')
  cleanup()
  h.sandbox.selectedId = ''
  h.selection()
  resolve({ id: 'new-run', state: 'running', event_sequence: 2 })
  await new Promise((done) => setImmediate(done))
  assert.equal(h.details.at(-1), null)
})

test('a terminal row newer than its page metadata advances both snapshot and cursor', async () => {
  let reads = 0
  const h = harness({
    get: async () =>
      ++reads === 1
        ? { id: 'new-run', state: 'running', event_sequence: 1 }
        : { id: 'new-run', state: 'succeeded', event_sequence: 2 },
    events: async () => ({ items: [{ sequence: 2 }], latest_sequence: 1 }),
  })
  await h.loadDetail('new-run')
  assert.equal(h.sandbox.detail.state, 'succeeded')
  assert.equal(h.sandbox.sequence.current, 2)
})

test('refreshing detail cannot rewind a newer live cursor or discard live events', async () => {
  const h = harness({
    get: async () => ({ id: 'new-run', state: 'running', event_sequence: 1 }),
    events: async () => ({ items: [{ sequence: 1 }], latest_sequence: 1 }),
  })
  const pending = h.loadDetail('new-run')
  h.sandbox.sequence.current = 2
  h.sandbox.events = [{ sequence: 2 }]
  await pending
  assert.equal(h.sandbox.sequence.current, 2)
  assert.deepEqual(h.sandbox.events, [{ sequence: 2 }])
})

test('a late cancel response cannot overwrite another selection or clear its busy state', async () => {
  const cancel = Promise.withResolvers()
  const h = harness({ cancel: () => cancel.promise })
  h.sandbox.detail = { id: 'new-run', state: 'running' }
  const pending = h.cancel()
  h.selectRun('other')
  h.sandbox.detail = { id: 'other', state: 'running' }
  h.sandbox.busy = true
  cancel.resolve({ id: 'new-run', state: 'cancelled' })
  await pending
  assert.equal(h.sandbox.detail.id, 'other')
  assert.equal(h.sandbox.message, '')
  assert.equal(h.sandbox.busy, true)
})

test('a delayed rerun cannot redirect after a selection change during list refresh', async () => {
  const list = Promise.withResolvers()
  const h = harness({ rerun: async () => ({ id: 'created' }) })
  h.sandbox.detail = { id: 'new-run', state: 'failed' }
  h.sandbox.loadList = () => list.promise
  const pending = h.rerun('latest')
  await new Promise((done) => setImmediate(done))
  h.selectRun('other')
  list.resolve()
  await pending
  assert.deepEqual(h.sandbox.routes, ['/agents/runs/other'])
})

test('an old rerun failure stays hidden after navigating away and back', async () => {
  const rerun = Promise.withResolvers()
  const h = harness({ rerun: () => rerun.promise })
  h.sandbox.detail = { id: 'new-run', state: 'failed' }
  const pending = h.rerun('snapshot')
  h.selectRun('other')
  h.selectRun('new-run')
  rerun.reject(new Error('stale error'))
  await pending
  assert.equal(h.sandbox.error, '')
})

test('a new selection cannot subscribe using the old run snapshot and cursor', () => {
  const h = harness({})
  h.sandbox.detail = { id: 'old-run', state: 'running' }
  h.sandbox.sequence.current = 500
  h.sandbox.streamRunEvents = () => assert.fail('must wait for matching run detail')
  assert.equal(h.stream(), undefined)
})
