# claude-worker

[English](README.md)

让你的产品把任务交给自己电脑上的 Claude Code 去做。

产品往 Postgres 表里写一行任务，worker 领取后依次做：安全审核 → Claude 在封闭的文件夹里制作 → 你的程序检查结果 → 文件传到对象存储。worker 同时往这个数据库上报心跳，可以据此做管理页面，查看哪些电脑在线、在做什么。

代码里没有任何具体业务。数据库、存储桶、提示词、审核规则、预算都在一个配置文件夹里。

## 在一台新电脑上安装

需要 macOS（沙箱依赖它）、Node.js 20.11 以上、[Claude Code](https://claude.com/claude-code)（已登录，或使用 API Key）。

```bash
git clone https://github.com/powerdrillai/claude-worker.git && cd claude-worker
npm install
node bin/claude-worker.mjs init          # 生成配置文件夹 ./instance，不进 git
```

每个数据库只需建一次表：

```bash
node bin/claude-worker.mjs schema | psql "$ADMIN_DATABASE_URL"
node bin/claude-worker.mjs schema --role   # 低权限账号：先改掉里面的密码再执行
```

填好 `instance/.env` 和 `instance/config.yaml`，然后：

```bash
node bin/claude-worker.mjs check             # 逐项试一遍，花费约 1 美分
node bin/claude-worker.mjs run               # 在当前窗口运行
node bin/claude-worker.mjs service install   # 或装成后台服务，登录后自动启动
```

再加一台电脑：把配置文件夹复制过去，在 `config.yaml` 里换一个 `name`。配置文件夹可以放在任何地方，比如产品的私有仓库里，用 `--home <文件夹>` 或环境变量 `CLAUDE_WORKER_HOME` 指定。`.env` 不要进 git。

### 试一下

```sql
insert into claude_worker.jobs (task, owner, input)
values ('brief', 'me', '{"text": "笔记：二楼打印机坏了，周一才修好，先用三楼的。"}');

select status, stage, result, error_code, error_message from claude_worker.jobs order by created_at desc limit 1;
```

用模板自带的配置，结果会放在 `instance/files/`。

## 做一个自己的任务

一个任务就是 `instance/tasks/` 下的一个文件夹。复制示例 `brief` 再改：

| 文件 | 作用 |
|---|---|
| `task.yaml` | 允许上传的文件、模型、预算、时限、你的程序、要交付的文件。每一项在示例里都有说明 |
| `screen.md` | **安全审核规则**：这个服务是做什么的，什么情况要拒绝。拒绝的类别列在 `task.yaml` 的 `refuse` |
| `system.md`、`prompt.md` | 要 Claude 做什么、结果应该是什么样 |
| `research.md` | 可选：怎样上网查资料 |
| `check.mjs`、`review.md` | 可选：检查结果的程序，以及发现问题时对 Claude 说的话 |

worker 默认做这个文件夹里的所有任务。只想让某台电脑做其中几种时，才在 `config.yaml` 的 `tasks` 里列出来。任务和配置在启动时读取，改完要重启 worker。自己不做的任务，worker 不会领取，留给别的 worker。

**你的程序**（`open`、`prepare`、`check`、`build`）都在沙箱里运行，当前目录是任务文件夹。`check` 以 0 退出表示没问题；以 1 退出并在标准输出列出问题，就会交给 Claude 修改。第几轮在 `$ROUND` 里，从 1 开始。输出一行 `progress 40` 会更新 `jobs.progress`。同一时间只能跑一个的步骤（比如占满显卡的渲染）加 `exclusive: true`。程序还要读别的文件夹（比如装好的浏览器），写进 `config.yaml` 的 `sandbox.read`。

**音频和视频**（`inputs.types: [audio, video]`，单个不超过 `max_media_mb`）没法直接审核，所以这类任务必须有 `open` 这一步。任务带有音视频时，它在审核之前运行，把每个文件变成文字和图片，比如听写稿、画面拼图，写进 `input/`，并列在 `opened.json` 里：

```json
[{"of": "input/1-song.mp3", "name": "song words", "kind": "text", "path": "input/1-words.txt"}]
```

`of` 是这个音视频在 `job.json` 里的 `path`。`kind` 是 `text`（.txt、.md、.csv、.tsv、.json、.srt、.vtt）或 `image`（.png、.jpg，超过 2000 像素会缩小），最多 100 条。worker 把它们加进 `job.json` 的 `files`，审核时会全部看到。如果某个音视频一条都没有，或者 `input/` 里有链接、有没列出来的新文件，任务就失败。要拒绝一个音视频，以 2 退出，标准输出的第一行会显示给用户。音视频本身只有你的程序能打开，Claude 打不开。

**上网查资料**（`research`）：`prepare` 如果在 `kit/research.txt` 里留下问题，制作之前会另起一个 Claude 去查，worker 把结果写进 `kit/facts.json`：`{"facts": [{"claim", "source", "url", "year"}], "gaps": "…"}`，值都是文字。问题要用你自己的话写，因为它被当作你的要求，而不是陌生人的。它看得到请求里的文字（看不到图片），这些文字可能会出现在搜索词里。如果它没有真的搜索，或者没有一条带网址的结果，任务失败并重试。没有人核对这些资料，网页可能故意写错。

改完 `screen.md`，要用应该放行和应该拒绝的两类请求各试几个。

## 数据表

每一列的说明见 [`sql/schema.sql`](sql/schema.sql)。简单说：

- **产品写入** `task`、`owner`、`input`、`files`、`priority`。`files` 是已经传到存储桶的文件：`[{"name": "logo.png", "key": "uploads/…"}]`。
- **还可以写** `needs_version`：任务版本不低于这个数的 worker 才会领。版本是任务文件夹里 `VERSION` 文件开头的整数，没有就是 0。自己测试用的任务写 `test = true`：设了 `tests_only` 的 worker 只领这种，适合先在一台电脑上试新版本。
- **产品读取** `status`、`stage`、`progress`，结束后读 `result` 或 `error_message`。
- `status`：`queued` → `running` → `succeeded`、`refused`（请求不合规）、`failed`、`canceled` 之一。
- **取消**：把 `status` 改成 `canceled`。worker 一分钟内会停下，不交付任何东西。
- `result.data` 和文件是 Claude 根据陌生人的请求写的，要当作用户内容对待：显示前转义，不要在主域名下直接提供 HTML。

每个用户的额度、价格、通知由产品自己处理：写入任务之前，和拿到结果之后。

### 管理页面

```sql
-- 所有电脑，是否在线
select name, version, tasks, active, capacity, paused, note, free_disk_gb, local_ip, public_ip, last_error, last_error_at, heartbeat_at,
       status <> 'stopped' and heartbeat_at > now() - interval '90 seconds' as online
from claude_worker.workers order by online desc, name;

-- 每台正在做什么
select split_part(worker_id, '/', 1) as worker, id, task, stage, progress, now() - started_at as since
from claude_worker.jobs where status = 'running';

-- 最近 24 小时
select status, count(*), sum(cost_usd) as usd from claude_worker.jobs
where updated_at > now() - interval '1 day' group by status;

-- 暂停一台电脑：做完手上的，不再接新的，重启后仍然有效
update claude_worker.workers set paused = true where name = 'studio-mac';
update claude_worker.workers set tests_only = true where name = 'studio-mac';

-- 同时做 2 个任务，不用重启。设为 null 则恢复成 config.yaml 里的 concurrency
update claude_worker.workers set wanted_capacity = 2 where name = 'studio-mac';

-- 一台电脑 24 小时最多花多少，从下一个任务起生效。设为 null 则恢复成默认值
update claude_worker.workers set wanted_budget_usd = 50 where name = 'studio-mac';

-- 每台电脑的默认值。设为 null 则恢复成 config.yaml 里的 limits
update claude_worker.settings set daily_budget_usd = 200, updated_at = now();
```

### 更新

```sql
update claude_worker.workers set update_wanted = true where name = 'studio-mac';
```

worker 不再接新任务，做完手上的，拉取本仓库最新版，用新版跑一遍 `check`，再执行 `config.yaml` 里的 `update.command`（如果有），然后重启，整个过程几分钟。任何一步失败都会退回旧版继续工作，原因写在 `last_error`。暂停等设置保持不变。

数据库只能提出"请更新"。拉什么、执行什么都写死在代码和 `config.yaml` 里，所以有人拿到数据库也没法让你的电脑执行别的东西；能往本仓库或 `update.command` 背后那个仓库推代码的人则可以。它需要装成服务（由服务负责重新启动），并且 `git pull` 在那台电脑上不需要输密码。

`note` 说明 worker 为什么不接任务：被暂停、预算用完、磁盘快满、Claude 掉线。`claude-worker status` 以 JSON 输出同样的信息，[`loop.md`](loop.md) 是可以让 agent 定时执行的巡检步骤。

## 安全

任务来自陌生人，却在你的电脑上执行。每一层都假设前一层已经失守：

1. **数据库权限很小**：worker 的账号只能领取任务和上报结果，不能新增任务、不能改用户的请求、看不到别的表。
2. **输入先变成最简单的形式**：图片在沙箱里按像素重画。不接受 SVG、Office 文件和 PDF。音视频只由你的程序在沙箱里打开。
3. **先审核再动手**：另起一个没有任何工具的 Claude，看完全部文字和图片，包括 `open` 从音视频里取出的内容。没有明确通过就是不通过。规则由你定，但这一步关不掉。
4. **制作时 Claude 只能改任务文件夹里的文件**：没有命令行、网络、MCP，环境变量里没有密钥。配置里也不能给它加别的工具。可选的 `research` 是另一个 Claude，只能搜索网页（搜索在 Anthropic 那边进行），看不到文件，也不能从你的电脑打开网址。它只交回一份固定格式的简短资料，所以恶意网页最多让资料出错。
5. **你的程序在沙箱里跑**：不能联网、不能读用户主目录、不能写任务文件夹以外、不能碰钥匙串、不能打开其他应用。
6. **Claude 不知道自己用的是谁的账号**：Claude Code 默认会把账号邮箱告诉每次运行，这里给它一个单独的 HOME，里面的账号资料去掉了邮箱和姓名。交付前仍会搜一遍结果，出现就拦下；从不跟随链接文件。
7. **做完全部删除**：任务文件夹和 Claude 的会话记录。

**对外服务建议用 API Key**（`claude.api_key`）。用电脑自己的登录时，对外的任务会和你自己的工作抢同一份用量，也要确认套餐条款允许这样用。另外，Claude 能看到任务文件夹的路径，里面有 macOS 用户名；介意的话把 `work_dir` 设到主目录以外。

**花费**有两道上限：单个任务（`make.budget_usd`）和每台电脑的 24 小时（`workers` 表的 `wanted_budget_usd`；没设时用 `settings` 表的默认值，再没有就用 `config.yaml` 的 `limits.daily_budget_usd`，默认 500）。所有电脑合计没有上限，两台就可能花两倍。金额是 Claude Code 按官方标价估算的。已经在做的任务可能让当天略微超出上限。

## 出问题时

- **worker 或电脑挂了**：3 分钟后租约过期，由别的 worker 或重启后的自己重做。
- **任务失败**：重试，总共最多 `limits.attempts` 次。
- **Claude 掉登录、超用量或连不上**：任务退回队列，不算次数，worker 等 10 分钟再试。
- **主动停止 worker**：进行中的任务退回队列，不算次数。
- **通知团队**：配置 `alerts` 后发到飞书、钉钉或 Slack。

任务可能被做两次，所以每次结果都用新的随机路径，表里只留最后一次的。

## 测试

`npm test` 需要 PostgreSQL 的 `initdb` 和 `pg_ctl`。测试会自己启动临时数据库，用真实的沙箱和一个假的 Claude。
