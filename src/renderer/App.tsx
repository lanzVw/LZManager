import React, { useState, useEffect, useCallback, useRef } from 'react'
import { Header } from './components/Header'
import { ModsPage, DEFAULT_MODS_VIEW } from './pages/ModsPage'
import type { ModsViewState } from './pages/ModsPage'
import { ModDetailPage } from './pages/ModDetailPage'
import { GameBananaPage } from './pages/GameBananaPage'
import { PresetsPage } from './pages/PresetsPage'
import { SettingsPage } from './pages/SettingsPage'
import { ImportModal } from './components/ImportModal'
import { Modal } from './components/ui/Modal'
import { Badge } from './components/ui/Badge'
import { Button } from './components/ui/Button'
import { AlertTriangle, UploadCloud } from 'lucide-react'
import { useToast } from './components/ui/Toast'
import { CloudProvider, cloudErrorOf, useCloud } from './contexts/CloudContext'
import { migrateModPins } from './utils/pinned-state'
import { buildToggleRenames } from './utils/mods-patch'
import { omitUpdateEntry } from './utils/modUpdateFilter'
import type { ModsUpdatesMap } from './utils/modUpdateFilter'
import type { BaseModDependent, GameRuntimeState, StopGameResult, ToggleModResult } from '../core/types'

function makeIdleRuntime(gameId: string | null): GameRuntimeState {
  return {
    gameId,
    status: 'idle',
    canStop: false,
    canForceStop: false,
    ownedProcess: null,
    message: ''
  }
}

/**
 * 云端恢复人工处理横幅。
 *
 * 只在 CloudProvider 内渲染，靠 useCloud 拿 WAL 待恢复事务与已隔离的损坏记录；
 * 忽略状态只存在本组件内、不落盘，只影响本次会话展示，不该让用户永久看不到未处理的备份。
 * 隔离项不提供自动重试（内容已不可信），只提示具体文件名供人工排查。
 */
function CloudRecoveryBanner() {
  const { manualRecoveries, quarantinedWal, retryManualRecovery } = useCloud()
  const toast = useToast()
  const [dismissed, setDismissed] = useState<Set<string>>(new Set())
  const [dismissedQuarantine, setDismissedQuarantine] = useState<Set<string>>(new Set())
  const [retryingTxId, setRetryingTxId] = useState<string | null>(null)

  const items = manualRecoveries.filter((item) => !dismissed.has(item.txId))
  const quarantinedItems = quarantinedWal.filter(
    (item) => !dismissedQuarantine.has(item.quarantinedName)
  )
  if (items.length === 0 && quarantinedItems.length === 0) return null

  const handleRetry = async (txId: string) => {
    setRetryingTxId(txId)
    try {
      const res = await retryManualRecovery({ txId })
      if (!res.ok) {
        toast.error('自动恢复失败', cloudErrorOf(res))
        return
      }
      if (res.data.recovered) {
        toast.success('云端恢复已完成', '备份目录已还原为 Mod 目录')
      } else {
        toast.warning('无法自动恢复', '当前状态无法自动恢复，请打开目录检查备份')
      }
    } catch (err: any) {
      toast.error('自动恢复异常', err?.message || String(err))
    } finally {
      setRetryingTxId(null)
    }
  }

  const handleOpenFolder = async (targetPath: string) => {
    try {
      const err = await window.lz.openModFolder(targetPath)
      if (err) toast.error('打开目录失败', String(err))
    } catch (err: any) {
      toast.error('打开目录异常', err?.message || String(err))
    }
  }

  const handleDismiss = (txId: string) => {
    setDismissed((prev) => {
      const next = new Set(prev)
      next.add(txId)
      return next
    })
  }

  return (
    <div className="shrink-0 space-y-2 border-b border-amber-500/25 bg-amber-500/10 px-4 py-2.5 dark:bg-amber-500/[0.12]">
      {items.map((item) => (
        <div key={item.txId} className="flex items-center gap-3 text-xs">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 flex-1">
            <span className="font-medium text-text">云端恢复需要人工处理</span>
            <span className="ml-2 font-mono text-[11px] text-text-muted">
              {item.modKey || item.txId.slice(0, 8)}
            </span>
            <span className="ml-2 truncate text-[11px] text-text-muted">{item.lastError}</span>
          </div>
          <Button
            size="xs"
            variant="secondary"
            loading={retryingTxId === item.txId}
            onClick={() => handleRetry(item.txId)}
          >
            重试自动恢复
          </Button>
          <Button
            size="xs"
            variant="secondary"
            onClick={() => handleOpenFolder(item.backupDir || item.modDir)}
          >
            打开目录
          </Button>
          <Button size="xs" variant="ghost" onClick={() => handleDismiss(item.txId)}>
            忽略
          </Button>
        </div>
      ))}
      {quarantinedItems.map((item) => (
        <div key={`quarantined:${item.quarantinedName}`} className="flex items-center gap-3 text-xs">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 flex-1">
            <span className="font-medium text-text">发现损坏的云端事务记录，已隔离保留</span>
            <span className="ml-2 font-mono text-[11px] text-text-muted">
              {item.quarantinedName}
            </span>
            <span className="ml-2 text-[11px] text-text-muted">
              该记录不会自动恢复或删除；请检查对应备份目录后手工处理
            </span>
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              setDismissedQuarantine((prev) => {
                const next = new Set(prev)
                next.add(item.quarantinedName)
                return next
              })
            }
          >
            知道了
          </Button>
        </div>
      ))}
    </div>
  )
}

export default function App() {
  const toast = useToast()
  const [activeTab, setActiveTab] = useState<string>('mods')
  const [selectedModPath, setSelectedModPath] = useState<string | null>(null)
  const [config, setConfig] = useState<any>(null)
  const [activeGame, setActiveGame] = useState<any>(null)
  const [modsData, setModsData] = useState<Record<string, any[]>>({})
  const [loadingMods, setLoadingMods] = useState<boolean>(false)
  const [isDraggingFile, setIsDraggingFile] = useState<boolean>(false)
  const [importTarget, setImportTarget] = useState<{ archivePath: string; inspection: any } | null>(null)
  const [marketInitialCharacter, setMarketInitialCharacter] = useState<string | null>(null)
  const [marketInitialModId, setMarketInitialModId] = useState<number | null>(null)
  const [marketInitialSearch, setMarketInitialSearch] = useState<string>('')
  const [marketInitialScope, setMarketInitialScope] = useState<'all' | 'author'>('all')

  // 为什么提升到 App：进入 Mod 详情页时 ModsPage 会被卸载，局部 state 随之丢失，
  // 从「蕾米埃尔」分类点进详情再返回就会掉回「全部角色」。这里托管整份视图快照。
  const [modsView, setModsView] = useState<ModsViewState>(DEFAULT_MODS_VIEW)
  // 更新检查结果同样提升到 App：进入详情页/切换 Tab 时 ModsPage 会卸载，
  // 结果若留在组件内，返回后「可更新」筛选仍在而数据已空，列表会变成 0 项
  const [modsUpdates, setModsUpdates] = useState<ModsUpdatesMap>({})
  // game:changed 是异步回调，用当前值比较是否真的换了游戏
  const activeGameId = activeGame?.id
  const activeGameIdRef = useRef<string | undefined>(activeGameId)
  const configLoadSeqRef = useRef(0)
  // 记录进入详情前的视图快照：详情页内部可能触发扫描/切换，返回时必须回到进入时那一刻的状态
  const modsViewBeforeDetailRef = useRef<ModsViewState | null>(null)

  // 停用基底 Mod 的二次确认：用 Promise 把弹窗结果交回 handleToggleMod
  const confirmResolverRef = useRef<((ok: boolean) => void) | null>(null)
  const [baseModConfirm, setBaseModConfirm] = useState<{
    description: string
    dependents: BaseModDependent[]
  } | null>(null)

  const askBaseModConfirm = useCallback(
    (payload: { description: string; dependents: BaseModDependent[] }) =>
      new Promise<boolean>((resolve) => {
        if (confirmResolverRef.current) {
          resolve(false)
          return
        }
        confirmResolverRef.current = resolve
        setBaseModConfirm(payload)
      }),
    []
  )

  const closeBaseModConfirm = useCallback((ok: boolean) => {
    const resolve = confirmResolverRef.current
    confirmResolverRef.current = null
    setBaseModConfirm(null)
    resolve?.(ok)
  }, [])

  // 1. 初始化读取配置
  const loadConfig = useCallback(async (expectedGameId?: string) => {
    const seq = ++configLoadSeqRef.current
    try {
      const cfg = await window.flairx.getConfig()
      // 游戏快速切换时，旧请求可能晚于新请求返回；只允许最后一次读取落盘
      if (seq !== configLoadSeqRef.current) return
      if (expectedGameId && cfg.activeGameId !== expectedGameId) return
      setConfig(cfg)
      const visibleGames = (cfg.games || []).filter((g: any) => !g.hidden)
      const current =
        visibleGames.find((g: any) => g.id === cfg.activeGameId) ||
        visibleGames[0] ||
        cfg.games.find((g: any) => g.id === cfg.activeGameId) ||
        cfg.games[0]
      activeGameIdRef.current = current?.id
      setActiveGame(current)
    } catch (err) {
      console.error('Failed to load config:', err)
    }
  }, [])

  // 2. 扫描当前游戏的 Mod
  const scanMods = useCallback(async () => {
    setLoadingMods(true)
    try {
      const data = await window.flairx.scanMods()
      setModsData(data || {})
    } catch (err) {
      console.error('Failed to scan mods:', err)
    } finally {
      setLoadingMods(false)
    }
  }, [])

  // 安装/更新成功后作废该 Mod 的更新检查结果；更新沿用原 fullPath，能对上结果 key
  const handleModInstalled = useCallback(
    (installedPath?: string) => {
      if (installedPath) {
        setModsUpdates((prev) => omitUpdateEntry(prev, installedPath))
      }
      return scanMods()
    },
    [scanMods]
  )

  useEffect(() => {
    activeGameIdRef.current = activeGameId
  }, [activeGameId])

  useEffect(() => {
    loadConfig()
  }, [loadConfig])

  useEffect(() => {
    if (activeGame) {
      scanMods()
    }
  }, [activeGame, scanMods])

  // 当主窗口重新激活聚焦时，自动同步最新的 Mod 扫描结果（如悬浮窗切换了 Mod）
  useEffect(() => {
    const handleFocus = () => {
      if (activeGame) {
        scanMods()
      }
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [activeGame, scanMods])

  // 监听前台游戏智能跟随切换事件，主界面实时同步更新游戏及配置
  // 注意：修复器与 persist 恢复也会广播同一游戏的 game:changed，不能无条件清空筛选
  useEffect(() => {
    const unsub = window.flairx.onGameChanged?.(async (data: any) => {
      if (data && data.game) {
        if (data.game.id !== activeGameIdRef.current) {
          setModsView(DEFAULT_MODS_VIEW)
          setModsUpdates({})
          modsViewBeforeDetailRef.current = null
        }
        activeGameIdRef.current = data.game.id
        setSelectedModPath(null)
        setActiveGame(data.game)
        await loadConfig(data.game.id)
      }
    })
    return () => {
      unsub?.()
    }
  }, [loadConfig])

  // 同步悬浮窗等外部入口对应用配置（如互斥策略）的修改
  useEffect(() => {
    const unsub = window.flairx.onConfigChanged?.((nextConfig: any) => {
      if (nextConfig) {
        setConfig(nextConfig)
      }
    })
    return () => {
      unsub?.()
    }
  }, [])

  // 监听来自系统托盘或主进程的页面导航跳转（如托盘菜单点击「系统设置...」）
  useEffect(() => {
    const unsub = window.flairx.onNavigate?.((tab: string) => {
      if (tab) {
        setSelectedModPath(null)
        setActiveTab(tab)
      }
    })
    return () => {
      unsub?.()
    }
  }, [])

  // 全局本地压缩包拖拽导入监听 (.zip / .7z / .rar)
  useEffect(() => {
    // 穿过子元素时 dragenter/dragleave 会成对触发，用计数器避免遮罩闪烁
    let dragDepth = 0

    const handleDragEnter = (e: DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.dataTransfer && e.dataTransfer.types.includes('Files')) {
        dragDepth += 1
        setIsDraggingFile(true)
      }
    }

    const handleDragOver = (e: DragEvent) => {
      // 必须持续阻止默认行为，否则浏览器不会触发 drop
      e.preventDefault()
      e.stopPropagation()
    }

    const handleDragLeave = (e: DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      dragDepth = Math.max(0, dragDepth - 1)
      if (dragDepth === 0) {
        setIsDraggingFile(false)
      }
    }

    const resetDragging = () => {
      dragDepth = 0
      setIsDraggingFile(false)
    }

    const handleDrop = async (e: DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      resetDragging()

      if (e.dataTransfer && e.dataTransfer.files.length > 0) {
        const file = e.dataTransfer.files[0]
        // Electron 32+ 已移除 File.path，必须经 webUtils 获取真实路径
        const filePath = window.lz?.getPathForFile?.(file) || ''
        if (!filePath) {
          toast.error('无法获取拖入文件路径')
          return
        }
        if (filePath.match(/\.(zip|7z|rar)$/i)) {
          try {
            const inspection = await window.lz.inspectArchive(filePath)
            if (inspection.valid) {
              setImportTarget({ archivePath: filePath, inspection })
            } else {
              toast.error('解析压缩包失败', inspection.error)
            }
          } catch (err: any) {
            toast.error('检查压缩包失败', err.message)
          }
        }
      }
    }

    window.addEventListener('dragenter', handleDragEnter)
    window.addEventListener('dragover', handleDragOver)
    window.addEventListener('dragleave', handleDragLeave)
    window.addEventListener('dragend', resetDragging)
    window.addEventListener('drop', handleDrop)

    return () => {
      window.removeEventListener('dragenter', handleDragEnter)
      window.removeEventListener('dragover', handleDragOver)
      window.removeEventListener('dragleave', handleDragLeave)
      window.removeEventListener('dragend', resetDragging)
      window.removeEventListener('drop', handleDrop)
    }
  }, [toast])

  // 切换游戏
  const handleSelectGame = async (gameId: string) => {
    setSelectedModPath(null)
    // 换游戏后角色分类完全不同，沿用旧筛选或旧更新检查结果都会落到空列表
    if (gameId !== activeGameId) {
      setModsView(DEFAULT_MODS_VIEW)
      setModsUpdates({})
      modsViewBeforeDetailRef.current = null
    }
    await window.flairx.setActiveGame(gameId)
    await loadConfig()
  }

  // 列表页筛选变更：逐次合并，保证连续操作（如先选角色再切分区）不互相覆盖
  const handleModsViewChange = useCallback((patch: Partial<ModsViewState>) => {
    setModsView((prev) => ({ ...prev, ...patch }))
  }, [])

  // 进详情前存一份视图快照：详情页里的扫描/启停不能污染返回后的筛选状态
  const handleOpenModDetail = useCallback(
    (modFullPath: string) => {
      modsViewBeforeDetailRef.current = modsView
      setSelectedModPath(modFullPath)
    },
    [modsView]
  )

  // 返回列表：还原进入详情前那一刻的筛选，用户从哪个分类点进去就回到哪个分类
  const handleBackToMods = useCallback(() => {
    const snapshot = modsViewBeforeDetailRef.current
    if (snapshot) {
      setModsView(snapshot)
      modsViewBeforeDetailRef.current = null
    }
    setSelectedModPath(null)
  }, [])

  // 切换单个 Mod
  const handleToggleMod = async (
    charName: string,
    modName: string,
    enabled: boolean
  ): Promise<ToggleModResult> => {
    try {
      let res = await window.flairx.toggleMod(charName, modName, enabled)

      // 主进程识别到基底 Mod 仍有启用依赖时，先让用户确认再强制停用
      if (res?.needsConfirm) {
        const ok = await askBaseModConfirm({
          description: res.error || '停用此基底 Mod 会影响依赖它的 Mod',
          dependents: res.dependents || []
        })
        if (!ok) return { success: false, cancelled: true }
        res = await window.flairx.toggleMod(charName, modName, enabled, { force: true })
      }

      if (res?.success) {
        const mod = (modsData[charName] || []).find((item) => item.name === modName)
        if (mod) migrateModPins(buildToggleRenames(mod.fullPath, res, enabled))
        await scanMods()
        // 启用/停用会改目录名，详情页不能继续拿着旧路径；只有当前选中的正是它时才跟随
        if (res.newFullPath && selectedModPath) {
          const selectedFolder = selectedModPath.split(/[\\/]/).pop()
          const oldFolder = enabled ? `DISABLED_${modName}` : modName
          if (selectedFolder === oldFolder) {
            setSelectedModPath(res.newFullPath)
          }
        }
      } else if (!res?.cancelled) {
        toast.error('切换模组状态失败', res?.error || '未知错误')
      }
      return res
    } catch (err: any) {
      toast.error('切换模组状态失败', err?.message || '未知错误')
      return { success: false, error: err?.message }
    }
  }

  const [launchingGame, setLaunchingGame] = useState<boolean>(false)

  // 游戏生命周期运行时状态：只接受绑定当前激活游戏的快照/事件
  const [gameRuntimeState, setGameRuntimeState] = useState<GameRuntimeState>(() => makeIdleRuntime(null))
  // 按 gameId 记录进行中的停止/强杀请求：切换游戏时旧游戏的 loading 不会串到新游戏，
  // 旧请求的迟到 Promise 也只清理它自己的 gameId
  const [stoppingGameIds, setStoppingGameIds] = useState<Set<string>>(() => new Set())
  const [forceStopGameIds, setForceStopGameIds] = useState<Set<string>>(() => new Set())
  const stoppingGameIdsRef = useRef<Set<string>>(new Set())
  const forceStopGameIdsRef = useRef<Set<string>>(new Set())
  const runtimeStateSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshRuntimeState = useCallback(async () => {
    const expectedGameId = activeGameIdRef.current ?? null
    const seq = ++runtimeStateSeqRef.current
    try {
      const state = await window.flairx.getGameRuntimeState()
      if (!mountedRef.current) return
      if (seq !== runtimeStateSeqRef.current) return
      if ((activeGameIdRef.current ?? null) !== expectedGameId) return
      if (expectedGameId && state.gameId !== expectedGameId) return
      setGameRuntimeState(state)
    } catch (err) {
      console.error('Failed to load game runtime state:', err)
    }
  }, [])

  useEffect(() => {
    refreshRuntimeState()
    const unsub = window.flairx.onGameRuntimeChanged?.((state) => {
      if (!mountedRef.current) return
      const currentId = activeGameIdRef.current ?? null
      // 切换游戏瞬间可能收到旧游戏的事件，丢弃不属于当前游戏的更新
      if (state.gameId !== currentId) return
      runtimeStateSeqRef.current++
      setGameRuntimeState(state)
    })
    return () => {
      unsub?.()
    }
  }, [activeGameId, refreshRuntimeState])

  const activeRuntimeState =
    activeGameId && gameRuntimeState.gameId === activeGameId
      ? gameRuntimeState
      : makeIdleRuntime(activeGameId ?? null)
  const activeStoppingGame = Boolean(activeGameId && stoppingGameIds.has(activeGameId))
  const activeForceStopLoading = Boolean(activeGameId && forceStopGameIds.has(activeGameId))

  const showStopResultToast = (res: StopGameResult) => {
    if (res.ok) {
      if (res.code === 'forced_terminated') {
        toast.success('游戏已强制结束')
      } else if (res.code === 'closed_gracefully') {
        toast.success('游戏已退出')
      } else if (res.code === 'already_exited') {
        toast.info('游戏已退出')
      }
      return
    }
    if (res.code === 'timeout_awaiting_confirm') {
      toast.warning('游戏未响应关闭请求', res.message || '游戏可能正在保存或等待确认')
      return
    }
    if (res.code === 'permission_denied') {
      toast.error('无法结束游戏', res.message || '游戏可能以管理员权限运行或受保护')
      return
    }
    if (res.code === 'not_owned') {
      toast.error('无法结束游戏', res.message || '该游戏当前不由 LZ Manager 追踪，无法结束')
      return
    }
    toast.error('结束游戏失败', res.message || '未知错误')
  }

  const handleStopGame = async () => {
    if (!activeGameId || stoppingGameIdsRef.current.has(activeGameId)) return
    const startedGameId = activeGameId
    stoppingGameIdsRef.current.add(startedGameId)
    setStoppingGameIds(new Set(stoppingGameIdsRef.current))
    try {
      const res = await window.flairx.stopGame()
      if (!mountedRef.current || activeGameIdRef.current !== startedGameId) return
      showStopResultToast(res)
    } catch (err: any) {
      if (!mountedRef.current || activeGameIdRef.current !== startedGameId) return
      toast.error('结束游戏异常', err?.message || '未知错误')
    } finally {
      stoppingGameIdsRef.current.delete(startedGameId)
      if (mountedRef.current) setStoppingGameIds(new Set(stoppingGameIdsRef.current))
    }
  }

  const handleConfirmForceStop = async () => {
    if (!activeGameId || forceStopGameIdsRef.current.has(activeGameId)) return
    const startedGameId = activeGameId
    forceStopGameIdsRef.current.add(startedGameId)
    setForceStopGameIds(new Set(forceStopGameIdsRef.current))
    try {
      const res = await window.flairx.confirmForceStopGame()
      if (!mountedRef.current || activeGameIdRef.current !== startedGameId) return
      showStopResultToast(res)
    } catch (err: any) {
      if (!mountedRef.current || activeGameIdRef.current !== startedGameId) return
      toast.error('强制结束游戏异常', err?.message || '未知错误')
    } finally {
      forceStopGameIdsRef.current.delete(startedGameId)
      if (mountedRef.current) setForceStopGameIds(new Set(forceStopGameIdsRef.current))
    }
  }

  const handleCancelStop = async () => {
    const startedGameId = activeGameIdRef.current ?? null
    if (!startedGameId) return
    try {
      const state = await window.flairx.cancelStopGame()
      if (!mountedRef.current) return
      if ((activeGameIdRef.current ?? null) !== startedGameId) return
      if (state.gameId !== startedGameId) return
      setGameRuntimeState(state)
    } catch (err: any) {
      if (!mountedRef.current) return
      if ((activeGameIdRef.current ?? null) !== startedGameId) return
      toast.error('取消结束游戏失败', err?.message || '未知错误')
    }
  }

  // 启动游戏
  const handleLaunchGame = async () => {
    if (launchingGame) return
    setLaunchingGame(true)
    try {
      toast.info('正在唤起游戏...', activeGame ? `模式: ${activeGame.launchMode || '自动'} · ${activeGame.name}` : undefined)
      const res = await window.flairx.launchGame()
      if (res && res.success) {
        if (res.message) {
          toast.toast('启动流程就绪', 'success', 6000, res.message)
        } else {
          toast.success(
            '启动指令已下发',
            activeGame ? `正在调起 ${activeGame.name}，请留意任务栏与游戏窗口` : '请留意系统任务栏与游戏窗口'
          )
        }
      } else {
        toast.error('启动游戏失败', res?.error || '未知错误')
      }
    } catch (err: any) {
      toast.error('启动异常', err?.message || '未知错误')
    } finally {
      if (mountedRef.current) setLaunchingGame(false)
    }
  }

  // 启动 XXMI 加载器
  const handleLaunchLoader = async () => {
    try {
      toast.info('正在唤起加载器...', '调起独立图形界面')
      const res = await window.flairx.launchLoader()
      if (res && res.success) {
        toast.success('加载器已调起')
      } else {
        toast.error('启动加载器失败', res?.error || '未知错误')
      }
    } catch (err: any) {
      toast.error('调起加载器异常', err?.message || '未知错误')
    }
  }

  // 触发 F10 刷新
  const handleReloadMods = async () => {
    await window.flairx.reloadModsF10()
    await scanMods()
  }

  // 更新游戏设置
  const handleSaveGameConfig = async (patch: any) => {
    if (!activeGame) return
    await window.flairx.updateGameConfig(activeGame.id, patch)
    await loadConfig()
    await scanMods()
  }

  return (
    <CloudProvider gameId={activeGameId || ''}>
      <div className="h-screen w-screen flex flex-col bg-bg text-text bg-vine-pattern font-sans antialiased overflow-hidden select-none">
      <Header
        activeTab={activeTab}
        setActiveTab={(tab) => {
          setSelectedModPath(null)
          setActiveTab(tab)
        }}
        activeGame={activeGame}
        games={config?.games || []}
        closeAction={config?.closeAction || 'minimize_to_tray'}
        closePromptRemembered={config?.closePromptRemembered ?? false}
        launchingGame={launchingGame}
        runtimeState={activeRuntimeState}
        stoppingGame={activeStoppingGame}
        onSelectGame={handleSelectGame}
        onLaunchGame={handleLaunchGame}
        onStopGame={handleStopGame}
        onLaunchLoader={handleLaunchLoader}
        onReloadMods={handleReloadMods}
      />

      <CloudRecoveryBanner />

      <div className="flex-1 flex overflow-hidden">
        {activeTab === 'mods' &&
          (selectedModPath ? (
            <ModDetailPage
              modFullPath={selectedModPath}
              activeGame={activeGame}
              onBack={handleBackToMods}
              onDeleteSuccess={handleBackToMods}
              onInstallSuccess={handleModInstalled}
              onRenamed={async (newPath: string) => {
                // 目录已改名，旧路径失效：把导航指向新路径并留在详情页，
                // 同时刷新列表数据，避免返回角色库时看到旧名字
                if (selectedModPath) migrateModPins([{ oldFullPath: selectedModPath, newFullPath: newPath, enabled: true }])
                setSelectedModPath(newPath)
                await scanMods()
              }}
              onToggleActive={handleToggleMod}
              onNavigateToMarket={(modId, searchKeyword, searchScope) => {
                setSelectedModPath(null)
                setMarketInitialCharacter(null)
                setMarketInitialModId(modId || null)
                setMarketInitialSearch(searchKeyword || '')
                setMarketInitialScope(searchKeyword ? searchScope ?? 'all' : 'all')
                setActiveTab('gamebanana')
              }}
            />
          ) : (
            <ModsPage
              modsData={modsData}
              loading={loadingMods}
              onRefresh={scanMods}
              onToggleMod={handleToggleMod}
              onSelectMod={handleOpenModDetail}
              onNavigateTab={(tab) => setActiveTab(tab)}
              onNavigateCharacterMarket={(name) => { setMarketInitialCharacter(name); setMarketInitialModId(null); setMarketInitialSearch(''); setMarketInitialScope('all'); setActiveTab('gamebanana') }}
              activeGame={activeGame}
              viewState={modsView}
              onViewStateChange={handleModsViewChange}
              updatesMap={modsUpdates}
              onUpdatesMapChange={setModsUpdates}
            />
          ))}

        {activeTab === 'gamebanana' && (
          <GameBananaPage
            activeGame={activeGame}
            onInstallSuccess={handleModInstalled}
            initialCharacterName={marketInitialCharacter}
            initialModId={marketInitialModId}
            initialSearchTerm={marketInitialSearch}
            initialSearchScope={marketInitialScope}
            onClearInitialNav={() => {
              setMarketInitialCharacter(null)
              setMarketInitialModId(null)
              setMarketInitialSearch('')
              setMarketInitialScope('all')
            }}
          />
        )}

        {activeTab === 'presets' && (
          <PresetsPage
            activeGame={activeGame}
            modsData={modsData}
            modsLoading={loadingMods}
            onRefreshMods={scanMods}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsPage
            activeGame={activeGame}
            onSaveGameConfig={handleSaveGameConfig}
            config={config}
            onSelectGame={handleSelectGame}
            onUpdateAppConfig={async (patch) => {
              await window.lz.updateAppConfig(patch)
              await loadConfig()
            }}
          />
        )}
      </div>

      {/* Full-screen Drag Overlay */}
      {isDraggingFile && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xl border-4 border-dashed border-primary m-4 rounded-card flex flex-col items-center justify-center space-y-4 pointer-events-none animate-in fade-in duration-fast shadow-2xl">
          <div className="p-6 rounded-card bg-surface text-primary border border-border shadow-xl">
            <UploadCloud className="w-14 h-14 animate-bounce stroke-[2]" />
          </div>
          <div className="text-center bg-surface/90 backdrop-blur-md px-8 py-4 rounded-card shadow-lg border border-border">
            <div className="text-xs font-mono tracking-widest text-primary uppercase font-bold mb-1">
              // MOD ARCHIVE IMPORT //
            </div>
            <h3 className="text-2xl font-bold text-text tracking-wide">
              释放以导入 MOD 压缩包
            </h3>
            <p className="text-xs text-text-muted mt-1 font-medium">
              支持 .ZIP / .7Z / .RAR 格式 · 智能识别角色与 3DMigoto 映射
            </p>
          </div>
        </div>
      )}

      {/* 正常关闭超时后的强杀二次确认：绝不静默强杀 */}
      <Modal
        isOpen={Boolean(activeGameId) && activeRuntimeState.status === 'awaiting_force_confirm'}
        onClose={handleCancelStop}
        title="强制结束游戏？"
        variant="danger"
        confirmText="强制结束游戏"
        cancelText="取消"
        loading={activeForceStopLoading}
        onConfirm={handleConfirmForceStop}
      >
        <div className="space-y-2 text-xs text-text-muted leading-relaxed">
          <p>
            {activeGame?.name ? `《${activeGame.name}》` : '游戏'}
            未响应关闭请求，可能正在保存或等待确认。
          </p>
          <p>
            强制结束会立即终止游戏进程，
            <span className="font-semibold text-danger">可能丢失未保存的游戏进度，或损坏缓存与存档</span>，
            仅建议在游戏已经卡死、无法自行退出时使用。
          </p>
          <p>建议先点击「取消」，回到游戏内手动保存并退出。</p>
        </div>
      </Modal>

      {/* 停用基底 Mod 前的依赖确认 */}
      <Modal
        isOpen={Boolean(baseModConfirm)}
        onClose={() => closeBaseModConfirm(false)}
        title="停用基底 Mod？"
        variant="danger"
        confirmText="仍然停用"
        onConfirm={() => closeBaseModConfirm(true)}
      >
        {baseModConfirm && (
          <div className="space-y-3">
            <p className="text-xs text-text-muted leading-relaxed">{baseModConfirm.description}</p>
            {baseModConfirm.dependents.length > 0 && (
              <div className="max-h-40 overflow-y-auto space-y-1.5">
                {baseModConfirm.dependents.map((dependent) => (
                  <div key={dependent.fullPath} className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate">
                      {dependent.characterName} / {dependent.modName}
                    </span>
                    <Badge variant="success" size="sm">
                      启用中
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Import Confirmation Modal */}
      {importTarget && (
        <ImportModal
          archivePath={importTarget.archivePath}
          inspection={importTarget.inspection}
          onClose={() => setImportTarget(null)}
          onSuccess={async (modPath) => {
            setImportTarget(null)
            await scanMods()
            setSelectedModPath(modPath)
          }}
        />
      )}
      </div>
    </CloudProvider>
  )
}
