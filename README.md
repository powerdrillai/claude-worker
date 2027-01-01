# claude-worker

[中文说明](README.zh-CN.md)

Lets your product hand work to Claude Code on your own computers.

Your product writes a job into a Postgres table. A worker picks it up, has it checked for harmful content, lets Claude do it in a closed folder, checks the result with your own program, and puts the files into your bucket. Workers report a heartbeat to the same database, so you can build an admin page that shows which computers are alive and what they are doing.

```
your product ──insert──▶ Postgres: jobs ◀──claim, renew, finish── worker (any number of computers)
     ▲                   Postgres: workers ◀──heartbeat, 20 s──┤
     │                                                         ├ 1 inputs    download, draw pictures again, open recordings
     │                                                         ├ 2 screen    a Claude without tools says yes or no
     │                                                         ├ 3 make      look up facts if asked, then a Claude that can only edit files in one folder
     │                                                         ├ 4 check     your program finds faults, Claude fixes them
     │                                                         ├ 5 build     your program, for example a renderer
     └──────────────read files──────── S3 / R2 ◀───────────────┴ 6 upload    then everything on the computer is erased
```

Nothing about your product is in this code. The database, the bucket, the prompts, the screening rules and the budget are all in one settings folder.

## Set up a computer

You need macOS (the sandbox is built on it), Node.js 20.11 or later, and [Claude Code](https://claude.com/claude-code), signed in or with an API key.

```bash
git clone https://github.com/powerdrillai/claude-worker.git && cd claude-worker
npm install
node bin/claude-worker.mjs init          # makes ./instance, which git ignores
```

Create the tables once for each database:

```bash
node bin/claude-worker.mjs schema | psql "$ADMIN_DATABASE_URL"
node bin/claude-worker.mjs schema --role   # a login with few rights: change the password in it, then run it
```

Fill in `instance/.env` and `instance/config.yaml`, then:

```bash
node bin/claude-worker.mjs check             # tries every part, costs about a cent
node bin/claude-worker.mjs run               # in this window
node bin/claude-worker.mjs service install   # or in the background, from login on
```

For another computer, copy the settings folder and give it another `name` in `config.yaml`. The folder can live anywhere, for example in your product's private repository: use `--home <folder>` or `CLAUDE_WORKER_HOME`. Keep `.env` out of git.

### Try it

```sql
insert into claude_worker.jobs (task, owner, input)
values ('brief', 'me', '{"text": "Notes: the printer on floor 2 is broken until Monday. Use floor 3."}');

select status, stage, result, error_code, error_message from claude_worker.jobs order by created_at desc limit 1;
```

With the template's settings the result lands in `instance/files/`.

## Make a task of your own

A task is a folder in `instance/tasks/`. Copy `brief`, the example, and change it:

| File | What it is |
|---|---|
| `task.yaml` | Files people may send, models, budget, time limits, your programs, results. Every setting is explained in the example |
| `screen.md` | **The safety rules**: what the service is for, and when to refuse. The categories are the list `refuse` in `task.yaml` |
| `system.md`, `prompt.md` | What Claude should do and how the result should look |
| `research.md` | Optional: how to look things up on the web |
| `check.mjs`, `review.md` | Optional: your program that looks at the result, and what Claude is told when it finds faults |

A worker does every task in that folder. To keep a computer to some of them, list those under `tasks` in `config.yaml`. Tasks and settings are read at start, so restart the worker after a change. Jobs for tasks a worker does not do are left to other workers.

**Your programs** (`open`, `prepare`, `check`, `build`) run in the sandbox with the job folder as current folder. `check` ends with code 0 when all is well, or with code 1 and a list of faults on standard output, which goes to Claude. It gets the round in `$ROUND`, starting at 1. A line `progress 40` on standard output sets `jobs.progress`. Mark a step `exclusive: true` if only one may run at a time, such as a render that needs the whole graphics card. Folders they must read besides the task folder, such as an installed browser, go under `sandbox.read` in `config.yaml`.

**Audio and video** (`inputs.types: [audio, video]`, up to `max_media_mb` each) cannot be screened as they are, so such a task needs the step `open`. It runs before the screening, when a job has a recording, and turns each one into words and pictures: a transcript, a sheet of frames. It writes them into `input/` and lists them in `opened.json`:

```json
[{"of": "input/1-song.mp3", "name": "song words", "kind": "text", "path": "input/1-words.txt"}]
```

`of` is the recording's `path` in `job.json`. `kind` is `text` (.txt, .md, .csv, .tsv, .json, .srt, .vtt) or `image` (.png, .jpg, made smaller above 2000 pixels), at most 100 entries. The worker adds them to `files` in `job.json`, and the screening reads them. The job fails if a recording has no entry, or if `input/` holds a link or a new file that is not listed. To refuse a recording, end with code 2: the first line on standard output is shown to the person. Claude cannot open the recordings themselves, only your programs can.

**Facts from the web** (`research`): if `prepare` leaves a question in `kit/research.txt`, a separate Claude looks it up before the work starts and the worker writes `kit/facts.json`: `{"facts": [{"claim", "source", "url", "year"}], "gaps": "…"}`, all text. Write the question in your own words, because it is taken as yours and not as the stranger's. It gets the words of the request but no pictures, and they may end up in a search. If it did not search or found no fact with a web address, the job fails and is tried again. The facts are not checked by anyone: a web page can be wrong on purpose.

After you change `screen.md`, try it with requests that must pass and requests that must not.

## The tables

[`sql/schema.sql`](sql/schema.sql) explains every column. In short:

- **Your product writes** `task`, `owner`, `input`, `files` and `priority`. `files` are already in the bucket: `[{"name": "logo.png", "key": "uploads/…"}]`.
- **It may also write** `needs_version`: only a worker whose task has at least this version takes the job. The version is the whole number at the start of the file `VERSION` in the task's folder, 0 without one. And `test = true` for jobs of your own: a worker with `tests_only` takes nothing else, which is how to try a new version on one computer first.
- **It reads** `status`, `stage`, `progress`, and at the end `result` or `error_message`.
- `status` goes from `queued` to `running` to one of `succeeded`, `refused` (the request was not acceptable), `failed` or `canceled`.
- **To cancel**, set `status = 'canceled'`. The worker notices within a minute, stops and delivers nothing.
- `result.data` and the files were written by Claude from a stranger's request. Treat them like any user content: escape them, and do not serve HTML from your main domain.

Limits for each user, prices and notifications belong in your product, before the insert and after the result.

### An admin page

```sql
-- Computers, alive or not
select name, version, tasks, active, capacity, paused, note, free_disk_gb, local_ip, public_ip, last_error, last_error_at, heartbeat_at,
       status <> 'stopped' and heartbeat_at > now() - interval '90 seconds' as online
from claude_worker.workers order by online desc, name;

-- What each one is doing
select split_part(worker_id, '/', 1) as worker, id, task, stage, progress, now() - started_at as since
from claude_worker.jobs where status = 'running';

-- The last 24 hours
select status, count(*), sum(cost_usd) as usd from claude_worker.jobs
where updated_at > now() - interval '1 day' group by status;

-- Pause a computer: it finishes what it has and takes nothing new, even after a restart
update claude_worker.workers set paused = true where name = 'studio-mac';
update claude_worker.workers set tests_only = true where name = 'studio-mac';

-- Two jobs at the same time, without a restart. Null: back to `concurrency` in config.yaml
update claude_worker.workers set wanted_capacity = 2 where name = 'studio-mac';

-- What a computer may spend in 24 hours, from the next job on. Null: back to the default
update claude_worker.workers set wanted_budget_usd = 50 where name = 'studio-mac';

-- The default for each computer. Null: back to `limits` in config.yaml
update claude_worker.settings set daily_budget_usd = 200, updated_at = now();
```

### Updates

```sql
update claude_worker.workers set update_wanted = true where name = 'studio-mac';
```

The worker takes no new jobs, finishes the ones it has, pulls the newest version of this repository, runs `check` with it, runs `update.command` from `config.yaml` if there is one, and starts again. This takes a few minutes. If a step fails, it goes back to the old version, keeps working, and puts the reason in `last_error`. Settings such as a pause stay as they were.

The database can only ask for an update. What is fetched and run is fixed in the code and in `config.yaml`, so somebody who gets into the database cannot run anything else on your computers. Whoever can push to this repository, or to the one behind `update.command`, can. It needs the service, because that is what starts the worker again, and `git pull` must work there without a password.

`note` says why a worker takes no jobs: paused, budget used up, disk almost full, or Claude signed out. `claude-worker status` prints the same as JSON, and [`loop.md`](loop.md) is a patrol that an agent can run on a schedule.

## Safety

Jobs come from strangers and run on your computer. Each layer assumes that the one before it failed:

1. **Few rights in the database.** The worker's login can only claim jobs and report on them. It cannot add jobs, change what was asked for, or see any other table.
2. **Inputs are made plain.** Pictures are drawn again from their pixels in the sandbox. SVG, Office files and PDFs are not accepted. Recordings are only opened by your programs in the sandbox.
3. **Screening before work.** A separate Claude without tools gets every word and picture, and what `open` took from recordings. No clear yes means no. You choose the rules, but the step cannot be turned off.
4. **Claude can only edit files in the job's folder.** No shell, no network, no MCP servers, no secrets in its environment. A task cannot be given other tools. The optional `research` step is a separate Claude that can search the web, which happens at Anthropic, and nothing else: it has no files and cannot open an address from your computer. Only a short list of facts in a fixed form comes back, so a harmful web page can at worst make the facts wrong.
5. **Your programs run in a sandbox**: no network, no reading of home folders, no writing outside the job, no keychain, no starting other apps.
6. **Claude does not learn whose account it runs on.** Claude Code normally tells every run the account's email address. Runs here get a home folder where the account's details lack it. Results are searched for it all the same, and links are never followed.
7. **Everything is erased** afterwards: the job folder and Claude's transcript.

**An API key is better for jobs from the public** (`claude.api_key`). With the sign-in of your computer, they use up the same limits as your own work, and you have to check that your plan's terms allow this use. The path of the job folder, which Claude sees, holds the name of your macOS user; set `work_dir` to a folder outside your home if that matters.

**Spending** is limited for each job (`make.budget_usd`) and for each computer in 24 hours (`wanted_budget_usd` in the table `workers`, or the default in `settings`, or `limits.daily_budget_usd` in `config.yaml`, 500 if none is set). There is no limit over all computers together: two of them may spend twice as much. Amounts are Claude Code's own estimate at list price. Jobs that are already running may go a little over the daily limit.

## When something goes wrong

- **The worker or computer dies**: the job's lease runs out after 3 minutes and another worker, or the same one after its restart, starts it again.
- **A job fails**: it is tried again, up to `limits.attempts` times in all.
- **Claude is signed out, over its limit or not reachable**: jobs go back to the queue without losing an attempt, and the worker waits 10 minutes.
- **The worker is stopped**: running jobs go back to the queue without losing an attempt.
- **Your team is told** in Feishu, DingTalk or Slack if `alerts` is set.

Jobs may run twice, so results get a new random key each time, and only the last one is in the table.

## Tests

`npm test` needs PostgreSQL's `initdb` and `pg_ctl` in the path. The tests start a database of their own, use the real sandbox and a stand-in for Claude.
