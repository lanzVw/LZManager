import React, { useMemo } from 'react'
import {
  AlertOctagon,
  AlertTriangle,
  ArrowUpCircle,
  Cloud,
  FolderInput,
  Image as ImageIcon,
  Layers,
  Lock,
  Pin,
  XCircle,
  Zap
} from 'lucide-react'
import { ModConflictSummary, AppearanceSection, CloudQueueTask } from '../../../core/types'
import { toFileUrl } from '../../utils/fileUrl'
import { Card } from '../ui/Card'
import { Badge } from '../ui/Badge'
import { Button } from '../ui/Button'
import { Select } from '../ui/Select'

// 进度条只展示非终态任务；文案与主进程 phase 一一对应，缺项时回退显示原始 phase
const CLOUD_PHASE_LABELS: Record<string, string> = {
  queued: '排队中',
  paused_by_game: '游戏运行中已暂停',
  preflight: '预检查中',
  packing: '打包中',
  uploading: '上传中',
  finalizing: '收尾中',
  downloading: '下载中',
  verifying: '校验中',
  extracting: '解压中',
  swapping: '交换中',
  committing_manifest: '提交清单',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消'
}

export interface ModCardProps {
  mod: any
  isToggling: boolean
  conflict: ModConflictSummary | null
  updateItem: any
  selectedChar: string
  sections: AppearanceSection[]
  pinned?: boolean
  /** 由列表页统一从 useCloudModActions 取一次后下发，避免每张卡片各自订阅云任务表 */
  activeTask?: CloudQueueTask
  onCancelCloudTask?: (taskId: string) => void
  onContextMenu?: (event: React.MouseEvent) => void
  onSelect: (modFullPath: string) => void
  onToggle: (charName: string, modName: string, currentState: boolean) => void
  onMoveSection: (mod: any, nextSectionId: string) => void
  onOpenMove: (mod: any) => void
}

// 模组卡片 (React.memo: 仅当相关 props 变化时重渲染)
const ModCardBase: React.FC<ModCardProps> = ({
  mod,
  isToggling,
  conflict,
  updateItem,
  selectedChar,
  sections,
  pinned,
  activeTask,
  onCancelCloudTask,
  onContextMenu,
  onSelect,
  onToggle,
  onMoveSection,
  onOpenMove
}) => {
  const isBroken = Boolean(mod.modBroken)
  const hasUpdate = Boolean(updateItem?.hasUpdate)

  // 外观分区下拉选项 (useMemo 稳定引用，避免每次渲染重建)
  const sectionOptions = useMemo(
    () =>
      sections.map((s) => ({
        value: s.sectionId,
        label: s.name
      })),
    [sections]
  )

  return (
    <Card
      hoverable
      selected={mod.enabled}
      onClick={() => onSelect(mod.fullPath)}
      onContextMenu={onContextMenu}
      className={`overflow-hidden flex flex-col group ${
        isBroken
          ? 'border-danger/50'
          : conflict
          ? 'border-danger/40'
          : hasUpdate
          ? 'border-amber-500/45'
          : ''
      }`}
    >
      {/* 封面展示区 */}
      <div className="relative aspect-[16/10] bg-surface-2 flex items-center justify-center overflow-hidden">
        {mod.coverPath ? (
          <img
            src={toFileUrl(mod.coverPath)}
            alt={mod.name}
            className="w-full h-full object-cover transition-transform duration-normal group-hover:scale-105"
            loading="lazy"
          />
        ) : (
          <div className="flex flex-col items-center justify-center text-text-muted">
            <ImageIcon className="w-7 h-7 stroke-[1.2] mb-1 opacity-50" />
            <span className="text-[10px] font-mono uppercase tracking-wider opacity-60">
              无预览图
            </span>
          </div>
        )}

        {/* 状态徽标 (左上角) */}
        <div className="absolute top-2 left-2 z-10 flex flex-col gap-1 items-start">
          {isBroken && (
            <div
              className="flex items-center space-x-1 px-2 py-0.5 rounded-full bg-danger text-white font-bold text-[10px] shadow-xs"
              title={mod.brokenReason ? `已标记失效: ${mod.brokenReason}` : '已标记为失效'}
            >
              <AlertOctagon className="w-3 h-3" />
              <span>已失效</span>
            </div>
          )}
          {mod.isBaseMod && (
            <div
              className="flex items-center space-x-1 px-2 py-0.5 rounded-full bg-primary text-primary-fg font-semibold text-[10px] shadow-xs"
              title={`基底 Mod${mod.baseModNamespace ? ` · namespace ${mod.baseModNamespace}` : ''}`}
            >
              <Layers className="w-3 h-3" />
              <span>基底 Mod</span>
            </div>
          )}
          {(mod.cloudStatus === 'archived' || mod.hasPersistLock) && (
            <div className="flex items-center gap-1.5">
              {mod.cloudStatus === 'archived' && (
                <span
                  className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-success text-white shadow-xs"
                  title="已归档：本地仅保留轻量骨架，完整文件保存在云端"
                >
                  <Cloud className="w-3.5 h-3.5" />
                </span>
              )}
              {mod.hasPersistLock && (
                <span
                  className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-amber-500 text-white shadow-xs"
                  title="已锁定参数：需解锁后才能操作"
                >
                  <Lock className="w-3.5 h-3.5" />
                </span>
              )}
            </div>
          )}
          {mod.cloudStatus === 'local_synced' && (
            <Badge
              variant="success"
              className="shadow-xs"
              title="本地文件完整，云端已有对应备份"
            >
              <Cloud className="w-3 h-3" />
              云端备份
            </Badge>
          )}
        </div>

        {/* 冲突提示 (右上角) */}
        {conflict && (
          <div className="absolute top-2 right-2 z-20">
            <span
              className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-danger text-white flex items-center space-x-1 shadow-xs border border-danger/40"
              title={`与 ${conflict.conflictingMods.join(', ')} 存在 Hash 冲突`}
            >
              <AlertTriangle className="w-3 h-3" />
              <span>冲突 ({conflict.collisions.length})</span>
            </span>
          </div>
        )}

        {/* 可更新提示 (右上角，无冲突时显示) */}
        {hasUpdate && !conflict && (
          <div className="absolute top-2 right-2 z-20">
            <span
              className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white flex items-center space-x-1 shadow-xs border border-amber-600"
              title={`线上有更新: ${updateItem.remoteVersion || '新版本'}`}
            >
              <ArrowUpCircle className="w-3 h-3" />
              <span>可更新</span>
            </span>
          </div>
        )}
      </div>

      {/* 模组信息与底部操作 */}
      <div className="p-3 flex-1 flex flex-col justify-between space-y-2.5 bg-surface">
        <div>
          {selectedChar === 'all' && (
            <div className="text-[10px] font-semibold text-primary mb-0.5">
              {mod.charName}
            </div>
          )}
          <h3
            className="text-xs font-semibold text-text line-clamp-2 leading-relaxed group-hover:text-primary transition-colors"
            title={mod.name}
          >
            {pinned && <Pin className="inline w-3 h-3 mr-1 align-neg-125 text-primary" aria-label="已置顶" />}
            {mod.name}
          </h3>
          {isBroken && mod.brokenReason && (
            <p className="text-[10px] text-danger/80 line-clamp-1 mt-0.5" title={mod.brokenReason}>
              原因: {mod.brokenReason}
            </p>
          )}
        </div>

        {/* 外观分区快捷切换 (支持列表卡片直接修改分区) */}
        {selectedChar !== 'all' && sections.length > 0 && (
          <div
            className="flex items-center justify-between text-[11px] pt-1.5 border-t border-black/[0.05] dark:border-white/[0.06]"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="text-text-muted flex items-center space-x-1 shrink-0 text-[10px]">
              <Layers className="w-3 h-3 text-primary/70" />
              <span>分区:</span>
            </span>
            <Select
              value={mod.appearanceSectionId || 'base'}
              onChange={(val) => onMoveSection(mod, val)}
              options={sectionOptions}
              size="sm"
              align="right"
              className="max-w-[130px] font-medium"
              popupClassName="w-36"
              title="快速调整外观分区 (只改变筛选归类，不改变启用状态)"
            />
          </div>
        )}

        {/* 底部操作按钮：启用/停用 + 移动到角色按钮 */}
        <div className="flex items-center space-x-1.5">
          <Button
            variant={mod.enabled ? 'danger' : 'secondary'}
            size="sm"
            loading={isToggling}
            onClick={(e) => {
              e.stopPropagation()
              onToggle(mod.charName, mod.name, mod.enabled)
            }}
            className={`flex-1 !border-transparent !shadow-none ${
              mod.enabled
                ? '!bg-danger/[0.09] hover:!bg-danger/[0.15]'
                : '!bg-black/[0.045] dark:!bg-white/[0.07] hover:!bg-black/[0.08] dark:hover:!bg-white/[0.11] text-text'
            }`}
            icon={
              mod.enabled ? (
                <XCircle className="w-3.5 h-3.5 text-danger" />
              ) : (
                <Zap className="w-3.5 h-3.5 text-primary" />
              )
            }
          >
            {mod.enabled ? '停用模组' : '启用模组'}
          </Button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onOpenMove(mod)
            }}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-black/[0.045] dark:bg-white/[0.07] hover:bg-black/[0.08] dark:hover:bg-white/[0.11] text-text-muted hover:text-primary transition-colors duration-[80ms] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25"
            title="将此 Mod 移动到其他角色分类"
          >
            <FolderInput className="w-3.5 h-3.5 text-primary align-neg-125" />
          </button>
        </div>

        {/* 云任务进度：列表页通过 activeTask 下发，终态任务不会传进来 */}
        {activeTask && (
          <div
            className="space-y-1 border-t border-black/[0.05] dark:border-white/[0.06] pt-1.5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 text-[10px] text-text-muted">
              <span className="flex items-center space-x-1 min-w-0">
                <Cloud className="w-3 h-3 shrink-0 text-primary" />
                <span className="truncate">
                  {CLOUD_PHASE_LABELS[activeTask.phase] || activeTask.phase}
                </span>
              </span>
              <span className="flex items-center gap-1.5 shrink-0">
                <span className="tabular-nums-strict">{Math.round(activeTask.percent)}%</span>
                {onCancelCloudTask && (
                  <button
                    type="button"
                    onClick={() => onCancelCloudTask(activeTask.taskId)}
                    className="text-danger hover:underline cursor-pointer"
                    title="取消该云端任务（交换窗口内的取消可能被延后处理）"
                  >
                    取消
                  </button>
                )}
              </span>
            </div>
            <div className="h-1 rounded-full bg-black/[0.06] dark:bg-white/[0.08] overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-300"
                style={{ width: `${Math.min(100, Math.max(0, activeTask.percent))}%` }}
              />
            </div>
          </div>
        )}
      </div>
    </Card>
  )
}

export const ModCard = React.memo(ModCardBase)
