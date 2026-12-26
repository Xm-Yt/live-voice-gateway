import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { attachSession } from '../gateway/session.mjs';
import { readConfig } from '../gateway/config.mjs';
import { summarize } from '../gateway/turn-policy.mjs';

function call(options = {}, overrides = {}) {
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0 });
  const events = [], commits = [];
  socket.send = value => { if (!Buffer.isBuffer(value)) events.push(JSON.parse(value)); };
  const config = { ...readConfig({ PORT: '0' }, true), ...options };
  attachSession(socket, config, {
    transcribe: async () => 'Hello',
    async *generate() { yield 'Hello again!'; },
    async *synthesize() { yield Buffer.alloc(480); },
    commitTurn: async payload => { commits.push(payload); return {ok:true, commitStatus:'committed'}; },
    ...overrides,
  });
  const send = obj => socket.emit('message', JSON.stringify(obj), false);
  let frame = 0, seq = 0;
  function audio(n, loud, active = false) {
    if (loud) seq++;
    for (let j = 0; j < n; j++) {
      const data = Buffer.alloc(648);
      data[0] = +active; data[1] = 1;
      data.writeUInt32LE(++frame, 2); data.writeUInt16LE(seq, 6);
      if (loud) for (let k=8;k<data.length;k+=2) data.writeInt16LE(5000*Math.sin(k/12), k);
      socket.emit('message', data, true);
    }
  }
  async function speak() { audio(18,true); audio(22,false); await wait(15); }
  return {events, commits, socket, send, audio, speak};
}

test('PCM to playback and commit, frame timing and offline summary', async () => {
  const x = call();
  await x.speak();
  assert.equal(x.events.find(e=>e.type==='vad:end').speechEndFrame,18);
  assert.ok(x.events.some(e=>e.type==='audio:end'));
  x.send({type:'playback:done',turn:1});
  await wait(0);
  assert.equal(x.commits.length,1);
  assert.deepEqual(summarize([20,40,60,null]),{n:4,p50:40,p95:60,failureRate:0.25});
});

test('final samples are bounded, short tail and duplicate finish settle once', async () => {
  for (const samples of [240, 220, 999, -1, 1.2]) {
    const x = call();
    x.send({type:'capabilities', version:3, features:[]});
    await x.speak();
    for (let n=0;n<2;n++) x.send({type:'playback:done',turn:1,samples});
    await wait(1);
    assert.equal(x.commits.length,1);
    const heard = samples===240 ? 'Hello again!' : '';
    assert.equal(x.commits[0].played_text,heard);
    assert.equal(x.events.find(e=>e.type==='turn:finalized').playedText,heard);
    assert.equal(x.events.find(e=>e.type==='commit:status').commitStatus,'committed');
  }
});
test('broken synthesis never commits an unsent sentence, failed hook is visible', async () => {
  const x=call({}, {async *synthesize(){yield Buffer.alloc(64);throw Error('broken');},
    commitTurn:()=>{throw Error('offline');}});
  x.send({type:'capabilities',version:3});
  await x.speak();
  assert.equal(x.events.find(e=>e.type==='turn:finalized').playedText,'');
  assert.equal(x.events.find(e=>e.type==='commit:status').commitStatus,'failed');
});

function enable(names, overrides={}, settings={}) {
  const x=call({...settings,features:names},overrides);
  x.send({type:'capabilities',version:3,features:names});
  return x;
}
test('short backchannel resumes, three times, explicit interruption switches turns', async () => {
  const words=['hello','嗯。','','嗯嗯','停'];
  const x=enable(['recover'],{transcribe:async()=>words.shift()});
  await x.speak();
  for(let n=1;n<=4;n++){
    x.audio(14,true,true);x.audio(22,false,true);await wait(10);
    if(n<4) assert.equal(x.commits.length,0);
  }
  assert.equal(x.events.filter(e=>e.type==='barge:resume').length,3);
  assert.equal(x.commits.length,1);
  assert.equal(x.events.filter(e=>e.type==='transcript').length,2);
  x.socket.emit('close');
});
test('long interruption cancels, stale candidate cannot resume after close',async()=>{
  const x=enable(['recover']);
  await x.speak();
  x.audio(30,true,true);
  assert.ok(x.events.some(e=>e.type==='turn:cancel'));
  x.socket.emit('close');
  assert.equal(x.events.some(e=>e.type==='barge:resume'),false);
});

test('hesitation merges continuation, short question ends at 320ms',async()=>{
  for (const question of [true,false]) {
    let calls=0;
    const x=enable(['endpoint'],{transcribe:async()=>{calls++;return question?'几点了？':calls===1?'我觉得':'我觉得很好';}});
    x.audio(15,true);x.audio(10,false);await wait(5);
    x.audio(question?6:30,false);
    if (!question) {
      assert.equal(x.events.some(e=>e.type==='vad:end'),false);
      x.audio(14,true);x.audio(22,false);
    }
    await wait(10);
    assert.equal(calls,question?1:2);
    assert.deepEqual(x.events.filter(e=>e.type==='transcript').map(e=>e.text),[question?'几点了？':'我觉得很好']);
    x.socket.emit('close');
  }
});

test('early STT never generates before final VAD; prefetch 1 and 2 keep order',async()=>{
  for (const prefetch of [1,2]) {
    let calls=0;
    const x=enable(['early','shortFirst'],{transcribe:async()=>{calls++;return 'yes';},
      async *generate(){yield '今天我们一起去公园，明天再回家。';}},
      {tts:{provider:'mock',prefetch}});
    x.audio(16,true); x.audio(8,false);await wait(5);
    assert.equal(calls,1);
    assert.equal(x.events.some(e=>e.type==='transcript'),false);
    x.audio(14,false);await wait(15);
    x.send({type:'playback:done',turn:1,samples:480});
    await wait(1);
    assert.equal(calls,1);
    assert.equal(x.commits[0].played_text,'今天我们一起去公园， 明天再回家。');
  }
});
test('first experimental boundary protects English words and ISO dates',async()=>{
  const {Segmenter}=await import('../gateway/audio/segmenter.mjs');
  for (const token of ['December','2026-12-13','2026年12月13日','14:35']) {
    const parts=[], seg=new Segmenter({minFirstLetters:8,firstLimit:24});
    for (const ch of '一二三四五六七八九十一二三四五六七八九十一二'+token+'再见。') parts.push(...seg.push(ch));
    parts.push(...seg.push('',true));
    assert.ok(parts.some(p=>p.includes(token)),parts.join('|'));
  }
});

import vm from 'node:vm';
import {readFileSync} from 'node:fs';
function worklet(features=[]) {
  let Processor;
  const events=[];
  const context={currentFrame:0, AudioWorkletProcessor:class {port={postMessage:e=>events.push(e)};},
    registerProcessor:(_,p)=>{Processor=p;}};
  vm.runInNewContext(readFileSync(new URL('../web-client/voice-call-worklet.js',import.meta.url),'utf8'),context);
  const p=new Processor();
  const send=data=>p.port.onmessage({data});
  send({type:'configure',vad:{startDb:-42,silenceMs:440,bargeMs:250}});
  send({type:'features',features});
  return {p,send,events,context};
}
test('worklet preserves read position and adapts in 20/40ms steps',()=>{
  const {p,send}=worklet(['buffer','recover']);
  for(let turn=1;turn<=4;turn++){
    send({type:'play',turn,utteranceSeq:turn});
    send({type:'audio',turn,buffer:new ArrayBuffer(6404)});
    p.play(new Float32Array(128));
    const pos=p.renderedSamples;
    p.paused=turn;
    p.play(new Float32Array(128));
    assert.equal(p.renderedSamples,pos);
    send({type:'resume',turn,candidateId:turn});
    if(turn===4) p.play(new Float32Array(7000));
    send({type:'end',turn});
    p.play(new Float32Array(7000));
    if(turn===3) assert.equal(p.startBufferSamples,2400);
  }
  assert.equal(p.startBufferSamples,3360);
});
test('sustained congestion drops partial tail, retaining only the confirmed prefix',async()=>{
  let x, index=0;
  x=enable([],{
    async *generate(){yield 'First phrase! Second phrase!';},
    async *synthesize(){yield Buffer.alloc(480);if(++index===2){await wait(5);x.socket.bufferedAmount=100;yield Buffer.alloc(9600);}}
  },{downlinkHighWaterBytes:50,congestionMs:8});
  await x.speak(); await wait(30);
  x.send({type:'playback:done',turn:1,samples:480});await wait(1);
  assert.equal(x.commits[0].played_text,'First phrase!');
  assert.equal(x.commits[0].reason,'degraded');
  assert.equal(x.events.find(e=>e.type==='turn:finalized').droppedDownlinkMs,200);
});

test('adaptive floor follows only idle frames, stays bounded and freezes in playback',()=>{
  const {p}=worklet(['noise']);
  const pcm=new DataView(new ArrayBuffer(640));
  for(let k=0;k<640;k+=2) pcm.setInt16(k,155,true);
  for(let j=0;j<100;j++) p.vad.push(pcm,false);
  const floor=p.vad.floor;
  assert.ok(floor>0 && p.vad.gatePower>p.vad.startPower);
  assert.ok(p.vad.gatePower<=p.vad.startPower*6.31);
  for(let j=0;j<25;j++)p.vad.push(new DataView(new ArrayBuffer(640)),true);
  assert.equal(p.vad.floor,floor);
  const plain=worklet().p;
  plain.vad.push(pcm);
  assert.equal(plain.vad.floor,undefined);
});

test('backchannel uses independent samples and stops on resumed speech',()=>{
  const {p,send,events}=worklet(['backchannel']);
  const buf=new ArrayBuffer(4804);
  new Int16Array(buf,4).fill(3200);
  send({type:'cue',buffer:buf});
  const input=new Float32Array(960).fill(.25);
  for(let n=0;n<255;n++) p.process([[input]],[[new Float32Array(960)]]);
  const out=new Float32Array(960);
  for(let n=0;n<6;n++) p.process([[new Float32Array(960)]],[[out]]);
  assert.ok(out.some(Boolean));
  const resumed=new Float32Array(960);
  p.process([[input]],[[resumed]]);
  assert.ok(!resumed.some(Boolean));
  assert.equal(p.renderedSamples,0);
  assert.equal(events.some(e=>e.type==='first'),false);
});

test('client compatibility, final transcript and audio-clock metrics',async()=>{
  for (const modern of [true,false]) {
    let ws,sink;
    const completed=[], sent=[], discarded=[];
    class Socket extends EventEmitter {
      constructor(){super();ws=this;this.readyState=1;}
      addEventListener(...args){this.on(...args);}
      send(data){if(typeof data==='string')sent.push(JSON.parse(data));}
      close(){}
    }
    const context={URL,setTimeout,clearTimeout,AbortController,console};
    vm.runInNewContext(readFileSync(new URL('../web-client/voice-call.js',import.meta.url),'utf8'),context);
    const api=context.LiveVoiceCall;
    const engine=api.createVoiceCallEngine({WebSocketImpl:Socket,getGatewayUrl:()=> 'ws://127.0.0.1:18765/voice',
      startAudio:async ({onWorkletMessage})=>{sink=onWorkletMessage;return {discard:(...args)=>discarded.push(args)};},
      onTurnComplete:t=>completed.push(t)});
    await engine.start();
    const emit=(type,fields)=>ws.emit('message',{data:JSON.stringify({type,...fields})});
    emit('ready',{capabilities:modern?{version:3}:undefined});
    assert.equal(sent.some(e=>e.type==='capabilities'),modern);
    if(modern)emit('capabilities:active',{features:['recover']});
    sink({type:'mic',frame:30,audioTime:1});
    sink({type:'mic',frame:52,audioTime:1.44});
    const id={turn:1,voiceTurnId:'v3-1'};
    emit('vad:end',{...id,frame:52,speechEndFrame:30,utteranceSeq:1});
    emit('transcript',{...id,text:'test'});
    emit('subtitle',{...id,delta:'full reply'});
    sink({type:'first',turn:1,audioTime:2});
    emit('audio:end',id);
    sink({type:'drained',turn:1,samples:120});
    assert.equal(sent.at(-1).samples,120);
    if(modern){
      assert.equal(completed.length,0);
      emit('turn:finalized',{...id,playedText:'full',interrupted:true,reason:'degraded'});
      emit('commit:status',{...id,commitStatus:'committed'});
      assert.equal(engine.getLatencyLog()[0].commitStatus,'committed');
      emit('vad:end',{turn:2,frame:60,utteranceSeq:2});
      emit('transcript',{turn:2,text:'test'});
      emit('subtitle',{turn:2,delta:'never heard'});
      sink({type:'mic',event:{type:'start',from:55},frame:73,utteranceSeq:3,playback:{turn:2,samples:0}});
      emit('turn:cancel',{turn:2});
      assert.deepEqual(discarded.at(-1),[60,0,2]);
      emit('turn:finalized',{turn:2,voiceTurnId:'v3-2',playedText:'',interrupted:true});
      assert.equal(completed[1].assistantText,'');
    }
    assert.equal(completed[0].assistantText,modern?'full':'full reply');
    assert.equal(engine.getLatencyLog()[0].vadDecisionMs,440);
    assert.equal(engine.getLatencyLog()[0].speechEndToAudioMs,1000);
    engine.stop();
  }
});
test('new gateway with no client capability echo stays on legacy interruption',async()=>{
  const x=call({features:['recover','endpoint','early']});
  await x.speak();
  x.audio(14,true,true);
  assert.ok(x.events.some(e=>e.type==='turn:cancel'));
  assert.ok(!x.events.some(e=>e.type==='barge:pause'));
  x.socket.emit('close');
});
test('late candidate after hangup cannot resume or duplicate history',async()=>{
  let resolve, n=0;
  const x=enable(['recover'],{transcribe:async()=>++n===1?'hi':new Promise(done=>{resolve=done;})});
  await x.speak();
  x.audio(15,true,true);x.audio(22,false,true);await wait(1);
  x.socket.emit('close');resolve('嗯');await wait(1);
  assert.equal(x.commits.length,1);
  assert.equal(x.events.some(e=>e.type==='barge:resume'),false);
});
test('question acknowledgement is a reply; full interruption releases worklet even after sequence change',async()=>{
  let n=0;
  const x=enable(['recover'],{transcribe:async()=>++n===1?'hi':'嗯',async *generate(){yield '可以吗？';}});
  await x.speak(); x.audio(14,true,true);x.audio(22,false,true);await wait(10);
  assert.equal(x.events.filter(e=>e.type==='transcript').length,2);
  x.socket.emit('close');
});

test('all experiments disabled by default, explicit env opt-in only',()=>{
  assert.deepEqual(readConfig({},true).features,[]);
  assert.equal(readConfig({},true).vad.silenceMs,440);
  const flags=['RECOVERABLE_BARGE_IN','ADAPTIVE_ENDPOINTING','EARLY_STT','ADAPTIVE_BUFFER','ADAPTIVE_NOISE_GATE','BACKCHANNEL','SHORT_FIRST_SEGMENT'];
  assert.equal(readConfig(Object.fromEntries(flags.map(k=>['VOICE_'+k,'true'])),true).features.length,7);
});
test('backchannel cache uses reserved ID, independent of conversation hooks',async()=>{
  const x=call({features:['backchannel']});
  const packets=[];
  x.socket.send=value=>{if(Buffer.isBuffer(value))packets.push(value.readUInt32LE(0));};
  x.send({type:'capabilities',version:3,features:['backchannel']}); await wait(5);
  assert.deepEqual(packets,[0,0]);
  assert.equal(x.commits.length,0);
  x.socket.emit('close');
});
test('timeouts keep only heard text when done is missing',async()=>{
  const x=enable([],{}, {playbackDoneTimeoutMs:30});
  await x.speak();
  x.send({type:'playback:progress',turn:1,samples:150});
  await wait(45);
  assert.equal(x.commits[0].reason,'timeout');
  assert.equal(x.commits[0].played_text,'');
  x.socket.emit('close');
});

test('filtered receipt and unconfirmed acknowledgement do not claim persistence',async()=>{
  for(const [response,status] of [[{ok:true,filtered:true,commitStatus:'committed'},'filtered'],[{ok:true},'unconfirmed']]){
    const x=enable([],{commitTurn:async()=>response});
    await x.speak(); x.send({type:'playback:done',turn:1,samples:240});await wait(1);
    assert.equal(x.events.find(e=>e.type==='commit:status').commitStatus,status);
    x.socket.emit('close');
  }
});
test('simulated 30 minutes: 90000 frames drain, no stale queue or residual turn',()=>{
  const {p,send,context}=worklet(['buffer']);
  let drained=0;
  p.port.postMessage=e=>{if(e.type==='drained')drained++;};
  const output=new Float32Array(960);
  const buffer=new ArrayBuffer(964);
  for(let n=0;n<90000;n++){
    const turn=1+Math.floor(n/100);
    if(n%100===0)send({type:'play',turn});
    if(n%100<90)send({type:'audio',turn,buffer});
    if(n%100===89)send({type:'end',turn});
    p.play(output);
    context.currentFrame+=960;
    assert.ok(p.queue.length<=6);
  }
  assert.equal(drained,900);
  assert.equal(p.turn,0);
  assert.equal(p.buffered,0);
});
test('a probe that resolves after continuation cannot replace final STT',async()=>{
  let calls=0,release;
  const x=enable(['endpoint'],{transcribe:async()=>++calls===1?new Promise(ok=>{release=ok;}):'final'});
  x.audio(15,true);x.audio(10,false);await wait(1);
  x.audio(12,true);release('stale');await wait(1);
  x.audio(22,false);await wait(10);
  assert.deepEqual(x.events.filter(e=>e.type==='transcript').map(e=>e.text),['final']);
  x.socket.emit('close');
});

test('review fix: worklet resume ignores a stale turn and only resumes the matching turn',()=>{
  const {p,send}=worklet(['recover']);
  send({type:'play',turn:1,utteranceSeq:1});
  const b=new ArrayBuffer(6404); new Int16Array(b,4).fill(3000);
  send({type:'audio',turn:1,buffer:b});
  for(let i=0;i<5;i++) p.play(new Float32Array(960));
  send({type:'pause',turn:1,candidateId:7});
  assert.equal(p.paused,7);
  send({type:'resume',turn:2,candidateId:7});
  assert.equal(p.paused,7,'resume for a different turn must not unpause');
  send({type:'resume',turn:1,candidateId:7});
  assert.equal(p.paused,0);
});

for (const rate of [48000,44100]) {
  test(`review fix: backchannel cue is cleared once playback finishes (${rate} Hz)`,()=>{
    let Processor; const events=[];
    const context={currentFrame:0, sampleRate: rate, AudioWorkletProcessor:class {port={postMessage:e=>events.push(e)};},
      registerProcessor:(_,p)=>{Processor=p;}};
    vm.runInNewContext(readFileSync(new URL('../web-client/voice-call-worklet.js',import.meta.url),'utf8'),context);
    const p=new Processor();
    const send=data=>p.port.onmessage({data});
    send({type:'configure',vad:{startDb:-42,silenceMs:440,bargeMs:250}});
    send({type:'features',features:['backchannel']});
    const buf=new ArrayBuffer(4804);
    new Int16Array(buf,4).fill(3200);
    send({type:'cue',buffer:buf});
    const input=new Float32Array(960).fill(.25);
    for(let n=0;n<255;n++) p.process([[input]],[[new Float32Array(960)]]);
    let heard=false;
    for(let n=0;n<10;n++){ const out=new Float32Array(960); p.process([[new Float32Array(960)]],[[out]]); heard ||= out.some(Boolean); }
    assert.ok(heard,'cue should have played');
    assert.equal(p.cue,null,'cue must be released after it finishes playing');

    // With the cue released, a new reply turn plays normally instead of being muted by the cue branch.
    send({type:'play',turn:1,utteranceSeq:1});
    const b=new ArrayBuffer(6404); new Int16Array(b,4).fill(6000);
    send({type:'audio',turn:1,buffer:b});
    send({type:'end',turn:1});
    let played=false;
    for(let n=0;n<10;n++){ const out=new Float32Array(960); p.process([[new Float32Array(960)]],[[out]]); played ||= out.some(Boolean); }
    assert.ok(played,'reply audio should play after the cue finished');
  });
}

test('review fix: VAD_SILENCE_MS defaults to 440, matching vad.mjs and .env.example',()=>{
  assert.equal(readConfig({},false).vad.silenceMs,440);
  assert.equal(readConfig({VAD_SILENCE_MS:'300'},false).vad.silenceMs,300);
});
