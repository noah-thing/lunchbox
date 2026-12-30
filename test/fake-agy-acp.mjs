// A stand-in for `agy acp`: enough of Antigravity's ACP server to drive one turn. It records what
// the client sent to FAKE_AGY_LOG and asks permission for one command before answering.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const log = (m) => process.env.FAKE_AGY_LOG && appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(m) + '\n')
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const models = { availableModels: [{ modelId: 'gemini-3.8-flash-high' }, { modelId: 'gemini-3.8-flash-low' }, { modelId: 'claude-sonnet-4-6' }, { modelId: 'gpt-oss-120b-medium' }], currentModelId: 'gemini-3.8-flash-high' }
const update = (sessionId, u) => out({ method: 'session/update', params: { sessionId, update: u } })
let asked = null
let session = 's-new'

createInterface({ input: process.stdin }).on('line', (raw) => {
  const m = JSON.parse(raw)
  log(m)
  if (m.id === asked?.id && !m.method) {
    const allowed = m.result?.outcome?.optionId === 'allow'
    const call = { toolCallId: 't1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'touch made.txt' } }
    update(session, { sessionUpdate: 'tool_call_update', ...call, status: allowed ? 'completed' : 'failed', rawOutput: allowed ? { output: 'Created At: x\nCompleted At: y\nCommand exited with code 0.\n\nCommand output:\n\n', exit_code: 0 } : { error: 'denied' } })
    update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'all ' } })
    update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
    return out({ id: asked.prompt, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 5, cachedReadTokens: 900 } } })
  }
  switch (m.method) {
    case 'initialize': return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
    case 'session/resume':
      if (m.params.sessionId !== 's-old') return out({ id: m.id, error: { code: -32603, message: `Failed to read session ${m.params.sessionId}` } })
      session = 's-old'
      return out({ id: m.id, result: { sessionId: 's-old', models } })
    case 'session/new': return out({ id: m.id, result: { sessionId: session, models } })
    case 'session/set_model':
      return models.availableModels.some((x) => x.modelId === m.params.modelId) ? out({ id: m.id, result: {} }) : out({ id: m.id, error: { code: -32602, message: `Unknown model ID: ${m.params.modelId}` } })
    case 'session/set_mode': return out({ id: m.id, result: {} })
    case 'session/prompt': {
      update('someone-else', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'not mine' } })
      update(session, { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'run_command', kind: 'execute', status: 'pending', rawInput: { CommandLine: 'touch made.txt' } })
      asked = { id: 900, prompt: m.id }
      return out({ id: 900, method: 'session/request_permission', params: { sessionId: session, toolCall: { toolCallId: 't1', name: 'run_command', rawInput: { CommandLine: 'touch made.txt' } }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } })
    }
  }
})
