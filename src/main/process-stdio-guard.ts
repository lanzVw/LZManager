import type { Writable } from 'node:stream'

const BROKEN_STDIO_CODES = new Set(['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END'])

export function isBrokenStdioError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return typeof code === 'string' && BROKEN_STDIO_CODES.has(code)
}

/**
 * 桌面双击启动时标准输出没有消费者；从终端、脚本或调试器启动时，读取端也可能先退出。
 * 之后任意 console.* 都会让 stdout/stderr 异步发出 EPIPE，无监听时升级为 uncaughtException，
 * 在 GUI 里弹出「遇到内部错误」。这里只吸收已断开的标准流错误，其它流错误仍照常上抛。
 */
export function guardWritableStream(stream: Pick<Writable, 'on'>): void {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (isBrokenStdioError(error)) return
    throw error
  })
}

export function guardProcessStdio(): void {
  guardWritableStream(process.stdout)
  guardWritableStream(process.stderr)
}
