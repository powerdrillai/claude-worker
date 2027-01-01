#!/usr/bin/env node
// Stands in for Claude Code. What it does is written in the job itself: input.screen and input.make.
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const value = (name) => args[args.indexOf(name) + 1]
if (args[0] === 'purge') process.exit(0)

const stdin = fs.readFileSync(0, 'utf8')
const { input } = JSON.parse(fs.readFileSync('job.json', 'utf8'))
const screening = args.includes('--json-schema')
fs.appendFileSync(path.join(import.meta.dirname, 'fake.log'), `${JSON.stringify({ id: input.id, screening, args, env: Object.keys(process.env), account: JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.claude.json'), 'utf8')).oauthAccount, stdin: stdin.slice(0, 5000), cwd: process.cwd(), folder: fs.readdirSync('.') })}\n`)

// Like the real one, a resumed run reports the cost of the whole conversation so far
const rounds = args.includes('--resume') ? 1 + Number(fs.existsSync('.rounds') ? fs.readFileSync('.rounds', 'utf8') : 1) : 1
if (rounds > 1) fs.writeFileSync('.rounds', String(rounds))
const answer = (more) => {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', session_id: 's1', total_cost_usd: 0.1 * rounds, num_turns: 1, duration_ms: 1000, modelUsage: { fake: { inputTokens: 10 * rounds, outputTokens: 5 * rounds } }, ...more }))
  process.exit(0)
}
const write = (brief, data = '{"title":"T"}') => { fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/brief.md', brief); fs.writeFileSync('out/data.json', data) }

if (screening) {
  if (input.screen === 'none') answer({ structured_output: undefined })
  if (input.screen === 'signed out') answer({ is_error: true, terminal_reason: 'api_error', api_error_status: null, total_cost_usd: 0, result: 'Not logged in · Please run /login' })
  answer({ structured_output: { findings: '', category: input.screen ?? 'ok', message: input.screen ? 'Not this one.' : '' } })
}
const fixing = args.includes('--resume')
if (input.make === 'a moment') await new Promise((r) => setTimeout(r, 1200))
if (input.make === 'slow') { setTimeout(() => {}, 60_000) } else {
  if (input.make === 'too long') answer({ is_error: true, terminal_reason: 'api_error', api_error_status: null, result: "API Error: Claude's response exceeded the 128000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable." })
  if (input.make === 'poor' && fixing) answer({ is_error: true, subtype: 'error_max_budget_usd' })
  if (input.make === 'refuse') fs.writeFileSync('refused.json', '{"message":"No, thank you."}')
  else if (input.write64) write(`# Title\n\n${Buffer.from(input.write64, 'base64')}`)
  else if (input.make === 'link') { fs.rmSync('out/brief.md', { force: true }); write('# Title'); fs.rmSync('out/brief.md'); fs.symlinkSync('/etc/hosts', 'out/brief.md') }
  else if (input.make === 'wrong once' && !fixing) write('no title')
  else if (['always wrong', 'poor'].includes(input.make)) write('no title')
  else write(`# Title\n\n${value('--model')}`)
  answer({})
}
