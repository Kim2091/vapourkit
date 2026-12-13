"""VOSR2: a one-step diffusion upscaler, as a vk_diffusion runner.

Three networks, written as plain torch modules so they can be exported to ONNX:
the Qwen-Image VAE (2D), DINOv2-L (its first 18 blocks) and the diffusion
transformer. Torch only exports them and moves tiles around; TensorRT runs them.

The structure follows github.com/cswry/VOSR and facebookresearch/dinov2, both
Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0). RMS below is our own:
the file upstream has for it is under another licence and is not used.
"""
import logging
import math
from pathlib import Path

import torch
import torch.nn as nn
import torch.nn.functional as F
from safetensors import safe_open
from safetensors.torch import load_file

from vk_diffusion import Blend, gaussian, grid, pad_picture, padded_size, ramp, seeded_noise

ABI = 1
PARTS = {'transformer': 'the main network', 'vision': 'the image reader', 'encoder': 'the picture encoder', 'decoder': 'the picture decoder'}
TILE, OVERLAP = 512, 64  # pixels; the size the model was trained at
LATENT = 8               # pixels per latent

MEAN = [-0.7571, -0.7089, -0.9113, 0.1075, -0.1745, 0.9653, -0.1517, 1.5508, 0.4134, -0.0715, 0.5517, -0.3632, -0.1922, -0.9497, 0.2503, -0.2921]
STD = [2.8184, 1.4541, 2.3275, 2.6558, 1.2196, 1.7708, 2.6052, 2.0743, 3.2687, 2.1526, 2.8652, 1.5579, 1.6382, 1.1253, 2.8251, 1.9160]


# ---------------------------------------------------------------- VAE
class ChannelNorm(nn.Module):
    def __init__(self, d):
        super().__init__(); self.scale = d ** 0.5; self.gamma = nn.Parameter(torch.ones(d, 1, 1))

    def forward(self, x):
        # The sum of squares overflows FP16, so the norm itself is always FP32.
        n = torch.linalg.vector_norm(x, dim=1, keepdim=True, dtype=torch.float32).clamp_min(1e-12)
        return (x * (self.scale / n).to(x.dtype)) * self.gamma if x.dtype != torch.float32 else x / n * self.scale * self.gamma


class Res(nn.Module):
    def __init__(self, a, b):
        super().__init__()
        self.norm1 = ChannelNorm(a); self.conv1 = nn.Conv2d(a, b, 3, padding=1)
        self.norm2 = ChannelNorm(b); self.conv2 = nn.Conv2d(b, b, 3, padding=1)
        self.conv_shortcut = nn.Conv2d(a, b, 1) if a != b else nn.Identity()

    def forward(self, x):
        h = self.conv1(F.silu(self.norm1(x)))
        return self.conv2(F.silu(self.norm2(h))) + self.conv_shortcut(x)


class SpatialAttn(nn.Module):
    def __init__(self, d):
        super().__init__(); self.norm = ChannelNorm(d); self.to_qkv = nn.Conv2d(d, d * 3, 1); self.proj = nn.Conv2d(d, d, 1)

    def forward(self, x):
        b, c, h, w = x.shape
        q, k, v = self.to_qkv(self.norm(x)).reshape(b, 3, c, h * w).transpose(2, 3).contiguous().unbind(1)
        y = attend(q[:, None], k[:, None], v[:, None]).squeeze(1)
        return self.proj(y.transpose(1, 2).reshape(b, c, h, w)) + x


class Mid(nn.Module):
    def __init__(self, d):
        super().__init__(); self.resnets = nn.ModuleList([Res(d, d), Res(d, d)]); self.attentions = nn.ModuleList([SpatialAttn(d)])

    def forward(self, x):
        return self.resnets[1](self.attentions[0](self.resnets[0](x)))


class Down(nn.Module):
    def __init__(self, d):
        super().__init__(); self.resample = nn.Sequential(nn.ZeroPad2d((0, 1, 0, 1)), nn.Conv2d(d, d, 3, stride=2))

    def forward(self, x): return self.resample(x)


class Up(nn.Module):
    def __init__(self, d):
        super().__init__(); self.resample = nn.Sequential(nn.Upsample(scale_factor=2.0, mode='nearest'), nn.Conv2d(d, d // 2, 3, padding=1))

    def forward(self, x): return self.resample(x)


class Encoder(nn.Module):
    def __init__(self):
        super().__init__()
        dims = [96, 96, 192, 384, 384]
        self.conv_in = nn.Conv2d(3, 96, 3, padding=1); blocks = []
        for i, (a, b) in enumerate(zip(dims, dims[1:])):
            blocks += [Res(a, b), Res(b, b)]
            if i != 3: blocks.append(Down(b))
        self.down_blocks = nn.ModuleList(blocks); self.mid_block = Mid(384)
        self.norm_out = ChannelNorm(384); self.conv_out = nn.Conv2d(384, 32, 3, padding=1)

    def forward(self, x):
        x = self.conv_in(x)
        for m in self.down_blocks: x = m(x)
        return self.conv_out(F.silu(self.norm_out(self.mid_block(x))))


class UpBlock(nn.Module):
    def __init__(self, a, b, up):
        super().__init__(); self.resnets = nn.ModuleList([Res(a, b), Res(b, b), Res(b, b)])
        self.upsamplers = nn.ModuleList([Up(b)]) if up else None

    def forward(self, x):
        for r in self.resnets: x = r(x)
        return self.upsamplers[0](x) if self.upsamplers is not None else x


class Decoder(nn.Module):
    def __init__(self):
        super().__init__()
        self.conv_in = nn.Conv2d(16, 384, 3, padding=1); self.mid_block = Mid(384)
        self.up_blocks = nn.ModuleList([UpBlock(384, 384, True), UpBlock(192, 384, True), UpBlock(192, 192, True), UpBlock(96, 96, False)])
        self.norm_out = ChannelNorm(96); self.conv_out = nn.Conv2d(96, 3, 3, padding=1)

    def forward(self, x):
        x = self.mid_block(self.conv_in(x))
        for m in self.up_blocks: x = m(x)
        return self.conv_out(F.silu(self.norm_out(x)))


class VAE(nn.Module):
    def __init__(self):
        super().__init__()
        self.encoder = Encoder(); self.quant_conv = nn.Conv2d(32, 32, 1); self.post_quant_conv = nn.Conv2d(16, 16, 1); self.decoder = Decoder()
        self.register_buffer('m', torch.tensor(MEAN).view(1, -1, 1, 1), persistent=False); self.register_buffer('s', torch.tensor(STD).view(1, -1, 1, 1), persistent=False)

    def encode(self, x): return (self.quant_conv(self.encoder(x))[:, :16] - self.m) / self.s
    def decode(self, z): return self.decoder(self.post_quant_conv(z * self.s + self.m)).clamp(-1, 1)


# ---------------------------------------------------------------- DINOv2-L, blocks 0..17
class DinoBlock(nn.Module):
    def __init__(self, d=1024, h=16):
        super().__init__(); self.h = h
        self.norm1 = nn.LayerNorm(d, eps=1e-6); self.qkv = nn.Linear(d, 3 * d); self.proj = nn.Linear(d, d); self.ls1 = nn.Parameter(torch.ones(d))
        self.norm2 = nn.LayerNorm(d, eps=1e-6); self.fc1 = nn.Linear(d, 4 * d); self.fc2 = nn.Linear(4 * d, d); self.ls2 = nn.Parameter(torch.ones(d))

    def forward(self, x):
        b, n, c = x.shape
        q, k, v = self.qkv(self.norm1(x)).view(b, n, 3, self.h, c // self.h).permute(2, 0, 3, 1, 4).unbind(0)
        x = x + self.proj(attend(q, k, v).transpose(1, 2).reshape(b, n, c)) * self.ls1
        return x + self.fc2(F.gelu(self.fc1(self.norm2(x)))) * self.ls2


class Dino(nn.Module):
    def __init__(self):
        super().__init__()
        self.patch = nn.Conv2d(3, 1024, 14, stride=14); self.cls = nn.Parameter(torch.zeros(1, 1, 1024)); self.pos = nn.Parameter(torch.zeros(1, 1025, 1024))
        self.blocks = nn.ModuleList([DinoBlock() for _ in range(18)])

    def load(self, path):
        sd = {}
        with safe_open(path, 'pt') as f:
            g = f.get_tensor; p = g('embeddings.position_embeddings').float()
            grid = p[:, 1:].reshape(1, 37, 37, 1024).permute(0, 3, 1, 2)
            s = (32 + 0.1) / 37
            grid = F.interpolate(grid, scale_factor=(s, s), mode='bicubic', antialias=False)
            sd['pos'] = torch.cat([p[:, :1], grid.permute(0, 2, 3, 1).reshape(1, 1024, 1024)], 1)
            sd['cls'] = g('embeddings.cls_token'); sd['patch.weight'] = g('embeddings.patch_embeddings.projection.weight'); sd['patch.bias'] = g('embeddings.patch_embeddings.projection.bias')
            for i in range(18):
                a, o = f'encoder.layer.{i}.', f'blocks.{i}.'
                for k in ('weight', 'bias'):
                    sd[o + 'qkv.' + k] = torch.cat([g(a + f'attention.attention.{n}.{k}') for n in ('query', 'key', 'value')])
                    sd[o + 'proj.' + k] = g(a + 'attention.output.dense.' + k)
                    for n, m in (('norm1', 'norm1'), ('norm2', 'norm2'), ('fc1', 'mlp.fc1'), ('fc2', 'mlp.fc2')): sd[o + n + '.' + k] = g(a + m + '.' + k)
                sd[o + 'ls1'] = g(a + 'layer_scale1.lambda1'); sd[o + 'ls2'] = g(a + 'layer_scale2.lambda1')
        self.load_state_dict(sd, strict=True); return self

    def forward(self, x):  # 448x448, ImageNet-normalised
        x = self.patch(x).flatten(2).transpose(1, 2)
        x = torch.cat([self.cls.expand(x.shape[0], -1, -1), x], 1) + self.pos
        for b in self.blocks: x = b(x)
        return x[:, 1:]


# ---------------------------------------------------------------- DiT
class RMS(nn.Module):
    def __init__(self, d): super().__init__(); self.weight = nn.Parameter(torch.ones(d))
    def forward(self, x):
        y = x.float(); return (y * torch.rsqrt(y.pow(2).mean(-1, keepdim=True) + 1e-6)).to(x.dtype) * self.weight


def rot(x, cos, sin):
    a, b = x.unflatten(-1, (-1, 2)).unbind(-1)
    return x * cos + torch.stack((-b, a), -1).flatten(-2) * sin


class SelfAttn(nn.Module):
    def __init__(self, d, h):
        super().__init__(); self.h = h; self.qkv = nn.Linear(d, 3 * d); self.q_norm = RMS(d // h); self.k_norm = RMS(d // h); self.proj = nn.Linear(d, d)

    def forward(self, x, cos, sin):
        b, n, c = x.shape
        q, k, v = self.qkv(x).view(b, n, 3, self.h, c // self.h).permute(2, 0, 3, 1, 4).unbind(0)
        y = attend(rot(self.q_norm(q), cos, sin), rot(self.k_norm(k), cos, sin), v)
        return self.proj(y.transpose(1, 2).reshape(b, n, c))


class CrossAttn(nn.Module):
    def __init__(self, d, h):
        super().__init__(); self.h = h
        self.q_linear = nn.Linear(d, d); self.k_linear = nn.Linear(d, d); self.v_linear = nn.Linear(d, d); self.proj = nn.Linear(d, d); self.q_norm = RMS(d // h); self.k_norm = RMS(d // h)

    def forward(self, x, z):
        b, n, c = x.shape; s = lambda t: t.view(b, -1, self.h, c // self.h).transpose(1, 2)
        y = attend(self.q_norm(s(self.q_linear(x))), self.k_norm(s(self.k_linear(z))), s(self.v_linear(z)))
        return self.proj(y.transpose(1, 2).reshape(b, n, c))


class SwiGLU(nn.Module):
    def __init__(self, d, h): super().__init__(); self.w12 = nn.Linear(d, 2 * h); self.w3 = nn.Linear(h, d)
    def forward(self, x): a, b = self.w12(x).chunk(2, -1); return self.w3(F.silu(a) * b)


class Block(nn.Module):
    def __init__(self, d, h):
        super().__init__()
        self.norm1 = RMS(d); self.norm2 = RMS(d); self.attn = SelfAttn(d, h); self.cross_attn = CrossAttn(d, h); self.mlp = SwiGLU(d, int(2 / 3 * 4 * d)); self.scale_shift_table = nn.Parameter(torch.zeros(6, d))

    def forward(self, x, c, z, cos, sin):
        s1, k1, g1, s2, k2, g2 = (self.scale_shift_table[None] + c).chunk(6, 1)
        x = x + g1 * self.attn(self.norm1(x) * (1 + k1) + s1, cos, sin)
        x = x + self.cross_attn(x, z)
        return x + g2 * self.mlp(self.norm2(x) * (1 + k2) + s2)


class DiT(nn.Module):
    """One-step u-prediction at t=1; the time embedding is constant and folded at load."""
    def __init__(self, d=1536, depth=36, h=24):
        super().__init__()
        self.x_embedder = nn.ModuleDict({'proj': nn.Conv2d(32, d, 2, stride=2)})
        self.layer_norm = nn.LayerNorm(1024); self.mlp_ca = nn.ModuleDict({'fc1': nn.Linear(1024, 3 * d), 'fc2': nn.Linear(3 * d, d)})
        self.blocks = nn.ModuleList([Block(d, h) for _ in range(depth)])
        self.norm_final = RMS(d); self.linear = nn.Linear(d, 64)
        self.register_buffer('c0', torch.zeros(1, 6, d)); self.register_buffer('fin', torch.zeros(2, d))
        hd = d // h // 2
        f = 1. / (10000 ** (torch.arange(0, hd, 2)[:hd // 2].float() / hd)); f = torch.outer(torch.arange(32).float(), f).repeat_interleave(2, -1)
        f = torch.cat([f[:, None].expand(32, 32, -1), f[None].expand(32, 32, -1)], -1).reshape(1024, -1)
        self.register_buffer('cos', f.cos()); self.register_buffer('sin', f.sin())

    def load(self, path, dtype=torch.float32):
        own = dict(self.state_dict()); sd = {}
        with safe_open(path, 'pt') as f:
            keys = set(f.keys()); g = lambda k: f.get_tensor(k).float(); used = set()
            lin = lambda n, x: F.linear(x, g(n + '.weight'), g(n + '.bias'))
            a = torch.exp(-math.log(10000) * torch.arange(128).float() / 128)[None]
            c = lin('t_embedder.mlp.2', F.silu(lin('t_embedder.mlp.0', torch.cat([a.cos(), a.sin()], -1))))
            sd['c0'] = lin('t_block.1', F.silu(c)).view(1, 6, -1); sd['fin'] = lin('final_layer.adaLN_modulation.1', F.silu(c)).view(2, -1)
            ren = {'norm_final.weight': 'final_layer.norm_final.weight', 'linear.weight': 'final_layer.linear.weight', 'linear.bias': 'final_layer.linear.bias'}
            for k in own:
                if k in ('c0', 'fin', 'cos', 'sin'): continue
                s = ren.get(k, k); sd[k] = f.get_tensor(s).to(dtype); used.add(s)
            sd['cos'], sd['sin'] = own['cos'], own['sin']
            left = [k for k in keys - used if not k.startswith(('t_embedder', 't_block', 'final_layer.adaLN', 'feat_rope'))]
            if left: raise RuntimeError('The VOSR2 weights hold parts this version does not know: ' + ', '.join(left[:5]))
        self.load_state_dict(sd, strict=True, assign=True); return self.to(dtype)

    def forward(self, x, z):  # x: lq latent + noise, z: dino tokens
        b = x.shape[0]; z = self.mlp_ca['fc2'](F.gelu(self.mlp_ca['fc1'](self.layer_norm(z)), approximate='tanh'))
        x = self.x_embedder['proj'](x).flatten(2).transpose(1, 2)
        for m in self.blocks: x = m(x, self.c0, z, self.cos, self.sin)
        x = self.linear(self.norm_final(x) * (1 + self.fin[1]) + self.fin[0])
        return x.view(b, 32, 32, 2, 2, 16).permute(0, 5, 1, 3, 2, 4).reshape(b, 16, 64, 64)


def attend(q, k, v):
    """Attention spelled out, which exports to the plain MatMul and Softmax TensorRT fuses."""
    return torch.softmax((q * (q.shape[-1] ** -0.5)) @ k.transpose(-2, -1), -1) @ v


# ---------------------------------------------------------------- export
class _Call(nn.Module):
    def __init__(self, owner, method): super().__init__(); self.owner, self.method = owner, method
    def forward(self, x): return getattr(self.owner, self.method)(x)


def export(part, weights, folder):
    """Writes one part as an FP16 ONNX with its weights beside it. Runs on the processor."""
    half, cells = torch.float16, TILE // LATENT
    if part == 'transformer':
        module, args = DiT().load(weights['transformer'], half), (torch.zeros(1, 32, cells, cells, dtype=half), torch.zeros(1, 1024, 1024, dtype=half))
    elif part == 'vision':
        module, args = Dino().load(weights['vision']).to(half), (torch.zeros(1, 3, 448, 448, dtype=half),)
    else:
        vae = VAE(); vae.load_state_dict(load_file(weights['vae']), strict=True)
        module = _Call(vae.to(half), 'encode' if part == 'encoder' else 'decode')
        args = (torch.zeros(1, 3, TILE, TILE, dtype=half) if part == 'encoder' else torch.zeros(1, 16, cells, cells, dtype=half),)
    target = Path(folder) / f'{part}.onnx'
    # It reports every constant it folds, which would fill the render log.
    for name in ('onnxscript', 'onnx_ir'): logging.getLogger(name).setLevel(logging.WARNING)
    with torch.no_grad():
        torch.onnx.export(module.eval(), args, str(target), input_names=['x', 'tokens'][:len(args)], output_names=['out'],
                          opset_version=20, dynamo=True, external_data=True, optimize=True, verbose=False)
    return target


# ---------------------------------------------------------------- one frame
class Runner:
    """Encodes the frame, predicts tile by tile on one noise field, and decodes.

    Tiles overlap and are blended as latents before decoding, so no seam
    reaches the picture. The VAE runs in tiles as well: it needs a quarter of
    the memory for the same picture, and its engines then fit every size.
    """
    def __init__(self, engines, seed=42, device='cuda'):
        self.engines, self.seed, self.device, self.noise = engines, seed, device, None
        self.mean = torch.tensor([0.485, 0.456, 0.406], device=device).view(1, 3, 1, 1)
        self.std = torch.tensor([0.229, 0.224, 0.225], device=device).view(1, 3, 1, 1)
        self.cells, self.lap = TILE // LATENT, OVERLAP // LATENT

    def frame(self, picture):
        height, width = padded_size(*picture.shape[-2:], 2 * LATENT, TILE)
        tall, wide = height // LATENT, width // LATENT
        full = pad_picture(picture, height, width)
        if self.noise is None or self.noise.shape[-2:] != (tall, wide): self.noise = seeded_noise(16, tall, wide, self.seed, self.device)
        tiles = [(y, x) for y in grid(tall, self.cells, self.lap) for x in grid(wide, self.cells, self.lap)]
        cut = lambda t, y, x, size: t[..., y:y + size, x:x + size]

        encoded = Blend(16, tall, wide, ramp(self.cells, self.lap, self.device))
        for y, x in tiles: encoded.add(y, x, self.engines['encoder'](x=cut(full, y * LATENT, x * LATENT, TILE) * 2 - 1))
        encoded = encoded.result()

        step = Blend(16, tall, wide, gaussian(self.cells, self.device))
        for y, x in tiles:
            view = F.interpolate(cut(full, y * LATENT, x * LATENT, TILE), (448, 448), mode='bicubic').clamp(0, 1)
            tokens = self.engines['vision'](x=(view - self.mean) / self.std)
            step.add(y, x, self.engines['transformer'](x=torch.cat([cut(encoded, y, x, self.cells), cut(self.noise, y, x, self.cells)], 1), tokens=tokens))
        restored = self.noise - step.result()

        made = Blend(3, tall, wide, ramp(TILE, OVERLAP, self.device), LATENT)
        for y, x in tiles: made.add(y, x, self.engines['decoder'](x=cut(restored, y, x, self.cells)))
        return made.result()[..., :picture.shape[-2], :picture.shape[-1]] * 0.5 + 0.5
