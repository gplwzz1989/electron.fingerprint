// media-platform-api/1 公共类型发布物，随能力协议版本同步。
// 独立 Node 发布核心的公共数据契约；业务标识和客户端引用由接入层管理。

export type ArticlePlatformKey = 'bilibili' | 'douyin' | 'weibo' | 'wechat' | 'toutiaohao' | 'baijiahao' | 'zhihu' | 'qiehao' | 'souhuhao' | 'wangyihao';
export type PlatformKey = 'douyin' | 'shipinhao' | 'kuaishou' | 'xiaohongshu' | 'weibo' | 'wechat' | 'bilibili' | ArticlePlatformKey;
export type ContentType = 'dynamic' | 'article' | 'video';
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface PlatformCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  hostOnly?: boolean;
  sameSite?: 'strict' | 'lax' | 'none';
  expiresAt?: number;
}
export interface PlatformSession {
  cookies: PlatformCookie[];
  storage?: Record<string, Record<string, string>>;
}
export interface PlatformContext {
  session: PlatformSession;
  expectedUserId?: string;
  isolationKey?: string;
  network?: {
    proxy?: { url: string; username?: string; password?: string };
    userAgent?: string;
    timeoutMs?: number;
  };
}
export type MediaSource =
  | { kind: 'file'; path: string }
  | { kind: 'url'; url: string; headers?: Record<string, string> }
  | { kind: 'bytes'; data: Uint8Array };
export interface ImageInput {
  mediaId: string;
  source: MediaSource;
  sha256?: string;
  mimeType?: string;
  byteLength?: number;
  width?: number;
  height?: number;
}
export interface OptionRef {
  range?: { start: number; end: number };
  platformKey: PlatformKey;
  resource: string;
  id: string;
  label: string;
  schemaVersion: string;
  data?: JsonObject;
  expiresAt?: number;
  platformUserId?: string;
}
export interface DynamicContent {
  title?: string;
  text: string;
  images: ImageInput[];
  coverMediaId?: string;
  topics?: OptionRef[];
  music?: OptionRef;
  location?: OptionRef;
}
export interface DynamicPublishTaskV1 {
  protocol: 'media-publish/1';
  taskId: string;
  idempotencyKey?: string;
  platformKey: PlatformKey;
  contentType: 'dynamic';
  context: PlatformContext & { expectedUserId: string };
  content: DynamicContent;
  options?: {
    visibility?: 'public' | 'private' | 'friends';
    comments?: 'platform-default' | 'enabled' | 'disabled';
  };
  platformOptions?: { schemaVersion: string; values: JsonObject };
  requires?: string[];
  metadata?: JsonObject;
}

export interface VideoInput extends Omit<ImageInput, 'width' | 'height'> {
  width?: number;
  height?: number;
  durationMs?: number;
}
export interface VideoContent {
  title?: string;
  text: string;
  video: VideoInput;
  covers: { primary: ImageInput; horizontal?: ImageInput; vertical?: ImageInput };
  tags?: string[];
  topics?: OptionRef[];
  music?: OptionRef;
  location?: OptionRef;
}
export interface VideoPublishTaskV1 extends Omit<DynamicPublishTaskV1, 'platformKey' | 'contentType' | 'content'> {
  platformKey: PlatformKey;
  contentType: 'video';
  content: VideoContent;
}
export interface ArticleContent {
  title: string;
  content: string;
  summary?: string;
  covers?: {
    type: 'auto' | 'none' | 'single' | 'three';
    images: ImageInput[];
  };
  tags?: string[];
  columnId?: string;
  original?: boolean;
}
export interface ArticlePublishTaskV1 extends Omit<DynamicPublishTaskV1, 'platformKey' | 'contentType' | 'content'> {
  platformKey: ArticlePlatformKey;
  contentType: 'article';
  content: ArticleContent;
}
export type PublishTaskV1 = DynamicPublishTaskV1 | VideoPublishTaskV1 | ArticlePublishTaskV1;

export interface MediaError {
  code: string;
  message: string;
  retryable: boolean;
  details?: { field?: string; capability?: string };
}
export type Reply<T> = { ok: true; data: T } | { ok: false; error: MediaError };
export type ExecutionState = 'queued' | 'running' | 'waiting-user' | 'reconciling'
  | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export interface PublishReceipt {
  destination?: 'published' | 'draft';
  submission: 'accepted' | 'rejected' | 'unknown' | 'not-submitted';
  contentId?: string;
  references?: Array<{ kind: 'content' | 'draft' | 'submission' | 'media' | 'correlation'; id: string; idType: string }>;
  completion?: 'complete' | 'partial';
  warnings?: Array<{ code: string; message: string; field?: string }>;
  url?: string;
  auditStatus: 'unknown' | 'pending' | 'approved' | 'rejected';
  platformCode?: string;
  processingStatus?: 'unknown' | 'pending' | 'ready' | 'failed';
}
export interface PublishChallenge {
  challengeId: string;
  kind: 'qr-code' | 'platform-page' | 'input';
  message: string;
  expiresAt: number;
  presentation?: {
    qrCodeImage?: string;
    url?: string;
    inputLabel?: string;
  };
}
export interface TaskSnapshot {
  taskId: string;
  jobId: string;
  state: ExecutionState;
  stage: 'validate' | 'prepare' | 'upload' | 'submit' | 'verify' | 'cleanup';
  progress?: number;
  mediaProgress?: {
    mediaId: string;
    phase: 'download' | 'upload' | 'processing';
    completedBytes?: number;
    totalBytes?: number;
    completedParts?: number;
    totalParts?: number;
  };
  message: string;
  receipt?: PublishReceipt;
  error?: MediaError;
  challenge?: PublishChallenge;
  sequence: number;
  updatedAt: number;
  runtime: { packageVersion: string; apiVersion: 'media-platform-api/1' };
}
export interface TaskEvent {
  eventId: string;
  jobId: string;
  sequence: number;
  occurredAt: number;
  snapshot: TaskSnapshot;
}

export interface QueryPublishOptionsInput {
  protocol: 'media-publish-options/1';
  requestId: string;
  platformKey: PlatformKey;
  contentType: ContentType;
  context: PlatformContext;
  resource: string;
  action: 'search' | 'list' | 'resolve';
  query?: { keyword?: string; cursor?: string; limit?: number; filters?: JsonObject };
  requires?: string[];
}
export interface OptionItem {
  ref: OptionRef;
  description?: string;
  previewUrl?: string;
  attributes?: JsonObject;
}
export interface OptionsPage {
  items: OptionItem[];
  nextCursor?: string;
  hasMore: boolean;
}
export interface PublishAdmission {
  accepted: Array<{ taskId: string; jobId: string; state: ExecutionState }>;
  rejected: Array<{ taskId: string; error: MediaError }>;
}
export interface PlatformActionInput {
  requestId: string;
  platformKey: PlatformKey;
  context: PlatformContext;
  operation: string;
  params: JsonObject;
  idempotencyKey?: string;
}
export interface MediaPlatformService {
  getCapabilities(input: { platformKey?: PlatformKey; contentType?: ContentType; context?: PlatformContext }):
    Promise<Reply<{ platforms: JsonObject[] }>>;
  submitPublish(input: { protocol: 'media-publish/1'; requestId: string; tasks: PublishTaskV1[] }):
    Promise<Reply<PublishAdmission>>;
  queryPublishOptions(input: QueryPublishOptionsInput): Promise<Reply<OptionsPage>>;
  executePlatformAction(input: PlatformActionInput): Promise<Reply<JsonObject>>;
  getPlatformIdentity(input: { platformKey: PlatformKey; context: PlatformContext }):
    Promise<Reply<{ platformUserId: string; name?: string; avatar?: string }>>;
  getPublishState(input: { jobIds: string[]; afterSequence?: Record<string, number> }):
    Promise<Reply<{ snapshots: TaskSnapshot[]; events: TaskEvent[] }>>;
  checkPublishStatus(input: {
    platformKey: PlatformKey; contentType: ContentType; context: PlatformContext;
    receipt: PublishReceipt;
  }): Promise<Reply<PublishReceipt>>;
  cancelPublish(input: { jobId: string; reason?: string }): Promise<Reply<TaskSnapshot>>;
  resumePublish(input: {
    jobId: string; action: 'continue' | 'reconcile';
    challengeId?: string; response?: JsonObject; context?: PlatformContext;
  }): Promise<Reply<TaskSnapshot>>;
  configureExecution(input: { config: Partial<MediaExecutionConfig>; expectedRevision: number }):
    Promise<Reply<{ revision: number }>>;
  dispose(input: { mode: 'drain' | 'cancel' }): Promise<Reply<{ disposed: boolean }>>;
}
// 仅供能力包与可信浏览器执行进程之间传递，不进入网页事件或 SaaS 业务持久化。
export interface PublishVerificationRequest {
  requestId: string;
  jobId: string;
  taskId: string;
  platformKey: PlatformKey;
  contentType: ContentType;
  context: PlatformContext & { expectedUserId: string };
  response: JsonValue;
  params: JsonObject;
}
export interface PublishVerificationResult { session: PlatformSession }
export interface MediaPlatformConfig {
  inputCapabilities?: Array<'video-vertical-cover-v1'>;
  verifyPublication?: (request: PublishVerificationRequest, signal: AbortSignal) => Promise<PublishVerificationResult>;
  execution?: Partial<MediaExecutionConfig>;
  state?: { mode: 'memory' } | { mode: 'file'; directory: string; encryptionKey: Uint8Array };
  onEvent?: (event: TaskEvent) => void | Promise<void>;
  onSessionUpdate?: (update: { platformKey: PlatformKey; platformUserId: string; session: PlatformSession }) => void | Promise<void>;
}


export interface MediaExecutionConfig {
  publishConcurrency: number;
  perPlatformConcurrency: Partial<Record<PlatformKey, number>>;
  queryConcurrency: number;
  maxQueuedPublishes: number;
  maxQueuedQueries: number;
  queueTimeoutMs: number;
  executionTimeoutMs: number;
  queryTimeoutMs: number;
  userInteractionTimeoutMs: number;
  videoExecutionTimeoutMs?: number;
  media?: {
    uploadConcurrency?: number;
    perTaskUploadConcurrency?: number;
    downloadConcurrency?: number;
    maxBufferBytes?: number;
    maxSpoolBytes?: number;
    downloadTimeoutMs?: number;
    uploadTimeoutMs?: number;
    processingTimeoutMs?: number;
  };
}
