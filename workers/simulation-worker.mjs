import {parentPort,workerData} from 'node:worker_threads';
import {nextMatch} from '../simulation.mjs';
try {
 const {room,limit}=workerData;
 while(room.matches.length<limit){const match=nextMatch(room);if(!match)break;parentPort.postMessage({match});}
 parentPort.postMessage({done:true});
} catch(e){parentPort.postMessage({error:e.message});}
