-- A login for the workers that can reach nothing but these tables, and cannot add jobs, change what a user asked for or raise the budget.
-- Replace the password before you run this.
create role claude_worker login password 'CHANGE_ME';
grant usage on schema claude_worker to claude_worker;
grant select on claude_worker.jobs to claude_worker;
grant update (status, stage, progress, attempts, worker_id, lease_expires_at, result, error_code, error_message, error_detail,
  cost_usd, usage, started_at, finished_at, updated_at) on claude_worker.jobs to claude_worker;
grant select, insert, update, delete on claude_worker.workers to claude_worker;
grant select on claude_worker.settings to claude_worker;
