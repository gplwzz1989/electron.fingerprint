# Desktop Bridge 协议 v1

视频封面可选字段 `content.covers.vertical` 使用与主封面、横封面相同的素材结构和来源策略。客户端声明 `media-publish-vertical-cover-v1` 前必须逐项校验该字段，可信子进程初始化时显式设置 `inputCapabilities: ['video-vertical-cover-v1']`；该配置不由网页传入，也不能通过运行中的执行配置放宽。旧客户端未启用时，新包默认拒绝此角色并将能力标记为不支持。字段不携带平台实现，平台是否开放仍由能力包裁决。


小红书对外平台键统一为 `xiaohongshu`，私信与评论继续执行原主页协议接口。旧键 `xiaohongshuhome` 仅用于兼容历史账号、订阅与会话引用；保留原账号 ID。授权可传入 `authorizationEntry: home | creator`，主页登录后在同一隔离窗口进入创作者中心，按原小红书成功判据采集最终结果。两种入口均归属小红书账号。

本协议以接口、HTTP 和 JSON 约定互通，不要求业务服务使用 Node.js，不要求引用本项目代码。0.2.0 起基座只暴露通用 `desktopBridge`，业务应用自行封装自己的 SDK。所有异步方法返回 `{ok:true,...}` 或 `{ok:false,error:"中文说明"}`。

## 固定首页接口

发布验证不新增固定首页 JSAPI。能力包 0.4.39 的 `verifyPublication` 执行器和 `verifyBrowserPublication` 导出仅用于可信 Node 子进程与桌面主进程的私有通道，绑定活动 jobId、taskId 及当前能力版本；网页不能传入验证代码、能力包路径、原草稿参数或验证 Cookie。主进程只做加载与摘要校验，平台判据、原稿保护、浏览器动作和资源清理由能力包完成。自动验证不可用时保留既有人工恢复，SaaS 公开事件继续脱敏。

### 独立平台能力宿主

0.4.0 起客户端声明 `platform-runtime-v3`。仅固定首页可调用 `platformStatus()`、`startPlatformTask({task,scope,resourceId})`、`pollPlatformTask({id})` 和 `cancelPlatformTask({id})`。授权开始后，客户端按团队与环境标识查找本机已打开过的环境；新授权创建独立本机环境，重新授权和检测复用原环境会话。客户端从能力包读取平台入口和规则并执行登录、身份识别与会话采集。轮询通过 JSAPI 将采集结果返回网页；网页仅在客户端确认授权成功后才调用 SaaS 保存接口。取消、页面关闭或主文档导航会结束客户端任务，失败和取消不调用 SaaS 授权接口，也不写入服务端授权数据。

能力包由部署者安装到客户端资源目录的 `platform-runtime`，或通过客户端进程环境变量 `FP_PLATFORM_RUNTIME_DIR` 指定绝对路径。目录包含版本清单及 Platform、RPA 两个自包含单 JS 发布物；客户端核验版本、宿主协议和 SHA-256 后加载。该目录必须由受信任部署者维护，摘要用于检查完整性，不等同于发布者签名。网页不能指定目录、脚本地址或代码。客户端启动时先校验本机缓存，再通过部署配置 platformManifestUrl 检查后台发布版本；校验两个文件及接口后原子切换本地指针。运行任务保持原版本，更新失败保留旧版。发布源采用 HTTPS 与摘要校验，不将其描述为发布者数字签名。

| 方法 | 输入及用途 |
| --- | --- |
| `runtime()` | 返回平台、内核、环境、应用名称和协议版本 |
| `prepareLaunch({scope,resourceId})` | 创建六十秒内有效、绑定当前页面的加密请求 |
| `launchEncrypted({requestId,envelope,capabilities?,allowedOrigins?,background?,autoclose_time?})` | 主进程解密并验证配置，创建或恢复独立环境；`background: true` 时在后台静默运行且不在标签栏展示，仅此时 `autoclose_time`（秒）在页面加载完成后开始倒计时自动关闭 |
| `tabs()` / `selectTab(id)` / `closeTab(id)` | 查询及管理标签 |
| `navigate({id,url,action})` / `dashboard()` | 导航或回到固定首页 |
| `createTab(options)` | 创建可配置权限的系统网页标签（支持 `background` 与 `autoclose_time` 秒级加载后自动销毁） |
| `setTabCapabilities(options)` | 固定首页管理系统标签权限 |
| `requestLocalApi({path,method,body})` | 调用当前客户端本地接口，由主进程附加令牌 |
| `observeSession({tabId,origins,paths?,documentPaths?,storageKeys?,publicKey,operationId})` | 仅固定首页可创建十五分钟内有效的会话观察；来源必须为 HTTPS |
| `readSession({id,cursor?})` | 读取匹配响应、游标和存储字段名称，不返回 Cookie 或存储值 |
| `captureSession({id})` | 将来源白名单内的 Cookie 和字段白名单内的存储值加密，返回 RSA-OAEP-SHA256/AES-256-GCM 信封；平台任务确认真实身份后统一随机等待 3～5 秒，再重新读取会话，取消或关闭观察时终止采集 |
| `closeSession({id})` | 释放观察；仅创建观察的首页可以操作 |
| `updateStatus()` / `checkUpdates()` / `installUpdate()` | 更新状态、检查及经用户确认安装 |
| `onTabsChanged(callback)` / `onUpdateChanged(callback)` | 订阅状态，返回取消订阅函数 |
| `onMediaPublishEvent({listener})` | 固定首页接收标准发布 TaskEvent，返回取消监听函数；主进程发送前校验任务归属并脱敏，回调仅保留在网页端 |

`browserApi` 保留具名的原生环境、代理、动作和参数校验接口。基座不自动生成业务指纹；第三方可显式提供参数，或使用下述加密启动协议。原生桥接不向网页开放文件系统、任意 IPC 或私钥。

0.4.1 起平台状态额外声明 `session-document-v1`。能力包可配置 `documentPaths` 精确路径白名单，观察器仅在指定 HTTPS 来源和路径读取文档或文本响应（最大 2 MiB），不执行响应中的脚本。未配置时保持原有 JSON 观察与大小限制。

0.4.2 起声明 `session-account-info-v1`。微博与公众号的网络信号和身份解析由 Platform/RPA 动态能力处理；客户端继续提供现有的 `session-document-v1` 观察、同 Session 请求、会话读取和加密采集能力，不承载公众号专用流程。只有能力包返回真实 `platformUserId` 才加密采集会话，身份与重授权目标不一致时拒绝保存。


账号打开密文增加可选 `platformUserId`，保存会话时核对当前真实身份；平台会话更新提交 `platformKey`、完整 `identity`、`cookies` 与 `storage`，失败不标记同步成功。

## 加密启动

1. 首页调用 `prepareLaunch`，`scope` 是业务自行定义的不透明资源范围，`resourceId` 是范围内资源标识。
2. 返回 `{ok,requestId,protocol:"desktop-launch-v1",scope,resourceId,nonce,publicKey}`，公钥为 RSA-2048 SPKI PEM。私钥留在本机主进程。
3. 业务网页使用自己的认证、授权和 CSRF 流程将请求交给业务服务。服务端必须校验资源访问权限，不能仅凭该公钥授予业务权限。
4. 服务端生成或读取参数，随机生成 32 字节 AES 密钥和 12 字节 IV。按下列固定属性顺序序列化元数据作为 AES-256-GCM AAD：`{format:"desktop-launch-v1",scope,resourceId,nonce,expiresAt}`。`expiresAt` 为最多六十秒后的毫秒时间戳。
5. AES 明文为 UTF-8 JSON：`{id:resourceId,name,url,fingerprint,proxy?,tlsFingerprint?}`。指纹是内核已有参数契约，服务端负责生成自洽参数。
6. AES 密钥使用该次公钥执行 RSA-OAEP-SHA256 包装。返回元数据以及 Base64 字段 `iv`、`tag`（16 字节）、`ciphertext`、`wrappedKey`。
7. 网页将密文和 `requestId` 交给 `launchEncrypted`。基座验证调用方、原页面、范围、资源、时限和 GCM 认证，且每个请求只可消费一次。

不同首页来源及资源范围会映射到不同本机环境，避免同名资源复用会话。标签状态的 `externalReference` 包含 `origin/scope/resourceId`，业务应用可自行映射展示；基座不解释它们的业务含义。

0.4.0 起新授权额外按 `authorizationOperationId` 隔离本机目录，不复用所选模板环境的登录态，也不清理模板环境数据。平台入口由客户端能力包读取；客户端在授权页面完成采集后保存本机操作标识，账号后续打开时可按环境与操作标识复用匹配目录。重新授权及检测使用原环境的本机会话。固定首页不再为授权调用 SaaS 环境启动接口。

## 图文发布 JSAPI

能力包 `0.4.44` 在既有 dynamic 任务中开放头条号微头条。images 仍为标准数组，实际能力声明 minItems=0 时可为空；网页按能力校验，客户端只执行已有数组与来源安全校验。平台草稿使用 destination=draft 及 toutiaohao.dynamic-draft 引用，正式作品使用官方 thread_id。按需图片读取属于包内部运行机制，不增加网页文件接口或客户端平台逻辑；桌面集成及移动端 SDK 检查不等同于真实账号和页面验收。

能力包 `0.4.42` 新增 `ArticlePlatformKey=bilibili`，复用 `media-publish/1`、`media-publish-options/1` 和现有文章素材通道。辅助查询以 `contentType=article` 传递；草稿使用 `destination=draft` 与 `bilibili.article-draft` 引用，正式作品使用官方 aid。桌面只同步类型、透传参数并执行通用文件安全校验，不实现文章分类、定时或平台请求逻辑。

客户端自 0.4.4 起保持下列方法名和单对象参数，支持 `contentType:'video'`，通用来源校验逐项检查 video 与主/横封面，并返回 `media-publish-video-input-v1` 承载标志；旧客户端缺少此标志时网页明确提示升级。URL 仍须属于固定首页来源且不能带自定义头/业务 Cookie，网页不能提交 file/bytes。`mediaProgress`、`processingStatus` 仅按白名单转发，平台实现由独立 Node 包提供。当前交付 0.4.5 同时修复执行子进程初始化失败后切换有效版本的等待，签名不变。完整协议及开发验收见[六平台视频发布协议与计划](../docs/六平台视频发布能力边界接口协议与开发计划.md)。

功能包就绪后，`runtime().capabilities` 包含 `media-publish-v1` 与 `media-publish-options-v1`。以下接口仅固定首页可调用，所有调用均为单对象参数，沿用标准成功或中文失败信封。

| 方法 | 用途 |
| --- | --- |
| `mediaPublishCapabilities({contentType?,platformKey?,context?})` | 返回包内能力、clientId、当前包与更新状态 |
| `submitMediaPublish({protocol:'client-media/1',requestId,items:[{dispatchId,task}]})` | 接收 SaaS 服务端组装的完整 `PublishTaskV1`，转交包的 submitPublish |
| `generateDoubao({requestId,envelope,kind,prompt,stream?,ratio?})` | 固定首页使用账户启动接口签发的一次性加密信封调用豆包创作。桌面解封后仅向独立能力进程传入豆包 Cookie；`stream: true` 时通过 `onDoubaoEvent(listener)` 推送生成事件，最终仍返回完整结果。生图可传画面比例 `ratio`。 |
| `importWordDocument({bytes})` | 仅固定首页向已校验的 Node 能力进程提交用户选择的 `.docx` 字节（上限 30 MB）。客户端不接受任意路径；包内解析正文及图片，不需要平台 Cookie 或网络。 |
| `readDoubaoArticle({requestId,envelope,artifactId})` | 固定首页复用账号加密信封读取既有写作附件。独立能力包完成授权、Word 导出和解析；返回 `complete:true` 的全文、HTML 与嵌入图片，不重新创作。 |
| `deleteDoubaoConversation({requestId,envelope,conversationId})` | 固定首页使用新的一次性加密信封，删除本次创作刚新建的豆包会话。桌面仅向独立能力进程传入豆包 Cookie 和单个会话编号，能力包按官方接口删除（`delete_all` 恒为 false），不触碰历史会话。信封一次性消费，需重新走 `prepareLaunch` 与账户启动接口获取。 |
| `onDoubaoEvent(listener)` | 监听固定首页豆包流式生成事件，返回取消监听函数。 |
| `readDoubaoMedia({url})` | 客户端校验豆包媒体 CDN 来源后读取图片或音乐字节，供页面通过 Blob 下载到本地。 |
| `readDoubaoImage({url})` | 固定首页读取豆包生成图片，桌面校验 CDN 来源及媒体类型，并限制为 20 MB。SaaS 通过既有发布素材接口保存。 |
| `renderLyricVideo({audioPath,durationMs,scenes,captions})` | 仅固定首页可调用，运行时声明 `media-lyric-video-v1`。传入已登记为本机可读、位于素材目录的音轨与配图，时间单位为毫秒。`scenes` 中每项为 `{imagePath,startMs,endMs}`，整个画面轨从零连续覆盖音轨。声明 `media-lyric-storyboard-v1` 的客户端支持 1 至 32 段，每段至少占一个视频帧；旧客户端接收一段。每条字幕使用 `{text,startMs,endMs}`。成功返回本机路径、预览地址、文件摘要和视频元数据，供 SaaS 登记素材。 |
| `renderLyricVideo` 的可选参数 `captionLayer` | 运行时声明 `media-lyric-style-v1` 时，固定首页可传入 `{position,frames:[{startMs,png}]}`。字幕帧从零毫秒开始严格递增，空档使用透明帧。底部横排使用 972×424 像素，左右竖排使用 440×1728 像素，距对应画面边缘 5%。客户端校验时间、PNG 尺寸和总字节数后合成。省略此参数时沿用文字字幕协议。 |
| `queryMediaPublishOptions(input)` | 转交标准辅助查询，context 由 SaaS 服务端按权限提供 |
| `readMediaPublish({jobIds?,taskIds?,afterSequence?})` | 按已登记的调用来源与任务映射补读快照和事件，至少提供一种标识 |
| `cancelMediaPublish({jobId,reason?})` | 转交原执行任务的取消请求 |
| `resumeMediaPublish({jobId,action,challengeId?,response?,context?})` | 继续人工验证或核对原任务结果 |
| `onMediaPublishEvent({listener})` | Push 标准 TaskEvent，返回取消监听函数 |

SaaS Web 将用户配置提交业务服务端。服务端校验用户、账号和素材权限，读取正式账号的 Cookie、localStorage、媒体号信息与网络配置，按核心 DTO 组装任务后返回 Web。Web 在内存中经 JSAPI 转交，客户端直接提交包执行。客户端按固定首页与 task/job 归属过滤事件，Web 收到后提交 SaaS 保存。任务事件、业务快照和日志均排除凭据。

客户端从部署配置 `mediaPlatformManifestUrl` 检查独立 `media-platform-node-release/1` 清单，校验最低 Node、版本、字节数和 SHA-256。功能包在独立完整 Node 进程加载，实例共用包内调度。更新等待旧实例任务排空与 dispose，异常时保留已校验版本。持久化状态由包加密保存并恢复原任务，刷新补读与恢复沿用原 taskId/jobId。

开发时可用 `FP_MEDIA_PLATFORM_RUNTIME_DIR` 指定已构建种子目录，正式打包提供 `resources/media-platform-node`。后台上传同次构建的 CJS 与清单，Node 包内版本与清单版本一致。同版本内容保持固定。旧授权和 RPA 继续使用各自清单。

## 信任与版本

固定首页由打包配置绑定；加号网页即使访问同一地址也不自动提权。系统标签按来源和能力授权，关闭即撤销。第三方持有效本地令牌可调用 HTTP 自动化接口；页面获得桥接权限与持有 HTTP 令牌是两条独立路径。

不兼容协议升级必须使用新的协议版本。业务服务与基座各自测试自己的实现，联调只验证公开消息，不共享实现文件或依赖包。端到端验收需要同时提供两个独立发布物，不能用源码交叉导入作为运行前提。

## 会话采集信封

授权会话采集由客户端内的 Platform/RPA 与主进程完成：主进程临时生成 RSA 密钥，观察器用公钥加密会话，主进程在本地解密并校验操作标识，再通过 `pollPlatformTask()` 将身份、Cookie、存储、平台描述及能力版本作为单次 JSAPI 结果返回固定首页。网页不在取消或登录失败时发送授权请求；只有客户端返回 `outcome: "valid"` 后，网页才通过 SaaS 业务 API 提交一次保存请求。服务端在该请求内重新校验用户权限、团队、环境、账号身份、会话结构及重复绑定，并在同一事务中写入 `auth_accounts` 与账号摘要。此链不创建授权任务或临时会话记录。客户端不解释团队权限或调用业务保存接口。完整契约见[客户端授权重构](../docs/客户端授权重构.md)。

重新授权标签通过 `onAuthSaved` 回传手动采集结果时，额外携带 `operationId`、`outcome` 和 `platform`。固定首页校验事件与待处理操作的团队、平台和原账号一致，然后用同一操作标识和原账号修订号提交正式授权结果。自动采集和手动保存共用这次提交，只有服务端确认后关闭标签并提示成功。用户主动关闭仍在核验的标签时，异步任务返回 `status: "cancelled"`，旧版轮询接口返回 `done: true, cancelled: true`，固定首页静默清理待处理任务。

抖音新授权与重新授权要求宿主提供 `session-publish-credentials-v1`。宿主在官方身份核验成功后打开能力包声明的凭据采集页，从加载完成起最多等待 10 秒。成功结果携带同一来源的完整发布凭据，超时结果不会提交会话。

## 加密启动中的可选会话恢复

支持此功能的基座在 `desktopBridge.capabilities` 返回 `session-restore-v1`。业务网页应先检查该能力，再调用已有 `prepareLaunch` / `launchEncrypted`；不提供明文凭据导入桥接。

服务端密文明文可增加 `session:{format:"desktop-session-v1",origins,cookies,storage,version?}`。`origins` 是完整 HTTPS 来源数组；Cookie 使用 Electron 字段，必须属于来源范围；`storage` 按来源映射字符串键值，禁止跨来源混写。当前不支持带 `partitionKey` 的分区 Cookie，遇到时拒绝恢复，不降级为普通 Cookie。

恢复仅发生在目标环境首次访问之前；Cookie 属性保留 `hostOnly/path/httpOnly/secure/sameSite/expirationDate`。写入范围依原始 `domain` 是否带前导点决定：无点时写为 host-only，有点时作为 Domain Cookie 保留，与 desktop 项目一致；不能单独用 `hostOnly` 字段扩大域范围。页面存储使用隔离世界的预导航脚本，每个来源只恢复一次，随后清理脚本及本次建立的调试连接；网站后续更新的令牌不会被导航覆盖。

服务端可同时提供 `localSessionSource:{resourceId,operationId}`，仅指向同来源、同作用域的授权采集环境。基座核对该环境持久化的本机采集任务标识；完全匹配时直接复用原数据目录，不导入云端会话。记录缺失或任务不匹配时回退到云端恢复。标识只能来自已确认保存的授权任务，不作为业务权限凭据。

Cookie 写入采用逐条尽力恢复，单条失败只记录不含 Cookie 值的拒绝代码，不撤销成功项或中止账号页面。页面存储恢复完成后记录本次版本，避免下一次打开再次覆盖网站更新的登录态。

`version` 可为正整数或不超过160字符的非空字符串。资源独立数据目录保存不含凭据的成功导入版本标记；同版本已完整导入则沿用磁盘会话，不再覆盖。数字旧版本被拒绝，不同字符串版本按不透明版本标识处理。无版本时按显式恢复请求执行。已有运行中标签禁止带会话重新导入，业务网页可直接选择已有标签；普通无会话启动行为不变。成功启动返回 `tabId`。
