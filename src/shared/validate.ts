// Minimal JSON-schema check for tool arguments coming from AI agents (a trust boundary).
// Covers what tools.ts uses: type, properties, required, enum, items, maxItems.
type Schema = Record<string, unknown>

export function validateArgs(schema: Schema, value: unknown, path = 'args'): string[] {
  const errors: string[] = []
  const type = schema.type as string | undefined
  if (value === null && path !== 'args') return errors // null is allowed to clear optional props
  if (type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${path} must be an object`]
    const props = (schema.properties ?? {}) as Record<string, Schema>
    for (const req of (schema.required ?? []) as string[]) {
      if ((value as Record<string, unknown>)[req] == null) errors.push(`${path}.${req} is required`)
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (props[k] && v !== undefined) errors.push(...validateArgs(props[k], v, `${path}.${k}`))
    }
    return errors
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return [`${path} must be an array`]
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${path} has more than ${schema.maxItems} items`)
    if (schema.items) value.forEach((v, i) => errors.push(...validateArgs(schema.items as Schema, v, `${path}[${i}]`)))
    return errors
  }
  if (type === 'number' || type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return [`${path} must be a number`]
    if (type === 'integer' && !Number.isInteger(value)) return [`${path} must be an integer`]
  }
  if (type === 'string' && typeof value !== 'string') return [`${path} must be a string`]
  if (type === 'boolean' && typeof value !== 'boolean') return [`${path} must be true or false`]
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`${path} must be one of: ${schema.enum.join(', ')}`)
  return errors
}
