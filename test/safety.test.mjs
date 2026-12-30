import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { loadConfig, ROOT } from '../src/config.mjs'
import { confined } from '../src/sandbox.mjs'
import { openStorage } from '../src/storage.mjs'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-safety-')))
after(() => fs.rmSync(root, { recursive: true, force: true }))

let n = 0
function home(change = {}) {
  const dir = path.join(root, `home-${n++}`)
  fs.cpSync(path.join(ROOT, 'template'), dir, { recursive: true })
  fs.writeFileSync(`${dir}/.env`, 'DATABASE_URL=postgres://x', { mode: 0o600 })
  for (const [file, [from, to]] of Object.entries(change)) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8')
    assert.ok(text.includes(from), `${file} has ${from}`)
    fs.writeFileSync(path.join(dir, file), text.replace(from, to))
  }
  return dir
}
const TASK = 'tasks/brief/task.yaml'

test('the template is valid once .env is filled in', () => {
  const c = loadConfig(home())
  assert.equal(c.tasks.get('brief').make.budget_usd, 1)
  assert.equal(c.database.url, 'postgres://x')
})

test('a worker does every task that is installed, unless the settings name some', () => {
  const dir = home()
  fs.cpSync(`${dir}/tasks/brief`, `${dir}/tasks/another`, { recursive: true })
  fs.mkdirSync(`${dir}/tasks/unfinished`)
  assert.deepEqual([...loadConfig(dir).tasks.keys()], ['another', 'brief'])
  fs.appendFileSync(`${dir}/config.yaml`, '\ntasks: [brief]\n')
  assert.deepEqual([...loadConfig(dir).tasks.keys()], ['brief'])
  const none = home()
  fs.rmSync(`${none}/tasks`, { recursive: true })
  assert.throws(() => loadConfig(none), /there is no task/)
})

test('unsafe or misspelled settings are refused', () => {
  const refused = [
    [{ [TASK]: ['make:\n', 'make:\n  tools: [Read, Bash]\n'] }, /Bash is not allowed/],
    [{ [TASK]: ['screen:\n', 'scren:\n'] }, /scren is not a setting/],
    [{ [TASK]: ['refuse: [off_topic, harms_computer, manipulation, illegal, deception]', 'refuse: []'] }, /must list the reasons/],
    [{ [TASK]: ['prompt: screen.md', 'prompt: missing.md'] }, /does not exist/],
    [{ [TASK]: ['file: out/brief.md', 'file: ../../.env'] }, /must be inside the job folder/],
    [{ [TASK]: ['key: results/{id}/{random}/{name}', 'key: results/{name}'] }, /needs \{id\}/],
    [{ 'config.yaml': ['# tasks: [brief]', 'tasks: [../brief]'] }, /does not exist/],
    [{ 'config.yaml': ['daily_budget_usd: 500', 'attempts_x: 1'] }, /attempts_x is not a setting/],
    [{ 'config.yaml': ['${DATABASE_URL}', '${NOT_THERE}'] }, /needs NOT_THERE/],
    [{ 'config.yaml': ['concurrency: 1', `concurrency: 1\nsandbox: {read: [${root}]}`] }, /contains the .env/],
  ]
  for (const [change, words] of refused) assert.throws(() => loadConfig(home(change)), words)
  const open = home()
  fs.chmodSync(`${open}/.env`, 0o644)
  assert.throws(() => loadConfig(open), /chmod 600/)
})

test('storage keys cannot climb out', async () => {
  const s = openStorage({ folder: `${root}/files` })
  for (const key of ['../x', 'a/../../x', '/etc/hosts', 'a//b', '', null]) await assert.rejects(async () => s.get(key, 10), /not a usable storage key/)
  await s.put('a/b', Buffer.from('12345'))
  await assert.rejects(s.get('a/b', 4), /too large/)
})

test('a program in the sandbox cannot reach out', { skip: process.platform !== 'darwin' }, async () => {
  const dir = path.join(root, 'job'), secret = path.join(os.homedir(), `.cw-test-${process.pid}`)
  fs.mkdirSync(dir)
  fs.writeFileSync(secret, 'secret')
  const theirs = path.join(os.tmpdir(), `cw-other-app-${process.pid}`)
  fs.writeFileSync(theirs, 'x')
  const go = (...command) => confined({ dir, command, timeoutMs: 15_000 })
  try {
    const tries = {
      home: ['/bin/cat', secret], 'temporary files of other apps': ['/bin/cat', theirs], 'list home': ['/bin/ls', os.homedir()], network: ['/usr/bin/curl', '-sm', '5', 'https://example.com'],
      write: ['/usr/bin/touch', path.join(root, 'outside')], keychain: ['/usr/bin/security', 'list-keychains'], clipboard: ['/bin/sh', '-c', 'test -n "$(pbpaste)"'],
      'open an app': ['/usr/bin/open', '-g', '-a', 'TextEdit'], 'tell an app': ['/usr/bin/osascript', '-e', 'tell application "Finder" to get name of home'],
    }
    const got = await Promise.all(Object.entries(tries).map(async ([what, command]) => [what, (await go(...command)).code]))
    for (const [what, code] of got) assert.notEqual(code, 0, what)
  } finally { fs.rmSync(secret); fs.rmSync(theirs) }
  assert.equal((await go('node', '-e', 'require("fs").writeFileSync("in", "1")')).code, 0)
  assert.ok(fs.existsSync(`${dir}/in`))
  assert.deepEqual((await go('/usr/bin/env')).stdout.split('\n').map((l) => l.split('=')[0]).filter((k) => /KEY|TOKEN|SECRET|DATABASE/.test(k)), [])
})

test('a program that takes too long is stopped with everything it started', { skip: process.platform !== 'darwin' }, async () => {
  const dir = path.join(root, 'slow')
  fs.mkdirSync(dir)
  const mark = String(300 + Math.random())
  const r = await confined({ dir, command: ['/bin/sh', '-c', `sleep ${mark} & sleep ${mark}`], timeoutMs: 500 })
  assert.equal(r.timedOut, true)
  assert.throws(() => execFileSync('/usr/bin/pgrep', ['-f', `sleep ${mark}`]))
})
