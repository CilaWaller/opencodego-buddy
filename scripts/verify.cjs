// 发布前校验：包内容、字节一致性、编码、安装行为、PII。
//
// 用法：node scripts/verify.cjs [zip 路径]
//   默认 <仓库上级>/_archives/opencodego-buddy-<version>.zip（version 读 package.json）
//
// 与 node --test 的分工：测试守的是源码不漂移，本脚本守的是**打出来的包真的能装**。
// 1.10.1 的事故正在后者——包内容全对，安装脚本却不拷 usage-ledger.js。所以除了
// 「包里有什么」，这里还解包出 INSTALL-Windows.ps1 并按它的拷贝名单算一遍覆盖率。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')

const repo = path.resolve(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
const zip = path.resolve(process.argv[2] || path.join(repo, '..', '_archives', `opencodego-buddy-${pkg.version}.zip`))
const staging = path.join(os.tmpdir(), `opencodego-buddy-verify-${pkg.version}`)

let failures = 0
const check = (ok, label, detail = '') => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

if (!fs.existsSync(zip)) {
  console.error(`zip not found: ${zip}`)
  process.exit(2)
}

// ── unpack ──────────────────────────────────────────────────────────────
fs.rmSync(staging, { recursive: true, force: true })
fs.mkdirSync(staging, { recursive: true })
execFileSync('powershell', ['-NoProfile', '-Command', `
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::ExtractToDirectory('${zip.replace(/\//g, '\\')}', '${staging.replace(/\//g, '\\')}')
`], { stdio: 'inherit' })

const root = path.join(staging, 'opencodego-buddy')
check(fs.existsSync(root), 'the archive has a single root folder', path.basename(root))

// ── 1. every manifest file is present ───────────────────────────────────
const pkgPacked = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
console.log('\n[1] package.json files vs package contents')
for (const pattern of pkgPacked.files) {
  if (pattern.includes('*')) {
    const dir = path.join(root, path.dirname(pattern))
    const ext = pattern.slice(pattern.lastIndexOf('/') + 1).replace('*', '')
    const hits = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(ext)) : []
    check(hits.length > 0, `files[] ${pattern}`, `${hits.length} file(s)`)
  } else {
    check(fs.existsSync(path.join(root, pattern)), `files[] ${pattern}`)
  }
}
for (const extra of ['package.json', 'INSTALL-Windows.ps1', 'INSTALL.md', 'LICENSE']) {
  check(fs.existsSync(path.join(root, extra)), extra)
}

// ── 2. the installer actually copies what the host imports ──────────────
// 这是 1.10.1 事故的直接复现点：包里有 usage-ledger.js，$files 里没有。
// 只验「包里有」不够，必须按安装脚本的拷贝名单算覆盖率。
console.log('\n[2] the installer copies every runtime import')
const installer = fs.readFileSync(path.join(root, 'INSTALL-Windows.ps1'), 'utf8').replace(/^\uFEFF/, '')
const bom = fs.readFileSync(path.join(root, 'INSTALL-Windows.ps1')).subarray(0, 3)
check(bom[0] === 0xef && bom[1] === 0xbb && bom[2] === 0xbf, 'the installer has a UTF-8 BOM')
check(!/v\d+\.\d+\.\d+/.test(installer), 'the installer hardcodes no version')

function psArray(name) {
  const pattern = name === 'files'
    ? /\$files = @\(([^)]*)\)\s*\|/s
    : new RegExp(`\\$${name} = @\\(([^)]*)\\)`, 's')
  const match = installer.match(pattern)
  return match ? new Set([...match[1].matchAll(/'([^']*)'/g)].map((m) => m[1])) : new Set()
}
const copied = psArray('files')
const required = psArray('required')
for (const source of ['index.js', 'nvidia.js', 'typert.host.js', 'client.js', 'usage-ledger.js']) {
  const body = fs.readFileSync(path.join(root, source), 'utf8').replace(/^\uFEFF/, '')
  const imports = [...body.matchAll(/from\s+'\.\/([^']+)'/g)].map((m) => m[1])
  for (const imported of imports) {
    check(copied.has(imported), `the installer copies ${imported}`, `imported by ${source}`)
    check(required.has(imported), `the installer requires ${imported}`)
  }
}
check(copied.has('LICENSE'), 'the installer copies LICENSE')

// ── 3. byte-identical to the repo ───────────────────────────────────────
console.log('\n[3] package bytes match the repo')
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const mismatched = []
for (const file of pkgPacked.files.flatMap((pattern) => (pattern.includes('*')
  ? fs.readdirSync(path.join(repo, path.dirname(pattern))).filter((n) => n.endsWith(pattern.slice(pattern.lastIndexOf('/') + 1).replace('*', ''))).map((n) => path.join(path.dirname(pattern), n))
  : (fs.statSync(path.join(repo, pattern)).isDirectory()
    ? fs.readdirSync(path.join(repo, pattern)).map((n) => path.join(pattern, n))
    : [pattern])))) {
  const a = path.join(repo, file)
  const b = path.join(root, file)
  if (!fs.existsSync(b)) { mismatched.push(`${file} (absent)`); continue }
  if (sha(a) !== sha(b)) mismatched.push(file)
}
check(mismatched.length === 0, 'every packed file is byte-identical to the repo', mismatched.join(', '))

// ── 4. encoding: Chinese must survive the round trip ────────────────────
console.log('\n[4] encoding')
const zh = JSON.parse(fs.readFileSync(path.join(root, 'locale/zh.json'), 'utf8'))
check(zh.meta.description.includes('日志') && zh.meta.description.includes('用量'),
  'locale/zh.json keeps its Chinese text', zh.meta.description.slice(0, 24))
const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
check(client.includes('用量') && client.includes('一键探活'), 'client.js keeps its Chinese strings')
const det = fs.readFileSync(path.join(root, 'docs/DETAIL.md'), 'utf8')
check(det.includes('用量页') && det.includes('柱状图'), 'docs/DETAIL.md keeps its Chinese text')
const yml = fs.readFileSync(path.join(root, 'awesome-entry.yml'), 'utf8')
check(yml.includes('探活') && yml.includes('用量'), 'awesome-entry.yml keeps its Chinese text')
for (const file of ['locale/zh.json', 'client.js', 'docs/DETAIL.md', 'awesome-entry.yml', 'docs/CHANGELOG.md']) {
  check(!fs.readFileSync(path.join(root, file), 'utf8').includes('\uFFFD'), `${file} has no replacement characters`)
}

// ── 5. awesome-entry.yml parses and has no colon trap ───────────────────
console.log('\n[5] awesome-entry.yml')
// 冒号陷阱：`en: 'text with: colon'` 里未被引号包住的冒号+空格会被解析成嵌套 key，
// 整段描述散掉。CI 的 validate job 只认远端字节，所以这里按行做结构检查。
const yamlLoad = (() => {
  try { return require('js-yaml').load } catch { /* not installed — fall back below */ }
  return null
})()
const entry = yamlLoad ? yamlLoad(yml) : null
if (entry) {
  check(entry.name === 'CilaWaller/opencodego-buddy', 'name', String(entry.name))
  check(entry.url === 'https://github.com/CilaWaller/opencodego-buddy', 'url', String(entry.url))
  check(typeof entry.description?.en === 'string' && entry.description.en.length > 80, 'en description')
  check(typeof entry.description?.zh === 'string' && entry.description.zh.length > 40, 'zh description')
} else {
  console.log('  ..  js-yaml unavailable — structural check only')
  for (const line of yml.split('\n')) {
    const m = line.match(/^(\s*)([a-z]+):\s*(.*)$/)
    if (!m) continue
    check(m[3] === '' || m[3].startsWith("'") || m[3].startsWith('"'),
      `value is quoted: ${m[2]}`, m[3].slice(0, 24))
  }
  check(yml.includes("name: 'CilaWaller/opencodego-buddy'") || yml.includes('name: CilaWaller/opencodego-buddy'), 'name line')
}

// ── 6. the version agrees everywhere ────────────────────────────────────
console.log('\n[6] version')
check(pkgPacked.version === pkg.version, 'package.json version matches the repo', pkgPacked.version)
const changelogTop = fs.readFileSync(path.join(root, 'docs/CHANGELOG.md'), 'utf8').match(/^## (\d+\.\d+\.\d+)/m)
check(changelogTop?.[1] === pkg.version, 'the changelog leads with the shipped version', String(changelogTop?.[1]))
check(pkgPacked.files.includes('usage-ledger.js') && fs.existsSync(path.join(root, 'usage-ledger.js')),
  'the ledger module is packed')

// ── 7. PII scan ─────────────────────────────────────────────────────────
console.log('\n[7] personal data scan')
const patterns = [
  [/\b(?:nvapi|sk|gho|ghp|github_pat)_[A-Za-z0-9_-]{12,}/, 'an API-key-shaped token'],
  [/\bBearer\s+[A-Za-z0-9._-]{20,}/, 'a bearer header'],
  [/yj043037/, 'the workspace OpenWrt password'],
  [/\b1234\b/, 'the workspace V100 password'],
  [/BIT_FD/, 'the local user name'],
  [/\b[A-Za-z]:\\?Users?\\[^\s'"]+/i, 'an absolute home path'],
  [/[\w.+-]+@[\w-]+\.[\w.]+/, 'an email address'],
]
// The owner name is legitimate in exactly two places: the listing metadata
// (which names the repository) and the LICENSE copyright line. Anywhere else
// it would be a stray personal detail.
const OWNER_ALLOWED = new Set(['awesome-entry.yml', 'LICENSE'])
const textFiles = []
const walk = (dir) => {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name)
    if (item.isDirectory()) walk(full)
    else if (!/\.(png|ico|jpg|svg|zip)$/.test(item.name)) textFiles.push(full)
  }
}
walk(root)
const pii = []
for (const file of textFiles) {
  const text = fs.readFileSync(file, 'utf8')
  for (const [re, label] of patterns) {
    if (re.test(text)) pii.push(`${path.relative(root, file)}: ${label}`)
  }
  const rel = path.relative(root, file).replace(/[/\\]/g, '/')
  if (!OWNER_ALLOWED.has(rel) && /CilaWaller/i.test(text)) pii.push(`${rel}: the repository owner`)
}
check(pii.length === 0, `no personal data in ${textFiles.length} text files`, pii.join('; '))

fs.rmSync(staging, { recursive: true, force: true })
console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`)
process.exit(failures === 0 ? 0 : 1)