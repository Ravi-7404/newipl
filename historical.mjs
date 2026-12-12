import {readFileSync,existsSync} from 'node:fs';
import {P,PLAYERS} from './engine.mjs';
const styles=JSON.parse(readFileSync(new URL('./bowling-styles.json',import.meta.url),'utf8'));
const aliases=JSON.parse(readFileSync(new URL('./aliases.json',import.meta.url),'utf8'));
const spin=new Set(styles.spin),pace=new Set(styles.pace);
const norm=n=>String(n||'').normalize('NFKD').toLowerCase().replace(/[^a-z]/g,'');
const byName=new Map(),pools=new Map(),bowling=new Map(),mapping=new Map(),cache=new Map(),bowlerStats=new Map(),typeCache=new Map();
export const battingStage=n=>n<10?0:n<25?1:2;
export const matchPhase=n=>n<6?0:n<15?1:2;
const typeOf=n=>spin.has(n)?'spin':pace.has(n)?'pace':'unknown';
const ignored=new Set(['retired hurt','retired not out']);
export let coverage={loaded:false,matched:0,battingMatched:0,missing:[],players:[]};
export function loadHistory(path=process.env.HISTORICAL_JSON_PATH||new URL('./ipl_2023_2026_all.json',import.meta.url)){
  for(const m of [byName,pools,bowling,mapping,cache,bowlerStats,typeCache])m.clear();
  if(!existsSync(path))return coverage={loaded:false,matched:0,battingMatched:0,missing:PLAYERS.map(p=>p.name),players:[]};
  const matches=JSON.parse(readFileSync(path,'utf8'));if(!Array.isArray(matches)||!matches.length)throw Error('Historical JSON must contain an array of matches');
  // Resolve alternate source spellings with the file's registry identifiers when available.
  const registry=new Map(),ambiguous=new Set();
  for(const m of matches)for(const [n,id] of Object.entries(m.info?.registry?.people||{})){if(registry.has(n)&&registry.get(n)!==id)ambiguous.add(n);else registry.set(n,id);}
  const identity=n=>registry.has(n)&&!ambiguous.has(n)?registry.get(n):'name:'+n;
  const recordName=n=>{if(!n)return null;const id=identity(n);byName.set(n,id);return id;};
  for(const [n] of registry)recordName(n);
  const typeById=new Map();for(const [n,id] of byName){const type=typeOf(n);if(type!=='unknown')typeById.set(id,type);}
  const seasons={};let deliveries=0;
  for(const m of matches){const year=String(m.info?.season??'unknown');seasons[year]=(seasons[year]||0)+1;
    for(const inn of m.innings||[]){if(inn.super_over)continue;const faced=new Map();
      for(const o of inn.overs||[])for(const d of o.deliveries||[]){
        if(!d.batter||!d.bowler||!d.runs||!Number.isInteger(d.runs.batter)||!Number.isInteger(d.runs.extras))continue;
        const a=recordName(d.batter),b=recordName(d.bowler),x=d.extras||{},w=(d.wickets||[]).filter(w=>!ignored.has(w.kind));
        const rec={r:d.runs.batter,e:d.runs.extras,wd:x.wides||0,nb:x.noballs||0,bye:(x.byes||0)+(x.legbyes||0)+(x.penalty||0),penalty:x.penalty||0,boundary:!d.runs.non_boundary,out:w.find(w=>w.player_out===d.batter)?.kind||'',non:w.some(w=>w.player_out===d.non_striker&&w.kind==='run out'),phase:matchPhase(o.over),age:battingStage(faced.get(a)||0),type:typeById.get(b)||typeOf(d.bowler),bowler:d.bowler,bowlerId:b,sourceBatter:d.batter,date:m.info?.dates?.[0]??null,delivery:d.actual_delivery??`${o.over}`};
        if(!pools.has(a))pools.set(a,[]);pools.get(a).push(rec);if(!bowling.has(b))bowling.set(b,[]);bowling.get(b).push(rec);deliveries++;
        if(!x.wides)faced.set(a,(faced.get(a)||0)+1);
      }
    }
  }
  const names=[...byName.keys()].filter(n=>pools.has(byName.get(n))||bowling.has(byName.get(n)));
  const seen=new Map(),conflicts=[];
  for(const p of PLAYERS){const parts=p.name.toLowerCase().split(/\s+/),last=parts.at(-1),initial=parts[0][0];const exact=names.filter(n=>norm(n)===norm(p.name)),candidates=names.filter(n=>n.toLowerCase().split(/\s+/).at(-1)===last&&n[0].toLowerCase()===initial);const uniq=ns=>[...new Set(ns.map(n=>byName.get(n)))];let ids=uniq(exact.length?exact:candidates);const alias=aliases[p.name],id=alias?byName.get(alias):ids.length===1?ids[0]:null;if(!id||!pools.has(id)&&!bowling.has(id))continue;
    if(seen.has(id)){conflicts.push([seen.get(id),p.name]);continue;}seen.set(id,p.name);mapping.set(p.id,id);
  }
  for(const [id,recs] of bowling){const a=Array.from({length:3},()=>({balls:0,runs:0,wickets:0}));for(const d of recs){const s=a[d.phase];s.balls+=+(!d.wd&&!d.nb);s.runs+=d.r+d.e-d.bye;s.wickets+=+(['bowled','caught','caught and bowled','lbw','stumped','hit wicket'].includes(d.out));}bowlerStats.set(id,a);}
  coverage={loaded:true,matches:matches.length,seasons,deliveries,matched:mapping.size,battingMatched:PLAYERS.filter(p=>hasHistory(p.id)).length,missing:PLAYERS.filter(p=>!hasHistory(p.id)).map(p=>p.name),conflicts,players:PLAYERS.map(p=>({id:p.id,name:p.name,sourceNames:names.filter(n=>byName.get(n)===mapping.get(p.id)),battingDeliveries:pools.get(mapping.get(p.id))?.length||0,bowlingDeliveries:bowling.get(mapping.get(p.id))?.length||0,bowlingType:historicalType(p.id)}))};return coverage;
}
export function historicalType(id){if(typeCache.has(id))return typeCache.get(id);const key=mapping.get(id);let type='unknown';if(key){for(const n of spin)if(byName.get(n)===key){type='spin';break;}if(type==='unknown')for(const n of pace)if(byName.get(n)===key){type='pace';break;}}if(type==='unknown'){const s=String(P[id]?.bowling_style||'').toLowerCase();type=/spin|break|orthodox|chinaman|googly/.test(s)?'spin':/pace|fast|medium|seam/.test(s)?'pace':'unknown';}typeCache.set(id,type);return type;}
export function bowlingQuality(id,over){const v=bowlerStats.get(mapping.get(id))?.[matchPhase(over)];return v?.balls>=30?100-6*v.runs/v.balls*4+v.wickets/v.balls*150:(P[id]?.rating||70)-30;}
export function hasHistory(id){return !!pools.get(mapping.get(id))?.length;}
export function sample(random,id,over,faced,bowler){
  const a=mapping.get(id),all=pools.get(a);if(!all?.length)throw Error('No historical batting deliveries for '+P[id]?.name+'; configure aliases or select a covered XI');
  const ph=matchPhase(over),ag=battingStage(faced),bn=mapping.get(bowler),ty=historicalType(bowler),key=[id,ph,ag,bowler].join(':');let entry=cache.get(key);
  if(!entry){const filters=[...(bn?[["exact-bowler/phase/stage",d=>d.phase===ph&&d.age===ag&&d.bowlerId===bn]]:[]),...(ty!=='unknown'?[["phase/stage/type",d=>d.phase===ph&&d.age===ag&&d.type===ty]]:[]),...(bn?[["exact-bowler",d=>d.bowlerId===bn]]:[]),...(ty!=='unknown'?[["phase/type",d=>d.phase===ph&&d.type===ty],["stage/type",d=>d.age===ag&&d.type===ty],["type",d=>d.type===ty]]:[]),["phase/stage",d=>d.phase===ph&&d.age===ag],["phase",d=>d.phase===ph],["stage",d=>d.age===ag]];
    for(const [level,f] of filters){const pool=all.filter(f);if(pool.length>=Math.max(1,Number(process.env.HISTORICAL_MIN_SAMPLES)||30)){entry={level,pool};break;}}entry??={level:'all-own-deliveries',pool:all};cache.set(key,entry);
  }
  const d=entry.pool[Math.floor(random()*entry.pool.length)];return {...d,samplingLevel:entry.level,poolSize:entry.pool.length};
}
loadHistory();
