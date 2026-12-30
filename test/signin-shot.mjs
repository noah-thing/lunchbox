import { _electron as electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A signed out Claude Code, from the first launch to a room that carries on after the sign in.
// node test/signin-shot.mjs
const root = new URL('..', import.meta.url).pathname
const out = root + 'test/shots/signin-'
mkdirSync(root + 'test/shots', { recursive: true })
const temp = (name) => mkdtempSync(join(tmpdir(), `lunchbox-${name}-`))
const bin = temp('bin')
const work = temp('work')
chmodSync(root + 'test/fake-agent.mjs', 0o755)
for (const name of ['claude', 'codex']) symlinkSync(root + 'test/fake-agent.mjs', `${bin}/${name}`)

const login = temp('login')
writeFileSync(join(login, 'refuse'), '')
const app = await electron.launch({
  executablePath: createRequire(import.meta.url)('electron'),
  args: ['.', `--user-data-dir=${temp('profile')}`], cwd: root,
  env: { ...process.env, FAKE_LOGIN: login, FAKE_LOGIN_WAIT: '1200', LB_FOLDER: 'shared', LB_PLAN_LIMITS: 'off', LB_WORKSPACE: work, LUNCHBOX_PATH: `${bin}:${process.execPath.replace(/\/[^/]+$/, '')}:/usr/bin:/bin`, LUNCHBOX_PATH_ONLY: '1' },
  timeout: 30000,
})
const kill = setTimeout(() => { console.log('timed out'); app.close().finally(() => process.exit(1)) }, 80000)
const page = await app.firstWindow()
page.setDefaultTimeout(8000)
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860))
const shot = async (name, wait = 700) => { await page.waitForTimeout(wait); await page.screenshot({ path: out + name + '.png' }) }

try {
  await page.waitForSelector('.onboard')
  await page.keyboard.press('Enter')
  await shot('01-onboard', 3200)
  for (let i = 0; i < 3; i++) { await page.keyboard.press('Enter'); await page.waitForTimeout(900) }
  await page.waitForSelector('.newroom')
  await page.click('[aria-label="Agents in this room"]')
  await shot('02-crew', 500)
  await page.keyboard.press('Escape')
  await page.fill('.composer textarea', '/login')
  await shot('03-slash', 400)
  await page.keyboard.press('Enter')
  await page.waitForSelector('.signsheet')
  await shot('04-sheet', 600)
  await page.keyboard.press('Escape')
  await page.fill('.composer textarea', 'Write a small page that says hello')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.signin')
  await shot('05-wall', 1500)
  await page.click('.decide .signin .btn:has-text("Sign in")')
  await page.waitForSelector('.decide .signin .btn:has-text("Cancel")')
  await shot('06-signing', 300)
  await page.waitForSelector('.decide .signin .bad')
  await shot('07-refused', 300)
  rmSync(join(login, 'refuse'))
  await page.click('.decide .signin .btn:has-text("Try again")')
  await page.waitForSelector('.decide .signin .btn:has-text("Carry on")')
  await shot('08-signed-in', 400)
  await page.click('.decide .signin .btn:has-text("Carry on")')
  await shot('09-carried-on', 5000)
  await page.click('.sbitem:has-text("Agents")')
  await shot('10-agents', 900)
  await page.click('text=Building, running and fixing tests')
  await shot('11-agent-open', 700)
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
  await page.click('.sbitem:has-text("New room")')
  await page.fill('.composer textarea', '/login codex')
  await page.keyboard.press('Escape')
  await page.click('.composer button[aria-label^="Send"], .composer .send')
  await page.waitForSelector('.signsheet')
  await shot('12-sheet-light', 600)
  await page.keyboard.press('Escape')
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
  await page.click('.sbitem:has-text("Stacks")')
  await page.click('.group:has-text("Claude Code") h2 .btn')
  await shot('13-add', 500)
  await page.fill('.seatadd .input', 'Work')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.signing')
  await shot('14-adding', 300)
  await page.waitForSelector('.seat:has-text("Work")')
  await page.waitForSelector('.signing', { state: 'detached' })
  await shot('15-added', 500)
} catch (e) {
  console.log(String(e).split('\n')[0])
  await page.screenshot({ path: out + 'stuck.png' })
}
console.log(errors.length ? errors.join('\n') : 'no errors')
clearTimeout(kill)
await app.close()
