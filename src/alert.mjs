/** Tells the team in a chat group. The same title goes out at most once an hour, and a failed send never stops the work. */
const BODY = {
  feishu: (text) => ({ msg_type: 'text', content: { text } }),
  dingtalk: (text) => ({ msgtype: 'text', text: { content: text } }),
  slack: (text) => ({ text }),
}

/** Feishu and DingTalk answer 200 even when they refuse a message. */
function refusal(answer) {
  try {
    const a = JSON.parse(answer)
    return a.code || a.errcode || 0
  } catch { return 0 }
}

export function openAlerts(config, log) {
  const sent = new Map()
  return async function alert(title, body = '') {
    log(`ALERT ${title}: ${body}`)
    if (!config.alerts || Date.now() - (sent.get(title) || 0) < 3_600_000) return
    sent.set(title, Date.now())
    const text = `[claude-worker ${config.name}] ${title}\n${body}`.slice(0, 1500)
    try {
      const res = await fetch(config.alerts.url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(BODY[config.alerts.format](text)), signal: AbortSignal.timeout(15_000),
      })
      const answer = await res.text()
      if (!res.ok || refusal(answer)) log(`the alert was not accepted: ${res.status} ${answer.slice(0, 200)}`)
    } catch (e) {
      log(`the alert could not be sent: ${e.message}`)
    }
  }
}
