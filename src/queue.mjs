/** Every question the worker asks the database. The database's clock is the only clock, so computers need not agree on the time. */
import postgres from 'postgres'
import { VERSION } from './config.mjs'

export const LEASE = '3 minutes'

export function openQueue(config, workerId) {
  const sql = postgres(config.database.url, { prepare: false, max: 3, idle_timeout: 30, connect_timeout: 10, onnotice: () => {} })
  const jobs = sql(`${config.database.schema}.jobs`), workers = sql(`${config.database.schema}.workers`), settings = sql(`${config.database.schema}.settings`)
  const { attempts } = config.limits
  const tasks = [...config.tasks.keys()]
  const versions = Object.fromEntries([...config.tasks].map(([name, t]) => [name, t.version]))
  const forUs = () => sql`task = any(${tasks}) ${config.database.only_owners.length ? sql`and owner = any(${config.database.only_owners})` : sql``}`
  // True only while this worker holds the job. A job that was canceled or taken over no longer matches.
  const held = (job) => sql`id = ${job.id} and worker_id = ${workerId} and attempts = ${job.attempts} and status = 'running'`

  return {
    sql, jobs, workers, settings,
    async claim() {
      const [job] = await sql`
        update ${jobs} set status = 'running', stage = 'preparing', progress = null, attempts = attempts + 1, worker_id = ${workerId},
          lease_expires_at = now() + ${LEASE}::interval, started_at = coalesce(started_at, now()), updated_at = now()
        where id = (
          select id from ${jobs} where ${forUs()} and needs_version <= coalesce((${sql.json(versions)}::jsonb->>task)::int, 0)
            and (test or not coalesce((select tests_only from ${workers} where id = ${workerId}), false)) and attempts < ${attempts} and (status = 'queued' or (status = 'running' and lease_expires_at < now()))
          order by priority desc, created_at limit 1 for update skip locked
        ) returning id, task, owner, input, files, attempts`
      return job
    },
    /** Jobs whose last attempt died with its worker. Nobody will claim them again. */
    abandon: () => sql`
      update ${jobs} set status = 'failed', stage = null, error_code = 'worker_lost', error_message = 'This could not be finished. Please try again.',
        error_detail = 'The worker stopped during the last attempt', finished_at = now(), updated_at = now()
      where ${forUs()} and attempts >= ${attempts} and (status = 'queued' or (status = 'running' and lease_expires_at < now())) returning id, task`,
    /** False when the job is no longer ours. */
    async renew(job) {
      return (await sql`update ${jobs} set lease_expires_at = now() + ${LEASE}::interval where ${held(job)} returning id`).length > 0
    },
    async report(job, { stage, progress = null, usage }) {
      await sql`update ${jobs} set
        stage = coalesce(${stage ?? null}, stage), progress = ${stage || progress !== null ? progress : sql`progress`},
        cost_usd = cost_usd + ${usage?.costUsd ?? 0}, usage = usage || ${sql.json(usage ? [usage] : [])},
        lease_expires_at = now() + ${LEASE}::interval, updated_at = now() where ${held(job)}`
    },
    /** False when the job was canceled or taken over in the meantime. */
    async finish(job, { status, result = null, code = null, message = null, detail = null }) {
      return (await sql`update ${jobs} set status = ${status}, stage = null, progress = null, lease_expires_at = null, result = ${result && sql.json(result)},
        error_code = ${code}, error_message = ${message}, error_detail = ${detail}, finished_at = now(), updated_at = now() where ${held(job)} returning id`).length > 0
    },
    /** `free`: this attempt does not count, because the job was not the cause. */
    async putBack(job, { free = false, detail = null } = {}) {
      await sql`update ${jobs} set status = 'queued', stage = null, progress = null, lease_expires_at = null, attempts = attempts - ${free ? 1 : 0},
        error_detail = ${detail}, updated_at = now() where ${held(job)}`
    },
    /** What this computer spent in 24 hours, and how much it may. A job counts for the computer that had it last. */
    async money() {
      return (await sql`select (select coalesce(sum(cost_usd), 0) from ${jobs} where updated_at > now() - interval '1 day' and split_part(worker_id, '/', 1) = ${config.name})::float8 as spent,
        coalesce((select wanted_budget_usd from ${workers} where id = ${workerId}), (select daily_budget_usd from ${settings}), ${config.limits.daily_budget_usd}::float8)::float8 as budget`)[0]
    },
    /** What an operator has set survives a restart. */
    async register() {
      await sql`insert into ${workers} (id, name, version, tasks, task_versions, status, capacity, wanted_capacity, wanted_budget_usd, update_wanted, paused, tests_only)
        select ${workerId}, ${config.name}, ${VERSION}, ${tasks}, ${sql.json(versions)}, 'running', coalesce(last.wanted_capacity, ${config.concurrency}::int), last.wanted_capacity, last.wanted_budget_usd, coalesce(last.update_wanted, false), coalesce(last.paused, false), coalesce(last.tests_only, false)
        from (select 1) as one left join (select paused, tests_only, wanted_capacity, wanted_budget_usd, update_wanted from ${workers} where name = ${config.name} order by heartbeat_at desc limit 1) as last on true`
    },
    /** Forgets earlier starts of this computer, and computers not seen for a week. */
    async tidy() {
      await sql`delete from ${workers} where id <> ${workerId} and (name = ${config.name} or heartbeat_at < now() - interval '7 days')
        and (status = 'stopped' or heartbeat_at < now() - interval '90 seconds')`
    },
    /** Says how the worker is, and learns what an operator has set: a pause, how many jobs at the same time, and an update. */
    async beat({ status, active, note, freeDiskGb, localIp, publicIp, lastError, polledAgoMs }) {
      const [row] = await sql`insert into ${workers} as w (id, name, version, tasks, task_versions, status, active, capacity, note, free_disk_gb, local_ip, public_ip, last_error, last_error_at, polled_at)
        values (${workerId}, ${config.name}, ${VERSION}, ${tasks}, ${sql.json(versions)}, ${status}, ${active}, ${config.concurrency}, ${note}, ${freeDiskGb}, ${localIp}, ${publicIp}, ${lastError}, ${lastError ? sql`now()` : null},
          ${polledAgoMs === null ? null : sql`now() - ${polledAgoMs} * interval '1 millisecond'`})
        on conflict (id) do update set status = excluded.status, active = excluded.active, capacity = coalesce(w.wanted_capacity, excluded.capacity), note = excluded.note, free_disk_gb = excluded.free_disk_gb, local_ip = excluded.local_ip, public_ip = coalesce(excluded.public_ip, w.public_ip), heartbeat_at = now(),
          last_error = coalesce(excluded.last_error, w.last_error), last_error_at = coalesce(excluded.last_error_at, w.last_error_at), polled_at = coalesce(excluded.polled_at, w.polled_at)
        returning paused, capacity, update_wanted`
      return row
    },
    /** Before the update and not after it, so that one that ends badly is not tried over and over. */
    async updateTaken() {
      await sql`update ${workers} set update_wanted = false where name = ${config.name}`
    },
    close: () => sql.end({ timeout: 5 }),
  }
}
