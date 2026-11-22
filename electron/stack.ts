import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { Account, Stack, StackMode } from '../shared/types'
import type { Cipher } from './store'
import { capture, env, launch, stop, which } from './system'

// A stack is several accounts behind one agent: keys for an API, or signed in logins for a command
// line agent, each login in a folder of its own. Every turn takes a seat on one of them. An
// account the person picked comes first while it can work. After that the stack's style decides:
// - auto: the account a room's session and cache live on, while it has room; else the idlest, so
//   turns at the same time land on different accounts; among equals, the one with the most
//   allowance left per hour before its window resets, since that allowance is lost first;
// - order: the first account in the list that can work, the rest kept for when it cannot;
// - even: the account used least, so all of them drain together.
// An account that hits its limit cools until it resets and the turn moves to the next one; the
// agent only counts as out when every account is.

// unset names variables that would sign the tool in as someone else, cleared for a second login.
export type Seat = { stack: string; id: string; label: string; key?: string; env?: Record<string, string>; unset?: string[] }

// vars is a connector's own settings for the account, sealed like a key.
type Saved = { id: string; label: string; key?: string; home?: string; vars?: string; only?: string[]; off?: boolean; added: number }
// who is the name the person knows the account by; ident is what tells two accounts apart, a
// ChatGPT workspace or a Claude organization, since one email can hold a personal and a work one.
type Live = { busy: number; turns: number; last: number; cooling?: number; broken?: string; used?: number; resets?: number; plan?: string; tier?: string; who?: string; ident?: string; org?: string; signedIn?: boolean }

// Command line agents that keep a login per folder. Only what makes the tool feel like the
// person's own is shared into a new account's folder; logins, sessions and history are not.
export const LOGINS: Record<string, { name: string; bin: string; home: string; base: () => string; login: string[]; status: string[]; share: string[]; unset: string[] }> = {
  codex: {
    name: 'Codex', bin: 'codex', home: 'CODEX_HOME', base: () => process.env.CODEX_HOME || join(homedir(), '.codex'),
    login: ['login'], status: ['login', 'status'], share: ['config.toml', 'AGENTS.md', 'prompts', 'skills', 'rules', 'hooks.json', '.hook-trust', 'plugins', 'memories'], unset: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  },
  grok: {
    name: 'Grok Build', bin: 'grok', home: 'GROK_HOME', base: () => process.env.GROK_HOME || join(homedir(), '.grok'),
    login: ['login', '--oauth'], status: ['models'], share: ['config.toml', 'hooks', 'hooks-paths', 'installed-plugins', 'trusted_folders.toml', 'sandbox.toml', 'marketplace-cache'], unset: ['XAI_API_KEY', 'GROK_API_KEY'],
  },
  claude: {
    name: 'Claude Code', bin: 'claude', home: 'CLAUDE_CONFIG_DIR', base: () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
    login: ['auth', 'login'], status: ['auth', 'status', '--json'], share: ['settings.json', 'settings.local.json', 'CLAUDE.md', 'skills', 'commands', 'agents', 'plugins', 'hooks', 'output-styles', 'themes', 'keybindings.json'], unset: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  },
}

const uid = () => randomUUID().replace(/-/g, '').slice(0, 10)
const HOUR = 3600e3
const inside = (folder: string, root: string) => {
  const f = resolve(folder) + sep
  return f.startsWith(resolve(root.replace(/^~(?=$|[\\/])/, homedir())) + sep)
}

// How much a seat is worth taking now: unused allowance per hour left in its window. A window
// almost full is worth nothing, and one with no reading counts as neither.
export function urgency(used: number | undefined, resets: number | undefined, now = Date.now()) {
  if (used === undefined) return 0
  if (used >= 0.97) return -1
  if (!resets) return 1 - used
  return (1 - used) / Math.max(0.25, (resets - now) / HOUR)
}

export class Stacks {
  private saved: Record<string, Saved[]>
  // Names given to each stack's main account.
  private names: Record<string, string>
  private rules: Record<string, { mode?: StackMode; prefer?: string; order?: string[] }>
  private live = new Map<string, Live>()
  private signing = new Map<string, { id: string; url?: string; code?: boolean; error?: string; child?: ReturnType<typeof launch> }>()
  private file: string

  constructor(private dir: string, private cipher: Cipher, private mainKey: (name: string) => string, private changed: () => void = () => {}) {
    this.file = join(dir, 'stacks.json')
    let raw: { stacks?: Record<string, Saved[]>; names?: Record<string, string>; rules?: Stacks['rules'] } = {}
    try { raw = JSON.parse(readFileSync(this.file, 'utf8')) } catch {}
    this.saved = raw.stacks ?? {}
    this.names = raw.names ?? {}
    this.rules = raw.rules ?? {}
  }

  private save() {
    writeFileSync(this.file, JSON.stringify({ stacks: this.saved, names: this.names, rules: this.rules }, null, 1), { mode: 0o600 })
    this.changed()
  }

  private state(stack: string, id: string) {
    const k = `${stack}/${id}`
    let s = this.live.get(k)
    if (!s) this.live.set(k, (s = { busy: 0, turns: 0, last: 0 }))
    return s
  }

  // Every account in a stack, the one Lunchbox already had first. A key stack has that one only
  // while the key is saved; a login stack always has the tool's own login.
  seats(stack: string, all = false): (Seat & { saved?: Saved })[] {
    const [kind, name] = stack.split(':')
    const label = this.names[stack] || 'Main'
    const main: (Seat & { saved?: Saved })[] = kind === 'key' ? (this.mainKey(name) ? [{ stack, id: 'main', label, key: this.mainKey(name) }] : []) : [{ stack, id: 'main', label }]
    const extra = (this.saved[stack] ?? []).filter((s) => all || !s.off).map((s) => {
      let key: string | undefined
      let vars: Record<string, string> | undefined
      if (s.key) try { key = this.cipher.open(s.key) } catch {}
      if (s.vars) try { vars = JSON.parse(this.cipher.open(s.vars)) } catch {}
      const login = s.home && kind === 'login' ? LOGINS[name] : undefined
      return { stack, id: s.id, label: s.label, key, env: login ? { [login.home]: s.home! } : vars, unset: login?.unset, saved: s }
    })
    const order = this.rules[stack]?.order ?? []
    const at = (id: string) => { const i = order.indexOf(id); return i < 0 ? order.length : i }
    return [...main, ...extra].map((s, i) => ({ s, i })).sort((x, y) => at(x.s.id) - at(y.s.id) || x.i - y.i).map((x) => x.s)
  }

  size(stack: string | null) {
    return stack ? this.seats(stack).length : 0
  }

  // The seat for a turn. folder decides which accounts may take it; sticky is the account the
  // room's session already lives on.
  pick(stack: string | null, sticky?: string, folder?: string, now = Date.now()): Seat | null {
    if (!stack) return null
    let list = this.seats(stack)
    if (list.length < 2) return list[0] ?? null
    const own = folder ? list.filter((s) => s.saved?.only?.some((r) => inside(folder, r))) : []
    list = own.length ? own : list.filter((s) => !s.saved?.only?.length)
    const ok = list.filter((s) => { const st = this.state(stack, s.id); return !st.broken && !(st.cooling && st.cooling > now) })
    if (!ok.length) return null
    const rule = this.rules[stack] ?? {}
    // A preference is where turns go first, never the only place they can go.
    const chosen = rule.prefer && ok.find((s) => s.id === rule.prefer)
    if (chosen) return chosen
    if (rule.mode === 'order') return ok[0]
    const keep = sticky ? ok.find((s) => s.id === sticky) : undefined
    if (rule.mode === 'even') {
      // How much of each account is used: its plan's own reading, else its share of the turns.
      const total = ok.reduce((n, s) => n + this.state(stack, s.id).turns, 0) || 1
      const load = (s: Seat) => { const st = this.state(stack, s.id); return st.used ?? st.turns / total }
      const least = Math.min(...ok.map(load))
      // A room stays put unless its account has pulled clearly ahead, so the cache is not thrown away for a few percent.
      if (keep && load(keep) <= least + 0.1) return keep
      return ok.sort((a, b) => load(a) - load(b) || this.state(stack, a.id).busy - this.state(stack, b.id).busy || this.state(stack, a.id).last - this.state(stack, b.id).last)[0]
    }
    if (keep && urgency(this.state(stack, keep.id).used, undefined) >= 0) return keep
    const score = (s: Seat) => { const st = this.state(stack, s.id); return [st.busy, -urgency(st.used, st.resets, now), st.last] }
    return ok.sort((a, b) => { const x = score(a), y = score(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] })[0]
  }

  // How the stack picks, and the account to try first ('' for none).
  setRule(stack: string, change: { mode?: StackMode; prefer?: string }) {
    const rule = (this.rules[stack] ??= {})
    if (change.mode !== undefined) rule.mode = change.mode
    if (change.prefer !== undefined) rule.prefer = change.prefer || undefined
    this.save()
  }

  // Moves an account one place up or down the list, the order In order follows.
  move(stack: string, id: string, by: -1 | 1) {
    const ids = this.seats(stack, true).map((s) => s.id)
    const i = ids.indexOf(id)
    const j = i + by
    if (i < 0 || j < 0 || j >= ids.length) return
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
    ;(this.rules[stack] ??= {}).order = ids
    this.save()
  }

  begin(seat: Seat | null) {
    if (!seat) return
    const st = this.state(seat.stack, seat.id)
    st.busy++
    st.turns++
    st.last = Date.now()
  }

  end(seat: Seat | null, ok = true) {
    if (!seat) return
    const st = this.state(seat.stack, seat.id)
    st.busy = Math.max(0, st.busy - 1)
    if (ok) { delete st.broken; if (st.cooling && st.cooling <= Date.now()) delete st.cooling }
  }

  // An account at its limit rests until it resets. True when another account can carry on.
  cool(seat: Seat | null, until: number, folder?: string) {
    if (!seat) return false
    this.state(seat.stack, seat.id).cooling = until
    this.changed()
    return !!this.pick(seat.stack, undefined, folder)
  }

  // A key that is refused or a login that has lapsed stays out until it is fixed or checked.
  broke(seat: Seat | null, why: string, folder?: string) {
    if (!seat || this.size(seat.stack) < 2) return false
    this.state(seat.stack, seat.id).broken = why
    this.changed()
    return !!this.pick(seat.stack, undefined, folder)
  }

  // When a stack whose every account is out has its first one back.
  back(stack: string | null) {
    if (!stack) return 0
    const times = this.seats(stack).map((s) => this.state(stack, s.id).cooling ?? 0).filter((t) => t > Date.now())
    return times.length ? Math.min(...times) : 0
  }

  // The organization each key bills to, asked once per key while the app runs. Providers set
  // rate limits per organization, so a second key there adds no room.
  private asked = new Set<string>()
  async orgs(stack: string) {
    const [kind, name] = stack.split(':')
    if (kind !== 'key' || !ORG[name]) return
    await Promise.all(this.seats(stack, true).filter((s) => s.key && !this.asked.has(`${stack}/${s.id}`)).map(async (s) => {
      this.asked.add(`${stack}/${s.id}`)
      const org = await orgOf(name, s.key!)
      if (org) this.state(stack, s.id).org = org
    }))
    this.changed()
  }

  note(stack: string, id: string, r: { used?: number; resets?: number; plan?: string; who?: string }) {
    Object.assign(this.state(stack, id), r)
  }

  view(stack: string, name: string, agent?: string): Stack {
    const [kind] = stack.split(':') as ['key' | 'login' | 'env']
    const accounts: Account[] = this.seats(stack, true).map((s) => {
      const st = this.state(stack, s.id)
      return {
        id: s.id, label: s.label, kind, only: s.saved?.only, off: s.saved?.off, busy: st.busy, turns: st.turns,
        masked: s.key ? `${s.key.slice(0, 4)}…${s.key.slice(-4)}` : kind === 'env' && s.env ? Object.keys(s.env).join(', ') : undefined, signedIn: kind === 'login' ? st.signedIn : undefined,
        cooling: st.cooling && st.cooling > Date.now() ? st.cooling : undefined, broken: st.broken, used: st.used, resets: st.resets, plan: st.plan ?? st.tier, who: st.who, org: st.org,
      }
    })
    for (const a of accounts) {
      const twin = a.org && accounts.find((b) => b.id !== a.id && b.org === a.org && accounts.indexOf(b) < accounts.indexOf(a))
      if (twin) a.shares = twin.label
    }
    const g = this.signing.get(stack)
    const rule = this.rules[stack] ?? {}
    return {
      id: stack, name, agent, kind, accounts, mode: rule.mode ?? 'auto', prefer: rule.prefer && accounts.some((a) => a.id === rule.prefer) ? rule.prefer : undefined,
      next: accounts.length > 1 ? this.pick(stack)?.id : undefined, signing: g && { id: g.id, url: g.url, code: g.code, error: g.error },
    }
  }

  addKey(stack: string, label: string, key: string) {
    key = key.trim()
    if (!key) throw new Error('Paste the key first')
    const [, name] = stack.split(':')
    const known = [this.mainKey(name), ...this.seats(stack, true).map((s) => s.key)]
    if (known.includes(key)) throw new Error('That key is already in this stack')
    const s: Saved = { id: uid(), label: label.trim() || `Key ${(this.saved[stack]?.length ?? 0) + 2}`, key: this.cipher.seal(key), added: Date.now() }
    ;(this.saved[stack] ??= []).push(s)
    this.save()
    return s.id
  }

  // An account for a connector of the person's own: the settings that tell their tool which
  // account to use, one NAME=value a line, sealed on disk.
  addVars(stack: string, label: string, text: string) {
    const vars: Record<string, string> = {}
    for (const line of text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
      const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
      if (!m) throw new Error(`“${line.slice(0, 40)}” is not NAME=value`)
      vars[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
    }
    if (!Object.keys(vars).length) throw new Error('Add at least one NAME=value line')
    const s: Saved = { id: uid(), label: label.trim() || `Account ${(this.saved[stack]?.length ?? 0) + 2}`, vars: this.cipher.seal(JSON.stringify(vars)), added: Date.now() }
    ;(this.saved[stack] ??= []).push(s)
    this.save()
    return s.id
  }

  // A new login gets a folder of its own with the person's settings linked in, then the tool's
  // own sign in runs there and opens the browser.
  async addLogin(agent: string, label: string) {
    const how = LOGINS[agent]
    if (!how) throw new Error('This agent has one login only')
    const stack = `login:${agent}`
    const id = uid()
    const home = join(this.dir, 'accounts', agent, id)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    same(agent, home)
    ;(this.saved[stack] ??= []).push({ id, label: label.trim() || `${how.name} ${(this.saved[stack]?.length ?? 0) + 2}`, home, added: Date.now() })
    this.save()
    await this.signIn(stack, id)
    return id
  }

  async signIn(stack: string, id: string) {
    const [, agent] = stack.split(':')
    const how = LOGINS[agent]
    const s = this.saved[stack]?.find((x) => x.id === id)
    if (!how || !s?.home) throw new Error('That account is not here any more')
    this.signing.get(stack)?.child && stop(this.signing.get(stack)!.child!)
    const path = await which(how.bin)
    if (!path) throw new Error(`${how.name} is not installed on this computer`)
    const child = launch(path, how.login, { env: await env({ [how.home]: s.home }), stdio: ['pipe', 'pipe', 'pipe'] })
    const g: { id: string; url?: string; code?: boolean; error?: string; child?: typeof child } = { id, child }
    this.signing.set(stack, g)
    let out = ''
    const seen = (b: Buffer) => {
      out += b.toString()
      const url = out.match(/https:\/\/\S+/)?.[0]
      if (url && url !== g.url) g.url = url.replace(/[)>.,]+$/, '')
      if (/paste|enter (the )?code|authorization code/i.test(out)) g.code = true
      this.changed()
    }
    child.stdout?.on('data', seen)
    child.stderr?.on('data', seen)
    child.on('close', async (code) => {
      if (this.signing.get(stack) !== g) return
      const fine = await this.check(stack, id)
      if (fine) this.signing.delete(stack)
      else { g.error = code ? out.trim().split('\n').pop()?.slice(0, 200) || 'The sign in did not finish' : 'The sign in did not finish'; delete g.child }
      this.changed()
    })
    this.changed()
  }

  // Some sign ins show a code in the browser to paste back into the tool.
  code(stack: string, text: string) {
    const g = this.signing.get(stack)
    if (!g?.child) throw new Error('No sign in is waiting for a code')
    g.child.stdin?.write(text.trim() + '\n')
  }

  // A sign in given up on leaves no account behind, unless it had signed in before.
  cancel(stack: string) {
    const g = this.signing.get(stack)
    if (g?.child) stop(g.child)
    this.signing.delete(stack)
    if (g && !this.state(stack, g.id).who) this.remove(stack, g.id)
    this.changed()
  }

  // Asks the tool who is signed in to an account folder. The same person twice is refused, since
  // two seats on one account only split the same allowance.
  async check(stack: string, id: string): Promise<boolean> {
    const [, agent] = stack.split(':')
    const how = LOGINS[agent]
    if (!how) return true
    const s = id === 'main' ? undefined : this.saved[stack]?.find((x) => x.id === id)
    if (s?.home) same(agent, s.home)
    const path = await which(how.bin)
    if (!path) return false
    const e: NodeJS.ProcessEnv = await env(s?.home ? { [how.home]: s.home } : {})
    if (s) for (const k of how.unset) delete e[k]
    const out = await capture(path, how.status, 10000, e).catch(() => '')
    const st = this.state(stack, id)
    const who = whoIs(agent, out, s?.home ?? how.base())
    st.signedIn = !!who
    if (who) {
      st.who = who.name
      st.ident = who.id
      st.tier = who.plan
      delete st.broken
      const twin = this.seats(stack, true).find((x) => x.id !== id && !!who.id && this.state(stack, x.id).ident === who.id)
      if (twin && s) {
        st.signedIn = false
        st.broken = `This is the same account as ${twin.label}`
      }
    }
    this.changed()
    return !!st.signedIn
  }

  // Back in the rotation after the person fixed it, or asked to check again.
  clear(stack: string, id: string) {
    const st = this.state(stack, id)
    delete st.broken
    delete st.cooling
    this.changed()
  }

  update(stack: string, id: string, change: { label?: string; only?: string[]; off?: boolean }) {
    if (id === 'main') {
      if (change.label !== undefined) this.names[stack] = change.label.trim()
      this.save()
      return
    }
    const s = this.saved[stack]?.find((x) => x.id === id)
    if (!s) throw new Error('That account is not here any more')
    if (change.label !== undefined) s.label = change.label.trim() || s.label
    if (change.only !== undefined) s.only = change.only.map((f) => f.trim()).filter(Boolean)
    if (change.off !== undefined) s.off = change.off
    this.save()
  }

  remove(stack: string, id: string) {
    const s = this.saved[stack]?.find((x) => x.id === id)
    if (!s) return
    if (this.signing.get(stack)?.id === id) this.cancel(stack)
    this.saved[stack] = this.saved[stack].filter((x) => x.id !== id)
    // The folder held only this account's login and sessions; the linked settings are the person's.
    if (s.home && s.home.startsWith(join(this.dir, 'accounts'))) rmSync(s.home, { recursive: true, force: true })
    this.live.delete(`${stack}/${id}`)
    this.save()
  }

  // Account folders for the limits reader: the stack, the account and where its login lives.
  homes(): { stack: string; id: string; agent: string; home: string }[] {
    return Object.entries(this.saved).flatMap(([stack, list]) => {
      const [kind, agent] = stack.split(':')
      return kind === 'login' ? list.filter((s) => s.home && !s.off).map((s) => ({ stack, id: s.id, agent, home: s.home! })) : []
    })
  }
}

// Makes an account's folder work like the person's own: everything that is settings rather than
// login or history is linked, so a change made later reaches every account, and anything added
// since the last look is linked now. Claude Code keeps MCP servers and each folder's trust in
// the same file as its login, so those fields are copied over instead.
export function same(agent: string, home: string) {
  const how = LOGINS[agent]
  if (!how || !existsSync(home)) return
  for (const name of how.share) {
    const from = join(how.base(), name)
    const to = join(home, name)
    if (existsSync(from) && !existsSync(to)) try { symlinkSync(from, to) } catch {}
  }
  if (agent !== 'claude') return
  const own = join(dirname(how.base()), '.claude.json')
  const mine = join(home, '.claude.json')
  let from: Record<string, any> = {}
  let to: Record<string, any> = {}
  try { from = JSON.parse(readFileSync(process.env.CLAUDE_CONFIG_DIR ? join(how.base(), '.claude.json') : own, 'utf8')) } catch { return }
  try { to = JSON.parse(readFileSync(mine, 'utf8')) } catch {}
  const next = { ...to, hasCompletedOnboarding: true, mcpServers: from.mcpServers ?? {}, projects: { ...(to.projects ?? {}) } }
  for (const [dir, p] of Object.entries<Record<string, unknown>>(from.projects ?? {})) {
    next.projects[dir] = { ...(next.projects[dir] ?? {}), ...Object.fromEntries(PROJECT_KEYS.filter((k) => k in p).map((k) => [k, p[k]])) }
  }
  if (JSON.stringify(next) !== JSON.stringify(to)) writeFileSync(mine, JSON.stringify(next, null, 2), { mode: 0o600 })
}
const PROJECT_KEYS = ['allowedTools', 'mcpServers', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'enabledMcpServers', 'disabledMcpServers', 'hasTrustDialogAccepted', 'hasClaudeMdExternalIncludesApproved', 'mcpContextUris']

// Who a status command says is signed in. Codex only says that someone is, so its own auth file
// names the account.
const ORG: Record<string, { url: string; headers: (key: string) => Record<string, string>; header: string }> = {
  openai: { url: 'https://api.openai.com/v1/models', headers: (k) => ({ authorization: `Bearer ${k}` }), header: 'openai-organization' },
  anthropic: { url: 'https://api.anthropic.com/v1/models?limit=1', headers: (k) => ({ 'x-api-key': k, 'anthropic-version': '2023-06-01' }), header: 'anthropic-organization-id' },
}

export async function orgOf(name: string, key: string): Promise<string | undefined> {
  const o = ORG[name]
  if (!o) return undefined
  try {
    const res = await fetch(o.url, { headers: o.headers(key), signal: AbortSignal.timeout(8000) })
    return res.headers.get(o.header) || undefined
  } catch { return undefined }
}

const cap = (s?: string) => (s ? s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : undefined)

export function whoIs(agent: string, out: string, home: string): { name: string; id?: string; plan?: string } | null {
  if (agent === 'grok') {
    if (!out.trim() || /not authenticated|not signed in|grok login/i.test(out)) return null
    // Its auth file is keyed by issuer and the xAI account, which is what tells two logins apart.
    try {
      const id = Object.keys(JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')))[0]?.split('::')[1]
      return { name: id ? `xAI account ${id.slice(0, 8)}` : 'Signed in', id }
    } catch { return { name: 'Signed in' } }
  }
  if (agent === 'claude') {
    try {
      const o = JSON.parse(out)
      if (!o.loggedIn) return null
      const tier = String(o.planTier ?? '')
      const plan = /max_20x/.test(tier) ? 'Max 20x' : /max_5x/.test(tier) ? 'Max 5x' : cap(o.subscriptionType)
      return { name: o.email ?? o.orgName ?? 'Signed in', id: o.orgId || o.email ? `${o.orgId ?? ''}/${o.email ?? ''}` : undefined, plan }
    } catch { return null }
  }
  if (!/logged in/i.test(out) || /not logged in/i.test(out)) return null
  // Codex: the ChatGPT workspace in its token, since one email can be in a personal and a work one.
  try {
    const auth = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8'))
    if (!auth.tokens?.id_token) return { name: 'API key', id: undefined, plan: 'Pay per token' }
    const claims = JSON.parse(Buffer.from(auth.tokens.id_token.split('.')[1], 'base64url').toString())
    const a = claims['https://api.openai.com/auth'] ?? {}
    return { name: claims.email ?? 'Signed in', id: a.chatgpt_account_id ?? auth.tokens.account_id, plan: cap(a.chatgpt_plan_type) }
  } catch {
    return { name: 'Signed in' }
  }
}
