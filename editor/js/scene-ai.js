import {atTime} from './scene-plane.js';

async function runJob(path, data, signal, update) {
  const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(data), signal});
  if(!response.ok) throw Error((await response.json()).error || '场景任务失败');
  const reader=response.body.getReader(), decoder=new TextDecoder();
  let pending='', result;
  while(true){
    const {done,value}=await reader.read();
    if(done) break;
    pending+=decoder.decode(value,{stream:true});
    let end;
    while((end=pending.indexOf('\n'))>=0){
      const event=JSON.parse(pending.slice(0,end));
      pending=pending.slice(end+1);
      if(event.error) throw Error(event.error);
      if(event.result) result=event.result;
      else update(Math.round(100*event.progress));
    }
  }
  if(!result) throw Error('场景任务中断');
  return result;
}

export function mountSceneAI({box,layer,video,region,session,current,url,apply,busy,draw}){
  const panel=document.createElement('details');
  panel.className='scene-ai';
  panel.innerHTML=`
    <summary>画面识字与 AI 擦除</summary>
    <section>
      <select aria-label="识别时间范围" name="scope">
        <option value="selection">时间轴选区</option><option value="all">全片</option>
      </select>
      <select aria-label="画面范围" name="area">
        <option value="full">整个画面</option><option value="box">当前框内</option>
      </select>
    </section>
    <section>
      <select aria-label="扫描间隔" name="step">
        <option value="0.25">每 0.25 秒</option><option value="0.5" selected>每 0.5 秒</option>
        <option value="1">每 1 秒</option><option value="2">每 2 秒</option>
      </select>
      <button type="button" data-ai="scan">识别文字</button>
      <button type="button" data-ai="cancel" hidden>取消</button>
    </section>
    <progress max="100" hidden></progress>
    <small aria-live="polite"></small>
    <article hidden>
      <section><input name="filter" placeholder="筛选原文" aria-label="筛选原文">
        <button type="button" data-ai="all">全选</button>
        <button type="button" data-ai="none">清空勾选</button></section>
      <ol></ol>
      <section><button type="button" data-ai="prev">上页</button><output></output>
        <button type="button" data-ai="next">下页</button></section>
      <section><button type="button" data-ai="erase">擦除勾选项</button>
        <button type="button" data-ai="export">保存识别文本</button></section>
    </article>
    <button type="button" data-ai="single">AI 擦除当前框原文</button>
    <small>用参考帧修复底图并跟随四角。识别间隔影响定位精度，动态背景请分段检查。</small>
    <small class="scene-source"></small>`;
  box.querySelector('fieldset').before(panel);
  const el=s=>panel.querySelector(s), field=n=>el('[name="'+n+'"]');
  const note=msg=>{el('small').textContent=msg;};
  const marker=document.createElement('span');
  marker.className='scene-ai-marker';
  marker.hidden=true;
  layer.after(marker);
  let controller=null, rows=[], selected=new Set(), page=0, focus=null;
  const size=15;
  const filtered=()=>rows.filter(row=>row.sourceText.toLowerCase().includes(field('filter').value.trim().toLowerCase()));
  function mark(){
    const t=video.currentTime;
    marker.hidden=!focus||box.hidden||!panel.open||t<focus.start||t>=focus.end;
    if(marker.hidden) return;
    for(const key of ['left','top','width','height']) marker.style[key]=layer.style[key];
    marker.style.clipPath='polygon('+atTime(focus.keys,t).map(([x,y])=>x*100+'% '+y*100+'%').join(',')+')';
  }
  function list(){
    const visible=filtered(), pages=Math.max(1,Math.ceil(visible.length/size));
    page=Math.max(0,Math.min(page,pages-1));
    el('article').hidden=!rows.length;
    el('ol').replaceChildren();
    const count=()=>{el('output').textContent=(page+1)+' / '+pages+' · 已选 '+selected.size;};
    for(const row of visible.slice(page*size,page*size+size)){
      const li=document.createElement('li'),check=document.createElement('input'),jump=document.createElement('button');
      check.type='checkbox';
      check.checked=selected.has(row);
      check.setAttribute('aria-label',row.sourceText);
      check.onchange=()=>{if(check.checked) selected.add(row);else selected.delete(row);count();};
      jump.type='button';
      jump.title=row.sourceText;
      jump.textContent=row.start.toFixed(2)+'–'+row.end.toFixed(2)+'s · '+row.sourceText;
      jump.onclick=()=>{video.pause();focus=row;video.currentTime=row.at;mark();};
      li.append(check,jump);
      el('ol').append(li);
    }
    count();
  }
  function lock(on){
    draw();
    el('progress').hidden=!on;
    el('[data-ai=cancel]').hidden=!on;
    for(const item of box.querySelectorAll('button,input,select,textarea')){
      if(item.dataset.ai==='cancel') continue;
      if(on && !item.disabled){item.disabled=true;item.dataset.aiLocked='1';}
      else if(!on && item.dataset.aiLocked){item.disabled=false;delete item.dataset.aiLocked;}
    }
  }
  async function execute(kind){
    if(kind==='cancel'){controller?.abort();return;}
    if(controller||busy()) return;
    if(kind==='next'||kind==='prev'){page+=kind==='next'?1:-1;list();return;}
    if(kind==='all'||kind==='none'){
      if(kind==='all') filtered().forEach(r=>selected.add(r));
      else selected.clear();
      list();return;
    }
    if(kind==='export'){
      const lines=[...(selected.size?selected:filtered())].sort((a,b)=>a.start-b.start)
        .map(r=>[r.start,r.end,r.sourceText.replace(/[\t\r\n]/g,' ')].join('\t'));
      const a=document.createElement('a');
      a.download='scene-ocr.txt';
      a.href=URL.createObjectURL(new Blob(['\uFEFF'+lines.join('\r\n')],{type:'text/plain;charset=utf-8'}));
      a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);return;
    }
    const doc=session(), scene=current(), t=video.currentTime;
    if(!doc?.id||!video.videoWidth) throw Error('请先关联本地视频');
    video.pause();focus=null;mark();
    const scan=kind==='scan', single=kind==='single';
    const items=single?[scene]:rows.filter(r=>selected.has(r));
    let params;
    if(scan){
      const span=field('scope').value==='all'?{start:0,end:video.duration}:region();
      if(!span||!(span.end>span.start)) throw Error('请先在时间轴框选区间，或选择全片');
      let area=[0,0,1,1];
      if(field('area').value==='box'){
        if(!scene) throw Error('请先新增场景并框选识别范围');
        const q=atTime(scene.keys,t), x=q.map(p=>p[0]), y=q.map(p=>p[1]);
        area=[Math.min(...x),Math.min(...y),Math.max(...x),Math.max(...y)];
      }
      params={start:Math.max(0,span.start),end:Math.min(video.duration,span.end),step:+field('step').value,region:area};
    }else{
      if(single&&(!scene||t<scene.start||t>=scene.end)) throw Error('请定位到当前场景内的清晰帧');
      if(!items.length) throw Error('请先勾选要擦除的文字');
      if(!single&&items.length+doc.scenes.length>100) throw Error('场景总数上限为 100，请缩小选择');
      params={targets:items.map(s=>{const at=single?t:s.at;return {at,q:atTime(s.keys,at)};})};
    }
    const ctl=controller=new AbortController();
    lock(true);
    el('progress').value=0;
    const title=scan?'正在识别':'正在修复';
    note(title+'…');
    try{
      const result=await runJob(url(doc.id)+(scan?'/scan':'/erase'),params,ctl.signal,p=>{
        el('progress').value=p;note(title+' '+p+'%');
      });
      if(ctl.signal.aborted||doc!==session()) return;
      if(scan){
        rows=result.items;selected.clear();page=0;field('filter').value='';list();
        note(result.start.toFixed(2)+'–'+result.end.toFixed(2)+'s · 识别到 '+rows.length+' 条，点击原文定位');
      }else{
        await apply(doc,items,result.images,single);
        if(!single) {selected.clear();list();}
        note('已修复 '+items.length+' 处，可输入译文或保留空白');
      }
    }catch(e){
      if(doc===session()) note(ctl.signal.aborted?'已取消':e.message);
    }finally{
      if(controller===ctl){controller=null;lock(false);}
    }
  }
  field('filter').oninput=()=>{page=0;list();};
  panel.onclick=e=>{if(e.target.dataset.ai) execute(e.target.dataset.ai).catch(e=>note(e.message));};
  panel.ontoggle=mark;
  return {
    mark, busy:()=>!!controller,
    select:s=>{focus=null;mark();el('.scene-source').textContent=s?.sourceText?'原文 · '+s.sourceText:'';},
    reset(){controller?.abort();controller=null;lock(false);rows=[];selected.clear();focus=null;mark();list();note('');}
  };
}
