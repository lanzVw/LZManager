import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PersistBridgeManager } from '../src/core/persist-bridge'

const roots: string[] = []

function fixture(ini: string, content: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-persist-'))
  roots.push(root)
  const mods = path.join(root, 'Mods')
  const mod = path.join(mods, 'Character', 'Skin')
  fs.mkdirSync(mod, { recursive: true })
  fs.mkdirSync(path.join(root, 'qaqm'), { recursive: true })
  fs.writeFileSync(path.join(mod, ini), content, 'utf8')
  return { root, mods, mod }
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('PersistBridgeManager namespace mapping', () => {
  it('uses an explicit namespace for d3dx_user keys', () => {
    const f = fixture('main.ini', 'namespace = Outfit\\Main\n\n[Constants]\nglobal persist $hair = 1\n')
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)
    expect(info.variables[0].namespace).toBe('Outfit\\Main')
    expect(info.variables[0].supported).toBe(true)

    expect(manager.updateModVariable(f.root, f.mods, f.mod, 'hair', '0').success).toBe(true)
    const user = fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')
    expect(user).toContain('$\\Outfit\\Main\\hair = 0')
    expect(user).not.toContain('QAQM\\Persist\\Bridge_')
  })

  it('uses the game namespace including Mods root and ini filename', () => {
    const f = fixture('main.ini', '[Constants]\nglobal persist $body = 0\n')
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)
    expect(info.variables[0].namespace).toBe('Mods\\Character\\Skin\\main.ini')
    expect(manager.updateModVariable(f.root, f.mods, f.mod, 'body', '1').success).toBe(true)
    expect(fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')).toContain('$\\Mods\\Character\\Skin\\main.ini\\body = 1')
  })

  it('reads persist declarations from both old .qaqm-persistbak and new .lz-persistbak', () => {
    const f = fixture(
      'main.ini',
      'namespace = Compat\\Backup\n\n[Constants]\nglobal persist $base = 0\n'
    )
    fs.writeFileSync(
      path.join(f.mod, 'main.ini.qaqm-persistbak'),
      '[Constants]\nglobal persist $legacy = 1\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(f.mod, 'main.ini.lz-persistbak'),
      '[Constants]\nglobal persist $current = 2\n',
      'utf8'
    )

    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)
    const names = info.variables.map((variable) => variable.name.toLowerCase()).sort()

    expect(names).toEqual(['base', 'current', 'legacy'])
  })

  it('snapshots and restores a non-bridge mod through its qaqm_state file', () => {
    const f = fixture('main.ini', 'namespace = RabbitFX\n\n[Constants]\nglobal persist $censor = 0\n')
    fs.writeFileSync(
      path.join(f.root, 'd3dx_user.ini'),
      '[Constants]\n$\\RabbitFX\\censor = 1\n',
      'utf8'
    )
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)
    expect(info.variables[0].currentValue).toBe('1')

    expect(manager.syncModPersistOnToggle(f.root, f.mods, f.mod, false)).toBe(true)
    const statePath = path.join(f.root, 'qaqm', 'cache', `qaqm_state_${info.hash}.ini`)
    expect(fs.existsSync(statePath)).toBe(true)
    expect(fs.readFileSync(statePath, 'utf8')).toContain('global persist $censor = 1')

    // 模拟停用期间游戏重写 d3dx_user.ini，丢掉该 Mod 的变量
    fs.writeFileSync(path.join(f.root, 'd3dx_user.ini'), '[Constants]\n', 'utf8')
    expect(manager.syncModPersistOnToggle(f.root, f.mods, f.mod, true)).toBe(true)
    expect(fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')).toContain('$\\RabbitFX\\censor = 1')
  })

  it('snapshots and restores path-namespace mods as well', () => {
    const f = fixture('main.ini', '[Constants]\nglobal persist $body = 0\n')
    fs.writeFileSync(
      path.join(f.root, 'd3dx_user.ini'),
      '[Constants]\n$\\Mods\\Character\\Skin\\main.ini\\body = 2\n',
      'utf8'
    )
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)
    expect(info.variables[0].currentValue).toBe('2')

    expect(manager.syncModPersistOnToggle(f.root, f.mods, f.mod, false)).toBe(true)
    const statePath = path.join(f.root, 'qaqm', 'cache', `qaqm_state_${info.hash}.ini`)
    expect(fs.readFileSync(statePath, 'utf8')).toContain('global persist $body = 2')

    fs.writeFileSync(path.join(f.root, 'd3dx_user.ini'), '[Constants]\n', 'utf8')
    expect(manager.syncModPersistOnToggle(f.root, f.mods, f.mod, true)).toBe(true)
    expect(fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')).toContain(
      '$\\Mods\\Character\\Skin\\main.ini\\body = 2'
    )
  })

  it('keeps variables from multiple ini namespaces independent and resets them', () => {
    const f = fixture('a.ini', 'namespace = A\n\n[Constants]\nglobal persist $x = 0\n')
    fs.writeFileSync(path.join(f.mod, 'b.ini'), 'namespace = B\n\n[Constants]\nglobal persist $x = 1\n', 'utf8')
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)
    expect(info.variables.map((v) => v.namespace)).toEqual(['A', 'B'])
    expect(manager.updateModVariable(f.root, f.mods, f.mod, 'x', '1')).toEqual({
      success: false,
      error: '此 Mod 存在同名但不同 namespace 的变量，无法安全确定目标'
    })
    expect(manager.resetModVariables(f.root, f.mods, f.mod).resetCount).toBe(2)
    const reset = fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')
    expect(reset).toContain('$\\A\\x = 0')
    expect(reset).toContain('$\\B\\x = 1')
  })

  it('accepts vector and signed numeric values and injects them live without allowing ini syntax injection', () => {
    const f = fixture('main.ini', '[Constants]\nglobal persist $hair = 1\n')
    const manager = new PersistBridgeManager()

    const vectorUpdate = manager.updateModVariable(f.root, f.mods, f.mod, 'hair', '-0.5, 1.0')
    expect(vectorUpdate.success).toBe(true)
    expect(vectorUpdate.liveApply?.groups[0].assignments[0].value).toBe('-0.5, 1.0')
    expect(manager.ensureEnvironment(f.root, false)).toBe(true)
    expect(manager.writeLiveApply(f.root, vectorUpdate.liveApply).success).toBe(true)
    const apply = fs.readFileSync(path.join(f.root, 'qaqm', 'qaqm_persist_apply', '0.ini'), 'utf8')
    expect(apply).toContain('post $hair = -0.5, 1.0')
    expect(manager.updateModVariable(f.root, f.mods, f.mod, 'hair', '1\nInjected = 1')).toEqual({
      success: false,
      error: '变量名或设定值无效'
    })
  })

  it('strips DISABLED_ from mod folder when deriving default namespace', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-persist-'))
    roots.push(root)
    const mods = path.join(root, 'Mods')
    const disabledMod = path.join(mods, 'Character', 'DISABLED_Skin')
    fs.mkdirSync(disabledMod, { recursive: true })
    fs.mkdirSync(path.join(root, 'qaqm'), { recursive: true })
    fs.writeFileSync(path.join(disabledMod, 'main.ini'), '[Constants]\nglobal persist $body = 0\n', 'utf8')

    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(disabledMod, mods, root)
    expect(info.variables[0].namespace).toBe('Mods\\Character\\Skin\\main.ini')

    expect(manager.updateModVariable(root, mods, disabledMod, 'body', '1').success).toBe(true)
    const user = fs.readFileSync(path.join(root, 'd3dx_user.ini'), 'utf8')
    expect(user).toContain('$\\Mods\\Character\\Skin\\main.ini\\body = 1')
    expect(user).not.toContain('DISABLED_')

    // Reading persist info from disabled mod should retrieve the updated value from d3dx_user.ini
    const infoAfter = manager.getModPersistInfo(disabledMod, mods, root)
    expect(infoAfter.variables[0].currentValue).toBe('1')
  })

  it('allows updating duplicate-name variables when targetNamespace is provided', () => {
    const f = fixture('a.ini', 'namespace = A\n\n[Constants]\nglobal persist $x = 0\n')
    fs.writeFileSync(path.join(f.mod, 'b.ini'), 'namespace = B\n\n[Constants]\nglobal persist $x = 1\n', 'utf8')
    const manager = new PersistBridgeManager()

    // Disambiguated update targeting namespace A
    expect(manager.updateModVariable(f.root, f.mods, f.mod, 'x', '2', 'A').success).toBe(true)
    const user = fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')
    expect(user).toContain('$\\A\\x = 2')
    expect(user).not.toContain('$\\B\\x = 2')
  })

  it('accepts variable names with leading $ and strips it safely', () => {
    const f = fixture('main.ini', 'namespace = Outfit\\Main\n\n[Constants]\nglobal persist $hair = 1\n')
    const manager = new PersistBridgeManager()

    expect(manager.updateModVariable(f.root, f.mods, f.mod, '$hair', '0').success).toBe(true)
    const user = fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')
    expect(user).toContain('$\\Outfit\\Main\\hair = 0')
  })

  it('supports the persist global declaration order used by some tools', () => {
    const f = fixture('main.ini', 'namespace = RabbitFX\n\n[Constants]\npersist global $censor = 0\n')
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)

    expect(info.variables).toHaveLength(1)
    expect(info.variables[0].name).toBe('censor')
    expect(manager.updateModVariable(f.root, f.mods, f.mod, 'censor', '1').success).toBe(true)
    expect(fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')).toContain('$\\RabbitFX\\censor = 1')
  })

  it('keeps decimal toggle values and injects them live', () => {
    const f = fixture(
      'main.ini',
      'namespace = Slider\n\n[Constants]\nglobal persist $scale = 0.5\n\n[KeyScale]\nkey = VK_F1\n$scale = 0.5, 1.0, 1.5\n'
    )
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)

    expect(info.variables[0].allowedValues).toEqual(['0.5', '1.0', '1.5'])
    const update = manager.updateModVariable(f.root, f.mods, f.mod, 'scale', '1.5')
    expect(update.liveApply?.groups[0].assignments).toEqual([{ name: 'scale', value: '1.5' }])
  })

  it('infers multi-position controls from equality checks and menu cycles', () => {
    const f = fixture(
      'main.ini',
      [
        'global persist $glasses = 1',
        '',
        '[Draw]',
        'if $glasses == 0',
        'if $glasses == 1',
        '',
        '[CommandListSetButtonCondition]',
        'if $glasses < 2',
        '$glasses = $glasses + 1',
        'else',
        '$glasses = 0',
        ''
      ].join('\n')
    )
    fs.writeFileSync(
      path.join(f.root, 'd3dx_user.ini'),
      '[Constants]\n$\\Mods\\Character\\Skin\\main.ini\\glasses = 2\n',
      'utf8'
    )

    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)

    expect(info.variables[0]).toMatchObject({
      name: 'glasses',
      currentValue: '2',
      inputKind: 'enum',
      allowedValues: ['0', '1', '2']
    })
  })

  it('uses a numeric input for computed float offsets', () => {
    const f = fixture(
      'main.ini',
      [
        'namespace = Offset',
        '',
        '[Constants]',
        'global persist $final_x_off = -1',
        '',
        '[Present]',
        '$final_x_off = 0.5 - $x_size / 2 + -0.01701',
        ''
      ].join('\n')
    )

    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)

    expect(info.variables[0]).toMatchObject({
      name: 'final_x_off',
      inputKind: 'number',
      step: 0.01
    })
    expect(info.variables[0].allowedValues).toBeUndefined()
  })

  it('never modifies or rewrites original Mod INI files', () => {
    const originalContent = 'namespace = Outfit\\Main\n\n[Constants]\nglobal persist $hair = 1\n'
    const f = fixture('main.ini', originalContent)
    const iniPath = path.join(f.mod, 'main.ini')
    const manager = new PersistBridgeManager()

    manager.updateModVariable(f.root, f.mods, f.mod, 'hair', '0')
    expect(fs.readFileSync(iniPath, 'utf8')).toBe(originalContent)

    manager.resetModVariables(f.root, f.mods, f.mod)
    expect(fs.readFileSync(iniPath, 'utf8')).toBe(originalContent)

    manager.syncModPersistOnToggle(f.root, f.mods, f.mod, true)
    expect(fs.readFileSync(iniPath, 'utf8')).toBe(originalContent)

    manager.syncModPersistOnToggle(f.root, f.mods, f.mod, false)
    expect(fs.readFileSync(iniPath, 'utf8')).toBe(originalContent)
  })

  it('marks variables with invalid namespace as unsupported and rejects edits', () => {
    const f = fixture('main.ini', 'namespace = "Bad#Namespace"\n\n[Constants]\nglobal persist $var = 1\n')
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)

    expect(info.variables[0].supported).toBe(false)
    expect(info.variables[0].supportError).toBe('namespace 包含非法字符')
    expect(manager.updateModVariable(f.root, f.mods, f.mod, 'var', '0')).toEqual({
      success: false,
      error: 'namespace 包含非法字符'
    })
  })

  it('writes live apply post commands against an explicit namespace and wires the index', () => {
    const f = fixture('main.ini', 'namespace = Outfit\\Main\n\n[Constants]\nglobal persist $hair = 1\n')
    const manager = new PersistBridgeManager()
    const update = manager.updateModVariable(f.root, f.mods, f.mod, 'hair', '2')

    expect(update.liveApply).toEqual({
      groups: [{ namespace: 'Outfit\\Main', assignments: [{ name: 'hair', value: '2' }] }]
    })
    expect(manager.ensureEnvironment(f.root, false)).toBe(true)
    expect(manager.writeLiveApply(f.root, update.liveApply).success).toBe(true)

    const includer = fs.readFileSync(path.join(f.root, 'qaqm', 'qaqm_includer.ini'), 'utf8')
    expect(includer).toContain('[IncludePersistApply]')
    expect(includer).toContain('include = qaqm_persist_apply.ini')

    const index = fs.readFileSync(path.join(f.root, 'qaqm', 'qaqm_persist_apply.ini'), 'utf8')
    expect(index).toContain('include = qaqm_persist_apply\\0.ini')
    const apply = fs.readFileSync(path.join(f.root, 'qaqm', 'qaqm_persist_apply', '0.ini'), 'utf8')
    expect(apply).toContain('namespace = Outfit\\Main')
    expect(apply).toContain('post $hair = 2')
  })

  it('writes live apply against the default file namespace when the ini has no preamble', () => {
    const f = fixture('main.ini', '[Constants]\nglobal persist $body = 0\n')
    const manager = new PersistBridgeManager()
    const update = manager.updateModVariable(f.root, f.mods, f.mod, 'body', '1')

    expect(update.liveApply?.groups[0].namespace).toBe('Mods\\Character\\Skin\\main.ini')
    expect(manager.ensureEnvironment(f.root, false)).toBe(true)
    expect(manager.writeLiveApply(f.root, update.liveApply).success).toBe(true)
    const apply = fs.readFileSync(path.join(f.root, 'qaqm', 'qaqm_persist_apply', '0.ini'), 'utf8')
    expect(apply).toContain('namespace = Mods\\Character\\Skin\\main.ini')
    expect(apply).toContain('post $body = 1')
  })

  it('keeps legacy bridge namespaces, state files and active includes in sync', () => {
    const hash = '6571342a40b3'
    const originalContent = [
      '[Constants]',
      'global persist $Jacket = 1',
      `$\\QAQM\\Persist\\Bridge_${hash}\\Jacket = 1, 0`,
      ''
    ].join('\n')
    const f = fixture('main.ini', originalContent)
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)

    expect(info.variables[0].namespace).toBe(`QAQM\\Persist\\Bridge_${hash}`)
    expect(info.variables[0].bridgeHash).toBe(hash)
    const update = manager.updateModVariable(f.root, f.mods, f.mod, 'Jacket', '0')
    expect(update.success).toBe(true)
    expect(update.liveApply?.groups[0].namespace).toBe(`QAQM\\Persist\\Bridge_${hash}`)

    const user = fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')
    expect(user).toContain(`$\\QAQM\\Persist\\Bridge_${hash}\\Jacket = 0`)
    const state = fs.readFileSync(path.join(f.root, 'qaqm', 'cache', `qaqm_state_${hash}.ini`), 'utf8')
    expect(state).toContain(`namespace = QAQM\\Persist\\Bridge_${hash}`)
    expect(state).toContain('global persist $Jacket = 0')
    const active = fs.readFileSync(path.join(f.root, 'qaqm', 'qaqm_persist_active.ini'), 'utf8')
    expect(active).toContain(`include = cache\\qaqm_state_${hash}.ini`)
    expect(fs.readFileSync(path.join(f.mod, 'main.ini'), 'utf8')).toBe(originalContent)
  })

  it('recovers legacy bridge variables from the state file when the original declaration is missing', () => {
    const hash = '6571342a40b3'
    const f = fixture('main.ini', `[Constants]\n$\\QAQM\\Persist\\Bridge_${hash}\\Jacket = 1, 0\n`)
    const cacheDir = path.join(f.root, 'qaqm', 'cache')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(
      path.join(cacheDir, `qaqm_state_${hash}.ini`),
      `namespace = QAQM\\Persist\\Bridge_${hash}\n\n[Constants]\nglobal persist $Jacket = 1\n`,
      'utf8'
    )

    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)
    expect(info.variables).toHaveLength(1)
    expect(info.variables[0].name).toBe('Jacket')
    expect(info.variables[0].namespace).toBe(`QAQM\\Persist\\Bridge_${hash}`)
    expect(info.variables[0].currentValue).toBe('1')
  })

  it('returns every supported default in a reset live apply group', () => {
    const f = fixture(
      'main.ini',
      'namespace = Outfit\\Main\n\n[Constants]\nglobal persist $hair = 1\nglobal persist $body = 0\n'
    )
    const manager = new PersistBridgeManager()
    const reset = manager.resetModVariables(f.root, f.mods, f.mod)

    expect(reset.success).toBe(true)
    expect(reset.resetCount).toBe(2)
    expect(reset.liveApply).toEqual({
      groups: [
        {
          namespace: 'Outfit\\Main',
          assignments: [
            { name: 'hair', value: '1' },
            { name: 'body', value: '0' }
          ]
        }
      ]
    })
  })
})

describe('PersistBridgeManager state cache pruning', () => {
  function addMod(mods: string, name: string) {
    const dir = path.join(mods, 'Character', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'main.ini'),
      `namespace = Ns\\${name}\n\n[Constants]\nglobal persist $value = 0\n`,
      'utf8'
    )
    return dir
  }

  it('records the source mod and refreshes mtime even when the content is unchanged', () => {
    const f = fixture('main.ini', 'namespace = Src\\Mod\n\n[Constants]\nglobal persist $value = 0\n')
    fs.writeFileSync(path.join(f.root, 'd3dx_user.ini'), '[Constants]\n$\\Src\\Mod\\value = 1\n', 'utf8')
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)
    const statePath = path.join(f.root, 'qaqm', 'cache', `qaqm_state_${info.hash}.ini`)

    manager.syncModPersistOnToggle(f.root, f.mods, f.mod, false)
    expect(fs.readFileSync(statePath, 'utf8')).toContain('; qaqm-src: Character\\Skin')

    const old = new Date(Date.now() - 7 * 24 * 3600 * 1000)
    fs.utimesSync(statePath, old, old)
    manager.syncModPersistOnToggle(f.root, f.mods, f.mod, false)
    expect(fs.statSync(statePath).mtimeMs).toBeGreaterThan(old.getTime() + 60_000)
  })

  it('drops state whose source mod no longer exists', () => {
    const f = fixture('main.ini', 'namespace = Keep\\Mod\n\n[Constants]\nglobal persist $value = 0\n')
    const gone = addMod(f.mods, 'Gone')
    const manager = new PersistBridgeManager()
    const keepHash = manager.getModPersistInfo(f.mod, f.mods, f.root).hash
    const goneHash = manager.getModPersistInfo(gone, f.mods, f.root).hash
    manager.syncModPersistOnToggle(f.root, f.mods, f.mod, false)
    manager.syncModPersistOnToggle(f.root, f.mods, gone, false)

    const keepState = path.join(f.root, 'qaqm', 'cache', `qaqm_state_${keepHash}.ini`)
    const goneState = path.join(f.root, 'qaqm', 'cache', `qaqm_state_${goneHash}.ini`)
    expect(fs.existsSync(keepState)).toBe(true)
    expect(fs.existsSync(goneState)).toBe(true)

    fs.rmSync(gone, { recursive: true, force: true })
    manager.pruneCache(f.root, 200, f.mods)

    expect(fs.existsSync(keepState)).toBe(true)
    expect(fs.existsSync(goneState)).toBe(false)
    const active = fs.readFileSync(path.join(f.root, 'qaqm', 'qaqm_persist_active.ini'), 'utf8')
    expect(active).not.toContain(`qaqm_state_${goneHash}`)
  })

  it('keeps state for mods that are merely disabled', () => {
    const f = fixture('main.ini', 'namespace = Off\\Mod\n\n[Constants]\nglobal persist $value = 0\n')
    const manager = new PersistBridgeManager()
    const hash = manager.getModPersistInfo(f.mod, f.mods, f.root).hash
    manager.syncModPersistOnToggle(f.root, f.mods, f.mod, false)
    const statePath = path.join(f.root, 'qaqm', 'cache', `qaqm_state_${hash}.ini`)

    fs.renameSync(f.mod, path.join(f.mods, 'Character', 'DISABLED_Skin'))
    manager.pruneCache(f.root, 200, f.mods)

    expect(fs.existsSync(statePath)).toBe(true)
  })

  it('evicts the least recently synced state first', () => {
    const f = fixture('main.ini', 'namespace = Old\\Mod\n\n[Constants]\nglobal persist $value = 0\n')
    const other = addMod(f.mods, 'Fresh')
    const manager = new PersistBridgeManager()
    const oldHash = manager.getModPersistInfo(f.mod, f.mods, f.root).hash
    const freshHash = manager.getModPersistInfo(other, f.mods, f.root).hash
    manager.syncModPersistOnToggle(f.root, f.mods, f.mod, false)
    manager.syncModPersistOnToggle(f.root, f.mods, other, false)

    const oldState = path.join(f.root, 'qaqm', 'cache', `qaqm_state_${oldHash}.ini`)
    const freshState = path.join(f.root, 'qaqm', 'cache', `qaqm_state_${freshHash}.ini`)
    const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000)
    fs.utimesSync(oldState, weekAgo, weekAgo)

    manager.pruneCache(f.root, 1)

    expect(fs.existsSync(oldState)).toBe(false)
    expect(fs.existsSync(freshState)).toBe(true)
  })
})

describe('PersistBridgeManager bracket folder names', () => {
  function bracketFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-persist-bracket-'))
    roots.push(root)
    const mods = path.join(root, 'Mods')
    const mod = path.join(mods, '艾尔妲·挽昼', '[OG]Eldreda Skin Toggle')
    fs.mkdirSync(mod, { recursive: true })
    fs.mkdirSync(path.join(root, 'qaqm'), { recursive: true })
    fs.writeFileSync(
      path.join(mod, 'EldredaSkinToggle(OG).ini'),
      '[Constants]\nglobal persist $q5e7e41c8f3ab = 1\n',
      'utf8'
    )
    return { root, mods, mod }
  }

  it('treats a namespace containing square brackets as supported', () => {
    const f = bracketFixture()
    const manager = new PersistBridgeManager()
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)

    expect(info.variables[0].namespace).toBe(
      'Mods\\艾尔妲·挽昼\\[OG]Eldreda Skin Toggle\\EldredaSkinToggle(OG).ini'
    )
    expect(info.variables[0].supported).toBe(true)
  })

  it('snapshots and restores values for a bracketed mod path', () => {
    const f = bracketFixture()
    fs.writeFileSync(
      path.join(f.root, 'd3dx_user.ini'),
      '[Constants]\n$\\Mods\\艾尔妲·挽昼\\[OG]Eldreda Skin Toggle\\EldredaSkinToggle(OG).ini\\q5e7e41c8f3ab = 3\n',
      'utf8'
    )
    const manager = new PersistBridgeManager()
    const hash = manager.getModPersistInfo(f.mod, f.mods, f.root).hash

    expect(manager.syncModPersistOnToggle(f.root, f.mods, f.mod, false)).toBe(true)
    const statePath = path.join(f.root, 'qaqm', 'cache', `qaqm_state_${hash}.ini`)
    expect(fs.readFileSync(statePath, 'utf8')).toContain('global persist $q5e7e41c8f3ab = 3')

    fs.writeFileSync(path.join(f.root, 'd3dx_user.ini'), '[Constants]\n', 'utf8')
    expect(manager.syncModPersistOnToggle(f.root, f.mods, f.mod, true)).toBe(true)
    expect(fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')).toContain(
      '$\\Mods\\艾尔妲·挽昼\\[OG]Eldreda Skin Toggle\\EldredaSkinToggle(OG).ini\\q5e7e41c8f3ab = 3'
    )
  })

  it('still rejects namespaces with characters that break ini parsing', () => {
    // 注意不能用 # 或 ; 测：parseIniNamespace 会把它们当行内注释截断，非法字符根本到不了校验处
    const f = fixture('main.ini', 'namespace = Bad$Namespace\n\n[Constants]\nglobal persist $var = 1\n')
    const manager = new PersistBridgeManager()
    expect(manager.getModPersistInfo(f.mod, f.mods, f.root).variables[0].supported).toBe(false)
  })
})

describe('PersistBridgeManager locked parameter snapshot', () => {
  const NS = 'Outfit\\Main'

  function lockFixture() {
    const f = fixture('main.ini', `namespace = ${NS}\n\n[Constants]\nglobal persist $hair = 1\nglobal persist $body = 0\n`)
    fs.writeFileSync(path.join(f.root, 'd3dx_user.ini'), `[Constants]\n$\\${NS}\\hair = 2\n$\\${NS}\\body = 1\n`, 'utf8')
    return f
  }

  it('writes the snapshot into mod.json so it survives cache clearing', () => {
    const f = lockFixture()
    const manager = new PersistBridgeManager()

    expect(manager.lockModVariables(f.root, f.mods, f.mod).count).toBe(2)
    const meta = JSON.parse(fs.readFileSync(path.join(f.mod, 'mod.json'), 'utf8'))
    expect(meta.persistLock.values[`${NS}\\hair`.toLowerCase()]).toBe('2')
    expect(meta.persistLock.values[`${NS}\\body`.toLowerCase()]).toBe('1')

    // 缓存被清空后锁定值仍在（两者是彼此独立的存储）
    manager.clearCache(f.root)
    expect(manager.getModPersistInfo(f.mod, f.mods, f.root).lock?.values[`${NS}\\hair`.toLowerCase()]).toBe('2')
  })

  it('exposes lockedValue per variable and restores it into d3dx_user.ini', () => {
    const f = lockFixture()
    const manager = new PersistBridgeManager()
    manager.lockModVariables(f.root, f.mods, f.mod)

    // 模拟用户在游戏里用作者热键改了值，d3dx_user 已经不是锁定时的样子
    fs.writeFileSync(path.join(f.root, 'd3dx_user.ini'), `[Constants]\n$\\${NS}\\hair = 5\n$\\${NS}\\body = 0\n`, 'utf8')
    const drifted = manager.getModPersistInfo(f.mod, f.mods, f.root)
    expect(drifted.variables.find((v) => v.name === 'hair')?.currentValue).toBe('5')
    expect(drifted.variables.find((v) => v.name === 'hair')?.lockedValue).toBe('2')

    const res = manager.restoreLockedVariables(f.root, f.mods, f.mod)
    expect(res.success).toBe(true)
    expect(res.count).toBe(2)
    const user = fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')
    expect(user).toContain(`$\\${NS}\\hair = 2`)
    expect(user).toContain(`$\\${NS}\\body = 1`)
    expect(res.liveApply?.groups[0].assignments).toEqual(
      expect.arrayContaining([{ name: 'hair', value: '2' }, { name: 'body', value: '1' }])
    )
  })

  it('unlock removes only the snapshot and keeps current values', () => {
    const f = lockFixture()
    const manager = new PersistBridgeManager()
    manager.lockModVariables(f.root, f.mods, f.mod)
    expect(manager.unlockModVariables(f.mod).success).toBe(true)

    const meta = JSON.parse(fs.readFileSync(path.join(f.mod, 'mod.json'), 'utf8'))
    expect(meta.persistLock).toBeUndefined()
    expect(fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')).toContain(`$\\${NS}\\hair = 2`)
    expect(manager.restoreLockedVariables(f.root, f.mods, f.mod).success).toBe(false)
  })

  it('matches hand-edited keys written with forward slashes or extra backslashes', () => {
    const f = lockFixture()
    const manager = new PersistBridgeManager()
    // 手改 mod.json 时常见的写法：正斜杠、带首尾反斜杠、连续分隔符
    fs.writeFileSync(
      path.join(f.mod, 'mod.json'),
      JSON.stringify({
        persistLock: {
          lockedAt: '2026-01-01T00:00:00.000Z',
          values: { '\\outfit/main\\hair': '2', 'outfit//main\\\\body': '1' }
        }
      }),
      'utf8'
    )
    const info = manager.getModPersistInfo(f.mod, f.mods, f.root)
    expect(info.variables.find((v) => v.name === 'hair')?.lockedValue).toBe('2')
    expect(info.variables.find((v) => v.name === 'body')?.lockedValue).toBe('1')
    expect(manager.restoreLockedVariables(f.root, f.mods, f.mod).count).toBe(2)

    // 尾随分隔符：不剥离会被切出空变量名，导致匹配失败
    fs.writeFileSync(
      path.join(f.mod, 'mod.json'),
      JSON.stringify({ persistLock: { lockedAt: '', values: { 'outfit/main/hair/': '2' } } }),
      'utf8'
    )
    expect(manager.getModPersistInfo(f.mod, f.mods, f.root).variables.find((v) => v.name === 'hair')?.lockedValue).toBe('2')
  })

  it('rejects lock/unlock when mod.json is corrupted instead of overwriting it', () => {
    const f = lockFixture()
    const manager = new PersistBridgeManager()
    fs.writeFileSync(path.join(f.mod, 'mod.json'), '{ broken json', 'utf8')

    expect(manager.lockModVariables(f.root, f.mods, f.mod).success).toBe(false)
    expect(manager.unlockModVariables(f.mod).success).toBe(false)
    expect(fs.readFileSync(path.join(f.mod, 'mod.json'), 'utf8')).toBe('{ broken json')
  })

  it('fails restore with a clear error after the mod is renamed (namespace drift)', () => {
    const f = lockFixture()
    const manager = new PersistBridgeManager()
    manager.lockModVariables(f.root, f.mods, f.mod)

    // 改名后隐式 namespace 变化；显式 namespace 的场景由 lockValueKey 归一处理
    const renamed = path.join(f.mods, 'Character', 'SkinRenamed')
    fs.renameSync(f.mod, renamed)
    const info = manager.getModPersistInfo(renamed, f.mods, f.root)
    // 显式 namespace 不随目录变化，锁定仍然有效
    expect(info.variables.every((v) => v.lockedValue !== undefined)).toBe(true)

    // 换成按 ini 路径推导 namespace 的 Mod，才会真正失配
    fs.writeFileSync(
      path.join(renamed, 'main.ini'),
      '[Constants]\nglobal persist $hair = 1\nglobal persist $body = 0\n',
      'utf8'
    )
    const drifted = manager.restoreLockedVariables(f.root, f.mods, renamed)
    expect(drifted.success).toBe(false)
    expect(drifted.error).toContain('重新锁定')
  })

  it('skips locked values containing ini-breaking characters', () => {
    const f = lockFixture()
    const manager = new PersistBridgeManager()
    fs.writeFileSync(
      path.join(f.mod, 'mod.json'),
      JSON.stringify({
        persistLock: { lockedAt: '', values: { [`${NS}\\hair`.toLowerCase()]: '2=3', [`${NS}\\body`.toLowerCase()]: '1' } }
      }),
      'utf8'
    )
    const res = manager.restoreLockedVariables(f.root, f.mods, f.mod)
    expect(res.success).toBe(true)
    expect(res.count).toBe(1)
    const user = fs.readFileSync(path.join(f.root, 'd3dx_user.ini'), 'utf8')
    expect(user).not.toContain('2=3')
    expect(user).toContain(`$\\${NS}\\body = 1`)
  })
})
