import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const ts = require('typescript')

function load(path, globals = {}, extra = '') {
  const source = readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
  const sandbox = { exports: {}, require, ...globals }
  const { outputText } = ts.transpileModule(source + extra, {
    fileName: path,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  })
  vm.runInNewContext(outputText, sandbox)
  return sandbox.exports
}

const models = load('components/agents/agent-model-select.tsx')

test('the shared selector displays and updates provider and model together', () => {
  const changes = []
  const select = models.AgentModelSelect({
    value: 'openai',
    onChange: (model) => changes.push({ ...model }),
  })
  assert.equal(select.props.value, 'openai')
  assert.deepEqual(
    Array.from(select.props.children, (option) => option.props.children),
    ['OpenAI · gpt-4o-mini', 'DeepSeek · deepseek-flash'],
  )
  for (const value of ['deepseek', 'unknown', 'openai']) {
    select.props.onChange({ target: { value } })
  }
  assert.deepEqual(changes, [
    { provider: 'deepseek', model: 'deepseek-flash' },
    { provider: 'openai', model: 'gpt-4o-mini' },
  ])
})

test('template import sends the selected provider and defaults to OpenAI for old callers', async () => {
  const bodies = []
  const { workflowsApi } = load('lib/workflows.ts', {
    require: (id) => {
      if (id === '@/lib/api') return { API_URL: 'https://example.test' }
      if (id === '@/lib/auth') return { getAccessToken: () => 'test-token' }
      assert.fail(`Unexpected import ${id}`)
    },
    fetch: async (url, init) => {
      assert.equal(url, 'https://example.test/api/v1/workflows/templates/demo/versions/2/import')
      assert.equal(init.method, 'POST')
      bodies.push(JSON.parse(init.body))
      return { ok: true, status: 201, json: async () => ({ id: 'copy' }) }
    },
  })
  await workflowsApi.importTemplate('demo', 2)
  await workflowsApi.importTemplate('demo', 2, 'deepseek')
  assert.deepEqual(bodies, [{ provider: 'openai' }, { provider: 'deepseek' }])
})

test('the newest key of each supported provider is marked separately', () => {
  const { activeAgentKeyIds } = load(
    'components/auth/api-keys-section.tsx',
    { require: (id) => (id === '@/components/agents/agent-model-select' ? models : {}) },
    '\nexport { activeAgentKeyIds }',
  )
  const keys = [
    { id: 'd2', provider: 'deepseek' },
    { id: 'other', provider: 'anthropic' },
    { id: 'o2', provider: 'openai' },
    { id: 'o1', provider: 'openai' },
    { id: 'd1', provider: 'deepseek' },
  ]
  assert.deepEqual([...activeAgentKeyIds(keys)].sort(), ['d2', 'o2'])
  assert.deepEqual([...activeAgentKeyIds(keys.slice(3))].sort(), ['d1', 'o1'])
  assert.deepEqual([...activeAgentKeyIds()], [])
})
