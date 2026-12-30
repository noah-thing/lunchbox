import type { Access, Act, AgentInfo, Event, Pack, RoomMeta } from '../../shared/types'
import { habitRules } from '../../shared/habits'
import { lunchbox, studioCore } from '../../shared/studio'
import { binsOf } from './reach'

const ACCESS: Record<Access, string> = {
  plan: 'Plan. Read only: do not edit files or run commands that change anything. Investigate and propose.',
  ask: 'Ask. You may read freely. Edits and commands need the person\'s approval; if a tool is refused, say exactly what you need and why.',
  workspace: 'Auto. Edit files and run commands inside the folder. Ask before anything outside it.',
  full: 'Full access. Still avoid anything destructive or irreversible without saying so first.',
}

const TOOL_LINES: Record<string, string> = {
  ask_crewmate: 'ask_crewmate asks a crewmate a question and gives you the answer without ending your turn.',
  bring_in: 'bring_in has a crewmate do one piece of work in the room, such as a page, a test suite or a review, and hands you its report when it is done.',
  search_x: 'search_x reads live posts on X.',
  search_web: 'search_web finds current information with sources.',
  make_image: 'make_image creates an image and saves it in the folder.',
  remember: 'remember saves a finding to the shared memory.',
  browser_open: 'browser_open, browser_click and browser_type drive the Lunchbox browser the person is watching; use it to check what you build on localhost and take browser_screenshot to show it.',
  expert_look: 'expert_look captures a page or local HTML file at desktop and phone width, or a whole page top to bottom, and saves the images in the folder for you to read.',
  expert_audit: 'expert_audit measures a page at desktop and phone width and lists layout, accessibility and design system problems with the elements they are on.',
  expert_view: 'expert_view shows an image or logo at the sizes it will be used on light and dark, or a 3D model from three sides with its numbers.',
  expert_states: 'expert_states checks hover, keyboard focus and long labels on a page and saves a contact sheet.',
  propose_flow: 'propose_flow offers the person a scheduled flow as a card they can accept.',
}

// Connected MCP servers are named after their id: "github_create_issue" comes from GitHub.
const connected = (tools: string[]) => {
  const own = new Set([...Object.keys(TOOL_LINES), 'room_memory'])
  const groups = new Set(tools.filter((t) => !own.has(t) && !t.startsWith('browser_')).map((t) => t.split('_')[0]))
  return groups.size ? `Connected tools from: ${[...groups].join(', ')}. Use them when they fit better than guessing.` : ''
}

// studio is the list of the project's own design files when Studio is on, and null when it is off.
export function protocol(meta: RoomMeta, me: AgentInfo, crew: AgentInfo[], access: Access, pack?: Pack, tools: string[] = [], habits: string[] = [], main = meta.crew[0], studio: string[] | null = null) {
  const rules = habitRules(habits)
  const mates = crew
    .filter((a) => a.id !== me.id)
    .map((a) => `- @${a.id}  ${a.short} (${a.maker}): ${a.good}${a.tools ? '' : '. Text only, no files or commands'}`)
  // propose_flow is described once, with the rest of Lunchbox, for the agent that holds it alone.
  const solo = crew.every((a) => a.id === me.id)
  const borrowed = [...tools.filter((t) => !(solo && t === 'propose_flow')).map((t) => TOOL_LINES[t]).filter(Boolean), connected(tools)].filter(Boolean)
  // A room with one agent says nothing about a crew: every line here is read again on each step.
  const alone = !mates.length
  // Claude Code lists a server's tools under the server's name, and may keep them behind a search.
  const named = me.id === 'claude' ? ' In your tool list each one is named mcp__lunchbox__ and then the name used here.' : ''
  const clis = [...binsOf(crew.filter((a) => a.id !== me.id)).keys()]
  const reach = tools.includes('ask_crewmate') ? `${me.id === 'claude' ? 'mcp__lunchbox__ask_crewmate' : 'ask_crewmate'} or bring_in` : 'an "@handle:" line'
  return [
    alone ? `You are ${me.short}, working with one person in a Lunchbox room.` : `You are ${me.short}, one of several AI agents working with one person in a shared room in Lunchbox.`,
    `Room: ${meta.name}. Folder: ${meta.workspace}. Access: ${ACCESS[access]}`,
    me.tools ? '' : alone ? 'You cannot read files or run commands yourself. When that is needed, say so.' : 'You cannot read files or run commands yourself. When that is needed, ask a crewmate who can.',
    // A model behind an API works through the room's own file tools, and is told to use them:
    // left alone, many ask the person to paste a file they could have opened.
    me.tools && me.via !== 'cli' ? `You work in the folder yourself, through your tools: ${access === 'plan' ? 'list_directory, read_file, search_file_content and run_command for commands that only read' : 'list_directory, read_file, search_file_content, write_file, edit_file and run_command'}. Look things up in the folder before asking the person for them, and check your work by running it.` : '',
    mates.length ? `Your crew:\n${mates.join('\n')}` : '',
    borrowed.length ? (alone ? `Your lunchbox tools: ${borrowed.join(' ')}` : `The lunchbox tools lend you your crewmates' abilities mid-turn. ${borrowed.join(' ')}${named} Prefer them to an @handle line when you need the answer to keep working.`) : '',
    [
      'How the room works:',
      mates.length && main === me.id ? '- You are the main agent. The person talks to you; the rest of the crew is on call and does not read along. Do the work yourself unless a crewmate is clearly better placed, then involve only that one, with a task complete enough to start on: they see the brief, the shared memory and the files changed, not this conversation.' : '',
      mates.length ? '- To get something from a crewmate, put a line on its own: "@handle: what you need". Their answer comes back to you before you finish. Ask only when they are clearly better placed, at most two at a time.' : '',
      clis.length ? `- Never start a crewmate from a command line (${clis.join(', ')}): not in a shell, not in a script, not through a subagent. Nothing it does there shows in the room, so the person would only have your word for it, and Lunchbox turns those commands down. Reach a crewmate with ${reach}.` : '',
      me.tools && access !== 'plan' ? '- The folder is yours to organise. Give a new project its own folder inside it rather than scattering files.' : '',
      '- For work with several steps, post the plan before you start: three to eight short "- [ ] step" lines, in order. Lunchbox pins it beside the room for the person to follow. The moment a step is done, write that one step as "- [x] step" on its own line before starting the next, never all at the end. Never post the whole list again; a new step is one more "- [ ] step" line.',
      tools.includes('browser_open') ? '- Use the Lunchbox browser (browser_ tools' + (tools.includes('expert_look') ? ', expert_look' : '') + ') for anything in a web browser, so the person sees it. Never start Playwright, Puppeteer or a headless Chrome of your own; the project\'s own tests may.' : '',
      '- Claims like "the tests pass" or "the build works" are checked against the commands that ran in this room after the last edit. Run the check before claiming it.',
      '- What the person may copy goes in its own fenced block: commands and code in their language, a prompt or a message as ```text.',
      '- Write for the person: short and plain.' + (alone ? '' : ' Do not repeat what others already said.'),
    ].filter(Boolean).join('\n'),
    pack ? `Room focus, ${pack.name}: ${pack.brief}` : '',
    rules.length ? `How this person wants the work done:\n${rules.join('\n')}` : '',
    studio ? studioCore(studio, meta.sparks, meta.lately) : '',
    main === me.id ? lunchbox(tools.includes('propose_flow')) : '',
  ].filter(Boolean).join('\n\n')
}

function acts(list: Act[]) {
  const parts = list.slice(-8).map((a) => (a.t === 'cmd' ? `ran \`${a.command}\` (exit ${a.exit ?? '?'})` : a.t === 'edit' ? `edited ${a.path}` : a.t === 'agent' ? `subagent "${a.task}" (${a.state})` : `${a.name} ${a.detail}`.trim()))
  return parts.length ? `\n  [${parts.join('; ')}]` : ''
}

export function line(e: Event, name: (id: string) => string): string | null {
  switch (e.kind) {
    case 'you': return `Person: ${e.text}${e.files?.length ? `\n  [attached: ${e.files.join(', ')}. Read them before answering.]` : ''}`
    case 'say': return e.error && !e.text ? null : `${name(e.who)}: ${e.text}${acts(e.acts)}`
    case 'hands': return e.via === 'cli' ? `[${name(e.from)} started ${name(e.to)} from its own command line, outside the room${e.answer ? `. It printed: ${e.answer.slice(0, 800)}` : ''}]` : `${name(e.to)}, answering ${name(e.from)} ("${e.ask}"): ${e.answer}${acts(e.acts)}`
    // Changing accounts changes nothing about who is doing the work.
    case 'wall': return e.seats ? null : `[${name(e.from)} stopped (${e.reason}); ${e.to ? `${name(e.to)} took over` : 'nobody could take over'}]`
    case 'run': return `[${e.who === 'you' ? 'Person' : name(e.who)} ran \`${e.command}\`, ${e.code === null ? e.how : `exit ${e.code}`}]${e.out ? `\n${e.out.slice(-800)}` : ''}`
    case 'image': return `[${name(e.by)} made an image for ${name(e.for)}, saved as ${e.path}: ${e.prompt.slice(0, 200)}]`
    case 'joined': return `[${name(e.by)} brought in ${name(e.who)} for: ${e.task}]`
    case 'chose': return `[Person chose: ${e.label}]`
    case 'pick': return `[Person picked ${name(e.who)}'s answer]`
    // A rewind changes the files under a session that remembers writing them.
    case 'note': return e.undo ? `[Person rewound the folder: ${e.text} Edits made after that point are gone, so read a file again before building on it.]` : null
    default: return null
  }
}

const BUDGET = 24000
// Older turns leave the window in steps of this many events, not one at a time, so the start of
// the conversation stays byte for byte the same for many turns and provider caches keep hitting.
const STEP = 12

// The conversation first, oldest to newest, because it only ever grows at the end: that makes it
// the cacheable prefix. Shared memory and the task change every turn, so they come last.
// An agent with a resumed session already holds everything up to its last turn and gets only
// what changed; any other agent gets the whole memory every turn.
export function prompt(meta: RoomMeta, events: Event[], me: string, task: string, name: (id: string) => string, resumed: boolean) {
  const seen = meta.seen[me] ?? {}
  // Memory that only grows is trimmed: the newest eight crewmate answers and the last thirty
  // decisions. Everything else in memory is kept whole.
  const answers = meta.blocks.filter((b) => b.id.startsWith('answer-'))
  const old = new Set(answers.slice(0, -8).map((b) => b.id))
  const blocks = meta.blocks.filter((b) => !old.has(b.id)).map((b) => (b.id === 'decisions' ? { ...b, text: b.text.split('\n').slice(-30).join('\n') } : b))
  const given = resumed ? blocks.filter((b) => b.v > (seen[b.id] ?? 0)) : blocks
  const memory = given.map((b) => `## ${b.title}\n${b.text.slice(0, 6000)}`).join('\n\n')
  const from = resumed ? meta.heard[me] ?? 0 : 0
  // A resumed session already holds what this agent said itself; only the others' turns are new.
  const lines = events.slice(from).filter((e) => !(resumed && e.kind === 'say' && e.who === me)).map((e) => line(e, name))
  let start = lines.length
  for (let size = 0; start > 0; start--) {
    const l = lines[start - 1]
    if (!l) continue
    if (size + l.length > BUDGET && size > 0) break
    size += l.length
  }
  // Rounded to steps so the cached prefix stays put, but never past the newest line. A resumed
  // delta has no prefix to protect, so it is never rounded away.
  if (start > 0 && !resumed) start = Math.min(Math.max(0, lines.length - 1), Math.ceil(start / STEP) * STEP)
  const history = lines.slice(start).filter((l): l is string => !!l)
  const head = history.length ? `${resumed ? 'Since your last turn' : start ? 'The conversation so far, latest part' : 'The conversation so far'}:` : ''
  const tail = [
    memory ? `Shared memory, ${resumed ? 'changed since you last looked' : 'everything the room knows'}:\n\n${memory}` : '',
    task,
  ].filter(Boolean).join('\n\n---\n\n')
  const sent = given.reduce((n, b) => n + Math.min(b.text.length, 6000), 0)
  const full = meta.blocks.reduce((n, b) => n + Math.min(b.text.length, 6000), 0)
  return {
    text: [head && `${head}\n\n${history.join('\n\n')}`, tail].filter(Boolean).join('\n\n---\n\n'),
    history: head ? [head, ...history] : [],
    tail,
    sent,
    full,
    seen: Object.fromEntries(meta.blocks.map((b) => [b.id, b.v])),
  }
}

// What a crewmate gets when it joins for one task instead of the conversation: the brief, the
// shared memory, the files changed so far, the person's latest message and the task. Stable parts
// first and the task last, so repeated joins share a cached prefix. Memory is bounded by
// MAX_PACKET: the brief always, then the newest blocks first. A resumed session gets only the
// blocks that changed since it last saw them.
const MAX_PACKET = 16000
export function briefing(meta: RoomMeta, events: Event[], me: string, task: string, resumed = false, recent: string[] = []) {
  const seen = meta.seen[me] ?? {}
  const answers = meta.blocks.filter((b) => b.id.startsWith('answer-'))
  const old = new Set(answers.slice(0, -4).map((b) => b.id))
  const blocks = meta.blocks
    .filter((b) => !old.has(b.id) && (!resumed || b.v > (seen[b.id] ?? 0)))
    .map((b) => (b.id === 'decisions' ? { ...b, text: b.text.split('\n').slice(-20).join('\n') } : b))
  const part = (b: { title: string; text: string }) => `## ${b.title}\n${b.text.slice(0, 4000)}\n\n`
  const kept = new Set<string>()
  let size = 0
  for (const b of [...blocks.filter((b) => b.id === 'brief'), ...blocks.filter((b) => b.id !== 'brief').reverse()]) {
    const n = part(b).length
    if (size + n > MAX_PACKET && b.id !== 'brief') continue
    kept.add(b.id)
    size += n
  }
  const given = blocks.filter((b) => kept.has(b.id))
  const memory = given.map(part).join('').trim()
  const tracked = meta.blocks.some((b) => b.id === 'files')
  const files = tracked ? [] : [...new Set(events.flatMap((e) => (e.kind === 'say' || e.kind === 'hands' ? e.acts.flatMap((a) => (a.t === 'edit' ? [a.path] : [])) : [])))].slice(-40)
  const asked = [...events].reverse().find((e) => e.kind === 'you')
  const latest = asked?.kind === 'you' ? `${asked.text}${asked.files?.length ? `\n[attached: ${asked.files.join(', ')}]` : ''}` : ''
  const tail = [
    `You are joining this room for one task. You have not seen the whole conversation; this briefing is what you need.`,
    memory ? `What the room knows${resumed ? ', changed since you last looked' : ''}:\n\n${memory}` : '',
    files.length ? `Files changed in this room so far:\n${files.map((f) => `- ${f}`).join('\n')}` : '',
    recent.length ? `The last few lines of the room:\n\n${recent.join('\n\n')}` : latest ? `The person's latest message:\n${latest}` : '',
    task,
  ].filter(Boolean).join('\n\n---\n\n')
  const full = meta.blocks.reduce((n, b) => n + Math.min(b.text.length, 6000), 0)
  return { text: tail, history: [] as string[], tail, sent: memory.length, full, seen: Object.fromEntries(given.map((b) => [b.id, b.v])) }
}
