import {impact} from './index.js'
const node=(id,inputs=[])=>({id,inputs,scope:'demo',version:'1'})
const graph={scope:'demo',complete:true,nodes:[node('data'),node('plot',['data']),node('report',['plot'])]}
console.log(impact(graph,[{scope:'demo',id:'data',from:'1',to:'2'}]))
