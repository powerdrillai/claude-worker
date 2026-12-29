/** Runs the worker as a launchd agent: it starts at login, and again if it dies. One service for each settings folder. */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ConfigError, loadConfig, ROOT } from './config.mjs'

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** How long launchd lets the worker finish before it kills it */
const EXIT_SECONDS = 45
const pause = (seconds) => spawnSync('/bin/sleep', [String(seconds)])

export function service(home, action) {
  if (process.platform !== 'darwin') throw new ConfigError('The service needs macOS. Elsewhere, start "claude-worker run" with your own service manager.')
  const name = path.basename(home).replace(/[^A-Za-z0-9-]+/g, '-')
  const label = `com.claude-worker.${name}`
  const plist = path.join(os.homedir(), 'Library/LaunchAgents', `${label}.plist`)
  const file = path.join(os.homedir(), 'Library/Logs', `claude-worker-${name}.log`)
  const domain = `gui/${process.getuid()}`
  const ctl = (...a) => spawnSync('/bin/launchctl', a, { encoding: 'utf8' })
  const loaded = () => ctl('print', `${domain}/${label}`).status === 0
  // bootout returns before the worker has ended. Until then the service still counts as loaded, and a start would be lost.
  const stop = () => {
    ctl('bootout', `${domain}/${label}`)
    for (let i = 0; loaded(); i++) {
      if (i === EXIT_SECONDS + 10) throw new ConfigError(`${label} did not stop`)
      pause(1)
    }
  }
  const start = () => {
    // After a stop, launchd needs a moment before it takes the same name again
    for (let i = 0; i < 40; i++) {
      if (loaded()) return ctl('kickstart', `${domain}/${label}`)
      const r = ctl('bootstrap', domain, plist)
      if (r.status === 0) return
      if (i === 39) throw new ConfigError(`launchd did not take it: ${r.stderr.trim()}`)
      pause(1)
    }
  }
  const actions = {
    install() {
      const config = loadConfig(home)
      if (fs.existsSync(plist) && !fs.readFileSync(plist, 'utf8').includes(`<string>${xml(home)}</string>`)) throw new ConfigError(`${label} already belongs to another folder. Give this folder another name.`)
      const claude = execFileSync('/usr/bin/which', [config.claude.command], { encoding: 'utf8' }).trim()
      const paths = [...new Set([path.dirname(process.execPath), path.dirname(claude), ...process.env.PATH.split(':').filter((p) => /^\/(opt\/homebrew|usr\/local)\//.test(p)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])]
      fs.mkdirSync(path.dirname(plist), { recursive: true })
      const program = [process.execPath, path.join(ROOT, 'bin/claude-worker.mjs'), 'run', '--home', home]
      fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${program.map((p) => `<string>${xml(p)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(paths.join(':'))}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>${EXIT_SECONDS}</integer>
  <key>StandardOutPath</key><string>${xml(file)}</string>
  <key>StandardErrorPath</key><string>${xml(file)}</string>
</dict></plist>
`)
      stop()
      start()
      console.log(`Installed ${label}\nLog: ${file}`)
    },
    start() {
      if (!fs.existsSync(plist)) return actions.install()
      start()
      console.log('Started')
    },
    stop() {
      stop()
      console.log('Stopped. Running jobs go back to the queue. It starts again at the next login; use uninstall to prevent that.')
    },
    restart() {
      stop()
      start()
      console.log('Restarted')
    },
    status() {
      const r = ctl('print', `${domain}/${label}`)
      console.log(r.status ? 'Not running' : r.stdout.split('\n').filter((l) => /^\t(state|pid|last exit code) =/.test(l)).map((l) => l.trim()).join('\n'))
      if (fs.existsSync(file)) console.log(spawnSync('/usr/bin/tail', ['-n', '10', file], { encoding: 'utf8' }).stdout)
    },
    uninstall() {
      stop()
      fs.rmSync(plist, { force: true })
      console.log('Uninstalled')
    },
  }
  if (!Object.hasOwn(actions, action ?? '')) throw new ConfigError(`service needs one of: ${Object.keys(actions).join(', ')}`)
  actions[action]()
}
