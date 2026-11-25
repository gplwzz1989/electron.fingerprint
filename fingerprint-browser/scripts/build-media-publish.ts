const fs: typeof import('node:fs') = require('node:fs')
const path: typeof import('node:path') = require('node:path')
const { stripTypeScriptTypes }: typeof import('node:module') = require('node:module')

// 将应用层 TS 编译为现有客户端可直接加载的固定 JS 文件。
class MediaPublishBuilder {
  run(): void {
    const root = path.resolve(__dirname, '..')
    for (const [source, output] of [['runtime.ts', 'media-publish-runtime.js'], ['worker.ts', 'media-publish-worker.js'], ['packages.ts', 'media-publish-packages.js'], ['host.ts', 'media-publish-host.js'], ['chatgpt-image-browser.ts', 'media-publish-chatgpt-browser.js']]) {
      const text = fs.readFileSync(path.join(root, 'src', 'media-publish', source), 'utf8')
      const compiled = ('// 由 scripts/build-media-publish.ts 从 TypeScript 源码生成。\n' + stripTypeScriptTypes(text, { mode: 'strip' }).replace(/[ \t]+$/gm, '')).replace(/\n+$/, '\n')
      const destination = path.join(root, output)
      if (!fs.existsSync(destination) || fs.readFileSync(destination, 'utf8') !== compiled) fs.writeFileSync(destination, compiled, 'utf8')
    }
  }
}

new MediaPublishBuilder().run()
