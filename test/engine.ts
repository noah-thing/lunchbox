import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Act, Event } from '../shared/types'

// A whole room against stand-in CLIs: Codex is out of quota, Claude takes over, asks Grok,
// carries on with the answer, and claims passing tests that nothing ran.
test('room: handover, handoff, resume and proof', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-engine-'))
  const bin = join(root, 'bin')
  const agent = join(process.cwd(), 'test', 'fake-agent.mjs')
  chmodSync(agent, 0o755)
  require('node:fs').mkdirSync(bin)
  for (const name of ['claude', 'codex', 'grok']) symlinkSync(agent, join(bin, name))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  process.env.FAKE_LOG = join(root, 'calls.jsonl')

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const plain = { seal: (t: string) => t, open: (t: string) => t }
  const store = new Store(join(root, 'data'), plain)
  const sent: string[] = []
  const engine = new Engine(store, { emit: (c) => sent.push(c), notify: () => {}, packs: () => [] })
  const agents = await engine.refresh()
  assert.ok(['claude', 'codex', 'grok'].every((id) => agents.find((a) => a.id === id)?.ready))

  store.saveSettings({ route: 'order' })
  const room = engine.create({ crew: ['codex', 'claude', 'grok'], workspace: root })
  engine.send(room.id, 'Find out what people think of agent limits', 'workspace')
  await engine.idle(room.id)

  const events = store.events(room.id)
  const kinds = events.map((e) => e.kind)
  assert.deepEqual(kinds, ['you', 'wall', 'say', 'hands', 'say', 'decide'])

  const wall = events[1] as Extract<typeof events[number], { kind: 'wall' }>
  assert.equal(wall.from, 'codex')
  assert.equal(wall.to, 'claude')
  assert.ok(store.spent.codex.until > Date.now() + 3600e3)

  const hands = events[3] as Extract<typeof events[number], { kind: 'hands' }>
  assert.equal(hands.to, 'grok')
  assert.match(hands.answer, /212 posts/)

  const last = events[4] as Extract<typeof events[number], { kind: 'say' }>
  assert.equal(last.proof?.[0].ok, false)

  const meta = store.room(room.id)!
  assert.equal(meta.name, 'Find out what people think of agent limits')
  assert.ok(meta.blocks.some((b) => b.id === 'brief'))
  assert.ok(meta.blocks.some((b) => b.id.startsWith('answer-')))

  const calls = readFileSync(process.env.FAKE_LOG!, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(calls.map((c) => c.name), ['codex', 'claude', 'grok', 'claude'])
  assert.ok(calls[0].args.includes('workspace-write'))
  assert.ok(calls[1].input.includes('@grok'), 'claude is told about its crew')
  assert.ok(calls[2].args.includes('--prompt-file'))
  assert.ok(calls[3].args.includes('--resume') && calls[3].args.includes('claude-session'), 'second claude turn resumes')
  assert.ok(!calls[3].input.includes('The conversation so far'), 'resumed turn only gets the delta')

  assert.equal(engine.search('212 posts')[0]?.room, room.id)
  const fork = engine.fork(room.id, events[3].id)!
  assert.equal(store.events(fork.id).length, 4)
  assert.ok(engine.skill(room.id)?.steps.includes('Research'))

  // The open decision marks the room as waiting and fills the inbox; answering it clears both.
  assert.equal(engine.summaries().find((r) => r.id === room.id)?.waiting, true)
  assert.equal(engine.inbox().find((w) => w.room === room.id)?.items[0]?.kind, 'decide')
  engine.decide(room.id, events[5].id, 0, 'plan')
  assert.equal(engine.summaries().find((r) => r.id === room.id)?.waiting, false)
  assert.equal(engine.inbox().some((w) => w.room === room.id), false)
  await engine.idle(room.id)
  store.flush()
})

// Claude borrows Grok's X search through the room's MCP server, mid-turn, and finishes with it.
test('room: borrowed hands over MCP', { skip: process.platform === 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-hands-'))
  const bin = join(root, 'bin')
  const agent = join(process.cwd(), 'test', 'fake-agent.mjs')
  require('node:fs').mkdirSync(bin)
  for (const name of ['claude', 'codex', 'grok']) symlinkSync(agent, join(bin, name))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const { Hands } = await import('../electron/hands')
  const hands = new Hands()
  await hands.start()
  // A failing assertion must not leave the server open and the run hanging.
  t.after(() => { hands.stop(); delete process.env.FAKE_LOG })
  const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] }, hands)
  await engine.refresh()

  const room = engine.create({ crew: ['claude', 'grok'], workspace: root })
  engine.send(room.id, '@claude Borrow: what do people on X say about agent limits?', 'workspace')
  await engine.idle(room.id)

  const events = store.events(room.id)
  assert.deepEqual(events.map((e) => e.kind), ['you', 'hands', 'say'])
  assert.equal((events[0] as Extract<typeof events[number], { kind: 'you' }>).cat, 'live')
  const borrowed = events[1] as Extract<typeof events[number], { kind: 'hands' }>
  assert.equal(borrowed.via, 'tool')
  assert.equal(borrowed.from, 'claude')
  assert.equal(borrowed.to, 'grok')
  assert.match(borrowed.ask, /^Search X for: agent limits/)
  const said = events[2] as Extract<typeof events[number], { kind: 'say' }>
  assert.match(said.text, /Grok found: 212 posts/)
  // Codex is set up but not in this room, so there is no make_image.
  assert.match(said.text, /Tools: ask_crewmate, bring_in, search_x, search_web, propose_flow, room_memory, remember/)
  assert.ok(said.acts.some((a) => a.t === 'tool' && a.name === 'mcp__lunchbox__search_x'))

  engine.send(room.id, 'What is trending on X today?', 'workspace')
  await engine.idle(room.id)
  const routed = store.events(room.id).filter((e) => e.kind === 'you').at(-1) as Extract<typeof events[number], { kind: 'you' }>
  assert.equal(routed.lead, 'claude', 'the main agent takes every message nobody is named in')

  // The main agent brings Grok in for one task; Grok gets a briefing, not the conversation.
  const log = join(root, 'calls.jsonl')
  process.env.FAKE_LOG = log
  const before = store.events(room.id).length
  engine.send(room.id, 'Bring: get the launch post drafted', 'workspace')
  await engine.idle(room.id)
  const after = store.events(room.id).slice(before)
  assert.deepEqual(after.map((e) => e.kind), ['you', 'joined', 'say', 'left', 'say'])
  const joined = after[1] as Extract<typeof events[number], { kind: 'joined' }>
  assert.deepEqual([joined.by, joined.who, joined.task], ['claude', 'grok', 'Draft the launch post'])
  assert.match((after[4] as Extract<typeof events[number], { kind: 'say' }>).text, /Grok reported: Done: drafted the launch post/)
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const grok = calls.find((c) => c.name === 'grok')
  assert.match(grok.input, /You are joining this room for one task/)
  assert.match(grok.input, /Keep it under 50 words/)
  assert.doesNotMatch(grok.input, /The conversation so far|Since your last turn/, 'a joiner never gets the transcript')
  store.flush()
})

// Checkpoints before each message, a rewind that puts files back, and an undo of the rewind.
test('room: checkpoints, rewind and project memory', { skip: process.platform === 'win32' }, async () => {
  const { writeFileSync, existsSync, readFileSync: read } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-snap-'))
  const work = join(root, 'work')
  require('node:fs').mkdirSync(work)
  const bin = join(root, 'bin')
  require('node:fs').mkdirSync(bin)
  symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, 'claude'))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  writeFileSync(join(work, 'page.html'), '<h1>v1</h1>')

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const { Snapshots } = await import('../electron/snap')
  const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] }, undefined, new Snapshots(join(root, 'snaps')))
  await engine.refresh()
  const room = engine.create({ crew: ['claude'], workspace: work })

  engine.send(room.id, 'Make the heading say hello', 'workspace', { files: [join(work, 'page.html')] })
  await engine.idle(room.id)
  const first = store.events(room.id)[0] as Extract<ReturnType<typeof store.events>[number], { kind: 'you' }>
  assert.deepEqual(first.files, [join(work, 'page.html')])
  assert.equal(store.room(room.id)!.checkpoints?.[0].event, first.id)

  writeFileSync(join(work, 'page.html'), '<h1>hello</h1>')
  writeFileSync(join(work, 'extra.css'), 'h1{}')
  assert.deepEqual((await engine.changedSince(room.id, first.id)).sort(), ['extra.css', 'page.html'])
  const diff = await engine.changesFor(room.id, first.id)
  const page = diff.find((f) => f.path === 'page.html')!
  assert.equal(page.status, 'modified')
  assert.deepEqual([page.added, page.removed], [1, 1])
  assert.match(page.patch, /^-<h1>v1<\/h1>$/m)
  assert.match(page.patch, /^\+<h1>hello<\/h1>$/m)
  assert.equal(diff.find((f) => f.path === 'extra.css')?.status, 'added')

  const r = await engine.rewind(room.id, { event: first.id })
  assert.equal(read(join(work, 'page.html'), 'utf8'), '<h1>v1</h1>')
  assert.ok(!existsSync(join(work, 'extra.css')))
  assert.equal(r.removed, 1)
  await engine.rewind(room.id, { ref: r.undo })
  assert.equal(read(join(work, 'page.html'), 'utf8'), '<h1>hello</h1>')
  assert.ok(existsSync(join(work, 'extra.css')))

  assert.deepEqual(engine.setProject(room.id, true), ['AGENTS.md'])
  assert.match(read(join(work, 'AGENTS.md'), 'utf8'), /Make the heading say hello/)
  engine.setProject(room.id, false)
  // A file that only held the room's memory is removed along with it.
  assert.equal(existsSync(join(work, 'AGENTS.md')), false)
  store.flush()
})

// A saved flow runs its steps in order in a room of its own, each step after the last settled.
test('flows: steps run in order and the run is recorded', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-flow-'))
  const bin = join(root, 'bin')
  require('node:fs').mkdirSync(bin)
  for (const name of ['claude', 'grok']) symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, name))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const { Flows } = await import('../electron/flows')
  const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
  await engine.refresh()
  const notes: string[] = []
  const flows = new Flows(store, engine, { emit: () => {}, notify: (_t, body) => notes.push(body) })

  const flow = flows.put({ name: 'Digest', steps: [{ to: 'grok', text: 'What is new on {{date}}?' }, { to: 'claude', text: 'Sum it up. Last time: {{last}}' }], crew: ['claude', 'grok'], workspace: root, access: 'plan', every: 'day', at: '08:00' })
  assert.ok(flow.next && flow.next > Date.now())
  const run = flows.run(flow.id)
  assert.equal(await run.done, true)
  const you = store.events(run.room).filter((e) => e.kind === 'you') as Extract<ReturnType<typeof store.events>[number], { kind: 'you' }>[]
  assert.equal(you.length, 2)
  assert.ok(you[0].text.startsWith('@grok ') && !you[0].text.includes('{{date}}'))
  assert.match(you[1].text, /nothing yet, this is the first run/)
  assert.equal(you[0].from, 'flow')
  assert.equal(store.room(run.room)!.flow, flow.id)
  assert.equal(flows.list()[0].runs[0].ok, true)
  assert.deepEqual(notes, ['Flow finished'])

  const again = flows.run(flow.id)
  await again.done
  const second = store.events(again.room).filter((e) => e.kind === 'you')[1] as Extract<ReturnType<typeof store.events>[number], { kind: 'you' }>
  assert.ok(!second.text.includes('first run'), '{{last}} carries the previous run')
  store.flush()
})

// Side by side: Codex is out, and its slot must not be handed to someone who is already answering.
test('room: a failed side by side slot stays empty', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-arena-'))
  const bin = join(root, 'bin')
  const agent = join(process.cwd(), 'test', 'fake-agent.mjs')
  require('node:fs').mkdirSync(bin)
  for (const name of ['claude', 'codex', 'grok']) symlinkSync(agent, join(bin, name))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
  await engine.refresh()
  const room = engine.create({ crew: ['codex', 'claude', 'grok'], workspace: root })
  engine.send(room.id, 'testing', 'workspace', { arena: true })
  await engine.idle(room.id)

  const events = store.events(room.id)
  const said = events.filter((e) => e.kind === 'say').map((e) => (e as { who: string }).who).sort()
  assert.deepEqual(said, ['claude', 'grok'])
  const wall = events.find((e) => e.kind === 'wall') as Extract<typeof events[number], { kind: 'wall' }>
  assert.equal(wall.from, 'codex')
  assert.equal(wall.to, '')
  assert.ok(wall.arena)
  store.flush()
})

// A message sent while the agent is still working reaches it on its next, resumed turn.
test('room: a message sent mid-turn is not lost', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-heard-'))
  const bin = join(root, 'bin')
  require('node:fs').mkdirSync(bin)
  symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, 'claude'))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  const log = (process.env.FAKE_LOG = join(root, 'calls.jsonl'))
  process.env.FAKE_DELAY = '20'

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const { resetPath } = await import('../electron/system')
  resetPath()
  const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
  await engine.refresh()

  const room = engine.create({ crew: ['claude'], workspace: root })
  engine.send(room.id, 'Fix the login bug', 'workspace')
  while (!existsSync(log)) await new Promise((r) => setTimeout(r, 10))
  engine.send(room.id, 'Also update the README', 'workspace')
  assert.deepEqual(engine.live(room.id).queued.map((q) => q.text), ['Also update the README'], 'shown as queued under the live turn')
  assert.equal(store.events(room.id).filter((e) => e.kind === 'you').length, 1, 'and not in the room yet')
  await engine.idle(room.id)
  delete process.env.FAKE_DELAY

  assert.deepEqual(engine.live(room.id).queued, [])
  const said = store.events(room.id).filter((e) => e.kind === 'you' || e.kind === 'say').map((e) => e.kind === 'you' ? e.text : 'reply')
  assert.deepEqual(said, ['Fix the login bug', 'reply', 'Also update the README', 'reply'], 'the transcript keeps the order things were answered in')

  const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(calls.length, 2)
  assert.ok(!calls[0].input.includes('Also update the README'), 'the first turn started before the second message')
  assert.ok(calls[1].args.includes('--resume'), 'the second turn resumes')
  assert.ok(calls[1].input.includes('Also update the README'), 'and is given the message sent while it worked')
  store.flush()
})

// Stop ends the turn and drops what was queued behind it; the queued text goes back to the
// message box, never into the room unanswered. Edit takes one queued message back the same way.
test('room: stop and edit hand queued messages back', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-queue-'))
  const bin = join(root, 'bin')
  require('node:fs').mkdirSync(bin)
  symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, 'claude'))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  const log = (process.env.FAKE_LOG = join(root, 'calls.jsonl'))
  process.env.FAKE_DELAY = '200'

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const { resetPath } = await import('../electron/system')
  resetPath()
  const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
  await engine.refresh()

  const room = engine.create({ crew: ['claude'], workspace: root })
  engine.send(room.id, 'Fix the login bug', 'workspace')
  while (!existsSync(log)) await new Promise((r) => setTimeout(r, 10))
  engine.send(room.id, 'Then the README', 'workspace')
  engine.send(room.id, 'And the changelog', 'workspace')
  const queued = engine.live(room.id).queued
  assert.equal(queued.length, 2)

  engine.takeBack(room.id, queued[1].id)
  assert.deepEqual(engine.live(room.id).queued.map((q) => q.text), ['Then the README'])
  assert.equal(engine.live(room.id).back?.text, 'And the changelog')

  engine.stop(room.id)
  await engine.idle(room.id)
  delete process.env.FAKE_DELAY
  assert.deepEqual(engine.live(room.id).queued, [])
  assert.equal(engine.live(room.id).back?.text, 'Then the README', 'stop hands the queued message back')
  const asked = store.events(room.id).filter((e) => e.kind === 'you').map((e) => (e as { text: string }).text)
  assert.deepEqual(asked, ['Fix the login bug'], 'nothing queued lands in the room unanswered')
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1, 'and no agent ran for it')
  store.flush()
})

// An agent can offer a flow once per room. Accepting the card creates it with the room's crew
// and folder, and never with full access, since a flow runs with nobody watching.
test('room: a flow is offered once and created from the card', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-offer-'))
  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
  const made: unknown[] = []
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [], flow: (f) => { made.push(f); return { ...f, id: 'f1', on: true, created: 0, runs: [] } as never } })
  const room = engine.create({ crew: ['claude', 'codex'], workspace: root, studio: true })
  assert.equal(store.room(room.id)!.studio, true)
  const offer = (engine as unknown as { offerFlow: (r: string, w: string, f: unknown, why: string) => string }).offerFlow.bind(engine)
  const flow = { name: 'Weekly competitor check', steps: [{ text: 'Check what changed on the three competitor sites since {{last}}' }], every: 'week', at: '09:00', day: 1 }
  assert.match(offer(room.id, 'claude', flow, 'Saves the Monday check'), /Offered/)
  assert.match(offer(room.id, 'claude', flow, 'Again'), /already offered/)
  const cards = store.events(room.id).filter((e) => e.kind === 'decide')
  assert.equal(cards.length, 1)
  engine.decide(room.id, cards[0].id, 0, 'full')
  assert.equal(made.length, 1)
  assert.deepEqual({ ...(made[0] as object), steps: undefined }, { name: 'Weekly competitor check', steps: undefined, every: 'week', at: '09:00', day: 1, crew: ['claude', 'codex'], workspace: root, access: 'workspace', pack: undefined })
  assert.ok(store.events(room.id).some((e) => e.kind === 'note' && /Created the flow/.test(e.text)))
  engine.setStudio(room.id, false)
  assert.equal(store.room(room.id)!.studio, undefined)
  store.flush()
})

// Checkpoints leave out build output and very large files, and a stage that fails stops the
// checkpoint, so a rewind never runs without a true copy of the folder first.
test('checkpoints: skip heavy files and refuse to rewind on a failed stage', { skip: process.platform === 'win32' }, async () => {
  const { mkdirSync, readdirSync, truncateSync, writeFileSync } = await import('node:fs')
  const { execFileSync } = await import('node:child_process')
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-snapcap-'))
  const work = join(root, 'work')
  mkdirSync(join(work, 'dist'), { recursive: true })
  writeFileSync(join(work, 'app.js'), 'one')
  writeFileSync(join(work, 'dist', 'app.min.js'), 'built')
  // Sparse, so the test takes no real disk space.
  writeFileSync(join(work, 'clip.mov'), '')
  truncateSync(join(work, 'clip.mov'), 26 << 20)
  const { Snapshots } = await import('../electron/snap')
  const snaps = new Snapshots(join(root, 'snaps'))
  const first = await snaps.take(work, 'first')
  assert.ok(first)
  const [repo] = readdirSync(join(root, 'snaps'))
  const git = (...args: string[]) => execFileSync('git', args, { env: { ...process.env, GIT_DIR: join(root, 'snaps', repo), GIT_WORK_TREE: work }, cwd: work }).toString()
  assert.deepEqual(git('ls-tree', '-r', '--name-only', first!.ref).trim().split('\n'), ['app.js'])

  writeFileSync(join(work, 'app.js'), 'two')
  writeFileSync(join(root, 'snaps', repo, 'index.lock'), '')
  assert.equal(await snaps.take(work, 'locked'), null, 'a stage that fails is not committed')
  await assert.rejects(snaps.restore(work, first!.ref), /nothing was changed/)
  assert.equal(readFileSync(join(work, 'app.js'), 'utf8'), 'two')
})

// A limit partway through hands the task on with what was written so far, and a turn that failed
// before any text still leaves its commands in the room.
test('room: a reply cut off by a limit is carried on, and failed turns keep their acts', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-cut-'))
  const bin = join(root, 'bin')
  require('node:fs').mkdirSync(bin)
  for (const name of ['claude', 'codex']) symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, name))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  process.env.FAKE_LOG = join(root, 'calls.jsonl')
  process.env.FAKE_SCRIPT = 'cut'
  // The login PATH is cached by whichever test looked first; without this a real codex could run.
  ;(await import('../electron/system')).resetPath()
  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  try {
    const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
    const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
    await engine.refresh()
    store.saveSettings({ route: 'order' })
    const room = engine.create({ crew: ['codex', 'claude'], workspace: root })
    engine.send(room.id, 'Build and deploy the site', 'workspace')
    await engine.idle(room.id)
    const events = store.events(room.id)
    assert.deepEqual(events.slice(0, 3).map((e) => e.kind), ['you', 'say', 'wall'])
    const cut = events[1] as Extract<typeof events[number], { kind: 'say' }>
    assert.match(cut.text, /deploy the$/)
    const calls = readFileSync(process.env.FAKE_LOG!, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(calls[1].name, 'claude')
    assert.match(calls[1].input, /hit its usage limit partway[\s\S]*Next I will deploy the/)

    delete store.spent.codex
    process.env.FAKE_QUIET = '1'
    const quiet = engine.create({ crew: ['codex', 'claude'], workspace: root })
    engine.send(quiet.id, 'Build it', 'workspace')
    await engine.idle(quiet.id)
    const log = store.events(quiet.id)
    const acts = log[1] as Extract<typeof log[number], { kind: 'say' }>
    assert.equal(acts.kind, 'say')
    assert.equal(acts.text, '')
    assert.ok(acts.acts.some((a) => a.t === 'cmd' && a.command === 'npm run build'), 'the build Codex ran is on the record')
    assert.equal(log[2].kind, 'wall')
    store.flush()
  } finally {
    delete process.env.FAKE_SCRIPT
    delete process.env.FAKE_QUIET
  }
})

// A local model leads and calls a crewmate. The stand-in Ollama answers with an ask line, first
// plain and then dressed up the way small models write it; both must reach the crewmate.
test('room: an Ollama main agent calls a crewmate', { skip: process.platform === 'win32' }, async () => {
  const { createServer } = await import('node:http')
  const { PROVIDERS } = await import('../electron/agents/http')
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-ollama-'))
  const bin = join(root, 'bin')
  require('node:fs').mkdirSync(bin)
  symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, 'grok'))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  const { resetPath } = await import('../electron/system')
  resetPath()

  let ask = '@grok: what is trending today?'
  const bodies: any[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (b) => (body += b))
    req.on('end', () => {
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'tiny:1b' }] }))
      if (req.url === '/api/show') return res.end(JSON.stringify({ model_info: { 'llama.context_length': 8192 } }))
      const o = JSON.parse(body)
      bodies.push(o)
      // Once the crewmate's answer is in the conversation, the model wraps up.
      const answered = JSON.stringify(o.messages).includes('answering')
      const text = answered ? 'Grok says it is done.' : `Let me ask.\n${ask}`
      res.write(JSON.stringify({ message: { content: text } }) + '\n')
      res.end(JSON.stringify({ done: true, prompt_eval_count: 10, eval_count: 5 }) + '\n')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const base = PROVIDERS.ollama.base
  PROVIDERS.ollama.base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`
  try {
    const { Store } = await import('../electron/store')
    const { Engine } = await import('../electron/room/engine')
    const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
    const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
    const agents = await engine.refresh()
    assert.ok(agents.find((a) => a.id === 'ollama')?.ready, 'the stand-in Ollama counts as ready')
    store.saveSettings({ route: 'order' })

    for (const line of ['@grok: what is trending today?', '- **@grok:** what is trending today?', '> `@grok`: what is trending today?', '### @Grok: what is trending today?']) {
      ask = line
      const room = engine.create({ crew: ['ollama', 'grok'], workspace: root })
      engine.send(room.id, 'Find out what is trending', 'workspace')
      await engine.idle(room.id)
      const hands = store.events(room.id).find((e) => e.kind === 'hands')
      assert.ok(hands && hands.kind === 'hands' && hands.to === 'grok' && hands.from === 'ollama', `"${line}" reaches grok`)
      assert.ok(hands.answer, 'and grok answers')
    }
    assert.equal(bodies[0].options?.num_ctx, 8192, 'Ollama is asked for a window that fits, capped at the model')
  } finally {
    PROVIDERS.ollama.base = base
    server.close()
  }
})

// Claude Code's cost and per model rows run on across resumes. Each turn is recorded on its own,
// and a restart of Lunchbox neither loses the count nor sends the session its rules again.
test('room: resumed turns are counted once each, across a restart', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-meter-'))
  const bin = join(root, 'bin')
  require('node:fs').mkdirSync(bin)
  symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, 'claude'))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  const log = (process.env.FAKE_LOG = join(root, 'calls.jsonl'))
  process.env.FAKE_RUNNING = join(root, 'running.json')

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const { resetPath } = await import('../electron/system')
  resetPath()
  const plain = { seal: (t: string) => t, open: (t: string) => t }
  const open = async () => {
    const store = new Store(join(root, 'data'), plain)
    const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
    await engine.refresh()
    return { store, engine }
  }
  try {
    let { store, engine } = await open()
    const room = engine.create({ crew: ['claude'], workspace: root })
    for (const text of ['Fix the login bug', 'Now the signup form']) {
      engine.send(room.id, text, 'workspace')
      await engine.idle(room.id)
    }
    store.flush()
    ;({ store, engine } = await open())
    engine.send(room.id, 'And the footer', 'workspace')
    await engine.idle(room.id)
    store.flush()

    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(calls.length, 3)
    assert.ok(calls[0].input.includes('How the room works'), 'a new session gets the protocol')
    assert.ok(calls[2].args.includes('--resume'), 'the session survives the restart')
    assert.ok(!calls[1].input.includes('How the room works') && !calls[2].input.includes('How the room works'), 'and is not sent its rules again')

    const turns = store.events(room.id).flatMap((e) => (e.kind === 'say' && e.usage ? [e.usage] : []))
    assert.deepEqual(turns.map((u) => Math.round(u.cost * 100)), [1, 1, 1], 'each turn costs what it cost')
    assert.deepEqual(turns.map((u) => u.cached), [14200, 14200, 14200])
    assert.equal(store.room(room.id)?.meters?.claude.rows['claude-sonnet-5-5'][2], 42600, 'the session total is kept with the room')
    const week = store.totals().week.claude
    assert.ok(Math.abs(week.cost - 0.03) < 1e-9, `the ledger adds up to the session's cost, got ${week.cost}`)
    assert.equal(week.cached, 42600)
    // What the reads saved at Sonnet 5.5's rates, $2 in and $0.10 a cached read, once per turn.
    assert.ok(Math.abs((week.gross ?? 0) - (3 * 14200 * 1.9) / 1e6) < 1e-9, `${week.gross}`)
  } finally {
    delete process.env.FAKE_RUNNING
  }
})

// A local model works in the room's folder with tools: it reads, edits and runs, the room shows
// each step on its turn, and the room's mode holds: Ask puts the edit to the person, Plan refuses it.
test('room: an Ollama agent reads, edits and runs in the folder, under the room\'s mode', { skip: process.platform === 'win32' }, async () => {
  const { createServer } = await import('node:http')
  const { PROVIDERS } = await import('../electron/agents/http')
  const { answer } = await import('../electron/shell')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-ollama-tools-'))
  const work = join(root, 'work')
  mkdirSync(work)
  writeFileSync(join(work, 'sum.js'), 'console.log(1 + 1)\n')

  const call = (name: string, args: unknown) => ({ message: { content: '', tool_calls: [{ function: { name, arguments: args } }] } })
  let script: unknown[] = []
  const bodies: any[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (b) => (body += b))
    req.on('end', () => {
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'coder:27b' }] }))
      if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'llama.context_length': 32768 } }))
      bodies.push(JSON.parse(body))
      res.write(JSON.stringify(script.shift() ?? { message: { content: 'Nothing more to do.' } }) + '\n')
      res.end(JSON.stringify({ done: true, prompt_eval_count: 10, eval_count: 5 }) + '\n')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const base = PROVIDERS.ollama.base
  PROVIDERS.ollama.base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`
  try {
    const { Store } = await import('../electron/store')
    const { Engine } = await import('../electron/room/engine')
    const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
    const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
    await engine.refresh()
    store.saveSettings({ route: 'order' })

    const room = engine.create({ crew: ['ollama'], workspace: work })
    script = [call('read_file', { path: 'sum.js' }), call('edit_file', { path: 'sum.js', find: '1 + 1', replace: '2 + 2' }), call('run_command', { command: 'node sum.js' }), { message: { content: 'It prints 4 now. I ran it.' } }]
    engine.send(room.id, 'Make sum.js print 4', 'workspace')
    await engine.idle(room.id)
    const said = store.events(room.id).find((e) => e.kind === 'say')
    assert.ok(said && said.kind === 'say')
    assert.equal(said.text, 'It prints 4 now. I ran it.')
    assert.deepEqual(said.acts.map((a) => (a.t === 'cmd' ? `${a.command} -> ${a.exit}` : a.t === 'edit' ? `edit ${a.path}` : a.t === 'tool' ? `${a.name} ${a.detail}` : a.t)), ['read_file sum.js', 'edit sum.js', 'node sum.js -> 0'])
    assert.equal(readFileSync(join(work, 'sum.js'), 'utf8'), 'console.log(2 + 2)\n')
    assert.ok(!bodies[0].messages[0].content.includes('cannot read files'), 'the model is no longer told it has no hands')
    assert.match(bodies[0].messages[0].content, /through your tools: list_directory, read_file/)

    // Ask: the edit waits in the room until the person says yes.
    const asking = engine.create({ crew: ['ollama'], workspace: work })
    script = [call('write_file', { path: 'note.md', content: 'hello' }), { message: { content: 'Wrote the note.' } }]
    engine.send(asking.id, 'Write a note', 'ask')
    let waited: { id: string; command: string } | undefined
    for (let i = 0; i < 100 && !waited; i++) { await new Promise((r) => setTimeout(r, 30)); waited = engine.live(asking.id).runs.find((r) => r.state === 'asking') }
    assert.equal(waited?.command, 'Create note.md')
    assert.ok(!existsSync(join(work, 'note.md')), 'nothing is written before the yes')
    assert.equal(engine.summaries().find((r) => r.id === asking.id)?.waiting, true)
    answer(waited!.id, 'once')
    await engine.idle(asking.id)
    assert.equal(readFileSync(join(work, 'note.md'), 'utf8'), 'hello')

    // Plan: the change is refused, and the model is told why so it can say so.
    const planning = engine.create({ crew: ['ollama'], workspace: work })
    script = [call('write_file', { path: 'plan.md', content: 'x' }), call('run_command', { command: 'rm sum.js' }), { message: { content: 'This room only reads, so I have described the change instead.' } }]
    engine.send(planning.id, 'Write a plan file', 'plan')
    await engine.idle(planning.id)
    assert.ok(!existsSync(join(work, 'plan.md')) && existsSync(join(work, 'sum.js')))
    const sent = bodies.at(-1).messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content)
    assert.match(sent[0], /Plan mode, which only reads/)
    assert.match(sent[1], /was not run/)
    assert.deepEqual(bodies.at(-1).tools.map((t: any) => t.function.name), ['list_directory', 'read_file', 'search_file_content', 'run_command'])
  } finally {
    PROVIDERS.ollama.base = base
    server.close()
  }
})

// A noisy test run reaches Claude Code shortened, with its exit code, and the whole of it in a file.
test('saving: long command output is shortened on its way to the agent', { skip: process.platform === 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-trim-'))
  const bin = join(root, 'bin')
  const fs = require('node:fs')
  fs.mkdirSync(bin)
  symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, 'claude'))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  process.env.FAKE_SCRIPT = 'saving'
  const work = join(root, 'work')
  fs.mkdirSync(work)
  fs.writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'noisy', scripts: { test: 'node noisy.js' } }))
  fs.writeFileSync(join(work, 'noisy.js'), "for (let i = 0; i < 400; i++) console.log('✔ case ' + i + ' passes (0.1ms)'); console.log('✖ totals are wrong'); console.error('  AssertionError: 5464 !== 5465'); for (let i = 0; i < 100; i++) console.log('✔ later ' + i); process.exit(1)")

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const { Hands } = await import('../electron/hands')
  const hands = new Hands()
  await hands.start()
  t.after(() => { hands.stop(); delete process.env.FAKE_SCRIPT })
  const store = new Store(join(root, 'data'), { seal: (x: string) => x, open: (x: string) => x })
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] }, hands)
  await engine.refresh()
  const room = engine.create({ crew: ['claude'], workspace: work })
  const says = () => store.events(room.id).filter((e) => e.kind === 'say') as Extract<Event, { kind: 'say' }>[]

  engine.send(room.id, 'Check the suite.\nRun: npm test', 'workspace')
  await engine.idle(room.id)
  const said = says()[0]
  assert.match(said.text, /exit 1, rewritten true/)
  const ran = said.acts.find((a) => a.t === 'cmd') as Extract<Act, { t: 'cmd' }>
  assert.equal(ran.command, 'npm test', 'the room shows the command the agent asked for')
  assert.equal(ran.exit, 1)
  assert.match(ran.out ?? '', /Lunchbox shortened this output/)
  assert.ok((said.usage?.cut ?? 0) > 1000, 'the tokens kept out are counted')
  // Sonnet 5.5 reads fresh input at $2 a million.
  assert.ok(Math.abs(said.usage!.trimmed! - said.usage!.cut! * 2e-6) < 1e-9)
  const dir = join(tmpdir(), 'lunchbox-output', room.id)
  const kept = fs.readdirSync(dir)
  assert.equal(kept.length, 1)
  const whole = fs.readFileSync(join(dir, kept[0]), 'utf8')
  assert.match(whole, /✔ case 200 passes/, 'the file has every line')
  assert.equal(store.totals().today.claude.cut, said.usage!.cut)

  // In Ask the person approves each command, so the agent's own command is what runs.
  engine.send(room.id, 'Check the suite.\nRun: npm test', 'ask')
  await engine.idle(room.id)
  assert.match(says()[1].text, /rewritten false/)
  assert.equal(says()[1].usage?.cut, undefined)

  // And never when it is switched off.
  store.saveSettings({ saving: { trim: false } })
  engine.send(room.id, 'Check the suite.\nRun: npm test', 'workspace')
  await engine.idle(room.id)
  assert.match(says()[2].text, /rewritten false/)

  engine.remove(room.id)
  assert.equal(existsSync(dir), false, 'the outputs go with the room')
  store.flush()
})

// A session the person talks to caches for the hour and is kept warm; a flow caches for five minutes.
test('saving: cache lifetime, kept warm for a person and short for a flow', { skip: process.platform === 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-warm-'))
  const bin = join(root, 'bin')
  require('node:fs').mkdirSync(bin)
  symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, 'claude'))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  process.env.FAKE_SCRIPT = 'saving'
  process.env.FAKE_LOG = join(root, 'calls.jsonl')
  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const { Hands } = await import('../electron/hands')
  const hands = new Hands()
  await hands.start()
  const store = new Store(join(root, 'data'), { seal: (x: string) => x, open: (x: string) => x })
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] }, hands)
  t.after(() => { engine.stopAll(); hands.stop(); delete process.env.FAKE_SCRIPT; delete process.env.FAKE_LOG })
  await engine.refresh()
  const calls = () => readFileSync(process.env.FAKE_LOG!, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.saving)
  const says = (id: string) => store.events(id).filter((e) => e.kind === 'say') as Extract<Event, { kind: 'say' }>[]

  const room = engine.create({ crew: ['claude'], workspace: root })
  engine.send(room.id, 'Start on the page', 'workspace')
  await engine.idle(room.id)
  assert.deepEqual(calls().at(-1), { saving: true, resumed: false, short: false, fork: false }, 'a person may take a while, so the hour stands')
  assert.equal(store.lifetimes.claude, 3600)
  assert.equal(store.room(room.id)!.bases?.claude, 14000)

  // The cache is about to run out: the room reads the session once, in a copy, with every tool refused.
  const warmth = (engine as any).warmth.get(`${room.id}:claude`)
  assert.ok(warmth, 'a timer is set')
  warmth.at = Date.now() - 3600e3 + 20000
  await (engine as any).ping(room.id, 'claude', warmth)
  assert.deepEqual(calls().at(-1), { saving: true, resumed: true, short: false, fork: true })
  assert.equal(store.events(room.id).length, 2, 'a ping leaves no trace in the room')
  assert.equal(store.totals().today.claude.pings, 0.02)
  assert.equal(store.totals().today.claude.cached, 14000, 'what a ping read is not counted as saved')
  assert.ok(engine.live(room.id).warm?.claude)

  // The person comes back after the hour: the session is still cached, and that is counted.
  warmth.at = Date.now() - 3600e3 - 1000
  engine.send(room.id, 'Carry on', 'workspace')
  await engine.idle(room.id)
  const back = says(room.id)[1].usage!
  assert.equal(back.held, 30000, 'what it read beyond the part every session shares')
  assert.ok(Math.abs(back.warmed! - 30000 * (4 - 0.1) / 1e6) < 1e-9, 'the gap between storing for an hour and reading')

  // A ping that finds the cache gone stops: it would only pay to write it for nobody.
  const again = (engine as any).warmth.get(`${room.id}:claude`)
  again.at = Date.now() - 3600e3 - 60000
  const before = calls().length
  await (engine as any).ping(room.id, 'claude', again)
  assert.equal(calls().length, before)
  assert.equal((engine as any).warmth.has(`${room.id}:claude`), false)

  // A flow has its next step seconds away, so it stores for five minutes, for the life of its session.
  const flow = engine.create({ crew: ['claude'], workspace: root, flow: 'nightly' })
  engine.send(flow.id, 'Step one', 'workspace')
  await engine.idle(flow.id)
  assert.equal(calls().at(-1).short, true)
  const first = says(flow.id)[0].usage!
  assert.equal(first.ttl, 300)
  assert.ok(Math.abs(first.warmed! - (30000 * 2 * 0.75) / 1e6) < 1e-9, 'the hour would have cost 0.75 of the input price more')
  assert.equal(store.room(flow.id)!.quick?.claude, 'saving-session')
  assert.equal((engine as any).warmth.has(`${flow.id}:claude`), false, 'nobody is coming back to a flow')
  engine.send(flow.id, 'Step two', 'workspace')
  await engine.idle(flow.id)
  assert.deepEqual(calls().at(-1), { saving: true, resumed: true, short: true, fork: false })

  // Switched off, Claude Code is left to its own lifetime and nothing is kept warm.
  store.saveSettings({ saving: { warm: false } })
  const plain = engine.create({ crew: ['claude'], workspace: root, flow: 'nightly' })
  engine.send(plain.id, 'Step one', 'workspace')
  await engine.idle(plain.id)
  assert.equal(calls().at(-1).short, false)
  assert.equal((engine as any).warmth.size, 0)
  store.flush()
})

// An agent that tries to reach another through its own shell: Claude Code is turned down by the
// hook in any mode, an agent without a hook by the stand-in on its PATH, and one that gets through
// by a full path still leaves what came back in the room.
test('room: an agent cannot quietly run another agent\'s command line', { skip: process.platform === 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-reach-'))
  const bin = join(root, 'bin')
  const agent = join(process.cwd(), 'test', 'fake-agent.mjs')
  chmodSync(agent, 0o755)
  require('node:fs').mkdirSync(bin)
  for (const name of ['claude', 'codex', 'grok']) symlinkSync(agent, join(bin, name))
  // Only the stand-in agents are on this PATH, so nothing here can start a real one.
  const { resetPath } = await import('../electron/system')
  const before = process.env.LUNCHBOX_PATH
  process.env.LUNCHBOX_PATH = `${bin}:${require('node:path').dirname(process.execPath)}:/usr/bin:/bin`
  process.env.LUNCHBOX_PATH_ONLY = '1'
  resetPath()
  const log = join(root, 'calls.jsonl')
  process.env.FAKE_LOG = log

  const { Store } = await import('../electron/store')
  const { Engine } = await import('../electron/room/engine')
  const { Hands } = await import('../electron/hands')
  const hands = new Hands()
  await hands.start()
  t.after(() => { hands.stop(); delete process.env.FAKE_LOG; delete process.env.LUNCHBOX_PATH_ONLY; process.env.LUNCHBOX_PATH = before; resetPath() })
  const store = new Store(join(root, 'data'), { seal: (t: string) => t, open: (t: string) => t })
  const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] }, hands)
  await engine.refresh()
  type Ev = ReturnType<typeof store.events>[number]
  const cmd = (e: Ev) => (e as Extract<Ev, { kind: 'say' }>).acts.find((a): a is Extract<Act, { t: 'cmd' }> => a.t === 'cmd')!
  const names = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).name)

  // Claude Code, with every permission: the hook still turns the command down and names the tool.
  const one = engine.create({ crew: ['claude', 'grok'], workspace: root })
  engine.send(one.id, 'Check this with Grok.\nShell: grok -p "what do people say about limits"', 'full')
  await engine.idle(one.id)
  let events = store.events(one.id)
  assert.deepEqual(events.map((e) => e.kind), ['you', 'say'])
  assert.match(cmd(events[1]).out!, /Lunchbox did not run this\. Grok is in this room\. Ask it with the tool mcp__lunchbox__ask_crewmate \(agent "grok"\)/)
  assert.deepEqual(names(), ['claude'], 'Grok was never started')
  const first = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0])
  assert.match(first.input, /Never start a crewmate from a command line \(grok\)/)
  assert.match(first.input, /named mcp__lunchbox__/)

  // Its own command line, and an agent that is not in the room.
  engine.send(one.id, 'Again.\nShell: claude -p "do the rest"', 'workspace')
  await engine.idle(one.id)
  events = store.events(one.id)
  assert.match(cmd(events[3]).out!, /That would start a second Claude/)
  engine.send(one.id, 'Again.\nShell: codex exec "review it"', 'workspace')
  await engine.idle(one.id)
  events = store.events(one.id)
  assert.match(cmd(events[5]).out!, /Codex is not in this room/)
  // Managing the tool is not a prompt, and runs.
  engine.send(one.id, 'Again.\nShell: grok --version', 'workspace')
  await engine.idle(one.id)
  events = store.events(one.id)
  assert.match(cmd(events[7]).out!, /grok 1\.0\.0/)
  assert.ok(!events.some((e) => e.kind === 'hands'))

  // Grok has no hook. The stand-in first on its PATH answers for Claude's command.
  const two = engine.create({ crew: ['grok', 'claude'], workspace: root })
  engine.send(two.id, 'Get a second opinion.\nShell: claude -p "review this plan"', 'full')
  await engine.idle(two.id)
  events = store.events(two.id)
  assert.deepEqual(events.map((e) => e.kind), ['you', 'say'])
  assert.equal(cmd(events[1]).exit, 126)
  assert.match(cmd(events[1]).out!, /Lunchbox did not run this\. Claude is in this room\. To ask it, put a line on its own in your reply: "@claude: what you need"/)
  engine.send(two.id, 'And this.\nShell: claude --version', 'full')
  await engine.idle(two.id)
  assert.match(cmd(store.events(two.id)[3]).out!, /claude 1\.0\.0/, 'the stand-in passes what only asks about the tool')

  // By its full path the command gets through. The room then shows what it printed, attributed.
  engine.send(two.id, `Once more.\nShell: ${join(bin, 'claude')} -p "review this plan"`, 'full')
  await engine.idle(two.id)
  events = store.events(two.id)
  const hand = events.find((e) => e.kind === 'hands') as Extract<Ev, { kind: 'hands' }>
  assert.deepEqual([hand.from, hand.to, hand.via, hand.ask], ['grok', 'claude', 'cli', 'review this plan'])
  assert.ok(hand.answer.length > 0)
  assert.ok(hand.inside, 'shown inside the turn that ran it')
  store.flush()
})

// Two Codex accounts in a stack: the main one is at its limit, so the second carries the turn in
// the same room, and Codex itself is not marked out while an account has room.
test('stacks: an account at its limit hands the turn to the next account, not another agent', { skip: process.platform === 'win32' }, async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-stack-'))
  const bin = join(root, 'bin')
  const agent = join(process.cwd(), 'test', 'fake-agent.mjs')
  chmodSync(agent, 0o755)
  mkdirSync(bin)
  for (const name of ['claude', 'codex']) symlinkSync(agent, join(bin, name))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  process.env.FAKE_LOG = join(root, 'calls.jsonl')
  const work = join(root, 'work-home')
  mkdirSync(work)
  process.env.FAKE_CODEX_HOME = work
  try {
    const { Store } = await import('../electron/store')
    const { Engine } = await import('../electron/room/engine')
    const { Stacks } = await import('../electron/stack')
    const plain = { seal: (t: string) => t, open: (t: string) => t }
    const store = new Store(join(root, 'data'), plain)
    writeFileSync(join(store.dir, 'stacks.json'), JSON.stringify({ stacks: { 'login:codex': [{ id: 'w1', label: 'Work', home: work, added: 1 }] }, names: { 'login:codex': 'Personal' } }))
    const stacks = new Stacks(store.dir, plain, (n) => store.keys()[n] ?? '')
    const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
    engine.stacks = stacks
    await engine.refresh()
    const room = engine.create({ crew: ['codex', 'claude'], workspace: root })
    engine.send(room.id, 'Build the page', 'workspace')
    await engine.idle(room.id)

    const events = store.events(room.id)
    const wall = events.find((e) => e.kind === 'wall') as Extract<Event, { kind: 'wall' }>
    assert.equal(wall.from, 'codex')
    assert.equal(wall.to, 'codex', 'Codex keeps the task')
    assert.deepEqual(wall.seats, ['Personal', 'Work'])
    const { markdown, replay } = await import('../electron/export')
    for (const page of [markdown(store.room(room.id)!, events, (id) => id), replay(store.room(room.id)!, events, (id) => id)]) assert.ok(!/Personal|Work\b/.test(page), 'a shared room does not name the person’s accounts')
    const said = events.filter((e) => e.kind === 'say') as Extract<Event, { kind: 'say' }>[]
    assert.equal(said.at(-1)?.who, 'codex')
    assert.match(said.at(-1)!.text, /second account/)
    assert.equal(said.at(-1)!.seat, 'Work', 'the reply says which account answered')
    assert.equal(store.spent.codex, undefined, 'Codex is not out while an account has room')
    const meta = store.room(room.id)!
    assert.equal(meta.seats?.codex, 'w1', 'the session is kept with the account it lives on')
    assert.equal(meta.sessions.codex, 'thread-work')
    const calls = readFileSync(process.env.FAKE_LOG!, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.name === 'codex')
    assert.deepEqual(calls.map((c) => c.home ?? null), [null, work])
    const view = stacks.view('login:codex', 'Codex')
    assert.ok(view.accounts.find((a) => a.id === 'main')!.cooling! > Date.now(), 'the main account rests until it resets')
    assert.equal(view.next, 'w1')

    // The next message in the room stays on Work and resumes its session there.
    engine.send(room.id, 'Now the footer', 'workspace')
    await engine.idle(room.id)
    const again = readFileSync(process.env.FAKE_LOG!, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.name === 'codex')
    assert.equal(again.at(-1).home, work)
    assert.ok(again.at(-1).args.includes('thread-work'), 'resumes on the account the session lives on')
    engine.stopAll()
  } finally {
    delete process.env.FAKE_CODEX_HOME
  }
})

// Four keys behind one API agent, each turned away its own way: too many requests, no credit left,
// refused. The turn moves on each time, and only when no key is left does another agent get it.
test('stacks: an API agent goes through its keys before another agent takes over', { skip: process.platform === 'win32' }, async () => {
  const { createServer } = await import('node:http')
  const { mkdirSync } = await import('node:fs')
  const { resetPath } = await import('../electron/system')
  const { useConnectors } = await import('../electron/agents/index')
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-keys-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, 'claude'))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  resetPath()

  const used: string[] = []
  let dry = false
  const server = createServer((req, res) => {
    const key = String(req.headers.authorization).replace('Bearer ', '')
    if (!req.url!.endsWith('/chat/completions')) return res.end(JSON.stringify({ data: [{ id: 'deep-1' }] }))
    req.resume().on('end', () => {
      used.push(key)
      const no = (status: number, message: string, head = {}) => res.writeHead(status, { 'content-type': 'application/json', ...head }).end(JSON.stringify({ error: { message } }))
      if (key === 'sk-main-000000') return no(429, 'Rate limit reached for this key', { 'retry-after': '1200' })
      if (key === 'sk-poor-111111') return no(402, 'Insufficient Balance')
      if (key === 'sk-dead-222222') return no(401, 'Invalid API key')
      if (dry) return no(429, 'Too many requests', { 'retry-after': '600' })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'The page is built.' } }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  try {
    const { Store } = await import('../electron/store')
    const { Engine } = await import('../electron/room/engine')
    const { Stacks } = await import('../electron/stack')
    const plain = { seal: (t: string) => t, open: (t: string) => t }
    const store = new Store(join(root, 'data'), plain)
    store.setKey('conn:deep', 'sk-main-000000')
    store.saveSettings({ connectors: [{ id: 'deep', name: 'Deep', kind: 'openai', base, model: 'deep-1' }] })
    useConnectors(store.settings.connectors)
    const stacks = new Stacks(store.dir, plain, (n) => store.keys()[n] ?? '')
    const stack = 'key:conn:deep'
    for (const [label, key] of [['Poor', 'sk-poor-111111'], ['Dead', 'sk-dead-222222'], ['Work', 'sk-work-333333']]) stacks.addKey(stack, label, key)
    stacks.setRule(stack, { mode: 'order' })
    const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
    engine.stacks = stacks
    await engine.refresh()

    const room = engine.create({ crew: ['deep', 'claude'], workspace: root })
    engine.send(room.id, 'Build the page', 'workspace')
    await engine.idle(room.id)
    assert.deepEqual(used, ['sk-main-000000', 'sk-poor-111111', 'sk-dead-222222', 'sk-work-333333'])
    let events = store.events(room.id)
    const walls = events.filter((e) => e.kind === 'wall') as Extract<Event, { kind: 'wall' }>[]
    assert.deepEqual(walls.map((w) => [w.to, w.seats?.join(' > ')]), [['deep', 'Main > Poor'], ['deep', 'Poor > Dead'], ['deep', 'Dead > Work']])
    const said = events.filter((e) => e.kind === 'say' && e.text) as Extract<Event, { kind: 'say' }>[]
    assert.deepEqual([said.length, said[0].who, said[0].seat, said[0].text], [1, 'deep', 'Work', 'The page is built.'])
    assert.equal(store.spent.deep, undefined, 'the agent is not out')
    assert.equal(store.health.deep, undefined)
    const seat = (label: string) => stacks.view(stack, 'Deep').accounts.find((a) => a.label === label)!
    assert.ok(Math.abs(seat('Main').cooling! - Date.now() - 1200e3) < 60e3, 'it rests for as long as the provider said')
    assert.ok(seat('Poor').broken && seat('Dead').broken)

    // The next message goes straight to the key that works, and once that is out Claude has it.
    used.length = 0
    dry = true
    engine.send(room.id, 'Now the footer', 'workspace')
    await engine.idle(room.id)
    assert.deepEqual(used, ['sk-work-333333'])
    events = store.events(room.id)
    const over = events.filter((e) => e.kind === 'wall').at(-1) as Extract<Event, { kind: 'wall' }>
    assert.deepEqual([over.from, over.to, over.seats], ['deep', 'claude', undefined])
    assert.ok(store.spent.deep.until > Date.now(), 'now the agent is out')
    assert.equal((events.filter((e) => e.kind === 'say').at(-1) as Extract<Event, { kind: 'say' }>).who, 'claude')
    engine.stopAll()
  } finally {
    useConnectors([])
    server.close()
  }
})

// Lunchbox never uses a login: the tool that owns it is asked, in the account's own folder, and not
// again until a while has passed or its own log says more.
test('limits: a plan is read from the tool itself, and seldom', { skip: process.platform === 'win32' }, async () => {
  const { mkdirSync, utimesSync, writeFileSync } = await import('node:fs')
  const { resetPath } = await import('../electron/system')
  const { accountLimits } = await import('../electron/limits')
  assert.ok(!/\bfetch\(|authorization/i.test(readFileSync(join(process.cwd(), 'electron/limits.ts'), 'utf8')), 'nothing here talks to a provider')
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-plans-'))
  const bin = join(root, 'bin'), work = join(root, 'work'), x = join(root, 'x')
  for (const d of [bin, work, x]) mkdirSync(d)
  for (const name of ['codex', 'grok']) symlinkSync(join(process.cwd(), 'test', 'fake-agent.mjs'), join(bin, name))
  writeFileSync(join(work, 'auth.json'), JSON.stringify({ tokens: { access_token: 'never-sent' } }))
  writeFileSync(join(x, 'auth.json'), JSON.stringify({ 'issuer::1': { key: 'never-sent' } }))
  const before = process.env.LUNCHBOX_PATH
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  process.env.FAKE_LOG = join(root, 'calls.jsonl')
  process.env.OPENAI_API_KEY = process.env.XAI_API_KEY = 'sk-someone'
  resetPath()
  try {
    const first = await accountLimits('codex', work)
    assert.deepEqual([first!.plan, first!.windows.map((w) => [w.id, w.used]), first!.stale], ['Plus', [['5h', 0.14], ['week', 0.07]], false])
    await accountLimits('codex', work)
    const g = await accountLimits('grok', x)
    assert.deepEqual([g!.plan, g!.windows[0].id, g!.windows[0].used], ['SuperGrok', 'week', 0.3])
    const calls = readFileSync(process.env.FAKE_LOG!, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(calls.map((c) => [c.name, c.home, c.key]), [['codex', work, false], ['grok', x, false]], 'each asked once, as its own account')

    const day = join(work, 'sessions', '2026', '12', '30')
    mkdirSync(day, { recursive: true })
    const resets_at = Math.floor(Date.now() / 1000) + 3600
    writeFileSync(join(day, 'rollout-1.jsonl'), JSON.stringify({ timestamp: new Date().toISOString(), payload: { rate_limits: { plan_type: 'plus', primary: { used_percent: 55, window_minutes: 300, resets_at } } } }) + '\n')
    assert.equal((await accountLimits('codex', work))!.windows[0].used, 0.55, 'a turn since then is newer than what was asked')

    writeFileSync(join(work, 'auth.json'), JSON.stringify({ tokens: { access_token: 'never-sent', account_id: 'someone-else' } }))
    const later = Date.now() / 1000 + 5
    utimesSync(join(work, 'auth.json'), later, later)
    assert.equal((await accountLimits('codex', work))!.windows[0].used, 0.14, 'another account signed in, so the last one says nothing')
  } finally {
    delete process.env.OPENAI_API_KEY
    delete process.env.XAI_API_KEY
    process.env.LUNCHBOX_PATH = before
    resetPath()
  }
})

// Claude Code signed out: the room says so instead of posting the tool's own "Please run /login",
// the sign in runs from Lunchbox, and the same message goes through afterwards.
test('sign in: a signed out agent can be signed in from the room and carry on', { skip: process.platform === 'win32' }, async () => {
  const { mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const { resetPath } = await import('../electron/system')
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-signin-'))
  const bin = join(root, 'bin')
  const agent = join(process.cwd(), 'test', 'fake-agent.mjs')
  chmodSync(agent, 0o755)
  mkdirSync(bin)
  for (const name of ['claude', 'codex', 'grok']) symlinkSync(agent, join(bin, name))
  process.env.LUNCHBOX_PATH = `${bin}:${process.env.PATH}`
  process.env.FAKE_LOG = join(root, 'calls.jsonl')
  process.env.FAKE_LOGIN = root
  resetPath()
  const until = async (ok: () => unknown, what: string) => { for (let i = 0; i < 200; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 25)) } assert.fail(`never happened: ${what}`) }
  try {
    const { Store } = await import('../electron/store')
    const { Engine } = await import('../electron/room/engine')
    const { Stacks } = await import('../electron/stack')
    const { signedOut } = await import('../shared/wall')
    const plain = { seal: (t: string) => t, open: (t: string) => t }
    const store = new Store(join(root, 'data'), plain)
    const stacks = new Stacks(store.dir, plain, (n) => store.keys()[n] ?? '')
    const engine = new Engine(store, { emit: () => {}, notify: () => {}, packs: () => [] })
    engine.stacks = stacks
    await engine.refresh()

    const room = engine.create({ crew: ['claude'], workspace: root })
    engine.send(room.id, 'Build the page', 'workspace')
    await engine.idle(room.id)
    let events = store.events(room.id)
    const wall = events.find((e) => e.kind === 'wall') as Extract<Event, { kind: 'wall' }>
    assert.ok(wall && signedOut(wall.from, wall.reason), JSON.stringify(events))
    assert.ok(!events.some((e) => e.kind === 'say'), 'the tool’s own words are not posted as an answer')
    assert.equal(store.spent.claude, undefined)
    assert.equal(stacks.logins(['claude'])[0].signedIn, false)

    // A refusal says so and leaves the way open to try again. Claude Code hears from the browser
    // itself, so Lunchbox never asks for its code or passes one on.
    const login = () => stacks.logins(['claude'])[0]
    writeFileSync(join(root, 'refuse'), '')
    await stacks.signIn('login:claude', 'main')
    await until(() => login().signing?.error, 'the refusal')
    assert.match(login().signing!.error!, /sign in was refused/)
    assert.ok(!login().signing!.code && !login().signing!.url)
    assert.throws(() => stacks.code('login:claude', 'good-code'), /No sign in is waiting/)
    rmSync(join(root, 'refuse'))
    await stacks.signIn('login:claude', 'main')
    await until(() => login().signedIn && !login().signing, 'the sign in')
    assert.ok(login().since! > wall.at)
    assert.equal(login().who, 'me@example.com')

    engine.again(room.id, wall.id, 'workspace')
    await engine.idle(room.id)
    events = store.events(room.id)
    const said = events.filter((e) => e.kind === 'say') as Extract<Event, { kind: 'say' }>[]
    assert.ok(said.length && said.every((e) => e.who === 'claude' && !e.error), JSON.stringify(said))
    assert.equal(events.filter((e) => e.kind === 'you').length, 1, 'nobody had to type it again')

    // Codex signed out too: it is stopped at its first refusal, and Claude takes the work over.
    const two = engine.create({ crew: ['codex', 'claude'], workspace: root })
    engine.send(two.id, 'Build the footer', 'workspace')
    await engine.idle(two.id)
    const over = store.events(two.id).find((e) => e.kind === 'wall') as Extract<Event, { kind: 'wall' }>
    assert.ok(signedOut('codex', over.reason), over.reason)
    assert.equal(over.to, 'claude')

    // Giving up on signing an account in again keeps it; giving up on a new one takes it away.
    const work = await stacks.addLogin('claude', 'Work')
    await until(() => stacks.view('login:claude', 'Claude').accounts.find((a) => a.id === work)?.signedIn, 'Work signed in')
    await stacks.signIn('login:claude', work)
    stacks.cancel('login:claude')
    assert.ok(stacks.seats('login:claude', true).some((s) => s.id === work), 'the account that was there stays')
    const third = await stacks.addLogin('claude', 'Third')
    stacks.cancel('login:claude')
    assert.ok(!stacks.seats('login:claude', true).some((s) => s.id === third))

    // Someone else signs in on the main account: the last one's limit does not follow them.
    stacks.cool({ stack: 'login:claude', id: 'main' }, Date.now() + 3600e3)
    await stacks.check('login:claude', 'main', true)
    assert.ok(stacks.view('login:claude', 'Claude').accounts[0].cooling, 'the same account keeps its limit')
    process.env.FAKE_WHO = 'other@example.com'
    await stacks.check('login:claude', 'main')
    delete process.env.FAKE_WHO
    assert.equal(login().who, 'other@example.com')
    assert.equal(stacks.view('login:claude', 'Claude').accounts[0].cooling, undefined)

    // A tool that shows a code in the browser gets it through the field.
    const grok = () => stacks.logins(['grok'])[0]
    await stacks.signIn('login:grok', 'main')
    await until(() => grok().signing?.code, 'the code field')
    assert.match(grok().signing!.url!, /^https:\/\/grok\.example/)
    stacks.code('login:grok', 'wrong')
    await until(() => grok().signing?.error, 'the wrong code')
    assert.match(grok().signing!.error!, /code is not valid/)
    await stacks.signIn('login:grok', 'main')
    await until(() => grok().signing?.code, 'the code field again')
    stacks.code('login:grok', ' good-code ')
    await until(() => grok().signedIn && !grok().signing, 'Grok signed in')
    engine.stopAll()
    stacks.stopAll()
  } finally {
    delete process.env.FAKE_LOGIN
  }
})

// Renamed files come back under one name, and a file that outgrew the checkpoints is left alone.
test('checkpoints: a rewind undoes a rename and never loses a file that grew', { skip: process.platform === 'win32' }, async () => {
  const { mkdirSync, readdirSync, renameSync, statSync, truncateSync, writeFileSync } = await import('node:fs')
  const { Snapshots } = await import('../electron/snap')
  const root = mkdtempSync(join(tmpdir(), 'lunchbox-rewind-'))
  const work = join(root, 'work')
  mkdirSync(work)
  writeFileSync(join(work, 'Button.tsx'), 'export const Button = () => null\n'.repeat(20))
  writeFileSync(join(work, 'data.db'), 'small')
  const snaps = new Snapshots(join(root, 'snaps'))
  const first = await snaps.take(work, 'first')
  renameSync(join(work, 'Button.tsx'), join(work, 'Knapp å.tsx'))
  truncateSync(join(work, 'data.db'), 26 << 20)
  const r = await snaps.restore(work, first!.ref)
  assert.deepEqual(readdirSync(work).sort(), ['Button.tsx', 'data.db'])
  assert.equal(r.removed, 1)
  assert.deepEqual(r.kept, ['data.db'])
  assert.equal(statSync(join(work, 'data.db')).size, 26 << 20)
  await snaps.restore(work, r.undo)
  assert.deepEqual(readdirSync(work).sort(), ['Knapp å.tsx', 'data.db'])
})
