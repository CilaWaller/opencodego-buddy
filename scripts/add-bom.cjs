// 给 .ps1 加 UTF-8 BOM。
//
// Windows PowerShell 5.1（`powershell.exe`，Windows 自带的那个）读 .ps1 时，
// 没有 BOM 就按系统的 ANSI 代码页解析——中文机器上是 GBK。于是脚本里每一句
// 中文字符串都被拆成乱码，引号跟着错位，整份脚本解析失败：
//   "The string is missing the terminator: "."
//
// PowerShell 7（pwsh）默认按 UTF-8 读，没这个问题；但用户按 INSTALL.md 的
// 说明执行的是 `powershell -ExecutionPolicy Bypass -File`，走的是 5.1。
//
// BOM 是唯一可靠的标记：它让 5.1 和 7 都按 UTF-8 读，而 UTF-8 BOM 在
// JavaScript 里会被当成零宽字符剥离，所以对本插件的其它文件无副作用。
//
// 用法：node scripts/add-bom.cjs <file>
//
// 注意：编辑工具改过一次 .ps1 之后，BOM 会被剥掉，打包前必须重跑本脚本；
// test/install-manifest.test.js 会把这件事挡在发布前。
const fs = require('node:fs')

const target = process.argv[2]
if (!target) {
  console.error('usage: node scripts/add-bom.cjs <file.ps1>')
  process.exit(2)
}
const bytes = fs.readFileSync(target)
const BOM = Buffer.from([0xef, 0xbb, 0xbf])

if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
  console.log('already has a BOM:', target)
  process.exit(0)
}

// A BOM must not land in the middle of a UTF-8 sequence: only add it when
// the file really is UTF-8 (decodes cleanly and has no lone surrogates).
const text = bytes.toString('utf8')
if (Buffer.compare(Buffer.from(text, 'utf8'), bytes) !== 0) {
  console.error('not valid UTF-8:', target)
  process.exit(1)
}

fs.writeFileSync(target, Buffer.concat([BOM, bytes]))
console.log('BOM added:', target, `${bytes.length} -> ${bytes.length + 3} bytes`)