import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scanModAssets } from '../src/core/cloud-archive-7z'
import {
  CloudArchiveService,
  type CloudArchivePrimitives,
  type CloudBlobDownloader,
  type CloudCredentialProvider,
  type CloudDisableModInput,
  type CloudDisableModResult,
  type CloudGameContext,
  type CloudModDetails,
  type CloudModOps,
  type CloudWalOps,
  type CloudWebDavApi
} from '../src/core/cloud-archive-service'
import * as cloudWal from '../src/core/cloud-wal'
import type { CleanupOrphanBlobsOptions, CleanupOrphanBlobsResult } from '../src/core/cloud-webdav'
import type {
  BaseModDisableGuard,
  CloudArchiveConfig,
  CloudManifestEntry,
  CloudManifestV1,
  CloudTaskState,
  GameConfig
} from '../src/core/types'

let tmpRoot = ''

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-cloud-service-'))
  vi.stubEnv('APPDATA', path.join(tmpRoot, 'appdata'))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

function makeGame(id: string, root: string): GameConfig {
  return {
    id,
    name: id,
    shortName: id,
    gamePath: path.join(tmpRoot, 'games', id, 'game.exe'),
    modFolderPath: root,
    modLoaderPath: path.join(tmpRoot, 'loader.exe')
  }
}

function writeModFiles(modDir: string, extra: Record<string, string | Buffer> = {}): void {
  fs.mkdirSync(path.join(modDir, '.lz_images'), { recursive: true })
  fs.writeFileSync(path.join(modDir, 'mod.ini'), 'hash = abc\n', 'utf8')
  fs.writeFileSync(path.join(modDir, 'texture.dds'), 'payload-bytes', 'utf8')
  fs.writeFileSync(path.join(modDir, 'mod.json'), JSON.stringify({
    name: '测试Mod',
    description: '旧描述',
    author: '作者',
    version: '1.0',
    baseMod: true,
    modBroken: true,
    brokenReason: '历史崩溃',
    brokenDate: '2026-01-02',
    coverImage: 'cover.png',
    tags: ['旧标签']
  }, null, 2), 'utf8')
  fs.writeFileSync(path.join(modDir, 'tags.json'), JSON.stringify({
    qaqm: { modBroken: true, brokenReason: '历史崩溃' },
    lz: { modBroken: true, brokenReason: '历史崩溃' },
    tags: ['旧标签']
  }, null, 2), 'utf8')
  fs.writeFileSync(path.join(modDir, '.lz_images', 'a.png'), 'image-a', 'utf8')
  fs.writeFileSync(path.join(modDir, 'cover.png'), 'cover-image', 'utf8')
  for (const [rel, content] of Object.entries(extra)) {
    const target = path.join(modDir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}

function readJson(filePath: string): any {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function emptyManifest(gameId: string): CloudManifestV1 {
  return {
    schemaVersion: 1,
    gameId,
    revision: 0,
    updatedAt: new Date().toISOString(),
    writerDeviceId: 'test-device',
    entries: {}
  }
}

function makeEntry(gameId: string, overrides: Partial<CloudManifestEntry> = {}): CloudManifestEntry {
  return {
    modKey: '角色A::ModA',
    characterName: '角色A',
    folderName: 'ModA',
    displayName: '测试Mod',
    archiveId: 'archive-1',
    archiveSha256: 'a'.repeat(64),
    archiveSize: 100,
    unpackedSize: 200,
    unpackedFileCount: 2,
    contentFingerprint: 'fingerprint-1',
    archivedAt: '2026-01-01T00:00:00.000Z',
    metaUpdatedAt: '2026-01-01T00:00:00.000Z',
    metaSnapshot: {},
    ...overrides
  }
}

interface FakePutFileOptions {
  signal?: AbortSignal
  onProgress?: (bytes: number, total: number) => void
}

class FakeWebDav implements CloudWebDavApi {
  public readonly manifests = new Map<string, CloudManifestV1>()
  public readonly blobs = new Map<string, Buffer>()
  public readonly calls: string[] = []
  public readonly deletedBlobs = new Map<string, Buffer>()
  public failNextCommit: Error | null = null
  /** 覆盖上传行为；一次消费后置空，便于模拟“中途中断 + 恢复后正常上传” */
  public onPut: ((relPath: string, localFile: string, options: FakePutFileOptions) => Promise<void> | void) | null = null
  /** 模拟“同步进行中任务启动”：在首次 commit 的 mutator 之后触发一次 */
  public onCommit: ((gameId: string) => void) | null = null
  public onCleanup:
    | ((options: CleanupOrphanBlobsOptions) => Promise<CleanupOrphanBlobsResult> | CleanupOrphanBlobsResult)
    | null = null
  public readonly cleanupCalls: CleanupOrphanBlobsOptions[] = []
  public readonly cleanupProtectedIds: string[][] = []
  /** 覆盖远端流式摘要读取，用于模拟同长度损坏或校验链路失败 */
  public onSha256: ((relPath: string, bytes: Buffer, options?: { signal?: AbortSignal; maxBytes?: number }) => Promise<{ sha256: string; bytes: number } | void> | { sha256: string; bytes: number } | void) | null = null

  public ensure(gameId: string): CloudManifestV1 {
    let manifest = this.manifests.get(gameId)
    if (!manifest) {
      manifest = emptyManifest(gameId)
      this.manifests.set(gameId, manifest)
    }
    return manifest
  }

  public seed(gameId: string, entries: CloudManifestEntry[]): void {
    const manifest = emptyManifest(gameId)
    for (const entry of entries) manifest.entries[entry.modKey] = entry
    this.manifests.set(gameId, manifest)
  }

  public async head(relPath: string): Promise<{ headers: Record<string, string | string[] | undefined> } | null> {
    this.calls.push(`head:${relPath}`)
    const bytes = this.blobs.get(relPath)
    return bytes ? { headers: { 'content-length': String(bytes.length) } } : null
  }

  public async getFileSha256(
    relPath: string,
    options: { signal?: AbortSignal; maxBytes?: number } = {}
  ): Promise<{ sha256: string; bytes: number }> {
    this.calls.push(`sha256:${relPath}`)
    const aborted = () => Object.assign(new Error('远端摘要读取已取消'), { name: 'AbortError' })
    if (options.signal?.aborted) throw aborted()
    const bytes = this.blobs.get(relPath)
    if (!bytes) throw Object.assign(new Error('远端 blob 不存在'), { code: 'CLOUD_WEBDAV_HTTP_ERROR' })
    if (options.maxBytes !== undefined && bytes.length > options.maxBytes) {
      throw Object.assign(new Error('远端归档超过预期字节数上限'), { code: 'CLOUD_SHA256_MISMATCH' })
    }
    const overridden = await this.onSha256?.(relPath, bytes, options)
    if (options.signal?.aborted) throw aborted()
    if (overridden) return overridden
    return { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }
  }

  public async getManifest(gameId: string): Promise<CloudManifestV1> {
    return structuredClone(this.ensure(gameId))
  }

  public async readManifestWithFallback(gameId: string): Promise<{ manifest: CloudManifestV1; rawText: string | null }> {
    return { manifest: structuredClone(this.ensure(gameId)), rawText: null }
  }

  public async commitManifestAtomic(
    gameId: string,
    mutator: (draft: CloudManifestV1) => void
  ): Promise<CloudManifestV1> {
    if (this.failNextCommit) {
      const err = this.failNextCommit
      this.failNextCommit = null
      throw err
    }
    this.calls.push(`commit:${gameId}`)
    const draft = structuredClone(this.ensure(gameId))
    mutator(draft)
    const hook = this.onCommit
    this.onCommit = null
    hook?.(gameId)
    draft.revision += 1
    draft.updatedAt = new Date().toISOString()
    this.manifests.set(gameId, draft)
    return structuredClone(draft)
  }

  public async putFile(relPath: string, localFile: string, options: FakePutFileOptions = {}): Promise<void> {
    this.calls.push(`put:${relPath}`)
    const bytes = fs.readFileSync(localFile)
    const behavior = this.onPut
    this.onPut = null
    if (behavior) {
      await behavior(relPath, localFile, options)
      return
    }
    options.onProgress?.(Math.floor(bytes.length / 2), bytes.length)
    options.onProgress?.(bytes.length, bytes.length)
    this.blobs.set(relPath, bytes)
  }

  public async delete(relPath: string): Promise<boolean> {
    this.calls.push(`delete:${relPath}`)
    const bytes = this.blobs.get(relPath)
    if (bytes) this.deletedBlobs.set(relPath, bytes)
    return this.blobs.delete(relPath)
  }

  public async cleanupOrphanBlobs(options: CleanupOrphanBlobsOptions): Promise<CleanupOrphanBlobsResult> {
    this.calls.push(`cleanup:${options.gameId}:${options.dryRun === true ? 'dry' : 'delete'}`)
    this.cleanupCalls.push(options)
    const protectedIds = new Set<string>(options.walArchiveIds || [])
    if (options.getProtectedArchiveIds) {
      for (const id of await options.getProtectedArchiveIds()) protectedIds.add(id)
    }
    this.cleanupProtectedIds.push([...protectedIds])
    if (this.onCleanup) return this.onCleanup(options)
    return {
      scannedCount: 0,
      orphanCount: 0,
      deletedCount: 0,
      skippedRecentCount: 0,
      freedBytes: 0,
      errors: [],
      planId: 'a'.repeat(64)
    }
  }
}

interface PackableArchive {
  entries: Array<{ relPath: string; data: string; mtimeMs: number; mode: number }>
}

interface HarnessOptions {
  cloud?: Partial<CloudArchiveConfig>
  games?: GameConfig[]
  packGate?: Promise<void>
  onPack?: () => void
  packCalls?: string[]
  baseModGuards?: Record<string, BaseModDisableGuard>
  creds?: Partial<CloudCredentialProvider>
  onTaskUpdate?: (task: CloudTaskState) => void
  isFixRunning?: () => boolean
  watcherPaused?: boolean
  now?: () => Date
  onExtract?: (opts: any, runDefault: () => Promise<any>) => Promise<any>
  wal?: Partial<CloudWalOps>
}

interface FakeWatcher {
  paused: boolean
  isPaused: () => boolean
  getSnapshot: () => { pausedByGame: boolean }
  subscribe: (listener: (change: { paused: boolean }) => void) => () => void
  setPaused: (paused: boolean) => void
}

interface Harness {
  service: CloudArchiveService
  webdav: FakeWebDav
  watcher: FakeWatcher
  packCalls: string[]
  packResults: Array<{ contentFingerprint: string; archiveSize: number; unpackedSize: number }>
  downloadCalls: string[]
  disabledCalls: CloudDisableModInput[]
  savedMeta: Array<{ dir: string; patch: Record<string, unknown> }>
  games: Record<string, GameConfig>
  roots: Record<string, string>
}

function setup(options: HarnessOptions = {}): Harness {
  const games: Record<string, GameConfig> = {}
  const roots: Record<string, string> = {}
  const gameList = options.games || [makeGame('zzz', path.join(tmpRoot, 'mods', 'zzz'))]
  for (const game of gameList) {
    games[game.id] = game
    roots[game.id] = game.modFolderPath
  }
  const webdav = new FakeWebDav()
  const packCalls = options.packCalls || []
  const packResults: Harness['packResults'] = []
  const downloadCalls: string[] = []
  const disabledCalls: CloudDisableModInput[] = []
  const savedMeta: Array<{ dir: string; patch: Record<string, unknown> }> = []
  const pauseListeners = new Set<(change: { paused: boolean }) => void>()
  const watcher: FakeWatcher = {
    paused: options.watcherPaused === true,
    isPaused() { return this.paused },
    getSnapshot() { return { pausedByGame: this.paused } },
    subscribe(listener) {
      pauseListeners.add(listener)
      return () => { pauseListeners.delete(listener) }
    },
    setPaused(paused: boolean) {
      this.paused = paused
      for (const listener of [...pauseListeners]) listener({ paused })
    }
  }

  const getGameContext = (gameId: string): CloudGameContext | null => {
    const game = games[gameId]
    if (!game) return null
    return {
      game,
      cloud: {
        enabled: true,
        backendProfile: 'standard_webdav',
        webdavUrl: 'https://dav.test/dav',
        remoteBasePath: '/LZ',
        username: 'user',
        deviceId: 'device',
        uploadLimitKBps: 0,
        pauseWhenGameRunning: true,
        autoSyncMetaOnChange: true,
        compressionLevel: 0,
        ...options.cloud
      },
      envRoot: path.join(tmpRoot, 'env', gameId)
    }
  }

  const packModArchive = async (opts: any) => {
    packCalls.push(opts.modDir)
    options.onPack?.()
    if (options.packGate) await options.packGate
    const scan = await scanModAssets(opts.modDir)
    const entries: PackableArchive['entries'] = []
    for (const relPath of scan.packRelPaths) {
      const full = path.join(opts.modDir, ...relPath.split('/'))
      let stat: fs.Stats
      try { stat = fs.lstatSync(full) } catch { continue }
      if (!stat.isFile()) continue
      entries.push({
        relPath,
        data: fs.readFileSync(full).toString('base64'),
        mtimeMs: stat.mtimeMs,
        mode: stat.mode & 0o777
      })
    }
    const bytes = Buffer.from(JSON.stringify({ entries }), 'utf8')
    fs.mkdirSync(path.dirname(opts.archivePath), { recursive: true })
    fs.writeFileSync(opts.archivePath, bytes)
    const result = {
      archivePath: opts.archivePath,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      archiveSize: bytes.length,
      unpackedSize: scan.unpackedSize,
      unpackedFileCount: scan.payloadFileCount,
      contentFingerprint: scan.contentFingerprint
    }
    packResults.push(result)
    return result
  }

  const extractModArchive = async (opts: any) => {
    const parsed = JSON.parse(fs.readFileSync(opts.archivePath, 'utf8')) as PackableArchive
    fs.mkdirSync(opts.stageDir, { recursive: true })
    for (const entry of parsed.entries) {
      const target = path.join(opts.stageDir, ...entry.relPath.split('/'))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, Buffer.from(entry.data, 'base64'))
      const date = new Date(entry.mtimeMs)
      fs.utimesSync(target, date, date)
    }
    return {
      entriesCount: parsed.entries.length,
      totalUnpackedBytes: parsed.entries.reduce((sum, e) => sum + Buffer.from(e.data, 'base64').length, 0),
      allocatedBytes: 0,
      maxDepthObserved: 1
    }
  }

  const primitives: Partial<CloudArchivePrimitives> = {
    packModArchive: packModArchive as any,
    extractModArchive: (async (opts: any) => {
      if (options.onExtract) return options.onExtract(opts, () => extractModArchive(opts))
      return extractModArchive(opts)
    }) as any
  }

  const downloader: CloudBlobDownloader = {
    async downloadFile(relPath, localFile, onProgress, signal) {
      if (signal?.aborted) throw Object.assign(new Error('下载已取消'), { name: 'AbortError' })
      downloadCalls.push(relPath)
      const bytes = webdav.blobs.get(relPath)
      if (!bytes) throw new Error(`远端 blob 不存在: ${relPath}`)
      fs.mkdirSync(path.dirname(localFile), { recursive: true })
      fs.writeFileSync(localFile, bytes)
      onProgress?.(bytes.length, bytes.length)
    }
  }

  const credentials: CloudCredentialProvider = {
    async getWebDavPassword() { return 'webdav-pass' },
    async getArchivePassword() { return 'archive-pass' },
    ...options.creds
  }

  const modOps: CloudModOps = {
    getModDetails(modFullPath): CloudModDetails {
      const metadata = (() => {
        try { return readJson(path.join(modFullPath, 'mod.json')) } catch { return {} }
      })()
      const folder = path.basename(modFullPath).replace(/^DISABLED_/, '')
      const cover = typeof metadata.coverImage === 'string'
        ? path.join(modFullPath, metadata.coverImage)
        : null
      return {
        name: String(metadata.name || folder),
        folderName: folder,
        characterName: path.basename(path.dirname(modFullPath)),
        enabled: !path.basename(modFullPath).startsWith('DISABLED_'),
        fullPath: modFullPath,
        metadata,
        baseModInfo: options.baseModGuards?.[folder] ? { namespace: options.baseModGuards[folder].namespace } : null,
        coverPath: cover
      }
    },
    async disableMod(input): Promise<CloudDisableModResult> {
      disabledCalls.push(input)
      const base = path.basename(input.modFullPath)
      if (base.startsWith('DISABLED_')) return { success: true, newFullPath: input.modFullPath }
      const target = path.join(path.dirname(input.modFullPath), `DISABLED_${base}`)
      if (fs.existsSync(target)) return { success: false, error: '目标目录已存在' }
      fs.renameSync(input.modFullPath, target)
      return { success: true, newFullPath: target }
    },
    saveModMetadata(dir, patch): boolean {
      savedMeta.push({ dir, patch })
      const filePath = path.join(dir, 'mod.json')
      let meta: Record<string, unknown> = {}
      try { meta = readJson(filePath) } catch { meta = {} }
      fs.writeFileSync(filePath, JSON.stringify({ ...meta, ...patch }, null, 2), 'utf8')
      return true
    },
    getBaseModDisableGuard(characterName, modRawName) {
      return options.baseModGuards?.[modRawName] || null
    }
  }

  const service = new CloudArchiveService({
    getGameContext,
    webdav,
    downloader,
    credentials,
    modOps,
    watcher,
    primitives,
    wal: options.wal ? ({ ...cloudWal, ...options.wal } as CloudWalOps) : undefined,
    isFixRunning: options.isFixRunning,
    onTaskUpdate: options.onTaskUpdate,
    pausePollIntervalMs: 5,
    now: options.now || (() => new Date())
  })

  return {
    service,
    webdav,
    watcher,
    packCalls,
    packResults,
    downloadCalls,
    disabledCalls,
    savedMeta,
    games,
    roots
  }
}

async function archive(service: CloudArchiveService, input: Partial<Parameters<CloudArchiveService['enqueueArchive']>[0]> = {}) {
  const taskId = service.enqueueArchive({
    gameId: 'zzz',
    characterName: '角色A',
    modName: 'ModA',
    ...input
  })
  return service.waitForTask(taskId)
}

function expectErrorCode(fn: () => unknown, code: string): void {
  try {
    fn()
    throw new Error('预期抛出错误，但调用成功')
  } catch (err: any) {
    expect(err.code).toBe(code)
  }
}

describe('CloudArchiveService 归档 / 秒归档 / 二次归档（T15）', () => {
  it('启用态先规范停用，BaseMod 固化，写出 archived 骨架并提交清单', async () => {
    const h = setup({
      baseModGuards: {
        ModA: { namespace: 'base-ns', enabledDependents: [], scanTruncated: false, needsConfirm: false }
      }
    })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    // 锁定快照里混入一条含 = 的非法值，验证清单侧会过滤而不是原样带走
    const lockModJsonPath = path.join(h.roots.zzz, '角色A', 'ModA', 'mod.json')
    const lockSeededMeta = readJson(lockModJsonPath)
    lockSeededMeta.persistLock = {
      lockedAt: '2026-01-02T00:00:00.000Z',
      values: { 'Outfit\\Main\\hair': '2', 'Outfit\\Main\\body': '1=2' }
    }
    fs.writeFileSync(lockModJsonPath, JSON.stringify(lockSeededMeta, null, 2), 'utf8')

    const result = await archive(h.service)

    expect(result.phase).toBe('completed')
    expect(result.errorCode).toBeUndefined()
    expect(result.cancelDeferred).toBeFalsy()
    expect(h.disabledCalls).toHaveLength(1)
    expect(h.packCalls).toHaveLength(1)

    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(fs.existsSync(path.join(h.roots.zzz, '角色A', 'ModA'))).toBe(false)
    const meta = readJson(path.join(disabledDir, 'mod.json'))
    expect(meta.cloudArchive.status).toBe('archived')
    expect(meta.baseMod).toBe(true)
    expect(meta.name).toBe('测试Mod')
    expect(meta.description).toBe('旧描述')
    expect(fs.existsSync(path.join(disabledDir, '.lz_images', 'a.png'))).toBe(true)
    expect(fs.existsSync(path.join(disabledDir, 'cover.png'))).toBe(true)
    expect(fs.existsSync(path.join(disabledDir, 'mod.ini'))).toBe(false)
    expect(fs.existsSync(path.join(disabledDir, 'texture.dds'))).toBe(false)

    const manifest = await h.webdav.getManifest('zzz')
    const entry = manifest.entries['角色A::ModA']
    expect(entry).toBeTruthy()
    expect(entry.archiveId).toBe(meta.cloudArchive.archiveId)
    expect(entry.metaSnapshot.name).toBe('测试Mod')
    expect(entry.metaSnapshot.baseMod).toBe(true)
    expect(entry.metaSnapshot.coverFileName).toBe('cover.png')
    // 锁定快照要跟着清单走，同时过滤掉会破坏 ini 解析的值
    expect(entry.metaSnapshot.persistLock?.values['outfit\\main\\hair']).toBe('2')
    expect(entry.metaSnapshot.persistLock?.values['outfit\\main\\body']).toBeUndefined()
    expect(h.webdav.blobs.has(`zzz/blobs/${entry.archiveId}.7z`)).toBe(true)

    const walDir = path.join(tmpRoot, 'appdata', 'LZ Manager', 'cloud-wal')
    expect(fs.existsSync(walDir) ? fs.readdirSync(walDir) : []).toEqual([])

    // 同机骨架再次拉取清单时应识别为已链接，不得用空业务指纹判冲突
    const rebuilt = await h.service.rebuildIndexFromRemote('zzz')
    expect(rebuilt.conflicts).toEqual([])
    expect(rebuilt.linked).toContain('角色A::ModA')
  })

  it('恢复后指纹未变且远端 HEAD 匹��时秒归档：跳过打包与上传', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    const first = await archive(h.service)
    expect(first.phase).toBe('completed')
    const firstEntry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']

    const restored = await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    expect(restored.phase).toBe('completed')

    const packCount = h.packCalls.length
    const putCount = h.webdav.calls.filter((call) => call.startsWith('put:')).length
    const second = await archive(h.service)

    expect(second.phase).toBe('completed')
    expect(second.instantArchive).toBe(true)
    expect(h.packCalls).toHaveLength(packCount)
    expect(h.webdav.calls.filter((call) => call.startsWith('put:'))).toHaveLength(putCount)
    const secondEntry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(secondEntry.archiveId).toBe(firstEntry.archiveId)
  })

  it('业务文件变化后二次归档签发新 archiveId，旧 blob 未被覆写', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)
    const firstEntry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    const oldRel = `zzz/blobs/${firstEntry.archiveId}.7z`
    const oldBytes = Buffer.from(h.webdav.blobs.get(oldRel)!)

    await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    fs.writeFileSync(path.join(h.roots.zzz, '角色A', 'DISABLED_ModA', 'texture.dds'), 'changed-payload', 'utf8')
    const putCountBefore = h.webdav.calls.filter((call) => call.startsWith('put:')).length

    const second = await archive(h.service)
    expect(second.phase).toBe('completed')
    expect(second.instantArchive).toBeFalsy()
    expect(h.webdav.calls.filter((call) => call.startsWith('put:'))).toHaveLength(putCountBefore + 1)

    const secondEntry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(secondEntry.archiveId).not.toBe(firstEntry.archiveId)
    const newRel = `zzz/blobs/${secondEntry.archiveId}.7z`
    expect(h.webdav.blobs.has(newRel)).toBe(true)
    // 旧 blob 只允许异步 DELETE，绝不能被新包覆写
    expect(h.webdav.blobs.get(oldRel)?.equals(oldBytes)).toBe(true)
  })
})

describe('CloudArchiveService 上传后远端内容核验', () => {
  it('上传与长度检查通过后读取远端实际摘要，再进入 WAL 与清单提交', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)

    const result = await archive(h.service)

    expect(result.phase).toBe('completed')
    const putCall = h.webdav.calls.findIndex((call) => call.startsWith('put:'))
    const headCall = h.webdav.calls.findIndex((call) => call.startsWith('head:'))
    const shaCall = h.webdav.calls.findIndex((call) => call.startsWith('sha256:'))
    const commitCall = h.webdav.calls.findIndex((call) => call === 'commit:zzz')
    expect(putCall).toBeGreaterThan(-1)
    expect(headCall).toBeGreaterThan(putCall)
    expect(shaCall).toBeGreaterThan(headCall)
    expect(commitCall).toBeGreaterThan(shaCall)
  })

  it('远端同为原长度但内容被替换时拒绝提交清单、不交换目录，本地 Mod 原样保留', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    h.webdav.onPut = (relPath, localFile) => {
      const good = fs.readFileSync(localFile)
      const corrupted = Buffer.from(good)
      corrupted[Math.floor(corrupted.length / 2)] ^= 0xff
      h.webdav.blobs.set(relPath, corrupted)
    }

    const result = await archive(h.service)

    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_SHA256_MISMATCH')
    expect((await h.webdav.getManifest('zzz')).entries).toEqual({})
    expect(h.webdav.calls.some((call) => call === 'commit:zzz')).toBe(false)
    // 归档前会按规范先停用；失败发生在交换之前，因此仅是 DISABLED_ 原目录，业务文件未动
    const untouched = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(fs.existsSync(modDir)).toBe(false)
    expect(fs.readFileSync(path.join(untouched, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(untouched, 'texture.dds'), 'utf8')).toBe('payload-bytes')
    expect(fs.existsSync(path.join(untouched, 'mod.json'))).toBe(true)
    expect(cloudWal.listPendingTransactions()).toEqual([])
  })

  it('上传后远端摘要读取失败时失败关闭，不把无法验证的 blob 写进清单', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    h.webdav.onSha256 = () => {
      throw Object.assign(new Error('verify readback failed'), { code: 'CLOUD_WEBDAV_HTTP_ERROR' })
    }

    const result = await archive(h.service)

    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect((await h.webdav.getManifest('zzz')).entries).toEqual({})
    expect(h.webdav.calls.some((call) => call === 'commit:zzz')).toBe(false)
    const untouched = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(fs.existsSync(modDir)).toBe(false)
    expect(fs.readFileSync(path.join(untouched, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(untouched, 'texture.dds'), 'utf8')).toBe('payload-bytes')
    expect(cloudWal.listPendingTransactions()).toEqual([])
  })

  it('上传后摘要校验途中游戏启动会中止读取；恢复后重新打包上传，第二次核验通过才完成', async () => {
    const entered = deferredGate()
    let firstVerification = true
    let h!: Harness
    h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    h.webdav.onSha256 = async (_relPath, _bytes, options) => {
      if (!firstVerification) return
      firstVerification = false
      entered.resolve()
      await new Promise<void>((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('远端摘要校验已取消'), { name: 'AbortError' }))
        if (options?.signal?.aborted) abort()
        else options?.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    const taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    await entered.promise
    expect(h.service.getTask(taskId)?.finished).toBeFalsy()

    h.watcher.setPaused(true)
    await vi.waitFor(() => expect(h.service.getTask(taskId)?.phase).toBe('paused_by_game'))
    expect(h.service.getTask(taskId)?.finished).toBeFalsy()
    expect((await h.webdav.getManifest('zzz')).entries).toEqual({})
    const untouched = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(fs.existsSync(modDir)).toBe(false)
    expect(fs.readFileSync(path.join(untouched, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(untouched, 'texture.dds'), 'utf8')).toBe('payload-bytes')

    h.watcher.setPaused(false)
    const result = await h.service.waitForTask(taskId)
    expect(result.phase).toBe('completed')
    expect(h.webdav.calls.filter((call) => call.startsWith('sha256:'))).toHaveLength(2)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    const stored = h.webdav.blobs.get(`zzz/blobs/${entry.archiveId}.7z`)!
    expect(crypto.createHash('sha256').update(stored).digest('hex')).toBe(entry.archiveSha256)
  })
})

describe('CloudArchiveService 恢复本地骨架优先（T16）', () => {
  it('业务文件回填，本地 mod.json / tags / .lz_images 新值保留，状态置 local_synced', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)

    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const localMeta = readJson(path.join(disabledDir, 'mod.json'))
    localMeta.description = '归档后的新描述'
    localMeta.name = '新名字'
    fs.writeFileSync(path.join(disabledDir, 'mod.json'), JSON.stringify(localMeta, null, 2), 'utf8')
    fs.writeFileSync(path.join(disabledDir, 'tags.json'), JSON.stringify({
      qaqm: { custom: 'new' },
      lz: { custom: 'new' },
      tags: ['新标签']
    }, null, 2), 'utf8')
    fs.writeFileSync(path.join(disabledDir, '.lz_images', 'b.png'), 'image-b', 'utf8')

    const result = await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    expect(result.phase).toBe('completed')
    expect(h.downloadCalls).toHaveLength(1)

    const restoredDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(fs.readFileSync(path.join(restoredDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(restoredDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
    const meta = readJson(path.join(restoredDir, 'mod.json'))
    expect(meta.description).toBe('归档后的新描述')
    expect(meta.name).toBe('新名字')
    expect(meta.cloudArchive.status).toBe('local_synced')
    expect(readJson(path.join(restoredDir, 'tags.json')).tags).toEqual(['新标签'])
    expect(fs.existsSync(path.join(restoredDir, '.lz_images', 'a.png'))).toBe(true)
    expect(fs.existsSync(path.join(restoredDir, '.lz_images', 'b.png'))).toBe(true)
  })

  it('SHA 校验失败时 task failed 且本地骨架原样保留', async () => {
    const h = setup()
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    await archive(h.service)
    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const before = readJson(path.join(disabledDir, 'mod.json'))
    const blobPath = `zzz/blobs/${before.cloudArchive.archiveId}.7z`
    h.webdav.blobs.set(blobPath, Buffer.from('tampered'))

    const result = await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))

    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_SHA256_MISMATCH')
    expect(readJson(path.join(disabledDir, 'mod.json')).description).toBe('旧描述')
    expect(fs.existsSync(path.join(disabledDir, 'mod.ini'))).toBe(false)
  })
})

describe('CloudArchiveService 换机重建（T17）', () => {
  it('本地缺失建 DISABLED_ 骨架；非法封面拒绝；同名异指纹进 conflicts', async () => {
    const h = setup()
    const root = h.roots.zzz
    const skelDir = path.join(root, '角色B', 'DISABLED_Skel')
    const evilDir = path.join(root, '角色B', 'DISABLED_Evil')
    const conflictDir = path.join(root, '角色B', 'DISABLED_Conflict')
    const sameDir = path.join(root, '角色B', 'DISABLED_Same')
    writeModFiles(conflictDir, { 'other.ini': 'different' })
    writeModFiles(sameDir)
    const sameScan = await scanModAssets(sameDir)

    h.webdav.seed('zzz', [
      makeEntry('zzz', {
        modKey: '角色B::Skel',
        characterName: '角色B',
        folderName: 'Skel',
        displayName: 'Skel',
        metaSnapshot: {
          name: '骨架名', originalName: '原名', baseMod: true,
          modBroken: true, brokenReason: '坏了', brokenDate: '2026-02-01',
          tags: ['t1'], coverFileName: 'images/cover.png',
          // 远端清单是不可信输入：合法键保留，非法值被清洗掉
          persistLock: { lockedAt: '2026-01-01', values: { 'Outfit\\Main\\hair': '3', 'Outfit\\Main\\body': 'x;y' } }
        }
      }),
      makeEntry('zzz', {
        modKey: '角色B::Evil',
        characterName: '角色B',
        folderName: 'Evil',
        displayName: 'Evil',
        metaSnapshot: { name: 'Evil', coverFileName: '../evil.png' }
      }),
      makeEntry('zzz', {
        modKey: '角色B::Conflict',
        characterName: '角色B',
        folderName: 'Conflict',
        displayName: 'Conflict',
        contentFingerprint: 'not-the-local-one'
      }),
      makeEntry('zzz', {
        modKey: '角色B::Same',
        characterName: '角色B',
        folderName: 'Same',
        displayName: 'Same',
        contentFingerprint: sameScan.contentFingerprint
      }),
      makeEntry('zzz', {
        modKey: '角色B::Gone',
        characterName: '角色B',
        folderName: 'Gone',
        deleted: true,
        deletedAt: '2026-03-01T00:00:00.000Z'
      })
    ])

    const result = await h.service.rebuildIndexFromRemote('zzz')

    expect(result.created.sort()).toEqual(['角色B::Evil', '角色B::Skel'])
    expect(result.conflicts).toEqual([{ modKey: '角色B::Conflict', reason: 'fingerprint-mismatch' }])
    expect(result.skipped).toEqual(['角色B::Gone'])
    expect(result.linked).toEqual(['角色B::Same'])

    const skelMeta = readJson(path.join(skelDir, 'mod.json'))
    expect(skelMeta.name).toBe('骨架名')
    expect(skelMeta.originalName).toBe('原名')
    expect(skelMeta.baseMod).toBe(true)
    expect(skelMeta.modBroken).toBe(true)
    expect(skelMeta.brokenReason).toBe('坏了')
    expect(skelMeta.cloudArchive.status).toBe('archived')
    expect(skelMeta.coverImage).toBe('images/cover.png')
    // 骨架要能带上锁定值，否则跨设备恢复后「固定参数」就丢了
    expect(skelMeta.persistLock.values).toEqual({ 'outfit\\main\\hair': '3' })
    const skelTags = readJson(path.join(skelDir, 'tags.json'))
    expect(skelTags.qaqm.modBroken).toBe(true)
    expect(skelTags.lz.modBroken).toBe(true)
    expect(skelTags.tags).toEqual(['t1'])

    const evilMeta = readJson(path.join(evilDir, 'mod.json'))
    expect(evilMeta.coverImage).toBeUndefined()
    expect(fs.existsSync(path.join(root, 'evil.png'))).toBe(false)

    expect(readJson(path.join(conflictDir, 'mod.json')).cloudArchive).toBeUndefined()
    const sameMeta = readJson(path.join(sameDir, 'mod.json'))
    expect(sameMeta.cloudArchive.status).toBe('local_synced')
  })
})

describe('CloudArchiveService 跨游戏任务绑定（T21）', () => {
  it('任务中途切换 activeGame 不影响绑定的 modRoot/envRoot', async () => {
    const zzzRoot = path.join(tmpRoot, 'mods', 'zzz')
    const wuwaRoot = path.join(tmpRoot, 'mods', 'wuwa')
    const games = [makeGame('zzz', zzzRoot), makeGame('wuwa', wuwaRoot)]
    let activeGameId = 'zzz'
    const h = setup({
      games,
      onPack: () => { activeGameId = 'wuwa' }
    })
    writeModFiles(path.join(zzzRoot, '角色A', 'ModA'))

    const result = await archive(h.service)

    expect(result.phase).toBe('completed')
    expect(activeGameId).toBe('wuwa')
    expect(h.disabledCalls).toHaveLength(1)
    expect(h.disabledCalls[0].modRoot).toBe(zzzRoot)
    expect(h.disabledCalls[0].envRoot).toBe(path.join(tmpRoot, 'env', 'zzz'))
    expect(fs.existsSync(path.join(zzzRoot, '角色A', 'DISABLED_ModA'))).toBe(true)
    expect(fs.existsSync(path.join(wuwaRoot, '角色A', 'DISABLED_ModA'))).toBe(false)
    const put = h.webdav.calls.find((call) => call.startsWith('put:'))!
    expect(put.startsWith('put:zzz/blobs/')).toBe(true)
  })
})

describe('CloudArchiveService 前置守卫', () => {
  it('云端未启用 / 修复中 / 越界路径 / 同 Mod 单飞各自拒绝', async () => {
    const disabled = setup({ cloud: { enabled: false } })
    await expect(async () => disabled.service.enqueueArchive({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    })).rejects.toMatchObject({ code: 'CLOUD_NOT_CONFIGURED' })

    const fixing = setup({ isFixRunning: () => true })
    writeModFiles(path.join(fixing.roots.zzz, '角色A', 'ModA'))
    await expect(async () => fixing.service.enqueueArchive({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    })).rejects.toMatchObject({ code: 'CLOUD_FIX_RUNNING_CONFLICT' })

    const escaping = setup()
    writeModFiles(path.join(escaping.roots.zzz, '角色A', 'ModA'))
    await expect(async () => escaping.service.enqueueArchive({
      gameId: 'zzz',
      characterName: '角色A',
      modName: 'ModA',
      modFullPath: path.join(tmpRoot, 'outside', 'ModA')
    })).rejects.toMatchObject({ code: 'CLOUD_INVALID_PATH' })
    expect(escaping.packCalls).toHaveLength(0)

    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const busy = setup({ packGate: gate })
    writeModFiles(path.join(busy.roots.zzz, '角色A', 'ModA'))
    busy.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    await vi.waitFor(() => expect(busy.packCalls).toHaveLength(1))
    expect(busy.service.isModLocked('zzz', busy.packCalls[0])).toBe(true)
    expect(busy.service.hasRunningDiskTaskForGame('zzz')).toBe(true)
    expectErrorCode(() => busy.service.enqueueArchive({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }), 'CLOUD_MOD_BUSY')
    release()
    await vi.waitFor(() => expect(busy.service.hasRunningCloudTasks()).toBe(false))
  })

  it('磁盘剩余空间不足时任务 failed，不打包', async () => {
    const h = setup()
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    vi.spyOn(fs.promises as any, 'statfs').mockResolvedValue({ bavail: 0, bsize: 1 })
    const result = await archive(h.service)
    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_DISK_SPACE_INSUFFICIENT')
    expect(h.packCalls).toHaveLength(0)
  })

  it('异步 statfs 拒绝时回退同步探测，空间充足则照常归档', async () => {
    const h = setup()
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    vi.spyOn(fs.promises as any, 'statfs').mockRejectedValue(new Error('ENOSYS'))
    const statfsSync = vi.spyOn(fs as any, 'statfsSync').mockReturnValue({ bavail: 1_000_000, bsize: 4096 })
    const result = await archive(h.service)
    expect(result.phase).toBe('completed')
    expect(statfsSync).toHaveBeenCalled()
    expect(h.packCalls).toHaveLength(1)
  })

  it('同步回退明确报空间不足时仍判 insufficient，任务 failed 且不打包、不停用', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    vi.spyOn(fs.promises as any, 'statfs').mockRejectedValue(new Error('ENOSYS'))
    vi.spyOn(fs as any, 'statfsSync').mockReturnValue({ bavail: 0, bsize: 4096 })
    const result = await archive(h.service)
    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_DISK_SPACE_INSUFFICIENT')
    expect(h.packCalls).toHaveLength(0)
    expect(h.disabledCalls).toHaveLength(0)
    expect(fs.existsSync(modDir)).toBe(true)
  })

  it('异步与同步探测都不可用时归档失败关闭，不打包也不留下半停用状态', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    const asyncSpy = vi.spyOn(fs.promises as any, 'statfs').mockRejectedValue(new Error('ENOSYS'))
    vi.spyOn(fs as any, 'statfsSync').mockImplementation(() => { throw new Error('ENOSYS') })
    const result = await archive(h.service)
    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_DISK_SPACE_CHECK_UNAVAILABLE')
    expect(result.errorMessage).toContain('无法确认')
    expect(h.packCalls).toHaveLength(0)
    expect(h.disabledCalls).toHaveLength(0)
    expect(fs.existsSync(modDir)).toBe(true)
    expect(asyncSpy).toHaveBeenCalled()
  })

  it('异步 statfs 拒绝但同步回退可用时恢复仍可完成', async () => {
    const h = setup()
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    const archived = await archive(h.service)
    expect(archived.phase).toBe('completed')
    vi.spyOn(fs.promises as any, 'statfs').mockRejectedValue(new Error('ENOSYS'))
    vi.spyOn(fs as any, 'statfsSync').mockReturnValue({ bavail: 1_000_000, bsize: 4096 })
    const restored = await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    expect(restored.phase).toBe('completed')
    expect(h.downloadCalls).toHaveLength(1)
  })

  it('恢复前无法确认磁盘空间时 fail-closed，不下载、不改本地骨架', async () => {
    const h = setup()
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    const archived = await archive(h.service)
    expect(archived.phase).toBe('completed')
    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const metaBefore = fs.readFileSync(path.join(disabledDir, 'mod.json'), 'utf8')
    const asyncSpy = vi.spyOn(fs.promises as any, 'statfs').mockRejectedValue(new Error('ENOSYS'))
    const syncSpy = vi.spyOn(fs as any, 'statfsSync').mockImplementation(() => { throw new Error('ENOSYS') })
    const result = await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_DISK_SPACE_CHECK_UNAVAILABLE')
    expect(result.errorMessage).toContain('无法确认')
    expect(asyncSpy).toHaveBeenCalled()
    expect(syncSpy).toHaveBeenCalled()
    expect(h.downloadCalls).toHaveLength(0)
    expect(fs.readFileSync(path.join(disabledDir, 'mod.json'), 'utf8')).toBe(metaBefore)
    expect(fs.existsSync(path.join(disabledDir, 'mod.ini'))).toBe(false)
  })

  it('凭据缺失时任务 failed，不打包', async () => {
    const h = setup({ creds: { getArchivePassword: async () => null } })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    const result = await archive(h.service)
    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_SECRETS_MISSING')
    expect(h.packCalls).toHaveLength(0)
    expect(h.disabledCalls).toHaveLength(0)
  })

  it('归档密码未设置时 archive 入口在建任务前拒绝，IPC 可直接返回 ok:false', async () => {
    const h = setup({ creds: { getArchivePassword: async () => null } })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))

    await expect(h.service.archive({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    })).rejects.toMatchObject({
      code: 'CLOUD_SECRETS_MISSING',
      message: '归档密码未配置，请先在设置页保存归档包密码'
    })

    expect(h.service.listTasks()).toHaveLength(0)
    expect(h.packCalls).toHaveLength(0)
    expect(h.disabledCalls).toHaveLength(0)
  })

  it('归档密码未设置时 restore 入口同样在建任务前拒绝', async () => {
    const h = setup({ creds: { getArchivePassword: async () => null } })
    fs.mkdirSync(path.join(h.roots.zzz, '角色A', 'DISABLED_ModA'), { recursive: true })

    await expect(h.service.restore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    })).rejects.toMatchObject({ code: 'CLOUD_SECRETS_MISSING' })

    expect(h.service.listTasks()).toHaveLength(0)
    expect(h.downloadCalls).toHaveLength(0)
  })

  it('游戏运行时停在 paused_by_game，恢复后继续；取消则不打包', async () => {
    const phases: string[] = []
    const h2 = setup({
      watcherPaused: true,
      onTaskUpdate: (task) => {
        phases.push(task.phase)
        if (task.phase === 'paused_by_game') h2.watcher.paused = false
      }
    })
    writeModFiles(path.join(h2.roots.zzz, '角色A', 'ModA'))
    const taskId = h2.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    const result = await h2.service.waitForTask(taskId)
    expect(result.phase).toBe('completed')
    expect(phases).toContain('paused_by_game')
    expect(h2.packCalls).toHaveLength(1)

    // 取消：保持暂停，任务进入 paused_by_game 后取消
    const h3 = setup({ watcherPaused: true })
    writeModFiles(path.join(h3.roots.zzz, '角色A', 'ModB'))
    const cancelId = h3.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModB' })
    await vi.waitFor(() => expect(h3.service.getTask(cancelId)?.phase).toBe('paused_by_game'))
    expect(h3.service.cancelTask(cancelId)).toBe(true)
    const cancelled = await h3.service.waitForTask(cancelId)
    expect(cancelled.phase).toBe('cancelled')
    expect(h3.packCalls).toHaveLength(0)
    expect(h3.watcher.paused).toBe(true)
  })

  it('BaseMod 有启用依赖时需确认；确认后继续归档', async () => {
    const guard: BaseModDisableGuard = {
      namespace: 'base/lz',
      enabledDependents: ['角色A/DISABLED_Dep'],
      scanTruncated: false,
      needsConfirm: true,
      reason: '存在启用依赖'
    }
    const h = setup({ baseModGuards: { ModA: guard } })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))

    const blocked = await archive(h.service)
    expect(blocked.phase).toBe('failed')
    expect(blocked.errorCode).toBe('CLOUD_BASE_MOD_CONFIRM_REQUIRED')
    expect(h.disabledCalls).toHaveLength(0)
    expect(h.packCalls).toHaveLength(0)
    const task = h.service.getTask(blocked.taskId)!
    expect(task.errorCode).toBe('CLOUD_BASE_MOD_CONFIRM_REQUIRED')
    // 依赖清单通过任务附加信息暴露（CloudTaskState 契约不变）
    expect(h.service.getTaskErrorDetails(blocked.taskId)).toMatchObject({
      namespace: 'base/lz',
      dependents: ['角色A/DISABLED_Dep']
    })
    expect(task.errorMessage).toContain('需要确认')

    const confirmed = await archive(h.service, { confirmBaseModDisable: true })
    expect(confirmed.phase).toBe('completed')
    expect(h.disabledCalls).toHaveLength(1)
  })
})

describe('CloudArchiveService 清单原语与改名契约', () => {
  it('墓碑、键迁移、archived 禁改名、离线待迁移标记', async () => {
    const h = setup()
    h.webdav.seed('zzz', [
      makeEntry('zzz', { modKey: '角色A::Old', characterName: '角色A', folderName: 'Old' })
    ])

    expect(await h.service.markDeleted('zzz', '角色A::Old')).toBe(true)
    let manifest = await h.webdav.getManifest('zzz')
    expect(manifest.entries['角色A::Old'].deleted).toBe(true)
    expect(manifest.entries['角色A::Old'].deletedAt).toBeTruthy()
    expect(await h.service.markDeleted('zzz', '角色A::Missing')).toBe(false)

    h.webdav.seed('zzz', [
      makeEntry('zzz', { modKey: '角色A::Old', archiveId: 'same-archive' })
    ])
    const migrated = await h.service.migrateManifestKey('zzz', '角色A::Old', {
      characterName: '角色B',
      folderName: 'New',
      displayName: '新名字'
    })
    expect(migrated.modKey).toBe('角色B::New')
    expect(migrated.archiveId).toBe('same-archive')
    manifest = await h.webdav.getManifest('zzz')
    expect(manifest.entries['角色A::Old'].deleted).toBe(true)
    expect(manifest.entries['角色B::New'].displayName).toBe('新名字')

    const archivedDir = path.join(h.roots.zzz, '角色A', 'DISABLED_Archived')
    fs.mkdirSync(archivedDir, { recursive: true })
    fs.writeFileSync(path.join(archivedDir, 'mod.json'), JSON.stringify({
      cloudArchive: { schemaVersion: 1, status: 'archived', archiveId: 'x', archiveSha256: 'a'.repeat(64), archiveSize: 1, unpackedSize: 1, unpackedFileCount: 1, contentFingerprint: 'f', archivedAt: '', metaUpdatedAt: '' }
    }), 'utf8')
    expectErrorCode(() => h.service.assertRenameAllowed(archivedDir), 'MOD_CLOUD_ARCHIVED')

    const syncedDir = path.join(h.roots.zzz, '角色A', 'DISABLED_Synced')
    fs.mkdirSync(syncedDir, { recursive: true })
    fs.writeFileSync(path.join(syncedDir, 'mod.json'), JSON.stringify({
      cloudArchive: { schemaVersion: 1, status: 'local_synced', archiveId: 'x', archiveSha256: 'a'.repeat(64), archiveSize: 1, unpackedSize: 1, unpackedFileCount: 1, contentFingerprint: 'f', archivedAt: '', metaUpdatedAt: '', metaDirty: false }
    }), 'utf8')
    expect(h.service.markPendingKeyMigration(syncedDir, '角色A::Old')).toBe(true)
    const meta = readJson(path.join(syncedDir, 'mod.json'))
    expect(meta.cloudArchive.pendingKeyMigrationFrom).toBe('角色A::Old')
    expect(meta.cloudArchive.metaDirty).toBe(true)
    expect(() => h.service.assertRenameAllowed(syncedDir)).not.toThrow()
  })
})

describe('CloudArchiveService swapped 事务续传', () => {
  const resumeBlob = Buffer.alloc(12, 1)
  const resumeBlobSha256 = crypto.createHash('sha256').update(resumeBlob).digest('hex')

  function swappedArchiveTx(txId: string): { modDir: string; backupDir: string } {
    const root = path.join(tmpRoot, 'mods', 'zzz')
    const modDir = path.join(root, '角色A', 'ModR')
    fs.mkdirSync(modDir, { recursive: true })
    fs.writeFileSync(path.join(modDir, 'old.ini'), 'old', 'utf8')
    const siblings = cloudWal.buildSiblingPaths(modDir, txId)
    fs.mkdirSync(siblings.stageDir, { recursive: true })
    fs.writeFileSync(path.join(siblings.stageDir, 'mod.json'), JSON.stringify({
      name: '续传Mod',
      cloudArchive: { schemaVersion: 1, status: 'archived' }
    }), 'utf8')
    cloudWal.beginTransaction({
      txId,
      type: 'archive',
      gameId: 'zzz',
      modKey: '角色A::ModR',
      modDir,
      stageDir: siblings.stageDir,
      backupDir: siblings.backupDir,
      archiveId: 'archive-resume',
      archiveSha256: resumeBlobSha256,
      archiveSize: resumeBlob.length,
      unpackedSize: 20,
      unpackedFileCount: 1,
      contentFingerprint: 'fp-resume',
      manifestCommitted: false
    })
    cloudWal.updatePhase(txId, 'staging')
    return { modDir, backupDir: siblings.backupDir }
  }

  it('HEAD 验真后补提交清单并 complete，WAL 与 backup 清理', async () => {
    const txId = 'resume-ok'
    const { backupDir } = swappedArchiveTx(txId)
    const h = setup()
    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', Buffer.alloc(12, 1))
    const swapped = cloudWal.readTransaction(txId)!
    await cloudWal.atomicSwapModDir(swapped)
    expect(fs.existsSync(backupDir)).toBe(true)

    const result = await h.service.resumeSwappedTransactions()

    expect(result.completed).toContain(txId)
    expect(result.errors).toEqual([])
    const shaCall = h.webdav.calls.indexOf('sha256:zzz/blobs/archive-resume.7z')
    const commitCall = h.webdav.calls.indexOf('commit:zzz')
    expect(shaCall).toBeGreaterThan(-1)
    expect(commitCall).toBeGreaterThan(shaCall)
    const manifest = await h.webdav.getManifest('zzz')
    expect(manifest.entries['角色A::ModR'].archiveId).toBe('archive-resume')
    expect(manifest.entries['角色A::ModR'].metaSnapshot.name).toBe('续传Mod')
    expect(fs.existsSync(path.join(tmpRoot, 'appdata', 'LZ Manager', 'cloud-wal', `tx-${txId}.json`))).toBe(false)
    expect(fs.existsSync(backupDir)).toBe(false)
  })

  it('秒归档复用已被墓碑化的同 archiveId 且提交失败：续传应重建活跃清单条目，不能按幂等跳过', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    const first = await archive(h.service)
    expect(first.phase).toBe('completed')
    const archivedId = (await h.webdav.getManifest('zzz')).entries['角色A::ModA'].archiveId

    const restored = await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    expect(restored.phase).toBe('completed')

    // 远端删除只留下墓碑并保留 archiveId；blob DELETE 与本地 clearCloudArchiveMeta 都失败
    expect(await h.service.markDeleted('zzz', '角色A::ModA')).toBe(true)
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA']).toMatchObject({
      deleted: true,
      archiveId: archivedId
    })
    const archivedDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(readJson(path.join(archivedDir, 'mod.json')).cloudArchive).toMatchObject({
      status: 'local_synced',
      archiveId: archivedId
    })
    expect(h.webdav.blobs.has(`zzz/blobs/${archivedId}.7z`)).toBe(true)

    // 秒归档命中旧 blob，交换已完成但清单提交失败，留下 swapped + manifestCommitted=false WAL
    h.webdav.failNextCommit = new Error('manifest temporarily unavailable')
    const second = await archive(h.service, { forceReupload: false })
    expect(second.phase).toBe('failed')
    expect(second.instantArchive).toBe(true)
    const tx = cloudWal.readTransaction(second.taskId)!
    expect(tx).toMatchObject({
      phase: 'swapped',
      manifestCommitted: false,
      archiveId: archivedId
    })
    expect(readJson(path.join(archivedDir, 'mod.json')).cloudArchive).toMatchObject({
      status: 'archived',
      archiveId: archivedId
    })
    expect(fs.existsSync(path.join(tx.backupDir, 'mod.ini'))).toBe(true)

    const resumed = await h.service.resumeSwappedTransactions()

    expect(resumed.errors).toEqual([])
    expect(resumed.completed).toContain(second.taskId)
    expect(resumed.skipped).not.toContain(second.taskId)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry).toBeTruthy()
    expect(entry.deleted).not.toBe(true)
    expect(entry.deletedAt).toBeUndefined()
    expect(entry).toMatchObject({
      modKey: '角色A::ModA',
      archiveId: archivedId,
      archiveSha256: tx.archiveSha256,
      archiveSize: tx.archiveSize,
      unpackedSize: tx.unpackedSize,
      unpackedFileCount: tx.unpackedFileCount,
      contentFingerprint: tx.contentFingerprint
    })
    expect(entry.metaSnapshot.name).toBe('测试Mod')
    expect(cloudWal.readTransaction(second.taskId)).toBeNull()
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(readJson(path.join(archivedDir, 'mod.json')).cloudArchive).toMatchObject({
      status: 'archived',
      archiveId: archivedId
    })
    const rebuilt = await h.service.rebuildIndexFromRemote('zzz')
    expect(rebuilt.linked).toContain('角色A::ModA')
  })

  it('同 archiveId 的活跃清单条目仍按幂等 skipped 收尾，不重写清单', async () => {
    const txId = 'resume-active-same-id'
    const { backupDir } = swappedArchiveTx(txId)
    const h = setup()
    h.webdav.seed('zzz', [
      makeEntry('zzz', {
        modKey: '角色A::ModR',
        characterName: '角色A',
        folderName: 'ModR',
        displayName: '清单现有名',
        archiveId: 'archive-resume',
        archiveSha256: resumeBlobSha256,
        archiveSize: resumeBlob.length,
        metaSnapshot: { name: '清单现有名' }
      })
    ])
    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', resumeBlob)
    await cloudWal.atomicSwapModDir(cloudWal.readTransaction(txId)!)

    const result = await h.service.resumeSwappedTransactions()

    expect(result.errors).toEqual([])
    expect(result.completed).toEqual([txId])
    expect(result.skipped).toEqual([txId])
    expect(h.webdav.calls).not.toContain('commit:zzz')
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModR']
    expect(entry.displayName).toBe('清单现有名')
    expect(entry.metaSnapshot.name).toBe('清单现有名')
    expect(entry.deleted).toBeUndefined()
    expect(cloudWal.readTransaction(txId)).toBeNull()
    expect(fs.existsSync(backupDir)).toBe(false)
  })

  it('远端 blob 同为 12 字节但内容不同：拒绝补提交，保留 WAL、备份与原目录锁', async () => {
    const txId = 'resume-corrupt-same-length'
    const { modDir, backupDir } = swappedArchiveTx(txId)
    const h = setup()
    const corrupted = Buffer.from(resumeBlob)
    corrupted[5] ^= 0x80
    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', corrupted)
    await cloudWal.atomicSwapModDir(cloudWal.readTransaction(txId)!)

    const result = await h.service.resumeSwappedTransactions()

    expect(result.completed).toEqual([])
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toMatchObject({ txId, code: 'CLOUD_SHA256_MISMATCH' })
    expect(result.errors[0].message).toContain('SHA-256')
    expect(h.webdav.calls).toContain('sha256:zzz/blobs/archive-resume.7z')
    expect(h.webdav.calls).not.toContain('commit:zzz')
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModR']).toBeUndefined()
    expect(cloudWal.readTransaction(txId)).toMatchObject({ phase: 'swapped', manifestCommitted: false })
    expect(fs.readFileSync(path.join(backupDir, 'old.ini'), 'utf8')).toBe('old')
    expect(h.service.isModLocked('zzz', modDir)).toBe(true)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(true)
  })

  it('远端摘要读取暂时失败时不当成已校验，保留 WAL 与备份供下次续传', async () => {
    const txId = 'resume-sha-read-fails'
    const { modDir, backupDir } = swappedArchiveTx(txId)
    const h = setup()
    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', resumeBlob)
    h.webdav.onSha256 = () => {
      throw Object.assign(new Error('readback interrupted'), { code: 'CLOUD_WEBDAV_HTTP_ERROR' })
    }
    await cloudWal.atomicSwapModDir(cloudWal.readTransaction(txId)!)

    const result = await h.service.resumeSwappedTransactions()

    expect(result.completed).toEqual([])
    expect(result.errors).toEqual([
      { txId, code: 'CLOUD_WEBDAV_HTTP_ERROR', message: 'readback interrupted' }
    ])
    expect(h.webdav.calls).not.toContain('commit:zzz')
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModR']).toBeUndefined()
    expect(cloudWal.readTransaction(txId)).toMatchObject({ phase: 'swapped', manifestCommitted: false })
    expect(fs.readFileSync(path.join(backupDir, 'old.ini'), 'utf8')).toBe('old')
    expect(h.service.isModLocked('zzz', modDir)).toBe(true)

    // 网络恢复后的下一次续传才允许提交清单并释放备份
    h.webdav.onSha256 = null
    const retried = await h.service.resumeSwappedTransactions()
    expect(retried.completed).toEqual([txId])
    expect(retried.errors).toEqual([])
    expect(backupDir && fs.existsSync(backupDir)).toBe(false)
  })

  it('清单已提交的归档在启动收尾前再次核对远端内容，校验时备份仍在，通过后才清理', async () => {
    const txId = 'resume-committed-verified'
    const { modDir, backupDir } = swappedArchiveTx(txId)
    const h = setup()
    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', resumeBlob)
    await cloudWal.atomicSwapModDir(cloudWal.readTransaction(txId)!)
    cloudWal.patchTransaction(txId, { manifestCommitted: true })
    let backupSeenDuringVerify = false
    h.webdav.onSha256 = () => {
      backupSeenDuringVerify = fs.existsSync(backupDir)
    }

    const result = await h.service.resumeSwappedTransactions()

    expect(result.completed).toEqual([txId])
    expect(result.errors).toEqual([])
    expect(backupSeenDuringVerify).toBe(true)
    expect(h.webdav.calls).toContain('sha256:zzz/blobs/archive-resume.7z')
    expect(fs.existsSync(backupDir)).toBe(false)
    expect(cloudWal.readTransaction(txId)).toBeNull()
    expect(fs.existsSync(path.join(modDir, 'mod.json'))).toBe(true)
  })

  it('注入的 WAL 实现忽略校验钩子时，pendingCommittedCleanup 仍由服务逐项核验后再清理，默认放行', async () => {
    const txId = 'resume-committed-fallback'
    const { modDir, backupDir } = swappedArchiveTx(txId)
    const h = setup({
      wal: { recoverPendingTransactions: () => cloudWal.recoverPendingTransactions() }
    })
    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', resumeBlob)
    await cloudWal.atomicSwapModDir(cloudWal.readTransaction(txId)!)
    cloudWal.patchTransaction(txId, { manifestCommitted: true })
    let backupSeen = false
    h.webdav.onSha256 = () => {
      backupSeen = fs.existsSync(backupDir)
    }

    const result = await h.service.resumeSwappedTransactions()

    expect(result.completed).toEqual([txId])
    expect(result.errors).toEqual([])
    expect(backupSeen).toBe(true)
    expect(h.webdav.calls).toContain('sha256:zzz/blobs/archive-resume.7z')
    expect(fs.existsSync(backupDir)).toBe(false)
    expect(cloudWal.readTransaction(txId)).toBeNull()
    expect(fs.readFileSync(path.join(modDir, 'mod.json'), 'utf8')).toContain('续传Mod')
  })

  it('清单已提交但远端内容同长度损坏：启动收尾转人工并保留备份，修复前重试拒绝清理，恢复内容后才可完成', async () => {
    const txId = 'resume-committed-corrupt'
    const { modDir, backupDir } = swappedArchiveTx(txId)
    const h = setup()
    const corrupted = Buffer.from(resumeBlob)
    corrupted[3] ^= 0x40
    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', corrupted)
    await cloudWal.atomicSwapModDir(cloudWal.readTransaction(txId)!)
    cloudWal.patchTransaction(txId, { manifestCommitted: true })

    const result = await h.service.resumeSwappedTransactions()

    expect(result.completed).toEqual([])
    expect(cloudWal.readTransaction(txId)).toMatchObject({
      phase: 'needs_manual_recovery',
      manifestCommitted: true
    })
    expect(cloudWal.readTransaction(txId)?.lastError).toContain('SHA-256')
    expect(fs.readFileSync(path.join(backupDir, 'old.ini'), 'utf8')).toBe('old')
    expect(h.service.isModLocked('zzz', modDir)).toBe(true)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(true)
    const notices = h.service.listManualRecoveries()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ txId, type: 'archive', backupDir })
    expect(notices[0].lastError).toContain('SHA-256')

    await expect(h.service.completeCommittedRecovery(txId)).rejects.toMatchObject({ code: 'CLOUD_SHA256_MISMATCH' })
    expect(cloudWal.readTransaction(txId)?.phase).toBe('needs_manual_recovery')
    expect(fs.readFileSync(path.join(backupDir, 'old.ini'), 'utf8')).toBe('old')

    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', resumeBlob)
    let backupSeenDuringRetry = false
    h.webdav.onSha256 = () => {
      backupSeenDuringRetry = fs.existsSync(backupDir)
    }
    expect(await h.service.completeCommittedRecovery(txId)).toBe(true)
    expect(backupSeenDuringRetry).toBe(true)
    expect(fs.existsSync(backupDir)).toBe(false)
    expect(cloudWal.readTransaction(txId)).toBeNull()
    expect(fs.readFileSync(path.join(modDir, 'mod.json'), 'utf8')).toContain('续传Mod')
  })

  it.each([
    ['零字节', 0],
    ['截断', 11]
  ])('远端 blob %s 与 WAL archiveSize 不符时拒绝补提交并保留备份', async (_label, remoteBytes) => {
    const txId = `resume-bad-length-${remoteBytes}`
    const { modDir, backupDir } = swappedArchiveTx(txId)
    const h = setup()
    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', Buffer.alloc(remoteBytes, 1))
    await cloudWal.atomicSwapModDir(cloudWal.readTransaction(txId)!)

    const result = await h.service.resumeSwappedTransactions()

    expect(result.completed).toEqual([])
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toMatchObject({ txId, code: 'CLOUD_WEBDAV_HTTP_ERROR' })
    expect(result.errors[0].message).toContain('长度不符')
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModR']).toBeUndefined()
    expect(cloudWal.readTransaction(txId)).toMatchObject({ phase: 'swapped', manifestCommitted: false })
    expect(fs.readFileSync(path.join(backupDir, 'old.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(path.join(modDir, 'mod.json'))).toBe(true)
  })

  it('blob 缺失时汇总错误并保留 WAL 待下次续传', async () => {
    const txId = 'resume-missing'
    const { modDir, backupDir } = swappedArchiveTx(txId)
    const h = setup()
    const swapped = cloudWal.readTransaction(txId)!
    await cloudWal.atomicSwapModDir(swapped)

    const result = await h.service.resumeSwappedTransactions()

    expect(result.completed).toEqual([])
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toMatchObject({ txId, code: 'CLOUD_WEBDAV_HTTP_ERROR' })
    expect(fs.existsSync(path.join(tmpRoot, 'appdata', 'LZ Manager', 'cloud-wal', `tx-${txId}.json`))).toBe(true)
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModR']).toBeUndefined()
    // 目录已经交换、事务仍未收尾：留在 WAL 的 swapped 必须继续挡住本机改名/删除等操作
    expect(h.service.isModLocked('zzz', modDir)).toBe(true)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(true)
  })

  it('续传等待远端 HEAD 时独占恢复段并锁住原目录/备份，拒绝并发任务与人工恢复，完成后释放', async () => {
    const txId = 'resume-paused-head'
    const { modDir, backupDir } = swappedArchiveTx(txId)
    const h = setup()
    h.webdav.blobs.set('zzz/blobs/archive-resume.7z', Buffer.alloc(12, 1))
    await cloudWal.atomicSwapModDir(cloudWal.readTransaction(txId)!)
    const entered = deferredGate()
    const release = deferredGate()
    const realHead = h.webdav.head.bind(h.webdav)
    h.webdav.head = async (relPath: string) => {
      entered.resolve()
      await release.promise
      return realHead(relPath)
    }

    const resumed = h.service.resumeSwappedTransactions()
    await entered.promise

    expect(h.service.isModLocked('zzz', modDir)).toBe(true)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(true)
    let recoveryEntered = false
    expect(await rejectedCode(() => h.service.runRecoveryExclusive(async () => {
      recoveryEntered = true
      return true
    }))).toBe('CLOUD_MOD_BUSY')
    expect(recoveryEntered).toBe(false)
    expect(await rejectedCode(() => h.service.cleanupOrphanBlobs({ gameId: 'zzz', dryRun: true }))).toBe('CLOUD_MOD_BUSY')
    expect(await rejectedCode(() => h.service.enqueueArchive({
      gameId: 'zzz', characterName: '角色A', modName: 'ModR', modFullPath: modDir
    }))).toBe('CLOUD_MOD_BUSY')
    expect(await rejectedCode(() => h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModR', modFullPath: modDir
    }))).toBe('CLOUD_MOD_BUSY')
    expect(h.service.listTasks()).toEqual([])

    release.resolve()
    const result = await resumed
    expect(result.completed).toEqual([txId])
    expect(result.errors).toEqual([])
    expect(h.service.isModLocked('zzz', modDir)).toBe(false)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(false)
    expect(fs.existsSync(backupDir)).toBe(false)
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModR'].archiveId).toBe('archive-resume')
  })

  it('其他任务运行时刷新恢复锁不接管其 WAL，任务正常收尾后原目录与备份目录不被陈旧锁占用', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    const entered = deferredGate()
    const release = deferredGate()
    const realCommit = h.webdav.commitManifestAtomic.bind(h.webdav)
    h.webdav.commitManifestAtomic = async (gameId, mutator) => {
      entered.resolve()
      await release.promise
      return realCommit(gameId, mutator)
    }
    const taskId = await h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    await entered.promise
    const tx = cloudWal.readTransaction(taskId)!
    expect(tx.phase).toBe('swapped')

    // 模拟人工恢复别的 WAL 后主进程刷新锁；此时本任务仍由任务表锁定。
    h.service.refreshRecoveryLocks()
    expect(h.service.isModLocked('zzz', path.join(path.dirname(modDir), 'DISABLED_ModA'))).toBe(true)
    release.resolve()
    await vi.waitFor(() => expect(h.service.getTask(taskId)?.phase).toBe('completed'))

    expect(cloudWal.readTransaction(taskId)).toBeNull()
    expect(h.service.isModLocked('zzz', modDir)).toBe(false)
    expect(h.service.isModLocked('zzz', tx.backupDir)).toBe(false)
  })

  it('清理阶段 markManual 写回失败仍列出内存告警并持续上锁；磁盘恢复后可先补落 manual 再进入恢复流程', async () => {
    const txId = 'manual-write-fails'
    const modDir = path.join(tmpRoot, 'mods', 'zzz', '角色M', 'ModLost')
    fs.mkdirSync(modDir, { recursive: true })
    const siblings = cloudWal.buildSiblingPaths(modDir, txId)
    const { backupDir } = cloudWal.beginTransaction({
      txId,
      type: 'archive',
      gameId: 'zzz',
      modKey: '角色M::ModLost',
      modDir,
      stageDir: siblings.stageDir,
      backupDir: siblings.backupDir,
      archiveId: 'archive-manual',
      archiveSha256: 'c'.repeat(64),
      archiveSize: 10,
      unpackedSize: 20,
      unpackedFileCount: 1,
      contentFingerprint: 'fp-manual',
      manifestCommitted: false
    })
    cloudWal.updatePhase(txId, 'staging')
    fs.mkdirSync(siblings.stageDir, { recursive: true })
    const walBlocker = `${cloudWal.getWalFilePath(txId)}.tmp`
    fs.mkdirSync(walBlocker, { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = setup({
      wal: {
        recoverPendingTransactions: () => cloudWal.recoverPendingTransactions({
          removeFn: async (target) => {
            if (target === siblings.stageDir) throw Object.assign(new Error('stage locked'), { code: 'EBUSY' })
            await fs.promises.rm(target, { recursive: true, force: true })
          }
        })
      }
    })

    const resumed = await h.service.resumeSwappedTransactions()

    expect(resumed.completed).toEqual([])
    expect(cloudWal.readTransaction(txId)?.phase).toBe('staging')
    expect(h.service.isModLocked('zzz', modDir)).toBe(true)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(true)
    // 其它流程的恢复锁刷新不得把仍处旧相位的内存告警锁清掉。
    h.service.refreshRecoveryLocks()
    expect(h.service.isModLocked('zzz', modDir)).toBe(true)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(true)
    const items = h.service.listManualRecoveries()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ txId, modDir, backupDir })
    expect(items[0].lastError).toContain('WAL 自愈异常')
    expect(warn).toHaveBeenCalled()

    // 写盘故障仍存在时重试必须抛错，不能假装已补写成功。
    expect(() => h.service.persistManualNotice(txId)).toThrow()
    fs.rmdirSync(walBlocker)
    expect(h.service.persistManualNotice(txId)).toBe(true)
    h.service.refreshRecoveryLocks()
    expect(cloudWal.readTransaction(txId)).toMatchObject({ phase: 'needs_manual_recovery', lastError: items[0].lastError })
    expect(h.service.listManualRecoveries()).toHaveLength(1)
    expect(h.service.isModLocked('zzz', modDir)).toBe(true)
  })

  it('终态刷新恢复锁时读取 WAL 异常不阻断终态发射与 waitForTask 唤醒', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = setup({
      wal: {
        listPendingTransactions: () => { throw Object.assign(new Error('wal directory unreadable'), { code: 'EIO' }) }
      }
    })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))

    const taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    const done = await h.service.waitForTask(taskId)

    expect(done.phase).toBe('completed')
    expect(h.service.getTask(taskId)?.phase).toBe('completed')
    expect(warn.mock.calls.some((args) => String(args[0]).includes('任务终态刷新恢复锁失败'))).toBe(true)
  })
})

function deferredGate(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

async function rejectedCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn()
  } catch (err: any) {
    return err?.code
  }
  return undefined
}

function abortError(message = '上传已取消'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

describe('CloudArchiveService 游戏中途启动中断活跃流（F1）', () => {
  it('上传途中置暂停会 abort 上传且不提交清单，恢复后整包重传并完成', async () => {
    let signalUploadStarted!: () => void
    const uploadStarted = new Promise<void>((resolve) => { signalUploadStarted = resolve })
    const aborted: string[] = []
    const h = setup()
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))

    h.webdav.onPut = async (_relPath, _localFile, options) => {
      signalUploadStarted()
      options.onProgress?.(1, 100)
      await new Promise<void>((resolve, reject) => {
        if (options.signal?.aborted) {
          aborted.push('pre-aborted')
          reject(abortError())
          return
        }
        options.signal?.addEventListener('abort', () => {
          aborted.push('aborted')
          reject(abortError())
        }, { once: true })
      })
    }

    const taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    await uploadStarted
    await vi.waitFor(() => expect(h.service.getTask(taskId)?.phase).toBe('uploading'))

    h.watcher.setPaused(true)
    await vi.waitFor(() => expect(h.service.getTask(taskId)?.phase).toBe('paused_by_game'))

    expect(aborted).toEqual(['aborted'])
    expect((await h.webdav.getManifest('zzz')).entries).toEqual({})
    expect(fs.existsSync(path.join(h.roots.zzz, '角色A', 'ModA'))).toBe(false)

    // 恢复后 onPut 已被消费，第二次上传走默认实现
    h.watcher.setPaused(false)
    const result = await h.service.waitForTask(taskId)

    expect(result.phase).toBe('completed')
    expect(h.packCalls).toHaveLength(2)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry).toBeTruthy()
    expect(h.webdav.blobs.has(`zzz/blobs/${entry.archiveId}.7z`)).toBe(true)
  })
})

describe('CloudArchiveService 交换窗口取消语义（F2）', () => {
  it('进入 swapping 后取消只做标记，任务仍 completed 且清单/WAL 一致', async () => {
    let h!: Harness
    let cancelRequested = false
    h = setup({
      onTaskUpdate: (task) => {
        if (task.phase === 'swapping' && !cancelRequested) {
          cancelRequested = true
          expect(h.service.cancelTask(task.taskId)).toBe(true)
        }
      }
    })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))

    const result = await archive(h.service)

    expect(result.phase).toBe('completed')
    expect(result.cancelDeferred).toBe(true)
    expect(result.errorCode).toBeUndefined()
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry).toBeTruthy()
    const walDir = path.join(tmpRoot, 'appdata', 'LZ Manager', 'cloud-wal')
    expect(fs.existsSync(walDir) ? fs.readdirSync(walDir) : []).toEqual([])
    const meta = readJson(path.join(h.roots.zzz, '角色A', 'DISABLED_ModA', 'mod.json'))
    expect(meta.cloudArchive.status).toBe('archived')
  })

  it('交换前取消仍正常 cancelled，原 Mod 内容完好且不提交清单', async () => {
    let h!: Harness
    let cancelRequested = false
    h = setup({
      onTaskUpdate: (task) => {
        if (task.phase === 'packing' && !cancelRequested) {
          cancelRequested = true
          h.service.cancelTask(task.taskId)
        }
      }
    })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))

    const result = await archive(h.service)

    expect(result.phase).toBe('cancelled')
    expect((await h.webdav.getManifest('zzz')).entries).toEqual({})
    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(fs.readFileSync(path.join(disabledDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(disabledDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
    const walDir = path.join(tmpRoot, 'appdata', 'LZ Manager', 'cloud-wal')
    expect(fs.existsSync(walDir) ? fs.readdirSync(walDir) : []).toEqual([])
  })
})

describe('CloudArchiveService 人工恢复锁定集（F3）', () => {
  function manualWalTx(txId: string, modDir: string): { backupDir: string } {
    fs.mkdirSync(modDir, { recursive: true })
    const siblings = cloudWal.buildSiblingPaths(modDir, txId)
    cloudWal.beginTransaction({
      txId,
      type: 'archive',
      gameId: 'zzz',
      modKey: '角色M::ModM',
      modDir,
      stageDir: siblings.stageDir,
      backupDir: siblings.backupDir,
      archiveId: 'archive-manual',
      archiveSha256: 'c'.repeat(64),
      archiveSize: 10,
      unpackedSize: 20,
      unpackedFileCount: 1,
      contentFingerprint: 'fp-manual',
      manifestCommitted: false
    })
    cloudWal.updatePhase(txId, 'needs_manual_recovery')
    return { backupDir: siblings.backupDir }
  }

  it('refreshRecoveryLocks 锁住 manual 事务的 modDir 与 backupDir，解除后移出', async () => {
    const modDir = path.join(tmpRoot, 'mods', 'zzz', '角色M', 'ModM')
    const { backupDir } = manualWalTx('manual-1', modDir)
    const otherDir = path.join(tmpRoot, 'mods', 'zzz', '角色M', 'NormalMod')
    fs.mkdirSync(otherDir, { recursive: true })
    const h = setup()

    expect(h.service.isModLocked('zzz', modDir)).toBe(false)
    h.service.refreshRecoveryLocks()
    expect(h.service.isModLocked('zzz', modDir)).toBe(true)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(true)
    expect(h.service.isModLocked('zzz', otherDir)).toBe(false)
    expect(h.service.isModLocked('wuwa', modDir)).toBe(false)

    // 人工解除后 WAL 不再是 needs_manual_recovery，刷新即移出锁定集
    cloudWal.updatePhase('manual-1', 'staging')
    h.service.refreshRecoveryLocks()
    expect(h.service.isModLocked('zzz', modDir)).toBe(false)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(false)
  })

  it('resumeSwappedTransactions 汇总的 manual 项同样进入锁定集', async () => {
    const modDir = path.join(tmpRoot, 'mods', 'zzz', '角色M', 'ModM')
    const { backupDir } = manualWalTx('manual-2', modDir)
    const h = setup()

    const resumed = await h.service.resumeSwappedTransactions()
    expect(resumed.completed).toEqual([])
    expect(h.service.isModLocked('zzz', modDir)).toBe(true)
    expect(h.service.isModLocked('zzz', backupDir)).toBe(true)
  })

  it('锁键剥离 DISABLED_ 前缀：归档骨架与启用形态互相命中', async () => {
    const charDir = path.join(tmpRoot, 'mods', 'zzz', '角色M')
    const disabledDir = path.join(charDir, 'DISABLED_ModN')
    const enabledDir = path.join(charDir, 'ModN')
    manualWalTx('manual-disabled', disabledDir)
    // 显式路径入队要求目录真实存在；这里只验证锁键跨形态命中
    fs.mkdirSync(enabledDir, { recursive: true })

    const h = setup()
    h.service.refreshRecoveryLocks()

    expect(h.service.isModLocked('zzz', disabledDir)).toBe(true)
    expect(h.service.isModLocked('zzz', enabledDir)).toBe(true)
    expectErrorCode(() => h.service.enqueueArchive({
      gameId: 'zzz',
      characterName: '角色M',
      modName: 'ModN',
      modFullPath: enabledDir
    }), 'CLOUD_MOD_BUSY')
    expect(h.service.hasRunningCloudTasks()).toBe(false)
  })

  it('锁定中的 Mod 禁止归档/恢复入队，且不产生任务；未锁定的正常 Mod 不受影响', async () => {
    const modDir = path.join(tmpRoot, 'mods', 'zzz', '角色M', 'ModM')
    manualWalTx('manual-guard', modDir)
    const normalDir = path.join(tmpRoot, 'mods', 'zzz', '角色M', 'NormalMod')
    writeModFiles(normalDir)
    const h = setup()
    h.service.refreshRecoveryLocks()

    expectErrorCode(() => h.service.enqueueArchive({
      gameId: 'zzz', characterName: '角色M', modName: 'ModM', modFullPath: modDir
    }), 'CLOUD_MOD_BUSY')
    expectErrorCode(() => h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色M', modName: 'ModM', modFullPath: modDir
    }), 'CLOUD_MOD_BUSY')
    expect(h.service.hasRunningCloudTasks()).toBe(false)

    // 未锁定路径正常入队并完成，证明守卫没有误伤
    const taskId = h.service.enqueueArchive({
      gameId: 'zzz', characterName: '角色M', modName: 'NormalMod', modFullPath: normalDir
    })
    const result = await h.service.waitForTask(taskId)
    expect(result.phase).toBe('completed')
  })

  it('rebuild 跳过人工锁定条目：不建骨架并计 skipped，避免空目录骗过恢复判据', async () => {
    const modDir = path.join(tmpRoot, 'mods', 'zzz', '角色M', 'ModM')
    manualWalTx('manual-rebuild', modDir)
    // 构造「清单里有、现场没有」的锁定条目：manualWalTx 会创建 modDir，
    // 删掉后才能走到 createSkeleton 分支，验证锁在骨架创建前生效
    fs.rmSync(modDir, { recursive: true, force: true })
    const h = setup()
    h.service.refreshRecoveryLocks()
    h.webdav.seed('zzz', [
      makeEntry('zzz', {
        modKey: '角色M::ModM',
        characterName: '角色M',
        folderName: 'ModM',
        displayName: 'ModM'
      })
    ])

    const result = await h.service.rebuildIndexFromRemote('zzz')

    expect(result.created).toEqual([])
    expect(result.skipped).toEqual(['角色M::ModM'])
    expect(fs.existsSync(path.join(tmpRoot, 'mods', 'zzz', '角色M', 'DISABLED_ModM'))).toBe(false)
    expect(fs.existsSync(modDir)).toBe(false)
  })
})

describe('CloudArchiveService 指纹权威统一（F4）', () => {
  it('停用与打包之间业务文件变化不再误判 TOCTOU，清单指纹取 pack 返回值', async () => {
    let changed = false
    const h = setup({
      onPack: () => {
        if (changed) return
        changed = true
        const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
        fs.writeFileSync(path.join(disabledDir, 'texture.dds'), 'changed-before-pack-scan', 'utf8')
      }
    })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))

    const result = await archive(h.service)

    expect(result.phase).toBe('completed')
    expect(h.packCalls).toHaveLength(1)
    const packed = h.packResults[0]
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry.contentFingerprint).toBe(packed.contentFingerprint)
    const meta = readJson(path.join(h.roots.zzz, '角色A', 'DISABLED_ModA', 'mod.json'))
    expect(meta.cloudArchive.contentFingerprint).toBe(packed.contentFingerprint)
    expect(meta.cloudArchive.unpackedSize).toBe(packed.unpackedSize)
  })
})

describe('CloudArchiveService 秒归档字段校验（F5）', () => {
  it('unpackedSize/unpackedFileCount 缺失时不走秒归档，重新打包', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)
    await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))

    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const meta = readJson(path.join(disabledDir, 'mod.json'))
    delete meta.cloudArchive.unpackedSize
    delete meta.cloudArchive.unpackedFileCount
    fs.writeFileSync(path.join(disabledDir, 'mod.json'), JSON.stringify(meta, null, 2), 'utf8')

    const packCount = h.packCalls.length
    const again = await archive(h.service)

    expect(again.phase).toBe('completed')
    expect(again.instantArchive).toBeFalsy()
    expect(h.packCalls).toHaveLength(packCount + 1)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry.unpackedSize).toBe(h.packResults.at(-1)!.unpackedSize)
    expect(entry.unpackedFileCount).toBeGreaterThan(0)
  })

  it('秒归档发现远端同长度损坏时不引用旧 blob，自动改为打包上传新归档并只提交已核验内容', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)
    await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const oldCloud = readJson(path.join(disabledDir, 'mod.json')).cloudArchive
    const oldRel = `zzz/blobs/${oldCloud.archiveId}.7z`
    const corrupted = Buffer.from(h.webdav.blobs.get(oldRel)!)
    corrupted[Math.floor(corrupted.length / 2)] ^= 0x5a
    h.webdav.blobs.set(oldRel, corrupted)
    const packCount = h.packCalls.length
    const putCount = h.webdav.calls.filter((call) => call.startsWith('put:')).length

    const again = await archive(h.service)

    expect(again.phase).toBe('completed')
    expect(again.instantArchive).toBeFalsy()
    expect(h.packCalls).toHaveLength(packCount + 1)
    expect(h.webdav.calls.filter((call) => call.startsWith('put:'))).toHaveLength(putCount + 1)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry.archiveId).not.toBe(oldCloud.archiveId)
    const newBytes = h.webdav.blobs.get(`zzz/blobs/${entry.archiveId}.7z`)!
    expect(crypto.createHash('sha256').update(newBytes).digest('hex')).toBe(entry.archiveSha256)
    expect(h.webdav.calls).toContain(`sha256:zzz/blobs/${entry.archiveId}.7z`)
    const updated = readJson(path.join(disabledDir, 'mod.json')).cloudArchive
    expect(updated.archiveId).toBe(entry.archiveId)
    expect(updated.archiveSha256).toBe(entry.archiveSha256)
  })

  it('秒归档摘要读取暂时失败时整个任务失败关闭，不提交清单，也不删除唯一完整的本地副本', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)
    await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const oldCloud = readJson(path.join(disabledDir, 'mod.json')).cloudArchive
    h.webdav.onSha256 = () => {
      throw Object.assign(new Error('instant verify readback failed'), { code: 'CLOUD_WEBDAV_HTTP_ERROR' })
    }

    const again = await archive(h.service)

    expect(again.phase).toBe('failed')
    expect(again.errorCode).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA'].archiveId).toBe(oldCloud.archiveId)
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive.status).toBe('local_synced')
    expect(fs.readFileSync(path.join(disabledDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(disabledDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
  })

  it('秒归档 HEAD 命中后 GET 判定旧对象不存在：改为重新打包上传，不让已停用本地 Mod 卡在失败态', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)
    await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const oldCloud = readJson(path.join(disabledDir, 'mod.json')).cloudArchive
    const oldRel = `zzz/blobs/${oldCloud.archiveId}.7z`
    h.webdav.onSha256 = (relPath) => {
      if (relPath === oldRel) {
        throw Object.assign(new Error('GET old blob failed'), {
          code: 'CLOUD_WEBDAV_HTTP_ERROR',
          details: { httpStatus: 404 }
        })
      }
    }
    const packCount = h.packCalls.length

    const again = await archive(h.service)

    expect(again.phase).toBe('completed')
    expect(again.instantArchive).toBeFalsy()
    expect(h.packCalls).toHaveLength(packCount + 1)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry.archiveId).not.toBe(oldCloud.archiveId)
    const stored = h.webdav.blobs.get(`zzz/blobs/${entry.archiveId}.7z`)!
    expect(crypto.createHash('sha256').update(stored).digest('hex')).toBe(entry.archiveSha256)
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive.status).toBe('archived')
  })

  it('秒归档 HEAD 判定旧对象 410 过期：改为重新打包上传新 archiveId 并保持可恢复', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)
    await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const oldCloud = readJson(path.join(disabledDir, 'mod.json')).cloudArchive
    const oldRel = `zzz/blobs/${oldCloud.archiveId}.7z`
    const originalHead = h.webdav.head.bind(h.webdav)
    h.webdav.head = async (relPath) => {
      if (relPath === oldRel) {
        throw Object.assign(new Error('HEAD old blob failed'), {
          code: 'CLOUD_WEBDAV_HTTP_ERROR',
          details: { httpStatus: 410 }
        })
      }
      return originalHead(relPath)
    }
    const packCount = h.packCalls.length
    const putCount = h.webdav.calls.filter((call) => call.startsWith('put:')).length

    const again = await archive(h.service)

    expect(again.phase).toBe('completed')
    expect(again.instantArchive).toBeFalsy()
    expect(h.packCalls).toHaveLength(packCount + 1)
    expect(h.webdav.calls.filter((call) => call.startsWith('put:'))).toHaveLength(putCount + 1)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry.archiveId).not.toBe(oldCloud.archiveId)
    const stored = h.webdav.blobs.get(`zzz/blobs/${entry.archiveId}.7z`)!
    expect(crypto.createHash('sha256').update(stored).digest('hex')).toBe(entry.archiveSha256)
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive.status).toBe('archived')

    const restored = await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    expect(restored.phase).toBe('completed')
    expect(fs.readFileSync(path.join(disabledDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(disabledDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
  })

  it('秒归档 HEAD 鉴权失败时不降级重传，保持失败关闭', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)
    await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const oldCloud = readJson(path.join(disabledDir, 'mod.json')).cloudArchive
    const oldRel = `zzz/blobs/${oldCloud.archiveId}.7z`
    const originalHead = h.webdav.head.bind(h.webdav)
    h.webdav.head = async (relPath) => {
      if (relPath === oldRel) {
        throw Object.assign(new Error('HEAD 鉴权失败'), { code: 'CLOUD_WEBDAV_AUTH_FAILED' })
      }
      return originalHead(relPath)
    }
    const packCount = h.packCalls.length
    const putCount = h.webdav.calls.filter((call) => call.startsWith('put:')).length

    const again = await archive(h.service)

    expect(again.phase).toBe('failed')
    expect(again.errorCode).toBe('CLOUD_WEBDAV_AUTH_FAILED')
    expect(h.packCalls).toHaveLength(packCount)
    expect(h.webdav.calls.filter((call) => call.startsWith('put:'))).toHaveLength(putCount)
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA'].archiveId).toBe(oldCloud.archiveId)
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive.status).toBe('local_synced')
    expect(fs.readFileSync(path.join(disabledDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(disabledDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
  })

  it('秒归档 HEAD 网络失败时不降级重传，保持失败关闭', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)
    await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))
    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const oldCloud = readJson(path.join(disabledDir, 'mod.json')).cloudArchive
    const oldRel = `zzz/blobs/${oldCloud.archiveId}.7z`
    const originalHead = h.webdav.head.bind(h.webdav)
    h.webdav.head = async (relPath) => {
      if (relPath === oldRel) {
        throw Object.assign(new Error('HEAD 请求失败（网络错误或超时）'), { code: 'CLOUD_WEBDAV_HTTP_ERROR' })
      }
      return originalHead(relPath)
    }
    const packCount = h.packCalls.length
    const putCount = h.webdav.calls.filter((call) => call.startsWith('put:')).length

    const again = await archive(h.service)

    expect(again.phase).toBe('failed')
    expect(again.errorCode).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(h.packCalls).toHaveLength(packCount)
    expect(h.webdav.calls.filter((call) => call.startsWith('put:'))).toHaveLength(putCount)
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA'].archiveId).toBe(oldCloud.archiveId)
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive.status).toBe('local_synced')
    expect(fs.readFileSync(path.join(disabledDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(disabledDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
  })

  it('秒归档 HEAD 保留 localCloud.archivedAt，不刷新为当前时间', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    await archive(h.service)
    await h.service.waitForTask(h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))

    const disabledDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    const meta = readJson(path.join(disabledDir, 'mod.json'))
    meta.cloudArchive.archivedAt = '2020-01-01T00:00:00.000Z'
    fs.writeFileSync(path.join(disabledDir, 'mod.json'), JSON.stringify(meta, null, 2), 'utf8')

    const again = await archive(h.service)

    expect(again.phase).toBe('completed')
    expect(again.instantArchive).toBe(true)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry.archivedAt).toBe('2020-01-01T00:00:00.000Z')
  })
})

describe('CloudArchiveService 进度、速度与发射节流（F6/F7）', () => {
  it('分块进度回调后 bytesTransferred 单调、speedBps 在采样窗口内为正', async () => {
    let clock = 10_000
    const updates: CloudTaskState[] = []
    const h = setup({
      now: () => new Date(clock),
      onTaskUpdate: (task) => updates.push({ ...task })
    })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))

    h.webdav.onPut = async (relPath, localFile, options) => {
      for (const bytes of [10, 20, 30, 40, 50]) {
        clock += 200
        options.onProgress?.(bytes, 50)
      }
      h.webdav.blobs.set(relPath, fs.readFileSync(localFile))
    }

    const result = await archive(h.service)
    expect(result.phase).toBe('completed')

    const uploading = updates.filter((u) => u.phase === 'uploading')
    expect(uploading.length).toBeGreaterThan(0)
    const progresses = uploading.map((u) => u.bytesTransferred)
    for (let i = 1; i < progresses.length; i += 1) {
      expect(progresses[i]).toBeGreaterThanOrEqual(progresses[i - 1])
    }
    expect(uploading.some((u) => u.speedBps > 0)).toBe(true)
  })

  it('onTaskUpdate 按 200ms 窗口节流，传输回调次数远多于发射次数', async () => {
    let clock = 10_000
    const updates: CloudTaskState[] = []
    const h = setup({
      now: () => new Date(clock),
      onTaskUpdate: (task) => updates.push({ ...task })
    })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))

    let progressCalls = 0
    h.webdav.onPut = async (relPath, localFile, options) => {
      for (let i = 1; i <= 20; i += 1) {
        clock += 50
        progressCalls += 1
        options.onProgress?.(i, 20)
      }
      h.webdav.blobs.set(relPath, fs.readFileSync(localFile))
    }

    const result = await archive(h.service)
    expect(result.phase).toBe('completed')
    expect(progressCalls).toBe(20)
    const uploading = updates.filter((u) => u.phase === 'uploading')
    expect(uploading.length).toBeGreaterThan(0)
    // 20 次传输回调只允许约每 200ms 发射一次；另有进入上传与上传完成的两次强制发射
    expect(uploading.length).toBeLessThanOrEqual(7)
  })
})

describe('CloudArchiveService 游戏启动暂停的中断窗口', () => {
  async function prepareArchivedMod(onExtract: HarnessOptions['onExtract']) {
    let h!: Harness
    h = setup({ onExtract })
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    expect((await archive(h.service)).phase).toBe('completed')
    const skeletonDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(readJson(path.join(skeletonDir, 'mod.json')).cloudArchive.status).toBe('archived')
    expect(fs.existsSync(path.join(skeletonDir, 'mod.ini'))).toBe(false)
    const taskId = h.service.enqueueRestore({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    return { h, modDir, skeletonDir, taskId }
  }

  it('解包途中游戏启动会中止 7za 信号并停在 paused_by_game，运行结束后清理半成品重新解包并恢复', async () => {
    let extractCalls = 0
    let firstSignalAborted = false
    let secondSignalAborted = true
    let stageDir = ''
    let h!: Harness
    const prepared = await prepareArchivedMod(async (opts, runDefault) => {
      extractCalls += 1
      if (extractCalls === 1) {
        stageDir = opts.stageDir
        // 模拟 7za 已写出部分文件后响应 abort 退出，留下半成品 stage
        fs.mkdirSync(opts.stageDir, { recursive: true })
        fs.writeFileSync(path.join(opts.stageDir, 'partial-from-aborted-extract.dds'), 'partial', 'utf8')
        await new Promise<void>((_resolve, reject) => {
          const onAbort = () => {
            firstSignalAborted = opts.signal.aborted
            reject(Object.assign(new Error('解包已中止'), { name: 'AbortError' }))
          }
          if (opts.signal.aborted) onAbort()
          else opts.signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      secondSignalAborted = opts.signal.aborted
      return runDefault()
    })
    h = prepared.h
    await vi.waitFor(() => expect(h.service.getTask(prepared.taskId)?.phase).toBe('extracting'))
    const taskPromise = h.service.waitForTask(prepared.taskId)

    h.watcher.setPaused(true)
    await vi.waitFor(() => expect(h.service.getTask(prepared.taskId)?.phase).toBe('paused_by_game'))
    expect(firstSignalAborted).toBe(true)
    expect(h.service.getTask(prepared.taskId)?.finished).toBeFalsy()
    expect(fs.existsSync(path.join(prepared.skeletonDir, 'mod.ini'))).toBe(false)
    // 半成品只允许停留在同级 stage，绝不能污染原骨架或已交换目录
    expect(fs.existsSync(path.join(stageDir, 'partial-from-aborted-extract.dds'))).toBe(true)
    expect(fs.existsSync(path.join(prepared.skeletonDir, 'partial-from-aborted-extract.dds'))).toBe(false)

    h.watcher.setPaused(false)
    const result = await taskPromise
    expect(result.phase).toBe('completed')
    expect(extractCalls).toBe(2)
    expect(secondSignalAborted).toBe(false)
    expect(fs.readFileSync(path.join(prepared.skeletonDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.existsSync(path.join(prepared.skeletonDir, 'partial-from-aborted-extract.dds'))).toBe(false)
    expect(fs.existsSync(stageDir)).toBe(false)
    expect(readJson(path.join(prepared.skeletonDir, 'mod.json')).cloudArchive.status).toBe('local_synced')
  })

  it('解包返回的同一刻游戏启动：交换前复查 abort，不进入已锁定的 swapping，恢复后重新解包', async () => {
    let extractCalls = 0
    let h!: Harness
    const prepared = await prepareArchivedMod(async (opts, runDefault) => {
      extractCalls += 1
      const extracted = await runDefault()
      if (extractCalls === 1) h.watcher.setPaused(true)
      return extracted
    })
    h = prepared.h
    const taskPromise = h.service.waitForTask(prepared.taskId)
    await vi.waitFor(() => expect(extractCalls).toBe(1))
    await vi.waitFor(() => expect(h.service.getTask(prepared.taskId)?.phase).toBe('paused_by_game'))

    expect(h.service.getTask(prepared.taskId)?.finished).toBeFalsy()
    expect(fs.existsSync(path.join(prepared.skeletonDir, 'mod.ini'))).toBe(false)
    expect(fs.readFileSync(path.join(prepared.skeletonDir, 'mod.json'), 'utf8')).toContain('"archived"')
    expect(cloudWal.listPendingTransactions().map((tx) => tx.txId)).toContain(prepared.taskId)

    h.watcher.setPaused(false)
    const result = await taskPromise
    expect(result.phase).toBe('completed')
    expect(extractCalls).toBe(2)
    expect(fs.readFileSync(path.join(prepared.skeletonDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
  })

  it('上传收尾进入 finalizing 的同一刻游戏启动：不开始交换或写 WAL，恢复后重新打包上传并完成', async () => {
    let h!: Harness
    let pausedOnce = false
    h = setup({
      onTaskUpdate: (task) => {
        if (task.phase === 'finalizing' && !pausedOnce) {
          pausedOnce = true
          h.watcher.setPaused(true)
        }
      }
    })
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    const taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    await vi.waitFor(() => expect(h.service.getTask(taskId)?.phase).toBe('paused_by_game'))

    expect(h.service.getTask(taskId)?.finished).toBeFalsy()
    expect(cloudWal.listPendingTransactions()).toEqual([])
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA']).toBeUndefined()
    // 归档预检已规范停用原目录；暂停时它仍是完整业务文件，不是骨架、也没有备份/临时交换目录
    const disabledDir = path.join(path.dirname(modDir), 'DISABLED_ModA')
    expect(fs.existsSync(modDir)).toBe(false)
    expect(fs.readFileSync(path.join(disabledDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readdirSync(path.dirname(modDir))).toEqual(['DISABLED_ModA'])

    h.watcher.setPaused(false)
    const result = await h.service.waitForTask(taskId)
    expect(result.phase).toBe('completed')
    expect(h.packCalls).toHaveLength(2)
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA'].archiveId).toBeTruthy()
    expect(cloudWal.listPendingTransactions()).toEqual([])
  })

  it('归档进入 finalizing 82 的同一刻游戏启动：停 paused_by_game，不写 WAL/不交换，恢复后重新打包上传并完成', async () => {
    let h!: Harness
    let pausedOnce = false
    h = setup({
      onTaskUpdate: (task) => {
        if (task.phase === 'finalizing' && task.percent === 82 && !pausedOnce) {
          pausedOnce = true
          h.watcher.setPaused(true)
        }
      }
    })
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    const taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    const pending = h.service.waitForTask(taskId)
    await vi.waitFor(() => {
      const task = h.service.getTask(taskId)
      const settled = task?.phase === 'completed' || task?.phase === 'failed' || task?.phase === 'cancelled'
      expect(task?.phase === 'paused_by_game' || settled).toBe(true)
    })

    expect(pausedOnce).toBe(true)
    const paused = h.service.getTask(taskId)!
    expect(h.service.hasRunningCloudTasks()).toBe(true)
    expect(paused.phase).toBe('paused_by_game')
    expect(cloudWal.listPendingTransactions()).toEqual([])
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA']).toBeUndefined()
    const disabledDir = path.join(path.dirname(modDir), 'DISABLED_ModA')
    expect(fs.existsSync(modDir)).toBe(false)
    expect(fs.readFileSync(path.join(disabledDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(disabledDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive).toBeUndefined()
    expect(fs.readdirSync(path.dirname(modDir))).toEqual(['DISABLED_ModA'])
    expect(h.packCalls).toHaveLength(1)

    h.watcher.setPaused(false)
    const result = await pending
    expect(result.phase).toBe('completed')
    expect(h.packCalls).toHaveLength(2)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry.archiveId).toBeTruthy()
    const stored = h.webdav.blobs.get(`zzz/blobs/${entry.archiveId}.7z`)!
    expect(crypto.createHash('sha256').update(stored).digest('hex')).toBe(entry.archiveSha256)
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive.status).toBe('archived')
    expect(fs.existsSync(path.join(disabledDir, 'mod.ini'))).toBe(false)
    expect(cloudWal.listPendingTransactions()).toEqual([])
  })

  it('归档骨架准备途中游戏启动：停 paused_by_game，清理未交换 WAL/stage/临时包，恢复后重试完成', async () => {
    let h!: Harness
    let copied = 0
    const realCopyFile = fs.promises.copyFile.bind(fs.promises)
    vi.spyOn(fs.promises as any, 'copyFile').mockImplementation(async (...args: any[]) => {
      const result = await (realCopyFile as any)(...args)
      copied += 1
      if (copied === 1) h.watcher.setPaused(true)
      return result
    })
    h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    const taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    const pending = h.service.waitForTask(taskId)
    await vi.waitFor(() => {
      const task = h.service.getTask(taskId)
      const settled = task?.phase === 'completed' || task?.phase === 'failed' || task?.phase === 'cancelled'
      expect(task?.phase === 'paused_by_game' || settled).toBe(true)
    })

    const paused = h.service.getTask(taskId)!
    expect(h.service.hasRunningCloudTasks()).toBe(true)
    expect(paused.phase).toBe('paused_by_game')
    expect(copied).toBeGreaterThan(0)
    const disabledDir = path.join(path.dirname(modDir), 'DISABLED_ModA')
    const siblings = cloudWal.buildSiblingPaths(disabledDir, taskId)
    const tempPath = path.join(h.roots.zzz, '.lz_cloud_tmp', `${taskId}.7z`)
    expect(cloudWal.listPendingTransactions()).toEqual([])
    expect(fs.existsSync(siblings.stageDir)).toBe(false)
    expect(fs.existsSync(siblings.backupDir)).toBe(false)
    expect(fs.existsSync(tempPath)).toBe(false)
    expect(fs.readFileSync(path.join(disabledDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(disabledDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive).toBeUndefined()
    expect(fs.readdirSync(path.dirname(modDir))).toEqual(['DISABLED_ModA'])
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA']).toBeUndefined()
    expect(h.packCalls).toHaveLength(1)

    h.watcher.setPaused(false)
    const result = await pending
    expect(result.phase).toBe('completed')
    expect(h.packCalls).toHaveLength(2)
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    expect(entry.archiveId).toBeTruthy()
    const stored = h.webdav.blobs.get(`zzz/blobs/${entry.archiveId}.7z`)!
    expect(crypto.createHash('sha256').update(stored).digest('hex')).toBe(entry.archiveSha256)
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive.status).toBe('archived')
    expect(fs.existsSync(path.join(disabledDir, 'mod.ini'))).toBe(false)
    expect(fs.existsSync(siblings.stageDir)).toBe(false)
    expect(fs.existsSync(tempPath)).toBe(false)
    expect(cloudWal.listPendingTransactions()).toEqual([])
  })

  it('归档骨架准备途中取消：以 cancelled 结束并立即清理未交换现场，原 Mod 业务文件完好', async () => {
    let h!: Harness
    let taskId = ''
    let cancelIssued = false
    const realCopyFile = fs.promises.copyFile.bind(fs.promises)
    vi.spyOn(fs.promises as any, 'copyFile').mockImplementation(async (...args: any[]) => {
      const result = await (realCopyFile as any)(...args)
      if (!cancelIssued && taskId) {
        cancelIssued = true
        h.service.cancelTask(taskId)
      }
      return result
    })
    h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    const result = await h.service.waitForTask(taskId)

    expect(result.phase).toBe('cancelled')
    const disabledDir = path.join(path.dirname(modDir), 'DISABLED_ModA')
    const siblings = cloudWal.buildSiblingPaths(disabledDir, taskId)
    const tempPath = path.join(h.roots.zzz, '.lz_cloud_tmp', `${taskId}.7z`)
    expect(cloudWal.listPendingTransactions()).toEqual([])
    expect(fs.existsSync(siblings.stageDir)).toBe(false)
    expect(fs.existsSync(siblings.backupDir)).toBe(false)
    expect(fs.existsSync(tempPath)).toBe(false)
    expect(fs.readFileSync(path.join(disabledDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(disabledDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
    expect(readJson(path.join(disabledDir, 'mod.json')).cloudArchive).toBeUndefined()
    expect(fs.readdirSync(path.dirname(modDir))).toEqual(['DISABLED_ModA'])
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA']).toBeUndefined()
    expect(h.service.isModLocked('zzz', disabledDir)).toBe(false)
    expect(h.service.isModBusy('角色A::ModA')).toBe(false)
  })
})

describe('CloudArchiveService 终态即时清理未交换 WAL 残留', () => {
  async function archivedFixture(onExtract: HarnessOptions['onExtract']): Promise<{
    h: Harness
    skeletonDir: string
    archiveId: string
  }> {
    const h = setup({ onExtract })
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    expect((await archive(h.service)).phase).toBe('completed')
    const skeletonDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(readJson(path.join(skeletonDir, 'mod.json')).cloudArchive.status).toBe('archived')
    const entry = (await h.webdav.getManifest('zzz')).entries['角色A::ModA']
    return { h, skeletonDir, archiveId: entry.archiveId }
  }

  it('恢复解包失败：保留原骨架和远端包，立即清掉半成品 stage、临时包与未交换 WAL', async () => {
    let stageDir = ''
    let tempPath = ''
    let sawSignal = false
    const { h, skeletonDir, archiveId } = await archivedFixture(async (opts) => {
      stageDir = opts.stageDir
      tempPath = opts.archivePath
      sawSignal = opts.signal instanceof AbortSignal
      fs.mkdirSync(opts.stageDir, { recursive: true })
      fs.writeFileSync(path.join(opts.stageDir, 'partial-from-failed-extract.dds'), 'partial', 'utf8')
      throw Object.assign(new Error('unsupported archive method'), { code: 'CLOUD_7ZA_FAILED' })
    })

    const taskId = h.service.enqueueRestore({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    const result = await h.service.waitForTask(taskId)

    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_7ZA_FAILED')
    expect(result.errorMessage).toBe('unsupported archive method')
    expect(sawSignal).toBe(true)
    expect(stageDir).not.toBe('')
    expect(tempPath).toBe(path.join(h.roots.zzz, '.lz_cloud_tmp', `${taskId}.7z`))
    expect(fs.existsSync(stageDir)).toBe(false)
    expect(fs.existsSync(tempPath)).toBe(false)
    expect(cloudWal.listPendingTransactions()).toEqual([])
    // 恢复失败只清理本地半成品，云端 blob 仍被归档清单引用
    expect(h.webdav.blobs.has(`zzz/blobs/${archiveId}.7z`)).toBe(true)
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA'].archiveId).toBe(archiveId)
    const meta = readJson(path.join(skeletonDir, 'mod.json'))
    expect(meta.cloudArchive.status).toBe('archived')
    expect(fs.existsSync(path.join(skeletonDir, 'mod.ini'))).toBe(false)
    expect(fs.existsSync(path.join(skeletonDir, 'texture.dds'))).toBe(false)
    expect(h.service.isModLocked('zzz', skeletonDir)).toBe(false)
    expect(h.service.isModBusy('角色A::ModA')).toBe(false)
  })

  it('解包途中取消：中止后终态为 cancelled，立即清掉半成品 stage、临时包与未交换 WAL', async () => {
    const entered = deferredGate()
    let stageDir = ''
    const { h, skeletonDir } = await archivedFixture(async (opts) => {
      stageDir = opts.stageDir
      fs.mkdirSync(opts.stageDir, { recursive: true })
      fs.writeFileSync(path.join(opts.stageDir, 'partial-from-cancelled-extract.dds'), 'partial', 'utf8')
      entered.resolve()
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('解包已中止'), { name: 'AbortError' }))
        if (opts.signal.aborted) onAbort()
        else opts.signal.addEventListener('abort', onAbort, { once: true })
      })
    })

    const taskId = h.service.enqueueRestore({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    const pending = h.service.waitForTask(taskId)
    await entered.promise
    expect(h.service.getTask(taskId)?.phase).toBe('extracting')
    const tempPath = path.join(h.roots.zzz, '.lz_cloud_tmp', `${taskId}.7z`)
    expect(fs.existsSync(stageDir)).toBe(true)
    expect(fs.existsSync(tempPath)).toBe(true)
    expect(cloudWal.readTransaction(taskId)?.phase).toBe('staging')

    expect(h.service.cancelTask(taskId)).toBe(true)
    const result = await pending

    expect(result.phase).toBe('cancelled')
    expect(result.errorCode).toBeUndefined()
    expect(fs.existsSync(stageDir)).toBe(false)
    expect(fs.existsSync(tempPath)).toBe(false)
    expect(cloudWal.listPendingTransactions()).toEqual([])
    const meta = readJson(path.join(skeletonDir, 'mod.json'))
    expect(meta.cloudArchive.status).toBe('archived')
    expect(fs.existsSync(path.join(skeletonDir, 'mod.ini'))).toBe(false)
    expect(fs.existsSync(path.join(skeletonDir, 'texture.dds'))).toBe(false)
    expect(h.service.isModLocked('zzz', skeletonDir)).toBe(false)
    expect(h.service.isModBusy('角色A::ModA')).toBe(false)
  })

  it('归档已写 WAL 后交换失败：原目录业务文件完好，立即清 stage/临时包/WAL 且不提交清单', async () => {
    const h = setup({
      wal: {
        atomicSwapModDir: async () => {
          throw Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' })
        }
      }
    })
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)

    const result = await archive(h.service)

    expect(result.phase).toBe('failed')
    expect(result.errorMessage).toBe('simulated disk full')
    expect(h.packCalls).toHaveLength(1)
    const original = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(fs.existsSync(modDir)).toBe(false)
    expect(fs.readFileSync(path.join(original, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(original, 'texture.dds'), 'utf8')).toBe('payload-bytes')
    expect(readJson(path.join(original, 'mod.json')).cloudArchive).toBeUndefined()
    expect((await h.webdav.getManifest('zzz')).entries).toEqual({})
    expect(h.webdav.calls.some((call) => call === 'commit:zzz')).toBe(false)
    // 远端上传包尚在但没有清单引用、没有本地 WAL；只验证本地现场，远端孤儿由清理通道兜底
    expect(h.webdav.blobs.size).toBe(1)
    const siblings = cloudWal.buildSiblingPaths(original, result.taskId)
    const tempPath = path.join(h.roots.zzz, '.lz_cloud_tmp', `${result.taskId}.7z`)
    expect(fs.existsSync(siblings.stageDir)).toBe(false)
    expect(fs.existsSync(siblings.backupDir)).toBe(false)
    expect(fs.existsSync(tempPath)).toBe(false)
    expect(cloudWal.listPendingTransactions()).toEqual([])
    expect(h.service.isModLocked('zzz', original)).toBe(false)
    expect(h.service.isModBusy('角色A::ModA')).toBe(false)
  })

  it('即时清理抛错不覆盖原始失败原因、不悬挂终态；保留 WAL 供下次启动恢复', async () => {
    const warnings: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    let stageDir = ''
    const h = setup({
      wal: {
        discardUnswappedTransaction: async () => {
          throw new Error('cleanup blocked')
        }
      },
      onExtract: async (opts) => {
        stageDir = opts.stageDir
        fs.mkdirSync(opts.stageDir, { recursive: true })
        fs.writeFileSync(path.join(opts.stageDir, 'partial.dds'), 'partial', 'utf8')
        throw Object.assign(new Error('extract broke'), { code: 'CLOUD_7ZA_FAILED' })
      }
    })
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    expect((await archive(h.service)).phase).toBe('completed')

    const taskId = h.service.enqueueRestore({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    const result = await h.service.waitForTask(taskId)

    expect(result.phase).toBe('failed')
    expect(result.errorCode).toBe('CLOUD_7ZA_FAILED')
    expect(result.errorMessage).toBe('extract broke')
    expect(warnings.some((line) => line.includes('[cloud-archive-service]') && line.includes('cleanup blocked'))).toBe(true)
    expect(cloudWal.readTransaction(taskId)?.phase).toBe('staging')
    expect(fs.existsSync(stageDir)).toBe(true)
    expect(h.service.isModLocked('zzz', path.join(h.roots.zzz, '角色A', 'DISABLED_ModA'))).toBe(false)
  })

  it('失败后的清理等待期间到达取消：cancelTask 已确认则终态为 cancelled，仍完成 WAL/stage/临时包清理', async () => {
    const entered = deferredGate()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let stageDir = ''
    const h = setup({
      wal: {
        discardUnswappedTransaction: async (txId) => {
          entered.resolve()
          await gate
          return cloudWal.discardUnswappedTransaction(txId)
        }
      },
      onExtract: async (opts) => {
        stageDir = opts.stageDir
        fs.mkdirSync(opts.stageDir, { recursive: true })
        fs.writeFileSync(path.join(opts.stageDir, 'partial-before-failure.dds'), 'partial', 'utf8')
        throw Object.assign(new Error('extract broke'), { code: 'CLOUD_7ZA_FAILED' })
      }
    })
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    expect((await archive(h.service)).phase).toBe('completed')
    const skeletonDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')

    const taskId = h.service.enqueueRestore({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    const pending = h.service.waitForTask(taskId)
    await entered.promise
    // 原解包已经失败，任务正停在终态清理的 await；API 此时仍接受取消
    expect(h.service.getTask(taskId)?.finished).toBeFalsy()
    const tempPath = path.join(h.roots.zzz, '.lz_cloud_tmp', `${taskId}.7z`)
    expect(fs.existsSync(tempPath)).toBe(true)
    expect(h.service.cancelTask(taskId)).toBe(true)
    release()

    const result = await pending
    expect(result.phase).toBe('cancelled')
    expect(result.errorCode).toBeUndefined()
    expect(result.errorMessage).toBeUndefined()
    expect(fs.existsSync(stageDir)).toBe(false)
    expect(fs.existsSync(tempPath)).toBe(false)
    expect(cloudWal.listPendingTransactions()).toEqual([])
    expect(readJson(path.join(skeletonDir, 'mod.json')).cloudArchive.status).toBe('archived')
    expect(fs.existsSync(path.join(skeletonDir, 'mod.ini'))).toBe(false)
    expect(h.service.isModLocked('zzz', skeletonDir)).toBe(false)
    expect(h.service.isModBusy('角色A::ModA')).toBe(false)
  })

  it('真实目录已交换后清单提交失败：保留 swapped 未提交 WAL 与原备份并锁定，续传成功后才清理', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    h.webdav.failNextCommit = new Error('manifest temporarily unavailable')

    const result = await archive(h.service)

    expect(result.phase).toBe('failed')
    expect(result.errorMessage).toBe('manifest temporarily unavailable')
    expect((await h.webdav.getManifest('zzz')).entries).toEqual({})
    const tx = cloudWal.readTransaction(result.taskId)
    expect(tx).toMatchObject({ phase: 'swapped', manifestCommitted: false })
    const archivedDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect(tx!.modDir).toBe(archivedDir)
    expect(fs.existsSync(modDir)).toBe(false)
    // 新骨架已上线，原始业务文件只在 backupDir 中；绝不是可当废料丢弃的未交换现场
    expect(readJson(path.join(archivedDir, 'mod.json')).cloudArchive.status).toBe('archived')
    expect(fs.existsSync(path.join(archivedDir, 'mod.ini'))).toBe(false)
    expect(fs.readFileSync(path.join(tx!.backupDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(fs.readFileSync(path.join(tx!.backupDir, 'texture.dds'), 'utf8')).toBe('payload-bytes')
    expect(h.service.isModLocked('zzz', archivedDir)).toBe(true)
    expect(h.service.isModLocked('zzz', tx!.backupDir)).toBe(true)
    expect(h.service.isModBusy('角色A::ModA')).toBe(false)

    const resumed = await h.service.resumeSwappedTransactions()

    expect(resumed.completed).toContain(result.taskId)
    expect(resumed.errors).toEqual([])
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA'].archiveId).toBe(tx!.archiveId)
    expect(fs.existsSync(tx!.backupDir)).toBe(false)
    expect(cloudWal.readTransaction(result.taskId)).toBeNull()
    expect(h.service.isModLocked('zzz', archivedDir)).toBe(false)
    expect(h.service.isModLocked('zzz', tx!.backupDir)).toBe(false)
  })

  it('清单已提交但 WAL 收尾失败：保留已提交 swapped WAL 与原备份，核验远端后由人工恢复收尾入口完成', async () => {
    let injectedFailures = 1
    const h = setup({
      wal: {
        completeTransaction: async (txId) => {
          if (injectedFailures > 0) {
            injectedFailures -= 1
            throw Object.assign(new Error('backup busy'), { code: 'EBUSY' })
          }
          await cloudWal.completeTransaction(txId)
        }
      }
    })
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)

    const result = await archive(h.service)

    expect(result.phase).toBe('failed')
    expect(result.errorMessage).toBe('backup busy')
    const tx = cloudWal.readTransaction(result.taskId)
    expect(tx).toMatchObject({ phase: 'swapped', manifestCommitted: true })
    const archivedDir = path.join(h.roots.zzz, '角色A', 'DISABLED_ModA')
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA'].archiveId).toBe(tx!.archiveId)
    expect(fs.readFileSync(path.join(tx!.backupDir, 'mod.ini'), 'utf8')).toBe('hash = abc\n')
    expect(readJson(path.join(archivedDir, 'mod.json')).cloudArchive.status).toBe('archived')
    expect(fs.existsSync(path.join(archivedDir, 'mod.ini'))).toBe(false)
    expect(h.service.isModLocked('zzz', archivedDir)).toBe(true)
    expect(h.service.isModLocked('zzz', tx!.backupDir)).toBe(true)

    expect(await h.service.completeCommittedRecovery(result.taskId)).toBe(true)

    expect(fs.existsSync(tx!.backupDir)).toBe(false)
    expect(cloudWal.readTransaction(result.taskId)).toBeNull()
    h.service.refreshRecoveryLocks()
    expect(h.service.isModLocked('zzz', archivedDir)).toBe(false)
    expect(h.service.isModLocked('zzz', tx!.backupDir)).toBe(false)
    expect((await h.webdav.getManifest('zzz')).entries['角色A::ModA'].archiveId).toBe(tx!.archiveId)
    expect(readJson(path.join(archivedDir, 'mod.json')).cloudArchive.status).toBe('archived')
  })
})

describe('CloudArchiveService 边界竞态与监听器（minor）', () => {
  it('waitAtBoundary 之后、打包之前置暂停：不调用打包原语，任务停 paused_by_game', async () => {
    const h = setup()
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    // 第 1 次 isPaused 来自 runTask 的 preflight，第 2 次来自 waitAtBoundary，
    // 第 3 次来自 beginInterruptibleStage 的复查——此时才置暂停，稳定复现边界竞态
    let checks = 0
    h.watcher.isPaused = () => {
      checks += 1
      return checks >= 3
    }

    const taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    await vi.waitFor(() => expect(h.service.getTask(taskId)?.phase).toBe('paused_by_game'))
    expect(h.packCalls).toHaveLength(0)

    h.watcher.isPaused = () => false
    const result = await h.service.waitForTask(taskId)
    expect(result.phase).toBe('completed')
    expect(h.packCalls).toHaveLength(1)
  })

  it('多次暂停重试后 abort 监听器不累积', async () => {
    const signals = new Set<AbortSignal>()
    const originalAdd = AbortSignal.prototype.addEventListener
    vi.spyOn(AbortSignal.prototype, 'addEventListener').mockImplementation(function (
      this: AbortSignal,
      type: string,
      listener: any,
      options?: any
    ) {
      signals.add(this)
      return originalAdd.call(this, type, listener, options)
    })

    let pauseCount = 0
    const h = setup({
      onTaskUpdate: (task) => {
        if (task.phase === 'uploading' && pauseCount < 2) {
          pauseCount += 1
          h.watcher.setPaused(true)
        } else if (task.phase === 'paused_by_game') {
          h.watcher.setPaused(false)
        }
      }
    })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    const originalPut = h.webdav.putFile.bind(h.webdav)
    let uploads = 0
    h.webdav.putFile = async (relPath, localFile, options = {}) => {
      uploads += 1
      if (options.signal?.aborted) throw abortError()
      return originalPut(relPath, localFile, options)
    }

    const result = await archive(h.service)

    expect(result.phase).toBe('completed')
    expect(pauseCount).toBe(2)
    expect(uploads).toBe(3)
    for (const signal of signals) {
      expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    }
  })
})

describe('CloudArchiveService 任务列表与元数据补同步（M3-4b）', () => {
  function writeCloudMod(modDir: string, meta: Record<string, unknown>, cloud: Record<string, unknown>): void {
    fs.mkdirSync(modDir, { recursive: true })
    fs.writeFileSync(path.join(modDir, 'mod.json'), JSON.stringify({
      name: '测试Mod',
      coverImage: 'cover.png',
      ...meta,
      cloudArchive: {
        schemaVersion: 1,
        archiveSha256: 'a'.repeat(64),
        archiveSize: 1,
        unpackedSize: 1,
        unpackedFileCount: 1,
        contentFingerprint: 'f',
        archivedAt: '2026-01-01T00:00:00.000Z',
        metaUpdatedAt: '2026-01-01T00:00:00.000Z',
        ...cloud
      }
    }, null, 2), 'utf8')
  }

  it('listTasks 返回副本、运行中优先、按游戏过滤', async () => {
    const h = setup()
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    const done = await archive(h.service)
    expect(done.phase).toBe('completed')

    // 用暂停把第二个任务钉在未终结态，避免依赖时序
    h.watcher.paused = true
    const runningId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    await vi.waitFor(() => expect(h.service.getTask(runningId)?.phase).toBe('paused_by_game'))

    const list = h.service.listTasks()
    expect(list.map((t) => t.taskId)).toEqual([runningId, done.taskId])
    expect(list[0].phase).toBe('paused_by_game')
    expect(list[1].phase).toBe('completed')

    // 返回的是状态副本，改它不能影响服务内部记录
    list[0].phase = 'completed'
    expect(h.service.getTask(runningId)?.phase).toBe('paused_by_game')

    expect(h.service.listTasks('zzz')).toHaveLength(2)
    expect(h.service.listTasks('other')).toHaveLength(0)

    h.watcher.paused = false
    await h.service.waitForTask(runningId)
  })

  it('syncDirtyMeta 回写 metaSnapshot 并清掉本地 metaDirty', async () => {
    const h = setup()
    h.webdav.seed('zzz', [
      makeEntry('zzz', { modKey: '角色A::ModA', folderName: 'ModA', archiveId: 'archive-1', metaSnapshot: {} })
    ])
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeCloudMod(modDir, { name: '新名字', author: '新作者' }, {
      status: 'local_synced',
      archiveId: 'archive-1',
      metaDirty: true
    })

    const result = await h.service.syncDirtyMeta('zzz')
    expect(result).toEqual({ syncedCount: 1, errors: [] })

    const manifest = await h.webdav.getManifest('zzz')
    expect(manifest.entries['角色A::ModA'].metaSnapshot.name).toBe('新名字')
    expect(manifest.entries['角色A::ModA'].metaSnapshot.author).toBe('新作者')
    expect(manifest.entries['角色A::ModA'].metaUpdatedAt).not.toBe('2026-01-01T00:00:00.000Z')

    const local = readJson(path.join(modDir, 'mod.json'))
    expect(local.cloudArchive.metaDirty).toBe(false)
  })

  it('syncDirtyMeta 处理待迁移键：旧键墓碑、新键继承 archiveId、pending 清空', async () => {
    const h = setup()
    h.webdav.seed('zzz', [
      makeEntry('zzz', { modKey: '角色A::OldName', folderName: 'OldName', archiveId: 'same-archive' })
    ])
    const modDir = path.join(h.roots.zzz, '角色A', 'DISABLED_NewName')
    writeCloudMod(modDir, { name: '新显示名' }, {
      status: 'local_synced',
      archiveId: 'same-archive',
      pendingKeyMigrationFrom: '角色A::OldName',
      metaDirty: true
    })

    const result = await h.service.syncDirtyMeta('zzz')
    expect(result).toEqual({ syncedCount: 1, errors: [] })

    const manifest = await h.webdav.getManifest('zzz')
    expect(manifest.entries['角色A::OldName'].deleted).toBe(true)
    expect(manifest.entries['角色A::NewName']).toBeTruthy()
    expect(manifest.entries['角色A::NewName'].archiveId).toBe('same-archive')
    expect(manifest.entries['角色A::NewName'].displayName).toBe('新显示名')

    const local = readJson(path.join(modDir, 'mod.json'))
    expect(local.cloudArchive.metaDirty).toBe(false)
    expect(local.cloudArchive.pendingKeyMigrationFrom).toBeUndefined()
  })

  it('syncDirtyMeta 提交失败时保留 metaDirty 且不抛出', async () => {
    const h = setup()
    h.webdav.seed('zzz', [
      makeEntry('zzz', { modKey: '角色A::ModA', folderName: 'ModA', archiveId: 'archive-1' })
    ])
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeCloudMod(modDir, { name: '离线改名' }, {
      status: 'local_synced',
      archiveId: 'archive-1',
      metaDirty: true
    })
    h.webdav.failNextCommit = new Error('offline')

    const result = await h.service.syncDirtyMeta('zzz')
    expect(result.syncedCount).toBe(0)
    expect(result.errors).toEqual([{ modKey: '角色A::ModA', error: 'offline' }])
    expect(readJson(path.join(modDir, 'mod.json')).cloudArchive.metaDirty).toBe(true)
  })

  it('syncDirtyMeta 有云任务在跑时整批延期，任务结束后恢复补同步', async () => {
    const h = setup({ watcherPaused: true })
    h.webdav.seed('zzz', [
      makeEntry('zzz', { modKey: '角色A::ModA', folderName: 'ModA', archiveId: 'archive-a' }),
      makeEntry('zzz', { modKey: '角色A::ModB', folderName: 'ModB', archiveId: 'archive-b', metaSnapshot: {} })
    ])
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    const modDir = path.join(h.roots.zzz, '角色A', 'ModB')
    writeCloudMod(modDir, { name: '待同步' }, {
      status: 'local_synced',
      archiveId: 'archive-b',
      metaDirty: true
    })

    const taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    await vi.waitFor(() => expect(h.service.getTask(taskId)?.phase).toBe('paused_by_game'))

    const commitSpy = vi.spyOn(h.webdav, 'commitManifestAtomic')
    const deferred = await h.service.syncDirtyMeta('zzz')
    expect(deferred).toEqual({
      syncedCount: 0,
      errors: [{ modKey: 'zzz', error: '云端任务进行中，元数据同步已延期' }]
    })
    expect(commitSpy).not.toHaveBeenCalled()
    expect(readJson(path.join(modDir, 'mod.json')).cloudArchive.metaDirty).toBe(true)

    h.watcher.setPaused(false)
    await h.service.waitForTask(taskId)
    commitSpy.mockClear()
    const result = await h.service.syncDirtyMeta('zzz')
    expect(result).toEqual({ syncedCount: 1, errors: [] })
    expect(commitSpy).toHaveBeenCalled()
    expect(readJson(path.join(modDir, 'mod.json')).cloudArchive.metaDirty).toBe(false)
  })

  it('syncDirtyMeta 循环内复检：同步中途任务启动后剩余项不再提交', async () => {
    const h = setup({ watcherPaused: true })
    h.webdav.seed('zzz', [
      makeEntry('zzz', { modKey: '角色A::ModA', folderName: 'ModA', archiveId: 'archive-a', metaSnapshot: {} }),
      makeEntry('zzz', { modKey: '角色A::ModB', folderName: 'ModB', archiveId: 'archive-b', metaSnapshot: {} })
    ])
    const dirA = path.join(h.roots.zzz, '角色A', 'ModA')
    const dirB = path.join(h.roots.zzz, '角色A', 'ModB')
    writeCloudMod(dirA, { name: 'A 新名' }, { status: 'local_synced', archiveId: 'archive-a', metaDirty: true })
    writeCloudMod(dirB, { name: 'B 新名' }, { status: 'local_synced', archiveId: 'archive-b', metaDirty: true })
    const triggerDir = path.join(h.roots.zzz, '角色A', 'Trigger')
    writeModFiles(triggerDir)

    // harness 的 commit 钩子在第一次清单提交后同步入队一个归档任务，
    // 模拟「同步进行中用户又发起任务」。watcherPaused 让任务停在未终结态，
    // 这样第二次循环一定能看到 hasRunningCloudTasks()=true。
    let taskId = ''
    h.webdav.onCommit = (gameId) => {
      expect(gameId).toBe('zzz')
      taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'Trigger' })
    }
    const commitSpy = vi.spyOn(h.webdav, 'commitManifestAtomic')

    const result = await h.service.syncDirtyMeta('zzz')

    expect(result.syncedCount).toBe(1)
    expect(result.errors).toEqual([{ modKey: 'zzz', error: '云端任务进行中，元数据同步已延期' }])
    expect(commitSpy).toHaveBeenCalledTimes(1)
    const stillDirty = [dirA, dirB].filter(
      (dir) => readJson(path.join(dir, 'mod.json')).cloudArchive.metaDirty === true
    )
    expect(stillDirty).toHaveLength(1)

    h.watcher.setPaused(false)
    expect((await h.service.waitForTask(taskId)).phase).toBe('completed')
  })

  it('syncDirtyMeta 缺 archiveId 记为错误且不清脏；游戏不存在直接返回错误', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeCloudMod(modDir, {}, { status: 'local_synced', metaDirty: true })

    const result = await h.service.syncDirtyMeta('zzz')
    expect(result.syncedCount).toBe(0)
    expect(result.errors[0].modKey).toBe('角色A::ModA')
    expect(readJson(path.join(modDir, 'mod.json')).cloudArchive.metaDirty).toBe(true)

    const missing = await h.service.syncDirtyMeta('missing')
    expect(missing.syncedCount).toBe(0)
    expect(missing.errors[0]).toEqual({ modKey: 'missing', error: '找不到游戏配置: missing' })
  })
})


describe('CloudArchiveService 孤儿清理独占守卫与实时保护集合（R4）', () => {
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void
    const promise = new Promise<void>((done) => { resolve = done })
    return { promise, resolve }
  }

  async function caughtCode(fn: () => unknown): Promise<string | undefined> {
    try {
      await fn()
      return undefined
    } catch (err: any) {
      return err?.code
    }
  }

  it('清理期间拒绝本机归档/恢复入队，结束后释放守卫可正常运行', async () => {
    const h = setup()
    const modDir = path.join(h.roots.zzz, '角色A', 'ModA')
    writeModFiles(modDir)
    const entered = deferred()
    const release = deferred()
    h.webdav.onCleanup = async () => {
      entered.resolve()
      await release.promise
      return {
        scannedCount: 1,
        orphanCount: 0,
        deletedCount: 0,
        skippedRecentCount: 0,
        freedBytes: 0,
        errors: [],
        planId: 'a'.repeat(64)
      }
    }

    const cleaning = h.service.cleanupOrphanBlobs({
      gameId: 'zzz',
      dryRun: false,
      expectedPlanId: 'a'.repeat(64)
    })
    await entered.promise

    expect(await caughtCode(() => h.service.archive({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))).toBe('CLOUD_MOD_BUSY')
    expect(await caughtCode(() => h.service.restore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))).toBe('CLOUD_MOD_BUSY')
    expect(await caughtCode(() => h.service.enqueueArchive({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))).toBe('CLOUD_MOD_BUSY')
    expect(await caughtCode(() => h.service.enqueueRestore({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))).toBe('CLOUD_MOD_BUSY')
    let recoveryRanDuringCleanup = false
    expect(await caughtCode(() => h.service.runRecoveryExclusive(async () => {
      recoveryRanDuringCleanup = true
      return true
    }))).toBe('CLOUD_MOD_BUSY')
    expect(recoveryRanDuringCleanup).toBe(false)
    // 被拒绝的请求不得留下任务或改动骨架
    expect(h.service.listTasks()).toEqual([])
    expect(h.packCalls).toEqual([])
    expect(fs.existsSync(path.join(modDir, 'mod.json'))).toBe(true)
    expect(h.webdav.manifests.get('zzz')).toBeUndefined()

    release.resolve()
    await expect(cleaning).resolves.toMatchObject({ deletedCount: 0 })
    const done = await archive(h.service)
    expect(done.phase).toBe('completed')
    expect(done.errorCode).toBeUndefined()
  })

  it('人工恢复独占期间拒绝清理与入队，结束后释放，避免恢复出的骨架被当作孤儿删除', async () => {
    const h = setup()
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    const entered = deferred()
    const release = deferred()
    const recovering = h.service.runRecoveryExclusive(async () => {
      entered.resolve()
      await release.promise
      return true
    })
    await entered.promise

    expect(await caughtCode(() => h.service.cleanupOrphanBlobs({ gameId: 'zzz', dryRun: true }))).toBe('CLOUD_MOD_BUSY')
    expect(h.webdav.cleanupCalls).toEqual([])
    expect(await caughtCode(() => h.service.enqueueArchive({
      gameId: 'zzz', characterName: '角色A', modName: 'ModA'
    }))).toBe('CLOUD_MOD_BUSY')
    expect(h.service.listTasks()).toEqual([])
    expect(h.packCalls).toEqual([])

    release.resolve()
    await expect(recovering).resolves.toBe(true)
    await expect(h.service.cleanupOrphanBlobs({ gameId: 'zzz', dryRun: true })).resolves.toMatchObject({ scannedCount: 0 })
    expect(h.webdav.cleanupCalls).toHaveLength(1)
    expect((await archive(h.service)).phase).toBe('completed')
  })

  it('已有排队或运行中云任务时拒绝清理，不调用 WebDAV 清理', async () => {
    const packStarted = deferred()
    const packRelease = deferred()
    const h = setup({ packGate: packRelease.promise, onPack: () => packStarted.resolve() })
    writeModFiles(path.join(h.roots.zzz, '角色A', 'ModA'))
    const taskId = h.service.enqueueArchive({ gameId: 'zzz', characterName: '角色A', modName: 'ModA' })
    await packStarted.promise

    expect(await caughtCode(() => h.service.cleanupOrphanBlobs({
      gameId: 'zzz',
      dryRun: true
    }))).toBe('CLOUD_MOD_BUSY')
    expect(h.webdav.cleanupCalls).toEqual([])

    packRelease.resolve()
    expect((await h.service.waitForTask(taskId)).phase).toBe('completed')
    const scan = await h.service.cleanupOrphanBlobs({ gameId: 'zzz', dryRun: true })
    expect(scan.scannedCount).toBe(0)
    expect(h.webdav.cleanupCalls).toHaveLength(1)
  })

  it('每次清理调用都由服务注入实时 WAL 与本机骨架 archiveId，不信任调用方旧保护参数', async () => {
    const h = setup()
    const root = h.roots.zzz
    const skeletonDir = path.join(root, '角色A', 'ModSkeleton')
    fs.mkdirSync(skeletonDir, { recursive: true })
    fs.writeFileSync(path.join(skeletonDir, 'mod.json'), JSON.stringify({
      name: '本地骨架',
      cloudArchive: { schemaVersion: 1, status: 'local_synced', archiveId: 'local-skeleton-id' }
    }), 'utf8')

    const modDir = path.join(root, '角色A', 'ModWal')
    const siblings = cloudWal.buildSiblingPaths(modDir, 'cleanup-live-wal')
    cloudWal.beginTransaction({
      txId: 'cleanup-live-wal',
      type: 'restore',
      gameId: 'zzz',
      modKey: '角色A::ModWal',
      modDir,
      stageDir: siblings.stageDir,
      backupDir: siblings.backupDir,
      archiveId: 'pending-wal-id',
      archiveSha256: 'b'.repeat(64),
      archiveSize: 10,
      unpackedSize: 10,
      unpackedFileCount: 1,
      contentFingerprint: 'fp-wal',
      manifestCommitted: false
    })

    await h.service.cleanupOrphanBlobs({
      gameId: 'zzz',
      dryRun: true,
      walArchiveIds: ['caller-stale-id'],
      getProtectedArchiveIds: () => ['caller-override-id']
    })

    expect(h.webdav.cleanupCalls).toHaveLength(1)
    expect(h.webdav.cleanupCalls[0].walArchiveIds).toEqual([])
    expect(h.webdav.cleanupProtectedIds[0]).toEqual(expect.arrayContaining([
      'local-skeleton-id',
      'pending-wal-id'
    ]))
    expect(h.webdav.cleanupProtectedIds[0]).not.toContain('caller-stale-id')
    expect(h.webdav.cleanupProtectedIds[0]).not.toContain('caller-override-id')
  })
})
