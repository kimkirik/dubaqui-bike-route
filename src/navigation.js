import { haversineMeters } from './routing.js';

/**
 * 각도를 [0, 360) 범위로 정규화.
 */
export function normalizeDeg(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return 0;
  return ((n % 360) + 360) % 360;
}

/**
 * 두 각도 간 최단 부호 포함 회전 차이 [-180, 180) 반환.
 */
export function shortestAngleDelta(fromDeg, toDeg) {
  const from = normalizeDeg(fromDeg);
  const to = normalizeDeg(toDeg);
  return ((to - from + 540) % 360) - 180;
}

/**
 * 두 WGS84 좌표(a -> b) 간 지리적 방위각 [0, 360) 계산 (북=0, 동=90).
 */
export function bearingDeg(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const dLng = toRad(lng2 - lng1);
  const y = Math.sin(dLng) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLng);
  return normalizeDeg(toDeg(Math.atan2(y, x)));
}

function projectOnSegment(lat, lng, aLat, aLng, bLat, bLng) {
  const refLat = (aLat + bLat) / 2;
  const kx = 111320 * Math.cos((refLat * Math.PI) / 180);
  const ky = 110540;
  const dx = (bLng - aLng) * kx;
  const dy = (bLat - aLat) * ky;
  const px = (lng - aLng) * kx;
  const py = (lat - aLat) * ky;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq > 0.01 ? Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq)) : 0;
  const projX = t * dx;
  const projY = t * dy;
  return {
    t,
    dist: Math.hypot(px - projX, py - projY),
    lat: aLat + projY / ky,
    lng: aLng + (Math.abs(kx) > 1 ? projX / kx : 0)
  };
}

/**
 * GPS 좌표를 경로 폴리라인 선분에 직교 투영하고 남은 거리·전방 접선 방위각 계산.
 */
export function projectPointOnRoute(lat, lng, line, prevIndexHint = -1) {
  if (!Array.isArray(line) || line.length === 0) return null;
  if (line.length === 1) {
    const dist = haversineMeters(lat, lng, line[0][0], line[0][1]);
    return {
      segIdx: 0,
      t: 0,
      bestIdx: 0,
      bestDist: dist,
      snappedLat: line[0][0],
      snappedLng: line[0][1],
      remainM: 0,
      routeBearing: 0
    };
  }

  let globalBest = null;
  let localBest = null;
  let localBestScore = Infinity;
  const hasHint = Number.isInteger(prevIndexHint) && prevIndexHint >= 0;
  const winMin = hasHint ? Math.max(0, prevIndexHint - 3) : 0;
  const winMax = hasHint ? Math.min(line.length - 2, prevIndexHint + 30) : -1;

  for (let i = 0; i < line.length - 1; i++) {
    const p = projectOnSegment(lat, lng, line[i][0], line[i][1], line[i + 1][0], line[i + 1][1]);
    const cand = { segIdx: i, ...p };
    if (!globalBest || cand.dist < globalBest.dist) {
      globalBest = cand;
    }
    if (hasHint && i >= winMin && i <= winMax) {
      const score = cand.dist + (i < prevIndexHint ? (prevIndexHint - i) * 0.35 : 0);
      if (score < localBestScore) {
        localBestScore = score;
        localBest = cand;
      }
    }
  }

  const chosen =
    localBest && globalBest && localBest.dist <= globalBest.dist + 15 ? localBest : globalBest;

  const nextPt = line[chosen.segIdx + 1];
  let remainM = haversineMeters(chosen.lat, chosen.lng, nextPt[0], nextPt[1]);
  for (let i = chosen.segIdx + 1; i < line.length - 1; i++) {
    remainM += haversineMeters(line[i][0], line[i][1], line[i + 1][0], line[i + 1][1]);
  }

  // 투영점에서 경로를 따라 약 25m 앞 지점까지의 전방 방위각 계산
  let lookDist = 0;
  let prevLat = chosen.lat;
  let prevLng = chosen.lng;
  let targetLat = nextPt[0];
  let targetLng = nextPt[1];
  for (let i = chosen.segIdx + 1; i < line.length; i++) {
    const segM = haversineMeters(prevLat, prevLng, line[i][0], line[i][1]);
    if (lookDist + segM >= 25 && segM > 0.1) {
      const ratio = (25 - lookDist) / segM;
      targetLat = prevLat + (line[i][0] - prevLat) * ratio;
      targetLng = prevLng + (line[i][1] - prevLng) * ratio;
      lookDist = 25;
      break;
    }
    lookDist += segM;
    targetLat = line[i][0];
    targetLng = line[i][1];
    prevLat = targetLat;
    prevLng = targetLng;
  }

  let routeBearing = 0;
  if (haversineMeters(chosen.lat, chosen.lng, targetLat, targetLng) >= 2) {
    routeBearing = bearingDeg(chosen.lat, chosen.lng, targetLat, targetLng);
  } else {
    const bIdx = Math.min(chosen.segIdx, line.length - 2);
    routeBearing = bearingDeg(line[bIdx][0], line[bIdx][1], line[bIdx + 1][0], line[bIdx + 1][1]);
  }

  const bestIdx = chosen.t >= 0.92 ? Math.min(line.length - 1, chosen.segIdx + 1) : chosen.segIdx;

  return {
    segIdx: chosen.segIdx,
    t: chosen.t,
    bestIdx,
    bestDist: chosen.dist,
    snappedLat: chosen.lat,
    snappedLng: chosen.lng,
    remainM,
    routeBearing
  };
}

/**
 * GPS 속도·방위·이동 벡터·경로 접선·나침반을 융합해 부드러운 연속 헤딩 각도를 생성.
 */
export function createHeadingTracker() {
  let headingDeg = 0;
  let continuousDeg = 0;
  let source = 'route';
  let anchorFix = null;
  let lastMoveAt = 0;
  let hasGpsHeading = false;
  let compassDeg = null;
  let compassAt = 0;

  function applySmoothTarget(targetDeg, alpha, deadbandDeg, nextSource) {
    const delta = shortestAngleDelta(headingDeg, targetDeg);
    if (Math.abs(delta) < deadbandDeg) return false;
    continuousDeg += delta * alpha;
    headingDeg = normalizeDeg(continuousDeg);
    source = nextSource;
    return true;
  }

  function reset(initialBearingDeg = 0) {
    headingDeg = normalizeDeg(initialBearingDeg);
    continuousDeg = headingDeg;
    source = 'route';
    anchorFix = null;
    lastMoveAt = 0;
    hasGpsHeading = false;
    compassDeg = null;
    compassAt = 0;
    return getState();
  }

  function updateCompass(deg, now = Date.now()) {
    const n = Number(deg);
    if (!Number.isFinite(n)) {
      return { ...getState(), updated: false };
    }
    compassDeg = normalizeDeg(n);
    compassAt = now;
    const isMovingRecently = hasGpsHeading && now - lastMoveAt < 6000;
    if (isMovingRecently) {
      return { ...getState(), updated: false };
    }
    const updated = applySmoothTarget(compassDeg, 0.28, 2.5, 'compass');
    return { ...getState(), updated };
  }

  function updateGps({
    lat,
    lng,
    speedMs,
    gpsHeading,
    accuracy,
    routeBearing,
    bestDist,
    now = Date.now()
  }) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return getState();
    }

    const canAnchor = !Number.isFinite(accuracy) || accuracy <= 65;
    const movedDist = anchorFix ? haversineMeters(anchorFix.lat, anchorFix.lng, lat, lng) : 0;
    const validGpsHeading =
      Number.isFinite(gpsHeading) && gpsHeading >= 0 && gpsHeading <= 360;
    const hasSpeed = Number.isFinite(speedMs);
    const isMoving = (hasSpeed && speedMs >= 1.2) || (canAnchor && anchorFix !== null && movedDist >= 6);

    if (isMoving) {
      let rawBearing = null;
      let nextSource = 'move';

      if (validGpsHeading && hasSpeed && speedMs >= 1.5) {
        rawBearing = normalizeDeg(gpsHeading);
        nextSource = 'gps';
      } else if (anchorFix && movedDist >= 4) {
        rawBearing = bearingDeg(anchorFix.lat, anchorFix.lng, lat, lng);
        nextSource = 'move';
      } else if (validGpsHeading) {
        rawBearing = normalizeDeg(gpsHeading);
        nextSource = 'gps';
      }

      if (canAnchor && (!anchorFix || movedDist >= 6)) {
        anchorFix = { lat, lng, at: now };
      }

      if (Number.isFinite(rawBearing)) {
        lastMoveAt = now;
        hasGpsHeading = true;
        if (
          Number.isFinite(bestDist) &&
          bestDist <= 28 &&
          Number.isFinite(routeBearing)
        ) {
          const diffToRoute = shortestAngleDelta(rawBearing, routeBearing);
          if (Math.abs(diffToRoute) <= 45) {
            rawBearing = normalizeDeg(rawBearing + diffToRoute * 0.35);
          }
        }
        applySmoothTarget(rawBearing, 0.45, 2.0, nextSource);
      }

      return getState();
    }

    if (canAnchor && !anchorFix) {
      anchorFix = { lat, lng, at: now };
    }

    if (Number.isFinite(compassDeg) && now - compassAt <= 5000) {
      applySmoothTarget(compassDeg, 0.28, 2.5, 'compass');
    } else if (
      !hasGpsHeading &&
      Number.isFinite(bestDist) &&
      bestDist <= 45 &&
      Number.isFinite(routeBearing)
    ) {
      applySmoothTarget(routeBearing, 0.5, 2.0, 'route');
    }

    return getState();
  }

  function getState() {
    return { headingDeg, continuousDeg, source };
  }

  return {
    reset,
    updateCompass,
    updateGps,
    getState
  };
}
