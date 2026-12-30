// The agents that run on a login of their own, and how each says that it has none: Claude Code
// answers "Please run /login", Codex a 401 or a token it could not refresh, Grok and Antigravity
// that they are not signed in.
const LOGIN = new Set(['claude', 'codex', 'grok', 'antigravity'])
const SIGNED_OUT = /run \/login|not (logged|signed) in|not authenticated|(log|sign) ?in again|\b(codex|grok|agy|claude auth) login\b|(token|session)[^.]{0,40}(expired|revoked|could not be refreshed)|authentication_(failed|error)|missing bearer|\b401\b/i
export const signedOut = (agent: string, reason: string) => LOGIN.has(agent) && SIGNED_OUT.test(reason) && !BAD_KEY.test(reason)
const BAD_KEY = /invalid (x-)?api.?key|incorrect api key/i
// A key that works but has nothing left to spend, as DeepSeek, OpenRouter and xAI put it.
export const NO_CREDIT = /^402\b|insufficient (balance|credits?|funds)|requires more credits|used all available credits|monthly spending limit/i

// Why an agent left a turn, in words a person can act on. The engine's reason is the tool's own
// error, already cleaned; this decides how to say it, so a refused key does not read as a crash.
export function wallWhy(from: string, reason: string, agent = '') {
  if (/^(is |hit )/.test(reason)) return `${from} ${reason}`
  if (signedOut(agent, reason)) return `${from} is not signed in`
  if (LOGIN.has(agent) && BAD_KEY.test(reason)) return `${from} was set up with an API key its provider refused. The key is in ${from}’s own settings or this computer’s environment, not in Lunchbox: fix it there, or remove it to use your login`
  if (NO_CREDIT.test(reason)) return `${from} has no credit left on its API key. Add some with its provider`
  // Messages that already name the agent, such as "OpenCode is not installed on this computer".
  if (reason.toLowerCase().startsWith(from.toLowerCase())) return reason
  if (/\b40[13]\b|authentication fail|invalid (api )?key|incorrect api key|unauthori[sz]ed|invalid x-api-key/i.test(reason)) {
    return `${from} refused its API key (${reason.match(/\b40[13]\b/)?.[0] ?? 'not accepted'}). Check the key in Agents`
  }
  if (/already in use|is port \d+ in use|server process exited/i.test(reason)) {
    return `${from} could not start its background service, often because another copy of it is running. Close it and try again`
  }
  return `${from} stopped with an error: ${reason}`
}
