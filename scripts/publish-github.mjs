#!/usr/bin/env node
/**
 * Publish this plugin to GitHub in one shot.
 *
 * Why not the GitHub MCP: its file tools take text only (a binary icon would be
 * mangled), every file has to be escaped into the tool call, and it has no
 * release tool. This script talks to the REST API directly: blobs (base64)
 * handle binaries, one commit uploads the whole tree, and an optional release
 * carries the installable zip.
 *
 * Usage:
 *   $env:GITHUB_TOKEN = "ghp_..."      # classic PAT with repo + workflow
 *   node scripts/publish-github.mjs
 *
 * Optional:
 *   GITHUB_OWNER     default: the token's login
 *   GITHUB_REPO      default: second segment of plugin.json id
 *   GITHUB_BRANCH    default: main
 *   PUBLISH_RELEASE  set to 0 to skip the release
 *   DRY_RUN          set to 1 to only list files
 */

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const API = 'https://api.github.com'
const SKIP_DIRS = new Set(['node_modules', 'lib', 'dist', '.git', '.ocg', '._upstream', 'logs'])
const SKIP_FILES = new Set(['namsizIcon.png', 'icons/icon.png.base64'])

const manifest = JSON.parse(fs.readFileSync('plugin.json', 'utf8'))
const version = manifest.version
const zipFile = `${manifest.id}_${manifest.version}.zip`

function collect(dir, prefix, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const name = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collect(full, name, out)
      continue
    }
    if (!entry.isFile()) continue
    if (SKIP_FILES.has(name)) continue
    if (/\.zip$|\.log$/i.test(entry.name)) continue
    out.push({ path: name, data: fs.readFileSync(full) })
  }
}

const files = []
collect('.', '', files)

if (process.env.DRY_RUN === '1') {
  for (const file of files) console.log(`${String(file.data.length).padStart(8)}  ${file.path}`)
  console.log(`\n${files.length} files, ${(files.reduce((sum, f) => sum + f.data.length, 0) / 1024).toFixed(0)} KiB`)
  process.exit(0)
}

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
if (!token) {
  console.error('缺少 GITHUB_TOKEN / GH_TOKEN（classic PAT，勾选 repo 与 workflow）')
  process.exit(1)
}

const headers = {
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'user-agent': 'opencode-gateway-publisher',
  'x-github-api-version': '2022-11-28',
}

async function request(method, url, body, extraHeaders = {}) {
  const res = await fetch(url.startsWith('http') ? url : `${API}${url}`, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`${method} ${url} -> ${res.status}\n${text.slice(0, 800)}`)
  }
  return text ? JSON.parse(text) : null
}

async function getOrNull(url) {
  const res = await fetch(`${API}${url}`, { headers })
  if (res.status === 404) return null
  const text = await res.text()
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}\n${text.slice(0, 800)}`)
  return text ? JSON.parse(text) : null
}

const me = await request('GET', '/user')
const owner = process.env.GITHUB_OWNER || me.login
const repo = process.env.GITHUB_REPO || manifest.id.split('.')[1]
const branch = process.env.GITHUB_BRANCH || 'main'

console.log(`target: ${owner}/${repo} (${branch})`)

const existing = await getOrNull(`/repos/${owner}/${repo}`)
if (!existing) {
  await request('POST', '/user/repos', {
    name: repo,
    description: 'AiCode plugin: local OpenAI-compatible gateway for OpenCode free-tier models',
    private: false,
  })
  console.log('repo created')
} else {
  console.log('repo exists')
}

const ref = await getOrNull(`/repos/${owner}/${repo}/git/ref/heads/${branch}`)
const parentSha = ref?.object?.sha ?? null

const tree = []
for (const file of files) {
  const blob = await request('POST', `/repos/${owner}/${repo}/git/blobs`, {
    content: file.data.toString('base64'),
    encoding: 'base64',
  })
  tree.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha })
}
console.log(`blobs: ${tree.length}`)

const treeResult = await request('POST', `/repos/${owner}/${repo}/git/trees`, { tree })
const commit = await request('POST', `/repos/${owner}/${repo}/git/commits`, {
  message: `release: ${version}`,
  tree: treeResult.sha,
  ...(parentSha ? { parents: [parentSha] } : {}),
})

if (parentSha) {
  await request('PATCH', `/repos/${owner}/${repo}/git/refs/heads/${branch}`, { sha: commit.sha, force: true })
} else {
  await request('POST', `/repos/${owner}/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha })
}
console.log(`commit: ${commit.sha}`)

if (process.env.PUBLISH_RELEASE !== '0') {
  if (!fs.existsSync(zipFile)) {
    console.warn(`release skipped: ${zipFile} not found (run npm run package)`)
  } else {
    const tag = `v${version}`
    let release = await getOrNull(`/repos/${owner}/${repo}/releases/tags/${tag}`)
    if (!release) {
      release = await request('POST', `/repos/${owner}/${repo}/releases`, {
        tag_name: tag,
        name: tag,
        generate_release_notes: true,
      })
      console.log(`release created: ${tag}`)
    }
    const assetName = path.basename(zipFile)
    const old = (release.assets || []).find((asset) => asset.name === assetName)
    if (old) await request('DELETE', `/repos/${owner}/${repo}/releases/assets/${old.id}`)
    const data = fs.readFileSync(zipFile)
    const upload = await fetch(
      `https://uploads.github.com/repos/${owner}/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(assetName)}`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/zip', 'content-length': String(data.length) },
        body: data,
      },
    )
    if (!upload.ok) throw new Error(`asset upload -> ${upload.status}\n${(await upload.text()).slice(0, 800)}`)
    console.log(`asset uploaded: ${assetName} (${(data.length / 1024).toFixed(0)} KiB)`)
  }
}

console.log(`\nhttps://github.com/${owner}/${repo}`)
if (process.env.PUBLISH_RELEASE !== '0') console.log(`https://github.com/${owner}/${repo}/releases/tag/v${version}`)
