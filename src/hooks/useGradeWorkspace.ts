// src/hooks/useGradeWorkspace.ts - The colour grading workspace: tools, scopes, layout and the preview's parking.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Filter, FilterParameterValues } from '../electron';
import type { CompareMode, PickMode } from '../components/ColorGradeOverlay';
import type { ViewerControls } from '../components/PreviewStepRail';
import type { ToolRailControls } from '../components/GradeToolRail';
import type { ScopeKind } from '../components/GradeScopes';
import { GRADE_COMPACT_BELOW, GRADE_DOCK_HEIGHT, GRADE_DOCK_COMPACT_HEIGHT, GRADE_SIDE_DOCK_WIDTH } from '../components/ColorGradeDock';
import { solveScopeColumnWidth, clampScopeColumnWidth } from '../components/GradeScopeColumn';
import { solveBlackPoint, solveWhitePoint, solveNeutral, autoBalance } from '../utils/colorGrade';
import { getPortableModelName } from '../utils/modelUtils';
import { notify } from '../utils/notifications';
import { useColorGrade } from './useColorGrade';
import { GRADE_INPUT_OUTPUT_BASE, SIDE_CHAIN_OUTPUT_BASE, isMainChainStep } from '../../electron/chainGraph';
import type { useChainPreview } from './useChainPreview';

interface UseGradeWorkspaceOptions {
  /** The step open in a visual editor, if any. */
  activeFilterEditor: Filter | null;
  activeFilterEditorId: string | null;
  setActiveFilterEditorId: (id: string | null) => void;
  onParametersChange: (filterId: string, parameters: FilterParameterValues) => void;
  filters: Filter[];
  chainPreview: ReturnType<typeof useChainPreview>;
  /** The source frame's size, for the picture's aspect. */
  cropSourceSize: { width: number; height: number } | null;
  showQueue: boolean;
  settingsWidth: number;
  timelineOpen?: boolean;
  addConsoleLog: (message: string) => void;
}

/**
 * Whether the grade's controls stand beside the picture rather than under it.
 *
 * True whenever:
 *   1. The picture keeps its full height and the scope column still fits next
 *      to it (16:9 video on 21:9/32:9), OR
 *   2. On an ultrawide viewport (pane aspect >= 1.95), standing the dock on the
 *      left alongside a 300px scope column gives a strictly LARGER video frame
 *      than stealing 198–230px vertically for a bottom dock (e.g. a 21:9 video
 *      on a 21:9 monitor, especially with the Track Editor open).
 */
export function gradeDockBeside(
  paneWidth: number,
  windowHeight: number,
  aspect: number,
  extraChromeHeight = 0,
): boolean {
  const pictureHeight = windowHeight - (45 + 37 + 41 + extraChromeHeight) - 24;
  if (solveScopeColumnWidth(paneWidth - GRADE_SIDE_DOCK_WIDTH, pictureHeight, aspect) > 0) {
    return true;
  }
  if (!(pictureHeight > 0) || !(aspect > 0) || paneWidth / Math.max(1, windowHeight) < 1.95) {
    return false;
  }
  const dockHeight = windowHeight < GRADE_COMPACT_BELOW ? GRADE_DOCK_COMPACT_HEIGHT : GRADE_DOCK_HEIGHT;
  const belowHeight = Math.max(0, pictureHeight - dockHeight);
  const minScope = 300;
  const besideWidth = Math.min(paneWidth - GRADE_SIDE_DOCK_WIDTH - minScope, pictureHeight * aspect);
  const belowWidth = Math.min(paneWidth - minScope, belowHeight * aspect);
  return besideWidth > belowWidth && besideWidth >= 480;
}

export function useGradeWorkspace({
  activeFilterEditor,
  activeFilterEditorId,
  setActiveFilterEditorId,
  onParametersChange: handleFilterParametersChange,
  filters,
  chainPreview,
  cropSourceSize,
  showQueue,
  settingsWidth,
  timelineOpen = false,
  addConsoleLog,
}: UseGradeWorkspaceOptions) {
  const { isOpen: chainPreviewOpen, select: selectChainStep } = chainPreview;

  // Colour grading. The values live in the filter's parameters; the hook holds
  // the draft while a trackball is being dragged so history records one entry
  // per gesture rather than one per pixel of travel.
  const colorGrade = useColorGrade({
    filter: activeFilterEditor,
    onParametersChange: handleFilterParametersChange,
  });
  const [gradeCompareMode, setGradeCompareMode] = useState<CompareMode>('split');
  const [holdingBefore, setHoldingBefore] = useState(false);
  const [scopeSample, setScopeSample] = useState<Float32Array | null>(null);
  const [dockScope, setDockScope] = useState<ScopeKind>('parade');
  // The grading tools live in the dock, but their state lives here: the dock
  // and the viewer overlay both read it, and it has to survive the dock
  // remounting as the layout solver moves the tools between column and row.
  const [pickMode, setPickMode] = useState<PickMode>(null);
  const [showClipping, setShowClipping] = useState(false);
  const [toolsAvailable, setToolsAvailable] = useState({ canPick: false, canShowClipping: false });
  const [windowHeight, setWindowHeight] = useState(() => window.innerHeight);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);

  useEffect(() => {
    const onResize = () => {
      setWindowHeight(window.innerHeight);
      setWindowWidth(window.innerWidth);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Grading is a mode, so on 16:9 windows the settings column folds to a strip
  // and the preview + dock take the width. On 21:9 ultrawide monitors where the
  // side dock + full-height preview + 4-up scopes STILL fit alongside the linear
  // right-hand pipeline column, keep the linear pipeline open by default.
  const [settingsRevealed, setSettingsRevealed] = useState(false);
  const extraChromeHeight = timelineOpen ? 148 : 0;
  const sourceAspect = cropSourceSize && cropSourceSize.height > 0
    ? cropSourceSize.width / cropSourceSize.height
    : 16 / 9;
  const paneWithSettings = windowWidth - 63 - (showQueue ? 240 : 0) - 5 - settingsWidth;
  const ultrawideFitsPipeline = Boolean(colorGrade.editor)
    && paneWithSettings - GRADE_SIDE_DOCK_WIDTH - 300 >= 860
    && gradeDockBeside(paneWithSettings, windowHeight, sourceAspect, extraChromeHeight);
  const gradeFocus = Boolean(colorGrade.editor) && !settingsRevealed && !ultrawideFitsPipeline;

  useEffect(() => {
    if (!colorGrade.editor) setSettingsRevealed(false);
  }, [colorGrade.editor]);

  // Where the scope column beside the picture gets its width, and why taking
  // it costs nothing. The picture is laid out object-contain, so in a pane
  // wider than the frame can use at that height the extra width goes nowhere.
  // In a 16:9 window it always is: the spare runs from 97px at 1200x675 to
  // 193px at 2560x1440 *beyond* the 380px the column asks for. So the column
  // is only ever offered out of width the picture had no use for, and it
  // disappears the moment that stops being true — a tall window, a portrait
  // source, or the settings column brought back over the top of a grade.
  // Dragged by hand this wins over the rule above, and is remembered. Null
  // means nobody has asked, so the spare-width rule keeps deciding — which is
  // also what double-clicking the handle puts it back to.
  const [scopeColumnOverride, setScopeColumnOverride] = useState<number | null>(() => {
    const stored = Number(window.localStorage.getItem('vk-scope-column-width'));
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  });

  useEffect(() => {
    if (scopeColumnOverride === null) window.localStorage.removeItem('vk-scope-column-width');
    else window.localStorage.setItem('vk-scope-column-width', String(scopeColumnOverride));
  }, [scopeColumnOverride]);

  const gradePaneWidth = windowWidth - 63
    - (showQueue ? 240 : 0)
    - (gradeFocus ? 34 : 5 + settingsWidth);

  // On a wide, short window (21:9, 32:9) the dock under the picture spends the
  // one thing that window is short of. The controls go beside the picture
  // instead, as a column, when that costs nothing: the picture still gets its
  // full height and the scope column still fits beside it. Anywhere that does
  // not hold, a 16:9 window above all, the dock stays below, because a column
  // would take width the picture or the scopes were using.
  const dockBeside = Boolean(colorGrade.editor)
    && gradeDockBeside(gradePaneWidth, windowHeight, sourceAspect, extraChromeHeight);
  // What the viewer and its scope column have once the side dock is taken out.
  const gradeViewerWidth = gradePaneWidth - (dockBeside ? GRADE_SIDE_DOCK_WIDTH : 0);

  const scopeColumnWidth = useMemo(() => {
    if (!colorGrade.editor) return 0;
    if (scopeColumnOverride !== null) {
      return clampScopeColumnWidth(scopeColumnOverride, gradeViewerWidth);
    }
    const dockHeight = dockBeside ? 0
      : windowHeight < GRADE_COMPACT_BELOW ? GRADE_DOCK_COMPACT_HEIGHT : GRADE_DOCK_HEIGHT;
    const pictureHeight = windowHeight - (45 + 37 + dockHeight + 41 + extraChromeHeight) - 24;
    const autoWidth = solveScopeColumnWidth(gradeViewerWidth, pictureHeight, sourceAspect);
    if (autoWidth > 0) return autoWidth;
    // On 21:9 ultrawides grading a 21:9 video in side-dock mode, keep a crisp 300px
    // scope column beside the picture instead of dropping scopes completely.
    if (dockBeside && gradeViewerWidth >= 900) return clampScopeColumnWidth(300, gradeViewerWidth);
    return 0;
  }, [colorGrade.editor, scopeColumnOverride, gradeViewerWidth, dockBeside, windowHeight, sourceAspect, extraChromeHeight]);

  const gradeStepLabel = useMemo(() => {
    if (!colorGrade.editor || !activeFilterEditor) return '';
    const enabled = filters
      .filter(filter => filter.enabled && isMainChainStep(filter))
      .sort((a, b) => a.order - b.order);
    const position = enabled.findIndex(filter => filter.id === activeFilterEditor.id);
    const previous = position > 0 ? enabled[position - 1] : null;
    const previousName = previous?.preset
      || (previous?.modelPath ? getPortableModelName(previous.modelPath) : null);
    if (position < 0) return 'this step is disabled';
    return previousName
      ? `step ${position + 1} of ${enabled.length} · after ${previousName}`
      : `step ${position + 1} of ${enabled.length} · from the source`;
  }, [activeFilterEditor, colorGrade.editor, filters]);

  // With a grade step open, park the session on the step BELOW it. That frame
  // is the picture entering the grade, and the shader applies the grade to it
  // on the GPU — so a trackball drag costs a draw call, not a script reload.
  // Selecting the grade's own output would show the values that were baked
  // into the script when it loaded, which is exactly the stale picture.
  // Both pickers solve the primaries ramp, not the final pixel, so contrast,
  // gamma and brightness still do what they were set to afterwards — which is
  // what a black or white point means in Resolve too.
  const handlePick = useCallback((sample: [number, number, number]) => {
    const wanted = pickMode;
    // One solve per arming, so a stray second click cannot re-solve against
    // the picture the first one just changed.
    setPickMode(null);
    if (!wanted) return;

    if (wanted === 'black') {
      const solved = solveBlackPoint(colorGrade.values, sample);
      if (!solved) {
        notify.warning(
          'Too bright for a black point',
          'That pixel is too far up the range to sit at black. Pick something in the shadows.',
        );
        return;
      }
      colorGrade.apply(solved.values);
      if (solved.clamped) {
        notify.info(
          'Black point set, partly',
          'The colour cast in those shadows is stronger than the lift ball can correct on its own.',
        );
      } else {
        addConsoleLog('Black point set from the picture');
      }
      return;
    }

    if (wanted === 'white') {
      const solved = solveWhitePoint(colorGrade.values, sample);
      if (!solved) {
        notify.warning(
          'Too dark for a white point',
          'That pixel is too far down the range to sit at white. Pick something in the highlights.',
        );
        return;
      }
      colorGrade.apply(solved.values);
      if (solved.clamped) {
        notify.info(
          'White point set, partly',
          'The colour cast in those highlights is stronger than the gain ball can correct on its own.',
        );
      } else {
        addConsoleLog('White point set from the picture');
      }
      return;
    }

    // Neutral is the odd one out: it writes the two tone sliders rather than a
    // ball, because temperature and tint are where a colour cast is stored.
    const solved = solveNeutral(colorGrade.values, sample);
    if (!solved) {
      notify.warning(
        'Nothing to balance there',
        'That pixel sits too near black or white to carry a cast. Pick something in the midtones.',
      );
      return;
    }
    colorGrade.apply(solved.values);
    if (solved.clamped) {
      notify.info(
        'Balanced, partly',
        'That cast runs further than temperature and tint reach. What is left is not a white balance error.',
      );
    } else {
      addConsoleLog(
        `Neutral picked — ${solved.values.temperature.toFixed(0)}K, tint ${solved.values.tint.toFixed(1)}`,
      );
    }
  }, [pickMode, colorGrade, addConsoleLog]);

  // Reads the two ends off the scope sample — the same 240px buffer the scopes
  // already grade, so this costs no extra readback — and solves lift and gain
  // together against them.
  const handleAutoBalance = useCallback(() => {
    const solved = autoBalance(colorGrade.values, scopeSample);
    if (!solved) {
      notify.warning(
        'Nothing to balance',
        'This frame has no usable range to read a black and a white off. Try a frame with more in it.',
      );
      return;
    }

    colorGrade.apply(solved.values);
    if (!solved.solved.black || !solved.solved.white) {
      // Half an answer is still worth having, but saying so is the difference
      // between a tool that missed and a tool that looks broken.
      const end = solved.solved.black ? 'black' : 'white';
      notify.info(
        `Only the ${end} point was set`,
        'The picture does not reach far enough the other way for both ends to be solved.',
      );
    } else if (solved.clamped) {
      notify.info(
        'Balanced, partly',
        'The cast in this frame is stronger than the lift and gain balls can correct on their own.',
      );
    } else {
      addConsoleLog('Auto balance set the black and white points from the frame');
    }
  }, [colorGrade, scopeSample, addConsoleLog]);

  // The panel reports on every frame change, so this only stores an answer
  // that actually changed — otherwise a new object each time would re-render
  // the whole grading surface behind every preview frame.
  const handleToolAvailability = useCallback((next: { canPick: boolean; canShowClipping: boolean }) => {
    setToolsAvailable(current =>
      current.canPick === next.canPick && current.canShowClipping === next.canShowClipping
        ? current
        : next);
  }, []);

  // A picker armed against a picture it can no longer be used on is a click
  // that will never land, so the panel's answer disarms it.
  useEffect(() => {
    if (!toolsAvailable.canPick) setPickMode(null);
  }, [toolsAvailable.canPick]);

  // Two groups, not one, because they are two kinds of thing. The viewer
  // controls change how the picture is shown and ride the step rail above it;
  // the tool rail changes what a click on the picture does. Auto balance is
  // neither — it is a command, and it goes to the dock header beside Reset all.
  const viewerControls = useMemo<ViewerControls>(() => ({
    compareMode: gradeCompareMode,
    onCompareModeChange: setGradeCompareMode,
    holdingBefore,
    showClipping,
    onShowClippingChange: setShowClipping,
    canShowClipping: toolsAvailable.canShowClipping,
    // Only a session can offer a choice: without one there is a single frame,
    // and the only "before" available is that frame ungraded.
    reference: chainPreview.isOpen
      ? {
          steps: chainPreview.steps.map(step => ({ index: step.index, label: step.label })),
          pinned: chainPreview.reference,
          onPin: chainPreview.setReference,
        }
      : null,
  }), [
    gradeCompareMode, holdingBefore, showClipping, toolsAvailable.canShowClipping,
    chainPreview.isOpen, chainPreview.steps, chainPreview.reference, chainPreview.setReference,
  ]);

  const toolRail = useMemo<ToolRailControls>(() => ({
    pickMode,
    onPickModeChange: setPickMode,
    canPick: toolsAvailable.canPick,
  }), [pickMode, toolsAvailable.canPick]);

  // The grade step's own output: output 0 is the source, so the main-chain
  // filter at position p produces output p + 1 (side chains sit at 1000+).
  const gradeStepOutput = useMemo(() => {
    if (!colorGrade.editor || !activeFilterEditor) return null;
    const enabled = filters
      .filter(filter => filter.enabled && isMainChainStep(filter))
      .sort((a, b) => a.order - b.order);
    const position = enabled.findIndex(filter => filter.id === activeFilterEditor.id);
    return position < 0 ? null : position + 1;
  }, [colorGrade.editor, activeFilterEditor, filters]);

  // The picture the live grade is drawn on. Normally the output entering the
  // step. With Match colours on, the match runs inside the step before the
  // grade, and the shader cannot match, so the session parks on the step's
  // grade input instead: the matched picture. A session opened before the
  // match was switched on has no such output yet, and falls back until it
  // reloads.
  const matching = activeFilterEditor?.parameters?.match_colours === true;
  const gradeUpstreamOutput = useMemo(() => {
    if (gradeStepOutput === null) return null;
    const gradeInput = GRADE_INPUT_OUTPUT_BASE + gradeStepOutput;
    return matching && chainPreview.gradeInputs.has(gradeInput) ? gradeInput : gradeStepOutput - 1;
  }, [gradeStepOutput, matching, chainPreview.gradeInputs]);

  const mainChainSteps = chainPreview.steps.filter(step => step.index < SIDE_CHAIN_OUTPUT_BASE);
  const lastChainStep = mainChainSteps.length
    ? mainChainSteps[mainChainSteps.length - 1].index
    : chainPreview.steps.length
      ? chainPreview.steps[chainPreview.steps.length - 1].index
      : null;

  // Park once per open editor, rather than on a transition.
  //
  // Watching for a change in the step was wrong in a way that showed up only
  // in the ordering people actually use: opening takes a moment, and anything
  // that set the grade step while the session was still opening left the
  // before and after values equal by the time it was open. The effect then
  // concluded nothing had changed and never selected anything, so the session
  // sat on the last step until a tab was clicked by hand.
  //
  // Keyed on the editor instead, both orderings park exactly once, and a step
  // chosen by hand afterwards is left alone.
  const parkedForRef = useRef<string | null>(null);
  const parkKey = gradeUpstreamOutput === null
    ? null
    : `${activeFilterEditorId}:${gradeUpstreamOutput}`;

  useEffect(() => {
    if (!chainPreviewOpen) {
      parkedForRef.current = null;
      return;
    }

    if (parkKey === null) {
      // The grade closed, so show the whole chain again — once.
      if (parkedForRef.current !== null && lastChainStep !== null) {
        parkedForRef.current = null;
        selectChainStep(lastChainStep);
      }
      return;
    }

    if (parkedForRef.current === parkKey) return;
    parkedForRef.current = parkKey;
    selectChainStep(gradeUpstreamOutput!);
  }, [chainPreviewOpen, parkKey, gradeUpstreamOutput, lastChainStep, selectChainStep]);

  const pickModeRef = useRef(pickMode);
  pickModeRef.current = pickMode;

  useEffect(() => {
    if (!activeFilterEditorId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
        if (pickModeRef.current !== null) {
          event.preventDefault();
          setPickMode(null);
          return;
        }
        setActiveFilterEditorId(null);
        return;
      }
      // Hold to see the frame entering this step. Ignored while typing, so a
      // "b" in the code editor or a filename never flickers the preview.
      const target = event.target as HTMLElement | null;
      const typing = target && (target.isContentEditable
        || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
      if (!typing && (event.key === 'b' || event.key === 'B')) setHoldingBefore(true);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'b' || event.key === 'B') setHoldingBefore(false);
    };
    // A window that loses focus mid-hold would otherwise stay stuck on "before".
    const onBlur = () => setHoldingBefore(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [activeFilterEditorId]);

  useEffect(() => {
    if (!colorGrade.editor) setHoldingBefore(false);
  }, [colorGrade.editor]);

  return {
    colorGrade,
    gradeCompareMode,
    holdingBefore,
    scopeSample,
    setScopeSample,
    dockScope,
    setDockScope,
    pickMode,
    showClipping,
    windowHeight,
    gradeFocus,
    setSettingsRevealed,
    scopeColumnWidth,
    setScopeColumnOverride,
    gradePaneWidth: gradeViewerWidth,
    dockBeside,
    gradeStepLabel,
    handlePick,
    handleAutoBalance,
    handleToolAvailability,
    viewerControls,
    toolRail,
    gradeUpstreamOutput,
    gradeStepOutput,
  };
}
