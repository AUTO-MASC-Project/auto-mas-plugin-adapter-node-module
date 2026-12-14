import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { blocklyCompilerRevision, compileBlocklyWorkspace, copyBlocklyWorkspace, emitBlocklyModule, validateBlocklyProgram, type BlocklyProgram } from './blockly-compiler.ts'
import type { Row, Store } from '@auto-mas/plugin-sdk/server/storage'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'

export const blocklyDraftCollection = 'blockly-drafts'
export const publishedNodeCollection = 'published-nodes'
export const blocklyCollections = [blocklyDraftCollection, publishedNodeCollection] as const

/** A named field of a node's input or output object. Workflows offer these as sockets and as a field list. */
export type PublishedNodePort = { key: string; type: 'number' | 'string' | 'boolean' | 'json'; label: string }
type Ports = { inputs?: PublishedNodePort[]; outputs?: PublishedNodePort[] }
type Draft = Row & Ports & { name: string; workspace: Input; revision: number }
type Published = Row & Ports & { nodeId: string; name: string; version: number; draftRevision: number; compilerRevision: number; digest: string; program: BlocklyProgram }
export type PublishedNodeSummary = { id: string; name: string; versions: number[]; ports: Record<number, Required<Ports>> }

function readPorts(value: unknown, label: string): PublishedNodePort[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 24) throw new Error(`${label}最多 24 个`)
  const keys = new Set<string>()
  return value.map(item => {
    const port = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const key = typeof port.key === 'string' ? port.key.trim() : ''
    if (!/^[A-Za-z_][\w-]{0,63}$/u.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error(`${label}的键名无效：${key || '（空）'}`)
    if (keys.has(key)) throw new Error(`${label}的键名重复：${key}`)
    keys.add(key)
    const type = port.type === 'number' || port.type === 'string' || port.type === 'boolean' ? port.type : 'json'
    const text = typeof port.label === 'string' && port.label.trim() ? port.label.trim().slice(0, 64) : key
    return { key, type, label: text }
  })
}

const portsOf = (row: Ports): Required<Ports> => ({ inputs: readPorts(row.inputs, '输入字段'), outputs: readPorts(row.outputs, '输出字段') })
export type PublishedNodes = ReturnType<typeof createPublishedNodes>

function isNodeId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(value)
}

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 100 && !/[\x00-\x1f\x7f]/u.test(value)
}

const recordId = (id: string, version: number) => `${id}@${version}`

function isPublished(row: Published | undefined): row is Published {
  return !!row && isNodeId(row.nodeId) && isVersion(row.version) && row.id === recordId(row.nodeId, row.version)
    && isName(row.name) && isVersion(row.draftRevision) && row.compilerRevision === blocklyCompilerRevision
    && typeof row.digest === 'string' && /^[a-f0-9]{64}$/u.test(row.digest)
}

function versions(store: Store, id?: string) {
  return store.list<Published>(publishedNodeCollection).filter(row => isPublished(row) && (id === undefined || row.nodeId === id))
    .sort((left, right) => left.version - right.version)
}

function render(program: unknown) {
  const validated = validateBlocklyProgram(program)
  const source = emitBlocklyModule(validated)
  return { program: validated, source, digest: createHash('sha256').update(source).digest('hex') }
}

function isMissing(error: unknown) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }

async function resolveModule(dataDir: string, digest: string, source: string) {
  const dataRoot = await realpath(dataDir)
  const expected = join(dataRoot, 'blockly-artifacts')
  await mkdir(expected, { recursive: true })
  const root = await realpath(expected)
  if (relative(expected, root)) throw new Error('发布节点目录必须位于应用数据目录内')
  const path = join(root, `${digest}.mjs`)
  const size = Buffer.byteLength(source)

  async function verify() {
    const info = await lstat(path).catch(error => {
      if (!isMissing(error)) throw error
    })
    if (!info) return false
    if (!info.isFile() || info.size !== size || await readFile(path, 'utf8') !== source) {
      throw new Error('发布节点的模块文件与保存的版本不匹配')
    }
    return true
  }

  if (await verify()) return path
  const temporary = join(root, `${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', 0o600)
  try {
    try { await file.writeFile(source) } finally { await file.close() }
    await link(temporary, path).catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
    if (!await verify()) throw new Error('未能生成发布节点的模块文件')
    return path
  } finally { await unlink(temporary) }
}

export function createPublishedNodes(store: Store, dataDir: string) {
  return {
    list(): PublishedNodeSummary[] {
      const groups = new Map<string, PublishedNodeSummary>()
      for (const row of versions(store)) {
        const group = groups.get(row.nodeId) ?? { id: row.nodeId, name: row.name, versions: [], ports: {} }
        group.name = row.name
        group.versions.push(row.version)
        try { group.ports[row.version] = portsOf(row) } catch { group.ports[row.version] = { inputs: [], outputs: [] } }
        groups.set(row.nodeId, group)
      }
      return [...groups.values()]
    },
    async resolve(id: string, version: number): Promise<{ modulePath: string; name: string }> {
      if (!isNodeId(id) || !isVersion(version)) throw new Error('发布节点或版本无效')
      const row = store.get<Published>(publishedNodeCollection, recordId(id, version))
      if (!isPublished(row)) throw new Error('发布节点不存在或编译版本不受支持')
      const { source, digest } = render(row.program)
      if (digest !== row.digest) throw new Error('发布节点的内容校验失败')
      const modulePath = await resolveModule(dataDir, digest, source)
      return { modulePath, name: row.name }
    },
  }
}

export function createBlocklyProjects(store: Store) {
  function getDraft(id: unknown): Draft {
    if (!isNodeId(id)) throw new Error('Blockly 草稿 ID 无效')
    const draft = store.get<Draft>(blocklyDraftCollection, id)
    if (!draft || !isName(draft.name) || !isVersion(draft.revision)) throw new Error('Blockly 草稿不存在或内容无效')
    return draft
  }
  function summary(draft: Draft) {
    return { id: draft.id, name: draft.name, revision: draft.revision, versions: versions(store, draft.id).map(row => row.version) }
  }
  function describe(draft: Draft) { return { ...summary(draft), ...portsOf(draft), workspace: copyBlocklyWorkspace(draft.workspace) } }

  return {
    list() {
      return store.list<Draft>(blocklyDraftCollection)
        .filter(draft => isNodeId(draft.id) && isName(draft.name) && isVersion(draft.revision))
        .map(summary)
    },
    get(id: unknown) { return describe(getDraft(id)) },
    preview(workspace: unknown) { return { source: render(compileBlocklyWorkspace(workspace)).source } },
    save(input: Input) {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!isName(name)) throw new Error('请输入有效的 Blockly 草稿名称')
      const workspace = copyBlocklyWorkspace(input.workspace)
      const ports = portsOf(input as Ports)
      return store.transaction(() => {
        const previous = input.id === undefined ? undefined : getDraft(input.id)
        if (previous && input.revision !== previous.revision) throw new Error('草稿已修改，请重新加载当前版本')
        const row = store.put<Draft>(blocklyDraftCollection, { id: previous?.id ?? randomUUID(), name, workspace, ...ports, revision: (previous?.revision ?? 0) + 1 })
        return describe(row)
      })
    },
    publish(input: Input) {
      return store.transaction(() => {
        const draft = getDraft(input.id)
        if (input.revision !== draft.revision) throw new Error('草稿已修改，请先保存并确认当前版本')
        const { program, digest } = render(compileBlocklyWorkspace(draft.workspace))
        const previous = versions(store, draft.id)
        const ports = portsOf(draft)
        const existing = previous.find(row => row.draftRevision === draft.revision && row.digest === digest)
        if (existing) return { id: draft.id, name: existing.name, version: existing.version }
        const version = (previous.at(-1)?.version ?? 0) + 1
        const id = recordId(draft.id, version)
        if (store.get(publishedNodeCollection, id)) throw new Error('发布节点的版本记录冲突')
        store.put<Published>(publishedNodeCollection, { id, nodeId: draft.id, name: draft.name, version,
          draftRevision: draft.revision, compilerRevision: blocklyCompilerRevision, digest, program, ...ports })
        return { id: draft.id, name: draft.name, version }
      })
    },
  }
}
