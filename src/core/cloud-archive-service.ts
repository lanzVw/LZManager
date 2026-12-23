import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type {
  BaseModDisableGuard,
  CloudArchiveConfig,
  CloudErrorCode,
  CloudManifestEntry,
  CloudManifestMetaSnapshot,
  CloudManifestV1,
  CloudTaskPhase,
  CloudTaskState,
  CloudTaskType,
  GameConfig,
  ModPersistLock,
  WalPhase,
  WalRecoveryItem,
  WalTransaction
} from './types'
import {
  extractModArchive,
  packModArchive,
  scanModAssets,
  verifyArchiveSha256
} from './cloud-archive-7z'
import type {
  ExtractModArchiveOptions,
  ModAssetClassification,
  PackModArchiveOptions,
  PackModArchiveResult
} from './cloud-archive-7z'
import {
  atomicSwapModDir,
  beginTransaction,
  buildSiblingPaths,
  completeTransaction,
  discardUnswappedTransaction,
  listPendingTransactions,
  patchTransaction,
  readTransaction,
  recoverPendingTransactions,
  updatePhase
} from './cloud-wal'
import type { BeginWalTransactionInput, WalFsHooks, WalRecoverySummary, WalTransactionPatch } from './cloud-wal'
import { probeFreeDiskBytes } from './cloud-disk-space'
import type { CleanupOrphanBlobsOptions, CleanupOrphanBlobsResult, HashFileOptions } from './cloud-webdav'
import { resolveCloudTempRoot, resolvePathInsideRoot, toWinLongPath } from './user-paths'

/**
 * 云端冷归档业务编排（§4.4）。
 *
 * 约束：
 * - 不 import Electron/main 单例；游戏上下文、WebDAV、凭据、Mod 操作全部注入。
 * - 任务在入队时绑定 gameId / modRoot / envRoot，不随主界面切换 activeGame 漂移（B3）。
 * - 同一 Mod 同时只允许一个云任务；队列全局串行执行。
 */

const ACTIVE_PHASES = new Set<CloudTaskPhase>([
  'queued',
  'paused_by_game',
  'preflight',
  'packing',
  'uploading',
  'finalizing',
  'downloading',
  'verifying',
  'extracting',
  'swapping',
  'committing_manifest'
])

const DISK_PHASES = new Set<CloudTaskPhase>([
  'preflight',
  'packing',
  'uploading',
  'finalizing',
  'downloading',
  'verifying',
  'extracting',
  'swapping',
  'committing_manifest'
])

const DEFAULT_EMIT_THROTTLE_MS = 200
/** 速度按 ≥500ms 的采样窗口计算，避免分块回调抖动出巨大值 */
const SPEED_WINDOW_MS = 500

export class CloudArchiveServiceError extends Error {
  public readonly code: CloudErrorCode
  public readonly details?: Record<string, unknown>

  public constructor(code: CloudErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'CloudArchiveServiceError'
    this.code = code
    this.details = details
  }
}

export interface CloudGameContext {
  game: GameConfig
  cloud: CloudArchiveConfig
  /** XXMI 运行时根目录；由主进程在入队时绑定 */
  envRoot: string
}

export interface CloudPutFileOptions {
  signal?: AbortSignal
  /** 已读出的字节数；上传进度按整包重传口径从 0 重新计数 */
  onProgress?: (bytes: number, total: number) => void
}

export interface CloudWebDavApi {
  head(relPath: string): Promise<{ headers: Record<string, string | string[] | undefined> } | null>
  getManifest(gameId: string): Promise<CloudManifestV1>
  readManifestWithFallback(gameId: string): Promise<{ manifest: CloudManifestV1; rawText: string | null }>
  commitManifestAtomic(
    gameId: string,
    mutator: (draft: CloudManifestV1) => void
  ): Promise<CloudManifestV1>
  putFile(relPath: string, localFile: string, options?: CloudPutFileOptions): Promise<void>
  /** 流式读取远端对象计算 SHA-256 与字节数；用于提交清单或删除本地备份前核对实际内容 */
  getFileSha256(relPath: string, options?: HashFileOptions): Promise<{ sha256: string; bytes: number }>
  delete(relPath: string): Promise<boolean>
  cleanupOrphanBlobs(options: CleanupOrphanBlobsOptions): Promise<CleanupOrphanBlobsResult>
}

/**
 * CloudWebDav 当前公开方法没有“下载到本地文件”，恢复流单独注入。
 * M3-4 接线时需要补一个流式下载实现（不得把整包读进内存）。
 */
export interface CloudBlobDownloader {
  downloadFile(
    relPath: string,
    localFile: string,
    onProgress?: (bytes: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void>
}

export interface CloudArchivePrimitives {
  scanModAssets: typeof scanModAssets
  packModArchive: typeof packModArchive
  extractModArchive: typeof extractModArchive
  verifyArchiveSha256: typeof verifyArchiveSha256
}

export interface CloudWalOps {
  beginTransaction(input: BeginWalTransactionInput): WalTransaction
  updatePhase(txId: string, phase: WalPhase, patch?: WalTransactionPatch): WalTransaction
  patchTransaction(txId: string, patch: WalTransactionPatch): WalTransaction
  readTransaction(txId: string): WalTransaction | null
  completeTransaction(txId: string): Promise<void>
  /** 仅清理可证明原目录未动的未交换事务；已交换/人工现场返回 false */
  discardUnswappedTransaction(txId: string): Promise<boolean>
  atomicSwapModDir(tx: WalTransaction): Promise<WalTransaction>
  recoverPendingTransactions(hooks?: WalFsHooks): Promise<WalRecoverySummary>
  /** 同步读取全部在途 WAL 事务；用于刷新人工恢复锁定集 */
  listPendingTransactions(): WalTransaction[]
  buildSiblingPaths(modDir: string, shortId: string): { stageDir: string; backupDir: string }
}

export interface CloudModDetails {
  name: string
  folderName: string
  characterName: string
  enabled: boolean
  fullPath: string
  metadata?: Record<string, any>
  baseModInfo?: { namespace?: string } | null
  coverPath?: string | null
}

export interface CloudDisableModInput {
  gameId: string
  modRoot: string
  envRoot: string
  characterName: string
  modName: string
  modFullPath: string
}

export interface CloudDisableModResult {
  success: boolean
  newFullPath?: string
  error?: string
}

/**
 * ModEngine 窄接口。禁用动作必须接受任务绑定的 modRoot/envRoot，
 * 不能复用会被 applyActiveGame 改写的全局单例路径。
 */
export interface CloudModOps {
  getModDetails(modFullPath: string): CloudModDetails | null
  disableMod(input: CloudDisableModInput): Promise<CloudDisableModResult>
  saveModMetadata(modFullPath: string, metadata: Record<string, unknown>): boolean
  getBaseModDisableGuard?: (
    characterName: string,
    modRawName: string,
    modRoot: string
  ) => BaseModDisableGuard | null
}

export interface CloudGameWatcherLike {
  isPaused(): boolean
  getSnapshot?: () => { pausedByGame: boolean }
  /** 游戏运行态变化订阅；返回取消订阅函数 */
  subscribe?: (listener: (change: { paused: boolean }) => void) => () => void
}

export interface CloudCredentialProvider {
  getWebDavPassword(): Promise<string | null>
  getArchivePassword(): Promise<string | null>
}

export interface CloudArchiveModInput {
  gameId: string
  characterName: string
  modName: string
  modFullPath?: string
  forceReupload?: boolean
  confirmBaseModDisable?: boolean
}

export interface CloudRestoreModInput {
  gameId: string
  characterName: string
  modName: string
  modFullPath?: string
}

export interface CloudManifestKeyTarget {
  characterName: string
  folderName: string
  displayName: string
}

export interface CloudRebuildConflict {
  modKey: string
  reason: string
}

export interface CloudRebuildResult {
  created: string[]
  conflicts: CloudRebuildConflict[]
  /** 指纹与远端一致的既有本地 Mod，已写回 local_synced 元数据 */
  linked: string[]
  /** 墓碑条目、非法条目或按配置跳过的条目 */
  skipped: string[]
}

export interface CloudResumeResult {
  completed: string[]
  skipped: string[]
  errors: Array<{ txId: string; code?: CloudErrorCode; message: string }>
}

export interface CloudArchiveServiceDeps {
  getGameContext: (gameId: string) => CloudGameContext | null
  webdav: CloudWebDavApi
  downloader: CloudBlobDownloader
  credentials: CloudCredentialProvider
  modOps: CloudModOps
  watcher: CloudGameWatcherLike
  primitives?: Partial<CloudArchivePrimitives>
  wal?: CloudWalOps
  isFixRunning?: () => boolean
  onTaskUpdate?: (task: CloudTaskState) => void
  /** 游戏运行期间等待队列恢复的轮询间隔，默认 5000ms；测试可注入短值 */
  pausePollIntervalMs?: number
  /** onTaskUpdate 节流窗口，默认 200ms（相位切换与终态强制发射） */
  emitThrottleMs?: number
  now?: () => Date
  newId?: () => string
}

interface InternalTask {
  state: CloudTaskState
  ctx: CloudGameContext
  modRoot: string
  envRoot: string
  modFullPath: string
  characterName: string
  rawName: string
  confirmBaseModDisable: boolean
  forceReupload: boolean
  cancelled: boolean
  finished: boolean
  errorDetails?: Record<string, unknown>
  /** 取消信号：cancelTask 触发，贯穿整个任务生命周期 */
  abort: AbortController
  /** 当前可中断阶段（打包/上传/下载及归档收尾、骨架准备）的独立信号 */
  stageAbort?: AbortController
  /** watcher 置暂停时请求中断当前活跃流 */
  pauseRequested: boolean
  /** 当前活跃阶段的中止监听句柄；阶段结束时必须成对移除，避免多次重试后累积 */
  stageAbortHandler?: () => void
  /** 进入 swapping 后取消不再中断，任务必须跑完交换与清单提交 */
  phaseLocked: boolean
  /** 进度速度窗口：锚点时间与锚点字节数 */
  speedAnchorMs: number
  speedAnchorBytes: number
  lastEmitMs: number
  tempArchivePath?: string
}

class TaskCancelledError extends Error {
  public constructor() {
    super('云任务已取消')
    this.name = 'TaskCancelledError'
  }
}

/** 阶段尚未真正开始就被暂停/取消；按 AbortError 语义进入统一的暂停重试分支 */
function createStageAbortedError(): Error {
  const err = new Error('阶段已被暂停中断')
  err.name = 'AbortError'
  return err
}

const defaultWalOps: CloudWalOps = {
  beginTransaction,
  updatePhase,
  patchTransaction,
  readTransaction,
  completeTransaction,
  discardUnswappedTransaction,
  atomicSwapModDir,
  recoverPendingTransactions,
  listPendingTransactions,
  buildSiblingPaths
}

const defaultPrimitives: CloudArchivePrimitives = {
  scanModAssets,
  packModArchive,
  extractModArchive,
  verifyArchiveSha256
}

const KNOWN_ERROR_CODES = new Set<string>([
  'CLOUD_NOT_CONFIGURED',
  'CLOUD_SECRETS_MISSING',
  'CLOUD_SAFE_STORAGE_UNAVAILABLE',
  'CLOUD_FIX_RUNNING_CONFLICT',
  'CLOUD_MOD_BUSY',
  'CLOUD_GAME_RUNNING',
  'CLOUD_INVALID_PATH',
  'CLOUD_DISK_SPACE_INSUFFICIENT',
  'CLOUD_DISK_SPACE_CHECK_UNAVAILABLE',
  'CLOUD_CLEANUP_PLAN_STALE',
  'CLOUD_NOTHING_TO_ARCHIVE',
  'CLOUD_TOCTOU_MODIFIED',
  'CLOUD_WRONG_PASSWORD',
  'CLOUD_7ZA_FAILED',
  'CLOUD_ARCHIVE_SECURITY_REJECTED',
  'CLOUD_SHA256_MISMATCH',
  'CLOUD_WEBDAV_AUTH_FAILED',
  'CLOUD_WEBDAV_HTTP_ERROR',
  'CLOUD_CROSS_ORIGIN_REDIRECT',
  'CLOUD_PROXY_UNSUPPORTED',
  'CLOUD_MANIFEST_CORRUPTED',
  'CLOUD_FS_LOCKED',
  'CLOUD_MANUAL_RECOVERY_REQUIRED',
  'CLOUD_BASE_MOD_CONFIRM_REQUIRED',
  'MOD_CLOUD_ARCHIVED',
  'MOD_CLOUD_DELETE_CONFIRM_REQUIRED'
])

function asServiceError(err: any, fallback: CloudErrorCode = 'CLOUD_FS_LOCKED'): CloudArchiveServiceError {
  if (err instanceof CloudArchiveServiceError) return err
  const code = typeof err?.code === 'string' && KNOWN_ERROR_CODES.has(err.code)
    ? err.code as CloudErrorCode
    : fallback
  return new CloudArchiveServiceError(code, err?.message || String(err), err?.details)
}

/** 启用/停用只改目录前缀；与 mod-engine 的循环剥离口径一致，兼容历史双前缀残留 */
function stripDisabledPrefix(name: string): string {
  let base = name
  while (base.startsWith('DISABLED_')) base = base.slice('DISABLED_'.length)
  return base
}

/** 清单快照里只保留结构完整的锁定数据：键必须是字符串，值必须能安全注入 ini */
function sanitizePersistLock(raw: any): ModPersistLock | undefined {
  if (!raw || typeof raw !== 'object' || !raw.values || typeof raw.values !== 'object') return undefined
  const values: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw.values)) {
    if (typeof value !== 'string' || !value.trim()) continue
    if (/[\r\n;#[\]=\\]/.test(value)) continue
    values[String(key).toLowerCase()] = value.trim()
  }
  if (Object.keys(values).length === 0) return undefined
  return {
    lockedAt: typeof raw.lockedAt === 'string' ? raw.lockedAt : '',
    values
  }
}

function assertSingleSegment(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    /[\\/]/.test(value) ||
    path.isAbsolute(value) ||
    /^[A-Za-z]:/.test(value) ||
    /[\u0000-\u001f]/.test(value)
  ) {
    throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', `${label} 不是合法的单级目录名: ${value}`)
  }
  return value
}

function assertPassword(value: string | null, label: string, missingMessage?: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CloudArchiveServiceError('CLOUD_SECRETS_MISSING', missingMessage || `${label}未配置`)
  }
  if (/[\r\n\0]/.test(value)) {
    throw new CloudArchiveServiceError('CLOUD_SECRETS_MISSING', `${label}包含非法控制字符`)
  }
  return value
}

function blobRelPath(gameId: string, archiveId: string): string {
  return `${gameId}/blobs/${archiveId}.7z`
}

function contentLengthOf(head: { headers: Record<string, string | string[] | undefined> } | null): number | null {
  if (!head) return null
  const raw = head.headers['content-length'] ?? head.headers['Content-Length']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function normalizeCoverRelPath(modDir: string, coverFileName: unknown): string | null {
  if (typeof coverFileName !== 'string' || !coverFileName.trim()) return null
  const raw = coverFileName.replace(/\\/g, '/').trim()
  if (
    raw.startsWith('/') ||
    /^[A-Za-z]:/.test(raw) ||
    raw.startsWith('//') ||
    /[\u0000-\u001f]/.test(raw)
  ) {
    return null
  }
  const segments = raw.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null
  const target = path.join(modDir, ...segments)
  if (!resolvePathInsideRoot(modDir, target)) return null
  return raw
}

export class CloudArchiveService {
  private readonly getGameContext: CloudArchiveServiceDeps['getGameContext']
  private readonly webdav: CloudWebDavApi
  private readonly downloader: CloudBlobDownloader
  private readonly credentials: CloudCredentialProvider
  private readonly modOps: CloudModOps
  private readonly watcher: CloudGameWatcherLike
  private readonly primitives: CloudArchivePrimitives
  private readonly wal: CloudWalOps
  private readonly isFixRunning: () => boolean
  private readonly onTaskUpdate?: (task: CloudTaskState) => void
  private readonly pausePollIntervalMs: number
  private readonly emitThrottleMs: number
  private readonly now: () => Date
  private readonly newId: () => string

  private readonly tasks = new Map<string, InternalTask>()
  private readonly queue: InternalTask[] = []
  private readonly waiters = new Map<string, Array<(state: CloudTaskState) => void>>()
  /** WAL 恢复锁定集：key = `${gameId}\0${resolvedDir}`，覆盖目录可能已被交换或待人工处理的事务 */
  private manualLocks = new Set<string>()
  /** markManual 落盘失败时 WAL 仍是旧相位，只在内存保留告警；重启后由 recover 再尝试写回 */
  private manualNotices = new Map<string, WalRecoveryItem>()
  private watcherUnsubscribe: (() => void) | null = null
  private pumping = false
  /** 孤儿清理/人工恢复与云任务入队互斥：确认的候选可能在清理期间被本机秒归档重新引用或恢复读取 */
  private maintenanceRunning = false

  public constructor(deps: CloudArchiveServiceDeps) {
    this.getGameContext = deps.getGameContext
    this.webdav = deps.webdav
    this.downloader = deps.downloader
    this.credentials = deps.credentials
    this.modOps = deps.modOps
    this.watcher = deps.watcher
    this.primitives = { ...defaultPrimitives, ...(deps.primitives || {}) }
    this.wal = deps.wal || defaultWalOps
    this.isFixRunning = deps.isFixRunning || (() => false)
    this.onTaskUpdate = deps.onTaskUpdate
    this.pausePollIntervalMs = Math.max(1, deps.pausePollIntervalMs ?? 5000)
    this.emitThrottleMs = Math.max(0, deps.emitThrottleMs ?? DEFAULT_EMIT_THROTTLE_MS)
    this.now = deps.now || (() => new Date())
    this.newId = deps.newId || (() => crypto.randomUUID())

    // 游戏中途启动时，watcher 的轮询间隔（默认 5s）等不及阶段边界，
    // 必须靠订阅立即中断当前活跃流（§4.5）
    if (this.watcher.subscribe) {
      this.watcherUnsubscribe = this.watcher.subscribe((change) => this.handleWatcherPause(change.paused))
    }
  }

  /** 解除 watcher 订阅；生产接线在应用退出时调用 */
  public dispose(): void {
    this.watcherUnsubscribe?.()
    this.watcherUnsubscribe = null
  }

  /**
   * 孤儿扫描与清理在本机独占云任务队列：整段网络操作期间禁止新任务入队，
   * 并把实时 WAL 与本机骨架引用交给 WebDAV 客户端在每次 DELETE 前复核。
   * 这不能锁住其它设备；跨端提交之间仍由客户端逐次重读尽量发现。
   */
  public async cleanupOrphanBlobs(options: CleanupOrphanBlobsOptions): Promise<CleanupOrphanBlobsResult> {
    const ctx = this.requireContext(options.gameId)
    if (this.hasRunningCloudTasks()) {
      throw new CloudArchiveServiceError('CLOUD_MOD_BUSY', '云任务进行中，暂不能清理孤儿包')
    }
    return this.runMaintenanceExclusive('清理孤儿包', () => this.webdav.cleanupOrphanBlobs({
      ...options,
      // 保护集合只能来自服务层实时读取，忽略调用方自带的静态清单或旧回调
      walArchiveIds: [],
      getProtectedArchiveIds: () => this.collectOrphanProtectedArchiveIds(ctx)
    }))
  }

  /**
   * 人工恢复会 rename 备份目录，可能把本机骨架重新放回 Mod 根。
   * 主进程的恢复 IPC 也经此独占段，保证清理的候选复核到 DELETE 之间不会有本地目录被恢复。
   */
  public runRecoveryExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.runMaintenanceExclusive('执行人工恢复', operation)
  }

  private async runMaintenanceExclusive<T>(action: string, operation: () => Promise<T>): Promise<T> {
    if (this.maintenanceRunning) {
      throw new CloudArchiveServiceError('CLOUD_MOD_BUSY', `云端维护操作进行中，暂不能${action}，请稍后再试`)
    }
    this.maintenanceRunning = true
    try {
      return await operation()
    } finally {
      this.maintenanceRunning = false
    }
  }

  /** WAL 在途包与仍被本机 Mod 骨架引用的包都不能当孤儿删除；每次删除前重新读取 */
  private collectOrphanProtectedArchiveIds(ctx: CloudGameContext): string[] {
    const ids = new Set<string>()
    for (const tx of this.wal.listPendingTransactions()) {
      if (tx.gameId === ctx.game.id && typeof tx.archiveId === 'string' && tx.archiveId.length > 0) {
        ids.add(tx.archiveId)
      }
    }
    for (const modDir of this.listLocalModDirs(ctx.game.modFolderPath)) {
      const archiveId = this.readModJson(modDir)?.cloudArchive?.archiveId
      if (typeof archiveId === 'string' && archiveId.length > 0) ids.add(archiveId)
    }
    return [...ids]
  }

  public enqueueArchive(input: CloudArchiveModInput): string {
    const ctx = this.requireContext(input.gameId)
    this.assertNotFixRunning()
    const characterName = assertSingleSegment(input.characterName, '角色名')
    const rawName = assertSingleSegment(input.modName, 'Mod 名称')
    const modId = `${characterName}::${rawName}`
    this.assertModNotBusy(modId)
    const modFullPath = this.resolveLocalModDir(ctx, characterName, rawName, input.modFullPath, 'enabled')
    this.assertNotLocked(ctx.game.id, modFullPath)
    return this.enqueueTask({
      type: 'archive',
      ctx,
      characterName,
      rawName,
      modFullPath,
      confirmBaseModDisable: input.confirmBaseModDisable === true,
      forceReupload: input.forceReupload === true
    })
  }

  public enqueueRestore(input: CloudRestoreModInput): string {
    const ctx = this.requireContext(input.gameId)
    this.assertNotFixRunning()
    const characterName = assertSingleSegment(input.characterName, '角色名')
    const rawName = assertSingleSegment(input.modName, 'Mod 名称')
    const modId = `${characterName}::${rawName}`
    this.assertModNotBusy(modId)
    const modFullPath = this.resolveLocalModDir(ctx, characterName, rawName, input.modFullPath, 'disabled')
    this.assertNotLocked(ctx.game.id, modFullPath)
    return this.enqueueTask({
      type: 'restore',
      ctx,
      characterName,
      rawName,
      modFullPath,
      confirmBaseModDisable: false,
      forceReupload: false
    })
  }

  /**
   * 公开归档动作入口：先校验凭据再入队。
   *
   * 凭据缺失必须在建任务之前拒绝——否则任务会在 preflight 阶段失败，
   * 用户只看到「已开始云端归档」却没有任何后续提示（渲染层不为非确认类失败弹错）。
   * 这里先 await 凭据、再走 enqueueArchive 的同步守卫，保证守卫段与入队之间不再让出事件循环，
   * 单飞/忙碌判定仍是原子的。runTask 内保留 assertCredentials 作为纵深防御。
   */
  public async archive(input: CloudArchiveModInput): Promise<string> {
    await this.assertCredentials()
    return this.enqueueArchive(input)
  }

  /** 恢复动作入口；凭据预检语义同 archive */
  public async restore(input: CloudRestoreModInput): Promise<string> {
    await this.assertCredentials()
    return this.enqueueRestore(input)
  }

  public waitForTask(taskId: string): Promise<CloudTaskState> {
    const task = this.tasks.get(taskId)
    if (!task) return Promise.reject(new Error(`云任务不存在: ${taskId}`))
    if (task.finished) return Promise.resolve({ ...task.state })
    return new Promise((resolve) => {
      const list = this.waiters.get(taskId) || []
      list.push(resolve)
      this.waiters.set(taskId, list)
    })
  }

  public getTask(taskId: string): CloudTaskState | null {
    const task = this.tasks.get(taskId)
    return task ? { ...task.state } : null
  }

  /**
   * 全部任务状态（含已终结）。队列面板要展示「刚完成/失败」的收尾结果，
   * 只返回运行中任务会让用户在终结瞬间丢失上下文，因此保留终结项但排在后面。
   */
  public listTasks(gameId?: string): CloudTaskState[] {
    return [...this.tasks.values()]
      .filter((task) => !gameId || task.ctx.game.id === gameId)
      .sort((a, b) => Number(a.finished) - Number(b.finished))
      .map((task) => ({ ...task.state }))
  }

  /** 守卫的附加信息（如 BaseMod 依赖清单）不进 CloudTaskState，单独查询 */
  public getTaskErrorDetails(taskId: string): Record<string, unknown> | null {
    return this.tasks.get(taskId)?.errorDetails || null
  }

  public cancelTask(taskId: string): boolean {
    const task = this.tasks.get(taskId)
    if (!task || task.finished) return false
    if (task.phaseLocked) {
      // 已进入交换窗口（swapping 起）：不中断，只记录取消意图并在状态里可见，
      // 任务仍会跑完交换 + 清单提交 + WAL 收尾并以 completed 终结
      task.state.cancelDeferred = true
      task.state.updatedAt = this.now().toISOString()
      this.emit(task, true)
      return true
    }
    task.cancelled = true
    task.abort.abort()
    task.stageAbort?.abort()
    if (task.state.phase === 'queued') {
      this.finishTask(task, 'cancelled')
    }
    return true
  }

  public isModBusy(modId: string): boolean {
    for (const task of this.tasks.values()) {
      if (task.finished) continue
      if (task.state.modId === modId) return true
    }
    return false
  }

  public hasRunningCloudTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (!task.finished) return true
    }
    return false
  }

  public isModLocked(gameId: string, modFullPath: string): boolean {
    const target = path.resolve(modFullPath)
    if (this.manualLocks.has(this.lockKey(gameId, target))) return true
    for (const task of this.tasks.values()) {
      if (task.finished || task.ctx.game.id !== gameId) continue
      if (path.resolve(task.modFullPath) === target || path.resolve(task.modRoot) === target) return true
    }
    return false
  }

  /**
   * 从 WAL 重建恢复锁定集。manual 待人工处理；swapping/swapped 的原目录可能已改名，
   * 续传又可能被网络或游戏启动暂停，期间必须禁止改名、移动、删除等本机操作，
   * 否则续传会按旧 WAL 补提交已不再存在的目录。preparing/uploading/staging 尚未动原目录，不锁。
   * 事务收尾删除 WAL 后，刷新即移出锁定集。
   */
  public refreshRecoveryLocks(): void {
    const next = new Set<string>()
    // 运行中的任务由任务表本身锁定；若把它的 WAL 也并入恢复锁，任务正常收尾删除 WAL 后，
    // 旧锁仍会残留到下次 refresh，导致用户的启停/改名/删除持续报忙。
    const activeTaskIds = new Set(
      [...this.tasks.values()].filter((task) => !task.finished).map((task) => task.state.taskId)
    )
    const pending = this.wal.listPendingTransactions()
    for (const tx of pending) {
      if (activeTaskIds.has(tx.txId)) continue
      if (tx.phase !== 'needs_manual_recovery' && tx.phase !== 'swapping' && tx.phase !== 'swapped') continue
      next.add(this.lockKey(tx.gameId, tx.modDir))
      next.add(this.lockKey(tx.gameId, tx.backupDir))
    }
    this.manualLocks = next
    const pendingIds = new Set(pending.map((tx) => tx.txId))
    for (const [txId, notice] of this.manualNotices) {
      const tx = this.wal.readTransaction(txId)
      // WAL 已删除、已成功改写为 manual 或仅剩活动任务自己的旧快照时，不再把内存告警当作孤立人工项展示。
      if (!pendingIds.has(txId) || !tx || tx.phase === 'needs_manual_recovery' || activeTaskIds.has(txId)) {
        this.manualNotices.delete(txId)
      } else if (notice.modDir !== tx.modDir || notice.backupDir !== tx.backupDir) {
        this.manualNotices.delete(txId)
      }
    }
    // 清理阶段异常且 manual 状态写盘失败时，WAL 仍是 preparing/uploading/staging；告警有效就必须与已落盘
    // manual 一样锁住两份目录，不能在随后任意一次恢复锁刷新时被漏掉而允许改名覆盖现场。
    for (const notice of this.manualNotices.values()) {
      next.add(this.lockKey(notice.gameId, notice.modDir))
      next.add(this.lockKey(notice.gameId, notice.backupDir))
    }
  }

  /** 启动自愈中无法把 manual 状态写回 WAL 的项只能暂存内存，必须与落盘项一起提供给界面。 */
  private rememberManualNotices(items: WalRecoveryItem[]): void {
    for (const item of items) {
      const tx = this.wal.readTransaction(item.txId)
      if (!tx || tx.phase === 'needs_manual_recovery') {
        this.manualNotices.delete(item.txId)
      } else {
        this.manualNotices.set(item.txId, item)
      }
    }
  }

  /** 用户重试写回失败的人工项时先补落 manual 相位；写盘仍失败则抛出，由 IPC 返回明确错误。 */
  public persistManualNotice(txId: string): boolean {
    const notice = this.manualNotices.get(txId)
    if (!notice) return false
    this.wal.patchTransaction(txId, { phase: 'needs_manual_recovery', lastError: notice.lastError })
    return true
  }

  /** 待人工处理项以 WAL 为准；写回失败但 WAL 仍保留的告警合并到同一列表，避免只上锁却无恢复入口。 */
  public listManualRecoveries(): WalRecoveryItem[] {
    const items: WalRecoveryItem[] = this.wal.listPendingTransactions()
      .filter((tx) => tx.phase === 'needs_manual_recovery')
      .map((tx) => ({
        txId: tx.txId,
        gameId: tx.gameId,
        modKey: tx.modKey,
        modDir: tx.modDir,
        backupDir: tx.backupDir,
        type: tx.type,
        lastError: tx.lastError || '目录交换状态异常，需要人工恢复',
        createdAt: tx.createdAt
      }))
    const seen = new Set(items.map((item) => item.txId))
    for (const notice of this.manualNotices.values()) {
      if (seen.has(notice.txId)) continue
      const tx = this.wal.readTransaction(notice.txId)
      if (!tx || tx.phase === 'needs_manual_recovery') continue
      if (tx.modDir !== notice.modDir || tx.backupDir !== notice.backupDir) continue
      items.push({ ...notice })
    }
    return items
  }

  /** recover/resume 返回的 manual 项与 WAL 扫描结果合并，避免注入的 WAL 实现遗漏 */
  private addManualLocks(items: Array<{ gameId: string; modDir: string; backupDir: string }>): void {
    for (const item of items) {
      this.manualLocks.add(this.lockKey(item.gameId, item.modDir))
      this.manualLocks.add(this.lockKey(item.gameId, item.backupDir))
    }
  }

  private lockKey(gameId: string, dir: string): string {
    const resolved = path.resolve(dir)
    const parent = path.dirname(resolved)
    let base = path.basename(resolved)
    // 启用/停用只是目录改名，同一条目会以两种 basename 出现；与 mod-engine 的
    // DISABLED_DISABLED_ 循环剥离容错同口径，否则跨形态入队无法命中同一把锁。
    // WAL 的 backupDir 形如 .__lzt_bak_*，不以 DISABLED_ 开头，归一后仍是自身。
    while (base.startsWith('DISABLED_')) {
      base = base.slice('DISABLED_'.length)
    }
    return `${gameId}\0${path.join(parent, base)}`
  }

  public hasRunningDiskTaskForGame(gameId: string): boolean {
    for (const task of this.tasks.values()) {
      if (task.finished || task.ctx.game.id !== gameId) continue
      if (DISK_PHASES.has(task.state.phase)) return true
    }
    return false
  }

  /** 墓碑：保留条目字段，标记 deleted + deletedAt */
  public async markDeleted(gameId: string, modKey: string): Promise<boolean> {
    let found = false
    await this.webdav.commitManifestAtomic(gameId, (draft) => {
      const entry = draft.entries[modKey]
      if (!entry) return
      found = true
      draft.entries[modKey] = {
        ...entry,
        deleted: true,
        deletedAt: this.now().toISOString()
      }
    })
    return found
  }

  /**
   * local_synced 改名/移动的在线键迁移：旧键写墓碑，新键继承 archiveId 等不可变字段。
   */
  public async migrateManifestKey(
    gameId: string,
    oldModKey: string,
    target: CloudManifestKeyTarget | string,
    folderName?: string,
    displayName?: string
  ): Promise<CloudManifestEntry> {
    const next: CloudManifestKeyTarget = typeof target === 'string'
      ? {
          characterName: target,
          folderName: folderName || '',
          displayName: displayName || folderName || ''
        }
      : target
    assertSingleSegment(next.characterName, '角色名')
    assertSingleSegment(next.folderName, 'Mod 名称')
    if (!next.displayName) {
      throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', '显示名不能为空')
    }
    const newModKey = `${next.characterName}::${next.folderName}`
    if (newModKey === oldModKey) {
      throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', '新旧 modKey 相同，无需迁移')
    }
    let created: CloudManifestEntry | null = null
    await this.webdav.commitManifestAtomic(gameId, (draft) => {
      const old = draft.entries[oldModKey]
      if (!old) {
        throw new CloudArchiveServiceError('CLOUD_MANIFEST_CORRUPTED', `清单中不存在待迁移条目: ${oldModKey}`)
      }
      const now = this.now().toISOString()
      created = {
        ...old,
        modKey: newModKey,
        characterName: next.characterName,
        folderName: next.folderName,
        displayName: next.displayName,
        metaUpdatedAt: now,
        deleted: undefined,
        deletedAt: undefined
      }
      draft.entries[newModKey] = created
      draft.entries[oldModKey] = { ...old, deleted: true, deletedAt: now }
    })
    return created!
  }

  /**
   * 把本地标记 metaDirty 的条目批量回写远端清单。
   * 云任务只在自己的阶段内同步清单；用户平时改元数据（改名、作者、封面等）不触发任务，
   * 因此由主进程在写操作后去抖调用这里补同步。
   * 单条失败只汇总并保留 metaDirty，等下次写操作重试，绝不阻断整批。
   */
  public async syncDirtyMeta(
    gameId: string
  ): Promise<{ syncedCount: number; errors: Array<{ modKey: string; error: string }> }> {
    // 有云任务在跑时整批延期：任务的归档/恢复流程会在交换前后多次提交同一份清单，
    // 期间插入成批的元数据提交会让它的阶段间引用前后不一致。单次 commit 有跨实例
    // 清单锁兜底不会丢更新，但保持任务期间清单稳定仍然更安全。
    // modKey 用 gameId 占位，表示这是整批延期标记而不是某个 Mod 的失败。
    if (this.hasRunningCloudTasks()) {
      return {
        syncedCount: 0,
        errors: [{ modKey: gameId, error: '云端任务进行中，元数据同步已延期' }]
      }
    }
    const result: { syncedCount: number; errors: Array<{ modKey: string; error: string }> } = {
      syncedCount: 0,
      errors: []
    }
    let ctx: CloudGameContext
    try {
      ctx = this.requireContext(gameId)
    } catch (err: any) {
      result.errors.push({ modKey: gameId, error: err?.message || String(err) })
      return result
    }

    for (const modDir of this.listLocalModDirs(ctx.game.modFolderPath)) {
      // 入口守卫之后任务仍可能启动；每项提交前复检，避免后半批与任务提交同清单交错
      if (this.hasRunningCloudTasks()) {
        result.errors.push({ modKey: gameId, error: '云端任务进行中，元数据同步已延期' })
        break
      }
      const meta = this.readModJson(modDir)
      const cloud = meta?.cloudArchive
      if (!cloud || cloud.metaDirty !== true) continue
      const characterName = path.basename(path.dirname(modDir))
      const folderName = stripDisabledPrefix(path.basename(modDir))
      const modKey = `${characterName}::${folderName}`
      if (!cloud.archiveId) {
        result.errors.push({ modKey, error: '缺少 archiveId，无法同步清单' })
        continue
      }
      try {
        const pendingFrom = typeof cloud.pendingKeyMigrationFrom === 'string'
          ? cloud.pendingKeyMigrationFrom
          : ''
        if (pendingFrom) {
          await this.migrateManifestKey(gameId, pendingFrom, {
            characterName,
            folderName,
            displayName: String(meta?.name || folderName)
          })
          this.clearMetaDirty(modDir, cloud, true)
        } else {
          const snapshot = this.buildMetaSnapshot(modDir, meta || {}, this.modOps.getModDetails(modDir))
          const metaUpdatedAt = this.now().toISOString()
          let found = false
          await this.webdav.commitManifestAtomic(gameId, (draft) => {
            const entry = draft.entries[modKey]
            if (!entry) return
            found = true
            draft.entries[modKey] = { ...entry, metaUpdatedAt, metaSnapshot: snapshot }
          })
          // 清单里没有该键说明条目从未登记（或已被远端删除）；清脏会永久丢掉这次编辑，
          // 因此按失败保留 metaDirty，交给人工「重建索引」处理
          if (!found) {
            throw new CloudArchiveServiceError('CLOUD_MANIFEST_CORRUPTED', `清单中不存在条目: ${modKey}`)
          }
          this.clearMetaDirty(modDir, cloud, false)
        }
        result.syncedCount++
      } catch (err: any) {
        result.errors.push({ modKey, error: err?.message || String(err) })
      }
    }
    return result
  }

  /** 同步成功后清脏；改名迁移还要一并摘掉 pendingKeyMigrationFrom，否则下次会重复迁移 */
  private clearMetaDirty(modDir: string, cloud: Record<string, any>, clearPending: boolean): void {
    const next: Record<string, any> = {
      ...cloud,
      metaDirty: false,
      metaUpdatedAt: this.now().toISOString()
    }
    if (clearPending) delete next.pendingKeyMigrationFrom
    this.saveModMetadata(modDir, { cloudArchive: next })
  }

  /** 枚举 Mods/<角色>/<Mod> 两层目录；只接受根内真实目录，跳过符号链接与越界名 */
  private listLocalModDirs(modRoot: string): string[] {
    const result: string[] = []
    let characters: fs.Dirent[]
    try {
      characters = fs.readdirSync(toWinLongPath(modRoot), { withFileTypes: true })
    } catch (err: any) {
      this.warn(`扫描 Mod 根目录失败: ${err?.message || err}`)
      return result
    }
    for (const character of characters) {
      if (!character.isDirectory() || character.isSymbolicLink()) continue
      const characterDir = path.join(modRoot, character.name)
      if (!resolvePathInsideRoot(modRoot, characterDir)) continue
      let mods: fs.Dirent[]
      try {
        mods = fs.readdirSync(toWinLongPath(characterDir), { withFileTypes: true })
      } catch (err: any) {
        this.warn(`扫描角色目录失败 ${character.name}: ${err?.message || err}`)
        continue
      }
      for (const mod of mods) {
        if (!mod.isDirectory() || mod.isSymbolicLink()) continue
        const inside = resolvePathInsideRoot(modRoot, path.join(characterDir, mod.name))
        if (inside) result.push(inside)
      }
    }
    return result
  }

  /** local_synced 离线改名：本地留待下次 syncDirtyMeta 再迁移 */
  public markPendingKeyMigration(modDir: string, oldModKey: string): boolean {
    const meta = this.readModJson(modDir)
    const cloud = meta?.cloudArchive
    if (!cloud || cloud.status === 'archived') return false
    this.saveModMetadata(modDir, {
      cloudArchive: {
        ...cloud,
        pendingKeyMigrationFrom: oldModKey,
        metaDirty: true,
        metaUpdatedAt: this.now().toISOString()
      }
    })
    return true
  }

  /** archived 骨架禁止改名/移动；local_synced 允许 */
  public assertRenameAllowed(modDir: string): void {
    const cloud = this.readModJson(modDir)?.cloudArchive
    if (cloud?.status === 'archived') {
      throw new CloudArchiveServiceError(
        'MOD_CLOUD_ARCHIVED',
        '该 Mod 仅保留本地骨架，请先从云端恢复后再重命名或移动'
      )
    }
  }

  public async pullRemoteList(gameId: string): Promise<CloudManifestV1> {
    this.requireContext(gameId)
    return this.webdav.getManifest(gameId)
  }

  public async rebuildIndexFromRemote(
    gameId: string,
    options: { createSkeletons?: boolean } | boolean = {}
  ): Promise<CloudRebuildResult> {
    const ctx = this.requireContext(gameId)
    const createSkeletons = typeof options === 'boolean'
      ? options
      : options.createSkeletons !== false
    const manifest = await this.webdav.getManifest(gameId)
    const result: CloudRebuildResult = { created: [], conflicts: [], linked: [], skipped: [] }

    for (const entry of Object.values(manifest.entries)) {
      if (entry.deleted) {
        result.skipped.push(entry.modKey)
        continue
      }
      let characterName: string
      let folderName: string
      try {
        characterName = assertSingleSegment(entry.characterName, '角色名')
        folderName = assertSingleSegment(entry.folderName, 'Mod 名称')
      } catch (err: any) {
        this.warn(`跳过非法清单条目 ${entry.modKey}: ${err?.message || err}`)
        result.skipped.push(entry.modKey)
        continue
      }

      const enabledPath = path.join(ctx.game.modFolderPath, characterName, folderName)
      const disabledPath = path.join(ctx.game.modFolderPath, characterName, `DISABLED_${folderName}`)
      const enabledInside = resolvePathInsideRoot(ctx.game.modFolderPath, enabledPath)
      const disabledInside = resolvePathInsideRoot(ctx.game.modFolderPath, disabledPath)
      if (!enabledInside || !disabledInside) {
        this.warn(`跳过越界清单条目 ${entry.modKey}`)
        result.skipped.push(entry.modKey)
        continue
      }

      const localPath = this.firstExistingDirectory([enabledInside, disabledInside])
      if (localPath) {
        const localCloud = this.readModJson(localPath)?.cloudArchive
        if (localCloud?.status === 'archived' && localCloud.archiveId === entry.archiveId) {
          // 同机已存在对应骨架：业务文件本来就不在本地，不能拿空指纹判冲突
          result.linked.push(entry.modKey)
          continue
        }
        try {
          const scan = await this.primitives.scanModAssets(localPath)
          if (scan.contentFingerprint === entry.contentFingerprint) {
            this.linkExistingMod(localPath, entry)
            result.linked.push(entry.modKey)
          } else {
            result.conflicts.push({ modKey: entry.modKey, reason: 'fingerprint-mismatch' })
          }
        } catch (err: any) {
          result.conflicts.push({ modKey: entry.modKey, reason: `scan-failed:${err?.message || err}` })
        }
        continue
      }

      if (!createSkeletons) {
        result.skipped.push(entry.modKey)
        continue
      }
      // 锁定条目不建骨架：空目录会让 retryManualRecovery 的 modExists 判据误以为
      // 现场已恢复，从而跳过 backup→modDir 的还原。DISABLED_ 由 lockKey 归一，任一形态都命中。
      if (this.isModLocked(gameId, disabledInside)) {
        this.warn(`跳过锁定清单条目 ${entry.modKey}`)
        result.skipped.push(entry.modKey)
        continue
      }
      try {
        await this.createSkeleton(disabledInside, entry)
        result.created.push(entry.modKey)
      } catch (err: any) {
        this.warn(`重建骨架失败 ${entry.modKey}: ${err?.message || err}`)
        result.skipped.push(entry.modKey)
      }
    }
    return result
  }

  /**
   * 远端清单与 WAL 记录的摘要、字节数必须同时匹配。HEAD 只证明对象存在且长度相同，
   * 不能证明内容未在上传链路或存储端被替换，因此提交清单和删除最后一份本地备份前都要核验。
   */
  private async assertRemoteArchiveIntact(
    archive: Pick<WalTransaction, 'gameId' | 'archiveId' | 'archiveSha256' | 'archiveSize'>,
    signal?: AbortSignal
  ): Promise<void> {
    const expected = String(archive.archiveSha256 ?? '').trim().toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(expected) || !Number.isSafeInteger(archive.archiveSize) || archive.archiveSize < 0) {
      throw new CloudArchiveServiceError(
        'CLOUD_SHA256_MISMATCH',
        '归档记录的长度或 SHA-256 无效，拒绝提交清单或清理本地备份'
      )
    }
    // 带上限：远端若返回超长分块响应，在越界块处立即失败，不把启动恢复/人工恢复无限拖住
    const actual = await this.webdav.getFileSha256(blobRelPath(archive.gameId, archive.archiveId), {
      signal,
      maxBytes: archive.archiveSize
    })
    if (actual.sha256 !== expected) {
      throw new CloudArchiveServiceError(
        'CLOUD_SHA256_MISMATCH',
        '远端归档 SHA-256 校验失败，拒绝提交清单或清理本地备份'
      )
    }
    if (actual.bytes !== archive.archiveSize) {
      throw new CloudArchiveServiceError(
        'CLOUD_SHA256_MISMATCH',
        `远端归档字节数与 WAL 不符（期望 ${archive.archiveSize}，实际 ${actual.bytes}），拒绝提交清单或清理本地备份`
      )
    }
  }

  /**
   * 人工确认后的已提交事务收尾。归档型必须先从远端读回并核对内容，网络失败或内容不符时
   * 保持人工状态与备份原样；只有核验通过（或恢复型事务已校验过下载包）才允许删除本地备份。
   */
  public async completeCommittedRecovery(txId: string): Promise<boolean> {
    const tx = this.wal.readTransaction(txId)
    if (!tx) return false
    if (!tx.manifestCommitted || (tx.phase !== 'needs_manual_recovery' && tx.phase !== 'swapped')) return false
    if (tx.type === 'archive') await this.assertRemoteArchiveIntact(tx)
    // 核验通过后才切回 swapped；校验失败留在人工状态，不把待核对事务伪装成可自动收尾。
    this.wal.patchTransaction(txId, { phase: 'swapped', lastError: undefined })
    try {
      await this.wal.completeTransaction(txId)
    } catch (cleanupErr: any) {
      try {
        this.wal.patchTransaction(txId, {
          phase: 'needs_manual_recovery',
          lastError: `WAL 收尾清理失败：${cleanupErr?.code || cleanupErr?.message || cleanupErr}`
        })
      } catch (_) { /* 保留 swapped + committed，至少下次启动还能重试清理 */ }
      throw cleanupErr
    }
    return true
  }

  /**
   * 续传 swapped + manifestCommitted=false 的归档事务。
   * 单个事务失败只汇总，不阻塞其它事务，也不删除 WAL。
   */
  public resumeSwappedTransactions(): Promise<CloudResumeResult> {
    // 续传含远端 HEAD/清单读写，网络慢时可能持续数十秒；整段与清理、人工恢复及新任务入队互斥，
    // 并在第一次触碰磁盘前先从 WAL 建立锁定，不能等异步 recovery 返回后才上锁。
    return this.runMaintenanceExclusive('续传归档恢复', async () => {
      this.refreshRecoveryLocks()
      const summary = await this.wal.recoverPendingTransactions({
        beforeCleanupArchive: async (tx) => {
          await this.assertRemoteArchiveIntact(tx)
        }
      })
      this.rememberManualNotices(summary.manual)
      this.refreshRecoveryLocks()
      this.addManualLocks(summary.manual)
      try {
        return await this.resumeSwappedTransactionsLocked(summary)
      } finally {
        this.refreshRecoveryLocks()
        // 注入的 WAL 可能未把 manual 项保留在 listPendingTransactions 中，与开始时同样合并一次
        this.addManualLocks(summary.manual)
      }
    })
  }

  private async resumeSwappedTransactionsLocked(summary: WalRecoverySummary): Promise<CloudResumeResult> {
    // WAL 已通过注入钩子核验并自动收尾的事务同样属于本次续传完成项，不能悄悄消失
    const result: CloudResumeResult = { completed: [...summary.recovered], skipped: [], errors: [] }

    // 正常经本服务调用 recover 时已由钩子核验并收尾；这里仍处理未识别钩子的注入实现，
    // 任何待清理归档都必须先核验再 complete，未知状态一律保留现场。
    for (const txId of summary.pendingCommittedCleanup || []) {
      try {
        const tx = this.wal.readTransaction(txId)
        if (!tx) {
          result.errors.push({ txId, message: 'WAL 事务不存在' })
          continue
        }
        if (tx.type !== 'archive' || !tx.manifestCommitted || tx.phase !== 'swapped') {
          result.errors.push({ txId, code: 'CLOUD_MANUAL_RECOVERY_REQUIRED', message: 'WAL 状态不满足已提交归档的清理条件' })
          continue
        }
        await this.assertRemoteArchiveIntact(tx)
        await this.wal.completeTransaction(txId)
        result.completed.push(txId)
      } catch (err: any) {
        result.errors.push({ txId, code: asServiceError(err).code, message: err?.message || String(err) })
      }
    }

    for (const txId of summary.pendingManifestCommit) {
      try {
        const tx = this.wal.readTransaction(txId)
        if (!tx) {
          result.errors.push({ txId, message: 'WAL 事务不存在' })
          continue
        }
        if (tx.type === 'restore') {
          // 恢复不需要清单补提交；交换已完成即可收尾
          await this.wal.completeTransaction(txId)
          result.completed.push(txId)
          continue
        }
        if (tx.type !== 'archive') {
          result.errors.push({ txId, message: 'WAL 类型不支持续传' })
          continue
        }
        const head = await this.webdav.head(blobRelPath(tx.gameId, tx.archiveId))
        if (!head) {
          result.errors.push({
            txId,
            code: 'CLOUD_WEBDAV_HTTP_ERROR',
            message: `远端 blob 不存在，保留 WAL 待下次续传: ${tx.archiveId}`
          })
          continue
        }
        // 归档快照仍在本地 backupDir；恢复续传绝不能仅凭 HEAD 存在就把空 blob/半截上传写进清单并删备份。
        const remoteSize = contentLengthOf(head)
        if (remoteSize !== tx.archiveSize) {
          result.errors.push({
            txId,
            code: 'CLOUD_WEBDAV_HTTP_ERROR',
            message: `远端 blob 长度不符（期望 ${tx.archiveSize} 字节，实际 ${remoteSize ?? '未知'}），已保留 WAL 与本地备份待核对`
          })
          continue
        }
        // 恢复续传同样不能只凭长度相同就补提交；读取远端实际字节并核对 WAL 摘要后才触碰清单与备份
        await this.assertRemoteArchiveIntact(tx)
        const manifest = await this.webdav.getManifest(tx.gameId)
        const existing = manifest.entries[tx.modKey]
        // 墓碑保留旧 archiveId，同 id 只说明它曾指向同一归档对象，不代表本次归档已提交；
        // 按幂等跳过会把已删除条目当已提交并删掉唯一本地备份。
        if (!existing || existing.deleted === true || existing.archiveId !== tx.archiveId) {
          const entry = this.buildEntryFromWal(tx)
          await this.webdav.commitManifestAtomic(tx.gameId, (draft) => {
            draft.entries[tx.modKey] = entry
          })
        } else {
          result.skipped.push(txId)
        }
        this.wal.patchTransaction(txId, { manifestCommitted: true })
        await this.wal.completeTransaction(txId)
        result.completed.push(txId)
      } catch (err: any) {
        result.errors.push({
          txId,
          code: asServiceError(err).code,
          message: err?.message || String(err)
        })
      }
    }
    return result
  }

  private requireContext(gameId: string): CloudGameContext {
    const ctx = this.getGameContext(gameId)
    if (!ctx || !ctx.game?.id) {
      throw new CloudArchiveServiceError('CLOUD_NOT_CONFIGURED', `找不到游戏配置: ${gameId}`)
    }
    if (!ctx.cloud?.enabled) {
      throw new CloudArchiveServiceError('CLOUD_NOT_CONFIGURED', '云端冷归档未启用')
    }
    if (!ctx.game.modFolderPath) {
      throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', '游戏 Mod 根目录为空')
    }
    return ctx
  }

  private assertNotFixRunning(): void {
    if (this.isFixRunning()) {
      throw new CloudArchiveServiceError('CLOUD_FIX_RUNNING_CONFLICT', '修复/回滚任务正在运行，请稍后再试')
    }
  }

  private assertModNotBusy(modId: string): void {
    if (this.isModBusy(modId)) {
      throw new CloudArchiveServiceError('CLOUD_MOD_BUSY', '该 Mod 已有云任务正在执行')
    }
  }

  /**
   * 人工恢复锁定（needs_manual_recovery 的 modDir/backupDir）同样禁止入队；
   * 必须在创建任务之前拒绝，避免任务表里留下永远跑不通的条目。
   */
  private assertNotLocked(gameId: string, modFullPath: string): void {
    if (this.isModLocked(gameId, modFullPath)) {
      throw new CloudArchiveServiceError('CLOUD_MOD_BUSY', '该 Mod 处于人工恢复锁定或云任务中')
    }
  }

  private enqueueTask(input: {
    type: CloudTaskType
    ctx: CloudGameContext
    characterName: string
    rawName: string
    modFullPath: string
    confirmBaseModDisable: boolean
    forceReupload: boolean
  }): string {
    if (this.maintenanceRunning) {
      throw new CloudArchiveServiceError('CLOUD_MOD_BUSY', '云端维护操作进行中，暂不能启动云任务')
    }
    const taskId = `c-${this.newId()}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 120)
    const now = this.now().toISOString()
    const state: CloudTaskState = {
      taskId,
      gameId: input.ctx.game.id,
      modId: `${input.characterName}::${input.rawName}`,
      modName: input.rawName,
      characterName: input.characterName,
      type: input.type,
      phase: 'queued',
      percent: 0,
      bytesTransferred: 0,
      totalBytes: 0,
      speedBps: 0,
      createdAt: now,
      updatedAt: now
    }
    const task: InternalTask = {
      state,
      ctx: input.ctx,
      modRoot: input.ctx.game.modFolderPath,
      envRoot: input.ctx.envRoot,
      modFullPath: input.modFullPath,
      characterName: input.characterName,
      rawName: input.rawName,
      confirmBaseModDisable: input.confirmBaseModDisable,
      forceReupload: input.forceReupload,
      cancelled: false,
      finished: false,
      abort: new AbortController(),
      pauseRequested: false,
      phaseLocked: false,
      speedAnchorMs: 0,
      speedAnchorBytes: 0,
      lastEmitMs: -Infinity
    }
    this.tasks.set(taskId, task)
    this.queue.push(task)
    this.emit(task, true)
    void this.pump()
    return taskId
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift()!
        if (task.finished) continue
        await this.runTask(task)
      }
    } finally {
      this.pumping = false
    }
  }

  private async runTask(task: InternalTask): Promise<void> {
    if (task.cancelled) {
      this.finishTask(task, 'cancelled')
      return
    }
    try {
      this.updatePhase(task, 'preflight', 2)
      this.assertNotFixRunning()
      if (task.ctx.cloud.pauseWhenGameRunning) await this.waitForGameResume(task)
      await this.assertCredentials()
      if (task.state.type === 'archive') {
        await this.executeArchive(task)
      } else {
        await this.executeRestore(task)
      }
      this.finishTask(task, 'completed')
    } catch (err: any) {
      const cancellationError = task.cancelled || err instanceof TaskCancelledError
      const failure = cancellationError ? null : asServiceError(err)
      // 失败/取消在发终态前立即清未交换现场；清理失败只告警并保留 WAL 给启动恢复，不能覆盖原始错误
      await this.discardUnswappedWalQuietly(task)
      // 清理耗时期间 cancelTask 仍可能返回已受理；终态须与它一致，不能确认取消后仍发 failed
      if (cancellationError || task.cancelled) {
        this.finishTask(task, 'cancelled')
      } else {
        this.finishTask(task, 'failed', failure!.code, failure!.message, failure!.details)
      }
    } finally {
      await this.removeFileQuietly(task.tempArchivePath)
      task.tempArchivePath = undefined
    }
  }

  private async discardUnswappedWalQuietly(task: InternalTask): Promise<void> {
    try {
      await this.wal.discardUnswappedTransaction(task.state.taskId)
    } catch (err: any) {
      this.warn(`任务终止后清理未交换 WAL 残留失败（保留现场等待恢复）: ${err?.code || err?.message || err}`)
    }
  }

  private finishTask(
    task: InternalTask,
    phase: 'completed' | 'failed' | 'cancelled',
    errorCode?: CloudErrorCode,
    errorMessage?: string,
    errorDetails?: Record<string, unknown>
  ): void {
    if (task.finished) return
    task.finished = true
    // 任务已不在活动表内：正常收尾不再持有锁；若收尾失败留下 WAL，则立即转为恢复锁。
    // 对账是旁路加固，WAL 读目录异常不得阻断终态发射或让 waitForTask 永久悬挂；旧锁宁可保守保留。
    try {
      this.refreshRecoveryLocks()
    } catch (err: any) {
      this.warn(`任务终态刷新恢复锁失败: ${err?.code || err?.message || err}`)
    }
    task.errorDetails = errorDetails
    task.state.phase = phase
    task.state.percent = phase === 'completed' ? 100 : task.state.percent
    task.state.errorCode = errorCode
    task.state.errorMessage = errorMessage
    task.state.updatedAt = this.now().toISOString()
    this.emit(task, true)
    const waiters = this.waiters.get(task.state.taskId) || []
    this.waiters.delete(task.state.taskId)
    for (const resolve of waiters) resolve({ ...task.state })
  }

  private updatePhase(task: InternalTask, phase: CloudTaskPhase, percent: number): void {
    // 进入 swapping 的这一次调用仍受取消约束；此后 phaseLocked=true，
    // committing_manifest / completed 前的收尾段必须跑完（已交换必已提交）
    if (!task.phaseLocked) this.throwIfCancelled(task)
    task.state.phase = phase
    task.state.percent = Math.max(0, Math.min(100, Math.round(percent)))
    task.state.updatedAt = this.now().toISOString()
    if (phase === 'swapping') task.phaseLocked = true
    this.emit(task, true)
  }

  /** 相位切换与终态强制发射；进度回调走默认 200ms 节流 */
  private emit(task: InternalTask, force = false): void {
    if (!this.onTaskUpdate) return
    const nowMs = this.now().getTime()
    if (!force && nowMs - task.lastEmitMs < this.emitThrottleMs) return
    task.lastEmitMs = nowMs
    try {
      this.onTaskUpdate({ ...task.state })
    } catch (err: any) {
      this.warn(`任务状态回调失败: ${err?.message || err}`)
    }
  }

  /**
   * 传输进度：字节数随回调单调更新，速度按 SPEED_WINDOW_MS 窗口估算。
   * 首个样本只落锚点，避免把“从 0 到首块”的瞬时速度算成整段平均。
   */
  private reportTransferProgress(
    task: InternalTask,
    bytes: number,
    total: number,
    percentBase: number,
    percentSpan: number
  ): void {
    const transferred = Math.max(task.state.bytesTransferred, Math.max(0, bytes))
    task.state.bytesTransferred = transferred
    if (total > 0) task.state.totalBytes = total
    const denominator = total > 0 ? total : task.state.totalBytes
    if (denominator > 0) {
      const ratio = Math.min(1, transferred / denominator)
      task.state.percent = Math.min(percentBase + percentSpan, percentBase + Math.round(ratio * percentSpan))
    }
    task.state.speedBps = this.computeSpeedBps(task, transferred)
    task.state.updatedAt = this.now().toISOString()
    this.emit(task, false)
  }

  private resetSpeedWindow(task: InternalTask): void {
    task.speedAnchorMs = 0
    task.speedAnchorBytes = 0
    task.state.speedBps = 0
  }

  private computeSpeedBps(task: InternalTask, bytes: number): number {
    const nowMs = this.now().getTime()
    if (task.speedAnchorMs === 0) {
      task.speedAnchorMs = nowMs
      task.speedAnchorBytes = bytes
      return task.state.speedBps
    }
    const elapsed = nowMs - task.speedAnchorMs
    if (elapsed < SPEED_WINDOW_MS) return task.state.speedBps
    const delta = Math.max(0, bytes - task.speedAnchorBytes)
    task.speedAnchorMs = nowMs
    task.speedAnchorBytes = bytes
    return Math.round((delta / elapsed) * 1000)
  }

  private throwIfCancelled(task: InternalTask): void {
    if (task.cancelled || task.abort.signal.aborted) throw new TaskCancelledError()
  }

  /** watcher 订阅回调：任何处于可中断阶段且未锁定交换窗口的任务直接中断（F1/F2） */
  private handleWatcherPause(paused: boolean): void {
    if (!paused) return
    for (const task of this.tasks.values()) {
      if (task.finished || task.phaseLocked || !task.stageAbort) continue
      task.pauseRequested = true
      task.stageAbort.abort()
    }
  }

  private beginInterruptibleStage(task: InternalTask): AbortController {
    const controller = new AbortController()
    const handler = () => controller.abort()
    if (task.cancelled || task.abort.signal.aborted) {
      controller.abort()
    } else {
      task.abort.signal.addEventListener('abort', handler)
    }
    task.stageAbort = controller
    task.stageAbortHandler = handler
    // waitAtBoundary 返回到真正进入阶段之间仍有窗口：watcher 可能恰好在这期间置暂停，
    // 直接中止本阶段，避免先跑一段打包/上传再被下一次边界检查拦下
    if (this.watcher.isPaused() && !task.phaseLocked) {
      task.pauseRequested = true
      controller.abort()
    }
    return controller
  }

  private endInterruptibleStage(task: InternalTask): void {
    if (task.stageAbortHandler) {
      task.abort.signal.removeEventListener('abort', task.stageAbortHandler)
    }
    task.stageAbort = undefined
    task.stageAbortHandler = undefined
  }

  private shouldRetryAfterPause(task: InternalTask): boolean {
    return task.pauseRequested && !task.cancelled && !task.finished
  }

  /** 阶段边界兜底：watcher 轮询可能先于/晚于阶段切换，边界处再确认一次 */
  private async waitAtBoundary(task: InternalTask): Promise<void> {
    if (task.phaseLocked) return
    if (!this.watcher.isPaused()) return
    task.pauseRequested = true
    await this.waitForGameResume(task)
    task.pauseRequested = false
  }

  private async waitForGameResume(task: InternalTask): Promise<void> {
    if (!this.watcher.isPaused()) return
    this.updatePhase(task, 'paused_by_game', 0)
    while (this.watcher.isPaused()) {
      this.throwIfCancelled(task)
      await this.sleep(this.pausePollIntervalMs, task.abort.signal)
    }
    this.throwIfCancelled(task)
    this.updatePhase(task, 'preflight', 2)
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      signal.addEventListener('abort', done, { once: true })
    })
  }

  private async assertCredentials(): Promise<{ archivePassword: string }> {
    const webdavPassword = await this.credentials.getWebDavPassword()
    const archivePassword = await this.credentials.getArchivePassword()
    assertPassword(webdavPassword, 'WebDAV 密码')
    return {
      archivePassword: assertPassword(
        archivePassword,
        '归档密码',
        '归档密码未配置，请先在设置页保存归档包密码'
      )
    }
  }

  private async executeArchive(task: InternalTask): Promise<void> {
    const ctx = task.ctx
    let modDir = this.assertExistingModDir(task.modRoot, task.modFullPath)
    let details = this.modOps.getModDetails(modDir)
    const enabled = !path.basename(modDir).startsWith('DISABLED_')

    // 守卫必须在任何磁盘写（含规范停用）之前完成，避免预检失败留下半停用现场
    const { archivePassword } = await this.assertCredentials()
    const scan = await this.primitives.scanModAssets(modDir)
    if (scan.payloadFileCount === 0 || scan.unpackedSize <= 0) {
      throw new CloudArchiveServiceError('CLOUD_NOTHING_TO_ARCHIVE', '该 Mod 没有可归档的业务文件')
    }
    const tempRoot = resolveCloudTempRoot(task.modRoot)
    await this.assertFreeSpace(tempRoot, scan.unpackedSize * 1.1)

    const guard = enabled
      ? (this.modOps.getBaseModDisableGuard?.(task.characterName, task.rawName, task.modRoot) || null)
      : null
    if (guard?.needsConfirm && !task.confirmBaseModDisable) {
      const dependents = guard.enabledDependents || []
      const hint = dependents.length > 0 ? `：${dependents.slice(0, 8).join('、')}` : ''
      throw new CloudArchiveServiceError(
        'CLOUD_BASE_MOD_CONFIRM_REQUIRED',
        `停用基底 Mod 可能影响依赖它的其他 Mod，需要确认后再继续${hint}`,
        {
          namespace: guard.namespace,
          dependents,
          scanTruncated: guard.scanTruncated,
          reason: guard.reason
        }
      )
    }

    // ShaderCacheSettings.ini 是基底 Mod 的另一个判据：瘦身移出 payload 后 .ini 会消失，
    // 必须在此之前把标记固化进 mod.json，否则体检会误判为非基底 Mod。
    const hasShaderCache = fs.existsSync(toWinLongPath(path.join(modDir, 'ShaderCacheSettings.ini')))
    if ((details?.baseModInfo || hasShaderCache) && details?.metadata?.baseMod !== true) {
      this.saveModMetadata(modDir, { baseMod: true })
    }

    if (enabled) {
      const disabled = await this.modOps.disableMod({
        gameId: ctx.game.id,
        modRoot: task.modRoot,
        envRoot: task.envRoot,
        characterName: task.characterName,
        modName: task.rawName,
        modFullPath: modDir
      })
      if (!disabled.success || !disabled.newFullPath) {
        throw new CloudArchiveServiceError(
          'CLOUD_FS_LOCKED',
          `规范停用 Mod 失败: ${disabled.error || '目录可能被游戏占用'}`
        )
      }
      modDir = this.assertExistingModDir(task.modRoot, disabled.newFullPath)
      task.modFullPath = modDir
      details = this.modOps.getModDetails(modDir)
    }

    const localMeta = this.readModJson(modDir) || {}
    const localCloud = localMeta.cloudArchive || null
    const oldArchiveId = typeof localCloud?.archiveId === 'string' ? localCloud.archiveId : ''
    const nowIso = this.now().toISOString()

    // 停用动作会把目录整体改名，之前的预扫指纹可能已不代表当前内容；
    // 秒归档判定必须基于停用后的最新扫描（F4）。
    const decisionScan = await this.primitives.scanModAssets(modDir)

    let archiveId: string
    let archiveSha256: string
    let archiveSize: number
    let unpackedSize: number
    let unpackedFileCount: number
    let contentFingerprint: string
    let archivedAt = nowIso
    let instantArchive: boolean

    // 打包/上传/收尾与骨架准备被游戏运行态中断时，丢弃未交换现场并整段重试；
    // 只有进入 swapping 并加锁后才不可中断，因此最终收尾也留在同一可中止阶段内。
    const txId = task.state.taskId
    const siblings = this.wal.buildSiblingPaths(modDir, txId)
    for (;;) {
      await this.waitAtBoundary(task)
      const stage = this.beginInterruptibleStage(task)
      try {
        // 阶段创建与真正开始之间可能刚被 watcher 置暂停：不要先跑一段做工再中断
        if (stage.signal.aborted) throw createStageAbortedError()
        const instantHead = await this.tryInstantArchiveHead(ctx.game.id, localCloud, decisionScan, task.forceReupload, stage.signal)
        if (instantHead) {
          instantArchive = true
          archiveId = localCloud.archiveId
          archiveSha256 = localCloud.archiveSha256
          archiveSize = localCloud.archiveSize
          unpackedSize = localCloud.unpackedSize
          unpackedFileCount = localCloud.unpackedFileCount
          contentFingerprint = localCloud.contentFingerprint
          // archivedAt 表示首次归档时间，秒归档不得刷新为 now
          archivedAt = typeof localCloud.archivedAt === 'string' ? localCloud.archivedAt : nowIso
          task.state.instantArchive = true
          task.state.totalBytes = archiveSize
          task.state.bytesTransferred = archiveSize
          task.state.speedBps = 0
          if (stage.signal.aborted) throw createStageAbortedError()
          this.updatePhase(task, 'finalizing', 78)
          if (stage.signal.aborted) throw createStageAbortedError()
        } else {
          instantArchive = false
          task.state.instantArchive = false
          archiveId = this.newId()
          task.tempArchivePath = path.join(tempRoot, `${task.state.taskId}.7z`)
          await this.removeFileQuietly(task.tempArchivePath)
          if (stage.signal.aborted) throw createStageAbortedError()

          this.updatePhase(task, 'packing', 20)
          const packOptions: PackModArchiveOptions = {
            modDir,
            archivePath: task.tempArchivePath,
            password: archivePassword,
            compressionLevel: ctx.cloud.compressionLevel,
            signal: stage.signal
          }
          const packed: PackModArchiveResult = await this.primitives.packModArchive(packOptions)
          await this.primitives.verifyArchiveSha256(packed.archivePath, packed.sha256)
          // packModArchive 内部的 S1/S2 扫描才是打包内容的权威指纹；
          // 服务侧预扫与 pack 之间允许有业务文件变化，不再做跨扫描比较（F4）
          archiveSha256 = packed.sha256
          archiveSize = packed.archiveSize
          unpackedSize = packed.unpackedSize
          unpackedFileCount = packed.unpackedFileCount
          contentFingerprint = packed.contentFingerprint

          task.state.totalBytes = archiveSize
          task.state.bytesTransferred = 0
          this.resetSpeedWindow(task)
          this.updatePhase(task, 'uploading', 42)
          await this.webdav.putFile(blobRelPath(ctx.game.id, archiveId), packed.archivePath, {
            signal: stage.signal,
            onProgress: (bytes, total) => this.reportTransferProgress(task, bytes, total, 42, 30)
          })
          if (stage.signal.aborted) throw createStageAbortedError()
          task.state.bytesTransferred = archiveSize
          task.state.updatedAt = this.now().toISOString()
          this.emit(task, true)

          this.updatePhase(task, 'finalizing', 76)
          if (stage.signal.aborted) throw createStageAbortedError()
          const head = await this.webdav.head(blobRelPath(ctx.game.id, archiveId))
          if (contentLengthOf(head) !== archiveSize) {
            throw new CloudArchiveServiceError(
              'CLOUD_WEBDAV_HTTP_ERROR',
              '上传后远端 blob 缺失或长度不符'
            )
          }
          // 服务端可能返回 2xx 却保存了同长度的损坏内容；提交清单/删除本地原目录前必须回读实际摘要
          await this.assertRemoteArchiveIntact({ gameId: ctx.game.id, archiveId, archiveSha256, archiveSize }, stage.signal)
          // upload/finalizing 仍在可中断窗口：确认完成前游戏已启动时不得开始交换/提交
          if (stage.signal.aborted) throw createStageAbortedError()
        }

        // 最终收尾与骨架准备期间仍保持 stageAbort 活跃；暂停/取消必须在这里被截住，
        // 否则会漏成 phase 未锁但 WAL 已写、随后直接交换真实 Mod 目录。
        this.updatePhase(task, 'finalizing', 82)
        if (stage.signal.aborted) throw createStageAbortedError()
        const tx = this.wal.beginTransaction({
          txId,
          type: 'archive',
          gameId: ctx.game.id,
          modKey: task.state.modId,
          modDir,
          stageDir: siblings.stageDir,
          backupDir: siblings.backupDir,
          tempArchivePath: task.tempArchivePath,
          archiveId,
          archiveSha256,
          archiveSize,
          unpackedSize,
          unpackedFileCount,
          contentFingerprint,
          manifestCommitted: false
        })
        this.wal.updatePhase(txId, 'staging')

        await this.prepareArchivedSkeleton(task, modDir, siblings.stageDir, decisionScan, localMeta, {
          archiveId,
          archiveSha256,
          archiveSize,
          unpackedSize,
          unpackedFileCount,
          contentFingerprint,
          archivedAt,
          metaUpdatedAt: nowIso
        }, stage.signal)
        if (stage.signal.aborted) throw createStageAbortedError()

        // 复查与加锁之间没有 await，watcher/取消回调不可能在二者之间插入暂停
        this.updatePhase(task, 'swapping', 88)
        await this.wal.atomicSwapModDir(tx)
        break
      } catch (err) {
        if (this.shouldRetryAfterPause(task)) {
          // 可能已写 WAL staging：先丢弃可证明未交换的现场再等待恢复，
          // 否则重试会撞上旧 WAL 或把半成品 stage 留到交换前。
          await this.discardUnswappedWalQuietly(task)
          await this.removeFileQuietly(task.tempArchivePath)
          task.tempArchivePath = undefined
          await this.waitForGameResume(task)
          task.pauseRequested = false
          continue
        }
        throw err
      } finally {
        this.endInterruptibleStage(task)
      }
    }

    this.updatePhase(task, 'committing_manifest', 94)
    const entry = this.buildManifestEntry(task, modDir, localMeta, details, {
      archiveId,
      archiveSha256,
      archiveSize,
      unpackedSize,
      unpackedFileCount,
      contentFingerprint,
      archivedAt,
      metaUpdatedAt: nowIso
    })
    await this.webdav.commitManifestAtomic(ctx.game.id, (draft) => {
      draft.entries[entry.modKey] = entry
    })
    this.wal.patchTransaction(txId, { manifestCommitted: true })
    await this.wal.completeTransaction(txId)
    task.tempArchivePath = undefined

    if (oldArchiveId && oldArchiveId !== archiveId) {
      // 旧 blob 只做延迟异步清理：不阻塞完成回调，也留出窗口让上层观察“新旧并存”
      const timer = setTimeout(() => {
        void this.webdav.delete(blobRelPath(ctx.game.id, oldArchiveId)).catch((err: any) => {
          this.warn(`清理旧归档 blob 失败（可由孤儿清理兜底）: ${err?.message || err}`)
        })
      }, 0)
      timer.unref?.()
    }
    task.state.instantArchive = instantArchive
  }

  private async tryInstantArchiveHead(
    gameId: string,
    localCloud: any,
    scan: ModAssetClassification,
    forceReupload: boolean,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (forceReupload) return false
    if (localCloud?.status !== 'local_synced') return false
    if (
      typeof localCloud.archiveId !== 'string' ||
      typeof localCloud.archiveSha256 !== 'string' ||
      typeof localCloud.archiveSize !== 'number' ||
      !Number.isFinite(localCloud.archiveSize) ||
      localCloud.archiveSize < 0
    ) {
      return false
    }
    // 秒归档会把这些字段直接写回清单/WAL；缺失或非法时宁可重打包，也不落脏数据
    if (
      typeof localCloud.unpackedSize !== 'number' ||
      !Number.isFinite(localCloud.unpackedSize) ||
      localCloud.unpackedSize < 0 ||
      typeof localCloud.unpackedFileCount !== 'number' ||
      !Number.isFinite(localCloud.unpackedFileCount) ||
      localCloud.unpackedFileCount < 0
    ) {
      return false
    }
    if (localCloud.contentFingerprint !== scan.contentFingerprint) return false
    const archiveRelPath = blobRelPath(gameId, localCloud.archiveId)
    let head: { headers: Record<string, string | string[] | undefined> } | null
    try {
      head = await this.webdav.head(archiveRelPath)
    } catch (err: any) {
      if (signal?.aborted) throw err
      if (this.isArchiveBlobGoneError(err)) {
        this.warn(`秒归档跳过：旧远端归档不可用（${localCloud.archiveId}），改为重新打包上传`)
        return false
      }
      throw err
    }
    if (signal?.aborted) throw createStageAbortedError()
    if (contentLengthOf(head) !== localCloud.archiveSize) return false
    try {
      // 秒归档会立刻把本地原目录换成骨架；仅凭 HEAD 长度相同就信任旧 blob 等于拿损坏远端替换唯一本地副本
      await this.assertRemoteArchiveIntact({
        gameId,
        archiveId: localCloud.archiveId,
        archiveSha256: localCloud.archiveSha256,
        archiveSize: localCloud.archiveSize
      }, signal)
      return true
    } catch (err: any) {
      if (signal?.aborted) throw err
      const oldBlobUnusable =
        (err instanceof CloudArchiveServiceError && err.code === 'CLOUD_SHA256_MISMATCH') ||
        this.isArchiveBlobGoneError(err)
      if (oldBlobUnusable) {
        // 本地内容仍完整且指纹未变：旧包摘要不符或 HEAD/GET 判定不存在，放弃引用并走正常打包上传签发新 archiveId
        this.warn(`秒归档跳过：旧远端归档不可用（${localCloud.archiveId}），改为重新打包上传`)
        return false
      }
      // 网络/鉴权/取消等无法得出结论的失败直接上抛，不拿本地唯一副本冒险交换或提交
      throw err
    }
  }

  /** 仅 404/410 说明旧 blob 已不可用；网络、鉴权与取消错误必须原样传播 */
  private isArchiveBlobGoneError(err: any): boolean {
    if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return false
    if (err?.code !== 'CLOUD_WEBDAV_HTTP_ERROR') return false
    const httpStatus = err?.details?.httpStatus
    return httpStatus === 404 || httpStatus === 410
  }

  private async executeRestore(task: InternalTask): Promise<void> {
    const ctx = task.ctx
    const modDir = this.assertExistingModDir(task.modRoot, task.modFullPath)
    const localMeta = this.readModJson(modDir) || {}
    let cloud = localMeta.cloudArchive
    if (
      !cloud ||
      typeof cloud.archiveId !== 'string' ||
      typeof cloud.archiveSha256 !== 'string' ||
      typeof cloud.archiveSize !== 'number'
    ) {
      // §4.4.4 允许本地 mod.json 缺失时回退缓存/远端清单
      const manifest = await this.webdav.getManifest(ctx.game.id)
      const entry = manifest.entries[task.state.modId]
      if (entry && !entry.deleted) {
        cloud = {
          schemaVersion: 1,
          status: 'local_synced',
          archiveId: entry.archiveId,
          archiveSha256: entry.archiveSha256,
          archiveSize: entry.archiveSize,
          unpackedSize: entry.unpackedSize,
          unpackedFileCount: entry.unpackedFileCount,
          contentFingerprint: entry.contentFingerprint,
          archivedAt: entry.archivedAt,
          metaUpdatedAt: entry.metaUpdatedAt,
          metaDirty: false
        }
      }
    }
    if (
      !cloud ||
      typeof cloud.archiveId !== 'string' ||
      typeof cloud.archiveSha256 !== 'string' ||
      typeof cloud.archiveSize !== 'number'
    ) {
      throw new CloudArchiveServiceError('CLOUD_MANIFEST_CORRUPTED', '本地与远端清单均缺少归档信息，无法恢复')
    }

    const { archivePassword } = await this.assertCredentials()
    const tempRoot = resolveCloudTempRoot(task.modRoot)
    task.tempArchivePath = path.join(tempRoot, `${task.state.taskId}.7z`)
    await this.removeFileQuietly(task.tempArchivePath)
    await this.assertFreeSpace(
      tempRoot,
      cloud.archiveSize + (cloud.unpackedSize || 0) * 1.2
    )

    task.state.totalBytes = cloud.archiveSize
    // 下载阶段同样允许被游戏运行态中断；恢复后整包重下，不留半包
    for (;;) {
      await this.waitAtBoundary(task)
      const stage = this.beginInterruptibleStage(task)
      try {
        if (stage.signal.aborted) throw createStageAbortedError()
        task.state.bytesTransferred = 0
        this.resetSpeedWindow(task)
        this.updatePhase(task, 'downloading', 10)
        await this.downloader.downloadFile(
          blobRelPath(ctx.game.id, cloud.archiveId),
          task.tempArchivePath!,
          (bytes, total) => this.reportTransferProgress(task, bytes, total, 10, 50),
          stage.signal
        )
        break
      } catch (err) {
        if (this.shouldRetryAfterPause(task)) {
          await this.removeFileQuietly(task.tempArchivePath)
          await this.waitForGameResume(task)
          task.pauseRequested = false
          continue
        }
        throw err
      } finally {
        this.endInterruptibleStage(task)
      }
    }

    this.updatePhase(task, 'verifying', 64)
    try {
      await this.primitives.verifyArchiveSha256(task.tempArchivePath!, cloud.archiveSha256)
    } catch (err) {
      await this.removeFileQuietly(task.tempArchivePath)
      throw asServiceError(err, 'CLOUD_SHA256_MISMATCH')
    }

    const txId = task.state.taskId
    const siblings = this.wal.buildSiblingPaths(modDir, txId)
    const tx = this.wal.beginTransaction({
      txId,
      type: 'restore',
      gameId: ctx.game.id,
      modKey: task.state.modId,
      modDir,
      stageDir: siblings.stageDir,
      backupDir: siblings.backupDir,
      tempArchivePath: task.tempArchivePath,
      archiveId: cloud.archiveId,
      archiveSha256: cloud.archiveSha256,
      archiveSize: cloud.archiveSize,
      unpackedSize: cloud.unpackedSize || 0,
      unpackedFileCount: cloud.unpackedFileCount || 0,
      contentFingerprint: cloud.contentFingerprint || '',
      manifestCommitted: false
    })
    this.wal.updatePhase(txId, 'staging')

    // 解包可能持续数分钟，必须响应游戏启动暂停；半成品只在 stage，重跑前整目录清掉，
    // 已下载并校验过的归档包保留在原临时路径，恢复后无需重下。
    // 扫描/保留元数据回填也在同一可中断窗口内，交换前复查 abort 后才允许 phaseLocked 生效。
    for (;;) {
      await this.waitAtBoundary(task)
      const stage = this.beginInterruptibleStage(task)
      try {
        if (stage.signal.aborted) throw createStageAbortedError()
        this.updatePhase(task, 'extracting', 76)
        await fs.promises.rm(toWinLongPath(siblings.stageDir), { recursive: true, force: true })
        const extractOptions: ExtractModArchiveOptions = {
          archivePath: task.tempArchivePath!,
          stageDir: siblings.stageDir,
          password: archivePassword,
          signal: stage.signal
        }
        await this.primitives.extractModArchive(extractOptions)
        if (stage.signal.aborted) throw createStageAbortedError()

        // 本地骨架优先：归档包里的历史元数据不得覆盖本地最新修改
        const localScan = await this.primitives.scanModAssets(modDir)
        if (stage.signal.aborted) throw createStageAbortedError()
        await this.copyPreservedFiles(modDir, siblings.stageDir, localScan.preserveRelPaths)
        if (stage.signal.aborted) throw createStageAbortedError()
        this.writeRestoredCloudMeta(siblings.stageDir, modDir, cloud)
        if (stage.signal.aborted) throw createStageAbortedError()

        // 复查与加锁之间没有 await，watcher 回调不可能在二者之间插入暂停
        this.updatePhase(task, 'swapping', 88)
        break
      } catch (err) {
        if (this.shouldRetryAfterPause(task)) {
          await this.waitForGameResume(task)
          task.pauseRequested = false
          continue
        }
        throw err
      } finally {
        this.endInterruptibleStage(task)
      }
    }
    await this.wal.atomicSwapModDir(tx)

    this.updatePhase(task, 'committing_manifest', 94)
    await this.syncManifestMetaAfterRestore(task, modDir)
    this.wal.patchTransaction(txId, { manifestCommitted: true })
    await this.wal.completeTransaction(txId)
    task.tempArchivePath = undefined
  }

  private writeRestoredCloudMeta(stageDir: string, sourceDir: string, cloud: any): void {
    const stageMeta = this.readModJson(stageDir)
    const sourceMeta = this.readModJson(sourceDir)
    const meta = stageMeta || sourceMeta || {}
    const nextCloud = {
      ...cloud,
      status: 'local_synced',
      metaDirty: Boolean(sourceMeta?.cloudArchive?.metaDirty)
    }
    fs.writeFileSync(
      toWinLongPath(path.join(stageDir, 'mod.json')),
      JSON.stringify({ ...meta, cloudArchive: nextCloud }, null, 2),
      'utf8'
    )
  }

  private async prepareArchivedSkeleton(
    task: InternalTask,
    modDir: string,
    stageDir: string,
    scan: ModAssetClassification,
    localMeta: Record<string, any>,
    cloudValues: {
      archiveId: string
      archiveSha256: string
      archiveSize: number
      unpackedSize: number
      unpackedFileCount: number
      contentFingerprint: string
      archivedAt: string
      metaUpdatedAt: string
    },
    signal?: AbortSignal
  ): Promise<void> {
    const throwIfAborted = () => {
      if (signal?.aborted) throw createStageAbortedError()
    }
    throwIfAborted()
    await fs.promises.rm(toWinLongPath(stageDir), { recursive: true, force: true })
    throwIfAborted()
    await fs.promises.mkdir(toWinLongPath(stageDir), { recursive: true })
    throwIfAborted()
    await this.copyPreservedFiles(modDir, stageDir, scan.preserveRelPaths, signal)
    throwIfAborted()
    const nextMeta = {
      ...localMeta,
      cloudArchive: {
        schemaVersion: 1,
        status: 'archived',
        ...cloudValues,
        metaDirty: false
      }
    }
    fs.writeFileSync(
      toWinLongPath(path.join(stageDir, 'mod.json')),
      JSON.stringify(nextMeta, null, 2),
      'utf8'
    )
  }

  private async copyPreservedFiles(
    sourceDir: string,
    targetDir: string,
    relPaths: readonly string[],
    signal?: AbortSignal
  ): Promise<void> {
    const throwIfAborted = () => {
      if (signal?.aborted) throw createStageAbortedError()
    }
    for (const relPath of relPaths) {
      throwIfAborted()
      if (relPath === '.lz_images') continue
      const source = path.join(sourceDir, ...relPath.split('/'))
      if (!resolvePathInsideRoot(sourceDir, source)) continue
      let stat: fs.Stats
      try {
        stat = await fs.promises.lstat(toWinLongPath(source))
      } catch {
        continue
      }
      throwIfAborted()
      if (!stat.isFile() || stat.isSymbolicLink()) continue
      const target = path.join(targetDir, ...relPath.split('/'))
      if (!resolvePathInsideRoot(targetDir, target)) continue
      await fs.promises.mkdir(toWinLongPath(path.dirname(target)), { recursive: true })
      throwIfAborted()
      await fs.promises.copyFile(toWinLongPath(source), toWinLongPath(target))
      throwIfAborted()
    }
  }

  private buildManifestEntry(
    task: InternalTask,
    modDir: string,
    localMeta: Record<string, any>,
    details: CloudModDetails | null,
    cloudValues: {
      archiveId: string
      archiveSha256: string
      archiveSize: number
      unpackedSize: number
      unpackedFileCount: number
      contentFingerprint: string
      archivedAt: string
      metaUpdatedAt: string
    }
  ): CloudManifestEntry {
    const snapshot = this.buildMetaSnapshot(modDir, localMeta, details)
    return {
      modKey: task.state.modId,
      characterName: task.characterName,
      folderName: task.rawName,
      displayName: String(localMeta.name || details?.name || task.rawName),
      archiveId: cloudValues.archiveId,
      archiveSha256: cloudValues.archiveSha256,
      archiveSize: cloudValues.archiveSize,
      unpackedSize: cloudValues.unpackedSize,
      unpackedFileCount: cloudValues.unpackedFileCount,
      contentFingerprint: cloudValues.contentFingerprint,
      archivedAt: cloudValues.archivedAt,
      metaUpdatedAt: cloudValues.metaUpdatedAt,
      metaSnapshot: snapshot
    }
  }

  private buildEntryFromWal(tx: WalTransaction): CloudManifestEntry {
    const meta = this.readModJson(tx.modDir) || {}
    const [characterName, folderName] = tx.modKey.split('::')
    const snapshot = this.buildMetaSnapshot(tx.modDir, meta, null)
    return {
      modKey: tx.modKey,
      characterName: characterName || '',
      folderName: folderName || path.basename(tx.modDir).replace(/^DISABLED_/, ''),
      displayName: String(meta.name || folderName || tx.modKey),
      archiveId: tx.archiveId,
      archiveSha256: tx.archiveSha256,
      archiveSize: tx.archiveSize,
      unpackedSize: tx.unpackedSize,
      unpackedFileCount: tx.unpackedFileCount,
      contentFingerprint: tx.contentFingerprint,
      archivedAt: tx.createdAt,
      metaUpdatedAt: tx.updatedAt,
      metaSnapshot: snapshot
    }
  }

  private buildMetaSnapshot(
    modDir: string,
    meta: Record<string, any>,
    details: CloudModDetails | null
  ): CloudManifestMetaSnapshot {
    const coverCandidate = details?.coverPath
      ? path.relative(modDir, details.coverPath).split(path.sep).join('/')
      : meta.coverImage
    const coverFileName = normalizeCoverRelPath(modDir, coverCandidate) || undefined
    return {
      name: typeof meta.name === 'string' ? meta.name : undefined,
      originalName: typeof meta.originalName === 'string' ? meta.originalName : undefined,
      author: typeof meta.author === 'string' ? meta.author : undefined,
      version: typeof meta.version === 'string' ? meta.version : undefined,
      description: typeof meta.description === 'string' ? meta.description : undefined,
      sourceUrl: typeof meta.sourceUrl === 'string' ? meta.sourceUrl : undefined,
      modId: typeof meta.modId === 'number' ? meta.modId : undefined,
      appearanceSectionId: typeof meta.appearanceSectionId === 'string' ? meta.appearanceSectionId : undefined,
      baseMod: typeof meta.baseMod === 'boolean' ? meta.baseMod : undefined,
      modBroken: typeof meta.modBroken === 'boolean' ? meta.modBroken : undefined,
      brokenReason: typeof meta.brokenReason === 'string' ? meta.brokenReason : undefined,
      brokenDate: typeof meta.brokenDate === 'string' ? meta.brokenDate : undefined,
      tags: Array.isArray(meta.tags) ? meta.tags : undefined,
      coverFileName,
      persistLock: sanitizePersistLock(meta.persistLock)
    }
  }

  private async syncManifestMetaAfterRestore(task: InternalTask, modDir: string): Promise<void> {
    try {
      const meta = this.readModJson(modDir) || {}
      const snapshot = this.buildMetaSnapshot(modDir, meta, this.modOps.getModDetails(modDir))
      const metaUpdatedAt = this.now().toISOString()
      await this.webdav.commitManifestAtomic(task.ctx.game.id, (draft) => {
        const entry = draft.entries[task.state.modId]
        if (!entry) return
        draft.entries[task.state.modId] = {
          ...entry,
          metaUpdatedAt,
          metaSnapshot: snapshot
        }
      })
    } catch (err: any) {
      this.warn(`恢复后同步清单元数据失败（本地已恢复）: ${err?.message || err}`)
    }
  }

  private async createSkeleton(modDir: string, entry: CloudManifestEntry): Promise<void> {
    await fs.promises.mkdir(toWinLongPath(modDir), { recursive: true })
    const snapshot = entry.metaSnapshot || {}
    const coverFileName = normalizeCoverRelPath(modDir, snapshot.coverFileName) || undefined
    const skeletonLock = sanitizePersistLock(snapshot.persistLock)
    const cloudArchive = {
      schemaVersion: 1,
      status: 'archived',
      archiveId: entry.archiveId,
      archiveSha256: entry.archiveSha256,
      archiveSize: entry.archiveSize,
      unpackedSize: entry.unpackedSize,
      unpackedFileCount: entry.unpackedFileCount,
      contentFingerprint: entry.contentFingerprint,
      archivedAt: entry.archivedAt,
      metaUpdatedAt: entry.metaUpdatedAt,
      metaDirty: false
    }
    const modJson: Record<string, unknown> = {
      name: snapshot.name || entry.displayName,
      originalName: snapshot.originalName,
      author: snapshot.author,
      version: snapshot.version,
      description: snapshot.description,
      sourceUrl: snapshot.sourceUrl,
      modId: snapshot.modId,
      appearanceSectionId: snapshot.appearanceSectionId,
      baseMod: snapshot.baseMod,
      modBroken: snapshot.modBroken,
      brokenReason: snapshot.brokenReason,
      brokenDate: snapshot.brokenDate,
      coverImage: coverFileName,
      // 骨架必须带锁定快照：归档后 mod.json 只剩骨架，丢了就等于跨设备恢复后锁定值消失。
      // 远端清单是不可信输入，读侧也过一遍清洗，防止手改清单把非法值带进 d3dx_user.ini
      ...(skeletonLock ? { persistLock: skeletonLock } : {}),
      cloudArchive
    }
    fs.writeFileSync(
      toWinLongPath(path.join(modDir, 'mod.json')),
      JSON.stringify(modJson, null, 2),
      'utf8'
    )
    const compat = {
      modBroken: snapshot.modBroken,
      brokenReason: snapshot.brokenReason,
      brokenDate: snapshot.brokenDate,
      appearanceSectionId: snapshot.appearanceSectionId
    }
    fs.writeFileSync(
      toWinLongPath(path.join(modDir, 'tags.json')),
      JSON.stringify({ qaqm: compat, lz: { ...compat }, tags: snapshot.tags || [] }, null, 2),
      'utf8'
    )
  }

  private linkExistingMod(modDir: string, entry: CloudManifestEntry): void {
    const meta = this.readModJson(modDir) || {}
    const prevDirty = Boolean(meta.cloudArchive?.metaDirty)
    this.saveModMetadata(modDir, {
      cloudArchive: {
        schemaVersion: 1,
        status: 'local_synced',
        archiveId: entry.archiveId,
        archiveSha256: entry.archiveSha256,
        archiveSize: entry.archiveSize,
        unpackedSize: entry.unpackedSize,
        unpackedFileCount: entry.unpackedFileCount,
        contentFingerprint: entry.contentFingerprint,
        archivedAt: entry.archivedAt,
        metaUpdatedAt: entry.metaUpdatedAt,
        metaDirty: prevDirty
      }
    })
  }

  private saveModMetadata(modDir: string, patch: Record<string, unknown>): void {
    const ok = this.modOps.saveModMetadata(modDir, patch)
    if (!ok) throw new CloudArchiveServiceError('CLOUD_FS_LOCKED', `写入 mod.json 失败: ${modDir}`)
  }

  private readModJson(modDir: string): Record<string, any> | null {
    const filePath = path.join(modDir, 'mod.json')
    try {
      const parsed = JSON.parse(fs.readFileSync(toWinLongPath(filePath), 'utf8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  private resolveLocalModDir(
    ctx: CloudGameContext,
    characterName: string,
    rawName: string,
    explicitPath: string | undefined,
    prefer: 'enabled' | 'disabled'
  ): string {
    const modRoot = ctx.game.modFolderPath
    if (explicitPath) {
      const inside = resolvePathInsideRoot(modRoot, explicitPath)
      if (!inside) {
        throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', `Mod 路径越界: ${explicitPath}`)
      }
      return this.assertExistingModDir(modRoot, inside)
    }
    const enabledPath = path.join(modRoot, characterName, rawName)
    const disabledPath = path.join(modRoot, characterName, `DISABLED_${rawName}`)
    const enabledExists = this.isDirectory(enabledPath)
    const disabledExists = this.isDirectory(disabledPath)
    if (enabledExists && disabledExists) {
      throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', '启用与停用目录同时存在，拒绝操作')
    }
    const candidate = prefer === 'disabled'
      ? (disabledExists ? disabledPath : enabledPath)
      : (enabledExists ? enabledPath : disabledPath)
    if (!enabledExists && !disabledExists) {
      throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', `Mod 目录不存在: ${candidate}`)
    }
    return this.assertExistingModDir(modRoot, candidate)
  }

  private assertExistingModDir(modRoot: string, target: string): string {
    const inside = resolvePathInsideRoot(modRoot, target)
    if (!inside) {
      throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', `Mod 路径越界: ${target}`)
    }
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(toWinLongPath(inside))
    } catch {
      throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', `Mod 目录不存在: ${inside}`)
    }
    if (stat.isSymbolicLink()) {
      throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', `Mod 目录不能是符号链接: ${inside}`)
    }
    if (!stat.isDirectory()) {
      throw new CloudArchiveServiceError('CLOUD_INVALID_PATH', `Mod 路径不是目录: ${inside}`)
    }
    return inside
  }

  private async assertFreeSpace(dir: string, requiredBytes: number): Promise<void> {
    const freeBytes = await probeFreeDiskBytes(dir)
    if (freeBytes === null) {
      // 写满磁盘可能毁掉或半毁当前 Mod；无法确认可用空间时必须停在停用/下载之前
      throw new CloudArchiveServiceError(
        'CLOUD_DISK_SPACE_CHECK_UNAVAILABLE',
        '无法确认临时目录所在磁盘的剩余空间，已停止操作以免写满磁盘；请稍后重试或检查磁盘状态'
      )
    }
    if (freeBytes < requiredBytes) {
      throw new CloudArchiveServiceError(
        'CLOUD_DISK_SPACE_INSUFFICIENT',
        `磁盘剩余空间不足：需要 ${Math.ceil(requiredBytes)} 字节，可用 ${Math.floor(freeBytes)} 字节`
      )
    }
  }

  private isDirectory(target: string): boolean {
    try {
      return fs.lstatSync(toWinLongPath(target)).isDirectory()
    } catch {
      return false
    }
  }

  private firstExistingDirectory(paths: string[]): string | null {
    for (const candidate of paths) {
      if (this.isDirectory(candidate) && !fs.lstatSync(toWinLongPath(candidate)).isSymbolicLink()) {
        return candidate
      }
    }
    return null
  }

  private async removeFileQuietly(filePath: string | undefined): Promise<void> {
    if (!filePath) return
    await fs.promises.rm(toWinLongPath(filePath), { force: true }).catch(() => {})
  }

  private warn(message: string): void {
    console.warn(`[cloud-archive-service] ${message}`)
  }
}
