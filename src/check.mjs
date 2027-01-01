/** Tries every part once, so that a new computer is known to work before it takes a real job. */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { toldTheEmail } from './account.mjs'
import { runClaude } from './claude.mjs'
import { openQueue } from './queue.mjs'
import { confined } from './sandbox.mjs'
import { openStorage } from './storage.mjs'

const run = promisify(execFile)
const FLAGS = ['--restricted', '--strict-mcp-config', '--permission-prompts', '--max-budget-usd', '--json-schema', '--disable-slash-commands', '--allowedTools']
class Undo extends Error {}

export async function check(config) {
  const dir = path.join(config.work_dir, `check-${randomUUID()}`)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const parts = {
    async database() {
      const queue = openQueue(config, `check/${randomUUID()}`)
      try {
        await queue.sql.begin(async (sql) => {
          await sql`select id from ${queue.jobs} where status = 'queued' limit 1 for update skip locked`
          await sql`select daily_budget_usd, (select max(wanted_budget_usd) from ${queue.workers}) from ${queue.settings}`
          await sql`update ${queue.jobs} set status = status, usage = usage, updated_at = now() where false`
          await sql`insert into ${queue.workers} (id, name, version, tasks, status, capacity) values ('check', 'check', '-', '{}', 'stopped', 1)`
          throw new Undo()
        }).catch((e) => { if (!(e instanceof Undo)) throw e })
        const [{ n }] = await queue.sql`select count(*)::int as n from ${queue.jobs} where status = 'queued'`
        return `tables and rights are fine, ${n} jobs waiting`
      } finally { await queue.close() }
    },
    async storage() {
      const storage = openStorage(config.storage), key = `claude-worker-check/${randomUUID()}.txt`
      await storage.put(key, Buffer.from('check'), 'text/plain')
      const back = await storage.get(key, 100)
      await storage.remove(key)
      if (back.toString() !== 'check') throw new Error('a file came back changed')
      return 'can write, read and delete'
    },
    async sandbox() {
      const secret = path.join(os.homedir(), '.claude-worker-check')
      await fs.writeFile(secret, 'x')
      try {
        const tries = { 'read the home folder': ['/bin/cat', secret], 'reach the network': ['/usr/bin/curl', '-s', '-m', '5', 'https://example.com'], 'write outside the job': ['/usr/bin/touch', `${secret}-2`] }
        for (const [what, command] of Object.entries(tries)) if ((await confined({ dir, command })).code === 0) throw new Error(`a program inside could ${what}`)
      } finally { await fs.rm(secret, { force: true }) }
      const node = await confined({ dir, command: ['node', '-e', 'require("fs").writeFileSync("in.txt", "1")'] })
      if (node.code) throw new Error(`node does not start inside: ${node.stderr.trim().slice(-300)}`)
      return 'no network, no home folder, no writing outside the job'
    },
    async programs() {
      const wanted = new Set([...config.tasks.values()].flatMap((t) => [t.open, t.prepare, t.check, t.build]).filter(Boolean).map((s) => s.command[0]))
      for (const p of wanted) await run('/usr/bin/which', [p]).catch(() => { throw new Error(`${p} is not installed`) })
      return [...wanted].join(', ') || 'none needed'
    },
    async claude() {
      const { stdout } = await run(config.claude.command, ['--help'], { maxBuffer: 1e7 })
      const missing = FLAGS.filter((f) => !stdout.includes(f))
      if (missing.length) throw new Error(`this Claude Code is too old: it does not know ${missing.join(', ')}`)
      const model = config.tasks.values().next().value.screen.model
      const r = await runClaude({ config, dir, system: 'Answer in one word.', prompt: 'Say ready.', tools: [], model, budgetUsd: 0.2, timeoutMs: 60_000 })
      if (!r.ok) throw new Error(r.reason)
      if (toldTheEmail(dir)) throw new Error('Claude is told the email of its account. This version of Claude Code needs a change in src/account.mjs')
      return `${model} answers, ${config.claude.api_key ? 'paid by API key' : 'with the sign-in of this computer'}`
    },
  }
  const results = await Promise.all(Object.entries(parts).map(async ([name, part]) => {
    try { return [true, name, await part()] } catch (e) { return [false, name, e.message || e.code || String(e)] }
  }))
  await run(config.claude.command, ['purge', '--yes', dir]).catch(() => {})
  await fs.rm(dir, { recursive: true, force: true })
  for (const [good, name, words] of results) console.log(`${good ? 'ok  ' : 'FAIL'}  ${name.padEnd(9)} ${words}`)
  if (!config.claude.api_key) console.log('note  claude    for jobs from the public, an API key is better: see "Safety" in the README')
  return results.every(([good]) => good)
}
