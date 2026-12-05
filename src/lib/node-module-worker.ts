import { pathToFileURL } from 'node:url'

type Message = { type: 'run'; modulePath: string; input: unknown } | { type: 'stop' }
const controller = new AbortController()
let running = false

async function finish(message: object, code: number) {
  await new Promise<void>(resolve => process.stdout.write('', () => resolve()))
  await new Promise<void>(resolve => process.stderr.write('', () => resolve()))
  if (process.connected) process.send?.(message, () => process.exit(code))
  else process.exit(code)
}

process.on('message', (message: Message) => {
  if (message.type === 'stop') { controller.abort(new Error('节点已停止')); return }
  if (running) return
  running = true
  void (async () => {
    try {
      const exports = await import(pathToFileURL(message.modulePath).href)
      const execute = exports.default ?? exports.run
      if (typeof execute !== 'function') throw new TypeError('节点模块必须导出 default 函数或 run 函数')
      controller.signal.throwIfAborted()
      process.send?.({ type: 'started' })
      const result = await execute({ input: message.input, signal: controller.signal, log: (line: unknown) => console.log(String(line)) })
      const json = result === undefined ? undefined : JSON.stringify(result)
      if (result !== undefined && (json === undefined || Buffer.byteLength(json) > 64 * 1024)) {
        throw new TypeError('节点结果必须是 64 KiB 以内的 JSON')
      }
      await finish({ type: 'result', json }, 0)
    } catch (error) {
      await finish({ type: 'error', message: (error instanceof Error ? error.message : String(error)).slice(0, 2000) }, 1)
    }
  })()
})
process.once('disconnect', () => { controller.abort(); process.exit(1) })
