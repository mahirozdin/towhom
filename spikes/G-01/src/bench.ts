// SPDX-License-Identifier: AGPL-3.0-only
// G-01 scroll benchmark (P1.02): jumps to the middle of the 100k-row list, then scrolls it from script
// on every animation frame (a fast, constant fling of 64 px/frame ≈ 3,840 px/s at 60 Hz) and records
// requestAnimationFrame intervals. Script-driven scrolling re-renders on the main thread every frame,
// so it is harsher than a compositor-driven touch fling. A control phase first records idle frames
// (list mounted, nothing changing) to separate the device's own frame pacing from list work.
import { frameIntervals, frameStats, type FrameStats } from './frameStats';
import { ROW_HEIGHT } from './rows';

export interface ScrollReport {
  rowsTotal: number;
  startIndex: number;
  lastIndex: number;
  scrolledPx: number;
  pxPerFrame: number;
  maxMounted: number;
  /** Control: frames with the list mounted and nothing changing. */
  idle: FrameStats;
  stats: FrameStats;
}

function idleFrames(count: number): Promise<number[]> {
  const stamps: number[] = [];
  return new Promise((resolve) => {
    const step = (t: number) => {
      stamps.push(t);
      if (stamps.length > count) resolve(stamps);
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

export async function runScrollBench(
  scroller: HTMLElement,
  rowsTotal: number,
  opts: { frames?: number; pxPerFrame?: number; startIndex?: number; idleFrames?: number } = {},
): Promise<ScrollReport> {
  const idle = frameStats(frameIntervals(await idleFrames(opts.idleFrames ?? 120)));
  const frames = opts.frames ?? 600;
  const pxPerFrame = opts.pxPerFrame ?? 64;
  const startIndex = opts.startIndex ?? Math.floor(rowsTotal / 2);
  scroller.scrollTop = startIndex * ROW_HEIGHT;
  const startTop = scroller.scrollTop;
  const stamps: number[] = [];
  let maxMounted = 0;
  return new Promise((resolve) => {
    const step = (t: number) => {
      stamps.push(t);
      maxMounted = Math.max(maxMounted, scroller.querySelectorAll('[data-row]').length);
      if (stamps.length > frames) {
        const lastIndex = Math.floor((scroller.scrollTop + scroller.clientHeight) / ROW_HEIGHT) - 1;
        resolve({
          rowsTotal, startIndex, lastIndex, scrolledPx: Math.round(scroller.scrollTop - startTop), pxPerFrame, maxMounted, idle,
          stats: frameStats(frameIntervals(stamps)),
        });
        return;
      }
      scroller.scrollTop += pxPerFrame;
      requestAnimationFrame(step);
    };
    // Two settling frames after the jump so the first measured frame is a scroll frame, not the jump.
    requestAnimationFrame(() => requestAnimationFrame(step));
  });
}
