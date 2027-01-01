/**
 * One headless Claude Code run inside a job folder.
 *
 * Jobs are written by strangers, so the run gets nothing it could misuse: --restricted keeps the file tools inside the job
 * folder and ignores this computer's settings, MCP servers are off, the environment holds no secret but the API key, and the
 * account's email address is kept from it (account.mjs).
 */
import { spawn } from 'node:child_process'
import { privateHome } from './account.mjs'

/** Something is wrong with this computer or its Claude account, not with the job. */
export class WorkerTrouble extends Error {}

/** `content` replaces `prompt` when pictures go with it. `schema` fixes the form of the answer, returned as `data`. */
export function runClaude({ config, dir, system, prompt, content, schema, tools, model, effort = 'medium', resume, budgetUsd, timeoutMs, signal }) {
  // Without an explicit yes a search is turned down, and Claude then answers from memory
  const search = tools.includes('WebSearch')
  const args = [
    '-p', '--restricted', '--strict-mcp-config', '--disable-slash-commands', '--tools', tools.join(','),
    '--permission-mode', tools.length && !search ? 'acceptEdits' : 'default', '--permission-prompts', 'none', ...(search ? ['--allowedTools', 'WebSearch'] : []),
    '--model', model, '--effort', effort, '--max-budget-usd', budgetUsd.toFixed(2), '--system-prompt', system,
    '--output-format', 'stream-json', '--verbose', ...(resume ? ['--resume', resume] : []),
    ...(content ? ['--input-format', 'stream-json'] : []), ...(schema ? ['--json-schema', JSON.stringify(schema)] : []),
  ]
  const env = Object.fromEntries(['PATH', 'USER', 'TMPDIR'].map((k) => [k, process.env[k]]).filter(([, v]) => v))
  // Claude Code stops an answer at 32000 tokens by itself, too few for a long file. It lowers this to what the model can do.
  Object.assign(env, { LANG: 'en_US.UTF-8', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000' }, privateHome(config))
  if (config.claude.api_key) env.ANTHROPIC_API_KEY = config.claude.api_key

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('stopped'))
    const child = spawn(config.claude.command, args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let buffer = '', errors = '', result = null, timedOut = false
    const stop = () => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000).unref() }
    const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
    signal?.addEventListener('abort', stop, { once: true })
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop) }
    child.stdin.on('error', () => {})
    child.stdin.end(content ? `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n` : prompt)
    child.stderr.setEncoding('utf8').on('data', (d) => { errors = (errors + d).slice(-2000) })
    child.stdout.setEncoding('utf8').on('data', (d) => {
      const lines = (buffer + d).split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.includes('"result"')) continue
        try { const event = JSON.parse(line); if (event.type === 'result') result = event } catch {}
      }
    })
    child.on('error', (e) => { done(); reject(new WorkerTrouble(`${config.claude.command} could not be started: ${e.message}`)) })
    child.on('close', (code) => {
      done()
      const said = String(result?.result || '').slice(0, 500)
      // The model's own safeguards stopped it: a refusal, not a fault to try again
      const declined = !!result?.is_error && /anthropic\.com\/legal\/aup/.test(said)
      // Claude Code calls this an API error too, but it is the job that asked for too long an answer
      const tooLong = /exceeded the \d+ output token maximum/.test(said)
      // Signed out, over a usage limit, or no connection. 400, 413 and 422 are about what was sent, so those are the job's own.
      if (result?.terminal_reason === 'api_error' && !declined && !tooLong && ![400, 413, 422].includes(result.api_error_status)) return reject(new WorkerTrouble(`Claude: ${said}`))
      const usage = Object.entries(result?.modelUsage || {})
      const sum = (key) => usage.reduce((n, [, u]) => n + (u[key] || 0), 0)
      const ok = !!result && !result.is_error && result.subtype === 'success' && !timedOut
      resolve({
        ok, declined, reason: ok ? null : timedOut ? 'timeout' : !result ? `no result, exit ${code}: ${errors.trim().slice(-300)}` : result.subtype !== 'success' ? result.subtype : said,
        sessionId: result?.session_id, data: result?.structured_output, searches: sum('webSearchRequests'),
        usage: {
          costUsd: result?.total_cost_usd || 0, models: usage.map(([m]) => m), turns: result?.num_turns || 0, seconds: Math.round((result?.duration_ms || 0) / 1000),
          input: sum('inputTokens'), output: sum('outputTokens'), cacheRead: sum('cacheReadInputTokens'), cacheWrite: sum('cacheCreationInputTokens'),
        },
      })
    })
  })
}
