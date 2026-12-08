// src/components/GradeScopes.tsx — parade, waveform, vectorscope, histogram.
//
// These read a small sample of the real frame (src/utils/gradeRenderer.ts) and
// push it through the same gradePixel() the render is defined by, so a scope
// never disagrees with the picture above it. Sampling is what makes that
// affordable: the shape of a distribution survives downsampling, and 240px of
// width is enough to see a channel clip.
//
// The traces are plotted into a pixel buffer and handed to the canvas in one
// putImageData. They used to be a fillRect per sample — over a million calls a
// second across four scopes while a trackball moved — and the canvas spent
// more time on call overhead than the grade did on maths. Each dot still lands
// with the same size, colour and alpha; the buffer just does the blending the
// canvas used to: n dots of alpha a over a pixel leave (1 - a)^n of what was
// under them.

import { memo, useCallback, useEffect, useRef } from 'react';
import { gradePixel, LUMA_R, LUMA_G, LUMA_B, type GradeValues } from '../utils/colorGrade';
import { GRADE_TYPE } from './gradeType';

export type ScopeKind = 'parade' | 'waveform' | 'vectorscope' | 'histogram';

export const SCOPE_LABELS: Record<ScopeKind, string> = {
  parade: 'Parade',
  waveform: 'Waveform',
  vectorscope: 'Vectorscope',
  histogram: 'Histogram',
};

type Rgb = readonly [number, number, number];

const INK_950 = '#0e0f10';
const INK_950_RGB: Rgb = [0x0e, 0x0f, 0x10];
const GRATICULE = 'rgba(255,255,255,0.07)';
const GRATICULE_ALPHA = 0.07;
const CHANNEL_COLORS: [string, string, string] = ['#ef5f5f', '#3ecf8e', '#6aa8f0'];
const CHANNEL_RGB: [Rgb, Rgb, Rgb] = [[0xef, 0x5f, 0x5f], [0x3e, 0xcf, 0x8e], [0x6a, 0xa8, 0xf0]];
const WAVEFORM_RGB: Rgb = [0x9f, 0xe6, 0xd8];
const VECTORSCOPE_RGB: Rgb = [0xe0, 0xb3, 0x41];
const TRACE_ALPHA = 0.06;
const VECTOR_ALPHA = 0.16;

/**
 * The sample, graded, shared by every scope on screen.
 *
 * A grid of four used to grade the sample six times a repaint — the parade
 * once per channel — when all of them read the same pixels through the same
 * values. They repaint in the same animation frame off the same props, so a
 * single remembered pass serves the lot.
 */
let gradedCache: { sample: Float32Array; values: GradeValues; graded: Float32Array } | null = null;

function gradeSample(sample: Float32Array, values: GradeValues): Float32Array {
  if (gradedCache && gradedCache.sample === sample && gradedCache.values === values) return gradedCache.graded;
  const count = sample[0] * sample[1];
  const graded = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const index = 2 + i * 3;
    const out = gradePixel([sample[index], sample[index + 1], sample[index + 2]], values);
    graded[i * 3] = out[0];
    graded[i * 3 + 1] = out[1];
    graded[i * 3 + 2] = out[2];
  }
  gradedCache = { sample, values, graded };
  return graded;
}

/** One colour of dots, as an index into the plot's inks. */
type Ink = number;

const packRgb = (r: number, g: number, b: number) =>
  // ImageData is RGBA in memory, which a little-endian Uint32 reads as ABGR.
  (0xff000000 | ((b + 0.5) << 16) | ((g + 0.5) << 8) | (r + 0.5)) >>> 0;

/**
 * A device-pixel buffer the traces are accumulated in.
 *
 * Kept per scope and reused while the canvas keeps its size, so a drag does
 * not allocate a frame's worth of floats sixty times a second. One coverage
 * value and one ink per pixel is enough: the only scope with several colours
 * is the parade, and its three panels never share a pixel.
 */
class Plot {
  readonly image: ImageData;
  private readonly pixels: Uint32Array;
  /** Dot coverage summed per pixel: n whole dots there sum to n. */
  private readonly coverage: Float32Array;
  private readonly ink: Uint8Array;
  /** Graticule coverage, painted under the traces just as the strokes were. */
  private readonly grid: Float32Array;
  private inks: { color: Rgb; logKeep: number }[] = [];

  constructor(readonly width: number, readonly height: number) {
    this.image = new ImageData(width, height);
    this.pixels = new Uint32Array(this.image.data.buffer);
    this.coverage = new Float32Array(width * height);
    this.ink = new Uint8Array(width * height);
    this.grid = new Float32Array(width * height);
  }

  begin() {
    this.coverage.fill(0);
    this.grid.fill(0);
    this.inks = [];
  }

  /** A colour to plot dots in; ln(1 - alpha) is what one whole dot keeps of what was below. */
  addInk(color: Rgb, alpha: number): Ink {
    this.inks.push({ color, logKeep: Math.log(1 - alpha) });
    return this.inks.length - 1;
  }

  /** One dot: an axis-aligned box, antialiased by how much of each pixel it covers. */
  dot(ink: Ink, x0: number, y0: number, w: number, h: number) {
    const { coverage, width } = this;
    const x1 = x0 + w;
    const y1 = y0 + h;
    const left = Math.max(0, Math.floor(x0));
    const right = Math.min(width, Math.ceil(x1));
    const top = Math.max(0, Math.floor(y0));
    const bottom = Math.min(this.height, Math.ceil(y1));
    for (let py = top; py < bottom; py++) {
      const cy = Math.min(y1, py + 1) - Math.max(y0, py);
      const row = py * width;
      for (let px = left; px < right; px++) {
        coverage[row + px] += (Math.min(x1, px + 1) - Math.max(x0, px)) * cy;
        this.ink[row + px] = ink;
      }
    }
  }

  /** Horizontal graticule lines, where graticule() would have stroked them. */
  graticule(x: number, y: number, w: number, h: number, ratio: number) {
    const { grid, width } = this;
    const x0 = x * ratio;
    const x1 = (x + w) * ratio;
    for (let i = 1; i < 4; i++) {
      const y0 = Math.round(y + (h * i) / 4) * ratio;
      const y1 = y0 + ratio;
      for (let py = Math.max(0, Math.floor(y0)); py < Math.min(this.height, Math.ceil(y1)); py++) {
        const cy = Math.min(y1, py + 1) - Math.max(y0, py);
        for (let px = Math.max(0, Math.floor(x0)); px < Math.min(width, Math.ceil(x1)); px++) {
          grid[py * width + px] += (Math.min(x1, px + 1) - Math.max(x0, px)) * cy;
        }
      }
    }
  }

  /** Background, graticule, then the dots over them: what the strokes and fills left. */
  compose(background: Rgb) {
    const { pixels, grid, coverage, ink, inks } = this;
    const [br, bg, bb] = background;
    const empty = packRgb(br, bg, bb);
    const red = inks.map(i => i.color[0]);
    const green = inks.map(i => i.color[1]);
    const blue = inks.map(i => i.color[2]);
    const logKeep = inks.map(i => i.logKeep);
    for (let i = 0; i < pixels.length; i++) {
      const line = grid[i];
      const covered = coverage[i];
      if (line <= 0 && covered <= 0) {
        pixels[i] = empty;
        continue;
      }
      let r = br;
      let g = bg;
      let b = bb;
      if (line > 0) {
        const a = GRATICULE_ALPHA * Math.min(1, line);
        r += (255 - r) * a;
        g += (255 - g) * a;
        b += (255 - b) * a;
      }
      if (covered > 0) {
        const k = ink[i];
        const keep = Math.exp(covered * logKeep[k]);
        r = red[k] + (r - red[k]) * keep;
        g = green[k] + (g - green[k]) * keep;
        b = blue[k] + (b - blue[k]) * keep;
      }
      pixels[i] = packRgb(r, g, b);
    }
  }
}

function graticule(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  ctx.strokeStyle = GRATICULE;
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const line = Math.round(y + (h * i) / 4) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, line);
    ctx.lineTo(x + w, line);
    ctx.stroke();
  }
}

interface DrawArgs {
  ctx: CanvasRenderingContext2D;
  plot: Plot;
  sample: Float32Array;
  graded: Float32Array;
  /** CSS pixels. */
  w: number;
  h: number;
  ratio: number;
}

/** One channel of a waveform: every sampled pixel plotted at its own column. */
function plotTrace(
  { plot, sample, graded, ratio }: DrawArgs,
  ink: Ink,
  channel: number,
  x: number, y: number, w: number, h: number,
) {
  const sampleWidth = sample[0];
  const sampleHeight = sample[1];
  const rowStep = Math.max(1, Math.floor(sampleHeight / 90));
  const dotWidth = Math.max(1, w / sampleWidth) * ratio;
  const dotHeight = 1.4 * ratio;
  for (let row = 0; row < sampleHeight; row += rowStep) {
    for (let column = 0; column < sampleWidth; column++) {
      const index = (row * sampleWidth + column) * 3;
      const v = channel < 0
        ? LUMA_R * graded[index] + LUMA_G * graded[index + 1] + LUMA_B * graded[index + 2]
        : graded[index + channel];
      plot.dot(
        ink,
        (x + (column / sampleWidth) * w) * ratio,
        (y + (1 - v) * h - 0.5) * ratio,
        dotWidth,
        dotHeight,
      );
    }
  }
}

function drawParade(args: DrawArgs) {
  const { ctx, plot, w, h, ratio } = args;
  const panelWidth = (w - 8) / 3;
  plot.begin();
  for (let channel = 0; channel < 3; channel++) {
    const x = 3 + channel * (panelWidth + 1);
    plot.graticule(x, 3, panelWidth, h - 6, ratio);
    plotTrace(args, plot.addInk(CHANNEL_RGB[channel], TRACE_ALPHA), channel, x, 3, panelWidth, h - 6);
  }
  plot.compose(INK_950_RGB);
  ctx.putImageData(plot.image, 0, 0);
}

function drawWaveform(args: DrawArgs) {
  const { ctx, plot, w, h, ratio } = args;
  plot.begin();
  plot.graticule(3, 3, w - 6, h - 6, ratio);
  plotTrace(args, plot.addInk(WAVEFORM_RGB, TRACE_ALPHA), -1, 3, 3, w - 6, h - 6);
  plot.compose(INK_950_RGB);
  ctx.putImageData(plot.image, 0, 0);
}

function drawVectorscope({ ctx, plot, sample, graded, w, h, ratio }: DrawArgs) {
  const cx = w / 2;
  const cy = h / 2;
  const radius = Math.min(w, h) / 2 - 6;

  const sampleWidth = sample[0];
  const sampleHeight = sample[1];
  const rowStep = Math.max(1, Math.floor(sampleHeight / 70));
  const columnStep = Math.max(1, Math.floor(sampleWidth / 120));
  const dot = 1.4 * ratio;
  plot.begin();
  const ink = plot.addInk(VECTORSCOPE_RGB, VECTOR_ALPHA);
  for (let row = 0; row < sampleHeight; row += rowStep) {
    for (let column = 0; column < sampleWidth; column += columnStep) {
      const index = (row * sampleWidth + column) * 3;
      const r = graded[index];
      const g = graded[index + 1];
      const b = graded[index + 2];
      const y = LUMA_R * r + LUMA_G * g + LUMA_B * b;
      // Scaled so a fully saturated primary lands near the graticule edge.
      const u = (b - y) * 1.4;
      const v = (r - y) * 1.4;
      plot.dot(ink, (cx + u * radius) * ratio, (cy - v * radius) * ratio, dot, dot);
    }
  }
  plot.compose(INK_950_RGB);
  ctx.putImageData(plot.image, 0, 0);

  // Circles and the skin line stay vector, over the dots. At 7% white the
  // order is invisible, and rasterising arcs by hand would buy nothing.
  ctx.strokeStyle = GRATICULE;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(cx, cy, radius * 0.5, 0, Math.PI * 2); ctx.stroke();
  // The skin-tone line, at the I axis where flesh should land.
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(-0.55) * radius, cy - Math.sin(-0.55) * radius);
  ctx.stroke();
}

function drawHistogram({ ctx, sample, graded, w, h }: DrawArgs) {
  graticule(ctx, 3, 3, w - 6, h - 6);
  const bins = 128;
  const counts = [new Float32Array(bins), new Float32Array(bins), new Float32Array(bins)];
  const sampleWidth = sample[0];
  const sampleHeight = sample[1];
  const rowStep = Math.max(1, Math.floor(sampleHeight / 120));
  let total = 0;
  for (let row = 0; row < sampleHeight; row += rowStep) {
    for (let column = 0; column < sampleWidth; column++) {
      const index = (row * sampleWidth + column) * 3;
      for (let channel = 0; channel < 3; channel++) {
        counts[channel][Math.min(bins - 1, Math.floor(graded[index + channel] * bins))]++;
      }
      total++;
    }
  }
  if (!total) return;

  let peak = 0;
  for (const channel of counts) for (const count of channel) peak = Math.max(peak, count);
  if (!peak) return;

  // Three filled outlines, not a dot per sample: this one was always cheap to
  // draw and stays vector.
  for (let channel = 0; channel < 3; channel++) {
    ctx.fillStyle = CHANNEL_COLORS[channel];
    ctx.globalAlpha = 0.42;
    ctx.beginPath();
    ctx.moveTo(3, h - 3);
    for (let bin = 0; bin < bins; bin++) {
      const x = 3 + (bin / (bins - 1)) * (w - 6);
      ctx.lineTo(x, h - 3 - (counts[channel][bin] / peak) * (h - 10));
    }
    ctx.lineTo(w - 3, h - 3);
    ctx.closePath();
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

const DRAW: Record<ScopeKind, (args: DrawArgs) => void> = {
  parade: drawParade,
  waveform: drawWaveform,
  vectorscope: drawVectorscope,
  histogram: drawHistogram,
};

interface ScopeProps {
  kind: ScopeKind;
  sample: Float32Array | null;
  values: GradeValues;
  className?: string;
  /**
   * Shortest gap between repaints, in ms. A scope grades the whole sample
   * every time it draws, so a grid of them cannot also run at frame rate. The
   * picture is shaded on the GPU and stays at full rate regardless; these are
   * a readout, and a readout at 15Hz reads the same. Left at 0 a lone scope
   * keeps repainting every frame.
   */
  minIntervalMs?: number;
}

export const Scope = memo<ScopeProps>(({
  kind, sample, values, className = '', minIntervalMs = 0,
}: ScopeProps) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const paintedAtRef = useRef(0);
  const plotRef = useRef<Plot | null>(null);

  // Read through refs so a drag does not tear down and rebuild the observer
  // sixty times a second just because the grade values are a new object.
  const latest = useRef({ kind, sample, values });
  latest.current = { kind, sample, values };

  const paint = useCallback(() => {
    frameRef.current = null;
    paintedAtRef.current = performance.now();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const deviceWidth = Math.round(width * ratio);
    const deviceHeight = Math.round(height * ratio);
    // Assigning a canvas's size reallocates its backing store even when the
    // number is the same, so only a real resize pays for one.
    if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
      canvas.width = deviceWidth;
      canvas.height = deviceHeight;
    }
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = INK_950;
    ctx.fillRect(0, 0, width, height);
    const current = latest.current;
    if (!current.sample) return;
    let plot = plotRef.current;
    if (!plot || plot.width !== deviceWidth || plot.height !== deviceHeight) {
      plot = plotRef.current = new Plot(deviceWidth, deviceHeight);
    }
    DRAW[current.kind]({
      ctx,
      plot,
      sample: current.sample,
      graded: gradeSample(current.sample, current.values),
      w: width,
      h: height,
      ratio,
    });
  }, []);

  // Coalesce to one paint per frame: a trackball drag fires far faster than
  // scopes need redrawing, and each redraw grades thousands of samples. Above
  // that, minIntervalMs holds a whole grid of them to a rate they can afford.
  // The trailing timer matters as much as the gate: the last change of a drag
  // must still land, or the scope is left showing a grade you have moved on
  // from.
  const schedule = useCallback(() => {
    if (frameRef.current !== null || timerRef.current !== null) return;
    const due = minIntervalMs - (performance.now() - paintedAtRef.current);
    if (due <= 0) {
      frameRef.current = requestAnimationFrame(paint);
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      frameRef.current = requestAnimationFrame(paint);
    }, due);
  }, [paint, minIntervalMs]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(schedule);
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      frameRef.current = null;
      timerRef.current = null;
    };
  }, [schedule]);

  // Drop the buffers with the canvas: a closed dock should not keep a
  // frame's worth of floats per scope alive.
  useEffect(() => () => { plotRef.current = null; }, []);

  useEffect(schedule, [kind, sample, values, schedule]);

  return (
    <div className={`relative bg-ink-950 min-w-0 min-h-0 ${className}`}>
      <canvas ref={canvasRef} className="absolute inset-0 w-full h-full block" />
      <span
        className="absolute top-1 left-1.5 font-display font-semibold uppercase tracking-[0.11em] text-ink-500 pointer-events-none"
        style={{ fontSize: GRADE_TYPE.section }}
      >
        {SCOPE_LABELS[kind]}
      </span>
      {!sample && (
        <span className="absolute inset-0 grid place-items-center text-ink-600" style={{ fontSize: GRADE_TYPE.value }}>
          No frame
        </span>
      )}
    </div>
  );
});
