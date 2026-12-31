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
export function insertKey(s,t,q) {
  s.keys=s.keys.filter(k=>Math.abs(k.t-t)>.0005);
  s.keys.push({t,q});
  s.keys.sort((a,b)=>a.t-b.t);
}
export function convex(q) {
  return q.every(([x,y],i)=>{
    const [u,v]=q[(i+1)%4], [a,b]=q[(i+2)%4];
    return (u-x)*(b-y)-(v-y)*(a-x)>1e-6;
  });
}
export function layout(ctx,s) {
  ctx.font=s.size+'px "'+s.font.replace(/["\\]/g,'')+'", sans-serif';
  ctx.fillStyle=s.ink;
  ctx.textBaseline='top';
  ctx.textAlign=s.align;
  const {width:w,height:h}=ctx.canvas, pad=Math.round(s.size*.25);
  const lines=[];
  for(const paragraph of s.text.split('\n')){
    let row='';
    for(const ch of paragraph){
      if(row && ctx.measureText(row+ch).width>w-pad*2) { lines.push(row); row=''; }
      row+=ch;
    }
    lines.push(row);
  }
  const gap=Math.round(s.size*s.spacing);
  let y=s.align==='center'?Math.max(0,(h-lines.length*gap)/2):pad;
  for(const line of lines){
    ctx.fillText(line,s.align==='center'?w/2:pad,y);
    y+=gap;
  }
  return y-gap+s.size>h || lines.some(l=>ctx.measureText(l).width>w-pad*2);
}
