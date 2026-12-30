import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Loader, Mark } from './bits'
import { IconClose } from './icons'
import { agentOf, desk, machine, reason, useApp } from '../lib/desk'
import type { Login } from '../../shared/types'

// The agents run on logins of their own, so a /login typed in a room never reaches them. This is
// where the person signs one in instead, wherever they find out that they have to: the room, the
// Agents page, the first launch, or /login in the message box.
export const openSignIn = (agent?: string) => dispatchEvent(new CustomEvent('lb:signin', { detail: agent }))
export const useLogin = (agent: string) => useApp((s) => s.logins.find((l) => l.agent === agent))
const terminal = () => (/^win/i.test(navigator.platform) ? 'PowerShell' : 'a terminal')

// at is when a turn found the agent signed out: only a sign in after that counts. done is what
// can be done once it is signed in.
export function SignIn({ agent, at = 0, done, swap }: { agent: string; at?: number; done?: ReactNode; swap?: boolean }) {
  const login = useLogin(agent)
  const [code, setCode] = useState('')
  const [said, setSaid] = useState('')
  const [busy, setBusy] = useState(false)
  const g = login?.signing
  useEffect(() => { if (!g) setCode('') }, [g])
  if (!login) return null
  const go = async (what: () => Promise<unknown>) => {
    setBusy(true)
    setSaid('')
    try { await what() } catch (e) { setSaid(reason(e)) } finally { setBusy(false) }
  }
  const start = () => go(() => desk.call('login:start', agent))
  const check = () => go(async () => { if (!(await desk.call('login:check', agent))) setSaid(`${login.name} still says nobody is signed in`) })

  if (g && !g.error) return (
    <div className="signin">
      <p><Loader size={10} />Finish in the browser window that opened. This updates by itself.</p>
      <div className="row">
        {g.code && (
          <>
            <input className="input mono" placeholder="Paste the code, if it shows one" value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && code.trim()) go(() => desk.call('login:code', agent, code)) }} />
            <button className="btn small" disabled={!code.trim()} onClick={() => go(() => desk.call('login:code', agent, code))}>Send</button>
          </>
        )}
        {g.url
          ? <a className="btn small quiet" href={g.url} target="_blank" rel="noreferrer">Open the page again</a>
          : <button className="btn small quiet" disabled={busy} onClick={start}>Open the page again</button>}
        <button className="btn small quiet" onClick={() => go(() => desk.call('login:cancel', agent))}>Cancel</button>
      </div>
      {said && <p className="bad">{said}</p>}
    </div>
  )
  if (login.signedIn && (!at || (login.since ?? 0) > at)) return (
    <div className="signin">
      <p><span>Signed in{login.who && login.who !== 'Signed in' ? <> as <b>{login.who}</b></> : ''}{login.plan ? `, ${login.plan}` : ''}</span></p>
      {(done || swap) && <div className="row">{done}{swap && <button className="btn small quiet" disabled={busy} onClick={start}>Use another account</button>}</div>}
      {said && <p className="bad">{said}</p>}
    </div>
  )
  return (
    <div className="signin">
      {g?.error && <p className="bad">{g.error}</p>}
      <div className="row">
        <button className="btn small" disabled={busy} onClick={start}>{busy ? <Loader size={10} /> : g?.error ? 'Try again' : 'Sign in'}</button>
        <span className="hint">or run <Command login={login} /> in {terminal()}, then <button className="linkbtn" disabled={busy} onClick={check}>check again</button></span>
      </div>
      {said && <p className="bad">{said}</p>}
    </div>
  )
}

function Command({ login }: { login: Login }) {
  const [copied, setCopied] = useState(false)
  const copy = () => { navigator.clipboard.writeText(login.command); setCopied(true); setTimeout(() => setCopied(false), 1400) }
  return <button className="installcmd" onClick={copy} title="Copy">{copied ? 'copied' : login.command}</button>
}

// What /login opens: every agent here with a login, and who it is signed in as.
export function SignInSheet({ agent, close }: { agent?: string; close: () => void }) {
  const agents = useApp((s) => s.agents)
  const logins = useApp((s) => s.logins)
  // The one asked for first, then the ones that need it. The order is kept while the sheet is open.
  const [order] = useState(() => [...logins].sort((a, b) => Number(b.agent === agent) - Number(a.agent === agent) || Number(a.signedIn !== false) - Number(b.signedIn !== false)).map((l) => l.agent))
  const list = [...logins].sort((a, b) => order.indexOf(a.agent) - order.indexOf(b.agent))
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { box.current?.focus() }, [])
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); close() } }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [close])
  return (
    <div className="scrim center" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="sheetcard signsheet" role="dialog" aria-label="Sign in to your agents" tabIndex={-1} ref={box}>
        <header className="fbhead">
          <div className="grow">
            <h2>Sign in to your agents</h2>
            <p>Each one runs on its own login on {machine()}, the same one it uses in {terminal()}. Lunchbox opens the tool’s own sign in and never sees your password.</p>
          </div>
          <button className="iconbtn" onClick={close} aria-label="Close"><IconClose /></button>
        </header>
        {list.map((l) => (
          <div key={l.agent} className="signrow">
            <Mark seed={agentOf(l.agent, agents).mark} size={16} />
            <div className="grow"><b>{l.name}</b><SignIn agent={l.agent} swap /></div>
          </div>
        ))}
        {!list.length && <p className="hint">None of the agents with a login of their own is installed here. Add one in Agents, or use an API key there.</p>}
      </div>
    </div>
  )
}
