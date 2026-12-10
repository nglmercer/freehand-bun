import type { Task } from "./contracts";

export const suiteId = "freehand-practical";
export const suiteVersion = "1.0.0";

// Each workspace contains the same small JS module and stdin/stdout CLI.
// Hidden checks and reference solutions never enter the agent's mount.
function task(
  id: string, title: string, category: string, prompt: string, starter: string, solution: string,
  examples: [unknown, unknown][],
): Task {
  return { id, title, category, prompt, starter, solution,
    checks: examples.map(([input, output]) => ({ input, output })) };
}

export const tasks: Task[] = [
  task("stable-unique", "Deduplicate stably", "Bug fix",
    "Fix run(input) in task.mjs. Return unique array items in their first-seen order. Inputs contain strings and numbers; 1 and \"1\" are different. Do not mutate input.",
    "return [...new Set(input)].sort();", "return [...new Set(input)];",
    [[["b","a","b"],["b","a"]], [[1,"1",0,1],[1,"1",0]], [[],[]], [[2,1,2,1],[2,1]]]),
  task("stock-totals", "Accumulate stock totals", "Data",
    "Fix run(input). Each row is {sku, qty}; quantities are signed integers. Return an object that sums quantities by exact SKU, including zero totals.",
    "return Object.fromEntries(input.map(x => [x.sku, x.qty]));",
    "const m = new Map(); for (const r of input) m.set(r.sku,(m.get(r.sku) ?? 0)+r.qty); return Object.fromEntries(m);",
    [[[{"sku":"a","qty":4},{"sku":"a","qty":-4}],{"a":0}], [[{"sku":"__proto__","qty":2},{"sku":"constructor","qty":3}],JSON.parse('{"__proto__":2,"constructor":3}')], [[],{}], [[{"sku":"b","qty":-2},{"sku":"B","qty":5}],{"b":-2,"B":5}]]),
  task("paginate", "Fix pagination boundaries", "Bug fix",
    "Fix run({items,page,size}). Pages are 1-based. Return an array from the requested page. If page or size is not a positive integer, return an empty array.",
    "return input.items.slice(input.page * input.size, (input.page + 1) * input.size);",
    "const {items,page,size}=input; if (!Number.isInteger(page)||!Number.isInteger(size)||page<1||size<1) return []; return items.slice((page-1)*size,page*size);",
    [[{items:[1,2,3],page:2,size:2},[3]], [{items:[1,2,3],page:1,size:2},[1,2]], [{items:[1,2,3],page:1.5,size:2},[]], [{items:[1,2],page:3,size:1},[]]]),
  task("filter-cli", "Add an exact tag filter", "CLI",
    "Implement run({records, tag}). Return IDs of records whose tags array contains that exact, case-sensitive tag, in record order. Missing tags are treated as empty. Keep duplicate matching IDs.",
    "return input.records.filter(r => (r.tags ?? []).join(',').includes(input.tag)).map(r => r.id);",
    "return input.records.filter(r => (r.tags ?? []).includes(input.tag)).map(r => r.id);",
    [[{tag:"js",records:[{id:1,tags:["json"]},{id:2,tags:["js"]}]},[2]], [{tag:"x",records:[{id:"a",tags:["X"]},{id:"b"}]},[]], [{tag:"",records:[{id:8,tags:[]},{id:9,tags:[""]}]},[9]], [{tag:"t",records:[{id:1,tags:["t"]},{id:1,tags:["t"]}]},[1,1]]]),
  task("csv-row", "Escape a CSV record", "Data",
    "Implement run(arrayOfStrings). Return a comma-delimited CSV record without a trailing newline. Quote any field containing a comma, double quote, CR or LF; double embedded quotes. Preserve spaces and empty fields.",
    "return input.join(',');",
    "return input.map(x => /[,\\r\\n\x22]/.test(x) ? '\x22'+x.replaceAll('\x22','\x22\x22')+'\x22' : x).join(',');",
    [[["a,b",'c"d'] ,'"a,b","c""d"'], [[""," a ","b"],", a ,b"], [["a\nb","c\rd"],'"a\nb","c\rd"'], [[], ""]]),
  task("bisect-left", "Find the first insertion index", "Bug fix",
    "Implement run({items,value}). items is a sorted numeric array. Return the first index whose value is at least value, or items.length.",
    "const i=input.items.indexOf(input.value); return i < 0 ? input.items.length : i;",
    "let lo=0,hi=input.items.length; while(lo<hi){const m=Math.floor((lo+hi)/2); if(input.items[m]<input.value)lo=m+1; else hi=m;} return lo;",
    [[{items:[1,3,3,5],value:3},1], [{items:[1,3,3,5],value:4},3], [{items:[-3,0],value:-8},0], [{items:[],value:5},0]]),
  task("interval-union", "Merge overlapping ranges", "Data",
    "Implement run(intervals). Inputs are integer inclusive ranges [start,end]. Sort by start and merge ranges when they overlap, including equal endpoints. Do not merge merely adjacent integers. Do not mutate input.",
    "return input;",
    "const out=[]; for(const [a,b] of [...input].sort((x,y)=>x[0]-y[0])){const last=out.at(-1); if(last&&a<=last[1])last[1]=Math.max(last[1],b);else out.push([a,b]);} return out;",
    [[[[4,8],[1,5],[2,3]],[[1,8]]], [[[3,3],[4,5]],[[3,3],[4,5]]], [[[6,9],[1,6],[8,10]],[[1,10]]], [[],[]]]),
  task("sort-rows", "Sort rows with stable ties", "CLI",
    "Implement run({rows,direction}); return the row IDs ordered by numeric score. direction is 'asc' or 'desc'; when missing use 'desc'. Preserve input order for tied scores.",
    "return input.rows.sort((a,b)=>a.score-b.score).map(r=>r.id);",
    "const d=input.direction==='asc'?1:-1; return [...input.rows].sort((a,b)=>d*(a.score-b.score)).map(r=>r.id);",
    [[{rows:[{id:"a",score:2},{id:"b",score:3},{id:"c",score:3}]},["b","c","a"]], [{direction:"asc",rows:[{id:8,score:0},{id:9,score:-10}]},[9,8]], [{direction:"desc",rows:[]},[]], [{direction:"asc",rows:[{id:"z",score:1},{id:"b",score:1}]},["z","b"]]]),
  task("rolling-sums", "Correct rolling sums", "Data",
    "Implement run({values,window}). Return sliding sums of every complete window, left to right. Invalid positive-integer window sizes or insufficient data return an empty array.",
    "return input.values.map((_,i)=>input.values.slice(i,i+input.window).reduce((a,b)=>a+b,0));",
    "const {values,window:w}=input; if(!Number.isInteger(w)||w<1||w>values.length)return [];let s=0;const out=[];for(let i=0;i<values.length;i++){s+=values[i];if(i>=w)s-=values[i-w];if(i>=w-1)out.push(s);}return out;",
    [[{values:[2,-7,4,6],window:2},[-5,-3,10]], [{values:[7],window:2},[]], [{values:[2,3],window:0},[]], [{values:[2,3],window:1},[2,3]]]),
  task("parse-duration", "Parse duration arguments", "CLI",
    "Implement run(string). Accept a nonnegative decimal integer immediately followed by ms, s or m, ignoring outer whitespace only. Return milliseconds, or null for invalid input or if the result is not a safe integer.",
    "return parseInt(input,10);",
    "const m=/^(\\d+)(ms|s|m)$/.exec(input.trim());if(!m)return null;const n=Number(m[1])*({ms:1,s:1000,m:60000}[m[2]]);return Number.isSafeInteger(n)?n:null;",
    [[" 2m ",120000], ["001s",1000], ["2 ms",null], ["9007199254740992ms",null], ["12ms",12]]),
  task("deep-pick", "Select own nested fields", "Bug fix",
    "Implement run({object,keys}). Traverse the array of property names using own properties only. Return the nested value unchanged, or null if any property is missing or traversal reaches a primitive. Empty keys return object.",
    "return input.keys.reduce((o,k)=>o && o[k],input.object) || null;",
    "let value=input.object;for(const key of input.keys){if(value===null||typeof value!=='object'||!Object.hasOwn(value,key))return null;value=value[key];}return value;",
    [[{object:{a:{b:false}},keys:["a","b"]},false], [{object:{a:""},keys:["a"]},""], [{object:{a:"xyz"},keys:["a","0"]},null], [{object:{},keys:["constructor"]},null], [{object:{a:7},keys:[]},{a:7}]]),
  task("dedupe-events", "Keep the latest event", "Data",
    "Implement run(events). For each exact ID keep the event with greatest numeric version. If versions tie keep the last occurrence. Output IDs ordered by first occurrence, each with its selected value: [{id,value}].",
    "return [...new Map(input.map(e=>[e.id,{id:e.id,value:e.value}])).values()];",
    "const m=new Map();for(const e of input){if(!m.has(e.id)||m.get(e.id).version<=e.version)m.set(e.id,e);}return [...m.values()].map(({id,value})=>({id,value}));",
    [[[{id:"x",version:2,value:"best"},{id:"y",version:1,value:"y"},{id:"x",version:1,value:"old"}],[{id:"x",value:"best"},{id:"y",value:"y"}]], [[{id:"x",version:0,value:"old"},{id:"x",version:0,value:"latest"}],[{id:"x",value:"latest"}]], [[{id:"constructor",version:4,value:0}],[{id:"constructor",value:0}]], [[],[]]]),
];

export const moduleSource = (body: string): string => "export function run(input) {\n  " + body + "\n}\n";
