export const TOUCH_SCRUB_HOLD_MS = 160;
export const TOUCH_SCRUB_MIN_VERTICAL_PX = 10;
export const TOUCH_SCRUB_CANCEL_HORIZONTAL_PX = 8;
export const TOUCH_SCRUB_BAILOUT_HORIZONTAL_PX = 64;

export interface TouchScrubGestureState {
  pointerId: number;
  startX: number;
  startY: number;
  startTop: number;
  itemSize: number;
  ids: string[];
  engaged: boolean;
  cancelled: boolean;
  bailedOut: boolean;
}

export function createTouchScrubGesture(params: {
  pointerId: number;
  startX: number;
  startY: number;
  startTop: number;
  itemSize: number;
  ids: string[];
}): TouchScrubGestureState {
  return {
    pointerId: params.pointerId,
    startX: params.startX,
    startY: params.startY,
    startTop: params.startTop,
    itemSize: params.itemSize,
    ids: params.ids,
    engaged: false,
    cancelled: false,
    bailedOut: false,
  };
}

export function engageTouchScrubOnHold(
  state: TouchScrubGestureState,
): TouchScrubGestureState {
  if (state.cancelled || state.engaged) return state;
  return { ...state, engaged: true };
}

export function updateTouchScrubOnMove(
  state: TouchScrubGestureState,
  clientX: number,
  clientY: number,
): TouchScrubGestureState {
  if (state.cancelled) return state;

  const dx = Math.abs(clientX - state.startX);
  const dy = Math.abs(clientY - state.startY);

  if (!state.engaged) {
    if (dx >= TOUCH_SCRUB_CANCEL_HORIZONTAL_PX && dx >= dy) {
      return { ...state, cancelled: true };
    }
    if (dy >= TOUCH_SCRUB_MIN_VERTICAL_PX && dy > dx * 1.5) {
      return { ...state, engaged: true };
    }
    return state;
  }

  const bailedOut = dx > TOUCH_SCRUB_BAILOUT_HORIZONTAL_PX;
  return bailedOut === state.bailedOut ? state : { ...state, bailedOut };
}

export function shouldCommitTouchScrub(
  state: TouchScrubGestureState | null | undefined,
  select: boolean,
): boolean {
  return Boolean(select && state && state.engaged && !state.cancelled && !state.bailedOut);
}

export function resolveTouchScrubItemId(
  state: TouchScrubGestureState,
  clientY: number,
): string | null {
  if (state.ids.length === 0 || state.itemSize <= 0) return null;
  const index = Math.floor((clientY - state.startTop) / state.itemSize);
  return state.ids[Math.max(0, Math.min(index, state.ids.length - 1))] ?? null;
}
