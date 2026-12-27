import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nodeModule } from '../src/lib/node-module.ts'

test('a scheduled Node module receives JSON input and returns a serializable result', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'masc-node-module-'))
  try {
    const modulePath = join(folder, 'example.mjs')
    await writeFile(modulePath, 'export default ({ input, log }) => { log("module entered"); return { answer: input.value + 1 } }')
    const script = { id: 'workflow', name: 'workflow', adapter: nodeModule.id, ...await nodeModule.prepare!({ modulePath, nodeInput: '{"value":41}' }) }
    let result: unknown
    let started = false
    const log: string[] = []
    await nodeModule.run(script, { signal: new AbortController().signal, log: line => log.push(line), started: () => { started = true }, output: value => { result = value } })
    assert(started)
    assert.deepEqual(result, { answer: 42 })
    assert.deepEqual(log, ['module entered'])
    await assert.rejects(async () => nodeModule.prepare!({ modulePath, nodeInput: '{bad' }), /JSON/)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
