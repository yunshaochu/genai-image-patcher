# -*- coding: utf-8 -*-
"""
flux_erase.py
FLUX.2 klein 4B 擦除 —— 进程内调用，与检测/擦除共用同一个 Python 环境。

选型与实测数据见 docs/擦除模型选型调查.md。要点：
  - 4 步蒸馏模型（`is_distilled: true`），实测 5.2–5.6s/框，峰值 3.24 GiB 显存
  - mask 必须膨胀（默认 17px 椭圆核），否则笔画在 latent 空间被摊薄、擦不干净
  - 固定 512 画布：ROI 尺寸千变万化，每个 shape 都让 CUDA 重新生成 plan，
    分配器碎片持续累积 —— 这就是"多擦几张就变慢"的根因
  - 固定种子：扩散采样是随机的，不钉住的话同一格擦两次结果不同

模型放在 server/model/flux2-klein/（与 CTD / RT-DETR 的缓存同级），
可用环境变量 BANANA_FLUX_MODEL 覆盖。
"""
import os
import threading
import time

import cv2
import numpy as np

MODEL_DIR = os.environ.get(
    'BANANA_FLUX_MODEL',
    os.path.join(os.path.dirname(os.path.abspath(__file__)), 'model', 'flux2-klein'))

_lock = threading.Lock()
_pipe = None
_prompt_embeds = None
_device = 'cpu'


def model_files_present():
    """模型文件是否就位（不加载）。供 /health 汇报。"""
    need = [
        os.path.join('transformer', 'flux-2-klein-4b-Q4_K_M.gguf'),
        os.path.join('transformer', 'config.json'),
        os.path.join('vae', 'diffusion_pytorch_model.safetensors'),
        'flux2_inpaint_prompt.safetensors',
        'model_index.json',
    ]
    missing = [n for n in need if not os.path.isfile(os.path.join(MODEL_DIR, n))]
    return (not missing), missing


def cuda_available():
    """有没有可用的 CUDA 设备。

    FLUX 只在 CUDA 上跑得动：CPU 实测 236s/框（4 步 × 56.6s/步），远超前端
    180s 超时。调用方据此提前拒绝，而不是让它闷头算到超时。
    """
    import torch
    return torch.cuda.is_available()


def status():
    ok, missing = model_files_present()
    return {
        'available': ok,
        'model': MODEL_DIR,
        'loaded': _pipe is not None,
        'device': _device,
        'missing': missing,
    }


def _load():
    """懒加载 pipeline（首次请求时触发，实测 3–9s）。调用方必须持有 _lock。"""
    global _pipe, _prompt_embeds, _device
    if _pipe is not None:
        return _pipe

    ok, missing = model_files_present()
    if not ok:
        raise RuntimeError(
            f'FLUX 模型文件缺失: {missing}（目录 {MODEL_DIR}，'
            f'可用 BANANA_FLUX_MODEL 覆盖）')

    import torch
    from diffusers import GGUFQuantizationConfig
    from safetensors.torch import load_file
    from flux_inpaint_pipeline import (
        AutoencoderKLFlux2, Flux2KleinInpaintPipeline, Flux2Transformer2DModel)

    _device = 'cuda' if torch.cuda.is_available() else 'cpu'
    dtype = torch.bfloat16 if _device == 'cuda' else torch.float32

    t0 = time.time()
    transformer = Flux2Transformer2DModel.from_single_file(
        os.path.join(MODEL_DIR, 'transformer', 'flux-2-klein-4b-Q4_K_M.gguf'),
        quantization_config=GGUFQuantizationConfig(compute_dtype=dtype),
        torch_dtype=dtype,
        config=os.path.join(MODEL_DIR, 'transformer', 'config.json'),
    )
    # 预计算的 inpaint prompt embedding 顶替整个 Qwen3 文本编码器（8B），
    # 所以 pipeline 以 text_encoder=None / tokenizer=None 加载。
    _prompt_embeds = load_file(
        os.path.join(MODEL_DIR, 'flux2_inpaint_prompt.safetensors')
    )['prompt_embeds'].to(device=_device, dtype=dtype)
    vae = AutoencoderKLFlux2.from_pretrained(
        os.path.join(MODEL_DIR, 'vae'), local_files_only=True
    ).to(device=_device, dtype=dtype)
    _pipe = Flux2KleinInpaintPipeline.from_pretrained(
        MODEL_DIR, text_encoder=None, tokenizer=None,
        vae=vae, transformer=transformer, local_files_only=True,
    ).to(device=_device)

    print(f'[flux] loaded in {time.time() - t0:.1f}s on {_device}')
    return _pipe


def _to_square(img, canvas):
    """缩放到 canvas 内（只缩不放）+ 反射补边到正方形。

    补边用 REFLECT 而不是常数：模型看到的边缘是真实纹理，不会多出一条硬边。
    返回 `(正方形图, 有效区域 h, 有效区域 w)`。
    """
    h, w = img.shape[:2]
    scale = min(1.0, canvas / max(h, w))
    if scale < 1.0:
        img = cv2.resize(img, (max(1, round(w * scale)), max(1, round(h * scale))),
                         interpolation=cv2.INTER_AREA)
        h, w = img.shape[:2]
    if h == canvas and w == canvas:
        return img, h, w
    out = cv2.copyMakeBorder(img, 0, canvas - h, 0, canvas - w, cv2.BORDER_REFLECT)
    return out, h, w


def erase_roi(bgr_roi, mask, steps=4, dilate=17, canvas=512, seed=0):
    """对单个 ROI 跑 FLUX 擦除，返回 `(擦除后的 BGR 图, 耗时毫秒)`。

    mask 必须与 bgr_roi 同尺寸（0/255，单通道或三通道均可）；**传 None = 无掩码**：
    整张输入都交给模型重画（送给 pipeline 的掩码全白），输出不再按掩码与原图合并。
    模型始终以原图 latent 为条件（见 flux_inpaint_pipeline.py 的
    `latents = (1 - latent_mask) * 原图 + latent_mask * 模型输出`），所以它看得见
    原图、自己把字擦掉 —— 「整页擦除」走的就是这条路。

    canvas = 送进 pipeline 的正方形边长（档位见前端 FLUX_CANVAS_TIERS，默认 512）：
    输入先缩进这个尺寸（只缩不放）再补边成方形，跑完缩放回原尺寸。画布比输入小
    时结果会发软，所以大图值得调高档位；代价是耗时与显存按面积涨。取值按 16 的倍数
    取整并夹在 256~2048 之间。
    """
    import torch
    with _lock:
        pipe = _load()

        no_mask = mask is None
        m = None
        if not no_mask:
            if mask.ndim == 3:
                mask = mask[:, :, 0]
            if mask.shape[:2] != bgr_roi.shape[:2]:
                raise RuntimeError(
                    f'mask {mask.shape[:2]} != image {bgr_roi.shape[:2]}')

            m = (mask > 127).astype(np.uint8) * 255
            if not m.any():
                return bgr_roi, 0.0
            if dilate > 0:
                m = cv2.dilate(m, cv2.getStructuringElement(
                    cv2.MORPH_ELLIPSE, (dilate, dilate)))

        # 画布必须是 16 的倍数（vae_scale_factor * 2），并夹在 256~2048 之间。
        # 512 是默认档（实测 5.5s/框、峰值 3.24 GiB）；越大越清晰、越慢、越吃显存。
        canvas = min(2048, max(256, (int(canvas) // 16) * 16))

        t0 = time.time()
        sq_img, ih, iw = _to_square(bgr_roi, canvas)
        if no_mask:
            sq_mask = np.full((canvas, canvas), 255, np.uint8)
        else:
            sq_mask, _, _ = _to_square(m, canvas)

        try:
            out = pipe(image=sq_img, mask=sq_mask, prompt_embeds=_prompt_embeds,
                       height=canvas, width=canvas, num_inference_steps=int(steps),
                       guidance_scale=1.0, return_dict=False, output_type='numpy',
                       generator=torch.Generator(device=_device).manual_seed(int(seed)))
        except RuntimeError as e:
            # 画布调大之后最常见的就是显存不够 —— 给一句人话，别让人对着一屏
            # CUDA 堆栈猜。
            if 'out of memory' not in str(e).lower():
                raise
            torch.cuda.empty_cache()
            raise RuntimeError(
                f'显存不足：FLUX 画布 {canvas} 需要更多显存，'
                f'请把「FLUX 画布」调小一档再试') from e
        gen = out[0] if isinstance(out, tuple) else out
        gen = np.asarray(gen)
        if gen.ndim == 4:
            gen = gen[0]
        gen = gen.astype(np.float32)
        if float(gen.max()) <= 1.5:
            gen = gen * 255.0
        gen = np.clip(gen, 0, 255).astype(np.uint8)[:, :, :3]

        # 裁掉补边、缩放回原尺寸
        gen = gen[:ih, :iw]
        if gen.shape[:2] != bgr_roi.shape[:2]:
            gen = cv2.resize(gen, (bgr_roi.shape[1], bgr_roi.shape[0]),
                             interpolation=cv2.INTER_CUBIC)
        # 只在 mask 内采用生成结果，mask 外一律保留原像素；无掩码时整张都用生成结果。
        merged = (gen if no_mask
                  else np.where((m > 0)[..., None], gen, bgr_roi)).astype(np.uint8)

        elapsed = (time.time() - t0) * 1000
        if _device == 'cuda':
            torch.cuda.empty_cache()
        return merged, elapsed


def load():
    """预热：把模型读进显存。"""
    with _lock:
        _load()
    return True
