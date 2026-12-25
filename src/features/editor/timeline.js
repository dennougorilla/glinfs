/**
 * Timeline Component - Direct Manipulation Design
 * Click-drag to select range, handles to fine-tune
 * @module features/editor/timeline
 */

import { isComposingEvent } from '../../shared/hotkeys.js';
import { createElement, on } from '../../shared/utils/dom.js';
import { frameToClock } from '../../shared/utils/format.js';
import { clamp } from '../../shared/utils/math.js';
import { getThumbnailSizes } from '../../shared/utils/quality-settings.js';
import { getThumbnailCache } from '../../shared/utils/thumbnail-cache.js';
import { createThumbnailCanvas } from './api.js';
import { getClipFps } from './core.js';
import {
  DEFAULT_THUMBNAIL_COUNT,
  frameToPercent,
  getOptimalThumbnailCount,
  getThumbnailFrameIndices,
  percentToFrame,
} from './timeline-mapping.js';

/**
 * @typedef {Object} TimelineHandlers
 * @property {(range: import('./types.js').FrameRange) => void} onRangeChange - Range changed
 */

/** Number of thumbnail samples to show */
const MAX_THUMBNAILS = DEFAULT_THUMBNAIL_COUNT;

/** Minimum selection width in frames */
const MIN_SELECTION_FRAMES = 2;

/**
 * Render timeline component
 * @param {HTMLElement} container
 * @param {import('./types.js').Clip} clip
 * @param {number} currentFrame
 * @param {import('./types.js').FrameRange} selectedRange
 * @param {TimelineHandlers} handlers
 * @returns {() => void} Cleanup function
 */
export function renderTimeline(container, clip, currentFrame, selectedRange, handlers) {
  const cleanups = [];
  const totalFrames = clip.frames.length;
  const fps = getClipFps(clip);
  const duration = totalFrames / fps;
  const { timeline: thumbnailSize } = getThumbnailSizes();

  // ═══════════════════════════════════════════════════════════
  // SHARED STATE - Single source of truth for range
  // ═══════════════════════════════════════════════════════════
  const state = {
    range: { ...selectedRange },
    isDraggingHandle: false,
    isDrawingSelection: false,
    activeHandle: /** @type {'start' | 'end' | null} */ (null),
    dragStartFrame: 0,
    handlePointerOffsetX: 0,
  };

  // Main timeline wrapper
  const timeline = createElement('div', {
    className: 'tl',
    role: 'slider',
    'aria-label': 'Video timeline - drag to select range',
    'aria-valuemin': '0',
    'aria-valuemax': String(totalFrames - 1),
    tabindex: '0',
  });

  // ═══════════════════════════════════════════════════════════
  // LAYER 1: Time Ruler (Top)
  // ═══════════════════════════════════════════════════════════
  const ruler = createElement('div', { className: 'tl-ruler' });

  const tickInterval = calculateTickInterval(duration);
  for (let t = 0; t <= duration; t += tickInterval) {
    const percent = (t / duration) * 100;
    const isMajor = t % (tickInterval * 2) === 0 || t === 0;

    const tick = createElement('div', {
      className: `tl-tick ${isMajor ? 'tl-tick--major' : ''}`,
      style: `left: ${percent}%`,
    });

    if (isMajor) {
      const frameAtTick = Math.round(t * fps);
      tick.appendChild(
        createElement('span', { className: 'tl-tick-label' }, [frameToClock(frameAtTick, fps)]),
      );
    }

    ruler.appendChild(tick);
  }
  timeline.appendChild(ruler);

  // ═══════════════════════════════════════════════════════════
  // LAYER 2: Main Track Area
  // ═══════════════════════════════════════════════════════════
  const track = createElement('div', { className: 'tl-track' });

  // Filmstrip background (thumbnails) - uses ThumbnailCache for performance
  const filmstrip = createElement('div', { className: 'tl-filmstrip' });
  const thumbnailCache = getThumbnailCache();
  let renderedThumbnailCount = 0;

  /**
   * Populate the filmstrip with `thumbnailCount` evenly-sampled frames.
   * Re-runs only when the target count changes (e.g. on viewport resize).
   * @param {number} thumbnailCount
   */
  const populateFilmstrip = (thumbnailCount) => {
    const thumbnailFrameIndices = getThumbnailFrameIndices(totalFrames, thumbnailCount);
    if (thumbnailFrameIndices.length === renderedThumbnailCount) return;
    renderedThumbnailCount = thumbnailFrameIndices.length;

    const fragment = document.createDocumentFragment();
    for (const i of thumbnailFrameIndices) {
      const thumb = createElement('div', {
        className: 'tl-frame',
        'data-frame': String(i),
      });

      const frame = clip.frames[i];
      if (frame) {
        try {
          // Check cache first (sync) - reuse on subsequent renders
          let canvas = thumbnailCache.get(frame.id, thumbnailSize);
          if (!canvas) {
            // Generate and cache for future renders
            canvas = createThumbnailCanvas(frame, thumbnailSize);
            thumbnailCache.addCanvas(frame.id, thumbnailSize, canvas);
          }
          // Copy canvas content using drawImage (cloneNode doesn't copy pixel data)
          const canvasClone = document.createElement('canvas');
          canvasClone.width = canvas.width;
          canvasClone.height = canvas.height;
          const cloneCtx = canvasClone.getContext('2d');
          if (cloneCtx) {
            cloneCtx.drawImage(canvas, 0, 0);
          }
          canvasClone.className = 'tl-frame-canvas';
          canvasClone.setAttribute('draggable', 'false');
          thumb.appendChild(canvasClone);
        } catch {
          // Graceful degradation - show empty frame on error
        }
      }

      fragment.appendChild(thumb);
    }

    filmstrip.replaceChildren(fragment);
  };

  track.appendChild(filmstrip);

  // ═══════════════════════════════════════════════════════════
  // LAYER 3: Selection Range with Handles
  // ═══════════════════════════════════════════════════════════
  const selectionLayer = createElement('div', { className: 'tl-selection-layer' });

  // Dimmed areas outside selection
  const dimLeft = createElement('div', { className: 'tl-dim tl-dim--left' });
  const dimRight = createElement('div', { className: 'tl-dim tl-dim--right' });
  selectionLayer.appendChild(dimLeft);
  selectionLayer.appendChild(dimRight);

  // Selection box
  const selectionBox = createElement('div', { className: 'tl-selection' });

  // Left Handle (In Point)
  const handleIn = createElement('div', {
    className: 'tl-handle tl-handle--in',
    'aria-label': 'In point',
    title: 'Drag to adjust start',
  });
  handleIn.innerHTML = `
    <div class="tl-handle-wing"></div>
    <div class="tl-handle-grip">
      <svg viewBox="0 0 8 24" fill="currentColor">
        <rect x="1" y="4" width="2" height="16" rx="1"/>
        <rect x="5" y="4" width="2" height="16" rx="1"/>
      </svg>
    </div>
  `;

  // Right Handle (Out Point)
  const handleOut = createElement('div', {
    className: 'tl-handle tl-handle--out',
    'aria-label': 'Out point',
    title: 'Drag to adjust end',
  });
  handleOut.innerHTML = `
    <div class="tl-handle-grip">
      <svg viewBox="0 0 8 24" fill="currentColor">
        <rect x="1" y="4" width="2" height="16" rx="1"/>
        <rect x="5" y="4" width="2" height="16" rx="1"/>
      </svg>
    </div>
    <div class="tl-handle-wing"></div>
  `;

  selectionBox.appendChild(handleIn);
  selectionBox.appendChild(handleOut);
  selectionLayer.appendChild(selectionBox);

  // Initial positions
  updateSelectionPositions(dimLeft, dimRight, selectionBox, state.range, totalFrames);

  track.appendChild(selectionLayer);

  // ═══════════════════════════════════════════════════════════
  // LAYER 4: Hover Time Indicator
  // ═══════════════════════════════════════════════════════════
  const hoverIndicator = createElement('div', { className: 'tl-hover' });
  hoverIndicator.innerHTML = `
    <div class="tl-hover-line"></div>
    <div class="tl-hover-time"></div>
  `;
  hoverIndicator.style.display = 'none';
  track.appendChild(hoverIndicator);

  // ═══════════════════════════════════════════════════════════
  // LAYER 5: Playhead (Current Position Indicator)
  // ═══════════════════════════════════════════════════════════
  const playhead = createElement('div', { className: 'tl-playhead' });
  playhead.innerHTML = `
    <div class="tl-playhead-head"></div>
    <div class="tl-playhead-line"></div>
  `;
  // Set initial position
  const initialPercent = frameToPercent(currentFrame, totalFrames);
  playhead.style.left = `${initialPercent}%`;
  track.appendChild(playhead);

  // ═══════════════════════════════════════════════════════════
  // LAYER 6: Draw Selection Indicator (during drag)
  // ═══════════════════════════════════════════════════════════
  const drawIndicator = createElement('div', { className: 'tl-draw-selection' });
  drawIndicator.style.display = 'none';
  track.appendChild(drawIndicator);

  timeline.appendChild(track);

  // ═══════════════════════════════════════════════════════════
  // HELPER: Convert mouse position to frame
  // ═══════════════════════════════════════════════════════════
  const getFrameFromClientX = (clientX) => {
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const x = clientX - rect.left;
    const progress = clamp(x / rect.width, 0, 1) * 100;
    return percentToFrame(progress, totalFrames);
  };

  const getFrameFromEvent = (e) => getFrameFromClientX(e.clientX);

  const getPercentFromFrame = (frame) => {
    return frameToPercent(frame, totalFrames);
  };

  // ═══════════════════════════════════════════════════════════
  // HELPER: Update range and notify
  // ═══════════════════════════════════════════════════════════
  const updateRange = (newRange) => {
    state.range = newRange;
    updateSelectionPositions(dimLeft, dimRight, selectionBox, newRange, totalFrames);
    handlers.onRangeChange(newRange);
  };

  // ═══════════════════════════════════════════════════════════
  // INTERACTIONS: Handle Dragging
  // ═══════════════════════════════════════════════════════════
  const onHandleMouseDown = (type) => (e) => {
    e.stopPropagation();
    e.preventDefault();
    state.isDraggingHandle = true;
    state.activeHandle = type;

    const rect = track.getBoundingClientRect();
    const edgeFrame = type === 'start' ? state.range.start : state.range.end;
    const edgeX = rect.left + (getPercentFromFrame(edgeFrame) / 100) * rect.width;
    state.handlePointerOffsetX = rect.width > 0 ? e.clientX - edgeX : 0;

    const handle = type === 'start' ? handleIn : handleOut;
    handle.classList.add('tl-handle--dragging');
    timeline.classList.add('tl--dragging');
    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';
  };

  const onHandleMouseMove = (e) => {
    if (!state.isDraggingHandle || !state.activeHandle) return;

    const frameIndex = getFrameFromClientX(e.clientX - state.handlePointerOffsetX);

    let activeFrame;
    if (state.activeHandle === 'start') {
      // Start handle: can't go past end - MIN_SELECTION_FRAMES
      const newStart = Math.max(0, Math.min(frameIndex, state.range.end - MIN_SELECTION_FRAMES));
      activeFrame = newStart;
      updateRange({
        start: newStart,
        end: state.range.end,
      });
    } else {
      // End handle: can't go before start + MIN_SELECTION_FRAMES
      const newEnd = Math.min(
        totalFrames - 1,
        Math.max(frameIndex, state.range.start + MIN_SELECTION_FRAMES),
      );
      activeFrame = newEnd;
      updateRange({
        start: state.range.start,
        end: newEnd,
      });
    }

    // Show hover time during drag
    hoverIndicator.style.display = 'block';
    hoverIndicator.style.left = `${getPercentFromFrame(activeFrame)}%`;
    hoverIndicator.querySelector('.tl-hover-time').textContent = frameToClock(activeFrame, fps);
  };

  const onHandleMouseUp = () => {
    if (!state.isDraggingHandle) return;

    state.isDraggingHandle = false;
    state.handlePointerOffsetX = 0;
    handleIn.classList.remove('tl-handle--dragging');
    handleOut.classList.remove('tl-handle--dragging');
    timeline.classList.remove('tl--dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    hoverIndicator.style.display = 'none';
    state.activeHandle = null;
  };

  cleanups.push(on(handleIn, 'mousedown', onHandleMouseDown('start')));
  cleanups.push(on(handleOut, 'mousedown', onHandleMouseDown('end')));
  cleanups.push(on(document, 'mousemove', onHandleMouseMove));
  cleanups.push(on(document, 'mouseup', onHandleMouseUp));

  // ═══════════════════════════════════════════════════════════
  // INTERACTIONS: Draw Selection (Drag on track)
  // ═══════════════════════════════════════════════════════════
  const onTrackMouseDown = (e) => {
    // Don't start if clicking on a handle
    if (e.target.closest('.tl-handle')) return;

    state.isDrawingSelection = true;
    state.dragStartFrame = getFrameFromEvent(e);

    timeline.classList.add('tl--drawing');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    // Show draw indicator
    const percent = getPercentFromFrame(state.dragStartFrame);
    drawIndicator.style.display = 'block';
    drawIndicator.style.left = `${percent}%`;
    drawIndicator.style.width = '0%';

    // Show time at cursor
    hoverIndicator.style.display = 'block';
    hoverIndicator.style.left = `${percent}%`;
    hoverIndicator.querySelector('.tl-hover-time').textContent = frameToClock(
      state.dragStartFrame,
      fps,
    );
  };

  const onDrawMouseMove = (e) => {
    if (!state.isDrawingSelection) return;

    const currentFrame = getFrameFromEvent(e);
    const startFrame = Math.min(state.dragStartFrame, currentFrame);
    const endFrame = Math.max(state.dragStartFrame, currentFrame);

    // Update draw indicator
    const startPercent = getPercentFromFrame(startFrame);
    const endPercent = getPercentFromFrame(endFrame);
    drawIndicator.style.left = `${startPercent}%`;
    drawIndicator.style.width = `${endPercent - startPercent}%`;

    // Update hover time
    hoverIndicator.style.left = `${getPercentFromFrame(currentFrame)}%`;
    hoverIndicator.querySelector('.tl-hover-time').textContent = frameToClock(currentFrame, fps);

    // Live update the actual selection
    if (endFrame - startFrame >= MIN_SELECTION_FRAMES) {
      updateRange({ start: startFrame, end: endFrame });
    }
  };

  const onDrawMouseUp = (e) => {
    if (!state.isDrawingSelection) return;

    const currentFrame = getFrameFromEvent(e);
    const startFrame = Math.min(state.dragStartFrame, currentFrame);
    const endFrame = Math.max(state.dragStartFrame, currentFrame);

    // Commit the selection if it's valid
    if (endFrame - startFrame >= MIN_SELECTION_FRAMES) {
      updateRange({ start: startFrame, end: endFrame });
    }

    state.isDrawingSelection = false;
    timeline.classList.remove('tl--drawing');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    drawIndicator.style.display = 'none';
    hoverIndicator.style.display = 'none';
  };

  cleanups.push(on(track, 'mousedown', onTrackMouseDown));
  cleanups.push(on(document, 'mousemove', onDrawMouseMove));
  cleanups.push(on(document, 'mouseup', onDrawMouseUp));

  // ═══════════════════════════════════════════════════════════
  // INTERACTIONS: Hover Time Display
  // ═══════════════════════════════════════════════════════════
  cleanups.push(
    on(track, 'mousemove', (e) => {
      if (state.isDraggingHandle || state.isDrawingSelection) return;

      const frameIndex = getFrameFromEvent(e);

      hoverIndicator.style.display = 'block';
      hoverIndicator.style.left = `${getPercentFromFrame(frameIndex)}%`;
      hoverIndicator.querySelector('.tl-hover-time').textContent = frameToClock(frameIndex, fps);
    }),
  );

  cleanups.push(
    on(track, 'mouseleave', () => {
      if (!state.isDraggingHandle && !state.isDrawingSelection) {
        hoverIndicator.style.display = 'none';
      }
    }),
  );

  // ═══════════════════════════════════════════════════════════
  // INTERACTIONS: Keyboard
  // ═══════════════════════════════════════════════════════════
  /**
   * Range a key would produce (Shift = 10-frame step), or null for keys the
   * timeline doesn't handle
   * @param {string} key
   * @param {number} step
   * @returns {import('./types.js').FrameRange | null}
   */
  const getKeyboardRange = (key, step) => {
    const { start, end } = state.range;
    switch (key) {
      case 'ArrowLeft':
        // Move entire selection left
        return start - step >= 0 ? { start: start - step, end: end - step } : state.range;
      case 'ArrowRight':
        // Move entire selection right
        return end + step <= totalFrames - 1
          ? { start: start + step, end: end + step }
          : state.range;
      case '[':
        // Expand selection left
        return { start: Math.max(0, start - step), end };
      case ']':
        // Expand selection right
        return { start, end: Math.min(totalFrames - 1, end + step) };
      case 'Home':
        // Select from start
        return { start: 0, end };
      case 'End':
        // Select to end
        return { start, end: totalFrames - 1 };
      default:
        return null;
    }
  };

  // The timeline claims a key only when it actually moves the range. With
  // the whole clip selected (or the range against a clip edge) the key falls
  // through to the editor's route hotkeys, so Arrow/Home/End seek the
  // playhead instead: one action per keypress, never both (#102).
  cleanups.push(
    on(timeline, 'keydown', (e) => {
      const ke = /** @type {KeyboardEvent} */ (e);
      // Ctrl/Meta/Alt combos belong to the browser; IME keystrokes are text
      if (ke.ctrlKey || ke.metaKey || ke.altKey || isComposingEvent(ke)) return;

      const next = getKeyboardRange(ke.key, ke.shiftKey ? 10 : 1);
      if (!next || (next.start === state.range.start && next.end === state.range.end)) return;

      ke.preventDefault();
      updateRange(next);
    }),
  );

  // ═══════════════════════════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════════════════════════
  container.innerHTML = '';
  container.appendChild(timeline);

  // Adapt thumbnail density to the rendered track width so narrow viewports
  // never crush thumbnails into clipped slivers.
  populateFilmstrip(getOptimalThumbnailCount(track.clientWidth, MAX_THUMBNAILS));

  if (typeof ResizeObserver === 'function') {
    const resizeObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width ?? track.clientWidth;
      populateFilmstrip(getOptimalThumbnailCount(width, MAX_THUMBNAILS));
    });
    resizeObserver.observe(track);
    cleanups.push(() => resizeObserver.disconnect());
  }

  return () => {
    cleanups.forEach((fn) => {
      fn();
    });
  };
}

/**
 * Calculate optimal tick interval based on duration
 * @param {number} duration - Duration in seconds
 * @returns {number} - Interval in seconds
 */
function calculateTickInterval(duration) {
  if (duration <= 2) return 0.5;
  if (duration <= 5) return 1;
  if (duration <= 15) return 2;
  if (duration <= 30) return 5;
  if (duration <= 60) return 10;
  return 15;
}

/**
 * Update selection and dim positions
 */
function updateSelectionPositions(dimLeft, dimRight, selectionBox, range, totalFrames) {
  const startPercent = frameToPercent(range.start, totalFrames);
  const endPercent = frameToPercent(range.end, totalFrames);

  dimLeft.style.width = `${startPercent}%`;
  dimRight.style.left = `${endPercent}%`;
  dimRight.style.width = `${100 - endPercent}%`;

  selectionBox.style.left = `${startPercent}%`;
  selectionBox.style.width = `${endPercent - startPercent}%`;
}

/**
 * Update timeline selection range (external API)
 */
export function updateTimelineRange(container, range, totalFrames) {
  const dimLeft = container.querySelector('.tl-dim--left');
  const dimRight = container.querySelector('.tl-dim--right');
  const selectionBox = container.querySelector('.tl-selection');

  if (dimLeft && dimRight && selectionBox) {
    updateSelectionPositions(
      /** @type {HTMLElement} */ (dimLeft),
      /** @type {HTMLElement} */ (dimRight),
      /** @type {HTMLElement} */ (selectionBox),
      range,
      totalFrames,
    );
  }
}

/**
 * Update playhead position (external API)
 * @param {HTMLElement} container - Timeline container element
 * @param {number} currentFrame - Current frame index
 * @param {number} totalFrames - Total number of frames
 */
export function updatePlayheadPosition(container, currentFrame, totalFrames) {
  const playhead = container.querySelector('.tl-playhead');
  if (!playhead) return;

  const percent = frameToPercent(currentFrame, totalFrames);
  /** @type {HTMLElement} */ (playhead).style.left = `${percent}%`;
}
