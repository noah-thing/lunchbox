import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { Account, Login, Stack, StackMode } from '../shared/types'
import { writeJson, type Cipher } from './store'
import { capture, env, isWin, launch, stop, which } from './system'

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
// sealed is set when what was saved for the account cannot be opened any more.
export type Seat = { stack: string; id: string; label: string; key?: string; env?: Record<string, string>; unset?: string[]; sealed?: boolean }

// vars is a connector's own settings for the account, sealed like a key.
type Saved = { id: string; label: string; key?: string; home?: string; vars?: string; only?: string[]; off?: boolean; added: number }
// who is the name the person knows the account by; ident is what tells two accounts apart, a
// ChatGPT workspace or a Claude organization, since one email can hold a personal and a work one.
// since is when the account was last seen to become signed in.
type Live = { busy: number; turns: number; last: number; cooling?: number; full?: boolean; broken?: string; brokenAt?: number; since?: number; used?: number; resets?: number; plan?: string; tier?: string; who?: string; ident?: string; was?: string; org?: string; signedIn?: boolean; checked?: number }

// Command line agents that keep a login per folder. Only what makes the tool feel like the
// person's own is shared into a new account's folder; logins, sessions and history are not.
// single: a tool with one login for the whole computer, which can be signed in to but not stacked.
// online: its status goes to its provider, where the others only look on this computer.
export const LOGINS: Record<string, { name: string; bin: string; home: string; base: () => string; login: string[]; status: string[]; share: string[]; unset: string[]; single?: boolean; alone?: boolean; online?: boolean }> = {
  codex: {
    name: 'Codex', bin: 'codex', home: 'CODEX_HOME', base: () => process.env.CODEX_HOME || join(homedir(), '.codex'),
    login: ['login'], status: ['login', 'status'], share: ['config.toml', 'AGENTS.md', 'prompts', 'skills', 'rules', 'hooks.json', '.hook-trust', 'plugins', 'memories'], unset: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  },
  grok: {
    name: 'Grok Build', bin: 'grok', home: 'GROK_HOME', base: () => process.env.GROK_HOME || join(homedir(), '.grok'),
    login: ['login', '--oauth'], status: ['models'], share: ['config.toml', 'hooks', 'hooks-paths', 'installed-plugins', 'trusted_folders.toml', 'sandbox.toml', 'marketplace-cache'], unset: ['XAI_API_KEY', 'GROK_API_KEY'],
    online: true,
  },
  claude: {
    name: 'Claude Code', bin: 'claude', home: 'CLAUDE_CONFIG_DIR', base: () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
    login: ['auth', 'login'], status: ['auth', 'status', '--json'], share: ['settings.json', 'settings.local.json', 'CLAUDE.md', 'skills', 'commands', 'agents', 'plugins', 'hooks', 'output-styles', 'themes', 'keybindings.json'], unset: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    // It listens for the browser itself. The address it prints is for other computers and ends in a
    // code to paste, and Anthropic does not let other apps handle those.
    alone: true,
  },
  antigravity: {
    name: 'Antigravity', bin: 'agy', home: '', base: () => join(homedir(), '.gemini', 'antigravity-cli'),
    login: ['login'], status: ['login', '--status'], share: [], unset: [], single: true,
  },
}
// A sign in left alone this long is given up on, so its tool does not wait for ever.
const PATIENCE = 10 * 60e3
// How long a refused account rests before the regular look lets the router try it again.
const RETRY = 15 * 60e3

type Signing = { id: string; url?: string; code?: boolean; error?: string; added?: boolean; child?: ReturnType<typeof launch> }

const uid = () => randomUUID().replace(/-/g, '').slice(0, 10)
const HOUR = 3600e3
// A connector's key has a colon in its own name: key:conn:deepseek.
const parts = (stack: string) => { const i = stack.indexOf(':'); return [stack.slice(0, i), stack.slice(i + 1)] }
const inside = (folder: string, root: string) => {
  const f = resolve(folder) + sep
  return f.startsWith(resolve(root.replace(/^~(?=$|[\\/])/, homedir())) + sep)
}

// How much a seat is worth taking now: unused allowance per hour left in its window. A window
// almost full is worth nothing, and one with no reading counts as neither.
export function urgency(used: number | undefined, resets: number | undefined, now = Date.now()) {
  // A reading from before the window reset says nothing about the one running now.
  if (used === undefined || (resets && resets <= now)) return 0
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
  private signing = new Map<string, Signing>()
  private file: string
  // Called when a sign in ends well.
  signed: (stack: string) => void = () => {}

  constructor(private dir: string, private cipher: Cipher, private mainKey: (name: string) => string, private changed: () => void = () => {}) {
    this.file = join(dir, 'stacks.json')
    type Raw = { stacks?: Record<string, Saved[]>; names?: Record<string, string>; rules?: Stacks['rules']; resting?: Record<string, { until: number; full?: boolean }> }
    const read = (file: string): Raw | null => { try { const v = JSON.parse(readFileSync(file, 'utf8')); return v && typeof v === 'object' ? v : null } catch { return null } }
    let raw = read(this.file)
    // A file that does not parse holds sealed keys all the same, so it is kept, and the copy of
    // the last good one is used.
    if (!raw && existsSync(this.file)) {
      try { renameSync(this.file, `${this.file}.damaged`) } catch {}
      raw = read(`${this.file}.bak`)
    }
    this.saved = raw?.stacks ?? {}
    this.names = raw?.names ?? {}
    this.rules = raw?.rules ?? {}
    for (const [k, r] of Object.entries(raw?.resting ?? {})) if (r?.until > Date.now()) this.live.set(k, { busy: 0, turns: 0, last: 0, cooling: r.until, full: r.full })
  }

  private save() {
    const now = Date.now()
    const resting = Object.fromEntries([...this.live].filter(([, st]) => st.cooling && st.cooling > now).map(([k, st]) => [k, { until: st.cooling, full: st.full || undefined }]))
    const all = { stacks: this.saved, names: this.names, rules: this.rules, resting }
    writeJson(this.file, all, 0o600)
    try { writeJson(`${this.file}.bak`, all, 0o600) } catch {}
    this.changed()
  }

  // A key that moved up to be the main one: turns that began on it still end under its old id.
  private moved = new Set<string>()
  private state(stack: string, id: string) {
    const k = `${stack}/${this.moved.has(`${stack}/${id}`) ? 'main' : id}`
    let s = this.live.get(k)
    if (!s) this.live.set(k, (s = { busy: 0, turns: 0, last: 0 }))
    return s
  }

  // Every account in a stack, the one Lunchbox already had first. A key stack has that one only
  // while the key is saved; a login stack always has the tool's own login.
  seats(stack: string, all = false): (Seat & { saved?: Saved })[] {
    const [kind, name] = parts(stack)
    const label = this.names[stack] || 'Main'
    const main: (Seat & { saved?: Saved })[] = kind === 'key' ? (this.mainKey(name) ? [{ stack, id: 'main', label, key: this.mainKey(name) }] : []) : [{ stack, id: 'main', label }]
    const extra = (this.saved[stack] ?? []).filter((s) => all || !s.off).map((s) => {
      let key: string | undefined
      let vars: Record<string, string> | undefined
      if (s.key) try { key = this.cipher.open(s.key) } catch {}
      if (s.vars) try { vars = JSON.parse(this.cipher.open(s.vars)) } catch {}
      const login = s.home && kind === 'login' ? LOGINS[name] : undefined
      const sealed = (s.key && !key) || (s.vars && !vars) ? true : undefined
      return { stack, id: s.id, label: s.label, key, env: login ? { [login.home]: s.home! } : vars, unset: login?.unset, sealed, saved: s }
    })
    const order = this.rules[stack]?.order ?? []
    const at = (id: string) => { const i = order.indexOf(id); return i < 0 ? order.length : i }
    return [...main, ...extra].map((s, i) => ({ s, i })).sort((x, y) => at(x.s.id) - at(y.s.id) || x.i - y.i).map((x) => x.s)
  }

  size(stack: string | null) {
    return stack ? this.seats(stack).length : 0
  }

  // The accounts a room in this folder may use: the ones kept for the folder, else the ones kept
  // for none. A paused account still holds its folders, so pausing it never moves work from there
  // to an account it was kept apart from.
  private allowed(stack: string, folder?: string) {
    const own = this.kept(stack, folder)
    return (own.length ? own : this.seats(stack, true).filter((s) => !s.saved?.only?.length)).filter((s) => !s.saved?.off)
  }

  private kept(stack: string, folder?: string) {
    return folder ? this.seats(stack, true).filter((s) => s.saved?.only?.some((r) => inside(folder, r))) : []
  }

  // An added login nobody finished signing in to takes no turns. The tool's own login is tried
  // whatever its status says, since a provider set up in its config needs none.
  works(s: Seat, now = Date.now()) {
    const st = this.state(s.stack, s.id)
    return !s.sealed && !st.broken && !(s.id !== 'main' && st.signedIn === false) && !(st.cooling && st.cooling > now)
  }

  // Why no account can take a turn in this folder, or null when one can. until is when the first
  // one is back, when that is known.
  out(stack: string | null, folder?: string): { why: string; until?: number } | null {
    if (!stack || this.seats(stack, true).length < 2) return null
    const list = this.allowed(stack, folder)
    if (!list.length) return { why: this.kept(stack, folder).length ? 'is out here because the account kept for this folder is paused. See Stacks' : 'is out here because its accounts are kept for other folders. See Stacks' }
    if (this.seats(stack).length < 2 || list.some((s) => this.works(s))) return null
    const until = this.back(stack, folder) || undefined
    if (list.length === 1) {
      return { why: until ? `is out until ${list[0].label}, the account kept for this folder, resets` : `is out here because ${list[0].label}, the account kept for this folder, is not working. See Stacks`, until }
    }
    return { why: until ? 'is out on every account until one resets' : 'is out because none of its accounts work. See Stacks', until }
  }

  // Whether any account can still take a turn somewhere, whatever folder it is kept for.
  alive(stack: string) {
    return this.seats(stack).some((s) => this.works(s))
  }

  // The seat for a turn. folder decides which accounts may take it; sticky is the account the
  // room's session already lives on. not holds the ones this message was already turned away by.
  pick(stack: string | null, sticky?: string, folder?: string, now = Date.now(), not?: Set<string>): Seat | null {
    if (!stack) return null
    const list = this.allowed(stack, folder)
    // The only account in use is tried whatever was last said about it, like an agent without a stack.
    if (this.seats(stack).length < 2) return list[0] ?? null
    const ok = list.filter((s) => this.works(s, now) && !not?.has(`${stack}/${s.id}`))
    if (!ok.length) return null
    const rule = this.rules[stack] ?? {}
    // A preference is where turns go first, never the only place they can go.
    const chosen = rule.prefer && ok.find((s) => s.id === rule.prefer)
    if (chosen) return chosen
    if (rule.mode === 'order') return ok[0]
    const keep = sticky ? ok.find((s) => s.id === sticky) : undefined
    if (rule.mode === 'even') {
      // How much of each account is used: its plan's own reading. When one of them has none, all
      // are compared by their share of the turns, since the two do not measure the same thing.
      const total = ok.reduce((n, s) => n + this.state(stack, s.id).turns, 0) || 1
      const reading = (s: Seat) => { const st = this.state(stack, s.id); return st.used === undefined ? undefined : st.resets && st.resets <= now ? 0 : st.used }
      const read = ok.every((s) => reading(s) !== undefined)
      const load = (s: Seat) => (read ? reading(s)! : this.state(stack, s.id).turns / total)
      const least = Math.min(...ok.map(load))
      // A room stays put unless its account has pulled clearly ahead, so the cache is not thrown away for a few percent.
      if (keep && load(keep) <= least + 0.1) return keep
      return ok.sort((a, b) => load(a) - load(b) || this.state(stack, a.id).busy - this.state(stack, b.id).busy || this.state(stack, a.id).last - this.state(stack, b.id).last)[0]
    }
    if (keep && urgency(this.state(stack, keep.id).used, this.state(stack, keep.id).resets, now) >= 0) return keep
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
    if (ok) { delete st.broken; delete st.brokenAt; if (st.cooling && st.cooling <= Date.now()) delete st.cooling }
  }

  // An account at its limit rests until it resets. True when another account can carry on. full
  // says the plan's own reading put it to rest, not a turn that was turned away.
  cool(seat: { stack: string; id: string } | null, until: number, folder?: string, full = false) {
    if (!seat) return false
    const st = this.state(seat.stack, seat.id)
    const same = st.cooling === until && !!st.full === full
    Object.assign(st, { cooling: until, full })
    if (!same) this.save()
    return !!this.pick(seat.stack, undefined, folder)
  }

  // The agent's own key was replaced: what was known about the old one says nothing about it.
  renew(stack: string) {
    this.live.delete(`${stack}/main`)
    this.asked.delete(`${stack}/main`)
    this.save()
  }

  // The plan reads as having room again, after a reset given early for one.
  thaw(stack: string, id: string) {
    const st = this.state(stack, id)
    if (!st.full) return
    delete st.cooling
    delete st.full
    this.save()
  }

  // A key that is refused or a login that has lapsed stays out until it is fixed or checked.
  broke(seat: Seat | null, why: string, folder?: string) {
    if (!seat || this.size(seat.stack) < 2) return false
    Object.assign(this.state(seat.stack, seat.id), { broken: why, brokenAt: Date.now() })
    this.changed()
    return !!this.pick(seat.stack, undefined, folder)
  }

  // A turn found the account signed out, whatever the tool's own status said before.
  lapsed(stack: string, id = 'main') {
    Object.assign(this.state(stack, id), { signedIn: false, brokenAt: Date.now(), checked: undefined })
    this.changed()
  }

  // When a stack whose every account is out has its first one back.
  back(stack: string | null, folder?: string) {
    if (!stack) return 0
    const times = (folder ? this.allowed(stack, folder) : this.seats(stack)).map((s) => this.state(stack, s.id).cooling ?? 0).filter((t) => t > Date.now())
    return times.length ? Math.min(...times) : 0
  }

  // The organization each key bills to, asked once per key while the app runs. Providers set
  // rate limits per organization, so a second key there adds no room.
  private asked = new Set<string>()
  async orgs(stack: string) {
    const [kind, name] = parts(stack)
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
    const kind = parts(stack)[0] as 'key' | 'login' | 'env'
    const accounts: Account[] = this.seats(stack, true).map((s) => {
      const st = this.state(stack, s.id)
      return {
        id: s.id, label: s.label, kind, only: s.saved?.only, off: s.saved?.off, busy: st.busy, turns: st.turns,
        masked: s.key ? `${s.key.slice(0, 4)}…${s.key.slice(-4)}` : kind === 'env' && s.env ? Object.keys(s.env).join(', ') : undefined, signedIn: kind === 'login' ? st.signedIn : undefined,
        cooling: st.cooling && st.cooling > Date.now() ? st.cooling : undefined,
        broken: s.sealed ? 'This computer can no longer open what was saved. Remove it and add it again' : st.broken,
        // A reading from before the window reset is not how full it is now.
        ...(st.resets && st.resets <= Date.now() ? {} : { used: st.used, resets: st.resets }), plan: st.plan ?? st.tier, who: st.who, org: st.org,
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

  // Who the tools here are signed in as, for the ones Lunchbox can sign in: what an agent's own
  // sign in shows wherever it is asked for.
  logins(agents: string[]): Login[] {
    return agents.filter((a) => LOGINS[a]).map((agent) => {
      const how = LOGINS[agent]
      const st = this.state(`login:${agent}`, 'main')
      const g = this.signing.get(`login:${agent}`)
      return {
        agent, name: how.name, signedIn: st.signedIn, since: st.since, who: st.who, plan: st.plan ?? st.tier, command: [how.bin, ...how.login].join(' '),
        signing: g?.id === 'main' ? { id: g.id, url: g.url, code: g.code, error: g.error } : undefined,
      }
    })
  }

  addKey(stack: string, label: string, key: string) {
    key = key.trim()
    if (!key) throw new Error('Paste the key first')
    const [, name] = parts(stack)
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
    if (!how || how.single) throw new Error('This agent has one login only')
    const stack = `login:${agent}`
    const id = uid()
    const home = join(this.dir, 'accounts', agent, id)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    same(agent, home)
    ;(this.saved[stack] ??= []).push({ id, label: label.trim() || `${how.name} ${(this.saved[stack]?.length ?? 0) + 2}`, home, added: Date.now() })
    this.state(stack, id).signedIn = false
    this.save()
    await this.signIn(stack, id, true)
    return id
  }

  // Runs the tool's own sign in, in the account's folder or, for main, as the person would in a
  // terminal. added is an account made for this sign in, which goes when it is given up on.
  async signIn(stack: string, id: string, added = false) {
    const [, agent] = parts(stack)
    const how = LOGINS[agent]
    const s = id === 'main' ? undefined : this.saved[stack]?.find((x) => x.id === id)
    if (!how || (id !== 'main' && !s?.home)) throw new Error('That account is not here any more')
    const before = this.signing.get(stack)
    if (before) this.cancel(stack, id)
    const path = await which(how.bin)
    if (!path) throw new Error(`${how.name} is not installed on this computer`)
    const e: NodeJS.ProcessEnv = await env(s?.home ? { [how.home]: s.home } : {})
    if (s) for (const k of how.unset) delete e[k]
    const g: Signing = { id, added: added || (before?.id === id && before.added) }
    this.signing.set(stack, g)
    const child = (g.child = launch(path, how.login, { env: e, stdio: ['pipe', 'pipe', 'pipe'] }))
    const timer = setTimeout(() => { g.error = 'Nobody finished the sign in, so it was stopped'; stop(child) }, PATIENCE)
    timer.unref?.()
    let out = ''
    const seen = (b: Buffer) => {
      out = (out + b.toString()).slice(-20000)
      if (how.alone) return
      const url = out.match(/https:\/\/\S+/)?.[0].replace(/[)>.,]+$/, '')
      if (url) g.url = url
      if (/paste|enter (the )?code|authorization code/i.test(out)) g.code = true
      this.changed()
    }
    child.stdout?.on('data', seen)
    child.stderr?.on('data', seen)
    child.stdin?.on('error', () => {})
    let over = false
    const finish = async (code: number | null) => {
      if (over) return
      over = true
      clearTimeout(timer)
      delete g.child
      if (this.signing.get(stack) !== g) return
      const fine = await this.check(stack, id).catch(() => false)
      if (this.signing.get(stack) !== g) return
      const last = out.trim().split('\n').pop()?.replace(/^error:\s*/i, '').slice(0, 200)
      if (fine) { this.signing.delete(stack); this.signed(stack) }
      else g.error ??= this.state(stack, id).broken ?? ((code && last) || 'The sign in did not finish')
      this.changed()
    }
    child.on('error', (err) => { out += `\n${err.message}`; finish(-1) })
    child.on('close', finish)
    this.changed()
  }

  // Some sign ins show a code in the browser to paste back into the tool.
  code(stack: string, text: string) {
    const g = this.signing.get(stack)
    if (!g?.child || !g.code) throw new Error('No sign in is waiting for a code')
    g.child.stdin?.write(text.trim() + '\n')
  }

  // Giving up on a sign in takes away the account that was added for it, never one that was there
  // before. keep is an account that is about to be tried again.
  cancel(stack: string, keep?: string) {
    const g = this.signing.get(stack)
    if (g?.child) stop(g.child)
    this.signing.delete(stack)
    if (g?.added && g.id !== keep) this.remove(stack, g.id)
    this.changed()
  }

  // The app is closing: a sign in still open would keep its tool, and the port it listens on.
  stopAll() {
    for (const g of this.signing.values()) if (g.child) stop(g.child)
  }

  // Asks the tool who is signed in to an account folder. The same person twice is refused, since
  // two seats on one account only split the same allowance. soft is the regular look, which does
  // not take the tool's word over a turn that was just refused: a revoked login still reads as
  // signed in, and the router would send work to it again and again.
  async check(stack: string, id: string, soft = false): Promise<boolean> {
    const [, agent] = parts(stack)
    const how = LOGINS[agent]
    if (!how) return true
    const s = id === 'main' ? undefined : this.saved[stack]?.find((x) => x.id === id)
    if (s?.home) same(agent, s.home)
    const known = this.state(stack, id)
    if (how.online) {
      if (soft && known.checked && Date.now() - known.checked < RETRY && (known.signedIn || known.brokenAt)) return !!known.signedIn
      known.checked = Date.now()
    }
    const path = await which(how.bin)
    if (!path) return false
    const e: NodeJS.ProcessEnv = await env(s?.home ? { [how.home]: s.home } : {})
    if (s) for (const k of how.unset) delete e[k]
    const out = await capture(path, how.status, 10000, e).catch(() => '')
    const st = this.state(stack, id)
    // No answer is a tool that was too slow or too old for the question, not one that is signed out.
    if (!out.trim()) return !!st.signedIn
    const who = whoIs(agent, out, s?.home ?? how.base())
    if (!who && agent === 'antigravity' && !/not signed in/i.test(out)) return !!st.signedIn
    // Codex on a provider set up in its config needs no login, and says it has none.
    if (!who && agent === 'codex' && ownProvider(s?.home ?? how.base())) { delete st.signedIn; this.changed(); return true }
    if (!who) {
      st.signedIn = false
      st.was = st.ident ?? st.was
      delete st.ident
      delete st.brokenAt
    } else {
      // Another account signed in here: the last one's limit is not this one's.
      const was = st.ident ?? st.was
      if (was && who.id && was !== who.id) {
        for (const k of ['cooling', 'full', 'used', 'resets', 'plan'] as const) delete st[k]
        this.save()
      }
      const refused = soft && st.brokenAt !== undefined && st.ident === who.id && Date.now() - st.brokenAt < RETRY
      st.who = who.name
      st.ident = who.id
      st.tier = who.plan
      if (refused) return !!st.signedIn
      if (!st.signedIn || !soft) st.since = Date.now()
      st.signedIn = true
      delete st.broken
      delete st.brokenAt
      const twin = this.seats(stack, true).find((x) => x.id !== id && !!who.id && this.state(stack, x.id).ident === who.id)
      if (twin && s) {
        st.signedIn = false
        st.broken = `This is the same account as ${twin.label}. Sign in to another one`
      }
    }
    this.changed()
    return !!st.signedIn
  }

  // Back in the rotation after the person fixed it, or asked to check again.
  clear(stack: string, id: string) {
    const st = this.state(stack, id)
    delete st.broken
    delete st.brokenAt
    delete st.cooling
    delete st.full
    this.save()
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

  // Takes the agent's own key out of a key stack and returns the one that moves up to be it. A
  // paused key, or one kept for a folder, does not: it would start being used everywhere.
  promote(stack: string): string {
    const others = this.seats(stack, true).filter((s) => s.id !== 'main')
    const next = others.find((s) => s.key && !s.saved?.off && !s.saved?.only?.length)
    if (others.length && !next) throw new Error('The other keys in this stack are paused or kept for a folder. Resume one, or let it be used everywhere, before removing this one')
    this.live.delete(`${stack}/main`)
    this.asked.delete(`${stack}/main`)
    delete this.names[stack]
    if (next) {
      this.names[stack] = next.label
      const st = this.live.get(`${stack}/${next.id}`)
      if (st) this.live.set(`${stack}/main`, st)
      this.live.delete(`${stack}/${next.id}`)
      this.moved.add(`${stack}/${next.id}`)
      this.saved[stack] = this.saved[stack].filter((x) => x.id !== next.id)
      const rule = this.rules[stack]
      if (rule?.order) rule.order = rule.order.filter((x) => x !== 'main').map((x) => (x === next.id ? 'main' : x))
      if (rule?.prefer === 'main') delete rule.prefer
      if (rule?.prefer === next.id) rule.prefer = 'main'
    }
    this.save()
    return next?.key ?? ''
  }

  // The agent itself was removed, so its accounts go too.
  drop(stack: string) {
    if (!this.saved[stack] && !this.names[stack] && !this.rules[stack]) return
    for (const s of [...(this.saved[stack] ?? [])]) this.remove(stack, s.id)
    delete this.saved[stack]
    delete this.names[stack]
    delete this.rules[stack]
    this.live.delete(`${stack}/main`)
    this.save()
  }

  remove(stack: string, id: string) {
    const s = this.saved[stack]?.find((x) => x.id === id)
    if (!s) return
    const g = this.signing.get(stack)
    if (g?.id === id) {
      if (g.child) stop(g.child)
      this.signing.delete(stack)
    }
    this.saved[stack] = this.saved[stack].filter((x) => x.id !== id)
    // The folder held only this account's login and sessions. The settings linked into it are the
    // person's own, so the links go first and nothing behind them can be reached.
    if (s.home && s.home.startsWith(join(this.dir, 'accounts') + sep)) {
      for (const name of LOGINS[parts(stack)[1]]?.share ?? []) {
        const link = join(s.home, name)
        try { if (lstatSync(link).isSymbolicLink()) unlinkSync(link) } catch {}
      }
      // A tool still closing can hold a file open for a moment, on Windows above all.
      try { rmSync(s.home, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }) } catch {}
    }
    this.live.delete(`${stack}/${id}`)
    this.save()
  }

  // Account folders for the limits reader: the stack, the account and where its login lives.
  homes(): { stack: string; id: string; agent: string; home: string }[] {
    return Object.entries(this.saved).flatMap(([stack, list]) => {
      const [kind, agent] = parts(stack)
      return kind === 'login' ? list.filter((s) => s.home && (!s.off || this.state(stack, s.id).signedIn === undefined)).map((s) => ({ stack, id: s.id, agent, home: s.home! })) : []
    })
  }
}

// Windows only lets an administrator make symbolic links. A folder can be joined without one, and
// a file is copied.
function link(from: string, to: string) {
  if (!isWin) return symlinkSync(from, to)
  if (statSync(from).isDirectory()) return symlinkSync(from, to, 'junction')
  try { symlinkSync(from, to) } catch { copyFileSync(from, to) }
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
    if (!existsSync(from)) continue
    if (!existsSync(to)) try { link(from, to) } catch {}
    // Where a file could only be copied, a change made to the person's own reaches the copy here.
    else try { if (isWin && lstatSync(to).isFile() && statSync(from).mtimeMs > statSync(to).mtimeMs) copyFileSync(from, to) } catch {}
  }
  if (agent !== 'claude') return
  const own = join(dirname(how.base()), '.claude.json')
  const mine = join(home, '.claude.json')
  let from: Record<string, any> = {}
  let to: Record<string, any> = {}
  try { from = JSON.parse(readFileSync(process.env.CLAUDE_CONFIG_DIR ? join(how.base(), '.claude.json') : own, 'utf8')) } catch { return }
  // Caught halfway through being written, it is left alone: the login's own details are in there.
  if (existsSync(mine)) try { to = JSON.parse(readFileSync(mine, 'utf8')) } catch { return }
  const next = { ...to, hasCompletedOnboarding: true, mcpServers: from.mcpServers ?? {}, projects: { ...(to.projects ?? {}) } }
  for (const [dir, p] of Object.entries<Record<string, unknown>>(from.projects ?? {})) {
    next.projects[dir] = { ...(next.projects[dir] ?? {}), ...Object.fromEntries(PROJECT_KEYS.filter((k) => k in p).map((k) => [k, p[k]])) }
  }
  if (JSON.stringify(next) !== JSON.stringify(to)) try { writeJson(mine, next, 0o600) } catch {}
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

function ownProvider(home: string) {
  try {
    const top = readFileSync(join(home, 'config.toml'), 'utf8').split(/^\s*\[/m)[0]
    const name = top.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m)?.[1]
    return !!name && name !== 'openai'
  } catch { return false }
}

export function whoIs(agent: string, out: string, home: string): { name: string; id?: string; plan?: string } | null {
  if (agent === 'grok') {
    if (!out.trim() || /not authenticated|not signed in|grok login/i.test(out)) return null
    // Its auth file is keyed by issuer and the xAI account, which is what tells two logins apart.
    try {
      const id = Object.keys(JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')))[0]?.split('::')[1]
      return { name: id ? `xAI account ${id.slice(0, 8)}` : 'Signed in', id }
    } catch { return { name: 'Signed in' } }
  }
  if (agent === 'antigravity') {
    const who = out.match(/signed in as (\S+)/i)?.[1]
    return who ? { name: who } : null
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
