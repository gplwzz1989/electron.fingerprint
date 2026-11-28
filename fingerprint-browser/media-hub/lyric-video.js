'use strict'

const { spawn } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { createReadStream } = require('node:fs')
const { lstat, realpath, rename, unlink, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { ensureFfmpegBinary } = require('./ffmpeg-provider')

const width = 1080
const height = 1920
const maxDurationMs = 30 * 60 * 1000
const font = process.platform === 'win32' ? 'Microsoft YaHei' : process.platform === 'darwin' ? 'PingFang SC' : 'Noto Sans CJK SC'
const imageFormats = { '.png': 'png_pipe', '.jpg': 'jpeg_pipe', '.jpeg': 'jpeg_pipe', '.webp': 'webp_pipe', '.gif': 'gif' }
const audioFormats = 'mov,mp3,aac,wav,ogg,matroska,webm,flac'

class LyricVideoError extends Error {}

function assTime (ms) {
  const total = Math.round(ms / 10)
  return [Math.floor(total / 360000), Math.floor(total / 6000) % 60, Math.floor(total / 100) % 60]
    .map((part, index) => index ? String(part).padStart(2, '0') : part).join(':') + '.' + String(total % 100).padStart(2, '0')
}

function createSubtitles (captions, durationMs) {
  if (!Array.isArray(captions) || captions.length > 1000) throw new LyricVideoError('歌词时间轴无效。')
  const events = []
  for (const cue of captions) {
    if (!Number.isSafeInteger(cue?.startMs) || !Number.isSafeInteger(cue?.endMs) || cue.startMs < 0 ||
        cue.endMs <= cue.startMs || typeof cue.text !== 'string' || !cue.text.trim() || cue.text.length > 500) {
      throw new LyricVideoError('歌词时间轴无效。')
    }
    const endMs = Math.min(cue.endMs, durationMs)
    if (assTime(cue.startMs) === assTime(endMs) || cue.startMs >= endMs) continue
    // 以纯文本写入 ASS 字段，避免歌词里的大括号、反斜杠被解释为样式命令。
    const text = cue.text.replace(/[{}\\]/g, value => ({ '{': '｛', '}': '｝', '\\': '＼' })[value])
      .replace(/[\x00-\x1f]/g, ' ').trim()
    if (text) events.push(`Dialogue: 0,${assTime(cue.startMs)},${assTime(endMs)},Lyrics,,0,0,0,,${text}`)
  }
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Lyrics,${font},56,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,2,84,84,192,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`
}

async function renderLyricVideo ({ input, directory, appRoot, userDataDir, isAllowed, signal }) {
  if (!Number.isSafeInteger(input?.durationMs) || input.durationMs <= 0 || input.durationMs > maxDurationMs ||
      !Array.isArray(input.scenes) || input.scenes.length !== 1 ||
      input.scenes[0]?.startMs !== 0 || input.scenes[0].endMs !== input.durationMs) {
    throw new LyricVideoError('请选择一张配图和不超过 30 分钟的有效音轨。')
  }
  const root = await realpath(directory)
  const resolveAsset = async (filePath, maxSize) => {
    if (typeof filePath !== 'string' || !isAllowed(filePath) || path.relative(directory, path.dirname(filePath)) !== '') {
      throw new LyricVideoError('请先在当前设备保存音轨和配图。')
    }
    const info = await lstat(filePath)
    const actual = await realpath(filePath)
    if (!info.isFile() || path.dirname(actual) !== root || !info.size || info.size > maxSize) {
      throw new LyricVideoError('音轨或配图文件无效。')
    }
    return actual
  }
  const image = await resolveAsset(input.scenes[0].imagePath, 25 * 1024 * 1024)
  const audio = await resolveAsset(input.audioPath, 100 * 1024 * 1024)
  const imageFormat = imageFormats[path.extname(image).toLowerCase()]
  if (!imageFormat) throw new LyricVideoError('配图格式不受支持。')
  const subtitles = createSubtitles(input.captions, input.durationMs)
  const ffmpeg = await ensureFfmpegBinary({ appRoot, userDataDir })
  if (!ffmpeg) throw new LyricVideoError('无法准备视频导出组件，请检查网络后重试。')
  signal.throwIfAborted()
  const id = randomUUID()
  const subtitleName = `.lyric-${id}.ass`
  const temporaryName = `.lyric-${id}.part.mp4`
  const subtitlePath = path.join(root, subtitleName)
  const temporaryPath = path.join(root, temporaryName)
  const localPath = path.join(root, `${id}.mp4`)
  try {
    if (input.captions.length) await writeFile(subtitlePath, subtitles, { flag: 'wx', encoding: 'utf8' })
    const filter = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,tpad=stop_mode=clone:stop_duration=${input.durationMs / 1000}` +
      (input.captions.length ? `,ass=${subtitleName}` : '')
    const renderedUs = await new Promise((resolve, reject) => {
      const child = spawn(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-progress', 'pipe:1',
        '-protocol_whitelist', 'file', '-f', imageFormat, '-i', image,
        '-protocol_whitelist', 'file', '-format_whitelist', audioFormats, '-i', audio,
        '-map', '0:v:0', '-map', '1:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
        '-vf', filter, '-shortest', '-t', String(input.durationMs / 1000), '-r', '25',
        '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-n', temporaryName
      ], { cwd: root, windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe'] })
      let tail = '', lastUs = 0, errorTail = ''
      let spawnError
      child.stdout.setEncoding('utf8').on('data', chunk => {
        const lines = (tail + chunk).split('\n')
        tail = lines.pop()
        for (const line of lines) {
          const match = /^out_time_us=(\d+)/.exec(line)
          if (match) lastUs = Number(match[1])
        }
      })
      child.stderr.setEncoding('utf8').on('data', chunk => { errorTail = (errorTail + chunk).slice(-800) })
      child.on('error', error => { spawnError = error })
      child.on('close', code => {
        if (spawnError) reject(spawnError)
        else if (code === 0 && lastUs > 0) resolve(lastUs)
        else {
          console.warn('[歌词视频导出]', code, errorTail)
          reject(new LyricVideoError('视频编码失败，请检查音轨、配图和客户端视频组件。'))
        }
      })
    })
    signal.throwIfAborted()
    const info = await lstat(temporaryPath)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(temporaryPath)) hash.update(chunk)
    signal.throwIfAborted()
    await rename(temporaryPath, localPath)
    return {
      id, localPath, mimeType: 'video/mp4', width, height, byteLength: info.size,
      sha256: hash.digest('hex'), durationMs: Math.round(renderedUs / 1000),
      container: 'mp4', videoCodec: 'h264', audioCodec: 'aac'
    }
  } finally {
    await unlink(temporaryPath).catch(() => {})
    if (input.captions.length) await unlink(subtitlePath).catch(() => {})
  }
}

module.exports = { renderLyricVideo, LyricVideoError }
