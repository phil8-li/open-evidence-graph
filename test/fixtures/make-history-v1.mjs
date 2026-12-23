// Writes `history-v1.json`: ledgers recorded by open-evidence-graph 0.2.0, with
// every answer 0.2.0 gave about them. Not run by `npm test`. To rebuild it,
// install the packed 0.2.0 tarball in an empty project and run there:
//   node make-history-v1.mjs > history-v1.json
import { appendHistory, createHistoryLedger, reconstructAsOf } from 'open-evidence-graph'

const S = 'lab'
const edge = (id, v = '1') => ({ id, consumedVersion: v })
const ver = (id, ...ins) => ({ scope: S, id, version: '1', inputs: ins.map((i) => edge(i)) })
const std = (id, ...ins) => ({ scope: S, id, version: '1', inputs: ins })
const all = (...ins) => ({ mode: 'all-of', inputs: ins.map((i) => edge(i)) })
const any = (...ins) => ({ mode: 'any-of', inputs: ins.map((i) => edge(i)) })
const alt = (id, ...groups) => ({ scope: S, id, version: '1', groups })
const graph = (nodes) => ({ scope: S, complete: true, nodes })
const change = (...changes) => ({ type: 'change', changes: changes.map((c) => ({ scope: S, ...c })) })
const del = (id, from = '1') => ({ id, kind: 'delete', from })
const back = (id, kind = 'restore', to = '1') => ({ id, kind, to })

const cases = {
  versioned: [
    graph([ver('data'), ver('plot', 'data'), ver('report', 'plot')]),
    [
      change(del('plot')),
      change({ id: 'data', from: '1', to: '2' }),
      change(back('plot')),
      { type: 'reverify', id: 'plot' },
      { type: 'reverify', id: 'report' },
    ],
  ],
  alternatives: [
    graph([
      alt('data'),
      // As 0.2 left a derived node that had been deleted and restored.
      { scope: S, id: 'old', version: '1', generation: 1, restoration: 'restore', groups: [] },
      { scope: S, id: 'gone', state: 'deleted', deletedFromVersion: '1' },
      alt('plot', all('data')),
      alt('mirror'),
      alt('dash', any('plot', 'mirror')),
      alt('sum', all('dash')),
    ]),
    [
      change(del('plot'), { id: 'data', from: '1', to: '2' }),
      change(back('plot'), back('gone', 'reappear')),
      { type: 'reverify', id: 'dash' },
      change({ id: 'mirror', from: '1', to: '2' }),
      { type: 'declare', nodes: [{ scope: S, id: 'late', version: '1', generation: 2, restoration: 'reappear', groups: [] }] },
      { type: 'correction', corrects: 4, replacement: null, reason: 'the mirror never moved' },
      change(del('dash')),
      { type: 'rewire', id: 'plot', groups: [all('data')] },
      { type: 'coverage', complete: false },
      { type: 'coverage', complete: true },
      change(back('dash')),
    ],
  ],
  standard: [
    graph([std('data'), std('plot', 'data'), std('report', 'plot')]),
    [change(del('plot')), change(back('plot')), change({ id: 'data', from: '1', to: '2' })],
  ],
}

const out = { recordedBy: 'open-evidence-graph@0.2.0', cases: {} }
for (const [name, [baseline, events]] of Object.entries(cases)) {
  const ledger = appendHistory(createHistoryLedger(baseline, { checkpointInterval: 2 }), events)
  const head = ledger.events.length
  const answers = []
  for (let r = 0; r <= head; r++) {
    for (let k = r; k <= head; k++) answers.push(reconstructAsOf(ledger, r, { knownAt: k }))
  }
  out.cases[name] = { ledger, answers }
}
console.log(JSON.stringify(out))
