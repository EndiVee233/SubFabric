// Unit square -> normalized quadrilateral. CSS uses column-major matrices.
export function projection([[x,y],[u,v],[a,b],[c,d]], w, h) {
  const det = (u-a)*(d-b)-(c-a)*(v-b);
  const dx=x-u+a-c, dy=y-v+b-d;
  const g=(dx*(d-b)-dy*(c-a))/det, k=((u-a)*dy-(v-b)*dx)/det;
  return 'matrix3d('+[u-x+g*u,(v-y+g*v)*h/w,0,g/w,
    (c-x+k*c)*w/h,d-y+k*d,0,k/h,0,0,1,0,x*w,y*h,0,1].join(',')+')';
}
export function atTime(keys, t) {
  let lo=0, hi=keys.length;
  while(lo<hi) {
    const m=(lo+hi)>>1;
    if(keys[m].t<t) lo=m+1;
    else hi=m;
  }
  if(!lo || lo===keys.length) return keys[lo ? lo-1 : 0].q;
  const a=keys[lo-1], b=keys[lo], r=(t-a.t)/(b.t-a.t);
  return a.q.map((p,i)=>p.map((x,j)=>x+(b.q[i][j]-x)*r));
}
export const KEY_TOLERANCE = 0.04;
export function insertKey(s,t,q) {
  s.keys=s.keys.filter(k=>Math.abs(k.t-t)>KEY_TOLERANCE);
  s.keys.push({t,q});
  s.keys.sort((a,b)=>a.t-b.t);
}
export function convex(q) {
  return q.every(([x,y],i)=>{
    const [u,v]=q[(i+1)%4], [a,b]=q[(i+2)%4];
    return (u-x)*(b-y)-(v-y)*(a-x)>1e-6;
  });
}
function wrapCanvasParagraph(ctx, paragraph, maxW) {
  if (!paragraph) return [''];
  const tokens = paragraph.match(/[A-Za-z0-9_'\[\]-]+|\s+|./g) || [];
  const rows = [];
  let row = '';
  for (const tok of tokens) {
    if (row && ctx.measureText(row + tok).width > maxW) {
      if (/^\s+$/.test(tok)) { rows.push(row.trimEnd()); row = ''; continue; }
      rows.push(row.trimEnd()); row = '';
    }
    if (!row && ctx.measureText(tok).width > maxW && !/^\s+$/.test(tok)) {
      let part = '';
      for (const ch of tok) {
        if (part && ctx.measureText(part + ch).width > maxW) { rows.push(part); part = ''; }
        part += ch;
      }
      row = part;
    } else {
      row += tok;
    }
  }
  if (row) rows.push(row.trimEnd());
  return rows.length ? rows : [''];
}

export function layout(ctx,s) {
  const {width:w,height:h}=ctx.canvas;
  const fontName = s.font.replace(/["\\]/g,'');
  ctx.fillStyle=s.ink;
  ctx.textBaseline='top';
  ctx.textAlign=s.align;
  let size = Math.max(8, Number(s.size) || 24);
  let lines = [], pad = 0, gap = 0;
  // 若溢出则自动缩字号，避免英文被劈断或中文出界
  while (size >= 8) {
    ctx.font = size + 'px "' + fontName + '", sans-serif';
    pad = Math.round(size * 0.25);
    gap = Math.round(size * s.spacing);
    lines = [];
    for (const paragraph of String(s.text || '').split('\n')) {
      lines.push(...wrapCanvasParagraph(ctx, paragraph, Math.max(8, w - pad * 2)));
    }
    const fitsH = (lines.length - 1) * gap + size + pad <= h;
    const fitsW = lines.every(l => ctx.measureText(l).width <= Math.max(8, w - pad * 2));
    if (fitsH && fitsW) break;
    size -= Math.max(1, Math.round(size * 0.08));
  }
  let y=s.align==='center'?Math.max(0,(h-((lines.length-1)*gap+size))/2):pad;
  for(const line of lines){
    ctx.fillText(line,s.align==='center'?w/2:pad,y);
    y+=gap;
  }
  return (lines.length-1)*gap+size>h || lines.some(l=>ctx.measureText(l).width>w-pad*2);
}
