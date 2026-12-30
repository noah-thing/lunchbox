import { createInterface } from 'node:readline'
import type { Access } from '../../shared/types'
import { launch, stop } from '../system'
import { antigravity, type Update } from './parse'

// Google permits Antigravity on a personal login only through its own `agy acp` server driven by
// an ACP client; wrapping `agy -p` is what its terms forbid on consumer plans. Lunchbox is that
// client: one agy acp per turn, the session resumed by id, permissions answered by the room's mode.

type Rpc = { id?: number; method?: string; params?: any; result?: any; error?: { code: number; message: string } }

export type AcpTurn = {
  path: string
  cwd: string
  env: NodeJS.ProcessEnv
  access: Access
  // Patterns the person allowed in Ask, which let edits through without asking.
  allow?: string[]
  // A prompt that carries the room's protocol, and one without it for a session that has it.
  prompt: string
  full: string
  session?: string
  model?: string
  effort?: string
  hands?: string
  // Runs on a Gemini API key, not on a Google login.
  keyed?: boolean
}

// Each mode is agy's own; what it asks about is refused, as a run with nobody at agy's prompt would.
const MODE: Record<Access, (allow?: string[]) => string> = {
  plan: () => 'plan',
  ask: (allow) => (allow?.length ? 'accept-edits' : 'plan'),
  workspace: () => 'auto',
  full: () => 'default',
}

// agy lists a model once per thinking level (gemini-3.8-flash-high); a pick without one is matched
// to the level asked for, or to the first id that model has.
// An id saved with its level in it follows the level picked since.
const LEVEL = /-(minimal|low|medium|high|xhigh|max)$/
export function modelId(available: string[], model?: string, effort?: string) {
  if (!model) return undefined
  const bare = model.replace(LEVEL, '')
  const level = effort ?? model.match(LEVEL)?.[1]
  if (level && available.includes(`${bare}-${level}`)) return `${bare}-${level}`
  if (available.includes(model)) return model
  return available.find((id) => id.startsWith(`${bare}-`)) ?? model
}

export function acp(t: AcpTurn, onUpdate: (u: Update) => void) {
  const parser = antigravity()
  const proc = launch(t.path, ['acp', ...(t.access === 'full' ? ['--dangerously-skip-permissions'] : [])], { cwd: t.cwd, env: t.env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  let session = ''
  let seq = 0
  let closed = false
  const waits = new Map<number, (m: Rpc) => void>()
  const write = (m: Rpc) => { if (!closed) proc.stdin?.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n') }
  const call = (method: string, params: unknown) => new Promise<Rpc>((ok) => { const id = ++seq; waits.set(id, ok); write({ id, method, params }) })
  const ended = new Promise<void>((ok) => {
    const end = () => {
      if (closed) return
      closed = true
      for (const w of waits.values()) w({ error: { code: -1, message: stderr.trim().split('\n').pop() || 'Antigravity closed' } })
      waits.clear()
      ok()
    }
    proc.on('close', end)
    proc.on('error', (e) => { stderr += String(e); end() })
  })
  proc.stdin?.on('error', () => {})
  proc.stderr?.on('data', (b: Buffer) => { if (stderr.length < 65536) stderr += b.toString() })
  createInterface({ input: proc.stdout! }).on('line', (raw) => {
    let m: Rpc
    try { m = JSON.parse(raw) } catch { return }
    if (m.id != null && !m.method) {
      waits.get(m.id)?.(m)
      waits.delete(m.id)
      return
    }
    if (m.method === 'session/update') {
      // A resumed session replays nothing, but an old turn's notices can still be in flight.
      if (m.params?.sessionId && m.params.sessionId !== session) return
      const u = parser.update(m.params?.update)
      if (u) onUpdate(u)
      return
    }
    if (m.method === 'session/request_permission') {
      const options: { optionId: string; kind?: string }[] = m.params?.options ?? []
      const yes = t.access === 'full' && options.find((o) => o.kind?.startsWith('allow'))
      const no = options.find((o) => o.kind?.startsWith('reject'))
      if (!yes) parser.refused(m.params?.toolCall)
      write({ id: m.id, result: { outcome: yes || no ? { outcome: 'selected', optionId: (yes || no)!.optionId } : { outcome: 'cancelled' } } })
      return
    }
    // The client offers no files or terminal of its own, so any other request is turned down.
    if (m.id != null && m.method) write({ id: m.id, error: { code: -32601, message: `${m.method} is not offered` } })
  })

  const done = (async () => {
    const init = await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'lunchbox', version: '1' } })
    if (init.error) throw new Error(init.error.message)
    const servers = t.hands ? [{ type: 'http', name: 'lunchbox', url: t.hands, headers: [] }] : []
    let opened: Rpc | null = null
    let resumed = false
    if (t.session) {
      opened = await call('session/resume', { sessionId: t.session, cwd: t.cwd, mcpServers: servers })
      resumed = !opened.error
      if (resumed) session = t.session
    }
    if (!resumed) {
      opened = await call('session/new', { cwd: t.cwd, mcpServers: servers })
      // An agy too old for the room's tools still answers without them.
      if (opened.error && servers.length) opened = await call('session/new', { cwd: t.cwd, mcpServers: [] })
      if (opened.error) throw new Error(opened.error.message)
      session = opened.result?.sessionId
    }
    parser.turn.session = session
    const available: string[] = (opened?.result?.models?.availableModels ?? []).map((m: { modelId: string }) => m.modelId)
    const id = modelId(available, t.model, t.effort)
    if (id) {
      const set = await call('session/set_model', { sessionId: session, modelId: id })
      if (set.error) throw new Error(set.error.message)
      parser.turn.model = id
    } else {
      parser.turn.model = opened?.result?.models?.currentModelId
    }
    const mode = MODE[t.access](t.allow)
    await call('session/set_mode', { sessionId: session, modeId: mode })
    const r = await call('session/prompt', { sessionId: session, prompt: [{ type: 'text', text: resumed ? t.prompt : t.full }] })
    if (r.error) throw new Error(r.error.message)
    parser.done(r.result)
    if (r.result?.stopReason === 'cancelled') parser.turn.error ??= 'Stopped'
  })()
    .catch((e: Error) => {
      // agy asks its client to authenticate when nobody has signed in to it on this computer yet.
      parser.turn.error ??= /auth|sign.?in|log.?in|credential/i.test(e.message) && !/quota|limit/i.test(e.message)
        ? t.keyed ? `Antigravity could not use its Gemini API key, which you can change under Antigravity in Agents: ${e.message}` : 'Antigravity is not signed in'
        : e.message
    })
    .then(async () => {
      if (!closed) stop(proc)
      await Promise.race([ended, new Promise((ok) => setTimeout(ok, 2000))])
      return { turn: parser.turn, stderr }
    })

  return {
    done,
    child: proc,
    // ACP's own cancel first, so agy ends the turn cleanly; the process goes either way.
    cancel() {
      if (session) write({ method: 'session/cancel', params: { sessionId: session } })
      setTimeout(() => { if (!closed) stop(proc) }, 1500)
    },
  }
}
