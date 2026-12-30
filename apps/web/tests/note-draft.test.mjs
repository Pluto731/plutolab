import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'

import { MutationObserver, QueryClient } from '@tanstack/react-query'

const ts = createRequire(import.meta.url)('typescript')
const source = readFileSync(new URL('../src/lib/use-note-draft.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

// Drive the hook's key/unmount handlers with a real QueryClient and mutation queue.
function harness(updateNote) {
  const client = new QueryClient()
  const pending = []
  function mount(id) {
    const cleanups = []
    let keydown
    let timer
    const hooks = {
      useQueryClient: () => client,
      useQuery: ({ queryKey }) => ({ data: client.getQueryData(queryKey) ?? null }),
      useMutation: (options) => {
        const observer = new MutationObserver(client, options)
        return { mutate: (body) => pending.push(observer.mutate(body).catch(() => {})) }
      },
      useEffect: (run) => cleanups.push(run()),
      useState: () => [null, () => {}],
      updateNote,
      hasNoteChanges: (note, title, content) => note.title !== title || note.content !== content,
      normalizeNoteTitle: (title) => title.trim() || '无标题笔记',
    }
    const api = {}
    vm.runInNewContext(compiled, {
      exports: api,
      require: () => hooks,
      window: {
        addEventListener: (_, callback) => {
          keydown = callback
        },
        removeEventListener: () => {
          keydown = undefined
        },
      },
      setTimeout: (callback) => {
        timer = callback
      },
      clearTimeout: () => {
        timer = undefined
      },
    })
    const editor = api.useNoteDraft(id, { title: id, content: 'original' })
    return {
      ...editor,
      save: () => keydown({ key: 's', ctrlKey: true, preventDefault() {} }),
      tick: () => timer?.(),
      leave: () => cleanups.forEach((fn) => fn?.()),
    }
  }
  return { mount, client, settle: () => Promise.all(pending) }
}

test('switching notes flushes an unsaved edit once and keeps drafts isolated', async () => {
  const writes = []
  const { mount, settle, client } = harness(async (id, body) => {
    writes.push([id, body.content])
    return { id, ...body }
  })
  const a = mount('a')
  a.setTitle(' New ')
  a.setContent('edited')
  a.leave()
  assert.equal(mount('b').content, 'original')
  assert.equal(mount('a').content, 'edited')
  await settle()
  assert.deepEqual(writes, [['a', 'edited']])
  assert.equal(client.getQueryData(['note', 'a']).title, 'New')
})

test('autosave, repeated Ctrl+S and a revert while saving commit in order', async () => {
  const writes = []
  const first = Promise.withResolvers()
  const { mount, settle, client } = harness(async (id, body) => {
    writes.push(body.content)
    if (writes.length === 1) await first.promise
    return { id, ...body }
  })
  mount('a').setContent('first')
  const a = mount('a')
  a.tick()
  a.save()
  a.setContent('original')
  a.save()
  a.leave()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, ['first'])
  first.resolve()
  await settle()
  assert.deepEqual(writes, ['first', 'original'])
  assert.equal(client.getQueryData(['note', 'a']).content, 'original')
  assert.equal(mount('a').dirty, false)
})

test('a failed save remains editable and retryable after switching back', async () => {
  let calls = 0
  const { mount, settle } = harness(async (id, body) => {
    if (++calls === 1) throw new Error('offline')
    return { id, ...body }
  })
  const a = mount('a')
  a.setContent('draft')
  a.leave()
  await settle()
  const retry = mount('a')
  assert.equal(retry.saveState, 'error')
  assert.equal(retry.content, 'draft')
  retry.save()
  retry.leave()
  await settle()
  assert.equal(calls, 2)
  assert.equal(mount('a').saveState, 'saved')
})
