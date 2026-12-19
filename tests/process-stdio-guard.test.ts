import { describe, it, expect } from 'vitest'
import { Writable } from 'node:stream'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  guardWritableStream,
  isBrokenStdioError
} from '../src/main/process-stdio-guard'

function makeStream(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    }
  })
}

function streamError(code: string, message = 'boom'): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message)
  err.code = code
  return err
}

describe('main process stdio guard', () => {
  it.each(['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END'])(
    'recognizes closed-pipe code %s',
    (code) => {
      expect(isBrokenStdioError(streamError(code))).toBe(true)
    }
  )

  it('does not classify unrelated or malformed errors as closed pipes', () => {
    expect(isBrokenStdioError(streamError('EACCES'))).toBe(false)
    expect(isBrokenStdioError(new Error('plain'))).toBe(false)
    expect(isBrokenStdioError(null)).toBe(false)
    expect(isBrokenStdioError({ code: 123 })).toBe(false)
  })

  it('keeps the process alive when a guarded stream emits EPIPE', () => {
    const stream = makeStream()
    guardWritableStream(stream)
    expect(() => stream.emit('error', streamError('EPIPE', 'write EPIPE'))).not.toThrow()
    // 真实管道断开后每次写入都会重复报 EPIPE，守卫必须持续有效而不是只挡第一次。
    expect(() => stream.emit('error', streamError('EPIPE', 'write EPIPE'))).not.toThrow()
  })

  it('still surfaces non-pipe stream errors', () => {
    const stream = makeStream()
    guardWritableStream(stream)
    expect(() => stream.emit('error', streamError('EACCES', 'permission denied'))).toThrow('permission denied')
  })

  it('keeps console writes alive after the stdout/stderr reader has closed', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-stdio-guard-'))
    const marker = path.join(tmpDir, 'survived.txt')
    // Node 24 可直接执行 .mts：复制真实源码为 ESM 扩展名，让子进程加载的守卫与主进程完全同一份实现。
    const guardSource = fileURLToPath(new URL('../src/main/process-stdio-guard.ts', import.meta.url))
    const guardCopy = path.join(tmpDir, 'process-stdio-guard.mts')
    fs.copyFileSync(guardSource, guardCopy)
    const childCode = [
      `import { guardProcessStdio } from ${JSON.stringify(pathToFileURL(guardCopy).href)}`,
      `import fs from 'node:fs'`,
      'guardProcessStdio()',
      "setInterval(() => { console.log('tick'); console.warn('warn') }, 20)",
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'alive'); process.exit(0) }, 300)`
    ].join('\n')
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    child.stdout.destroy()
    child.stderr.destroy()
    try {
      const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.on('exit', (code, signal) => resolve({ code, signal }))
      })
      expect(exited).toEqual({ code: 0, signal: null })
      expect(fs.readFileSync(marker, 'utf8')).toBe('alive')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
