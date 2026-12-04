/**
 * Build the installable `.zip` for AiCode.
 *
 * The host rejects any archive path containing a backslash, and Windows'
 * `Compress-Archive` writes `dist\main.cjs`-style entries, so the archive is
 * written here directly: forward-slash names, deflate, no directory entries.
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const ROOT_FILES = ['plugin.json', 'package.json', 'package-lock.json', 'README.md', 'LICENSE']
const ROOT_DIRS = ['dist', 'schemas', 'icons']

/**
 * The icon is also stored as base64 so the repository can be bootstrapped
 * through text-only upload paths (some MCP clients mangle binary files).
 */
const ICON_PNG = path.join('icons', 'icon.png')
const ICON_B64 = `${ICON_PNG}.base64`

function ensureIcon() {
  if (fs.existsSync(ICON_PNG) || !fs.existsSync(ICON_B64)) return
  fs.writeFileSync(ICON_PNG, Buffer.from(fs.readFileSync(ICON_B64, 'utf8').trim(), 'base64'))
}

const LIMITS = {
  zipBytes: 16 * 1024 * 1024,
  files: 512,
  fileBytes: 4 * 1024 * 1024,
  totalBytes: 32 * 1024 * 1024,
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let value = i
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1
    table[i] = value >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xFFFFFFFF
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8)
  return (crc ^ 0xFFFFFFFF) >>> 0
}

function walk(dir, prefix, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const name = `${prefix}/${entry.name}`
    if (entry.isDirectory()) walk(full, name, out)
    else if (entry.isFile() && !entry.name.endsWith('.base64')) out.push({ name, data: fs.readFileSync(full) })
  }
}

function dosStamp(date) {
  const year = Math.max(1980, date.getFullYear())
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, day }
}

const manifest = JSON.parse(fs.readFileSync('plugin.json', 'utf8'))
const output = `${manifest.id}_${manifest.version}.zip`

ensureIcon()

const files = []
for (const name of ROOT_FILES) {
  if (fs.existsSync(name)) files.push({ name, data: fs.readFileSync(name) })
}
for (const dir of ROOT_DIRS) {
  if (fs.existsSync(dir)) walk(dir, dir, files)
}

for (const file of files) {
  if (path.isAbsolute(file.name) || file.name.includes('..') || file.name.includes('\\')) {
    throw new Error(`不安全的包内路径：${file.name}`)
  }
}

const { time, day } = dosStamp(new Date())
const local = []
const central = []
let offset = 0

for (const file of files) {
  const name = Buffer.from(file.name, 'utf8')
  const compressed = zlib.deflateRawSync(file.data, { level: 9 })
  const crc = crc32(file.data)

  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034B50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(0x0800, 6) // UTF-8 names
  header.writeUInt16LE(8, 8) // deflate
  header.writeUInt16LE(time, 10)
  header.writeUInt16LE(day, 12)
  header.writeUInt32LE(crc, 14)
  header.writeUInt32LE(compressed.length, 18)
  header.writeUInt32LE(file.data.length, 22)
  header.writeUInt16LE(name.length, 26)
  header.writeUInt16LE(0, 28)
  local.push(header, name, compressed)

  const entry = Buffer.alloc(46)
  entry.writeUInt32LE(0x02014B50, 0)
  entry.writeUInt16LE(0x0314, 4) // made by: unix, zip 2.0
  entry.writeUInt16LE(20, 6)
  entry.writeUInt16LE(0x0800, 8)
  entry.writeUInt16LE(8, 10)
  entry.writeUInt16LE(time, 12)
  entry.writeUInt16LE(day, 14)
  entry.writeUInt32LE(crc, 16)
  entry.writeUInt32LE(compressed.length, 20)
  entry.writeUInt32LE(file.data.length, 24)
  entry.writeUInt16LE(name.length, 28)
  entry.writeUInt16LE(0, 30)
  entry.writeUInt16LE(0, 32)
  entry.writeUInt16LE(0, 34)
  entry.writeUInt16LE(0, 36)
  entry.writeUInt32LE((0o100644 << 16) >>> 0, 38)
  entry.writeUInt32LE(offset, 42)
  central.push(entry, name)

  offset += header.length + name.length + compressed.length
}

const centralBuffer = Buffer.concat(central)
const end = Buffer.alloc(22)
end.writeUInt32LE(0x06054B50, 0)
end.writeUInt16LE(0, 4)
end.writeUInt16LE(0, 6)
end.writeUInt16LE(files.length, 8)
end.writeUInt16LE(files.length, 10)
end.writeUInt32LE(centralBuffer.length, 12)
end.writeUInt32LE(offset, 16)
end.writeUInt16LE(0, 20)

const archive = Buffer.concat([...local, centralBuffer, end])
fs.writeFileSync(output, archive)

const totalBytes = files.reduce((sum, file) => sum + file.data.length, 0)
const largest = files.reduce((max, file) => Math.max(max, file.data.length), 0)
console.log(`${output}  ${(archive.length / 1024).toFixed(0)} KiB  files=${files.length}  raw=${(totalBytes / 1024).toFixed(0)} KiB  max=${(largest / 1024).toFixed(0)} KiB`)

const problems = []
if (archive.length > LIMITS.zipBytes) problems.push('压缩包超过 16 MiB')
if (files.length > LIMITS.files) problems.push('文件数超过 512')
if (largest > LIMITS.fileBytes) problems.push('存在超过 4 MiB 的单文件')
if (totalBytes > LIMITS.totalBytes) problems.push('解压后超过 32 MiB')
if (!files.some((file) => file.name === 'plugin.json')) problems.push('包根缺少 plugin.json')
if (!files.some((file) => file.name === manifest.runtime.entry)) problems.push('清单引用的入口不存在')
if (problems.length) {
  console.error(`打包失败：${problems.join('；')}`)
  process.exit(1)
}
