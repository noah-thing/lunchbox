import { _electron as electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The Stacks page with a second Codex account, a folder rule and the add flows. node test/stacks-shot.mjs
const root = new URL('..', import.meta.url).pathname
const out = root + 'test/shots/stacks-'
mkdirSync(root + 'test/shots', { recursive: true })
const temp = (name) => mkdtempSync(join(tmpdir(), `lunchbox-${name}-`))
const bin = temp('bin')
const work = temp('work')
const profile = temp('profile')
chmodSync(root + 'test/fake-agent.mjs', 0o755)
for (const name of ['claude', 'codex', 'grok']) symlinkSync(root + 'test/fake-agent.mjs', `${bin}/${name}`)
const home = join(profile, 'data', 'accounts', 'codex', 'w1')
mkdirSync(home, { recursive: true })
const claim = Buffer.from(JSON.stringify({ email: 'noah@work.example' })).toString('base64url')
writeFileSync(join(home, 'auth.json'), JSON.stringify({ tokens: { id_token: `x.${claim}.y` } }))
writeFileSync(join(profile, 'data', 'stacks.json'), JSON.stringify({
  stacks: { 'login:codex': [{ id: 'w1', label: 'Work', home, only: [join(work, 'client')], added: 1 }] },
  names: { 'login:codex': 'Personal' },
}))

const app = await electron.launch({
  executablePath: createRequire(import.meta.url)('electron'),
  args: ['.', `--user-data-dir=${profile}`], cwd: root,
  env: { ...process.env, CODEX_HOME: temp('codex'), CLAUDE_CONFIG_DIR: temp('claude'), GROK_HOME: temp('grok'), LB_FOLDER: 'shared', LB_PLAN_LIMITS: 'off', LB_WORKSPACE: work, LUNCHBOX_PATH: `${bin}:${process.execPath.replace(/\/[^/]+$/, '')}:/usr/bin:/bin`, LUNCHBOX_PATH_ONLY: '1' },
  timeout: 30000,
})
const kill = setTimeout(() => { console.log('timed out'); app.close().finally(() => process.exit(1)) }, 90000)
const page = await app.firstWindow()
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900))
const shot = async (name, wait = 700) => { await page.waitForTimeout(wait); await page.screenshot({ path: out + name + '.png' }) }

await page.waitForSelector('.onboard')
for (let i = 0; i < 4; i++) { await page.keyboard.press('Enter'); await page.waitForTimeout(i ? 900 : 2600) }
await page.waitForSelector('.newroom')
await page.click('.sbitem:has-text("Stacks")')
await page.waitForSelector('.stackrules')
await shot('01-page', 1500)
await page.click('.group:has-text("Codex") .stackstyle button:has-text("Evenly")')
await shot('01b-even', 500)
await page.click('.group:has-text("Codex") .stackstyle button:has-text("Automatic")')
await page.click('.group:has-text("Codex") h2 .btn')
await shot('02-add-login', 500)
await page.keyboard.press('Escape')
await page.click('.stackstart .chip >> nth=0')
await shot('03-add-key', 500)
await page.click('.stackopen .btn.quiet')
await page.click('.seat:has-text("Work") [aria-label="Work actions"]')
await shot('04-menu', 400)
await page.keyboard.press('Escape')
await page.dblclick('.seat:has-text("Personal") b')
await shot('05-rename', 300)
await page.keyboard.press('Escape')
await page.click('.sbitem:has-text("New room")')
await page.waitForSelector('.newroom')
await page.click('[aria-label="Agents in this room"]')
await page.click('.crewrow:has-text("Codex") .modelchip')
await shot('07-picker', 600)
await page.click('.acctseg button:has-text("Work")')
await shot('07b-picked', 500)
await page.keyboard.press('Escape')
await page.waitForTimeout(300)
if (!(await page.locator('.crewrow').count())) await page.click('[aria-label="Agents in this room"]')
await shot('08-crew-chip', 500)
await page.keyboard.press('Escape')
await page.setViewportSize({ width: 720, height: 900 }).catch(() => {})
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 900))
await shot('06-narrow', 800)
console.log(errors.length ? errors.join('\n') : 'no errors')
clearTimeout(kill)
await app.close()
