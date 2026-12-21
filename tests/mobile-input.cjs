// Browser virtual mouse & keyboard input logic with a fake transport: never sends physical HID events.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const elements=new Map(), reports=[],timers=new Map(),intervals=[];
let timerId=0;
function element(id,extra={}){
 if(!elements.has(id))elements.set(id,{
  id,value:'',textContent:'',disabled:false,hidden:false,tagName:'DIV',
  style:{},dataset:{},clientWidth:844,clientHeight:390,offsetWidth:136,offsetHeight:130,
  videoWidth:1920,videoHeight:1080,
  listeners:{},classList:{toggle(){},add(){},remove(){},contains(){return false;}},
  setAttribute(k,v){this[k]=String(v);},getAttribute(k){return this[k];},focus(){},
  setPointerCapture(){},getBoundingClientRect(){return {left:0,top:0,right:844,bottom:390,width:844,height:390};},
  closest(){return null;},
  addEventListener(k,f){if(!this.listeners[k])this.listeners[k]=[];this.listeners[k].push(f);},
  dispatch(k,e={}){for(const f of (this.listeners[k]||[]))f({type:k,preventDefault(){},stopPropagation(){},currentTarget:this,target:this,...e});},
  play(){return Promise.resolve();},
  click(){if(this.onclick)this.onclick();},
  ...extra
 });
 return elements.get(id);
}
const ctrlMod=element('modCtrl',{dataset:{vkbMod:'1'},textContent:'Ctrl'});
const keyC=element('keyC',{dataset:{vkbUsage:'6'},textContent:'c'});
const chipCopy=element('chipCopy',{dataset:{vkbCombo:'1:6'},textContent:'复制'});
class FakeSocket {
 static OPEN=1;
 constructor(){this.readyState=1;FakeSocket.last=this;}
 send(s){reports.push(JSON.parse(s));}
 close(){this.readyState=3;this.onclose?.();}
}
class FakePeer {
 addTransceiver(){}
 close(){}
 createOffer(){return new Promise(()=>{});}
}
const ctx=vm.createContext({
 document:{
  getElementById:element,
  querySelectorAll(sel){
   if(sel==='.vkb-mod[data-vkb-mod]')return [ctrlMod];
   if(sel==='.vkb-key[data-vkb-usage]')return [keyC];
   if(sel==='.vkb-chip[data-vkb-combo]')return [chipCopy];
   return [];
  },
  addEventListener(){},hidden:false,fullscreenElement:null,pointerLockElement:null
 },
 window:{addEventListener(){},innerWidth:844,devicePixelRatio:2},location:{host:'test'},WebSocket:FakeSocket,RTCPeerConnection:FakePeer,
 performance:{now:()=>100},matchMedia:()=>({matches:true}),innerWidth:844,innerHeight:390,
 fetch:()=>new Promise(()=>{}),URL,console,
 setTimeout(f,ms){const id=++timerId;timers.set(id,{f,ms});return id;},clearTimeout(id){timers.delete(id);},
 setInterval(f,ms){intervals.push({f,ms});return intervals.length;},clearInterval(){},
});
const html=fs.readFileSync(require('node:path').join(__dirname,'../web/index.html'),'utf8');
const scripts=[...html.matchAll(/<script defer src="\/(\w+\.js)"><\/script>/g)].map(m=>m[1]);
assert.deepEqual(scripts,['common.js','video.js','input.js']);
assert.equal(html.includes('id="mobilePanel"'),false,'mobilePanel must be removed');
assert.equal(html.includes('id="touchpad"'),false,'touchpad must be removed');
for(const name of scripts){
 const code=fs.readFileSync(require('node:path').join(__dirname,'../web',name),'utf8');
 vm.runInContext(code,ctx,{filename:name});
}
element('control').onclick();FakeSocket.last.onopen();
assert.equal(element('release').disabled,false);

// 1. Virtual mouse opens, anchors below cursor, and pans screen smoothly at bottom/left/right edges (UU/ToDesk style)
vm.runInContext('screenMode=true; setVirtualMode(true);',ctx);
const assertNoOverlap=(cx,cy,label)=>{
 vm.runInContext(`cursorX=${cx}; cursorY=${cy}; paintCursor();`,ctx);
 const x=vm.runInContext('cursorScreenX',ctx);
 const y=vm.runInContext('cursorScreenY',ctx);
 const bx=parseFloat(element('mouseBody').style.left);
 const by=parseFloat(element('mouseBody').style.top);
 const bw=136,bh=130;
 assert.ok(element('virtualCursor').style.transform.includes('translate3d('),'cursor uses GPU translate3d');
 assert.ok(by > y, `mouseBody must stay strictly below cursor at ${label} (y=${y}, by=${by})`);
 assert.ok(bx >= 5 && bx + bw <= 844 - 5, `mouseBody horizontally in bounds at ${label} (bx=${bx})`);
 assert.ok(by >= 5 && by + bh <= 390 - 5, `mouseBody vertically in bounds at ${label} (by=${by})`);
};
assertNoOverlap(0.5,0.2,'top-center');
assert.equal(element('video').style.transform,'','no pan in upper-center');
assertNoOverlap(0.5,0.65,'lower-mid');
assertNoOverlap(0.5,0.98,'bottom-center-taskbar');
assert.ok(vm.runInContext('stagePanY',ctx) < 0,'screen pans up when cursor reaches bottom taskbar');
assertNoOverlap(0.02,0.98,'bottom-left-start');
assert.ok(vm.runInContext('stagePanX',ctx) >= 0 && vm.runInContext('stagePanY',ctx) < 0,'screen pans at bottom-left');
assertNoOverlap(0.98,0.98,'bottom-right-tray');
assert.ok(vm.runInContext('stagePanX',ctx) <= 0 && vm.runInContext('stagePanY',ctx) < 0,'screen pans at bottom-right');
vm.runInContext('setVirtualMode(false);',ctx);
assert.equal(element('video').style.transform,'','pan resets when virtual mouse closes');
vm.runInContext('setVirtualMode(true); cursorX=0.5; cursorY=0.5; paintCursor();',ctx);

// 2. Drag lock, double click, wheel scroll & middle-click tap
reports.length=0;
element('bodyDragLock').click();
assert.equal(reports.at(-1).buttons,1);
element('bodyDblClick').click();
while(timers.size){const [id,t]=timers.entries().next().value;timers.delete(id);t.f();}
assert.deepEqual(reports.slice(-4).map(r=>r.buttons),[1,0,1,0]);
reports.length=0;
element('bodyWheel').dispatch('pointerdown',{pointerId:3,clientX:100,clientY:100});
element('bodyWheel').dispatch('pointerup',{pointerId:3,clientX:100,clientY:101});
assert.equal(reports[0].buttons,4);

// 3. Virtual keyboard sticky Ctrl + C and combo chip
reports.length=0;
element('vkbToggle').click();
ctrlMod.click();
keyC.click();
assert.deepEqual(reports[0],{type:'key',mods:1,keys:[6]});
assert.equal(ctrlMod.dataset.state,'off');
reports.length=0;
chipCopy.click();
assert.deepEqual(reports[0],{type:'key',mods:1,keys:[6]});

// 4. Pinch-to-zoom (1x-3x), zoomed reset & two-finger scroll at 1x
reports.length=0;
vm.runInContext('screenMode=true; setVirtualMode(false); resetZoom(false);',ctx);
element('stage').dispatch('pointerdown',{pointerId:10,pointerType:'touch',clientX:300,clientY:200});
element('stage').dispatch('pointerdown',{pointerId:11,pointerType:'touch',clientX:400,clientY:200});
element('stage').dispatch('pointermove',{pointerId:10,pointerType:'touch',clientX:250,clientY:200});
element('stage').dispatch('pointermove',{pointerId:11,pointerType:'touch',clientX:450,clientY:200});
assert.ok(vm.runInContext('stageZoom',ctx) > 1.5,'pinch gesture zooms in');
assert.equal(element('zoomBadge').hidden,false,'zoom badge visible when zoomed');
element('stage').dispatch('pointerup',{pointerId:10,pointerType:'touch',clientX:250,clientY:200});
element('stage').dispatch('pointerup',{pointerId:11,pointerType:'touch',clientX:450,clientY:200});
element('screenZoomReset').click();
assert.equal(vm.runInContext('stageZoom',ctx),1,'resetZoom restores 1x');
assert.equal(element('zoomBadge').hidden,true,'zoom badge hides at 1x');

reports.length=0;
element('stage').dispatch('pointerdown',{pointerId:12,pointerType:'touch',clientX:350,clientY:150});
element('stage').dispatch('pointerdown',{pointerId:13,pointerType:'touch',clientX:420,clientY:150});
element('stage').dispatch('pointermove',{pointerId:12,pointerType:'touch',clientX:350,clientY:210});
element('stage').dispatch('pointermove',{pointerId:13,pointerType:'touch',clientX:420,clientY:210});
element('stage').dispatch('pointerup',{pointerId:12,pointerType:'touch',clientX:350,clientY:210});
element('stage').dispatch('pointerup',{pointerId:13,pointerType:'touch',clientX:420,clientY:210});
assert.ok(reports.some(r=>r.wheel && r.wheel !== 0),'two-finger vertical drag at 1x scrolls remote page');

// 5. Chinese clipboard button enabled for non-ASCII while ASCII send button disabled
vm.runInContext('loggedIn=true; window.clipboardSyncEnabled=true;',ctx);
element('pasteTextarea').value='你好 目标机 剪贴板';
vm.runInContext('updatePasteSendState();',ctx);
assert.equal(element('pasteSendBtn').disabled,true,'HID ASCII send disabled for Chinese');
assert.equal(element('pasteClipboardBtn').disabled,false,'Target clipboard button enabled for Chinese');

// 6. ASCII mapping & release cleanup
for(let c=32;c<=126;c++)assert.ok(vm.runInContext(`asciiKey(${JSON.stringify(String.fromCharCode(c))})`,ctx));
assert.equal(vm.runInContext('asciiKey("中")',ctx),null);
element('release').onclick();
assert.equal(element('release').disabled,true);
console.log('PASS: touchpad removed, virtual mouse zero-occlusion, pinch-to-zoom, 2-finger scroll, Chinese clipboard UI, drag/dblclick/wheel, VKB sticky mods, printable ASCII, disconnect cleanup');
