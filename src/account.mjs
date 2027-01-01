/**
 * Keeps the Claude account of this computer away from the results.
 *
 * With a Claude sign-in, Claude Code tells every run the account's email address, and a stranger's job could ask for it. So
 * runs get a home folder of their own, where the account's details lack the email and names. The sign-in itself (keychain)
 * and ~/.claude (its locks and transcripts) are the real ones, reached through links. If a new version of Claude Code finds
 * the email some other way, `toldTheEmail` notices, and results that name the account are still stopped.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PRIVATE = ['emailAddress', 'displayName', 'fullName', 'organizationName']

function account() {
  try { return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).oauthAccount || {} } catch { return {} }
}
function link(from, to) {
  try { fs.symlinkSync(from, to) } catch (e) { if (e.code !== 'EEXIST') throw e }
}

/** What to add to the environment of a run. Called before each one, since Claude Code fetches old account details anew. */
export function privateHome(config) {
  const home = path.join(config.work_dir, 'claude-home')
  fs.mkdirSync(path.join(home, 'Library'), { recursive: true, mode: 0o700 })
  link(path.join(os.homedir(), 'Library/Keychains'), path.join(home, 'Library/Keychains'))
  link(path.join(os.homedir(), '.claude'), path.join(home, '.claude'))
  const details = { ...account(), profileFetchedAt: Date.now() }
  for (const key of PRIVATE) delete details[key]
  const file = path.join(home, '.claude.json'), next = `${file}.${process.pid}`
  fs.writeFileSync(next, JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: details }), { mode: 0o600 })
  fs.renameSync(next, file)
  // Without the second setting the details are fetched again at start
  return { HOME: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
}

const letters = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
/** Does the text hold the account's email, plain, split by tags or spaces, or written as "name [at] site dot com"? */
export function namesAccount(text, email = account().emailAddress) {
  if (!email) return false
  const [name, site = ''] = email.split('@').map((s) => s.toLowerCase())
  const forms = [`${name}${site}`, `${name}at${site.replaceAll('.', 'dot')}`, `${name}at${site}`].map(letters)
  const plain = text.replace(/&#x([0-9a-f]+);?/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff))).replace(/&#(\d+);?/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
  return [plain, plain.replace(/<[^>]*>/g, '')].map(letters).some((t) => forms.some((f) => t.includes(f)))
}

/** True when the transcripts of a job show that Claude Code gave the email after all. */
export function toldTheEmail(jobDir) {
  const { emailAddress } = account()
  if (!fs.existsSync(jobDir)) return false
  const dir = path.join(os.homedir(), '.claude/projects', fs.realpathSync(jobDir).replace(/[^A-Za-z0-9]/g, '-'))
  if (!emailAddress || !fs.existsSync(dir)) return false
  return fs.readdirSync(dir).some((f) => f.endsWith('.jsonl') && fs.readFileSync(path.join(dir, f), 'utf8').includes(`The user's email address is ${emailAddress}`))
}
