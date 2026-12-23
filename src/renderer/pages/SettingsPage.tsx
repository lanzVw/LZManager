import React, { useState, useEffect, useRef } from 'react'
import {
  Settings,
  Folder,
  FileCode,
  Check,
  Save,
  Wrench,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  Sliders,
  Sparkles,
  Layers,
  Trash2,
  Zap,
  RotateCcw,
  Cpu,
  Sun,
  Moon,
  Palette,
  ArrowDownToLine,
  LogOut,
  Monitor,
  Gamepad2,
  BookOpen,
  ChevronDown,
  Info,
  Cloud
} from 'lucide-react'
import { createDefaultCloudArchiveConfig, EnvironmentStatus } from '../../core/types'
import type {
  CloudArchiveConfig,
  CloudCleanupResult,
  CloudSecretStatus,
  CloudTestConnectionResult,
  ModExclusivityMode
} from '../../core/types'
import { useTheme } from '../contexts/ThemeContext'
import { useCloud, cloudErrorOf } from '../contexts/CloudContext'
import { createLatestRequestGuard } from '../utils/latest-request'
import { settleUploadLimitInput } from '../utils/upload-limit-input'
import { canSaveCloudSecrets } from '../utils/cloud-secret-save'
import { Button } from '../components/ui/Button'
import { Card } from '../components/ui/Card'
import { HoverHint } from '../components/ui/HoverHint'
import { Input } from '../components/ui/Input'
import { Switch } from '../components/ui/Switch'
import { Badge } from '../components/ui/Badge'
import { Select } from '../components/ui/Select'
import { Modal } from '../components/ui/Modal'
import { useToast } from '../components/ui/Toast'
import { SegmentedControl, SegmentedControlItem } from '../components/ui/SegmentedControl'

import zzzLogo from '../assets/games/zzz_logo.png'
import endfieldLogo from '../assets/games/endfield_logo.png'
import wuwaLogo from '../assets/games/wuwa_logo.png'
import yihuanLogo from '../assets/games/yihuan_logo.png'
import starrailLogo from '../assets/games/starrail_logo.png'
import genshinLogo from '../assets/games/genshin_logo.png'

const GAME_LOGOS: Record<string, string> = {
  zzz: zzzLogo,
  endfield: endfieldLogo,
  'wuthering-waves': wuwaLogo,
  wuwa: wuwaLogo,
  'neverness-to-everness': yihuanLogo,
  yihuan: yihuanLogo,
  'honkai-star-rail': starrailLogo,
  starrail: starrailLogo,
  genshin: genshinLogo
}

function getGameLogo(gameId?: string): string | undefined {
  if (!gameId) return undefined
  return GAME_LOGOS[gameId.toLowerCase()]
}

interface SettingsPageProps {
  activeGame: any
  onSaveGameConfig: (patch: any) => Promise<void>
  config?: any
  onUpdateAppConfig?: (patch: any) => Promise<void>
  onSelectGame?: (gameId: string) => Promise<void>
}

// 启动模式派生默认值：与显示兜底逻辑保持同一份三元，保证「显示值 = 保存值」
const getDerivedLaunchMode = (game: any) => (game?.id === 'zzz' ? 'ZZMI' : 'VANILLA')

// 弹窗里的确认只能绑定这一份重扫结果；顶栏展示的旧扫描快照不能直接用于删除
interface OrphanCleanupConfirmation {
  gameId: string
  ignoreGraceWindow: boolean
  result: CloudCleanupResult
}

interface OrphanPlanNotice {
  tone: 'info' | 'warning' | 'error'
  text: string
}

// 孤儿包清理结果里的字节数直接给用户看，统一按 1024 进制换算
const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

export type SettingsTab = 'appearance' | 'games_paths' | 'environment' | 'about'

const SETTINGS_TABS: SegmentedControlItem<SettingsTab>[] = [
  { id: 'appearance', label: '外观与交互', icon: <Palette className="w-3.5 h-3.5" /> },
  { id: 'games_paths', label: '游戏与路径', icon: <Folder className="w-3.5 h-3.5" /> },
  { id: 'environment', label: '环境与修复', icon: <Wrench className="w-3.5 h-3.5" /> },
  { id: 'about', label: '关于', icon: <Info className="w-3.5 h-3.5" /> }
]

interface GuideItem {
  title: string
  desc: string
}

const TAB_METADATA: Record<
  SettingsTab,
  {
    title: string
    description: string
    icon: React.ReactNode
    guides: GuideItem[]
  }
> = {
  appearance: {
    title: '界面外观与窗口交互',
    description:
      '定制客户端视觉调色板与窗口生命周期行为。支持一键快速切换浅色与黑夜模式，自定义关闭行为以保持游戏内热键秒级响应。',
    icon: <Palette className="w-11 h-11 stroke-[1.25]" />,
    guides: [
      {
        title: '任务栏最小化模式',
        desc: '点击顶栏最小化按钮 (-) 时，窗口缩入任务栏，保留任务栏图标，单次点击秒级呼出。'
      },
      {
        title: '系统托盘常驻模式',
        desc: '设为最小化至托盘时，点击关闭将隐藏到屏幕右下角托盘区，持续在后台保持 Ctrl+F 悬浮窗响应。'
      },
      {
        title: '托盘右键快捷菜单',
        desc: '右键右下角托盘图标，可随时唤起游戏悬浮窗、执行 F10 热刷新 Mod、快速启动游戏或彻底退出。'
      },
      {
        title: '深色与色彩体系自适应',
        desc: '经典主题在深色模式下匹配「深青 · 墨夜」；CDS 主题在深色模式下自动匹配「黑曜 · 陶土」。'
      }
    ]
  },
  games_paths: {
    title: '游戏库与目录映射',
    description:
      '配置当前目标游戏的本体程序位置、Mods 存放目录及 3DMigoto 专属启动注入模式；管理主界面顶栏展示的游戏列表。',
    icon: <Folder className="w-11 h-11 stroke-[1.25]" />,
    guides: [
      {
        title: '游戏本体程序 (Game Executable)',
        desc: '游戏主程序的 .exe 文件。用于前台窗口感知、焦点检测以及从管理器一键开始游戏。'
      },
      {
        title: 'Mod 存放目录 (Mods Folder)',
        desc: '3DMigoto 扫描与加载 Mod 的文件夹。LZ Manager 会在此目录内创建角色子目录并管理启用状态。'
      },
      {
        title: 'XXMI 加载器 (Mod Loader)',
        desc: '配套的 XXMI Launcher.exe。用于通过专用注入环境调起游戏，确保 Mod 正常生效。'
      },
      {
        title: '启动模式区别 (Launch Mode)',
        desc: '各游戏推荐使用专属加载器模式（如 ZZMI / EFMI / WWMI / SRMI）；选择 VANILLA 原生直启将跳过 Mod 注入。'
      }
    ]
  },
  environment: {
    title: '3DMigoto 环境与修复引擎',
    description:
      'DirectX 运行库注入健康度诊断、Mod 数值持久化状态记忆桥，以及应对游戏版本更新的 Hash 修复规则引擎。',
    icon: <Wrench className="w-11 h-11 stroke-[1.25]" />,
    guides: [
      {
        title: 'DirectX 注入环境 (DLL)',
        desc: '检测游戏目录是否存在 d3d11.dll 或 dxgi.dll。若未挂载，可使用「一键自动修复/部署」自动同步。'
      },
      {
        title: 'Persist Bridge 状态记忆',
        desc: '自动持久化保存 Mod 内通过快捷键切换的衣服发型参数，下次启动游戏无需重新按键调整。'
      },
      {
        title: '鸣潮 Hash 规则引擎',
        desc: '游戏大版本更新后角色 Hash 可能会发生变动，点击「更新 Hash 规则」可拉取社区最新映射规则库。'
      },
      {
        title: '外部独立修复程序',
        desc: '支持挂接第三方修复工具 exe 或压缩包，LZ Manager 会自动校验安装并在必要时协助执行修复。'
      }
    ]
  },
  about: {
    title: '关于 LZ Manager',
    description:
      '面向 Windows 的 3DMigoto / XXMI Mod 管理器，支持绝区零、鸣潮、崩坏：星穹铁道、明日方舟：终末地与原神。',
    icon: <Info className="w-11 h-11 stroke-[1.25]" />,
    guides: []
  }
}

type UpdateNoteKind = 'feature' | 'improvement' | 'fix'

interface UpdateNote {
  kind: UpdateNoteKind
  items: string[]
}

const UPDATE_NOTES: UpdateNote[] = [
  {
    kind: 'feature',
    items: [
      '新增云端冷归档：支持标准 WebDAV 与 OpenList + 115 网盘，把 Mod 加密打包上传，本地仅保留轻量骨架以释放磁盘空间，并可随时从云端恢复。',
      '归档与恢复支持实时进度、取消、限速、失败后手动重试，以及在游戏运行时自动暂停、退出后继续。',
      '详情页与 Mod 右键菜单新增云端归档操作；删除 Mod 时可选择仅删除本地，或同时删除云端归档。'
    ]
  },
  {
    kind: 'improvement',
    items: [
      '游戏内悬浮窗会拦截对已归档 Mod 的切换并提示从主界面恢复，应用预设时跳过已归档项，并准确反馈完整生效、部分生效或失败。',
      '远端限流或暂时不可用时会按服务端建议退避重试，达到上限后给出明确原因；上传与恢复前后校验归档完整性，异常中断的目录交换可通过恢复队列重试或人工处理。'
    ]
  },
  {
    kind: 'fix',
    items: [
      '修复云端归档在收尾、准备骨架或网络建连阶段忽略暂停与取消的问题，避免后台挂起、交换已暂停的 Mod 或留下未清理的临时现场。'
    ]
  }
]

const UPDATE_NOTE_META = {
  feature: {
    label: '新功能',
    icon: Sparkles,
    iconClass: 'bg-primary/10 text-primary',
    dotClass: 'bg-primary'
  },
  improvement: {
    label: '改进',
    icon: Sliders,
    iconClass: 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400',
    dotClass: 'bg-cyan-500'
  },
  fix: {
    label: '错误修复',
    icon: CheckCircle2,
    iconClass: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    dotClass: 'bg-emerald-500'
  }
} satisfies Record<UpdateNoteKind, {
  label: string
  icon: React.ComponentType<{ className?: string }>
  iconClass: string
  dotClass: string
}>

const PERSIST_CACHE_SIZE_OPTIONS = [10, 20, 50, 100, 200]

export const SettingsPage: React.FC<SettingsPageProps> = ({
  activeGame,
  onSaveGameConfig,
  config,
  onUpdateAppConfig,
  onSelectGame
}) => {
  const toast = useToast()
  const { pausedByGame, pullManifest } = useCloud()
  const { theme, setTheme, palette, setPalette } = useTheme()
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('appearance')
  const [showGuide, setShowGuide] = useState<boolean>(false)
  const [gamePath, setGamePath] = useState(activeGame?.gamePath || '')
  const [modFolderPath, setModFolderPath] = useState(activeGame?.modFolderPath || '')
  const [modLoaderPath, setModLoaderPath] = useState(activeGame?.modLoaderPath || '')
  const [officialLauncherPath, setOfficialLauncherPath] = useState(activeGame?.officialLauncherPath || '')
  const [launchMode, setLaunchMode] = useState<string>(activeGame?.launchMode || getDerivedLaunchMode(activeGame))
  const [launchArgs, setLaunchArgs] = useState(activeGame?.launchArgs || '')
  const [saved, setSaved] = useState(false)
  const [appVersion, setAppVersion] = useState('')

  useEffect(() => {
    window.flairx
      .getAppVersion()
      .then((v) => setAppVersion(v || ''))
      .catch(() => {})
  }, [])

  // Persist Bridge 状态记忆设置
  const [persistBridgeEnabled, setPersistBridgeEnabled] = useState<boolean>(
    config?.persistBridgeEnabled ?? true
  )
  const [persistBridgeCacheSize, setPersistBridgeCacheSize] = useState<number>(
    typeof config?.persistBridgeCacheSize === 'number' ? config.persistBridgeCacheSize : 12
  )
  const [exclusivityMode, setExclusivityMode] = useState<ModExclusivityMode>(
    config?.exclusivityMode || (config?.enableOptionAExclusive === false ? 'off' : 'section')
  )
  const [clearingCache, setClearingCache] = useState<boolean>(false)
  const [clearResult, setClearResult] = useState<string | null>(null)
  const [showClearCacheModal, setShowClearCacheModal] = useState<boolean>(false)

  // 窗口与退出交互设置: 'quit' (彻底退出) | 'minimize_to_tray' (最小化到托盘)
  const [closeAction, setCloseAction] = useState<'quit' | 'minimize_to_tray'>(
    config?.closeAction || 'minimize_to_tray'
  )
  const [closePromptRemembered, setClosePromptRemembered] = useState<boolean>(
    config?.closePromptRemembered ?? false
  )
  const [appConfig, setAppConfig] = useState<any>(config)

  // 运行环境检测与一键部署状态
  const [envStatus, setEnvStatus] = useState<EnvironmentStatus | null>(null)
  const [envChecking, setEnvChecking] = useState(false)
  const [deploying, setDeploying] = useState(false)
  const [deployResult, setDeployResult] = useState<string | null>(null)

  // Mod 修复工具状态与管理
  const [fixStatus, setFixStatus] = useState<any>(null)
  const [loadingFixStatus, setLoadingFixStatus] = useState<boolean>(false)
  const [updatingRules, setUpdatingRules] = useState<boolean>(false)
  const [selectingFixer, setSelectingFixer] = useState<boolean>(false)

  // 云端冷归档：配置表单与密码状态分开管理——密码永不出主进程，渲染层只拿布尔状态
  const [cloudForm, setCloudForm] = useState<CloudArchiveConfig>(() => ({
    ...createDefaultCloudArchiveConfig(config?.cloudArchive?.deviceId || ''),
    ...(config?.cloudArchive || {})
  }))
  // 上传限速在输入期间只改字符串草稿，失焦/保存/测试时才归一为数值，避免清空或中间态被写成 0
  const [uploadLimitInput, setUploadLimitInput] = useState(() => String(cloudForm.uploadLimitKBps))
  const [cloudSecrets, setCloudSecrets] = useState<CloudSecretStatus | null>(null)
  // 状态尚未回读或回读失败时不能沿用旧值/默认放行「保存密码」
  const cloudSecretsWritable = canSaveCloudSecrets(cloudSecrets)
  const [webdavPasswordInput, setWebdavPasswordInput] = useState('')
  const [archivePasswordInput, setArchivePasswordInput] = useState('')
  const [savingCloud, setSavingCloud] = useState(false)
  const [savingSecrets, setSavingSecrets] = useState(false)
  const [testingCloud, setTestingCloud] = useState(false)
  const [cloudTestResult, setCloudTestResult] = useState<CloudTestConnectionResult | null>(null)
  const [cloudTestError, setCloudTestError] = useState<string | null>(null)
  const [showPullModal, setShowPullModal] = useState(false)
  const [pullingManifest, setPullingManifest] = useState(false)
  const [createSkeletons, setCreateSkeletons] = useState(true)
  const [pullResult, setPullResult] = useState<string | null>(null)
  const [scanningOrphans, setScanningOrphans] = useState(false)
  const [cleaningOrphans, setCleaningOrphans] = useState(false)
  const [orphanScan, setOrphanScan] = useState<CloudCleanupResult | null>(null)
  const [orphanResult, setOrphanResult] = useState<string | null>(null)
  const [showCleanupModal, setShowCleanupModal] = useState(false)
  const [ignoreGraceWindow, setIgnoreGraceWindow] = useState(false)
  const [refreshingOrphanPlan, setRefreshingOrphanPlan] = useState(false)
  const [cleanupConfirmation, setCleanupConfirmation] =
    useState<OrphanCleanupConfirmation | null>(null)
  const [orphanPlanNotice, setOrphanPlanNotice] = useState<OrphanPlanNotice | null>(null)
  const [orphanScanGuard] = useState(createLatestRequestGuard)
  const [orphanPlanGuard] = useState(createLatestRequestGuard)
  const orphanCleanupLockRef = useRef(false)
  // 扫描/重扫是异步的，响应回来时 activeGame 可能已切换；以本次渲染的游戏为准丢弃旧结果
  const activeGameIdRef = useRef<string | undefined>(activeGame?.id)
  activeGameIdRef.current = activeGame?.id

  useEffect(() => {
    orphanScanGuard.invalidate()
    orphanPlanGuard.invalidate()
    setScanningOrphans(false)
    setRefreshingOrphanPlan(false)
    setOrphanScan(null)
    setOrphanResult(null)
    setCleanupConfirmation(null)
    setOrphanPlanNotice(null)
    setShowCleanupModal(false)
    setIgnoreGraceWindow(false)
  }, [activeGame?.id, orphanScanGuard, orphanPlanGuard])

  const loadFixStatus = async () => {
    setLoadingFixStatus(true)
    try {
      const status = await window.flairx.fixGetStatus(activeGame?.id)
      if (status) setFixStatus(status)
    } catch (err) {
      console.error('Failed to get fix status:', err)
    } finally {
      setLoadingFixStatus(false)
    }
  }

  const handleUpdateRules = async () => {
    setUpdatingRules(true)
    try {
      const res = await window.flairx.fixUpdateWuwaRules()
      if (res && res.success) {
        if (res.updated) {
          toast.success('规则更新成功', `已更新至 revision ${res.revision}，包含 ${res.ruleCount} 条规则`)
        } else {
          toast.info('规则无需更新', res.message || '本地 Hash 规则已是最新版本')
        }
        await loadFixStatus()
      } else {
        toast.error('更新失败', res?.error || '无法拉取线上规则')
      }
    } catch (err: any) {
      toast.error('更新异常', err?.message || String(err))
    } finally {
      setUpdatingRules(false)
    }
  }

  const handleSelectCustomFixer = async () => {
    setSelectingFixer(true)
    try {
      const res = await window.flairx.fixSelectCustomExe(activeGame?.id)
      if (res && !res.canceled) {
        if (res.success) {
          toast.success(
            '修复程序已安装',
            `已成功配置修复程序: ${res.resolvedExePath ? res.resolvedExePath.split(/[/\\]/).pop() : '自定义程序'}`
          )
          await loadFixStatus()
        } else {
          toast.error('安装修复程序失败', res.error || '未能成功校验或安装该修复程序')
        }
      }
    } catch (err: any) {
      toast.error('选择异常', err?.message || String(err))
    } finally {
      setSelectingFixer(false)
    }
  }

  const loadEnvironmentStatus = async () => {
    setEnvChecking(true)
    try {
      const status = await window.lz.checkEnvironment()
      if (status) setEnvStatus(status)
    } catch (err) {
      console.error('Failed to check environment:', err)
    } finally {
      setEnvChecking(false)
    }
  }

  const loadAppConfig = async () => {
    try {
      const cfg = config || (await window.lz.getConfig())
      if (cfg) {
        setAppConfig(cfg)
        setExclusivityMode(cfg.exclusivityMode || (cfg.enableOptionAExclusive === false ? 'off' : 'section'))
        setPersistBridgeEnabled(cfg.persistBridgeEnabled ?? true)
        setPersistBridgeCacheSize(
          typeof cfg.persistBridgeCacheSize === 'number' ? cfg.persistBridgeCacheSize : 12
        )
        setCloseAction(cfg.closeAction || 'minimize_to_tray')
        setClosePromptRemembered(cfg.closePromptRemembered ?? false)
      }
    } catch (_) {}
  }

  useEffect(() => {
    setGamePath(activeGame?.gamePath || '')
    setModFolderPath(activeGame?.modFolderPath || '')
    setModLoaderPath(activeGame?.modLoaderPath || '')
    setOfficialLauncherPath(activeGame?.officialLauncherPath || '')
    setLaunchMode(activeGame?.launchMode || getDerivedLaunchMode(activeGame))
    setLaunchArgs(activeGame?.launchArgs || '')
    if (config) {
      setAppConfig(config)
      setExclusivityMode(config.exclusivityMode || (config.enableOptionAExclusive === false ? 'off' : 'section'))
      setClosePromptRemembered(config.closePromptRemembered ?? false)
    }
    loadEnvironmentStatus()
    loadAppConfig()
    loadFixStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGame, config])

  const handleExclusivityModeChange = async (mode: ModExclusivityMode) => {
    setExclusivityMode(mode)
    try {
      if (onUpdateAppConfig) await onUpdateAppConfig({ exclusivityMode: mode })
      else await window.lz.updateAppConfig({ exclusivityMode: mode })
    } catch (err: any) {
      setExclusivityMode(config?.exclusivityMode || 'section')
      toast.error('设置失败', err?.message || '互斥策略未能保存')
    }
  }

  // 切换单款游戏的显示/隐藏状态
  const handleToggleGameVisibility = async (targetGame: any, nextVisible: boolean) => {
    const games = appConfig?.games || config?.games || []
    const visibleGames = games.filter((g: any) => !g.hidden)

    // 防空守卫：如果当前仅剩 1 款游戏可见，且用户试图隐藏它，禁止操作
    if (!nextVisible && visibleGames.length <= 1 && !targetGame.hidden) {
      toast.warning('无法隐藏', '请至少保留一款可见游戏！')
      return
    }

    try {
      const res = await window.lz.updateGameConfig(targetGame.id, { hidden: !nextVisible })
      if (res && res.success) {
        if (res.config) {
          setAppConfig(res.config)
        } else {
          await loadAppConfig()
        }

        if (!nextVisible && activeGame?.id === targetGame.id) {
          const remainingVisible = games.filter((g: any) => g.id !== targetGame.id && !g.hidden)
          if (remainingVisible.length > 0 && onSelectGame) {
            await onSelectGame(remainingVisible[0].id)
            toast.info('已自动切换当前游戏', `原游戏已隐藏，已自动切至【${remainingVisible[0].name}】`)
          }
        } else {
          toast.success(
            '游戏显示设置已更新',
            `已${nextVisible ? '启用显示' : '隐藏'}【${targetGame.name}】`
          )
        }
      } else {
        toast.error('设置失败', res?.error || '未知错误')
      }
    } catch (err: any) {
      toast.error('设置异常', err?.message || '未知错误')
    }
  }

  const handleCloseActionChange = async (action: 'quit' | 'minimize_to_tray') => {
    setCloseAction(action)
    if (onUpdateAppConfig) {
      await onUpdateAppConfig({ closeAction: action })
    } else {
      await window.lz.updateAppConfig({ closeAction: action })
    }
    toast.success(
      '窗口设置已更新',
      action === 'quit' ? '点击右上角关闭 (✕) 将彻底退出程序并释放内存' : '点击右上角关闭 (✕) 将最小化至系统托盘'
    )
  }

  const handleTogglePersistBridge = async (val: boolean) => {
    setPersistBridgeEnabled(val)
    if (onUpdateAppConfig) {
      await onUpdateAppConfig({ persistBridgeEnabled: val })
    } else {
      await window.lz.updateAppConfig({ persistBridgeEnabled: val })
    }
  }

  const handleChangeCacheSize = async (size: number) => {
    setPersistBridgeCacheSize(size)
    if (onUpdateAppConfig) {
      await onUpdateAppConfig({ persistBridgeCacheSize: size })
    } else {
      await window.lz.updateAppConfig({ persistBridgeCacheSize: size })
    }
  }

  const handleExecuteClearPersistCache = async () => {
    setShowClearCacheModal(false)
    setClearingCache(true)
    setClearResult(null)
    try {
      const res = await window.lz.clearPersistCache()
      if (res && res.success) {
        setClearResult(`已成功清空缓存，共移除 ${res.deletedCount} 个 Mod 状态记忆文件`)
        toast.success('状态记忆已清空', `共移除 ${res.deletedCount} 个 Mod 状态记忆文件`)
      } else {
        setClearResult(`清空失败: ${res?.error || '未知错误'}`)
        toast.error('清空失败', res?.error || '未知错误')
      }
    } catch (err: any) {
      setClearResult(`清空异常: ${err.message}`)
      toast.error('清空异常', err.message)
    } finally {
      setClearingCache(false)
    }
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    await onSaveGameConfig({
      gamePath,
      modFolderPath,
      modLoaderPath,
      officialLauncherPath,
      launchMode,
      launchArgs
    })
    setSaved(true)
    await loadEnvironmentStatus()
    setTimeout(() => setSaved(false), 2000)
  }

  const handleAutoDeploy = async () => {
    setDeploying(true)
    setDeployResult(null)
    try {
      const res = await window.lz.deployEnvironment()
      if (res && res.success) {
        setDeployResult(`部署成功: ${res.message} (${res.deployedFiles.join(', ')})`)
        await loadEnvironmentStatus()
      } else {
        setDeployResult(`部署失败: ${res?.message || '未知失败'}`)
      }
    } catch (err: any) {
      setDeployResult(`部署异常: ${err.message}`)
    } finally {
      setDeploying(false)
    }
  }

  // 云端冷归档 ---------------------------------------------------------------
  const patchCloudForm = (patch: Partial<CloudArchiveConfig>) => {
    setCloudForm((prev) => ({ ...prev, ...patch }))
  }

  // 返回本次实际生效的合法数值：失焦后显示规范十进制，非法草稿恢复上一个合法值
  const commitUploadLimitInput = (): number => {
    const settled = settleUploadLimitInput(uploadLimitInput, cloudForm.uploadLimitKBps)
    setUploadLimitInput(settled.input)
    if (settled.value !== cloudForm.uploadLimitKBps) patchCloudForm({ uploadLimitKBps: settled.value })
    return settled.value
  }

  const loadCloudSecretStatus = async () => {
    try {
      const res = await window.lz.cloud.getSecretStatus()
      if (res.ok) setCloudSecrets(res.data)
      else {
        // 失败时清空旧状态：上一次的 safeStorageAvailable:true 可能已过期
        setCloudSecrets(null)
        toast.error('读取云密码状态失败', cloudErrorOf(res))
      }
    } catch (err: any) {
      setCloudSecrets(null)
      toast.error('读取云密码状态异常', err?.message || String(err))
    }
  }

  useEffect(() => {
    void loadCloudSecretStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 只依赖存量 cloudArchive 的序列化值：其他设置保存或另一窗口 config:changed 只换 config 引用、
  // 云配置的值没变时，不能把用户正在填写的表单整表重置回存量；值真变了才同步。
  // 保存后的立即回读由 handleSaveCloudConfig 负责（确认写盘结果），这里只负责对齐外部变更。
  const cloudArchiveSignature = JSON.stringify(config?.cloudArchive ?? null)
  useEffect(() => {
    // 从依赖本身还原，避免闭包读到整表 config 的旧对象（依赖触发时这里必然是最新渲染的值）
    const stored = (
      cloudArchiveSignature === 'null' ? undefined : JSON.parse(cloudArchiveSignature)
    ) as CloudArchiveConfig | undefined
    const nextCloudForm = {
      ...createDefaultCloudArchiveConfig(stored?.deviceId || ''),
      ...(stored || {})
    }
    setCloudForm(nextCloudForm)
    setUploadLimitInput(String(nextCloudForm.uploadLimitKBps))
  }, [cloudArchiveSignature])

  const handleSaveCloudConfig = async () => {
    // 点击保存/测试前浏览器通常会先触发失焦，但键盘或程序触发不保证；提交时再归一一次，
    // 让草稿与发送给主进程的数值一致，不能把空串交给清洗层悄悄丢掉后仍提示保存成功
    const uploadLimitKBps = commitUploadLimitInput()
    setSavingCloud(true)
    try {
      const patch: Partial<CloudArchiveConfig> = {
        enabled: cloudForm.enabled,
        backendProfile: cloudForm.backendProfile,
        webdavUrl: cloudForm.webdavUrl.trim(),
        remoteBasePath: cloudForm.remoteBasePath.trim(),
        username: cloudForm.username,
        uploadLimitKBps: uploadLimitKBps,
        pauseWhenGameRunning: cloudForm.pauseWhenGameRunning,
        autoSyncMetaOnChange: cloudForm.autoSyncMetaOnChange,
        compressionLevel: cloudForm.compressionLevel
      }
      if (onUpdateAppConfig) await onUpdateAppConfig({ cloudArchive: patch })
      else await window.lz.updateAppConfig({ cloudArchive: patch })
      // 主进程会丢弃非法 URL、超长字段与控制字符；必须回读确认，否则界面会显示“保存成功”的假值
      const cfg = await window.lz.getConfig()
      const stored = cfg?.cloudArchive as CloudArchiveConfig | undefined
      if (stored) {
        const nextCloudForm = { ...createDefaultCloudArchiveConfig(stored.deviceId || ''), ...stored }
        setCloudForm(nextCloudForm)
        setUploadLimitInput(String(nextCloudForm.uploadLimitKBps))
        if (stored.webdavUrl !== patch.webdavUrl) {
          toast.warning('服务器地址不合法，已保留原值', '请填写以 http:// 或 https:// 开头的完整地址')
        } else {
          toast.success('云归档设置已保存')
        }
      }
    } catch (err: any) {
      toast.error('保存云归档设置失败', err?.message || String(err))
    } finally {
      setSavingCloud(false)
    }
  }

  const handleSaveCloudSecrets = async () => {
    // 按钮已按可用性禁用；这里再拦一次，防止加载中/状态失效或非点击调用把口令送进必然失败的 IPC
    if (!cloudSecretsWritable) {
      toast.error('保存密码失败', '当前无法确认系统安全存储可用，未保存任何密码')
      return
    }
    const payload: { webdavPassword?: string; archivePassword?: string } = {}
    if (webdavPasswordInput) payload.webdavPassword = webdavPasswordInput
    if (archivePasswordInput) payload.archivePassword = archivePasswordInput
    if (!payload.webdavPassword && !payload.archivePassword) {
      toast.info('没有需要保存的密码', '两项都留空时不会改动已保存的密码')
      return
    }
    setSavingSecrets(true)
    try {
      const res = await window.lz.cloud.setSecrets(payload)
      if (!res.ok) {
        toast.error('保存密码失败', cloudErrorOf(res))
        return
      }
      setWebdavPasswordInput('')
      setArchivePasswordInput('')
      toast.success('云归档密码已保存')
      await loadCloudSecretStatus()
    } catch (err: any) {
      toast.error('保存密码异常', err?.message || String(err))
    } finally {
      setSavingSecrets(false)
    }
  }

  const handleClearCloudSecret = async (field: 'webdavPassword' | 'archivePassword') => {
    try {
      const res = await window.lz.cloud.setSecrets({ [field]: '' })
      if (!res.ok) {
        toast.error('清除密码失败', cloudErrorOf(res))
        return
      }
      toast.success(field === 'webdavPassword' ? '已清除 WebDAV 密码' : '已清除归档密码')
      await loadCloudSecretStatus()
    } catch (err: any) {
      toast.error('清除密码异常', err?.message || String(err))
    }
  }

  const handleTestCloudConnection = async () => {
    const uploadLimitKBps = commitUploadLimitInput()
    setTestingCloud(true)
    setCloudTestResult(null)
    setCloudTestError(null)
    try {
      const res = await window.lz.cloud.testConnection({
        configOverride: { ...cloudForm, uploadLimitKBps },
        tempWebdavPassword: webdavPasswordInput || undefined
      })
      if (!res.ok) {
        setCloudTestError(cloudErrorOf(res))
        toast.error('连接测试失败', cloudErrorOf(res))
        return
      }
      setCloudTestResult(res.data)
      if (res.data.ok) toast.success('连接测试通过', `延迟 ${res.data.latencyMs} ms`)
      else toast.warning('连接测试未通过', '请查看步骤明细中的失败项')
    } catch (err: any) {
      setCloudTestError(err?.message || String(err))
      toast.error('连接测试异常', err?.message || String(err))
    } finally {
      setTestingCloud(false)
    }
  }

  const handlePullManifest = async () => {
    setShowPullModal(false)
    if (!activeGame?.id) {
      toast.warning('无法拉取云端清单', '请先选择游戏')
      return
    }
    setPullingManifest(true)
    setPullResult(null)
    try {
      const res = await pullManifest({ gameId: activeGame.id, createSkeletons })
      if (!res.ok) {
        toast.error('拉取云端清单失败', cloudErrorOf(res))
        return
      }
      const { added, linked, conflicts, revision } = res.data
      const lines = [
        `本次同步：新增 ${added} 项，关联本地 ${linked} 项，冲突 ${conflicts.length} 项（远端清单 revision ${revision}）`
      ]
      if (conflicts.length > 0) {
        lines.push('', '冲突明细：')
        for (const conflict of conflicts) lines.push(`- ${conflict.modKey}：${conflict.reason}`)
      }
      setPullResult(lines.join('\n'))
      toast.success('云端清单已拉取', `新增 ${added} · 关联 ${linked} · 冲突 ${conflicts.length}`)
    } catch (err: any) {
      toast.error('拉取云端清单异常', err?.message || String(err))
    } finally {
      setPullingManifest(false)
    }
  }

  const handleScanOrphanBlobs = async () => {
    const gameId = activeGame?.id as string | undefined
    if (!gameId) {
      toast.warning('无法扫描孤儿包', '请先选择游戏')
      return
    }
    const token = orphanScanGuard.begin()
    setScanningOrphans(true)
    setOrphanScan(null)
    setOrphanResult(null)
    try {
      const res = await window.lz.cloud.cleanupOrphanBlobs({ gameId, dryRun: true })
      if (activeGameIdRef.current !== gameId || !orphanScanGuard.isCurrent(token)) return
      if (!res.ok) {
        toast.error('扫描孤儿包失败', cloudErrorOf(res))
        return
      }
      setOrphanScan(res.data)
      toast.info(
        '扫描完成',
        `发现 ${res.data.orphanCount} 个孤儿包，约 ${formatBytes(res.data.freedBytes)}`
      )
    } catch (err: any) {
      if (activeGameIdRef.current !== gameId || !orphanScanGuard.isCurrent(token)) return
      toast.error('扫描孤儿包异常', err?.message || String(err))
    } finally {
      if (activeGameIdRef.current === gameId && orphanScanGuard.isCurrent(token)) {
        setScanningOrphans(false)
      }
    }
  }

  // 弹窗每次打开、切换保护期都重扫；确认按钮只使用这份最新 planId，不复用顶栏旧快照
  const refreshOrphanPlan = async (
    gameId: string,
    graceBypass: boolean,
    notice: OrphanPlanNotice | null = null
  ) => {
    const token = orphanPlanGuard.begin()
    setRefreshingOrphanPlan(true)
    setCleanupConfirmation(null)
    setOrphanPlanNotice(notice)
    try {
      const res = await window.lz.cloud.cleanupOrphanBlobs({
        gameId,
        dryRun: true,
        ignoreGraceWindow: graceBypass
      })
      if (activeGameIdRef.current !== gameId || !orphanPlanGuard.isCurrent(token)) return
      if (!res.ok) {
        setOrphanPlanNotice({
          tone: 'error',
          text: `重新扫描失败：${cloudErrorOf(res)}。请重新选择清理条件后再试。`
        })
        return
      }
      setCleanupConfirmation({ gameId, ignoreGraceWindow: graceBypass, result: res.data })
    } catch (err: any) {
      if (activeGameIdRef.current !== gameId || !orphanPlanGuard.isCurrent(token)) return
      setOrphanPlanNotice({
        tone: 'error',
        text: `重新扫描异常：${err?.message || String(err)}`
      })
    } finally {
      if (activeGameIdRef.current === gameId && orphanPlanGuard.isCurrent(token)) {
        setRefreshingOrphanPlan(false)
      }
    }
  }

  const handleOpenCleanupModal = () => {
    const gameId = activeGame?.id as string | undefined
    if (!gameId || cleaningOrphans || refreshingOrphanPlan) return
    setIgnoreGraceWindow(false)
    setShowCleanupModal(true)
    void refreshOrphanPlan(gameId, false)
  }

  const handleCloseCleanupModal = () => {
    if (cleaningOrphans) return
    orphanPlanGuard.invalidate()
    setRefreshingOrphanPlan(false)
    setShowCleanupModal(false)
    setCleanupConfirmation(null)
    setOrphanPlanNotice(null)
    setIgnoreGraceWindow(false)
  }

  const handleIgnoreGraceWindowChange = (checked: boolean) => {
    const gameId = activeGame?.id as string | undefined
    if (!gameId || cleaningOrphans || refreshingOrphanPlan) return
    setIgnoreGraceWindow(checked)
    void refreshOrphanPlan(gameId, checked)
  }

  const handleCleanOrphanBlobs = async () => {
    const gameId = activeGame?.id as string | undefined
    const confirmation = cleanupConfirmation
    if (
      !gameId ||
      !confirmation ||
      confirmation.gameId !== gameId ||
      confirmation.ignoreGraceWindow !== ignoreGraceWindow ||
      refreshingOrphanPlan ||
      cleaningOrphans ||
      orphanCleanupLockRef.current
    ) {
      return
    }
    orphanCleanupLockRef.current = true
    setCleaningOrphans(true)
    setOrphanPlanNotice(null)
    try {
      const res = await window.lz.cloud.cleanupOrphanBlobs({
        gameId,
        dryRun: false,
        // 删除条件必须与用户刚看到的确认快照一致，不能读取之后又被切换的开关
        ignoreGraceWindow: confirmation.ignoreGraceWindow,
        expectedPlanId: confirmation.result.planId
      })
      if (!res.ok) {
        const stalePlan = 'code' in res && res.code === 'CLOUD_CLEANUP_PLAN_STALE'
        // 只有核心确认零删除时才显示“未删除任何”；已成功删掉的数量来自结构化进度，
        // 无论后续是计划失效还是网络/复核失败都必须如实告知，不能建议用户当作零删除重试
        const progress = res.data && typeof res.data === 'object'
          ? (res.data as { deletedCount?: unknown; freedBytes?: unknown })
          : null
        const removedBeforeStop =
          typeof progress?.deletedCount === 'number' &&
          Number.isFinite(progress.deletedCount) &&
          progress.deletedCount > 0
            ? progress.deletedCount
            : 0
        if (removedBeforeStop > 0) {
          if (activeGameIdRef.current !== gameId) return
          const freedBeforeStop =
            typeof progress?.freedBytes === 'number' &&
            Number.isFinite(progress.freedBytes) &&
            progress.freedBytes >= 0
              ? progress.freedBytes
              : 0
          const reason = stalePlan ? '清理期间远端清单或保护状态发生变化，已停止后续删除' : `后续复核失败：${cloudErrorOf(res)}`
          toast.warning(
            stalePlan ? '清理已部分中止' : '清理中断，已部分删除',
            `已删除 ${removedBeforeStop} 个归档包，其余未继续删除；请核对重新扫描的数量`
          )
          await refreshOrphanPlan(gameId, confirmation.ignoreGraceWindow, {
            tone: 'warning',
            text: `${reason}。本次已删除 ${removedBeforeStop} 个归档包（释放 ${formatBytes(freedBeforeStop)}），其余候选未继续处理；已按当前条件重新扫描，请核对最新列表后再决定是否继续。`
          })
          return
        }
        if (stalePlan) {
          if (activeGameIdRef.current !== gameId) return
          toast.warning('清理清单已变化', '已取消本次删除，请核对重新扫描的数量后再确认')
          await refreshOrphanPlan(gameId, confirmation.ignoreGraceWindow, {
            tone: 'warning',
            text: '远端孤儿包列表在清理前发生变化，本次未删除任何归档包；已按当前条件重新扫描，请核对最新数量后再次确认。'
          })
          return
        }
        toast.error('清理孤儿包失败', cloudErrorOf(res))
        return
      }
      const data = res.data
      const failed = data.errors.length > 0 ? `，${data.errors.length} 项失败` : ''
      if (activeGameIdRef.current === gameId) {
        setOrphanResult(
          `已删除 ${data.deletedCount} 个孤儿包，释放 ${formatBytes(data.freedBytes)}${failed}` +
            (data.errors.length > 0 ? `\n${data.errors.join('\n')}` : '')
        )
        setOrphanScan(data)
        setCleanupConfirmation(null)
        setOrphanPlanNotice(null)
        setIgnoreGraceWindow(false)
        setShowCleanupModal(false)
      }
      toast.success(
        '孤儿包清理完成',
        `删除 ${data.deletedCount} 个 · 释放 ${formatBytes(data.freedBytes)}${failed}`
      )
    } catch (err: any) {
      toast.error('清理孤儿包异常', err?.message || String(err))
    } finally {
      orphanCleanupLockRef.current = false
      setCleaningOrphans(false)
    }
  }

  const allGames = appConfig?.games || config?.games || []
  const activeMeta = TAB_METADATA[settingsTab]
  const cleanupConfirmationReady = Boolean(
    cleanupConfirmation &&
      activeGame?.id &&
      cleanupConfirmation.gameId === activeGame.id &&
      cleanupConfirmation.ignoreGraceWindow === ignoreGraceWindow
  )

  return (
    <div className="flex-1 flex flex-col overflow-y-auto p-6 space-y-6 select-none bg-surface/40">
      <div className="max-w-3xl mx-auto w-full space-y-6">
        {/* Header */}
        <div>
          <h2 className="text-lg font-semibold text-text flex items-center space-x-2.5 tracking-tight">
            <Settings className="w-5 h-5 text-primary align-neg-125" />
            <span>系统与环境设置 · {activeGame?.name}</span>
          </h2>
        </div>

        {/* 顶部主 Tab 栏 */}
        <div className="no-drag">
          <SegmentedControl
            items={SETTINGS_TABS}
            value={settingsTab}
            onChange={(val) => setSettingsTab(val as SettingsTab)}
            size="lg"
            fullWidth
          />
        </div>

        {/* Claude 风格 Context Banner (顶部概览与可展开详细指南) */}
        <div className="relative overflow-hidden rounded-2xl border border-black/[0.06] bg-surface p-5 shadow-cds-sm transition-all duration-200 dark:border-white/[0.08]">
          <div className="relative z-10 space-y-2">
            <div className="flex items-center justify-between gap-3">
              <h3 className="min-w-0 text-base font-semibold text-text tracking-tight text-balance-native">
                <HoverHint content={activeMeta.description} focusable>
                  {activeMeta.title}
                </HoverHint>
              </h3>

              <div className="flex shrink-0 items-center gap-3">
                {/* 缩小水印尺寸并移入操作区左侧，避免负边距与单行高度导致四边裁切 */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none select-none -my-3 text-primary/[0.08] dark:text-primary/[0.11]"
                >
                  {activeMeta.icon}
                </div>

                {activeMeta.guides.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowGuide(!showGuide)}
                    className="shrink-0 inline-flex items-center space-x-1.5 rounded-lg bg-black/[0.035] px-3 py-1.5 text-xs font-medium text-text-muted transition duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] hover:bg-black/[0.055] hover:text-text active:scale-95 cursor-pointer select-none dark:bg-white/[0.045] dark:hover:bg-white/[0.07]"
                  >
                    <BookOpen className="w-3.5 h-3.5 align-neg-125 text-primary" />
                    <span>{showGuide ? '收起功能指南' : '功能指南与说明'}</span>
                    <ChevronDown
                      className={`w-3.5 h-3.5 align-neg-125 transition-transform duration-200 ${
                        showGuide ? 'rotate-180 text-primary' : ''
                      }`}
                    />
                  </button>
                )}
              </div>
            </div>

            {/* 可展开详细说明抽屉 */}
            {showGuide && (
              <div className="mt-3 grid grid-cols-1 gap-3 pt-3.5 text-xs animate-in fade-in duration-200 md:grid-cols-2">
                {activeMeta.guides.map((item, idx) => (
                  <div
                    key={idx}
                    className="space-y-1 rounded-xl bg-black/[0.025] p-3 dark:bg-white/[0.03]"
                  >
                    <div className="font-semibold text-text flex items-center space-x-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0" />
                      <span>{item.title}</span>
                    </div>
                    <p className="text-[11px] text-text-muted leading-relaxed pl-3 text-pretty-native">
                      {item.desc}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* ========== TAB 1: 外观与交互 ========== */}
        {settingsTab === 'appearance' && (
          <div className="space-y-6">
            {/* 0. 界面主题与视觉风格 */}
            <Card className="p-5 space-y-4">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 rounded-control bg-primary/10 text-primary">
              <Palette className="w-4 h-4 align-neg-125" />
            </div>
            <h3 className="text-sm font-semibold text-text">界面主题与视觉风格</h3>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
            {/* 卡片 1：经典主题 (default) */}
            <button
              type="button"
              onClick={() => setPalette('default')}
              className={`group flex cursor-pointer flex-col rounded-xl border p-3.5 text-left transition-all duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 ${
                palette === 'default'
                  ? 'border-primary/30 bg-primary/[0.045] shadow-cds-md dark:bg-primary/[0.10]'
                  : 'border-black/[0.06] bg-surface shadow-cds-sm hover:-translate-y-0.5 hover:border-black/[0.12] hover:shadow-cds-md dark:border-white/[0.08] dark:hover:border-white/[0.16]'
              }`}
            >
              {/* 微型视窗：日夜双拼预览 */}
              <div className="relative mb-3 grid h-24 w-full grid-cols-2 overflow-hidden rounded-lg border border-black/[0.04] shadow-2xs pointer-events-none select-none dark:border-white/[0.06]">
                {/* 左半边：瓷白·钴蓝 (浅色) */}
                <div className="bg-[#F4F7FC] p-2 flex flex-col justify-between border-r border-border/40">
                  <div className="flex items-center justify-between">
                    <div className="flex space-x-1">
                      <div className="w-1.5 h-1.5 rounded-full bg-[#1F4FC4]/40" />
                      <div className="w-1.5 h-1.5 rounded-full bg-[#1F4FC4]/25" />
                    </div>
                    <span className="text-[9px] font-bold text-[#1F4FC4] tracking-tight">瓷白</span>
                  </div>
                  <div className="space-y-1">
                    <div className="bg-white rounded p-1 border border-[#1F4FC4]/15 shadow-2xs">
                      <div className="w-1/2 h-1.5 rounded-full bg-[#1F4FC4]/30" />
                    </div>
                    <div className="w-7 h-2 rounded bg-[#1F4FC4] text-white flex items-center justify-center text-[7px] font-bold">
                      MOD
                    </div>
                  </div>
                </div>

                {/* 右半边：深青·墨夜 (深色) */}
                <div className="bg-[#0F1626] p-2 flex flex-col justify-between">
                  <div className="flex items-center justify-between">
                    <span className="text-[9px] font-bold text-[#5B8CFF] tracking-tight ml-auto">墨夜</span>
                    <div className="flex space-x-1 ml-1.5">
                      <div className="w-1.5 h-1.5 rounded-full bg-[#5B8CFF]/30" />
                      <div className="w-1.5 h-1.5 rounded-full bg-[#5B8CFF]/50" />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <div className="bg-[#172036] rounded p-1 border border-[#5B8CFF]/20 shadow-2xs">
                      <div className="w-1/2 h-1.5 rounded-full bg-[#5B8CFF]/40 ml-auto" />
                    </div>
                    <div className="w-7 h-2 rounded bg-[#5B8CFF] text-[#0F1626] flex items-center justify-center text-[7px] font-bold ml-auto">
                      MOD
                    </div>
                  </div>
                </div>
              </div>

              {/* 标题与激活状态 */}
              <div className="flex items-center justify-between mt-0.5">
                <div className="flex items-center space-x-2">
                  <HoverHint content="经典清爽科技风格；浅色呈现瓷白钴蓝，深色模式自动适配「深青 · 墨夜」">
                    <span className="text-xs font-semibold text-text">经典主题</span>
                  </HoverHint>
                </div>
                {palette === 'default' ? (
                  <div className="flex items-center space-x-1 text-primary text-[11px] font-semibold">
                    <CheckCircle2 className="w-3.5 h-3.5 align-neg-125" />
                    <span>已应用</span>
                  </div>
                ) : (
                  <div className="w-3.5 h-3.5 rounded-full border border-black/25 bg-transparent group-hover:border-primary/60 dark:border-white/25" />
                )}
              </div>

            </button>

            {/* 卡片 2：CDS 主题 (clay) */}
            <button
              type="button"
              onClick={() => setPalette('clay')}
              className={`group flex cursor-pointer flex-col rounded-xl border p-3.5 text-left transition-all duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 ${
                palette === 'clay'
                  ? 'border-primary/30 bg-primary/[0.045] shadow-cds-md dark:bg-primary/[0.10]'
                  : 'border-black/[0.06] bg-surface shadow-cds-sm hover:-translate-y-0.5 hover:border-black/[0.12] hover:shadow-cds-md dark:border-white/[0.08] dark:hover:border-white/[0.16]'
              }`}
            >
              {/* 微型视窗：日夜双拼预览 */}
              <div className="relative mb-3 grid h-24 w-full grid-cols-2 overflow-hidden rounded-lg border border-black/[0.04] shadow-2xs pointer-events-none select-none dark:border-white/[0.06]">
                {/* 左半边：暖纸·陶土 (浅色) */}
                <div className="bg-[#f5f5f3] p-2 flex flex-col justify-between border-r border-[#d97757]/20">
                  <div className="flex items-center justify-between">
                    <div className="flex space-x-1">
                      <div className="w-1.5 h-1.5 rounded-full bg-[#d97757]/50" />
                      <div className="w-1.5 h-1.5 rounded-full bg-[#d97757]/30" />
                    </div>
                    <span className="text-[9px] font-bold text-[#d97757] tracking-tight">暖纸</span>
                  </div>
                  <div className="space-y-1">
                    <div className="bg-[#ffffff] rounded p-1 border border-[#d97757]/15 shadow-2xs">
                      <div className="w-1/2 h-1.5 rounded-full bg-[#d97757]/35" />
                    </div>
                    <div className="w-7 h-2 rounded bg-[#d97757] text-white flex items-center justify-center text-[7px] font-bold">
                      MOD
                    </div>
                  </div>
                </div>

                {/* 右半边：黑曜·陶土 (深色) */}
                <div className="bg-[#0b0b0a] p-2 flex flex-col justify-between">
                  <div className="flex items-center justify-between">
                    <span className="text-[9px] font-bold text-[#d97757] tracking-tight ml-auto">黑曜</span>
                    <div className="flex space-x-1 ml-1.5">
                      <div className="w-1.5 h-1.5 rounded-full bg-[#d97757]/30" />
                      <div className="w-1.5 h-1.5 rounded-full bg-[#d97757]/50" />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <div className="bg-[#1a1a19] rounded p-1 border border-[#d97757]/25 shadow-2xs">
                      <div className="w-1/2 h-1.5 rounded-full bg-[#d97757]/40 ml-auto" />
                    </div>
                    <div className="w-7 h-2 rounded bg-[#d97757] text-white flex items-center justify-center text-[7px] font-bold ml-auto">
                      MOD
                    </div>
                  </div>
                </div>
              </div>

              {/* 标题与激活状态 */}
              <div className="flex items-center justify-between mt-0.5">
                <div className="flex items-center space-x-2">
                  <HoverHint content="Claude 官方纸质暖调风格；浅色呈现暖纸陶土，深色模式自动适配「黑曜 · 陶土」">
                    <span className="text-xs font-semibold text-text">CDS 主题</span>
                  </HoverHint>
                </div>
                {palette === 'clay' ? (
                  <div className="flex items-center space-x-1 text-primary text-[11px] font-semibold">
                    <CheckCircle2 className="w-3.5 h-3.5 align-neg-125" />
                    <span>已应用</span>
                  </div>
                ) : (
                  <div className="w-3.5 h-3.5 rounded-full border border-black/25 bg-transparent group-hover:border-primary/60 dark:border-white/25" />
                )}
              </div>

            </button>
          </div>
        </Card>

        <Card className="p-5 space-y-4">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 rounded-control bg-primary/10 text-primary">
              <Layers className="w-4 h-4 align-neg-125" />
            </div>
            <h3 className="text-sm font-semibold text-text">Mod 启用互斥策略</h3>
          </div>
          <Select
            value={exclusivityMode}
            onChange={(value) => handleExclusivityModeChange(value as ModExclusivityMode)}
            options={[
              { value: 'section', label: '按外观分区互斥（推荐）' },
              { value: 'character', label: '同角色整组互斥' },
              { value: 'off', label: '多选并存' }
            ]}
            className="w-full"
          />
          <p className="text-xs leading-relaxed text-text-muted">
            分区互斥允许原皮与不同付费皮肤各启用一款 Mod；同一分区内启用新 Mod 会停用旧 Mod。不同分区若共用脸部或头发 Hash，且未使用 <code>$active</code> 条件隔离，游戏内仍可能串皮。
          </p>
        </Card>

        {/* 4. 窗口关闭与任务栏交互控制 */}
        <Card className="p-5 space-y-4">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 rounded-control bg-primary/10 text-primary">
              <Sliders className="w-4 h-4 align-neg-125" />
            </div>
            <h3 className="text-sm font-semibold text-text">
              <HoverHint
                content="设为最小化至托盘时，关闭后可在任务栏右下角托盘区找到图标；右键可呼出快捷菜单。可在顶部「功能指南与说明」中查看完整说明。"
                focusable
              >
                窗口与任务栏交互控制
              </HoverHint>
            </h3>
          </div>

          <div className="space-y-4 pt-1">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {/* 选项 1: 最小化到系统托盘 (默认推荐) */}
              <button
                type="button"
                onClick={() => handleCloseActionChange('minimize_to_tray')}
                className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border p-3.5 text-left transition-all duration-[120ms] ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 ${
                  closeAction === 'minimize_to_tray'
                    ? 'border-primary/30 bg-primary/[0.08] shadow-cds-sm dark:bg-primary/[0.15]'
                    : 'border-black/[0.07] bg-black/[0.025] hover:border-black/[0.12] hover:bg-black/[0.045] dark:border-white/[0.08] dark:bg-white/[0.035] dark:hover:border-white/[0.14] dark:hover:bg-white/[0.06]'
                }`}
              >
                <div className="flex items-center space-x-3 min-w-0">
                  <div
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-colors ${
                      closeAction === 'minimize_to_tray'
                        ? 'bg-primary/12 text-primary'
                        : 'bg-black/[0.05] text-text-muted dark:bg-white/[0.07]'
                    }`}
                  >
                    <ArrowDownToLine className="w-5 h-5 align-neg-125" />
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-semibold text-text">
                    <HoverHint content="主窗口收纳至屏幕右下角托盘常驻，随时按 Ctrl+F 唤起游戏悬浮窗">
                      <span>最小化到系统托盘</span>
                    </HoverHint>
                    <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-primary/12 text-primary">
                      默认推荐
                    </span>
                  </div>
                </div>
                <div
                  className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition-colors ${
                    closeAction === 'minimize_to_tray'
                      ? 'border-transparent bg-primary'
                      : 'border-black/25 bg-transparent dark:border-white/25'
                  }`}
                >
                  {closeAction === 'minimize_to_tray' && (
                    <div className="w-1.5 h-1.5 rounded-full bg-white" />
                  )}
                </div>
              </button>

              {/* 选项 2: 彻底退出程序 */}
              <button
                type="button"
                onClick={() => handleCloseActionChange('quit')}
                className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border p-3.5 text-left transition-all duration-[120ms] ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 ${
                  closeAction === 'quit'
                    ? 'border-primary/30 bg-primary/[0.08] shadow-cds-sm dark:bg-primary/[0.15]'
                    : 'border-black/[0.07] bg-black/[0.025] hover:border-black/[0.12] hover:bg-black/[0.045] dark:border-white/[0.08] dark:bg-white/[0.035] dark:hover:border-white/[0.14] dark:hover:bg-white/[0.06]'
                }`}
              >
                <div className="flex items-center space-x-3 min-w-0">
                  <div
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-colors ${
                      closeAction === 'quit'
                        ? 'bg-primary/12 text-primary'
                        : 'bg-black/[0.05] text-text-muted dark:bg-white/[0.07]'
                    }`}
                  >
                    <LogOut className="w-5 h-5 align-neg-125" />
                  </div>
                  <div className="min-w-0 text-xs font-semibold text-text">
                    <HoverHint content="关闭所有窗口并终止后台进程，立即完全释放系统与显存占用">
                      彻底退出程序
                    </HoverHint>
                  </div>
                </div>
                <div
                  className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition-colors ${
                    closeAction === 'quit'
                      ? 'border-transparent bg-primary'
                      : 'border-black/25 bg-transparent dark:border-white/25'
                  }`}
                >
                  {closeAction === 'quit' && (
                    <div className="w-1.5 h-1.5 rounded-full bg-white" />
                  )}
                </div>
              </button>
            </div>

            {/* 记住弹窗选项复选框 */}
            <div className="flex items-center space-x-2.5 pt-1">
              <button
                type="button"
                role="checkbox"
                aria-checked={!closePromptRemembered}
                aria-label="关闭时弹出确认提示"
                onClick={async () => {
                  const next = !closePromptRemembered
                  setClosePromptRemembered(next)
                  await onUpdateAppConfig?.({ closePromptRemembered: next })
                }}
                className={`w-4 h-4 rounded-[4px] border flex items-center justify-center transition-colors cursor-pointer ${
                  !closePromptRemembered
                    ? 'bg-primary border-primary text-primary-fg shadow-cds-sm'
                    : 'border-black/25 bg-transparent hover:border-primary/60 dark:border-white/25'
                }`}
              >
                {!closePromptRemembered && <Check className="w-3 h-3 stroke-[3] align-neg-125" />}
              </button>
              <span
                className="text-xs text-text-muted hover:text-text cursor-pointer select-none text-pretty-native"
                onClick={async () => {
                  const next = !closePromptRemembered
                  setClosePromptRemembered(next)
                  await onUpdateAppConfig?.({ closePromptRemembered: next })
                }}
              >
                <HoverHint content="取消勾选后将按上述选择直接执行">
                  点击右上角关闭按钮 (✕) 时弹出确认提示
                </HoverHint>
              </span>
            </div>

          </div>
        </Card>
      </div>
    )}

        {/* ========== TAB 2: 游戏与路径 ========== */}
        {settingsTab === 'games_paths' && (
          <div className="space-y-6">
            {/* 0.5. 目标游戏显示与管理 */}
            <Card className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2.5">
              <div className="p-2 rounded-control bg-primary/10 text-primary">
                <Gamepad2 className="w-4 h-4 align-neg-125" />
              </div>
              <div className="flex items-center space-x-2">
                <h3 className="text-sm font-semibold text-text">游戏显示管理</h3>
                <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium tabular-nums-strict text-primary">
                  可见: {allGames.filter((g: any) => !g.hidden).length} / {allGames.length}
                </span>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            {allGames.map((g: any) => {
              const isVisible = !g.hidden
              const isCurrent = activeGame?.id === g.id
              const logo = getGameLogo(g.id)
              const visibleCount = allGames.filter((item: any) => !item.hidden).length
              const isLastVisible = isVisible && visibleCount <= 1

              return (
                <div
                  key={g.id}
                  className={`flex items-center justify-between rounded-control p-3 transition-all duration-fast ease-[cubic-bezier(0.16,1,0.3,1)] ${
                    isCurrent
                      ? 'bg-primary/[0.06] shadow-cds-sm dark:bg-primary/[0.12]'
                      : isVisible
                      ? 'bg-black/[0.025] hover:bg-black/[0.045] dark:bg-white/[0.035] dark:hover:bg-white/[0.06]'
                      : 'bg-black/[0.015] opacity-60 dark:bg-white/[0.02]'
                  }`}
                >
                  <div className="flex items-center space-x-3 min-w-0">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-control bg-black/[0.04] dark:bg-white/[0.06]">
                      {logo ? (
                        <img src={logo} alt="" className="w-6 h-6 object-contain" />
                      ) : (
                        <Gamepad2 className="w-5 h-5 text-primary align-neg-125" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center space-x-1.5">
                        <span className="text-xs font-semibold text-text truncate max-w-[120px]">{g.name}</span>
                        {isCurrent && (
                          <span className="text-[9px] font-medium px-1.5 py-0.5 rounded-full bg-primary/12 text-primary leading-tight">
                            使用中
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-text-muted truncate mt-0.5">
                        {isVisible ? '前台识别与切换已启用' : '已隐藏 (不参与识别与切换)'}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center space-x-2 shrink-0 ml-2" title={isLastVisible ? '至少需保留一款可见游戏' : undefined}>
                    <Switch
                      checked={isVisible}
                      disabled={isLastVisible}
                      onChange={(checked) => handleToggleGameVisibility(g, checked)}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        </Card>

        {/* 3. 路径配置表单 */}
        <form onSubmit={handleSave} className="space-y-4">
          <Card className="p-5 space-y-4">
            <h3 className="text-sm font-semibold text-text flex items-center space-x-2">
              <Folder className="w-4 h-4 text-primary align-neg-125" />
              <HoverHint content="路径变更将在点击保存后生效并重新检测环境" focusable>
                <span>路径详细配置</span>
              </HoverHint>
            </h3>

            <div>
              <label className="block text-xs font-semibold text-text mb-1.5">
                游戏本体可执行文件路径 (Game Executable)
              </label>
              <Input
                value={gamePath}
                onChange={(e) => setGamePath(e.target.value)}
                placeholder="例如：E:\Games\ZenlessZoneZero\ZenlessZoneZero.exe"
                className="font-mono text-xs"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-text mb-1.5">
                Mod 目录路径 (Mods Folder)
              </label>
              <Input
                value={modFolderPath}
                onChange={(e) => setModFolderPath(e.target.value)}
                placeholder="例如：F:\XXMI\ZZMI\Mods"
                className="font-mono text-xs"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-text mb-1.5">
                XXMI / 3DMigoto 加载器路径 (Mod Loader)
              </label>
              <Input
                value={modLoaderPath}
                onChange={(e) => setModLoaderPath(e.target.value)}
                placeholder="例如：F:\XXMI\Resources\Bin\XXMI Launcher.exe"
                className="font-mono text-xs"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-text mb-1.5">
                官方启动器路径 (Official Launcher)
              </label>
              <Input
                value={officialLauncherPath}
                onChange={(e) => setOfficialLauncherPath(e.target.value)}
                placeholder="例如：E:\Hypergryph Launcher\Launcher.exe（留空将自动从游戏路径推导）"
                className="font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div>
                <label className="block text-xs font-semibold text-text mb-1.5">
                  游戏启动调起模式 (Launch Mode)
                </label>
                <Select
                  value={launchMode || getDerivedLaunchMode(activeGame)}
                  onChange={(val) => setLaunchMode(String(val))}
                  options={(() => {
                    const defaultMode = activeGame?.id === 'zzz' ? 'ZZMI' : activeGame?.id === 'endfield' ? 'EFMI' : activeGame?.id === 'wuthering-waves' ? 'WWMI' : activeGame?.id === 'honkai-star-rail' ? 'SRMI' : 'XXMI'
                    const supported: string[] = activeGame?.supportedLaunchModes || [defaultMode]
                    const all = Array.from(new Set([...supported, 'VANILLA']))
                    return all.map((m) => {
                      let label = m
                      if (m === 'ZZMI') label = 'ZZMI 加载器模式 (绝区零推荐 · 自动注入 Mod)'
                      else if (m === 'EFMI') label = 'EFMI 加载器模式 (终末地推荐 · 自动注入 Mod)'
                      else if (m === 'EFMI_OFFICIAL') label = 'EFMI 官方启动器联动模式 (终末地 1.6+ 推荐 · 先挂起注入再调起官方启动器)'
                      else if (m === 'WWMI') label = 'WWMI 加载器模式 (鸣潮推荐 · 自动注入 Mod)'
                      else if (m === 'SRMI') label = 'SRMI 加载器模式 (星铁推荐 · 自动注入 Mod)'
                      else if (m === 'NEMI') label = 'NEMI 加载器模式 (异环专属)'
                      else if (m === 'XXMI') label = 'XXMI 通用加载器模式'
                      else if (m === 'VANILLA') label = 'VANILLA 原生直启 (原版游戏，不注入 Mod)'
                      return { value: m, label }
                    })
                  })()}
                  className="w-full"
                  popupClassName="w-full"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-text mb-1.5">
                  附加命令行参数 (可选)
                </label>
                <Input
                  value={launchArgs}
                  onChange={(e) => setLaunchArgs(e.target.value)}
                  placeholder="例如：-screen-fullscreen 1"
                  className="font-mono text-xs"
                />
              </div>
            </div>
          </Card>

          <div className="flex items-center justify-end pt-1">
            <Button
              type="submit"
              variant={saved ? 'secondary' : 'primary'}
              size="md"
              icon={saved ? <Check className="w-4 h-4 stroke-[2.5]" /> : <Save className="w-4 h-4" />}
            >
              {saved ? '已保存设置！' : '保存路径与配置'}
            </Button>
          </div>
        </form>
      </div>
    )}

        {/* ========== TAB 3: 环境与修复 ========== */}
        {settingsTab === 'environment' && (
          <div className="space-y-6">
            {/* 1. 3DMigoto / XXMI 运行环境诊断与一键部署 */}
            <Card className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2.5">
              <div className="p-2 rounded-control bg-primary/10 text-primary">
                <Wrench className="w-4 h-4 align-neg-125" />
              </div>
              <h3 className="text-sm font-semibold text-text">
                <HoverHint
                  content="环境缺失？一键将配套运行库及 3DMigoto 自动部署至游戏目录"
                  focusable
                >
                  3DMigoto / XXMI 运行环境健康度诊断
                </HoverHint>
              </h3>
            </div>

            <Button
              variant="secondary"
              onClick={loadEnvironmentStatus}
              disabled={envChecking}
              title="刷新环境诊断"
              className="p-2"
              icon={
                <RefreshCw
                  className={`w-3.5 h-3.5 text-primary ${envChecking ? 'animate-spin' : ''}`}
                />
              }
            />
          </div>

          {/* Diagnostic Grid */}
          {envStatus && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
              {/* Game Exe */}
              <div className="flex items-center justify-between rounded-control bg-black/[0.025] p-3.5 dark:bg-white/[0.03]">
                <div>
                  <span className="text-[10px] font-mono text-text-muted uppercase">GAME EXECUTABLE</span>
                  <div className="mt-0.5 max-w-[190px] truncate font-mono text-xs font-medium text-text">
                    {envStatus.gamePath ? envStatus.gamePath.split(/[/\\]/).pop() : '未配置'}
                  </div>
                </div>
                {envStatus.gameExeExists ? (
                  <Badge variant="primary">
                    <CheckCircle2 className="w-3 h-3 text-primary align-neg-125" />
                    <span>存在</span>
                  </Badge>
                ) : (
                  <Badge variant="danger">
                    <AlertTriangle className="w-3 h-3 text-danger align-neg-125" />
                    <span>缺失</span>
                  </Badge>
                )}
              </div>

              {/* 3DMigoto DLL */}
              <div className="flex items-center justify-between rounded-control bg-black/[0.025] p-3.5 dark:bg-white/[0.03]">
                <div>
                  <span className="text-[10px] font-mono text-text-muted uppercase">INJECTION DLL</span>
                  <div className="mt-0.5 font-mono text-xs font-medium text-text">
                    d3d11.dll / dxgi.dll
                  </div>
                </div>
                {envStatus.d3d11Exists || envStatus.dxgiExists ? (
                  <Badge variant="primary">
                    <CheckCircle2 className="w-3 h-3 text-primary align-neg-125" />
                    <span>已挂载</span>
                  </Badge>
                ) : envStatus.xxmiRuntimeExists ? (
                  <Badge variant="primary">
                    <Layers className="w-3 h-3 text-primary align-neg-125" />
                    <span>XXMI独立</span>
                  </Badge>
                ) : (
                  <Badge variant="default">
                    <AlertTriangle className="w-3 h-3 align-neg-125" />
                    <span>未挂载</span>
                  </Badge>
                )}
              </div>

              {/* XXMI Runtime */}
              <div className="flex items-center justify-between rounded-control bg-black/[0.025] p-3.5 dark:bg-white/[0.03]">
                <div>
                  <span className="text-[10px] font-mono text-text-muted uppercase">XXMI RUNTIME</span>
                  <div className="mt-0.5 max-w-[190px] truncate font-mono text-xs font-medium text-text">
                    {envStatus.xxmiRuntimePath ? envStatus.xxmiRuntimePath.split(/[/\\]/).pop() : '未检测到'}
                  </div>
                </div>
                {envStatus.xxmiRuntimeExists ? (
                  <Badge variant="primary">
                    <CheckCircle2 className="w-3 h-3 text-primary align-neg-125" />
                    <span>就绪</span>
                  </Badge>
                ) : (
                  <Badge variant="default">
                    <AlertTriangle className="w-3 h-3 align-neg-125" />
                    <span>缺失</span>
                  </Badge>
                )}
              </div>

              {/* Mods Folder Link */}
              <div className="flex items-center justify-between rounded-control bg-black/[0.025] p-3.5 dark:bg-white/[0.03]">
                <div>
                  <span className="text-[10px] font-mono text-text-muted uppercase">MODS FOLDER</span>
                  <div className="mt-0.5 font-mono text-xs font-medium text-text">
                    {envStatus.modFolderExists ? '目录可达' : '路径不可达'}
                  </div>
                </div>
                {envStatus.modFolderExists ? (
                  <Badge variant="primary">
                    <CheckCircle2 className="w-3 h-3 text-primary align-neg-125" />
                    <span>正常</span>
                  </Badge>
                ) : (
                  <Badge variant="danger">
                    <AlertTriangle className="w-3 h-3 text-danger align-neg-125" />
                    <span>无效</span>
                  </Badge>
                )}
              </div>
            </div>
          )}

          {/* Auto Deploy Action */}
          <div className="flex items-center justify-end pt-2">
            <Button
              variant="secondary"
              size="sm"
              loading={deploying}
              onClick={handleAutoDeploy}
              icon={<Zap className="w-3.5 h-3.5 text-primary" />}
            >
              一键自动修复/部署
            </Button>
          </div>

          {deployResult && (
            <div className="rounded-control bg-black/[0.025] p-3 font-mono text-xs text-primary dark:bg-white/[0.03]">
              {deployResult}
            </div>
          )}
        </Card>

        {/* 2. Persist Bridge 状态记忆引擎 */}
        <Card className="p-5 space-y-4">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 rounded-control bg-primary/10 text-primary">
              <Cpu className="w-4 h-4 align-neg-125" />
            </div>
            <h3 className="text-sm font-semibold text-text">
              <HoverHint content="如遇参数混乱，可重置清空所有 Mod 的历史状态缓存" focusable>
                Persist Bridge 状态记忆引擎
              </HoverHint>
            </h3>
          </div>

          <div className="space-y-4 pt-1">
            <div className="flex items-center justify-between rounded-control bg-black/[0.025] p-3.5 dark:bg-white/[0.03]">
              <div>
                <div className="text-xs font-medium text-text">
                  <HoverHint content="开启后将自动为包含可变变量的 Mod 挂载持久化桥接，记忆您的自定义外观">
                    启用 Persist 状态持久化记忆
                  </HoverHint>
                </div>
              </div>
              <Switch
                checked={persistBridgeEnabled}
                onChange={handleTogglePersistBridge}
              />
            </div>

            <div className="flex items-center justify-between rounded-control bg-black/[0.025] p-3.5 dark:bg-white/[0.03]">
              <div>
                <div className="text-xs font-medium text-text">
                  <HoverHint content="设定同时保留记忆的 Mod 状态数量上限，超出后自动淘汰最久未更新的记录">
                    最大缓存 Mod 状态记忆数量
                  </HoverHint>
                </div>
              </div>
              <Select
                value={persistBridgeCacheSize}
                onChange={(val) => handleChangeCacheSize(val)}
                options={[
                  // 旧版本存过 6/12/24/48，保留当前值作为临时项，避免下拉框显示成空占位
                  ...(PERSIST_CACHE_SIZE_OPTIONS.includes(persistBridgeCacheSize)
                    ? []
                    : [{ value: persistBridgeCacheSize, label: `${persistBridgeCacheSize} 款` }]),
                  ...PERSIST_CACHE_SIZE_OPTIONS.map((size) => ({ value: size, label: `${size} 款` }))
                ]}
                size="sm"
                className="w-36 font-medium"
                popupClassName="w-36"
              />
            </div>

            <div className="flex items-center justify-end pt-1">
              <Button
                variant="danger"
                size="sm"
                loading={clearingCache}
                onClick={() => setShowClearCacheModal(true)}
                icon={<Trash2 className="w-3.5 h-3.5" />}
              >
                清空状态缓存
              </Button>
            </div>

            {clearResult && (
              <div className="rounded-control bg-black/[0.025] p-3 font-mono text-xs text-primary dark:bg-white/[0.03]">
                {clearResult}
              </div>
            )}
          </div>
        </Card>

        {/* Mod 修复工具与 Hash 规则 */}
        <Card className="p-5 space-y-4">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 rounded-control bg-primary/10 text-primary">
              <Wrench className="w-4 h-4 align-neg-125" />
            </div>
            <h3 className="text-sm font-semibold text-text">
              Mod 修复工具与 Hash 规则引擎
            </h3>
          </div>

          <div className="space-y-4 pt-1">
            {/* 鸣潮内置 Hash 规则引擎状态 */}
            {(activeGame?.id === 'wuthering-waves' || activeGame?.id === 'wuwa' || fixStatus?.engine === 'builtin-wuwa') && (
              <div className="space-y-3 rounded-control bg-black/[0.025] p-4 dark:bg-white/[0.03]">
                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-2">
                    <span className="text-xs font-semibold text-text">鸣潮内置 Hash 规则引擎</span>
                    <Badge variant="primary">内置引擎</Badge>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={updatingRules}
                    onClick={handleUpdateRules}
                    icon={<RefreshCw className={`w-3.5 h-3.5 text-primary ${updatingRules ? 'animate-spin' : ''}`} />}
                  >
                    更新 Hash 规则
                  </Button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1 text-xs">
                  <div className="rounded bg-black/[0.02] p-2.5 dark:bg-white/[0.025]">
                    <div className="text-[10px] text-text-muted">规则版本 (Revision)</div>
                    <div className="mt-0.5 font-mono font-medium tabular-nums-strict text-text">
                      {fixStatus?.ruleVersion ? `v${fixStatus.ruleVersion}` : 'v3.5'}
                      <span className="ml-1 text-[11px] tabular-nums-strict text-primary">
                        (Rev {fixStatus?.ruleRevision ?? 1})
                      </span>
                    </div>
                  </div>
                  <div className="rounded bg-black/[0.02] p-2.5 dark:bg-white/[0.025]">
                    <div className="text-[10px] text-text-muted">匹配游戏版本</div>
                    <div className="mt-0.5 font-mono font-medium tabular-nums-strict text-text">
                      {fixStatus?.gameVersion || '全版本兼容'}
                    </div>
                  </div>
                  <div className="rounded bg-black/[0.02] p-2.5 dark:bg-white/[0.025]">
                    <div className="text-[10px] text-text-muted">规则与映射统计</div>
                    <div className="mt-0.5 font-mono font-medium tabular-nums-strict text-text">
                      {fixStatus?.ruleCount ?? 0} 条 / {fixStatus?.totalReplacements ?? 0} 映射
                    </div>
                  </div>
                  <div className="rounded bg-black/[0.02] p-2.5 dark:bg-white/[0.025]">
                    <div className="text-[10px] text-text-muted">数据源</div>
                    <div className="mt-0.5 font-mono font-medium text-text">
                      {fixStatus?.ruleSource === 'cache'
                        ? '在线更新缓存'
                        : fixStatus?.ruleSource === 'cache-backup'
                        ? '本地回退备份'
                        : '随包内置'}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 外部独立修复程序配置与安装 */}
            <div className="space-y-3 rounded-control bg-black/[0.025] p-4 dark:bg-white/[0.03]">
              <div className="flex items-center justify-between">
                <div>
                  <div className="flex items-center space-x-2 text-xs font-semibold text-text">
                    <HoverHint content="支持直接选取 .exe 文件、或选择包含修复工具的 zip / rar / 7z 压缩包及目录，程序将自动解包、校验并管理安装。">
                      <span>外部独立修复程序 ({activeGame?.name || '当前游戏'})</span>
                    </HoverHint>
                    {(fixStatus?.externalExePath || fixStatus?.exePath) ? (
                      <Badge variant="primary">已就绪</Badge>
                    ) : (
                      <Badge variant="default">未配置</Badge>
                    )}
                  </div>
                  <div className="text-[11px] text-text-muted mt-0.5 font-mono truncate max-w-[320px]">
                    {fixStatus?.externalExeName || fixStatus?.exeName || '未检测到可执行修复器'}
                  </div>
                </div>

                <Button
                  variant="secondary"
                  size="sm"
                  loading={selectingFixer}
                  onClick={handleSelectCustomFixer}
                  icon={<Folder className="w-3.5 h-3.5 text-primary align-neg-125" />}
                >
                  选择自定义程序
                </Button>
              </div>

              {(fixStatus?.externalExeSha256 || fixStatus?.exeSha256) && (
                <div className="flex items-center justify-between rounded bg-black/[0.02] p-2.5 font-mono text-[11px] text-text-muted dark:bg-white/[0.025]">
                  <span>SHA256 校验指纹:</span>
                  <span className="text-text select-all">
                    {fixStatus?.externalExeSha256 || fixStatus?.exeSha256}
                  </span>
                </div>
              )}

            </div>
          </div>
        </Card>

        {/* 3. 云端冷归档与远端同步 */}
        <Card className="p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center space-x-2.5">
              <div className="p-2 rounded-control bg-primary/10 text-primary">
                <Cloud className="w-4 h-4 align-neg-125" />
              </div>
              <h3 className="text-sm font-semibold text-text">
                <HoverHint
                  content="把本地 Mod 打包上传到 WebDAV / 115 网盘，释放磁盘空间后仍可随时恢复"
                  focusable
                >
                  云端冷归档与远端同步
                </HoverHint>
              </h3>
            </div>
            {pausedByGame && (
              <Badge variant="default">游戏运行中，云任务已暂停</Badge>
            )}
          </div>

          <div className="space-y-4 pt-1">
            <div className="flex items-center justify-between rounded-control bg-black/[0.025] p-3.5 dark:bg-white/[0.03]">
              <div className="text-xs font-medium text-text">
                <HoverHint content="关闭后不再上传或恢复；已上传的远端归档仍保留">
                  启用云端冷归档
                </HoverHint>
              </div>
              <Switch
                checked={cloudForm.enabled}
                onChange={(checked) => patchCloudForm({ enabled: checked })}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-text mb-1.5">
                  存储后端 (Backend Profile)
                </label>
                <Select
                  value={cloudForm.backendProfile}
                  onChange={(val) =>
                    patchCloudForm({ backendProfile: val as CloudArchiveConfig['backendProfile'] })
                  }
                  options={[
                    { value: 'standard_webdav', label: '标准 WebDAV（通用）' },
                    { value: 'openlist_115', label: 'OpenList + 115 网盘（兼容）' }
                  ]}
                  className="w-full"
                  popupClassName="w-full"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-text mb-1.5">
                  压缩级别
                </label>
                <Select
                  value={cloudForm.compressionLevel}
                  onChange={(val) =>
                    patchCloudForm({ compressionLevel: Number(val) as 0 | 1 | 3 })
                  }
                  options={[
                    { value: 0, label: '不压缩（推荐，省 CPU）' },
                    { value: 1, label: '快速压缩' },
                    { value: 3, label: '最大压缩' }
                  ]}
                  className="w-full"
                  popupClassName="w-full"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-text mb-1.5">
                WebDAV 服务器地址
              </label>
              <Input
                value={cloudForm.webdavUrl}
                onChange={(e) => patchCloudForm({ webdavUrl: e.target.value })}
                placeholder="例如：https://dav.example.com/dav 或 http://127.0.0.1:5244/dav"
                className="font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-text mb-1.5">
                  远端根路径 (Remote Base Path)
                </label>
                <Input
                  value={cloudForm.remoteBasePath}
                  onChange={(e) => patchCloudForm({ remoteBasePath: e.target.value })}
                  placeholder="/LZManagerArchive"
                  className="font-mono text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-text mb-1.5">
                  用户名
                </label>
                <Input
                  value={cloudForm.username}
                  onChange={(e) => patchCloudForm({ username: e.target.value })}
                  placeholder="WebDAV 账号"
                  className="font-mono text-xs"
                  autoComplete="username"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-text mb-1.5">
                上传限速 (KiB/s，0 = 不限速)
              </label>
              <Input
                type="number"
                min={0}
                step={256}
                value={uploadLimitInput}
                onChange={(e) => setUploadLimitInput(e.target.value)}
                onBlur={commitUploadLimitInput}
                className="w-full sm:w-56 font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="flex items-center justify-between rounded-control bg-black/[0.025] p-3.5 dark:bg-white/[0.03]">
                <div className="text-xs font-medium text-text">
                  <HoverHint content="检测到游戏进程时自动暂停上传与恢复，避免抢占读写">
                    游戏运行时暂停云任务
                  </HoverHint>
                </div>
                <Switch
                  checked={cloudForm.pauseWhenGameRunning}
                  onChange={(checked) => patchCloudForm({ pauseWhenGameRunning: checked })}
                />
              </div>

              <div className="flex items-center justify-between rounded-control bg-black/[0.025] p-3.5 dark:bg-white/[0.03]">
                <div className="text-xs font-medium text-text">
                  <HoverHint content="Mod 元数据改动后节流 10 秒批量同步到远端清单">
                    元数据变更自动同步
                  </HoverHint>
                </div>
                <Switch
                  checked={cloudForm.autoSyncMetaOnChange}
                  onChange={(checked) => patchCloudForm({ autoSyncMetaOnChange: checked })}
                />
              </div>
            </div>

            {/* 密码只走 CloudSecretStore：config.json 永远不存密码，界面也不回显 */}
            <div className="space-y-3 rounded-control bg-black/[0.025] p-4 dark:bg-white/[0.03]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-text">访问密码</span>
                <div className="flex items-center gap-2">
                  <Badge variant={cloudSecrets?.hasWebdavPassword ? 'primary' : 'default'}>
                    WebDAV 密码 {cloudSecrets ? (cloudSecrets.hasWebdavPassword ? '已设置' : '未设置') : '状态未知'}
                  </Badge>
                  <Badge variant={cloudSecrets?.hasArchivePassword ? 'primary' : 'default'}>
                    归档密码 {cloudSecrets ? (cloudSecrets.hasArchivePassword ? '已设置' : '未设置') : '状态未知'}
                  </Badge>
                </div>
              </div>

              {!cloudSecretsWritable && (
                <p className="text-[11px] leading-relaxed text-amber-600 dark:text-amber-400">
                  {cloudSecrets
                    ? '系统安全存储不可用，密码无法以加密形式落盘；请检查系统凭据服务后再保存。'
                    : '尚未读取到系统安全存储状态，暂时无法保存密码；请检查系统凭据服务后重新打开设置页。'}
                </p>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-text mb-1.5">
                    WebDAV 密码
                  </label>
                  <div className="flex items-center gap-2">
                    <Input
                      type="password"
                      value={webdavPasswordInput}
                      onChange={(e) => setWebdavPasswordInput(e.target.value)}
                      placeholder={
                        cloudSecrets
                          ? cloudSecrets.hasWebdavPassword ? '已设置，留空保持不变' : '未设置'
                          : '状态未知'
                      }
                      className="font-mono text-xs"
                      autoComplete="new-password"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!cloudSecrets?.hasWebdavPassword}
                      onClick={() => handleClearCloudSecret('webdavPassword')}
                    >
                      清除
                    </Button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-text mb-1.5">
                    归档包密码（必填）
                  </label>
                  <div className="flex items-center gap-2">
                    <Input
                      type="password"
                      value={archivePasswordInput}
                      onChange={(e) => setArchivePasswordInput(e.target.value)}
                      placeholder={
                        cloudSecrets
                          ? cloudSecrets.hasArchivePassword ? '已设置，留空保持不变' : '未设置'
                          : '状态未知'
                      }
                      className="font-mono text-xs"
                      autoComplete="new-password"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!cloudSecrets?.hasArchivePassword}
                      onClick={() => handleClearCloudSecret('archivePassword')}
                    >
                      清除
                    </Button>
                  </div>
                  <p className="mt-1.5 text-[11px] text-text-muted">
                    用于加密归档包，未设置时无法云端归档与恢复。
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-text-muted">
                  密码只写入系统安全存储，不写入 config.json，也不会回显已保存的值。
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={savingSecrets}
                  disabled={!cloudSecretsWritable}
                  onClick={handleSaveCloudSecrets}
                >
                  保存密码
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="secondary"
                size="sm"
                loading={testingCloud}
                onClick={handleTestCloudConnection}
              >
                测试连接
              </Button>
              <Button
                variant="secondary"
                size="sm"
                loading={pullingManifest}
                onClick={() => setShowPullModal(true)}
              >
                拉取云端清单
              </Button>
              <Button
                variant="secondary"
                size="sm"
                loading={scanningOrphans}
                onClick={handleScanOrphanBlobs}
              >
                扫描孤儿包
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={savingCloud}
                onClick={handleSaveCloudConfig}
                icon={<Save className="w-3.5 h-3.5" />}
              >
                保存云归档设置
              </Button>
            </div>

            {cloudTestError && (
              <div className="rounded-control bg-danger/10 p-3 text-xs text-danger">
                {cloudTestError}
              </div>
            )}

            {cloudTestResult && (
              <div className="space-y-2 rounded-control bg-black/[0.025] p-3 dark:bg-white/[0.03]">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                  <span
                    className={
                      cloudTestResult.ok
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-danger'
                    }
                  >
                    {cloudTestResult.ok ? '连接可用' : '连接不可用'}
                  </span>
                  <span className="text-text-muted">延迟 {cloudTestResult.latencyMs} ms</span>
                  <span className="text-text-muted">
                    MOVE {cloudTestResult.supportsMove ? '支持' : '不支持'}
                  </span>
                  <span className="text-text-muted">
                    Range {cloudTestResult.supportsRange ? '支持' : '不支持'}
                  </span>
                </div>
                <ul className="space-y-1 font-mono text-[11px]">
                  {cloudTestResult.steps.map((step) => (
                    <li key={step.name} className="flex items-start gap-2">
                      <span className={step.ok ? 'text-emerald-600' : 'text-danger'}>
                        {step.ok ? '✓' : '✗'}
                      </span>
                      <span className="text-text">{step.name}</span>
                      {step.detail && <span className="text-text-muted">{step.detail}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {pullResult && (
              <pre className="whitespace-pre-wrap break-all rounded-control bg-black/[0.025] p-3 font-mono text-xs text-text dark:bg-white/[0.03]">
                {pullResult}
              </pre>
            )}

            {orphanScan && (
              <div className="space-y-2 rounded-control bg-black/[0.025] p-3 dark:bg-white/[0.03]">
                <div className="text-xs leading-relaxed text-text-muted">
                  扫描 {orphanScan.scannedCount} 个远端包，其中孤儿包 {orphanScan.orphanCount} 个；
                  受 24 小时保护期跳过 {orphanScan.skippedRecentCount} 个，预计释放{' '}
                  {formatBytes(orphanScan.freedBytes)}。
                </div>
                {orphanScan.orphanCount > 0 && orphanScan.deletedCount === 0 && (
                  <Button
                    variant="danger"
                    size="sm"
                    loading={cleaningOrphans}
                    onClick={handleOpenCleanupModal}
                  >
                    清理孤儿包
                  </Button>
                )}
              </div>
            )}

            {orphanResult && (
              <pre className="whitespace-pre-wrap break-all rounded-control bg-black/[0.025] p-3 font-mono text-xs text-text dark:bg-white/[0.03]">
                {orphanResult}
              </pre>
            )}
          </div>
        </Card>
      </div>
    )}

        {/* ========== TAB 4: 关于 ========== */}
        {settingsTab === 'about' && (
          <div className="space-y-6">
            <Card className="p-5 space-y-3">
              <div className="flex items-center space-x-2.5">
                <div className="p-2 rounded-control bg-primary/10 text-primary">
                  <Info className="w-4 h-4 align-neg-125" />
                </div>
                <h3 className="text-sm font-semibold text-text">应用信息</h3>
              </div>

              <div className="flex items-center justify-between rounded bg-black/[0.025] p-2.5 text-xs dark:bg-white/[0.03]">
                <span className="text-text-muted">应用版本</span>
                <span className="font-mono font-medium tabular-nums-strict text-text select-all">
                  {appVersion ? `v${appVersion}` : '读取中...'}
                </span>
              </div>
            </Card>

            <Card className="p-5 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center space-x-2.5">
                  <div className="p-2 rounded-control bg-primary/10 text-primary">
                    <Sparkles className="w-4 h-4 align-neg-125" />
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold text-text">
                      <HoverHint content="最近完成的功能、体验与问题修复" focusable>
                        更新内容
                      </HoverHint>
                    </h3>
                  </div>
                </div>
                <Badge variant="primary" size="sm" className="tabular-nums-strict">2026-12-18</Badge>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                {UPDATE_NOTES.map((note) => {
                  const meta = UPDATE_NOTE_META[note.kind]
                  const Icon = meta.icon
                  return (
                    <section
                      key={note.kind}
                      className="space-y-3 rounded-xl bg-black/[0.025] p-3.5 dark:bg-white/[0.03]"
                    >
                      <div className="flex items-center space-x-2">
                        <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${meta.iconClass}`}>
                          <Icon className="w-3.5 h-3.5 align-neg-125" />
                        </span>
                        <h4 className="text-xs font-semibold text-text">{meta.label}</h4>
                      </div>

                      <ul className="space-y-2">
                        {note.items.map((item) => (
                          <li key={item} className="flex items-start gap-2 text-[11px] leading-relaxed text-text-muted">
                            <span className={`mt-[6px] w-1 h-1 rounded-full shrink-0 ${meta.dotClass}`} />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )
                })}
              </div>
            </Card>
          </div>
        )}
      </div>

      <Modal
        isOpen={showClearCacheModal}
        onClose={() => setShowClearCacheModal(false)}
        onConfirm={handleExecuteClearPersistCache}
        title="清空 Persist Bridge 状态缓存"
        variant="warning"
        confirmText="确认清空"
        cancelText="取消"
      >
        <p className="text-sm text-text-muted leading-relaxed text-pretty-native">
          确定要清空 Persist Bridge 缓存的状态文件吗？<br />
          清空后已停用 Mod 的历史设定记忆将被重置，再次启用时将恢复初始默认设置。
        </p>
      </Modal>

      <Modal
        isOpen={showPullModal}
        onClose={() => setShowPullModal(false)}
        onConfirm={handlePullManifest}
        title="拉取云端清单"
        variant="warning"
        confirmText="开始拉取"
        cancelText="取消"
        loading={pullingManifest}
      >
        <div className="space-y-3">
          <p className="text-sm text-text-muted leading-relaxed text-pretty-native">
            将从远端清单重建本地索引；与本地内容指纹不一致的 Mod 不会被覆盖，而是列为冲突供人工处理。
          </p>
          <div className="flex items-center gap-2 text-xs text-text">
            <Switch checked={createSkeletons} onChange={setCreateSkeletons} />
            <span>为云端已有但本地缺失的 Mod 创建骨架目录</span>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={showCleanupModal}
        onClose={handleCloseCleanupModal}
        onConfirm={handleCleanOrphanBlobs}
        title="清理远端孤儿包"
        variant={ignoreGraceWindow ? 'danger' : 'warning'}
        confirmText="确认清理"
        cancelText="取消"
        loading={cleaningOrphans}
        confirmDisabled={!cleanupConfirmationReady || refreshingOrphanPlan}
      >
        <div className="space-y-3">
          {cleanupConfirmationReady && cleanupConfirmation ? (
            <p className="text-sm text-text-muted leading-relaxed text-pretty-native">
              将删除远端没有清单引用的归档包（{cleanupConfirmation.result.orphanCount} 个，约{' '}
              {formatBytes(cleanupConfirmation.result.freedBytes)}）。删除后无法恢复。
            </p>
          ) : (
            <p className="text-sm text-text-muted leading-relaxed text-pretty-native">
              {refreshingOrphanPlan
                ? '正在按当前条件重新扫描远端归档包；确认数量前不会允许清理。'
                : '确认清单尚未就绪；请关闭后重新扫描，或重新切换保护期选项以再次扫描。'}
            </p>
          )}
          {orphanPlanNotice && (
            <p
              className={`text-xs leading-relaxed ${
                orphanPlanNotice.tone === 'error'
                  ? 'text-danger'
                  : orphanPlanNotice.tone === 'warning'
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-text-muted'
              }`}
            >
              {orphanPlanNotice.text}
            </p>
          )}
          <div className="flex items-start gap-2 text-xs text-text">
            <Switch
              checked={ignoreGraceWindow}
              onChange={handleIgnoreGraceWindowChange}
              disabled={cleaningOrphans || refreshingOrphanPlan}
              className="mt-0.5"
            />
            <span>忽略 24 小时保护期（可能把刚上传、尚未写入清单的包列为候选）</span>
          </div>
          {ignoreGraceWindow && (
            <p className="text-xs font-medium text-danger">
              已关闭保护期：清理期间本机会暂缓启动新的云任务，但无法锁住其它设备。请确认没有其它设备正在上传或归档；若发现远端清单或保护状态已变化，会停止继续删除，但此前已成功删除的归档包无法撤回。
            </p>
          )}
        </div>
      </Modal>
    </div>
  )
}
