'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, Check, CircleAlert, Clock3, RefreshCw, Workflow } from 'lucide-react'
import { agentRunsApi, RunRequestError, streamRunEvents } from '@/lib/agent-runs'
import { Phase6Navigation } from './phase6-navigation'
import { SaveRunNote } from './save-run-note'
import type { RunDetail, RunEvent, RunSummary } from '../../../../../packages/types/src/agent-run'
import type { RunState } from '../../../../../packages/types/src/agent'

const stateLabel: Record<RunState | 'skipped', string> = {
  pending: '等待派发',
  running: '运行中',
  succeeded: '成功',
  partial: '部分完成',
  failed: '失败',
  cancelled: '已取消',
  skipped: '已跳过',
}
const stateStyle: Record<RunState | 'skipped', string> = {
  pending: 'border-muted text-muted-foreground',
  running: 'border-blue-500/50 bg-blue-500/10 text-blue-700 dark:text-blue-300',
  succeeded: 'border-emerald-500/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  partial: 'border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  failed: 'border-destructive/50 bg-destructive/10 text-destructive',
  cancelled: 'border-muted bg-muted/40 text-muted-foreground',
  skipped: 'border-muted bg-muted/40 text-muted-foreground',
}
const labels: Record<string, string> = {
  missing_key: '未配置模型密钥',
  invalid_key: '模型密钥不可用',
  unsupported_model: '模型不受支持',
  budget_exceeded: '运行预算不足',
  provider_timeout: '模型请求超时',
  provider_rate_limit: '模型请求频率受限',
  provider_unavailable: '模型服务暂不可用',
  provider_auth: '模型服务拒绝了请求，请核对最新密钥和项目权限。',
  provider_auth_401: '模型认证失败（401），请检查最新密钥是否正确、有效。',
  provider_auth_403: '模型服务拒绝访问（403），请检查项目、模型权限和服务可用范围。',
  provider_balance_402: '模型服务余额不足（402），请检查对应服务商的账户余额。',
  provider_invalid: '模型返回无效结果',
  unsafe_output: '输出未通过安全检查',
  tool_failed: '只读工具执行失败，未能获取可靠结果',
  tool_limit: '工具调用次数已达上限',
  cancelled: '节点已取消',
  dependency_failed: '依赖节点未成功',
  internal_error: '内部执行失败',
}
const active = (state?: RunState) => state === 'pending' || state === 'running'

function nodeErrorLabel(code: string | null | undefined, nodeId: string, events: RunEvent[]) {
  if (code !== 'provider_auth' && code !== 'provider_invalid') return code
  const summary = events.find(
    (event) => event.node_id === nodeId && event.event_type === 'node_finished',
  )?.summary
  if (code === 'provider_invalid' && summary === 'provider_balance_402') return summary
  if (
    code === 'provider_auth' &&
    (summary === 'provider_auth_401' || summary === 'provider_auth_403')
  )
    return summary
  return code
}

function layers(detail: RunDetail): string[][] {
  const nodes = detail.graph.nodes.map((node) => node.id)
  const degree = new Map(nodes.map((id) => [id, 0]))
  const children = new Map(nodes.map((id) => [id, [] as string[]]))
  for (const edge of detail.graph.edges ?? []) {
    if (!degree.has(edge.source) || !degree.has(edge.target)) continue
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1)
    children.get(edge.source)?.push(edge.target)
  }
  let ready = nodes.filter((id) => degree.get(id) === 0).sort()
  const result: string[][] = []
  let seen = 0
  while (ready.length) {
    result.push(ready)
    seen += ready.length
    const next: string[] = []
    for (const id of ready)
      for (const child of children.get(id) ?? []) {
        degree.set(child, (degree.get(child) ?? 1) - 1)
        if (degree.get(child) === 0) next.push(child)
      }
    ready = next.sort()
  }
  return seen === nodes.length ? result : nodes.map((id) => [id])
}

export function RunMonitor({ initialRunId }: { initialRunId?: string }) {
  const router = useRouter()
  const [items, setItems] = useState<RunSummary[]>([])
  const [selectedId, setSelectedId] = useState(initialRunId ?? '')
  const [detail, setDetail] = useState<RunDetail | null>(null)
  const [events, setEvents] = useState<RunEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [streamState, setStreamState] = useState<
    'connecting' | 'connected' | 'retrying' | 'closed'
  >('closed')
  const [busy, setBusy] = useState(false)
  const sequence = useRef(0)
  const detailRequest = useRef(0)
  const actionRequest = useRef(0)
  const orderedLayers = useMemo(() => (detail ? layers(detail) : []), [detail])
  const runCounts = useMemo(
    () => ({
      active: items.filter((item) => active(item.state)).length,
      succeeded: items.filter((item) => item.state === 'succeeded').length,
      attention: items.filter((item) => item.state === 'failed' || item.state === 'partial').length,
    }),
    [items],
  )

  const loadList = useCallback(async () => {
    setLoading(true)
    try {
      const page = await agentRunsApi.list(0)
      setItems(page.items)
      setError('')
    } catch (cause) {
      setError(cause instanceof RunRequestError ? cause.message : '运行列表读取失败。')
    } finally {
      setLoading(false)
    }
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    const requestId = ++detailRequest.current
    setDetailLoading(true)
    try {
      let next = await agentRunsApi.get(id)
      if (requestId !== detailRequest.current) return
      const page = await agentRunsApi.events(id, Math.max(0, next.event_sequence - 128))
      if (requestId !== detailRequest.current) return
      // The events query can see rows committed after its run metadata was read.
      const latest = Math.max(page.latest_sequence, page.items.at(-1)?.sequence ?? 0)
      if (latest > next.event_sequence) {
        next = await agentRunsApi.get(id)
        if (requestId !== detailRequest.current) return
      }
      setDetail(next)
      if (latest >= sequence.current) {
        setEvents(page.items)
        sequence.current = latest
      }
      setError('')
      setItems((current) => [next, ...current.filter((item) => item.id !== next.id)])
    } catch (cause) {
      if (requestId !== detailRequest.current) return
      setDetail(null)
      setError(cause instanceof RunRequestError ? cause.message : '运行详情读取失败。')
    } finally {
      if (requestId === detailRequest.current) setDetailLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])
  useEffect(() => {
    setSelectedId(initialRunId ?? '')
  }, [initialRunId])
  useEffect(() => {
    setDetail(null)
    setEvents([])
    sequence.current = 0
    setDetailLoading(false)
    setBusy(false)
    setMessage('')
    setError('')
    if (selectedId) void loadDetail(selectedId)
    return () => {
      detailRequest.current += 1
      actionRequest.current += 1
    }
  }, [selectedId, loadDetail])

  useEffect(() => {
    if (!selectedId || detail?.id !== selectedId || !active(detail?.state)) {
      setStreamState('closed')
      return
    }
    const controller = new AbortController()
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    setStreamState('connecting')
    void streamRunEvents(
      selectedId,
      controller.signal,
      sequence.current,
      (event) => {
        if (controller.signal.aborted || event.sequence <= sequence.current) return
        sequence.current = event.sequence
        setEvents((current) => [...current, event].slice(-128))
        if (refreshTimer) clearTimeout(refreshTimer)
        refreshTimer = setTimeout(() => {
          void loadDetail(selectedId)
        }, 120)
      },
      (status) => {
        if (!controller.signal.aborted) setStreamState(status)
      },
    ).catch((cause) => {
      if (!controller.signal.aborted) {
        setStreamState('retrying')
        setError(
          cause instanceof RunRequestError ? cause.message : '事件流暂时中断，正在尝试续传。',
        )
      }
    })
    return () => {
      controller.abort()
      if (refreshTimer) clearTimeout(refreshTimer)
    }
  }, [selectedId, detail?.id, detail?.state, loadDetail])

  async function cancel() {
    if (!detail || detail.id !== selectedId || busy) return
    const requestId = ++actionRequest.current
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const updated = await agentRunsApi.cancel(detail.id)
      if (requestId !== actionRequest.current) return
      detailRequest.current += 1
      setDetailLoading(false)
      setDetail(updated)
      setMessage(
        updated.state === 'running' ? '已请求取消；当前节点完成后会停止后续节点。' : '运行已取消。',
      )
      await loadList()
    } catch (cause) {
      if (requestId !== actionRequest.current) return
      setError(cause instanceof RunRequestError ? cause.message : '取消请求失败。')
    } finally {
      if (requestId === actionRequest.current) setBusy(false)
    }
  }

  async function rerun(mode: 'snapshot' | 'latest') {
    if (!detail || detail.id !== selectedId || busy) return
    const requestId = ++actionRequest.current
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const created = await agentRunsApi.rerun(detail.id, { mode })
      if (requestId !== actionRequest.current) return
      await loadList()
      if (requestId !== actionRequest.current) return
      router.push(`/agents/runs/${created.id}`)
    } catch (cause) {
      if (requestId !== actionRequest.current) return
      setError(cause instanceof RunRequestError ? cause.message : '重跑创建失败。')
    } finally {
      if (requestId === actionRequest.current) setBusy(false)
    }
  }

  function selectRun(id: string) {
    if (id !== selectedId) actionRequest.current += 1
    setSelectedId(id)
    router.push(`/agents/runs/${id}`)
  }

  return (
    <main className="mx-auto max-w-7xl space-y-6 px-4 py-7 sm:px-6 md:py-10">
      <Phase6Navigation active="/agents/runs" />
      <header className="flex flex-wrap items-end justify-between gap-4 border-b border-border/60 pb-5">
        <div>
          <p className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.18em] text-violet-600 dark:text-violet-300">
            <Activity className="size-3.5" /> Phase 06 · Runtime
          </p>
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">协作运行监控</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
            查看节点进度与安全摘要；事件可从断线位置续传，节点输出仅对运行所有者可见。
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            void loadList()
            if (selectedId) void loadDetail(selectedId)
          }}
          disabled={loading || detailLoading}
          className="inline-flex items-center gap-2 rounded-full border border-border/70 bg-background/70 px-4 py-2.5 text-sm shadow-sm transition hover:bg-muted disabled:opacity-50"
        >
          <RefreshCw className="size-3.5" />
          刷新
        </button>
      </header>
      <section
        aria-label="运行概览"
        className="grid grid-cols-3 divide-x divide-border/70 border-b border-border/60 pb-5"
      >
        <div className="pr-4 sm:px-6 sm:first:pl-0">
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Clock3 className="size-3.5 text-sky-500" /> 进行中
          </p>
          <p className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">{runCounts.active}</p>
        </div>
        <div className="px-4 sm:px-6">
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Check className="size-3.5 text-emerald-500" /> 已完成
          </p>
          <p className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">
            {runCounts.succeeded}
          </p>
        </div>
        <div className="pl-4 sm:px-6">
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <CircleAlert className="size-3.5 text-amber-500" /> 需关注
          </p>
          <p className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">
            {runCounts.attention}
          </p>
        </div>
      </section>
      {error && (
        <p
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive"
        >
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="rounded-lg border border-emerald-500/40 p-3 text-sm">
          {message}
        </p>
      )}
      <div className="grid gap-6 lg:grid-cols-[300px_minmax(0,1fr)]">
        <aside aria-label="运行历史" className="space-y-3 lg:pr-5">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              <Workflow className="size-4 text-violet-500" />
              最近运行
            </h2>
            <span className="font-mono text-xs text-muted-foreground">{items.length}</span>
          </div>
          {loading ? (
            <p role="status" className="text-sm text-muted-foreground">
              正在加载运行…
            </p>
          ) : items.length === 0 ? (
            <div className="rounded-lg bg-muted/40 p-4 text-sm text-muted-foreground">
              <p>还没有运行记录。</p>
              <Link href="/agents/workflows" className="mt-3 inline-block underline">
                前往 Workflow 工作台 →
              </Link>
            </div>
          ) : (
            <ul className="space-y-1">
              {items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => selectRun(item.id)}
                    aria-current={selectedId === item.id ? 'true' : undefined}
                    className={`relative w-full rounded-xl px-3 py-3 text-left transition-colors ${selectedId === item.id ? 'bg-violet-500/10' : 'hover:bg-muted/60'}`}
                  >
                    {selectedId === item.id && (
                      <span className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-violet-500" />
                    )}
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium">{item.id.slice(0, 8)}</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-xs ${stateStyle[item.state]}`}
                      >
                        {stateLabel[item.state]}
                      </span>
                    </span>
                    <span className="mt-2 block text-xs text-muted-foreground">
                      Workflow v{item.workflow_version} ·{' '}
                      {new Date(item.created_at).toLocaleString()}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        <section
          aria-label="运行详情"
          className="min-w-0 space-y-5 lg:border-l lg:border-border/70 lg:pl-6"
        >
          {!selectedId ? (
            <div className="grid min-h-64 place-items-center text-center">
              <div>
                <h2 className="font-semibold">选择一条运行记录</h2>
                <p className="mt-2 text-sm text-muted-foreground">
                  运行进度、节点输出和事件会显示在这里。
                </p>
              </div>
            </div>
          ) : detailLoading && !detail ? (
            <p role="status">正在加载运行详情…</p>
          ) : !detail ? (
            <div className="space-y-3">
              <p>运行详情暂不可用。</p>
              <button
                type="button"
                onClick={() => void loadDetail(selectedId)}
                className="rounded border px-3 py-2"
              >
                重试
              </button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-mono text-xs text-muted-foreground">{detail.id}</p>
                  <h2 className="mt-1 text-xl font-semibold">
                    Workflow v{detail.workflow_version}
                  </h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {new Date(detail.created_at).toLocaleString()}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span aria-live="polite" className="text-xs text-muted-foreground">
                    {streamState === 'connected'
                      ? '实时连接中'
                      : streamState === 'retrying'
                        ? '断线，正在续传'
                        : streamState === 'connecting'
                          ? '正在连接事件流'
                          : '事件流已关闭'}
                  </span>
                  <span
                    className={`rounded-full border px-3 py-1 text-sm ${stateStyle[detail.state]}`}
                  >
                    {stateLabel[detail.state]}
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {active(detail.state) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void cancel()}
                    className="rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive disabled:opacity-50"
                  >
                    {detail.state === 'running' ? '请求取消' : '取消运行'}
                  </button>
                )}
                {!active(detail.state) && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void rerun('snapshot')}
                      className="rounded-lg border px-3 py-2 text-sm disabled:opacity-50"
                    >
                      按原快照重跑
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void rerun('latest')}
                      className="rounded-lg border px-3 py-2 text-sm disabled:opacity-50"
                    >
                      按最新 Workflow 重跑
                    </button>
                  </>
                )}
                {detail.cancel_requested && active(detail.state) && (
                  <span
                    role="status"
                    className="self-center text-sm text-amber-700 dark:text-amber-300"
                  >
                    取消已登记，等待当前节点结束
                  </span>
                )}
              </div>

              <section aria-label="节点拓扑" className="space-y-3 rounded-xl bg-muted/30 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-semibold">节点拓扑</h3>
                  <span className="text-xs text-muted-foreground">
                    {detail.charged_tokens.toLocaleString()} tokens · $
                    {(detail.charged_cost_microusd / 1_000_000).toFixed(4)}
                  </span>
                </div>
                <div className="flex flex-wrap items-stretch gap-3">
                  {orderedLayers.map((layer, index) => (
                    <div
                      key={index}
                      className="flex min-w-[150px] flex-1 flex-col gap-2 rounded-lg border border-dashed p-2"
                    >
                      <span className="text-xs text-muted-foreground">阶段 {index + 1}</span>
                      {layer.map((nodeId) => {
                        const node = detail.nodes.find((item) => item.node_id === nodeId)
                        const definition = detail.graph.nodes.find((item) => item.id === nodeId)
                        const nodeState = node?.state ?? 'pending'
                        const errorLabel = nodeErrorLabel(node?.error_code, nodeId, events)
                        return (
                          <div
                            key={nodeId}
                            className={`rounded-lg border p-3 ${stateStyle[nodeState]}`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="break-all text-sm font-medium">
                                {definition?.label || nodeId}
                              </span>
                              <span className="text-xs">{stateLabel[nodeState]}</span>
                            </div>
                            {errorLabel && (
                              <p className="mt-2 text-xs">
                                {labels[errorLabel] ?? '节点执行失败'}
                                {node?.error_code &&
                                  ['missing_key', 'invalid_key', 'provider_auth'].includes(
                                    node.error_code,
                                  ) && (
                                    <Link href="/settings#api-keys" className="ml-1 underline">
                                      检查模型密钥
                                    </Link>
                                  )}
                              </p>
                            )}
                            {node?.output && (
                              <details className="mt-2">
                                <summary className="cursor-pointer text-xs underline">
                                  查看节点输出
                                </summary>
                                <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-background/70 p-2 text-xs">
                                  {node.output}
                                </pre>
                              </details>
                            )}
                            {node?.state === 'succeeded' && node.output && (
                              <SaveRunNote
                                key={`${detail.id}:${nodeId}`}
                                title={`${definition?.label || nodeId} · 运行结果`}
                                output={node.output}
                              />
                            )}
                          </div>
                        )
                      })}
                    </div>
                  ))}
                </div>
                {(detail.graph.edges ?? []).length > 0 && (
                  <p className="break-words text-xs text-muted-foreground">
                    依赖：
                    {detail.graph.edges
                      ?.map((edge) => `${edge.source} → ${edge.target}`)
                      .join('；')}
                  </p>
                )}
              </section>

              <section aria-label="运行事件" className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-semibold">事件记录</h3>
                  <span className="text-xs text-muted-foreground">最近 {events.length} 条</span>
                </div>
                {events.length === 0 ? (
                  <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
                    等待运行事件…
                  </p>
                ) : (
                  <ol className="max-h-72 space-y-2 overflow-auto" aria-live="polite">
                    {events.map((event) => (
                      <li
                        key={event.sequence}
                        className="flex flex-wrap gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-xs"
                      >
                        <span className="font-mono text-muted-foreground">#{event.sequence}</span>
                        <span className="font-medium">
                          {event.node_id ? `${event.node_id} · ` : ''}
                          {event.event_type === 'run_finished'
                            ? '运行结束'
                            : event.event_type === 'run_started'
                              ? '运行开始'
                              : event.event_type === 'run_cancel_requested'
                                ? '收到取消请求'
                                : event.event_type === 'node_started'
                                  ? '节点开始'
                                  : event.event_type === 'node_finished'
                                    ? '节点结束'
                                    : '节点跳过'}
                        </span>
                        <span>{stateLabel[event.state]}</span>
                        {event.summary && (
                          <span className="text-muted-foreground">
                            {labels[event.summary] ?? event.summary}
                          </span>
                        )}
                        <time className="ml-auto text-muted-foreground">
                          {new Date(event.created_at).toLocaleTimeString()}
                        </time>
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            </>
          )}
        </section>
      </div>
    </main>
  )
}
