import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClip } from '../../../src/features/editor/core.js';
import { renderTimeline } from '../../../src/features/editor/timeline.js';

/**
 * @param {string} id
 * @returns {import('../../../src/features/capture/types.js').Frame}
 */
function createMockFrame(id) {
  return {
    id,
    data: /** @type {ImageData} */ ({
      data: new Uint8ClampedArray(100 * 100 * 4),
      width: 100,
      height: 100,
    }),
    timestamp: 0,
    width: 100,
    height: 100,
  };
}

// 101 frames (indices 0..100) over a 1000px track -> exact 10px per frame
const TOTAL_FRAMES = 101;
const TRACK_LEFT = 100;
const TRACK_WIDTH = 1000;

/** @type {(() => void)[]} */
let cleanups = [];
/** @type {HTMLElement} */
let container;

/**
 * @param {import('../../../src/features/editor/types.js').FrameRange} [range]
 */
function mountTimeline(range) {
  const frames = Array.from({ length: TOTAL_FRAMES }, (_, i) => createMockFrame(String(i)));
  const clip = createClip(frames, 30);
  const onRangeChange = vi.fn();
  cleanups.push(renderTimeline(container, clip, 0, range ?? clip.selectedRange, { onRangeChange }));
  const track = /** @type {HTMLElement} */ (container.querySelector('.tl-track'));
  track.getBoundingClientRect = () =>
    /** @type {DOMRect} */ ({
      left: TRACK_LEFT,
      right: TRACK_LEFT + TRACK_WIDTH,
      width: TRACK_WIDTH,
      top: 0,
      bottom: 60,
      height: 60,
      x: TRACK_LEFT,
      y: 0,
      toJSON: () => ({}),
    });

  const handleIn = /** @type {HTMLElement} */ (container.querySelector('.tl-handle--in'));
  const handleOut = /** @type {HTMLElement} */ (container.querySelector('.tl-handle--out'));
  return { track, handleIn, handleOut, onRangeChange };
}

/**
 * @param {EventTarget} target
 * @param {'mousedown' | 'mousemove' | 'mouseup'} type
 * @param {number} clientX
 */
function fireMouse(target, type, clientX) {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX }));
}

beforeEach(() => {
  cleanups = [];
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  cleanups.forEach((fn) => {
    fn();
  });
  document.body.innerHTML = '';
});

describe('timeline outer trim handle drag offset compensation', () => {
  it('does not jump when dragging the in handle on a partial selection', () => {
    const { handleIn, onRangeChange } = mountTimeline({ start: 20, end: 80 });
    // Start edge is at TRACK_LEFT + 200 = 300; grab outer handle 12px left of edge
    const grabX = TRACK_LEFT + 200 - 12;

    fireMouse(handleIn, 'mousedown', grabX);
    // 0px pointer movement must keep start at 20 (no jump to 19)
    fireMouse(document, 'mousemove', grabX);
    expect(onRangeChange).toHaveBeenLastCalledWith({ start: 20, end: 80 });

    // Dragging right 30px advances start by exactly 3 frames
    fireMouse(document, 'mousemove', grabX + 30);
    expect(onRangeChange).toHaveBeenLastCalledWith({ start: 23, end: 80 });

    fireMouse(document, 'mouseup', grabX + 30);
  });

  it('does not jump when dragging the out handle on a partial selection', () => {
    const { handleOut, onRangeChange } = mountTimeline({ start: 20, end: 80 });
    // End edge is at TRACK_LEFT + 800 = 900; grab outer handle 12px right of edge
    const grabX = TRACK_LEFT + 800 + 12;

    fireMouse(handleOut, 'mousedown', grabX);
    // 0px pointer movement must keep end at 80 (no jump to 81)
    fireMouse(document, 'mousemove', grabX);
    expect(onRangeChange).toHaveBeenLastCalledWith({ start: 20, end: 80 });

    // Dragging left 40px reduces end by exactly 4 frames
    fireMouse(document, 'mousemove', grabX - 40);
    expect(onRangeChange).toHaveBeenLastCalledWith({ start: 20, end: 76 });

    fireMouse(document, 'mouseup', grabX - 40);
  });

  it('does not stall on the first pixels when dragging the in handle from a full selection', () => {
    const { handleIn, onRangeChange } = mountTimeline({ start: 0, end: 100 });
    // Start edge is at TRACK_LEFT (100); grab outer handle 14px outside the track
    const grabX = TRACK_LEFT - 14;

    fireMouse(handleIn, 'mousedown', grabX);
    // Moving right 10px (still 4px left of track edge!) must immediately advance to frame 1
    fireMouse(document, 'mousemove', grabX + 10);
    expect(onRangeChange).toHaveBeenLastCalledWith({ start: 1, end: 100 });

    fireMouse(document, 'mouseup', grabX + 10);
  });

  it('does not stall on the first pixels when dragging the out handle from a full selection', () => {
    const { handleOut, onRangeChange } = mountTimeline({ start: 0, end: 100 });
    // End edge is at TRACK_LEFT + TRACK_WIDTH (1100); grab outer handle 14px outside the track
    const grabX = TRACK_LEFT + TRACK_WIDTH + 14;

    fireMouse(handleOut, 'mousedown', grabX);
    // Moving left 10px (still 4px right of track edge!) must immediately reduce to frame 99
    fireMouse(document, 'mousemove', grabX - 10);
    expect(onRangeChange).toHaveBeenLastCalledWith({ start: 0, end: 99 });

    fireMouse(document, 'mouseup', grabX - 10);
  });

  it('clears drag state on mouseup so later mousemoves do not change range', () => {
    const { handleIn, onRangeChange } = mountTimeline({ start: 20, end: 80 });
    const grabX = TRACK_LEFT + 200 - 10;

    fireMouse(handleIn, 'mousedown', grabX);
    fireMouse(document, 'mousemove', grabX + 20);
    fireMouse(document, 'mouseup', grabX + 20);
    const callCount = onRangeChange.mock.calls.length;

    fireMouse(document, 'mousemove', grabX + 100);
    expect(onRangeChange).toHaveBeenCalledTimes(callCount);
  });
});
