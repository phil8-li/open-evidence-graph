export { impact } from './src/impact.js'
export { validateSnapshot } from './src/versioned.js'
export { evaluateAlternatives } from './src/alternatives.js'
export {
  DEFAULT_EXPLAIN_LIMITS,
  explainImpact,
  iterateCausalPaths,
} from './src/explain.js'
export {
  applyChanges,
  applyDeletion,
  migrateToTombstoneSnapshot,
  reverifyInputs,
} from './src/lifecycle.js'
export {
  appendHistory,
  compareHistoryPoints,
  createHistoryLedger,
  reconstructAsOf,
  replayCorrections,
  verifyHistoryLedger,
} from './src/history.js'
