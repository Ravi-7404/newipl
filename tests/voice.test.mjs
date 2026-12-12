import test from 'node:test';import assert from 'node:assert/strict';import {voiceAction} from '../voice.mjs';
test('private opt-in voice, mic/speaker, peer block and host shutdown',()=>{
 const r={},con=new Map(['MI','CSK','RR'].map(k=>[k,{readyState:1,msgs:[]}])) ;
 const act=(k,d)=>voiceAction({d,k,host:k==='MI',r,con,send:(ws,m)=>ws.msgs.push(m)});
 act('MI',{action:'voice_join'});act('CSK',{action:'voice_join'});
 assert.equal(con.get('MI').voice.mic,false);act('MI',{action:'voice_state',mic:true,speaker:false});assert.equal(con.get('MI').voice.speaker,false);
 const signal={type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};
 act('MI',{action:'voice_signal',to:'CSK',signal});assert.equal(con.get('CSK').msgs.at(-1).from,'MI');
 assert.throws(()=>act('MI',{action:'voice_signal',to:'RR',signal}));
 assert.throws(()=>act('CSK',{action:'voice_enabled',enabled:false}));
 act('CSK',{action:'voice_block',to:'MI',blocked:true});assert.throws(()=>act('MI',{action:'voice_signal',to:'CSK',signal}));
 act('MI',{action:'voice_enabled',enabled:false});assert.equal(con.get('CSK').voice,null);assert.throws(()=>act('CSK',{action:'voice_join'}));
});
