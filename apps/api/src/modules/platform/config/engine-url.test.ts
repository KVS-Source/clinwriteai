// An added AI engine's address (Admin Panel -> AI engine -> Add engine): the server sends it the company's documents,
// so a company's engine must be a public https address — never this server's own network. The worker's copy
// (apps/worker/src/jobs/engine-url.ts) must behave the same.

import { describe, expect, it } from 'vitest'
import * as api from './engine-url.js'
import * as worker from '../../../../../worker/src/jobs/engine-url.js'

const publicDns = async () => ['104.18.2.3']
const privateDns = async () => ['10.1.2.3']

describe.each([['api', api], ['worker', worker]] as const)('engine address (%s copy)', (_name, m) => {
  it('isPrivateAddress: loopback, private, link-local (cloud metadata), carrier NAT and IPv6 local are not public', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.4.1', '172.31.255.255', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'not-an-ip']) {
      expect(m.isPrivateAddress(ip), ip).toBe(true)
    }
    for (const ip of ['8.8.8.8', '104.18.2.3', '172.32.0.1', '2606:4700::1111']) expect(m.isPrivateAddress(ip), ip).toBe(false)
  })

  it('a company’s engine: https on a public address, tidied (no trailing slash)', async () => {
    expect(await m.checkEngineUrl(' https://api.mistral.ai/v1/ ', { allowPrivate: false, resolve: publicDns })).toEqual({ url: 'https://api.mistral.ai/v1' })
  })

  it('a company’s engine on this server’s network is refused, by name or by address', async () => {
    for (const url of ['https://localhost:11434/v1', 'https://llm.internal/v1', 'https://10.0.0.5/v1', 'https://[::1]/v1', 'https://169.254.169.254/latest']) {
      expect(await m.checkEngineUrl(url, { allowPrivate: false, resolve: publicDns }), url).toEqual({ problem: expect.stringMatching(/public internet/) })
    }
    // A public-looking name that points inside (DNS rebinding) is refused too.
    expect(await m.checkEngineUrl('https://llm.example.com/v1', { allowPrivate: false, resolve: privateDns })).toEqual({ problem: expect.stringMatching(/public internet/) })
  })

  it('refuses http for a company, a key in the address, a query, an unknown name, and text that is no address', async () => {
    expect(await m.checkEngineUrl('http://llm.example.com/v1', { allowPrivate: false, resolve: publicDns })).toEqual({ problem: expect.stringMatching(/https/) })
    expect(await m.checkEngineUrl('https://user:sk-123@llm.example.com/v1', { allowPrivate: false, resolve: publicDns })).toEqual({ problem: expect.stringMatching(/API key field/) })
    expect(await m.checkEngineUrl('https://llm.example.com/v1?key=1', { allowPrivate: false, resolve: publicDns })).toEqual({ problem: expect.stringMatching(/query/) })
    expect(await m.checkEngineUrl('https://nowhere.example/v1', { allowPrivate: false, resolve: async () => { throw new Error('ENOTFOUND') } })).toEqual({ problem: expect.stringMatching(/could not be found/) })
    expect(await m.checkEngineUrl('mistral', { allowPrivate: false })).toEqual({ problem: expect.stringMatching(/full web address/) })
    expect(await m.checkEngineUrl('ftp://llm.example.com', { allowPrivate: true })).toEqual({ problem: expect.stringMatching(/https/) })
  })

  it('the platform’s own engine may be self-hosted on its network, over http', async () => {
    expect(await m.checkEngineUrl('http://localhost:11434/v1', { allowPrivate: true })).toEqual({ url: 'http://localhost:11434/v1' })
    expect(await m.checkEngineUrl('http://10.0.0.5:8000/v1/', { allowPrivate: true })).toEqual({ url: 'http://10.0.0.5:8000/v1' })
  })
})
