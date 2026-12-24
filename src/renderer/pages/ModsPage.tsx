import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react'
import {
  XCircle,
  FolderOpen,
  Folder,
  Globe,
  RefreshCw,
  AlertTriangle,
  Sparkles,
  Layers,
  LayoutList,
  LayoutGrid,
  ArrowUpDown,
  Plus,
  Trash2,
  Edit2,
  ChevronLeft,
  ChevronRight,
  AlertOctagon,
  ArrowUpCircle,
  Keyboard,
  HardDrive,
  RotateCcw, Pin, Wrench, ExternalLink, CloudUpload, CloudDownload, CloudOff
} from 'lucide-react'
import { CharacterConflictReport, ModConflictSummary, AppearanceSection, ToggleModResult } from '../../core/types'
import { useTheme } from '../contexts/ThemeContext'
import { extractDominantColor, DEFAULT_PRIMARY_RGB, DEFAULT_DARK_PRIMARY_RGB } from '../utils/colorExtractor'
import { toFileUrl } from '../utils/fileUrl'
import { resolveUpdateFilter } from '../utils/modUpdateFilter'
import type { ModsUpdatesMap } from '../utils/modUpdateFilter'
import { Button } from '../components/ui/Button'
import { Input } from '../components/ui/Input'
import { SearchField } from '../components/ui/SearchField'
import { Select } from '../components/ui/Select'
import { SegmentedControl } from '../components/ui/SegmentedControl'
import { DropdownMenu } from '../components/ui/DropdownMenu'
import { Modal } from '../components/ui/Modal'
import { HoverHint } from '../components/ui/HoverHint'
import { ScrollContainer } from '../components/ui/ScrollContainer'
import { useToast } from '../components/ui/Toast'
import { MoveModModal } from '../components/MoveModModal'
import { HotkeyConflictModal } from '../components/HotkeyConflictModal'
import { StorageHealthModal } from '../components/StorageHealthModal'
import { CloudBaseModConfirmModal, CloudDeleteConfirmModal, type CloudDeleteMode } from '../components/CloudDeleteConfirmModal'
import { useCloudModActions, type CloudActionOutcome } from '../hooks/useCloudModActions'
import { useCloud } from '../contexts/CloudContext'
import { ModCard } from '../components/mods/ModCard'
import { FixResultModal } from '../components/mods/FixResultModal'
import { ContextMenu, type ContextMenuItem } from '../components/ui/ContextMenu'
import { PINNED_MODS_KEY, PINNED_CHARACTERS_KEY, readModPins, readCharacterPins, toggleModPin, toggleCharacterPin, migrateModPins, removeModPin, sortPinned } from '../utils/pinned-state'
import { buildToggleRenames } from '../utils/mods-patch'

// 列表页的视图状态：进入 Mod 详情页时本组件会被卸载，只有提升到 App 才能在返回时原样还原
export interface ModsViewState {
  selectedChar: string
  searchChar: string
  searchMod: string
  sidebarMode: 'list' | 'grid'
  charFilter: 'all' | 'hasMods' | 'equipped'
  charSort: 'default' | 'count' | 'name'
  modSort: 'status' | 'character' | 'time' | 'name' | 'default'
  selectedSectionId: string
  conflictFilterOnly: boolean
  brokenFilterOnly: boolean
  updateFilterOnly: boolean
}

export const DEFAULT_MODS_VIEW: ModsViewState = {
  selectedChar: 'all',
  searchChar: '',
  searchMod: '',
  sidebarMode: 'list',
  charFilter: 'all',
  charSort: 'default',
  modSort: 'status',
  selectedSectionId: 'all',
  conflictFilterOnly: false,
  brokenFilterOnly: false,
  updateFilterOnly: false
}

interface ModsPageProps {
  modsData: Record<string, any[]>
  loading: boolean
  onRefresh: () => void
  onToggleMod: (charName: string, modName: string, enabled: boolean) => Promise<ToggleModResult>
  onSelectMod: (modFullPath: string) => void
  onNavigateTab?: (tab: string) => void
  onNavigateCharacterMarket?: (name: string) => void
  activeGame?: any
  viewState: ModsViewState
  onViewStateChange: (patch: Partial<ModsViewState>) => void
  // 更新检查结果与视图状态同样提升到 App：本组件被卸载后结果不能丢，否则「可更新」筛选会变空
  updatesMap: ModsUpdatesMap
  onUpdatesMapChange: React.Dispatch<React.SetStateAction<ModsUpdatesMap>>
}

// 侧边栏紧凑型角色缩略头像组件 (56px 针对性优化)
const CompactCharacterAvatar: React.FC<{
  src: string | null
  name: string
  hasActive: boolean
  isSelected: boolean
  hasMods: boolean
  className?: string
}> = ({ src, name, hasActive, isSelected, hasMods, className = 'w-9 h-9' }) => {
  const [hasError, setHasError] = useState(false)

  useEffect(() => {
    setHasError(false)
  }, [src])

  return (
    <div
      className={`relative ${className} aspect-square rounded-lg overflow-hidden shrink-0 transition-all duration-fast flex items-center justify-center ${
        !hasMods && !isSelected ? 'opacity-60' : 'opacity-100'
      }`}
    >
      {src && !hasError ? (
        <img
          src={toFileUrl(src)}
          alt={name}
          className="w-full h-full object-cover object-top select-none pointer-events-none"
          loading="lazy"
          onError={() => setHasError(true)}
        />
      ) : (
        <div
          className={`w-full h-full flex items-center justify-center font-bold text-xs select-none ${
            isSelected
              ? 'bg-primary/20 text-primary'
              : hasActive
              ? 'bg-primary/10 text-primary'
              : 'bg-surface-2 text-text-muted'
          }`}
        >
          {name.slice(0, 1)}
        </div>
      )}

      {/* 已启用模组微光角标 */}
      {hasActive && (
        <span
          className="absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-emerald-500 ring-1 ring-surface shadow-xs"
          title="该角色当前已有生效的模组"
        />
      )}
    </div>
  )
}

export const ModsPage: React.FC<ModsPageProps> = ({
  modsData,
  loading,
  onRefresh,
  onToggleMod,
  onSelectMod,
  onNavigateTab,
  onNavigateCharacterMarket,
  activeGame,
  viewState,
  onViewStateChange,
  updatesMap,
  onUpdatesMapChange: setUpdatesMap
}) => {
  const { theme } = useTheme()
  // 视图状态由 App 托管：进入详情页时本组件被卸载，只有外部保存才能在返回时还原
  const {
    selectedChar,
    searchChar,
    searchMod,
    sidebarMode,
    charFilter,
    charSort,
    modSort,
    selectedSectionId,
    conflictFilterOnly,
    brokenFilterOnly,
    updateFilterOnly
  } = viewState
  const setSelectedChar = useCallback(
    (value: string) => onViewStateChange({ selectedChar: value }),
    [onViewStateChange]
  )
  const setSearchChar = useCallback(
    (value: string) => onViewStateChange({ searchChar: value }),
    [onViewStateChange]
  )
  const setSearchMod = useCallback(
    (value: string) => onViewStateChange({ searchMod: value }),
    [onViewStateChange]
  )
  const setSidebarMode = useCallback(
    (value: 'list' | 'grid') => onViewStateChange({ sidebarMode: value }),
    [onViewStateChange]
  )
  const setCharFilter = useCallback(
    (value: 'all' | 'hasMods' | 'equipped') => onViewStateChange({ charFilter: value }),
    [onViewStateChange]
  )
  const setCharSort = useCallback(
    (value: 'default' | 'count' | 'name') => onViewStateChange({ charSort: value }),
    [onViewStateChange]
  )
  const setModSort = useCallback(
    (value: 'status' | 'character' | 'time' | 'name' | 'default') =>
      onViewStateChange({ modSort: value }),
    [onViewStateChange]
  )
  const setSelectedSectionId = useCallback(
    (value: string) => onViewStateChange({ selectedSectionId: value }),
    [onViewStateChange]
  )
  const setConflictFilterOnly = useCallback(
    (value: boolean) => onViewStateChange({ conflictFilterOnly: value }),
    [onViewStateChange]
  )
  const setBrokenFilterOnly = useCallback(
    (value: boolean) => onViewStateChange({ brokenFilterOnly: value }),
    [onViewStateChange]
  )
  const setUpdateFilterOnly = useCallback(
    (value: boolean) => onViewStateChange({ updateFilterOnly: value }),
    [onViewStateChange]
  )
  const [characterAvatars, setCharacterAvatars] = useState<Record<string, string>>({})
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [conflictsMap, setConflictsMap] = useState<Record<string, CharacterConflictReport>>({})
  const [checkingUpdates, setCheckingUpdates] = useState<boolean>(false)
  const toast = useToast()
  const [pinnedMods, setPinnedMods] = useState(readModPins)
  const [pinnedCharacters, setPinnedCharacters] = useState(readCharacterPins)
  const [context, setContext] = useState<{ x: number; y: number; kind: 'mod' | 'character'; item: any } | null>(null)
  const [renameTarget, setRenameTarget] = useState<any>(null)
  const [renameName, setRenameName] = useState('')
  const [trashTarget, setTrashTarget] = useState<any>(null)
  const [cloudDeleteTarget, setCloudDeleteTarget] = useState<any>(null)
  const [remoteDeleteTarget, setRemoteDeleteTarget] = useState<any>(null)
  const [cloudActionBusy, setCloudActionBusy] = useState(false)
  const [baseModConfirmBusy, setBaseModConfirmBusy] = useState(false)
  const [fixResult, setFixResult] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const cloudActions = useCloudModActions(activeGame?.id)
  const cloudStateEvent = useCloud().lastStateEvent
  const closeContext = useCallback(() => setContext(null), [])
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (!event.key || event.key === PINNED_MODS_KEY) setPinnedMods(readModPins())
      if (!event.key || event.key === PINNED_CHARACTERS_KEY) setPinnedCharacters(readCharacterPins())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  const openContext = (event: React.MouseEvent, kind: 'mod' | 'character', item: any) => {
    event.preventDefault(); event.stopPropagation()
    setContext({ x: event.clientX, y: event.clientY, kind, item })
  }

  const [characterAccentRgb, setCharacterAccentRgb] = useState<string>(
    theme === 'dark' ? DEFAULT_DARK_PRIMARY_RGB : DEFAULT_PRIMARY_RGB
  )

  // 外观分区状态
  const [sections, setSections] = useState<AppearanceSection[]>([])
  const [isCreateSectionOpen, setIsCreateSectionOpen] = useState<boolean>(false)
  const [newSectionName, setNewSectionName] = useState<string>('')
  const [editingSection, setEditingSection] = useState<AppearanceSection | null>(null)
  const [editingName, setEditingName] = useState<string>('')
  const trackRef = useRef<HTMLDivElement>(null)

  // 并发守卫: 每次发起加载自增序号，响应返回时比对序号，过期结果直接丢弃
  const conflictSeqRef = useRef(0)
  const avatarsSeqRef = useRef(0)
  const sectionsSeqRef = useRef(0)
  const conflictDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 供 [modsData] 依赖的 effect 读取最新 selectedChar，避免闭包旧值
  const selectedCharRef = useRef(selectedChar)
  // 记录上一次的角色，用于区分「用户真的换了角色」与「组件重新挂载」
  const prevCharForSectionRef = useRef(selectedChar)

  const loadSections = async (charName: string) => {
    const seq = ++sectionsSeqRef.current
    if (!charName || charName === 'all') {
      setSections([])
      return
    }
    try {
      const list = await window.lz.getAppearanceSections(charName)
      if (seq === sectionsSeqRef.current && list && Array.isArray(list)) {
        setSections(list)
      }
    } catch (err) {
      console.error('Failed to load appearance sections:', err)
    }
  }

  useEffect(() => {
    selectedCharRef.current = selectedChar
    // 为什么比较上一次的角色：本组件在从详情页返回时会重新挂载，此 effect 会跟着跑一次，
    // 若无条件重置就会把刚恢复的外观分区冲掉，用户返回后又变成「全部分区」
    const charChanged = prevCharForSectionRef.current !== selectedChar
    prevCharForSectionRef.current = selectedChar
    if (charChanged) {
      setSelectedSectionId('all')
    }
    loadSections(selectedChar)
  }, [selectedChar, setSelectedSectionId])

  // 扫描检测所有冲突 (400ms 防抖合并密集刷新 + 序号守卫丢弃过期响应)
  const loadConflicts = () => {
    const seq = ++conflictSeqRef.current
    if (conflictDebounceRef.current) {
      clearTimeout(conflictDebounceRef.current)
    }
    conflictDebounceRef.current = setTimeout(async () => {
      try {
        const reps: any = await window.lz.detectConflicts()
        if (seq === conflictSeqRef.current && reps) setConflictsMap(reps)
      } catch (_) {}
    }, 400)
  }

  // 加载全量角色的缩略图/头像映射表 (序号守卫: 仅采纳最新一次结果)
  const loadCharacterAvatars = async () => {
    const seq = ++avatarsSeqRef.current
    try {
      const avatars = await window.lz.getCharacterAvatars?.()
      if (seq === avatarsSeqRef.current && avatars) {
        setCharacterAvatars(avatars)
      }
    } catch (err) {
      console.error('Failed to load character avatars:', err)
    }
  }

  useEffect(() => {
    loadConflicts()
    loadCharacterAvatars()
    const currentChar = selectedCharRef.current
    if (currentChar !== 'all') {
      loadSections(currentChar)
    }
  }, [modsData])

  // 卸载时清理挂起的防抖任务
  useEffect(() => {
    return () => {
      if (conflictDebounceRef.current) {
        clearTimeout(conflictDebounceRef.current)
      }
    }
  }, [])

  // 分区列表刷新后校验恢复的分区是否还存在：分区被删掉时不能让列表静默变空
  useEffect(() => {
    if (selectedSectionId === 'all' || selectedSectionId === 'base') return
    if (sections.length === 0) return
    if (!sections.some((s) => s.sectionId === selectedSectionId)) {
      setSelectedSectionId('all')
    }
  }, [sections, selectedSectionId, setSelectedSectionId])

  const baseSection = useMemo(() => {
    return sections.find((s) => s.sectionId === 'base') || null
  }, [sections])

  const selectedSection = useMemo(() => {
    if (selectedSectionId === 'all') return null
    if (selectedSectionId === 'base') return baseSection
    return sections.find((s) => s.sectionId === selectedSectionId) || null
  }, [sections, selectedSectionId, baseSection])

  const emptyStateCover = useMemo(() => {
    return selectedSection?.coverUrl || baseSection?.coverUrl || characterAvatars[selectedChar]
  }, [selectedSection, baseSection, characterAvatars, selectedChar])

  const emptyStateName = useMemo(() => {
    if (!selectedSection || selectedSection.sectionId === 'base') return selectedChar
    return `${selectedChar} · ${selectedSection.name}`
  }, [selectedSection, selectedChar])

  const officialSections = useMemo(() => {
    return sections.filter((s) => s.sectionId !== 'base' && (s.kind === 'skin' || s.official))
  }, [sections])

  const customSections = useMemo(() => {
    return sections.filter((s) => s.sectionId !== 'base' && s.kind !== 'skin' && !s.official)
  }, [sections])

  const totalCharMods = useMemo(() => {
    if (selectedChar === 'all') return 0
    return (modsData[selectedChar] || []).length
  }, [modsData, selectedChar])

  const scrollTrack = (direction: 'left' | 'right') => {
    if (trackRef.current) {
      const scrollAmount = direction === 'left' ? -260 : 260
      trackRef.current.scrollBy({ left: scrollAmount, behavior: 'smooth' })
    }
  }

  const [deletingSection, setDeletingSection] = useState<AppearanceSection | null>(null)
  const [isDeleting, setIsDeleting] = useState<boolean>(false)
  const [moveTargetMod, setMoveTargetMod] = useState<any | null>(null)
  const [isHotkeyConflictOpen, setIsHotkeyConflictOpen] = useState<boolean>(false)
  const [isStorageHealthOpen, setIsStorageHealthOpen] = useState<boolean>(false)

  const handleCreateSection = async () => {
    const name = newSectionName.trim()
    if (!name || selectedChar === 'all') return
    try {
      const res = await window.lz.createAppearanceSection(selectedChar, name)
      if (res && res.success) {
        setNewSectionName('')
        setIsCreateSectionOpen(false)
        await loadSections(selectedChar)
        if (res.section) {
          setSelectedSectionId(res.section.sectionId)
        }
        toast.success(`已成功创建外观分区【${name}】`)
      } else {
        toast.error(`创建分区失败: ${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      toast.error(`创建分区失败: ${err.message}`)
    }
  }

  const handleUpdateSection = async () => {
    if (!editingSection || selectedChar === 'all') return
    const name = editingName.trim()
    if (!name || name === editingSection.name) return
    try {
      const res = await window.lz.updateAppearanceSection(selectedChar, editingSection.sectionId, name)
      if (res && res.success) {
        setEditingSection(null)
        setEditingName('')
        await loadSections(selectedChar)
        toast.success(`已重命名分区为【${name}】`)
      } else {
        toast.error(`重命名分区失败: ${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      toast.error(`重命名分区失败: ${err.message}`)
    }
  }

  const handleDeleteSection = (sec: AppearanceSection) => {
    if (selectedChar === 'all') return
    setDeletingSection(sec)
  }

  const confirmDeleteSection = async () => {
    if (!deletingSection || selectedChar === 'all') return
    setIsDeleting(true)
    try {
      const res = await window.lz.deleteAppearanceSection(selectedChar, deletingSection.sectionId)
      if (res && res.success) {
        if (selectedSectionId === deletingSection.sectionId) {
          setSelectedSectionId('all')
        }
        toast.success(`已成功删除外观分区【${deletingSection.name}】`)
        setDeletingSection(null)
        onRefresh()
        await loadSections(selectedChar)
      } else {
        toast.error(`删除分区失败: ${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      toast.error(`删除分区失败: ${err.message}`)
    } finally {
      setIsDeleting(false)
    }
  }

  const handleMoveModSection = useCallback(async (mod: any, nextSectionId: string) => {
    try {
      const res = await window.lz.setModAppearanceSection(mod.fullPath, nextSectionId)
      if (res?.success) {
        const targetSec = sections.find((s) => s.sectionId === nextSectionId)
        toast.success(`已将【${mod.name}】移动至【${targetSec?.name || '原角色'}】分区`)
        onRefresh()
        await loadSections(selectedChar)
      }
    } catch (err: any) {
      toast.error(`移动外观分区失败: ${err.message}`)
    }
  }, [sections, selectedChar, onRefresh, toast])

  // 切换角色时动态提取主色作为 --accent，若失败则平滑回退到默认 primary
  useEffect(() => {
    let cancelled = false
    const fallback = theme === 'dark' ? DEFAULT_DARK_PRIMARY_RGB : DEFAULT_PRIMARY_RGB
    const targetArt = baseSection?.coverUrl || characterAvatars[selectedChar]

    if (selectedChar === 'all' || !targetArt) {
      setCharacterAccentRgb(fallback)
      return
    }

    extractDominantColor(targetArt.replace(/^file:\/\//, ''))
      .then((rgb) => {
        if (!cancelled) {
          setCharacterAccentRgb(rgb || fallback)
        }
      })
      .catch(() => {})

    return () => {
      cancelled = true
    }
  }, [selectedChar, characterAvatars, baseSection, theme])

  const getModConflict = (charName: string, modName: string): ModConflictSummary | null => {
    const charReport = conflictsMap[charName]
    if (charReport && charReport.conflictsByMod && charReport.conflictsByMod[modName]?.hasConflict) {
      return charReport.conflictsByMod[modName]
    }
    return null
  }

  const totalConflictsCount = useMemo(() => {
    let count = 0
    for (const rep of Object.values(conflictsMap)) {
      if (rep && rep.allCollisions) {
        count += rep.allCollisions.length
      }
    }
    return count
  }, [conflictsMap])

  // 角色列表统计
  const characters = useMemo(() => {
    return Object.keys(modsData).map((name) => {
      const mods = modsData[name] || []
      const enabledCount = mods.filter((m) => m.enabled).length
      return {
        name,
        total: mods.length,
        enabled: enabledCount,
        avatarPath: characterAvatars[name] || null
      }
    })
  }, [modsData, characterAvatars])

  const charactersWithModsCount = useMemo(() => {
    return characters.filter((c) => c.total > 0).length
  }, [characters])

  const charactersEquippedCount = useMemo(() => {
    return characters.filter((c) => c.enabled > 0).length
  }, [characters])

  const filteredCharacters = useMemo(() => {
    let list = [...characters]

    // 1. 状态筛选
    if (charFilter === 'hasMods') {
      list = list.filter((c) => c.total > 0)
    } else if (charFilter === 'equipped') {
      list = list.filter((c) => c.enabled > 0)
    }

    // 2. 搜索检索
    if (searchChar) {
      const q = searchChar.toLowerCase().trim()
      list = list.filter((c) => c.name.toLowerCase().includes(q))
    }

    // 3. 排序策略
    if (charSort === 'name') {
      list.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    } else if (charSort === 'count') {
      list.sort((a, b) => {
        if (b.total !== a.total) return b.total - a.total
        return a.name.localeCompare(b.name, 'zh-Hans-CN')
      })
    } else {
      // 默认排序: 已启用 (enabled > 0) -> 已安装但未启用 (total > 0) -> 未安装 (total === 0)
      list.sort((a, b) => {
        const tierA = a.enabled > 0 ? 0 : a.total > 0 ? 1 : 2
        const tierB = b.enabled > 0 ? 0 : b.total > 0 ? 1 : 2
        if (tierA !== tierB) return tierA - tierB

        if (tierA === 0) {
          // 已启用组内：优先按已启用数量倒序，再按总模组数倒序，再按名称
          if (b.enabled !== a.enabled) return b.enabled - a.enabled
          if (b.total !== a.total) return b.total - a.total
          return a.name.localeCompare(b.name, 'zh-Hans-CN')
        }
        if (tierA === 1) {
          // 已安装但未启用组内：按总模组数倒序，再按名称
          if (b.total !== a.total) return b.total - a.total
          return a.name.localeCompare(b.name, 'zh-Hans-CN')
        }
        // 未安装组内：按中文拼音字母排序
        return a.name.localeCompare(b.name, 'zh-Hans-CN')
      })
    }

    return sortPinned(list, (c) => Boolean(pinnedCharacters[activeGame?.id]?.[c.name]))
  }, [characters, searchChar, charFilter, charSort, pinnedCharacters, activeGame?.id])

  // 可更新模组统计：只统计当前数据里仍存在的 Mod，避免已删除/改名的条目继续占计数
  const updatesCount = useMemo(() => {
    const paths = new Set<string>()
    if (selectedChar === 'all') {
      for (const mods of Object.values(modsData)) {
        for (const m of mods || []) paths.add(m.fullPath)
      }
    } else {
      for (const m of modsData[selectedChar] || []) paths.add(m.fullPath)
    }
    let count = 0
    for (const [fullPath, info] of Object.entries(updatesMap)) {
      if (info?.hasUpdate && paths.has(fullPath)) count++
    }
    return count
  }, [updatesMap, modsData, selectedChar])

  // 更新检查结果只存在内存中，而筛选标记会被 App 快照跨页面保留到重新挂载之后。
  // 结果缺失时筛选必须自动失效，否则列表会永久为空且按钮随计数归零一起消失。
  const effectiveUpdateFilterOnly = resolveUpdateFilter(updateFilterOnly, updatesCount)
  useEffect(() => {
    if (updateFilterOnly && !effectiveUpdateFilterOnly) {
      setUpdateFilterOnly(false)
    }
  }, [updateFilterOnly, effectiveUpdateFilterOnly, setUpdateFilterOnly])

  // 模组列表筛选与排序
  const displayedMods = useMemo(() => {
    let list: any[] = []
    if (selectedChar === 'all') {
      for (const [charName, mods] of Object.entries(modsData)) {
        list.push(...mods.map((m) => ({ ...m, charName })))
      }
    } else {
      const mods = modsData[selectedChar] || []
      list = mods.map((m) => ({ ...m, charName: selectedChar }))
    }

    if (searchMod) {
      const q = searchMod.toLowerCase()
      list = list.filter(
        (m) =>
          m.name.toLowerCase().includes(q) ||
          m.charName.toLowerCase().includes(q)
      )
    }

    if (conflictFilterOnly) {
      list = list.filter((m) => getModConflict(m.charName, m.name) !== null)
    }

    if (brokenFilterOnly) {
      list = list.filter((m) => Boolean(m.modBroken))
    }

    if (effectiveUpdateFilterOnly) {
      list = list.filter((m) => Boolean(updatesMap[m.fullPath]?.hasUpdate))
    }

    // 外观分区筛选 (仅在选中具体角色且不是 'all' 全部分区时过滤)
    if (selectedChar !== 'all' && selectedSectionId !== 'all') {
      if (selectedSectionId === 'base') {
        list = list.filter((m) => !m.appearanceSectionId || m.appearanceSectionId === 'base')
      } else {
        list = list.filter((m) => m.appearanceSectionId === selectedSectionId)
      }
    }

    // 模组排序策略
    if (modSort === 'status') {
      list.sort((a, b) => {
        if (b.enabled !== a.enabled) return (b.enabled ? 1 : 0) - (a.enabled ? 1 : 0)
        if (b.mtime && a.mtime && b.mtime !== a.mtime) return b.mtime - a.mtime
        return a.name.localeCompare(b.name, 'zh-Hans-CN')
      })
    } else if (modSort === 'character') {
      list.sort((a, b) => {
        const charComp = a.charName.localeCompare(b.charName, 'zh-Hans-CN')
        if (charComp !== 0) return charComp
        if (b.enabled !== a.enabled) return (b.enabled ? 1 : 0) - (a.enabled ? 1 : 0)
        return a.name.localeCompare(b.name, 'zh-Hans-CN')
      })
    } else if (modSort === 'time') {
      list.sort((a, b) => {
        const timeA = a.mtime || 0
        const timeB = b.mtime || 0
        if (timeB !== timeA) return timeB - timeA
        return a.name.localeCompare(b.name, 'zh-Hans-CN')
      })
    } else if (modSort === 'name') {
      list.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    }

    return sortPinned(list, (m) => Boolean(pinnedMods[m.fullPath]))
  }, [modsData, selectedChar, searchMod, conflictFilterOnly, brokenFilterOnly, effectiveUpdateFilterOnly, updatesMap, conflictsMap, selectedSectionId, modSort, pinnedMods])

  // 失效模组统计
  const brokenModsCount = useMemo(() => {
    let count = 0
    if (selectedChar === 'all') {
      for (const mods of Object.values(modsData)) {
        count += (mods || []).filter((m) => m.modBroken).length
      }
    } else {
      const mods = modsData[selectedChar] || []
      count = mods.filter((m) => m.modBroken).length
    }
    return count
  }, [modsData, selectedChar])

  // 已启用的失效模组统计
  const enabledBrokenModsCount = useMemo(() => {
    let count = 0
    if (selectedChar === 'all') {
      for (const mods of Object.values(modsData)) {
        count += (mods || []).filter((m) => m.modBroken && m.enabled).length
      }
    } else {
      const mods = modsData[selectedChar] || []
      count = mods.filter((m) => m.modBroken && m.enabled).length
    }
    return count
  }, [modsData, selectedChar])

  // 批量检查 GameBanana 更新
  const handleCheckAllUpdates = async () => {
    setCheckingUpdates(true)
    try {
      let targetMods: any[] = []
      if (selectedChar === 'all') {
        for (const mods of Object.values(modsData)) {
          targetMods.push(...mods)
        }
      } else {
        targetMods = modsData[selectedChar] || []
      }

      // 一次 IPC 批量读取全部元数据，替代逐个 getModDetails 的 N+1 串行请求
      const paths = targetMods.map((m) => m.fullPath)
      const batch = paths.length > 0 ? await window.lz.getModsBatchDetails(paths) : {}

      const toCheck: Array<{ fullPath: string; modId: number; lastUpdated?: any; version?: string }> = []
      for (const m of targetMods) {
        const meta = batch?.[m.fullPath]
        if (meta?.modId) {
          toCheck.push({
            fullPath: m.fullPath,
            modId: Number(meta.modId),
            lastUpdated: m.mtime || meta.lastUpdated,
            version: meta.version
          })
        }
      }

      if (toCheck.length === 0) {
        toast.info('未找到可更新的模组', '请确保模组已关联 GameBanana 市场来源')
        return
      }

      toast.info('正在检查更新...', `共 ${toCheck.length} 个模组正在比对线上版本`)
      const res = await window.lz.checkAllModsUpdates(toCheck)
      if (res) {
        setUpdatesMap((prev) => ({ ...prev, ...res }))
        const found = Object.values(res).filter((r: any) => r?.hasUpdate).length
        if (found > 0) {
          toast.success('检查更新完成！', `发现 ${found} 个模组有新版本发布！`)
        } else {
          toast.success('检查更新完成', '所检测模组已均为最新版')
        }
      }
    } catch (err: any) {
      toast.error('检查更新失败', err.message)
    } finally {
      setCheckingUpdates(false)
    }
  }

  // 一键禁用全部失效模组
  const handleDisableAllBroken = async () => {
    let brokenToDisable: Array<{ charName: string; modName: string }> = []
    if (selectedChar === 'all') {
      for (const [charName, mods] of Object.entries(modsData)) {
        for (const m of mods || []) {
          if (m.modBroken && m.enabled) {
            brokenToDisable.push({ charName, modName: m.name })
          }
        }
      }
    } else {
      for (const m of modsData[selectedChar] || []) {
        if (m.modBroken && m.enabled) {
          brokenToDisable.push({ charName: selectedChar, modName: m.name })
        }
      }
    }

    if (brokenToDisable.length === 0) return

    try {
      for (const item of brokenToDisable) {
        const mod = (modsData[item.charName] || []).find((m) => m.name === item.modName)
        const result = await onToggleMod(item.charName, item.modName, false)
        if (mod && result?.success) setPinnedMods(migrateModPins(buildToggleRenames(mod.fullPath, result, false)))
      }
      toast.success(`已停用 ${brokenToDisable.length} 个失效模组`, '已恢复为停用状态，防止进游戏报错')
    } catch (err: any) {
      toast.error('操作失败', err.message)
    }
  }

  const handleToggle = useCallback(async (charName: string, modName: string, currentState: boolean) => {
    const id = `${charName}::${modName}`
    setTogglingId(id)
    try {
      const mod = (modsData[charName] || []).find((m) => m.name === modName)
      const result = await onToggleMod(charName, modName, !currentState)
      if (mod && result?.success) setPinnedMods(migrateModPins(buildToggleRenames(mod.fullPath, result, !currentState)))
    } finally {
      setTogglingId(null)
    }
  }, [onToggleMod, modsData])

  // 以下回调经 useCallback 稳定引用，供 React.memo 的 ModCard 使用
  const handleCardSelect = useCallback((modFullPath: string) => {
    onSelectMod(modFullPath)
  }, [onSelectMod])

  const handleOpenMoveMod = useCallback((mod: any) => {
    setMoveTargetMod(mod)
  }, [])


  const totalEnabledInAll = useMemo(() => {
    let count = 0
    for (const mods of Object.values(modsData)) {
      count += (mods || []).filter((m) => m.enabled).length
    }
    return count
  }, [modsData])

  const totalModsInAll = useMemo(() => {
    return characters.reduce((acc, c) => acc + c.total, 0)
  }, [characters])


  const refreshMaintenance = () => { onRefresh(); loadConflicts() }

  // 从详情页返回（含顶部标签直接切回）时组件重新挂载，先拉一次最新扫描，保证锁定/云端等角标立即更新
  useEffect(() => {
    onRefresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 归档/恢复的终态由主进程广播，任务完成时列表里的 cloudStatus 才会变；这里只订阅一次事件，不轮询
  useEffect(() => {
    if (!cloudStateEvent || !activeGame?.id) return
    if (cloudStateEvent.gameId !== activeGame.id) return
    void onRefresh()
  }, [cloudStateEvent, activeGame?.id, onRefresh])

  const runCloudAction = async (action: () => Promise<CloudActionOutcome>, successTitle: string) => {
    const result = await action()
    if (result.ok) toast.success(successTitle)
    else toast.error('云端操作失败', result.message)
    return result
  }

  const handleCancelCloudTask = async (taskId: string) => {
    const result = await cloudActions.cancel(taskId)
    if (result.ok) toast.info('已请求取消云端任务')
    else toast.error('取消失败', result.message)
  }

  const handleCloudDeleteChoose = async (mode: CloudDeleteMode) => {
    if (!cloudDeleteTarget || cloudActionBusy) return
    const target = cloudDeleteTarget
    setCloudActionBusy(true)
    try {
      const res = await window.lz.trashMod(target.fullPath, { cloudDeleteMode: mode })
      if (res?.success) {
        setPinnedMods(removeModPin(target.fullPath))
        toast.success(mode === 'local_and_remote' ? '已删除本地与云端归档' : '已移入回收站，云端归档保留')
        setCloudDeleteTarget(null)
        refreshMaintenance()
      } else if (res?.needsCloudConfirm || res?.errorCode === 'MOD_CLOUD_DELETE_CONFIRM_REQUIRED') {
        // 已带 mode 仍被拦截说明元数据刚变过；弹窗本来就开着，保留原目标让用户重选，不再叠一层
        setCloudDeleteTarget(target)
      } else {
        toast.error('删除失败', res?.error || '未知错误')
      }
    } catch (err: any) {
      toast.error('删除失败', err?.message || String(err))
    } finally {
      setCloudActionBusy(false)
    }
  }

  // 通用删除确认不带 cloudDeleteMode 调用：列表里的 cloudStatus 可能已过期，
  // 主进程发现关联云端归档会拦下，这里改走云端二选一，避免用户不知情删掉有备份的 Mod
  const handleTrashConfirm = async () => {
    if (!trashTarget || busy) return
    const target = trashTarget
    setBusy(true)
    try {
      const r = await window.lz.trashMod(target.fullPath)
      if (r?.success) {
        setPinnedMods(removeModPin(target.fullPath))
        toast.success('已移入回收站')
        setTrashTarget(null)
        refreshMaintenance()
      } else if (r?.needsCloudConfirm || r?.errorCode === 'MOD_CLOUD_DELETE_CONFIRM_REQUIRED') {
        setTrashTarget(null)
        setCloudDeleteTarget(target)
      } else {
        toast.error('移入回收站失败', r?.error || '未知错误')
      }
    } catch (e: any) {
      toast.error('移入回收站失败', e.message)
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteRemoteArchive = async () => {
    if (!remoteDeleteTarget || cloudActionBusy) return
    const target = remoteDeleteTarget
    setCloudActionBusy(true)
    try {
      const result = await runCloudAction(
        () => cloudActions.deleteRemote(
          { characterName: target.charName, modName: target.name, cloudStatus: target.cloudStatus },
          false
        ),
        '已删除云端归档，本地文件保留'
      )
      if (result.ok) {
        setRemoteDeleteTarget(null)
        refreshMaintenance()
      }
    } finally {
      setCloudActionBusy(false)
    }
  }

  const performRename = async (restore = false) => {
    if (!renameTarget || busy) return
    const next = renameName.trim()
    if (!restore && !next) { toast.error('名称不能为空'); return }
    if (!restore && next === renameTarget.name) { setRenameTarget(null); return }
    setBusy(true)
    try {
      const result = restore ? await window.lz.restoreOriginalModName(renameTarget.fullPath) : await window.lz.renameMod(renameTarget.fullPath, next)
      if (!result?.success) { toast.error('重命名失败', result?.error || '未知错误'); return }
      if (result.newPath) setPinnedMods(migrateModPins([{ oldFullPath: renameTarget.fullPath, newFullPath: result.newPath, enabled: renameTarget.enabled }]))
      toast.success(restore ? '已恢复原名' : '重命名成功')
      setRenameTarget(null); refreshMaintenance()
    } catch (error: any) { toast.error('重命名失败', error?.message) } finally { setBusy(false) }
  }
  const contextGroups = (): ContextMenuItem[][] => {
    if (!context) return []
    const item = context.item
    if (context.kind === 'character') {
      const charPinned = Boolean(pinnedCharacters[activeGame?.id]?.[item.name])
      return [[
        {
          label: charPinned ? '取消置顶' : '置顶角色',
          icon: <Pin className={`w-3.5 h-3.5 text-primary ${charPinned ? 'fill-current' : ''}`} />,
          onSelect: () => { if (activeGame?.id) setPinnedCharacters(toggleCharacterPin(activeGame.id, item.name)) }
        },
        {
          label: '打开角色模组目录',
          icon: <FolderOpen className="w-3.5 h-3.5 text-primary" />,
          onSelect: async () => { try { const r = await window.lz.openCharacterFolder(item.name); if (!r?.success) toast.error('打开目录失败', r?.error || '目录不可用') } catch (e: any) { toast.error('打开目录失败', e.message) } }
        },
        {
          label: '去 Mod 市场查找',
          icon: <Globe className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" />,
          onSelect: () => onNavigateCharacterMarket?.(item.name)
        },
        {
          label: '停用该角色全部 Mod',
          disabled: item.enabled === 0,
          icon: <XCircle className="w-3.5 h-3.5 text-danger" />,
          onSelect: async () => {
            let ok = 0, failed = 0
            for (const mod of (modsData[item.name] || []).filter((m) => m.enabled)) {
              try { const r = await onToggleMod(item.name, mod.name, false); if (r?.success) { ok++; setPinnedMods(migrateModPins(buildToggleRenames(mod.fullPath, r, false))) } else failed++ } catch (_) { failed++ }
            }
            if (failed) toast.warning(`已停用 ${ok} 个模组`, `${failed} 个停用失败或取消`)
            else toast.success(`已停用 ${ok} 个模组`)
            refreshMaintenance()
          }
        }
      ]]
    }
    const modPinned = Boolean(pinnedMods[item.fullPath])
    const source = typeof item.sourceUrl === 'string' && /^https?:\/\/(?:www\.)?gamebanana\.com(?:[/:?#]|$)/i.test(item.sourceUrl) ? item.sourceUrl : ''
    const online: ContextMenuItem[] = []
    if (item.modId) {
      online.push({
        label: '检查此 Mod 更新',
        icon: <RefreshCw className="w-3.5 h-3.5 text-amber-500" />,
        onSelect: async () => {
          try {
            const meta = await window.lz.getModsBatchDetails([item.fullPath])
            const info = meta?.[item.fullPath]
            const result = await window.lz.checkModUpdate({ modId: item.modId, localDate: item.mtime || info?.lastUpdated, localVersion: info?.version })
            if (!result || result.success === false || result.error) { toast.error('检查更新失败', result?.error || '未取得检查结果'); return }
            setUpdatesMap((prev) => ({ ...prev, [item.fullPath]: result }))
            if (result.hasUpdate) toast.success('发现新版本', result.remoteVersion || '作者发布了更新')
            else toast.info('当前已是最新')
          } catch (e: any) { toast.error('检查更新失败', e.message) }
        }
      })
    }
    if (source || item.modId) {
      online.push({
        label: '在浏览器打开原帖',
        icon: <ExternalLink className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" />,
        onSelect: () => { void window.lz.openExternalUrl(source || `https://gamebanana.com/mods/${item.modId}`) }
      })
    }
    // 云任务进行中时禁用云动作：主进程也会以 CLOUD_MOD_BUSY 拒绝，提前禁用避免无意义失败提示
    const activeCloudTask = cloudActions.taskForMod(item.charName, item.name)
    const cloudActionDisabled = Boolean(activeCloudTask)
    const cloudTarget = {
      characterName: item.charName,
      modName: item.name,
      cloudStatus: item.cloudStatus
    }
    const cloudGroup: ContextMenuItem[] = []
    if (item.cloudStatus === 'archived') {
      cloudGroup.push({
        label: '从云端恢复',
        icon: <CloudDownload className="w-3.5 h-3.5 text-primary" />,
        disabled: cloudActionDisabled,
        onSelect: () => { void runCloudAction(() => cloudActions.restore(cloudTarget), '已开始从云端恢复') }
      })
    } else if (item.cloudStatus === 'local_synced') {
      cloudGroup.push({
        label: '重新归档',
        icon: <CloudUpload className="w-3.5 h-3.5 text-primary" />,
        disabled: cloudActionDisabled,
        onSelect: () => { void runCloudAction(() => cloudActions.archive(cloudTarget), '已开始重新归档') }
      })
    } else {
      cloudGroup.push({
        label: '云端归档',
        icon: <CloudUpload className="w-3.5 h-3.5 text-primary" />,
        disabled: cloudActionDisabled,
        onSelect: () => { void runCloudAction(() => cloudActions.archive(cloudTarget), '已开始云端归档') }
      })
    }
    if (item.cloudStatus) {
      cloudGroup.push({
        label: '删除云端归档',
        icon: <CloudOff className="w-3.5 h-3.5 text-danger" />,
        danger: true,
        disabled: cloudActionDisabled,
        onSelect: () => setRemoteDeleteTarget(item)
      })
    }
    return [[
      {
        label: modPinned ? '取消置顶' : '置顶模组',
        icon: <Pin className={`w-3.5 h-3.5 text-primary ${modPinned ? 'fill-current' : ''}`} />,
        onSelect: () => setPinnedMods(toggleModPin(item.fullPath))
      },
      {
        label: '打开模组目录',
        icon: <FolderOpen className="w-3.5 h-3.5 text-primary" />,
        onSelect: () => { void window.lz.openModFolder(item.fullPath) }
      },
      {
        label: '重命名',
        icon: <Edit2 className="w-3.5 h-3.5 text-text-muted" />,
        onSelect: () => { setRenameName(item.name); setRenameTarget(item) }
      }
    ], [
      {
        label: '执行 Mod 修复',
        disabled: !item.hasIni,
        icon: <Wrench className="w-3.5 h-3.5 text-primary" />,
        onSelect: async () => { try { const result = await window.flairx.fixRunMod({ modFullPath: item.fullPath, characterName: item.charName, modName: item.name, gameId: activeGame?.id }); setFixResult(result || { success: false, error: '未取得修复结果' }); refreshMaintenance() } catch (e: any) { toast.error('修复失败', e.message) } }
      },
      {
        label: '重置 INI',
        icon: <RotateCcw className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />,
        onSelect: async () => { try { const r = await window.flairx.resetModIni({ modFullPath: item.fullPath, characterName: item.charName, modName: item.name }); if (r?.success) { toast.success('重置完成', `已还原 ${r.restoredCount} 个 INI 文件`); refreshMaintenance() } else toast.error('重置失败', r?.error || '未知错误') } catch (e: any) { toast.error('重置失败', e.message) } }
      },
      {
        label: item.modBroken ? '取消失效标记' : '标记为失效',
        icon: <AlertOctagon className={`w-3.5 h-3.5 ${item.modBroken ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`} />,
        onSelect: async () => { try { const r = await window.lz.setModBrokenStatus(item.fullPath, !item.modBroken); if (r?.success) { toast.success(item.modBroken ? '已取消失效标记' : '已标记为失效'); refreshMaintenance() } else toast.error('操作失败') } catch (e: any) { toast.error('操作失败', e.message) } }
      }
    ], online, cloudGroup, [{
      label: '移入回收站',
      icon: <Trash2 className="w-3.5 h-3.5 text-danger" />,
      danger: true,
      onSelect: () => {
        // 云端 Mod 的本地/远端去留必须在同一个弹窗里一次决定，不能再走通用删除确认
        if (item.cloudStatus) setCloudDeleteTarget(item)
        else setTrashTarget(item)
      }
    }]]
  }

  // 外观分区卡片共享样式：柔和表面层级 + 单层发丝边，避免锐利外框
  const getSectionCardClass = (isSelected: boolean) =>
    `relative flex items-center space-x-3 px-3 py-2 rounded-card border transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] text-left cursor-pointer shrink-0 w-48 select-none ${
      isSelected
        ? 'bg-primary/[0.08] dark:bg-primary/[0.15] border-primary/30 shadow-cds-md text-primary'
        : 'bg-surface hover:bg-surface-2 border-black/[0.06] dark:border-white/[0.08] hover:border-black/[0.12] dark:hover:border-white/[0.16] shadow-cds-sm hover:shadow-cds-md text-text'
    }`

  return (
    <div className="flex-1 flex overflow-hidden relative">
      {/* 侧边栏：角色列表 (玻璃拟态仅在此局部与弹窗使用，卡片高度压缩到约 56px) */}
      <aside className="w-72 bg-surface/80 border-r border-border backdrop-blur-xl flex flex-col shrink-0 select-none z-10 shadow-xs transition-all duration-fast">
        {/* 侧边栏顶部控制器 */}
        <div className="p-3 border-b border-border space-y-2 bg-surface/40">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-text tracking-wide flex items-center space-x-1.5">
              <Layers className="w-3.5 h-3.5 text-primary align-neg-125" />
              <span>角色分类</span>
              <span className="text-[11px] font-medium text-text-muted tabular-nums-strict">
                {filteredCharacters.length === characters.length
                  ? characters.length
                  : `${filteredCharacters.length} / ${characters.length}`}
              </span>
            </span>

            {/* 列表 / 网格 视图切换 */}
            <SegmentedControl<'list' | 'grid'>
              items={[
                {
                  id: 'list',
                  icon: <LayoutList className="w-3.5 h-3.5" />,
                  hint: '图文列表模式',
                  ariaLabel: '图文列表模式'
                },
                {
                  id: 'grid',
                  icon: <LayoutGrid className="w-3.5 h-3.5" />,
                  hint: '网格头像模式',
                  ariaLabel: '网格头像模式'
                }
              ]}
              value={sidebarMode}
              onChange={setSidebarMode}
              size="xs"
              className="shrink-0"
            />
          </div>

          {/* 角色检索输入框 */}
          <SearchField
            appearance="subtle"
            value={searchChar}
            onChange={setSearchChar}
            placeholder="快速检索角色..."
            aria-label="快速检索角色"
            className="w-full"
          />

          {/* 筛选与排序条：自适应宽度轨道，保持单描边与数字稳定 */}
          <div className="flex items-center justify-between gap-1 pt-0.5">
            <SegmentedControl<'all' | 'hasMods' | 'equipped'>
              items={[
                { id: 'all', label: '全部', hint: '显示所有角色' },
                {
                  id: 'hasMods',
                  label: '已安装',
                  badge: `(${charactersWithModsCount})`,
                  hint: '仅显示已安装模组的角色'
                },
                {
                  id: 'equipped',
                  label: '已启用',
                  badge: `(${charactersEquippedCount})`,
                  hint: '仅显示当前已启用模组的角色'
                }
              ]}
              value={charFilter}
              onChange={setCharFilter}
              size="sm"
              equalWidth={false}
              className="shrink-0"
            />

            {/* 排序切换 */}
            <button
              type="button"
              onClick={() => {
                if (charSort === 'default') setCharSort('count')
                else if (charSort === 'count') setCharSort('name')
                else setCharSort('default')
              }}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm border border-border/80 bg-surface px-2 text-xs font-medium text-text-muted shadow-cds-sm transition-colors duration-[80ms] hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25 cursor-pointer"
              title="切换排序规则：默认(已启用优先) / 数量 / 名称"
            >
              <ArrowUpDown className="w-3 h-3 text-primary align-neg-125" />
              <span>
                {charSort === 'default' ? '默认' : charSort === 'count' ? '数量' : '名称'}
              </span>
            </button>
          </div>
        </div>

        {/* 角色卡片列表 (高度压缩至约 56px) */}
        <ScrollContainer className="flex-1 p-2 space-y-1">
          {/* 全部角色条目 */}
          <button
            type="button"
            onClick={() => setSelectedChar('all')}
            className={`w-full h-11 flex items-center justify-between px-2.5 rounded-control text-xs font-semibold transition-all duration-fast group border border-transparent text-left cursor-pointer ${
              selectedChar === 'all'
                ? 'bg-primary/[0.09] dark:bg-primary/[0.15] text-primary'
                : 'bg-transparent hover:bg-black/[0.04] dark:hover:bg-white/[0.05] text-text'
            }`}
          >
            <div className="flex items-center space-x-2.5 truncate">
              <div
                className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 transition-transform duration-fast group-hover:scale-105 ${
                  selectedChar === 'all'
                    ? 'bg-primary text-primary-fg'
                    : 'bg-black/[0.04] dark:bg-white/[0.06] text-text-muted'
                }`}
              >
                <LayoutGrid className="w-4 h-4" />
              </div>
              <span className="truncate font-bold tracking-wide">
                全部角色
              </span>
            </div>

            <div
              className={`flex items-center space-x-0.5 text-[10px] font-mono px-2 py-0.5 rounded-full shrink-0 tabular-nums-strict ${
                selectedChar === 'all'
                  ? 'bg-primary/15 text-primary font-bold'
                  : 'bg-black/[0.04] dark:bg-white/[0.06] text-text-muted'
              }`}
              title="已启用 / 总数"
            >
              <span className="font-bold">{totalEnabledInAll}</span>
              <span className="opacity-40">/</span>
              <span>{totalModsInAll}</span>
            </div>
          </button>

          {sidebarMode === 'list' ? (
            /* 1. 紧凑型图文列表 (展示 已启用/总数) */
            <div className="space-y-1 pt-0.5">
              {filteredCharacters.map((c) => {
                const isSelected = selectedChar === c.name
                const hasActive = c.enabled > 0
                const hasMods = c.total > 0

                return (
                  <button
                    key={c.name}
                    type="button"
                    onClick={() => setSelectedChar(c.name)}
                    onContextMenu={(e) => openContext(e, 'character', c)}
                    className={`w-full h-11 flex items-center justify-between px-2.5 rounded-control text-xs font-semibold transition-all duration-fast group border border-transparent text-left cursor-pointer ${
                      isSelected
                        ? 'bg-primary/[0.09] dark:bg-primary/[0.15] text-primary'
                        : 'bg-transparent hover:bg-black/[0.04] dark:hover:bg-white/[0.05] text-text'
                    }`}
                  >
                    <div className="flex items-center space-x-2.5 truncate">
                      <CompactCharacterAvatar
                        src={c.avatarPath}
                        name={c.name}
                        hasActive={hasActive}
                        isSelected={isSelected}
                        hasMods={hasMods}
                        className="w-8 h-8"
                      />
                      <span className={`truncate tracking-wide font-title font-bold text-xs ${
                        !hasMods && !isSelected ? 'text-text-muted' : ''
                      }`}>
                        {c.name} {pinnedCharacters[activeGame?.id]?.[c.name] && <Pin className="inline w-3 h-3 align-neg-125 text-primary" aria-label="已置顶" />}
                      </span>
                    </div>

                    <div
                      className={`flex items-center space-x-0.5 text-[10px] font-mono px-2 py-0.5 rounded-full shrink-0 tabular-nums-strict ${
                        isSelected
                          ? 'bg-primary/15 text-primary font-bold'
                          : hasActive
                          ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-bold'
                          : hasMods
                          ? 'bg-black/[0.04] dark:bg-white/[0.06] text-text-muted'
                          : 'bg-black/[0.04] dark:bg-white/[0.06] text-text-muted/60'
                      }`}
                      title="已启用 / 总数"
                    >
                      <span className={hasActive ? 'font-bold' : ''}>{c.enabled}</span>
                      <span className="opacity-40">/</span>
                      <span>{c.total}</span>
                    </div>
                  </button>
                )
              })}
            </div>
          ) : (
            /* 2. 紧凑型头像网格视图 */
            <div className="grid grid-cols-2 gap-1.5 pt-0.5">
              {filteredCharacters.map((c) => {
                const isSelected = selectedChar === c.name
                const hasActive = c.enabled > 0
                const hasMods = c.total > 0

                return (
                  <button
                    key={c.name}
                    type="button"
                    onClick={() => setSelectedChar(c.name)}
                    onContextMenu={(e) => openContext(e, 'character', c)}
                    className={`group relative flex flex-col p-1.5 rounded-control border transition-all text-left cursor-pointer overflow-hidden ${
                      isSelected
                        ? 'bg-primary/[0.09] dark:bg-primary/[0.15] border-primary/30'
                        : 'bg-surface hover:bg-surface-2 border-black/[0.06] dark:border-white/[0.08]'
                    }`}
                  >
                    <div className="relative w-full aspect-square rounded-lg overflow-hidden bg-surface-2">
                      <CompactCharacterAvatar
                        src={c.avatarPath}
                        name={c.name}
                        hasActive={hasActive}
                        isSelected={isSelected}
                        hasMods={hasMods}
                        className="w-full h-full rounded-none"
                      />

                      {/* 计数指示 */}
                      <div
                        className="absolute top-1 right-1 flex items-center space-x-0.5 text-[9px] font-mono px-1.5 py-0.5 rounded-full bg-slate-900/80 text-white backdrop-blur-xs font-bold tabular-nums-strict"
                        title="已启用 / 总数"
                      >
                        <span className={hasActive ? 'text-amber-300' : ''}>{c.enabled}</span>
                        <span className="opacity-40">/</span>
                        <span>{c.total}</span>
                      </div>
                    </div>

                    <div className="mt-1 px-0.5 flex items-center justify-between">
                      <span className={`text-xs font-title font-bold truncate ${isSelected ? 'text-primary' : 'text-text'}`}>
                        {c.name} {pinnedCharacters[activeGame?.id]?.[c.name] && <Pin className="inline w-3 h-3 align-neg-125 text-primary" aria-label="已置顶" />}
                      </span>
                      {isSelected && (
                        <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0 ml-1" />
                      )}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </ScrollContainer>
      </aside>

      {/* 主展示区：受 --accent 动态强调色驱动，顶部带角色立绘模糊氛围层，列表区纯色底 */}
      <main
        style={{ '--accent': characterAccentRgb } as React.CSSProperties}
        className="flex-1 flex flex-col overflow-hidden bg-transparent relative transition-colors duration-normal"
      >
        {/* 氛围背景层：当前角色立绘模糊并压暗，仅作为顶部视觉衬底 */}
        {selectedChar !== 'all' && (baseSection?.coverUrl || characterAvatars[selectedChar]) && (
          <div className="absolute top-0 left-0 right-0 h-48 overflow-hidden pointer-events-none z-0">
            <img
              src={toFileUrl(baseSection?.coverUrl || characterAvatars[selectedChar])}
              alt=""
              className="w-full h-full object-cover object-top filter blur-3xl opacity-20 dark:opacity-30 scale-125 transition-all duration-slow"
            />
            <div className="absolute inset-0 bg-gradient-to-b from-transparent via-bg/80 to-bg" />
          </div>
        )}

        {/* 顶部二级导航 / 角色 Banner (单选互斥保护、搜索与操作) */}
        <div className="h-16 px-6 border-b border-border flex items-center justify-between shrink-0 bg-surface/70 backdrop-blur-md relative z-20">
          <div className="flex items-center space-x-3.5">
            {/* 角色微缩预览 */}
            {selectedChar !== 'all' && characterAvatars[selectedChar] ? (
              <div className="w-9 h-9 rounded-control overflow-hidden border border-border shadow-xs shrink-0 bg-surface-2">
                <img
                  src={toFileUrl(characterAvatars[selectedChar])}
                  alt={selectedChar}
                  className="w-full h-full object-cover object-top"
                />
              </div>
            ) : null}

            <div className="flex items-center space-x-2.5">
              <h2 className="text-base font-title font-bold text-text tracking-wide">
                {selectedChar === 'all' ? '全部角色模组' : selectedChar}
              </h2>
            </div>

            {/* 冲突过滤按钮 */}
            {totalConflictsCount > 0 && (
              <button
                type="button"
                onClick={() => setConflictFilterOnly(!conflictFilterOnly)}
                className={`flex items-center space-x-1.5 px-2.5 py-1 rounded-control text-xs font-bold transition-colors cursor-pointer ${
                  conflictFilterOnly
                    ? 'bg-danger text-white shadow-xs'
                    : 'bg-danger/10 border border-danger/30 text-danger hover:bg-danger/20'
                }`}
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>冲突过滤 ({totalConflictsCount})</span>
              </button>
            )}

            {/* 失效模组过滤按钮 */}
            {brokenModsCount > 0 && (
              <button
                type="button"
                onClick={() => setBrokenFilterOnly(!brokenFilterOnly)}
                className={`flex items-center space-x-1.5 px-2.5 py-1 rounded-control text-xs font-bold transition-colors cursor-pointer ${
                  brokenFilterOnly
                    ? 'bg-danger text-white shadow-xs'
                    : 'bg-danger/10 border border-danger/30 text-danger hover:bg-danger/20'
                }`}
              >
                <AlertOctagon className="w-3.5 h-3.5" />
                <span>失效 ({brokenModsCount})</span>
              </button>
            )}

            {/* 一键停用失效模组 */}
            {enabledBrokenModsCount > 0 && (
              <button
                type="button"
                onClick={handleDisableAllBroken}
                className="flex items-center space-x-1.5 px-2.5 py-1 rounded-control text-xs font-bold bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20 transition-colors cursor-pointer"
                title="一键停用所有已启用的失效模组，防止游戏报错或渲染异常"
              >
                <XCircle className="w-3.5 h-3.5" />
                <span>停用失效 ({enabledBrokenModsCount})</span>
              </button>
            )}

            {/* 可更新模组过滤按钮：筛选开启时无条件渲染，避免计数与结果短暂不同步时按钮消失、无法关闭 */}
            {(updateFilterOnly || updatesCount > 0) && (
              <button
                type="button"
                onClick={() => setUpdateFilterOnly(!updateFilterOnly)}
                className={`flex items-center space-x-1.5 px-2.5 py-1 rounded-control text-xs font-bold transition-colors cursor-pointer ${
                  updateFilterOnly
                    ? 'bg-amber-500 text-white shadow-xs'
                    : 'bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20'
                }`}
              >
                <ArrowUpCircle className="w-3.5 h-3.5" />
                <span>可更新 ({updatesCount})</span>
              </button>
            )}
          </div>

          {/* 搜索、模组排序、批量检查更新与目录刷新按钮 */}
          <div className="flex items-center space-x-2.5">
            <div className="w-48">
              <SearchField
                appearance="composer"
                value={searchMod}
                onChange={setSearchMod}
                placeholder="搜索模组名称..."
                aria-label="搜索模组名称"
                className="w-full"
              />
            </div>

            {/* 模组排序下拉 */}
            <div className="w-36">
              <Select
                value={modSort}
                onChange={(val) => setModSort(val as any)}
                size="md"
                prefixIcon={<ArrowUpDown className="w-3.5 h-3.5 text-primary" />}
                options={[
                  { value: 'status', label: '已启用优先' },
                  ...(selectedChar === 'all' ? [{ value: 'character', label: '按所属角色' }] : []),
                  { value: 'time', label: '最新修改' },
                  { value: 'name', label: '名称 A-Z' },
                  { value: 'default', label: '默认顺序' }
                ]}
                className="w-full text-xs"
                popupClassName="w-36"
                title="切换模组列表排序规则"
              />
            </div>

            {/* 批量检查线上更新按钮 */}
            <Button
              variant="secondary"
              onClick={handleCheckAllUpdates}
              disabled={checkingUpdates || loading}
              title="检查 GameBanana 线上模组是否有新版本发布"
              className="px-2.5 py-2 text-xs font-medium"
              icon={
                <ArrowUpCircle
                  className={`w-3.5 h-3.5 text-amber-500 ${
                    checkingUpdates ? 'animate-spin' : ''
                  }`}
                />
              }
            >
              <span className="hidden sm:inline">检查更新</span>
            </Button>

            {/* 低频工具入口收进「更多」，避免工具栏按钮过多 */}
            <DropdownMenu
              align="right"
              disabled={loading}
              triggerLabel="更多"
              title="更多工具：热键冲突、存储体检"
              menuClassName="w-40"
              items={[
                {
                  id: 'hotkeys',
                  label: '热键冲突',
                  icon: <Keyboard className="w-3.5 h-3.5 text-primary" />,
                  onSelect: () => setIsHotkeyConflictOpen(true)
                },
                {
                  id: 'storage',
                  label: '存储体检',
                  icon: <HardDrive className="w-3.5 h-3.5 text-primary" />,
                  onSelect: () => setIsStorageHealthOpen(true)
                }
              ]}
            />

            {/* 全局仅保留此一处 Mod 目录扫描刷新按钮 */}
            <Button
              variant="secondary"
              onClick={() => {
                onRefresh()
                loadConflicts()
              }}
              disabled={loading}
              title="重新扫描 Mod 目录"
              className="p-2"
              icon={
                <RefreshCw
                  className={`w-3.5 h-3.5 text-text-muted hover:text-primary ${
                    loading ? 'animate-spin' : ''
                  }`}
                />
              }
            />
          </div>
        </div>

        {/* 外观分区栏（仅在进入具体角色后展示） */}
        {selectedChar !== 'all' && (
          <div className="px-6 py-2.5 border-b border-border bg-surface/75 backdrop-blur-md shrink-0 relative z-20 space-y-2">
            {/* 标题栏与统计提示 */}
            <div className="flex items-center justify-between min-h-[24px]">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-text tracking-wide flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-primary align-neg-125" />
                  <span>外观分区</span>
                </span>
                <span className="text-[11px] font-medium text-text-muted tabular-nums-strict">
                  共 {sections.length} 个分区
                </span>
                {selectedSectionId !== 'all' && (
                  <>
                    <span
                      aria-hidden="true"
                      className="h-3 w-px bg-black/10 dark:bg-white/10"
                    />
                    <button
                      type="button"
                      onClick={() => setSelectedSectionId('all')}
                      title="清除分区筛选，查看该角色全部模组"
                      className="inline-flex h-6 items-center gap-1.5 rounded-full bg-primary/[0.09] hover:bg-primary/[0.15] dark:bg-primary/[0.16] dark:hover:bg-primary/[0.24] px-2.5 text-[11px] font-medium text-primary transition-all duration-[80ms] ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3 align-neg-125" />
                      <span>显示全部</span>
                      <span className="tabular-nums-strict opacity-80">{totalCharMods}</span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* 分区横向滚动轨道 */}
            <div className="flex items-center">
              {/* 向左滚动箭头 */}
              <button
                type="button"
                onClick={() => scrollTrack('left')}
                className="w-6 h-14 flex items-center justify-center rounded-md bg-transparent hover:bg-black/[0.05] dark:hover:bg-white/[0.07] text-text-muted hover:text-text transition-colors duration-[100ms] shrink-0 cursor-pointer mr-1"
                title="向左滚动"
              >
                <ChevronLeft className="w-3.5 h-3.5 align-neg-125" />
              </button>

              {/* 滚动容器 */}
              <div ref={trackRef} className="flex-1 flex items-center space-x-3 overflow-x-auto scrollbar-none py-1">
                {/* 1. 原角色卡片 */}
                <button
                  type="button"
                  onClick={() => setSelectedSectionId(selectedSectionId === 'base' ? 'all' : 'base')}
                  className={getSectionCardClass(selectedSectionId === 'base')}
                >
                  <div className="w-10 h-10 rounded-lg overflow-hidden shrink-0 bg-surface-2">
                    {(baseSection?.coverUrl || characterAvatars[selectedChar]) ? (
                      <img
                        src={toFileUrl(baseSection?.coverUrl || characterAvatars[selectedChar])}
                        alt={selectedChar}
                        className="w-full h-full object-cover object-top"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center font-semibold text-xs bg-primary/10 text-primary">
                        {selectedChar.slice(0, 1)}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col min-w-0 flex-1">
                    <span className="text-xs font-title font-semibold truncate">原角色</span>
                    <span className="text-[10px] text-text-muted">Original</span>
                    <span className="text-[10px] text-text-muted mt-0.5 tabular-nums-strict">
                      <span className={baseSection && (baseSection.enabledCount || 0) > 0 ? 'font-semibold text-emerald-600 dark:text-emerald-400' : ''}>
                        {baseSection?.enabledCount || 0}
                      </span> 启用
                      <span className="mx-1 opacity-40">/</span>
                      <span>{baseSection?.totalCount || 0} Mod</span>
                    </span>
                  </div>
                </button>

                {/* 2. 官方时装/皮肤卡片列表 */}
                {officialSections.map((sec) => {
                  const isSelected = selectedSectionId === sec.sectionId
                  return (
                    <div
                      key={sec.sectionId}
                      onClick={() => setSelectedSectionId(isSelected ? 'all' : sec.sectionId)}
                      className={`group/sec ${getSectionCardClass(isSelected)}`}
                    >
                      <div className="w-10 h-10 rounded-lg overflow-hidden shrink-0 bg-surface-2 flex items-center justify-center">
                        {sec.coverUrl ? (
                          <img
                            src={toFileUrl(sec.coverUrl)}
                            alt={sec.name}
                            className="w-full h-full object-cover object-top"
                          />
                        ) : (
                          <Sparkles className="w-4 h-4 text-primary align-neg-125" />
                        )}
                      </div>

                      <div className="flex flex-col min-w-0 flex-1">
                        <span className="text-xs font-title font-semibold truncate" title={sec.name}>
                          {sec.name}
                        </span>
                        <span className="text-[10px] text-text-muted truncate mt-0.5" title={sec.nameEn || ''}>
                          {sec.nameEn || ''}
                        </span>
                        <span className="text-[10px] text-text-muted mt-0.5 tabular-nums-strict">
                          <span className={(sec.enabledCount || 0) > 0 ? 'font-semibold text-emerald-600 dark:text-emerald-400' : ''}>
                            {sec.enabledCount || 0}
                          </span> 启用
                          <span className="mx-1 opacity-40">/</span>
                          <span>{sec.totalCount || 0} Mod</span>
                        </span>
                      </div>
                    </div>
                  )
                })}

                {/* 3. 自定义分区卡片列表 */}
                {customSections.map((sec) => {
                  const isSelected = selectedSectionId === sec.sectionId
                  return (
                    <div
                      key={sec.sectionId}
                      onClick={() => setSelectedSectionId(isSelected ? 'all' : sec.sectionId)}
                      className={`group/sec ${getSectionCardClass(isSelected)}`}
                    >
                      <div className="w-10 h-10 rounded-lg overflow-hidden shrink-0 bg-surface-2 flex items-center justify-center">
                        {sec.coverUrl ? (
                          <img
                            src={toFileUrl(sec.coverUrl)}
                            alt={sec.name}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <Sparkles className="w-4 h-4 text-primary align-neg-125" />
                        )}
                      </div>

                      <div className="flex flex-col min-w-0 flex-1">
                        <span className="text-xs font-title font-semibold truncate" title={sec.name}>
                          {sec.name}
                        </span>
                        <span className="text-[10px] text-text-muted">自定义分区</span>
                        <span className="text-[10px] text-text-muted mt-0.5 tabular-nums-strict">
                          <span className={(sec.enabledCount || 0) > 0 ? 'font-semibold text-emerald-600 dark:text-emerald-400' : ''}>
                            {sec.enabledCount || 0}
                          </span> 启用
                          <span className="mx-1 opacity-40">/</span>
                          <span>{sec.totalCount || 0} Mod</span>
                        </span>
                      </div>

                      {/* 悬浮操作按钮 */}
                      <div className="absolute top-1.5 right-1.5 opacity-0 group-hover/sec:opacity-100 transition-opacity flex items-center space-x-0.5 bg-surface-popover p-0.5 rounded-sm border border-black/10 dark:border-white/[0.09] shadow-cds-sm">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setEditingSection(sec)
                            setEditingName(sec.name)
                          }}
                          className="p-1 rounded-xs text-text-muted hover:text-primary hover:bg-black/[0.05] dark:hover:bg-white/[0.07] transition-colors cursor-pointer"
                          title="重命名分区"
                        >
                          <Edit2 className="w-3 h-3 align-neg-125" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleDeleteSection(sec)
                          }}
                          className="p-1 rounded-xs text-text-muted hover:text-danger hover:bg-danger/[0.08] transition-colors cursor-pointer"
                          title="删除分区"
                        >
                          <Trash2 className="w-3 h-3 align-neg-125" />
                        </button>
                      </div>
                    </div>
                  )
                })}

                {/* 3. 新增分区卡片 */}
                <button
                  type="button"
                  onClick={() => setIsCreateSectionOpen(true)}
                  className="flex flex-col items-center justify-center px-4 py-2 rounded-card border border-dashed border-black/15 dark:border-white/15 hover:border-primary/40 hover:bg-primary/[0.05] text-text-muted hover:text-primary transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] cursor-pointer shrink-0 w-36 h-[58px] select-none group/add"
                >
                  <div className="flex items-center space-x-1 font-semibold text-xs">
                    <Plus className="w-3.5 h-3.5 stroke-[2.25] align-neg-125" />
                    <HoverHint content="名称与封面自定义">
                      <span>新增分区</span>
                    </HoverHint>
                  </div>
                </button>
              </div>

              {/* 向右滚动箭头 */}
              <button
                type="button"
                onClick={() => scrollTrack('right')}
                className="w-6 h-14 flex items-center justify-center rounded-md bg-transparent hover:bg-black/[0.05] dark:hover:bg-white/[0.07] text-text-muted hover:text-text transition-colors duration-[100ms] shrink-0 cursor-pointer ml-1"
                title="向右滚动"
              >
                <ChevronRight className="w-3.5 h-3.5 align-neg-125" />
              </button>
            </div>
          </div>
        )}

        {/* 模组展示流 (纯色底，清晰高效，保证内容高可读性) */}
        <ScrollContainer className="flex-1 p-6 bg-surface/50 relative z-10">
          {displayedMods.length === 0 ? (
            /* 空状态 */
            <div className="h-full flex flex-col items-center justify-center text-text-muted p-8 space-y-4">
              {selectedChar !== 'all' && emptyStateCover ? (
                <div className="w-20 h-20 rounded-2xl overflow-hidden border-2 border-border shadow-md ring-4 ring-primary/10 bg-surface">
                  <img
                    src={toFileUrl(emptyStateCover)}
                    alt={emptyStateName}
                    className="w-full h-full object-cover object-top"
                  />
                </div>
              ) : (
                <div className="p-4 rounded-2xl bg-surface border border-border text-primary shadow-xs">
                  <FolderOpen className="w-10 h-10 stroke-[1.2]" />
                </div>
              )}

              <div className="text-center max-w-md space-y-1.5">
                <div className="text-sm font-bold text-text">
                  {conflictFilterOnly
                    ? '未发现任何资源冲突'
                    : searchMod
                    ? `未找到匹配「${searchMod}」的模组`
                    : selectedChar === 'all'
                    ? '未找到匹配的模组'
                    : `【${emptyStateName}】尚未安装任何模组`}
                </div>
                <p className="text-xs text-text-muted leading-relaxed">
                  {conflictFilterOnly
                    ? '当前角色下的所有模组均正常运行，无文件冲突'
                    : selectedChar === 'all'
                    ? '全库暂无符合条件的模组，可直接拖拽 7z / zip / rar 压缩包到窗口自动导入'
                    : `您可以直接拖拽专属 Mod 压缩包至窗口导入，或前往 Mod 市场搜索下载【${selectedChar}】的外观模组！`}
                </p>
              </div>

              {/* 空状态操作按钮（描边次要样式，去掉多余的重复刷新按键） */}
              <div className="flex items-center gap-3 pt-2">
                {selectedChar !== 'all' && onNavigateTab && (
                  <Button
                    variant="accent"
                    size="sm"
                    onClick={() => onNavigateTab('gamebanana')}
                    icon={<Globe className="w-3.5 h-3.5" />}
                  >
                    前往 Mod 市场查找
                  </Button>
                )}

                {selectedChar !== 'all' && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => window.lz.openCharacterFolder(selectedChar)}
                    icon={<Folder className="w-3.5 h-3.5 text-primary" />}
                  >
                    打开角色模组目录
                  </Button>
                )}
              </div>
            </div>
          ) : (
            /* 模组卡片网格 */
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
              {displayedMods.map((mod) => (
                <ModCard
                  key={`${mod.charName}::${mod.name}`}
                  mod={mod}
                  pinned={Boolean(pinnedMods[mod.fullPath])}
                  onContextMenu={(e) => openContext(e, 'mod', mod)}
                  isToggling={togglingId === `${mod.charName}::${mod.name}`}
                  conflict={getModConflict(mod.charName, mod.name)}
                  updateItem={updatesMap[mod.fullPath]}
                  selectedChar={selectedChar}
                  sections={sections}
                  activeTask={cloudActions.taskForMod(mod.charName, mod.name)}
                  onCancelCloudTask={handleCancelCloudTask}
                  onSelect={handleCardSelect}
                  onToggle={handleToggle}
                  onMoveSection={handleMoveModSection}
                  onOpenMove={handleOpenMoveMod}
                />
              ))}
            </div>
          )}
        </ScrollContainer>
      </main>

      {context && <ContextMenu position={context} groups={contextGroups()} onClose={closeContext} />}
      <Modal isOpen={Boolean(renameTarget)} onClose={() => setRenameTarget(null)} title="重命名模组" confirmText="保存" cancelText="取消" onConfirm={() => void performRename()} loading={busy}>
        <Input value={renameName} onChange={(e) => setRenameName(e.target.value)} autoFocus onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void performRename() }} />
        {renameTarget?.originalName && renameTarget.originalName !== renameTarget.name && <div className="mt-3 text-xs text-text-muted">原名：{renameTarget.originalName} <button type="button" className="text-primary hover:underline cursor-pointer" onClick={() => void performRename(true)}>恢复原名</button></div>}
      </Modal>
      <Modal isOpen={Boolean(trashTarget)} onClose={() => setTrashTarget(null)} title="移入回收站" variant="danger" confirmText="移入回收站" cancelText="取消" loading={busy} onConfirm={() => void handleTrashConfirm()}>确定将「{trashTarget?.name}」移入回收站吗？</Modal>
      {cloudDeleteTarget && (
        <CloudDeleteConfirmModal
          modName={cloudDeleteTarget.name}
          archived={cloudDeleteTarget.cloudStatus === 'archived'}
          busy={cloudActionBusy}
          onCancel={() => { if (!cloudActionBusy) setCloudDeleteTarget(null) }}
          onChoose={(mode) => { void handleCloudDeleteChoose(mode) }}
        />
      )}
      <Modal
        isOpen={Boolean(remoteDeleteTarget)}
        onClose={() => { if (!cloudActionBusy) setRemoteDeleteTarget(null) }}
        title="删除云端归档"
        variant="danger"
        confirmText="删除云端归档"
        cancelText="取消"
        loading={cloudActionBusy}
        onConfirm={handleDeleteRemoteArchive}
      >
        <div className="space-y-2">
          <p className="text-sm text-text leading-relaxed">
            确定删除「<strong className="text-primary font-bold font-mono">{remoteDeleteTarget?.name}</strong>」的云端归档吗？
          </p>
          <p className="text-xs text-text-muted leading-relaxed">
            仅删除云端备份，本地 Mod 文件保留。云端归档删除后无法恢复。
          </p>
          {remoteDeleteTarget?.cloudStatus === 'archived' && (
            <p className="text-xs text-text-muted leading-relaxed">
              该 Mod 本地只剩骨架；删除云端归档后骨架会保留为普通本地目录，可自行清理。
            </p>
          )}
        </div>
      </Modal>
      <CloudBaseModConfirmModal
        confirm={cloudActions.baseModConfirm}
        busy={baseModConfirmBusy}
        onCancel={cloudActions.dismissBaseModConfirm}
        onConfirm={async () => {
          if (baseModConfirmBusy) return
          setBaseModConfirmBusy(true)
          try {
            const result = await cloudActions.confirmBaseMod()
            if (result.ok) toast.success('已确认停用基底 Mod，开始归档')
            else toast.error('归档失败', result.message)
          } finally {
            setBaseModConfirmBusy(false)
          }
        }}
      />
      <FixResultModal isOpen={Boolean(fixResult)} result={fixResult} scopeLabel="当前模组" onClose={() => setFixResult(null)} />
      {/* 新建外观分区模态框 */}

      <Modal
        isOpen={isCreateSectionOpen}
        onClose={() => {
          setIsCreateSectionOpen(false)
          setNewSectionName('')
        }}
        title={
          <span className="flex items-center space-x-2">
            <Layers className="w-4 h-4 text-primary" />
            <span>为【{selectedChar}】新建外观分区</span>
          </span>
        }
        confirmText="创建分区"
        cancelText="取消"
        onConfirm={handleCreateSection}
      >
        <div className="space-y-3">
          <label className="text-xs font-semibold text-text">
            分区名称
          </label>
          <Input
            placeholder="例如：泳装 / 赛车娘 / 机甲风"
            value={newSectionName}
            onChange={(e) => setNewSectionName(e.target.value)}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleCreateSection()
            }}
          />

          {/* 常用预设标签推荐 */}
          <div>
            <span className="text-[11px] text-text-muted mb-1.5 block">快捷选择标签：</span>
            <div className="flex flex-wrap gap-1.5">
              {['泳装', '夏日', '睡衣', '礼服', '机甲风', '兔女郎', '同人二创', '官方改色'].map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setNewSectionName(tag)}
                  className={`text-[11px] px-2 py-0.5 rounded-full border transition-colors cursor-pointer ${
                    newSectionName === tag
                      ? 'bg-primary text-primary-fg border-primary font-bold shadow-2xs'
                      : 'bg-surface-2 hover:bg-surface border-border text-text-muted hover:text-text'
                  }`}
                >
                  {tag}
                </button>
              ))}
            </div>
          </div>
        </div>
      </Modal>

      {/* 重命名外观分区模态框 */}
      <Modal
        isOpen={Boolean(editingSection)}
        onClose={() => {
          setEditingSection(null)
          setEditingName('')
        }}
        title={
          <span className="flex items-center space-x-2">
            <Edit2 className="w-4 h-4 text-primary" />
            <span>重命名外观分区</span>
          </span>
        }
        maxWidth="max-w-sm"
        confirmText="保存"
        cancelText="取消"
        onConfirm={handleUpdateSection}
      >
        <div className="space-y-2">
          <label className="text-xs font-semibold text-text">
            新名称
          </label>
          <Input
            placeholder="请输入新分区名称"
            value={editingName}
            onChange={(e) => setEditingName(e.target.value)}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleUpdateSection()
            }}
          />
        </div>
      </Modal>

      {/* 删除外观分区确认模态框 (纯主题定制，杜绝 Win 原生确认框) */}
      <Modal
        isOpen={Boolean(deletingSection)}
        onClose={() => setDeletingSection(null)}
        title="确认删除外观分区"
        variant="danger"
        confirmText="确认删除"
        cancelText="取消"
        loading={isDeleting}
        onConfirm={confirmDeleteSection}
        description={`确定要删除外观分区【${deletingSection?.name}】吗？\n删除后该分区下的所有模组将自动回退到【原角色】分区，不会删除任何模组文件。`}
      />

      {/* 模组移动分类弹窗 */}
      {moveTargetMod && (
        <MoveModModal
          isOpen={!!moveTargetMod}
          onClose={() => setMoveTargetMod(null)}
          modName={moveTargetMod.name}
          modFullPath={moveTargetMod.fullPath}
          currentCharacter={moveTargetMod.charName}
          activeGameId={activeGame?.id}
          onSuccess={(newPath) => {
            if (newPath) setPinnedMods(migrateModPins([{ oldFullPath: moveTargetMod.fullPath, newFullPath: newPath, enabled: moveTargetMod.enabled }]))
            onRefresh()
            loadConflicts()
          }}
        />
      )}

      {/* 全库热键冲突检测弹窗 */}
      <HotkeyConflictModal
        isOpen={isHotkeyConflictOpen}
        onClose={() => setIsHotkeyConflictOpen(false)}
        onSelectMod={onSelectMod}
        modsData={modsData}
        activeGameId={activeGame?.id}
      />

      {/* 存储体检弹窗 */}
      <StorageHealthModal
        isOpen={isStorageHealthOpen}
        onClose={() => setIsStorageHealthOpen(false)}
        onSelectMod={onSelectMod}
        onRefreshMods={onRefresh}
        modsData={modsData}
        activeGameId={activeGame?.id}
      />
    </div>
  )
}
