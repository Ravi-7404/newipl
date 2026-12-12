// Private room, opt-in WebRTC signaling. No audio packets or recordings are stored.
export function voiceAction({d,k,host,r,con,send,broadcast}){
 const a=d.action;if(!['voice_join','voice_leave','voice_state','voice_signal','voice_block','voice_enabled'].includes(a))return false;
 const ws=con.get(k);if(!ws)throw Error('Not connected');
 const peers=()=>[...con.entries()].filter(([,s])=>s.readyState===1);
 const notify=(type,extra={})=>{for(const [,s] of peers())send(s,{type,...extra});};
 const sync=()=>notify('voice_roster',{enabled:r.voiceEnabled!==false,peers:Object.fromEntries(peers().filter(([,s])=>s.voice?.joined).map(([id,s])=>[id,{mic:s.voice.mic,speaker:s.voice.speaker}]))});
 if(a==='voice_enabled'){if(!host||typeof d.enabled!=='boolean')throw Error('Host permission required');r.voiceEnabled=d.enabled;if(!d.enabled){for(const [,s] of peers())s.voice=null;}sync();return true;}
 if(a==='voice_leave'){ws.voice=null;notify('voice_peer_left',{team:k});sync();return true;}
 if(r.voiceEnabled===false)throw Error('Voice disabled by host');
 if(a==='voice_join'){if(!ws.voice?.joined)ws.voice={joined:true,mic:false,speaker:true,blocked:ws.voiceBlocked??=new Set()};sync();return true;}
 if(!ws.voice?.joined)throw Error('Join voice first');
 if(a==='voice_state'){if(typeof d.mic!=='boolean'||typeof d.speaker!=='boolean')throw Error('Invalid voice state');ws.voice.mic=d.mic;ws.voice.speaker=d.speaker;sync();return true;}
 const target=con.get(d.to);if(d.to===k||!target||target.readyState!==1||!target.voice?.joined)throw Error('Voice peer unavailable');
 if(a==='voice_block'){if(typeof d.blocked!=='boolean')throw Error('Invalid block');if(d.blocked){ws.voice.blocked.add(d.to);send(ws,{type:'voice_peer_left',team:d.to});send(target,{type:'voice_peer_left',team:k});}else ws.voice.blocked.delete(d.to);return true;}
 if(ws.voice.blocked.has(d.to)||target.voice.blocked.has(k))throw Error('Voice peer unavailable');
 const signal=d.signal;if(!signal||!['offer','answer','candidate'].includes(signal.type))throw Error('Invalid signal');
 let safe;if(signal.type==='candidate'){if(typeof signal.candidate!=='string'||signal.candidate.length>2048||!(signal.sdpMid===null||typeof signal.sdpMid==='string')||!(signal.sdpMLineIndex===null||Number.isInteger(signal.sdpMLineIndex)))throw Error('Invalid candidate');safe={type:'candidate',candidate:signal.candidate,sdpMid:signal.sdpMid,sdpMLineIndex:signal.sdpMLineIndex};}else{if(typeof signal.sdp!=='string'||signal.sdp.length>12000||!/^v=0/m.test(signal.sdp))throw Error('Invalid SDP');if(/^m=(video|application)\s/m.test(signal.sdp))throw Error('Audio only');safe={type:signal.type,sdp:signal.sdp};}
 send(target,{type:'voice_signal',from:k,signal:safe});return true;
}
