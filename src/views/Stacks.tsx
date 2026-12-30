import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { Account, Stack, StackMode } from '../../shared/types'
import { Loader, Mark, Meter } from '../ui/bits'
import { Menu } from '../ui/Access'
import { IconMore, IconPlus } from '../ui/icons'
import { agentOf, clock, desk, reason, useApp } from '../lib/desk'
import type { View } from '../App'

// Several accounts behind one agent. Each stack is a list of seats; the router in electron/stack.ts
// decides which seat a turn takes, and this page shows that decision as it stands.

const STYLES: { id: StackMode; name: string; line: string }[] = [
  { id: 'auto', name: 'Automatic', line: 'Stays with a room, spreads work that runs at once, spends what resets first.' },
  { id: 'order', name: 'In order', line: 'Uses the first account until it runs out, then the next. Reorder in each menu.' },
  { id: 'even', name: 'Evenly', line: 'Uses whichever account has been used least, so all of them drain together.' },
]

const WHAT: Record<string, { add: string; person: string }> = {
  'login:codex': { add: 'Add a ChatGPT account', person: 'ChatGPT account' },
  'login:claude': { add: 'Add a Claude account', person: 'Claude account' },
  'login:grok': { add: 'Add a Grok account', person: 'Grok account' },
}

// What each provider's own terms say about a second account, read on 30 December 2026. Shown where
// one is added, so nobody finds out afterwards.
const TERMS: Record<string, { line: string; url: string }> = {
  'login:codex': { line: 'You may have more than one ChatGPT account. OpenAI’s terms forbid sharing one and getting around its usage limits, and it can close accounts that do.', url: 'https://openai.com/policies/terms-of-use/' },
  'login:claude': { line: 'Anthropic’s terms forbid sharing an account, and Claude plans are sized for one person’s ordinary use. They do not say whether you may switch between two of your own.', url: 'https://code.claude.com/docs/en/legal-and-compliance' },
  'login:grok': { line: 'Read xAI’s terms on accounts and limits before you add a second one.', url: 'https://x.ai/legal/terms-of-service' },
  'key:openai': { line: 'OpenAI’s terms forbid getting around its API limits. Its limits are per organization, so a second key in the same one adds nothing.', url: 'https://openai.com/policies/services-agreement/' },
  'key:google': { line: 'Google’s terms forbid getting around its API limits. Its limits are per project, so a second key in the same one adds nothing.', url: 'https://developers.google.com/terms' },
}

function Terms({ stack }: { stack: Stack }) {
  const t = TERMS[stack.id]
  if (!stack.accounts.length) return null
  return (
    <p className="seatterms">
      {t ? <>{t.line} <a href={t.url} target="_blank" rel="noreferrer">Read the terms</a></> : 'Add only accounts that are yours, and check what the provider’s terms say about using several.'}
    </p>
  )
}

export function Stacks({ go, say }: { go: (v: View) => void; say: (t: string) => void }) {
  const [list, setList] = useState<Stack[] | null>(null)
  const [adding, setAdding] = useState<string | null>(null)
  useEffect(() => {
    desk.call('stacks').then(setList, () => setList([]))
    return desk.on('stacks', setList)
  }, [])
  if (!list) return <div className="page"><div className="pagebody wide"><Loader size={12} /></div></div>

  const live = list.filter((s) => s.accounts.length)
  const empty = list.filter((s) => !s.accounts.length)
  const seats = live.reduce((n, s) => n + s.accounts.length, 0)
  const stacked = live.filter((s) => s.accounts.length > 1).length
  const busy = live.reduce((n, s) => n + s.accounts.reduce((m, a) => m + a.busy, 0), 0)
  const resting = live.flatMap((s) => s.accounts.filter((a) => a.cooling))
  const back = resting.length ? Math.min(...resting.map((a) => a.cooling!)) : 0

  return (
    <div className="page">
      <div className="pagebody wide">
        <header className="pagehead rise">
          <h1>Stacks</h1>
          <p>Use more than one of your own accounts with an agent, such as work and personal. A room stays on the account its session lives on, work running at the same time spreads out, and when one account is used up the next carries on with the same memory.</p>
        </header>

        <div className="stats rise" style={{ '--i': 1 } as CSSProperties}>
          <Stat label="Accounts" value={String(seats)} line={`${live.length} agent${live.length === 1 ? '' : 's'}`} />
          <Stat label="Stacked" value={String(stacked)} line={stacked ? 'agents with more than one account' : 'none yet, add a second account'} />
          <Stat label="Working now" value={String(busy)} line={busy ? 'turns on stacked accounts' : 'nothing running'} />
          <Stat label="Resting" value={String(resting.length)} line={back ? `first back at ${clock(back)}` : 'every account is ready'} />
        </div>

        <ol className="stackrules rise" style={{ '--i': 2 } as CSSProperties}>
          <li><b>Stays</b><span>A room keeps to the account its session and cache are on.</span></li>
          <li><b>Spreads</b><span>Turns at the same time go to the idlest account.</span></li>
          <li><b>Spends first</b><span>Allowance that resets soonest is used before it is lost.</span></li>
          <li><b>Carries on</b><span>At a limit, the next account takes over with the same memory.</span></li>
        </ol>
        <p className="hint rise" style={{ '--i': 2 } as CSSProperties}>That is Automatic. Each agent can also go In order or Evenly, and an account picked in the model menu goes first while the rest stay behind it as backup. Every account gets the same settings, skills, rules and tools as your own.</p>

        {live.map((s, i) => (
          <StackCard key={s.id} stack={s} i={i + 3} adding={adding === s.id} setAdding={(on) => setAdding(on ? s.id : null)} say={say} go={go} />
        ))}

        {empty.length > 0 && (
          <section className="group rise" style={{ '--i': live.length + 3 } as CSSProperties}>
            <h2>Start a stack<span className="quiet">API keys you have not added yet</span></h2>
            <div className="stackstart">
              {empty.map((s) => <EmptyStack key={s.id} stack={s} open={adding === s.id} setOpen={(on) => setAdding(on ? s.id : null)} say={say} />)}
            </div>
          </section>
        )}
        <p className="hint rise" style={{ '--i': live.length + 4 } as CSSProperties}>
          Stack only accounts that are yours. Every account stays under its provider’s own terms, some of which limit using several to get past a limit, and the provider decides what happens to an account that breaks them. To keep two accounts apart, give each its own folders.
        </p>
        <p className="hint rise" style={{ '--i': live.length + 4 } as CSSProperties}>
          Antigravity stacks Gemini API keys once it runs on one. Its Google sign in cannot be stacked: Antigravity keeps one Google login for the whole computer, and Google does not allow switching accounts automatically. A tool that is not here yet can be added in <button className="linkbtn" onClick={() => go({ name: 'agents' })}>Agents</button> as a connector, then stacked here.
        </p>
      </div>
    </div>
  )
}

function Stat({ label, value, line }: { label: string; value: string; line: string }) {
  return <div className="stat"><small>{label}</small><b>{value}</b><span>{line}</span></div>
}

function StackCard({ stack, i, adding, setAdding, say, go }: { stack: Stack; i: number; adding: boolean; setAdding: (on: boolean) => void; say: (t: string) => void; go: (v: View) => void }) {
  const agents = useApp((s) => s.agents)
  const what = WHAT[stack.id]
  const next = stack.accounts.find((a) => a.id === stack.next)
  const signing = stack.signing
  return (
    <section className="group rise" style={{ '--i': i } as CSSProperties}>
      <h2>
        <span className="stackname"><Mark seed={agentOf(stack.agent ?? '', agents).mark} size={14} />{stack.name}</span>
        <span className="quiet">{stack.accounts.length} account{stack.accounts.length === 1 ? '' : 's'}{next ? ` · the next turn goes to ${next.label}` : stack.accounts.length === 1 ? ' · add one more to stack' : ''}</span>
        {!adding && !signing && <button className="btn small quiet" onClick={() => setAdding(true)}><IconPlus />{what?.add ?? (stack.kind === 'env' ? 'Add an account' : 'Add a key')}</button>}
      </h2>
      {stack.accounts.length > 1 && <Style stack={stack} say={say} />}
      <div className="settings">
        {stack.accounts.map((a, n) => <AccountRow key={a.id} stack={stack} a={a} n={n} say={say} />)}
        {signing ? <Signing stack={stack} say={say} /> : adding && (stack.kind === 'key' ? <AddKey stack={stack} done={() => setAdding(false)} say={say} /> : stack.kind === 'env' ? <AddVars stack={stack} done={() => setAdding(false)} say={say} go={go} /> : <AddLogin stack={stack} done={() => setAdding(false)} say={say} />)}
      </div>
    </section>
  )
}

function Style({ stack, say }: { stack: Stack; say: (t: string) => void }) {
  const now = STYLES.find((x) => x.id === stack.mode) ?? STYLES[0]
  const first = stack.accounts.find((a) => a.id === stack.prefer)
  const set = (mode: StackMode) => desk.call('stack:rule', stack.id, { mode }).catch((e: unknown) => say(reason(e)))
  return (
    <div className="stackstyle">
      <div className="seg">{STYLES.map((x) => <button key={x.id} className={x.id === stack.mode ? 'on' : ''} onClick={() => set(x.id)}>{x.name}</button>)}</div>
      <span className="hint">{first ? `${first.label} goes first, picked in the model menu. Then: ${now.line.charAt(0).toLowerCase()}${now.line.slice(1)}` : now.line}</span>
    </div>
  )
}

function EmptyStack({ stack, open, setOpen, say }: { stack: Stack; open: boolean; setOpen: (on: boolean) => void; say: (t: string) => void }) {
  const agents = useApp((s) => s.agents)
  if (!open) return <button className="chip" onClick={() => setOpen(true)}><Mark seed={agentOf(stack.agent ?? '', agents).mark} size={12} />{stack.name}</button>
  return (
    <div className="settings stackopen">
      <div className="setting"><span className="grow"><b>{stack.name}</b><span>The first key becomes this agent's own key. Add more to stack them.</span></span></div>
      <AddKey stack={stack} done={() => setOpen(false)} say={say} />
    </div>
  )
}

const where = (path: string) => path.split(/[\\/]/).filter(Boolean).slice(-2).join('/')

function AccountRow({ stack, a, n, say }: { stack: Stack; a: Account; n: number; say: (t: string) => void }) {
  const [naming, setNaming] = useState(false)
  const call = async (channel: string, ...args: unknown[]) => {
    try { await desk.call(channel, stack.id, a.id, ...args) } catch (e) { say(reason(e)) }
  }
  const state = a.off ? { text: 'Paused', tone: 'off' }
    : a.broken ? { text: a.broken, tone: 'bad' }
    : stack.signing?.id === a.id && !stack.signing.error ? { text: 'Signing in', tone: 'off' }
    : a.kind === 'login' && a.signedIn === false ? { text: 'Not signed in', tone: 'warn' }
    : a.cooling ? { text: `Back at ${clock(a.cooling)}`, tone: 'off' }
    : a.busy ? { text: a.busy > 1 ? `${a.busy} turns` : 'Working', tone: 'live' }
    : stack.next === a.id ? { text: 'Next', tone: '' }
    : { text: 'Ready', tone: 'off' }
  const sub = [a.who, a.plan, a.masked].filter((x, k, all) => x && all.indexOf(x) === k).join(' · ')
  return (
    <div className={`setting seat${a.off ? ' paused' : ''}`}>
      <span className="seatno">{String(n + 1).padStart(2, '0')}</span>
      <span className="grow">
        {naming
          ? <Rename value={a.label} done={(label) => { setNaming(false); if (label && label !== a.label) call('stack:update', { label }) }} />
          : <b onDoubleClick={() => setNaming(true)} title="Double click to rename">{a.label}{a.id === 'main' && <em className="maintag">Own</em>}{stack.prefer === a.id && <em className="maintag">First</em>}</b>}
        <span className="mono">{sub || (a.kind === 'login' && a.signedIn === undefined ? 'Checking who is signed in' : a.signedIn === false ? 'Nobody yet' : '')}</span>
        {!!a.only?.length && <span className="seatonly">Only in {a.only.map(where).join(', ')}</span>}
        {a.shares && <span className="seatonly">Same organization as {a.shares}, so it shares that key’s limits and adds no room</span>}
      </span>
      {a.used !== undefined && (
        <span className="seatuse" title={a.resets ? `Resets at ${clock(a.resets)}` : undefined}>
          <Meter value={Math.max(0, 1 - a.used)} cells={14} tone={a.used > 0.9 ? 'bad' : undefined} />
          <small>{Math.round((1 - a.used) * 100)}% left{a.resets ? ` · ${clock(a.resets)}` : ''}</small>
        </span>
      )}
      <span className={`state ${state.tone}`} title={state.text}>{state.tone === 'live' && <i className="livedot" />}{state.text}</span>
      <Menu bare label={`${a.label} actions`} button={<IconMore />} className="right">
        {(close) => (
          <>
            <button className="item" onClick={() => { close(); setNaming(true) }}><span className="grow"><b>Rename</b></span></button>
            {stack.accounts.length > 1 && (stack.prefer === a.id
              ? <button className="item" onClick={() => { close(); desk.call('stack:rule', stack.id, { prefer: '' }) }}><span className="grow"><b>Stop going first</b><span>Back to {STYLES.find((x) => x.id === stack.mode)?.name ?? 'Automatic'}</span></span></button>
              : <button className="item" onClick={() => { close(); desk.call('stack:rule', stack.id, { prefer: a.id }) }}><span className="grow"><b>Use first</b><span>The others carry on when it runs out</span></span></button>)}
            {stack.mode === 'order' && n > 0 && <button className="item" onClick={() => { close(); desk.call('stack:move', stack.id, a.id, -1) }}><span className="grow"><b>Move up</b></span></button>}
            {stack.mode === 'order' && n < stack.accounts.length - 1 && <button className="item" onClick={() => { close(); desk.call('stack:move', stack.id, a.id, 1) }}><span className="grow"><b>Move down</b></span></button>}
            {a.id !== 'main' && (
              <button className="item" onClick={async () => { close(); const p = await desk.call('pick'); if (p) call('stack:update', { only: [...new Set([...(a.only ?? []), p])] }) }}>
                <span className="grow"><b>Only in a folder…</b><span>Rooms there use this account and no other</span></span>
              </button>
            )}
            {!!a.only?.length && <button className="item" onClick={() => { close(); call('stack:update', { only: [] }) }}><span className="grow"><b>Use it everywhere</b></span></button>}
            {a.id !== 'main' && <button className="item" onClick={() => { close(); call('stack:update', { off: !a.off }) }}><span className="grow"><b>{a.off ? 'Resume' : 'Pause'}</b><span>{a.off ? 'Back in the rotation' : 'Keep it, but take no turns'}</span></span></button>}
            {(a.broken || a.cooling || a.kind === 'login') && <button className="item" onClick={() => { close(); call('stack:check') }}><span className="grow"><b>Check again</b></span></button>}
            {a.kind === 'login' && (a.signedIn === false || a.broken) && <button className="item" onClick={() => { close(); call('stack:sign-in') }}><span className="grow"><b>Sign in again</b></span></button>}
            {(a.id !== 'main' || a.kind === 'key') && (
              <button className="item danger" onClick={() => { close(); call('stack:remove') }}>
                <span className="grow"><b>Remove</b><span>{a.kind === 'login' ? 'Signs this account out of Lunchbox' : a.id === 'main' ? 'The next key becomes the agent’s own' : 'The key is deleted from this computer'}</span></span>
              </button>
            )}
          </>
        )}
      </Menu>
    </div>
  )
}

function Rename({ value, done }: { value: string; done: (v: string) => void }) {
  const [v, setV] = useState(value)
  const box = useRef<HTMLInputElement>(null)
  useEffect(() => { box.current?.select() }, [])
  return <input ref={box} className="input seatname" value={v} autoFocus onChange={(e) => setV(e.target.value)} onBlur={() => done(v.trim())}
    onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) done(v.trim()); if (e.key === 'Escape') done(value) }} />
}

function AddKey({ stack, done, say }: { stack: Stack; done: () => void; say: (t: string) => void }) {
  const [label, setLabel] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const first = !stack.accounts.length
  const add = async () => {
    if (!key.trim() || busy) return
    setBusy(true)
    try {
      await desk.call('stack:add-key', stack.id, label, key)
      say(first ? `${stack.name} is set up` : `${label.trim() || 'The key'} joined the stack`)
      done()
    } catch (e) { say(reason(e)) } finally { setBusy(false) }
  }
  return (
    <div className="setting seatadd">
      <span className="seatno">{String(stack.accounts.length + 1).padStart(2, '0')}</span>
      <input className="input" placeholder={first ? 'Name, like Personal' : 'Name, like Work'} value={label} onChange={(e) => setLabel(e.target.value)} />
      <input className="input mono grow" type="password" placeholder="Paste the API key" value={key} autoFocus onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) add(); if (e.key === 'Escape') done() }} />
      <button className="btn small" disabled={!key.trim() || busy} onClick={add}>{busy ? <><Loader size={10} />Checking</> : 'Add'}</button>
      <button className="btn small quiet" onClick={done}>Cancel</button>
      <Terms stack={stack} />
    </div>
  )
}

// Accounts for a connector of the person's own: the settings their tool reads to pick an account.
function AddVars({ stack, done, say, go }: { stack: Stack; done: () => void; say: (t: string) => void; go: (v: View) => void }) {
  const [label, setLabel] = useState('')
  const [vars, setVars] = useState('')
  const add = async () => {
    try { await desk.call('stack:add-vars', stack.id, label, vars); say(`${label.trim() || 'The account'} joined the stack`); done() } catch (e) { say(reason(e)) }
  }
  const idea = `Let ${stack.name} take several accounts in Stacks: work out how it signs in and where it keeps its login, give each account a folder of its own the way Codex and Claude Code have, and sign in from the Stacks page.`
  return (
    <div className="setting seatadd varsadd">
      <span className="seatno">{String(stack.accounts.length + 1).padStart(2, '0')}</span>
      <span className="grow">
        <input className="input" placeholder="Name, like Work" value={label} autoFocus onChange={(e) => setLabel(e.target.value)} />
        <textarea className="input mono" rows={3} placeholder={'One setting a line, the way the tool reads it:\nOPENAI_API_KEY=sk-…\nAIDER_CONFIG=/Users/me/.aider-work.yml'} value={vars} onChange={(e) => setVars(e.target.value)} />
        <span className="hint">Sealed on this computer and given to {stack.name} only when this account runs. For a tool that signs in through a browser, <button className="linkbtn" onClick={() => go({ name: 'workshop', idea })}>have the Workshop build it</button>.</span>
      </span>
      <button className="btn small" disabled={!vars.trim()} onClick={add}>Add</button>
      <button className="btn small quiet" onClick={done}>Cancel</button>
    </div>
  )
}

function AddLogin({ stack, done, say }: { stack: Stack; done: () => void; say: (t: string) => void }) {
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const start = async () => {
    if (busy) return
    setBusy(true)
    try { await desk.call('stack:add-login', stack.agent, label); done() } catch (e) { say(reason(e)) } finally { setBusy(false) }
  }
  return (
    <div className="setting seatadd">
      <span className="seatno">{String(stack.accounts.length + 1).padStart(2, '0')}</span>
      <input className="input grow" placeholder="Name, like Work" value={label} autoFocus onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) start(); if (e.key === 'Escape') done() }} />
      <span className="hint">Your browser opens to sign in to another {WHAT[stack.id]?.person ?? 'account'}.</span>
      <button className="btn small" disabled={busy} onClick={start}>{busy ? <Loader size={10} /> : 'Sign in'}</button>
      <button className="btn small quiet" onClick={done}>Cancel</button>
      <Terms stack={stack} />
    </div>
  )
}

// A sign in runs in the tool itself; this row follows it until it is done or gives up.
function Signing({ stack, say }: { stack: Stack; say: (t: string) => void }) {
  const g = stack.signing!
  const [code, setCode] = useState('')
  const a = stack.accounts.find((x) => x.id === g.id)
  const send = async () => {
    try { await desk.call('stack:code', stack.id, code); setCode('') } catch (e) { say(reason(e)) }
  }
  return (
    <div className="setting seatadd signing">
      <span className="seatno">{g.error ? '!' : <Loader size={10} />}</span>
      <span className="grow">
        <b>{g.error ? `${a?.label ?? 'The account'} is not signed in` : `Signing in ${a?.label ?? ''}`.trim()}</b>
        <span>{g.error ?? 'Finish in the browser window that opened. This row updates by itself.'}</span>
      </span>
      {g.code && !g.error && (
        <>
          <input className="input mono" placeholder="Paste the code" value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && code.trim()) send() }} />
          <button className="btn small" disabled={!code.trim()} onClick={send}>Send</button>
        </>
      )}
      {g.url && !g.error && <a className="btn small quiet" href={g.url} target="_blank" rel="noreferrer">Open the page again</a>}
      {(g.error || !g.url) && <button className={`btn small${g.error ? '' : ' quiet'}`} onClick={() => desk.call('stack:sign-in', stack.id, g.id).catch((e: unknown) => say(reason(e)))}>{g.error ? 'Try again' : 'Open the page again'}</button>}
      <button className="btn small quiet" onClick={() => desk.call('stack:cancel', stack.id)}>{g.error ? 'Close' : 'Cancel'}</button>
    </div>
  )
}
