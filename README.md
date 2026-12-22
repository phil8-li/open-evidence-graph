# Open Evidence Graph

Trace which derived artifacts require review when versioned inputs change.

Data teams refresh reports after a dataset update. Build engineers identify downstream outputs affected by a changed source while preserving an explanation for each affected item.

## Run locally

Node.js 22.12+ or 24. No accounts, paid APIs, model or runtime dependencies. This is a reference implementation with open work. The private npm flag prevents accidental registry publication.

~~~sh
npm test
node example.mjs
npm pack
~~~

Install the resulting tarball in a separate ESM project with npm install /absolute/path/to/open-evidence-graph-0.1.0.tgz. Import using the package name. No npm registry availability is implied.

~~~js
import {impact} from 'open-evidence-graph'
const node=(id,inputs=[])=>({id,inputs,scope:'demo',version:'1'})
const graph={scope:'demo',complete:true,nodes:[node('data'),node('plot',['data']),node('report',['plot'])]}
console.log(impact(graph,[{scope:'demo',id:'data',from:'1',to:'2'}]))
~~~

impact(graph, changes) validates a single scoped snapshot and change preconditions. It reverses the input edges and does iterative multi-source breadth-first traversal. Each affected node has one shortest predecessor via, with null for changed roots. Ties follow change order then node declaration order. Follow via backwards to reconstruct one cause.

Expected O(nodes + edges + changes) time and space. All dependencies are mandatory. Cycles are allowed. Transitive reachability signals possible impact only. Input versions belong to one trusted snapshot. Missing nodes are rejected even in partial graphs. Deletions and independent edge versions are out of scope.



## Start contributing

Read [AGENTS.md](AGENTS.md), [handoff](docs/HANDOFF.md), [requirements](docs/REQUIREMENTS.md), [architecture](docs/ARCHITECTURE.md), [testing](docs/TESTING.md) and [roadmap](docs/ROADMAP.md). See the [API](index.d.ts). [MIT](LICENSE).
