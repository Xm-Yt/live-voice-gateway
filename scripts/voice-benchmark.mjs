// Offline: loopback WebSocket, simulated 48 kHz input and output, no environment or credential loading.
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import vm from 'node:vm';
import WebSocket, {WebSocketServer} from 'ws';
import {readConfig} from '../gateway/config.mjs';
import {attachSession} from '../gateway/session.mjs';
import {makeAdapters} from '../gateway/providers/index.mjs';
import {summarize} from '../gateway/turn-policy.mjs';

const read = name => readFileSync(new URL('../web-client/'+name+'.js',import.meta.url),'utf8');
async function measure(early) {
  const config=readConfig({PORT:'0',VOICE_EARLY_STT:String(early)},true);
  const adapters=makeAdapters(config);
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  let commits=0, completed=0, failure=false, Processor;
  server.on('connection',socket=>attachSession(socket,config,{...adapters,
    async *generate(){await wait(100);yield 'Hello!';},
    commitTurn:async()=>{commits++;return {ok:true,commitStatus:'committed'};}}));
  const context={URL,ArrayBuffer,DataView,setTimeout,clearTimeout,AbortController,console,
    currentFrame:0,AudioWorkletProcessor:class {port={};},registerProcessor:(_,p)=>{Processor=p;}};
  vm.runInNewContext(read('voice-call-worklet'),context);
  vm.runInNewContext(read('voice-call'),context);
  const processor=new Processor();
  const control=data=>processor.port.onmessage({data});
  const engine=context.LiveVoiceCall.createVoiceCallEngine({
    WebSocketImpl:WebSocket,getGatewayUrl:()=> 'ws://127.0.0.1:'+server.address().port+'/voice',
    onError:msg=>{if(msg)failure=true;},onTurnComplete:()=>{completed++;},
    startAudio:async({onWorkletMessage})=>{
      processor.port.postMessage=onWorkletMessage;
      return {control,configure:vad=>control({type:'configure',vad}),
        playTurn:(turn,frame,utteranceSeq)=>control({type:'play',turn,frame,utteranceSeq}),
        postAudio:(turn,buffer)=>control({type:'audio',turn,buffer}),
        endTurn:turn=>control({type:'end',turn}),
        discard:(frame,utteranceSeq,turn)=>control({type:'discard',turn,utteranceSeq})};
    }
  });
  const tone=Float32Array.from({length:960},(_,n)=>.15*Math.sin(n*.04));
  const silence=new Float32Array(960),out=new Float32Array(960);
  try {
    await engine.start();
    for(let j=0;j<100 && !processor.features;j++) await wait(10);
    if(!processor.features || processor.features.has('early')!==early) throw Error('Handshake failed');
    for(let n=0;n<5;n++){
      const start=performance.now();
      for(let j=0;j<500 && completed===n && !failure;j++){
        out.fill(0);
        processor.process([[j<15?tone:silence]],[[out]]);
        context.currentFrame+=960;
        await wait(Math.max(0,start+(j+1)*20-performance.now()));
      }
      if(failure || completed!==n+1) throw Error('Incomplete turn');
    }
    await wait(40);
    const log=engine.getLatencyLog();
    if(commits!==5 || log.some(e=>e.commitStatus!=='committed')) throw Error('Unconfirmed turn');
    console.log(JSON.stringify({early, commits, speechEndToAudioMs:summarize(log.map(e=>e.speechEndToAudioMs)),
      vadDecisionMs:summarize(log.map(e=>e.vadDecisionMs)),underruns:log.reduce((n,e)=>n+e.audioUnderrunCount,0)}));
  } finally {
    engine.stop();
    for(const socket of server.clients) socket.terminate();
    await new Promise(resolve=>server.close(resolve));
    await adapters.close();
  }
}
await measure(false);
await measure(true);
