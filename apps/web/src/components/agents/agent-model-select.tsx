import type { AgentModel, AgentProvider } from '@/lib/agents'

export const agentModels = {
  openai: { provider: 'openai', model: 'gpt-4o-mini' },
  deepseek: { provider: 'deepseek', model: 'deepseek-flash' },
} as const satisfies Record<AgentProvider, Required<AgentModel>>

export function agentModelLabel(provider: AgentProvider) {
  const name = provider === 'openai' ? 'OpenAI' : 'DeepSeek'
  return `${name} · ${agentModels[provider].model}`
}

export function AgentModelSelect({
  value,
  onChange,
  disabled,
  className,
}: {
  value: AgentProvider
  onChange: (model: Required<AgentModel>) => void
  disabled: boolean
  className: string
}) {
  return (
    <select
      value={value}
      disabled={disabled}
      className={className}
      onChange={(event) => {
        const model = Object.values(agentModels).find((m) => m.provider === event.target.value)
        if (model) onChange(model)
      }}
    >
      {Object.values(agentModels).map(({ provider }) => (
        <option key={provider} value={provider}>
          {agentModelLabel(provider)}
        </option>
      ))}
    </select>
  )
}
