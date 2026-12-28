import { execFile } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import ffmpegPath from 'ffmpeg-static'

const run = promisify(execFile)
const root = new URL('../', import.meta.url).pathname
const jobs = [
  { source: 'approval-round10.webm', output: 'approval.gif', trim: 0.5 },
  { source: 'voice-round10.webm', output: 'voice.gif', trim: 0.4 },
]
if (!ffmpegPath) throw new Error('ffmpeg-static did not provide a binary for this platform')
for (const job of jobs) {
  const input = root + 'docs/showcase/.work/' + job.source
  const output = root + 'docs/showcase/' + job.output
  await run(ffmpegPath, [
    '-y', '-hide_banner', '-loglevel', 'error', '-ss', String(job.trim), '-i', input,
    '-filter_complex',
    '[0:v]fps=10,scale=720:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=256[p];[s1][p]paletteuse=dither=sierra2_4a',
    '-loop', '0', output,
  ])
  if ((await stat(output)).size === 0) throw new Error('Empty GIF: ' + output)
}
const manifestPath = root + 'docs/harness-media-manifest.json'
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
const gifPaths = new Set(jobs.map((job) => 'docs/showcase/' + job.output))
manifest.records = manifest.records.filter((record) => !gifPaths.has(record.path))
for (const job of jobs) {
  manifest.records.push({
    path: 'docs/showcase/' + job.output,
    scenario: 'optimized GIF from current-build video source',
    buildHash: manifest.buildHash,
    videoSource: 'docs/showcase/.work/' + job.source,
    trimSeconds: job.trim,
  })
}
await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
console.log('Rendered and registered ' + jobs.length + ' GIFs at build ' + manifest.buildHash)
