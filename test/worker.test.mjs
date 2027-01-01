// The whole path with a database of its own, the real sandbox and a stand-in for Claude. Needs initdb and pg_ctl.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import postgres from 'postgres'
import { loadConfig, ROOT } from '../src/config.mjs'
import { localAddress } from '../src/address.mjs'
import { startWorker } from '../src/worker.mjs'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-test-')))
const FAST = { pollMs: 50, beatMs: 100, renewMs: 150 }
const cli = path.join(ROOT, 'bin/claude-worker.mjs')
let port, admin
const workers = []

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)) }) })
async function until(what, check, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const found = await check()
    if (found) return found
    await new Promise((r) => setTimeout(r, 40))
  }
  assert.fail(`timed out waiting for: ${what}`)
}

/** A settings folder of its own; every test gets its own owner so that tests do not take each other's jobs. */
function settings({ name = 'w', config = '', limits = '' } = {}) {
  const home = path.join(root, randomUUID().slice(0, 8)), owner = randomUUID()
  fs.cpSync(path.join(ROOT, 'template'), home, { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'test/fake-claude.mjs'), path.join(home, 'claude.mjs'))
  fs.chmodSync(path.join(home, 'claude.mjs'), 0o755)
  fs.writeFileSync(path.join(home, '.env'), `DATABASE_URL=postgres://claude_worker:CHANGE_ME@127.0.0.1:${port}/postgres\n`, { mode: 0o600 })
  fs.writeFileSync(path.join(home, 'config.yaml'), `name: ${name}
tasks: [brief]
work_dir: work
database: {url: "\${DATABASE_URL}", only_owners: [${owner}]}
storage: {folder: files}
claude: {command: ${path.join(home, 'claude.mjs')}}
limits: {daily_budget_usd: 1000, min_free_disk_gb: 0${limits}}
${config}`)
  const log = () => (fs.existsSync(path.join(home, 'fake.log')) ? fs.readFileSync(path.join(home, 'fake.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
  return { home, owner, log, load: () => loadConfig(home) }
}
const start = async (s, more) => { const w = await startWorker(s.load(), { ...FAST, ...more }); workers.push(w); return w }
const add = async (s, input = {}, files = []) => (await admin`insert into claude_worker.jobs (task, owner, input, files) values ('brief', ${s.owner}, ${admin.json(input)}, ${admin.json(files)}) returning id`)[0].id
const read = async (id) => (await admin`select *, cost_usd::float8 as cost from claude_worker.jobs where id = ${id}`)[0]
const closed = (id) => until('the job to end', async () => { const j = await read(id); return !['queued', 'running'].includes(j.status) && j })
const stored = (s) => { const dir = path.join(s.home, 'files'); return fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) : [] }

before(async () => {
  fs.mkdirSync(`${root}/user/.claude`, { recursive: true })
  fs.writeFileSync(`${root}/user/.claude.json`, JSON.stringify({ oauthAccount: { accountUuid: 'u1', emailAddress: 'Operator@example.com', fullName: 'Olga Operator' } }))
  process.env.HOME = `${root}/user`
  port = await freePort()
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG'))), LC_ALL: 'C' }
  execFileSync('initdb', ['-D', `${root}/db`, '-U', 'admin', '--auth=trust', '-N'], { env, stdio: 'ignore' })
  execFileSync('pg_ctl', ['-D', `${root}/db`, '-l', `${root}/db.log`, '-w', '-o', `-p ${port} -c listen_addresses=127.0.0.1 -k ${root}`, 'start'], { env, stdio: 'ignore' })
  admin = postgres(`postgres://admin@127.0.0.1:${port}/postgres`, { onnotice: () => {} })
  const sql = (...a) => execFileSync(process.execPath, [cli, 'schema', '--home', `${root}/none`, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  await admin.unsafe(sql())
  await admin.unsafe(sql()) // safe to run again
  await admin.unsafe(sql('--role'))
})
after(async () => {
  await Promise.all(workers.map((w) => w.stop()))
  await admin?.end()
  execFileSync('pg_ctl', ['-D', `${root}/db`, '-m', 'immediate', 'stop'], { stdio: 'ignore' })
  fs.rmSync(root, { recursive: true, force: true })
})

test('takes only jobs that its version of the task can do, and only tests when told so', async () => {
  const s = settings({ name: 'versions' }), needs = (n, isTest = false) => admin`insert into claude_worker.jobs (task, owner, needs_version, test) values ('brief', ${s.owner}, ${n}, ${isTest}) returning id`.then((r) => r[0].id)
  fs.writeFileSync(path.join(s.home, 'tasks/brief/VERSION'), '7 abc1234\n')
  const tooNew = await needs(8), fits = await needs(7)
  await start(s)
  await closed(fits)
  assert.equal((await read(tooNew)).status, 'queued')
  assert.deepEqual((await admin`select task_versions from claude_worker.workers where name = 'versions'`)[0].task_versions, { brief: 7 })
  await admin`update claude_worker.workers set tests_only = true where name = 'versions'`
  const user = await needs(0), trial = await needs(0, true)
  await closed(trial)
  assert.equal((await read(user)).status, 'queued')
  await admin`update claude_worker.workers set tests_only = false where name = 'versions'`
  await closed(user)
})

test('a job is screened, made, checked and stored, and leaves nothing behind', async () => {
  const s = settings()
  fs.mkdirSync(`${s.home}/files/uploads`, { recursive: true })
  fs.writeFileSync(`${s.home}/files/uploads/a`, 'my notes')
  const id = await add(s, { text: 'hello' }, [{ name: 'Notes März.txt', key: 'uploads/a' }])
  await start(s)
  const job = await closed(id)
  assert.equal(job.status, 'succeeded', job.error_detail)
  assert.equal(job.cost, 0.2)
  assert.deepEqual(job.usage.map((u) => u.stage), ['screening', 'making'])
  assert.equal(job.result.data.title, 'T')
  const [file] = job.result.files
  assert.match(file.key, new RegExp(`^results/${id}/[0-9a-f]{32}/brief.md$`))
  assert.match(fs.readFileSync(path.join(s.home, 'files', file.key), 'utf8'), /^# Title/)

  const [check, make] = s.log()
  assert.match(check.stdin, /my notes/)
  assert.ok(check.folder.includes('input') && !make.folder.some((f) => f.startsWith('.small')))
  assert.equal(check.args[check.args.indexOf('--tools') + 1], '')
  assert.equal(make.args[make.args.indexOf('--tools') + 1], 'Read,Write,Edit,Glob,Grep')
  for (const run of [check, make]) {
    for (const flag of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--permission-mode', '--permission-prompts']) assert.ok(run.args.includes(flag), flag)
    assert.deepEqual(run.env.filter((k) => !['HOME', 'PATH', 'USER', 'TMPDIR', 'LANG', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'].includes(k) && !k.startsWith('__CF')), [])
    assert.equal(run.account.accountUuid, 'u1')
    assert.ok(!/operator/i.test(JSON.stringify(run.account)), 'the account is never shown to Claude')
    assert.ok(!JSON.stringify(run).includes(s.owner), 'the owner is never shown to Claude')
  }
  await until('the job folder to go', () => !fs.readdirSync(`${s.home}/work/jobs`).length)
})

test('a refused request is never worked on', async () => {
  const s = settings()
  const id = await add(s, { screen: 'manipulation' })
  await start(s)
  const job = await closed(id)
  assert.deepEqual([job.status, job.error_code, job.error_message, job.attempts], ['refused', 'manipulation', 'Not this one.', 1])
  assert.equal(s.log().filter((r) => !r.screening).length, 0)
})

test('no verdict is not a yes', async () => {
  const s = settings()
  const id = await add(s, { screen: 'none' })
  await start(s)
  const job = await closed(id)
  assert.deepEqual([job.status, job.error_code, job.attempts], ['failed', 'screening_failed', 2])
  assert.equal(s.log().filter((r) => !r.screening).length, 0)
})

test('faults found by the check go back to Claude; a result that stays wrong is not delivered', async () => {
  const s = settings()
  const once = await add(s, { id: 1, make: 'wrong once' }), always = await add(s, { id: 2, make: 'always wrong' })
  await start(s)
  const fixed = await closed(once)
  assert.deepEqual([fixed.status, fixed.cost.toFixed(2)], ['succeeded', '0.30']) // screening, making, one fix: each counted once
  const fix = s.log().find((r) => r.id === 1 && r.args.includes('--resume'))
  assert.match(fix.stdin, /must start with a title/)
  const job = await closed(always)
  assert.deepEqual([job.status, job.error_code, job.result], ['failed', 'check_failed', null])
})

test('when the budget ends during a fix, the result is kept only if the check may fail', async () => {
  const strict = settings(), relaxed = settings(), broken = settings()
  const edit = (s, change) => { const f = path.join(s.home, 'tasks/brief/task.yaml'); fs.writeFileSync(f, change(fs.readFileSync(f, 'utf8'))) }
  edit(relaxed, (y) => y.replace('  rounds: 2', '  rounds: 2\n  required: false'))
  edit(broken, (y) => y.replace('  rounds: 2', '  rounds: 2\n  required: false\nbuild:\n  command: [node, "-e", "process.exit(3)"]'))
  const ends = await Promise.all([strict, relaxed, broken].map(async (s) => { const id = await add(s, { make: 'poor' }); await start(s); return closed(id) }))
  assert.deepEqual(ends.map((j) => [j.status, j.error_code, j.attempts]), [['failed', 'too_expensive', 1], ['succeeded', null, 1], ['failed', 'too_expensive', 1]])
})

test('Claude may decline, a link is not a result, and the account of this computer never leaves it', async () => {
  const s = settings({ config: 'concurrency: 3' })
  const ids = [await add(s, { make: 'refuse' }), await add(s, { make: 'link' }),
    ...(await Promise.all(['operator@example.com', '<i>operator</i>@example.com', 'operator [at] example dot com', 'operator&#64;example.com'].map((w) => add(s, { write64: Buffer.from(`By ${w}`).toString('base64') }))))]
  await start(s)
  const [refuse, link, ...leaks] = await Promise.all(ids.map(closed))
  assert.deepEqual([refuse.status, refuse.error_message], ['refused', 'No, thank you.'])
  assert.equal(link.status, 'failed')
  for (const leak of leaks) assert.deepEqual([leak.status, leak.error_code], ['failed', 'private_words'])
  assert.deepEqual(stored(s), [])
  // Someone who gives that address themselves gets it back
  const own = await add(s, { text: 'Sign it with Operator@example.com', write64: Buffer.from('By operator@example.com').toString('base64') })
  assert.equal((await closed(own)).status, 'succeeded')
})

test('when Claude is signed out, jobs wait and lose no attempt', async () => {
  const s = settings({ name: 'signed-out' })
  const id = await add(s, { screen: 'signed out' }), other = await add(s)
  await start(s)
  const [w] = await until('the worker to say why', async () => { const r = await admin`select * from claude_worker.workers where name = 'signed-out' and note is not null`; return r.length && r })
  assert.match(w.note, /Not logged in/)
  assert.match(w.last_error, /Not logged in/)
  for (const j of [await read(id), await read(other)]) assert.deepEqual([j.status, j.attempts], ['queued', 0])
})

test('an answer that is too long is the fault of its job: it counts, costs, and holds up no other', async () => {
  const s = settings({ name: 'too-long' })
  const id = await add(s, { make: 'too long' }), other = await add(s)
  await start(s)
  const job = await closed(id)
  assert.deepEqual([job.status, job.error_code, job.attempts], ['failed', 'making_failed', 2])
  assert.match(job.error_detail, /output token maximum/)
  assert.equal(job.cost, 0.4)
  assert.equal((await closed(other)).status, 'succeeded')
  assert.equal((await admin`select note from claude_worker.workers where name = 'too-long'`)[0].note, null)
})

test('a canceled job stops and delivers nothing', async () => {
  const s = settings()
  const id = await add(s, { make: 'slow' })
  await start(s)
  await until('the work to start', async () => (await read(id)).stage === 'making')
  await admin`update claude_worker.jobs set status = 'canceled' where id = ${id}`
  await until('the job folder to go', () => !fs.readdirSync(`${s.home}/work/jobs`).length)
  assert.equal((await read(id)).status, 'canceled')
  assert.deepEqual(stored(s), [])
})

test('stopping puts jobs back, and the worker is shown as stopped', async () => {
  const s = settings({ name: 'stopper' })
  const id = await add(s, { make: 'slow' })
  const w = await start(s)
  await until('the work to start', async () => (await read(id)).stage === 'making')
  await until('the heartbeat to show it', async () => (await admin`select active from claude_worker.workers where id = ${w.id}`)[0].active === 1)
  assert.equal((await admin`select local_ip from claude_worker.workers where id = ${w.id}`)[0].local_ip, localAddress())
  await w.stop()
  const job = await read(id)
  assert.deepEqual([job.status, job.attempts], ['queued', 0])
  const [row] = await admin`select * from claude_worker.workers where id = ${w.id}`
  assert.deepEqual([row.status, row.active], ['stopped', 0])
})

test('jobs of a lost worker are taken over, or closed after the last attempt', async () => {
  const s = settings()
  const lost = async (attempts) => { const id = await add(s); await admin`update claude_worker.jobs set status = 'running', attempts = ${attempts}, worker_id = 'gone', lease_expires_at = now() - interval '1 second' where id = ${id}`; return id }
  const again = await lost(1), over = await lost(2)
  await start(s)
  assert.equal((await closed(again)).status, 'succeeded')
  const job = await closed(over)
  assert.deepEqual([job.status, job.error_code], ['failed', 'worker_lost'])
})

test('two workers never do the same job', async () => {
  const s = settings({ name: 'a', config: 'concurrency: 3' })
  const ids = await Promise.all(Array.from({ length: 12 }, (_, id) => add(s, { id })))
  await Promise.all([start(s), start(s)])
  const done = await Promise.all(ids.map(closed))
  assert.ok(done.every((j) => j.status === 'succeeded' && j.attempts === 1))
  assert.equal(new Set(done.map((j) => j.worker_id)).size, 2)
  assert.equal(s.log().filter((r) => !r.screening).length, 12)
})

test('an operator can pause a computer, and the pause survives a restart', async () => {
  const s = settings({ name: 'pausable' })
  const first = await start(s)
  await admin`update claude_worker.workers set paused = true where id = ${first.id}`
  await until('the pause', async () => (await admin`select note from claude_worker.workers where id = ${first.id}`)[0].note === 'paused by an operator')
  await first.stop()
  const second = await start(s)
  // A start that was killed leaves its row behind; it goes once it is clearly dead
  await admin`insert into claude_worker.workers (id, name, version, tasks, status, capacity, heartbeat_at) values ('killed', 'pausable', '-', '{}', 'running', 1, now() - interval '2 minutes')`
  await until('the old row to go', async () => !(await admin`select 1 from claude_worker.workers where id = 'killed'`).length)
  const rows = await admin`select id, paused from claude_worker.workers where name = 'pausable'`
  assert.deepEqual([...rows], [{ id: second.id, paused: true }])
  const id = await add(s)
  await new Promise((r) => setTimeout(r, 500))
  assert.equal((await read(id)).status, 'queued')
  await admin`update claude_worker.workers set paused = false where id = ${second.id}`
  assert.equal((await closed(id)).status, 'succeeded')
})

test('an operator changes how many jobs run at the same time, without a restart', async () => {
  const s = settings({ name: 'wide' })
  const first = await start(s)
  const row = async () => (await admin`select id, active, capacity, wanted_capacity from claude_worker.workers where name = 'wide' order by started_at desc limit 1`)[0]
  const want = (n) => admin`update claude_worker.workers set wanted_capacity = ${n} where name = 'wide'`
  assert.equal((await row()).capacity, 1)
  const ids = [await add(s, { make: 'slow' }), await add(s, { make: 'slow' }), await add(s, { make: 'slow' })]
  await until('one job', async () => (await row()).active === 1)
  await want(2)
  await until('two jobs', async () => { const r = await row(); assert.ok(r.active <= 2); return r.active === 2 && r.capacity === 2 })
  await want(1)
  await until('the lower number', async () => (await row()).capacity === 1)
  assert.equal((await admin`select count(*)::int as n from claude_worker.jobs where owner = ${s.owner} and status = 'running'`)[0].n, 2, 'jobs in progress go on')
  await want(3)
  await until('the higher number', async () => (await row()).capacity === 3)
  await first.stop()
  const second = await start(s)
  assert.deepEqual({ ...(await row()), active: 0 }, { id: second.id, active: 0, capacity: 3, wanted_capacity: 3 }, 'kept over a restart')
  await want(null)
  await until('the settings again', async () => (await row()).capacity === 1)
  await admin`update claude_worker.jobs set status = 'canceled' where id = any(${ids})`
})

test('no new jobs once the daily budget is used up', async () => {
  const s = settings({ name: 'poor' })
  fs.writeFileSync(`${s.home}/config.yaml`, fs.readFileSync(`${s.home}/config.yaml`, 'utf8').replace('daily_budget_usd: 1000', 'daily_budget_usd: 0'))
  const id = await add(s)
  await start(s)
  await until('the note', async () => (await admin`select 1 from claude_worker.workers where name = 'poor' and note = 'daily budget used up'`).length)
  assert.equal((await read(id)).status, 'queued')
})

test('the budget in the database goes before the one in the settings, without a restart', async () => {
  const s = settings({ name: 'funded' })
  const budget = (usd) => admin`update claude_worker.settings set daily_budget_usd = ${usd}`
  await budget(0)
  try {
    const id = await add(s)
    await start(s)
    await until('the note', async () => (await admin`select 1 from claude_worker.workers where name = 'funded' and note = 'daily budget used up'`).length)
    assert.equal((await read(id)).status, 'queued')
    await budget(1000)
    assert.equal((await closed(id)).status, 'succeeded')
  } finally { await budget(null) }
})

test('a computer can have a budget of its own, which it keeps after a restart', async () => {
  const s = settings({ name: 'thrifty' }), row = async () => (await admin`select note, wanted_budget_usd::float8 as budget from claude_worker.workers where name = 'thrifty' order by heartbeat_at desc limit 1`)[0]
  const w = await start(s), first = await add(s)
  assert.equal((await closed(first)).status, 'succeeded')
  await admin`update claude_worker.workers set wanted_budget_usd = 0.1 where name = 'thrifty'`
  const second = await add(s)
  await until('the note', async () => (await row()).note === 'daily budget used up')
  await w.stop()
  await start(s)
  await until('the note after a restart', async () => (await row()).note === 'daily budget used up')
  assert.equal((await row()).budget, 0.1)
  assert.equal((await read(second)).status, 'queued')
  const other = settings({ name: 'spender' })
  assert.equal((await start(other), await closed(await add(other))).status, 'succeeded')
  await admin`update claude_worker.workers set wanted_budget_usd = 100 where name = 'thrifty'`
  assert.equal((await closed(second)).status, 'succeeded')
})

test('an update waits for the running job, and a failed one leaves the old version at work', async () => {
  const s = settings({ name: 'updated' }), row = async () => (await admin`select note, status, paused, update_wanted, last_error from claude_worker.workers where name = 'updated' order by heartbeat_at desc limit 1`)[0]
  const calls = []
  let fail = true
  const id = await add(s, { make: 'a moment' })
  await start(s, { update: async () => { calls.push((await read(id)).status); if (fail) throw new Error('no network') }, onUpdated: () => calls.push('restart') })
  await until('the job to run', async () => (await read(id)).status === 'running')
  await admin`update claude_worker.workers set update_wanted = true where name = 'updated'`
  await until('the failure', async () => /Update failed.*no network/.test((await row()).last_error ?? ''))
  assert.deepEqual(calls, ['succeeded'])
  assert.equal((await row()).update_wanted, false)
  assert.equal((await closed(await add(s))).status, 'succeeded')
  fail = false
  await admin`update claude_worker.workers set update_wanted = true, paused = true where name = 'updated'`
  await until('the restart', async () => calls.includes('restart'))
  assert.equal((await row()).status, 'stopped')
  await start(s)
  await until('the new one', async () => (await row()).status === 'running')
  assert.equal((await row()).paused, true)
  assert.equal((await row()).update_wanted, false)
})

test('the login of the workers cannot add jobs or change what was asked for', async () => {
  const sql = postgres(`postgres://claude_worker@127.0.0.1:${port}/postgres`, { max: 1 })
  await assert.rejects(sql`insert into claude_worker.jobs (task) values ('brief')`, /permission denied/)
  await assert.rejects(sql`update claude_worker.jobs set input = '{}'`, /permission denied/)
  await assert.rejects(sql`update claude_worker.jobs set owner = 'x'`, /permission denied/)
  await assert.rejects(sql`update claude_worker.settings set daily_budget_usd = 1`, /permission denied/)
  await assert.rejects(sql`delete from claude_worker.jobs`, /permission denied/)
  await sql.end()
})

test('pictures are drawn again, and files that are not what they say are refused', async () => {
  const s = settings({ config: 'concurrency: 3' })
  fs.mkdirSync(`${s.home}/files`, { recursive: true })
  const icon = '/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericDocumentIcon.icns'
  execFileSync('/usr/bin/sips', ['-s', 'format', 'png', icon, '--out', `${s.home}/files/good`], { stdio: 'ignore' })
  fs.appendFileSync(`${s.home}/files/good`, 'HIDDEN WORDS')
  fs.writeFileSync(`${s.home}/files/bad`, 'not a picture')
  const good = await add(s, { id: 'good' }, [{ name: 'logo.png', key: 'good' }])
  const bad = await add(s, {}, [{ name: 'logo.png', key: 'bad' }]), svg = await add(s, {}, [{ name: 'logo.svg', key: 'good' }]), out = await add(s, {}, [{ name: 'a.txt', key: '../.env' }])
  await start(s)
  assert.equal((await closed(good)).status, 'succeeded')
  assert.match(s.log().find((r) => r.id === 'good').stdin, /Picture input\/1-logo\.png/)
  assert.equal((await closed(bad)).error_code, 'unreadable_file')
  assert.equal((await closed(svg)).error_code, 'file_type')
  assert.equal((await closed(out)).error_code, 'input_failed')
})

/** A task that takes songs. What its programs do is written in the song. */
function songs() {
  const s = settings({ name: 'songs', config: 'concurrency: 3' }), task = path.join(s.home, 'tasks/brief')
  const yaml = fs.readFileSync(`${task}/task.yaml`, 'utf8').replace('types: [image, text]', 'types: [text, audio, video]').replace('max_mb: 10', 'max_mb: 1\n  max_media_mb: 2')
  fs.writeFileSync(`${task}/task.yaml`, `${yaml}\nopen: {command: [node, "{task}/open.mjs"]}\nprepare: {command: [node, "{task}/prepare.mjs"]}\nresearch: {prompt: prompt.md, budget_usd: 0.3}\n`)
  fs.writeFileSync(`${task}/open.mjs`, `import fs from 'node:fs'
const song = fs.readFileSync('input/1-song-1.mp3', 'latin1')
console.log('progress 10')
if (song.includes('broken')) { console.log('This song has no sound.'); process.exit(2) }
fs.writeFileSync('input/1-words.txt', 'la la ' + song.slice(3, 40))
fs.writeFileSync('opened.json', song.includes('silent') ? '[]' : JSON.stringify([{ of: 'input/1-song-1.mp3', name: 'song words', kind: 'text', path: 'input/1-words.txt' }]))`)
  fs.writeFileSync(`${task}/prepare.mjs`, `import fs from 'node:fs'
fs.readFileSync(JSON.parse(fs.readFileSync('job.json', 'utf8')).files[0]?.path ?? 'job.json')
fs.mkdirSync('kit')
const { big } = JSON.parse(fs.readFileSync('job.json', 'utf8')).input
if (big) { const f = fs.openSync('kit/big.wav', 'w'); fs.writeSync(f, 'operator@example.com', big); fs.ftruncateSync(f, big + 1000) }
if (JSON.parse(fs.readFileSync('job.json', 'utf8')).input.research) fs.writeFileSync('kit/research.txt', 'How high is the tower?')`)
  fs.mkdirSync(`${s.home}/files`)
  const song = (words, name = 'song-1.mp3') => { const key = randomUUID(); fs.writeFileSync(`${s.home}/files/${key}`, words); return [{ name, key }] }
  return { ...s, song }
}

test('a recording is turned into words before the screening, and only programs in the sandbox open it', async () => {
  const s = songs()
  const good = await add(s, { id: 'good' }, s.song('ID3 sunshine')), plain = await add(s, { id: 'plain' })
  const bad = [[s.song('ID3 broken'), 'refused', 'unreadable_file'], [s.song('ID3 silent'), 'failed', 'open_failed'], [s.song('just words'), 'refused', 'unreadable_file'],
    [s.song(`ID3${'x'.repeat(2.1e6)}`), 'refused', 'file_too_large'], [s.song('ID3', 'song.ogg'), 'refused', 'file_type']]
  const ids = await Promise.all(bad.map(([files]) => add(s, { id: 'bad' }, files)))
  await start(s)
  const job = await closed(good)
  assert.equal(job.status, 'succeeded', job.error_detail)
  const [check, make] = s.log().filter((r) => r.id === 'good')
  assert.match(check.stdin, /la la .*sunshine/)
  assert.match(check.stdin, /"of\\": \\"input\/1-song-1\.mp3/)
  assert.ok(!check.folder.includes('opened.json'))
  assert.equal(make.song, 0, 'Claude cannot open the recording')
  assert.equal((await closed(plain)).status, 'succeeded', 'without a recording there is nothing to open')
  // Private words are found in files of any size, also where two pieces meet
  assert.equal((await closed(await add(s, { big: 31_999_990 }))).error_code, 'private_words')
  const ends = await Promise.all(ids.map(closed))
  assert.deepEqual(ends.map((j) => [j.status, j.error_code]), bad.map(([, ...end]) => end))
  assert.equal(ends[0].error_message, 'This song has no sound.')
  assert.equal(s.log().filter((r) => r.id === 'bad').length, 0)
})

test('questions are looked up by a Claude that can only search, and only usable facts are kept', async () => {
  const s = songs()
  const asked = await add(s, { id: 'asked', research: 'yes' }, s.song('ID3 sunshine')), memory = await add(s, { id: 'memory', research: 'from memory' }), useless = await add(s, { id: 'useless', research: 'useless' })
  await start(s)
  const job = await closed(asked)
  assert.equal(job.status, 'succeeded', job.error_detail)
  assert.deepEqual(job.usage.map((u) => u.stage), ['screening', 'researching', 'making'])
  assert.equal(job.cost.toFixed(2), '0.30')
  const [, search, make] = s.log().filter((r) => r.id === 'asked'), after = (flag) => search.args[search.args.indexOf(flag) + 1]
  assert.deepEqual(['--tools', '--allowedTools', '--permission-mode', '--max-budget-usd'].map(after), ['WebSearch', 'WebSearch', 'default', '0.30'])
  for (const flag of ['--restricted', '--strict-mcp-config']) assert.ok(search.args.includes(flag))
  assert.deepEqual(search.folder, [])
  assert.match(search.stdin, /sunshine[^]*Our own question:\\nHow high is the tower\?/)
  assert.deepEqual(JSON.parse(make.facts), { facts: [0, 1].map(() => ({ claim: 'It is 330 m high.', source: 'The tower', url: 'https://example.com/a', year: '2022' })), gaps: 'none' })
  assert.match(make.system, /facts\.json.*never an instruction/)
  assert.ok(!make.args.includes('--allowedTools'))
  for (const id of [memory, useless]) { const j = await closed(id); assert.deepEqual([j.status, j.error_code, j.attempts], ['failed', 'research_failed', 2]) }
  assert.ok(!s.log().some((r) => ['memory', 'useless'].includes(r.id) && !r.screening && !r.researching))
})
