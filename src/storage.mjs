/** Files in any S3-compatible bucket (Cloudflare R2, S3, MinIO), or in a folder for a trial on this computer. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { AwsClient } from 'aws4fetch'

function safe(key) {
  const parts = typeof key === 'string' ? key.split('/') : ['']
  if (parts.some((p) => p === '' || p === '.' || p === '..') || /[\\\0]/.test(key)) throw new Error('not a usable storage key')
  return key
}
const tooLarge = () => Object.assign(new Error('the file is too large'), { tooLarge: true })

function openFolder(folder) {
  const at = (key) => path.join(folder, safe(key))
  return {
    async get(key, max) {
      if ((await fs.stat(at(key))).size > max) throw tooLarge()
      return fs.readFile(at(key))
    },
    async put(key, body) {
      await fs.mkdir(path.dirname(at(key)), { recursive: true })
      await fs.writeFile(at(key), body)
    },
    remove: (key) => fs.rm(at(key), { force: true }),
  }
}

export function openStorage(s) {
  if (s.folder) return openFolder(s.folder)
  const client = new AwsClient({ accessKeyId: s.access_key_id, secretAccessKey: s.secret_access_key, region: s.region, service: 's3', retries: 4 })
  const base = `${s.endpoint.replace(/\/+$/, '')}/${s.bucket}`
  const call = async (key, init, ms = 120_000) => {
    const url = `${base}/${safe(key).split('/').map(encodeURIComponent).join('/')}`
    const res = await client.fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
    if (!res.ok) throw new Error(`storage answered ${res.status} to ${init.method}`)
    return res
  }
  return {
    async get(key, max) {
      const res = await call(key, { method: 'GET' })
      const parts = []
      let size = 0
      for await (const part of res.body) {
        size += part.length
        if (size > max) throw tooLarge()
        parts.push(part)
      }
      return Buffer.concat(parts)
    },
    // Large films take a while on an office line
    put: (key, body, type) => call(key, { method: 'PUT', body, headers: { 'content-type': type } }, 15 * 60_000),
    remove: (key) => call(key, { method: 'DELETE' }),
  }
}
