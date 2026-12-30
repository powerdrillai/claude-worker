import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localAddress, publicAddress } from '../src/address.mjs'

const v4 = (address, internal = false) => ({ family: 'IPv4', address, internal })

test('the local address is the one of the network card, not of a VPN', () => {
  assert.equal(localAddress({ lo0: [v4('127.0.0.1', true)], utun3: [v4('10.8.0.2')], utun9: [v4('198.18.0.1')], en0: [{ family: 'IPv6', address: 'fe80::1', internal: false }, v4('192.168.1.7')] }), '192.168.1.7')
  assert.equal(localAddress({ lo0: [v4('127.0.0.1', true)], en0: [v4('169.254.3.4')], utun9: [v4('198.18.0.1')] }), null)
})

test('the public address is asked for at R2 only, and a failure is no trouble', async (t) => {
  const asked = []
  let answer = async () => new Response('fl=1\nip=203.0.113.9\nts=2\n')
  t.mock.method(globalThis, 'fetch', (url) => { asked.push(String(url)); return answer() })
  const r2 = { folder: '', endpoint: 'https://abc.r2.cloudflarestorage.com' }
  assert.equal(await publicAddress(r2), '203.0.113.9')
  assert.equal(await publicAddress({ folder: '', endpoint: 'https://s3.example.com' }), null)
  assert.equal(await publicAddress({ folder: 'files', endpoint: '' }), null)
  assert.deepEqual(asked, ['https://abc.r2.cloudflarestorage.com/cdn-cgi/trace'])
  answer = async () => { throw new Error('offline') }
  assert.equal(await publicAddress(r2), null)
  answer = async () => new Response('<html>ip=<script></html>')
  assert.equal(await publicAddress(r2), null)
})
