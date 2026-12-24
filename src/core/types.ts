export interface GameConfig {
  id: string
  name: string
  shortName: string
  description?: string
  gamePath: string
  modFolderPath: string
  modLoaderPath: string
  dx12LauncherPath?: string
  officialLauncherPath?: string
  launchMode?: string
  supportedLaunchModes?: string[]
  launchArgs?: string
  characters?: string[]
  hidden?: boolean
}

export interface AppConfig {
  activeGameId: string
  games: GameConfig[]
  characterUsage: Record<string, number>
  exclusivityMode?: ModExclusivityMode
  enableOptionAExclusive?: boolean // 角色单选互斥
  overlayHotkey?: string // 默认 Ctrl+F
  persistBridgeEnabled?: boolean // 保留 Mod 设定数值 (Persist Bridge)
  persistBridgeCacheSize?: number // 最近缓存 Mod 数量 (默认 12)
  closeAction?: 'quit' | 'minimize_to_tray' // 点击右上角关闭按钮行为: 'quit' (彻底退出) | 'minimize_to_tray' (最小化到托盘)
  closePromptRemembered?: boolean // 是否已记住关闭选择并不再弹窗提示
  palette?: 'default' | 'clay'
  /** 云端冷归档配置；缺省视为未启用（旧配置无需迁移） */
  cloudArchive?: CloudArchiveConfig
}

export type CloudBackendProfile = 'standard_webdav' | 'openlist_115'

export interface CloudArchiveConfig {
  enabled: boolean
  backendProfile: CloudBackendProfile
  webdavUrl: string // 如 https://dav.example.com/dav 或 http://127.0.0.1:5244/dav
  remoteBasePath: string // 规范化为以 / 开头、不以 / 结尾，如 /LZManagerArchive
  username: string
  deviceId: string // 首次启用时通过 crypto.randomUUID() 生成并持久化
  uploadLimitKBps: number // 0 = 不限速
  pauseWhenGameRunning: boolean
  autoSyncMetaOnChange: boolean // 节流 10s 批量同步 metaDirty
  compressionLevel: 0 | 1 | 3 // Mod 贴图/模型多为不可压缩二进制，默认 0 级省 CPU
}

export function createDefaultCloudArchiveConfig(deviceId: string): CloudArchiveConfig {
  return {
    enabled: false,
    backendProfile: 'standard_webdav',
    webdavUrl: '',
    remoteBasePath: '/LZManagerArchive',
    username: '',
    deviceId,
    uploadLimitKBps: 2048,
    pauseWhenGameRunning: true,
    autoSyncMetaOnChange: true,
    compressionLevel: 0
  }
}

/** 只向渲染层暴露布尔状态，密码本身永不出主进程 */
export interface CloudSecretStatus {
  hasWebdavPassword: boolean
  hasArchivePassword: boolean
  safeStorageAvailable: boolean
}

export type ModExclusivityMode = 'section' | 'character' | 'off'

export interface AppearanceSection {
  id: string // "base" 或 "custom:uuid"
  sectionId: string
  name: string
  nameZh?: string
  nameEn?: string
  kind: 'base' | 'custom' | 'skin'
  official: boolean
  coverUrl?: string | null
  totalCount?: number
  enabledCount?: number
  createdAt?: string
  updatedAt?: string
}

export interface ModUpdateInfo {
  hasUpdate: boolean
  remoteVersion?: string
  remoteDate?: number
  changelog?: string
  downloadUrl?: string
}

export interface ModItem {
  id: string
  name: string
  folderName: string
  characterName: string
  enabled: boolean
  coverPath: string | null
  previewImages: string[]
  fullPath: string
  hasIni: boolean
  modId?: number
  sourceUrl?: string
  originalName?: string
  mtime: number
  appearanceSectionId?: string
  modBroken?: boolean
  brokenReason?: string
  hasUpdate?: boolean
  updateInfo?: ModUpdateInfo
  /** 是否为基底 Mod（提供 namespace 给其他 Mod 消费） */
  isBaseMod?: boolean
  baseModNamespace?: string
  /** 云端归档投影（列表页轻量展示用，完整元数据见 ModDetailedInfo.cloudArchive） */
  cloudStatus?: ModCloudStatus
  /** 云端包解压后的原始体积（archived 与 local_synced 都投影，供 UI 展示云端体积） */
  cloudArchivedSize?: number
  cloudArchiveId?: string
  /** 是否已在 mod.json 锁定持久化参数（列表卡片角标用） */
  hasPersistLock?: boolean
}

export interface ModDetailedInfo {
  id: string
  name: string
  folderName: string
  characterName: string
  enabled: boolean
  fullPath: string
  images: { path: string; name: string; isCover: boolean }[]
  coverPath: string | null
  iniFiles: { name: string; fullPath: string; size: number }[]
  totalSize: number
  fileCount: number
  mtime: number
  birthtime: number
  appearanceSectionId?: string
  metadata: {
    author?: string
    version?: string
    description?: string
    checkTime?: string
    lastUpdated?: string
    sourceUrl?: string
    gamebananaUrl?: string
    url?: string
    modId?: number
    source?: string
    appearanceSectionId?: string
    modBroken?: boolean
    brokenReason?: string
    brokenDate?: string
    [key: string]: any
  }
  persistInfo?: ModPersistInfo
  /** 基底 Mod 识别结果（非基底 Mod 为 undefined） */
  baseModInfo?: BaseModInfo
  /** mod.json 中的云端归档元数据（含骨架状态） */
  cloudArchive?: ModCloudArchiveMeta
}

export interface PresetModRef {
  characterName: string
  modName: string
  enabled: boolean
}

export type PresetApplyMode = 'replace' | 'merge'

/**
 * 应用方案时对「已归档 Mod」的处理策略。
 * 默认必须是 skip：restore-first 会触发网络下载，不能在没有明确用户意图时自动发生。
 */
export type PresetArchivedStrategy = 'restore-first' | 'skip'

export interface Preset {
  id: string
  name: string
  description?: string
  mods: PresetModRef[]
  createdAt: string
  updatedAt: string
  /** 最近一次完整应用成功的时间；部分失败不写入，避免界面误报"已生效" */
  lastAppliedAt?: string
}

export interface GamePresets {
  presets: Preset[]
  activePresetId?: string | null
}

export interface PresetsData {
  presetsByGame: Record<string, GamePresets>
}

export interface PresetMutationResult {
  success: boolean
  preset?: Preset
  error?: string
}

export interface PresetPruneResult extends PresetMutationResult {
  removed: number
}

export interface PresetApplyFailure {
  characterName: string
  modName: string
  error?: string
}

export interface PresetRestoreFailure {
  characterName: string
  modName: string
  errorCode?: CloudErrorCode
  error?: string
}

export interface PresetApplyResult {
  success: boolean
  /**
   * 目标状态是否完整落地：跳过已归档项、缺失引用或任一切换失败时为 false。
   * success 只表示没有切换/恢复失败，不能单独当作「已生效」展示。
   */
  fullyApplied: boolean
  applied: number
  enabled: number
  disabled: number
  failed: PresetApplyFailure[]
  missing: PresetModRef[]
  mode: PresetApplyMode
  message?: string
  /** 本次应用前从云端成功恢复的 Mod */
  restored: PresetModRef[]
  /** 云端恢复失败 / 超时 / 取消 / 游戏运行暂停的 Mod */
  restoreFailed: PresetRestoreFailure[]
  /** archivedStrategy === 'skip' 时跳过的已归档 Mod */
  skippedArchived: PresetModRef[]
}

/**
 * 云恢复回调的入参。
 * 引擎只负责「按方案顺序逐个请求恢复」，任务排队、阶段推进、超时与取消都在主进程侧完成，
 * 因此这里不携带任务句柄，也不新增任何云端错误码。
 */
export interface PresetRestoreRequest {
  gameId: string
  characterName: string
  modName: string
}

/**
 * 云恢复回调的返回值：失败时 errorCode 必须是已有 CloudErrorCode，
 * 引擎不解释其语义，只原样透传给 UI。
 */
export interface PresetRestoreOutcome {
  success: boolean
  errorCode?: CloudErrorCode
  error?: string
}

/**
 * 由主进程注入（内部串接 enqueueRestore + waitForTask），PresetEngine 自身不依赖 CloudArchiveService。
 */
export type RestoreModHandler = (req: PresetRestoreRequest) => Promise<PresetRestoreOutcome>

export type PresetChangeReason =
  | 'created'
  | 'updated'
  | 'duplicated'
  | 'overwritten'
  | 'pruned'
  | 'deleted'
  | 'applied'

export interface GBFilterOption {
  id: number
  name: string
  count?: number
}

export interface ResourceCollision {
  hash: string
  type: 'texture' | 'shader' | 'index_buffer' | 'vertex_buffer' | 'override'
  sectionA: string
  sectionB: string
  modA: string
  modB: string
  fileA: string
  fileB: string
  sectionIdA?: string
  sectionIdB?: string
  isCrossSection?: boolean
  hasActiveGateA?: boolean
  hasActiveGateB?: boolean
}

export interface ModConflictSummary {
  hasConflict: boolean
  modName: string
  characterName: string
  conflictingMods: string[]
  collisions: ResourceCollision[]
}

export interface CharacterConflictReport {
  characterName: string
  totalEnabledMods: number
  hasConflict: boolean
  conflictsByMod: Record<string, ModConflictSummary>
  allCollisions: ResourceCollision[]
}

export interface EnvironmentStatus {
  gameId: string
  gameName: string
  gamePath: string
  gameDir: string
  gameExeExists: boolean
  d3d11Exists: boolean
  dxgiExists: boolean
  d3dxIniExists: boolean
  xxmiRuntimeExists: boolean
  xxmiRuntimePath?: string
  modFolderExists: boolean
  ready: boolean
  status: 'ready' | 'missing_dll' | 'missing_game' | 'not_configured'
  message: string
}

export type ModPersistValueKind = 'binary' | 'enum' | 'number'
export type ModPersistValueSource = 'explicit' | 'conditions' | 'cycle' | 'fallback'
export type PersistHotkeyApplyMode = 'hotkey' | 'reload'

export interface ModPersistVariable {
  name: string
  canonicalName: string
  namespace: string
  bridgeHash?: string
  stateHash?: string
  supported: boolean
  supportError?: string
  defaultValue: string
  currentValue: string
  allowedValues?: string[]
  inputKind?: ModPersistValueKind
  min?: number
  max?: number
  step?: number
  valueSource?: ModPersistValueSource
  keybind?: string
  iniFile: string
  alias?: string
  valueLabels?: Record<string, string>
}

/**
 * 用户手动锁定的参数快照（存在 Mod 目录的 mod.json）。
 * 与 qaqm 缓存区分开：缓存会被上限淘汰、会被「清空状态缓存」删掉，
 * 而这份快照跟着 Mod 目录走，只有用户点「锁定/恢复」才会被读写。
 */
export interface ModPersistLock {
  lockedAt: string
  /** key 为 `${namespace}\\${name}` 的小写形式 */
  values: Record<string, string>
}

export interface ModPersistInfo {
  hasPersist: boolean
  hash: string
  namespace: string
  stateFileName: string
  variables: ModPersistVariable[]
  lock?: ModPersistLock
}

export interface PersistHotkeyPrepareResult {
  success: boolean
  ready: boolean
  reloaded: boolean
  hotkeyCount: number
  fallbackCount: number
  error?: string
}

export interface PersistVariableUpdateResponse {
  success: boolean
  error?: string
  liveApplied?: boolean
  reloadReason?: string
  applyMode?: PersistHotkeyApplyMode
}

/** 基底 Mod 的着色器缓存开关状态（文件位于 Mod 根目录 / DISABLED 子目录） */
export interface ShaderCacheState {
  /** 根目录存在 ShaderCacheSettings.ini */
  installed: boolean
  /** installed 且解析出的 cache_shaders === '1' */
  active: boolean
  /** [Rendering] cache_shaders 原值，未解析到为 null */
  value: string | null
  /** 根目录生效文件绝对路径 */
  activePath: string | null
  /** DISABLED/ShaderCacheSettings.ini 模板绝对路径 */
  templatePath: string | null
}

export interface BaseModInfo {
  isBaseMod: boolean
  /** ini 中 namespace = ...；显式标记但无 namespace 时为空串 */
  namespace: string
  /** mod.json.baseMod === true */
  explicit: boolean
  shaderCache: ShaderCacheState
}

export interface ShaderCacheStats {
  /** 缓存目录绝对路径；envRoot 缺失或路径不安全时为空串 */
  path: string
  exists: boolean
  fileCount: number
  totalBytes: number
  lastModified: number
  error?: string
}

export interface D3dxCacheRules {
  d3dxIniPath: string
  exists: boolean
  includeRecursiveMods: boolean
  excludesDisabled: boolean
  /** 未配置时回退 'ShaderCache' */
  cacheDirectory: string
  cacheDirectoryConfigured: boolean
  /** [Rendering] cache_shaders 的值；未配置为 null */
  globalCacheShaders: string | null
}

export interface BaseModStatus {
  modFullPath: string
  namespace: string
  explicit: boolean
  enabled: boolean
  shaderCache: ShaderCacheState
  cacheStats: ShaderCacheStats
  d3dx: D3dxCacheRules
  dependents?: BaseModDependent[]
  scanTruncated?: boolean
  duplicates?: string[]
  health?: BaseModHealth
}

export type BaseModFixAction = 'enable-base-mod'

export type BaseModHealthCheckId =
  | 'namespace-missing'
  | 'settings-missing'
  | 'cache-file-not-active'
  | 'base-disabled-with-dependents'
  | 'base-disabled-cache-inert'
  | 'dependents-enabled'
  | 'duplicate-base-mods'
  | 'd3dx-missing'
  | 'include-recursive-missing'
  | 'exclude-disabled-missing'
  | 'global-cache-enabled'
  | 'cache-directory-default'
  | 'cache-path-error'
  | 'cache-dir-missing'
  | 'cache-empty'
  | 'scan-truncated'

export interface BaseModHealthCheck {
  id: BaseModHealthCheckId
  severity: 'error' | 'warning' | 'info'
  message: string
  detail?: string
  fixAction?: BaseModFixAction
}

export interface BaseModHealth {
  /** 没有 error 级问题 */
  ok: boolean
  checks: BaseModHealthCheck[]
}

export interface BaseModDependent {
  fullPath: string
  characterName: string
  /** 已剥离 DISABLED_ 前缀 */
  modName: string
  /** 磁盘目录名，保留 DISABLED_ 前缀 */
  folderName: string
  enabled: boolean
  /** 命中的 ini 相对路径（最多保留 10 条） */
  matchedFiles: string[]
}

export interface BaseModDisableGuard {
  namespace: string
  enabledDependents: BaseModDependent[]
  scanTruncated: boolean
  needsConfirm: boolean
  reason?: 'dependents' | 'scan-truncated' | 'namespace-missing'
}

export interface ToggleModSiblingRename {
  /** 磁盘名，不含 DISABLED_ 前缀 */
  name: string
  oldFullPath: string
  newFullPath: string
}

export interface ToggleModResult {
  success: boolean
  error?: string
  cancelled?: boolean
  needsConfirm?: boolean
  namespace?: string
  dependents?: BaseModDependent[]
  scanTruncated?: boolean
  /** 目录改名后的新绝对路径（启用/停用都会改文件夹名） */
  newFullPath?: string
  /** Option-A 互斥成功停用的同角色其他 Mod，供渲染层做局部补丁 */
  disabledSiblings?: ToggleModSiblingRename[]
  /** 云归档相关失败时的结构化错误码（如 MOD_CLOUD_ARCHIVED） */
  errorCode?: CloudErrorCode | string
}

export interface SetShaderCacheResult {
  success: boolean
  state?: ShaderCacheState
  error?: string
}

export interface ClearShaderCacheResult {
  success: boolean
  deletedCount: number
  failedCount: number
  errors: string[]
  error?: string
}

/**
 * 市场安装时命中的本地已有 Mod
 * 为什么：GameBanana 的文件夹名取自 Mod 标题，作者改标题就会变成"新 Mod"，
 * 只有 modId 是稳定身份，命中后必须走覆盖安装而不是再建一份
 */
export interface ModInstallTarget {
  fullPath: string
  folderName: string
  enabled: boolean
  modId: number
  version?: string
}

export interface GameBananaInstallResult {
  success: boolean
  cancelled?: boolean
  error?: string
  modName?: string
  installedPath?: string
  previewSaved?: boolean
  format?: string
  /** update 覆盖了已有 Mod，install 是全新安装，unknown 表示未命中本地记录 */
  action?: 'install' | 'update' | 'unknown'
  /** 被覆盖的旧 Mod 目录（已删除） */
  replacedPath?: string
  /** 覆盖安装时旧目录里的启用状态被继承下来 */
  preservedEnabled?: boolean
  /**
   * 其余同 modId 的历史副本（历史 bug 产物，多份同源）
   * 为什么只回报不删除：里面可能有用户自己改过的 ini，误删代价太大
   */
  duplicates?: ModInstallTarget[]
  /**
   * 更新失败且旧版本未能自动恢复时，旧版本的备份目录路径
   * 为什么必须回传：这份备份是用户旧版本的唯一副本，只写日志用户看不到
   */
  backupPath?: string
}

export interface ParsedHotkey {
  name: string
  chineseName?: string
  description?: string
  chineseDescription?: string
  keys: string[]
  isVariable?: boolean
  type?: string
  variable?: string
  allowedValues?: string[]
  currentValue?: string
  valueLabels?: Record<string, string>
}

export interface HotkeyBinding {
  section: string
  description?: string
  type?: string
  variable?: string
  allowedValues?: string[]
  valueLabels?: Record<string, string>
  line: number
  keys: string[]
  modifiers: string[]
  negatedModifiers: string[]
  mainKey: string
  signature: string
}

export type HotkeyConflictSeverity = 'exact' | 'potential'

export interface HotkeyConflictBinding {
  characterName: string
  modName: string
  modFullPath: string
  iniFile: string
  line: number
  section: string
  keys: string[]
  modifiers: string[]
  negatedModifiers: string[]
  mainKey: string
  signature: string
}

export interface HotkeyConflictGroup {
  keyLabel: string
  severity: HotkeyConflictSeverity
  bindings: HotkeyConflictBinding[]
}

export interface HotkeyConflictReport {
  scannedAt: number
  enabledModCount: number
  scannedIniCount: number
  groups: HotkeyConflictGroup[]
  warnings: string[]
}

export interface CharacterModHotkeyGroup {
  characterName: string
  modName: string
  modFullPath: string
  hotkeys: ParsedHotkey[]
}

export interface CharacterHotkeyReference {
  characterName: string
  scannedAt: number
  enabledModCount: number
  totalHotkeyCount: number
  mods: CharacterModHotkeyGroup[]
  warnings: string[]
}

export type ModStorageLongPathLevel = 'none' | 'warning' | 'error'

export interface ModStorageEntryFlags {
  duplicate: boolean
  emptyShell: boolean
  longPath: ModStorageLongPathLevel
}

export interface ModStorageEntry {
  characterName: string
  modName: string
  folderName: string
  fullPath: string
  enabled: boolean
  sizeBytes: number
  fileCount: number
  iniCount: number
  maxPathLength: number
  longestPath: string
  modId?: number
  isBaseMod: boolean
  flags: ModStorageEntryFlags
  cloudArchived?: boolean
  /** 仅 archived 骨架记录、可计入 cloudSavedBytes 的已节省体积；local_synced 为 undefined */
  cloudArchivedSize?: number
}

export interface ModStorageDuplicateGroup {
  modId: number
  entries: ModStorageEntry[]
}

export interface ModStorageCharacterTotal {
  characterName: string
  modCount: number
  sizeBytes: number
}

export interface ModStorageReport {
  scannedAt: number
  modRoot: string
  totalSize: number
  totalFiles: number
  modCount: number
  enabledModCount: number
  characterTotals: ModStorageCharacterTotal[]
  mods: ModStorageEntry[]
  duplicateGroups: ModStorageDuplicateGroup[]
  emptyShells: ModStorageEntry[]
  longPaths: ModStorageEntry[]
  warnings: string[]
  aborted?: boolean
  /** 本地仅保留骨架的已归档 Mod（cloudArchived === true）数量 */
  cloudArchivedCount?: number
  /** 已归档骨架所记录的原始资产总字节数之和；只统计 archived，不含仍占本地盘的 local_synced */
  cloudSavedBytes?: number
}

export interface RemoveModDirectoryResult {
  success: boolean
  recycled?: boolean
  error?: string
  /** 主进程云拦截时透出的错误码（MOD_CLOUD_DELETE_CONFIRM_REQUIRED 等），前端据此切换二选一弹窗 */
  errorCode?: string
  /** 主进程要求先确认云端备份去留，前端不得直接提示失败 */
  needsCloudConfirm?: boolean
}

// ---------------------------------------------------------------------------
// 云端冷归档：本地元数据、远端清单、任务与 WAL 契约
// 所有新增字段均为可选或独立类型，旧配置/旧 mod.json 无需迁移。
// ---------------------------------------------------------------------------

export type ModCloudStatus = 'archived' | 'local_synced'

/** 写入 <modDir>/mod.json 的 cloudArchive 字段；严禁存储密码或密码派生信息 */
export interface ModCloudArchiveMeta {
  schemaVersion: 1
  /** archived=仅留轻量骨架；local_synced=本地完整且云端已有对应归档 */
  status: ModCloudStatus
  archiveId: string // 对应远端 blobs/<archiveId>.7z
  archiveSha256: string // 加密 .7z 包体的 SHA-256 小写十六进制
  archiveSize: number
  unpackedSize: number // 归档业务资产原始总字节数（不含瘦身保留白名单）
  unpackedFileCount: number
  contentFingerprint: string // SHA-256(排序后的 "<relPath>\0<size>\0<trunc(mtimeMs)>\n")
  archivedAt: string
  metaUpdatedAt: string
  metaDirty?: boolean // 本地元数据改动未同步至远端 manifest
  pendingKeyMigrationFrom?: string // local_synced 离线改名/移动后尚未同步的旧 modKey
}

export interface CloudManifestMetaSnapshot {
  name?: string
  originalName?: string
  author?: string
  version?: string
  description?: string
  sourceUrl?: string
  modId?: number
  appearanceSectionId?: string
  baseMod?: boolean
  modBroken?: boolean
  brokenReason?: string
  brokenDate?: string
  tags?: Array<{ id: string; name: string; color?: string } | string>
  coverFileName?: string // 经安全校验的 Mod 目录内相对路径
  /** 手动锁定的参数快照；随清单同步，归档骨架才能在别的设备上重建出同一套锁定值 */
  persistLock?: ModPersistLock
}

export interface CloudManifestEntry {
  modKey: string // "${characterName}::${folderName}"（不含 DISABLED_ 前缀）
  characterName: string
  folderName: string
  displayName: string
  archiveId: string
  archiveSha256: string
  archiveSize: number
  unpackedSize: number
  unpackedFileCount: number
  contentFingerprint: string
  archivedAt: string
  metaUpdatedAt: string
  metaSnapshot: CloudManifestMetaSnapshot
  deleted?: boolean // 软删除墓碑，防止旧设备复活已删/已迁走条目
  deletedAt?: string
}

export interface CloudManifestV1 {
  schemaVersion: 1
  gameId: string
  revision: number // 单调递增
  updatedAt: string
  writerDeviceId: string
  entries: Record<string, CloudManifestEntry> // key = modKey
}

export type CloudTaskType = 'archive' | 'restore' | 'delete_remote'

export type CloudTaskPhase =
  | 'queued'
  | 'paused_by_game'
  | 'preflight'
  | 'packing'
  | 'uploading'
  | 'finalizing'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'swapping'
  | 'committing_manifest'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface CloudTaskState {
  taskId: string
  gameId: string
  modId: string // "${characterName}::${rawName}"
  modName: string
  characterName: string
  type: CloudTaskType
  phase: CloudTaskPhase
  percent: number // 0 ~ 100
  bytesTransferred: number
  totalBytes: number
  speedBps: number
  instantArchive?: boolean
  /**
   * 交换窗口（swapping 起）内收到的取消被延迟忽略：任务仍会完成交换与清单提交，
   * 终态为 completed，而不是 cancelled。
   */
  cancelDeferred?: boolean
  errorCode?: CloudErrorCode
  errorMessage?: string
  createdAt: string
  updatedAt: string
}

export type WalPhase =
  | 'preparing'
  | 'uploading'
  | 'staging'
  | 'swapping'
  | 'swapped'
  | 'needs_manual_recovery'

export interface WalTransaction {
  schemaVersion: 1
  txId: string
  type: 'archive' | 'restore'
  phase: WalPhase
  gameId: string
  modKey: string
  modDir: string // 目标 Mod 目录绝对路径
  stageDir: string // 同级兄弟目录，必须以 . 开头
  backupDir: string // 同级兄弟目录，必须以 . 开头
  tempArchivePath?: string
  archiveId: string
  archiveSha256: string
  archiveSize: number
  unpackedSize: number
  unpackedFileCount: number
  contentFingerprint: string
  manifestCommitted: boolean
  lastError?: string
  createdAt: string
  updatedAt: string
}

export interface WalRecoveryItem {
  txId: string
  gameId: string
  modKey: string
  modDir: string
  backupDir: string
  type: 'archive' | 'restore'
  lastError: string
  createdAt: string
}

/** 启动自愈隔离的损坏 WAL：只改名保留原文，不参与后续恢复也不自动删除 */
export interface WalQuarantinedFile {
  originalName: string
  quarantinedName: string
  reason?: string
}

export type CloudErrorCode =
  | 'CLOUD_NOT_CONFIGURED'
  | 'CLOUD_SECRETS_MISSING'
  | 'CLOUD_SAFE_STORAGE_UNAVAILABLE'
  | 'CLOUD_FIX_RUNNING_CONFLICT'
  | 'CLOUD_MOD_BUSY'
  | 'CLOUD_GAME_RUNNING'
  | 'CLOUD_INVALID_PATH'
  | 'CLOUD_DISK_SPACE_INSUFFICIENT'
  | 'CLOUD_DISK_SPACE_CHECK_UNAVAILABLE'
  | 'CLOUD_CLEANUP_PLAN_STALE'
  | 'CLOUD_NOTHING_TO_ARCHIVE'
  | 'CLOUD_TOCTOU_MODIFIED'
  | 'CLOUD_WRONG_PASSWORD'
  | 'CLOUD_7ZA_FAILED'
  | 'CLOUD_ARCHIVE_SECURITY_REJECTED'
  | 'CLOUD_SHA256_MISMATCH'
  | 'CLOUD_WEBDAV_AUTH_FAILED'
  | 'CLOUD_WEBDAV_HTTP_ERROR'
  | 'CLOUD_CROSS_ORIGIN_REDIRECT'
  | 'CLOUD_PROXY_UNSUPPORTED'
  | 'CLOUD_MANIFEST_CORRUPTED'
  | 'CLOUD_FS_LOCKED'
  | 'CLOUD_MANUAL_RECOVERY_REQUIRED'
  | 'CLOUD_BASE_MOD_CONFIRM_REQUIRED'
  | 'MOD_CLOUD_ARCHIVED'
  | 'MOD_CLOUD_DELETE_CONFIRM_REQUIRED'

// ---------------------------------------------------------------------------
// 云归档 IPC 契约（preload ↔ 主进程 cloud:* 统一信封，v5 §6）
// 每个 payload 与 src/main/index.ts 的 handler 实际读取字段一一对应；
// 返回 data 形状以 handler 的 cloudOk(...) 实参为准。
// ---------------------------------------------------------------------------

/**
 * 统一信封：失败时 code 必为 CloudErrorCode，data 只承载结构化 details
 * （例如 BaseMod 二次确认的 {details}），绝不含错误对象或凭据。
 */
export type CloudResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: CloudErrorCode; message: string; data?: unknown }

export interface CloudSetSecretsPayload {
  /** undefined 保持原值，空串清除该密码 */
  webdavPassword?: string
  archivePassword?: string
}

export interface CloudSetSecretsResult {
  updated: boolean
}

export interface CloudTestConnectionPayload {
  configOverride?: Partial<CloudArchiveConfig>
  /** 仅本次探测使用，不落盘；主进程优先于已保存密码 */
  tempWebdavPassword?: string
}

/** 与 cloud-webdav.ts 的 WebDavConnectionResult 逐字段一致；core 内反向 import 会成环，故结构复制 */
export interface CloudTestConnectionResult {
  ok: boolean
  latencyMs: number
  supportsMove: boolean
  supportsRange: boolean
  steps: Array<{ name: string; ok: boolean; detail?: string }>
}

/** archiveMod 入参：modId = `${characterName}::${modName}` */
export interface CloudModActionPayload {
  gameId: string
  modId: string
  forceReupload?: boolean
  confirmDisableBaseMod?: boolean
}

export interface CloudRestoreModPayload {
  gameId: string
  modId: string
}

export interface CloudArchiveTaskResult {
  taskId: string
}

export interface CloudDeleteRemotePayload {
  gameId: string
  modId: string
  /** true 时同时删除本地骨架目录，结果单独透出为 localDeleted */
  deleteLocalSkeleton?: boolean
}

export interface CloudDeleteRemoteResult {
  /** 远端墓碑已提交；成功分支恒为 true */
  deleted: boolean
  /** 成功分支总会透出：清单里是否真有该条目（false 表示旧设备残留骨架） */
  manifestEntryFound: boolean
  localDeleted?: boolean
}

export interface CloudPullManifestPayload {
  gameId: string
  createSkeletons?: boolean
}

export interface CloudPullManifestResult {
  added: number
  linked: number
  conflicts: Array<{ modKey: string; reason: string }>
  revision: number
}

export interface CloudSyncDirtyMetaPayload {
  gameId: string
}

export interface CloudSyncDirtyMetaResult {
  syncedCount: number
  /** 即使为空也固定透出，渲染层可稳定渲染逐项失败 */
  errors: Array<{ modKey: string; error: string }>
}

export interface CloudCleanupOrphanPayload {
  gameId: string
  dryRun?: boolean
  ignoreGraceWindow?: boolean
  /** 仅破坏性清理需要：dryRun 返回的 planId，列表变化时主进程拒绝删除 */
  expectedPlanId?: string
}

/** 与 cloud-webdav.ts 的 CleanupOrphanBlobsResult 逐字段一致 */
export interface CloudCleanupResult {
  scannedCount: number
  orphanCount: number
  deletedCount: number
  skippedRecentCount: number
  freedBytes: number
  errors: string[]
  planId: string
}

export interface CloudRetryManualRecoveryPayload {
  txId: string
}

export interface CloudRetryResult {
  recovered: boolean
}

export interface CloudGetQueueStatePayload {
  /** 省略时返回全部游戏的任务 */
  gameId?: string
}

/** IPC 层增强：失败任务按 taskId 附带依赖等 details，正常任务无该字段 */
export type CloudQueueTask = CloudTaskState & { details?: Record<string, unknown> }

export interface CloudQueueState {
  pausedByGame: boolean
  tasks: CloudQueueTask[]
  manualRecoveries: WalRecoveryItem[]
  quarantinedWal: WalQuarantinedFile[]
}

export interface CloudCancelTaskPayload {
  taskId: string
}

export interface CloudCancelResult {
  cancelled: boolean
}

export type CloudStateChangedReason =
  | 'archived'
  | 'restored'
  | 'manifest_pulled'
  | 'wal_recovered'
  | 'manual_recovery_needed'
  | 'remote_deleted'
  | 'task_cancelled'

export interface CloudStateChangedEvent {
  gameId: string
  reason: CloudStateChangedReason
  affectedModIds: string[]
}


// ===== 结束游戏（进程归属与停止结果） =====

/** GameProcessHelper list 返回的单个进程快照 */
export interface GameProcessInfo {
  pid: number
  name: string
  exePath: string
  creationTimeMs: number
  accessible: boolean
}

/** 已确认归属的游戏本体进程身份；关闭/强杀前必须用它重新校验，防 PID 复用与 TOCTOU */
export interface GameProcessFingerprint {
  pid: number
  processName: string
  exePath: string
  creationTimeMs: number
}

export type GameRuntimeStatus =
  | 'idle'
  | 'launching'
  | 'running_owned'
  | 'closing'
  | 'awaiting_force_confirm'

/** 供顶栏按钮与悬浮窗消费的运行时状态契约 */
export interface GameRuntimeState {
  gameId: string | null
  status: GameRuntimeStatus
  canStop: boolean
  canForceStop: boolean
  ownedProcess: GameProcessFingerprint | null
  message: string
}

export type GameStopOutcome =
  | 'closed_gracefully'
  | 'forced_terminated'
  | 'already_exited'
  | 'timeout_awaiting_confirm'

export type GameStopErrorCode =
  | 'permission_denied'
  | 'not_owned'
  | 'identity_mismatch'
  | 'no_window'
  | 'failed'

export type StopGameResultCode = GameStopOutcome | GameStopErrorCode

export interface StopGameResult {
  ok: boolean
  code: StopGameResultCode
  message?: string
}
