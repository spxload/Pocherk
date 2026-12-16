import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampPanOffset,
  clampZoom,
  computePinchZoomUpdate,
  computePointZoomUpdate,
} from './viewportGesture';

test('clampZoom bounds scale between 1.0 and 3.0', () => {
  assert.equal(clampZoom(0.5), 1);
  assert.equal(clampZoom(1.8), 1.8);
  assert.equal(clampZoom(5), 3);
});

test('clampPanOffset resets pan to (0,0) when at 1x fit scale', () => {
  assert.deepEqual(
    clampPanOffset({
      panX: -120,
      panY: -300,
      contentWidth: 360,
      contentHeight: 1500,
      viewportWidth: 390,
      viewportHeight: 600,
      scale: 1,
    }),
    { x: 0, y: 0 }
  );
});

test('clampPanOffset allows free diagonal 2D panning when zoomed in', () => {
  const clamped = clampPanOffset({
    panX: -150,
    panY: -450,
    contentWidth: 360,
    contentHeight: 1000,
    viewportWidth: 390,
    viewportHeight: 600,
    scale: 2,
  });
  assert.equal(clamped.x, -150);
  assert.equal(clamped.y, -450);

  // Prevents dragging completely off-screen
  const overDragged = clampPanOffset({
    panX: 500,
    panY: 500,
    contentWidth: 360,
    contentHeight: 1000,
    viewportWidth: 390,
    viewportHeight: 600,
    scale: 2,
  });
  assert.equal(overDragged.x, 24);
  assert.equal(overDragged.y, 24);
});

test('computePinchZoomUpdate keeps focal point anchored during two-finger zoom', () => {
  const next = computePinchZoomUpdate({
    startState: { scale: 1, panX: 0, panY: 0 },
    startDistance: 100,
    currentDistance: 200,
    focalX: 150,
    focalY: 200,
    contentWidth: 360,
    contentHeight: 1200,
    viewportWidth: 390,
    viewportHeight: 600,
  });
  assert.equal(next.scale, 2);
  assert.equal(next.panX, -150);
  assert.equal(next.panY, -200);
});

test('computePointZoomUpdate preserves scroll focal offset and resets cleanly at 1x', () => {
  const zoomed = computePointZoomUpdate({
    currentState: { scale: 1, panX: 0, panY: -250 },
    targetScale: 2,
    focalX: 195,
    focalY: 300,
    contentWidth: 390,
    contentHeight: 1600,
    viewportWidth: 390,
    viewportHeight: 600,
  });
  assert.equal(zoomed.scale, 2);
  assert.equal(zoomed.panX, -195);
  assert.equal(zoomed.panY, -800);

  const reset = computePointZoomUpdate({
    currentState: zoomed,
    targetScale: 1,
    focalX: 195,
    focalY: 300,
    contentWidth: 390,
    contentHeight: 1600,
    viewportWidth: 390,
    viewportHeight: 600,
  });
  assert.deepEqual(reset, { scale: 1, panX: 0, panY: 0 });
});
