import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { MANIFEST_PORT } from '../lib/plugin/env.js'
import {
  normalizeUpstream,
  parsePort,
  validatePort,
  validateProxy,
  validateUpstream,
} from '../lib/plugin/settings.js'

test('manifest port follows the provider base URL', () => {
  const manifest = JSON.parse(readFileSync('plugin.json', 'utf8'))
  const expected = Number(new URL(manifest.contributes.providers[0].baseUrl).port)
  assert.equal(MANIFEST_PORT, expected)
})

test('proxy validation accepts loopback forms and direct', () => {
  assert.equal(validateProxy(''), null)
  assert.equal(validateProxy('direct'), null)
  assert.equal(validateProxy('http://127.0.0.1:7890'), null)
  assert.equal(validateProxy('https://user:pass@proxy.local:8443'), null)
  assert.equal(validateProxy('socks5://127.0.0.1:1080'), null)
  assert.equal(validateProxy('socks5h://127.0.0.1:1080'), null)
  assert.equal(validateProxy('socks5h://127.0.0.1:1080,direct'), null)
})

test('proxy validation rejects unknown schemes and junk', () => {
  assert.match(validateProxy('ftp://127.0.0.1:21'), /无法识别/)
  assert.match(validateProxy('127.0.0.1:7890'), /无法识别/)
  assert.match(validateProxy('http://'), /无法识别/)
})

test('port parsing accepts 1024-65535 integers only', () => {
  assert.equal(parsePort('8787'), 8787)
  assert.equal(parsePort(1024), 1024)
  assert.equal(parsePort('65535'), 65535)
  assert.equal(parsePort('80'), null)
  assert.equal(parsePort('70000'), null)
  assert.equal(parsePort('8787.5'), null)
  assert.equal(parsePort('abc'), null)
  assert.match(validatePort('0'), /1024/)
  assert.equal(validatePort('9000'), null)
})

test('upstream validation normalises trailing slashes', () => {
  assert.equal(validateUpstream('https://opencode.ai/inference/v1'), null)
  assert.equal(validateUpstream('http://127.0.0.1:9000/v1'), null)
  assert.equal(normalizeUpstream('https://opencode.ai/inference/v1///'), 'https://opencode.ai/inference/v1')
  assert.match(validateUpstream(''), /不能为空/)
  assert.match(validateUpstream('ftp://opencode.ai'), /http/)
  assert.match(validateUpstream('opencode.ai'), /http/)
})
