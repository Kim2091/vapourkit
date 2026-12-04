// src/components/ColorGradeDock.tsx — the grading palette, docked under the
// preview. Resolve's shape: the picture stays above, the balls sit across the
// full width beneath it, and the chain never leaves the screen.
//
// The dock measures itself rather than reading the window, because what it
// actually has is the preview column — and while a grade is open App.tsx folds
// the settings column away, so that column is nearly the whole window. Width is
// then spent in a fixed order: the primaries never move, the scope panel gives
// up size first, and the tone grid drops columns rather than letting its
// sliders be crushed. That crushing is what a 16:9 window used to do — seven
// tone controls behind a horizontal scrollbar in a 140px column.
//
// A fourth block briefly lived here: a "Tools" column holding the pickers, the
// compare modes and the clip toggle. It is gone, and the width it was taking
// with it. Those were three unlike kinds of control sharing a heading that
// described none of them — the modal tools went to the rail beside the picture,
// the view toggles to the step rail above it, and the one command among them,
// Auto balance, to this dock's header, where the whole-grade commands live.
//
// Height follows the same rule in reverse: the dock asks for the height its
// chosen layout needs, so a one-column tone list gets the rows to show all
// seven at once instead of scrolling two of them out of sight.

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { RotateCcw, Save, Gauge, Upload, Zap, MoreHorizontal } from 'lucide-react';
import type { Filter } from '../electron.d';
import { GRADE_TOOLS, type ToolRailControls } from './GradeToolRail';
import { MATCH_VARIABLES } from './GradeStepCard';
import { StageSourceCard } from './StageSourceCard';
import { Trackball, readoutColumns, trackballColumnWidth } from './Trackball';
import { GRADE_TYPE, gradeBasePx } from './gradeType';
import { Scope, SCOPE_LABELS, type ScopeKind } from './GradeScopes';
import {
  BALL_SPECS,
  SCALAR_SPECS,
  GRADE_NEUTRAL,
  type BallName,
  type BallValues,
  type GradeValues,
  type ScalarSpec,
} from '../utils/colorGrade';

export const GRADE_DOCK_HEIGHT = 230;
export const GRADE_DOCK_COMPACT_HEIGHT = 198;
/** A one-column tone list is seven rows tall; a two-column one is four, so
    the one-column layout needs the extra rows back. */
export const GRADE_DOCK_COMPACT_TALL = 214;
/** Below this window height the balls shrink rather than eat the viewer. */
export const GRADE_COMPACT_BELOW = 960;
/** The dock's width when it stands beside the picture (orientation 'column'). */
export const GRADE_SIDE_DOCK_WIDTH = 340;
/** The balls there: two to a row, as large as two fit. */
const SIDE_BALL = 108;
const SIDE_BASE_PX = 14;

interface ColorGradeDockProps {
  values: GradeValues;
  /** A 240px-wide RGB sample of the ungraded frame, for the scopes. */
  scopeSample: Float32Array | null;
  stepLabel: string;
  compact: boolean;
  /** True when the scope column beside the viewer is showing, so the dock has
      no scope of its own and the tone grid takes that width instead. */
  scopesInColumn: boolean;
  disabled?: boolean;
  dockScope: ScopeKind;
  onDockScopeChange: (kind: ScopeKind) => void;
  /** Read both ends off the frame and solve lift and gain against them. A
      command like Reset all, so it sits with Reset all. */
  onAutoBalance: () => void;
  /** False until a frame has been sampled to read those ends off. */
  canAutoBalance: boolean;
  onChange: (values: GradeValues) => void;
  onCommit: () => void;
  onApply: (values: GradeValues) => void;
  onSaveTemplate?: () => void;
  /** Bring a table in as its own step in the chain. */
  onImportLut?: () => void;
  /** The black, grey and white pickers. */
  tools?: ToolRailControls;
  /**
   * The grade step's colour match, when its template has one. It runs before
   * the grade inside the same step, so it leads the header: match first, then
   * balance, then the wheels and sliders below, in the order the work goes.
   */
  /**
   * 'row' is the dock under the picture. 'column' stands beside it, on a wide
   * short window where height is what the picture is short of.
   */
  orientation?: 'row' | 'column';
  match?: {
    filter: Filter;
    filters: Filter[];
    onSetParameter: (name: string, value: string | number | boolean) => void;
  } | null;
  /**
   * What the grade applies to, while a clip is selected in the track editor:
   * the whole video, or that clip alone through its own workflow.
   */
  scope?: GradeScope | null;
}

export interface GradeScope {
  clipNumber: number;
  /** The clip has its own workflow, so this grade is that clip's. */
  isClip: boolean;
  onWhole: () => void;
  onClip: () => void;
}

/** "Scope: Default | Clip N", matching the Track Editor & Filters column. */
const GradeScopeSwitch = ({ scope, disabled }: { scope: GradeScope; disabled: boolean }) => {
  const option = (label: string, active: boolean, onClick: () => void, title: string) => (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || active}
      aria-pressed={active}
      title={title}
      style={{ fontSize: GRADE_TYPE.button }}
      className={`px-2 h-[20px] whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
        active ? 'bg-accent-500/18 text-accent-300 font-semibold cursor-default' : 'text-ink-400 hover:text-ink-100 disabled:opacity-40'
      }`}
    >
      {label}
    </button>
  );
  return (
    <div role="group" aria-label="Grade scope" className="flex items-center gap-1.5 flex-shrink-0 self-center">
      <span className="inline-flex rounded border border-ink-750 bg-ink-900 overflow-hidden divide-x divide-ink-750">
        {option('Default', !scope.isClip, scope.onWhole,
          `Grade every clip using the Default workflow. This deselects Clip ${scope.clipNumber}.`)}
        {option(scope.isClip ? `Clip ${scope.clipNumber} · Custom` : `Clip ${scope.clipNumber}`, scope.isClip, scope.onClip,
          `Grade Clip ${scope.clipNumber} alone. Select another clip on the timeline to grade that one.`)}
      </span>
    </div>
  );
};

const DOCK_SCOPES: ScopeKind[] = ['parade', 'waveform', 'vectorscope', 'histogram'];

/** Gap between balls, and the primaries block's own horizontal padding. */
const BALL_GAP = 14;
const BLOCK_PADDING = 24;
/** A tone slider is 64px of label, 46px of number and its gaps; under about
    this much the bar between them stops being a bar. */
const TONE_COLUMN_MIN = 180;

/* The dock's heights are constants rather than measurements, because App.tsx
   has to know one before the dock is laid out. dockContentNeeded() is what
   keeps them honest: a test walks every layout the solver can pick and fails
   if the constant above it is short. Change a ball size or a readout row and
   that test tells you which constant has to move. */
const DOCK_HEADER = 28;
const READOUT_ROW_GAP = 2;
/** Every row below holds text, so every one of them moves with the base. */
const blockChrome = (basePx: number) => 22 + basePx * 1.1;
/** Master bar, label, hint, and the gaps stacking them under the disc. */
const ballChrome = (basePx: number) => 21 + basePx * 1.7;
const readoutRowHeight = (basePx: number) => basePx * 0.92;
/** Exported because the tone grid uses it as its row floor. */
export const toneRowHeight = (basePx: number) => basePx * 1.33;

/** The height this layout's tallest block actually needs. */
export function dockContentNeeded(ballSize: number, toneColumns: number, basePx: number): number {
  const readoutRows = Math.ceil(4 / readoutColumns(ballSize, basePx));
  const primaries = ballSize + ballChrome(basePx)
    + readoutRows * readoutRowHeight(basePx) + (readoutRows - 1) * READOUT_ROW_GAP;
  const toneRows = Math.ceil(SCALAR_SPECS.length / toneColumns);
  const toneGap = toneColumns === 1 ? 4 : 6;
  const tone = toneRows * toneRowHeight(basePx) + (toneRows - 1) * toneGap;
  return DOCK_HEADER + blockChrome(basePx) + Math.max(primaries, tone);
}
/** Narrower than this a scope is a smear, so it leaves rather than shrink. */
const SCOPE_MIN = 160;

export interface DockLayout {
  ballSize: number;
  scopeWidth: number;
  toneColumns: number;
  height: number;
  /** Font size the whole panel's em sizes resolve against. */
  basePx: number;
}

/** Solve the dock's blocks for the width it actually has. */
export function solveDockLayout(width: number, compact: boolean, scopesInColumn = false): DockLayout {
  // An unmeasured dock (width 0) resolves to the tightest layout, which is
  // also the tallest; useLayoutEffect measures before paint, so that one
  // never reaches the screen.
  const basePx = gradeBasePx(width, compact);
  const ballSize = compact
    ? (width < 820 ? 48 : 56)
    : (width < 1100 ? 68 : 84);
  const primaries = trackballColumnWidth(ballSize, basePx) * 4 + BALL_GAP * 3 + BLOCK_PADDING;
  const remaining = Math.max(0, width - primaries - 2);

  const wanted = remaining >= 1060 ? 380 : remaining >= 720 ? 360 : remaining >= 440 ? 260 : 200;
  // The scope is the block that yields next, all the way to leaving: the tone
  // grid keeping one readable column outranks it. It also leaves outright when
  // the column beside the viewer has the scopes, which is the arrangement with
  // the height to show four of them at once.
  const room = remaining - TONE_COLUMN_MIN;
  // What the scope takes is capped at what the tone grid can spare and still
  // fill the column count below. A scope 70px wider is a slightly better scope;
  // a second tone column is three fewer rows and a shorter dock, which is
  // picture height back — so the tone grid's thresholds outrank the scope's
  // appetite, and it takes the remainder rather than everything it would like.
  const toneTarget = remaining >= 660 + SCOPE_MIN
    ? 660
    : remaining >= 360 + SCOPE_MIN ? 360 : TONE_COLUMN_MIN;
  const scopeWidth = scopesInColumn || room < SCOPE_MIN
    ? 0
    : Math.min(wanted, Math.max(SCOPE_MIN, remaining - toneTarget));
  const forTone = remaining - scopeWidth;
  const toneColumns = forTone >= 660 ? 3 : forTone >= 360 ? 2 : 1;

  const height = compact
    ? (toneColumns === 1 ? GRADE_DOCK_COMPACT_TALL : GRADE_DOCK_COMPACT_HEIGHT)
    : GRADE_DOCK_HEIGHT;

  return { ballSize, scopeWidth, toneColumns, height, basePx };
}

const formatScalar = (spec: ScalarSpec, value: number) => {
  const text = value.toFixed(spec.precision);
  const signed = value > 0 && (spec.name === 'temperature' || spec.name === 'tint' || spec.name === 'hue' || spec.name === 'brightness')
    ? `+${text}`
    : text;
  return spec.suffix ? `${signed}${spec.suffix}` : signed;
};

const HEADER_BUTTON =
  'h-[21px] px-2 rounded inline-flex items-center gap-1.5 font-medium whitespace-nowrap bg-ink-850 border border-ink-750 text-ink-400 hover:text-ink-200 hover:border-ink-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500';

/** The pickers' names on their buttons, which are shorter than the hint's. */
const TOOL_NAMES: Record<string, string> = { black: 'Black', white: 'White', neutral: 'Grey' };

/** How much slower the bar moves while shift is held. */
const FINE = 0.2;

/**
 * A tone control: label, bar, and a value you can scrub or type.
 *
 * The bar is absolute — the handle sits under the cursor, and a click puts it
 * where you clicked. It used to be a relative drag scaled to a fixed 200px,
 * which meant the handle tracked the cursor only on a bar that happened to be
 * exactly 200px wide, and never landed where you pressed.
 */
const ToneSlider = memo<{
  spec: ScalarSpec;
  value: number;
  disabled?: boolean;
  onChange: (value: number) => void;
  onCommit: () => void;
  onReset: () => void;
}>(({ spec, value, disabled, onChange, onCommit, onReset }) => {
  const trackRef = useRef<HTMLDivElement>(null);
  /** Non-null only while the value is being typed. */
  const [draft, setDraft] = useState<string | null>(null);

  const span = spec.max - spec.min;
  const fraction = (value - spec.min) / span;
  const neutralValue = GRADE_NEUTRAL[spec.name] as number;
  const neutral = (neutralValue - spec.min) / span;
  const isModified = Math.abs(value - neutralValue) > spec.step * 0.4;
  const fillLeft = Math.min(fraction, neutral) * 100;
  const fillWidth = Math.abs(fraction - neutral) * 100;
  const semanticTrack: string | undefined = spec.name === 'temperature'
    ? 'linear-gradient(90deg, #3c6ea8 0%, #2a2d31 50%, #c9863c 100%)'
    : spec.name === 'tint'
      ? 'linear-gradient(90deg, #3f9c67 0%, #2a2d31 50%, #b8529e 100%)'
      : spec.name === 'hue'
        ? 'linear-gradient(90deg, #c74b4b, #c7b84b, #4bc768, #4bc0c7, #5b6fc7, #c74bc0, #c74b4b)'
        : undefined;

  const clampStep = useCallback((raw: number) => {
    const stepped = Math.round(raw / spec.step) * spec.step;
    return Math.min(spec.max, Math.max(spec.min, stepped));
  }, [spec.step, spec.min, spec.max]);

  const cancelledRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { dragCleanupRef.current?.(); }, []);

  const begin = (event: React.MouseEvent) => {
    if (disabled) return;
    event.preventDefault();
    dragCleanupRef.current?.();

    const rect = () => trackRef.current?.getBoundingClientRect() ?? null;
    const valueAt = (clientX: number, box: DOMRect) =>
      spec.min + ((clientX - box.left) / box.width) * span;
    const xFor = (v: number, box: DOMRect) =>
      box.left + ((v - spec.min) / span) * box.width;

    const first = rect();
    if (!first || first.width === 0) return;

    let current = clampStep(valueAt(event.clientX, first));
    onChange(current);

    // Distance between the cursor and the handle's own position. Zero while
    // tracking directly; re-derived when leaving fine mode so the handle does
    // not jump back under the cursor after a slow adjustment.
    let offset = 0;
    let fine: { x: number; value: number } | null = null;

    const onMove = (move: MouseEvent) => {
      const box = rect();
      if (!box || box.width === 0) return;

      if (move.shiftKey && !fine) {
        fine = { x: move.clientX, value: current };
      } else if (!move.shiftKey && fine) {
        fine = null;
        offset = move.clientX - xFor(current, box);
      }

      current = fine
        ? clampStep(fine.value + ((move.clientX - fine.x) / box.width) * span * FINE)
        : clampStep(valueAt(move.clientX - offset, box));

      onChange(current);
    };

    const detach = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      dragCleanupRef.current = null;
    };
    const onUp = () => {
      detach();
      onCommit();
    };
    dragCleanupRef.current = detach;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const commitDraft = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setDraft(null);
      return;
    }
    if (draft === null) return;
    // Tolerate what the readout shows being typed back: a sign, a suffix.
    const parsed = parseFloat(draft.replace(/[^0-9.+-]/g, ''));
    setDraft(null);
    if (Number.isNaN(parsed)) return;
    onChange(clampStep(parsed));
    onCommit();
  };

  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={spec.label}
      aria-valuenow={Number(value.toFixed(spec.precision))}
      aria-valuemin={spec.min}
      aria-valuemax={spec.max}
      onKeyDown={(event) => {
        if (disabled) return;
        const step = spec.step * (event.shiftKey ? 1 : 10);
        if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
          event.preventDefault();
          onChange(Math.max(spec.min, value - step));
          onCommit();
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
          event.preventDefault();
          onChange(Math.min(spec.max, value + step));
          onCommit();
        }
      }}
      className={`grid grid-cols-[5.8em_1fr_3.9em] items-center gap-2 rounded-sm
        focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-500
        ${disabled ? 'opacity-40' : ''}`}
    >
      <span className={`truncate flex items-center gap-1 ${isModified ? 'text-ink-200' : 'text-ink-400'}`} style={{ fontSize: GRADE_TYPE.label }}>
        {isModified && <span className="w-[4px] h-[4px] rounded-full bg-accent-500 flex-shrink-0" aria-hidden="true" />}
        <span className="truncate">{spec.label}</span>
      </span>

      <div
        ref={trackRef}
        onMouseDown={begin}
        onDoubleClick={onReset}
        title={`${spec.label} — drag to change, shift to fine-tune, double-click to reset`}
        className={`relative block ${disabled ? 'cursor-not-allowed' : 'cursor-ew-resize'}`}
      >
        <span
          className="h-[4px] rounded-full bg-ink-800 relative block"
          style={semanticTrack ? { background: semanticTrack } : undefined}
        >
          <span aria-hidden="true" className="absolute -top-[2px] w-px h-[8px] bg-white/30" style={{ left: `${neutral * 100}%` }} />
          {!semanticTrack && (
            <span
              aria-hidden="true"
              className="absolute top-0 bottom-0 rounded-full bg-accent-500/75 pointer-events-none"
              style={{ left: `${fillLeft}%`, width: `${fillWidth}%` }}
            />
          )}
          <span
            aria-hidden="true"
            className="absolute -top-[3px] w-[10px] h-[10px] rounded-full bg-ink-100 border-2 border-ink-950 shadow-[0_0_0_1px_rgb(var(--accent-500))]"
            style={{ left: `calc(${Math.min(1, Math.max(0, fraction)) * 100}% - 5px)` }}
          />
        </span>
        {/* A 4px target is a pixel-hunt for a control that gets dragged all
            day. This grows the hit area without growing the row: the dock's
            heights are constants modelled on toneRowHeight(), so padding here
            would push every tone row past the floor they assume. */}
        <span aria-hidden="true" className="absolute inset-x-0 -inset-y-[6px]" />
      </div>

      <input
        type="text"
        inputMode="decimal"
        disabled={disabled}
        aria-label={`${spec.label} value`}
        value={draft ?? formatScalar(spec, value)}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={(event) => {
          setDraft(value.toFixed(spec.precision));
          event.currentTarget.select();
        }}
        onBlur={commitDraft}
        // The row above is a slider listening for arrows and double-clicks.
        // Typing here must reach the caret, not the value.
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') {
            cancelledRef.current = true;
            setDraft(null);
            event.currentTarget.blur();
          }
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        className="w-full bg-transparent border border-transparent rounded-sm px-[2px]
          font-mono tabular-nums text-ink-300 text-right
          hover:border-ink-750 focus:border-accent-500 focus:bg-ink-900 focus:text-ink-100
          focus:outline-none disabled:cursor-not-allowed transition-colors"
        style={{ fontSize: GRADE_TYPE.value }}
      />
    </div>
  );
});

export const ColorGradeDock = memo<ColorGradeDockProps>(({
  values,
  scopeSample,
  stepLabel,
  compact,
  scopesInColumn,
  disabled = false,
  dockScope,
  onDockScopeChange,
  onAutoBalance,
  canAutoBalance,
  onChange,
  onCommit,
  onApply,
  onSaveTemplate,
  onImportLut,
  tools,
  match = null,
  orientation = 'row',
  scope = null,
}: ColorGradeDockProps) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!overflowOpen) return;
    const onDown = (event: MouseEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(event.target as Node)) setOverflowOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOverflowOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [overflowOpen]);

  // Measured before paint, so the tightest-layout fallback above never
  // reaches the screen as a flash of shrunken balls.
  useLayoutEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const update = () => setWidth(element.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
    // The row dock mounts a new element when it comes back from the column.
  }, [orientation]);

  const setBall = useCallback((name: BallName, ball: BallValues) => {
    onChange({ ...values, [name]: ball });
  }, [onChange, values]);

  const setScalar = useCallback((name: ScalarSpec['name'], value: number) => {
    onChange({ ...values, [name]: value });
  }, [onChange, values]);

  const { ballSize, scopeWidth, toneColumns, height, basePx } =
    solveDockLayout(width, compact, scopesInColumn);

  const matching = match?.filter.parameters?.[MATCH_VARIABLES.enabled] === true;
  const matchToggle = match && (
    <label
      className="inline-flex items-center gap-1.5 text-ink-300 whitespace-nowrap cursor-pointer select-none"
      style={{ fontSize: GRADE_TYPE.button }}
      title="Match the colour to a reference before grading. Undoes the shift a model or filter put in."
    >
      <input
        type="checkbox"
        checked={matching}
        disabled={disabled}
        onChange={event => match.onSetParameter(MATCH_VARIABLES.enabled, event.target.checked)}
        className="accent-accent-500"
      />
      Match colours
    </label>
  );
  const matchSource = (width: string) => match && matching && (
    <StageSourceCard
      inline
      filter={match.filter}
      filters={match.filters}
      variable={MATCH_VARIABLES.source}
      label="Match colours to"
      disabled={disabled}
      onChoose={source => match.onSetParameter(MATCH_VARIABLES.source, source)}
      className={`h-[21px] ${width} rounded border border-ink-750 bg-ink-900 px-1 text-[0.88em] text-ink-200 focus:outline-none focus:border-accent-500 disabled:opacity-50`}
    />
  );
  const autoBalance = (extra = '') => (
    <button
      type="button"
      onClick={onAutoBalance}
      disabled={disabled || !canAutoBalance}
      title={canAutoBalance
        ? 'Read the darkest and brightest ends off the frame and solve lift and gain together, so both land at once. Letterbox bars are ignored.'
        : 'No sampled frame to read the two ends off'}
      style={{ fontSize: GRADE_TYPE.button }}
      className={`${HEADER_BUTTON} ${extra}`}
    >
      <Zap className="w-3 h-3" />
      Auto balance
    </button>
  );
  const pickerSegmented = tools && (
    <span role="group" aria-label="Colour pickers" className="inline-flex rounded border border-ink-750 bg-ink-900 overflow-hidden divide-x divide-ink-750 flex-shrink-0">
      {(['black', 'neutral', 'white'] as const)
        .map(mode => GRADE_TOOLS.find(tool => tool.mode === mode)!)
        .map(tool => {
          const armed = tools.pickMode === tool.mode;
          return (
            <button
              key={tool.key}
              type="button"
              onClick={() => tools.onPickModeChange(armed ? null : tool.mode)}
              disabled={disabled || !tools.canPick}
              aria-pressed={armed}
              title={tools.canPick
                ? `${tool.hint} (${tool.key.toUpperCase()})`
                : 'Step to the picture entering this grade to sample from it.'}
              style={{ fontSize: GRADE_TYPE.button }}
              className={`h-[21px] px-2 inline-flex items-center gap-1 whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent-500 ${
                armed
                  ? 'bg-accent-500/20 text-accent-300 font-semibold'
                  : 'text-ink-400 hover:text-ink-100 hover:bg-ink-850'
              }`}
            >
              <tool.Icon className="w-3 h-3" />
              {TOOL_NAMES[tool.mode as string]}
            </button>
          );
        })}
    </span>
  );

  const overflowMenu = (
    <div ref={overflowRef} className="relative flex-shrink-0 flex items-center gap-1">
      <button
        type="button"
        onClick={() => onApply(GRADE_NEUTRAL)}
        disabled={disabled}
        title="Reset every control on this grade"
        style={{ fontSize: GRADE_TYPE.button }}
        className={HEADER_BUTTON}
      >
        <RotateCcw className="w-3 h-3" />
        Reset
      </button>
      {(onImportLut || onSaveTemplate) && (
        <>
          <button
            type="button"
            onClick={() => setOverflowOpen(open => !open)}
            disabled={disabled}
            aria-expanded={overflowOpen}
            aria-haspopup="menu"
            title="LUTs & grade templates"
            className={`${HEADER_BUTTON} !px-1.5`}
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </button>
          {overflowOpen && (
            <div
              role="menu"
              className={`absolute ${orientation === 'column' ? 'left-0' : 'right-0'} bottom-full mb-1 w-44 rounded-md border border-ink-700 bg-ink-850 shadow-xl py-1 z-50`}
            >
              {onImportLut && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setOverflowOpen(false); onImportLut(); }}
                  className="w-full px-3 py-1.5 text-left text-[11.5px] text-ink-200 hover:bg-ink-800 flex items-center gap-2"
                >
                  <Upload className="w-3.5 h-3.5 text-ink-400" />
                  Import LUT…
                </button>
              )}
              {onSaveTemplate && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setOverflowOpen(false); onSaveTemplate(); }}
                  className="w-full px-3 py-1.5 text-left text-[11.5px] text-ink-200 hover:bg-ink-800 flex items-center gap-2"
                >
                  <Save className="w-3.5 h-3.5 text-ink-400" />
                  Save as template…
                </button>
              )}
              <div className="my-1 border-t border-ink-800" />
              <button
                type="button"
                role="menuitem"
                onClick={() => { setOverflowOpen(false); onApply(GRADE_NEUTRAL); }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-bad-400 hover:bg-ink-800 flex items-center gap-2"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reset all controls
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );

  const sideSliderGroups: { title: string; names: ScalarSpec['name'][] }[] = [
    { title: 'White Balance', names: ['temperature', 'tint'] },
    { title: 'Tone & Contrast', names: ['contrast', 'pivot', 'brightness'] },
    { title: 'Color', names: ['saturation', 'hue'] },
  ];
  const title = (
    <div className="h-7 flex-shrink-0 flex items-stretch gap-2.5 pr-2 bg-ink-850 border-b border-ink-800">
      <span className="w-[3px] bg-accent-500 flex-shrink-0" aria-hidden="true" />
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <span
          className="font-display font-semibold uppercase tracking-[0.14em] text-ink-100 whitespace-nowrap"
          style={{ fontSize: GRADE_TYPE.title }}
        >
          Grade
        </span>
        <span className="text-ink-500 truncate min-w-[3em]" style={{ fontSize: GRADE_TYPE.label }}>{stepLabel}</span>
      </div>
      {scope && <GradeScopeSwitch scope={scope} disabled={disabled} />}
    </div>
  );
  const sectionTitle = (text: string) => (
    <span
      className="font-display font-semibold uppercase tracking-[0.13em] text-ink-500"
      style={{ fontSize: GRADE_TYPE.section }}
    >
      {text}
    </span>
  );

  if (orientation === 'column') {
    // The same controls, stacked in the order the work goes: match and
    // balance, then the wheels two to a row, then every slider in one column.
    return (
      <div
        className="flex-shrink-0 flex flex-col min-h-0 bg-ink-900 border-r border-ink-700 overflow-y-auto"
        style={{ width: GRADE_SIDE_DOCK_WIDTH, fontSize: SIDE_BASE_PX }}
      >
        {title}
        <div className="flex flex-col gap-2 px-3 py-2.5 border-b border-ink-850">
          {sectionTitle('Match & balance')}
          {matchToggle}
          {matchSource('w-full')}
          {autoBalance('justify-center')}
          {pickerSegmented && <div className="flex justify-center">{pickerSegmented}</div>}
        </div>
        <div className="flex flex-col gap-2 px-3 py-2.5 border-b border-ink-850">
          {sectionTitle('Wheels')}
          <div className="grid grid-cols-2 gap-y-3 justify-items-center">
            {BALL_SPECS.map(({ name, label, hint }) => (
              <Trackball
                key={name}
                name={name}
                label={label}
                hint={hint}
                value={values[name]}
                size={SIDE_BALL}
                basePx={SIDE_BASE_PX}
                disabled={disabled}
                onChange={(ball) => setBall(name, ball)}
                onCommit={onCommit}
              />
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-3 px-3 py-2.5 border-b border-ink-850">
          {sideSliderGroups.map(group => (
            <div key={group.title} className="flex flex-col gap-1.5">
              {sectionTitle(group.title)}
              <div className="flex flex-col" style={{ gap: 6 }}>
                {group.names.map(name => {
                  const spec = SCALAR_SPECS.find(s => s.name === name)!;
                  return (
                    <div key={spec.name} style={{ minHeight: toneRowHeight(SIDE_BASE_PX) }} className="grid items-center">
                      <ToneSlider
                        spec={spec}
                        value={values[spec.name]}
                        disabled={disabled}
                        onChange={(value) => setScalar(spec.name, value)}
                        onCommit={onCommit}
                        onReset={() => onApply({ ...values, [spec.name]: GRADE_NEUTRAL[spec.name] })}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between gap-1.5 px-3 py-2.5">
          {overflowMenu}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className="flex-shrink-0 flex flex-col bg-ink-900 border-t border-ink-700"
      style={{ height, fontSize: basePx }}
    >
      <div className="h-7 flex-shrink-0 flex items-stretch gap-2.5 pr-2 bg-ink-850 border-b border-ink-800">
        <span className="w-[3px] bg-accent-500 flex-shrink-0" aria-hidden="true" />
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <span
            className="font-display font-semibold uppercase tracking-[0.14em] text-ink-100 whitespace-nowrap"
            style={{ fontSize: GRADE_TYPE.title }}
          >
            Grade
          </span>
          <span className="text-ink-500 truncate min-w-[3em]" style={{ fontSize: GRADE_TYPE.label }}>{stepLabel}</span>
        </div>
        {scope && <GradeScopeSwitch scope={scope} disabled={disabled} />}

        {/* Match and balance, first and in that order: the match runs before
            the grade, and balancing is where a grade starts. They are a strip
            rather than a column because the dock's width is spoken for at a
            1200px window (see colorGradeDockLayout.test.ts), and a strip costs
            the picture nothing. */}
        <div className="flex items-center gap-1.5 self-center flex-shrink-0">
          {match && (
            <>
              {matchToggle}
              {matchSource('max-w-[13em]')}
              <span className="w-px h-4 bg-ink-750 mx-0.5" aria-hidden="true" />
            </>
          )}
          {autoBalance()}
          {pickerSegmented}
          <span className="w-px h-4 bg-ink-750 mx-0.5" aria-hidden="true" />
          {overflowMenu}
        </div>
      </div>

      <div className="flex-1 flex min-h-0">
        {/* Primaries */}
        <div className="flex-shrink-0 flex flex-col gap-1.5 px-3 py-2 border-r border-ink-850">
          {/* One line, clipped: wrapped to two, it stole a row from the balls. */}
          <span
            className="font-display font-semibold uppercase tracking-[0.13em] text-ink-500 flex items-center gap-1.5 min-w-0 whitespace-nowrap overflow-hidden"
            style={{ fontSize: GRADE_TYPE.section }}
          >
            Primaries
            <span className="normal-case tracking-normal text-ink-600 font-sans font-normal truncate">
              double-click a ball to reset
            </span>
          </span>
          <div className="flex" style={{ gap: BALL_GAP }}>
            {BALL_SPECS.map(({ name, label, hint }) => (
              <Trackball
                key={name}
                name={name}
                label={label}
                hint={hint}
                value={values[name]}
                size={ballSize}
                basePx={basePx}
                disabled={disabled}
                onChange={(ball) => setBall(name, ball)}
                onCommit={onCommit}
              />
            ))}
          </div>
        </div>

        {/* Tone — the column that used to be crushed. It takes what is left
            after the primaries and the scope, and picks a column count that
            shows all seven controls without scrolling either way. */}
        <div className="flex-1 min-w-0 flex flex-col gap-1.5 px-3 py-2 border-r border-ink-850 overflow-y-auto">
          <span
            className="font-display font-semibold uppercase tracking-[0.13em] text-ink-500"
            style={{ fontSize: GRADE_TYPE.section }}
          >
            Tone
          </span>
          {/* The rows share the height the primaries block sets, rather than
              stacking at the top of it and leaving the rest of the dock blank.
              minmax keeps the floor the height budget was computed against, so
              a seven-row column still fits; above that floor the space goes
              into the rows, and a row that fills its share is a drag target
              you can actually hit. */}
          <div
            className="grid gap-x-5 flex-1 min-h-0"
            style={{
              gridTemplateColumns: `repeat(${toneColumns}, minmax(0, 1fr))`,
              gridAutoRows: `minmax(${toneRowHeight(basePx)}px, 1fr)`,
              rowGap: toneColumns === 1 ? 4 : 6,
            }}
          >
            {SCALAR_SPECS.map(spec => (
              <ToneSlider
                key={spec.name}
                spec={spec}
                value={values[spec.name]}
                disabled={disabled}
                onChange={(value) => setScalar(spec.name, value)}
                onCommit={onCommit}
                onReset={() => onApply({ ...values, [spec.name]: GRADE_NEUTRAL[spec.name] })}
              />
            ))}
          </div>
        </div>

        {/* One scope, at the end of the dock — Resolve's position for them.
            One and not four: every scope grades the whole sample per repaint,
            so a 2x2 grid would cost four times that on every frame of a
            trackball drag. The selector stays in view instead. */}
        {scopeWidth > 0 && (
        <div className="flex-shrink-0 flex flex-col" style={{ width: scopeWidth }}>
          <div className="h-6 flex-shrink-0 flex items-center gap-2 px-2 border-b border-ink-850">
            <Gauge className="w-3 h-3 text-ink-500 flex-shrink-0" />
            <div className="flex ml-auto rounded border border-ink-750 overflow-hidden">
              {DOCK_SCOPES.map(kind => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => onDockScopeChange(kind)}
                  aria-pressed={dockScope === kind}
                  title={SCOPE_LABELS[kind]}
                  style={{ fontSize: GRADE_TYPE.hint }}
                  className={`px-1.5 py-[3px] leading-none border-r border-ink-750 last:border-r-0 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-500 ${
                    dockScope === kind ? 'bg-accent-500/16 text-accent-300' : 'text-ink-500 hover:text-ink-300'
                  }`}
                >
                  {scopeWidth >= 300 ? SCOPE_LABELS[kind] : SCOPE_LABELS[kind].slice(0, 6)}
                </button>
              ))}
            </div>
          </div>
          <Scope kind={dockScope} sample={scopeSample} values={values} className="flex-1" />
        </div>
        )}
      </div>
    </div>
  );
});
