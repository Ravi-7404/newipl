import {call} from './gemini.mjs';
import {standings,leaders} from './simulation.mjs';
export async function analyzeTournament(r){
 if(r.phase!=='finished'||r.matches.length!==74)throw Error('Tournament incomplete');
 const data={champion:r.champion,standings:standings(r),leaders:leaders(r),purchases:r.sold,results:r.matches.map(m=>({stage:m.stage,teams:m.teams,winner:m.winner,scores:m.innings.map(i=>i.runs)}))};
 const result=await call('EVALUATION','Describe this completed simulated tournament using only supplied facts. The champion is fixed; never rank squads or choose an alternative winner. Return JSON {summary:string,highlights:[string],tactics:[string]}. Data: '+JSON.stringify(data));
 const clean=x=>typeof x==='string'?x.slice(0,4000):'';
 return {summary:clean(result?.summary),highlights:Array.isArray(result?.highlights)?result.highlights.slice(0,10).map(clean):[],tactics:Array.isArray(result?.tactics)?result.tactics.slice(0,10).map(clean):[]};
}
