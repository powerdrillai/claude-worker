/** Updates of a clone from a real repository. The program in it is a stand-in whose check can be told to fail. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { inService, updateAll } from '../src/update.mjs'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-update-')))
after(() => fs.rmSync(root, { recursive: true, force: true }))
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
let n = 0

/** A clone at version 1 with a home folder, and a way to publish the next version. */
function setup() {
  const base = path.join(root, String(n++)), author = `${base}/author`, clone = `${base}/clone`, home = `${base}/home`
  fs.mkdirSync(`${author}/bin`, { recursive: true })
  fs.mkdirSync(home)
  const write = (version, code) => {
    fs.writeFileSync(`${author}/version`, version)
    fs.writeFileSync(`${author}/bin/claude-worker.mjs`, `import fs from 'node:fs'
fs.appendFileSync(${JSON.stringify(`${base}/log`)}, '${version}: ' + process.argv.slice(2).join(' ') + '\\n')
if (${code}) { console.log('FAIL  claude    too old'); process.exit(${code}) }`)
    git(author, 'add', '-A')
    git(author, 'commit', '-qm', version)
  }
  git(author, 'init', '-q', '-b', 'main')
  write('1', 0)
  git(base, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
  git(author, 'remote', 'add', 'origin', `${base}/origin.git`)
  git(author, 'push', '-q', '-u', 'origin', 'main')
  git(base, 'clone', '-q', `${base}/origin.git`, 'clone')
  return {
    clone, home, version: () => fs.readFileSync(`${clone}/version`, 'utf8'), log: () => fs.existsSync(`${base}/log`) ? fs.readFileSync(`${base}/log`, 'utf8') : '',
    publish(version, code = 0) { write(version, code); git(author, 'push', '-q') },
    command(script) { const f = `${base}/more.sh`; fs.writeFileSync(f, `#!/bin/bash\n${script}\n`, { mode: 0o755 }); return { command: [f, 'now'], timeout_minutes: 1 } },
  }
}

test('the newest version is fetched, checked, and followed by the owner\'s own command', async () => {
  const s = setup()
  s.publish('2')
  await updateAll({ home: s.home, update: s.command('echo "$1 $CLAUDE_WORKER_DIR $CLAUDE_WORKER_NO_RESTART" > "$CLAUDE_WORKER_HOME/ran"') }, { root: s.clone })
  assert.equal(s.version(), '2')
  assert.equal(s.log(), `2: check --home ${s.home}\n`)
  assert.equal(fs.readFileSync(`${s.home}/ran`, 'utf8'), `now ${s.clone} 1\n`)
})

test('a version that does not pass its check is taken back', async () => {
  const s = setup()
  s.publish('2', 3)
  await assert.rejects(updateAll({ home: s.home, update: null }, { root: s.clone }), /too old/)
  assert.equal(s.version(), '1')
})

test('when the command of the owner fails, the old version comes back too', async () => {
  const s = setup()
  s.publish('2')
  await assert.rejects(updateAll({ home: s.home, update: s.command('echo "no room left" >&2; exit 1') }, { root: s.clone }), /no room left/)
  assert.equal(s.version(), '1')
})

test('files changed by hand are left alone', async () => {
  const s = setup()
  s.publish('2')
  fs.writeFileSync(`${s.clone}/version`, 'mine')
  await assert.rejects(updateAll({ home: s.home, update: null }, { root: s.clone }), /changed by hand/)
  assert.equal(s.version(), 'mine')
})

test('only a worker that the service started updates itself', () => {
  const was = process.env.XPC_SERVICE_NAME
  process.env.XPC_SERVICE_NAME = 'application.com.apple.Terminal.1'
  assert.equal(inService(), false)
  process.env.XPC_SERVICE_NAME = 'com.claude-worker.instance'
  assert.equal(inService(), process.platform === 'darwin')
  if (was === undefined) delete process.env.XPC_SERVICE_NAME
  else process.env.XPC_SERVICE_NAME = was
})
