export interface PanOffset {
  x: number;
  y: number;
}

export interface ZoomPanState {
  scale: number; // 1.0 = fit-to-screen baseline, > 1.0 = zoomed in (up to maxScale)
  panX: number;
  panY: number;
}

export const MIN_DOCUMENT_ZOOM = 1;
export const MAX_DOCUMENT_ZOOM = 3;

export function clampZoom(scale: number): number {
  if (!Number.isFinite(scale)) return MIN_DOCUMENT_ZOOM;
  return Math.max(MIN_DOCUMENT_ZOOM, Math.min(MAX_DOCUMENT_ZOOM, scale));
}

/**
 * Clamps 2D pan offsets so a zoomed document stack can be freely moved diagonally
 * in any direction without escaping completely outside the viewport.
 */
export function clampPanOffset(params: {
  panX: number;
  panY: number;
  contentWidth: number;
  contentHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  scale: number;
}): PanOffset {
  const {
    panX,
    panY,
    contentWidth,
    contentHeight,
    viewportWidth,
    viewportHeight,
    scale,
  } = params;

  if (scale <= 1.01) {
    return { x: 0, y: 0 };
  }

  const scaledW = contentWidth * scale;
  const scaledH = contentHeight * scale;
  const pad = 24;

  // Allow panning left/right when scaled content exceeds viewportWidth
  const minX = Math.min(0, viewportWidth - scaledW - pad);
  const maxX = Math.max(0, (viewportWidth - scaledW) / 2);

  // If scaled content is wider than viewport, allow from -(scaledW - viewportWidth + pad) to +pad
  const clampedMinX = scaledW > viewportWidth ? viewportWidth - scaledW - pad : maxX;
  const clampedMaxX = scaledW > viewportWidth ? pad : maxX;

  const minY = scaledH > viewportHeight ? viewportHeight - scaledH - pad : 0;
  const maxY = scaledH > viewportHeight ? pad : 0;

  return {
    x: Math.max(clampedMinX, Math.min(clampedMaxX, Math.max(minX, panX))),
    y: Math.max(minY, Math.min(maxY, panY)),
  };
}

/**
 * Computes new zoom scale & pan offsets when pinching around a midpoint (focalX, focalY)
 * relative to the viewport's top-left corner.
 */
export function computePinchZoomUpdate(params: {
  startState: ZoomPanState;
  startDistance: number;
  currentDistance: number;
  focalX: number;
  focalY: number;
  contentWidth: number;
  contentHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}): ZoomPanState {
  const {
    startState,
    startDistance,
    currentDistance,
    focalX,
    focalY,
    contentWidth,
    contentHeight,
    viewportWidth,
    viewportHeight,
  } = params;

  if (startDistance <= 0) return startState;
  const ratio = currentDistance / startDistance;
  const nextScale = clampZoom(startState.scale * ratio);
  const scaleFactor = nextScale / startState.scale;

  // Keep the point under the user's fingers stationary during pinch
  const rawPanX = focalX - (focalX - startState.panX) * scaleFactor;
  const rawPanY = focalY - (focalY - startState.panY) * scaleFactor;

  const clamped = clampPanOffset({
    panX: rawPanX,
    panY: rawPanY,
    contentWidth,
    contentHeight,
    viewportWidth,
    viewportHeight,
    scale: nextScale,
  });

  return {
    scale: Number(nextScale.toFixed(3)),
    panX: clamped.x,
    panY: clamped.y,
  };
}

/**
 * Computes new zoom & pan when zooming to a targetScale around a focal point
 * (used for double-tap, +/- buttons, and Ctrl+wheel zoom).
 */
export function computePointZoomUpdate(params: {
  currentState: ZoomPanState;
  targetScale: number;
  focalX: number;
  focalY: number;
  contentWidth: number;
  contentHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}): ZoomPanState {
  const {
    currentState,
    targetScale,
    focalX,
    focalY,
    contentWidth,
    contentHeight,
    viewportWidth,
    viewportHeight,
  } = params;

  const nextScale = clampZoom(targetScale);
  if (nextScale <= 1.01) {
    return { scale: 1, panX: 0, panY: 0 };
  }

  const scaleFactor = nextScale / currentState.scale;
  const rawPanX = focalX - (focalX - currentState.panX) * scaleFactor;
  const rawPanY = focalY - (focalY - currentState.panY) * scaleFactor;

  const clamped = clampPanOffset({
    panX: rawPanX,
    panY: rawPanY,
    contentWidth,
    contentHeight,
    viewportWidth,
    viewportHeight,
    scale: nextScale,
  });

  return {
    scale: Number(nextScale.toFixed(3)),
    panX: clamped.x,
    panY: clamped.y,
  };
}

