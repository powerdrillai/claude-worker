/** Where this computer is, so that an operator with several can find the right one. */
import os from 'node:os'

/** Its address in the local network. Addresses that VPN and proxy programs make up are of no use to find it. */
export function localAddress(interfaces = os.networkInterfaces()) {
  const all = Object.entries(interfaces).flatMap(([name, list]) => (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal && !/^(169\.254|198\.1[89])\./.test(a.address)).map((a) => ({ name, address: a.address })))
  return (all.find((a) => /^(en|eth|wl)/.test(a.name)) ?? all[0])?.address ?? null
}

/** Its address as the internet sees it, or null. Cloudflare tells it at the address of the R2 storage, so no other service hears of this computer. */
export async function publicAddress({ folder, endpoint }) {
  if (folder || !/^https:\/\/[^/]+\.r2\.cloudflarestorage\.com\/*$/.test(endpoint)) return null
  try {
    const r = await fetch(new URL('/cdn-cgi/trace', endpoint), { signal: AbortSignal.timeout(5000) })
    return r.ok ? /^ip=([0-9a-fA-F.:]{3,45})$/m.exec(await r.text())?.[1] ?? null : null
  } catch { return null }
}
