#!/usr/bin/env node
// Stands in for the claude, grok and codex binaries in the engine test. It prints the same
// stream formats the real CLIs do and records each call so the test can check the arguments.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const name = basename(process.argv[1]).replace(/\.(cmd|mjs)$/, '')
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log(`${name} 1.0.0`)
  process.exit(0)
}
// The two ways a plan is asked for: codex app-server and grok agent stdio.
if ((name === 'codex' && args[0] === 'app-server') || (name === 'grok' && args[0] === 'agent')) {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, args, home: process.env.CODEX_HOME ?? process.env.GROK_HOME, key: !!process.env[name === 'codex' ? 'OPENAI_API_KEY' : 'XAI_API_KEY'] }) + '\n')
  const resets = Math.floor(Date.now() / 1000) + 3600
  const answers = {
    initialize: {},
    'account/rateLimits/read': { rateLimits: { planType: 'plus', primary: { usedPercent: 14, windowDurationMins: 300, resetsAt: resets }, secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: resets }, rateLimitReachedType: null } },
    '_x.ai/billing': { config: { creditUsagePercent: 30, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: new Date(resets * 1000).toISOString() } }, subscription_tier: 'SuperGrok' },
  }
  let buf = ''
  process.stdin.on('data', (b) => {
    buf += b
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i))
      if (m.id) process.stdout.write(JSON.stringify({ id: m.id, result: answers[m.method] }) + '\n')
    }
  })
  await new Promise((done) => process.stdin.on('end', done))
  process.exit(0)
}
// FAKE_LOGIN=<folder>: signed out, in the words each tool uses, until its own sign in has run. An
// account in a folder of its own signs in there.
const proof = process.env.FAKE_LOGIN && join(process.env[{ claude: 'CLAUDE_CONFIG_DIR', grok: 'GROK_HOME' }[name] ?? 'CODEX_HOME'] ?? process.env.FAKE_LOGIN, `${name}-signed-in`)
const locked = proof && !existsSync(proof)
if (proof && name === 'claude' && args[0] === 'auth' && args[1] === 'login') {
  console.log('Opening browser to sign in…\nIf the browser didn’t open, visit: https://claude.example/oauth/authorize?code=true\n\nPaste code here if prompted >')
  await new Promise((done) => setTimeout(done, Number(process.env.FAKE_LOGIN_WAIT) || 200))
  if (existsSync(join(process.env.FAKE_LOGIN, 'refuse'))) { console.error('Login failed: the sign in was refused'); process.exit(1) }
  writeFileSync(proof, '')
  process.exit(0)
}
if (proof && name === 'grok' && args[0] === 'login') {
  console.log('Open https://grok.example/oauth and enter the code it shows:')
  const code = await new Promise((done) => process.stdin.once('data', (b) => done(String(b).trim())))
  if (code !== 'good-code') { console.error('Login failed: that code is not valid'); process.exit(1) }
  writeFileSync(proof, '')
  process.exit(0)
}
if (proof && name === 'grok' && args[0] === 'models') {
  console.log(locked ? 'You are not authenticated.' : 'grok-build')
  process.exit(0)
}
if (proof && name === 'codex' && args[0] === 'login' && !args[1]) {
  console.log('Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate:\n\nhttps://auth.example/oauth/authorize?id=1')
  await new Promise((done) => setTimeout(done, 200))
  writeFileSync(proof, '')
  process.exit(0)
}
if (locked && args[0] === (name === 'codex' ? 'login' : 'auth')) {
  console.log(name === 'codex' ? 'Not logged in' : JSON.stringify({ loggedIn: false, authMethod: 'none' }))
  process.exit(1)
}
if (locked) {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
  if (name === 'claude') {
    const text = 'Not logged in · Please run /login'
    out({ type: 'system', subtype: 'init', session_id: 'locked', model: 'claude-opus-5-6' })
    out({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text }] }, error: 'authentication_failed' })
    out({ type: 'result', subtype: 'success', is_error: true, result: text, usage: {} })
  } else {
    out({ type: 'thread.started', thread_id: 'locked' })
    out({ type: 'turn.started' })
    for (let n = 1; n <= 5; n++) out({ type: 'error', message: `Reconnecting... ${n}/5 (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header)` })
    out({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' } })
  }
  process.exit(1)
}
// Who is signed in, as each tool reports it, so stacked accounts read as real ones.
if (name === 'codex' && args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT')
  process.exit(0)
}
if (name === 'claude' && args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, email: process.env.CLAUDE_CONFIG_DIR ? 'work@example.com' : process.env.FAKE_WHO ?? 'me@example.com', subscriptionType: 'max' }))
  process.exit(0)
}
// Antigravity runs as an ACP server; the stand-in for that lives in its own file.
if (name === 'agy' && args[0] === 'acp') {
  await import('./fake-agy-acp.mjs')
  await new Promise(() => {})
} else if (name === 'agy') {
  if (args[0] === 'models') {
    console.log('Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nclaude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)')
    process.exit(0)
  }
  let asked = ''
  try { asked = readFileSync(0, 'utf8') } catch {}
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, args, input: asked }) + '\n')
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
  const text = 'Three sources agree: weekly caps are the main complaint.'
  out({ event: 'init', conversation_id: 'agy-session', init: { model: 'gemini-3.8-flash-high' } })
  out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: text } })
  out({ event: 'result', result: { status: 'SUCCESS', response: text, conversation_id: 'agy-session', usage: { input_tokens: 120, output_tokens: 18, cache_read_tokens: 900 } } })
  process.exit(0)
}
// Asked for plain text, the way one agent starts another from a shell: a short written answer.
if (args[args.indexOf('--output-format') + 1] === 'text') {
  console.log('The plan holds up. One risk: step 3 assumes the API key is already set.')
  process.exit(0)
}
const file = args[args.indexOf('--prompt-file') + 1]
let input = ''
if (args.includes('--prompt-file')) input = readFileSync(file, 'utf8')
else {
  try { input = readFileSync(0, 'utf8') } catch {}
}
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, args, input, home: process.env.CODEX_HOME }) + '\n')
const pause = Number(process.env.FAKE_DELAY ?? 0)
const sleep = (ms) => ms && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const say = (o) => { process.stdout.write(JSON.stringify(o) + '\n'); sleep(pause) }

// FAKE_SCRIPT=showcase plays one clean room for the README: Claude plans and asks two crewmates
// at once, Grok searches X, Codex builds a page and proves it with a passing test.
if (process.env.FAKE_SCRIPT === 'showcase') {
  const { showcase } = await import('./showcase.mjs')
  await showcase(name, input, args, say, sleep, pause)
  process.exit(0)
}

// FAKE_SCRIPT=progress: a long Claude turn as Claude Code streams it, thinking, writing a file
// through its tool input, then more thinking and a command, with progress shots taken between.
if (process.env.FAKE_SCRIPT === 'progress' && name === 'claude') {
  const se = (event) => say({ type: 'stream_event', event })
  const think = (n) => { se({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }); for (let t = 100; t <= n; t += 100) { say({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: t, estimated_tokens_delta: 100 }); sleep(120) } }
  say({ type: 'system', subtype: 'init', session_id: 'progress', model: 'claude-opus-5-5' })
  const write = (text) => { se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }); for (const w of text.split(/(?<= )/)) { se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } }); sleep(25) } }
  say({ type: 'system', subtype: 'status', status: 'requesting' })
  think(1200)
  write("I'll build the pricing page and prove it works.\n\n- [ ] Plan the tiers and the layout\n- [ ] Write the pricing page\n- [ ] Build it and run the tests\n- [ ] Check it at phone width\n")
  think(4200)
  write('- [x] Plan the tiers and the layout\n')
  think(600)
  se({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'w1', name: 'Write', input: {} } })
  const json = JSON.stringify({ file_path: process.cwd() + '/src/pages/pricing.tsx', content: 'export function Pricing() {\n  return <main />\n}\n'.repeat(200) })
  for (let i = 0; i < json.length; i += 160) { se({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(i, i + 160) } }); sleep(40) }
  se({ type: 'content_block_stop', index: 1 })
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: JSON.parse(json) }] } })
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'File created' }] } })
  write('- [x] Write the pricing page\n')
  say({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 2000, error_status: 529 })
  sleep(2500)
  say({ type: 'system', subtype: 'status', status: 'requesting' })
  think(1200)
  se({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'b1', name: 'Bash', input: {} } })
  se({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command": "npm run build && npx playwright test pricing"}' } })
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm run build && npx playwright test pricing' } }] } })
  sleep(3000)
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'built\n4 passed\nexit code 0' }] } })
  write('- [x] Build it and run the tests\n')
  think(2000)
  write('- [x] Check it at phone width\n\nThe pricing page is in src/pages/pricing.tsx and its four tests pass.')
  const reply = 'The pricing page is in src/pages/pricing.tsx and its four tests pass.'
  say({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: 'progress', total_cost_usd: 0.2, usage: { input_tokens: 6, output_tokens: 3900 } })
  process.exit(0)
}

// FAKE_SCRIPT=prose: one long written answer as it streams, with every kind of block forming on the
// way: paragraphs, a heading, a list, a code fence, a command and a file edit between them.
if (process.env.FAKE_SCRIPT === 'prose' && name === 'claude') {
  const se = (event) => say({ type: 'stream_event', event })
  const write = (text) => { se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }); for (const w of text.split(/(?<= )/)) { se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } }); sleep(22) } }
  const tool = (id, name, input, result) => {
    say({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
    sleep(700)
    say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result }] } })
  }
  const parts = [
    'The date parser reads the month before the day, which is why every date after the twelfth fails. Here is what I found and what I changed.\n\n## What goes wrong\n\n',
    '- `parseDate` splits on the slash and trusts the order\n- the locale is never passed down from the form\n- the test file only covers January, so nothing caught it\n\n',
    'The fix is small. The parser takes the locale and picks the order from it:\n\n```ts\nexport function parseDate(text: string, locale = \'en-GB\') {\n  const [a, b, year] = text.split(\'/\').map(Number)\n  const dayFirst = locale !== \'en-US\'\n  return new Date(year, (dayFirst ? b : a) - 1, dayFirst ? a : b)\n}\n```\n\n',
    'I also added the missing cases to the test file and ran the suite.\n\n1. Dates after the twelfth in both orders\n2. The last day of February in a leap year\n3. An empty string, which now returns null\n\n',
    'All of it passes. The form now sends its locale, so the parser no longer has to guess.',
  ]
  say({ type: 'system', subtype: 'init', session_id: 'prose', model: 'claude-sonnet-5-5' })
  write(parts[0]); write(parts[1])
  tool('r1', 'Read', { file_path: process.cwd() + '/src/date.ts' }, 'export function parseDate')
  write(parts[2])
  tool('e1', 'Edit', { file_path: process.cwd() + '/src/date.ts', old_string: 'a', new_string: 'b' }, 'File updated')
  write(parts[3])
  tool('b1', 'Bash', { command: 'npm test -- date' }, '9 passed\nexit code 0')
  write(parts[4])
  const reply = parts.join('')
  say({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: 'prose', total_cost_usd: 0.04, usage: { input_tokens: 6, output_tokens: 420, cache_read_input_tokens: 14200, cache_creation_input_tokens: 300 } })
  process.exit(0)
}

// FAKE_SCRIPT=theme: Claude answers the theme brief with a designed theme in a lunchbox-theme block.
if (process.env.FAKE_SCRIPT === 'theme' && name === 'claude') {
  const theme = { name: 'Harbour', note: 'Tar, rope and signal orange', base: '#2f4a5a', tint: 0.022,
    night: { block: '#e9dcc2', accent: '#ff7a3d', ascii: ['#2f4a5a', '#6f8fa0', '#e9dcc2', '#ff7a3d'] },
    day: { block: '#1f3340', accent: '#e8611f', ascii: ['#b9c9d2', '#6f8fa0', '#1f3340', '#e8611f'] } }
  const reply = 'From a working harbour at dusk: tarred wood, hemp rope and the orange of a signal buoy.\n\n```lunchbox-theme\n' + JSON.stringify(theme, null, 2) + '\n```'
  say({ type: 'system', subtype: 'init', session_id: 'theme', model: 'claude-sonnet-5-5' })
  say({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: 'theme', total_cost_usd: 0.01, usage: { input_tokens: 6, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
  process.exit(0)
}

// FAKE_SCRIPT=rich: one reply with everything a reply can hold, and the things that used to leak
// into one: a table, a rule, emphasis, a quote, code, a very long word and terminal leftovers.
if (process.env.FAKE_SCRIPT === 'rich' && name === 'claude') {
  const reply = [
    '\x1b[32mHere is the comparison\x1b[0m you asked for, with *one* caveat and a **bold** claim.<|im_end|>',
    '| Agent | Best at | Cost per turn |\n|---|---|---:|\n| Claude | Careful edits and long reasoning across many files | `$0.04` |\n| Codex | Building, running and fixing tests | `$0.02` |\n| Grok | Live search | free |',
    '---',
    '> Limits are the top complaint.\n>\n> Second paragraph of the quote.',
    '```ts\nexport const answer = (question: string) => question.length > 40 ? "a very long line of code that runs past the edge of the column so it has to scroll sideways" : "short"\n```',
    'A link that never breaks: https://example.com/' + 'a-very-long-path-segment/'.repeat(8) + ' and a word ' + 'Donaudampfschifffahrtsgesellschaft'.repeat(4) + '.',
    '1. First step\n2. Second step\n   ```\n   npm test\n   ```',
    'سلام، این یک جمله فارسی است. 👨‍👩‍👧 done.',
  ].join('\n\n')
  say({ type: 'system', subtype: 'init', session_id: 'rich', model: 'claude-sonnet-5-5' })
  say({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: 'rich', total_cost_usd: 0.01, usage: { input_tokens: 6, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
  process.exit(0)
}

// FAKE_SCRIPT=code: one reply with code in the languages people paste most, for the colours, and
// words that repeat, for find. A later message gets a short answer.
if (process.env.FAKE_SCRIPT === 'code' && name === 'claude' && !/^Shell: /m.test(input)) {
  const first = !args.includes('--resume')
  const reply = first ? [
    'The parser reads the month before the day. Here is the fix, the config it needs and how to check it.',
    '```ts\n// Picks the order from the locale, so 13/02 is a date again.\nexport function parseDate(text: string, locale = \'en-GB\'): Date | null {\n  const [a, b, year] = text.split(\'/\').map(Number)\n  if (!year) return null\n  const dayFirst = locale !== \'en-US\'\n  return new Date(year, (dayFirst ? b : a) - 1, dayFirst ? a : b)\n}\n```',
    '```json\n{\n  "name": "dates",\n  "version": "1.4.0",\n  "strict": true,\n  "retries": 3,\n  "locales": ["en-GB", "sv-SE"]\n}\n```',
    '```py\ndef parse_date(text: str, day_first: bool = True) -> date | None:\n    """Same rule as the parser in the app."""\n    a, b, year = (int(p) for p in text.split("/"))  # raises on junk\n    return date(year, b if day_first else a, a if day_first else b)\n```',
    '```bash\n# Run the parser tests, then the whole suite\nnpm test -- parseDate && echo "parser ok: $?"\nfor f in src/*.ts; do wc -l "$f"; done\n```',
    '```css\n@media (hover: hover) {\n  .date:hover { color: #f2f0ea; padding: 4px 12px; }\n}\n/* the field */\n.date::after { content: "dd/mm"; opacity: .5 }\n```',
    '```diff\n@@ -3,2 +3,3 @@ export function parseDate\n-  return new Date(year, a - 1, b)\n+  const dayFirst = locale !== \'en-US\'\n+  return new Date(year, (dayFirst ? b : a) - 1, dayFirst ? a : b)\n```',
    'And a prompt for the release note, ready to paste:',
    '```text\nWrite a release note for version 1.4.0 of the dates package. Say in two sentences that dates after the twelfth of a month are read correctly again, and that the form now sends its locale. Plain words, no headings, no list.\n\nEnd with one line on how to upgrade.\n```',
    'The parser now takes the locale from the form. I ran the parser tests and the rest of the suite.',
  ].join('\n\n') : 'Yes. The parser falls back to en-GB when the form sends no locale, so old forms keep working.'
  say({ type: 'system', subtype: 'init', session_id: 'code', model: 'claude-sonnet-5-5' })
  say({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: 'code', total_cost_usd: 0.01, usage: { input_tokens: 6, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
  process.exit(0)
}

// FAKE_SCRIPT=saving: Claude Code as the saving code meets it. A new session writes its whole
// start to the cache, for five minutes when asked to and an hour otherwise; a resumed one reads
// it back. A line starting "Run:" in the request runs that command the way Claude Code does, through the hook
// the room registered. A ping, which is a resume into a copy of the session, only reads.
if (process.env.FAKE_SCRIPT === 'saving' && name === 'claude') {
  const { execSync } = await import('node:child_process')
  const resumed = args.includes('--resume')
  const short = process.env.FORCE_PROMPT_CACHING_5M === '1'
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ saving: true, resumed, short, fork: args.includes('--fork-session') }) + '\n')
  const read = resumed ? 44000 : 14000
  const written = resumed ? 500 : 30000
  const usage = { input_tokens: 6, output_tokens: 20, cache_read_input_tokens: read, cache_creation_input_tokens: written, cache_creation: { ephemeral_5m_input_tokens: short ? written : 0, ephemeral_1h_input_tokens: short ? 0 : written } }
  say({ type: 'system', subtype: 'init', session_id: 'saving-session', model: 'claude-sonnet-5-5' })
  const command = input.match(/^Run: (.+)$/m)?.[1]
  let text = 'ok'
  if (command) {
    const hook = args.includes('--settings') ? JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8')).hooks.PreToolUse[0].hooks[0].url : null
    const asked = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }
    const answer = hook ? await (await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(asked) })).json() : {}
    const real = answer.hookSpecificOutput?.updatedInput?.command ?? command
    say({ type: 'assistant', message: { usage, content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command } }] } })
    let out = ''
    let code = 0
    try { out = execSync(real, { encoding: 'utf8', shell: '/bin/sh', stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { out = `${e.stdout ?? ''}${e.stderr ?? ''}`; code = e.status ?? 1 }
    say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: code ? `Exit code ${code}\n${out}` : out, is_error: code !== 0 }] } })
    text = `Ran it: ${out.length} characters, exit ${code}, rewritten ${real !== command}.`
  }
  say({ type: 'assistant', message: { usage, content: [{ type: 'text', text }] } })
  const row = { inputTokens: 6, outputTokens: 20, cacheReadInputTokens: read, cacheCreationInputTokens: written, cacheCreationEphemeral1hInputTokens: short ? 0 : written, costUSD: 0.02 }
  say({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'saving-session', usage, modelUsage: { 'claude-sonnet-5-5': row } })
  process.exit(0)
}

// FAKE_SCRIPT=subagents: Claude splits the work across three subagents and reports back.
if (process.env.FAKE_SCRIPT === 'subagents' && name === 'claude') {
  const tasks = [['a', 'Map where auth tokens are checked', 'Explore', 'haiku'], ['b', 'Write tests for the token parser', 'general-purpose', 'sonnet'], ['c', 'Review the session middleware', 'code-reviewer', 'opus']]
  say({ type: 'system', subtype: 'init', session_id: 'subs' })
  say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Splitting this into three parts that can run at once.' }, ...tasks.map(([id, description, subagent_type, model]) => ({ type: 'tool_use', id, name: 'Task', input: { description, prompt: description, subagent_type, model } }))] } })
  const steps = [['a', 'Grep', { pattern: 'verifyToken' }], ['b', 'Read', { file_path: 'src/auth/token.ts' }], ['c', 'Read', { file_path: 'src/middleware/session.ts' }], ['a', 'Read', { file_path: 'src/auth/guard.ts' }], ['b', 'Write', { file_path: 'test/token.test.ts' }], ['b', 'Bash', { command: 'npm test -- token' }], ['c', 'Grep', { pattern: 'expires' }]]
  for (const [parent, tool, input] of steps) { sleep(900); say({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id: parent + tool, name: tool, input }] } }) }
  sleep(1200)
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'Tokens are checked in src/auth/guard.ts and token.ts.' }] } })
  sleep(Number(process.env.SUBS_HOLD ?? 0))
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: '6 tests written, all passing.' }] } })
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c', content: 'Sessions never expire when the clock is skewed; one fix suggested.' }] } })
  say({ type: 'assistant', message: { content: [{ type: 'text', text: '\n\nAll three are back. Tokens are checked in two places, the parser now has six passing tests, and the review found one real bug: sessions never expire when the clock is skewed.' }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'subs', total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 80 } })
  process.exit(0)
}

// The room's tools: Claude Code gets the address in a config file, Codex as a setting with the token in the environment.
const codexUrl = args.find((a) => a.startsWith('mcp_servers.lunchbox.url='))
const mcp = args.includes('--mcp-config') ? JSON.parse(((v) => (v.trim().startsWith('{') ? v : readFileSync(v, 'utf8')))(args[args.indexOf('--mcp-config') + 1])).mcpServers.lunchbox.url
  : codexUrl && process.env.LUNCHBOX_HANDS_TOKEN ? `${JSON.parse(codexUrl.split('=').slice(1).join('='))}/${process.env.LUNCHBOX_HANDS_TOKEN}` : null

// The agent opens a page in its own browser tab, stays on it for a moment and says what it read.
if (mcp && input.includes('Browse:')) {
  let id = 0
  const call = async (tool, args) => (await (await fetch(mcp, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: tool, arguments: args } }) })).json()).result.content[0].text
  const url = `${input.match(/Browse:\s*(https?:\/\/[\d.]+:\d+)/)[1]}/${name}`
  await call('browser_open', { url })
  sleep(Number(process.env.FAKE_BROWSE ?? 0))
  const text = `${name} read: ${(await call('browser_read', {})).split('\n')[0]}`
  if (name === 'codex') {
    say({ type: 'thread.started', thread_id: 'thread-1' })
    say({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text } })
    say({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } })
  } else {
    say({ type: 'system', subtype: 'init', session_id: `${name}-session`, model: 'fake' })
    say({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
    say({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: `${name}-session`, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20 } })
  }
  process.exit(0)
}

// A line starting "Shell:" in the request is a command the agent runs in its own shell. Claude
// Code asks the room's hook first, as the real one does; the others have no hook and just run it,
// with the PATH the room gave them.
const shell = input.match(/^Shell: (.+)$/m)?.[1]
if (shell && name !== 'codex') {
  const { spawnSync } = await import('node:child_process')
  const hook = args.includes('--settings') ? JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8')).hooks.PreToolUse[0].hooks[0].url : null
  const asked = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: shell } }
  const answer = hook ? await (await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(asked) })).json() : {}
  const refused = answer.hookSpecificOutput?.permissionDecision === 'deny' ? answer.hookSpecificOutput.permissionDecisionReason : ''
  say({ type: 'system', subtype: 'init', session_id: `${name}-session`, model: 'fake' })
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 's1', name: 'Bash', input: { command: shell } }] } })
  let out = refused
  let code = 1
  if (!refused) {
    const ran = spawnSync('/bin/sh', ['-c', shell], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, FAKE_LOG: '' } })
    out = `${ran.stdout}${ran.stderr}`
    code = ran.status ?? 1
  }
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: code ? `Exit code ${code}\n${out}` : out, is_error: code !== 0 }] } })
  const text = refused ? 'I could not run that.' : `Ran it, exit ${code}.`
  say({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: `${name}-session`, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20 } })
  process.exit(0)
}

// FAKE_CODEX_HOME: the stacked account in that folder has allowance left; every other is at its limit.
if (name === 'codex' && process.env.FAKE_CODEX_HOME && process.env.CODEX_HOME === process.env.FAKE_CODEX_HOME) {
  say({ type: 'thread.started', thread_id: 'thread-work' })
  say({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Done on the second account.' } })
  say({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } })
  process.exit(0)
}

if (name === 'codex') {
  say({ type: 'thread.started', thread_id: 'thread-1' })
  // FAKE_SCRIPT=cut: Codex runs a command and, unless told to stay quiet, writes half a reply before the limit.
  if (process.env.FAKE_SCRIPT === 'cut') {
    say({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'npm run build', aggregated_output: 'ok', exit_code: 0, status: 'completed' } })
    if (!process.env.FAKE_QUIET) say({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Built it. Next I will deploy the' } })
  }
  say({ type: 'error', message: "You've hit your usage limit. Try again in 2 hours." })
  process.exit(1)
}

// Brought in by the main agent for one task: report back. Checked first, because the briefing
// quotes the person's message, which may hold the words the main agent reacts to.
if (input.includes('brought you in for this:')) {
  const text = `Done: drafted the launch post in 42 words.`
  say({ type: 'system', subtype: 'init', session_id: `${name}-session`, model: 'fake' })
  say({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: `${name}-session`, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20 } })
  process.exit(0)
}

// The main agent brings a crewmate in through the room's tool and passes on its report.
if (mcp && input.includes('Bring:')) {
  let id = 0
  const rpc = async (method, params) => (await fetch(mcp, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })).json()
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } })
  say({ type: 'system', subtype: 'init', session_id: `${name}-session`, model: 'fake' })
  const got = (await rpc('tools/call', { name: 'bring_in', arguments: { agent: 'grok', task: 'Draft the launch post', context: 'Keep it under 50 words.' } })).result.content[0].text
  const text = `Grok reported: ${got}`
  say({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: `${name}-session`, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20 } })
  process.exit(0)
}

// Claude writes, asks Codex mid-turn through the room's tool, then carries on with the answer.
if (mcp && input.includes('Consult:') && name === 'claude') {
  let id = 0
  const rpc = async (method, params) => (await fetch(mcp, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })).json()
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } })
  const se = (event) => say({ type: 'stream_event', event })
  const write = (text) => { se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }); for (const w of text.split(/(?<= )/)) { se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } }); sleep(30) } }
  say({ type: 'system', subtype: 'init', session_id: `${name}-session`, model: 'fake' })
  write('I built the island and rendered six views. For a second opinion I will ask a crewmate for the weakest points.')
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'mcp__lunchbox__ask_crewmate', input: { agent: 'codex', question: 'Name the three weakest points in the renders.' } }] } })
  const got = (await rpc('tools/call', { name: 'ask_crewmate', arguments: { agent: 'codex', question: 'Name the three weakest points in the renders.' } })).result.content[0].text
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: got }] } })
  sleep(1500)
  write('Codex is right about the cliffs. I broke them up with ledges and planted paths, and re-rendered the north view.')
  const text = 'I built the island and rendered six views. For a second opinion I will ask a crewmate for the weakest points.\n\nCodex is right about the cliffs. I broke them up with ledges and planted paths, and re-rendered the north view.'
  say({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: `${name}-session`, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20 } })
  process.exit(0)
}

if (mcp && input.includes('Borrow:')) {
  let id = 0
  const rpc = async (method, params) => {
    const res = await fetch(mcp, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })
    return res.json()
  }
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } })
  const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name)
  say({ type: 'system', subtype: 'init', session_id: `${name}-session`, model: 'fake' })
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'm1', name: 'mcp__lunchbox__search_x', input: { query: 'agent limits' } }] } })
  const found = (await rpc('tools/call', { name: 'search_x', arguments: { query: 'agent limits' } })).result.content[0].text
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'm1', content: found }] } })
  const text = `Grok found: ${found}\nTools: ${tools.join(', ')}`
  say({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  say({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: `${name}-session`, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20 } })
  process.exit(0)
}

let reply
if (input.includes('asks you:')) reply = '212 posts this week. Most complain about limits.'
else if (input.includes('crewmates answered above')) reply = 'Limits are the top complaint.\n- [x] Research\nAll tests pass.'
else if (input.includes('prove that')) reply = 'I could not run them here.'
// Whoever leads asks a crewmate, never itself, so the handoff happens whichever agent the router picks.
else reply = `Let me check what people say first.\n- [ ] Research\n- [ ] Build\n@${name === 'grok' ? 'claude' : 'grok'}: what are people saying about AI agent limits?`

const session = `${name}-session`
say({ type: 'system', subtype: 'init', session_id: session, model: 'fake' })
sleep(pause * 8)
if (input.includes('asks you:')) {
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'run_terminal_command', input: { command: 'x-search "agent limits" --since 7d --count' } }] } })
  sleep(pause * 10)
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '212', is_error: false }] } })
}
for (const word of reply.split(/(?<= )/)) say({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } } })
say({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })
// Shaped like a real Claude Code turn: the long system prompt comes back from cache, the new prompt is written.
const fresh = Math.round(input.length / 4)
const usage = { input_tokens: 6, output_tokens: Math.round(reply.length / 4), cache_read_input_tokens: 14200, cache_creation_input_tokens: fresh }
const modelUsage = { 'claude-sonnet-5-5': { inputTokens: 6, outputTokens: usage.output_tokens, cacheReadInputTokens: 14200, cacheCreationInputTokens: fresh, costUSD: 0.01 } }
let cost = 0.01
// FAKE_RUNNING is a file: with it the cost and per model rows run on across resumes of a session,
// the way Claude Code reports them, while usage stays the turn's own.
if (process.env.FAKE_RUNNING && name === 'claude') {
  let before = {}
  try { before = JSON.parse(readFileSync(process.env.FAKE_RUNNING, 'utf8')) } catch {}
  const row = modelUsage['claude-sonnet-5-5']
  for (const k of Object.keys(row)) row[k] += before[k] ?? 0
  cost = row.costUSD
  writeFileSync(process.env.FAKE_RUNNING, JSON.stringify(row))
}
say({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: session, total_cost_usd: cost, usage, modelUsage })
