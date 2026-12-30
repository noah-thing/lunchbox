import { closeSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlanLimits, PlanWindow, Usage } from '../shared/types'
import type { Store } from './store'
import { env, launch, stop, which } from './system'
import { planWindows } from './agents/parse'
import { snapshots, tallied, update, used as usedSince, type Tally } from './tally'

// Plan limits as each tool reports them: how much of the five hour window and the week is used,
// and when each resets. Lunchbox never uses a login itself. It reads what the tools write down, or
// asks the tool, which asks its own provider. Providers report percentages, not token totals, so
// the total per window is measured: Lunchbox counts the tokens its own turns use while the
// percentage climbs.

const HOUR = 3600e3
const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), '.codex')
const grokHome = () => process.env.GROK_HOME ?? join(homedir(), '.grok')
const read = (p: string) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
const json = <T>(p: string): T | null => { try { return JSON.parse(read(p)) as T } catch { return null } }

// The tools have to look a reading up, so they are asked this often at most, and sooner only after
// a turn of their own or when the person asks.
const EVERY = 15 * 60e3
const SOON = 2 * 60e3
// next is when the first window in the answer resets, which makes the answer old before its time.
const asked = new Map<string, { at: number; next: number; plan: Promise<PlanLimits | null> }>()
// who is the account signed in, since another one can sign in to the same folder.
async function ask(dir: string, who: string | undefined, gap: number, how: () => Promise<PlanLimits | null>) {
  const key = `${dir}\n${who ?? ''}`
  let q = asked.get(key)
  if (!q || Date.now() - q.at >= gap || Date.now() > q.next) {
    const before = q?.plan
    const now = { at: Date.now(), next: Infinity, plan: how().catch(() => null).then(async (p) => p ?? (await before) ?? null) }
    asked.set(key, (q = now))
    now.plan.then((p) => { now.next = Math.min(...(p?.windows ?? []).map((w) => w.resets ?? 0).filter((t) => t > now.at)) })
  }
  const plan = await q.plan
  return plan && { ...plan, windows: current(plan.windows) }
}
// A window that has reset since it was read says nothing about now.
const current = (windows: PlanWindow[]) => windows.filter((w) => !w.resets || w.resets > Date.now())

// One question to a tool that answers other programs over its standard input and output.
async function rpc(bin: string, args: string[], vars: Record<string, string>, unset: string[], hello: object, method: string, params?: object, ready?: string): Promise<any> {
  const path = await which(bin)
  if (!path) return null
  const e: NodeJS.ProcessEnv = await env(vars)
  for (const k of unset) delete e[k]
  return new Promise((done) => {
    const child = launch(path, args, { env: e, cwd: tmpdir(), stdio: ['pipe', 'pipe', 'ignore'] })
    let over = false
    const end = (v: unknown) => { if (over) return; over = true; clearTimeout(timer); done(v); stop(child) }
    const timer = setTimeout(() => end(null), 20000)
    const send = (o: object) => child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')
    child.stdin?.on('error', () => {})
    child.on('error', () => end(null))
    child.on('close', () => end(null))
    let buf = ''
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      buf += d
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        let m: { id?: number; result?: unknown; error?: unknown } | null = null
        try { m = JSON.parse(buf.slice(0, i)) } catch {}
        if (m?.id === 1 && m.result) {
          if (ready) send({ method: ready })
          send({ id: 2, method, params })
        } else if (m?.id === 1 || m?.id === 2) end(m.result ?? null)
      }
    })
    send({ id: 1, method: 'initialize', params: hello })
  })
}
// Who is asking, said plainly.
export const me = { name: 'lunchbox', title: 'Lunchbox', version: '0' }

const span = (seconds: number) => (seconds >= 6 * 86400 ? 'Week' : seconds >= 86400 ? `${Math.round(seconds / 86400)} days` : `${Math.round(seconds / 3600)} hours`)

// Claude's windows as Lunchbox last saw them in a turn, per config folder ('' for the person's own).
const seen = new Map<string, { at: number; windows: PlanWindow[] }>()
export function observe(dir: string | undefined, windows: PlanWindow[]) {
  seen.set(dir ?? '', { at: Date.now(), windows })
}

const planOf = (tier: string, kind?: string) => (/max_20x/.test(tier) ? 'Max 20x' : /max_5x/.test(tier) ? 'Max 5x' : kind ? kind.replace(/^\w/, (c) => c.toUpperCase()) : undefined)

// Anthropic does not let other apps use a Claude login, so Lunchbox never reads it. Claude Code
// reports the plan's windows in every turn Lunchbox runs, and keeps the last ones it fetched in its
// own settings file; the newer of the two is shown, marked as old when it is.
function claude(dir?: string): PlanLimits {
  const conf = json<{ cachedUsageUtilization?: { fetchedAtMs?: number; utilization?: Record<string, never> }; oauthAccount?: { organizationRateLimitTier?: string; billingType?: string } }>(
    dir ? join(dir, '.claude.json') : process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json'))
  const plan = planOf(String(conf?.oauthAccount?.organizationRateLimitTier ?? ''))
  const cached = conf?.cachedUsageUtilization
  const fromFile = cached?.fetchedAtMs ? { at: cached.fetchedAtMs, windows: planWindows(cached.utilization, true) ?? [] } : null
  const mine = seen.get(dir ?? '')
  const best = [mine, fromFile].filter((x): x is { at: number; windows: PlanWindow[] } => !!x && x.windows.length > 0).sort((a, b) => b.at - a.at)[0]
  if (!best) return { agent: 'claude', plan, windows: [], at: Date.now(), error: conf?.oauthAccount ? 'Shows after Claude’s next turn' : 'Not signed in to a Claude plan' }
  const windows = current(best.windows)
  if (!windows.length) return { agent: 'claude', plan, windows: [], at: Date.now(), error: 'Shows after Claude’s next turn' }
  return { agent: 'claude', plan, windows, at: best.at, stale: Date.now() - best.at > 15 * 60e3 }
}

type CodexWindow = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null }
async function codex(home?: string, gap = EVERY): Promise<PlanLimits> {
  const dir = home ?? codexHome()
  const tokens = json<{ tokens?: { access_token?: string; account_id?: string } }>(join(dir, 'auth.json'))?.tokens
  if (!tokens?.access_token) return { agent: 'codex', windows: [], at: Date.now(), error: 'Signed in with an API key, which is billed per token and has no plan window' }
  const logged = fromLogs(dir)
  // A turn of its own a moment ago says as much as asking would.
  if (logged && Date.now() - logged.at < gap) return logged
  const told = await ask(dir, tokens.account_id, gap, async () => {
    const r = (await rpc('codex', ['app-server'], home ? { CODEX_HOME: home } : {}, home ? ['OPENAI_API_KEY', 'CODEX_API_KEY'] : [], { clientInfo: me }, 'account/rateLimits/read', { excludeResetCreditDetails: true }, 'initialized'))?.rateLimits
    if (!r) return null
    const windows = [r.primary, r.secondary].filter((w: CodexWindow | null): w is CodexWindow => !!w?.windowDurationMins).map((w) => ({
      id: w.windowDurationMins! >= 6 * 1440 ? 'week' : '5h', label: span(w.windowDurationMins! * 60), used: w.usedPercent / 100, resets: w.resetsAt ? w.resetsAt * 1000 : undefined,
    }))
    return { agent: 'codex', plan: cap(r.planType), windows, at: Date.now(), reached: !!r.rateLimitReachedType }
  })
  const best = [logged, told].filter((x): x is PlanLimits => !!x?.windows.length).sort((a, b) => b.at - a.at)[0]
  return best ? { ...best, stale: Date.now() - best.at > 2 * EVERY } : { agent: 'codex', windows: [], at: Date.now(), error: 'Shows after Codex’s next turn' }
}
const cap = (s: unknown) => (s ? String(s).replace(/^\w/, (c) => c.toUpperCase()) : undefined)

// Codex writes its limits into every session log, so the newest one tells without asking anyone.
// Logs do not say whose they are, so those from before the login last changed are left alone.
function fromLogs(home: string): PlanLimits | null {
  const root = join(home, 'sessions')
  let since = 0
  try { since = statSync(join(home, 'auth.json')).mtimeMs } catch {}
  const files: { path: string; at: number }[] = []
  const walk = (dir: string, depth: number) => {
    for (const name of (() => { try { return readdirSync(dir) } catch { return [] } })()) {
      const p = join(dir, name)
      if (depth < 3) walk(p, depth + 1)
      else if (name.endsWith('.jsonl')) try { files.push({ path: p, at: statSync(p).mtimeMs }) } catch {}
    }
  }
  walk(root, 0)
  for (const f of files.filter((x) => x.at > since).sort((a, b) => b.at - a.at).slice(0, 5)) {
    // Some calls are logged with a limit of another kind, or with none.
    const line = tail(f.path).split('\n').reverse().find((l) => l.includes('"rate_limits"') && l.includes('"used_percent"') && !/"limit_id":\s*"(?!codex")/.test(l) && l.endsWith('}'))
    if (!line) continue
    const o = (() => { try { return JSON.parse(line) } catch { return null } })()
    const r = o?.payload?.rate_limits
    if (!r) continue
    const w = (x: { used_percent: number; window_minutes: number; resets_at: number } | undefined, id: string): PlanWindow | null =>
      x ? { id, label: span(x.window_minutes * 60), used: x.used_percent / 100, resets: x.resets_at * 1000 } : null
    const at = Date.parse(o.timestamp) || f.at
    const windows = current([w(r.primary, '5h'), w(r.secondary, 'week')].filter((x): x is PlanWindow => !!x))
    if (windows.length && at > since) return { agent: 'codex', plan: cap(r.plan_type), windows, at }
  }
  return null
}

// Session logs grow to many megabytes, and the last reading is at the end.
function tail(path: string, most = 512 * 1024) {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const b = Buffer.alloc(Math.min(size, most))
    readSync(fd, b, 0, b.length, size - b.length)
    return b.toString('utf8')
  } catch { return '' } finally { if (fd !== undefined) closeSync(fd) }
}

// Grok Build bills from one weekly credit pool shared with Grok's other products.
async function grok(home?: string, gap = EVERY): Promise<PlanLimits> {
  const dir = home ?? grokHome()
  const [who, login] = Object.entries(json<Record<string, { key?: string }>>(join(dir, 'auth.json')) ?? {})[0] ?? []
  if (!login?.key) return { agent: 'grok', windows: [], at: Date.now(), error: 'Not signed in to Grok' }
  const told = await ask(dir, who, gap, async () => {
    const b = await rpc('grok', ['agent', 'stdio'], home ? { GROK_HOME: home } : {}, home ? ['XAI_API_KEY', 'GROK_API_KEY'] : [], { protocolVersion: 1, clientCapabilities: {}, clientInfo: me }, '_x.ai/billing', {})
    const c = b?.config
    if (!c) return null
    const build = (c.productUsage ?? []).find((p: { product?: string }) => p.product === 'GrokBuild')
    const period = c.currentPeriod ?? {}
    const label = String(period.type ?? '').includes('MONTH') ? 'Month' : 'Week'
    return {
      agent: 'grok', at: Date.now(), plan: b.subscription_tier ? String(b.subscription_tier) : undefined,
      windows: [{ id: label.toLowerCase(), label, used: (c.creditUsagePercent ?? 0) / 100, resets: period.end ? Date.parse(period.end) : undefined, share: build ? build.usagePercent / 100 : undefined, start: period.start ? Date.parse(period.start) : undefined }],
    }
  })
  return told?.windows.length ? { ...told, stale: Date.now() - told.at > 2 * EVERY } : { agent: 'grok', windows: [], at: Date.now(), error: 'Grok Build did not answer. If this stays, update it with grok update' }
}

const READERS: Record<string, (gap?: number) => PlanLimits | Promise<PlanLimits>> = { claude: () => claude(), codex: (gap) => codex(undefined, gap), grok: (gap) => grok(undefined, gap) }

// The plan of one stacked account, read from its own login folder.
export async function accountLimits(agent: string, home: string) {
  return agent === 'claude' ? claude(home) : agent === 'codex' ? codex(home) : agent === 'grok' ? grok(home) : null
}

// What the router weighs: the window closest to full, and when it resets.
// A window for another model than the one the agent runs does not hold it back.
export function pressure(l: PlanLimits | null, model = '') {
  const w = l?.windows.filter((x) => x.unit !== 'requests' && (!modelOf(x) || model.toLowerCase().includes(modelOf(x)!))).sort((a, b) => b.used - a.used)[0]
  return w ? { used: w.used, resets: w.resets, plan: l!.plan } : { plan: l?.plan }
}

const DAY = 86400e3
const LENGTH: Record<string, number> = { '5h': 5 * HOUR, day: DAY, week: 7 * DAY, month: 30 * DAY }

// Plans are spent in cost, not raw tokens: Claude in dollars at list price, Codex in credits at
// OpenAI's published rates, Grok in the exact cost it logs per turn. A window's size is the cost
// spent between two readings divided by how far the provider's percentage moved, measured per
// window. Use of the same plan elsewhere (another computer, the web app) moves the percentage
// with no cost in this computer's logs, so it can only make a window look smaller. The estimate
// shown is therefore the upper part of the last month's measurements, not their average.
export type Reading = { at: number; pct: number; units: number; start: number }

export function windowSize(readings: Reading[], minMove: number) {
  const byWindow = new Map<number, Reading[]>()
  for (const r of readings) (byWindow.get(r.start) ?? byWindow.set(r.start, []).get(r.start)!).push(r)
  const sizes: number[] = []
  for (const rs of byWindow.values()) {
    rs.sort((a, b) => a.at - b.at)
    const first = rs[0], last = rs[rs.length - 1]
    const candidates = [
      last.pct - first.pct >= minMove ? ((last.units - first.units) / (last.pct - first.pct)) * 100 : 0,
      last.pct >= minMove ? (last.units / last.pct) * 100 : 0,
    ].filter((x) => x > 0 && Number.isFinite(x))
    if (candidates.length) sizes.push(Math.max(...candidates))
  }
  if (!sizes.length) return undefined
  sizes.sort((a, b) => a - b)
  return sizes[Math.floor(0.8 * (sizes.length - 1))]
}

// windowSize only compares the first and last reading of each window, so those are all that is kept.
export function keepReading(list: Reading[], r: Reading, now = Date.now()) {
  const ends = new Map<number, [Reading, Reading]>()
  for (const x of [...list, r]) {
    if (now - x.at >= 30 * DAY) continue
    const e = ends.get(x.start)
    if (!e) ends.set(x.start, [x, x])
    else ends.set(x.start, [x.at < e[0].at ? x : e[0], x.at >= e[1].at ? x : e[1]])
  }
  return [...ends.values()].flatMap(([a, b]) => (a === b ? [a] : [a, b])).sort((a, b) => a.at - b.at)
}

// A window for one model only (Week, Opus) has an id like week-opus. Claude's logs are tallied
// for all models together, so such a window can neither be sized from them nor take the whole
// agent out: it only stops the agent when that model is the one it runs.
const modelOf = (w: PlanWindow) => /^\w+-(\w+)$/.exec(w.id)?.[1]

export function fullWindows(l: PlanLimits, model = '', now = Date.now()) {
  return l.windows.filter((w) => {
    const only = modelOf(w)
    return (!only || model.toLowerCase().includes(only)) && w.used >= 0.995 && !!w.resets && w.resets > now
  })
}

// When no window has moved far enough yet, the current one still gives a first, rougher size.
export function roughSize(units: number, pct: number) {
  return pct > 0 && units > 0 ? (units / pct) * 100 : undefined
}

// Grok rewrites a small usage file per session rather than appending, so it is summed directly.
// It logs the exact cost of every turn in ticks, ten billion to the dollar.
function grokUsage(from: number, to = Date.now()) {
  const root = join(grokHome(), 'sessions')
  const out = { units: 0, fresh: 0 }
  const walk = (dir: string, depth: number) => {
    for (const name of (() => { try { return readdirSync(dir) } catch { return [] } })()) {
      const p = join(dir, name)
      if (depth < 2) { walk(p, depth + 1); continue }
      if (name !== 'usage.json') continue
      try { if (statSync(p).mtimeMs < from) continue } catch { continue }
      for (const t of json<{ turns?: { endedAt?: string; inputTokens?: number; cachedReadTokens?: number; outputTokens?: number; costUsdTicks?: number }[] }>(p)?.turns ?? []) {
        const at = t.endedAt ? Date.parse(t.endedAt) : 0
        if (at < from || at > to) continue
        out.units += (t.costUsdTicks ?? 0) / 1e10
        out.fresh += Math.max(0, (t.inputTokens ?? 0) - (t.cachedReadTokens ?? 0)) + (t.outputTokens ?? 0)
      }
    }
  }
  walk(root, 0)
  return out
}

export class Limits {
  private now: Record<string, PlanLimits> = {}
  private timer: NodeJS.Timeout | null = null
  private soon = new Map<string, NodeJS.Timeout>()
  private tallies: Record<string, Tally> = {}
  private busy = false
  private saved = 0

  // out says until when an agent whose own plan is full cannot work: 0 when it has another account
  // that can.
  constructor(private store: Store, private emit: (l: Record<string, PlanLimits>) => void, private present: () => string[], private out: (id: string, until: number) => number = (_id, until) => until) {
    // Tallies from before cost was counted are read again from the start.
    for (const id of ['claude', 'codex']) {
      const t = json<Tally & { v?: number }>(join(store.dir, `tally-${id}.json`))
      this.tallies[id] = t?.v === 2 ? t : { v: 2, files: {} }
    }
  }

  start() {
    this.poll()
    // This reads files on this computer. What has to be asked for waits its own turn, see EVERY.
    this.timer = setInterval(() => this.poll(), 90e3)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.store.saveState()
  }

  get() { return this.now }

  async poll(only?: string, gap?: number) {
    // Test runs use stand-in agents and must never read, or be gated by, the real plans on this computer.
    if (this.store.settings.planLimits === false || process.env.LB_PLAN_LIMITS === 'off' || this.busy) return
    this.busy = true
    try {
      const ids = (only ? [only] : this.present()).filter((id) => READERS[id])
      let gated = false
      await Promise.all(ids.map(async (id) => {
        let l: PlanLimits
        try { l = await READERS[id](gap) } catch { return }
        // A refused or failed read keeps the last good numbers for half an hour, marked with their time.
        const prev = this.now[id]
        if (!l.windows.length && prev?.windows.length && Date.now() - prev.at < 30 * 60e3) l = { ...prev, stale: true }
        // Sizing a window writes a file; a full disk must not cost every agent its reading.
        await this.measure(id, l).catch(() => {})
        this.now[id] = l
        if (this.gate(id, l)) gated = true
      }))
      // A change to who is out is saved at once; new readings can wait, losing a few costs little.
      if (gated || Date.now() - this.saved > 15 * 60e3) {
        this.store.saveState()
        this.saved = Date.now()
      }
      this.emit(this.now)
    } finally {
      this.busy = false
    }
  }

  private async measure(id: string, l: PlanLimits) {
    const timed = l.windows.filter((w) => w.unit !== 'requests' && !modelOf(w))
    if (!timed.length) return
    const from = (w: PlanWindow) => w.start ?? (w.resets ? w.resets - (LENGTH[w.id] ?? 7 * DAY) : Date.now() - (LENGTH[w.id] ?? 7 * DAY))
    const tally = this.tallies[id]
    if (tallied(id)) {
      await update(id, tally, Math.min(Date.now() - 30 * DAY, ...timed.map(from)))
      writeFileSync(join(this.store.dir, `tally-${id}.json`), JSON.stringify(tally))
    }
    const spent = (start: number, to = Date.now()) => (id === 'grok' ? grokUsage(start, to) : tallied(id) ? usedSince(tally, start, to) : { units: 0, fresh: 0 })
    const keep = (key: string, r: Reading) => {
      this.store.calib[key] = keepReading((this.store.calib[key] ?? []).filter((x) => 'start' in x) as Reading[], r)
    }
    // Codex logs the plan's own percentage with every call, so its past windows are readings too.
    if (tallied(id)) for (const s of snapshots(tally)) keep(`${id}:${s.id}`, { at: s.at, pct: s.used * 100, units: spent(s.start, s.at).units, start: s.start })
    const week = spent(Date.now() - 7 * DAY)
    const perUnit = week.units > 0 ? week.fresh / week.units : 0
    for (const w of timed) {
      const key = `${id}:${w.id}`
      const pct = (w.share ?? w.used) * 100
      // A reading is paired with the tokens spent up to when it was taken, not up to now.
      const now = spent(from(w), l.at)
      keep(key, { at: l.at, pct, units: now.units, start: from(w) })
      const units = windowSize(this.store.calib[key] as Reading[], w.id === '5h' ? 8 : 4) ?? roughSize(now.units, pct)
      w.allowance = units
      w.currency = id === 'codex' ? 'credits' : 'usd'
      w.total = units && perUnit ? Math.round(units * perUnit) : undefined
      w.unit = 'tokens'
    }
  }

  // After an agent's turn the provider's numbers have moved; look again shortly.
  turned(agent: string, _u: Usage) {
    if (!READERS[agent]) return
    clearTimeout(this.soon.get(agent))
    this.soon.set(agent, setTimeout(() => this.poll(agent, SOON), 4000))
  }

  // A full window takes the agent out of rotation until it resets, the same way a hit limit does.
  // Returns whether that changed.
  private gate(id: string, l: PlanLimits) {
    const full = fullWindows(l, this.store.settings.models[id])
    const spent = this.store.spent[id]
    if (full.length || l.reached) {
      const until = this.out(id, full.length ? Math.max(...full.map((w) => w.resets!)) : Date.now() + HOUR)
      if (until) {
        this.store.spent[id] = { until, reason: 'plan limit reached' }
        return spent?.until !== until || spent.reason !== 'plan limit reached'
      }
      if (spent) delete this.store.spent[id]
      return !!spent
    }
    if (spent?.reason === 'plan limit reached' && l.windows.length && !l.error) {
      delete this.store.spent[id]
      return true
    }
    return false
  }
}
