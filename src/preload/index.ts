import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  AppearanceSection,
  AppConfig,
  BaseModStatus,
  CharacterConflictReport,
  CharacterHotkeyReference,
  ClearShaderCacheResult,
  CloudArchiveTaskResult,
  CloudCancelResult,
  CloudCancelTaskPayload,
  CloudCleanupOrphanPayload,
  CloudCleanupResult,
  CloudDeleteRemotePayload,
  CloudDeleteRemoteResult,
  CloudGetQueueStatePayload,
  CloudModActionPayload,
  CloudPullManifestPayload,
  CloudPullManifestResult,
  CloudQueueState,
  CloudRestoreModPayload,
  CloudResult,
  CloudRetryManualRecoveryPayload,
  CloudRetryResult,
  CloudSecretStatus,
  CloudSetSecretsPayload,
  CloudSetSecretsResult,
  CloudStateChangedEvent,
  CloudSyncDirtyMetaPayload,
  CloudSyncDirtyMetaResult,
  CloudTaskState,
  CloudTestConnectionPayload,
  CloudTestConnectionResult,
  EnvironmentStatus,
  GameBananaInstallResult,
  GamePresets,
  HotkeyConflictReport,
  ModDetailedInfo,
  ModInstallTarget,
  ModItem,
  ModPersistInfo,
  ModStorageReport,
  PersistHotkeyPrepareResult,
  PersistVariableUpdateResponse,
  Preset,
  PresetApplyMode,
  PresetApplyResult,
  PresetChangeReason,
  PresetMutationResult,
  PresetPruneResult,
  GameRuntimeState,
  RemoveModDirectoryResult,
  SetShaderCacheResult,
  StopGameResult,
  ToggleModResult
} from '../core/types'

const flairxApi = {
  // Config
  // 注意：配置对象在运行时可能带有 AppConfig 未声明的持久化键（如 theme），因此带索引签名兜底
  getConfig: (): Promise<AppConfig & Record<string, any>> => ipcRenderer.invoke('config:get'),
  updateAppConfig: (patch: any): Promise<{ success: boolean; config: AppConfig }> =>
    ipcRenderer.invoke('config:updateApp', patch),
  setActiveGame: (gameId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('config:setActiveGame', gameId),
  updateGameConfig: (
    gameId: string,
    patch: any
  ): Promise<{ success: boolean; error?: string; config?: AppConfig }> =>
    ipcRenderer.invoke('config:updateGame', gameId, patch),

  // Mods
  scanMods: (): Promise<Record<string, ModItem[]>> => ipcRenderer.invoke('mods:scan'),
  toggleMod: (
    characterName: string,
    modName: string,
    enabled: boolean,
    options?: { force?: boolean }
  ): Promise<ToggleModResult> =>
    ipcRenderer.invoke('mods:toggle', characterName, modName, enabled, options),
  getModDetails: (modFullPath: string): Promise<ModDetailedInfo | null> =>
    ipcRenderer.invoke('mods:getDetails', modFullPath),
  getBaseModStatus: (modFullPath: string): Promise<BaseModStatus | null> =>
    ipcRenderer.invoke('baseMod:getStatus', modFullPath),
  setShaderCacheEnabled: (modFullPath: string, enabled: boolean): Promise<SetShaderCacheResult> =>
    ipcRenderer.invoke('baseMod:setShaderCache', modFullPath, enabled),
  clearShaderCache: (): Promise<ClearShaderCacheResult> =>
    ipcRenderer.invoke('baseMod:clearShaderCache'),
  openShaderCacheFolder: (): Promise<{ success: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('baseMod:openShaderCache'),
  saveModMetadata: (modFullPath: string, metadata: any): Promise<boolean> =>
    ipcRenderer.invoke('mods:saveMetadata', modFullPath, metadata),
  setModBrokenStatus: (modFullPath: string, isBroken: boolean, reason?: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('mods:setBroken', modFullPath, isBroken, reason),
  checkModUpdate: (params: { modId: number; localDate?: any; localVersion?: string }) =>
    ipcRenderer.invoke('mods:checkUpdate', params),
  checkAllModsUpdates: (mods: Array<{ fullPath: string; modId: number; lastUpdated?: any; version?: string }>) =>
    ipcRenderer.invoke('mods:checkAllUpdates', mods),
  getModsBatchDetails: (fullPaths: string[]) => ipcRenderer.invoke('mods:batchDetails', fullPaths),
  openModFolder: (modFullPath: string) => ipcRenderer.invoke('mods:openFolder', modFullPath),
  setAsCoverImage: (modFullPath: string, imagePath: string) =>
    ipcRenderer.invoke('mods:setAsCover', modFullPath, imagePath),
  clearCoverImage: (modFullPath: string) => ipcRenderer.invoke('mods:clearCover', modFullPath),
  renameMod: (modFullPath: string, newName: string) =>
    ipcRenderer.invoke('mods:rename', modFullPath, newName),
  restoreOriginalModName: (modFullPath: string) =>
    ipcRenderer.invoke('mods:restoreOriginalName', modFullPath),
  translateModTitle: (title: string) => ipcRenderer.invoke('mods:translateTitle', title),
  readOriginalModName: (modFullPath: string) =>
    ipcRenderer.invoke('mods:readOriginalName', modFullPath),
  saveModCover: (modFullPath: string, dataUrl: string) =>
    ipcRenderer.invoke('mods:saveCoverFromData', modFullPath, dataUrl),
  hasCoverBackup: (modFullPath: string) =>
    ipcRenderer.invoke('mods:hasCoverBackup', modFullPath),
  rollbackModCover: (modFullPath: string) =>
    ipcRenderer.invoke('mods:rollbackCover', modFullPath),
  deleteModImage: (imagePath: string) => ipcRenderer.invoke('mods:deleteImage', imagePath),
  deleteMod: (
    modFullPath: string,
    options?: { cloudDeleteMode?: 'local_only' | 'local_and_remote' }
  ): Promise<RemoveModDirectoryResult> =>
    ipcRenderer.invoke('mods:delete', modFullPath, options),
  trashMod: (
    modFullPath: string,
    options?: { cloudDeleteMode?: 'local_only' | 'local_and_remote' }
  ): Promise<RemoveModDirectoryResult> =>
    ipcRenderer.invoke('mods:trash', modFullPath, options),
  moveToCharacter: (modFullPath: string, targetCharacterName: string) =>
    ipcRenderer.invoke('mods:moveToCharacter', modFullPath, targetCharacterName),
  readIni: (iniPath: string) => ipcRenderer.invoke('mods:readIni', iniPath),
  saveIni: (iniPath: string, content: string) => ipcRenderer.invoke('mods:saveIni', iniPath, content),
  translateConfig: (modFullPath: string) => ipcRenderer.invoke('mods:translateConfig', modFullPath),
  setVariableAlias: (modFullPath: string, varName: string, alias: string) =>
    ipcRenderer.invoke('mods:setVariableAlias', modFullPath, varName, alias),
  inspectArchive: (archivePath: string) => ipcRenderer.invoke('mods:inspectArchive', archivePath),
  importArchive: (params: any) => ipcRenderer.invoke('mods:importArchive', params),
  inspectModStorage: (): Promise<ModStorageReport | null> =>
    ipcRenderer.invoke('mods:storageReport'),

  // Characters
  getCharacterAvatars: (gameId?: string): Promise<Record<string, string>> =>
    ipcRenderer.invoke('characters:getAvatars', gameId),
  openCharacterFolder: (characterName: string) =>
    ipcRenderer.invoke('mods:openCharacterFolder', characterName),

  // Persist Bridge
  getModPersistInfo: (modFullPath: string): Promise<ModPersistInfo> =>
    ipcRenderer.invoke('persist:getInfo', modFullPath),
  prepareOverlayHotkeys: (modFullPath: string): Promise<PersistHotkeyPrepareResult> =>
    ipcRenderer.invoke('persist:prepareOverlayHotkeys', modFullPath),
  updateModVariable: (
    modFullPath: string,
    varName: string,
    value: string,
    targetNamespace?: string,
    options?: { preferHotkeyBridge?: boolean }
  ): Promise<PersistVariableUpdateResponse> =>
    ipcRenderer.invoke('persist:updateVariable', modFullPath, varName, value, targetNamespace, options),
  resetModVariables: (modFullPath: string): Promise<{ success: boolean; resetCount: number; error?: string; liveApplied?: boolean; reloadReason?: string }> =>
    ipcRenderer.invoke('persist:resetVariables', modFullPath),
  /** 把这套参数锁进 mod.json（persistLock），不受缓存上限淘汰 */
  lockModVariables: (modFullPath: string): Promise<{ success: boolean; count: number; error?: string }> =>
    ipcRenderer.invoke('persist:lockVariables', modFullPath),
  unlockModVariables: (modFullPath: string): Promise<{ success: boolean; count: number; error?: string }> =>
    ipcRenderer.invoke('persist:unlockVariables', modFullPath),
  clearPersistCache: () => ipcRenderer.invoke('persist:clearCache'),
  resetModIni: (
    params: { modFullPath?: string; characterName?: string; modName?: string } | string
  ): Promise<{ success: boolean; restoredCount: number; error?: string }> =>
    ipcRenderer.invoke(
      'persist:resetIni',
      typeof params === 'string' ? { modFullPath: params } : params
    ),
  resetCharacterIni: (
    params: string | { characterName: string }
  ): Promise<{ success: boolean; restoredCount: number; error?: string }> => {
    const characterName = typeof params === 'string' ? params : params.characterName
    return ipcRenderer.invoke('persist:resetIniCharacter', characterName)
  },

  // Mod Fix & Ini Backup
  fixRunAll: (
    modeOrOptions?: 'builtin' | 'external' | { mode?: 'builtin' | 'external'; gameId?: string },
    gameId?: string
  ): Promise<any> => {
    let mode: 'builtin' | 'external' = 'builtin'
    let gid = gameId
    if (typeof modeOrOptions === 'object' && modeOrOptions !== null) {
      mode = modeOrOptions.mode || 'builtin'
      gid = modeOrOptions.gameId || gid
    } else if (typeof modeOrOptions === 'string') {
      mode = modeOrOptions
    }
    return ipcRenderer.invoke('fix:runAll', { mode, gameId: gid })
  },
  fixRunCharacter: (
    characterNameOrParams:
      | string
      | { characterName: string; mode?: 'builtin' | 'external'; gameId?: string },
    mode: 'builtin' | 'external' = 'builtin',
    gameId?: string
  ): Promise<any> => {
    const charName = typeof characterNameOrParams === 'string' ? characterNameOrParams : characterNameOrParams.characterName
    const m = typeof characterNameOrParams === 'object' && characterNameOrParams ? (characterNameOrParams.mode || mode) : mode
    const gid = typeof characterNameOrParams === 'object' && characterNameOrParams ? (characterNameOrParams.gameId || gameId) : gameId
    return ipcRenderer.invoke('fix:runCharacter', { characterName: charName, mode: m, gameId: gid })
  },
  fixRunMod: (
    params:
      | {
          modFullPath?: string
          characterName?: string
          modName?: string
          mode?: 'builtin' | 'external'
          gameId?: string
        }
      | string,
    mode: 'builtin' | 'external' = 'builtin'
  ): Promise<any> => {
    const payload = typeof params === 'string' ? { modFullPath: params, mode } : { mode, ...params }
    return ipcRenderer.invoke('fix:runMod', payload)
  },
  fixGetStatus: (gameId?: string): Promise<any> => ipcRenderer.invoke('fix:getStatus', { gameId }),
  fixGetExePath: (gameId?: string): Promise<any> => ipcRenderer.invoke('fix:getStatus', { gameId }),
  fixUpdateWuwaRules: (): Promise<any> => ipcRenderer.invoke('fix:updateWuwaRules'),
  fixSelectCustomExe: (gameId?: string): Promise<any> =>
    ipcRenderer.invoke('fix:selectCustomExe', { gameId }),

  listModIniBackups: (
    params: { modFullPath?: string; characterName?: string; modName?: string } | string
  ): Promise<{
    success: boolean
    backups: Array<{
      stamp: string
      format: 'legacy-ini' | 'wuwa-independent'
      sortKey: string
      label: string
      fileCount: number
    }>
    error?: string
  }> =>
    ipcRenderer.invoke(
      'iniBackup:list',
      typeof params === 'string' ? { modFullPath: params } : params
    ),
  restoreModIniBackup: (
    params:
      | { modFullPath?: string; characterName?: string; modName?: string; stamp: string }
      | { characterName: string; modName: string; stamp: string }
  ): Promise<any> => ipcRenderer.invoke('iniBackup:restore', params),

  // Conflicts
  detectConflicts: (
    characterName?: string
  ): Promise<CharacterConflictReport | Record<string, CharacterConflictReport> | null> =>
    ipcRenderer.invoke('conflicts:detect', characterName),
  resolveConflicts: (
    characterName: string,
    keepModName: string,
    conflictingModNames: string[]
  ): Promise<{ success: boolean; disabledCount: number }> =>
    ipcRenderer.invoke('conflicts:resolve', characterName, keepModName, conflictingModNames),
  detectHotkeyConflicts: (
    params?: { characterName?: string }
  ): Promise<HotkeyConflictReport | null> =>
    ipcRenderer.invoke('hotkeys:detectConflicts', params),
  getCharacterHotkeys: (
    characterName?: string
  ): Promise<CharacterHotkeyReference | null> =>
    ipcRenderer.invoke('hotkeys:getCharacterHotkeys', characterName),

  // Environment
  checkEnvironment: (gameId?: string): Promise<EnvironmentStatus | null> =>
    ipcRenderer.invoke('env:check', gameId),
  deployEnvironment: (gameId?: string): Promise<{ success: boolean; message: string; deployedFiles: string[] }> =>
    ipcRenderer.invoke('env:deploy', gameId),

  // Presets
  getPresets: (): Promise<GamePresets> => ipcRenderer.invoke('presets:get'),
  createPreset: (name: string, description?: string): Promise<PresetMutationResult> =>
    ipcRenderer.invoke('presets:create', name, description),
  updatePreset: (
    presetId: string,
    patch: Partial<Pick<Preset, 'name' | 'description'>>
  ): Promise<PresetMutationResult> => ipcRenderer.invoke('presets:update', presetId, patch),
  duplicatePreset: (presetId: string): Promise<PresetMutationResult> =>
    ipcRenderer.invoke('presets:duplicate', presetId),
  overwritePresetFromCurrent: (presetId: string): Promise<PresetMutationResult> =>
    ipcRenderer.invoke('presets:overwriteFromCurrent', presetId),
  prunePresetMissing: (presetId: string): Promise<PresetPruneResult> =>
    ipcRenderer.invoke('presets:pruneMissing', presetId),
  applyPreset: (
    presetId: string,
    options?: { mode?: PresetApplyMode; archivedStrategy?: 'restore-first' | 'skip' }
  ): Promise<PresetApplyResult> => ipcRenderer.invoke('presets:apply', presetId, options),
  deletePreset: (presetId: string): Promise<boolean> => ipcRenderer.invoke('presets:delete', presetId),
  onPresetsChanged: (callback: (data: { reason: PresetChangeReason }) => void) => {
    const listener = (_: any, data: any) => callback(data)
    ipcRenderer.on('presets:changed', listener)
    return () => ipcRenderer.removeListener('presets:changed', listener)
  },

  // Cloud Archive
  // 统一信封由主进程 cloudOk/cloudFailure 产生；preload 只转发，不做参数清洗或结果改写。
  // 订阅返回卸载函数，范式与 onGameChanged 一致；事件由主进程向主窗与 overlay 各发一份。
  cloud: {
    getSecretStatus: (): Promise<CloudResult<CloudSecretStatus>> =>
      ipcRenderer.invoke('cloud:getSecretStatus'),
    setSecrets: (payload: CloudSetSecretsPayload): Promise<CloudResult<CloudSetSecretsResult>> =>
      ipcRenderer.invoke('cloud:setSecrets', payload),
    testConnection: (
      payload?: CloudTestConnectionPayload
    ): Promise<CloudResult<CloudTestConnectionResult>> =>
      ipcRenderer.invoke('cloud:testConnection', payload),
    archiveMod: (payload: CloudModActionPayload): Promise<CloudResult<CloudArchiveTaskResult>> =>
      ipcRenderer.invoke('cloud:archiveMod', payload),
    restoreMod: (payload: CloudRestoreModPayload): Promise<CloudResult<CloudArchiveTaskResult>> =>
      ipcRenderer.invoke('cloud:restoreMod', payload),
    deleteRemoteArchive: (
      payload: CloudDeleteRemotePayload
    ): Promise<CloudResult<CloudDeleteRemoteResult>> =>
      ipcRenderer.invoke('cloud:deleteRemoteArchive', payload),
    pullManifest: (payload: CloudPullManifestPayload): Promise<CloudResult<CloudPullManifestResult>> =>
      ipcRenderer.invoke('cloud:pullManifest', payload),
    syncDirtyMeta: (payload: CloudSyncDirtyMetaPayload): Promise<CloudResult<CloudSyncDirtyMetaResult>> =>
      ipcRenderer.invoke('cloud:syncDirtyMeta', payload),
    cleanupOrphanBlobs: (
      payload: CloudCleanupOrphanPayload
    ): Promise<CloudResult<CloudCleanupResult>> =>
      ipcRenderer.invoke('cloud:cleanupOrphanBlobs', payload),
    retryManualRecovery: (
      payload: CloudRetryManualRecoveryPayload
    ): Promise<CloudResult<CloudRetryResult>> =>
      ipcRenderer.invoke('cloud:retryManualRecovery', payload),
    getQueueState: (payload?: CloudGetQueueStatePayload): Promise<CloudResult<CloudQueueState>> =>
      ipcRenderer.invoke('cloud:getQueueState', payload),
    cancelTask: (payload: CloudCancelTaskPayload): Promise<CloudResult<CloudCancelResult>> =>
      ipcRenderer.invoke('cloud:cancelTask', payload),
    onProgress: (callback: (task: CloudTaskState) => void) => {
      const listener = (_: any, task: CloudTaskState) => callback(task)
      ipcRenderer.on('cloud:progress', listener)
      return () => ipcRenderer.removeListener('cloud:progress', listener)
    },
    onStateChanged: (callback: (event: CloudStateChangedEvent) => void) => {
      const listener = (_: any, event: CloudStateChangedEvent) => callback(event)
      ipcRenderer.on('cloud:stateChanged', listener)
      return () => ipcRenderer.removeListener('cloud:stateChanged', listener)
    }
  },

  // Launcher & F10 & Hotkeys
  launchGame: (asAdmin?: boolean): Promise<{ success: boolean; error?: string; message?: string }> =>
    ipcRenderer.invoke('game:launch', asAdmin),
  launchLoader: () => ipcRenderer.invoke('game:launchLoader'),
  getGameRuntimeState: (): Promise<GameRuntimeState> => ipcRenderer.invoke('game:getRuntimeState'),
  stopGame: (): Promise<StopGameResult> => ipcRenderer.invoke('game:stop'),
  confirmForceStopGame: (): Promise<StopGameResult> => ipcRenderer.invoke('game:confirmForceStop'),
  cancelStopGame: (): Promise<GameRuntimeState> => ipcRenderer.invoke('game:cancelStop'),
  onGameRuntimeChanged: (callback: (state: GameRuntimeState) => void) => {
    const listener = (_: any, state: GameRuntimeState) => callback(state)
    ipcRenderer.on('game:runtimeChanged', listener)
    return () => ipcRenderer.removeListener('game:runtimeChanged', listener)
  },
  reloadModsF10: () => ipcRenderer.invoke('game:reloadModsF10'),
  triggerHotkey: (keys: string[], targetProcName?: string) =>
    ipcRenderer.invoke('game:triggerHotkey', keys, targetProcName),

  // GameBanana
  getGameBananaCharacters: (gameId: string) =>
    ipcRenderer.invoke('gamebanana:getCharacters', gameId),
  searchGameBanana: (params: any) => ipcRenderer.invoke('gamebanana:search', params),
  getGameBananaDetails: (params: any) => ipcRenderer.invoke('gamebanana:details', params),
  installGameBananaMod: (params: any): Promise<GameBananaInstallResult> =>
    ipcRenderer.invoke('gamebanana:install', params),
  inspectInstalledGameBananaMod: (
    modId: number
  ): Promise<{ existing: ModInstallTarget | null; duplicates: ModInstallTarget[] }> =>
    ipcRenderer.invoke('gamebanana:inspectInstalled', modId),
  cancelGameBananaInstall: () => ipcRenderer.invoke('gamebanana:cancelInstall'),
  // 安装时只保存首图，其余截图由用户按需补全
  downloadGameBananaPreviews: (modFullPath: string, imageUrls: string[]) =>
    ipcRenderer.invoke('gamebanana:downloadPreviews', modFullPath, imageUrls),
  onInstallProgress: (callback: (data: any) => void) => {
    const handler = (_: any, data: any) => callback(data)
    ipcRenderer.on('gamebanana:installProgress', handler)
    return () => ipcRenderer.removeListener('gamebanana:installProgress', handler)
  },
  detectGameBananaCharacter: (modInfo: any, gameId?: string) =>
    ipcRenderer.invoke('gamebanana:detectCharacter', modInfo, gameId),
  translateText: (params: {
    title?: string
    description?: string
    text?: string
  }): Promise<{ translatedTitle: string; translatedDescription: string; translatedText: string; cached: boolean }> =>
    ipcRenderer.invoke('translate:text', params),

  // Appearance Sections
  getAppearanceSections: (characterName: string): Promise<AppearanceSection[]> =>
    ipcRenderer.invoke('appearance:getSections', characterName),
  createAppearanceSection: (characterName: string, name: string, coverUrl?: string) =>
    ipcRenderer.invoke('appearance:createSection', characterName, name, coverUrl),
  updateAppearanceSection: (characterName: string, sectionId: string, name: string) =>
    ipcRenderer.invoke('appearance:updateSection', characterName, sectionId, name),
  deleteAppearanceSection: (characterName: string, sectionId: string) =>
    ipcRenderer.invoke('appearance:deleteSection', characterName, sectionId),
  setModAppearanceSection: (modFullPath: string, sectionId: string) =>
    ipcRenderer.invoke('appearance:setModSection', modFullPath, sectionId),

  // Overlay
  toggleOverlay: () => ipcRenderer.invoke('overlay:toggle'),
  hideOverlay: () => ipcRenderer.invoke('overlay:hide'),
  showOverlay: () => ipcRenderer.invoke('overlay:show'),
  setOverlayScale: (scale: number) => ipcRenderer.invoke('overlay:setScale', scale),
  getOverlayScale: () => ipcRenderer.invoke('overlay:getScale'),
  setOverlayOnlyInGame: (enabled: boolean) => ipcRenderer.invoke('overlay:setOnlyInGame', enabled),
  getOverlayOnlyInGame: () => ipcRenderer.invoke('overlay:getOnlyInGame'),
  setOverlayPinned: (pinned: boolean) => ipcRenderer.invoke('overlay:setPinned', pinned),
  onShowToast: (callback: (msg: string) => void) => {
    const listener = (_: any, msg: string) => callback(msg)
    ipcRenderer.on('overlay:toast', listener)
    return () => ipcRenderer.removeListener('overlay:toast', listener)
  },
  onGameChanged: (callback: (data: { game: any; gameId: string; origin?: string }) => void) => {
    const listener = (_: any, data: any) => callback(data)
    ipcRenderer.on('game:changed', listener)
    return () => ipcRenderer.removeListener('game:changed', listener)
  },
  onPersistLockChanged: (callback: (data: { modPath: string }) => void) => {
    const listener = (_: any, data: any) => callback(data)
    ipcRenderer.on('persist:lockChanged', listener)
    return () => ipcRenderer.removeListener('persist:lockChanged', listener)
  },
  onConfigChanged: (callback: (config: AppConfig) => void) => {
    const listener = (_: any, config: AppConfig) => callback(config)
    ipcRenderer.on('config:changed', listener)
    return () => ipcRenderer.removeListener('config:changed', listener)
  },
  onOverlayShown: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on('overlay:shown', listener)
    return () => ipcRenderer.removeListener('overlay:shown', listener)
  },
  onNavigate: (callback: (tab: string) => void) => {
    const listener = (_: any, tab: string) => callback(tab)
    ipcRenderer.on('app:navigate', listener)
    return () => ipcRenderer.removeListener('app:navigate', listener)
  },

  // Window & System Controls
  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximize: () => ipcRenderer.invoke('window:maximize'),
  hideToTray: () => ipcRenderer.invoke('window:hideToTray'),
  close: (action?: 'quit' | 'minimize_to_tray') => ipcRenderer.invoke('window:close', action),
  openExternalUrl: (url: string) => ipcRenderer.invoke('app:openExternal', url),
  openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),
  getAppVersion: (): Promise<string> => ipcRenderer.invoke('app:getVersion'),
  // Electron 32+ 已移除 File.path，拖拽文件路径必须经 webUtils 获取
  getPathForFile: (file: File) => webUtils.getPathForFile(file)
}

// 同一个对象挂两个名字：window.lz.cloud 与 window.flairx.cloud 指向同一实例，订阅/调用互通
contextBridge.exposeInMainWorld('lz', flairxApi)
contextBridge.exposeInMainWorld('flairx', flairxApi)

export type LZApi = typeof flairxApi
export type FlairXApi = LZApi
