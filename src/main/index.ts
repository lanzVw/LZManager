import { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, shell, dialog, nativeImage, net, session } from 'electron'
import crypto from 'crypto'
import path from 'path'
import fs from 'fs'
// 为什么不用 app.getVersion()：直接运行 electron ./dist/main/index.cjs 时它返回 Electron 自身版本
// （如 44.5.1），而不是应用版本。构建期从 package.json 内联版本号才能同时覆盖开发与打包。
import packageJson from '../../package.json'
import { guardProcessStdio } from './process-stdio-guard'

// 必须早于任何 console.*：终端/脚本退出后管道已断，之后主进程的普通日志也会触发 EPIPE 并被当成内部错误弹框
guardProcessStdio()

// 强制为 Windows 任务栏注册专属 AppUserModelId，彻底解除与默认 electron.exe 图标的关联
if (process.platform === 'win32' && app) {
  app.setAppUserModelId('com.lz.manager.v1')
}

import { ConfigStore } from '../core/config-store'
import { ModEngine } from '../core/mod-engine'
import { PresetEngine } from '../core/preset-engine'
import { GameLauncher } from '../core/game-launcher'
import { getCharactersForGame, normalizeCharacterName, detectCharacterForMod } from '../core/characters-data'
import { searchMods, getModDetails, installMod, checkModUpdate, checkAllModsUpdates, sweepStaleDownloadDirs, inspectInstalledMod } from '../core/gamebanana-service'
import { translateModDetails } from '../core/translate-service'
import { setHttpFetch } from '../core/http-client'
import { PersistBridgeManager } from '../core/persist-bridge'
import { applyPersistLiveValue } from '../core/persist-live-apply'
import {
  PersistHotkeyBridge,
  tryApplyPreparedPersistHotkey
} from '../core/persist-hotkey-bridge'
import { autoTranslateModConfig, saveCustomVariableAlias } from '../core/mod-translator'
import {
  evaluateKeyDispatch,
  sanitizeProcessName,
  shouldProbeGamePid,
  classifyPidProbeError,
  GAME_FOREGROUND_PID_MAX_AGE_MS,
  GAME_FOREGROUND_PID_MAX_AGE_SELF_MS
} from '../core/hotkey-dispatch'
import { createDefaultCloudArchiveConfig } from '../core/types'
import type {
  CloudArchiveConfig,
  CloudErrorCode,
  CloudStateChangedEvent,
  CloudTaskState,
  GameConfig as CloudGameConfig,
  PresetApplyMode,
  PresetApplyResult,
  PresetChangeReason,
  WalRecoveryItem
} from '../core/types'
import type { ModExclusivityMode } from '../core/types'
import { getLegacyQaqUserDataDir, getLzUserDataDir, resolveModFixerUserDataDir, resolvePathInsideRoot, toWinLongPath } from '../core/user-paths'
import { findLogicalModDirs, stripDisabledPrefixes as stripDisabledPrefix } from '../core/mod-dir-discovery'
import { migrateLegacyUserData } from './user-data-migration'
import {
  CloudArchiveService,
  type CloudBlobDownloader,
  type CloudGameContext,
  type CloudWebDavApi
} from '../core/cloud-archive-service'
import { CloudWebDavClient } from '../core/cloud-webdav'
import {
  listPendingTransactions,
  listQuarantinedWalFiles,
  readTransaction,
  rollbackManualTransaction
} from '../core/cloud-wal'
import { CloudSecretStore } from './cloud-secret-store'
import { CloudGameWatcher } from './cloud-game-watcher'
import { createCloudModOps } from './cloud-mod-ops'
import { sanitizeCloudArchivePatch } from './cloud-config-sanitize'
import { resolveCloudTaskStateTransition } from './cloud-task-state-event'
import { GameLifecycleService, shouldCleanupGameExitUi } from './game-lifecycle-service'
import { GameProcessHelperAdapter } from './game-process-helper'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null

// Chromium profile、日志和修复器数据必须先统一到同一目录，否则开发态会继续落在
// Electron 默认 profile，而配置又写在 QAQManager，迁移后状态再次分叉。
const lzUserDataDir = getLzUserDataDir()
let userDataPathReady = false
try {
  fs.mkdirSync(lzUserDataDir, { recursive: true })
  app.setPath('userData', lzUserDataDir)
  userDataPathReady = true
} catch (err) {
  console.error('[LZ Main] Failed to set userData path, fallback to existing profile:', err)
}

// 单实例锁 - 彻底解决多开报错，已启动时直接唤醒并置顶窗口
const syncLog = (msg: string) => {
  try { fs.writeSync(1, `[LZ Main] ${msg}\n`) } catch (_) {}
}
syncLog(`bootstrap pid=${process.pid} argv=${JSON.stringify(process.argv.slice(1, 3))}`)
let hasSingleInstanceLock = false
if (app) {
  syncLog('before requestSingleInstanceLock')
  const gotTheLock = app.requestSingleInstanceLock()
  syncLog(`after requestSingleInstanceLock gotTheLock=${gotTheLock}`)
  if (!gotTheLock) {
    syncLog('quitting: another instance holds the lock')
    app.quit()
  } else {
    hasSingleInstanceLock = true
    app.on('second-instance', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.setAlwaysOnTop(true)
        mainWindow.focus()
        mainWindow.setAlwaysOnTop(false)
      }
    })
  }
}

if (hasSingleInstanceLock) {
  const migration = migrateLegacyUserData({
    sourceDir: getLegacyQaqUserDataDir(),
    targetDir: lzUserDataDir
  })
  if (migration.error) {
    syncLog(`legacy user data migration failed: ${migration.error}`)
  } else if (migration.migrated) {
    syncLog(`legacy user data ready: copied=${migration.copied.length} skipped=${migration.skipped.length}`)
  } else {
    syncLog('no legacy QAQManager data to migrate')
  }
  if (!userDataPathReady) {
    syncLog('userData path was not switched; ConfigStore will use legacy fallback if needed')
  }
}

process.on('uncaughtException', (err) => {
  console.error('[LZ Main] Uncaught Exception:', err)
  logFatal('uncaughtException', err)
})

process.on('unhandledRejection', (reason) => {
  console.error('[LZ Main] Unhandled Rejection:', reason)
  logFatal('unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)))
})

/**
 * 把主进程致命错误写入本地日志并弹一次系统错误框（限流），
 * 避免生产 GUI 环境下"功能坏了但完全不可见"。
 */
let fatalDialogShown = 0
function logFatal(kind: string, err: Error) {
  try {
    const logDir = app?.getPath ? app.getPath('userData') : process.cwd()
    const logPath = path.join(logDir, 'lz-main-error.log')
    const line = `[${new Date().toISOString()}] ${kind}: ${err.stack || err.message}\n`
    fs.appendFileSync(logPath, line, 'utf8')
    if (Date.now() - fatalDialogShown > 60000) {
      fatalDialogShown = Date.now()
      dialog.showErrorBox('LZ Manager 遇到内部错误', `${err.message}\n\n详细信息已写入:\n${logPath}`)
    }
  } catch (_) {
    /* 日志失败时静默，避免二次异常 */
  }
}


// 计算指定游戏的 3DMigoto / XXMI 运行环境根目录
function getEnvRootForGame(game: any): string {
  if (!game) return ''
  if (game.modFolderPath) {
    const parent = path.dirname(game.modFolderPath)
    if (
      fs.existsSync(path.join(parent, 'd3dx.ini')) ||
      fs.existsSync(path.join(parent, 'qaqm')) ||
      fs.existsSync(path.join(parent, 'lz'))
    ) {
      return parent
    }
    if (fs.existsSync(path.join(game.modFolderPath, 'd3dx.ini'))) {
      return game.modFolderPath
    }
    return parent
  }
  if (game.modLoaderPath) {
    return path.dirname(game.modLoaderPath)
  }
  return ''
}

// 核心引擎初始化
const configStore = new ConfigStore()
const activeGame = configStore.getActiveGame()
const persistBridgeManager = new PersistBridgeManager()
const persistHotkeyBridge = new PersistHotkeyBridge()
const modEngine = new ModEngine(
  activeGame ? activeGame.modFolderPath : '',
  configStore.getConfig().exclusivityMode ?? 'section'
)
const initialEnvRoot = getEnvRootForGame(activeGame)
modEngine.setPersistBridge(
  persistBridgeManager,
  initialEnvRoot,
  configStore.getConfig().persistBridgeEnabled ?? true,
  configStore.getConfig().persistBridgeCacheSize ?? 12
)
const presetEngine = new PresetEngine(configStore, modEngine)

import { OverlayManager } from './overlay-manager'
import { ControllerService } from './controller-service'
import { ImportEngine } from '../core/import-engine'
import { ConflictDetector } from '../core/conflict-detector'
import { HotkeyConflictDetector } from '../core/hotkey-conflict-detector'
import { ModStorageInspector, removeModDirectorySafely } from '../core/mod-storage-inspector'
import { EnvironmentDeployer } from '../core/environment-deployer'
import { TrayManager } from './tray-manager'
import { GameFocusService } from './game-focus-service'
import type { ForegroundInfo } from './game-focus-service'
import { ModFixer, getWuwaFixRuleMetadata } from '../core/mod-fixer'
import { listIniBackupsForMod, restoreIniBackupForMod } from '../core/ini-backup'

const binariesDir = (app && app.isPackaged)
  ? path.join(process.resourcesPath, 'binaries')
  : path.join(__dirname, '../../resources/binaries')
const resourcesDir = (app && app.isPackaged)
  ? process.resourcesPath
  : path.join(__dirname, '../../resources')
const gameLauncher = new GameLauncher(binariesDir)
const importEngine = new ImportEngine()
const conflictDetector = new ConflictDetector(activeGame ? activeGame.modFolderPath : '')
const modStorageInspector = new ModStorageInspector(activeGame ? activeGame.modFolderPath : '')
const environmentDeployer = new EnvironmentDeployer()
const modFixer = new ModFixer({
  userDataPath: resolveModFixerUserDataDir(),
  resourcesPath: resourcesDir
})
let isFixRunning = false
// 预设应用是串行改名，主窗与悬浮窗可能同时触发；主进程侧单飞防止两套切换互相踩踏
let presetApplyInFlight = false
let trayManager: TrayManager | null = null

const preloadPath = path.join(__dirname, '../preload/index.cjs')
const isDev = process.env.NODE_ENV === 'development'
const overlayManager = new OverlayManager(preloadPath, isDev)
const controllerService = new ControllerService(binariesDir)
const gameFocusService = new GameFocusService(binariesDir)
gameFocusService.setGames(configStore.getConfig().games.filter((g) => !g.hidden))
gameFocusService.setActiveGame(activeGame)
overlayManager.setGameFocusService(gameFocusService)

// 游戏进程生命周期：只追踪经 LZ Manager 启动且确认归属的当前激活游戏本体。
// 应用重启后内存会话清空（fail-closed），不接管手动启动或遗留的游戏进程。
const gameProcessHelper = new GameProcessHelperAdapter(binariesDir)
const gameLifecycleService = new GameLifecycleService({
  listProcesses: () => gameProcessHelper.listProcesses(),
  requestClose: (fp) => gameProcessHelper.requestClose(fp),
  terminate: (fp) => gameProcessHelper.terminate(fp),
  onStateChanged: (gameId) => {
    invalidateGameRunningCache()
    const g = configStore.getActiveGame()
    if (!g || g.id === gameId) broadcastGameRuntimeState()
  },
  onExitedCleanup: (gameId) => {
    invalidateGameRunningCache()
    // 旧游戏（非当前激活游戏）退出时不能清掉当前游戏的前台记录或收起悬浮窗
    const active = configStore.getActiveGame()
    if (!shouldCleanupGameExitUi(active ? active.id : null, gameId)) return
    gameFocusService.clearLastGameForeground()
    overlayManager.handleGameExited()
  }
})

// ---------------------------------------------------------------------------
// 云端冷归档装配（M3-4b）
// ---------------------------------------------------------------------------

const cloudSecretStore = new CloudSecretStore()
// deviceId 是远端清单的三路合并标识。模块初始化时优先取已落盘值，没有才生成进程内回退；
// 这样首次启用前 testConnection 用的值与 config:updateApp 落盘的值是同一个（单源不变量）。
const cloudDeviceIdFallback =
  configStore.getConfig().cloudArchive?.deviceId || crypto.randomUUID()
let cloudArchiveService!: CloudArchiveService

function getEffectiveCloudConfig(): CloudArchiveConfig {
  const stored = configStore.getConfig().cloudArchive
  const merged: CloudArchiveConfig = {
    ...createDefaultCloudArchiveConfig(cloudDeviceIdFallback),
    ...(stored || {})
  }
  if (!merged.deviceId) merged.deviceId = cloudDeviceIdFallback
  return merged
}

/**
 * supportsMove 只在 testConnection 时实测；main 每次新建 client 会让它恒为 false 而走双 PUT。
 * 按“端点 + 根路径”缓存探测结果，键与远端清单位置一致；无缓存时 false 是安全降级。
 */
const cloudSupportsMoveCache = new Map<string, boolean>()

function cloudEndpointKey(config: CloudArchiveConfig): string {
  const base = String(config.webdavUrl || '').trim().replace(/\/+$/, '')
  const root = String(config.remoteBasePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
  return `${base}\0${root}`
}

/**
 * 每次调用都新建客户端：密码读取与代理策略不跨调用缓存，配置改了立即生效。
 * resolveProxy 注入 Chromium 系统代理/PAC 解析；回环地址由客户端内部跳过。
 */
function makeCloudWebDavClient(
  config: CloudArchiveConfig = getEffectiveCloudConfig(),
  passwordOverride?: string
): CloudWebDavClient {
  const endpointKey = cloudEndpointKey(config)
  return new CloudWebDavClient({
    webdavUrl: config.webdavUrl,
    backendProfile: config.backendProfile,
    remoteBasePath: config.remoteBasePath,
    username: config.username,
    deviceId: config.deviceId,
    supportsMove: cloudSupportsMoveCache.get(endpointKey) === true,
    onMoveUnsupported: () => cloudSupportsMoveCache.set(endpointKey, false),
    getPassword: () => (
      passwordOverride !== undefined ? passwordOverride : cloudSecretStore.getWebdavPassword()
    ),
    uploadLimitKBps: config.uploadLimitKBps,
    transport: {
      resolveProxy: (url) => session.defaultSession.resolveProxy(url)
    }
  })
}

const cloudWebDavApi: CloudWebDavApi = {
  head: (relPath) => makeCloudWebDavClient().head(relPath),
  getManifest: (gameId) => makeCloudWebDavClient().getManifest(gameId),
  readManifestWithFallback: (gameId) => makeCloudWebDavClient().readManifestWithFallback(gameId),
  commitManifestAtomic: (gameId, mutator) => makeCloudWebDavClient().commitManifestAtomic(gameId, mutator),
  putFile: (relPath, localFile, options) => makeCloudWebDavClient().putFile(relPath, localFile, options),
  getFileSha256: (relPath, options) => makeCloudWebDavClient().getFileSha256(relPath, options),
  delete: (relPath) => makeCloudWebDavClient().delete(relPath),
  cleanupOrphanBlobs: (options) => makeCloudWebDavClient().cleanupOrphanBlobs(options)
}

const cloudBlobDownloader: CloudBlobDownloader = {
  downloadFile: (relPath, localFile, onProgress, signal) =>
    makeCloudWebDavClient().downloadFile(relPath, localFile, onProgress, signal)
}

function getCloudGameContext(gameId: string): CloudGameContext | null {
  const game = configStore.getGameById(gameId)
  if (!game) return null
  return { game, cloud: getEffectiveCloudConfig(), envRoot: getEnvRootForGame(game) }
}

function broadcastCloudProgress(task: CloudTaskState): void {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('cloud:progress', task)
  } catch (_) {}
  try {
    const overlayWin = overlayManager.getWindow()
    if (overlayWin && !overlayWin.isDestroyed()) overlayWin.webContents.send('cloud:progress', task)
  } catch (_) {}
}

function broadcastCloudStateChanged(payload: CloudStateChangedEvent): void {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('cloud:stateChanged', payload)
  } catch (_) {}
  try {
    const overlayWin = overlayManager.getWindow()
    if (overlayWin && !overlayWin.isDestroyed()) overlayWin.webContents.send('cloud:stateChanged', payload)
  } catch (_) {}
}

function handleCloudTaskUpdate(task: CloudTaskState): void {
  broadcastCloudProgress(task)
  const transition = resolveCloudTaskStateTransition(task)
  if (!transition) return
  broadcastCloudStateChanged(transition.event)
  // 跨游戏任务不触发当前游戏的 F10；切回目标游戏时列表会由 stateChanged 重扫
  if (transition.reloadF10 && configStore.getActiveGame()?.id === task.gameId) {
    dispatchReloadF10({ applyEchoGuard: false }).catch(() => {})
  }
}

/**
 * Mod 写操作成功后 10s 去抖补同步云清单。为什么不在每个写方法里直接 await：
 * 远端请求会拖慢 UI 且离线时必失败，标脏已由引擎写入 mod.json，晚一点同步语义不变。
 */
const cloudMetaSyncTimers = new Map<string, NodeJS.Timeout>()
function scheduleCloudMetaSync(gameId: string): void {
  const cloud = getEffectiveCloudConfig()
  if (!gameId || !cloud.enabled || !cloud.autoSyncMetaOnChange) return
  const existing = cloudMetaSyncTimers.get(gameId)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    cloudMetaSyncTimers.delete(gameId)
    // 任务在跑时先不发起同步：syncDirtyMeta 自身会整批延期（循环内也复检），
    // 这里重排一个周期保证任务结束后自动补上，否则最后一次写入可能再无触发点，
    // metaDirty 会永久滞留在本地。
    if (cloudArchiveService.hasRunningCloudTasks()) {
      scheduleCloudMetaSync(gameId)
      return
    }
    cloudArchiveService.syncDirtyMeta(gameId)
      .then((result) => {
        if (result.errors.length > 0) {
          console.warn('[LZ Main] cloud:syncDirtyMeta 部分失败:', result.errors.length, '项')
        }
      })
      .catch((err: any) => {
        console.warn('[LZ Main] cloud:syncDirtyMeta failed:', err?.code || err?.message)
      })
  }, 10_000)
  timer.unref?.()
  cloudMetaSyncTimers.set(gameId, timer)
}

const cloudGameWatcher = new CloudGameWatcher({
  listGames: () => {
    const ids = new Set<string>()
    const active = configStore.getActiveGame()
    if (active) ids.add(active.id)
    for (const task of cloudArchiveService.listTasks()) {
      if (task.phase !== 'completed' && task.phase !== 'failed' && task.phase !== 'cancelled') {
        ids.add(task.gameId)
      }
    }
    // 隐藏游戏不会被启动，监测它只会白跑 tasklist
    return configStore.getConfig().games.filter((game) => ids.has(game.id) && !game.hidden)
  },
  hasPendingWork: () => cloudArchiveService.hasRunningCloudTasks(),
  getCandidateProcessNames: (game) => gameFocusService.getCandidateProcessNames(game),
  isGameRunning: (processNames) => gameLauncher.isGameRunning(processNames),
  // 每轮读取配置，设置页切换开关后无需重启动 watcher
  isPauseEnabled: () => getEffectiveCloudConfig().pauseWhenGameRunning
})

cloudArchiveService = new CloudArchiveService({
  getGameContext: getCloudGameContext,
  webdav: cloudWebDavApi,
  downloader: cloudBlobDownloader,
  credentials: {
    getWebDavPassword: async () => cloudSecretStore.getWebdavPassword(),
    getArchivePassword: async () => cloudSecretStore.getArchivePassword()
  },
  modOps: createCloudModOps({ configStore, persistBridgeManager }),
  watcher: cloudGameWatcher,
  isFixRunning: () => isFixRunning,
  onTaskUpdate: handleCloudTaskUpdate
})
cloudArchiveService.refreshRecoveryLocks()

// 预设“先恢复再应用”：只等待任务终态，任务排队/暂停/取消都由服务内部处理
presetEngine.setRestoreModHandler(async (req) => {
  try {
    const taskId = await cloudArchiveService.restore({
      gameId: req.gameId,
      characterName: req.characterName,
      modName: req.modName
    })
    const task = await cloudArchiveService.waitForTask(taskId)
    if (task.phase === 'completed') return { success: true }
    return {
      success: false,
      errorCode: task.errorCode,
      error: task.errorMessage || `云端恢复未完成（${task.phase}）`
    }
  } catch (err: any) {
    return {
      success: false,
      errorCode: typeof err?.code === 'string' ? err.code : undefined,
      error: err?.message || '云端恢复失败'
    }
  }
})

/**
 * 启动自愈：WAL 是唯一重启依据（没有 queue.json）。先由 WAL 自愈，
 * 再让服务续传已交换但未提交清单的归档事务，最后把人工恢复项广播给两个窗口。
 * 任何一步失败都不能阻断 watcher 启动，否则后续任务永远不会被暂停/恢复调度。
 */
async function startCloudArchiveRuntime(): Promise<void> {
  const manualGameIds = new Set<string>()
  try {
    // recover 与续传都在服务独占段内执行：先上锁再触碰磁盘，续传等待网络时也拒绝新任务与人工恢复并发。
    const resumed = await cloudArchiveService.resumeSwappedTransactions()
    if (resumed.errors.length > 0) {
      console.warn('[LZ Main] 云归档续传存在失败项:', resumed.errors.length)
    }
    // 同时包含已落盘的 manual 与 markManual 写回失败、仅保留在服务内存中的告警；后者 WAL 仍是旧相位。
    for (const tx of cloudArchiveService.listManualRecoveries()) {
      if (manualGameIds.has(tx.txId)) continue
      manualGameIds.add(tx.txId)
      broadcastCloudStateChanged({
        gameId: tx.gameId,
        reason: 'manual_recovery_needed',
        affectedModIds: [tx.modKey]
      })
    }
  } catch (err: any) {
    console.error('[LZ Main] 云归档启动自愈失败:', err?.code || err?.message || 'unknown')
  } finally {
    cloudGameWatcher.start()
  }
}

/**
 * 统一的按键派发闸门：所有会向游戏投递按键的路径都必须经过这里。
 * 1. 游戏未运行时坚决不发按键，彻底杜绝盲发全局按键导致的死循环自激刷新与乱跳项；
 * 2. 刷新回声去重；
 * 3. 投递按键后，若悬浮窗处于打开状态，立即平稳将指针焦点拉回悬浮窗，防止游戏引擎捕获鼠标或丢失光标。
 */
async function dispatchKeyAction(
  action: (procName: string) => Promise<boolean>,
  opts: {
    applyEchoGuard: boolean
    procName?: string
    /** 调用方提前启动的进程检查；与 gameId 一起传入且游戏未变时才复用 */
    gameRunning?: Promise<boolean>
    gameId?: string
  }
): Promise<{ success: boolean; reason?: string }> {
  const g = configStore.getActiveGame()
  const hasGamePath = !!(g && g.gamePath)
  if (!hasGamePath) {
    return { success: false, reason: 'no_game' }
  }

  const procName = opts.procName || path.basename(g!.gamePath)
  const candidates = gameFocusService.getCandidateProcessNames(g)
  const names = candidates.length > 0 ? candidates : procName

  let gameRunning: boolean
  if (opts.gameRunning && opts.gameId && opts.gameId === g!.id) {
    try {
      gameRunning = await opts.gameRunning
    } catch {
      // 预检查自身异常不应阻断派发，按常规路径重查一次
      gameRunning = await isGameRunningCached(names)
    }
  } else {
    gameRunning = await isGameRunningCached(names)
  }

  const verdict = evaluateKeyDispatch({
    hasGamePath,
    gameRunning,
    applyEchoGuard: opts.applyEchoGuard,
    msSinceLastDispatch: Date.now() - lastKeyDispatchAt
  })
  if (verdict !== 'dispatch') {
    return { success: false, reason: verdict }
  }

  lastKeyDispatchAt = Date.now()
  const success = await action(procName)

  // 关键保护：按键投递完成后，只要悬浮窗正处于打开状态，立即将焦点与置顶平稳拉回，
  // 彻底防止 3D 动作游戏窗口在获得激活后劫持并锁定系统鼠标光标
  restoreOverlayFocus()

  return { success }
}

/** 若悬浮窗处于展示状态，重新平稳拉回置顶与聚焦 */
function restoreOverlayFocus() {
  const overlayWin = overlayManager.getWindow()
  if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) {
    overlayWin.focus()
    setTimeout(() => {
      if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) {
        overlayWin.focus()
      }
    }, 60)
  }
}

// 与 evaluateKeyDispatch 的 KEY_ECHO_GUARD_MS 成对使用：供按键回声守卫判断间隔
let lastKeyDispatchAt = 0

// 多档位切换会在一步之内连发数次按键，每次都起一次 tasklist 既慢又无意义；
// 缓存窗口取短，游戏刚启动/刚退出时最多延迟这么久才反映到判断上
const PROCESS_CHECK_TTL_MS = 1000
let processCheckCache: { key: string; running: boolean; at: number } | null = null

// tasklist 启动后、返回前，游戏可能刚好被切到前台；用代际号丢弃失效的旧结果，
// 避免迟到的 false 把刚建立的「游戏已运行」判断覆盖掉
let processCheckGeneration = 0

function invalidateGameRunningCache() {
  processCheckCache = null
  processCheckGeneration++
}

/** process.kill(pid, 0) 探测 PID 是否仍存活；EPERM 说明进程存在但当前权限打不开 */
function probeProcessAlive(pid: number): boolean | null {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    const outcome = classifyPidProbeError(err?.code)
    if (outcome === 'alive') return true
    if (outcome === 'dead') return false
    return null
  }
}

async function isGameRunningCached(
  names: string | string[],
  opts?: { maxRecordAgeMs?: number }
): Promise<boolean> {
  const list = (Array.isArray(names) ? names : [names]).map((n) => String(n || '').trim()).sort()
  const key = list.join('|').toLowerCase()
  const now = Date.now()
  if (processCheckCache && processCheckCache.key === key && now - processCheckCache.at < PROCESS_CHECK_TTL_MS) {
    return processCheckCache.running
  }

  // 游戏刚在前台时直接用 PID 存活探测代替 tasklist：悬浮窗切换 Mod 的主路径
  // 因此不再付 200 ms 左右的进程枚举开销。任一条件不满足（前台是其它应用、
  // 记录过期、PID 已退出）都回退 tasklist，绝不盲发全局按键。
  const g = configStore.getActiveGame()
  const fg = gameFocusService.getLastInfo()
  const record = gameFocusService.getLastGameForeground()
  const foregroundIsGameOrSelf =
    fg.isSelf || (fg.isGame && gameFocusService.isTargetGameProcess(fg.process, g))
  if (
    g &&
    shouldProbeGamePid({
      record,
      activeGameId: g.id,
      now,
      maxAgeMs: opts?.maxRecordAgeMs ?? GAME_FOREGROUND_PID_MAX_AGE_MS,
      foregroundIsGameOrSelf
    })
  ) {
    const alive = probeProcessAlive(record!.pid)
    if (alive === true) {
      processCheckCache = { key, running: true, at: now }
      return true
    }
    if (alive === false) {
      // 记录里的进程已退出；游戏可能换 PID 重启，必须回退 tasklist 确认
      gameFocusService.clearLastGameForeground()
    }
  }

  const generation = processCheckGeneration
  const running = await gameLauncher.isGameRunning(list)
  if (generation === processCheckGeneration) {
    processCheckCache = { key, running, at: now }
  }
  return running
}

const dispatchReloadF10 = (opts: {
  applyEchoGuard: boolean
  gameRunning?: Promise<boolean>
  gameId?: string
}) => dispatchKeyAction((procName) => gameLauncher.triggerReloadF10(procName), opts)

const dispatchHotkey = (keys: string[], procName?: string) =>
  dispatchKeyAction((resolved) => gameLauncher.triggerHotkey(keys, resolved), {
    applyEchoGuard: false,
    procName
  })

const PERSIST_RELOAD_SETTLE_MS = 600
const waitForPersistReload = () => new Promise<void>((resolve) => setTimeout(resolve, PERSIST_RELOAD_SETTLE_MS))
const PERSIST_HOTKEY_RELEASE_MS = 120
const waitForHotkeyRelease = () =>
  new Promise<void>((resolve) => setTimeout(resolve, PERSIST_HOTKEY_RELEASE_MS))

let persistOperationTail: Promise<unknown> = Promise.resolve()
function serializePersistOperation<T>(operation: () => Promise<T>): Promise<T> {
  const current = persistOperationTail.then(operation, operation)
  persistOperationTail = current.then(
    () => undefined,
    () => undefined
  )
  return current
}

const persistLiveDeps = {
  ensureEnvironment: (envRoot: string, syncActiveMods: boolean) =>
    persistBridgeManager.ensureEnvironment(envRoot, syncActiveMods),
  writeLiveApply: (envRoot: string, liveApply: Parameters<typeof persistBridgeManager.writeLiveApply>[1]) =>
    persistBridgeManager.writeLiveApply(envRoot, liveApply),
  clearLiveApply: (envRoot: string) => persistBridgeManager.clearLiveApply(envRoot),
  dispatchReload: () => dispatchReloadF10({ applyEchoGuard: false }),
  waitForReload: waitForPersistReload
}

/**
 * 统一切换激活游戏并同步所有底层服务与窗口
 */
function applyActiveGame(gameId: string, origin: 'manual' | 'auto-focus' = 'manual'): boolean {
  if (!gameId) return false
  const cfg = configStore.getConfig()
  const g = cfg.games.find((x: any) => x.id === gameId)
  if (!g) return false

  const prevId = cfg.activeGameId
  if (prevId !== gameId) {
    persistHotkeyBridge.reset()
    configStore.setActiveGame(gameId)
    // 换游戏后候选进程名与 PID 记录都变了，旧缓存必须作废
    invalidateGameRunningCache()
  } else if (origin === 'auto-focus') {
    // 焦点切回的仍是当前激活游戏：什么都不用重置，也不向两个窗口重复广播 game:changed，
    // 否则每次 alt-tab 回游戏都会触发两份全量扫描 + 悬浮窗浏览状态丢失
    gameFocusService.setActiveGame(g)
    return true
  }

  gameFocusService.setActiveGame(g)
  const envRoot = getEnvRootForGame(g)
  modEngine.setModFolderPath(g.modFolderPath)
  modEngine.setPersistBridge(
    persistBridgeManager,
    envRoot,
    configStore.getConfig().persistBridgeEnabled ?? true,
    configStore.getConfig().persistBridgeCacheSize ?? 12
  )
  conflictDetector.setModFolderPath(g.modFolderPath)
  modStorageInspector.setModFolderPath(g.modFolderPath)

  broadcastGameChanged(origin)
  broadcastGameRuntimeState()
  return true
}

function broadcastGameChanged(origin: 'manual' | 'auto-focus' | 'fix' = 'manual') {
  const g = configStore.getActiveGame()
  if (!g) return
  const payload = { game: g, gameId: g.id, origin }
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('game:changed', payload)
    }
  } catch (_) {}

  try {
    const overlayWin = overlayManager.getWindow()
    if (overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.webContents.send('game:changed', payload)
    }
  } catch (_) {}

  try {
    trayManager?.updateContextMenu()
  } catch (_) {}
}

/** 把当前激活游戏的运行时状态同步给主窗与悬浮窗；payload 始终绑定当前激活游戏 */
function broadcastGameRuntimeState() {
  const g = configStore.getActiveGame()
  const state = gameLifecycleService.getState(g ? g.id : null)
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('game:runtimeChanged', state)
    }
  } catch (_) {}

  try {
    const overlayWin = overlayManager.getWindow()
    if (overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.webContents.send('game:runtimeChanged', state)
    }
  } catch (_) {}

  try {
    trayManager?.updateContextMenu()
  } catch (_) {}
}

/** 主进程唯一的游戏启动入口：先拍基线再启动，只追踪确认归属的本体进程 */
async function launchActiveGame(asAdmin = false) {
  const g = configStore.getActiveGame()
  if (!g) return { success: false, error: '未选择任何有效游戏' }
  return gameLifecycleService.launchTracked(g, () => gameLauncher.launchGame(g, asAdmin), asAdmin)
}

/** 预设变更后通知两个窗口刷新；主窗与悬浮窗各有一份 React 树，只能靠事件同步 */
function broadcastPresetsChanged(reason: PresetChangeReason) {
  const payload = { reason }
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('presets:changed', payload)
    }
  } catch (_) {}

  try {
    const overlayWin = overlayManager.getWindow()
    if (overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.webContents.send('presets:changed', payload)
    }
  } catch (_) {}
}

function broadcastConfigChanged() {
  const config = configStore.getConfig()
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('config:changed', config)
  } catch (_) {}
  try {
    const overlayWin = overlayManager.getWindow()
    if (overlayWin && !overlayWin.isDestroyed()) overlayWin.webContents.send('config:changed', config)
  } catch (_) {}
}

overlayManager.setOnAutoSwitchGame((matchedGame: any) => {
  if (matchedGame && matchedGame.id) {
    applyActiveGame(matchedGame.id, 'auto-focus')
  }
})

gameFocusService.on('game-change', (matchedGame: any) => {
  if (matchedGame && matchedGame.id) {
    applyActiveGame(matchedGame.id, 'auto-focus')
  }
})

// 游戏刚获得前台时，之前缓存的「未运行」已经失效；同时让 PID 快路径能立刻用上
// observeForeground 刚写入的新记录
gameFocusService.on('focus-change', (info: ForegroundInfo) => {
  if (info?.isGame) invalidateGameRunningCache()
})

function getAppIconPath(): string {
  const icoPath = (app && app.isPackaged)
    ? path.join(process.resourcesPath, 'icons/icon.ico')
    : path.join(__dirname, '../../resources/icons/icon.ico')
  const pngPath = (app && app.isPackaged)
    ? path.join(process.resourcesPath, 'icons/icon.png')
    : path.join(__dirname, '../../resources/icons/icon.png')

  if (fs.existsSync(icoPath)) return icoPath
  if (fs.existsSync(pngPath)) return pngPath
  return ''
}

function getAppIcon() {
  const iconPath = getAppIconPath()
  if (iconPath) {
    return nativeImage.createFromPath(iconPath)
  }
  return undefined
}

function createMainWindow() {
  const iconPath = getAppIconPath()
  const appIcon = getAppIcon()

  mainWindow = new BrowserWindow({
    title: 'LZ Manager',
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 700,
    frame: false,
    skipTaskbar: false,
    icon: iconPath || appIcon,
    backgroundColor: '#030712',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      // preload 仅使用 ipcRenderer/contextBridge/webUtils，可安全沙箱化
      sandbox: true,
      // 生产环境保持 webSecurity 开启（file:// 页面加载 file:// 图片不受影响）；
      // 仅开发模式下为让 dev server 页面加载本地 file:// 封面图临时放开
      webSecurity: process.env.NODE_ENV === 'development'
    }
  })

  // 防护：任何 window.open 一律拒绝，http/https 交给系统浏览器；
  // 否则新窗口会继承本窗口 webPreferences（含 preload），远程页面将获得全部 IPC API
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {})
    }
    return { action: 'deny' }
  })
  // 防护：禁止主文档导航到远程内容（防注入跳转）
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = process.env.NODE_ENV === 'development'
      ? url.startsWith('http://localhost:5173')
      : url.startsWith('file://')
    if (!allowed) {
      event.preventDefault()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    const closeAction = configStore.getConfig().closeAction || 'quit'
    if (closeAction === 'quit') {
      app.quit()
    }
  })

  if (iconPath) {
    mainWindow.setIcon(iconPath)
  } else if (appIcon) {
    mainWindow.setIcon(appIcon)
  }

  if (process.platform === 'win32' && iconPath) {
    try {
      mainWindow.setAppDetails({
        appId: 'com.lz.manager.v1',
        appIconPath: iconPath,
        appIconIndex: 0,
        relaunchDisplayName: 'LZ Manager'
      })
    } catch (err) {
      console.error('[LZ Main] setAppDetails error:', err)
    }
  }

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error('[LZ Main] mainWindow failed to load:', errorCode, errorDescription)
  })

  // 开发环境加载 Vite dev server，生产环境加载静态文件
  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:5173')
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}

// 全局快捷键注册 (默认 Ctrl+F 唤起游戏内侧边悬浮窗)
function registerHotkeys() {
  const hotkey = configStore.getConfig().overlayHotkey || 'CommandOrControl+F'
  try {
    const ok = globalShortcut.register(hotkey, () => {
      overlayManager.toggleOverlay()
    })
    if (!ok) {
      // 快捷键被其他全局软件占用时注册会静默失败，必须让用户知道
      console.warn(`[LZ Main] Global hotkey "${hotkey}" failed to register (可能被其他程序占用)`)
      const win = mainWindow
      if (win && !win.isDestroyed()) {
        win.webContents.send('overlay:toast', `全局快捷键 ${hotkey} 注册失败，可能被其他程序占用，请在设置中更换`)
      }
    }
  } catch (err) {
    console.warn('Failed to register global hotkey:', err)
  }
}

// 注册 IPC 通信路由
function setupIpc() {
  // Config
  // 白名单校验：config patch 由渲染层传入，必须限制可写的键，
  // 防止被注入的渲染进程把 gamePath/modFolderPath 改成任意程序路径再借 game:launch 启动
  const APP_CONFIG_KEYS = new Set([
    'activeGameId', 'characterUsage', 'enableOptionAExclusive', 'exclusivityMode',
    'overlayHotkey', 'persistBridgeEnabled', 'persistBridgeCacheSize', 'closeAction',
    'closePromptRemembered',
    'theme', 'palette', 'characterSectionsByGame',
    'cloudArchive'
  ])
  const GAME_CONFIG_KEYS = new Set([
    'name', 'shortName', 'description', 'gamePath', 'modFolderPath', 'modLoaderPath', 'officialLauncherPath', 'launchMode', 'launchArgs', 'hidden'
  ])
  const sanitizePatch = (patch: any, allowed: Set<string>): any => {
    if (!patch || typeof patch !== 'object') return {}
    const out: any = {}
    for (const [k, v] of Object.entries(patch)) {
      if (allowed.has(k)) out[k] = v
    }
    // 路径类字段必须是字符串且不含控制字符（真正存在性校验在使用处做，避免误杀未安装的游戏）
    for (const p of ['gamePath', 'modFolderPath', 'modLoaderPath', 'officialLauncherPath']) {
      if (p in out && (typeof out[p] !== 'string' || /[\u0000-\u001f]/.test(out[p]))) delete out[p]
    }
    if ('persistBridgeCacheSize' in out && typeof out.persistBridgeCacheSize !== 'number') delete out.persistBridgeCacheSize
    if ('overlayHotkey' in out && (typeof out.overlayHotkey !== 'string' || out.overlayHotkey.length > 64)) delete out.overlayHotkey
    if ('launchArgs' in out && typeof out.launchArgs !== 'string') delete out.launchArgs
    if ('hidden' in out && typeof out.hidden !== 'boolean') delete out.hidden
    if ('enableOptionAExclusive' in out && typeof out.enableOptionAExclusive !== 'boolean') delete out.enableOptionAExclusive
    if ('exclusivityMode' in out && !['section', 'character', 'off'].includes(out.exclusivityMode)) delete out.exclusivityMode
    // cloudArchive 走专用清洗：未知键与密码类字段在这里被丢弃，绝不能让
    // passwordKeyHint 之类的字段落进 config.json（T1/T2）
    if ('cloudArchive' in out) {
      const cloud = sanitizeCloudArchivePatch(out.cloudArchive)
      if (Object.keys(cloud).length === 0) delete out.cloudArchive
      else out.cloudArchive = cloud
    }
    return out
  }

  ipcMain.handle('config:get', () => configStore.getConfig())
  ipcMain.handle('config:updateApp', (_, patch: any) => {
    const safe = sanitizePatch(patch, APP_CONFIG_KEYS)
    // 云归档字段是对象补丁：与现有配置合并后再整体写回，避免只带 enabled 的补丁
    // 把 webdavUrl 等已保存字段抹掉；缺 deviceId 时复用模块级 fallback，保证与内存态同值
    if (safe.cloudArchive) {
      const current = configStore.getConfig().cloudArchive
      const merged: CloudArchiveConfig = {
        ...createDefaultCloudArchiveConfig(cloudDeviceIdFallback),
        ...(current || {}),
        ...safe.cloudArchive
      }
      if (!merged.deviceId) merged.deviceId = cloudDeviceIdFallback
      safe.cloudArchive = merged
    }
    if (safe.exclusivityMode !== undefined) {
      safe.enableOptionAExclusive = safe.exclusivityMode !== 'off'
    } else if (safe.enableOptionAExclusive !== undefined) {
      safe.exclusivityMode = safe.enableOptionAExclusive ? 'section' : 'off'
    }
    configStore.updateAppConfig(safe)
    if (safe.persistBridgeEnabled !== undefined) {
      modEngine.setPersistBridgeEnabled(safe.persistBridgeEnabled)
    }
    if (safe.persistBridgeCacheSize !== undefined) {
      modEngine.setPersistBridgeCacheSize(safe.persistBridgeCacheSize)
    }
    if (safe.exclusivityMode !== undefined) {
      modEngine.setExclusivityMode(safe.exclusivityMode as ModExclusivityMode)
    }
    broadcastConfigChanged()
    return { success: true, config: configStore.getConfig() }
  })
  ipcMain.handle('config:setActiveGame', (_, gameId: string) => {
    const success = applyActiveGame(gameId, 'manual')
    return { success }
  })
  ipcMain.handle('config:updateGame', (_, gameId: string, patch: any) => {
    if (!gameId || typeof gameId !== 'string') return { success: false, error: '无效的游戏 ID' }
    const safe = sanitizePatch(patch, GAME_CONFIG_KEYS)
    configStore.updateGameConfig(gameId, safe)
    gameFocusService.setGames(configStore.getConfig().games.filter((g) => !g.hidden))
    const g = configStore.getActiveGame()
    if (g) {
      applyActiveGame(g.id, 'manual')
    }
    return { success: true, config: configStore.getConfig() }
  })

  // -------------------------------------------------------------------------
  // 云端冷归档 IPC（§6 全部 12 个通道）
  // -------------------------------------------------------------------------

  // CloudErrorCode 是纯类型；运行时用 Record 穷举表阻止 ENOENT/ECONNRESET 等系统错误码
  // 被当成云错误码透传给 UI（与 preset-engine 的 CLOUD_ERROR_CODES 同形制）
  const CLOUD_ERROR_CODE_SET: Record<CloudErrorCode, true> = {
    CLOUD_NOT_CONFIGURED: true,
    CLOUD_SECRETS_MISSING: true,
    CLOUD_SAFE_STORAGE_UNAVAILABLE: true,
    CLOUD_FIX_RUNNING_CONFLICT: true,
    CLOUD_MOD_BUSY: true,
    CLOUD_GAME_RUNNING: true,
    CLOUD_INVALID_PATH: true,
    CLOUD_DISK_SPACE_INSUFFICIENT: true,
    CLOUD_DISK_SPACE_CHECK_UNAVAILABLE: true,
    CLOUD_CLEANUP_PLAN_STALE: true,
    CLOUD_NOTHING_TO_ARCHIVE: true,
    CLOUD_TOCTOU_MODIFIED: true,
    CLOUD_WRONG_PASSWORD: true,
    CLOUD_7ZA_FAILED: true,
    CLOUD_ARCHIVE_SECURITY_REJECTED: true,
    CLOUD_SHA256_MISMATCH: true,
    CLOUD_WEBDAV_AUTH_FAILED: true,
    CLOUD_WEBDAV_HTTP_ERROR: true,
    CLOUD_CROSS_ORIGIN_REDIRECT: true,
    CLOUD_PROXY_UNSUPPORTED: true,
    CLOUD_MANIFEST_CORRUPTED: true,
    CLOUD_FS_LOCKED: true,
    CLOUD_MANUAL_RECOVERY_REQUIRED: true,
    CLOUD_BASE_MOD_CONFIRM_REQUIRED: true,
    MOD_CLOUD_ARCHIVED: true,
    MOD_CLOUD_DELETE_CONFIRM_REQUIRED: true
  }
  // 不用泛型箭头函数：当前 babel 语法 lint 会把 <T> 当 JSX 起始标签解析
  function cloudOk<T>(data: T): { ok: true; data: T } {
    return { ok: true, data }
  }
  const cloudFailure = (err: any) => {
    const code: CloudErrorCode = typeof err?.code === 'string' &&
      Object.prototype.hasOwnProperty.call(CLOUD_ERROR_CODE_SET, err.code)
      ? err.code
      : 'CLOUD_WEBDAV_HTTP_ERROR'
    // 只透传 message 与结构化 details；绝不回传错误对象本身（可能带请求参数）
    const message = typeof err?.message === 'string' && err.message ? err.message : '云归档操作失败'
    const data = err?.details && typeof err.details === 'object' ? err.details : undefined
    return data ? { ok: false as const, code, message, data } : { ok: false as const, code, message }
  }
  const logCloudFailure = (channel: string, err: any) => {
    console.error(`[LZ Main] ${channel} failed:`, err?.code || err?.message || 'unknown')
  }

  /** modId 是唯一的前端寻址键；两段都必须是无分隔符的单级名，防路径注入 */
  const parseCloudModId = (modId: unknown): { characterName: string; modName: string } | null => {
    if (typeof modId !== 'string') return null
    const sep = modId.indexOf('::')
    if (sep <= 0) return null
    const characterName = modId.slice(0, sep)
    const modName = modId.slice(sep + 2)
    if (!characterName || !modName) return null
    if (characterName.includes('::') || modName.includes('::')) return null
    for (const part of [characterName, modName]) {
      if (part === '.' || part === '..' || /[\\/]/.test(part) || path.isAbsolute(part) || /[\u0000-\u001f]/.test(part)) {
        return null
      }
    }
    return { characterName, modName }
  }

  /** 单段 ID 校验：存在、不是 . / ..、不含路径分隔符/盘符前缀与控制字符 */
  const isSingleSegmentId = (value: unknown): value is string => {
    if (typeof value !== 'string' || value.length === 0) return false
    if (value === '.' || value === '..') return false
    if (/^[A-Za-z]:/.test(value)) return false
    return !/[\\/\u0000-\u001f]/.test(value)
  }

  const findGameForModPath = (target: string): CloudGameConfig | null => {
    if (!target) return null
    for (const game of configStore.getConfig().games) {
      if (!game.modFolderPath) continue
      if (resolvePathInsideRoot(game.modFolderPath, target)) return game
    }
    return null
  }

  // 与 ModEngine 共用同一发现口径：启用、停用及重复 DISABLED_ 前缀都可能是同一逻辑 Mod 的副本。
  // 清扫/删除不能只探测前两种固定名字，否则双前缀残留会被跳过并误报已处理。
  const findCloudModDirs = (modRoot: string, characterName: string, bareName: string): string[] => {
    if (!modRoot) return []
    const scan = findLogicalModDirs(modRoot, path.join(modRoot, characterName), stripDisabledPrefix(bareName))
    if ('error' in scan) {
      console.warn('[LZ Main] 扫描同名本地 Mod 副本失败:', scan.error)
      return []
    }
    return scan.dirs
  }

  type ModCloudArchiveRead =
    | { state: 'none' }
    | { state: 'tracked'; cloud: Record<string, any> }
    | { state: 'unreadable'; error: string }

  const readModCloudArchive = (modFullPath: string): ModCloudArchiveRead => {
    try {
      const parsed = JSON.parse(fs.readFileSync(toWinLongPath(path.join(modFullPath, 'mod.json')), 'utf8'))
      const cloud = parsed && typeof parsed.cloudArchive === 'object' ? parsed.cloudArchive : null
      return cloud ? { state: 'tracked', cloud } : { state: 'none' }
    } catch (err: any) {
      // mod.json 不存在才是“没有云归档”；长路径/占用/半写 JSON 读失败不能当成无云，
      // 否则删除确认（含云端数据二选一）会被静默绕过
      if (err?.code === 'ENOENT') return { state: 'none' }
      return { state: 'unreadable', error: err?.message || String(err) }
    }
  }

  /**
   * 提交远端墓碑并尽力删除 blob；blob 删除失败留给孤儿清理兜底，不阻断本地删除。
   * 返回清单里是否真有该条目：无条目时墓碑提交是空变更，调用方仍可用本地骨架的
   * archiveId 清掉遗留 blob，但要把 manifestEntryFound:false 如实透给前端。
   */
  const deleteCloudRemoteArchive = async (
    gameId: string,
    modKey: string,
    archiveId?: string
  ): Promise<boolean> => {
    const manifestEntryFound = await cloudArchiveService.markDeleted(gameId, modKey)
    if (!archiveId) return manifestEntryFound
    try {
      await makeCloudWebDavClient().delete(`${gameId}/blobs/${archiveId}.7z`)
    } catch (err: any) {
      console.warn('[LZ Main] 删除远端归档包失败，可由孤儿清理兜底:', err?.code || err?.message)
    }
    return manifestEntryFound
  }

  const removeLocalModDir = async (
    game: CloudGameConfig,
    characterName: string,
    folderName: string
  ): Promise<boolean> => {
    const modRoot = game.modFolderPath || ''
    // 发现器已把启用形态排在停用/重复前缀之前；只移走选中的主目录，其余副本的云引用已由调用方清除
    const target = findCloudModDirs(modRoot, characterName, folderName)[0]
    if (!target) return true
    const safe = resolvePathInsideRoot(modRoot, target)
    if (!safe) {
      console.warn('[LZ Main] 本地删除 Mod 目录被路径守卫拒绝:', target)
      return false
    }
    const result = await removeModDirectorySafely({
      modFullPath: safe,
      modRoot,
      trashItem: (item) => shell.trashItem(item),
      allowPermanentFallback: false
    })
    if (!result.success) {
      console.warn('[LZ Main] 本地删除 Mod 目录失败:', result.error || 'unknown')
    }
    return result.success
  }

  ipcMain.handle('cloud:getSecretStatus', async () => {
    try {
      return cloudOk(cloudSecretStore.getSecretStatus())
    } catch (err: any) {
      logCloudFailure('cloud:getSecretStatus', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:setSecrets', async (_, payload: any) => {
    try {
      // 1024 字符足够覆盖长随机口令；超限多半是误贴整段文本，拒绝而不是截断（截断等于静默改密码）
      const passwordFields = [payload?.webdavPassword, payload?.archivePassword]
      if (passwordFields.some((value) => typeof value === 'string' && value.length > 1024)) {
        return cloudFailure({ code: 'CLOUD_SECRETS_MISSING', message: '密码长度超过 1024 字符，已拒绝写入' })
      }
      const next: { webdavPassword?: string; archivePassword?: string } = {}
      if (payload && typeof payload === 'object') {
        if (typeof payload.webdavPassword === 'string') next.webdavPassword = payload.webdavPassword
        if (typeof payload.archivePassword === 'string') next.archivePassword = payload.archivePassword
      }
      return cloudOk(cloudSecretStore.setSecrets(next))
    } catch (err: any) {
      logCloudFailure('cloud:setSecrets', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:testConnection', async (_, payload: any) => {
    try {
      const override = sanitizeCloudArchivePatch(payload?.configOverride)
      const config: CloudArchiveConfig = { ...getEffectiveCloudConfig(), ...override }
      if (!config.deviceId) config.deviceId = cloudDeviceIdFallback
      const tempPassword = typeof payload?.tempWebdavPassword === 'string'
        ? payload.tempWebdavPassword
        : undefined
      const client = makeCloudWebDavClient(config, tempPassword)
      const result = await client.testConnection()
      // 只有探测成功才缓存；失败保持无缓存（false），后续提交走安全双 PUT
      if (result.ok) cloudSupportsMoveCache.set(cloudEndpointKey(config), result.supportsMove === true)
      return cloudOk(result)
    } catch (err: any) {
      logCloudFailure('cloud:testConnection', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:archiveMod', async (_, payload: any) => {
    try {
      const parsed = parseCloudModId(payload?.modId)
      if (!parsed || typeof payload?.gameId !== 'string') {
        return cloudFailure({ code: 'CLOUD_INVALID_PATH', message: '无效的 Mod 标识' })
      }
      // BaseMod 依赖确认由服务在任务 preflight 阶段抛出 CLOUD_BASE_MOD_CONFIRM_REQUIRED，
      // 错误详情（dependents/namespace）随任务状态提供给队列面板
      const taskId = await cloudArchiveService.archive({
        gameId: payload.gameId,
        characterName: parsed.characterName,
        modName: parsed.modName,
        forceReupload: payload.forceReupload === true,
        confirmBaseModDisable: payload.confirmDisableBaseMod === true
      })
      return cloudOk({ taskId })
    } catch (err: any) {
      logCloudFailure('cloud:archiveMod', err)
      // 前端凭 code + data.details 弹 BaseMod 依赖二次确认，确认后带 confirmDisableBaseMod 重发
      if (err?.details !== undefined) {
        return cloudFailure({
          code: err.code,
          message: err.message,
          details: { details: err.details }
        })
      }
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:restoreMod', async (_, payload: any) => {
    try {
      const parsed = parseCloudModId(payload?.modId)
      if (!parsed || typeof payload?.gameId !== 'string') {
        return cloudFailure({ code: 'CLOUD_INVALID_PATH', message: '无效的 Mod 标识' })
      }
      const taskId = await cloudArchiveService.restore({
        gameId: payload.gameId,
        characterName: parsed.characterName,
        modName: parsed.modName
      })
      return cloudOk({ taskId })
    } catch (err: any) {
      logCloudFailure('cloud:restoreMod', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:deleteRemoteArchive', async (_, payload: any) => {
    try {
      const parsed = parseCloudModId(payload?.modId)
      if (!parsed || typeof payload?.gameId !== 'string') {
        return cloudFailure({ code: 'CLOUD_INVALID_PATH', message: '无效的 Mod 标识' })
      }
      const gameId: string = payload.gameId
      const modKey = `${parsed.characterName}::${parsed.modName}`
      const game = configStore.getGameById(gameId)
      const bareName = stripDisabledPrefix(parsed.modName)
      const enabledPath = game?.modFolderPath
        ? path.join(game.modFolderPath, parsed.characterName, bareName)
        : ''
      const disabledPath = game?.modFolderPath
        ? path.join(game.modFolderPath, parsed.characterName, `DISABLED_${bareName}`)
        : ''
      // 动作前先避让云锁：墓碑/blob/本地删除都会和交换窗口抢同一目录。
      // 启用/停用两种形态都查（isModLocked 内部也会剥 DISABLED_），目录缺失时
      // 仍看 isModBusy——needs_manual_recovery 下 modDir 可能已不存在而 backup 还在。
      const localDirs = game?.modFolderPath
        ? findCloudModDirs(game.modFolderPath, parsed.characterName, bareName)
        : []
      const localDir = localDirs[0] || ''
      if (
        (enabledPath && cloudArchiveService.isModLocked(gameId, enabledPath)) ||
        (disabledPath && cloudArchiveService.isModLocked(gameId, disabledPath)) ||
        localDirs.some((dir) => cloudArchiveService.isModLocked(gameId, dir)) ||
        cloudArchiveService.isModBusy(`${parsed.characterName}::${bareName}`)
      ) {
        return cloudFailure({ code: 'CLOUD_MOD_BUSY', message: '云任务进行中，暂不能删除归档' })
      }
      const manifest = await cloudArchiveService.pullRemoteList(gameId)
      const entry = manifest.entries[modKey]
      // 清单已被别处删掉时，本地骨架仍记着 archiveId；用它清掉遗留 blob，
      // 否则该 .7z 永远没有墓碑引用，只能等孤儿清理
      let localArchiveId: string | undefined
      if (localDir) {
        const localRead = readModCloudArchive(localDir)
        if (localRead.state === 'tracked' && typeof localRead.cloud.archiveId === 'string') {
          localArchiveId = localRead.cloud.archiveId
        } else if (localRead.state === 'unreadable') {
          console.warn('[LZ Main] 读取本地云归档元数据失败，跳过遗留 blob 清理:', localRead.error)
        }
      }
      const manifestEntryFound = entry !== undefined
      await deleteCloudRemoteArchive(gameId, modKey, entry?.archiveId || localArchiveId)
      // 墓碑已提交后先清理全部同名副本的 cloudArchive，再考虑删除本地骨架：
      // 启用/停用目录可能并存，且删除成功时只会移走其中一个，不能把 localDeleted:true 当成“没有残留引用”
      if (game?.modFolderPath && localDir) {
        const metaCleared = modEngine.clearCloudArchiveMeta(game.modFolderPath, parsed.characterName, bareName)
        if (!metaCleared) {
          console.warn('[LZ Main] 远端归档已删除，但本地同名副本的云引用未全部清理，请检查副本 mod.json')
        }
      }
      let localDeleted: boolean | undefined
      if (payload.deleteLocalSkeleton === true) {
        // deleted 语义指远端墓碑；本地删除结果单独透出，失败时不能报成整体成功
        localDeleted = game
          ? await removeLocalModDir(game, entry?.characterName || parsed.characterName, entry?.folderName || bareName)
          : false
      }
      broadcastCloudStateChanged({ gameId, reason: 'remote_deleted', affectedModIds: [modKey] })
      return cloudOk({
        deleted: true,
        manifestEntryFound,
        ...(localDeleted !== undefined ? { localDeleted } : {})
      })
    } catch (err: any) {
      logCloudFailure('cloud:deleteRemoteArchive', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:pullManifest', async (_, payload: any) => {
    try {
      if (typeof payload?.gameId !== 'string') {
        return cloudFailure({ code: 'CLOUD_INVALID_PATH', message: '无效的游戏 ID' })
      }
      const createSkeletons = payload?.createSkeletons !== false
      const result = await cloudArchiveService.rebuildIndexFromRemote(payload.gameId, { createSkeletons })
      const manifest = await cloudArchiveService.pullRemoteList(payload.gameId)
      const affected = [...result.created, ...result.linked]
      broadcastCloudStateChanged({ gameId: payload.gameId, reason: 'manifest_pulled', affectedModIds: affected })
      return cloudOk({
        added: result.created.length,
        linked: result.linked.length,
        conflicts: result.conflicts,
        revision: manifest.revision
      })
    } catch (err: any) {
      logCloudFailure('cloud:pullManifest', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:syncDirtyMeta', async (_, payload: any) => {
    try {
      if (!isSingleSegmentId(payload?.gameId) || !configStore.getGameById(payload.gameId)) {
        return cloudFailure({ code: 'CLOUD_INVALID_PATH', message: '无效的游戏 ID' })
      }
      if (!getEffectiveCloudConfig().enabled) {
        return cloudFailure({ code: 'CLOUD_NOT_CONFIGURED', message: '云归档未启用' })
      }
      const result = await cloudArchiveService.syncDirtyMeta(payload.gameId)
      // errors 即使为空也透出，M4 可按稳定形状渲染逐项失败
      return cloudOk({ syncedCount: result.syncedCount, errors: result.errors })
    } catch (err: any) {
      logCloudFailure('cloud:syncDirtyMeta', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:cleanupOrphanBlobs', async (_, payload: any) => {
    try {
      // gameId 会拼进远端路径，必须按单段校验，不能只判断“是字符串”
      if (!isSingleSegmentId(payload?.gameId)) {
        return cloudFailure({ code: 'CLOUD_INVALID_PATH', message: '无效的游戏 ID' })
      }
      if (!configStore.getGameById(payload.gameId)) {
        return cloudFailure({ code: 'CLOUD_INVALID_PATH', message: '无效的游戏 ID' })
      }
      if (!getEffectiveCloudConfig().enabled) {
        return cloudFailure({ code: 'CLOUD_NOT_CONFIGURED', message: '云归档未启用' })
      }
      // 服务层独占守卫覆盖整个异步清理：期间拒绝新任务入队，并在每次 DELETE 前
      // 实时重读 WAL/本机骨架引用；主进程不再使用会在网络等待期间过期的静态快照。
      const result = await cloudArchiveService.cleanupOrphanBlobs({
        gameId: payload.gameId,
        dryRun: payload.dryRun === true,
        ignoreGraceWindow: payload.ignoreGraceWindow === true,
        expectedPlanId: typeof payload.expectedPlanId === 'string' ? payload.expectedPlanId : undefined
      })
      return cloudOk(result)
    } catch (err: any) {
      logCloudFailure('cloud:cleanupOrphanBlobs', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:retryManualRecovery', async (_, payload: any) => {
    try {
      if (typeof payload?.txId !== 'string') {
        return cloudFailure({ code: 'CLOUD_INVALID_PATH', message: '无效的 WAL 事务 ID' })
      }
      // 恢复 rename 会重新放回带 archiveId 的本地骨架；与孤儿清理共用服务独占段，
      // 防止逐包复核后、DELETE 前本地恢复出一个正在被当作孤儿清理的包。
      const recovered = await cloudArchiveService.runRecoveryExclusive(async () => {
        const tx = readTransaction(payload.txId)
        if (!tx) return false
        if (tx.phase !== 'needs_manual_recovery') {
          // 上次 markManual 写回失败只在内存告警；本次重试先把人工状态落盘，仍不可写则显式报错而不是静默忽略。
          if (!cloudArchiveService.persistManualNotice(tx.txId)) return false
        }
        if (tx.manifestCommitted) {
          // 已提交归档先回读远端摘要再收尾；核验或清理失败均由服务保持/恢复 manual，备份不会被提前删除。
          if (!(await cloudArchiveService.completeCommittedRecovery(tx.txId))) return false
        } else {
          // 未提交清单的 manual 表示交换未完成、原目录应还原；走 WAL 的幂等回滚并直接放弃事务，绝不伪装成 swapped 触发归档补提交。
          const rolledBack = await rollbackManualTransaction(tx.txId)
          if (!rolledBack) return false
        }
        cloudArchiveService.refreshRecoveryLocks()
        broadcastCloudStateChanged({ gameId: tx.gameId, reason: 'wal_recovered', affectedModIds: [tx.modKey] })
        return true
      })
      return cloudOk({ recovered })
    } catch (err: any) {
      logCloudFailure('cloud:retryManualRecovery', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:getQueueState', async (_, payload: any) => {
    try {
      const gameId = typeof payload?.gameId === 'string' ? payload.gameId : undefined
      const manualRecoveries: WalRecoveryItem[] = cloudArchiveService.listManualRecoveries()
      return cloudOk({
        pausedByGame: cloudGameWatcher.getSnapshot().pausedByGame,
        // details 是 IPC 层增强：CloudTaskState 本体不含依赖清单（如 BaseMod dependents），
        // 仅失败任务从服务侧按 taskId 取回，正常任务为 undefined
        tasks: cloudArchiveService.listTasks(gameId).map((task) => ({
          ...task,
          details: cloudArchiveService.getTaskErrorDetails(task.taskId) ?? undefined
        })),
        manualRecoveries,
        // 已隔离的损坏 WAL 不属于任何可恢复任务，按目录只读列出供恢复横幅提示
        quarantinedWal: listQuarantinedWalFiles()
      })
    } catch (err: any) {
      logCloudFailure('cloud:getQueueState', err)
      return cloudFailure(err)
    }
  })

  ipcMain.handle('cloud:cancelTask', async (_, payload: any) => {
    try {
      if (typeof payload?.taskId !== 'string') {
        return cloudFailure({ code: 'CLOUD_INVALID_PATH', message: '无效的任务 ID' })
      }
      return cloudOk({ cancelled: cloudArchiveService.cancelTask(payload.taskId) })
    } catch (err: any) {
      logCloudFailure('cloud:cancelTask', err)
      return cloudFailure(err)
    }
  })

  // 云占用 → Mod 写 IPC 的统一拒绝形状（T22）
  const cloudModBusy = () => ({
    success: false as const,
    errorCode: 'CLOUD_MOD_BUSY' as CloudErrorCode,
    error: '该 Mod 正在进行云端归档/恢复操作，请稍后再试'
  })
  const isPathLockedByCloud = (target: string): boolean => {
    const game = findGameForModPath(target)
    return !!game && cloudArchiveService.isModLocked(game.id, target)
  }
  /** 文件类入参（.ini / 图片）按前两级目录还原 Mod 根，再查同一把锁 */
  const isFileInLockedMod = (filePath: string): boolean => {
    const game = findGameForModPath(filePath)
    if (!game || !game.modFolderPath) return false
    const rel = path.relative(path.resolve(game.modFolderPath), path.resolve(filePath))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
    const parts = rel.split(path.sep)
    if (parts.length < 2) return false
    return cloudArchiveService.isModLocked(game.id, path.join(game.modFolderPath, parts[0], parts[1]))
  }

  // Persist Bridge (Mod 设定数值记忆与保留)
  ipcMain.handle('persist:getInfo', (_, modFullPath: string) => {
    const g = configStore.getActiveGame()
    if (!g) return { hasPersist: false, hash: '', namespace: '', stateFileName: '', variables: [] }
    const envRoot = getEnvRootForGame(g)
    const safeModPath = modEngine.resolvePathInsideModRoot(modFullPath)
    if (!safeModPath || !fs.existsSync(safeModPath)) {
      return { hasPersist: false, hash: '', namespace: '', stateFileName: '', variables: [] }
    }
    return persistBridgeManager.getModPersistInfo(safeModPath, g.modFolderPath, envRoot)
  })

  ipcMain.handle('persist:prepareOverlayHotkeys', async (_, modFullPath: string) =>
    serializePersistOperation(async () => {
      const g = configStore.getActiveGame()
      if (!g) {
        return {
          success: false,
          ready: false,
          reloaded: false,
          hotkeyCount: 0,
          fallbackCount: 0,
          error: '未选择游戏'
        }
      }
      const envRoot = getEnvRootForGame(g)
      if (!envRoot) {
        return {
          success: false,
          ready: false,
          reloaded: false,
          hotkeyCount: 0,
          fallbackCount: 0,
          error: '游戏运行环境不存在'
        }
      }
      if (!(configStore.getConfig().persistBridgeEnabled ?? true)) {
        return {
          success: false,
          ready: false,
          reloaded: false,
          hotkeyCount: 0,
          fallbackCount: 0,
          error: '持久化功能未启用'
        }
      }

      try {
        const safeModPath = modEngine.resolvePathInsideModRoot(modFullPath)
        if (!safeModPath || !fs.existsSync(safeModPath)) {
          throw new Error('Mod 目录不存在或超出 Mods 根目录')
        }
        const info = persistBridgeManager.getModPersistInfo(safeModPath, g.modFolderPath, envRoot)
        if (!info.hasPersist) {
          return {
            success: true,
            ready: false,
            reloaded: false,
            hotkeyCount: 0,
            fallbackCount: 0
          }
        }
        if (!persistBridgeManager.ensureEnvironment(envRoot, false)) {
          throw new Error('无法写入 3DMigoto 运行环境')
        }

        const prepared = persistHotkeyBridge.prepareFiles(envRoot, info)
        if (prepared.hotkeyCount === 0) {
          persistHotkeyBridge.activate(safeModPath, prepared)
          return {
            success: true,
            ready: false,
            reloaded: false,
            hotkeyCount: 0,
            fallbackCount: prepared.fallbackCount
          }
        }

        const alreadyActive = persistHotkeyBridge.isActive(safeModPath, prepared.manifestHash)
        let reloaded = false
        if (prepared.changed || !alreadyActive) {
          const reload = await dispatchReloadF10({ applyEchoGuard: false })
          if (reload.success) {
            await waitForPersistReload()
            reloaded = true
          } else if (reload.reason !== 'game_not_running') {
            return {
              success: false,
              ready: false,
              reloaded: false,
              hotkeyCount: prepared.hotkeyCount,
              fallbackCount: prepared.fallbackCount,
              error:
                reload.reason === 'no_game'
                  ? '未配置游戏'
                  : '隐藏热键注册失败，已回退 F10'
            }
          }
          persistHotkeyBridge.activate(safeModPath, prepared)
        }

        return {
          success: true,
          ready: true,
          reloaded,
          hotkeyCount: prepared.hotkeyCount,
          fallbackCount: prepared.fallbackCount
        }
      } catch (error: any) {
        console.warn('[LZ Main] persist prepare overlay hotkeys failed:', error)
        return {
          success: false,
          ready: false,
          reloaded: false,
          hotkeyCount: 0,
          fallbackCount: 0,
          error: error?.message || '隐藏热键准备失败'
        }
      }
    })
  )

  ipcMain.handle('persist:updateVariable', async (
    _,
    modFullPath: string,
    varName: string,
    value: string,
    targetNamespace?: string,
    options?: { preferHotkeyBridge?: boolean }
  ) =>
    serializePersistOperation(async () => {
      const g = configStore.getActiveGame()
      if (!g) return { success: false, error: '未选择游戏' }
      const envRoot = getEnvRootForGame(g)
      const safeModPath = modEngine.resolvePathInsideModRoot(modFullPath)
      if (!safeModPath || !fs.existsSync(safeModPath)) {
        return { success: false, error: 'Mod 目录不存在或超出 Mods 根目录' }
      }
      // persist 写变量会改 Mod 目录内的状态文件；交换窗口内写入会落到将被移走的目录
      if (cloudArchiveService.isModLocked(g.id, safeModPath)) {
        return { success: false, error: '云端归档任务进行中，请稍后再试' }
      }
      const res = persistBridgeManager.updateModVariable(envRoot, g.modFolderPath, safeModPath, varName, value, targetNamespace)
      if (!res.success) return res

      const hotkeyResult = await tryApplyPreparedPersistHotkey(
        persistHotkeyBridge,
        safeModPath,
        targetNamespace,
        varName,
        value,
        options?.preferHotkeyBridge === true &&
          (configStore.getConfig().persistBridgeEnabled ?? true),
        {
          dispatchHotkey: (keys) => dispatchHotkey(keys),
          waitForRelease: waitForHotkeyRelease
        }
      )
      if (hotkeyResult.applied) {
        return { ...res, liveApplied: true, applyMode: 'hotkey' }
      }

      const live = await applyPersistLiveValue(
        envRoot,
        res.liveApply,
        () => persistBridgeManager.updateModVariable(envRoot, g.modFolderPath, safeModPath, varName, value, targetNamespace),
        persistLiveDeps
      )
      return { ...res, ...live, applyMode: 'reload' }
    })
  )

  ipcMain.handle('persist:resetVariables', async (_, modFullPath: string) =>
    serializePersistOperation(async () => {
      const g = configStore.getActiveGame()
      if (!g) return { success: false, resetCount: 0, error: '未选择游戏' }
      const envRoot = getEnvRootForGame(g)
      const safeModPath = modEngine.resolvePathInsideModRoot(modFullPath)
      if (!safeModPath || !fs.existsSync(safeModPath)) {
        return { success: false, resetCount: 0, error: 'Mod 目录不存在或超出 Mods 根目录' }
      }
      if (cloudArchiveService.isModLocked(g.id, safeModPath)) {
        return { success: false, resetCount: 0, error: '云端归档任务进行中，请稍后再试' }
      }
      const res = persistBridgeManager.resetModVariables(envRoot, g.modFolderPath, safeModPath)
      if (!res.success) return res
      const live = await applyPersistLiveValue(
        envRoot,
        res.liveApply,
        () => persistBridgeManager.resetModVariables(envRoot, g.modFolderPath, modFullPath),
        persistLiveDeps
      )
      return { ...res, ...live }
    })
  )

  ipcMain.handle('persist:clearCache', () => {
    const g = configStore.getActiveGame()
    if (!g) return { success: false, deletedCount: 0, error: '未选择游戏' }
    const envRoot = getEnvRootForGame(g)
    return persistBridgeManager.clearCache(envRoot)
  })

  // 手动锁定的一套参数快照：写进 Mod 目录的 mod.json，不受缓存上限与「清空缓存」影响
  ipcMain.handle('persist:lockVariables', async (_, modFullPath: string) =>
    serializePersistOperation(async () => {
      const g = configStore.getActiveGame()
      if (!g) return { success: false, count: 0, error: '未选择游戏' }
      const safeModPath = modEngine.resolvePathInsideModRoot(modFullPath)
      if (!safeModPath || !fs.existsSync(safeModPath)) {
        return { success: false, count: 0, error: 'Mod 目录不存在或超出 Mods 根目录' }
      }
      if (cloudArchiveService.isModLocked(g.id, safeModPath)) {
        return { success: false, count: 0, error: '云端归档任务进行中，请稍后再试' }
      }
      const res = modEngine.lockPersistVariables(safeModPath)
      if (res.success) scheduleCloudMetaSync(g.id)
      return res
    })
  )

  ipcMain.handle('persist:unlockVariables', async (_, modFullPath: string) =>
    serializePersistOperation(async () => {
      const g = configStore.getActiveGame()
      if (!g) return { success: false, count: 0, error: '未选择游戏' }
      const safeModPath = modEngine.resolvePathInsideModRoot(modFullPath)
      if (!safeModPath || !fs.existsSync(safeModPath)) {
        return { success: false, count: 0, error: 'Mod 目录不存在或超出 Mods 根目录' }
      }
      if (cloudArchiveService.isModLocked(g.id, safeModPath)) {
        return { success: false, count: 0, error: '云端归档任务进行中，请稍后再试' }
      }
      const res = modEngine.unlockPersistVariables(safeModPath)
      if (res.success) scheduleCloudMetaSync(g.id)
      return res
    })
  )

  ipcMain.handle('persist:restoreLocked', async (_, modFullPath: string) =>
    serializePersistOperation(async () => {
      const g = configStore.getActiveGame()
      if (!g) return { success: false, count: 0, error: '未选择游戏' }
      const envRoot = getEnvRootForGame(g)
      const safeModPath = modEngine.resolvePathInsideModRoot(modFullPath)
      if (!safeModPath || !fs.existsSync(safeModPath)) {
        return { success: false, count: 0, error: 'Mod 目录不存在或超出 Mods 根目录' }
      }
      if (cloudArchiveService.isModLocked(g.id, safeModPath)) {
        return { success: false, count: 0, error: '云端归档任务进行中，请稍后再试' }
      }
      const res = modEngine.restorePersistLock(safeModPath)
      if (!res.success) return res
      const live = await applyPersistLiveValue(
        envRoot,
        res.liveApply,
        () => modEngine.restorePersistLock(safeModPath),
        persistLiveDeps
      )
      return { ...res, ...live, applyMode: 'reload' }
    })
  )

  // 重置 Mod ini 为初始备份版本（兼容旧 *.qaqm-persistbak 与新 *.lz-persistbak -> *.ini）
  const handleResetModIni = async (
    target: { modFullPath?: string; characterName?: string; modName?: string } | string
  ) => {
    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath) return { success: false, error: '未选择游戏或 Mods 路径未配置', restoredCount: 0 }

    let targetModPath = ''
    if (typeof target === 'string') {
      targetModPath = target
    } else if (target?.modFullPath) {
      targetModPath = target.modFullPath
    } else if (target?.characterName && target?.modName) {
      const safeChar = modEngine.sanitizePathSegment(target.characterName)
      const safeMod = modEngine.sanitizePathSegment(target.modName)
      const p1 = path.join(g.modFolderPath, safeChar, safeMod)
      const p2 = path.join(g.modFolderPath, safeChar, `DISABLED_${safeMod}`)
      targetModPath = fs.existsSync(p1) ? p1 : p2
    }

    const safeDir = modEngine.resolvePathInsideModRoot(targetModPath)
    if (!safeDir || !fs.existsSync(safeDir)) {
      return { success: false, error: 'Mod 目录不存在或超出 Mods 根目录', restoredCount: 0 }
    }
    // 重置 ini 会直接回写 Mod 目录；云任务磁盘阶段必须互斥
    if (cloudArchiveService.isModLocked(g.id, safeDir)) {
      return { success: false, error: '云端归档任务进行中，请稍后再试', restoredCount: 0 }
    }

    const restoredCount = modEngine.restorePersistBakFiles(safeDir)
    if (restoredCount > 0) {
      const envRoot = getEnvRootForGame(g)
      if (configStore.getConfig().persistBridgeEnabled && envRoot) {
        try {
          persistBridgeManager.syncAllActiveMods(envRoot, g.modFolderPath)
        } catch (_) {}
      }
      broadcastGameChanged('manual')
      dispatchReloadF10({ applyEchoGuard: false }).catch(() => {})
    }
    return { success: true, restoredCount }
  }

  const handleResetCharacterIni = async (characterName: string) => {
    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath) return { success: false, error: '未选择游戏或 Mods 路径未配置', restoredCount: 0 }
    // 按角色批量回写不可按单个 Mod 判定，用游戏级磁盘阶段互斥
    if (cloudArchiveService.hasRunningDiskTaskForGame(g.id)) {
      return { success: false, error: '云端归档任务进行中，请稍后再试', restoredCount: 0 }
    }
    const safeChar = modEngine.sanitizePathSegment(characterName)
    if (!safeChar) return { success: false, error: '无效的角色名', restoredCount: 0 }
    const charDir = modEngine.resolvePathInsideModRoot(path.join(g.modFolderPath, safeChar))
    if (!charDir || !fs.existsSync(charDir)) {
      return { success: false, error: `角色目录不存在: ${safeChar}`, restoredCount: 0 }
    }
    let totalRestored = 0
    try {
      const entries = fs.readdirSync(charDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const modDir = path.join(charDir, entry.name)
        totalRestored += modEngine.restorePersistBakFiles(modDir)
      }
    } catch (e: any) {
      return { success: false, error: e.message || '读取角色目录失败', restoredCount: 0 }
    }
    if (totalRestored > 0) {
      const envRoot = getEnvRootForGame(g)
      if (configStore.getConfig().persistBridgeEnabled && envRoot) {
        try {
          persistBridgeManager.syncAllActiveMods(envRoot, g.modFolderPath)
        } catch (_) {}
      }
      broadcastGameChanged('manual')
      dispatchReloadF10({ applyEchoGuard: false }).catch(() => {})
    }
    return { success: true, restoredCount: totalRestored }
  }

  ipcMain.handle('persist:resetIni', (_, target) => handleResetModIni(target))
  ipcMain.handle('persist-bridge-reset-mod', (_, target) => handleResetModIni(target))
  ipcMain.handle('persist:resetIniCharacter', (_, characterName) => handleResetCharacterIni(characterName))
  ipcMain.handle('persist-bridge-reset-character', (_, characterName) => handleResetCharacterIni(characterName))

  // 修复备份回滚 (Ini Backup)
  const handleListModBackups = async (
    target: { modFullPath?: string; characterName?: string; modName?: string } | string
  ) => {
    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath) return { success: false, backups: [], error: '未选择游戏' }
    let targetModPath = ''
    if (typeof target === 'string') {
      targetModPath = target
    } else if (target?.modFullPath) {
      targetModPath = target.modFullPath
    } else if (target?.characterName && target?.modName) {
      const safeChar = modEngine.sanitizePathSegment(target.characterName)
      const safeMod = modEngine.sanitizePathSegment(target.modName)
      const p1 = path.join(g.modFolderPath, safeChar, safeMod)
      const p2 = path.join(g.modFolderPath, safeChar, `DISABLED_${safeMod}`)
      targetModPath = fs.existsSync(p1) ? p1 : p2
    }
    const safeDir = modEngine.resolvePathInsideModRoot(targetModPath)
    if (!safeDir || !fs.existsSync(safeDir)) {
      return { success: false, backups: [], error: 'Mod 目录不存在或超出 Mods 根目录' }
    }
    try {
      const isWuwa = g.id === 'wuwa'
      const backups = listIniBackupsForMod(safeDir, { includeWuwaIndependent: isWuwa })
      return { success: true, backups }
    } catch (e: any) {
      return { success: false, backups: [], error: e.message || '读取备份失败' }
    }
  }

  const handleRestoreModBackup = async (target: {
    modFullPath?: string
    characterName?: string
    modName?: string
    stamp: string
  }) => {
    if (isFixRunning) {
      return { success: false, error: '已有修复或回滚任务正在进行中，请稍后再试' }
    }
    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath) return { success: false, error: '未选择游戏' }
    let targetModPath = ''
    if (target?.modFullPath) {
      targetModPath = target.modFullPath
    } else if (target?.characterName && target?.modName) {
      const safeChar = modEngine.sanitizePathSegment(target.characterName)
      const safeMod = modEngine.sanitizePathSegment(target.modName)
      const p1 = path.join(g.modFolderPath, safeChar, safeMod)
      const p2 = path.join(g.modFolderPath, safeChar, `DISABLED_${safeMod}`)
      targetModPath = fs.existsSync(p1) ? p1 : p2
    }
    const safeDir = modEngine.resolvePathInsideModRoot(targetModPath)
    if (!safeDir || !fs.existsSync(safeDir)) {
      return { success: false, error: 'Mod 目录不存在或超出 Mods 根目录' }
    }
    // 单 Mod 回滚与云任务双向互斥：交换窗口内写 ini 会改到将被移走的目录
    if (cloudArchiveService.isModLocked(g.id, safeDir)) {
      return { success: false, error: '云端归档任务进行中，请稍后再试' }
    }
    isFixRunning = true
    try {
      const isWuwa = g.id === 'wuwa'
      const result = restoreIniBackupForMod(safeDir, target.stamp, { includeWuwaIndependent: isWuwa })
      if (result.restoredCount > 0) {
        const envRoot = getEnvRootForGame(g)
        if (configStore.getConfig().persistBridgeEnabled && envRoot) {
          try {
            persistBridgeManager.syncAllActiveMods(envRoot, g.modFolderPath)
          } catch (_) {}
        }
        broadcastGameChanged('manual')
        dispatchReloadF10({ applyEchoGuard: false }).catch(() => {})
      }
      return result
    } catch (e: any) {
      return {
        success: false,
        restoreSucceeded: false,
        cleanupAttempted: false,
        cleanupSucceeded: false,
        snapshotDeleted: false,
        cleanupFailed: false,
        snapshotFileCount: 0,
        restoredCount: 0,
        removedBackupCount: 0,
        errors: [e.message || String(e)],
        cleanupErrors: [],
        error: e.message || '回滚失败'
      }
    } finally {
      isFixRunning = false
    }
  }

  ipcMain.handle('iniBackup:list', (_, target) => handleListModBackups(target))
  ipcMain.handle('ini-backup:list-mod', (_, target) => handleListModBackups(target))
  ipcMain.handle('iniBackup:restore', (_, target) => handleRestoreModBackup(target))
  ipcMain.handle('ini-backup:restore-mod', (_, target) => handleRestoreModBackup(target))

  // Mod 修复核心 (Fix Engine & External Fixer)
  const resolveFixRequestGameId = (
    requestedGameId?: string
  ): { gameId: string; error?: string } => {
    if (requestedGameId) {
      const trimmed = String(requestedGameId).trim()
      const found = configStore
        .getConfig()
        .games.find(
          (game) =>
            game.id === trimmed ||
            (trimmed === 'wuwa' && game.id === 'wuthering-waves') ||
            (trimmed === 'wuthering-waves' && game.id === 'wuwa')
        )
      if (!found) {
        return { gameId: '', error: `修复请求的游戏无效: ${trimmed}` }
      }
      return { gameId: found.id }
    }
    const active = configStore.getActiveGame()
    return { gameId: active?.id || 'wuwa' }
  }

  const handleFixRunAll = async (options?: { mode?: 'builtin' | 'external'; gameId?: string }) => {
    if (isFixRunning) {
      return { success: false, error: '已有修复或回滚任务正在进行中，请稍后再试' }
    }
    const gameScope = resolveFixRequestGameId(options?.gameId)
    if (gameScope.error) return { success: false, error: gameScope.error }
    const targetGameId = gameScope.gameId

    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath || !fs.existsSync(g.modFolderPath)) {
      return { success: false, error: 'Mods 路径未设置或不存在，请先在设置中配置' }
    }
    // 全量修复会遍历整棵 Mods 目录，云任务磁盘阶段必须互斥
    if (cloudArchiveService.hasRunningDiskTaskForGame(g.id)) {
      return { success: false, error: '云端归档任务进行中，请稍后再试' }
    }
    const mode = options?.mode === 'external' ? 'external' : 'builtin'
    isFixRunning = true
    try {
      let result: any
      if (modFixer.toInternalGameId(targetGameId) === 'wuwa' && mode !== 'external') {
        result = await modFixer.runWuwaBuiltinFix(g.modFolderPath)
      } else {
        const exePath = modFixer.resolveFixExePath(targetGameId)
        if (!exePath) return { success: false, error: '当前游戏没有对应的修复程序' }
        result = await modFixer.runExternalFixerForGame(targetGameId, exePath, g.modFolderPath)
        result = { ...result, exeName: path.basename(exePath) }
      }
      broadcastGameChanged('fix')
      return result
    } catch (e: any) {
      return { success: false, error: e.message || String(e) }
    } finally {
      isFixRunning = false
    }
  }

  const handleFixRunCharacter = async (payload: {
    characterName: string
    mode?: 'builtin' | 'external'
    gameId?: string
  }) => {
    if (isFixRunning) {
      return { success: false, error: '已有修复或回滚任务正在进行中，请稍后再试' }
    }
    const gameScope = resolveFixRequestGameId(payload?.gameId)
    if (gameScope.error) return { success: false, error: gameScope.error }
    const targetGameId = gameScope.gameId

    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath || !fs.existsSync(g.modFolderPath)) {
      return { success: false, error: 'Mods 路径未设置或不存在，请先在设置中配置' }
    }
    if (cloudArchiveService.hasRunningDiskTaskForGame(g.id)) {
      return { success: false, error: '云端归档任务进行中，请稍后再试' }
    }
    const safeChar = modEngine.sanitizePathSegment(payload?.characterName)
    if (!safeChar) return { success: false, error: '角色名称无效' }
    const charDir = modEngine.resolvePathInsideModRoot(path.join(g.modFolderPath, safeChar))
    if (!charDir || !fs.existsSync(charDir)) {
      return { success: false, error: `角色目录不存在或超出 Mods 路径: ${safeChar}` }
    }
    const mode = payload?.mode === 'external' ? 'external' : 'builtin'
    isFixRunning = true
    try {
      let result: any
      if (modFixer.toInternalGameId(targetGameId) === 'wuwa' && mode !== 'external') {
        result = await modFixer.runWuwaBuiltinFix(charDir)
      } else {
        const exePath = modFixer.resolveFixExePath(targetGameId)
        if (!exePath) return { success: false, error: '当前游戏没有对应的修复程序' }
        result = await modFixer.runExternalFixerForGame(targetGameId, exePath, charDir)
        result = { ...result, exeName: path.basename(exePath) }
      }
      broadcastGameChanged('fix')
      return result
    } catch (e: any) {
      return { success: false, error: e.message || String(e) }
    } finally {
      isFixRunning = false
    }
  }

  const handleFixRunMod = async (payload: {
    modFullPath?: string
    characterName?: string
    modName?: string
    mode?: 'builtin' | 'external'
    gameId?: string
  }) => {
    if (isFixRunning) {
      return { success: false, error: '已有修复或回滚任务正在进行中，请稍后再试' }
    }
    const gameScope = resolveFixRequestGameId(payload?.gameId)
    if (gameScope.error) return { success: false, error: gameScope.error }
    const targetGameId = gameScope.gameId

    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath || !fs.existsSync(g.modFolderPath)) {
      return { success: false, error: 'Mods 路径未设置或不存在，请先在设置中配置' }
    }
    let targetModPath = ''
    if (payload?.modFullPath) {
      targetModPath = payload.modFullPath
    } else if (payload?.characterName && payload?.modName) {
      const safeChar = modEngine.sanitizePathSegment(payload.characterName)
      const safeMod = modEngine.sanitizePathSegment(payload.modName)
      const p1 = path.join(g.modFolderPath, safeChar, safeMod)
      const p2 = path.join(g.modFolderPath, safeChar, `DISABLED_${safeMod}`)
      targetModPath = fs.existsSync(p1) ? p1 : p2
    }
    const safeDir = modEngine.resolvePathInsideModRoot(targetModPath)
    if (!safeDir || !fs.existsSync(safeDir)) {
      return {
        success: false,
        error: `Mod 目录不存在或超出 Mods 根目录: ${payload?.modName || targetModPath}`
      }
    }
    if (cloudArchiveService.isModLocked(g.id, safeDir)) {
      return { success: false, error: '云端归档任务进行中，请稍后再试' }
    }
    const mode = payload?.mode === 'external' ? 'external' : 'builtin'
    isFixRunning = true
    try {
      let result: any
      if (modFixer.toInternalGameId(targetGameId) === 'wuwa' && mode !== 'external') {
        result = await modFixer.runWuwaBuiltinFix(safeDir)
      } else {
        const exePath = modFixer.resolveFixExePath(targetGameId)
        if (!exePath) return { success: false, error: '当前游戏没有对应的修复程序' }
        result = await modFixer.runExternalFixerForGame(targetGameId, exePath, safeDir)
        result = { ...result, exeName: path.basename(exePath) }
      }
      broadcastGameChanged('fix')
      return result
    } catch (e: any) {
      return { success: false, error: e.message || String(e) }
    } finally {
      isFixRunning = false
    }
  }

  ipcMain.handle('fix:runAll', (_, options) => handleFixRunAll(options))
  ipcMain.handle('fix:run-all', (_, options) => handleFixRunAll(options))
  ipcMain.handle('fix:runCharacter', (_, payload) => handleFixRunCharacter(payload))
  ipcMain.handle('fix:run-character', (_, payload) => handleFixRunCharacter(payload))
  ipcMain.handle('fix:runMod', (_, payload) => handleFixRunMod(payload))
  ipcMain.handle('fix:run-mod', (_, payload) => handleFixRunMod(payload))

  const handleFixGetStatus = (_: any, options?: { gameId?: string }) => {
    const gameScope = resolveFixRequestGameId(options?.gameId)
    if (gameScope.error) return { success: false, error: gameScope.error }
    return modFixer.getStatus(gameScope.gameId)
  }
  ipcMain.handle('fix:getStatus', handleFixGetStatus)
  ipcMain.handle('fix:get-exe-path', handleFixGetStatus)

  const handleFixUpdateWuwaRules = async () => {
    try {
      const result = await modFixer.updateWuwaFixRules({ force: true })
      return {
        success: true,
        checked: result.checked,
        updated: result.updated,
        ruleSource: result.source,
        ruleVersion: result.manifest?.toolVersion,
        ruleRevision: result.manifest?.revision,
        gameVersion: result.manifest?.gameVersion,
        ...getWuwaFixRuleMetadata(result.manifest)
      }
    } catch (error: any) {
      let local: any = null
      try {
        local = modFixer.loadBestLocalWuwaFixRules()
      } catch (_) {}
      return {
        success: false,
        error: error?.message || String(error),
        ruleSource: local?.source,
        ruleVersion: local?.manifest?.toolVersion,
        ruleRevision: local?.manifest?.revision,
        gameVersion: local?.manifest?.gameVersion,
        ...(local?.manifest ? getWuwaFixRuleMetadata(local.manifest) : {})
      }
    }
  }
  ipcMain.handle('fix:updateWuwaRules', handleFixUpdateWuwaRules)
  ipcMain.handle('fix:update-wuwa-rules', handleFixUpdateWuwaRules)

  const handleFixSelectCustomExe = async (_: any, options?: { gameId?: string }) => {
    try {
      const gameScope = resolveFixRequestGameId(options?.gameId)
      if (gameScope.error) return { success: false, error: gameScope.error }
      const targetGameId = gameScope.gameId

      const dialogWindow = mainWindow ?? undefined
      const dialogOptions = {
        title: '选择修复程序',
        filters: [{ name: '修复程序或压缩包', extensions: ['exe', 'zip', 'rar', '7z'] }],
        properties: ['openFile'] as ['openFile']
      }
      const result = dialogWindow
        ? await dialog.showOpenDialog(dialogWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions)
      if (result.canceled || !result.filePaths.length) return { canceled: true }
      const src = result.filePaths[0]
      console.log(`[mod-fixer] Selecting managed fixer: src=${src}, gameId=${targetGameId}`)
      const installed = await modFixer.installManagedFixerFromSource(src, targetGameId)
      return { ...installed, exePath: installed.resolvedExePath }
    } catch (e: any) {
      console.error(`[mod-fixer] selectCustomExe failed: ${e.message}`)
      return { success: false, error: e.message }
    }
  }
  ipcMain.handle('fix:selectCustomExe', handleFixSelectCustomExe)
  ipcMain.handle('fix:select-custom-exe', handleFixSelectCustomExe)

  // Mods
  ipcMain.handle('mods:scan', async () => {
    const g = configStore.getActiveGame()
    if (!g) return {}
    modEngine.setModFolderPath(g.modFolderPath)
    let rawLocalResult = await modEngine.scanMods()

    // 旧译名目录先改名为官方名：归一化后的列表用官方名展示，若磁盘目录没跟着改，
    // 后续按官方名启停/打开目录会找不到。改名失败（被占用）时保持原样，下次扫描重试。
    if (modEngine.migrateLegacyCharacterDirs(g.id)) {
      rawLocalResult = await modEngine.scanMods()
    }
    const result: Record<string, any[]> = {}

    // 1. 扫描本地文件夹并统一归一化为国服官方标准名（消除因别名并存产生的重复条目）
    for (const [rawCharName, mods] of Object.entries(rawLocalResult)) {
      const canonicalName = normalizeCharacterName(rawCharName, g.id)
      if (!result[canonicalName]) {
        result[canonicalName] = [...mods]
      } else {
        result[canonicalName].push(...mods)
      }
    }

    // 2. 合并游戏官方全量角色图鉴，确保尚未在本地建目录的角色也能在“全部角色”筛选中显示
    try {
      const roster = getCharactersForGame(g.id)
      if (Array.isArray(roster)) {
        for (const item of roster) {
          if (item.id === 'all' || !item.name) continue
          const canonicalName = normalizeCharacterName(item.name, g.id)
          if (!result[canonicalName]) {
            result[canonicalName] = []
          }
        }
      }
    } catch (_) {}

    return result
  })

  ipcMain.handle('mods:openCharacterFolder', (_, charName: string) => {
    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath) return { success: false, error: '未选择游戏或未配置Mod路径' }
    // normalizeCharacterName 对未知名原样返回，必须再消毒并校验是否仍在 Mods 根内，
    // 否则渲染进程传 "../.." 就能让主进程创建/打开盘上任意目录
    const canonicalName = modEngine.sanitizePathSegment(normalizeCharacterName(charName, g.id))
    if (!canonicalName) return { success: false, error: '无效的角色名称' }
    const safeCharPath = resolvePathInsideRoot(g.modFolderPath, path.join(g.modFolderPath, canonicalName))
    if (!safeCharPath) return { success: false, error: '非法角色目录路径' }
    if (!fs.existsSync(safeCharPath)) {
      try {
        fs.mkdirSync(safeCharPath, { recursive: true })
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    }
    shell.openPath(safeCharPath)
    return { success: true, path: safeCharPath }
  })

  ipcMain.handle('characters:getAvatars', (_, gameId?: string) => {
    // 显式传入 gameId（如悬浮窗）时必须用该游戏自己的 modFolderPath 扫描，
    // 否则头像索引与当前激活游戏错配
    const g = gameId
      ? (configStore.getGameById(gameId) || configStore.getActiveGame())
      : configStore.getActiveGame()
    if (g) {
      modEngine.setModFolderPath(g.modFolderPath)
    }
    return modEngine.getCharacterAvatars(gameId || g?.id)
  })

  // 批量读取 Mod 元数据（批量检查更新用）：一次 IPC 并发读取，替代渲染层 N+1 串行
  ipcMain.handle('mods:batchDetails', async (_, fullPaths: string[]) => {
    if (!Array.isArray(fullPaths)) return {}
    const list = fullPaths.filter((p) => typeof p === 'string' && p).slice(0, 2000)
    const concurrency = 8
    const result: Record<string, any> = {}
    let cursor = 0
    const workers = Array(Math.min(concurrency, list.length))
      .fill(null)
      .map(async () => {
        while (cursor < list.length) {
          const p = list[cursor++]
          try {
            const d = await modEngine.getModDetails(p)
            if (d) {
              // modId/version/lastUpdated 位于 getModDetails 返回值的 metadata 下
              const meta: any = (d as any).metadata || {}
              result[p] = {
                fullPath: p,
                modId: meta.modId,
                version: meta.version,
                lastUpdated: meta.lastUpdated
              }
            }
          } catch (_) {
            /* 单个失败不影响整体 */
          }
        }
      })
    await Promise.all(workers)
    return result
  })

  ipcMain.handle('mods:toggle', async (_, charName: string, modName: string, enabled: boolean, options?: { force?: boolean }) => {
    const g = configStore.getActiveGame()
    if (g) modEngine.setModFolderPath(g.modFolderPath)

    // 云任务期间目录可能正被交换或瘦身，任何本地改名都必须让路
    if (g?.modFolderPath) {
      const enabledPath = path.join(g.modFolderPath, charName, modName)
      const disabledPath = path.join(g.modFolderPath, charName, `DISABLED_${modName}`)
      if (cloudArchiveService.isModLocked(g.id, enabledPath) || cloudArchiveService.isModLocked(g.id, disabledPath)) {
        return cloudModBusy()
      }
    }

    // 停用基底 Mod 前先确认依赖；force 由渲染层的二次确认弹窗传入
    if (!enabled && options?.force !== true) {
      const guard = modEngine.getBaseModDisableGuard(charName, modName)
      if (guard?.needsConfirm) {
        const error =
          guard.reason === 'namespace-missing'
            ? '该 Mod 被识别为基底 Mod，但未能解析 namespace，无法确认依赖关系'
            : guard.reason === 'scan-truncated'
              ? '依赖扫描未完成，无法确认是否有 Mod 依赖此基底 Mod'
              : `该 Mod 是基底 Mod，仍有 ${guard.enabledDependents.length} 个启用中的 Mod 依赖它`
        return {
          success: false,
          needsConfirm: true,
          error,
          namespace: guard.namespace,
          dependents: guard.enabledDependents,
          scanTruncated: guard.scanTruncated
        }
      }
    }

    // 进程检查与下面的改名/持久化并行：快路径不成立时 tasklist 需要 ~200 ms，
    // 串行叠加会让 F10 明显变慢。守卫已通过，说明这次切换确实会派发 F10。
    const gameId = g?.id || ''
    const candidates = g ? gameFocusService.getCandidateProcessNames(g) : []
    const procName = g?.gamePath ? path.basename(g.gamePath) : ''
    const overlayWin = overlayManager.getWindow()
    const overlayFocused = !!(
      overlayWin &&
      !overlayWin.isDestroyed() &&
      overlayWin.isVisible() &&
      overlayWin.isFocused()
    )
    const gameRunningPromise =
      g && (candidates.length > 0 || procName)
        ? isGameRunningCached(
            candidates.length > 0 ? candidates : procName,
            overlayFocused ? { maxRecordAgeMs: GAME_FOREGROUND_PID_MAX_AGE_SELF_MS } : undefined
          )
        : undefined

    const res = await modEngine.toggleMod(charName, modName, enabled)
    // 切换成功后自动触发 F10 游戏内热刷新
    if (res.success) {
      dispatchReloadF10({ applyEchoGuard: false, gameRunning: gameRunningPromise, gameId }).catch(() => {})
    }
    return res
  })

  ipcMain.handle('mods:getDetails', (_, modFullPath: string) => {
    return modEngine.getModDetails(modFullPath)
  })

  // 基底 Mod / 着色器缓存
  ipcMain.handle('baseMod:getStatus', (_, modFullPath: string) => {
    const g = configStore.getActiveGame()
    if (!g) return null
    modEngine.setModFolderPath(g.modFolderPath)
    return modEngine.getBaseModStatus(modFullPath, getEnvRootForGame(g))
  })

  ipcMain.handle('baseMod:setShaderCache', (_, modFullPath: string, enabled: boolean) => {
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择游戏' }
    if (isPathLockedByCloud(modFullPath)) return cloudModBusy()
    modEngine.setModFolderPath(g.modFolderPath)
    return modEngine.setShaderCacheEnabled(modFullPath, enabled === true)
  })

  ipcMain.handle('baseMod:clearShaderCache', async () => {
    const g = configStore.getActiveGame()
    if (!g) {
      return { success: false, deletedCount: 0, failedCount: 0, errors: [], error: '未选择游戏' }
    }
    const candidates = gameFocusService.getCandidateProcessNames(g)
    const procName = g.gamePath ? path.basename(g.gamePath) : ''
    const running =
      candidates.length > 0
        ? await isGameRunningCached(candidates)
        : procName
          ? await isGameRunningCached(procName)
          : false
    if (running) {
      return {
        success: false,
        deletedCount: 0,
        failedCount: 0,
        errors: [],
        error: '游戏正在运行，请先退出游戏再清理着色器缓存'
      }
    }
    return modEngine.clearShaderCache(getEnvRootForGame(g))
  })

  ipcMain.handle('baseMod:openShaderCache', async () => {
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择游戏' }
    const info = modEngine.getShaderCacheInfo(getEnvRootForGame(g))
    if (!info.path) return { success: false, error: info.error || '未找到着色器缓存目录' }
    if (!info.exists) return { success: false, error: '缓存目录尚不存在，游戏首次启用缓存后会生成' }
    const err = await shell.openPath(info.path)
    return err ? { success: false, error: err } : { success: true, path: info.path }
  })

  ipcMain.handle('mods:saveMetadata', (_, modFullPath: string, metadata: any) => {
    if (isPathLockedByCloud(modFullPath)) {
      console.warn('[LZ Main] cloud busy: mods:saveMetadata')
      return false
    }
    const success = modEngine.saveModMetadata(modFullPath, metadata)
    if (success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return success
  })

  ipcMain.handle('mods:setBroken', (_, modFullPath: string, isBroken: boolean, reason?: string) => {
    if (isPathLockedByCloud(modFullPath)) return cloudModBusy()
    const success = modEngine.setModBrokenStatus(modFullPath, isBroken, reason)
    if (success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return { success }
  })

  ipcMain.handle('mods:checkUpdate', async (_, params: { modId: number; localDate?: any; localVersion?: string }) => {
    return checkModUpdate(params)
  })

  ipcMain.handle('mods:checkAllUpdates', async (_, mods: Array<{ fullPath: string; modId: number; lastUpdated?: any; version?: string }>) => {
    return checkAllModsUpdates(mods)
  })

  ipcMain.handle('mods:openFolder', (_, modFullPath: string) => {
    // 渲染进程可以传任意字符串；只放行任一游戏 Mods 目录内部的路径，
    // 否则 shell.openPath 会变成打开磁盘任意位置（甚至可执行文件）的入口
    const game = findGameForModPath(modFullPath)
    const safePath = game ? resolvePathInsideRoot(game.modFolderPath, modFullPath) : null
    if (!safePath) {
      console.warn('[LZ Main] mods:openFolder rejected')
      return '拒绝打开：路径不在任何游戏的 Mods 目录内'
    }
    return shell.openPath(safePath)
  })

  ipcMain.handle('mods:setAsCover', (_, modFullPath: string, imagePath: string) => {
    if (isPathLockedByCloud(modFullPath)) {
      console.warn('[LZ Main] cloud busy: mods:setAsCover')
      return false
    }
    const success = modEngine.setAsCoverImage(modFullPath, imagePath)
    if (success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return success
  })

  ipcMain.handle('mods:clearCover', (_, modFullPath: string) => {
    if (isPathLockedByCloud(modFullPath)) {
      console.warn('[LZ Main] cloud busy: mods:clearCover')
      return false
    }
    const success = modEngine.clearCoverImage(modFullPath)
    if (success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return success
  })

  ipcMain.handle('mods:rename', (_, modFullPath: string, newName: string) => {
    if (isPathLockedByCloud(modFullPath)) return cloudModBusy()
    const res = modEngine.renameMod(modFullPath, newName)
    if (res.success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return res
  })

  ipcMain.handle('mods:restoreOriginalName', (_, modFullPath: string) => {
    if (isPathLockedByCloud(modFullPath)) return cloudModBusy()
    const res = modEngine.restoreOriginalModName(modFullPath)
    if (res.success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return res
  })

  // 复用已有的在线翻译（Google GTX + MyMemory 兜底），只返回译名供用户确认，不落盘
  ipcMain.handle('mods:translateTitle', async (_, title: string) => {
    try {
      const res = await translateModDetails({ title })
      return { success: true, translated: res.translatedTitle || '' }
    } catch (err: any) {
      return { success: false, translated: '', error: err?.message || '翻译失败' }
    }
  })

  ipcMain.handle('mods:readOriginalName', (_, modFullPath: string) => {
    return modEngine.readOriginalName(modFullPath)
  })

  ipcMain.handle('mods:saveCoverFromData', (_, modFullPath: string, dataUrl: string) => {
    if (isPathLockedByCloud(modFullPath)) {
      console.warn('[LZ Main] cloud busy: mods:saveCoverFromData')
      return false
    }
    const success = modEngine.saveCoverFromDataUrl(modFullPath, dataUrl)
    if (success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return success
  })

  ipcMain.handle('mods:hasCoverBackup', (_, modFullPath: string) => {
    return modEngine.hasCoverBackup(modFullPath)
  })

  ipcMain.handle('mods:rollbackCover', (_, modFullPath: string) => {
    if (isPathLockedByCloud(modFullPath)) {
      console.warn('[LZ Main] cloud busy: mods:rollbackCover')
      return false
    }
    const success = modEngine.rollbackCover(modFullPath)
    if (success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return success
  })

  ipcMain.handle('mods:deleteImage', (_, imagePath: string) => {
    if (isFileInLockedMod(imagePath)) {
      console.warn('[LZ Main] cloud busy: mods:deleteImage')
      return false
    }
    const success = modEngine.deleteModImage(imagePath)
    if (success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return success
  })

  // 删除含云端归档的 Mod：缺省必须二选一确认（§4.4.6 / §8.3 方案 A）
  const normalizeCloudDeleteMode = (value: unknown): 'local_only' | 'local_and_remote' | null => {
    // 只认 v5 方案 §4.4.6 / §8.3 的 snake_case 拼写；M4 必须按文档值传参，
    // 其它写法一律视为“未确认”重新弹窗，避免两套拼写长期并存
    if (value === 'local_only' || value === 'local_and_remote') return value
    return null
  }
  /**
   * 删除前的本地根守卫预检：必须先于云拦截/远端删除执行，
   * 否则会出现“远端墓碑已提交、本地却被根守卫拒绝”的不一致。
   */
  const resolveDeleteTarget = (
    modFullPath: string
  ): { game: CloudGameConfig; target: string } | { error: { success: false; error: string } } => {
    const game = findGameForModPath(modFullPath)
    if (!game || !game.modFolderPath) {
      return { error: { success: false, error: 'Mod 目录不属于任何已配置游戏' } }
    }
    const target = resolvePathInsideRoot(game.modFolderPath, modFullPath)
    if (!target || !fs.existsSync(target)) {
      return { error: { success: false, error: 'Mod 目录不存在或超出 Mods 根目录' } }
    }
    const rel = path.relative(path.resolve(game.modFolderPath), path.resolve(target))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.split(/[\\/]/).length < 2) {
      return { error: { success: false, error: '非法删除路径：无法直接删除角色分类目录或根目录' } }
    }
    try {
      const stat = fs.lstatSync(target)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { error: { success: false, error: '非法删除目标：仅允许移除普通 Mod 目录' } }
      }
    } catch (err: any) {
      return { error: { success: false, error: err?.message || '读取模组目录信息失败' } }
    }
    return { game, target }
  }

  const cloudAwareDeleteBlock = async (
    modFullPath: string,
    options?: { cloudDeleteMode?: string }
  ): Promise<Record<string, unknown> | null> => {
    const game = findGameForModPath(modFullPath)
    if (game && cloudArchiveService.isModLocked(game.id, modFullPath)) return cloudModBusy()
    // 非游戏目录交给 removeModDirectorySafely 的根守卫拒绝，不在这里读取任意路径
    if (!game) return null
    const read = readModCloudArchive(modFullPath)
    const mode = normalizeCloudDeleteMode(options?.cloudDeleteMode)
    if (read.state === 'unreadable') {
      // mod.json 损坏不能把删除彻底堵死：用户已确认口径就按口径执行。
      // local_only 只删本地，必须放行，否则确认后仍被拦截会形成永远删不掉的死循环；
      // local_and_remote 继续走既有远端删除流程（那里对 unreadable 只告警并跳过 localArchiveId）；
      // 只有口径缺失/非法时才 fail-closed 要求确认。
      if (!mode) {
        return {
          success: false,
          errorCode: 'MOD_CLOUD_DELETE_CONFIRM_REQUIRED',
          needsCloudConfirm: true,
          error: '无法读取 Mod 元数据，请确认是否同步删除云端数据'
        }
      }
      if (mode === 'local_only') return null
      // local_and_remote 落到下面：没有本地 archiveId，按清单条目删远端
    }
    if (read.state === 'none') return null
    const cloud = read.state === 'tracked' ? read.cloud : {}
    if (!mode) {
      return {
        success: false,
        errorCode: 'MOD_CLOUD_DELETE_CONFIRM_REQUIRED',
        needsCloudConfirm: true,
        error: '该 Mod 已关联云端归档，请确认是否同步删除云端数据'
      }
    }
    if (mode !== 'local_and_remote') return null
    const characterName = path.basename(path.dirname(modFullPath))
    const folderName = stripDisabledPrefix(path.basename(modFullPath))
    const modKey = `${characterName}::${folderName}`
    try {
      await deleteCloudRemoteArchive(game.id, modKey, typeof cloud.archiveId === 'string' ? cloud.archiveId : undefined)
    } catch (err: any) {
      return {
        success: false,
        errorCode: typeof err?.code === 'string' ? err.code : 'CLOUD_WEBDAV_HTTP_ERROR',
        error: err?.message || '删除云端归档失败'
      }
    }
    // 墓碑已提交：在调用方移走选中的那个目录之前清掉所有同名启用/停用副本的云引用，
    // 否则本地删除成功时另一个副本仍保留已删 archiveId，详情页也会继续把它当成云端 Mod
    const metaCleared = modEngine.clearCloudArchiveMeta(game.modFolderPath, characterName, folderName)
    if (!metaCleared) {
      console.warn('[LZ Main] 远端归档已删除，但本地同名副本的云引用未全部清理，请检查副本 mod.json')
    }
    broadcastCloudStateChanged({ gameId: game.id, reason: 'remote_deleted', affectedModIds: [modKey] })
    return null
  }

  ipcMain.handle('mods:delete', async (_, modFullPath: string, options?: { cloudDeleteMode?: string }) => {
    const resolved = resolveDeleteTarget(modFullPath)
    if ('error' in resolved) return resolved.error
    const blocked = await cloudAwareDeleteBlock(resolved.target, options)
    if (blocked) return blocked
    return removeModDirectorySafely({
      modFullPath: resolved.target,
      modRoot: resolved.game.modFolderPath,
      trashItem: (target) => shell.trashItem(target),
      allowPermanentFallback: true,
      removeDir: (target) => {
        console.warn('[LZ Main] shell.trashItem failed, attempting fallback rmSync:', target)
        fs.rmSync(target, { recursive: true, force: true })
      }
    })
  })

  // 仅移入回收站：失败绝不回退永久删除
  ipcMain.handle('mods:trash', async (_, modFullPath: string, options?: { cloudDeleteMode?: string }) => {
    const resolved = resolveDeleteTarget(modFullPath)
    if ('error' in resolved) return resolved.error
    const blocked = await cloudAwareDeleteBlock(resolved.target, options)
    if (blocked) return blocked
    return removeModDirectorySafely({
      modFullPath: resolved.target,
      modRoot: resolved.game.modFolderPath,
      trashItem: (target) => shell.trashItem(target),
      allowPermanentFallback: false
    })
  })

  ipcMain.handle('mods:moveToCharacter', async (_, modFullPath: string, targetCharacterName: string) => {
    if (isPathLockedByCloud(modFullPath)) return cloudModBusy()
    const res = await modEngine.moveModToCharacter(modFullPath, targetCharacterName)
    if (res.success) {
      scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
      dispatchReloadF10({ applyEchoGuard: false }).catch(() => {})
    }
    return res
  })

  ipcMain.handle('mods:readIni', (_, iniPath: string) => {
    return modEngine.readIniFile(iniPath)
  })

  ipcMain.handle('mods:saveIni', (_, iniPath: string, content: string) => {
    if (isFileInLockedMod(iniPath)) {
      console.warn('[LZ Main] cloud busy: mods:saveIni')
      return false
    }
    const success = modEngine.saveIniFile(iniPath, content)
    if (success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return success
  })

  ipcMain.handle('mods:translateConfig', async (_, modFullPath: string) => {
    if (isPathLockedByCloud(modFullPath)) {
      // 翻译结果无错误字段；返回空结果并留日志，避免给正在交换的目录扫 ini
      console.warn('[LZ Main] mods:translateConfig 被云任务互斥拦截')
      return { variableAliases: {}, hotkeyTranslations: {}, valueLabels: {} }
    }
    return autoTranslateModConfig(modFullPath, { forceCloud: true })
  })

  ipcMain.handle('mods:setVariableAlias', (_, modFullPath: string, varName: string, alias: string) => {
    if (isPathLockedByCloud(modFullPath)) {
      console.warn('[LZ Main] cloud busy: mods:setVariableAlias')
      return false
    }
    const success = saveCustomVariableAlias(modFullPath, varName, alias)
    if (success) scheduleCloudMetaSync(configStore.getActiveGame()?.id || '')
    return success
  })

  ipcMain.handle('mods:storageReport', async () => {
    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath) return null
    const gameIdAtStart = g.id
    const modRootAtStart = path.resolve(g.modFolderPath)
    modStorageInspector.setModFolderPath(g.modFolderPath)
    const report = await modStorageInspector.inspectAll()
    const currentGame = configStore.getActiveGame()
    const currentRoot = currentGame?.modFolderPath ? path.resolve(currentGame.modFolderPath) : ''
    if (
      report.aborted ||
      !currentGame ||
      currentGame.id !== gameIdAtStart ||
      currentRoot !== modRootAtStart
    ) {
      return null
    }
    return report
  })

  // Conflicts
  ipcMain.handle('conflicts:detect', async (_, characterName?: string) => {
    const g = configStore.getActiveGame()
    if (!g) return characterName ? null : {}
    conflictDetector.setModFolderPath(g.modFolderPath)
    if (characterName) {
      return conflictDetector.detectCharacterConflicts(characterName)
    } else {
      return conflictDetector.detectAllConflicts()
    }
  })

  ipcMain.handle('conflicts:resolve', async (_, characterName: string, keepModName: string, conflictingModNames: string[]) => {
    const g = configStore.getActiveGame()
    if (g) {
      // 解决冲突是批量改名：保留项要启用、冲突项要停用，任一路径被云任务/人工恢复锁定都不能动
      const safeChar = modEngine.sanitizePathSegment(characterName)
      const names = [keepModName, ...conflictingModNames]
      const locked = safeChar && names.some((name) => {
        const safeMod = modEngine.sanitizePathSegment(name)
        return !!safeMod && isPathLockedByCloud(path.join(g.modFolderPath, safeChar, safeMod))
      })
      if (locked) {
        console.warn('[LZ Main] cloud busy: conflicts:resolve')
        return { success: false, disabledCount: 0 }
      }
    }
    const res = await modEngine.resolveConflicts(characterName, keepModName, conflictingModNames)
    if (res.success) {
      dispatchReloadF10({ applyEchoGuard: false }).catch(() => {})
    }
    return res
  })

  // Hotkey Conflicts & Character Hotkey Reference
  ipcMain.handle('hotkeys:detectConflicts', async (_, params?: { characterName?: string }) => {
    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath) return null
    // 每次扫描用独立实例：切游戏时 applyActiveGame 会改共享路径，
    // 共享实例会让在途扫描后半段读到新游戏的目录。
    const detector = new HotkeyConflictDetector(g.modFolderPath)
    if (params?.characterName) {
      return detector.detectForCharacter(params.characterName)
    }
    return detector.detectAll()
  })

  ipcMain.handle('hotkeys:getCharacterHotkeys', async (_, characterName?: string | { characterName?: string }) => {
    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath) return null
    const detector = new HotkeyConflictDetector(g.modFolderPath)
    const resolvedName = typeof characterName === 'string' ? characterName : characterName?.characterName
    return detector.listCharacterHotkeys(resolvedName)
  })

  // Environment Deployer
  ipcMain.handle('env:check', (_, gameId?: string) => {
    const g = gameId ? configStore.getGameById(gameId) : configStore.getActiveGame()
    if (!g) return null
    return environmentDeployer.checkEnvironment(g)
  })

  ipcMain.handle('env:deploy', (_, gameId?: string) => {
    const g = gameId ? configStore.getGameById(gameId) : configStore.getActiveGame()
    if (!g) return { success: false, message: '游戏未配置', deployedFiles: [] }
    return environmentDeployer.deployEnvironment(g)
  })

  ipcMain.handle('mods:inspectArchive', (_, archivePath: string) => {
    const g = configStore.getActiveGame()
    return importEngine.inspectArchive(archivePath, g ? g.id : 'zzz')
  })

  ipcMain.handle('mods:importArchive', async (_, params: any) => {
    const g = configStore.getActiveGame()
    // 导入会向 Mods 根写入新目录；云任务正在磁盘态时拒绝，避免与交换窗口交错
    if (g && cloudArchiveService.hasRunningDiskTaskForGame(g.id)) {
      return {
        success: false,
        errorCode: 'CLOUD_MOD_BUSY',
        error: '云端归档任务进行中，请稍后再试'
      }
    }
    const res = await importEngine.importArchive({
      ...params,
      modFolderPath: g ? g.modFolderPath : ''
    })
    if (res.success && params.enableImmediately) {
      dispatchReloadF10({ applyEchoGuard: false }).catch(() => {})
    }
    return res
  })

  // Presets
  const isNonEmptyId = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0

  // 只放行名称/描述，避免渲染层把任意字段（尤其是 mods 快照）直接写进方案
  const sanitizePresetPatch = (patch: any): { name?: string; description?: string } => {
    const out: { name?: string; description?: string } = {}
    if (!patch || typeof patch !== 'object') return out
    if (typeof patch.name === 'string') out.name = patch.name
    if (typeof patch.description === 'string') out.description = patch.description
    return out
  }

  const presetApplyError = (mode: PresetApplyMode, message: string): PresetApplyResult => ({
    success: false,
    fullyApplied: false,
    applied: 0,
    enabled: 0,
    disabled: 0,
    failed: [],
    missing: [],
    mode,
    message,
    // 渲染层按 PresetApplyResult 必填字段读取；前置失败没有进入恢复阶段，三组都给空数组
    restored: [],
    restoreFailed: [],
    skippedArchived: []
  })

  ipcMain.handle('presets:get', () => {
    const g = configStore.getActiveGame()
    if (!g) return { presets: [], activePresetId: null }
    return {
      presets: presetEngine.getGamePresets(g.id),
      activePresetId: presetEngine.getActivePresetId(g.id)
    }
  })

  ipcMain.handle('presets:create', async (_, name: string, description?: string) => {
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择任何有效游戏' }
    const res = await presetEngine.createPresetFromCurrent(
      g.id,
      name,
      typeof description === 'string' ? description : undefined
    )
    if (res.success) broadcastPresetsChanged('created')
    return res
  })

  ipcMain.handle('presets:update', (_, presetId: string, patch: any) => {
    if (!isNonEmptyId(presetId)) return { success: false, error: '无效的方案 ID' }
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择任何有效游戏' }
    const res = presetEngine.updatePreset(g.id, presetId, sanitizePresetPatch(patch))
    if (res.success) broadcastPresetsChanged('updated')
    return res
  })

  ipcMain.handle('presets:duplicate', (_, presetId: string) => {
    if (!isNonEmptyId(presetId)) return { success: false, error: '无效的方案 ID' }
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择任何有效游戏' }
    const res = presetEngine.duplicatePreset(g.id, presetId)
    if (res.success) broadcastPresetsChanged('duplicated')
    return res
  })

  ipcMain.handle('presets:overwriteFromCurrent', async (_, presetId: string) => {
    if (!isNonEmptyId(presetId)) return { success: false, error: '无效的方案 ID' }
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择任何有效游戏' }
    const res = await presetEngine.overwriteFromCurrent(g.id, presetId)
    if (res.success) broadcastPresetsChanged('overwritten')
    return res
  })

  ipcMain.handle('presets:pruneMissing', async (_, presetId: string) => {
    if (!isNonEmptyId(presetId)) return { success: false, removed: 0, error: '无效的方案 ID' }
    const g = configStore.getActiveGame()
    if (!g) return { success: false, removed: 0, error: '未选择任何有效游戏' }
    const res = await presetEngine.pruneMissingRefs(g.id, presetId)
    if (res.success) broadcastPresetsChanged('pruned')
    return res
  })

  ipcMain.handle('presets:apply', async (_, presetId: string, options?: { mode?: PresetApplyMode; archivedStrategy?: 'restore-first' | 'skip' }) => {
    const mode: PresetApplyMode = options?.mode === 'merge' ? 'merge' : 'replace'
    // 默认 skip：云端恢复会触发网络下载，用户没明确选择就不能自动发生
    const archivedStrategy: 'restore-first' | 'skip' =
      options?.archivedStrategy === 'restore-first' ? 'restore-first' : 'skip'
    if (presetApplyInFlight) return presetApplyError(mode, '正在应用其他方案，请稍候')
    if (!isNonEmptyId(presetId)) return presetApplyError(mode, '无效的方案 ID')
    const g = configStore.getActiveGame()
    if (!g) return presetApplyError(mode, '未选择任何有效游戏')
    // 方案应用是批量改名；云任务处于磁盘阶段时强行交错会产生半失败目录
    if (cloudArchiveService.hasRunningDiskTaskForGame(g.id)) {
      return presetApplyError(mode, '云端归档任务进行中，请稍后再试')
    }

    presetApplyInFlight = true
    try {
      const res = await presetEngine.applyPreset(g.id, presetId, { mode, archivedStrategy })
      if (res.success) {
        dispatchReloadF10({ applyEchoGuard: false }).catch(() => {})
      }
      // 即使部分失败，磁盘状态可能已变化，两个窗口都需要刷新
      broadcastPresetsChanged('applied')
      return res
    } catch (err: any) {
      console.error('[LZ Main] presets:apply failed:', err)
      // 异常可能发生在批量改名中途，磁盘状态未必保持原样，两个窗口仍需刷新
      broadcastPresetsChanged('applied')
      return presetApplyError(mode, err?.message || '应用方案失败')
    } finally {
      presetApplyInFlight = false
    }
  })

  ipcMain.handle('presets:delete', (_, presetId: string) => {
    if (!isNonEmptyId(presetId)) return false
    const g = configStore.getActiveGame()
    if (!g) return false
    const deleted = presetEngine.deletePreset(g.id, presetId)
    if (deleted) broadcastPresetsChanged('deleted')
    return deleted
  })

  // Launcher & F10
  ipcMain.handle('game:launch', async (_, asAdmin?: boolean) => {
    return launchActiveGame(!!asAdmin)
  })

  // 生命周期 IPC 均不接受目标 gameId/PID/路径参数，只作用于主进程当前激活游戏
  ipcMain.handle('game:getRuntimeState', () => {
    const g = configStore.getActiveGame()
    return gameLifecycleService.getState(g ? g.id : null)
  })

  ipcMain.handle('game:stop', async () => {
    const g = configStore.getActiveGame()
    if (!g) return { ok: false, code: 'not_owned', message: '未选择任何有效游戏' }
    return gameLifecycleService.stopOwned(g.id)
  })

  ipcMain.handle('game:confirmForceStop', async () => {
    const g = configStore.getActiveGame()
    if (!g) return { ok: false, code: 'not_owned', message: '未选择任何有效游戏' }
    return gameLifecycleService.confirmForceStop(g.id)
  })

  ipcMain.handle('game:cancelStop', async () => {
    const g = configStore.getActiveGame()
    if (!g) return gameLifecycleService.getState(null)
    return gameLifecycleService.cancelStop(g.id)
  })

  ipcMain.handle('game:launchLoader', async () => {
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择任何有效游戏' }
    return gameLauncher.launchLoader(g)
  })

  ipcMain.handle('game:reloadModsF10', () => dispatchReloadF10({ applyEchoGuard: true }))

  ipcMain.handle('game:triggerHotkey', (_, keys: string[], targetProcName?: string) => {
    // 渲染层传入的进程名同样只允许是裸文件名，避免被指定到任意窗口上投递按键
    return dispatchHotkey(keys, sanitizeProcessName(targetProcName || ''))
  })

  // GameBanana
  ipcMain.handle('gamebanana:getCharacters', (_, gameId: string) => {
    return getCharactersForGame(gameId)
  })

  ipcMain.handle('gamebanana:search', async (_, params: any) => {
    return searchMods(params)
  })

  ipcMain.handle('gamebanana:details', async (_, params: any) => {
    return getModDetails(params)
  })

  ipcMain.handle('gamebanana:detectCharacter', (_, modInfo: any, gameId?: string) => {
    const g = configStore.getActiveGame()
    const targetGame = gameId || g?.id
    return detectCharacterForMod(modInfo, targetGame)
  })

  // 为什么：强杀/断电会留下 dl_* / staging_* 残留持续吃盘，启动时清理一次
  void sweepStaleDownloadDirs()
    .then((r) => { if (r.removed > 0) console.log('[LZ Main] 已清理陈旧下载缓存残留:', r.removed, '个 @', r.root) })
    .catch(() => {})

  let activeGameBananaInstallController: AbortController | null = null

  ipcMain.handle('gamebanana:install', async (event, params: any) => {
    const g = configStore.getActiveGame()
    let resolvedChar = params.characterName
    // 智能识别：若未指定角色或为通用/all，尝试深度识别
    if ((!resolvedChar || resolvedChar === 'all' || resolvedChar === '通用') && g) {
      const detected = detectCharacterForMod(params, g.id)
      if (detected) resolvedChar = detected
    }
    if (resolvedChar && resolvedChar !== 'all') {
      resolvedChar = normalizeCharacterName(resolvedChar, g?.id)
    }

    // 安装目录校验：targetParentDir 由渲染层传入，必须位于当前游戏 Mods 目录内，逃逸一律拒绝
    let targetParentDir = params.targetParentDir
    if (!targetParentDir && g && g.modFolderPath) {
      if (resolvedChar && resolvedChar !== 'all') {
        targetParentDir = path.join(g.modFolderPath, resolvedChar)
      } else {
        targetParentDir = g.modFolderPath
      }
    } else if (targetParentDir) {
      if (!g || !g.modFolderPath) {
        return { success: false, error: '未配置激活游戏或模组目录，拒绝安装' }
      }
      const rel = path.relative(path.resolve(g.modFolderPath), path.resolve(targetParentDir))
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return { success: false, error: '非法安装路径：目标目录超出模组目录范围' }
      }
      const parts = rel.split(/[\\/]/)
      parts[0] = normalizeCharacterName(parts[0], g.id)
      targetParentDir = path.join(path.resolve(g.modFolderPath), ...parts)
    }

    // 下载地址白名单：只允许来自 GameBanana 官方域名的 https 链接，防止渲染层注入任意下载源
    const downloadUrl = typeof params.downloadUrl === 'string' ? params.downloadUrl : ''
    if (!downloadUrl || !/^https:\/\//i.test(downloadUrl)) {
      return { success: false, error: '无效或缺失的下载地址' }
    }
    try {
      const downloadHost = new URL(downloadUrl).hostname.toLowerCase()
      if (downloadHost !== 'gamebanana.com' && !downloadHost.endsWith('.gamebanana.com')) {
        return { success: false, error: `下载地址域名不受支持: ${downloadHost}` }
      }
    } catch {
      return { success: false, error: '无效的下载地址' }
    }
    const previewUrls: string[] = Array.isArray(params.previewImages)
      ? params.previewImages.filter((u: any) => typeof u === 'string' && u)
      : []
    const previewUrl =
      params.previewImageUrl ||
      params.previewImage ||
      previewUrls[0] ||
      ''

    const finalSourceUrl =
      params.sourceUrl ||
      params.profileUrl ||
      (params.modId ? `https://gamebanana.com/mods/${params.modId}` : '')

    const controller = new AbortController()
    activeGameBananaInstallController = controller
    try {
      const result: any = await installMod({
        ...params,
        characterName: resolvedChar || params.characterName,
        sourceUrl: finalSourceUrl,
        profileUrl: finalSourceUrl,
        previewImageUrl: previewUrl,
        // 安装阶段下载前 3 张，其余由「补全市场截图」按需拉取
        previewImageUrls: previewUrls,
        targetParentDir: targetParentDir || (g ? g.modFolderPath : ''),
        // 为什么：覆盖安装要按 modId 在整个 Mods 树里找旧目录，只给角色目录会漏掉历史错位安装
        modsRoot: g ? g.modFolderPath : '',
        // 只放行真正的布尔 true，其余一律 false，避免渲染层传字符串绕过覆盖判定
        forceNewInstall: params.forceNewInstall === true,
        signal: controller.signal,
        onProgress: (p: any) => {
          event.sender.send('gamebanana:installProgress', p)
        }
      })

      // 为什么：覆盖的旧 Mod 若原本启用，游戏进程里跑的还是旧文件，必须重载才生效
      if (result?.success && result.action === 'update' && result.preservedEnabled) {
        dispatchReloadF10({ applyEchoGuard: false }).catch(() => {})
      }
      return result
    } finally {
      // 为什么：单飞引用不清掉的话，后续「取消」会打到已经结束的旧任务
      if (activeGameBananaInstallController === controller) activeGameBananaInstallController = null
    }
  })

  // 安装前预检：渲染层据此决定弹「覆盖更新 / 仍然新建一份」，避免用户不知情被覆盖
  ipcMain.handle('gamebanana:inspectInstalled', async (_, modId: number) => {
    const empty = { existing: null, duplicates: [] }
    const id = Number(modId)
    if (!Number.isInteger(id) || id <= 0) return empty
    const g = configStore.getActiveGame()
    if (!g || !g.modFolderPath) return empty
    try {
      return inspectInstalledMod(g.modFolderPath, id)
    } catch (err: any) {
      console.warn('[LZ Main] 预检本地同源 Mod 失败:', err?.message)
      return empty
    }
  })

  ipcMain.handle('gamebanana:cancelInstall', () => {
    if (!activeGameBananaInstallController) return { success: false, error: '当前没有进行中的安装任务' }
    activeGameBananaInstallController.abort()
    return { success: true }
  })

  // 从市场补全截图：安装时只存首图，其余截图由用户按需拉取
  ipcMain.handle('gamebanana:downloadPreviews', async (_, modFullPath: string, imageUrls: string[]) => {
    const g = configStore.getActiveGame()
    if (g) modEngine.setModFolderPath(g.modFolderPath)
    return modEngine.saveMarketPreviews(modFullPath, imageUrls)
  })

  // 外观分区 (Appearance Sections)
  ipcMain.handle('appearance:getSections', async (_, characterName: string) => {
    const g = configStore.getActiveGame()
    if (!g) return []
    modEngine.setModFolderPath(g.modFolderPath)
    const custom = configStore.getCharacterSections(g.id, characterName)
    return modEngine.getCharacterAppearanceSections(characterName, g.id, custom)
  })

  ipcMain.handle('appearance:createSection', (_, characterName: string, name: string, coverUrl?: string) => {
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择游戏' }
    const trimmed = String(name || '').trim()
    if (!trimmed) return { success: false, error: '分区名称不能为空' }
    const custom = configStore.getCharacterSections(g.id, characterName)
    if (custom.some((s: any) => s.name.toLowerCase() === trimmed.toLowerCase()) || trimmed === '原角色') {
      return { success: false, error: '同名外观分区已存在' }
    }
    const sectionId = `custom:${Date.now()}_${Math.random().toString(36).substring(2, 7)}`
    const newSection = {
      id: sectionId,
      sectionId,
      name: trimmed,
      nameZh: trimmed,
      nameEn: '',
      kind: 'custom' as const,
      official: false,
      coverUrl: coverUrl || null,
      createdAt: new Date().toISOString()
    }
    const next = [...custom, newSection]
    configStore.setCharacterSections(g.id, characterName, next)
    return { success: true, section: newSection }
  })

  ipcMain.handle('appearance:updateSection', (_, characterName: string, sectionId: string, name: string) => {
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择游戏' }
    if (sectionId === 'base' || sectionId.startsWith('skin:')) {
      return { success: false, error: '官方时装分区不允许重命名' }
    }
    const trimmed = String(name || '').trim()
    if (!trimmed) return { success: false, error: '分区名称不能为空' }
    const custom = configStore.getCharacterSections(g.id, characterName)
    const idx = custom.findIndex((s: any) => s.sectionId === sectionId)
    if (idx === -1) return { success: false, error: '分区不存在' }
    custom[idx].name = trimmed
    custom[idx].nameZh = trimmed
    custom[idx].updatedAt = new Date().toISOString()
    configStore.setCharacterSections(g.id, characterName, custom)
    return { success: true }
  })

  ipcMain.handle('appearance:deleteSection', (_, characterName: string, sectionId: string) => {
    const g = configStore.getActiveGame()
    if (!g) return { success: false, error: '未选择游戏' }
    if (sectionId === 'base' || sectionId.startsWith('skin:')) {
      return { success: false, error: '官方时装分区不允许删除' }
    }
    const custom = configStore.getCharacterSections(g.id, characterName)
    const next = custom.filter((s: any) => s.sectionId !== sectionId)
    configStore.setCharacterSections(g.id, characterName, next)
    modEngine.setModFolderPath(g.modFolderPath)
    modEngine.resetModsFromDeletedSection(characterName, sectionId)
    return { success: true }
  })

  ipcMain.handle('appearance:setModSection', (_, modFullPath: string, sectionId: string) => {
    if (isPathLockedByCloud(modFullPath)) {
      console.warn('[LZ Main] cloud busy: appearance:setModSection')
      return { success: false }
    }
    const g = configStore.getActiveGame()
    if (g) modEngine.setModFolderPath(g.modFolderPath)
    const ok = modEngine.setModAppearanceSection(modFullPath, sectionId)
    if (ok) scheduleCloudMetaSync(g?.id || '')
    return { success: ok }
  })

  // 应用版本在构建期从 package.json 内联，开发与打包两种启动方式都能拿到同一个值
  ipcMain.handle('app:getVersion', () => packageJson.version)

  // 外部链接跳转 (系统默认浏览器)
  ipcMain.handle('app:openExternal', async (_, url: string) => {
    if (url && typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'))) {
      await shell.openExternal(url)
      return { success: true }
    }
    return { success: false, error: '无效的外部链接' }
  })

  // 模组翻译服务 (Mod Details Translation)
  ipcMain.handle('translate:text', async (_, params: { title?: string; description?: string; text?: string }) => {
    return translateModDetails(params)
  })

  // Overlay Controls
  ipcMain.handle('overlay:toggle', () => overlayManager.toggleOverlay())
  ipcMain.handle('overlay:hide', () => overlayManager.hide())
  ipcMain.handle('overlay:show', () => overlayManager.show())
  ipcMain.handle('overlay:setScale', (_, scale: number) => overlayManager.setScale(scale))
  ipcMain.handle('overlay:getScale', () => overlayManager.getScale())
  ipcMain.handle('overlay:setOnlyInGame', (_, enabled: boolean) => {
    overlayManager.setOnlyShowInGame(enabled)
    return { success: true }
  })
  ipcMain.handle('overlay:getOnlyInGame', () => {
    return overlayManager.getOnlyShowInGame()
  })
  ipcMain.handle('overlay:setPinned', (_, pinned: boolean) => {
    overlayManager.setPinned(!!pinned)
    return { success: true }
  })

  // Window & System Controls
  ipcMain.handle('window:minimize', () => {
    if (mainWindow) {
      mainWindow.minimize()
    }
  })
  ipcMain.handle('window:maximize', () => {
    if (!mainWindow) return
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow.maximize()
    }
  })
  ipcMain.handle('window:hideToTray', () => {
    if (mainWindow) {
      mainWindow.hide()
      trayManager?.notifyHiddenToTray()
    }
  })
  ipcMain.handle('window:close', (_event, action?: 'quit' | 'minimize_to_tray') => {
    const closeAction = action || configStore.getConfig().closeAction || 'minimize_to_tray'
    if (closeAction === 'minimize_to_tray') {
      if (mainWindow) {
        mainWindow.hide()
        trayManager?.notifyHiddenToTray()
      }
    } else {
      // 彻底退出程序，释放全部后台进程与内存
      trayManager?.setQuitting(true)
      app.quit()
    }
  })
}

if (app) {
  app.on('quit', (_e: Electron.Event | undefined, code: number) => {
    syncLog(`app quit, exitCode = ${code}`)
  })
  process.on('exit', (code) => syncLog(`process exit, code = ${code}`))
  app.whenReady().then(() => {
    syncLog('app ready, creating windows')

    // 把 core 层的网络实现切到 Chromium 网络栈：
    // undici 不读 Windows 系统代理、只走 HTTP/1.1；net.fetch 会自动跟随系统代理/PAC、
    // 复用连接并协商 br/zstd。国内用户多数依赖「系统代理」模式，这一步让他们的市场请求
    // 无需额外配置就能走上代理。必须在任何 IPC 触发网络请求前注入。
    setHttpFetch((input: string, init?: any) => net.fetch(input, init))

    if (process.platform === 'win32') {
      app.setAppUserModelId('com.lz.manager.v1')
    }
    setupIpc()
    createMainWindow()
    overlayManager.createOverlayWindow()
    // 不阻塞窗口创建：WAL 扫描与大文件收尾可能耗时，成功/失败都由服务内部广播
    void startCloudArchiveRuntime()
    registerHotkeys()

    // 启动前台游戏窗口智能跟随服务
    gameFocusService.startWatch()

    // 初始化系统托盘常驻（托盘异常不应连锁阻断手柄监听等后续初始化）
    if (mainWindow) {
      try {
        trayManager = new TrayManager(mainWindow, {
          onToggleOverlay: () => overlayManager.toggleOverlay(),
          onReloadModsF10: () => dispatchReloadF10({ applyEchoGuard: false }),
          onLaunchGame: async () => {
            await launchActiveGame(false)
          },
          getActiveGame: () => configStore.getActiveGame() || null,
          getAllGames: () => configStore.getConfig().games || [],
          getRuntimeState: () => {
            const g = configStore.getActiveGame()
            return gameLifecycleService.getState(g ? g.id : null)
          },
          onSwitchGame: (gameId) => applyActiveGame(gameId, 'manual'),
          onOpenSettings: () => {
            if (mainWindow) {
              trayManager?.showMainWindow()
              mainWindow.webContents.send('app:navigate', 'settings')
            }
          },
          getCloseAction: () => configStore.getConfig().closeAction || 'minimize_to_tray'
        })
      } catch (trayErr) {
        console.warn('[LZ Main] TrayManager init failed, continue without tray:', trayErr)
        trayManager = null
      }
    }

    // 启动手柄后台监听
    controllerService.start()
    controllerService.on('toggle', () => {
      overlayManager.toggleOverlay()
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow()
      } else {
        trayManager?.showMainWindow()
      }
    })
  })

  app.on('will-quit', () => {
    trayManager?.setQuitting(true)
    trayManager?.destroy()
    overlayManager?.destroy()
    controllerService.stop()
    gameLifecycleService.dispose()
    gameFocusService.stopWatch()
    cloudGameWatcher.stop()
    cloudArchiveService.dispose()
    for (const timer of cloudMetaSyncTimers.values()) clearTimeout(timer)
    cloudMetaSyncTimers.clear()
    globalShortcut.unregisterAll()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })
}

export {
  ConfigStore,
  ModEngine,
  PresetEngine,
  GameLauncher,
  ConflictDetector,
  EnvironmentDeployer,
  PersistBridgeManager
}
