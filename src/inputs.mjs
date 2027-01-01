/** Brings a job's files into its folder, each in a plain form that both the screening and Claude can read. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { confined, plainFile } from './sandbox.mjs'

export class InputError extends Error {
  constructor(code, message) { super(message); this.code = code }
}
const IMAGES = ['.png', '.jpg', '.jpeg', '.webp', '.gif']
const TEXTS = ['.txt', '.md', '.csv', '.tsv', '.json', '.srt', '.vtt']
const AUDIO = ['.mp3', '.m4a', '.aac', '.wav', '.flac']
const VIDEO = ['.mp4', '.m4v', '.mov', '.webm']
export const isMedia = (f) => f.kind === 'audio' || f.kind === 'video'
const MAX_CHARS = 400_000
const MAX_SIDE = 2000

/** macOS's own picture tool, in the sandbox. */
export async function sips(dir, args) {
  const r = await confined({ dir, command: ['/usr/bin/sips', ...args], timeoutMs: 60_000 })
  if (r.code) throw new Error('the picture could not be read')
  return r.stdout
}

/** Drawn again from its pixels, so that nothing hidden in the file (place, author, a second file) comes along. */
async function picture(dir, stem, ext, buffer) {
  const raw = path.join(dir, `.${stem}${ext}`)
  await fs.writeFile(raw, buffer)
  const about = await sips(dir, ['-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'hasAlpha', raw])
  const width = Number(/pixelWidth: (\d+)/.exec(about)?.[1]), height = Number(/pixelHeight: (\d+)/.exec(about)?.[1])
  if (!width || !height || width * height > 100_000_000) throw new Error('not a usable picture')
  const file = /hasAlpha: yes/.test(about) ? `${stem}.png` : `${stem}.jpg`
  const smaller = Math.max(width, height) > MAX_SIDE ? ['-Z', String(MAX_SIDE)] : []
  await sips(dir, ['-s', 'format', file.endsWith('png') ? 'png' : 'jpeg', '-s', 'formatOptions', '90', ...smaller, raw, '--out', path.join(dir, file)])
  await fs.rm(raw)
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height))
  return { file, width: Math.round(width * scale), height: Math.round(height * scale) }
}

/** A recording by its first bytes. Lists that name other files, such as m3u8, do not pass. */
async function isRecording(file, kind) {
  const h = await fs.open(file)
  const b = Buffer.alloc(12)
  try { await h.read(b, 0, 12, 0) } finally { await h.close() }
  const s = b.toString('latin1')
  if (['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(s.slice(4, 8))) return true
  if (kind === 'video') return b.readUInt32BE(0) === 0x1a45dfa3
  return s.startsWith('ID3') || s.startsWith('fLaC') || s.startsWith('ADIF') || (/^(RIFF|RF64)/.test(s) && s.endsWith('WAVE')) || (b[0] === 0xff && ((b[1] & 0xe6) === 0xe2 || (b[1] & 0xf6) === 0xf0))
}

const plain = (name) => name.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'file'

const tooLong = () => new InputError('too_long', 'The text is too long. Please shorten it.')
const describe = (dir, input, files) => fs.writeFile(path.join(dir, 'job.json'), JSON.stringify({ input, files }, null, 2))

/** Writes input/ and job.json, and returns the list of files. The owner's id and the storage keys stay out of both. */
export async function prepareInputs({ dir, job, task, storage, prefix, signal }) {
  const input = path.join(dir, 'input')
  await fs.mkdir(input, { recursive: true })
  const given = Array.isArray(job.files) ? job.files : []
  if (given.length > task.inputs.max_files) throw new InputError('too_many_files', `Please send at most ${task.inputs.max_files} files.`)
  const files = []
  let chars = JSON.stringify(job.input).length
  for (const [i, f] of given.entries()) {
    const name = String(f?.name || 'file').slice(0, 200)
    const ext = path.extname(name).toLowerCase()
    const kind = IMAGES.includes(ext) ? 'image' : TEXTS.includes(ext) ? 'text' : AUDIO.includes(ext) ? 'audio' : VIDEO.includes(ext) ? 'video' : null
    if (!kind || !task.inputs.types.includes(kind)) throw new InputError('file_type', `“${name}” is not a type of file we can use here.`)
    if (prefix && !String(f.key).startsWith(prefix)) throw new Error('a file is outside storage.input_prefix')
    const stem = `${i + 1}-${plain(path.basename(name, path.extname(name)))}`
    const media = isMedia({ kind }), mb = media ? task.inputs.max_media_mb : task.inputs.max_mb, max = mb * 1024 * 1024
    const recording = path.join(input, `${stem}${ext}`)
    const body = await (media ? storage.save(f.key, recording, max, signal) : storage.get(f.key, max)).catch((e) => {
      throw e.tooLarge ? new InputError('file_too_large', `“${name}” is larger than ${mb} MB.`) : e
    })
    try {
      if (media) {
        if (!(await isRecording(recording, kind))) throw new Error('not a recording')
        files.push({ name, kind, path: `input/${stem}${ext}`, bytes: (await fs.stat(recording)).size })
      } else if (kind === 'image') {
        const { file, ...size } = await picture(input, stem, ext, body)
        files.push({ name, kind, path: `input/${file}`, ...size })
      } else {
        const words = new TextDecoder('utf-8', { fatal: true }).decode(body)
        if (words.includes('\0')) throw new Error('not text')
        chars += words.length
        await fs.writeFile(path.join(input, `${stem}.txt`), words)
        files.push({ name, kind, path: `input/${stem}.txt` })
      }
    } catch { throw new InputError('unreadable_file', `“${name}” could not be opened.`) }
  }
  if (chars > MAX_CHARS) throw tooLong()
  await describe(dir, job.input, files)
  return files
}

/**
 * Adds what the task's `open` program made of the recordings, from opened.json, and returns the whole list of files.
 * That program is ours, but it has handled a stranger's file, so nothing it leaves is believed: input/ may hold no link and
 * no file that the screening would not get to see.
 */
export async function addOpened({ dir, job, files }) {
  const fail = (words) => { throw new Error(`opened.json: ${words}`) }
  const listing = await plainFile(dir, 'opened.json')
  if (!listing || (await fs.stat(listing)).size > 100_000) fail('missing or too large')
  let entries
  try { entries = JSON.parse(await fs.readFile(listing, 'utf8')) } catch { fail('not JSON') }
  await fs.rm(listing)
  if (!Array.isArray(entries) || entries.length > 100) fail('must be a list of at most 100 files')

  const input = path.join(dir, 'input')
  if (!(await fs.lstat(input)).isDirectory()) fail('input is not a folder')
  const there = new Set()
  for (const e of await fs.readdir(input, { withFileTypes: true, recursive: true })) {
    const name = path.relative(dir, path.join(e.parentPath ?? e.path, e.name))
    if (e.isFile()) there.add(name)
    else if (!e.isDirectory()) fail(`${name} is not a plain file`)
  }
  const all = [...files]
  for (const f of files) if (!there.delete(f.path)) fail(`${f.path} is gone`)
  for (const e of entries) {
    if (!e || Object.keys(e).sort().join() !== 'kind,name,of,path' || Object.values(e).some((v) => typeof v !== 'string')) fail('each entry needs of, name, kind and path, all text')
    if (!files.some((f) => isMedia(f) && f.path === e.of)) fail(`${e.of} is not a recording of this job`)
    if (!e.name || e.name.length > 200) fail('a name is empty or too long')
    if (!there.delete(e.path)) fail(`${e.path} is not a new file in input/`)
    const file = path.join(dir, e.path), entry = { name: e.name, kind: e.kind, path: e.path, of: e.of }
    if (e.kind === 'text' && /\.(txt|md|csv|tsv|json|srt|vtt)$/.test(e.path)) {
      if ((await fs.stat(file)).size > MAX_CHARS * 4) throw tooLong()
      const words = await fs.readFile(file)
      if (words.includes(0)) fail(`${e.path} is not text`)
      try { new TextDecoder('utf-8', { fatal: true }).decode(words) } catch { fail(`${e.path} is not text`) }
    } else if (e.kind === 'image' && /\.(png|jpe?g)$/.test(e.path)) {
      const about = await sips(dir, ['-g', 'format', '-g', 'pixelWidth', '-g', 'pixelHeight', file])
      const [width, height] = ['pixelWidth', 'pixelHeight'].map((k) => Number(new RegExp(`${k}: (\\d+)`).exec(about)?.[1]))
      const scale = Math.min(1, MAX_SIDE / Math.max(width, height))
      if (!about.includes(`format: ${e.path.endsWith('png') ? 'png' : 'jpeg'}`) || !width || !height) fail(`${e.path} is not the picture it says`)
      if (scale < 1) await sips(dir, ['-Z', String(MAX_SIDE), file])
      Object.assign(entry, { width: Math.round(width * scale), height: Math.round(height * scale) })
    } else fail(`${e.path}: kind must be text (.txt, .md, .csv, .tsv, .json, .srt, .vtt) or image (.png, .jpg)`)
    all.push(entry)
  }
  if (there.size) fail(`${[...there][0]} is in input/ but not listed`)
  for (const f of files) if (isMedia(f) && !entries.some((e) => e.of === f.path)) fail(`nothing was made of ${f.path}`)
  let chars = JSON.stringify(job.input).length
  for (const f of all) if (f.kind === 'text') chars += (await fs.readFile(path.join(dir, f.path), 'utf8')).length
  if (chars > MAX_CHARS) throw tooLong()
  await describe(dir, job.input, all)
  return all
}
