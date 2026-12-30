#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { ConfigError, loadConfig, ROOT, VERSION } from '../src/config.mjs'

const HELP = `claude-worker ${VERSION}

  init                    make the settings folder from the template
  schema [--role]         print the SQL for the tables (--role: for a login with few rights)
  check                   try every part: settings, database, storage, sandbox, Claude (costs about a cent)
  run                     work in this window until Ctrl-C
  status [--hours 24]     queue and workers as JSON; "problems" is empty when all is well
  service <install|start|stop|restart|status|uninstall>
                          run in the background from login on (macOS)

  --home <folder>         the settings folder (default: $CLAUDE_WORKER_HOME, or ./instance)`

const args = process.argv.slice(2)
function option(name) {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const [, value] = args.splice(i, 2)
  return value
}
const home = path.resolve(option('--home') || process.env.CLAUDE_WORKER_HOME || 'instance')
const [command, sub] = args

const commands = {
  init() {
    if (fs.existsSync(home)) throw new ConfigError(`${home} is already there`)
    fs.cpSync(path.join(ROOT, 'template'), home, { recursive: true })
    fs.renameSync(path.join(home, 'env.example'), path.join(home, '.env'))
    fs.chmodSync(path.join(home, '.env'), 0o600)
    console.log(`Made ${home}\nNow fill in .env and config.yaml there, then run: claude-worker check`)
  },
  schema() {
    // Works before .env is filled in, since only the name of the schema is needed
    let schema = 'claude_worker'
    try { schema = loadConfig(home).database.schema } catch { console.error(`-- No finished settings in ${home}: using the default schema name`) }
    const sql = fs.readFileSync(path.join(ROOT, 'sql', args.includes('--role') ? 'role.sql' : 'schema.sql'), 'utf8')
    process.stdout.write(sql.replaceAll('claude_worker.', `${schema}.`).replace(/(schema (?:if not exists )?)claude_worker\b/g, `$1${schema}`))
  },
  async check() {
    const { check } = await import('../src/check.mjs')
    process.exitCode = (await check(loadConfig(home))) ? 0 : 1
  },
  async status() {
    const { status } = await import('../src/status.mjs')
    const report = await status(loadConfig(home), Number(option('--hours')) || 24)
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = report.reachable ? 0 : 1
  },
  async run() {
    const { log, startWorker } = await import('../src/worker.mjs')
    const { inService, updateAll } = await import('../src/update.mjs')
    const config = loadConfig(home)
    // The service starts it again, with the new code
    const worker = await startWorker(config, { update: inService() ? () => updateAll(config, { log }) : null, onUpdated: () => process.exit(0) })
    let asked = false
    for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => {
      if (asked) process.exit(1)
      asked = true
      await worker.stop()
      process.exit(0)
    })
  },
  async service() {
    const { service } = await import('../src/service.mjs')
    service(home, sub)
  },
}

if (!Object.hasOwn(commands, command ?? '')) {
  console.log(HELP)
  process.exit(command ? 2 : 0)
}
try { await commands[command]() } catch (e) {
  console.error(e instanceof ConfigError ? e.message : e)
  process.exit(1)
}
