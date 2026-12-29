/** The health of the queue. Reads only, and shows nothing that a user wrote. */
import { openQueue } from './queue.mjs'

const round = (n, digits = 1) => (n === null ? null : Number(n.toFixed(digits)))

export async function status(config, hours) {
  const { sql, jobs, workers, close } = openQueue(config, 'status')
  try {
    const [all, open, [done]] = await Promise.all([
      sql`select name, version, tasks, status, paused, active, capacity, note, free_disk_gb, last_error,
            extract(epoch from now() - last_error_at)::float8 / 3600 as error_hours, extract(epoch from now() - heartbeat_at)::int as seen_seconds_ago,
            status <> 'stopped' and heartbeat_at > now() - interval '90 seconds' as online from ${workers} order by name`,
      sql`select id, task, status, stage, attempts, extract(epoch from now() - created_at)::float8 / 60 as waited, extract(epoch from now() - started_at)::float8 / 60 as worked
            from ${jobs} where status in ('queued', 'running') order by created_at`,
      sql`select count(*) filter (where status = 'succeeded')::int as succeeded, count(*) filter (where status = 'refused')::int as refused,
            count(*) filter (where status = 'failed')::int as failed, count(*) filter (where status = 'canceled')::int as canceled,
            coalesce(sum(cost_usd), 0)::float8 as cost, avg(cost_usd) filter (where status = 'succeeded')::float8 as cost_each,
            (avg(extract(epoch from finished_at - started_at)) filter (where status = 'succeeded'))::float8 / 60 as minutes_each,
            coalesce(array_agg(distinct error_code) filter (where status = 'failed'), '{}') as errors
          from ${jobs} where updated_at > now() - ${hours} * interval '1 hour' and status not in ('queued', 'running')`,
    ])
    const problems = []
    const online = all.filter((w) => w.online)
    if (!online.length) problems.push('No worker is online')
    for (const w of online) {
      if (w.note) problems.push(`${w.name} takes no jobs: ${w.note}`)
      if (w.last_error && w.error_hours < hours) problems.push(`${w.name} had an error: ${w.last_error}`)
    }
    const queued = open.filter((j) => j.status === 'queued')
    if (queued[0]?.waited > 30) problems.push(`Job ${queued[0].id} has waited ${Math.round(queued[0].waited)} minutes`)
    if (done.failed) problems.push(`${done.failed} jobs failed: ${done.errors.join(', ')}`)
    return {
      reachable: true, hours, problems,
      workers: all.map(({ error_hours, ...w }) => w),
      queued: queued.length, running: open.filter((j) => j.status === 'running').map((j) => ({ id: j.id, task: j.task, stage: j.stage, minutes: round(j.worked) })),
      succeeded: done.succeeded, refused: done.refused, failed: done.failed, canceled: done.canceled,
      costUsd: round(done.cost, 2), costPerJobUsd: round(done.cost_each, 2), minutesPerJob: round(done.minutes_each),
    }
  } catch (e) {
    return { reachable: false, problems: [`The queue could not be read: ${e.message || e.code}`] }
  } finally {
    await close()
  }
}
