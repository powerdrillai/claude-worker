/**
 * One folder holds everything that differs between computers: config.yaml, .env and tasks/.
 * Secrets are read into this object and never into process.env, so nothing the worker starts can inherit them.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'yaml'

export const ROOT = path.resolve(import.meta.dirname, '..')
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
export class ConfigError extends Error {}
const bad = (message) => { throw new ConfigError(message) }

/** Checks a section against its fields and fills in defaults. A misspelled key is an error, not something to ignore. */
function section(value, fields, at) {
  const given = value ?? {}
  if (typeof given !== 'object' || Array.isArray(given)) bad(`${at} must be a section`)
  for (const key of Object.keys(given)) if (!(key in fields)) bad(`${at}.${key} is not a setting. Known here: ${Object.keys(fields).join(', ')}`)
  return Object.fromEntries(Object.entries(fields).map(([key, read]) => [key, read(given[key] ?? undefined, `${at}.${key}`)]))
}
const text = (fallback) => (v, at) => v === undefined ? (fallback === undefined ? bad(`${at} is missing`) : fallback) : ['string', 'number'].includes(typeof v) ? String(v) : bad(`${at} must be text`)
const number = (fallback, min, max, whole = false) => (v = fallback, at) => typeof v === 'number' && v >= min && v <= max && (!whole || Number.isInteger(v)) ? v : bad(`${at} must be a ${whole ? 'whole ' : ''}number from ${min} to ${max}`)
const flag = (fallback) => (v = fallback, at) => typeof v === 'boolean' ? v : bad(`${at} must be true or false`)
const list = (fallback) => (v = fallback, at) => v === null && fallback === null ? null : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : bad(`${at} must be a list of texts`)
const oneOf = (...options) => (v = options[0], at) => options.includes(v) ? v : bad(`${at} must be one of: ${options.join(', ')}`)

function readEnv(file) {
  const out = {}
  if (!fs.existsSync(file)) return out
  if (fs.statSync(file).mode & 0o077) bad(`${file} can be read by others on this computer. Run: chmod 600 ${file}`)
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2')
  }
  return out
}

/** Puts ${NAME} from .env (or the environment) into every text. */
function fill(value, env, at = 'config') {
  if (typeof value === 'string') return value.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, name) => env[name] || process.env[name] || bad(`${at} needs ${name}, which is not in .env`))
  if (Array.isArray(value)) return value.map((v, i) => fill(v, env, `${at}[${i}]`))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, env, `${at}.${k}`)]))
  return value
}
const yaml = (file) => { try { return parse(fs.readFileSync(file, 'utf8')) } catch (e) { return bad(`${file}: ${e.message.split('\n')[0]}`) } }

// Nothing that runs code or reaches the network may ever be offered to a job. See "Safety" in the README.
const SAFE_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep']
const INPUTS = ['image', 'text', 'audio', 'video']
const EFFORTS = ['medium', 'low', 'high', 'xhigh', 'max']

const outside = (file) => path.isAbsolute(file) || file.split('/').includes('..')

function loadTask(home, name) {
  const dir = path.join(home, 'tasks', name)
  const file = path.join(dir, 'task.yaml')
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name) || !fs.existsSync(file)) bad(`tasks/${name}/task.yaml does not exist`)
  const prompt = (fallback) => (v = fallback, at) => {
    if (typeof v !== 'string') bad(`${at} is missing`)
    const p = path.join(dir, v)
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : bad(`${at}: ${p} does not exist`)
  }
  const command = (v, at) => Array.isArray(v) && v.length && v.every((x) => typeof x === 'string') ? v.map((x) => x.replaceAll('{task}', dir)) : bad(`${at} must be a list: the program, then its arguments`)
  const step = (minutes, more = {}) => (v, at) => v === undefined ? null : section(v, {
    command, timeout_minutes: number(minutes, 0.1, 600), exclusive: flag(false), ...more }, at)
  const task = section(yaml(file), {
    inputs: (v, at) => section(v, { types: list(['image', 'text']), max_files: number(10, 0, 30, true), max_mb: number(20, 0.1, 100), max_media_mb: number(50, 0.1, 4096) }, at),
    open: step(30),
    screen: (v, at) => section(v, { prompt: prompt('screen.md'), model: text('claude-sonnet-5-6'), refuse: list(), alert: list([]) }, at),
    prepare: step(5),
    research: (v, at) => v === undefined ? null : section(v, {
      prompt: prompt('research.md'), when: text('kit/research.txt'), model: text('claude-sonnet-5-6'), budget_usd: number(0.5, 0.05, 50), timeout_minutes: number(10, 1, 60) }, at),
    make: (v, at) => section(v, {
      system: prompt('system.md'), prompt: prompt('prompt.md'), model: text('claude-opus-5-6'), effort: oneOf(...EFFORTS), tools: list(SAFE_TOOLS),
      budget_usd: number(undefined, 0.05, 500), timeout_minutes: number(40, 1, 600) }, at),
    check: step(5, { prompt: prompt('review.md'), rounds: number(2, 1, 5, true), required: flag(true) }),
    build: step(30),
    outputs: (v, at) => Array.isArray(v) && v.length ? v.map((o, i) => section(o, {
      file: text(), type: text(), required: flag(true), max_mb: number(100, 0.001, 2000), key: text('results/{id}/{random}/{name}') }, `${at}[${i}]`)) : bad(`${at} must list at least one file`),
    data: text(''),
  }, `tasks/${name}`)
  for (const t of task.inputs.types) if (!INPUTS.includes(t)) bad(`tasks/${name}.inputs.types: only ${INPUTS.join(', ')} are supported`)
  // Nobody can screen a recording as it is
  if (!task.open && task.inputs.types.some((t) => ['audio', 'video'].includes(t))) bad(`tasks/${name}: audio and video need the step open, which turns them into words and pictures for the screening`)
  if (task.research && outside(task.research.when)) bad(`tasks/${name}.research.when must be a file inside the job folder`)
  for (const t of task.make.tools) if (!SAFE_TOOLS.includes(t)) bad(`tasks/${name}.make.tools: ${t} is not allowed. Jobs come from strangers, so only ${SAFE_TOOLS.join(', ')} can be used`)
  if (!task.screen.refuse.length || task.screen.refuse.includes('ok')) bad(`tasks/${name}.screen.refuse must list the reasons to refuse, without "ok"`)
  for (const a of task.screen.alert) if (!task.screen.refuse.includes(a)) bad(`tasks/${name}.screen.alert: ${a} is not in refuse`)
  for (const o of task.outputs) {
    if (outside(o.file) || path.dirname(o.file).includes('*')) bad(`tasks/${name}.outputs: ${o.file} must be inside the job folder, with * only in the file name`)
    if (!o.key.includes('{id}')) bad(`tasks/${name}.outputs: key needs {id}, or jobs would overwrite each other`)
    if (o.file.includes('*') && !o.key.includes('{name}')) bad(`tasks/${name}.outputs: key needs {name} when file has *`)
  }
  return { name, dir, version: taskVersion(dir), ...task }
}

/** The whole number at the start of the file VERSION in the task's folder, or 0. Whoever installs the task writes it; it must only ever go up. */
function taskVersion(dir) {
  const file = path.join(dir, 'VERSION')
  return fs.existsSync(file) ? Number(/^\s*(\d{1,9})\b/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? 0) : 0
}

function installed(home) {
  const dir = path.join(home, 'tasks')
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => !name.startsWith('.') && fs.existsSync(path.join(dir, name, 'task.yaml'))).sort() : []
}

export function loadConfig(folder) {
  const home = path.resolve(folder)
  const file = path.join(home, 'config.yaml')
  if (!fs.existsSync(file)) bad(`${file} does not exist. Make one with: claude-worker init ${folder}`)
  const c = section(fill(yaml(file), readEnv(path.join(home, '.env'))), {
    name: text(os.hostname().split('.')[0]),
    concurrency: number(1, 1, 16, true),
    tasks: list(null),
    work_dir: text(path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'claude-worker')),
    database: (v, at) => section(v, { url: text(), schema: text('claude_worker'), only_owners: list([]) }, at),
    storage: (v, at) => section(v, { folder: text(''), endpoint: text(''), region: text('auto'), bucket: text(''), access_key_id: text(''), secret_access_key: text(''), input_prefix: text('') }, at),
    claude: (v, at) => section(v, { command: text('claude'), api_key: text('') }, at),
    limits: (v, at) => section(v, { daily_budget_usd: number(500, 0, 100_000), attempts: number(2, 1, 5, true), min_free_disk_gb: number(10, 0, 10_000) }, at),
    alerts: (v, at) => v === undefined ? null : section(v, { format: oneOf('feishu', 'dingtalk', 'slack'), url: text() }, at),
    update: (v, at) => v === undefined ? null : section(v, {
      command: (x, where) => Array.isArray(x) && x.length && x.every((t) => typeof t === 'string') ? [x[0].replace(/^~(?=\/)/, os.homedir()), ...x.slice(1)] : bad(`${where} must be a list: the program, then its arguments`),
      timeout_minutes: number(40, 1, 600) }, at),
    sandbox: (v, at) => section(v, { read: list([]) }, at),
  }, 'config')
  if (!/^[a-z_][a-z0-9_]*$/.test(c.database.schema)) bad('config.database.schema must be a plain lower-case name')
  // Without a list, a worker does every task that is installed
  c.tasks ??= installed(home)
  if (!c.tasks.length) bad('there is no task: tasks/ has no folder with a task.yaml, or config.tasks is empty')
  const s = c.storage
  if (!s.folder && !(s.endpoint && s.bucket && s.access_key_id && s.secret_access_key)) bad('config.storage needs endpoint, bucket, access_key_id and secret_access_key, or folder for a trial on this computer')
  if (s.folder) s.folder = path.resolve(home, s.folder)
  c.sandbox.read = c.sandbox.read.map((p) => path.resolve(home, p.replace(/^~(?=\/|$)/, os.homedir())))
  for (const p of c.sandbox.read) if (`${home}/.env`.startsWith(p === '/' ? p : `${p}/`)) bad(`config.sandbox.read: ${p} contains the .env file`)
  c.home = home
  c.work_dir = path.resolve(home, c.work_dir.replace(/^~(?=\/)/, os.homedir()))
  c.tasks = new Map(c.tasks.map((name) => [name, loadTask(home, name)]))
  return c
}
