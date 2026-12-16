// Model weights stay out of source control. Only this explicit command fetches them.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { link, mkdir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

const url = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin'
const digest = '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe'
const dir = resolve(process.env.SERVICECAT_DATA || '.data', 'models')
const path = join(dir, 'ggml-base.bin')

async function verify(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (hash.digest('hex') !== digest) throw new Error('Whisper 权重 SHA256 校验失败，请检查文件来源和完整性。')
}

await mkdir(dir, { recursive: true, mode: 0o700 })
if (existsSync(path)) await verify(path)
else {
  const download = join(dir, randomUUID() + '.partial')
  try {
    console.log('正在获取 Whisper 多语种 base 权重，约 148 MB')
    execFileSync(
      'curl',
      [
        '--fail',
        '--location',
        '--proto',
        '=https',
        '--retry',
        '2',
        '--connect-timeout',
        '20',
        '--progress-bar',
        '--output',
        download,
        url,
      ],
      { stdio: 'inherit' },
    )
    await verify(download)
    await link(download, path)
  } finally {
    if (existsSync(download)) await unlink(download)
  }
}
console.log('Whisper 权重校验通过 · ' + path)
