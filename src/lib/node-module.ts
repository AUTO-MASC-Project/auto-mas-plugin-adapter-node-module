import { fork } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { dirname, extname, isAbsolute } from 'node:path'
import { optionalText, type AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import { stopProcess } from '@auto-mas/plugin-sdk/server/execution'
import { readLines } from '@auto-mas/plugin-sdk/server/process'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'

type Message = { type: 'started' } | { type: 'result'; json?: string } | { type: 'error'; message: string }

export function decodeNodeModuleInput(raw: unknown): unknown {
  try {
    const nodeInput = typeof raw === 'string' ? (raw.trim() ? JSON.parse(raw) : {}) : raw ?? {}
    const encoded = JSON.stringify(nodeInput)
    if (!encoded || Buffer.byteLength(encoded) > 64 * 1024) throw new Error()
    return JSON.parse(encoded)
  } catch {
    throw new Error('流程节点输入必须是 64 KiB 以内的 JSON')
  }
}

async function prepare(input: Input) {
  const source = optionalText(input.modulePath)
  if (!isAbsolute(source) || !['.mjs', '.js', '.cjs'].includes(extname(source).toLowerCase())) {
    throw new Error('请选择本机的 .mjs、.js 或 .cjs 文件')
  }
  const modulePath = await realpath(source)
  if (!(await stat(modulePath)).isFile()) throw new Error('流程节点必须是普通文件')
  return { modulePath, nodeInput: decodeNodeModuleInput(input.nodeInput) }
}

export const nodeModule: AdapterSpec = {
  id: 'node-module', title: 'Node.js 工作流节点', description: '执行本机 JavaScript 模块和 Blockly 发布的节点。', group: '通用',
  isolation: { mode: 'arguments' },
  hostedScriptFields: ['modulePath'],
  scriptFields: [
    { key: 'modulePath', label: 'Node.js 模块', kind: 'hostpath', required: true, hint: '选择受信任的模块。它以 AUTO-MASC 后端账户的权限运行。' },
    { key: 'nodeInput', label: '节点输入（JSON）', kind: 'json', hint: '传入模块的 input 参数。' },
  ],
  prepare,
  async validateRun(script) { await prepare({ ...script, ...script.adapterConfig as Input | undefined }) },
  async run(script, { signal, started, log, output }) {
    const { modulePath, nodeInput } = await prepare({ ...script, ...script.adapterConfig as Input | undefined })
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      // Source runs load the .ts worker; the published build only ships the compiled .js next to this file.
      const worker = new URL(`./node-module-worker${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url)
      const child = fork(worker, [], {
        cwd: dirname(modulePath), detached: process.platform !== 'win32', windowsHide: true,
        env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
        execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })
      let result: Extract<Message, { type: 'result' }> | undefined
      let failure: Error | undefined
      let stopTimer: ReturnType<typeof setTimeout> | undefined
      const stop = () => {
        if (stopTimer) return
        if (child.connected) child.send({ type: 'stop' }, () => undefined)
        stopTimer = setTimeout(() => stopProcess(child), 1000)
        stopTimer.unref()
      }
      signal.addEventListener('abort', stop, { once: true })
      readLines(child.stdout, log)
      readLines(child.stderr, log)
      child.on('message', (message: Message) => {
        if (message.type === 'started') {
          try { started?.('Node.js 模块已载入') } catch (error) {
            failure = error instanceof Error ? error : new Error(String(error))
            stop()
          }
        }
        if (message.type === 'result') result = message
        if (message.type === 'error') failure = new Error(message.message)
      })
      child.once('error', error => { failure = error })
      child.once('close', code => {
        clearTimeout(stopTimer)
        signal.removeEventListener('abort', stop)
        if (signal.aborted) return reject(signal.reason)
        if (failure) return reject(failure)
        if (code !== 0 || !result) return reject(new Error(`Node.js 模块在返回结果前退出（${code ?? '未知状态'}）`))
        try {
          if (result.json !== undefined) output?.(JSON.parse(result.json))
          resolve()
        } catch (error) { reject(error) }
      })
      child.send({ type: 'run', modulePath, input: nodeInput }, error => {
        if (error) { failure = error; stop() }
      })
      if (signal.aborted) stop()
    })
  },
}
