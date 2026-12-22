export type GraphNode={scope:string;id:string;version:string;inputs:readonly string[]}
export type Graph={scope:string;complete:boolean;nodes:readonly GraphNode[]}
export type Change={scope:string;id:string;from:string;to:string}
export function impact(graph:Graph,changes:readonly Change[]):{complete:boolean;affected:{id:string;via:string|null}[]}
