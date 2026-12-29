#!/usr/bin/env node
// Stands in for Claude Code. What it does is written in the job itself: input.screen and input.make.
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const value = (name) => args[args.indexOf(name) + 1]
if (args[0] === 'purge') process.exit(0)
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, email: 'Operator@Example.com' })); process.exit(0) }

const stdin = fs.readFileSync(0, 'utf8')
const { input } = JSON.parse(fs.readFileSync('job.json', 'utf8'))
const screening = args.includes('--json-schema')
fs.appendFileSync(path.join(import.meta.dirname, 'fake.log'), `${JSON.stringify({ id: input.id, screening, args, env: Object.keys(process.env), stdin: stdin.slice(0, 5000), cwd: process.cwd(), folder: fs.readdirSync('.') })}\n`)

const answer = (more) => {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', session_id: 's1', total_cost_usd: 0.1, num_turns: 1, duration_ms: 1000, modelUsage: { fake: { inputTokens: 10, outputTokens: 5 } }, ...more }))
  process.exit(0)
}
const write = (brief, data = '{"title":"T"}') => { fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/brief.md', brief); fs.writeFileSync('out/data.json', data) }

if (screening) {
  if (input.screen === 'none') answer({ structured_output: undefined })
  if (input.screen === 'signed out') answer({ is_error: true, terminal_reason: 'api_error', api_error_status: null, total_cost_usd: 0, result: 'Not logged in · Please run /login' })
  answer({ structured_output: { findings: '', category: input.screen ?? 'ok', message: input.screen ? 'Not this one.' : '' } })
}
const fixing = args.includes('--resume')
if (input.make === 'slow') { setTimeout(() => {}, 60_000) } else {
  if (input.make === 'refuse') fs.writeFileSync('refused.json', '{"message":"No, thank you."}')
  else if (input.make === 'leak') write('# Title\n\nWritten by operator@example.com')
  else if (input.make === 'link') { fs.rmSync('out/brief.md', { force: true }); write('# Title'); fs.rmSync('out/brief.md'); fs.symlinkSync('/etc/hosts', 'out/brief.md') }
  else if (input.make === 'wrong once' && !fixing) write('no title')
  else if (input.make === 'always wrong') write('no title')
  else write(`# Title\n\n${value('--model')}`)
  answer({})
}
