/**
 * Watches the jobs table and does the jobs, a few at a time.
 *
 * Any number of workers may run on any number of computers: rows are claimed with SKIP LOCKED and held by a lease that is
 * renewed while the work goes on, so a job left by a crashed or sleeping computer is picked up again once its lease runs out.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { openAlerts } from './alert.mjs'
import { WorkerTrouble } from './claude.mjs'
import { doJob, eraseLeftovers, JobError, SORRY } from './job.mjs'
import { openQueue } from './queue.mjs'
import { openStorage } from './storage.mjs'

const run = promisify(execFile)
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
export const log = (...a) => console.log(new Date().toISOString(), ...a)

/** The email of the signed-in Claude account. Claude Code tells it to every run, so results are searched for it. */
export async function accountWords(config) {
  if (config.claude.api_key) return []
  const { stdout } = await run(config.claude.command, ['auth', 'status'], { timeout: 30_000 }).catch((e) => e)
  try {
    const { email } = JSON.parse(stdout)
    return email ? [email.toLowerCase()] : []
  } catch { return [] }
}

export async function startWorker(config, { pollMs = 5_000, beatMs = 20_000, renewMs = 45_000, troubleMs = 10 * 60_000 } = {}) {
  const id = `${config.name}/${randomBytes(4).toString('hex')}`
  const queue = openQueue(config, id)
  const storage = openStorage(config.storage)
  const alert = openAlerts(config, log)
  const running = new Map()
  let stopping = false, paused = false, trouble = null, note = null, polledAt = 0, lastError = null, downSince = 0, freeDiskGb = null
  let wake = () => {}
  const nextLook = () => new Promise((r) => { const t = setTimeout(r, pollMs); wake = () => { clearTimeout(t); r() } })
  const remember = (text) => { lastError = text.slice(0, 500) }

  /** The work is done, so a short database outage must not lose it. */
  async function keepTrying(job, write) {
    for (let i = 0; ; i++) {
      try { return await write() } catch (e) {
        if (i >= 7 || stopping) throw e
        log(`[${job.id}] could not be saved (${e.message}), trying again`)
        await pause(Math.min(60_000, 1000 * 2 ** i))
      }
    }
  }

  async function settleFailure(job, e) {
    if (e instanceof WorkerTrouble) {
      // Every other job would fail the same way, so take no more for a while
      trouble = { note: e.message.slice(0, 200), until: Date.now() + troubleMs }
      remember(e.message)
      alert('Claude cannot work on this computer', `${e.message}\nNew jobs wait. Next try in ${Math.round(troubleMs / 60_000)} minutes.`)
      return keepTrying(job, () => queue.putBack(job, { free: true, detail: e.message.slice(0, 500) }))
    }
    const { code, detail, retry, refused, message } = e instanceof JobError ? e : { code: 'internal', detail: e.message, retry: true, message: SORRY }
    const cause = `${code}: ${detail ?? ''}`.slice(0, 1000)
    log(`[${job.id}] ${refused ? 'refused' : 'failed'}: ${cause}`)
    if (refused) return keepTrying(job, () => queue.finish(job, { status: 'refused', code, message }))
    remember(cause)
    if (retry && job.attempts < config.limits.attempts) return keepTrying(job, () => queue.putBack(job, { detail: cause }))
    await keepTrying(job, () => queue.finish(job, { status: 'failed', code, message, detail }))
    alert(`Job failed: ${job.task}`, `Job ${job.id}, attempt ${job.attempts}\n${cause.slice(0, 400)}`)
  }

  async function work(job, abort) {
    const started = Date.now()
    const awake = process.platform === 'darwin' ? spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => {}) : null
    const renewing = setInterval(async () => {
      if ((await queue.renew(job).catch(() => null)) === false) abort.abort()
    }, renewMs)
    log(`[${job.id}] ${job.task}, attempt ${job.attempts}`)
    try {
      const result = await doJob({ config, job, storage, queue, alert, signal: abort.signal, secrets })
      if (await keepTrying(job, () => queue.finish(job, { status: 'succeeded', result }))) return log(`[${job.id}] done in ${Math.round((Date.now() - started) / 1000)}s, ${result.files.length} files`)
      await Promise.allSettled(result.files.map((f) => storage.remove(f.key)))
      log(`[${job.id}] canceled or taken over; its files were removed`)
    } catch (e) {
      if (stopping) return await queue.putBack(job, { free: true })
      if (abort.signal.aborted) return log(`[${job.id}] dropped: canceled or taken over`)
      await settleFailure(job, e)
    } finally {
      clearInterval(renewing)
      awake?.kill()
    }
  }

  /** Why no new job should be taken now, or null. */
  async function reasonToWait() {
    if (paused) return 'paused by an operator'
    if (trouble && Date.now() < trouble.until) return trouble.note
    trouble = null
    if (freeDiskGb < config.limits.min_free_disk_gb) {
      alert('Disk almost full', `${freeDiskGb} GB free, ${config.limits.min_free_disk_gb} needed. New jobs wait.`)
      return `only ${freeDiskGb} GB of disk free`
    }
    const spent = await queue.spentToday()
    if (spent < config.limits.daily_budget_usd) return null
    alert('Daily budget used up', `$${spent.toFixed(2)} of $${config.limits.daily_budget_usd} in 24 hours. New jobs wait.`)
    return 'daily budget used up'
  }

  async function beat(status = 'running') {
    const disk = await fs.statfs(config.work_dir)
    freeDiskGb = Math.floor((disk.bavail * disk.bsize) / 1e9)
    const error = lastError
    paused = await queue.beat({ status, active: running.size, note, freeDiskGb, lastError: error, polledAgoMs: polledAt ? Date.now() - polledAt : null })
    if (lastError === error) lastError = null
  }

  async function takeJobs() {
    while (!stopping && running.size < config.concurrency) {
      note = await reasonToWait()
      const job = note ? null : await queue.claim()
      polledAt = Date.now()
      downSince = 0
      if (!job) return
      const abort = new AbortController()
      const done = work(job, abort).catch((e) => {
        remember(e.message)
        alert('A job could not be closed', `Job ${job.id}: ${e.message.slice(0, 300)}`)
      }).finally(() => { running.delete(job.id); wake() })
      running.set(job.id, { done, abort })
    }
  }

  await fs.mkdir(path.join(config.work_dir, 'jobs'), { recursive: true, mode: 0o700 })
  await eraseLeftovers(config)
  const secrets = await accountWords(config)
  await queue.register()
  await queue.tidy()
  await beat()
  log(`worker ${id}: ${config.concurrency} at a time, tasks ${[...config.tasks.keys()].join(', ')}, ${config.claude.api_key ? 'API key' : 'Claude sign-in'}`)

  const loop = (async () => {
    let lastBeat = Date.now()
    while (!stopping) {
      try {
        if (Date.now() - lastBeat >= beatMs) {
          await beat()
          lastBeat = Date.now()
          await queue.tidy()
          for (const j of await queue.abandon()) alert(`Job failed: ${j.task}`, `Job ${j.id}: the worker stopped during its last attempt`)
        }
        await takeJobs()
      } catch (e) {
        log(`database: ${e.message}`)
        downSince ||= Date.now()
        if (Date.now() - downSince > 10 * 60_000) alert('No connection to the database', `For more than 10 minutes: ${e.message.slice(0, 300)}`)
      }
      if (!stopping) await nextLook()
    }
  })()

  return {
    id,
    /** Running jobs go back to the queue, and the attempt does not count. */
    async stop() {
      if (stopping) return
      stopping = true
      wake()
      log(`stopping: ${running.size} running jobs go back to the queue`)
      const stopped = [...running.values()]
      for (const r of stopped) r.abort.abort()
      await beat('stopping').catch(() => {})
      await loop
      await Promise.race([Promise.all(stopped.map((r) => r.done)), pause(25_000)])
      note = null
      await beat('stopped').catch(() => {})
      await queue.close()
    },
  }
}
