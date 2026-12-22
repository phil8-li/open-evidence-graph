// Direction: each node depends on its inputs. Propagate upstream changes to consumers.
const code=x=>typeof x==='string' && x.trim().length>0
export function impact(graph,changes){
  const {scope,nodes,complete}=graph
  if(!code(scope)||typeof complete!=='boolean'||!Array.isArray(nodes)||
    !Array.isArray(changes)) throw Error('invalid graph')
  const versions=new Map(), children=new Map()
  for(const n of nodes){
    if(n.scope!==scope||!code(n.id)||!code(n.version)||versions.has(n.id)||
      !Array.isArray(n.inputs)||new Set(n.inputs).size!==n.inputs.length) throw Error('invalid node')
    versions.set(n.id,n.version)
    children.set(n.id,[])
  }
  for(const n of nodes) for(const id of n.inputs){
    if(!children.has(id)) throw Error('unresolved edge')
    children.get(id).push(n.id)
  }
  const parent=new Map(), queue=[],seen=new Set()
  for(const c of changes){
    if(c.scope!==scope||!versions.has(c.id)||versions.get(c.id)!==c.from||
       !code(c.to)||seen.has(c.id)) throw Error('invalid change')
    seen.add(c.id)
    if(c.to!==c.from){parent.set(c.id,null);queue.push(c.id)}
  }
  for(let i=0;i<queue.length;i++){
    const id=queue[i]
    for(const next of children.get(id)){
      if(parent.has(next)) continue
      parent.set(next,id)
      queue.push(next)
    }
  }
  return {complete,affected:queue.map(id=>({id,via:parent.get(id)}))}
}
