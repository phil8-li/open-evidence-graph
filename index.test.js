import test from 'node:test'
import assert from 'node:assert/strict'
import {impact} from './index.js'
const node=(id,...inputs)=>({scope:'s',id,inputs,version:'1'})
const graph={scope:'s',complete:true,nodes:[node('a'),node('b','a'),node('c','a'),node('d','b','c'),node('e')]}
const change={scope:'s',id:'a',from:'1',to:'2'}
test('diamond records one shortest witness; unrelated node untouched',()=>assert.deepEqual(impact(graph,[change]).affected,
 [{id:'a',via:null},{id:'b',via:'a'},{id:'c',via:'a'},{id:'d',via:'b'}]))
test('multiple roots retain null witnesses',()=>assert.equal(impact(graph,[change,{...change,id:'d'}]).affected[1].via,null))
test('cycles terminate',()=>assert.equal(impact({...graph,nodes:[node('a','b'),node('b','a')]},[change]).affected.length,2))
test('unknown coverage survives no-op',()=>assert.deepEqual(impact({...graph,complete:false},[{...change,to:'1'}]),{complete:false,affected:[]}))
test('reject stale, dangling, cross-scope and repeated changes',()=>{
 for(const c of [{from:'0'},{id:'oops'},{scope:'other'}]) assert.throws(()=>impact(graph,[{...change,...c}]))
 assert.throws(()=>impact(graph,[change,change]))
 assert.throws(()=>impact({...graph,nodes:[node('a','x')]},[change]))
 assert.throws(()=>impact({...graph,nodes:[{...node('a'),scope:'other'}]},[change]))
})
test('long chain is iterative',()=>{
 const nodes=Array.from({length:20000},(_,i)=>i?node(String(i),String(i-1)):node('0'))
 assert.equal(impact({...graph,nodes},[{...change,id:'0'}]).affected.length,nodes.length)
})
