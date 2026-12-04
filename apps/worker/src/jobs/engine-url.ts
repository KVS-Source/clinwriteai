// The web address of an AI engine an IT admin adds (Admin Panel -> AI engine -> Add engine). The server calls it with
// the company's documents, so a company's address must be a public https address: never this server's own network
// (localhost, 10.x, 192.168.x, the cloud metadata address 169.254.169.254 …), which an outsider could otherwise reach
// through ClinWriteAI. The platform's IT admin may also add an engine on the platform's own network (a self-hosted
// model, e.g. Ollama or vLLM), over http.
//
// Checked when the engine is added, and again before every call (the name could point elsewhere by then).
// Worker copy of apps/api/src/modules/platform/config/engine-url.ts (the worker can't import the API); keep the two the same.

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export interface EngineUrlOptions {
  /** The platform's own engines may be on its own network, over http. */
  allowPrivate: boolean
  /** Tests replace the DNS lookup. */
  resolve?: (host: string) => Promise<string[]>
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map(a => a.address)

function ipv4Private(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number)
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)          // carrier-grade NAT
    || (a === 169 && b === 254)                    // link-local, cloud metadata
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))       // benchmarking
    || a >= 224                                    // multicast, reserved
}

/** Loopback, private, link-local or otherwise not a public internet address. */
export function isPrivateAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(v) === 4) return ipv4Private(v)
  if (isIP(v) !== 6) return true                    // not an address at all: refuse
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return ipv4Private(mapped[1]!)
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v)
}

/** The address, tidied (no trailing slash), or the reason it can't be used. */
export async function checkEngineUrl(raw: string, opts: EngineUrlOptions): Promise<{ url: string } | { problem: string }> {
  let u: URL
  try { u = new URL(raw.trim()) } catch { return { problem: 'Enter the engine’s full web address, starting with https://.' } }
  if (u.protocol !== 'https:' && !(opts.allowPrivate && u.protocol === 'http:')) {
    return { problem: 'The engine’s address must start with https://.' }
  }
  if (u.username || u.password) return { problem: 'Put the key in the API key field, not in the address.' }
  if (u.search || u.hash) return { problem: 'The address must not have a query (?…) or a fragment (#…).' }
  const url = `${u.origin}${u.pathname.replace(/\/+$/, '')}`
  if (opts.allowPrivate) return { url }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    return { problem: 'A company’s engine must be on the public internet, not on a local or internal address.' }
  }
  let addresses: string[]
  try {
    addresses = isIP(host) ? [host] : await (opts.resolve ?? defaultResolve)(host)
  } catch {
    return { problem: `The address ${host} could not be found.` }
  }
  if (addresses.length === 0) return { problem: `The address ${host} could not be found.` }
  if (addresses.some(isPrivateAddress)) {
    return { problem: 'A company’s engine must be on the public internet, not on a local or internal address.' }
  }
  return { url }
}
