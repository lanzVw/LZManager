import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ModEngine } from '../src/core/mod-engine'

/**
 * 云端冷归档 M3-2：ModEngine 侧的扫描投影、启用拦截、改名/移动契约与元数据标脏。
 * 这些断言直接落在真实两级目录结构上（Mods/<角色>/<Mod>），不 mock 文件系统。
 */

let tmpRoot: string
let modsRoot: string
let engine: ModEngine

function cloudMeta(status: 'archived' | 'local_synced', overrides: Record<string, any> = {}) {
  return {
    schemaVersion: 1,
    status,
    archiveId: 'arc-1',
    archiveSha256: 'a'.repeat(64),
    archiveSize: 100,
    unpackedSize: 4321,
    unpackedFileCount: 3,
    contentFingerprint: 'f',
    archivedAt: '2026-01-01T00:00:00.000Z',
    metaUpdatedAt: '2020-01-01T00:00:00.000Z',
    ...overrides
  }
}

function makeMod(characterName: string, folderName: string, meta?: Record<string, any>): string {
  const modDir = path.join(modsRoot, characterName, folderName)
  fs.mkdirSync(modDir, { recursive: true })
  fs.writeFileSync(path.join(modDir, 'mod.ini'), '[TextureOverride]\nhash = abc\n')
  if (meta) {
    fs.writeFileSync(path.join(modDir, 'mod.json'), JSON.stringify(meta, null, 2), 'utf8')
  }
  return modDir
}

function readMeta(modDir: string): any {
  const p = path.join(modDir, 'mod.json')
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-engine-cloud-'))
  modsRoot = path.join(tmpRoot, 'Mods')
  fs.mkdirSync(modsRoot, { recursive: true })
  engine = new ModEngine(modsRoot)
})

afterEach(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch (_) {}
})

describe('scanMods：临时目录忽略与云字段投影', () => {
  it('忽略 .lz_cloud_tmp / .__lzt_stage_* / .__lzt_bak_* 两层临时目录，正常 Mod 不受影响', async () => {
    // 根层临时目录（与角色目录同级）
    fs.mkdirSync(path.join(modsRoot, '.lz_cloud_tmp', '垃圾'), { recursive: true })
    fs.writeFileSync(path.join(modsRoot, '.lz_cloud_tmp', '垃圾', 'x.ini'), '; tmp')
    fs.mkdirSync(path.join(modsRoot, '.__lzt_stage_root'), { recursive: true })

    // 角色层临时目录（与 Mod 目录同级）
    fs.mkdirSync(path.join(modsRoot, '角色A', '.__lzt_stage_abc'), { recursive: true })
    fs.writeFileSync(path.join(modsRoot, '角色A', '.__lzt_stage_abc', 'x.ini'), '; tmp')
    fs.mkdirSync(path.join(modsRoot, '角色A', '.__lzt_bak_abc'), { recursive: true })

    makeMod('角色A', 'NormalMod')

    const result = await engine.scanMods()

    expect(Object.keys(result)).toEqual(['角色A'])
    expect(result['角色A'].map((m) => m.name)).toEqual(['NormalMod'])
  })

  it('投影 mod.json.cloudArchive 到 ModItem 云字段，无 cloudArchive 时保持 undefined', async () => {
    makeMod('角色A', 'ArchivedMod', { cloudArchive: cloudMeta('archived', { archiveId: 'arc-arch', unpackedSize: 9000 }) })
    makeMod('角色A', 'SyncedMod', { cloudArchive: cloudMeta('local_synced', { archiveId: 'arc-sync', unpackedSize: 1200 }) })
    makeMod('角色A', 'LocalMod', { name: '本地' })

    const result = await engine.scanMods()
    const mods = result['角色A']

    const archived = mods.find((m) => m.name === 'ArchivedMod')!
    expect(archived.cloudStatus).toBe('archived')
    expect(archived.cloudArchivedSize).toBe(9000)
    expect(archived.cloudArchiveId).toBe('arc-arch')

    const synced = mods.find((m) => m.name === 'SyncedMod')!
    expect(synced.cloudStatus).toBe('local_synced')
    expect(synced.cloudArchivedSize).toBe(1200)
    expect(synced.cloudArchiveId).toBe('arc-sync')

    const local = mods.find((m) => m.name === 'LocalMod')!
    expect(local.cloudStatus).toBeUndefined()
    expect(local.cloudArchivedSize).toBeUndefined()
    expect(local.cloudArchiveId).toBeUndefined()
  })

  it('损坏 mod.json 时 scanMods 不抛错，云字段保持 undefined 且 Mod 仍在列表', async () => {
    const modDir = makeMod('角色A', 'CorruptMeta')
    fs.writeFileSync(path.join(modDir, 'mod.json'), '{ invalid json !!!', 'utf8')

    const result = await engine.scanMods()

    const item = result['角色A'].find((m) => m.name === 'CorruptMeta')
    expect(item).toBeTruthy()
    expect(item!.cloudStatus).toBeUndefined()
    expect(item!.cloudArchivedSize).toBeUndefined()
    expect(item!.cloudArchiveId).toBeUndefined()
  })

  it('投影 mod.json.persistLock 为 hasPersistLock：仅非空 values 视为已锁定', async () => {
    makeMod('角色A', 'LockedMod', { persistLock: { lockedAt: '2026-12-24T00:00:00.000Z', values: { 'mods\\a\\x': '1' } } })
    makeMod('角色A', 'EmptyLock', { persistLock: { lockedAt: '2026-12-24T00:00:00.000Z', values: {} } })
    makeMod('角色A', 'NoLock', { name: '普通' })

    const mods = (await engine.scanMods())['角色A']
    expect(mods.find((m) => m.name === 'LockedMod')!.hasPersistLock).toBe(true)
    expect(mods.find((m) => m.name === 'EmptyLock')!.hasPersistLock).toBeUndefined()
    expect(mods.find((m) => m.name === 'NoLock')!.hasPersistLock).toBeUndefined()
  })
})

describe('toggleMod：已归档拦截', () => {
  it('启用 archived Mod 返回 MOD_CLOUD_ARCHIVED，目录名与内容零变化', async () => {
    const modDir = makeMod('角色A', 'DISABLED_Archived', { cloudArchive: cloudMeta('archived') })

    const res = await engine.toggleMod('角色A', 'Archived', true)

    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('MOD_CLOUD_ARCHIVED')
    expect(res.error).toContain('云端恢复')
    expect(fs.existsSync(modDir)).toBe(true)
    expect(fs.existsSync(path.join(modsRoot, '角色A', 'Archived'))).toBe(false)
  })

  it('local_synced 启用不受影响，仍按先 rename 再同步的正常路径执行', async () => {
    makeMod('角色A', 'DISABLED_Synced', { cloudArchive: cloudMeta('local_synced') })

    const res = await engine.toggleMod('角色A', 'Synced', true)

    expect(res.success).toBe(true)
    expect(fs.existsSync(path.join(modsRoot, '角色A', 'Synced'))).toBe(true)
    expect(fs.existsSync(path.join(modsRoot, '角色A', 'DISABLED_Synced'))).toBe(false)
  })

  it('停用方向不触发 archived 拦截，目录保持停用状态', async () => {
    const modDir = makeMod('角色A', 'DISABLED_Archived', { cloudArchive: cloudMeta('archived') })

    const res = await engine.toggleMod('角色A', 'Archived', false)

    // 现行语义是“已处于目标状态”的成功空操作；只断言未被云归档错误码拦截
    expect(res.errorCode).not.toBe('MOD_CLOUD_ARCHIVED')
    expect(fs.existsSync(modDir)).toBe(true)
    expect(fs.existsSync(path.join(modsRoot, '角色A', 'Archived'))).toBe(false)
  })
})

describe('renameMod / restoreOriginalModName / moveModToCharacter：云端契约', () => {
  it('archived 改名与还原作者原名均被拦截，目录保持原状', () => {
    const modDir = makeMod('角色A', 'DISABLED_Archived', {
      originalName: '作者原名',
      cloudArchive: cloudMeta('archived')
    })

    const renameRes = engine.renameMod(modDir, '新名字')
    expect(renameRes.success).toBe(false)
    expect(renameRes.errorCode).toBe('MOD_CLOUD_ARCHIVED')
    expect(fs.existsSync(modDir)).toBe(true)

    const restoreRes = engine.restoreOriginalModName(modDir)
    expect(restoreRes.success).toBe(false)
    expect(restoreRes.errorCode).toBe('MOD_CLOUD_ARCHIVED')
    expect(fs.existsSync(modDir)).toBe(true)
  })

  it('local_synced 改名后保留 DISABLED_ 与 originalName 语义，并记录待迁移旧 modKey', () => {
    makeMod('角色A', 'DISABLED_OldName', { cloudArchive: cloudMeta('local_synced', { metaDirty: false }) })

    const res = engine.renameMod(path.join(modsRoot, '角色A', 'DISABLED_OldName'), 'NewName')

    expect(res.success).toBe(true)
    const newDir = path.join(modsRoot, '角色A', 'DISABLED_NewName')
    expect(res.newPath).toBe(newDir)
    expect(fs.existsSync(newDir)).toBe(true)
    expect(fs.existsSync(path.join(modsRoot, '角色A', 'NewName'))).toBe(false)

    const meta = readMeta(newDir)
    expect(meta.originalName).toBe('OldName')
    expect(meta.name).toBe('NewName')
    expect(meta.cloudArchive.pendingKeyMigrationFrom).toBe('角色A::OldName')
    expect(meta.cloudArchive.metaDirty).toBe(true)
    expect(meta.cloudArchive.metaUpdatedAt).not.toBe('2020-01-01T00:00:00.000Z')
  })

  it('local_synced 跨角色移动成功后记录旧 modKey，archived 移动被拦截', async () => {
    makeMod('角色A', 'DISABLED_Moved', { cloudArchive: cloudMeta('local_synced') })
    const moveRes = await engine.moveModToCharacter(path.join(modsRoot, '角色A', 'DISABLED_Moved'), '角色B')

    expect(moveRes.success).toBe(true)
    const movedDir = path.join(modsRoot, '角色B', 'DISABLED_Moved')
    expect(fs.existsSync(movedDir)).toBe(true)
    const movedMeta = readMeta(movedDir)
    expect(movedMeta.cloudArchive.pendingKeyMigrationFrom).toBe('角色A::Moved')
    expect(movedMeta.cloudArchive.metaDirty).toBe(true)

    const archivedDir = makeMod('角色A', 'ArchivedMove', { cloudArchive: cloudMeta('archived') })
    const blocked = await engine.moveModToCharacter(archivedDir, '角色B')
    expect(blocked.success).toBe(false)
    expect(blocked.errorCode).toBe('MOD_CLOUD_ARCHIVED')
    expect(fs.existsSync(archivedDir)).toBe(true)
  })

  it('目标角色名含 ".." 或路径分隔符时拒绝移动，源目录不动且不产生越界目录', async () => {
    const modDir = makeMod('角色A', 'EvilTarget', { cloudArchive: cloudMeta('local_synced') })

    for (const evil of ['../evil', '..', 'a/b', 'a\\b']) {
      const res = await engine.moveModToCharacter(modDir, evil)
      expect(res.success, `应拒绝目标角色名: ${evil}`).toBe(false)
    }

    expect(fs.existsSync(modDir)).toBe(true)
    expect(fs.existsSync(path.join(tmpRoot, 'evil'))).toBe(false)
    expect(fs.existsSync(path.join(modsRoot, '..evil'))).toBe(false)
    expect(fs.existsSync(path.join(modsRoot, 'ab'))).toBe(false)
  })
})

describe('元数据写入：tags 双写与 metaDirty', () => {
  it('setModBrokenStatus 走 qaqm/lz 双写并保留旧 qaqm 字段', () => {
    const modDir = makeMod('角色A', 'BrokenMod', { cloudArchive: cloudMeta('local_synced', { metaDirty: false }) })
    fs.writeFileSync(
      path.join(modDir, 'tags.json'),
      JSON.stringify({ qaqm: { appearanceSectionId: 'custom:x' }, lz: { appearanceSectionId: 'custom:x' } }, null, 2),
      'utf8'
    )

    expect(engine.setModBrokenStatus(modDir, true, '贴图失效')).toBe(true)

    const tags = JSON.parse(fs.readFileSync(path.join(modDir, 'tags.json'), 'utf8'))
    expect(tags.qaqm.appearanceSectionId).toBe('custom:x')
    expect(tags.lz.appearanceSectionId).toBe('custom:x')
    expect(tags.qaqm.tags).toEqual(tags.lz.tags)
    expect(tags.qaqm.tags.some((t: any) => t.id === 'broken')).toBe(true)

    const meta = readMeta(modDir)
    expect(meta.cloudArchive.metaDirty).toBe(true)
    expect(meta.cloudArchive.metaUpdatedAt).not.toBe('2020-01-01T00:00:00.000Z')
  })

  it('setModBrokenStatus 取消失效后顶层 tags 与 qaqm/lz 三处同步移除 broken', () => {
    const modDir = makeMod('角色A', 'RecoveredMod', { cloudArchive: cloudMeta('local_synced', { metaDirty: false }) })

    expect(engine.setModBrokenStatus(modDir, true, '贴图失效')).toBe(true)
    let tags = JSON.parse(fs.readFileSync(path.join(modDir, 'tags.json'), 'utf8'))
    expect(tags.tags.some((t: any) => t.id === 'broken')).toBe(true)
    expect(tags.qaqm.tags.some((t: any) => t.id === 'broken')).toBe(true)
    expect(tags.lz.tags.some((t: any) => t.id === 'broken')).toBe(true)

    expect(engine.setModBrokenStatus(modDir, false)).toBe(true)
    tags = JSON.parse(fs.readFileSync(path.join(modDir, 'tags.json'), 'utf8'))
    expect(tags.tags.some((t: any) => t.id === 'broken')).toBe(false)
    expect(tags.qaqm.tags.some((t: any) => t.id === 'broken')).toBe(false)
    expect(tags.lz.tags.some((t: any) => t.id === 'broken')).toBe(false)
  })

  it('saveModMetadata 将已有 cloudArchive 标脏；普通 Mod 不会凭空产生 cloudArchive', () => {
    const trackedDir = makeMod('角色A', 'Tracked', { name: '旧名', cloudArchive: cloudMeta('local_synced', { metaDirty: false }) })
    expect(engine.saveModMetadata(trackedDir, { description: '新描述' })).toBe(true)
    const trackedMeta = readMeta(trackedDir)
    expect(trackedMeta.description).toBe('新描述')
    expect(trackedMeta.cloudArchive.metaDirty).toBe(true)
    expect(trackedMeta.cloudArchive.metaUpdatedAt).not.toBe('2020-01-01T00:00:00.000Z')

    const localDir = makeMod('角色A', 'Plain', { name: '普通' })
    expect(engine.saveModMetadata(localDir, { description: '无云' })).toBe(true)
    const localMeta = readMeta(localDir)
    expect(localMeta.description).toBe('无云')
    expect(Object.prototype.hasOwnProperty.call(localMeta, 'cloudArchive')).toBe(false)
  })

  it('deleteModImage 只在删掉当前封面文件时标脏', () => {
    const modDir = makeMod('角色A', 'CoverMod', {
      coverImage: 'cover.png',
      cloudArchive: cloudMeta('local_synced', { metaDirty: false })
    })
    fs.writeFileSync(path.join(modDir, 'cover.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    fs.writeFileSync(path.join(modDir, 'other.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    expect(engine.deleteModImage(path.join(modDir, 'other.png'))).toBe(true)
    expect(readMeta(modDir).cloudArchive.metaDirty).toBe(false)

    expect(engine.deleteModImage(path.join(modDir, 'cover.png'))).toBe(true)
    expect(readMeta(modDir).cloudArchive.metaDirty).toBe(true)
  })

  it('封面位于 .lz_images 子目录时删除当前封面会标脏，非封面不标脏', () => {
    const modDir = makeMod('角色A', 'SubCover', {
      coverImage: '.lz_images/cover.png',
      cloudArchive: cloudMeta('local_synced', { metaDirty: false })
    })
    const imagesDir = path.join(modDir, '.lz_images')
    fs.mkdirSync(imagesDir, { recursive: true })
    fs.writeFileSync(path.join(imagesDir, 'cover.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    fs.writeFileSync(path.join(imagesDir, 'other.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    expect(engine.deleteModImage(path.join(imagesDir, 'other.png'))).toBe(true)
    expect(readMeta(modDir).cloudArchive.metaDirty).toBe(false)

    expect(engine.deleteModImage(path.join(imagesDir, 'cover.png'))).toBe(true)
    expect(readMeta(modDir).cloudArchive.metaDirty).toBe(true)
  })
})

describe('clearCloudArchiveMeta：远端删档后的本地元数据清理', () => {
  it('local_synced 清理后不再有 cloudArchive，其余元数据保留', () => {
    const modDir = makeMod('角色A', 'Synced', {
      name: '同步中',
      description: '保留我',
      cloudArchive: cloudMeta('local_synced')
    })

    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'Synced')).toBe(true)

    const meta = readMeta(modDir)
    expect(Object.prototype.hasOwnProperty.call(meta, 'cloudArchive')).toBe(false)
    expect(meta.name).toBe('同步中')
    expect(meta.description).toBe('保留我')
    expect(typeof meta.updatedAt).toBe('string')
  })

  it('archived 清理后骨架目录与 mod.ini 仍在，只是不再指向云端归档', () => {
    const modDir = makeMod('角色A', 'Archived', { cloudArchive: cloudMeta('archived') })

    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'Archived')).toBe(true)

    expect(fs.existsSync(modDir)).toBe(true)
    expect(fs.existsSync(path.join(modDir, 'mod.ini'))).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(readMeta(modDir), 'cloudArchive')).toBe(false)
  })

  it('能按 DISABLED_ 前缀找到停用的 Mod 目录', () => {
    const modDir = makeMod('角色A', 'DISABLED_Paused', { cloudArchive: cloudMeta('archived') })

    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'Paused')).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(readMeta(modDir), 'cloudArchive')).toBe(false)
  })

  it('mod.json 损坏时只返回 false，不抛错也不改写文件', () => {
    const modDir = makeMod('角色A', 'Broken', { cloudArchive: cloudMeta('local_synced') })
    const metaPath = path.join(modDir, 'mod.json')
    fs.writeFileSync(metaPath, '{ not json', 'utf8')

    expect(() => engine.clearCloudArchiveMeta(modsRoot, '角色A', 'Broken')).not.toThrow()
    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'Broken')).toBe(false)
    expect(fs.readFileSync(metaPath, 'utf8')).toBe('{ not json')
  })

  it('目录或 mod.json 缺失时安全跳过', () => {
    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', '不存在')).toBe(false)

    const modDir = makeMod('角色A', 'NoMeta')
    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'NoMeta')).toBe(false)
    expect(fs.existsSync(modDir)).toBe(true)
  })

  it('角色名试图越界时被路径守卫拦下', () => {
    expect(() => engine.clearCloudArchiveMeta(modsRoot, '..', 'AnyMod')).not.toThrow()
    expect(engine.clearCloudArchiveMeta(modsRoot, '..', 'AnyMod')).toBe(false)
  })

  it('显式 modRoot 不是引擎当前 Mod 根时仍按同一守卫清理', () => {
    // 云端删除可能针对非激活游戏，调用方传入的是该游戏的 Mod 根
    const otherRoot = path.join(tmpRoot, 'OtherMods')
    const modDir = path.join(otherRoot, '角色B', 'Other')
    fs.mkdirSync(modDir, { recursive: true })
    fs.writeFileSync(path.join(modDir, 'mod.ini'), '; ini')
    fs.writeFileSync(path.join(modDir, 'mod.json'), JSON.stringify({ cloudArchive: cloudMeta('local_synced') }), 'utf8')

    expect(engine.clearCloudArchiveMeta(otherRoot, '角色B', 'Other')).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(readMeta(modDir), 'cloudArchive')).toBe(false)
  })

  it('同名启用与停用目录并存时两边都清理，各自其它元数据与目录内容保留', () => {
    const enabled = makeMod('角色A', 'Dual', {
      name: '启用副本',
      description: '保留启用',
      updatedAt: '2020-01-01T00:00:00.000Z',
      cloudArchive: cloudMeta('local_synced')
    })
    const disabled = makeMod('角色A', 'DISABLED_Dual', {
      name: '停用副本',
      description: '保留停用',
      updatedAt: '2020-01-01T00:00:00.000Z',
      cloudArchive: cloudMeta('archived')
    })

    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'Dual')).toBe(true)

    for (const [modDir, name, description] of [
      [enabled, '启用副本', '保留启用'],
      [disabled, '停用副本', '保留停用']
    ]) {
      const meta = readMeta(modDir)
      expect(Object.prototype.hasOwnProperty.call(meta, 'cloudArchive')).toBe(false)
      expect(meta.name).toBe(name)
      expect(meta.description).toBe(description)
      expect(typeof meta.updatedAt).toBe('string')
      expect(meta.updatedAt).not.toBe('2020-01-01T00:00:00.000Z')
      expect(fs.readFileSync(path.join(modDir, 'mod.ini'), 'utf8')).toContain('hash = abc')
    }
  })

  it('重复 DISABLED_ 历史半失败前缀也属于同一逻辑 Mod；相似名称不是目标', () => {
    const targets = [
      makeMod('角色A', 'Many', { cloudArchive: cloudMeta('local_synced') }),
      makeMod('角色A', 'DISABLED_Many', { cloudArchive: cloudMeta('archived') }),
      makeMod('角色A', 'DISABLED_DISABLED_Many', { cloudArchive: cloudMeta('archived') })
    ]
    // Windows 目录名不区分大小写，不能把仅大小写不同的名字当独立旁观目录（会落到同一目录）
    const bystanders = ['Many_backup', 'DISABLED_Many_backup', 'DISABLED_Many2', 'x_Many'].map((folder) =>
      makeMod('角色A', folder, { name: folder, cloudArchive: cloudMeta('local_synced') })
    )

    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'DISABLED_Many')).toBe(true)

    for (const modDir of targets) {
      expect(Object.prototype.hasOwnProperty.call(readMeta(modDir), 'cloudArchive')).toBe(false)
    }
    for (const modDir of bystanders) {
      expect(readMeta(modDir).cloudArchive.archiveId).toBe('arc-1')
      expect(readMeta(modDir).name).toBe(path.basename(modDir))
    }
  })

  it('一份无 cloudArchive 时保持其 updatedAt 不动，另一份仍被清理', () => {
    const plain = makeMod('角色A', 'Mixed', {
      name: '普通副本',
      updatedAt: '2020-01-01T00:00:00.000Z'
    })
    const tracked = makeMod('角色A', 'DISABLED_Mixed', { cloudArchive: cloudMeta('archived') })

    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'Mixed')).toBe(true)

    expect(readMeta(plain)).toEqual({ name: '普通副本', updatedAt: '2020-01-01T00:00:00.000Z' })
    expect(Object.prototype.hasOwnProperty.call(readMeta(tracked), 'cloudArchive')).toBe(false)
  })

  it('某一副本 mod.json 损坏时仍清理其余副本，但整体返回 false 且不改写损坏文件', () => {
    const brokenEnabled = makeMod('角色A', 'HalfBroken', { cloudArchive: cloudMeta('local_synced') })
    const brokenEnabledMeta = path.join(brokenEnabled, 'mod.json')
    fs.writeFileSync(brokenEnabledMeta, '{ enabled not json', 'utf8')
    const healthyDisabled = makeMod('角色A', 'DISABLED_HalfBroken', { cloudArchive: cloudMeta('archived') })

    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'HalfBroken')).toBe(false)

    expect(fs.readFileSync(brokenEnabledMeta, 'utf8')).toBe('{ enabled not json')
    expect(Object.prototype.hasOwnProperty.call(readMeta(healthyDisabled), 'cloudArchive')).toBe(false)

    const healthyEnabled = makeMod('角色A', 'HalfBroken2', { cloudArchive: cloudMeta('local_synced') })
    const brokenDisabled = makeMod('角色A', 'DISABLED_HalfBroken2', { cloudArchive: cloudMeta('archived') })
    const brokenDisabledMeta = path.join(brokenDisabled, 'mod.json')
    fs.writeFileSync(brokenDisabledMeta, '{ disabled not json', 'utf8')

    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'HalfBroken2')).toBe(false)

    expect(fs.readFileSync(brokenDisabledMeta, 'utf8')).toBe('{ disabled not json')
    expect(Object.prototype.hasOwnProperty.call(readMeta(healthyEnabled), 'cloudArchive')).toBe(false)
  })

  it.runIf(process.platform === 'win32')('Windows 大小写不敏感：非规范大小写调用仍能命中并清理全部副本', () => {
    const enabled = makeMod('角色A', 'CaseDual', { cloudArchive: cloudMeta('local_synced') })
    const disabled = makeMod('角色A', 'DISABLED_CaseDual', { cloudArchive: cloudMeta('archived') })

    expect(engine.clearCloudArchiveMeta(modsRoot, '角色A', 'casedual')).toBe(true)

    expect(Object.prototype.hasOwnProperty.call(readMeta(enabled), 'cloudArchive')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(readMeta(disabled), 'cloudArchive')).toBe(false)
  })
})
