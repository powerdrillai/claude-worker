/**
 * Programs that touch a stranger's files, or files Claude wrote for a stranger, run here: no network, no writing outside the
 * job folder, no reading of anyone's home, no asking other apps on this Mac to act for them, and a time limit.
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

const NODE = fs.realpathSync(process.execPath)
const q = (p) => `(subpath ${JSON.stringify(p)})`
const real = (p) => { try { return fs.realpathSync(p) } catch { return p } }

// Keychain, opening other apps, Apple events and the clipboard would all be ways out. Browsers do not start without
// launchservicesd, so that one stays; opening an app through it is stopped by "lsopen" below.
const SERVICES = ['com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.lsd.open', 'com.apple.coreservices.appleevents', 'com.apple.pasteboard.1']

// Apple's own libraries ignore TMPDIR: they write to this folder, under a random id. Other apps keep their files here too.
let shared
const sharedTmp = () => (shared ??= real(execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim()).replace(/\/$/, ''))
const uuidIn = (dir) => `(regex #"^${dir.replace(/[.+]/g, '\\$&')}/[.]?${'[0-9A-F]'.repeat(8)}-[0-9A-Za-z-]+$")`

const profile = (write, read) => `(version 1)(allow default)
(deny network*)(allow network* (local unix) (remote unix))
(deny file-write*)(allow file-write* ${write.map(q).join(' ')} (literal "/dev/null") (literal "/dev/dtracehelper") (literal "/dev/tty") ${uuidIn(sharedTmp())})
(deny file-read-data ${['/Users', '/Volumes', '/private/var/root', sharedTmp()].map(q).join(' ')})
(allow file-read-data ${[...write, ...read].map(q).join(' ')} ${uuidIn(sharedTmp())})
(deny mach-lookup ${SERVICES.map((s) => `(global-name ${JSON.stringify(s)})`).join(' ')})
(deny appleevent-send)(deny lsopen)`

/** The full path of a file in the job folder, or null if it is not there or a link is on the way: that could point at anything on this computer. */
export async function plainFile(dir, name) {
  const file = path.join(await realpath(dir), name)
  return (await realpath(file).catch(() => null)) === file && (await lstat(file)).isFile() ? file : null
}

/** Resolves with {code, stdout, stderr, timedOut} whatever the program does. `onLine` gets each line it prints. */
export async function confined({ dir, command, read = [], env = {}, timeoutMs = 60_000, signal, onLine }) {
  if (process.platform !== 'darwin') throw new Error('The sandbox needs macOS')
  // Its own short path: Chromium puts a socket here, and socket paths may not be longer than 104 characters
  const tmp = fs.realpathSync(fs.mkdtempSync('/private/tmp/cw-'))
  const program = command[0] === 'node' ? NODE : command[0]
  const args = ['-p', profile([real(dir), tmp], [path.dirname(path.dirname(NODE)), ...read.map(real)]), program, ...command.slice(1)]
  try {
    return await new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('stopped'))
      // A group of its own, so that stopping it also stops everything it started
      const child = spawn('/usr/bin/sandbox-exec', args, { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, MAC_CHROMIUM_TMPDIR: tmp, LANG: 'en_US.UTF-8', ...env } })
      let stdout = '', stderr = '', rest = '', timedOut = false
      const stop = () => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
      const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
      signal?.addEventListener('abort', stop, { once: true })
      child.stdout.setEncoding('utf8').on('data', (d) => {
        if (stdout.length < 200_000) stdout += d
        const lines = (rest + d).split('\n')
        rest = lines.pop().slice(-1000)
        if (onLine) lines.forEach(onLine)
      })
      child.stderr.setEncoding('utf8').on('data', (d) => { stderr = (stderr + d).slice(-4000) })
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); stop() }
      child.on('error', (e) => { done(); reject(e) })
      child.on('close', (code) => { done(); resolve({ code, stdout, stderr, timedOut }) })
    })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
