/**
 * Shared SVG user-coordinate geometry primitives for both render-time fast-fail
 * (render-flow.mjs) and headless Chromium verification (check-flow.mjs).
 * Zero external dependencies.
 */

export function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function roundedRectCore(r, rx = 0) {
  const rad = Math.max(0, Math.min(rx, r.w / 2, r.h / 2));
  return {
    core: { x: r.x + rad, y: r.y + rad, w: Math.max(0, r.w - 2 * rad), h: Math.max(0, r.h - 2 * rad) },
    rad,
  };
}

export function pointToSegmentDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return Math.hypot(px - x1, py - y1);
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function pointToRectDist(px, py, r) {
  const cx = clamp(px, r.x, r.x + r.w);
  const cy = clamp(py, r.y, r.y + r.h);
  return Math.hypot(px - cx, py - cy);
}

export function rectToRectDist(a, b) {
  const dx = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
  const dy = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h));
  return Math.hypot(dx, dy);
}

// Exact signed distance from point to rounded rectangle (<= 0 inside, > 0 outside)
export function pointToRoundedRectSdf(px, py, r, rx = 0) {
  const rad = Math.max(0, Math.min(rx, r.w / 2, r.h / 2));
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const qx = Math.abs(px - cx) - (r.w / 2 - rad);
  const qy = Math.abs(py - cy) - (r.h / 2 - rad);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rad;
}

export function pointToRoundedRectBoundaryDist(px, py, r, rx = 0) {
  return Math.abs(pointToRoundedRectSdf(px, py, r, rx));
}

export function segmentIntersectsRect(x1, y1, x2, y2, r) {
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const checks = [
    [-dx, x1 - r.x],
    [dx, r.x + r.w - x1],
    [-dy, y1 - r.y],
    [dy, r.y + r.h - y1],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-12) {
      if (q < 0) return false;
    } else {
      const t = q / p;
      if (p < 0) {
        if (t > t1) return false;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return false;
        if (t < t1) t1 = t;
      }
    }
  }
  return t0 <= t1;
}

export function segmentToRectDist(x1, y1, x2, y2, r) {
  if (segmentIntersectsRect(x1, y1, x2, y2, r)) return 0;
  const corners = [
    [r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h],
  ];
  let best = Math.min(pointToRectDist(x1, y1, r), pointToRectDist(x2, y2, r));
  for (let i = 0; i < 4; i += 1) {
    const [ax, ay] = corners[i];
    const [bx, by] = corners[(i + 1) % 4];
    best = Math.min(
      best,
      pointToSegmentDist(ax, ay, x1, y1, x2, y2),
      pointToSegmentDist(x1, y1, ax, ay, bx, by),
      pointToSegmentDist(x2, y2, ax, ay, bx, by),
    );
  }
  return best;
}

// Exact closed-form distance from segment to rounded rectangle (Minkowski core - radius)
export function segmentToRoundedRectDist(x1, y1, x2, y2, r, rx = 0) {
  const { core, rad } = roundedRectCore(r, rx);
  return Math.max(0, segmentToRectDist(x1, y1, x2, y2, core) - rad);
}

export function segmentIntersectsRoundedRect(x1, y1, x2, y2, r, rx = 0, inflate = 0) {
  const { core, rad } = roundedRectCore(r, rx);
  return segmentToRectDist(x1, y1, x2, y2, core) <= rad + inflate + 1e-6;
}

// Exact positive-area overlap between two rounded rectangles (touching does NOT count)
export function roundedRectsOverlap(a, b, rxA = 11, rxB = 11) {
  const ca = roundedRectCore(a, rxA);
  const cb = roundedRectCore(b, rxB);
  return rectToRectDist(ca.core, cb.core) < ca.rad + cb.rad - 1e-3;
}

export function diamondVertices(n) {
  const cx = n.x + n.w / 2;
  const cy = n.y + n.h / 2;
  return [
    [cx, n.y],
    [n.x + n.w, cy],
    [cx, n.y + n.h],
    [n.x, cy],
  ];
}

export function pointInDiamond(px, py, n, pad = 0) {
  const cx = n.x + n.w / 2;
  const cy = n.y + n.h / 2;
  const hw = n.w / 2 + pad;
  const hh = n.h / 2 + pad;
  if (hw <= 0 || hh <= 0) return false;
  return Math.abs(px - cx) / hw + Math.abs(py - cy) / hh <= 1 + 1e-6;
}

export function pointToDiamondBoundaryDist(px, py, n) {
  const verts = diamondVertices(n);
  let best = Infinity;
  for (let i = 0; i < 4; i += 1) {
    const [x1, y1] = verts[i];
    const [x2, y2] = verts[(i + 1) % 4];
    best = Math.min(best, pointToSegmentDist(px, py, x1, y1, x2, y2));
  }
  return best;
}

export function diamondOuterPolygon(n) {
  const strokeHalf = (n.strokeWidth > 0 ? n.strokeWidth : 2) / 2;
  const join = n.strokeLinejoin || 'miter';
  const miterLimit = n.strokeMiterlimit > 0 ? n.strokeMiterlimit : 4;
  if (join === 'round') return { kind: 'round', strokeHalf };

  const a = n.w / 2;
  const b = n.h / 2;
  const cx = n.x + a;
  const cy = n.y + b;
  const L = Math.hypot(a, b);
  if (a <= 1e-6 || b <= 1e-6 || L <= 1e-6) return { kind: 'round', strokeHalf };

  const nx = (strokeHalf * b) / L;
  const ny = (strokeHalf * a) / L;
  const ratioY = L / a;
  const ratioX = L / b;
  const miterY = join === 'miter' && ratioY <= miterLimit;
  const miterX = join === 'miter' && ratioX <= miterLimit;

  const verts = [];
  if (miterY) verts.push([cx, n.y - strokeHalf * ratioY]);
  else verts.push([cx - nx, n.y - ny], [cx + nx, n.y - ny]);
  if (miterX) verts.push([n.x + n.w + strokeHalf * ratioX, cy]);
  else verts.push([n.x + n.w + nx, cy - ny], [n.x + n.w + nx, cy + ny]);
  if (miterY) verts.push([cx, n.y + n.h + strokeHalf * ratioY]);
  else verts.push([cx + nx, n.y + n.h + ny], [cx - nx, n.y + n.h + ny]);
  if (miterX) verts.push([n.x - strokeHalf * ratioX, cy]);
  else verts.push([n.x - nx, cy + ny], [n.x - nx, cy - ny]);

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [vx, vy] of verts) {
    if (vx < minX) minX = vx;
    if (vy < minY) minY = vy;
    if (vx > maxX) maxX = vx;
    if (vy > maxY) maxY = vy;
  }
  return { kind: 'poly', verts, bounds: { minX, minY, maxX, maxY } };
}

export function pointInConvexPolyCW(px, py, verts) {
  for (let i = 0; i < verts.length; i += 1) {
    const [x1, y1] = verts[i];
    const [x2, y2] = verts[(i + 1) % verts.length];
    const cross = (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
    if (cross < -1e-6) return false;
  }
  return true;
}

export function pillOverlapsDiamond(pill, node, rxPill = 11) {
  const outer = diamondOuterPolygon(node);
  if (outer.kind === 'poly') {
    const { minX, minY, maxX, maxY } = outer.bounds;
    const ix = Math.min(pill.x + pill.w, maxX) - Math.max(pill.x, minX);
    const iy = Math.min(pill.y + pill.h, maxY) - Math.max(pill.y, minY);
    if (ix <= 0.01 || iy <= 0.01) return false;
    const verts = outer.verts;
    for (let i = 0; i < verts.length; i += 1) {
      const [x1, y1] = verts[i];
      const [x2, y2] = verts[(i + 1) % verts.length];
      if (segmentIntersectsRoundedRect(x1, y1, x2, y2, pill, rxPill, 0)) return true;
    }
    const pcx = pill.x + pill.w / 2;
    const pcy = pill.y + pill.h / 2;
    if (pointInConvexPolyCW(pcx, pcy, verts)) return true;
    if (pointToRoundedRectSdf(node.x + node.w / 2, node.y + node.h / 2, pill, rxPill) <= 0) return true;
    return false;
  }
  const strokeHalf = outer.strokeHalf;
  const ix = Math.min(pill.x + pill.w, node.x + node.w + strokeHalf) - Math.max(pill.x, node.x - strokeHalf);
  const iy = Math.min(pill.y + pill.h, node.y + node.h + strokeHalf) - Math.max(pill.y, node.y - strokeHalf);
  if (ix <= 0.01 || iy <= 0.01) return false;
  const verts = diamondVertices(node);
  for (let i = 0; i < 4; i += 1) {
    const [x1, y1] = verts[i];
    const [x2, y2] = verts[(i + 1) % 4];
    if (segmentIntersectsRoundedRect(x1, y1, x2, y2, pill, rxPill, strokeHalf)) return true;
  }
  const pcx = pill.x + pill.w / 2;
  const pcy = pill.y + pill.h / 2;
  if (pointInDiamond(pcx, pcy, node, strokeHalf)) return true;
  if (pointToRoundedRectSdf(node.x + node.w / 2, node.y + node.h / 2, pill, rxPill) <= 0) return true;
  return false;
}

export function nodeVisibleRect(node) {
  if (node.shape === 'double') {
    return { x: node.x - 4, y: node.y - 4, w: node.w + 8, h: node.h + 8, rx: 15 };
  }
  return { x: node.x, y: node.y, w: node.w, h: node.h, rx: 12 };
}

export function pointToOuterRectContourDist(px, py, node) {
  if (node.shape === 'diamond') return pointToDiamondBoundaryDist(px, py, node);
  const vr = nodeVisibleRect(node);
  return pointToRoundedRectBoundaryDist(px, py, vr, vr.rx);
}

export function pointToNodeContourDist(px, py, node) {
  if (node.shape === 'diamond') return pointToDiamondBoundaryDist(px, py, node);
  if (node.shape === 'double') {
    const outer = pointToRoundedRectBoundaryDist(px, py, { x: node.x - 4, y: node.y - 4, w: node.w + 8, h: node.h + 8 }, 15);
    const inner = pointToRoundedRectBoundaryDist(px, py, { x: node.x, y: node.y, w: node.w, h: node.h }, 12);
    return Math.min(outer, inner);
  }
  return pointToRoundedRectBoundaryDist(px, py, { x: node.x, y: node.y, w: node.w, h: node.h }, 12);
}

// --- Self-loop geometry & clearance constants and shared checks ---

export const SELF_LOOP_MIN_CLEARANCE = 6;
export const SELF_LOOP_MIN_ARROW_TIP_DIST = 8;
export const SELF_LOOP_MAX_RAW_EDGE_DIST = 28;
export const SELF_LOOP_SAMPLE_EPS = 0.8;
export const SELF_LOOP_MIN_PORT_SPAN = 44;
export const SELF_LOOP_CORNER_MARGIN = 6;
export const SELF_LOOP_MIN_BULGE = 34;

/**
 * Compute actual SVG marker arrow tip coordinate from path endpoint, final incoming
 * unit tangent direction, marker metadata (including refX/refY/tipX/tipY), and strokeWidth.
 */
export function computeMarkerArrowTip(endPt, tangentDir, markerMeta = {}, strokeWidth = 1.75) {
  if (!Array.isArray(endPt) || endPt.length !== 2 || !Array.isArray(tangentDir) || tangentDir.length !== 2) {
    return null;
  }
  if (markerMeta.invalidShape) return null;
  const [ex, ey] = endPt.map(Number);
  const [tx, ty] = tangentDir.map(Number);
  const len = Math.hypot(tx, ty);
  if (!Number.isFinite(ex) || !Number.isFinite(ey) || !Number.isFinite(len) || len <= 1e-9) {
    return null;
  }
  const ux = tx / len;
  const uy = ty / len;
  const nx = -uy;
  const ny = ux;
  const refX = Number.isFinite(Number(markerMeta.refX)) ? Number(markerMeta.refX) : 8.8;
  const refY = Number.isFinite(Number(markerMeta.refY)) ? Number(markerMeta.refY) : 5;
  const tipX = Number.isFinite(Number(markerMeta.tipX)) ? Number(markerMeta.tipX) : 8.8;
  const tipY = Number.isFinite(Number(markerMeta.tipY)) ? Number(markerMeta.tipY) : refY;
  const viewBoxW = Number(markerMeta.viewBoxW) > 0 ? Number(markerMeta.viewBoxW) : 10;
  const viewBoxH = Number(markerMeta.viewBoxH) > 0 ? Number(markerMeta.viewBoxH) : 10;
  const markerWidth = Number(markerMeta.markerWidth) > 0 ? Number(markerMeta.markerWidth) : 6.5;
  const markerHeight = Number(markerMeta.markerHeight) > 0 ? Number(markerMeta.markerHeight) : 6.5;
  const sw = Number(strokeWidth) > 0 ? Number(strokeWidth) : 1.75;
  const scaleX = markerMeta.markerUnits === 'userSpaceOnUse'
    ? (markerWidth / viewBoxW)
    : (markerWidth / viewBoxW) * sw;
  const scaleY = markerMeta.markerUnits === 'userSpaceOnUse'
    ? (markerHeight / viewBoxH)
    : (markerHeight / viewBoxH) * sw;
  const dxLocal = (tipX - refX) * scaleX;
  const dyLocal = (tipY - refY) * scaleY;
  return [ex + ux * dxLocal + nx * dyLocal, ey + uy * dxLocal + ny * dyLocal];
}

function pointOnExpectedVisibleSide(px, py, vr, side, tol = 2.5) {
  const minX = vr.x + vr.rx + SELF_LOOP_CORNER_MARGIN - 1e-3;
  const maxX = vr.x + vr.w - vr.rx - SELF_LOOP_CORNER_MARGIN + 1e-3;
  const minY = vr.y + vr.rx + SELF_LOOP_CORNER_MARGIN - 1e-3;
  const maxY = vr.y + vr.h - vr.rx - SELF_LOOP_CORNER_MARGIN + 1e-3;
  if (side === 'top') return Math.abs(py - vr.y) <= tol && px >= minX && px <= maxX;
  if (side === 'bottom') return Math.abs(py - (vr.y + vr.h)) <= tol && px >= minX && px <= maxX;
  if (side === 'left') return Math.abs(px - vr.x) <= tol && py >= minY && py <= maxY;
  if (side === 'right') return Math.abs(px - (vr.x + vr.w)) <= tol && py >= minY && py <= maxY;
  return false;
}

function leavesTowardExpectedSide(p0, p1, side) {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  if (side === 'top') return dy < -0.5;
  if (side === 'bottom') return dy > 0.5;
  if (side === 'left') return dx < -0.5;
  if (side === 'right') return dx > 0.5;
  return false;
}

/**
 * Shared self-loop port, arrow-tip, and label-clearance verifier for both
 * render-time fast-fail (render-lifecycle.mjs) and Chromium verification (check-lifecycle.mjs).
 */
export function checkSelfLoopLabelClearance(viewId, selfLoops) {
  const violations = [];
  for (const loop of selfLoops) {
    const label = loop.edgeId || '?';
    const side = loop.side;
    if (!['top', 'bottom', 'left', 'right'].includes(side)) {
      violations.push({ viewId, check: 'self-loop-label-occlusion', detail: `self-loop ${label} has invalid side "${side}"` });
      continue;
    }
    if (!Array.isArray(loop.pts) || loop.pts.length < 3 || !loop.stateNode) {
      violations.push({ viewId, check: 'completeness', detail: `self-loop ${label} missing valid pts or stateNode` });
      continue;
    }
    const vr = nodeVisibleRect(loop.stateNode);
    const pStart = loop.pts[0];
    const pNext = loop.pts[1];
    const pEnd = loop.pts[loop.pts.length - 1];
    const dStart = pointToOuterRectContourDist(pStart[0], pStart[1], loop.stateNode);
    const dEnd = pointToOuterRectContourDist(pEnd[0], pEnd[1], loop.stateNode);
    if (dStart > 2.5 || !pointOnExpectedVisibleSide(pStart[0], pStart[1], vr, side, 2.5)) {
      violations.push({
        viewId,
        check: 'endpoint-attachment',
        detail: `self-loop ${label} start port (${pStart[0].toFixed(1)}, ${pStart[1].toFixed(1)}) missed ${side} visible outer boundary (dist=${dStart.toFixed(2)}u)`,
      });
    }
    if (dEnd > 2.5 || !pointOnExpectedVisibleSide(pEnd[0], pEnd[1], vr, side, 2.5)) {
      violations.push({
        viewId,
        check: 'endpoint-attachment',
        detail: `self-loop ${label} end port (${pEnd[0].toFixed(1)}, ${pEnd[1].toFixed(1)}) missed ${side} visible outer boundary (dist=${dEnd.toFixed(2)}u)`,
      });
    }
    if (!leavesTowardExpectedSide(pStart, pNext, side)) {
      violations.push({
        viewId,
        check: 'self-loop-label-occlusion',
        detail: `self-loop ${label} initial segment does not exit toward declared side "${side}"`,
      });
    }
    const portSpan = Math.hypot(pEnd[0] - pStart[0], pEnd[1] - pStart[1]);
    if (portSpan < SELF_LOOP_MIN_PORT_SPAN - 1e-3) {
      violations.push({
        viewId,
        check: 'endpoint-attachment',
        detail: `self-loop ${label} port separation ${portSpan.toFixed(1)}u < ${SELF_LOOP_MIN_PORT_SPAN}u`,
      });
    }

    if (loop.hasArrow) {
      const tip = loop.arrowTip;
      if (!Array.isArray(tip) || tip.length !== 2 || !Number.isFinite(tip[0]) || !Number.isFinite(tip[1])) {
        violations.push({
          viewId,
          check: 'endpoint-attachment',
          detail: `self-loop ${label} missing valid arrowTip`,
        });
      } else {
        const dTipContour = pointToOuterRectContourDist(tip[0], tip[1], loop.stateNode);
        const dTipToEnd = Math.hypot(tip[0] - pEnd[0], tip[1] - pEnd[1]);
        if (dTipContour > 2.5 || !pointOnExpectedVisibleSide(tip[0], tip[1], vr, side, 2.5) || dTipToEnd > 2.5) {
          violations.push({
            viewId,
            check: 'endpoint-attachment',
            detail: `self-loop ${label} arrowTip (${tip[0].toFixed(1)}, ${tip[1].toFixed(1)}) detached from ${side} visible boundary (contourDist=${dTipContour.toFixed(2)}u, endDelta=${dTipToEnd.toFixed(2)}u)`,
          });
        }
        if (loop.pill?.rect) {
          const dTipPill = Math.max(0, pointToRoundedRectSdf(tip[0], tip[1], loop.pill.rect, loop.pill.rx ?? 11));
          if (dTipPill < SELF_LOOP_MIN_ARROW_TIP_DIST - 1e-6) {
            violations.push({
              viewId,
              check: 'self-loop-label-occlusion',
              detail: `self-loop ${label} pill "${loop.pill.text ?? ''}" too close to arrow tip (${dTipPill.toFixed(2)}u < ${SELF_LOOP_MIN_ARROW_TIP_DIST}u)`,
            });
          }
        }
      }
    }

    if (loop.pill?.rect) {
      let minEdgeDist = Infinity;
      for (let i = 0; i < loop.pts.length - 1; i += 1) {
        const [x1, y1] = loop.pts[i];
        const [x2, y2] = loop.pts[i + 1];
        const d = segmentToRoundedRectDist(x1, y1, x2, y2, loop.pill.rect, loop.pill.rx ?? 11);
        if (d < minEdgeDist) minEdgeDist = d;
      }
      const sw = Number(loop.strokeWidth) > 0 ? Number(loop.strokeWidth) : 1.75;
      const netClearance = minEdgeDist - (sw / 2) - SELF_LOOP_SAMPLE_EPS;
      if (netClearance < SELF_LOOP_MIN_CLEARANCE - 1e-6) {
        violations.push({
          viewId,
          check: 'self-loop-label-occlusion',
          detail: `self-loop ${label} pill "${loop.pill.text ?? ''}" net clearance ${netClearance.toFixed(3)}u < ${SELF_LOOP_MIN_CLEARANCE}u (raw d_edge=${minEdgeDist.toFixed(3)}u)`,
        });
      }
      if (minEdgeDist > SELF_LOOP_MAX_RAW_EDGE_DIST + 1e-6) {
        violations.push({
          viewId,
          check: 'self-loop-label-occlusion',
          detail: `self-loop ${label} pill "${loop.pill.text ?? ''}" raw d_edge ${minEdgeDist.toFixed(3)}u > ${SELF_LOOP_MAX_RAW_EDGE_DIST}u ownership cap`,
        });
      }
    }
  }
  return violations;
}

// --- Check 7: Edge-crosses-node (exact rounded-rect / shrunk diamond interior test) ---

function segmentsIntersect2D(ax, ay, bx, by, cx, cy, dx, dy) {
  const rX = bx - ax;
  const rY = by - ay;
  const sX = dx - cx;
  const sY = dy - cy;
  const denom = rX * sY - rY * sX;
  const qpX = cx - ax;
  const qpY = cy - ay;
  if (Math.abs(denom) < 1e-9) {
    // Collinear check
    if (Math.abs(qpX * rY - qpY * rX) > 1e-6) return false;
    const rLenSq = rX * rX + rY * rY;
    if (rLenSq < 1e-12) return pointToSegmentDist(ax, ay, cx, cy, dx, dy) <= 1e-6;
    const t0 = (qpX * rX + qpY * rY) / rLenSq;
    const t1 = ((dx - ax) * rX + (dy - ay) * rY) / rLenSq;
    return Math.max(0, Math.min(t0, t1)) <= Math.min(1, Math.max(t0, t1)) + 1e-9;
  }
  const t = (qpX * sY - qpY * sX) / denom;
  const u = (qpX * rY - qpY * rX) / denom;
  return t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9;
}

function segmentIntersectsDiamondInset(x1, y1, x2, y2, node, inset) {
  const hw = node.w / 2;
  const hh = node.h / 2;
  const L = Math.hypot(hw, hh);
  if (hw <= 1e-6 || hh <= 1e-6 || L <= 1e-6) return false;
  const H = (hw * hh) / L;
  if (H <= inset + 1e-3) return false;
  const scale = (H - inset) / H;
  const cx = node.x + hw;
  const cy = node.y + hh;
  const sHw = hw * scale;
  const sHh = hh * scale;
  const shrunk = { x: cx - sHw, y: cy - sHh, w: 2 * sHw, h: 2 * sHh };
  if (pointInDiamond(x1, y1, shrunk, 0) || pointInDiamond(x2, y2, shrunk, 0)) return true;
  const verts = diamondVertices(shrunk);
  for (let i = 0; i < 4; i += 1) {
    const [vx1, vy1] = verts[i];
    const [vx2, vy2] = verts[(i + 1) % 4];
    if (segmentsIntersect2D(x1, y1, x2, y2, vx1, vy1, vx2, vy2)) return true;
  }
  return false;
}

function segmentPenetratesNode(x1, y1, x2, y2, node, isOwnEndpoint) {
  const inset = isOwnEndpoint ? 4.5 : 1.5;
  if (node.shape === 'diamond') {
    return segmentIntersectsDiamondInset(x1, y1, x2, y2, node, inset);
  }
  // For own endpoint, use inner card rect so attaching through the 4px double ring never false-positives.
  const base = isOwnEndpoint
    ? { x: node.x, y: node.y, w: node.w, h: node.h, rx: 12 }
    : nodeVisibleRect(node);
  if (base.w <= 2 * inset + 1 || base.h <= 2 * inset + 1) return false;
  const shrunk = { x: base.x + inset, y: base.y + inset, w: base.w - 2 * inset, h: base.h - 2 * inset };
  const rx = Math.max(0, base.rx - inset);
  return segmentIntersectsRoundedRect(x1, y1, x2, y2, shrunk, rx, 0);
}

/**
 * Detect edges crossing unrelated nodes OR cutting deeply through their own endpoint node interior.
 * Works identically on spec waypoints and densely sampled rendered SVG paths.
 */
export function checkEdgesCrossNodes(viewId, edges, nodes) {
  const violations = [];
  for (const edge of edges) {
    const pts = edge.pts;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    const edgeLabel = edge.edgeId || edge.pathId || edge.id || '?';
    for (const node of nodes) {
      const isOwn = Boolean((edge.from && edge.from === node.id) || (edge.to && edge.to === node.id));
      let hit = false;
      for (let i = 0; i < pts.length - 1; i += 1) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[i + 1];
        if (segmentPenetratesNode(x1, y1, x2, y2, node, isOwn)) {
          hit = true;
          break;
        }
      }
      if (hit) {
        violations.push({
          viewId,
          check: 'edge-crosses-node',
          detail: isOwn
            ? `edge ${edgeLabel} cuts through interior of its own ${node.shape} node "${node.id}"`
            : `edge ${edgeLabel} crosses unrelated ${node.shape} node "${node.id}"`,
        });
      }
    }
  }
  return violations;
}

// --- Exact rounded-corner path commands & sampler (shared by renderer SVG d and geometry checks) ---

export function buildRoundedOrthogonalCommands(points, radius = 11) {
  if (!Array.isArray(points) || points.length < 2) {
    throw new Error('Edge points must contain at least 2 [x, y] waypoints');
  }
  const pts = points.map(([x, y]) => [Number(x), Number(y)]);
  const round1 = v => Number(v.toFixed(1));
  const cmds = [{ kind: 'M', to: pts[0] }];
  if (pts.length === 2) {
    cmds.push({ kind: 'L', to: pts[1] });
    return cmds;
  }
  for (let i = 1; i < pts.length - 1; i += 1) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    const dx1 = x1 - x0;
    const dy1 = y1 - y0;
    const dx2 = x2 - x1;
    const dy2 = y2 - y1;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    if (len1 < 0.5 || len2 < 0.5) {
      cmds.push({ kind: 'L', to: [x1, y1] });
      continue;
    }
    const r = Math.min(radius, len1 / 2, len2 / 2);
    const ax = round1(x1 - (dx1 / len1) * r);
    const ay = round1(y1 - (dy1 / len1) * r);
    const bx = round1(x1 + (dx2 / len2) * r);
    const by = round1(y1 + (dy2 / len2) * r);
    cmds.push({ kind: 'L', to: [ax, ay] });
    cmds.push({ kind: 'Q', from: [ax, ay], ctrl: [x1, y1], to: [bx, by] });
  }
  cmds.push({ kind: 'L', to: pts[pts.length - 1] });
  return cmds;
}

export function formatRoundedOrthogonalPath(points, radius = 11) {
  return buildRoundedOrthogonalCommands(points, radius)
    .map(c => {
      if (c.kind === 'M') return `M ${c.to[0]} ${c.to[1]}`;
      if (c.kind === 'L') return `L ${c.to[0]} ${c.to[1]}`;
      return `Q ${c.ctrl[0]} ${c.ctrl[1]} ${c.to[0]} ${c.to[1]}`;
    })
    .join(' ');
}

export function sampleRoundedOrthogonalPath(points, radius = 11, curveSteps = 6) {
  if (!Array.isArray(points) || points.length < 2) return [];
  const cmds = buildRoundedOrthogonalCommands(points, radius);
  const out = [];
  const pushPoint = (x, y) => {
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(x - prev[0], y - prev[1]) > 1e-6) out.push([x, y]);
  };
  // Use an even step count so t=0.5 (the exact turning extremum of a 180-deg quadratic Bezier) is always sampled.
  const steps = Math.max(2, curveSteps % 2 === 0 ? curveSteps : curveSteps + 1);
  for (const c of cmds) {
    if (c.kind === 'M' || c.kind === 'L') {
      pushPoint(c.to[0], c.to[1]);
    } else if (c.kind === 'Q') {
      const [ax, ay] = c.from;
      const [cx, cy] = c.ctrl;
      const [bx, by] = c.to;
      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps;
        const mt = 1 - t;
        const qx = mt * mt * ax + 2 * mt * t * cx + t * t * bx;
        const qy = mt * mt * ay + 2 * mt * t * cy + t * t * by;
        pushPoint(qx, qy);
      }
    }
  }
  return out;
}

// --- Check 8: Positive-length collinear / near-coincident parallel stroke overlap & 180-deg fold-back ---

function extractStraightSegments(pts, perpTol = 0.25) {
  if (!Array.isArray(pts) || pts.length < 2) return [];
  const segs = [];
  let startIdx = 0;
  let endIdx = 1;
  while (endIdx < pts.length) {
    const [sx, sy] = pts[startIdx];
    const [ex, ey] = pts[endIdx];
    const len = Math.hypot(ex - sx, ey - sy);
    if (len < 1e-6) {
      endIdx += 1;
      continue;
    }
    let nextIdx = endIdx + 1;
    while (nextIdx < pts.length) {
      const [nx, ny] = pts[nextIdx];
      const nLen = Math.hypot(nx - sx, ny - sy);
      if (nLen < 1e-6) {
        nextIdx += 1;
        continue;
      }
      // Verify monotonic forward progression (no sudden 180-degree fold-back)
      const prevDx = pts[nextIdx - 1][0] - sx;
      const prevDy = pts[nextIdx - 1][1] - sy;
      const stepDx = nx - pts[nextIdx - 1][0];
      const stepDy = ny - pts[nextIdx - 1][1];
      if (prevDx * stepDx + prevDy * stepDy < -1e-3) break;
      // Verify all intermediate points stay within perpTol of the chord (sx, sy) -> (nx, ny)
      let allClose = true;
      for (let k = startIdx + 1; k < nextIdx; k += 1) {
        const [kx, ky] = pts[k];
        const dist = Math.abs((ny - sy) * (kx - sx) - (nx - sx) * (ky - sy)) / nLen;
        if (dist > perpTol) {
          allClose = false;
          break;
        }
      }
      if (!allClose) break;
      endIdx = nextIdx;
      nextIdx += 1;
    }
    const [fx, fy] = pts[endIdx];
    if (Math.hypot(fx - sx, fy - sy) >= 1.0) {
      segs.push([sx, sy, fx, fy]);
    }
    startIdx = endIdx;
    endIdx = startIdx + 1;
  }
  return segs;
}

function collinearOverlapLength(s1, s2, maxPerpDist = 2.2) {
  const [ax1, ay1, ax2, ay2] = s1;
  const [bx1, by1, bx2, by2] = s2;
  const dx1 = ax2 - ax1;
  const dy1 = ay2 - ay1;
  const L1 = Math.hypot(dx1, dy1);
  const dx2 = bx2 - bx1;
  const dy2 = by2 - by1;
  const L2 = Math.hypot(dx2, dy2);
  if (L1 < 1.0 || L2 < 1.0) return 0;

  const ux1 = dx1 / L1;
  const uy1 = dy1 / L1;
  const ux2 = dx2 / L2;
  const uy2 = dy2 / L2;
  // Reject non-parallel segments (sin(3 deg) ~ 0.0523); perpendicular crossings have |cross| = 1
  if (Math.abs(ux1 * uy2 - uy1 * ux2) > 0.055) return 0;

  // Project s2 endpoints onto s1's local frame (origin at a1, axis u1)
  const pB1 = (bx1 - ax1) * ux1 + (by1 - ay1) * uy1;
  const pB2 = (bx2 - ax1) * ux1 + (by2 - ay1) * uy1;
  const loB = Math.min(pB1, pB2);
  const hiB = Math.max(pB1, pB2);
  const ovLo = Math.max(0, loB);
  const ovHi = Math.min(L1, hiB);
  const ovLen = ovHi - ovLo;
  if (ovLen <= 2.0) return 0;

  // Evaluate perpendicular offset at the overlap endpoints along s2
  const perpAt = proj => {
    const t = Math.abs(pB2 - pB1) < 1e-9 ? 0 : clamp((proj - pB1) / (pB2 - pB1), 0, 1);
    const px = bx1 + t * dx2;
    const py = by1 + t * dy2;
    return Math.abs((px - ax1) * (-uy1) + (py - ay1) * ux1);
  };
  const dLo = perpAt(ovLo);
  const dHi = perpAt(ovHi);
  if (Math.max(dLo, dHi) > maxPerpDist) return 0;
  return ovLen;
}

/**
 * Detect positive-length (> 2 units) collinear or near-coincident parallel stroke overlaps
 * (centerline distance <= 2.2 units) between distinct edges, as well as same-edge 180-degree
 * fold-backs (including adjacent reversing segments). Perpendicular crossings are never flagged.
 */
export function checkCollinearEdgeOverlaps(viewId, edges) {
  const violations = [];
  const prepared = edges.map(edge => ({
    label: edge.edgeId || edge.pathId || edge.id || '?',
    segs: extractStraightSegments(edge.pts),
  }));

  for (let i = 0; i < prepared.length; i += 1) {
    const a = prepared[i];
    // Self fold-back overlap (including adjacent 180-degree reversing segments)
    let selfHit = false;
    for (let s1 = 0; s1 < a.segs.length && !selfHit; s1 += 1) {
      for (let s2 = s1 + 1; s2 < a.segs.length; s2 += 1) {
        const ov = collinearOverlapLength(a.segs[s1], a.segs[s2]);
        if (ov > 2.0) {
          violations.push({
            viewId,
            check: 'edge-collinear-overlap',
            detail: `edge ${a.label} folds back and overlaps itself (collinear/near-coincident <=2.2u) for ${ov.toFixed(1)} units`,
          });
          selfHit = true;
          break;
        }
      }
    }
    // Distinct edge pairs
    for (let j = i + 1; j < prepared.length; j += 1) {
      const b = prepared[j];
      let maxOv = 0;
      for (const segA of a.segs) {
        for (const segB of b.segs) {
          const ov = collinearOverlapLength(segA, segB);
          if (ov > maxOv) maxOv = ov;
        }
      }
      if (maxOv > 2.0) {
        violations.push({
          viewId,
          check: 'edge-collinear-overlap',
          detail: `edge ${a.label} and edge ${b.label} overlap (collinear/near-coincident <=2.2u) for ${maxOv.toFixed(1)} units`,
        });
      }
    }
  }
  return violations;
}

// Runs in the browser alongside the existing SVG geometry extractors.
export function collectZonePillGeometry(svg, fallbackToGroupBox) {
  const toRect = ({ x, y, width, height }) => ({ x, y, w: width, h: height });
  const finiteRect = r => Object.values(r).every(Number.isFinite);
  const svgMatrix = svg.getScreenCTM();
  const sameCoordinates = el => {
    const matrix = el.getScreenCTM();
    // Chromium may expose the legacy SVGMatrix interface (which has no is2D member).
    if (!svgMatrix || !matrix || svgMatrix.is2D === false || matrix.is2D === false) return false;
    const { a, b, c, d, e, f } = svgMatrix.inverse().multiply(matrix);
    return [a - 1, b, c, d - 1, e, f].every(delta => Math.abs(delta) < 1e-6);
  };
  const radius = (value, axis) => value.endsWith('%')
    ? Number.parseFloat(value) * axis / 100
    : Number.parseFloat(value);
  const vb = svg.viewBox.baseVal;

  return [...svg.querySelectorAll('.layer-zones > g.zone')].map((zone, zoneIndex) => {
    const box = zone.querySelector('rect.zone-box');
    const pills = zone.querySelectorAll('rect.zone-pill');
    const labels = zone.querySelectorAll('text.zone-label');
    const label = labels[0]?.textContent.trim() ?? '';
    const rect = box || fallbackToGroupBox
      ? toRect((box ?? zone).getBBox())
      : { x: 0, y: 0, w: 0, h: 0 };
    const result = {
      zoneIndex, label, rect, pillRect: null, pillRx: null, labelBox: null,
      pillCount: pills.length, labelCount: labels.length, unmeasurableReason: null,
    };
    if (pills.length !== 1 || labels.length !== 1) return result;

    const [pill] = pills;
    const [text] = labels;
    try {
      result.pillRect = toRect(pill.getBBox());
      const { w, h } = result.pillRect;
      if (!finiteRect(result.pillRect)) {
        result.unmeasurableReason = 'invalid capsule bounding box';
      } else if (w <= 0 || h <= 0) {
        return result; // A degenerate capsule is a completeness failure.
      } else if (!sameCoordinates(pill) || (label && !sameCoordinates(text))) {
        result.unmeasurableReason = 'capsule or label has a transform relative to the SVG';
      } else {
        const { rx, ry } = getComputedStyle(pill);
        const rawX = rx === 'auto' ? (ry === 'auto' ? 0 : radius(ry, vb.height)) : radius(rx, vb.width);
        const rawY = ry === 'auto' ? rawX : radius(ry, vb.height);
        const usedX = Math.min(w / 2, rawX);
        const usedY = Math.min(h / 2, rawY);
        if (!Number.isFinite(usedX) || !Number.isFinite(usedY) || Math.abs(usedX - usedY) > 1e-6) {
          result.unmeasurableReason = 'capsule corners cannot be measured as circular arcs';
        } else {
          result.pillRx = usedX;
        }
        if (label && !result.unmeasurableReason) {
          result.labelBox = toRect(text.getBBox());
          const b = result.labelBox;
          if (!finiteRect(b) || b.w <= 0 || b.h <= 0) result.unmeasurableReason = 'invalid label bounding box';
        }
      }
    } catch (error) {
      result.unmeasurableReason = 'could not read capsule or label geometry: ' + error.message;
    }
    return result;
  });
}

function zonePillName(zone) {
  return 'zone-pill #' + (zone.zoneIndex + 1) + ' ' + JSON.stringify(zone.label);
}

export function zonePillMeasurementError(zones) {
  const zone = zones.find(z => z.unmeasurableReason);
  return zone ? zonePillName(zone) + ': ' + zone.unmeasurableReason : null;
}

export function checkZonePillGeometry(viewId, { viewBox, zones, nodes, pills, canvasTol = 0.5 }) {
  const violations = [];
  const report = (check, detail) => violations.push({ viewId, check, detail });
  const measured = [];
  for (const zone of zones) {
    const name = zonePillName(zone);
    if (zone.pillCount !== 1 || zone.labelCount !== 1) {
      report('completeness', name + ' requires one rect.zone-pill and one text.zone-label (found '
        + zone.pillCount + ' capsule(s), ' + zone.labelCount + ' label(s))');
    } else if (zone.pillRect && (zone.pillRect.w <= 0 || zone.pillRect.h <= 0)) {
      report('completeness', name + ' has a degenerate capsule');
    } else if (!zone.unmeasurableReason) {
      measured.push(zone);
    }
  }

  for (let i = 0; i < measured.length; i += 1) {
    const zone = measured[i];
    const name = zonePillName(zone);
    const { pillRect: r, pillRx: rx, labelBox } = zone;
    for (const pill of pills) {
      if (roundedRectsOverlap(r, pill.rect, rx, pill.rx)) {
        report('zone-pill-overlaps-edge-pill', name + ' overlaps edge-pill "' + pill.text + '" (' + (pill.edgeId || pill.pathId) + ')');
      }
    }
    for (let j = i + 1; j < measured.length; j += 1) {
      const other = measured[j];
      const b = other.pillRect;
      const overlaps = rx === 0 && other.pillRx === 0
        ? Math.min(r.x + r.w, b.x + b.w) > Math.max(r.x, b.x)
          && Math.min(r.y + r.h, b.y + b.h) > Math.max(r.y, b.y)
        : roundedRectsOverlap(r, b, rx, other.pillRx);
      if (overlaps) report('zone-pill-overlaps-zone-pill', name + ' overlaps ' + zonePillName(other));
    }
    for (const node of nodes) {
      const visible = nodeVisibleRect(node);
      const overlaps = node.shape === 'diamond'
        ? pillOverlapsDiamond(r, node, rx)
        : roundedRectsOverlap(r, visible, rx, visible.rx);
      if (overlaps) report('zone-pill-overlaps-node', name + ' overlaps node "' + node.id + '"');
    }
    if (r.x < viewBox.x - canvasTol || r.y < viewBox.y - canvasTol
      || r.x + r.w > viewBox.x + viewBox.w + canvasTol || r.y + r.h > viewBox.y + viewBox.h + canvasTol) {
      report('canvas-bounds', name + ' exceeds the SVG viewBox by more than ' + canvasTol + 'u');
    }
    if (labelBox) {
      const { x, y, w, h } = labelBox;
      const corners = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]];
      if (corners.some(([px, py]) => pointToRoundedRectSdf(px, py, r, rx) > 0.5)) {
        report('zone-label-overflow', name + ' does not contain its label within 0.5u');
      }
    }
  }
  return violations;
}

// Run in Chromium before collecting text bounds so a fallback font cannot certify geometry.
async function readDiagramFontStatus(timeoutMs) {
  const fonts = document.fonts;
  if (!fonts) return { timedOut: false, failedFonts: [] };
  const faces = [...fonts];
  let timer;
  try {
    const load = async () => {
      const results = await Promise.allSettled(faces.map(async face => {
        if (face.status !== 'loaded') await face.load();
      }));
      await fonts.ready;
      return {
        timedOut: false,
        failedFonts: faces.filter((face, i) => face.status === 'error' || results[i].status === 'rejected')
          .map(face => face.family || 'unknown-font'),
      };
    };
    return await Promise.race([
      load(),
      new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true, failedFonts: [] }), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function checkDiagramFonts(session, sessionId, timeoutMs, networkFailures) {
  const { timedOut, failedFonts } = await session.eval(
    '(' + readDiagramFontStatus.toString() + ')(' + timeoutMs + ')', sessionId, timeoutMs + 5000,
  );
  if (timedOut) {
    return { reason: 'font-load-timeout', detail: 'document.fonts loading did not settle within ' + timeoutMs + 'ms' };
  }
  const failures = [...failedFonts, ...networkFailures];
  if (failures.length > 0) {
    return { reason: 'font-load-failed', detail: 'Font loading failed: ' + failures.join('; ') };
  }
  await session.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))', sessionId, 5000);
  return null;
}

// --- Non-blocking layout composition metrics (INFO only, never FAIL) ---

export const DESKTOP_EMBEDDED_STAGE_WIDTH = 998;
export const DESKTOP_EMBEDDED_IFRAME_WIDTH = 1022;

export function selectDesktopEmbeddedView(views, minWidthOf = view => view.minWidth) {
  let selected;
  let best = -Infinity;
  for (const view of views) {
    const minWidth = minWidthOf(view);
    if (Number.isFinite(minWidth) && minWidth <= DESKTOP_EMBEDDED_IFRAME_WIDTH && minWidth > best) {
      selected = view;
      best = minWidth;
    }
  }
  return selected;
}

export function computeViewWidthMetrics(viewId, viewBox, minReadableWidth, checkDesktopEmbeddedWidth = true) {
  const value = Number(minReadableWidth);
  const widthMetrics = {
    width: Number(viewBox.w),
    minReadableWidth: Number.isFinite(value) && value > 0 ? Math.ceil(value) : null,
  };
  const advisories = [];
  if (checkDesktopEmbeddedWidth && widthMetrics.minReadableWidth > DESKTOP_EMBEDDED_STAGE_WIDTH) {
    advisories.push({
      severity: 'INFO',
      viewId,
      check: 'desktop-embedded-width',
      detail: 'minReadableWidth=' + widthMetrics.minReadableWidth + 'px; referenceStageWidth='
        + DESKTOP_EMBEDDED_STAGE_WIDTH + 'px at iframeWidth=' + DESKTOP_EMBEDDED_IFRAME_WIDTH + 'px',
    });
  }
  return { layoutMetrics: widthMetrics, advisories };
}

export function computeViewLayoutMetrics(viewId, viewBox, {
  zones = [], nodes = [], edges = [], pills = [], minReadableWidth, checkDesktopEmbeddedWidth,
} = {}) {
  const { layoutMetrics: widthMetrics, advisories } = computeViewWidthMetrics(
    viewId, viewBox, minReadableWidth, checkDesktopEmbeddedWidth,
  );
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expandRect = r => {
    if (!r) return;
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.w > maxX) maxX = r.x + r.w;
    if (r.y + r.h > maxY) maxY = r.y + r.h;
  };
  for (const z of zones) expandRect(z.rect ?? { x: Number(z.x), y: Number(z.y), w: Number(z.w), h: Number(z.h) });
  for (const n of nodes) {
    const r = n.shape === 'diamond' ? { x: Number(n.x), y: Number(n.y), w: Number(n.w), h: Number(n.h) } : nodeVisibleRect({
      shape: n.shape ?? 'card', x: Number(n.x), y: Number(n.y), w: Number(n.w), h: Number(n.h),
    });
    expandRect(r);
  }
  for (const p of pills) expandRect(p.rect);
  for (const e of edges) {
    if (e.bbox) expandRect(e.bbox);
    else if (Array.isArray(e.pts)) {
      for (const [px, py] of e.pts) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
    }
  }

  if (!Number.isFinite(minX)) {
    return {
      layoutMetrics: { leftMargin: 0, rightMargin: 0, topMargin: 0, bottomMargin: 0, horizontalOffset: 0, horizontalOffsetPct: 0, ...widthMetrics },
      advisories,
    };
  }
  const leftMargin = Number((minX - viewBox.x).toFixed(1));
  const rightMargin = Number(((viewBox.x + viewBox.w) - maxX).toFixed(1));
  const topMargin = Number((minY - viewBox.y).toFixed(1));
  const bottomMargin = Number(((viewBox.y + viewBox.h) - maxY).toFixed(1));
  const horizontalOffset = Number(Math.abs(leftMargin - rightMargin).toFixed(1));
  const horizontalOffsetPct = viewBox.w > 0 ? Number(((horizontalOffset / viewBox.w) * 100).toFixed(2)) : 0;

  if (horizontalOffset > 20 && horizontalOffsetPct > 5) {
    advisories.push({
      severity: 'INFO',
      viewId,
      check: 'layout-horizontal-eccentricity',
      detail: `leftMargin=${leftMargin}, rightMargin=${rightMargin} (offset=${horizontalOffset} units / ${horizontalOffsetPct}% of viewBox width; advisory only — asymmetric flows are allowed)`,
    });
  }
  return {
    layoutMetrics: { leftMargin, rightMargin, topMargin, bottomMargin, horizontalOffset, horizontalOffsetPct, ...widthMetrics },
    advisories,
  };
}

// --- Sequence diagram geometry constants & shared verifier ---

export const SEQ_MIN_LABEL_CLEARANCE = 4;
export const SEQ_MIN_ARROW_CLEARANCE = 3;
export const SEQ_MIN_ARROW_TIP_CLEARANCE = 4;
export const SEQ_SELF_MIN_BULGE = 28;
export const SEQ_SELF_MIN_SPAN = 28;
export const SEQ_FRAG_INNER_PAD = 8;
export const SEQ_LAYOUT_TARGET_H_MARGIN = 6;
export const SEQ_LAYOUT_TARGET_V_MARGIN = 5;
export const SEQ_FRAG_LAYOUT_PAD = 10;

/**
 * Compute world-space bounding box of a rendered SVG marker given endpoint, incoming
 * tangent direction, marker metadata (including local shape extrema), and strokeWidth.
 */
export function computeMarkerArrowEnvelope(endPt, tangentDir, markerMeta = {}, strokeWidth = 1.75) {
  const tip = computeMarkerArrowTip(endPt, tangentDir, markerMeta, strokeWidth);
  if (!tip) return null;
  const [ex, ey] = endPt.map(Number);
  const [tx, ty] = tangentDir.map(Number);
  const len = Math.hypot(tx, ty);
  if (len <= 1e-9) return null;
  const ux = tx / len;
  const uy = ty / len;
  const nx = -uy;
  const ny = ux;
  const refX = Number.isFinite(Number(markerMeta.refX)) ? Number(markerMeta.refX) : 8.8;
  const refY = Number.isFinite(Number(markerMeta.refY)) ? Number(markerMeta.refY) : 5;
  const viewBoxW = Number(markerMeta.viewBoxW) > 0 ? Number(markerMeta.viewBoxW) : 10;
  const viewBoxH = Number(markerMeta.viewBoxH) > 0 ? Number(markerMeta.viewBoxH) : 10;
  const markerWidth = Number(markerMeta.markerWidth) > 0 ? Number(markerMeta.markerWidth) : 6.5;
  const markerHeight = Number(markerMeta.markerHeight) > 0 ? Number(markerMeta.markerHeight) : 6.5;
  const sw = Number(strokeWidth) > 0 ? Number(strokeWidth) : 1.75;
  const scaleX = markerMeta.markerUnits === 'userSpaceOnUse'
    ? (markerWidth / viewBoxW)
    : (markerWidth / viewBoxW) * sw;
  const scaleY = markerMeta.markerUnits === 'userSpaceOnUse'
    ? (markerHeight / viewBoxH)
    : (markerHeight / viewBoxH) * sw;

  const minLX = Number.isFinite(Number(markerMeta.minX)) ? Number(markerMeta.minX) : 1.2;
  const maxLX = Number.isFinite(Number(markerMeta.maxX)) ? Number(markerMeta.maxX) : 8.8;
  const minLY = Number.isFinite(Number(markerMeta.minY)) ? Number(markerMeta.minY) : 1.4;
  const maxLY = Number.isFinite(Number(markerMeta.maxY)) ? Number(markerMeta.maxY) : 8.6;
  const corners = [
    [minLX, minLY], [maxLX, minLY], [maxLX, maxLY], [minLX, maxLY],
  ];
  let minX = tip[0];
  let minY = tip[1];
  let maxX = tip[0];
  let maxY = tip[1];
  for (const [lx, ly] of corners) {
    const dx = (lx - refX) * scaleX;
    const dy = (ly - refY) * scaleY;
    const wx = ex + ux * dx + nx * dy;
    const wy = ey + uy * dx + ny * dy;
    if (wx < minX) minX = wx;
    if (wy < minY) minY = wy;
    if (wx > maxX) maxX = wx;
    if (wy > maxY) maxY = wy;
  }
  return { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) };
}

function pointToExpectedTargetDist(pt, target) {
  if (!pt || !target) return Infinity;
  if (target.isHeaderTarget && target.headerRect) {
    const hr = target.headerRect;
    const dx = target.side === 'left'
      ? Math.abs(pt[0] - hr.x)
      : target.side === 'right'
        ? Math.abs(pt[0] - (hr.x + hr.w))
        : Math.min(Math.abs(pt[0] - hr.x), Math.abs(pt[0] - (hr.x + hr.w)));
    const dy = pt[1] < hr.y ? hr.y - pt[1] : (pt[1] > hr.y + hr.h ? pt[1] - (hr.y + hr.h) : 0);
    return Math.hypot(dx, dy);
  }
  const dx = Math.abs(pt[0] - target.x);
  const yLo = Number.isFinite(target.yMin) ? target.yMin : -Infinity;
  const yHi = Number.isFinite(target.yMax) ? target.yMax : Infinity;
  const dy = pt[1] < yLo ? yLo - pt[1] : (pt[1] > yHi ? pt[1] - yHi : 0);
  return Math.hypot(dx, dy);
}

function verticalIntervalsOverlap(y1a, y2a, y1b, y2b, pad = 0) {
  return Math.min(y2a, y2b) - Math.max(y1a, y1b) > -pad;
}

/**
 * Shared sequence-diagram geometry verifier for both Node render-time fast-fail
 * (render-sequence.mjs) and headless Chromium verification (check-sequence.mjs).
 */
export function checkSequenceLayoutGeometry(viewId, geom) {
  const violations = [];
  const {
    participants = [],
    mirrors = [],
    lifelines = [],
    activations = [],
    messages = [],
    labels = [],
    guards = [],
    fragments = [],
  } = geom || {};

  const partMap = new Map(participants.map(p => [p.id, p]));
  const lifeMap = new Map(lifelines.map(l => [l.participantId, l]));
  const msgMap = new Map(messages.map(m => [m.id, m]));
  const fragMap = new Map(fragments.map(f => [f.id, f]));

  // 1. Lifeline, mirror, and activation alignment
  for (const p of participants) {
    const ll = lifeMap.get(p.id);
    if (!ll) {
      violations.push({ viewId, check: 'lifeline-alignment', detail: `participant "${p.id}" missing lifeline` });
      continue;
    }
    const cx = p.x + p.w / 2;
    if (Math.abs(cx - ll.x) > 1.5) {
      violations.push({
        viewId,
        check: 'lifeline-alignment',
        detail: `participant "${p.id}" header centerX=${cx.toFixed(1)} misaligned with lifeline x=${ll.x.toFixed(1)}`,
      });
    }
    const headerBottom = p.y + p.h;
    if (Math.abs(ll.y1 - headerBottom) > 2.5) {
      violations.push({
        viewId,
        check: 'lifeline-alignment',
        detail: `participant "${p.id}" lifeline top y=${ll.y1.toFixed(1)} detached from header bottom ${headerBottom.toFixed(1)}`,
      });
    }
    if (ll.hasDestroy) {
      if (!ll.destroyMark || Math.abs(ll.destroyMark.x - ll.x) > 1.5 || Math.abs(ll.destroyMark.y - ll.y2) > 2.5) {
        violations.push({
          viewId,
          check: 'lifeline-alignment',
          detail: `destroyed participant "${p.id}" missing centered X mark at lifeline end`,
        });
      }
      if (mirrors.some(m => m.participantId === p.id)) {
        violations.push({
          viewId,
          check: 'lifeline-alignment',
          detail: `destroyed participant "${p.id}" must not render a bottom mirror`,
        });
      }
    }
  }

  for (const mir of mirrors) {
    const ll = lifeMap.get(mir.participantId);
    if (!ll) continue;
    const cx = mir.x + mir.w / 2;
    if (Math.abs(cx - ll.x) > 1.5 || Math.abs(mir.y - ll.y2) > 2.5) {
      violations.push({
        viewId,
        check: 'lifeline-alignment',
        detail: `mirror for "${mir.participantId}" misaligned with lifeline (cx=${cx.toFixed(1)}, mirY=${mir.y.toFixed(1)}, llX=${ll.x.toFixed(1)}, llY2=${ll.y2.toFixed(1)})`,
      });
    }
  }

  for (const act of activations) {
    const ll = lifeMap.get(act.participantId);
    if (!ll) {
      violations.push({ viewId, check: 'lifeline-alignment', detail: `activation "${act.id}" references unknown participant "${act.participantId}"` });
      continue;
    }
    const expectedX = ll.x - act.w / 2 + (act.level ?? 0) * 6;
    if (Math.abs(act.x - expectedX) > 2.0) {
      violations.push({
        viewId,
        check: 'lifeline-alignment',
        detail: `activation "${act.id}" x=${act.x.toFixed(1)} misaligned with lifeline/level expected x=${expectedX.toFixed(1)}`,
      });
    }
    if (act.y < ll.y1 - 1.5 || act.y + act.h > ll.y2 + 1.5) {
      violations.push({
        viewId,
        check: 'lifeline-alignment',
        detail: `activation "${act.id}" [${act.y.toFixed(1)}, ${(act.y + act.h).toFixed(1)}] extends outside lifeline [${ll.y1.toFixed(1)}, ${ll.y2.toFixed(1)}]`,
      });
    }
  }

  // 2. Message monotonic order, endpoint attachment, arrowTip, and self-call clearance
  const orderedMsgs = [...messages].sort((a, b) => a.step - b.step);
  let prevY = -Infinity;
  for (const m of orderedMsgs) {
    const pts = m.pts;
    if (!Array.isArray(pts) || pts.length < 2) {
      violations.push({ viewId, check: 'completeness', detail: `message "${m.id}" missing valid path points` });
      continue;
    }
    const pStart = pts[0];
    const pEnd = pts[pts.length - 1];
    const msgY = pStart[1];
    if (!(msgY > prevY + 3.5)) {
      violations.push({
        viewId,
        check: 'message-order-and-endpoint',
        detail: `message "${m.id}" y=${msgY.toFixed(1)} is not strictly below previous message y=${prevY.toFixed(1)}`,
      });
    }
    prevY = m.kind === 'self' ? Math.max(msgY, pEnd[1]) : msgY;

    const dStart = pointToExpectedTargetDist(pStart, m.expectedStartRange);
    const dEnd = pointToExpectedTargetDist(pEnd, m.expectedEndRange);
    if (dStart > 2.5) {
      violations.push({
        viewId,
        check: 'message-order-and-endpoint',
        detail: `message "${m.id}" start (${pStart[0].toFixed(1)}, ${pStart[1].toFixed(1)}) missed source edge by ${dStart.toFixed(2)}u`,
      });
    }
    if (dEnd > 2.5) {
      violations.push({
        viewId,
        check: 'message-order-and-endpoint',
        detail: `message "${m.id}" end (${pEnd[0].toFixed(1)}, ${pEnd[1].toFixed(1)}) missed target edge by ${dEnd.toFixed(2)}u`,
      });
    }

    if (m.hasArrow) {
      if (!Array.isArray(m.arrowTip) || m.arrowTip.length !== 2 || !Number.isFinite(m.arrowTip[0]) || !Number.isFinite(m.arrowTip[1])) {
        violations.push({
          viewId,
          check: 'message-order-and-endpoint',
          detail: `verified message "${m.id}" missing valid computed arrowTip`,
        });
      } else {
        const dTipToEnd = Math.hypot(m.arrowTip[0] - pEnd[0], m.arrowTip[1] - pEnd[1]);
        const dTipToTarget = pointToExpectedTargetDist(m.arrowTip, m.expectedEndRange);
        if (dTipToEnd > 2.5 || dTipToTarget > 2.5) {
          violations.push({
            viewId,
            check: 'message-order-and-endpoint',
            detail: `verified message "${m.id}" arrowTip (${m.arrowTip[0].toFixed(1)}, ${m.arrowTip[1].toFixed(1)}) detached from target edge (tipToEnd=${dTipToEnd.toFixed(2)}u, tipToTarget=${dTipToTarget.toFixed(2)}u)`,
          });
        }
      }
    }

    if (m.kind === 'self') {
      if (m.from !== m.to) {
        violations.push({
          viewId,
          check: 'message-order-and-endpoint',
          detail: `self message "${m.id}" must have from === to`,
        });
      }
      const maxX = Math.max(...pts.map(p => p[0]));
      const bulge = maxX - pStart[0];
      const span = Math.abs(pEnd[1] - pStart[1]);
      if (bulge < SEQ_SELF_MIN_BULGE - 0.5) {
        violations.push({
          viewId,
          check: 'message-order-and-endpoint',
          detail: `self message "${m.id}" bulge ${bulge.toFixed(1)}u < ${SEQ_SELF_MIN_BULGE}u`,
        });
      }
      if (span < SEQ_SELF_MIN_SPAN - 0.5) {
        violations.push({
          viewId,
          check: 'message-order-and-endpoint',
          detail: `self message "${m.id}" vertical span ${span.toFixed(1)}u < ${SEQ_SELF_MIN_SPAN}u`,
        });
      }
      if (Number.isFinite(m.rightNeighborEdgeX) && maxX > m.rightNeighborEdgeX - 6 + 1e-3) {
        violations.push({
          viewId,
          check: 'message-order-and-endpoint',
          detail: `self message "${m.id}" right bulge x=${maxX.toFixed(1)} intrudes within 6u of right neighbor edge x=${m.rightNeighborEdgeX.toFixed(1)}`,
        });
      }
    }
  }

  // 3. Label cushion & fragment guard clearance against headers, lifelines, activations, arrows, arrowTips, dividers, and each other
  const boxItems = [
    ...labels.map(l => ({ ...l, itemKind: 'label' })),
    ...guards.map(g => ({ ...g, itemKind: 'guard' })),
  ];

  for (const b of boxItems) {
    const r = b.rect;
    if (!r) continue;
    const rx = b.rx ?? 6;
    const tag = `${b.itemKind} "${b.text ?? b.id}"`;

    for (const p of participants) {
      if (roundedRectsOverlap(r, { x: p.x, y: p.y, w: p.w, h: p.h }, rx, 10)) {
        violations.push({ viewId, check: 'label-and-guard-clearance', detail: `${tag} overlaps participant "${p.id}" header` });
      }
    }
    for (const mir of mirrors) {
      if (roundedRectsOverlap(r, { x: mir.x, y: mir.y, w: mir.w, h: mir.h }, rx, 7)) {
        violations.push({ viewId, check: 'label-and-guard-clearance', detail: `${tag} overlaps participant "${mir.participantId}" mirror` });
      }
    }

    for (const ll of lifelines) {
      if (verticalIntervalsOverlap(r.y, r.y + r.h, ll.y1, ll.y2, 0)) {
        const horizDist = ll.x < r.x ? r.x - ll.x : (ll.x > r.x + r.w ? ll.x - (r.x + r.w) : 0);
        if (horizDist < SEQ_MIN_LABEL_CLEARANCE - 1e-3) {
          violations.push({
            viewId,
            check: 'label-and-guard-clearance',
            detail: `${tag} too close/crossed by lifeline "${ll.participantId}" (dist=${horizDist.toFixed(2)}u < ${SEQ_MIN_LABEL_CLEARANCE}u)`,
          });
        }
      }
    }

    for (const act of activations) {
      if (verticalIntervalsOverlap(r.y, r.y + r.h, act.y, act.y + act.h, 0)) {
        const horizDist = act.x + act.w <= r.x
          ? r.x - (act.x + act.w)
          : (r.x + r.w <= act.x ? act.x - (r.x + r.w) : 0);
        if (horizDist < SEQ_MIN_LABEL_CLEARANCE - 1e-3) {
          violations.push({
            viewId,
            check: 'label-and-guard-clearance',
            detail: `${tag} too close/overlaps activation "${act.id}" (dist=${horizDist.toFixed(2)}u < ${SEQ_MIN_LABEL_CLEARANCE}u)`,
          });
        }
      }
    }

    for (const frag of fragments) {
      if (frag.tagRect && rectToRectDist(r, frag.tagRect) < 2 - 1e-3) {
        violations.push({
          viewId,
          check: 'label-and-guard-clearance',
          detail: `${tag} overlaps fragment "${frag.id}" operator tag`,
        });
      }
      for (const div of frag.dividers ?? []) {
        const dDiv = segmentToRoundedRectDist(div.x1, div.y, div.x2, div.y, r, rx);
        if (dDiv < SEQ_MIN_ARROW_CLEARANCE - 1e-3) {
          violations.push({
            viewId,
            check: 'label-and-guard-clearance',
            detail: `${tag} too close to fragment "${frag.id}" operand divider (dist=${dDiv.toFixed(2)}u < ${SEQ_MIN_ARROW_CLEARANCE}u)`,
          });
        }
      }
    }

    for (const m of messages) {
      if (!Array.isArray(m.pts) || m.pts.length < 2) continue;
      let minSeg = Infinity;
      for (let i = 0; i < m.pts.length - 1; i += 1) {
        const d = segmentToRoundedRectDist(m.pts[i][0], m.pts[i][1], m.pts[i + 1][0], m.pts[i + 1][1], r, rx);
        if (d < minSeg) minSeg = d;
      }
      if (minSeg < SEQ_MIN_ARROW_CLEARANCE - 1e-3) {
        violations.push({
          viewId,
          check: 'label-and-guard-clearance',
          detail: `${tag} clears message "${m.id}" path by only ${minSeg.toFixed(2)}u (< ${SEQ_MIN_ARROW_CLEARANCE}u)`,
        });
      }
      if (m.hasArrow && Array.isArray(m.arrowTip)) {
        const dTip = Math.max(0, pointToRoundedRectSdf(m.arrowTip[0], m.arrowTip[1], r, rx));
        if (dTip < SEQ_MIN_ARROW_TIP_CLEARANCE - 1e-3) {
          violations.push({
            viewId,
            check: 'label-and-guard-clearance',
            detail: `${tag} too close to message "${m.id}" arrowTip (dist=${dTip.toFixed(2)}u < ${SEQ_MIN_ARROW_TIP_CLEARANCE}u)`,
          });
        }
      }
      if (m.hasArrow && m.arrowEnvelope) {
        const dEnv = rectToRectDist(r, m.arrowEnvelope);
        if (dEnv < SEQ_MIN_ARROW_CLEARANCE - 1e-3) {
          violations.push({
            viewId,
            check: 'label-and-guard-clearance',
            detail: `${tag} collides with message "${m.id}" arrowhead envelope (dist=${dEnv.toFixed(2)}u < ${SEQ_MIN_ARROW_CLEARANCE}u)`,
          });
        }
      }
    }
  }

  for (let i = 0; i < boxItems.length; i += 1) {
    const a = boxItems[i];
    if (!a.rect) continue;
    for (let j = i + 1; j < boxItems.length; j += 1) {
      const b = boxItems[j];
      if (!b.rect) continue;
      if (rectToRectDist(a.rect, b.rect) < 2 - 1e-3) {
        violations.push({
          viewId,
          check: 'label-and-guard-clearance',
          detail: `${a.itemKind} "${a.text ?? a.id}" overlaps ${b.itemKind} "${b.text ?? b.id}"`,
        });
      }
    }
  }

  // 4. Fragment containment, nested padding, non-nested isolation, and divider clearances
  for (const frag of fragments) {
    const fr = frag.rect;
    if (!fr) continue;
    const minPad = SEQ_FRAG_INNER_PAD - 0.5;
    let minStep = Infinity;
    let maxStep = -Infinity;

    for (const mid of frag.memberMsgIds ?? []) {
      const m = msgMap.get(mid);
      if (!m || !Array.isArray(m.pts)) continue;
      if (m.step < minStep) minStep = m.step;
      if (m.step > maxStep) maxStep = m.step;
      for (const [px, py] of m.pts) {
        if (px < fr.x + minPad || px > fr.x + fr.w - minPad || py < fr.y + minPad || py > fr.y + fr.h - minPad) {
          violations.push({
            viewId,
            check: 'fragment-containment',
            detail: `fragment "${frag.id}" fails >= ${SEQ_FRAG_INNER_PAD}u containment of message "${mid}" point (${px.toFixed(1)}, ${py.toFixed(1)})`,
          });
          break;
        }
      }
      if (m.hasArrow && m.arrowEnvelope) {
        const e = m.arrowEnvelope;
        if (e.x < fr.x + 2 || e.x + e.w > fr.x + fr.w - 2 || e.y < fr.y + 2 || e.y + e.h > fr.y + fr.h - 2) {
          violations.push({
            viewId,
            check: 'fragment-containment',
            detail: `fragment "${frag.id}" clips message "${mid}" arrowhead envelope`,
          });
        }
      }
      const lbl = labels.find(l => l.msgId === mid);
      if (lbl?.rect) {
        const lr = lbl.rect;
        if (lr.x < fr.x + minPad || lr.x + lr.w > fr.x + fr.w - minPad || lr.y < fr.y + minPad || lr.y + lr.h > fr.y + fr.h - minPad) {
          violations.push({
            viewId,
            check: 'fragment-containment',
            detail: `fragment "${frag.id}" fails >= ${SEQ_FRAG_INNER_PAD}u containment of message "${mid}" label`,
          });
        }
      }
    }

    for (const g of guards.filter(x => x.fragId === frag.id)) {
      if (!g.rect) continue;
      const gr = g.rect;
      if (gr.x < fr.x + 4 || gr.x + gr.w > fr.x + fr.w - 4 || gr.y < fr.y + 4 || gr.y + gr.h > fr.y + fr.h - 4) {
        violations.push({
          viewId,
          check: 'fragment-containment',
          detail: `fragment "${frag.id}" guard "${g.text}" escapes fragment box`,
        });
      }
    }

    // Horizontal-only envelope for activations belonging to fragment's active participants during fragment steps
    if (Number.isFinite(minStep) && Number.isFinite(maxStep)) {
      const relSet = new Set(frag.relatedParticipantIds ?? []);
      for (const act of activations) {
        if (!relSet.has(act.participantId)) continue;
        if (act.endStep < minStep || act.startStep > maxStep) continue;
        if (act.x < fr.x + minPad || act.x + act.w > fr.x + fr.w - minPad) {
          violations.push({
            viewId,
            check: 'fragment-containment',
            detail: `fragment "${frag.id}" fails horizontal >= ${SEQ_FRAG_INNER_PAD}u containment of activation "${act.id}"`,
          });
        }
      }
    }

    for (const cid of frag.childFragIds ?? []) {
      const child = fragMap.get(cid);
      if (!child?.rect) continue;
      const cr = child.rect;
      if (cr.x < fr.x + minPad || cr.x + cr.w > fr.x + fr.w - minPad || cr.y < fr.y + minPad || cr.y + cr.h > fr.y + fr.h - minPad) {
        violations.push({
          viewId,
          check: 'fragment-containment',
          detail: `fragment "${frag.id}" fails >= ${SEQ_FRAG_INNER_PAD}u containment of nested fragment "${cid}"`,
        });
      }
    }

    for (const div of frag.dividers ?? []) {
      if (div.y <= fr.y + 4 || div.y >= fr.y + fr.h - 4) {
        violations.push({
          viewId,
          check: 'fragment-containment',
          detail: `fragment "${frag.id}" divider y=${div.y.toFixed(1)} outside fragment vertical bounds`,
        });
      }
      for (const cid of frag.childFragIds ?? []) {
        const child = fragMap.get(cid);
        if (child?.rect && div.y >= child.rect.y - 4 && div.y <= child.rect.y + child.rect.h + 4) {
          violations.push({
            viewId,
            check: 'fragment-containment',
            detail: `fragment "${frag.id}" divider y=${div.y.toFixed(1)} crosses child fragment "${cid}" [${child.rect.y.toFixed(1)}, ${(child.rect.y + child.rect.h).toFixed(1)}]`,
          });
        }
      }
      for (const mid of frag.memberMsgIds ?? []) {
        const m = msgMap.get(mid);
        if (!m || !Array.isArray(m.pts) || m.pts.length < 2) continue;
        let hitMsg = false;
        for (let pi = 0; pi < m.pts.length - 1; pi += 1) {
          const [x1, y1] = m.pts[pi];
          const [x2, y2] = m.pts[pi + 1];
          const minMx = Math.min(x1, x2);
          const maxMx = Math.max(x1, x2);
          const minMy = Math.min(y1, y2);
          const maxMy = Math.max(y1, y2);
          if (maxMx >= div.x1 - 1e-3 && minMx <= div.x2 + 1e-3 && div.y >= minMy - SEQ_MIN_ARROW_CLEARANCE + 1e-3 && div.y <= maxMy + SEQ_MIN_ARROW_CLEARANCE - 1e-3) {
            hitMsg = true;
            break;
          }
        }
        if (!hitMsg && m.hasArrow && m.arrowEnvelope) {
          const e = m.arrowEnvelope;
          if (e.x + e.w >= div.x1 - 1e-3 && e.x <= div.x2 + 1e-3 && div.y >= e.y - 2 && div.y <= e.y + e.h + 2) {
            hitMsg = true;
          }
        }
        if (hitMsg) {
          violations.push({
            viewId,
            check: 'fragment-containment',
            detail: `fragment "${frag.id}" divider y=${div.y.toFixed(1)} collides with message "${mid}"`,
          });
        }
      }
    }
  }

  for (let i = 0; i < fragments.length; i += 1) {
    const a = fragments[i];
    if (!a.rect) continue;
    for (let j = i + 1; j < fragments.length; j += 1) {
      const b = fragments[j];
      if (!b.rect) continue;
      const aNestedInB = (b.allDescendantIds ?? b.childFragIds ?? []).includes(a.id);
      const bNestedInA = (a.allDescendantIds ?? a.childFragIds ?? []).includes(b.id);
      if (aNestedInB || bNestedInA) continue;
      if (rectToRectDist(a.rect, b.rect) < 4 - 1e-3) {
        violations.push({
          viewId,
          check: 'fragment-containment',
          detail: `non-nested fragments "${a.id}" and "${b.id}" overlap or clear by < 4u`,
        });
      }
    }
  }

  return violations;
}

// --- Shared Scenario Diagram Geometry Verification ---

export const SCENARIO_CAPSULE_SHADOW_PAD = 4;
export const SCENARIO_CAPSULE_CLEARANCE = 6;
export const SCENARIO_ROUTE_CLEARANCE = 4;
export const SCENARIO_ZONE_CARD_PAD = 12;
export const SCENARIO_ZONE_CUTOUT_CORNER_PAD = 8;
export const SCENARIO_PORT_ERROR = 1.5;

function segmentToSegmentDist(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2) {
  const orient = (px, py, qx, qy, rx, ry) => (qy - py) * (rx - qx) - (qx - px) * (ry - qy);
  const onSeg = (px, py, qx, qy, rx, ry) =>
    qx <= Math.max(px, rx) + 1e-6 && qx >= Math.min(px, rx) - 1e-6
    && qy <= Math.max(py, ry) + 1e-6 && qy >= Math.min(py, ry) - 1e-6;
  const o1 = orient(ax1, ay1, ax2, ay2, bx1, by1);
  const o2 = orient(ax1, ay1, ax2, ay2, bx2, by2);
  const o3 = orient(bx1, by1, bx2, by2, ax1, ay1);
  const o4 = orient(bx1, by1, bx2, by2, ax2, ay2);
  if (((o1 > 1e-6 && o2 < -1e-6) || (o1 < -1e-6 && o2 > 1e-6))
    && ((o3 > 1e-6 && o4 < -1e-6) || (o3 < -1e-6 && o4 > 1e-6))) {
    return 0;
  }
  if (Math.abs(o1) <= 1e-6 && onSeg(ax1, ay1, bx1, by1, ax2, ay2)) return 0;
  if (Math.abs(o2) <= 1e-6 && onSeg(ax1, ay1, bx2, by2, ax2, ay2)) return 0;
  if (Math.abs(o3) <= 1e-6 && onSeg(bx1, by1, ax1, ay1, bx2, by2)) return 0;
  if (Math.abs(o4) <= 1e-6 && onSeg(bx1, by1, ax2, ay2, bx2, by2)) return 0;
  return Math.min(
    pointToSegmentDist(ax1, ay1, bx1, by1, bx2, by2),
    pointToSegmentDist(ax2, ay2, bx1, by1, bx2, by2),
    pointToSegmentDist(bx1, by1, ax1, ay1, ax2, ay2),
    pointToSegmentDist(bx2, by2, ax1, ay1, ax2, ay2),
  );
}

function rectBorderSegments(r) {
  return [
    [r.x, r.y, r.x + r.w, r.y],
    [r.x + r.w, r.y, r.x + r.w, r.y + r.h],
    [r.x + r.w, r.y + r.h, r.x, r.y + r.h],
    [r.x, r.y + r.h, r.x, r.y],
  ];
}

function inflateRect(r, pad) {
  return { x: r.x - pad, y: r.y - pad, w: r.w + 2 * pad, h: r.h + 2 * pad };
}

function isRectInsideViewBox(r, vb, eps = 1) {
  return r && r.x >= -eps && r.y >= -eps && r.x + r.w <= vb.w + eps && r.y + r.h <= vb.h + eps;
}

/**
 * Shared SVG user-coordinate geometry verifier for `scenario` diagrams.
 * Called both at render-time (planned geometry) and in headless Chromium (measured DOM/CTM).
 *
 * @param {string} stepId
 * @param {{
 *   viewBox: { w: number, h: number },
 *   cards: Array<{ id: string, rect: { x: number, y: number, w: number, h: number }, rx?: number, zoneId?: string|null }>,
 *   logicZones: Array<{ id: string, rect: { x: number, y: number, w: number, h: number }, pillRect?: { x: number, y: number, w: number, h: number }, memberNodeIds?: string[], cutouts?: Array<{ side: string, start: number, end: number }> }>,
 *   zoneSegments: Array<{ zoneId: string, x1: number, y1: number, x2: number, y2: number }>,
 *   routes: Array<{ edgeId: string, from: string, to: string, pts: Array<[number, number]>, strokeWidth?: number, active?: boolean, hasArrow?: boolean, arrowTip?: [number, number]|null, arrowEnvelope?: { x: number, y: number, w: number, h: number }|null }>,
 *   activeCapsules: Array<{ edgeId: string, hopId?: string, rect: { x: number, y: number, w: number, h: number }, textRect?: { x: number, y: number, w: number, h: number }|null, intraZoneId?: string|null }>,
 *   textBoxes?: Array<{ id: string, actualRect: { x: number, y: number, w: number, h: number }, availRect: { x: number, y: number, w: number, h: number } }>,
 * }} geom
 */
export function checkScenarioLayoutGeometry(stepId, geom) {
  const violations = [];
  const vb = geom.viewBox ?? { w: 0, h: 0 };
  const cards = geom.cards ?? [];
  const logicZones = geom.logicZones ?? [];
  const zoneSegments = geom.zoneSegments ?? [];
  const routes = geom.routes ?? [];
  const activeCapsules = geom.activeCapsules ?? [];
  const textBoxes = geom.textBoxes ?? [];

  const cardMap = new Map(cards.map(c => [c.id, c]));

  // 1. Canvas bounds & pairwise card non-overlap
  for (const c of cards) {
    if (!c.rect || ![c.rect.x, c.rect.y, c.rect.w, c.rect.h].every(Number.isFinite) || c.rect.w <= 0 || c.rect.h <= 0) {
      violations.push({ stepId, check: 'content-fit', itemId: c.id, detail: `card "${c.id}" has non-finite or non-positive geometry` });
      continue;
    }
    if (!isRectInsideViewBox(c.rect, vb, 1)) {
      violations.push({ stepId, check: 'canvas-bounds', itemId: c.id, detail: `card "${c.id}" escapes viewBox ${vb.w}x${vb.h}` });
    }
  }
  for (let i = 0; i < cards.length; i += 1) {
    for (let j = i + 1; j < cards.length; j += 1) {
      if (!cards[i].rect || !cards[j].rect) continue;
      const d = rectToRectDist(cards[i].rect, cards[j].rect);
      if (d < 4 - 1e-3) {
        violations.push({
          stepId,
          check: 'node-overlap',
          itemId: `${cards[i].id}|${cards[j].id}`,
          detail: `cards "${cards[i].id}" and "${cards[j].id}" overlap or clear by ${d.toFixed(1)}u (< 4u)`,
        });
      }
    }
  }

  // 2. Zone containment, non-overlap & cutout corner/pill clearance
  for (let i = 0; i < logicZones.length; i += 1) {
    const z = logicZones[i];
    if (!z.rect) continue;
    if (!isRectInsideViewBox(z.rect, vb, 1)) {
      violations.push({ stepId, check: 'canvas-bounds', itemId: z.id, detail: `zone "${z.id}" escapes viewBox` });
    }
    for (let j = i + 1; j < logicZones.length; j += 1) {
      const zb = logicZones[j];
      if (!zb.rect) continue;
      if (rectToRectDist(z.rect, zb.rect) < 4 - 1e-3) {
        violations.push({
          stepId,
          check: 'zone-containment',
          itemId: `${z.id}|${zb.id}`,
          detail: `zones "${z.id}" and "${zb.id}" overlap or clear by < 4u`,
        });
      }
    }
    const members = new Set(z.memberNodeIds ?? []);
    for (const c of cards) {
      if (!c.rect) continue;
      if (members.has(c.id)) {
        const pad = SCENARIO_ZONE_CARD_PAD - 0.5;
        if (
          c.rect.x < z.rect.x + pad
          || c.rect.x + c.rect.w > z.rect.x + z.rect.w - pad
          || c.rect.y < z.rect.y + pad
          || c.rect.y + c.rect.h > z.rect.y + z.rect.h - pad
        ) {
          violations.push({
            stepId,
            check: 'zone-containment',
            itemId: `${z.id}:${c.id}`,
            detail: `member card "${c.id}" violates >= ${SCENARIO_ZONE_CARD_PAD}u inner clearance in zone "${z.id}"`,
          });
        }
      } else if (rectToRectDist(c.rect, z.rect) < 4 - 1e-3) {
        violations.push({
          stepId,
          check: 'zone-containment',
          itemId: `${z.id}:${c.id}`,
          detail: `non-member card "${c.id}" intrudes into zone "${z.id}"`,
        });
      }
    }
    for (const cut of z.cutouts ?? []) {
      const topLimit = z.rect.y + SCENARIO_ZONE_CUTOUT_CORNER_PAD;
      const botLimit = z.rect.y + z.rect.h - SCENARIO_ZONE_CUTOUT_CORNER_PAD;
      if (cut.start < topLimit - 1e-3 || cut.end > botLimit + 1e-3) {
        violations.push({
          stepId,
          check: 'zone-containment',
          itemId: z.id,
          detail: `zone "${z.id}" cutout [${cut.start.toFixed(1)}, ${cut.end.toFixed(1)}] comes within < ${SCENARIO_ZONE_CUTOUT_CORNER_PAD}u of corner`,
        });
      }
      if (z.pillRect && cut.start < z.pillRect.y + z.pillRect.h + SCENARIO_ZONE_CUTOUT_CORNER_PAD - 1e-3) {
        violations.push({
          stepId,
          check: 'zone-containment',
          itemId: z.id,
          detail: `zone "${z.id}" cutout intrudes within < ${SCENARIO_ZONE_CUTOUT_CORNER_PAD}u of zone title pill`,
        });
      }
    }
  }

  // 3. Route clearance, endpoint attachment, arrowTip, visible zoneSegments & collinear non-overlap
  const routeSegList = [];
  for (const r of routes) {
    const pts = r.pts ?? [];
    if (pts.length < 2) {
      violations.push({ stepId, check: 'route-clearance', itemId: r.edgeId, detail: `route "${r.edgeId}" has < 2 points` });
      continue;
    }
    const fromCard = cardMap.get(r.from);
    const toCard = cardMap.get(r.to);
    const [sx, sy] = pts[0];
    const [ex, ey] = pts[pts.length - 1];
    if (fromCard?.rect) {
      const ds = pointToRoundedRectBoundaryDist(sx, sy, fromCard.rect, fromCard.rx ?? 12);
      if (ds > SCENARIO_PORT_ERROR + 1e-3) {
        violations.push({
          stepId,
          check: 'route-clearance',
          itemId: r.edgeId,
          detail: `route "${r.edgeId}" start port distance ${ds.toFixed(2)}u > ${SCENARIO_PORT_ERROR}u`,
        });
      }
    }
    if (toCard?.rect) {
      const tipPt = r.hasArrow && Array.isArray(r.arrowTip) ? r.arrowTip : [ex, ey];
      const dt = pointToRoundedRectBoundaryDist(tipPt[0], tipPt[1], toCard.rect, toCard.rx ?? 12);
      const tipSdf = pointToRoundedRectSdf(tipPt[0], tipPt[1], toCard.rect, toCard.rx ?? 12);
      if (dt > SCENARIO_PORT_ERROR + 1e-3 || tipSdf < -SCENARIO_PORT_ERROR) {
        violations.push({
          stepId,
          check: 'route-clearance',
          itemId: r.edgeId,
          detail: `route "${r.edgeId}" target port/arrowTip dist=${dt.toFixed(2)}u sdf=${tipSdf.toFixed(2)}u exceeds ${SCENARIO_PORT_ERROR}u`,
        });
      }
    }

    for (let si = 0; si < pts.length - 1; si += 1) {
      const [x1, y1] = pts[si];
      const [x2, y2] = pts[si + 1];
      if (Math.hypot(x2 - x1, y2 - y1) < 1e-3) continue;
      routeSegList.push({ edgeId: r.edgeId, x1, y1, x2, y2 });

      // Check unrelated cards
      for (const c of cards) {
        if (!c.rect || c.id === r.from || c.id === r.to) continue;
        const d = segmentToRoundedRectDist(x1, y1, x2, y2, c.rect, c.rx ?? 12);
        if (d < SCENARIO_ROUTE_CLEARANCE - 1e-3) {
          violations.push({
            stepId,
            check: 'route-clearance',
            itemId: `${r.edgeId}:${c.id}`,
            detail: `route "${r.edgeId}" clears unrelated card "${c.id}" by ${d.toFixed(1)}u (< ${SCENARIO_ROUTE_CLEARANCE}u)`,
          });
        }
      }

      // Check visible zoneSegments (must pass cleanly through cutouts!)
      for (const zs of zoneSegments) {
        const dz = segmentToSegmentDist(x1, y1, x2, y2, zs.x1, zs.y1, zs.x2, zs.y2);
        if (dz < SCENARIO_ROUTE_CLEARANCE - 1e-3) {
          violations.push({
            stepId,
            check: 'route-clearance',
            itemId: `${r.edgeId}:${zs.zoneId}`,
            detail: `route "${r.edgeId}" clears visible zone border "${zs.zoneId}" by ${dz.toFixed(1)}u (< ${SCENARIO_ROUTE_CLEARANCE}u)`,
          });
        }
      }
    }
  }

  // Pairwise collinear overlap across distinct routes
  for (let i = 0; i < routeSegList.length; i += 1) {
    const a = routeSegList[i];
    const aHoriz = Math.abs(a.y1 - a.y2) < 0.5;
    const aVert = Math.abs(a.x1 - a.x2) < 0.5;
    for (let j = i + 1; j < routeSegList.length; j += 1) {
      const b = routeSegList[j];
      if (a.edgeId === b.edgeId) continue;
      const bHoriz = Math.abs(b.y1 - b.y2) < 0.5;
      const bVert = Math.abs(b.x1 - b.x2) < 0.5;
      if (aHoriz && bHoriz && Math.abs(a.y1 - b.y1) < 2.2) {
        const ov = Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2)) - Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2));
        if (ov > 2) {
          violations.push({
            stepId,
            check: 'route-clearance',
            itemId: `${a.edgeId}|${b.edgeId}`,
            detail: `routes "${a.edgeId}" and "${b.edgeId}" overlap horizontally by ${ov.toFixed(1)}u`,
          });
        }
      } else if (aVert && bVert && Math.abs(a.x1 - b.x1) < 2.2) {
        const ov = Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2)) - Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2));
        if (ov > 2) {
          violations.push({
            stepId,
            check: 'route-clearance',
            itemId: `${a.edgeId}|${b.edgeId}`,
            detail: `routes "${a.edgeId}" and "${b.edgeId}" overlap vertically by ${ov.toFixed(1)}u`,
          });
        }
      }
    }
  }

  // 4. Active capsules clearance (shadow-inflated envelope vs cards, logic zone borders, other capsules, unrelated routes, text padding)
  for (let i = 0; i < activeCapsules.length; i += 1) {
    const cap = activeCapsules[i];
    if (!cap.rect) continue;
    const env = inflateRect(cap.rect, SCENARIO_CAPSULE_SHADOW_PAD);
    if (!isRectInsideViewBox(env, vb, 1)) {
      violations.push({ stepId, check: 'canvas-bounds', itemId: cap.edgeId, detail: `capsule "${cap.edgeId}" shadow envelope escapes viewBox` });
    }
    for (const c of cards) {
      if (!c.rect) continue;
      const d = rectToRectDist(env, c.rect);
      if (d < SCENARIO_CAPSULE_CLEARANCE - 1e-3) {
        violations.push({
          stepId,
          check: 'capsule-clearance',
          itemId: `${cap.edgeId}:${c.id}`,
          detail: `capsule "${cap.edgeId}" envelope clears card "${c.id}" by ${d.toFixed(1)}u (< ${SCENARIO_CAPSULE_CLEARANCE}u)`,
        });
      }
    }
    for (const z of logicZones) {
      if (!z.rect) continue;
      // Check against all 4 logical borders of zone (covers both intra-zone inner clearance & inter-zone outer clearance)
      for (const [bx1, by1, bx2, by2] of rectBorderSegments(z.rect)) {
        const d = segmentToRectDist(bx1, by1, bx2, by2, env);
        if (d < SCENARIO_CAPSULE_CLEARANCE - 1e-3) {
          violations.push({
            stepId,
            check: 'capsule-clearance',
            itemId: `${cap.edgeId}:${z.id}`,
            detail: `capsule "${cap.edgeId}" envelope clears zone "${z.id}" border by ${d.toFixed(1)}u (< ${SCENARIO_CAPSULE_CLEARANCE}u)`,
          });
          break;
        }
      }
      if (cap.intraZoneId === z.id) {
        if (
          env.x < z.rect.x + SCENARIO_CAPSULE_CLEARANCE - 1e-3
          || env.x + env.w > z.rect.x + z.rect.w - SCENARIO_CAPSULE_CLEARANCE + 1e-3
          || env.y < z.rect.y + SCENARIO_CAPSULE_CLEARANCE - 1e-3
          || env.y + env.h > z.rect.y + z.rect.h - SCENARIO_CAPSULE_CLEARANCE + 1e-3
        ) {
          violations.push({
            stepId,
            check: 'zone-containment',
            itemId: `${z.id}:${cap.edgeId}`,
            detail: `intra-zone capsule "${cap.edgeId}" escapes zone "${z.id}" containment`,
          });
        }
      }
    }
    for (let j = i + 1; j < activeCapsules.length; j += 1) {
      const capB = activeCapsules[j];
      if (!capB.rect) continue;
      const envB = inflateRect(capB.rect, SCENARIO_CAPSULE_SHADOW_PAD);
      const d = rectToRectDist(env, envB);
      if (d < SCENARIO_CAPSULE_CLEARANCE - 1e-3) {
        violations.push({
          stepId,
          check: 'capsule-clearance',
          itemId: `${cap.edgeId}|${capB.edgeId}`,
          detail: `capsules "${cap.edgeId}" and "${capB.edgeId}" clear by ${d.toFixed(1)}u (< ${SCENARIO_CAPSULE_CLEARANCE}u)`,
        });
      }
    }
    for (const seg of routeSegList) {
      if (seg.edgeId === cap.edgeId) continue;
      const d = segmentToRectDist(seg.x1, seg.y1, seg.x2, seg.y2, env);
      if (d < SCENARIO_CAPSULE_CLEARANCE - 1e-3) {
        violations.push({
          stepId,
          check: 'capsule-clearance',
          itemId: `${cap.edgeId}:${seg.edgeId}`,
          detail: `capsule "${cap.edgeId}" envelope clears unrelated route "${seg.edgeId}" by ${d.toFixed(1)}u (< ${SCENARIO_CAPSULE_CLEARANCE}u)`,
        });
      }
    }
    if (cap.textRect) {
      const tr = cap.textRect;
      const padL = tr.x - cap.rect.x;
      const padR = (cap.rect.x + cap.rect.w) - (tr.x + tr.w);
      if (padL < SCENARIO_CAPSULE_CLEARANCE - 1 || padR < SCENARIO_CAPSULE_CLEARANCE - 1) {
        violations.push({
          stepId,
          check: 'capsule-clearance',
          itemId: cap.edgeId,
          detail: `capsule "${cap.edgeId}" text horizontal padding (${padL.toFixed(1)}u, ${padR.toFixed(1)}u) < ${SCENARIO_CAPSULE_CLEARANCE}u`,
        });
      }
    }
  }

  // 5. Content fit (actual text bounds vs available slot bounds)
  for (const tb of textBoxes) {
    if (!tb.actualRect || !tb.availRect) continue;
    const a = tb.actualRect;
    const b = tb.availRect;
    if (![a.x, a.y, a.w, a.h, b.x, b.y, b.w, b.h].every(Number.isFinite)) {
      violations.push({ stepId, check: 'content-fit', itemId: tb.id, detail: `text box "${tb.id}" has non-finite dimensions` });
      continue;
    }
    const tol = 1.5;
    if (
      a.x < b.x - tol
      || a.y < b.y - tol
      || a.x + a.w > b.x + b.w + tol
      || a.y + a.h > b.y + b.h + tol
    ) {
      violations.push({
        stepId,
        check: 'content-fit',
        itemId: tb.id,
        detail: `text "${tb.id}" overflows available bounds (actual ${a.w.toFixed(1)}x${a.h.toFixed(1)} vs avail ${b.w.toFixed(1)}x${b.h.toFixed(1)})`,
      });
    }
  }

  return violations;
}
