'use client'

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { hasNoteChanges, normalizeNoteTitle, type NotePublic, updateNote } from '@/lib/notes'

type Body = Pick<NotePublic, 'title' | 'content'>
type Draft = Body & {
  revision: number
  state: 'idle' | 'saving' | 'saved' | 'error'
  error?: string
  dirty: boolean
  submitted: boolean
}

const draftKey = (id: string) => ['note-draft', id] as const

export function clearNoteDraft(client: QueryClient, id: string) {
  client.setQueryData(draftKey(id), null)
}

function save(client: QueryClient, id: string, mutate: (draft: Draft) => void, retry = false) {
  const current = client.getQueryData<Draft>(draftKey(id))
  if (!current?.dirty || current.state === 'saving' || (!retry && current.state === 'error')) {
    return
  }
  const sent: Draft = { ...current, state: 'saving', submitted: true, error: undefined }
  client.setQueryData(draftKey(id), sent)
  mutate(sent)
}

// The cache survives a preview/full-screen switch. Only the latest edit may
// change its status, even if an older PATCH finishes after we switch views.
export function useNoteDraft(id: string, note: NotePublic | undefined) {
  const client = useQueryClient()
  const { data: draft } = useQuery<Draft | null>({
    queryKey: draftKey(id),
    queryFn: () => null,
    enabled: false,
    initialData: null,
  })
  const [local, setLocal] = useState<Draft | null>(null)
  const { mutate } = useMutation({
    scope: { id: `note:${id}` },
    mutationFn: (body: Draft) =>
      updateNote(id, { title: normalizeNoteTitle(body.title), content: body.content }),
    onSuccess: (updated, sent) => {
      if (!client.getQueryData(draftKey(id))) return
      void client.cancelQueries({ queryKey: ['note', id] })
      client.setQueryData(['note', id], updated)
      void client.invalidateQueries({ queryKey: ['notes'] })
      client.setQueryData<Draft | null>(draftKey(id), (current) =>
        current?.revision === sent.revision
          ? { ...sent, title: updated.title, dirty: false, submitted: false, state: 'saved' }
          : current,
      )
    },
    onError: (err, sent) => {
      client.setQueryData<Draft | null>(draftKey(id), (current) =>
        current?.revision === sent.revision
          ? { ...sent, state: 'error', error: err instanceof Error ? err.message : '保存失败' }
          : current,
      )
    },
  })

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 's') {
        event.preventDefault()
        save(client, id, mutate, true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      save(client, id, mutate)
    }
  }, [client, id, mutate])

  useEffect(() => {
    if (!draft || draft.state !== 'idle' || !draft.dirty) return
    const timer = setTimeout(() => {
      if (client.getQueryData(draftKey(id)) === draft) save(client, id, mutate)
    }, 1500)
    return () => clearTimeout(timer)
  }, [client, draft, id, mutate])

  useEffect(() => {
    if (draft?.state !== 'saved') return
    const timer = setTimeout(() => {
      if (client.getQueryData(draftKey(id)) === draft) {
        setLocal(null)
        clearNoteDraft(client, id)
      }
    }, 2000)
    return () => clearTimeout(timer)
  }, [client, draft, id])

  function edit(change: Partial<Body>) {
    if (!note) return
    const previous = client.getQueryData<Draft>(draftKey(id))
    const title = change.title ?? previous?.title ?? note.title
    const content = change.content ?? previous?.content ?? note.content
    // Reverting to the server value while an older save is pending still needs a PATCH.
    const submitted = previous?.submitted ?? false
    const next: Draft = {
      title,
      content,
      submitted,
      revision: (previous?.revision ?? 0) + 1,
      state: 'idle',
      dirty: submitted || hasNoteChanges(note, title, content),
    }
    setLocal(next)
    client.setQueryData(draftKey(id), next)
  }

  const current = local && (!draft || local.revision > draft.revision) ? local : draft
  return {
    title: current?.title ?? note?.title ?? '',
    content: current?.content ?? note?.content ?? '',
    setTitle: (title: string) => edit({ title }),
    setContent: (content: string) => edit({ content }),
    dirty: current?.dirty ?? false,
    saveState: current?.state ?? 'idle',
    errorMsg: current?.error ?? '',
  }
}
