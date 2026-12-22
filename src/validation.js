// Shared boundary validation helpers.
// Trust boundary: never include caller identifiers or input values in Error messages.

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isNonEmptyCode(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function isOptionalVersion(value) {
  return value === undefined || value === null || isNonEmptyCode(value)
}

export function normalizeOptionalVersion(value) {
  return value === undefined || value === null ? null : value
}

export function isBudgetInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function validateGraphShell(graph, changes, invalidChangesMessage = 'invalid change') {
  if (!isRecord(graph)) throw new Error('invalid graph')
  const { scope, nodes, complete } = graph
  if (!isNonEmptyCode(scope) || typeof complete !== 'boolean' || !Array.isArray(nodes)) {
    throw new Error('invalid graph')
  }
  if (!Array.isArray(changes)) {
    throw new Error(invalidChangesMessage)
  }
  return { scope, nodes, complete }
}

export function validateChanges(scope, versions, changes) {
  const seen = new Set()
  const effectiveChanges = []
  for (const c of changes) {
    if (!isRecord(c)) throw new Error('invalid change')
    const { scope: cScope, id, from, to } = c
    if (
      cScope !== scope ||
      !versions.has(id) ||
      !isNonEmptyCode(from) ||
      !isNonEmptyCode(to) ||
      seen.has(id)
    ) {
      throw new Error('invalid change')
    }
    const currentVersion = versions.get(id)
    if (currentVersion === null || currentVersion !== from) {
      throw new Error('invalid change')
    }
    seen.add(id)
    if (to !== from) {
      effectiveChanges.push({
        scope: cScope,
        id,
        from,
        to,
      })
    }
  }
  return effectiveChanges
}
