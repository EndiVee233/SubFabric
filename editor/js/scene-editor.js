import {projection, atTime, insertKey, convex, layout, KEY_TOLERANCE} from './scene-plane.js';
import {SIGN_PRESETS} from './screen-overlay.js';

import {mountSceneAI} from './scene-ai.js';

export function initScenes(region=()=>null) {
  if(window.androidRpc) return;
  const by=id=>document.getElementById(id), video=by('video');
  const project=()=>window.__sfCurrentProjectId?.() || null;
  const make=(tag,parent,cls)=>{
    const el=document.createElement(tag);
    el.className=cls;
    parent.append(el);
    return el;
  };
  let button=by('sf-scene-open-btn');
  const mount=by('sf-scene-mount');
  if(!button){
    button=make('button',by('sf-screen-overlay-group') || by('note-bar'),'btn btn-mini btn-accent sf-scene-open-btn');
    button.textContent='场景翻译（四角透视 / 光流跟踪）';
  }
  const layer=make('div',by('video-stage'),'scene-layer');
  video.after(layer);
  const handles=make('div',by('video-stage'),'scene-handles');
  const rail=make('div',by('timeline-panel'),'scene-rail');
  by('note-bar').after(rail);
  const box=make('div',mount || document.body,'scene-box');
  box.hidden=rail.hidden=handles.hidden=true;
  if(mount) mount.hidden=true;
  const syncOpenBtn=()=>{
    if(!button) return;
    button.textContent=box.hidden?'场景翻译（四角透视 / 光流跟踪）':'收起场景翻译';
    button.setAttribute('aria-expanded',String(!box.hidden));
  };
  box.innerHTML=`
    <div class="scene-box-head"><strong>场景翻译</strong><button type="button" class="btn btn-mini" data-do="close">收起</button></div>
    <div class="scene-row"><select name="list" aria-label="场景列表"></select><button type="button" class="btn btn-mini" data-do="add">新增</button><button type="button" class="btn btn-mini" data-do="remove">删除</button></div>
    <fieldset>
      <div class="scene-row"><span class="setting-name">起点(秒)</span><input name="start" type="number" min="0" step=".01"><button type="button" class="btn btn-mini" data-do="in">当前帧</button></div>
      <div class="scene-row"><span class="setting-name">终点(秒)</span><input name="end" type="number" min="0" step=".01"><button type="button" class="btn btn-mini" data-do="out">当前帧</button></div>
      <textarea name="text" rows="3" maxlength="4000" placeholder="输入中文，回车换行"></textarea>
      <div class="scene-row"><span class="setting-name">字体/字号</span><input name="font" list="ass-font-list" aria-label="字体" placeholder="本机字体名称"><input name="size" aria-label="字号" type="number" min="4" max="512"><input type="color" name="ink" title="文字颜色"></div>
      <div class="scene-row"><span class="setting-name">排版</span><select name="align"><option value="left">书页左对齐</option><option value="center">木牌居中</option></select><span class="setting-val">行距</span><input name="spacing" type="number" min=".8" max="3" step=".1"></div>
      <div class="scene-row"><span class="setting-name">底色</span><input type="color" name="paper" title="底色"><button type="button" class="btn btn-mini" data-do="sample">采样纹理</button><button type="button" class="btn btn-mini" data-do="image">导入底图</button></div>
      <div class="scene-row"><span class="setting-name">木牌预设</span><div class="sf-ov-swatches scene-swatches"></div></div>
      <input type="file" name="file" accept="image/png,image/jpeg,image/webp" hidden>
      <small class="scene-tip">拖四角改透视，拖框内平移；按住 Shift 拖空白处重框。支持 Ctrl+Z 撤回。</small>
      <div class="scene-btn-grid scene-btn-grid-4"><button type="button" class="btn btn-mini" data-do="prev">上一点</button><button type="button" class="btn btn-mini" data-do="key">加关键帧</button><button type="button" class="btn btn-mini" data-do="next">下一点</button><button type="button" class="btn btn-mini" data-do="drop">删点</button></div>
      <div class="scene-btn-grid"><button type="button" class="btn btn-mini btn-accent" data-do="track">双向跟踪</button><button type="button" class="btn btn-mini" data-do="lost">定位丢失</button><button type="button" class="btn btn-mini" data-do="reset">清除跟踪</button></div>
      <div class="scene-btn-grid"><button type="button" class="btn btn-mini" data-do="dup">复制场景</button><button type="button" class="btn btn-mini" data-do="undo">撤回</button><button type="button" class="btn btn-mini" data-do="redo">重做</button></div>
      <small class="scene-info"></small>
    </fieldset>
    <div class="scene-box-foot"><button type="button" class="btn btn-mini" data-do="save">保存</button><span role="status"></span></div>`;
  const swatchesBox=box.querySelector('.scene-swatches');
  for(const p of SIGN_PRESETS){
    const sw=document.createElement('button');
    sw.type='button'; sw.className='sf-ov-swatch';
    sw.style.background=p.bgColor; sw.title=p.label; sw.setAttribute('aria-label',p.label);
    sw.onclick=()=>{
      if(!current) return;
      pushHistory();
      current.paper=p.bgColor; current.ink=p.textColor; current.align='center'; current.base='';
      field('paper').value=p.bgColor; field('ink').value=p.textColor; field('align').value='center';
      paint(current);
    };
    swatchesBox.append(sw);
  }
  const field=name=>box.querySelector('[name="'+name+'"]');
  const status=msg=>box.querySelector('[role=status]').textContent=msg;
  const fields=['start','end','text','font','size','ink','align','spacing','paper'];
  const time=()=>video.currentTime;
  let session, current, drag, sampling=false, controller, drawing=0, overlayMode=false;
  const hist={undo:[],redo:[]};
  const snapshot=()=>session?JSON.stringify(session.scenes.map(s=>({...s,token:undefined}))):'[]';
  const pushHistory=()=>{
    if(!session) return;
    const snap=snapshot();
    if(hist.undo.at(-1)===snap) return;
    hist.undo.push(snap);
    if(hist.undo.length>40) hist.undo.shift();
    hist.redo.length=0;
  };
  const applySnapshot=(raw)=>{
    if(!session||!raw) return;
    const prevIdx=Math.max(0,session.scenes.indexOf(current));
    const list=JSON.parse(raw);
    for(const img of textures.values()) img.remove();
    textures.clear();
    session.scenes=list;
    for(const s of list){
      const img=make('img',layer,'scene-image');
      if(s.texture) img.src=s.texture;
      textures.set(s,img);
    }
    select(list[Math.min(prevIdx,Math.max(0,list.length-1))] || null);
    changed();
  };
  const undo=()=>{
    if(!hist.undo.length||!session) return false;
    hist.redo.push(snapshot());
    applySnapshot(hist.undo.pop());
    status('已撤回');
    return true;
  };
  const redo=()=>{
    if(!hist.redo.length||!session) return false;
    hist.undo.push(snapshot());
    applySnapshot(hist.redo.pop());
    status('已重做');
    return true;
  };
  const notify=()=>{
    if(typeof window.__sfScenes?.onChange==='function') window.__sfScenes.onChange();
  };
  const textures=new Map();
  const url=id=>'/api/projects/'+encodeURIComponent(id)+'/scenes';
  async function request(path,data,signal) {
    const res=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal}:{cache:'no-store'});
    const d=await res.json();
    if(!res.ok) throw Error(d.error || '场景请求失败');
    return d;
  }
  async function save(doc) {
    clearTimeout(doc.timer);
    if(doc.painting) await Promise.all([...doc.painting]);
    while(doc.pending) await doc.pending;
    if(!doc.dirty) return;
    doc.dirty=false;
    doc.pending=request(url(doc.id),{revision:doc.revision,scenes:doc.scenes})
      .then(r=>{doc.revision=r.revision; if(session===doc) status(doc.dirty?'待保存':'已保存');})
      .catch(e=>{doc.dirty=true; if(session===doc) status(e.message); throw e;})
      .finally(()=>{doc.pending=null;});
    await doc.pending;
    if(doc.dirty) await save(doc);
  }
  function changed() {
    const doc=session;
    doc.dirty=true;
    clearTimeout(doc.timer);
    doc.timer=setTimeout(()=>save(doc).catch(()=>{}),500);
    status('待保存');
    timeline();
    draw();
    notify();
  }
  window.sfSaveScenes=async id=>{
    if(session && session.id===id) await save(session);
  };
  const ai=mountSceneAI({box,layer,video,region,url,draw,session:()=>session,current:()=>current,busy:()=>!!controller,
    async apply(doc,items,images,single){
      if(session!==doc||project()!==doc.id||items.length!==images.length) throw Error('项目已切换，请重新识别');
      await save(doc);
      const created=items.map((row,i)=>{
        const base=images[i];
        if(single) return {...row,base};
        const s={start:row.start,end:row.end,sourceText:row.sourceText,text:'',base,texture:base,
          font:'Microsoft YaHei',ink:'#18120a',paper:'#fff5dc',spacing:1.1,align:'center',
          keys:row.keys.map(k=>({...k,auto:k.t!==row.at}))};
        resize(s,atTime(s.keys,row.at));
        s.size=Math.max(4,Math.min(512,Math.floor(s.h*.72)));
        return s;
      });
      if(session!==doc||project()!==doc.id) throw Error('项目已切换，请重新识别');
      const list=single?doc.scenes.map(s=>s===items[0]?created[0]:s):doc.scenes.concat(created);
      if(new Blob([JSON.stringify(list)]).size>23*1024*1024) throw Error('场景数据过大，请减少勾选数量');
      pushHistory();
      if(single){
        if(items[0].text==='场景翻译') items[0].text=field('text').value='';
        items[0].base=images[0];
        paint(items[0]);
      }else{
        for(const s of created){
          const img=make('img',layer,'scene-image');
          img.src=s.texture;
          textures.set(s,img);
          doc.scenes.push(s);
        }
        video.currentTime=items[0].at;
        select(created[0]);
        changed();
      }
      await save(doc);
    }
  });


  async function load() {
    const id=project();
    if(session?.id===id && !session.error) return session.ready;
    controller?.abort();
    ai.reset();
    box.hidden=handles.hidden=rail.hidden=true;
    if(mount) mount.hidden=true;
    syncOpenBtn();
    current=drag=null;
    sampling=false;
    textures.clear();
    layer.replaceChildren();
    const doc=session={id,scenes:[],painting:new Set()};
    if(!id) return;
    doc.ready=request(url(id)).then(data=>{
      if(session!==doc) return;
      Object.assign(doc,data);
      for(const s of doc.scenes) {
        const img=make('img',layer,'scene-image');
        img.src=s.texture;
        textures.set(s,img);
      }
      current=doc.scenes[0];
      timeline();
      draw();
    }).catch(e=>{ if(session===doc) {doc.error=e.message; status(e.message);} });
    return doc.ready;
  }
  function timeline(){
    rail.replaceChildren();
    rail.hidden=overlayMode || !session.scenes.length || !Number.isFinite(video.duration);
    if(rail.hidden) return;
    for(const s of session.scenes){
      const b=make('button',rail,'');
      b.style.left=100*s.start/video.duration+'%';
      b.style.width=100*(s.end-s.start)/video.duration+'%';
      b.title=b.textContent=s.text || s.sourceText || '场景翻译';
      if(s===current && field('list').selectedOptions[0])
        field('list').selectedOptions[0].text=(session.scenes.indexOf(s)+1)+' · '+(s.text||s.sourceText||"").slice(0,14);
      b.onclick=()=>{video.pause(); video.currentTime=s.start; select(s);};
    }
    make('i',rail,'');
  }
  function select(s){
    ai.select(s);
    current=s;
    sampling=false;
    box.hidden=false;
    if(mount) mount.hidden=false;
    syncOpenBtn();
    field('list').replaceChildren(...session.scenes.map((v,i)=>new window.Option((i+1)+' · '+(v.text||v.sourceText||"").slice(0,14),i)));
    field('list').selectedIndex=session.scenes.indexOf(s);
    box.querySelector('fieldset').disabled=!s;
    if(s) for(const k of fields) field(k).value=s[k];
    draw();
  }
  function draw(t=time()){
    if(!video.videoWidth || !session || project()!==session.id) return;
    const scale=Math.min(video.clientWidth/video.videoWidth,video.clientHeight/video.videoHeight);
    const w=video.videoWidth*scale,h=video.videoHeight*scale;
    if(!w||!h) return;
    for(const el of [layer,handles]) Object.assign(el.style,{width:w+'px',height:h+'px',
      left:video.offsetLeft+(video.clientWidth-w)/2+'px',top:video.offsetTop+(video.clientHeight-h)/2+'px'});
    ai.mark();
    for(const [s,img] of textures){
      img.hidden=t<s.start || t>=s.end || (sampling && current===s);
      if(!img.hidden) img.style.transform=projection(atTime(s.keys,t),w,h);
    }
    const playhead=rail.querySelector('i');
    if(playhead) playhead.style.left=100*t/video.duration+'%';
    handles.hidden=box.hidden || !current || !!controller || ai.busy() || t<current.start || t>=current.end;
    if(!box.hidden&&current) box.querySelector('.scene-info').textContent=
      current.keys.length+' 个帧点 · '+(current.lost?.length?'跟踪丢失 '+current.lost.map(x=>x.toFixed(2)).join(' / ')+' s':'')+
      (current.overflow?' 文字超出边界':'')+(handles.hidden?' 区间外或跟踪中':'');
    if(handles.hidden) return;
    const q=drag?.preview || atTime(current.keys,t);
    if(drag?.preview && !sampling) textures.get(current).style.transform=projection(q,w,h);
    const center=[0,1].map(j=>q.reduce((a,p)=>a+p[j],0)/4);
    [...q,center].forEach(([x,y],i)=>{
      const b=handles.children[i];
      b.hidden=sampling&&!drag;
      b.style.left=x*100+'%'; b.style.top=y*100+'%';
    });
    handles.lastChild.style.clipPath='polygon('+q.map(([x,y])=>x*100+'% '+y*100+'%').join(',')+')';
    handles.lastChild.hidden=sampling&&!drag;
  }
  function paint(s) {
    const canvas=document.createElement('canvas');
    canvas.width=s.w; canvas.height=s.h;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle=s.paper; ctx.fillRect(0,0,s.w,s.h);
    const finish=()=>{
      if(!textures.has(s)) return;
      s.overflow=layout(ctx,s);
      s.texture=canvas.toDataURL();
      textures.get(s).src=s.texture;
      changed();
    };
    if(s.base){
      const im=new Image();
      const token=++drawing;
      const doc=session;
      const ready=new Promise(resolve=>{
        im.onload=()=>{
          if(token===s.token) {
            ctx.imageSmoothingEnabled=false;
            ctx.drawImage(im,0,0,s.w,s.h);
            finish();
          }
          resolve();
        };
        im.onerror=()=>{status('底图加载失败'); resolve();};
      });
      doc.painting.add(ready);
      ready.finally(()=>doc.painting.delete(ready));
      s.token=token;
      im.src=s.base;
    } else { s.token=++drawing; finish(); }
  }
  function resize(s,q){
    const len=(a,b)=>Math.hypot((a[0]-b[0])*video.videoWidth,(a[1]-b[1])*video.videoHeight);
    let rw=len(q[0],q[1]), rh=len(q[0],q[3]);
    // 远景小木牌保底 256px 宽度，避免文字糊成马赛克
    if(rw>0 && rw<256){ const k=256/rw; rw*=k; rh*=k; }
    s.w=Math.max(16,Math.min(2048,Math.round(rw)));
    s.h=Math.max(16,Math.min(2048,Math.round(rh)));
  }
  function baseFrom(im,x,y,w,h){
    const c=document.createElement('canvas');
    c.width=Math.min(1536,Math.max(1,w)); c.height=Math.min(1536,Math.max(1,h));
    c.getContext('2d').drawImage(im,x,y,w,h,0,0,c.width,c.height);
    current.base=c.toDataURL();
    paint(current);
  }
  for(let i=0;i<5;i++) make('b',handles,'').dataset.index=i;
  make('span',handles,'');
  function pointInQuad(pt,q){
    let inside=false;
    for(let i=0,j=3;i<4;j=i++){
      const [xi,yi]=q[i],[xj,yj]=q[j];
      const hit=((yi>pt[1])!==(yj>pt[1])) && (pt[0]<(xj-xi)*(pt[1]-yi)/((yj-yi)||1e-9)+xi);
      if(hit) inside=!inside;
    }
    return inside;
  }
  function point(e){
    const r=handles.getBoundingClientRect();
    return [(e.clientX-r.left)/r.width,(e.clientY-r.top)/r.height];
  }
  handles.onpointerdown=e=>{
    if(e.button!==0) return;
    const p=point(e), q=atTime(current.keys,time());
    let index=Number(e.target.dataset.index);
    if(sampling) index=NaN;
    else if(!Number.isFinite(index)){
      if(pointInQuad(p,q)) index=4;           // 点框内任意处 = 整体平移，防误触覆盖透视！
      else if(e.shiftKey) index=NaN;          // 按住 Shift 拖空白处才重画矩形
      else { video.paused ? video.play?.() : video.pause(); return; }
    }
    video.pause(); e.stopPropagation(); e.preventDefault();
    handles.setPointerCapture(e.pointerId);
    drag={p,q,index};
  };
  handles.onpointermove=e=>{
    if(!drag) return;
    const [x,y]=point(e),{p:[a,b],q,index}=drag;
    const l=Math.min(a,x),r=Math.max(a,x),u=Math.min(b,y),v=Math.max(b,y);
    const next=Number.isNaN(index)?[[l,u],[r,u],[r,v],[l,v]]:
      q.map(([i,j],n)=>index===4?[i+x-a,j+y-b]:index===n?[x,y]:[i,j]);
    // 允许角点拖出画外 [-0.5, 1.5]，避免镜头旋转出画卡死
    if(convex(next)&&next.flat().every(n=>n>=-0.5&&n<=1.5)) drag.preview=next;
    draw();
  };
  handles.onpointercancel=()=>{drag=null;draw();};
  handles.onpointerup=()=>{
    const q=drag?.preview, rect=Number.isNaN(drag?.index);
    drag=null;
    if(!q) return draw();
    pushHistory();
    if(sampling){
      sampling=false;
      const cl=v=>Math.min(1,Math.max(0,v));
      baseFrom(video,cl(q[0][0])*video.videoWidth,cl(q[0][1])*video.videoHeight,
        Math.max(1,(cl(q[2][0])-cl(q[0][0]))*video.videoWidth),Math.max(1,(cl(q[2][1])-cl(q[0][1]))*video.videoHeight));
    } else {
      insertKey(current,time(),q);
      if(rect && current.keys.length===1) {resize(current,q); paint(current);}
      else changed();
    }
    draw();
  };
  field('list').onchange=()=>{const s=session.scenes[field('list').selectedIndex]; video.currentTime=s.start;select(s);};
  field('file').onchange=async e=>{
    const f=e.target.files[0], s=current;
    if(!f) return;
    const image=await createImageBitmap(f);
    if(s===current) baseFrom(image,0,0,image.width,image.height);
    image.close(); e.target.value='';
  };
  for(const k of fields) field(k).oninput=e=>{
    const el=e.target;
    if(!current || el.validity.badInput || el.validity.rangeUnderflow || el.validity.rangeOverflow || (el.type==='number'&&!el.value)) return;
    const v=el.type==='number'?+el.value:el.value;
    if((k==='start'&&v>=current.end)||(k==='end'&&(v<=current.start||v>video.duration+.001))) return status('请检查起止时间');
    current[k]=v;
    if(k==='paper') current.base='';
    if(k==='start'||k==='end') changed();
    else paint(current);
  };
  async function action(name) {
    if(ai.busy()) return;
    const s=current, t=time(), doc=session;
    if(name==='close'){ box.hidden=true; if(mount) mount.hidden=true; syncOpenBtn(); sampling=false; draw(); return save(doc); }
    if(name==='save') { await save(doc); status('已保存'); return; }
    if(name==='undo') { undo(); return; }
    if(name==='redo') { redo(); return; }
    if(name==='add'){
      video.pause();
      pushHistory();
      const start=Math.min(t,Math.max(0,video.duration-.05));
      const q=[[.32,.36],[.68,.36],[.68,.60],[.32,.60]];
      const item={start,end:Math.min(video.duration,start+4),text:'场景翻译',font:'Microsoft YaHei',size:Math.max(18,Math.round(video.videoHeight/24)),
        ink:'#18120a',paper:'#b8945f',spacing:1.2,align:'center',keys:[{t:start,q}]};
      resize(item,q);
      textures.set(item,make('img',layer,'scene-image'));
      doc.scenes.push(item);
      select(item); paint(item);
      return;
    }
    if(!s) return;
    if(name==='dup'){
      pushHistory();
      const copy=JSON.parse(JSON.stringify(s));
      const dur=Math.max(0.5,s.end-s.start);
      copy.start=Math.min(video.duration-0.1,s.end);
      copy.end=Math.min(video.duration,copy.start+dur);
      copy.keys=(copy.keys||[]).map(k=>({...k,t:copy.start+(k.t-s.start)}));
      const img=make('img',layer,'scene-image');
      if(copy.texture) img.src=copy.texture;
      textures.set(copy,img);
      doc.scenes.push(copy);
      video.currentTime=copy.start;
      select(copy); changed(); return;
    }
    if(name==='remove'){
      if(!confirm('删除当前场景翻译？')) return;
      pushHistory();
      textures.get(s).remove(); textures.delete(s);
      doc.scenes.splice(doc.scenes.indexOf(s),1);
      select(doc.scenes[0]); changed(); return;
    }
    if(name==='in'&&t<s.end) { pushHistory(); s.start=t; }
    if(name==='out'&&t>s.start) { pushHistory(); s.end=t; }
    if(name==='in'||name==='out'){select(s);changed();return;}
    if(name==='image') return field('file').click();
    if(name==='prev'||name==='next'||name==='lost'){
      const at=name==='lost'?s.lost?.find(x=>x>t+.001)??s.lost?.[0]:
        name==='prev'?s.keys.findLast(k=>k.t<t-KEY_TOLERANCE)?.t:s.keys.find(k=>k.t>t+KEY_TOLERANCE)?.t;
      if(at!=null){video.pause();video.currentTime=at;}
      return;
    }
    if(t<s.start||t>=s.end) {video.currentTime=s.start; return status('已跳到场景起点，请重试');}
    video.pause();
    if(name==='sample'){sampling=!sampling; draw(); return status(sampling?'在画面拖选干净纹理':'已取消采样');}
    const q=atTime(s.keys,t);
    if(name==='key') { pushHistory(); insertKey(s,t,q); }
    if(name==='drop'&&s.keys.length>1){
      const i=s.keys.findIndex(k=>Math.abs(k.t-t)<=KEY_TOLERANCE);
      if(i>=0){ pushHistory(); s.keys.splice(i,1); }
    }
    if(name==='reset'){
      pushHistory();
      s.keys=s.keys.filter(k=>!k.auto);
      if(!s.keys.length) insertKey(s,t,q);
      s.lost=[];
    }
    if(name==='track'){
      if(controller) return controller.abort();
      sampling=false;
      const ctl=controller=new AbortController();
      const track=box.querySelector('[data-do=track]');
      for(const el of box.querySelectorAll('input,select,textarea,button')) el.disabled=el!==track;
      track.textContent='取消跟踪'; status('正在双向跟踪…'); draw();
      try {
        const manual=s.keys.filter(k=>!k.auto);
        const start=Math.max(s.start,manual.findLast(k=>k.t<t-.001)?.t??s.start);
        const end=Math.min(s.end,manual.find(k=>k.t>t+.001)?.t??s.end);
        const r=await request(url(doc.id)+'/track',{start,end,at:t,q},ctl.signal);
        if(doc!==session) return;
        s.keys=s.keys.filter(k=>!k.auto||k.t<start||k.t>=end);
        insertKey(s,t,q);
        const auto=r.keys.filter(k=>!s.keys.some(m=>Math.abs(m.t-k.t)<.0005));
        s.keys.push(...auto); s.keys.sort((a,b)=>a.t-b.t);
        s.lost=[...(s.lost||[]).filter(v=>v<start||v>=end),...r.lost].sort((a,b)=>a-b);
      } finally {
        controller=null;
        for(const el of box.querySelectorAll('input,select,textarea,button')) el.disabled=false;
        track.textContent='双向跟踪'; draw();
      }
    }
    changed();
  }
  box.onclick=e=>{
    const name=e.target.dataset.do;
    if(name) action(name).catch(e=>status(e.name==='AbortError'?'已取消跟踪':e.message));
  };
  box.onkeydown=e=>{
    // 只在文本输入控件中拦截空格/方向键，确保调框时仍可用空格播停与方向键逐帧
    const tag=e.target?.tagName;
    if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT') e.stopPropagation();
    if((e.ctrlKey||e.metaKey)&&!e.altKey&&e.key.toLowerCase()==='z'&&tag!=='INPUT'&&tag!=='TEXTAREA'){
      e.preventDefault();
      if(e.shiftKey) redo(); else undo();
    } else if((e.ctrlKey||e.metaKey)&&!e.altKey&&e.key.toLowerCase()==='y'&&tag!=='INPUT'&&tag!=='TEXTAREA'){
      e.preventDefault(); redo();
    }
  };
  window.__sfScenes={
    list:()=>session?.scenes||[],
    getCurrent:()=>current,
    open:async ()=>{ await load(); if(session?.id && !session.error && video.videoWidth) select(current); },
    add:async ()=>{ await load(); if(session?.id && !session.error && video.videoWidth) return action('add'); },
    selectByIndex:(idx, seek=true)=>{
      const s=session?.scenes?.[idx]; if(!s) return;
      if(seek && (time()<s.start || time()>=s.end)) video.currentTime=s.start;
      select(s);
    },
    retimeByIndex:(idx, start, end, done=true)=>{
      const s=session?.scenes?.[idx]; if(!s) return;
      if(done) pushHistory();
      s.start=Math.max(0,start); s.end=Math.max(s.start+0.1,end);
      if(current===s){ field('start').value=s.start.toFixed(2); field('end').value=s.end.toFixed(2); }
      if(done) changed(); else draw();
    },
    addAt:async (startSec, endSec)=>{
      await load();
      if(!session?.id || session.error || !video.videoWidth || !Number.isFinite(video.duration)) return -1;
      video.pause();
      pushHistory();
      const s0=Math.max(0,Math.min(Number(startSec)||0,Math.max(0,video.duration-0.1)));
      const s1=Math.max(s0+0.1,Math.min(Number(endSec)||(s0+3),video.duration));
      const q=[[.32,.36],[.68,.36],[.68,.60],[.32,.60]];
      const item={start:s0,end:s1,text:'场景翻译',font:'Microsoft YaHei',size:Math.max(18,Math.round(video.videoHeight/24)),
        ink:'#18120a',paper:'#b8945f',spacing:1.2,align:'center',keys:[{t:s0,q}]};
      resize(item,q);
      textures.set(item,make('img',layer,'scene-image'));
      session.scenes.push(item);
      const idx=session.scenes.length-1;
      video.currentTime=s0;
      select(item); paint(item);
      return idx;
    },
    deleteByIndex:(idx)=>{
      const s=session?.scenes?.[idx]; if(!s) return;
      current=s; void action('remove');
    },
    deleteMany:(indices)=>{
      if(!session || !Array.isArray(indices) || !indices.length) return 0;
      const toDrop=new Set(indices.map(i=>session.scenes[i]).filter(Boolean));
      if(!toDrop.size) return 0;
      pushHistory();
      for(const s of toDrop){
        textures.get(s)?.remove();
        textures.delete(s);
      }
      session.scenes=session.scenes.filter(s=>!toDrop.has(s));
      if(toDrop.has(current)) select(session.scenes[0] || null);
      changed();
      return toDrop.size;
    },
    getBox:()=>box,
    hideBox:()=>{
      box.hidden=true;
      if(mount) mount.hidden=true;
      if(box.parentElement!==(mount||document.body)) (mount||document.body).append(box);
      syncOpenBtn();
      sampling=false;
      draw();
    },
    dockTo:(targetEl)=>{
      if(targetEl){
        targetEl.append(box);
        if(mount) mount.hidden=true;
      } else {
        (mount||document.body).append(box);
      }
    },
    setTimelineMode:(isOverlay)=>{ overlayMode=!!isOverlay; if(session) timeline(); },
    undo, redo,
    onChange:null,
  };
  if(button) button.onclick=async ()=>{
    if(!box.hidden){
      box.hidden=true;
      if(mount) mount.hidden=true;
      syncOpenBtn();
      sampling=false; draw();
      if(session?.dirty) void save(session).catch(()=>{});
      return;
    }
    await load();
    if(!session?.id||!video.videoWidth||!Number.isFinite(video.duration)) return alert('请先打开已关联视频的项目');
    if(session.error) return alert(session.error);
    video.pause();
    select(current);
    if(!current) status('点击新增后框选文字');
  };
  const check=()=>{ if(session?.id!==project()) void load(); };
  video.addEventListener('loadedmetadata',()=>{check();timelineIfReady();});
  function timelineIfReady(){if(session){timeline();draw();}}
  video.addEventListener('durationchange',timelineIfReady);
  for(const ev of ['seeked','timeupdate','pause']) video.addEventListener(ev,()=>draw());
  new ResizeObserver(()=>draw()).observe(video);
  function tick(_,frame){
    if(textures.size) draw(frame.mediaTime);
    video.requestVideoFrameCallback(tick);
  }
  video.requestVideoFrameCallback?.(tick);
  window.addEventListener('hashchange',()=>{
    box.hidden=handles.hidden=true;
    if(mount) mount.hidden=true;
    syncOpenBtn();
    sampling=false; drag=null;
    if(session?.dirty) void save(session).catch(()=>{});
    check();
  });
  setInterval(check,600);
  check();
}
