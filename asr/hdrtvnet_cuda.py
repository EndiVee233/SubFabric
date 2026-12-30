"""CUDA paths for the two SHA-pinned HDRTVNet++ dynamic graphs."""
import ctypes as ct
import os
import sys
from collections import Counter
from pathlib import Path

import onnx
from onnx import numpy_helper as nh
import torch
import torch.nn.functional as F


def arr(init, device, dtype):
    return torch.tensor(nh.to_array(init).copy(), device=device, dtype=dtype)


def hwc(x):
    return x[0].permute(1, 2, 0)


def chw(x):
    return x.permute(2, 0, 1).unsqueeze(0)


class Global:
    """Share the frame descriptor across all stripes or LUT entries."""

    def __init__(self, graph):
        self.device = 'cuda'
        # Both versions have the same AGCM layout but different trained weights.
        names = {k for node in graph.node[:57] for k in node.input}
        weights = {i.name.removeprefix("model.").removeprefix("AGCM."):
                   arr(i, self.device, torch.float32)
                   for i in graph.initializer if i.name in names}
        self.grid = {}
        self.masks = {}
        self.conv = []
        self.q = []
        for i in range(0, 21, 4):
            k=f'classifier.model.{i}.'
            self.conv.append((weights[k+'weight'].view(weights[k+'weight'].shape[0],-1), weights[k+'bias']))
            if i<16:
                k=f'classifier.model.{i+3}.'
                self.q.append((weights[k+'weight'],weights[k+'bias']))
        self.cond=(torch.cat([weights['cond_'+k+'_'+v+'.weight'] for v in ('first','HR','last') for k in ('scale','shift')]),
                   torch.cat([weights['cond_'+k+'_'+v+'.bias'] for v in ('first','HR','last') for k in ('scale','shift')]))
        self.params=[(weights[k+'.weight'].flatten(1),weights[k+'.bias']) for k in ['conv_first','HRconv','conv_last']]

    def describe(self, x):
        # Pooling commutes with a 1x1 affine map except for zero-padded border bias.
        x=x.float()
        for i,(w,b) in enumerate(self.conv[:5]):
            h,ww=x.shape[:2]
            mask=self.masks.get((h,ww))
            if mask is None:
                mask=hwc(F.avg_pool2d(x.new_ones((1,1,h,ww)),3,2,1))-1
                self.masks[h,ww]=mask
            x=hwc(F.avg_pool2d(chw(x),3,2,1))
            x=F.linear(x,w,b)
            # Only the border needs a bias correction. Correct corners once.
            x[0].addcmul_(mask[0],b)
            if h % 2:
                x[-1].addcmul_(mask[-1], b)
            stop=-1 if h%2 else None
            x[1:stop,0].addcmul_(mask[1:stop,0],b)
            if ww % 2:
                x[1:stop, -1].addcmul_(mask[1:stop, -1], b)
            x=F.leaky_relu(x,negative_slope=0.2,inplace=True)
            if i<4:
                gain,bias=self.q[i]
                # use a separate variance per channel, never across tiles
                x=hwc(F.instance_norm(chw(x),weight=gain,bias=bias,eps=1e-5)).contiguous()
        w,b=self.conv[-1]
        z=F.linear(x,w,b).mean((0,1))
        return F.linear(z,self.cond[0],self.cond[1])

    def fold(self,z,dtype=torch.float32):
        scales=z.split([64,64,64,64,3,3])
        layers=[]
        for i,(w,b) in enumerate(self.params):
            k=scales[2*i]+1
            layers.append(((w*k[:,None]).to(dtype),(b*k+scales[2*i+1]).to(dtype)))
        return layers

    def apply(self,x,layers):
        shape=x.shape
        x=x.reshape(-1,3).to(layers[0][0].dtype)
        for w,b in layers[:-1]:
            # Fused bias + GEMM + ReLU when supported by this torch build.
            if hasattr(torch, '_addmm_activation'):
                x = torch._addmm_activation(b, x, w.t())
            else:
                x = F.linear(x, w, b).relu_()
        return F.linear(x,*layers[-1]).view(shape)

    def grid_in(self,edge):
        if edge not in self.grid:
            u=torch.linspace(0,1,edge,device=self.device)
            self.grid[edge]=torch.stack(torch.meshgrid(u,u,u,indexing='ij'),-1)
        return self.grid[edge]

    def lut(self,z,edge):
        return self.apply(self.grid_in(edge),self.fold(z)).contiguous()

    def map_stripes(self,x,z,dtype=torch.float16,rows=360):
        layers=self.fold(z,dtype)
        out=torch.empty_like(x,dtype=dtype)
        for i in range(0,len(x),rows):
            out[i:i+rows].copy_(self.apply(x[i:i+rows],layers))
        return out

class Local:
    """Execute the actual local enhancement subgraph, releasing activations at last use."""

    def __init__(self, graph):
        self.dtype = torch.float16
        nodes = graph.node[57:]
        names = {key for node in nodes for key in node.input}
        ws = {i.name: arr(i, 'cuda', self.dtype) for i in graph.initializer if i.name in names}
        self.ins = graph.node[56].output[0]
        self.out = graph.output[0].name
        self.ops = []
        used = Counter(x for n in nodes for x in n.input)
        for node in nodes:
            op = node.op_type
            if op == 'Constant':
                ws[node.output[0]] = float(nh.to_array(node.attribute[0].t))
                continue
            attrs = {a.name: onnx.helper.get_attribute_value(a) for a in node.attribute}
            keys = [k for k in node.input if k not in ws]
            params = [ws[k] for k in node.input if k in ws]
            drop = []
            for key in keys:
                used[key] -= 1
                if not used[key]:
                    drop.append(key)
            if op == 'Conv':
                w, b = params
                if attrs['group'] != 1 or attrs['dilations'] != [1, 1]:
                    raise ValueError('Unsupported LE convolution')
                params = (w.contiguous(memory_format=torch.channels_last), b,
                          attrs['strides'][0], attrs['pads'][0])
            elif op == 'DepthToSpace':
                if attrs['mode'] != b'CRD' or attrs['blocksize'] != 2:
                    raise ValueError('Unsupported LE upsampling')
            elif op == 'LeakyRelu':
                params = [attrs['alpha']]
            elif op not in ('Mul', 'Add', 'Relu'):
                raise ValueError(f'Unsupported LE operation: {op}')
            self.ops.append((op, node.output[0], keys, params, drop))

    def run(self, x):
        values = {self.ins: chw(x.to(self.dtype).contiguous())}
        for op, target, keys, params, drop in self.ops:
            first = values[keys[0]]
            if op == 'Conv':
                values[target] = F.conv2d(first, *params)
            elif op == 'Add':
                values[target] = first + (params[0] if params else values[keys[1]])
            elif op == 'Mul':
                values[target] = first * (params[0] if params else values[keys[1]])
            elif op == 'Relu':
                values[target] = F.relu(first, inplace=keys[0] in drop)
            elif op == 'LeakyRelu':
                values[target] = F.leaky_relu(first, params[0], inplace=keys[0] in drop)
            elif op == 'DepthToSpace':
                values[target] = F.pixel_shuffle(first, 2)
            for key in drop:
                del values[key]
            del first
        return hwc(values[self.out]).contiguous()

    def stripes(self, x, rows, halo):
        # Keep the downsampling phase aligned, discarding the overlap after LE.
        h, w, _ = x.shape
        assert rows % 8 == halo % 8 == h % 8 == w % 8 == 0
        out = torch.empty_like(x, dtype=self.dtype)
        for y in range(0, h, rows):
            start = max(y - halo, 0)
            stop = min(y + rows + halo, h)
            chunk = self.run(x[start:stop])
            offset = y - start
            out[y:y+rows].copy_(chunk[offset:offset+min(rows, h-y)])
            del chunk
        return out


# Fuse tetrahedral interpolation into one kernel when the Windows torch wheel
# includes NVRTC. No PTX files or user-writable kernel caches are loaded.
_LOOKUP = b'''__device__ float sat(float v){return fminf(1.f,fmaxf(0.f,v));}
__device__ void order(float &x,float &y,int &d,int &e){
    if(x<y){float a=x;x=y;y=a;int h=d;d=e;e=h;}
}
extern "C" __global__ void lookup(const float3 *img,const float3 *__restrict__ lut,float3 *out,int n,int s) {
    int i=blockIdx.x*blockDim.x+threadIdx.x;
    if(i>=n)return;
    float3 x=img[i];float r=sat(x.x)*(s-1),g=sat(x.y)*(s-1),b=sat(x.z)*(s-1);
    int u=min((int)r,s-2),v=min((int)g,s-2),w=min((int)b,s-2);
    int p=s*s*u+s*v+w;
    float fr=r-u,fg=g-v,fb=b-w;
    {
        int dx=s*s,dy=s,dz=1;
        order(fr,fg,dx,dy);order(fg,fb,dy,dz);order(fr,fg,dx,dy);
        float3 a=lut[p], y=lut[p+dx], z=lut[p+dx+dy], e=lut[p+dx+dy+dz];
        out[i]=make_float3(a.x+(y.x-a.x)*fr+(z.x-y.x)*fg+(e.x-z.x)*fb,
                           a.y+(y.y-a.y)*fr+(z.y-y.y)*fg+(e.y-z.y)*fb,
                           a.z+(y.z-a.z)*fr+(z.z-y.z)*fg+(e.z-z.z)*fb);
    }
}
'''


def checked(status):
    if status:
        raise RuntimeError(f'CUDA lookup status {status}')


class Lookup:

    def __init__(self):
        lib = Path(torch.__file__).parent / 'lib'
        nv = ct.CDLL(str(lib / 'nvrtc64_120_0.dll'))
        program = ct.c_void_p()
        checked(nv.nvrtcCreateProgram(ct.byref(program), _LOOKUP, b'hdr.cu', 0, None, None))
        try:
            major, minor = torch.cuda.get_device_capability()
            target = min(major * 10 + minor, 89)
            flags = (ct.c_char_p * 1)(f'--gpu-architecture=compute_{target}'.encode())
            checked(nv.nvrtcCompileProgram(program, 1, flags))
            size = ct.c_size_t()
            checked(nv.nvrtcGetPTXSize(program, ct.byref(size)))
            ptx = ct.create_string_buffer(size.value)
            checked(nv.nvrtcGetPTX(program, ptx))
        finally:
            nv.nvrtcDestroyProgram(ct.byref(program))
        self.driver = ct.WinDLL('nvcuda.dll')
        self.module = ct.c_void_p()
        self.func = ct.c_void_p()
        checked(self.driver.cuModuleLoadData(ct.byref(self.module), ptx))
        checked(self.driver.cuModuleGetFunction(ct.byref(self.func), self.module, b'lookup'))

    def __call__(self, rgb, table):
        out = torch.empty_like(rgb)
        count = rgb.numel() // 3
        params = [ct.c_void_p(t.data_ptr()) for t in (rgb, table, out)]
        params.extend((ct.c_int(count), ct.c_int(table.shape[0])))
        args = (ct.c_void_p * len(params))(*(ct.addressof(p) for p in params))
        stream = ct.c_void_p(torch.cuda.current_stream().cuda_stream)
        checked(self.driver.cuLaunchKernel(self.func, (count + 255) // 256, 1, 1,
                                           256, 1, 1, 0, stream, args, None))
        return out


def tetrahedral(rgb, table):
    # The LUT axes are R,G,B. Sort fractions to find the enclosing tetrahedron.
    edge = table.shape[0]
    lut = table.view(-1, 3)
    steps = torch.tensor([edge * edge, edge, 1], device=rgb.device)
    out = torch.empty_like(rgb)
    rows = max(1, 262144 // rgb.shape[1])
    for y in range(0, len(rgb), rows):
        pos = rgb[y:y+rows] * (edge - 1)
        base = pos.long().clamp_max_(edge - 2)
        frac, order = (pos - base).sort(dim=-1, descending=True)
        idx = (base * steps).sum(-1)
        prev = lut[idx]
        value = prev.clone()
        for i in range(3):
            idx.add_(steps[order[..., i]])
            cur = lut[idx]
            value.addcmul_(cur - prev, frac[..., i:i+1])
            prev = cur
        out[y:y+rows].copy_(value)
    return out


class CudaMapper:

    def __init__(self, path, mode, height, width):
        if not torch.cuda.is_available():
            raise RuntimeError('HDRTVNet++ requires CUDA-enabled PyTorch')
        graph = onnx.load(path, load_external_data=False).graph
        if len(graph.node) < 57 or graph.node[31].input[0] != 'sdr':
            raise ValueError('Unsupported HDRTVNet++ graph')
        self.global_net = Global(graph)
        self.local = Local(graph) if len(graph.node) > 57 else None
        self.mode = mode
        self.lookup = tetrahedral
        if mode != 'stripe' and os.name == 'nt':
            try:
                self.lookup = Lookup()
            except (OSError, RuntimeError, AttributeError) as exc:
                print(f'NVRTC unavailable, using Torch interpolation: {exc}', file=sys.stderr)
        # Instance normalization needs more than one spatial sample.
        padded_h = max(32, (height + 7) // 8 * 8)
        padded_w = max(32, (width + 7) // 8 * 8)
        self.rgb = torch.empty((padded_h, padded_w, 3), device='cuda')
        self.frame = torch.empty((3, height, width), dtype=torch.uint16, device='cuda')

    @torch.inference_mode()
    def process(self, planes):
        frame = self.frame
        frame.copy_(torch.from_numpy(planes))
        _, h, w = frame.shape
        x = self.rgb
        for i, src in enumerate((2, 0, 1)):
            x[:h, :w, i].copy_(frame[src])
        x[:h, :w].div_(65535.)
        if x.shape[1] > w:
            x[:h, w:] = x[:h, w-1:w]
        if len(x) > h:
            x[h:] = x[h-1:h]
        net = self.global_net
        if self.mode == 'stripe':
            # One global decision per frame. Keep each stripe near 720 UHD rows.
            rows = max(8, min(720, 720 * 3840 // x.shape[1]) // 8 * 8)
            mapped = net.map_stripes(x, net.describe(x), rows=rows)
        else:
            sample = x
            if self.mode == 'lut-fast' and min(x.shape[:2]) >= 128:
                sample = hwc(F.avg_pool2d(chw(x), 4, 4)).contiguous()
            table = net.lut(net.describe(sample), 65)
            mapped = self.lookup(x, table)
        if self.local:
            rows = max(8, min(1080, 1080 * 3840 // x.shape[1]) // 8 * 8)
            mapped = self.local.stripes(mapped, rows, 120)
        result = mapped[:h, :w].float()
        # Reduce before checking finiteness to avoid a full RGB boolean mask.
        if not torch.isfinite(torch.stack(torch.aminmax(result))).all():
            raise ValueError('Invalid CUDA output')
        result.clamp_(0, 1).mul_(65535.).add_(0.5)
        for i, src in enumerate((1, 2, 0)):
            frame[i].copy_(result[..., src])
        torch.from_numpy(planes).copy_(frame)
