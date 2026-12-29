/** Brings a job's files into its folder, each in a plain form that both the screening and Claude can read. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { confined } from './sandbox.mjs'

export class InputError extends Error {
  constructor(code, message) { super(message); this.code = code }
}
const IMAGES = ['.png', '.jpg', '.jpeg', '.webp', '.gif']
const TEXTS = ['.txt', '.md', '.csv', '.tsv', '.json', '.srt', '.vtt']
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

const plain = (name) => name.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'file'

/** Writes input/ and job.json. The owner's id and the storage keys stay out of both. */
export async function prepareInputs({ dir, job, task, storage, prefix }) {
  const input = path.join(dir, 'input')
  await fs.mkdir(input, { recursive: true })
  const given = Array.isArray(job.files) ? job.files : []
  if (given.length > task.inputs.max_files) throw new InputError('too_many_files', `Please send at most ${task.inputs.max_files} files.`)
  const files = []
  let chars = JSON.stringify(job.input).length
  for (const [i, f] of given.entries()) {
    const name = String(f?.name || 'file').slice(0, 200)
    const ext = path.extname(name).toLowerCase()
    const kind = IMAGES.includes(ext) ? 'image' : TEXTS.includes(ext) ? 'text' : null
    if (!kind || !task.inputs.types.includes(kind)) throw new InputError('file_type', `“${name}” is not a type of file we can use here.`)
    if (prefix && !String(f.key).startsWith(prefix)) throw new Error('a file is outside storage.input_prefix')
    const body = await storage.get(f.key, task.inputs.max_mb * 1024 * 1024).catch((e) => {
      throw e.tooLarge ? new InputError('file_too_large', `“${name}” is larger than ${task.inputs.max_mb} MB.`) : e
    })
    const stem = `${i + 1}-${plain(path.basename(name, path.extname(name)))}`
    try {
      if (kind === 'image') {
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
  if (chars > MAX_CHARS) throw new InputError('too_long', 'The text is too long. Please shorten it.')
  await fs.writeFile(path.join(dir, 'job.json'), JSON.stringify({ input: job.input, files }, null, 2))
}
