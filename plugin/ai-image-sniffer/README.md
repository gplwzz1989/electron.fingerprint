# AI 生图嗅探与 SaaS 同步助手 (AI Image Sniffer & Sync Plugin)

本项目为客户端内置官方插件，存放于根目录 `plugin/ai-image-sniffer`。

## 1. 定位与背景
本插件专为指纹浏览器环境中的 AI 图文创作者与新媒体运营者打造，解决当前创作者在各个 AI 大模型网页版（如 Midjourney、ChatGPT / DALL-E、豆包、即梦、通义万相、FLUX、LiblibAI 等）生成图片后，需繁琐手动右键保存、重命名、记录提示词，再切换到 SaaS 素材中心逐张上传的断层痛点。

插件直接无缝集成在指纹环境 Session 中：
1. **自动感知与智能嗅探**：实时监听网页中由大模型渲染生成的最新高清图片，自动去重与过滤 UI 小图标；
2. **元数据关联提取**：抓取生成该图片的 Prompt 提示词、反向提示词、模型名、分辨率及生成时间；
3. **双通道输出**：
   - **本地一键打包下载**：以规范命名（平台-提示词摘要-时间戳.png）批量打包 ZIP 下载；
   - **一键推送 SaaS 素材库**：直接调用 SaaS 素材库同步 API，将图片与结构化 Prompt 元数据入库，供用户在后续“六平台图文发布 / 视频创作 / 文章配图”中直接选用。

---

## 2. 覆盖的 AI 大模型网页版平台

| 平台名称 | 核心域名/形态 | 嗅探与原图策略 | Prompt 提取策略 |
| :--- | :--- | :--- | :--- |
| **ChatGPT / DALL-E 3** | `chatgpt.com`, `oaistatic.com` | 监听生成响应中的 `oaidalleapiprodscus` 或 WebP/PNG 高清原图 | 关联上文 Prompt 气泡与 GPT 回复中的 revised prompt |
| **Midjourney (Web/Discord)** | `midjourney.com`, `discord.com` | 解析 CDN 大图 URL（去除压缩尺寸参数，获取无损 2048x 原图） | 提取作业信息栏中的 Prompt 与 Job ID、Seed、Aspect Ratio |
| **豆包 AI (Doubao)** | `doubao.com` | 监听 TOS / CDN 生成图，提取无压缩版图片 | 抓取对应生成卡片的正向提示词与预设画风参数 |
| **即梦 (Dreamina)** | `jimeng.jianying.com` | 监听工作流生成的画廊图片，提取高清原图流 | 提取侧边参数面板的 Prompt、比例（1:1、3:4 等）及模型版本 |
| **通义万相 / 千问** | `tongyi.aliyun.com` | 监听万相文生图 / 涂鸦作画的原图 OSS 链接 | 解析用户输入框及历史记录中的生图提示词 |
| **智谱清言 (CogView)** | `chatglm.cn` | 监听 CogView-3 / CogView-4 生成的大图 | 关联会话气泡中的绘画描述词 |
| **Kimi 智能助手** | `kimi.moonshot.cn` | 监听助手输出卡片中的内嵌生成图 | 提取提示词正文与图片说明 |
| **LiblibAI (哩布哩布)** | `liblib.art` | 解析生成任务列表中的 WebP/PNG 原图 | 提取完整工作流参数、Checkpoint 模型、LoRA 权重与种子 |
| **FLUX / ComfyUI / SD** | `fal.ai`, `replicate.com`, WebUI | 监听 Canvas 导出或动态生成结果元素 | 解析工作流 JSON 或 Prompt 输入框文本 |

---

## 3. 安全零痕迹规范（严格遵守客户端安全铁律）
- **绝不暴露私有 JSAPI**：Content Script 运行于 Chromium 隔离世界（Isolated World），不污染主页面的 `window` 对象，杜绝风控 SDK（如各大安全防护 SDK）遍历属性时出现 Diff 异常。
- **DOM 隐蔽通信**：悬浮交互胶囊采用 Closed Shadow DOM 封装样式与结构，不影响宿主页面的 CSS，不产生全局样式冲突。
- **纯粹数据流**：与插件后台及客户端通信仅传递提取出的安全文本（URL、Prompt、尺寸、平台标识），不包含任何客户端指纹底层信息。

---

## 4. 与 SaaS 素材中心的交互协议
插件将捕获的图片打包为同步载荷，通过后台向 SaaS 发送数据请求：

```json
{
  "source": "plugin_ai_sniffer",
  "platform": "doubao",
  "folderId": "default_ai_workspace",
  "items": [
    {
      "url": "https://p3-tos.byteimg.com/.../orig.png",
      "thumbnailUrl": "https://p3-tos.byteimg.com/.../thumb.webp",
      "width": 1024,
      "height": 1024,
      "prompt": "赛博朋克风格未来城市，霓虹灯光，雨夜反光，8k高清细节",
      "negativePrompt": "低画质，模糊，畸变",
      "model": "Doubao-Image-Pro",
      "aspectRatio": "1:1",
      "createdAt": 1732190000000
    }
  ],
  "autoTag": true
}
```

SaaS 服务端接收后自动：
1. 校验会话与团队素材配额；
2. 将图片转存至云端/本地素材持久化目录，生成永久资产 URL；
3. 在素材库中建立索引，将 `prompt`、`platform`、`model` 作为可搜索的标签与元数据；
4. 创作者在 SaaS 的图文编辑器或发布中心中即可直接调用这批素材！
