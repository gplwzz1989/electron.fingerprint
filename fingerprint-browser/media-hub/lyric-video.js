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

async function writeCaptionLayer (layer, durationMs, root, id, temporaryFiles) {
  if (!['bottom', 'left', 'right'].includes(layer?.position) || !Array.isArray(layer.frames) ||
      !layer.frames.length || layer.frames.length > 2001 || layer.frames[0]?.startMs !== 0) {
    throw new LyricVideoError('字幕排版数据无效，请重新打开制作页面。')
  }
  const horizontal = layer.position === 'bottom'
  const signature = Buffer.from('89504e470d0a1a0a', 'hex')
  const playlist = ['ffconcat version 1.0']
  let total = 0
  for (const [index, frame] of layer.frames.entries()) {
    const end = index + 1 < layer.frames.length ? layer.frames[index + 1]?.startMs : durationMs
    if (!Number.isSafeInteger(frame?.startMs) || !Number.isSafeInteger(end) || frame.startMs < 0 ||
        end <= frame.startMs || end > durationMs || !(frame.png instanceof Uint8Array) || frame.png.length < 33) {
      throw new LyricVideoError('字幕时间或图像无效。')
    }
    total += frame.png.length
    const png = Buffer.from(frame.png.buffer, frame.png.byteOffset, frame.png.byteLength)
    if (total > 64 * 1024 * 1024 || !signature.equals(png.subarray(0, 8)) ||
        png.toString('ascii', 12, 16) !== 'IHDR' || png.readUInt32BE(16) !== (horizontal ? 972 : 440) ||
        png.readUInt32BE(20) !== (horizontal ? 424 : 1728)) throw new LyricVideoError('字幕图像尺寸或大小无效。')
    const name = `lyric-${id}-${index}.png`
    const file = path.join(root, name)
    temporaryFiles.push(file)
    await writeFile(file, png, { flag: 'wx' })
    playlist.push(`file '${name}'`, `duration ${(end - frame.startMs) / 1000}`)
  }
  const manifest = path.join(root, `lyric-${id}.ffconcat`)
  temporaryFiles.push(manifest)
  await writeFile(manifest, playlist.join('\n') + '\n', { flag: 'wx' })
  return { manifest, x: layer.position === 'right' ? 586 : 54, y: horizontal ? 1400 : 96 }
}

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
      !Array.isArray(input.scenes) || !input.scenes.length || input.scenes.length > 32 ||
      input.scenes.at(-1)?.endMs !== input.durationMs) {
    throw new LyricVideoError('请选择有效的画面和不超过 30 分钟的音轨。')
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
  const imageInputs = [], pictureFilters = []
  let previousEnd = 0
  const framesAt = ms => Math.ceil(ms / 40)
  for (const [i, scene] of input.scenes.entries()) {
    if (!scene || scene.startMs !== previousEnd || !Number.isSafeInteger(scene.endMs) || scene.endMs <= previousEnd ||
        scene.endMs > input.durationMs || framesAt(scene.endMs) === framesAt(previousEnd)) {
      throw new LyricVideoError('分镜时间必须连续并覆盖整首歌曲。')
    }
    const image = await resolveAsset(scene.imagePath, 25 * 1024 * 1024)
    const format = imageFormats[path.extname(image).toLowerCase()]
    if (!format) throw new LyricVideoError('配图格式不受支持。')
    imageInputs.push('-threads', '1', '-protocol_whitelist', 'file', '-f', format, '-i', image)
    const frames = framesAt(scene.endMs) - framesAt(previousEnd)
    pictureFilters.push(`[${i}:v]trim=end_frame=1,scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,format=yuv420p,loop=loop=-1:size=1:start=0,settb=1/25,setpts=N,fps=25,trim=end_frame=${frames}[s${i}]`)
    previousEnd = scene.endMs
  }
  const audio = await resolveAsset(input.audioPath, 100 * 1024 * 1024)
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
  const temporaryFiles = []
  try {
    const layer = input.captionLayer ? await writeCaptionLayer(input.captionLayer, input.durationMs, root, id, temporaryFiles) : undefined
    if (!layer && input.captions.length) await writeFile(subtitlePath, subtitles, { flag: 'wx', encoding: 'utf8' })
    const audioIndex = input.scenes.length
    const tracks = input.scenes.map((_, i) => `[s${i}]`).join('')
    const graph = [...pictureFilters, `${tracks}concat=n=${audioIndex}:v=1:a=0[bg]`]
    if (layer) graph.push(`[bg][${audioIndex + 1}:v]overlay=x=${layer.x}:y=${layer.y}:eof_action=repeat[out]`)
    else if (input.captions.length) graph.push(`[bg]ass=${subtitleName}[out]`)
    const renderedUs = await new Promise((resolve, reject) => {
      const child = spawn(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-progress', 'pipe:1',
        ...imageInputs,
        '-protocol_whitelist', 'file', '-format_whitelist', audioFormats, '-i', audio,
        ...(layer ? ['-protocol_whitelist', 'file', '-format_whitelist', 'concat,png_pipe,image2', '-f', 'concat', '-safe', '1', '-i', layer.manifest] : []),
        '-filter_complex_threads', '2', '-filter_complex', graph.join(';'), '-map', layer || input.captions.length ? '[out]' : '[bg]',
        '-map', `${audioIndex}:a:0`, '-map_metadata', '-1', '-map_chapters', '-1',
        '-shortest', '-t', String(input.durationMs / 1000), '-r', '25',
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
    for (const file of temporaryFiles) await unlink(file).catch(() => {})
    await unlink(temporaryPath).catch(() => {})
    if (!input.captionLayer && input.captions.length) await unlink(subtitlePath).catch(() => {})
  }
}

module.exports = { renderLyricVideo, LyricVideoError }
