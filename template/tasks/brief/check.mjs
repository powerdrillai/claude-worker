// Runs inside the sandbox, with the job folder as the current folder
import fs from 'node:fs'

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')
const brief = read('out/brief.md')
const faults = []
if (!brief) faults.push('out/brief.md is missing.')
else {
  if (!/^# \S/.test(brief)) faults.push('out/brief.md must start with a title: "# ...".')
  // Chinese and Japanese have no spaces: count two characters as one word
  const words = brief.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{1,2}|[\p{L}\p{N}]+/gu)?.length ?? 0
  if (words > 400) faults.push(`out/brief.md has ${words} words. The limit is 350.`)
}
try { if (!JSON.parse(read('out/data.json')).title) throw new Error() } catch { faults.push('out/data.json must be JSON with a title.') }

if (faults.length) {
  console.log(faults.map((f) => `- ${f}`).join('\n'))
  process.exit(1)
}
