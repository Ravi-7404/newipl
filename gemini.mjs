import {P,keys,counts,PLAYERS} from './engine.mjs';
const pending=new WeakMap(),models=new Map();
const env=(kind,suffix)=>process.env[`GEMINI_${kind}_${suffix}`];
export async function call(kind,prompt){
  const key=env(kind,'API_KEY');if(!key)throw Error('API key not configured');
  const headers={'x-goog-api-key':key,'Content-Type':'application/json'};
  let model=env(kind,'MODEL')||models.get(kind);
  if(!model){let url='https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',all=[];
    for(let page=0;url&&page<20;page++){const res=await fetch(url,{headers,signal:AbortSignal.timeout(10000)});if(!res.ok)throw Error('Model discovery failed: '+res.status);const d=await res.json();all.push(...d.models||[]);url=d.nextPageToken?'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&pageToken='+encodeURIComponent(d.nextPageToken):null;}
    const c=all.filter(x=>x.supportedGenerationMethods?.includes('generateContent')&&!/image|tts|audio|embedding|robotics|live/i.test(x.name));model=(c.find(x=>kind==='EVALUATION'?/pro/i.test(x.name):/flash/i.test(x.name)&&!/lite/i.test(x.name))||c.find(x=>/flash/i.test(x.name))||c[0])?.name;if(!model)throw Error('No compatible model');models.set(kind,model);
  }
  model=model.replace(/^models\//,'');
  const res=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,{method:'POST',headers,signal:AbortSignal.timeout(Number(process.env.AI_REQUEST_TIMEOUT_MS)||45000),body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{responseMimeType:'application/json',maxOutputTokens:kind==='STRATEGY'?8192:8192}})});
  if(!res.ok){if([404,400].includes(res.status))models.delete(kind);throw Error('Gemini HTTP '+res.status);}
  const d=await res.json(),text=d.candidates?.[0]?.content?.parts?.filter(x=>!x.thought).map(x=>x.text||'').join('');if(!text)throw Error('Empty Gemini response');return JSON.parse(text);
}
const compact=p=>[p.id,p.name,p.role,p.rating,+p.overseas,p.base,p.position,p.history?.at(-1)?.price??null,p.stats?.['2026']??null];
export function snapshot(r){
  const lot=r.lot, upcoming=r.queue.slice(r.cursor,r.cursor+12).map((id,i)=>({lot:lot+i+1,player:compact(P[id])}));
  const teams=Object.fromEntries(keys.map(k=>[k,{human:!!r.teams[k].owner,purse:r.teams[k].purse,squad:r.teams[k].squad.map(id=>[...compact(P[id]),r.sold[id]?.price??0]),counts:counts(r.teams[k].squad)}]));
  const prev=r.queue[r.cursor-2];return {requestId:`${r.code}:${lot}:${r.version}`,lot,version:r.version,teams,window:[...(prev===undefined?[]:[{lot:lot-1,player:compact(P[prev]),status:r.sold[prev]?'SOLD':'UNSOLD',result:r.sold[prev]??null}]),{lot,player:compact(P[r.current]),status:'CURRENT',bid:r.bid,highest:r.highest},...upcoming.map(x=>({...x,status:'UPCOMING'}))],upcoming,remaining:PLAYERS.filter(p=>!r.sold[p.id]).map(p=>[p.id,p.role,p.rating,+p.overseas,p.base]),soldIds:Object.keys(r.sold)};
}
const prompt=s=>'Independent competitive auction bots: no franchise personality, coordination or predetermined winners. Integer lakhs. Optimize each AI squad separately, legal completion, marginal XI improvement, role balance, scarcity, purse and alternatives. Player arrays: id,name,role,rating,overseas,base,position,lastPrice,2026Stats; squad arrays append paidPrice. Counts: Indian,overseas,WK,bowling options,Indian bowling options. Rules: 18–24 squad, 12–18 Indians, 6–8 overseas, >=1 WK, >=5 bowling options incl >=2 Indian. Use upcoming lots only. For each AI return compact JSON {requestId,teams:{TEAM:{budget:integer,bids:[[lot,playerId,maxBid,priority0to5,idealBid,interest0to100,aggressive0or1],...]}}}. Budget is maximum combined additional spend from this snapshot. No prose, no fabricated stats. State:'+JSON.stringify(s);
export function validatePlan(r,s,d){
  if(d?.requestId!==s.requestId)return null;
  const out={version:s.version,trigger:s.lot,requestId:s.requestId,soldIds:s.soldIds,teams:{}};
  for(const k of keys.filter(k=>!s.teams[k].human&&!r.teams[k].owner)){
    const t=d.teams?.[k];if(!t||!Number.isInteger(t.budget)||t.budget<0||!Array.isArray(t.bids))continue;
    const bids={};for(const x of t.bids){if(!Array.isArray(x))continue;const [l,id,max,priority,ideal,interest,aggressive]=x;
      if(!s.upcoming.some(p=>p.lot===l&&p.player[0]===id)||l<=r.lot||r.sold[id]||!Number.isInteger(max)||max<0||max>12500||!Number.isInteger(priority)||priority<0||priority>5)continue;
      bids[l]={id,max,priority,ideal:Number.isInteger(ideal)?Math.max(0,Math.min(max,ideal)):max,interest:Number.isFinite(interest)?Math.max(0,Math.min(100,interest)):priority*20,aggressive:aggressive===1};
    }
    if(!Object.keys(bids).length)continue;const roles={};for(const p of s.teams[k].squad)roles[p[2]]=(roles[p[2]]||0)+1;
    out.teams[k]={budget:Math.min(s.teams[k].purse,t.budget),bids,roles};
  }
  return Object.keys(out.teams).length?out:null;
}
// The timer never awaits an API request. Keep at most one live request and one latest queued snapshot per room.
export function schedule(r,save,request=call){
  if(r.phase!=='auction'||!r.current||r.paused||r.lot%10!==8||r.strategyRequested===r.lot||!keys.some(k=>!r.teams[k].owner)||(!env('STRATEGY','API_KEY')&&request===call))return;
  r.strategyRequested=r.lot;const s=snapshot(r);let state=pending.get(r);
  if(state){state.queued=s;r.strategyStatus='queued';save(r);return;}
  state={queued:null};pending.set(r,state);
  const run=async initial=>{let snap=initial;try{while(snap&&r.phase==='auction'){
    if(snap.upcoming.some(p=>p.lot>r.lot)){r.strategyStatus='pending';save(r);const began=Date.now();try{
      const d=await request('STRATEGY',prompt(snap));if(r.phase==='auction'){
        const plan=validatePlan(r,snap,d);if(plan&&(!r.stagedStrategy||plan.trigger>=r.stagedStrategy.trigger)){r.stagedStrategy=plan;r.strategyStatus='staged';}else r.strategyStatus='fallback';
        r.strategyLatencyMs=Date.now()-began;save(r);
      }
    }catch{if(r.phase==='auction'){r.strategyStatus='fallback';save(r);}}}
    snap=state.queued;state.queued=null;
  }}finally{pending.delete(r);}};
  void run(s).catch(()=>{pending.delete(r);});
}
