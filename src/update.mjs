/**
 * Brings this computer up to date when an operator asks for it in the database.
 *
 * The database can only say "update". What that means is fixed here and in config.yaml: the newest code of the repository
 * this folder was cloned from, and one command of the owner of this computer. Nothing to run ever comes from the database.
 */
import { execFile } from 'node:child_process'
import path from 'node:path'
import { ROOT } from './config.mjs'

const MINUTE = 60_000

/** True when launchd runs this process, and so starts it again after it ends. */
export const inService = () => process.platform === 'darwin' && (process.env.XPC_SERVICE_NAME ?? '').startsWith('com.claude-worker.')

function run(command, args, { cwd, minutes = 5, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { cwd, timeout: minutes * MINUTE, maxBuffer: 5e7, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } }, (e, stdout, stderr) => {
      if (!e) return resolve(stdout.trim())
      // The last lines of both, since programs differ in where they say what went wrong
      const said = `${stdout.trim().slice(-300)}\n${stderr.trim().slice(-300)}`.trim()
      reject(new Error(`${path.basename(command)} ${args[0] ?? ''}: ${e.killed ? `took longer than ${minutes} minutes` : said || e.message}`))
    })
    child.stdin?.end()
  })
}

/** Ends without an error when the new version is in place and has passed every check. Otherwise the old one is back. */
export async function updateAll({ home, update }, { root = ROOT, log = () => {} } = {}) {
  const git = (...args) => run('git', args, { cwd: root })
  if (await git('status', '--porcelain', '--untracked-files=no')) throw new Error(`files in ${root} were changed by hand`)
  const old = await git('rev-parse', 'HEAD')
  const packages = async (from, to) => {
    if (await git('diff', '--name-only', from, to, '--', 'package-lock.json')) await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: root, minutes: 10 })
  }
  try {
    await git('pull', '--ff-only')
    const now = await git('rev-parse', 'HEAD')
    log(`update: ${old.slice(0, 7)} to ${now.slice(0, 7)}`)
    await packages(old, now)
    await run(process.execPath, [path.join(root, 'bin/claude-worker.mjs'), 'check', '--home', home], { cwd: root })
    if (update) {
      const [command, ...args] = update.command
      await run(command, args, { cwd: home, minutes: update.timeout_minutes, env: { CLAUDE_WORKER_DIR: root, CLAUDE_WORKER_HOME: home, CLAUDE_WORKER_NO_RESTART: '1' } })
    }
  } catch (e) {
    const now = await git('rev-parse', 'HEAD')
    if (now !== old) {
      await git('reset', '--keep', old)
      await packages(now, old)
    }
    throw e
  }
}
