import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TOOLS } from '../src/shared/tools.ts'
import { validateArgs } from '../src/shared/validate.ts'

const schema = {
  type: 'object',
  required: ['ids'],
  properties: {
    ids: { type: 'array', maxItems: 2, items: { type: 'string' } },
    count: { type: 'integer' },
    mode: { type: 'string', enum: ['a', 'b'] },
    opts: { type: 'object', properties: { on: { type: 'boolean' } } }
  }
}

test('validateArgs accepts good input and null optional props', () => {
  assert.deepEqual(validateArgs(schema, { ids: ['x'], count: 2, mode: 'a', opts: { on: true } }), [])
  assert.deepEqual(validateArgs(schema, { ids: ['x'], mode: null }), [])
})

test('validateArgs reports every problem with its path', () => {
  assert.deepEqual(validateArgs(schema, { ids: null }), ['args.ids is required'])
  assert.deepEqual(validateArgs(schema, { ids: ['x', 'y', 3], count: 1.5, mode: 'c', opts: { on: 'yes' } }), [
    'args.ids has more than 2 items',
    'args.ids[2] must be a string',
    'args.count must be an integer',
    'args.mode must be one of: a, b',
    'args.opts.on must be true or false'
  ])
  assert.deepEqual(validateArgs(schema, null), ['args must be an object'])
  assert.deepEqual(validateArgs(schema, [1]), ['args must be an object'])
})

test('every tool schema is an object schema whose required keys exist', () => {
  for (const t of TOOLS) {
    const s = t.inputSchema as { type?: string; required?: string[]; properties?: Record<string, unknown> }
    assert.equal(s.type, 'object', t.name)
    for (const r of s.required ?? []) assert.ok(s.properties?.[r], `${t.name}.${r}`)
  }
})
