-- The contract between your product and the workers. Your product inserts jobs and reads them back; workers do the rest.
-- Safe to run again.
create schema if not exists claude_worker;

create table if not exists claude_worker.jobs (
  -- Written by your product
  id uuid primary key default gen_random_uuid(),
  task text not null,                        -- a folder name in tasks/
  owner text,                                -- your user id; never shown to Claude
  input jsonb not null default '{}',         -- what the user asked for; Claude sees all of it
  files jsonb not null default '[]',         -- [{"name": "logo.png", "key": "uploads/…"}], already in storage
  priority int not null default 0,           -- higher goes first

  -- Written by the worker. Your product may set status to 'canceled' at any time
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'refused', 'failed', 'canceled')),
  stage text,                                -- preparing | screening | making | checking | building | uploading
  progress int check (progress between 0 and 100),
  attempts int not null default 0,
  worker_id text,
  lease_expires_at timestamptz,
  result jsonb,                              -- {"files": [{"name", "key", "type", "bytes"}], "data": …}; data was written by Claude, escape it
  error_code text,                           -- for 'refused', the category from the task's screening rules
  error_message text,                        -- may be shown to the user
  error_detail text,                         -- for operators only
  cost_usd numeric(10, 4) not null default 0, -- every Claude run at list price, failed ones too
  usage jsonb not null default '[]',         -- one entry for each Claude run
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists jobs_open_idx on claude_worker.jobs (priority desc, created_at) where status in ('queued', 'running');
create index if not exists jobs_owner_idx on claude_worker.jobs (owner, created_at desc);
create index if not exists jobs_updated_idx on claude_worker.jobs (updated_at);

create table if not exists claude_worker.workers (
  id text primary key,                       -- new at every start
  name text not null,                        -- the computer; stays the same
  version text not null,
  tasks text[] not null,
  status text not null check (status in ('running', 'stopping', 'stopped')),
  paused boolean not null default false,     -- set it to true and the worker takes no new jobs
  active int not null default 0,
  capacity int not null,                     -- how many jobs it does at the same time
  note text,                                 -- why it takes no jobs right now, or null
  free_disk_gb int,
  last_error text,
  last_error_at timestamptz,
  started_at timestamptz not null default now(),
  polled_at timestamptz,                     -- last time it looked for jobs
  heartbeat_at timestamptz not null default now()  -- every 20 seconds; older than 90 seconds means offline
);
-- Set it, and the worker does this many jobs at the same time instead of the number in its settings, within 20 seconds and
-- without a restart. Jobs beyond a lower number are finished. Null: back to the settings.
alter table claude_worker.workers add column if not exists wanted_capacity int check (wanted_capacity between 1 and 16);
-- What this computer may spend in 24 hours. It looks before every job, so a change needs no restart. Null: the default in settings.
alter table claude_worker.workers add column if not exists wanted_budget_usd numeric(10, 2) check (wanted_budget_usd >= 0);
create index if not exists workers_name_idx on claude_worker.workers (name);

-- Set it to true, and the worker finishes its jobs, gets the newest version, checks it and starts again. If that fails it goes on
-- with the old version and says why in last_error. It can only do what its own code and settings say, see src/update.mjs.
alter table claude_worker.workers add column if not exists update_wanted boolean not null default false;

-- Where the computer is. public_ip is only known with R2 as the storage, and behind a VPN or proxy it is the address of that.
alter table claude_worker.workers add column if not exists local_ip text;
alter table claude_worker.workers add column if not exists public_ip text;

-- The version of each task on this computer, {"brief": 12}: the number in the task's file VERSION, 0 without one.
alter table claude_worker.workers add column if not exists task_versions jsonb not null default '{}';
-- Set it to true, and the worker only takes jobs with test = true. For trying a new version on one computer first.
alter table claude_worker.workers add column if not exists tests_only boolean not null default false;
-- Written by your product. Only a worker whose task has at least this version takes the job.
alter table claude_worker.jobs add column if not exists needs_version int not null default 0;
-- Written by your product: made for yourselves, not for a user.
alter table claude_worker.jobs add column if not exists test boolean not null default false;

-- One row with what goes for every worker that has nothing of its own.
create table if not exists claude_worker.settings (
  only_row boolean primary key default true check (only_row),
  daily_budget_usd numeric(10, 2) check (daily_budget_usd >= 0), -- for each computer in 24 hours. Null: what it has in config.yaml
  updated_at timestamptz not null default now()
);
insert into claude_worker.settings default values on conflict do nothing;
-- For a login that was made before this table was
do $$ begin
  if exists (select from pg_roles where rolname = 'claude_worker') then grant select on claude_worker.settings to claude_worker; end if;
end $$;
