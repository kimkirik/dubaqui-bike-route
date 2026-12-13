// 두바퀴 4.1 — 전국 공식 자전거도로 + 전통시장·시장길·혼잡구역 무조건 우회 경로 탐색 엔진

const BROUTER_BASE = 'https://brouter.de/brouter';
const VALHALLA_URL = 'https://valhalla1.openstreetmap.de/route';
const OFFICIAL_CROSSINGS_API = 'https://kirik-apps.pages.dev/api/dubaqui/crossings';
const OFFICIAL_BIKEWAY_LINES_API = 'https://kirik-apps.pages.dev/api/dubaqui/bikeway-lines';
const OFFICIAL_CROWDED_ZONES_API = 'https://kirik-apps.pages.dev/api/dubaqui/crowded-zones';
const PROFILE_STORAGE_KEY = 'dubaqui_brouter_profiles_v4_1';

export const ROAD_TYPE_META = {
  cycleway:    { label: '자전거전용', short: '자전거전용', color: '#0284c7' },
  shared_bike: { label: '자전거겸용', short: '자전거겸용', color: '#06b6d4' },
  alley:       { label: '골목길',     short: '골목길',     color: '#10b981' },
  sidewalk:    { label: '일반인도(보도)', short: '인도',    color: '#8b5cf6' },
  footpath:    { label: '도보(사람전용)', short: '도보',    color: '#ec4899' },
  road:        { label: '일반차도',   short: '차도',       color: '#64748b' }
};

// 한국 정주기 신호등 평균 기본 대기시간 65초 / 점멸신호 서행 10초 / 무신호 서행 통과 5초
const SIGNAL_CROSSING_WAIT_SECONDS = 65;
const FLASHING_CROSSING_WAIT_SECONDS = 10;
const UNSIGNAL_CROSSING_WAIT_SECONDS = 5;

function computeSignalWaitSec(sig) {
  if (!sig?.hasSignal) return UNSIGNAL_CROSSING_WAIT_SECONDS;
  if (sig.sigType === 2) return FLASHING_CROSSING_WAIT_SECONDS;
  const r = Number(sig.redSec) || 0;
  if (r > 0) {
    const g = Number(sig.greenSec) || 30;
    return Math.round(Math.max(18, Math.min(130, r * (r / (r + g)) + 15)));
  }
  return SIGNAL_CROSSING_WAIT_SECONDS;
}

function formatOfficialCrossingLabel(c) {
  const laneStr = c.lanes ? ` · ${c.lanes}차로` : '';
  if (c.sigType === 2) {
    return `🟠 정부 공식 점멸신호등 (서행 통과${laneStr})`;
  }
  const hasTiming = Number(c.redSec) > 0;
  const timingStr = hasTiming ? ` (녹색 ${Number(c.greenSec) || 30}초·적색 ${Number(c.redSec)}초)` : '';
  if (c.sigType === 3) {
    return `🔘 정부 공식 보행버튼 신호등${timingStr}${laneStr ? ` (${c.lanes}차로)` : ''}`;
  }
  if (c.sigType === 4) {
    return `🚲 정부 공식 자전거·보행 신호등${timingStr}${laneStr ? ` (${c.lanes}차로)` : ''}`;
  }
  if (c.hasSignal) {
    return `🔴 정부 공식 신호등${timingStr}${laneStr ? ` (${c.lanes}차로)` : ''}`;
  }
  return `🟡 정부 공식 무신호 횡단보도${c.lanes ? ` (${c.lanes}차로)` : ''}`;
}

const profileIdCache = new Map();
try {
  const saved = JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) || '{}');
  const now = Date.now();
  for (const [key, entry] of Object.entries(saved)) {
    if (entry?.id && now - (entry.ts || 0) < 12 * 3600 * 1000) {
      profileIdCache.set(key, entry.id);
    }
  }
} catch {
  // localStorage 불가 환경 무시
}

function saveProfileCache() {
  try {
    const obj = {};
    const now = Date.now();
    for (const [key, id] of profileIdCache.entries()) {
      obj[key] = { id, ts: now };
    }
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // 무시
  }
}

export const ROUTE_MODES = [
  {
    id: 'bike',
    label: '1. 안전 자전거도로',
    shortLabel: '🚲 자전거도로',
    badge: '공식우선',
    color: '#0284c7',
    fallbackProfile: 'trekking',
    desc: '대한민국 공식 자전거도로망(전용도로·겸용도로·국토종주)을 우선 연결해 안내하는 경로입니다.'
  },
  {
    id: 'alley',
    label: '2. 골목길(차·사람)',
    shortLabel: '🛣️ 골목길',
    badge: '겸용',
    color: '#10b981',
    fallbackProfile: 'shortest',
    desc: '큰 차도를 피해 차량과 사람이 함께 다니는 골목길·포장 제방길 중심으로 이어지는 쾌적한 경로입니다.'
  },
  {
    id: 'foot',
    label: '3. 사람길(도보·인도)',
    shortLabel: '🚶 사람길',
    badge: '도보·인도',
    color: '#ec4899',
    fallbackProfile: 'shortest',
    desc: '사람만 다니는 도보(보행자길·공원길)와 도로 옆 인도를 적극 활용해 안전하게 지름길로 가는 경로입니다.'
  },
  {
    id: 'nosignal',
    label: '신호피해 가기',
    shortLabel: '🚦 신호피해',
    badge: '무정차',
    color: '#7c3aed',
    fallbackProfile: 'trekking',
    desc: '전국 신호등 위치·신호주기 DB를 활용해 적색 신호등 교차로를 최대한 피해 멈추지 않고 가는 경로입니다.'
  },
  {
    id: 'shortest',
    label: '무조건 최단거리',
    shortLabel: '⚡ 무조건최단',
    badge: '최단',
    color: '#d97706',
    fallbackProfile: 'shortest',
    desc: '계단·지하철 출입구·자동차전용도로만 제외하고, 도보·인도·골목·차도 구분 없이 물리적 거리가 무조건 가장 짧은 직선 경로입니다.'
  }
];

function canonicalModeId(modeId) {
  if (modeId === 'smart') return 'alley';
  if (modeId === 'balanced') return 'nosignal';
  return modeId || 'bike';
}

/**
 * 5가지 검색법(bike, alley, foot, nosignal, shortest) BRouter 커스텀 프로필(.brf) 생성
 * - validForBikes = true & validForFoot = true
 * - 모든 통행 가능 도로의 costfactor >= 1.0 엄격 유지
 * - 계단(steps), 지하철 출입구(subway_entrance), 자동차전용도로 100% 차단
 */
export function buildProfileText(rawModeId, prefs = {}) {
  const modeId = canonicalModeId(rawModeId);
  const avoidSignals = prefs.avoidSignals !== false;
  const avoidHills = Boolean(prefs.avoidHills);
  const avoidCrowded = prefs.avoidCrowded !== false;
  const crowdInitCost = avoidCrowded ? 1000000 : 120;
  const crowdCostFactor = avoidCrowded ? 10000 : 2.5;

  const wayBase = `---context:way
assign isunpaved = surface=unpaved|gravel|dirt|earth|ground|sand|grass|mud|fine_gravel
assign ispaving = surface=paving_stones|sett|cobblestone
assign issteps = highway=steps
assign ismotor = highway=motorway|motorway_link|bridleway
assign iswaycrossing = or footway=crossing or cycleway=crossing path=crossing
assign issidewalk = and not iswaycrossing or footway=sidewalk or cycleway=sidewalk and ispaving highway=footway|path|cycleway
assign hascycleroute = or route_bicycle_icn=yes or route_bicycle_ncn=yes or route_bicycle_rcn=yes route_bicycle_lcn=yes
assign hascyclelane = or cycleway=track|lane|opposite_lane|opposite_track or cycleway:right=track|lane cycleway:left=track|lane
assign isdedicatedbike = and not iswaycrossing and not issidewalk and not ispaving or highway=cycleway and bicycle=designated segregated=yes
assign isbikeway = and not iswaycrossing and not issidewalk and not ispaving or isdedicatedbike or hascycleroute hascyclelane
assign ispavedtrack = and highway=track and not isunpaved not ispaving
assign ispathramp = and highway=path and not isunpaved not ispaving
assign ispedstreet = and highway=pedestrian and not isdedicatedbike not hascycleroute
assign iscrowded = or ispedstreet or highway=corridor or tunnel=building_passage or bicycle=no|dismount access=no|private|customers
assign isfootonly = and not iswaycrossing and not issidewalk and not isdedicatedbike and not iscrowded highway=footway
assign isalley = highway=living_street|residential|unclassified|service
assign istertiary = highway=tertiary|tertiary_link
assign issecondary = highway=secondary|secondary_link
assign ismajor = highway=primary|primary_link|trunk|trunk_link
assign dummyUsage = or footway=sidewalk or sidewalk=both|left|right|yes or segregated=yes or surface=paving_stones or surface=concrete or surface=asphalt or surface=paved cycleway:left=lane`;

  if (modeId === 'bike_corridor') {
    const sigCost = avoidSignals ? 65 : 20;
    const hillFactor = avoidHills ? 1.75 : 1.1;
    return `
---context:global
assign validForBikes = true
assign validForFoot = true
assign considerTurnRestrictions = false
assign pass1coefficient = 1.15
assign pass2coefficient = 0

${wayBase}
assign turncost = 5

assign initialcost =
  if issteps then 1000000
  else if ismotor then 1000000
  else if highway=proposed|abandoned|construction then 1000000
  else if iscrowded then ${crowdInitCost}
  else if issidewalk then 220
  else if ispaving then 180
  else if isfootonly then 180
  else 0

assign costfactor =
  if issteps then 10000
  else if ismotor then 10000
  else if highway=proposed|abandoned|construction then 10000
  else if iscrowded then ${crowdCostFactor}
  else if isdedicatedbike then 1.0
  else if isbikeway then 1.02
  else if issecondary then 1.05
  else if istertiary then 1.05
  else if ismajor then 1.05
  else if ispavedtrack then 1.15
  else if isalley then 1.3
  else if iswaycrossing then 1.4
  else if ispathramp then 1.6
  else if issidewalk then 6.0
  else if ispaving then 6.0
  else if isfootonly then 5.0
  else 1.4

assign uphillcostfactor = multiply costfactor ${hillFactor}
assign downhillcostfactor = costfactor

---context:node
assign initialcost =
  if railway=subway_entrance then 1000000
  else if highway=steps then 1000000
  else if highway=traffic_signals then ${sigCost}
  else if crossing=traffic_signals then ${sigCost}
  else if barrier=gate|lift_gate|stile|turnstile then 220
  else 0
`.trim();
  }

  if (modeId === 'shortest') {
    const hillFactor = avoidHills ? 1.35 : 1.05;
    return `
---context:global
assign validForBikes = true
assign validForFoot = true
assign considerTurnRestrictions = false
assign pass1coefficient = 1.08
assign pass2coefficient = 0

${wayBase}
assign turncost = 2

assign initialcost =
  if issteps then 1000000
  else if ismotor then 1000000
  else if highway=proposed|abandoned|construction then 1000000
  else if iscrowded then ${crowdInitCost}
  else 0

assign costfactor =
  if issteps then 10000
  else if ismotor then 10000
  else if highway=proposed|abandoned|construction then 10000
  else if iscrowded then ${crowdCostFactor}
  else if ismajor then 1.05
  else 1.0

assign uphillcostfactor = multiply costfactor ${hillFactor}
assign downhillcostfactor = costfactor

---context:node
assign initialcost =
  if railway=subway_entrance then 1000000
  else if highway=steps then 1000000
  else if highway=traffic_signals then 10
  else if crossing=traffic_signals then 10
  else if barrier=gate|lift_gate|stile|turnstile then 180
  else 0
`.trim();
  }

  if (modeId === 'nosignal') {
    const hillFactor = avoidHills ? 1.8 : 1.15;
    return `
---context:global
assign validForBikes = true
assign validForFoot = true
assign considerTurnRestrictions = false
assign pass1coefficient = 1.2
assign pass2coefficient = 0

${wayBase}
assign turncost = if ismajor then 30 else if issecondary then 15 else 5

assign initialcost =
  if issteps then 1000000
  else if ismotor then 1000000
  else if highway=proposed|abandoned|construction then 1000000
  else if iscrowded then ${crowdInitCost}
  else if ismajor then 90
  else if issecondary then 35
  else 0

assign costfactor =
  if issteps then 10000
  else if ismotor then 10000
  else if highway=proposed|abandoned|construction then 10000
  else if iscrowded then ${crowdCostFactor}
  else if isbikeway then 1.0
  else if isalley then 1.0
  else if ispavedtrack then 1.05
  else if iswaycrossing then 1.1
  else if ispathramp then 1.2
  else if istertiary then 1.25
  else if issecondary then 1.7
  else if isfootonly then 1.8
  else if issidewalk then 2.2
  else if ispaving then 2.2
  else if ismajor then 2.3
  else if highway=track then if isunpaved then 1.6 else 1.05
  else 1.2

assign uphillcostfactor = multiply costfactor ${hillFactor}
assign downhillcostfactor = costfactor

---context:node
assign initialcost =
  if railway=subway_entrance then 1000000
  else if highway=steps then 1000000
  else if highway=traffic_signals then 320
  else if crossing=traffic_signals then 340
  else if estimated_crossing_class=5|6 then 180
  else if highway=crossing then 0
  else if barrier=gate|lift_gate|stile|turnstile then 220
  else 0
`.trim();
  }

  if (modeId === 'foot') {
    const sigCost = avoidSignals ? 95 : 25;
    const hillFactor = avoidHills ? 1.75 : 1.15;
    return `
---context:global
assign validForBikes = true
assign validForFoot = true
assign considerTurnRestrictions = false
assign pass1coefficient = 1.2
assign pass2coefficient = 0

${wayBase}
assign turncost = 4

assign initialcost =
  if issteps then 1000000
  else if ismotor then 1000000
  else if highway=proposed|abandoned|construction then 1000000
  else if iscrowded then ${crowdInitCost}
  else if ismajor then 120
  else if issecondary then 55
  else 0

assign costfactor =
  if issteps then 10000
  else if ismotor then 10000
  else if highway=proposed|abandoned|construction then 10000
  else if iscrowded then ${crowdCostFactor}
  else if isfootonly then 1.0
  else if ispathramp then 1.0
  else if issidewalk then 1.05
  else if ispaving then 1.05
  else if iswaycrossing then 1.05
  else if isdedicatedbike then 1.45
  else if isbikeway then 1.55
  else if isalley then 1.75
  else if istertiary then 2.4
  else if issecondary then 3.0
  else if ismajor then 3.8
  else if highway=track then if isunpaved then 1.5 else 1.05
  else 1.8

assign uphillcostfactor = multiply costfactor ${hillFactor}
assign downhillcostfactor = costfactor

---context:node
assign initialcost =
  if railway=subway_entrance then 1000000
  else if highway=steps then 1000000
  else if highway=traffic_signals then ${sigCost}
  else if crossing=traffic_signals then ${sigCost}
  else if highway=crossing then 0
  else if barrier=gate|lift_gate|stile|turnstile then 180
  else 0
`.trim();
  }

  if (modeId === 'alley') {
    const sigCost = avoidSignals ? 115 : 25;
    const hillFactor = avoidHills ? 1.75 : 1.15;
    return `
---context:global
assign validForBikes = true
assign validForFoot = true
assign considerTurnRestrictions = false
assign pass1coefficient = 1.2
assign pass2coefficient = 0

${wayBase}
assign turncost = 5

assign initialcost =
  if issteps then 1000000
  else if ismotor then 1000000
  else if highway=proposed|abandoned|construction then 1000000
  else if iscrowded then ${crowdInitCost}
  else if ismajor then 120
  else if issecondary then 50
  else 0

assign costfactor =
  if issteps then 10000
  else if ismotor then 10000
  else if highway=proposed|abandoned|construction then 10000
  else if iscrowded then ${crowdCostFactor}
  else if isalley then 1.0
  else if ispavedtrack then 1.15
  else if istertiary then 1.3
  else if isbikeway then 1.3
  else if iswaycrossing then 1.3
  else if ispathramp then 1.5
  else if issecondary then 2.3
  else if ismajor then 3.2
  else if ispaving then 3.5
  else if issidewalk then 3.8
  else if isfootonly then 3.5
  else if highway=track then if isunpaved then 1.7 else 1.25
  else 1.5

assign uphillcostfactor = multiply costfactor ${hillFactor}
assign downhillcostfactor = costfactor

---context:node
assign initialcost =
  if railway=subway_entrance then 1000000
  else if highway=steps then 1000000
  else if highway=traffic_signals then ${sigCost}
  else if crossing=traffic_signals then ${sigCost}
  else if estimated_crossing_class=5|6 then ${avoidSignals ? 75 : 20}
  else if highway=crossing then 0
  else if barrier=gate|lift_gate|stile|turnstile then 220
  else 0
`.trim();
  }

  // 기본 bike (1. 안전 자전거도로)
  const sigCost = avoidSignals ? 95 : 25;
  const hillFactor = avoidHills ? 1.85 : 1.15;
  return `
---context:global
assign validForBikes = true
assign validForFoot = true
assign considerTurnRestrictions = false
assign pass1coefficient = 1.2
assign pass2coefficient = 0

${wayBase}
assign turncost = if ismajor then 35 else if issecondary then 20 else 5

assign initialcost =
  if issteps then 1000000
  else if ismotor then 1000000
  else if highway=proposed|abandoned|construction then 1000000
  else if iscrowded then ${crowdInitCost}
  else if isbikeway then 0
  else if issidewalk then 280
  else if ispaving then 220
  else if isfootonly then 200
  else if ismajor then 100
  else 0

assign costfactor =
  if issteps then 10000
  else if ismotor then 10000
  else if highway=proposed|abandoned|construction then 10000
  else if iscrowded then ${crowdCostFactor}
  else if isdedicatedbike then 1.0
  else if isbikeway then 1.06
  else if ispavedtrack then 1.2
  else if ispathramp then 1.65
  else if isalley then 1.75
  else if istertiary then 1.8
  else if issecondary then 1.95
  else if iswaycrossing then 2.2
  else if ismajor then 2.9
  else if ispaving then 6.5
  else if issidewalk then 8.0
  else if isfootonly then 6.0
  else if highway=track then if isunpaved then 2.8 else 1.2
  else 2.2

assign uphillcostfactor = multiply costfactor ${hillFactor}
assign downhillcostfactor = costfactor

---context:node
assign initialcost =
  if railway=subway_entrance then 1000000
  else if highway=steps then 1000000
  else if highway=traffic_signals then ${sigCost}
  else if crossing=traffic_signals then ${sigCost}
  else if highway=crossing then 0
  else if barrier=gate|lift_gate|stile|turnstile then 220
  else 0
`.trim();
}

function getPrefKey(modeId, prefs) {
  return `v45:${canonicalModeId(modeId)}:${prefs.avoidSignals !== false ? 1 : 0}${prefs.avoidHills ? 1 : 0}${prefs.avoidCrowded !== false ? 1 : 0}`;
}

async function ensureCustomProfile(modeId, prefs, signal) {
  const key = getPrefKey(modeId, prefs);
  if (profileIdCache.has(key)) return profileIdCache.get(key);

  const profileText = buildProfileText(modeId, prefs);
  const res = await fetch(`${BROUTER_BASE}/profile`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: profileText,
    signal
  });
  if (!res.ok) throw new Error(`PROFILE_HTTP_${res.status}`);
  const data = await res.json();
  if (data.error || !data.profileid) {
    throw new Error(data.error || 'PROFILE_UPLOAD_FAILED');
  }
  profileIdCache.set(key, data.profileid);
  saveProfileCache();
  return data.profileid;
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearingDeg(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const lat1 = toRad(a[0]);
  const lat2 = toRad(b[0]);
  const dLng = toRad(b[1] - a[1]);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function buildTurnSteps(line) {
  if (!Array.isArray(line) || line.length < 3) return [];
  const steps = [];
  let accumDist = 0;
  let lastTurnDist = 0;

  for (let i = 1; i < line.length - 1; i++) {
    const segLen = haversineMeters(line[i - 1][0], line[i - 1][1], line[i][0], line[i][1]);
    accumDist += segLen;
    if (accumDist - lastTurnDist < 45) continue;

    const prev = line[Math.max(0, i - 2)];
    const curr = line[i];
    const next = line[Math.min(line.length - 1, i + 2)];
    if (haversineMeters(prev[0], prev[1], curr[0], curr[1]) < 12) continue;
    if (haversineMeters(curr[0], curr[1], next[0], next[1]) < 12) continue;

    const b1 = bearingDeg(prev, curr);
    const b2 = bearingDeg(curr, next);
    const diff = ((b2 - b1 + 540) % 360) - 180;

    if (Math.abs(diff) >= 40) {
      let dir = '직진';
      let icon = '↑';
      if (diff >= 120) { dir = '크게 우회전'; icon = '↱'; }
      else if (diff >= 40) { dir = '우회전'; icon = '→'; }
      else if (diff <= -120) { dir = '크게 좌회전'; icon = '↰'; }
      else if (diff <= -40) { dir = '좌회전'; icon = '←'; }

      steps.push({
        index: i,
        lat: curr[0],
        lng: curr[1],
        distanceFromStart: Math.round(accumDist),
        direction: dir,
        icon
      });
      lastTurnDist = accumDist;
    }
  }
  return steps;
}

function buildCrossingWithTimingLabel(baseLabel, waitSec, sigType) {
  if (!baseLabel) return '🟡 무신호 횡단보도';
  if (sigType === 2 || !baseLabel.includes('대기')) {
    return Number.isFinite(waitSec) && waitSec > 0 ? `${baseLabel} [대기 약 ${waitSec}초]` : baseLabel;
  }
  return baseLabel;
}

function distanceToLineMeters(lat, lng, line) {
  let best = Infinity;
  for (let i = 0; i < line.length; i++) {
    const d = haversineMeters(lat, lng, line[i][0], line[i][1]);
    if (d < best) best = d;
  }
  return best;
}

export function classifyWayType(wayTags) {
  const w = String(wayTags || '');
  const isWayCrossing = /(?:^|\s)(?:footway|cycleway|path)=crossing(?:\s|$)/.test(w);
  if (isWayCrossing) return 'sidewalk';

  const isPaving = /(?:^|\s)surface=(?:paving_stones|sett|cobblestone|bricks)(?:\s|$)/.test(w);
  const isSegregated = /(?:^|\s)segregated=yes(?:\s|$)/.test(w);
  if (/(?:^|\s)(?:footway|cycleway)=sidewalk(?:\s|$)/.test(w) || (isPaving && !isSegregated)) {
    return 'sidewalk';
  }

  const hasDesignatedSeg = /(?:^|\s)bicycle=designated(?:\s|$)/.test(w) && isSegregated;
  if (
    /(?:^|\s)highway=cycleway(?:\s|$)/.test(w) ||
    hasDesignatedSeg ||
    /(?:^|\s)route_bicycle_(?:i|n|r|l)cn=yes(?:\s|$)/.test(w) ||
    /(?:^|\s)cycleway(?::left|:right)?=(?:track|lane|opposite_lane|opposite_track)(?:\s|$)/.test(w)
  ) {
    return 'cycleway';
  }

  if (/(?:^|\s)highway=track(?:\s|$)/.test(w)) {
    return /(?:^|\s)surface=(?:asphalt|concrete|paved)(?:\s|$)/.test(w) ? 'alley' : 'footpath';
  }
  if (/(?:^|\s)highway=(?:footway|pedestrian|path)(?:\s|$)/.test(w)) {
    return 'footpath';
  }
  if (/(?:^|\s)highway=(?:living_street|residential|unclassified|service)(?:\s|$)/.test(w)) {
    return 'alley';
  }
  return 'road';
}

function pointToCoordsPolylineMeters(lat, lng, pts) {
  let best = Infinity;
  if (!Array.isArray(pts) || pts.length < 2) return best;
  for (let i = 0; i < pts.length - 1; i++) {
    const aLat = pts[i][0];
    const aLng = pts[i][1];
    const bLat = pts[i + 1][0];
    const bLng = pts[i + 1][1];
    const refLat = (aLat + bLat) * 0.5;
    const kx = 111320 * Math.cos((refLat * Math.PI) / 180);
    const ky = 110540;
    const px = (lng - aLng) * kx;
    const py = (lat - aLat) * ky;
    const dx = (bLng - aLng) * kx;
    const dy = (bLat - aLat) * ky;
    const lenSq = dx * dx + dy * dy;
    let d;
    if (lenSq <= 1) {
      d = Math.hypot(px, py);
    } else {
      const t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
      d = Math.hypot(px - t * dx, py - t * dy);
    }
    if (d < best) best = d;
  }
  return best;
}

function prepareBikewayLines(rawLines) {
  if (!Array.isArray(rawLines) || !rawLines.length) return [];
  const prepared = [];
  for (const row of rawLines) {
    const pts = Array.isArray(row?.pts)
      ? row.pts
      : typeof row?.poly6 === 'string' && row.poly6
        ? decodePolyline6(row.poly6)
        : [];
    if (pts.length < 2) continue;
    let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
    for (const [la, lo] of pts) {
      if (la < minLat) minLat = la;
      if (la > maxLat) maxLat = la;
      if (lo < minLng) minLng = lo;
      if (lo > maxLng) maxLng = lo;
    }
    prepared.push({
      id: row.id,
      kind: Number(row.kind) === 1 ? 1 : 2,
      name: String(row.name || '').trim().replace(/국교천/g, '곡교천'),
      lenM: Number(row.lenM) || 0,
      minLat: minLat - 0.00022,
      maxLat: maxLat + 0.00022,
      minLng: minLng - 0.00026,
      maxLng: maxLng + 0.00026,
      pts
    });
  }
  return prepared;
}

function matchOfficialBikewayKind(midLat, midLng, endLat, endLng, segDist, preparedLines) {
  if (!preparedLines?.length || !Number.isFinite(midLat) || !Number.isFinite(midLng)) return 0;
  let bestKind = 0;
  const checkEnd = segDist < 40 && Number.isFinite(endLat) && Number.isFinite(endLng);

  for (const l of preparedLines) {
    if (l.kind >= bestKind && bestKind === 1) continue;
    const inMidBox = midLat >= l.minLat && midLat <= l.maxLat && midLng >= l.minLng && midLng <= l.maxLng;
    const inEndBox = checkEnd && endLat >= l.minLat && endLat <= l.maxLat && endLng >= l.minLng && endLng <= l.maxLng;
    if (!inMidBox && !inEndBox) continue;

    let hit = false;
    if (inMidBox && pointToCoordsPolylineMeters(midLat, midLng, l.pts) <= 18) {
      hit = true;
    } else if (inEndBox && pointToCoordsPolylineMeters(endLat, endLng, l.pts) <= 18) {
      hit = true;
    }
    if (hit) {
      if (l.kind === 1) return 1;
      bestKind = 2;
    }
  }
  return bestKind;
}

function classifyWayWithOfficialLines(wayTags, midLat, midLng, endLat, endLng, segDist, preparedLines) {
  const baseType = classifyWayType(wayTags);
  const isWayCrossing = /(?:^|\s)(?:footway|cycleway|path)=crossing(?:\s|$)/.test(String(wayTags || ''));
  if (isWayCrossing) return 'sidewalk';

  const matchedKind = matchOfficialBikewayKind(midLat, midLng, endLat, endLng, segDist, preparedLines);
  if (matchedKind === 1) return 'cycleway';
  if (matchedKind === 2 && baseType !== 'sidewalk') return 'shared_bike';
  return baseType;
}

function buildRouteSegments(line, msgs, preparedLines = []) {
  if (!Array.isArray(line) || line.length < 2) return [];
  if (!Array.isArray(msgs) || !msgs.length) {
    const meta = ROAD_TYPE_META.road;
    return [{ type: 'road', color: meta.color, label: meta.label, points: line }];
  }

  const segments = [];
  let cursor = 0;
  let prevLat = line[0][0];
  let prevLng = line[0][1];

  for (const row of msgs) {
    const lng = Number(row?.[0]) / 1e6;
    const lat = Number(row?.[1]) / 1e6;
    const segDist = Number(row?.[3]) || 0;
    const midLat = Number.isFinite(lat) ? (prevLat + lat) * 0.5 : prevLat;
    const midLng = Number.isFinite(lng) ? (prevLng + lng) * 0.5 : prevLng;
    const type = classifyWayWithOfficialLines(row?.[9] || '', midLat, midLng, lat, lng, segDist, preparedLines);
    const meta = ROAD_TYPE_META[type] || ROAD_TYPE_META.road;
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      prevLat = lat;
      prevLng = lng;
    }

    let endIdx = -1;
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      let bestDist = Infinity;
      for (let j = cursor; j < line.length; j++) {
        const d = haversineMeters(lat, lng, line[j][0], line[j][1]);
        if (d < 4) {
          endIdx = j;
          break;
        }
        if (d < bestDist) {
          bestDist = d;
          endIdx = j;
        } else if (bestDist < 15 && d > bestDist + 8) {
          break;
        }
      }
    }

    if (endIdx <= cursor) {
      endIdx = Math.min(line.length - 1, cursor + 1);
    }

    const pts = line.slice(cursor, endIdx + 1);
    if (pts.length >= 2) {
      const prev = segments[segments.length - 1];
      if (prev && prev.type === type) {
        prev.points.push(...pts.slice(1));
      } else {
        segments.push({ type, color: meta.color, label: meta.label, points: pts });
      }
    }
    cursor = endIdx;
    if (cursor >= line.length - 1) break;
  }

  if (cursor < line.length - 1) {
    const lastType = segments[segments.length - 1]?.type || 'road';
    const meta = ROAD_TYPE_META[lastType] || ROAD_TYPE_META.road;
    const tail = line.slice(cursor);
    if (tail.length >= 2) {
      if (segments.length) segments[segments.length - 1].points.push(...tail.slice(1));
      else segments.push({ type: lastType, color: meta.color, label: meta.label, points: tail });
    }
  }

  return segments.length
    ? segments
    : [{ type: 'road', color: ROAD_TYPE_META.road.color, label: ROAD_TYPE_META.road.label, points: line }];
}

function collectAvoidedCrowdedZones(line, crowdedZones, waypoints = [], avoidCrowded = true) {
  if (!avoidCrowded || !Array.isArray(crowdedZones) || !crowdedZones.length || !Array.isArray(line) || line.length < 2) {
    return [];
  }
  const near = [];
  for (const z of crowdedZones) {
    if (!Number.isFinite(z?.lat) || !Number.isFinite(z?.lng)) continue;
    const radius = Math.max(18, Math.min(90, Number(z.radius) || 40));
    if (Array.isArray(waypoints) && waypoints.some((w) => haversineMeters(w.lat, w.lng, z.lat, z.lng) < radius + 30)) {
      continue;
    }
    const d = distanceToLineMeters(z.lat, z.lng, line);
    if (d <= 260) {
      near.push({ z, d, radius });
    }
  }
  near.sort((a, b) => (a.z.kind !== b.z.kind ? a.z.kind - b.z.kind : a.d - b.d));

  const out = [];
  for (const item of near) {
    const nm = String(item.z.name || '시장·혼잡구역').trim();
    const dup = out.some(
      (prev) => prev.name === nm && haversineMeters(prev.lat, prev.lng, item.z.lat, item.z.lng) < 140
    );
    if (dup) continue;
    out.push({
      lat: item.z.lat,
      lng: item.z.lng,
      radius: item.radius,
      kind: Number(item.z.kind) || 1,
      name: nm
    });
    if (out.length >= 12) break;
  }
  return out;
}

function buildCumDist(line) {
  const cumDist = new Array(line.length).fill(0);
  for (let i = 1; i < line.length; i++) {
    cumDist[i] = cumDist[i - 1] + haversineMeters(line[i - 1][0], line[i - 1][1], line[i][0], line[i][1]);
  }
  return cumDist;
}

export function projectToLineMeters(lat, lng, line, cumDist = null) {
  if (!Array.isArray(line) || !line.length) return { dist: Infinity, alongM: 0 };
  if (line.length === 1) return { dist: haversineMeters(lat, lng, line[0][0], line[0][1]), alongM: 0 };
  const cd = cumDist || buildCumDist(line);
  let bestDist = Infinity;
  let bestAlong = 0;

  for (let i = 0; i < line.length - 1; i++) {
    const aLat = line[i][0];
    const aLng = line[i][1];
    const bLat = line[i + 1][0];
    const bLng = line[i + 1][1];
    const refLat = (aLat + bLat) * 0.5;
    const kx = 111320 * Math.cos((refLat * Math.PI) / 180);
    const ky = 110540;
    const dx = (bLng - aLng) * kx;
    const dy = (bLat - aLat) * ky;
    const px = (lng - aLng) * kx;
    const py = (lat - aLat) * ky;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 0.01 ? Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq)) : 0;
    const d = Math.hypot(px - t * dx, py - t * dy);
    if (d < bestDist) {
      bestDist = d;
      const segLen = cd[i + 1] - cd[i];
      bestAlong = cd[i] + t * segLen;
    }
  }
  return { dist: bestDist, alongM: bestAlong };
}

function findMatchingSignalCluster(signals, lat, lng, alongM) {
  return signals.find((s) => {
    const d = haversineMeters(s.lat, s.lng, lat, lng);
    if (d < 35) return true;
    if (Number.isFinite(alongM) && Number.isFinite(s.alongM)) {
      return Math.abs(alongM - s.alongM) < 38 && d < 45;
    }
    return false;
  });
}

function parseBRouterGeoJson(
  data,
  modeMeta,
  engineLabel,
  customCrossings = [],
  preparedLines = [],
  crowdedZones = [],
  { avoidCrowded = true, waypoints = [] } = {}
) {
  const feature = data?.features?.[0];
  const coords = feature?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) {
    throw new Error('NO_ROUTE');
  }

  const props = feature.properties || {};
  const line = coords.map(([lng, lat]) => [lat, lng]);
  const distanceM = Number(props['track-length']);
  const ascendM = Math.max(0, Math.round(Number(props['filtered ascend']) || 0));

  const msgs = Array.isArray(props.messages) ? props.messages.slice(1) : [];

  const signals = [];
  let cyclewayM = 0;
  let sharedBikeM = 0;
  let alleyM = 0;
  let sidewalkM = 0;
  let footpathM = 0;
  let roadM = 0;

  // 사용자 등록/수정/제거 항목(!c.official) 최우선 분리
  const allList = Array.isArray(customCrossings) ? customCrossings : [];
  const userRemoved = allList.filter((c) => !c.official && c.removed === true && Number.isFinite(c?.lat) && Number.isFinite(c?.lng));
  const userUnsignal = allList.filter(
    (c) => !c.official && !c.removed && c.hasSignal === false && Number.isFinite(c?.lat) && Number.isFinite(c?.lng)
  );
  const userSignals = allList.filter(
    (c) => !c.official && !c.removed && c.hasSignal !== false && Number.isFinite(c?.lat) && Number.isFinite(c?.lng)
  );
  const officialSignalsAll = allList.filter((c) => c.official && c.hasSignal && Number.isFinite(c?.lat) && Number.isFinite(c?.lng));

  const isRemovedAt = (lat, lng) => userRemoved.some((r) => haversineMeters(r.lat, r.lng, lat, lng) <= 35);
  const isForcedUnsignalAt = (lat, lng) => userUnsignal.some((u) => haversineMeters(u.lat, u.lng, lat, lng) <= 35);
  const isForcedSignalAt = (lat, lng) => userSignals.some((u) => haversineMeters(u.lat, u.lng, lat, lng) <= 35);

  const cumDist = buildCumDist(line);
  const totalRouteLenM = cumDist[cumDist.length - 1] || 0;

  // 경로 선분에 실제로 교차·진입하는 횡단보도만 선별 (옆 인도로 스쳐 가는 평행 횡단보도 제외)
  const nearCustom = [];
  for (const c of allList) {
    if (!Number.isFinite(c?.lat) || !Number.isFinite(c?.lng)) continue;
    if (!c.official && c.removed) continue;
    if (c.official && isRemovedAt(c.lat, c.lng)) continue;
    const proj = projectToLineMeters(c.lat, c.lng, line, cumDist);
    // 공식 횡단보도는 경로 중심선 <= 9m (6차로 이상 광로는 <= 12m), 사용자 직접 핀은 <= 26m만 실제 횡단으로 인정
    const radiusLimit = !c.official ? 26 : (Number(c.lanes) || 0) >= 6 ? 12 : 9;
    if (proj.dist <= radiusLimit) {
      // 출발/도착점 4m 이내 말단 노이즈 제외 (사용자 핀 제외)
      if (c.official && totalRouteLenM > 40 && (proj.alongM < 4 || proj.alongM > totalRouteLenM - 4)) continue;
      if (c.official && isForcedUnsignalAt(c.lat, c.lng)) {
        nearCustom.push({
          ...c,
          alongM: proj.alongM,
          projDist: proj.dist,
          hasSignal: false,
          redSec: 0,
          greenSec: 0,
          sigType: 0,
          custom: true,
          label: '🟡 내가 무신호로 변경한 횡단보도'
        });
      } else {
        nearCustom.push({ ...c, alongM: proj.alongM, projDist: proj.dist });
      }
    }
  }
  // 사용자 항목 우선, 그 다음 신호등(hasSignal=true) 우선
  nearCustom.sort((a, b) => {
    const uA = a.official ? 1 : 0;
    const uB = b.official ? 1 : 0;
    if (uA !== uB) return uA - uB;
    const sA = a.hasSignal !== false ? 0 : 1;
    const sB = b.hasSignal !== false ? 0 : 1;
    return sA - sB;
  });

  let prevLat = line[0][0];
  let prevLng = line[0][1];

  for (const row of msgs) {
    const segDist = Number(row?.[3]) || 0;
    const wayTags = String(row?.[9] || '');
    const nodeTags = String(row?.[10] || '');
    const rowLng = Number(row?.[0]) / 1e6;
    const rowLat = Number(row?.[1]) / 1e6;
    const midLat = Number.isFinite(rowLat) ? (prevLat + rowLat) * 0.5 : prevLat;
    const midLng = Number.isFinite(rowLng) ? (prevLng + rowLng) * 0.5 : prevLng;
    if (Number.isFinite(rowLat) && Number.isFinite(rowLng)) {
      prevLat = rowLat;
      prevLng = rowLng;
    }

    const isWayCrossing = /(?:^|\s)(?:footway|cycleway|path)=crossing(?:\s|$)/.test(wayTags);
    const segType = classifyWayWithOfficialLines(wayTags, midLat, midLng, rowLat, rowLng, segDist, preparedLines);
    if (segType === 'cycleway') cyclewayM += segDist;
    else if (segType === 'shared_bike') sharedBikeM += segDist;
    else if (segType === 'alley') alleyM += segDist;
    else if (segType === 'sidewalk') sidewalkM += segDist;
    else if (segType === 'footpath') footpathM += segDist;
    else roadM += segDist;

    const isTrafficSignal = /traffic_signals/.test(nodeTags) || /traffic_signals/.test(wayTags);
    const isExplicitUncontrolled = /crossing=uncontrolled/.test(nodeTags);
    const isNodeCrossing =
      /(?:^|\s)highway=crossing(?:\s|$)/.test(nodeTags) ||
      /crossing=(marked|zebra|traffic_signals|island|uncontrolled)/.test(nodeTags);

    // estimated_crossing_class 오탐 완전 제거: 실제 횡단보도/신호등 태그만 감지
    if (isWayCrossing || isTrafficSignal || isNodeCrossing) {
      const lng = Number(row?.[0]) / 1e6;
      const lat = Number(row?.[1]) / 1e6;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        if (isRemovedAt(lat, lng)) continue;

        const forcedUnsignal = isForcedUnsignalAt(lat, lng);
        const forcedSignal = isForcedSignalAt(lat, lng);
        const nearbyOfficialSig = nearCustom.find(
          (c) => c.hasSignal !== false && haversineMeters(c.lat, c.lng, lat, lng) < 22
        );
        const nearbyOfficialDirect = officialSignalsAll.find(
          (c) => !isRemovedAt(c.lat, c.lng) && haversineMeters(c.lat, c.lng, lat, lng) <= 18
        );
        const hasOfficialDbArea = officialSignalsAll.some(
          (c) => haversineMeters(c.lat, c.lng, lat, lng) <= 1500
        );

        let hasSignal = false;
        if (forcedUnsignal) {
          hasSignal = false;
        } else if (forcedSignal) {
          hasSignal = true;
        } else if (isExplicitUncontrolled) {
          hasSignal = false;
        } else if (nearbyOfficialSig) {
          hasSignal = true;
        } else if (isTrafficSignal) {
          // 정부 공식 신호등 DB가 있는 구역(예: 아산·서울·천안 등)에서는 반경 18m 내 공식 신호등이 있을 때만 인정
          hasSignal = !hasOfficialDbArea || Boolean(nearbyOfficialDirect);
        }

        const matchedOfficial = hasSignal ? (nearbyOfficialSig || nearbyOfficialDirect) : null;
        const redSec = Number(matchedOfficial?.redSec) || 0;
        const greenSec = Number(matchedOfficial?.greenSec) || 0;
        const sigType = hasSignal ? (Number(matchedOfficial?.sigType) || 1) : 0;
        const waitSec = computeSignalWaitSec({ hasSignal, redSec, greenSec, sigType });

        const baseLabel = forcedUnsignal
          ? '🟡 무신호 횡단보도(수정)'
          : matchedOfficial
            ? (matchedOfficial.official ? formatOfficialCrossingLabel(matchedOfficial) : matchedOfficial.label)
            : (hasSignal ? '🔴 신호 횡단보도' : '🟡 무신호 횡단보도');
        const label = buildCrossingWithTimingLabel(baseLabel, waitSec, sigType);

        const { alongM } = projectToLineMeters(lat, lng, line, cumDist);
        const existing = findMatchingSignalCluster(signals, lat, lng, alongM);
        if (existing) {
          if (hasSignal && !existing.hasSignal && !forcedUnsignal) {
            existing.hasSignal = true;
            existing.redSec = redSec;
            existing.greenSec = greenSec;
            existing.sigType = sigType;
            existing.waitSec = waitSec;
            existing.label = label;
          } else if (matchedOfficial && !existing.official) {
            existing.redSec = redSec;
            existing.greenSec = greenSec;
            existing.sigType = sigType;
            existing.waitSec = waitSec;
            existing.label = label;
          }
          if (matchedOfficial?.official) existing.official = true;
        } else {
          signals.push({
            lat,
            lng,
            alongM,
            hasSignal,
            redSec,
            greenSec,
            sigType,
            waitSec,
            label,
            official: Boolean(matchedOfficial?.official),
            custom: Boolean(forcedUnsignal || forcedSignal || (matchedOfficial && !matchedOfficial.official))
          });
        }
      }
    }
  }

  // 정부 공식 횡단보도·신호등 DB + 사용자가 직접 등록/수정한 횡단보도 교차로 단위(35m) 정밀 병합
  for (const c of nearCustom) {
    if (isRemovedAt(c.lat, c.lng)) continue;
    const forcedUnsignal = c.official && isForcedUnsignalAt(c.lat, c.lng);
    const hasSignal = forcedUnsignal ? false : c.hasSignal !== false;
    const redSec = hasSignal ? (Number(c.redSec) || 0) : 0;
    const greenSec = hasSignal ? (Number(c.greenSec) || 0) : 0;
    const sigType = hasSignal ? (Number(c.sigType) || 1) : 0;
    const waitSec = computeSignalWaitSec({ hasSignal, redSec, greenSec, sigType });
    const baseLabel = forcedUnsignal
      ? '🟡 무신호 횡단보도(수정)'
      : c.official
        ? formatOfficialCrossingLabel(c)
        : (c.label || (hasSignal ? '🔴 내가 등록한 신호 횡단보도' : '🟡 내가 등록한 무신호 횡단보도'));
    const label = buildCrossingWithTimingLabel(baseLabel, waitSec, sigType);

    const dup = findMatchingSignalCluster(signals, c.lat, c.lng, c.alongM);
    if (!dup) {
      signals.push({
        lat: c.lat,
        lng: c.lng,
        alongM: c.alongM,
        hasSignal,
        redSec,
        greenSec,
        sigType,
        waitSec,
        label,
        custom: !c.official || forcedUnsignal,
        official: Boolean(c.official)
      });
    } else if (!c.official || forcedUnsignal || (!dup.custom && (hasSignal || !dup.official))) {
      if (!dup.custom && (!dup.hasSignal || !c.official || forcedUnsignal || (redSec > 0 && !(dup.redSec > 0)))) {
        dup.hasSignal = hasSignal;
        dup.redSec = redSec;
        dup.greenSec = greenSec;
        dup.sigType = sigType;
        dup.waitSec = waitSec;
        dup.label = label;
      }
      if (c.official) dup.official = true;
      else dup.custom = true;
    }
  }

  const signalCount = signals.filter((s) => s.hasSignal && s.sigType !== 2).length;
  const unsignalCount = signals.filter((s) => !s.hasSignal || s.sigType === 2).length;

  const totalSegDist = Math.max(1, cyclewayM + sharedBikeM + alleyM + sidewalkM + footpathM + roadM);
  const totalDist = Number.isFinite(distanceM) && distanceM > 0 ? distanceM : totalSegDist;
  const cyclewayPct = Math.round((cyclewayM / totalSegDist) * 100);
  const sharedBikePct = Math.round((sharedBikeM / totalSegDist) * 100);
  const alleyPct = Math.round((alleyM / totalSegDist) * 100);
  const sidewalkPct = Math.round((sidewalkM / totalSegDist) * 100);
  const footpathPct = Math.round((footpathM / totalSegDist) * 100);
  const nonRoadSum = cyclewayPct + sharedBikePct + alleyPct + sidewalkPct + footpathPct;
  const roadPct = Math.max(0, 100 - nonRoadSum);
  const officialBikePct = Math.min(100, cyclewayPct + sharedBikePct);
  const narrowPct = Math.min(100, officialBikePct + alleyPct + sidewalkPct + footpathPct);
  const majorPct = roadPct;
  const segments = buildRouteSegments(line, msgs, preparedLines);

  const ridingSeconds =
    cyclewayM / 5.55 +
    sharedBikeM / 4.6 +
    (alleyM + roadM) / 4.2 +
    (sidewalkM + footpathM) / 2.65 +
    (ascendM / 10) * 12;
  const signalWaitSeconds = signals.reduce((sum, s) => sum + (Number(s.waitSec) || computeSignalWaitSec(s)), 0);
  const estimatedSeconds = Math.round(ridingSeconds + signalWaitSeconds);

  return {
    modeId: modeMeta.id,
    label: modeMeta.label,
    shortLabel: modeMeta.shortLabel,
    badge: modeMeta.badge,
    color: modeMeta.color,
    desc: modeMeta.desc,
    engine: engineLabel,
    line,
    segments,
    distanceM: totalDist,
    distanceKm: totalDist / 1000,
    seconds: estimatedSeconds,
    ridingSeconds: Math.round(ridingSeconds),
    signalWaitSeconds,
    signals,
    signalCount,
    unsignalCount,
    totalCrossingCount: signals.length,
    ascendM,
    cyclewayM: Math.round(cyclewayM),
    sharedBikeM: Math.round(sharedBikeM),
    cyclewayPct,
    sharedBikePct,
    officialBikePct,
    alleyPct,
    sidewalkPct,
    footpathPct,
    roadPct,
    narrowPct,
    majorPct,
    avoidedCrowdedZones: collectAvoidedCrowdedZones(line, crowdedZones, waypoints, avoidCrowded),
    steps: buildTurnSteps(line)
  };
}

export function decodePolyline6(encoded) {
  let index = 0, lat = 0, lng = 0;
  const points = [];
  while (index < encoded.length) {
    let result = 0, shift = 0, byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    lat += result & 1 ? ~(result >> 1) : result >> 1;
    result = 0;
    shift = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    lng += result & 1 ? ~(result >> 1) : result >> 1;
    points.push([lat / 1e6, lng / 1e6]);
  }
  return points;
}

async function fetchValhallaFallback(waypoints, modeMeta, signal) {
  const payload = {
    locations: waypoints.map((p) => ({ lat: p.lat, lon: p.lng, type: 'break' })),
    costing: 'bicycle',
    units: 'kilometers',
    language: 'ko-KR',
    directions_type: 'none',
    costing_options: {
      bicycle: {
        bicycle_type: 'hybrid',
        use_roads: modeMeta.id === 'bike' ? 0.05 : modeMeta.id === 'foot' ? 0.08 : modeMeta.id === 'alley' ? 0.2 : modeMeta.id === 'nosignal' ? 0.15 : 0.6
      }
    }
  };
  const res = await fetch(VALHALLA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
    signal
  });
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const data = await res.json();
  const legs = data?.trip?.legs || [];
  const line = legs.flatMap((leg) => decodePolyline6(leg.shape || ''));
  const summary = data?.trip?.summary;
  if (!summary || line.length < 2) throw new Error('NO_ROUTE');

  const distanceM = Math.round(summary.length * 1000);
  return {
    modeId: modeMeta.id,
    label: modeMeta.label,
    shortLabel: modeMeta.shortLabel,
    badge: modeMeta.badge,
    color: modeMeta.color,
    desc: modeMeta.desc,
    engine: 'Valhalla(백업)',
    line,
    distanceM,
    distanceKm: distanceM / 1000,
    seconds: Math.round(summary.time),
    ridingSeconds: Math.round(summary.time),
    signalWaitSeconds: 0,
    signals: [],
    signalCount: null,
    unsignalCount: null,
    ascendM: 0,
    alleyPct: null,
    cyclewayPct: null,
    sharedBikePct: null,
    officialBikePct: null,
    sidewalkPct: null,
    footpathPct: null,
    roadPct: null,
    narrowPct: null,
    majorPct: null,
    avoidedCrowdedZones: [],
    segments: [{ type: 'road', color: ROAD_TYPE_META.road.color, label: ROAD_TYPE_META.road.label, points: line }],
    steps: buildTurnSteps(line)
  };
}

function pointToSegmentMeters(lat, lng, a, b) {
  const refLat = (a.lat + b.lat) / 2;
  const kx = 111320 * Math.cos((refLat * Math.PI) / 180);
  const ky = 110540;
  const px = (lng - a.lng) * kx;
  const py = (lat - a.lat) * ky;
  const dx = (b.lng - a.lng) * kx;
  const dy = (b.lat - a.lat) * ky;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1) return Math.hypot(px, py);
  const t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
  return Math.hypot(px - t * dx, py - t * dy);
}

function distanceToCorridorMeters(lat, lng, waypoints) {
  if (!Array.isArray(waypoints) || waypoints.length < 2) return Infinity;
  let best = Infinity;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const d = pointToSegmentMeters(lat, lng, waypoints[i], waypoints[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

function buildNogosParam(
  waypoints,
  rawModeId,
  prefs,
  customCrossings,
  crowdedZones = [],
  { softCrowded = false } = {}
) {
  const modeId = canonicalModeId(rawModeId);
  const parts = [];

  // Layer 2: 전통시장·시장길·보행밀집구역 무조건 우회 (모든 검색 모드 1~5 공통 적용)
  const avoidCrowded = prefs?.avoidCrowded !== false;
  if (avoidCrowded && Array.isArray(crowdedZones) && crowdedZones.length) {
    const crowdedWeight = softCrowded ? 35 : -1;
    const zoneCandidates = [];
    for (const z of crowdedZones) {
      if (!Number.isFinite(z?.lat) || !Number.isFinite(z?.lng)) continue;
      const radius = Math.max(18, Math.min(90, Number(z.radius) || 40));
      if (waypoints.some((w) => haversineMeters(w.lat, w.lng, z.lat, z.lng) < radius + 30)) continue;
      const corridorDist = distanceToCorridorMeters(z.lat, z.lng, waypoints);
      if (corridorDist > 600) continue;
      const prio = corridorDist - (z.kind === 1 ? 180 : z.kind === 2 ? 120 : 60) - radius;
      zoneCandidates.push({ z, radius, prio });
    }
    zoneCandidates.sort((a, b) => a.prio - b.prio);
    for (const item of zoneCandidates.slice(0, 28)) {
      parts.push(`${item.z.lng.toFixed(6)},${item.z.lat.toFixed(6)},${Math.round(item.radius)},${crowdedWeight}`);
    }
  }

  if (modeId === 'shortest' || prefs?.avoidSignals === false || !Array.isArray(customCrossings) || !customCrossings.length) {
    return parts.join('|');
  }

  // 무신호 횡단보도(hasSignal=false)와 점멸신호등(sigType=2)은 절대 nogos에 넣지 않아 서행 통과 보장!
  // nosignal(신호피해 가기): 경로 복도(300m) 내 모든 정주기 신호등 회피 (radius=13, weight=8, limit=20)
  // bike/alley/foot: 사용자 신호 핀 + 적색 70초 이상 / 6차로 이상 대형 신호등 선별 회피 (radius=11, weight=3, limit=12)
  const isNoSignal = modeId === 'nosignal';
  const radius = isNoSignal ? 13 : 11;
  const baseWeight = isNoSignal ? 8 : 3;
  const limit = isNoSignal ? 20 : 12;
  const maxCorridorDist = 300;

  // 사용자가 제거(removed) 또는 무신호(hasSignal=false)로 지정한 좌표 반경 35m 이내 신호는 nogos에서 100% 제외
  const userOverridesOff = customCrossings.filter(
    (c) => !c.official && (c.removed === true || c.hasSignal === false) && Number.isFinite(c?.lat) && Number.isFinite(c?.lng)
  );

  const candidates = [];
  for (const c of customCrossings) {
    if (!Number.isFinite(c?.lat) || !Number.isFinite(c?.lng)) continue;
    if (!c.official && c.removed === true) continue;
    if (c.sigType === 2) continue;
    const isUserSignal = !c.official && c.hasSignal !== false;
    const isOfficialSignal = Boolean(c.official && c.hasSignal === true);
    if (!isUserSignal && !isOfficialSignal) continue;
    if (isOfficialSignal && userOverridesOff.some((u) => haversineMeters(u.lat, u.lng, c.lat, c.lng) <= 35)) continue;
    if (waypoints.some((w) => haversineMeters(w.lat, w.lng, c.lat, c.lng) < 55)) continue;

    const redSec = Number(c.redSec) || 60;
    const lanes = Number(c.lanes) || 0;
    if (!isNoSignal && !isUserSignal && redSec < 70 && lanes < 6) continue;

    const corridorDist = distanceToCorridorMeters(c.lat, c.lng, waypoints);
    if (corridorDist > maxCorridorDist) continue;
    const heavyBonus = redSec >= 80 || lanes >= 6 ? 2 : 0;
    const priorityScore = corridorDist - Math.min(200, redSec * 1.4);
    candidates.push({ c, isUserSignal, priorityScore, weight: baseWeight + heavyBonus });
  }

  candidates.sort((a, b) => {
    if (a.isUserSignal !== b.isUserSignal) return a.isUserSignal ? -1 : 1;
    return a.priorityScore - b.priorityScore;
  });

  const valid = candidates.slice(0, limit);
  for (const x of valid) {
    parts.push(`${x.c.lng.toFixed(6)},${x.c.lat.toFixed(6)},${radius},${x.weight}`);
  }
  return parts.join('|');
}

async function fetchSingleRoute(waypoints, modeMeta, prefs, signal, customCrossings = [], options = {}) {
  const profileModeId = options.profileModeId || modeMeta.id;
  const preparedLines = Array.isArray(options.preparedLines) ? options.preparedLines : [];
  const crowdedZones = Array.isArray(options.crowdedZones) ? options.crowdedZones : [];
  const avoidCrowded = prefs?.avoidCrowded !== false;
  const lonlats = waypoints.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join('|');
  const nogos = buildNogosParam(waypoints, profileModeId, prefs, customCrossings, crowdedZones, { softCrowded: false });
  const softNogos = buildNogosParam(waypoints, profileModeId, prefs, customCrossings, crowdedZones, { softCrowded: true });
  const engineLabel = '두바퀴 4.2 대한민국 공식 자전거도로·정밀 횡단보도·시장길 우회 엔진';
  const parseOpts = { avoidCrowded, waypoints };

  const queryCustom = async (profileId, nogoStr) => {
    const params = new URLSearchParams({
      lonlats,
      profile: profileId,
      alternativeidx: '0',
      format: 'geojson'
    });
    if (nogoStr) params.set('nogos', nogoStr);
    let r = await fetch(`${BROUTER_BASE}?${params}`, {
      headers: { Accept: 'application/json' },
      signal
    });
    if (r.status === 429 || r.status === 503) {
      await new Promise((resolve) => setTimeout(resolve, 450));
      r = await fetch(`${BROUTER_BASE}?${params}`, {
        headers: { Accept: 'application/json' },
        signal
      });
    }
    return r;
  };

  try {
    const profileId = await ensureCustomProfile(profileModeId, prefs, signal);
    let res = await queryCustom(profileId, nogos);
    if (res.ok) {
      const data = await res.json();
      return parseBRouterGeoJson(data, modeMeta, engineLabel, customCrossings, preparedLines, crowdedZones, parseOpts);
    }

    // 하드 nogo(-1)로 도로가 막히거나 프로필이 만료된 경우 소프트 우회(weight=35) + 프로필 재업로드로 자동 복구
    if (res.status === 400 || res.status === 404 || res.status === 500) {
      if (softNogos && softNogos !== nogos) {
        const softRes = await queryCustom(profileId, softNogos);
        if (softRes.ok) {
          const softData = await softRes.json();
          return parseBRouterGeoJson(softData, modeMeta, engineLabel, customCrossings, preparedLines, crowdedZones, parseOpts);
        }
      }
      profileIdCache.delete(getPrefKey(profileModeId, prefs));
      const freshId = await ensureCustomProfile(profileModeId, prefs, signal);
      const retryRes = await queryCustom(freshId, softNogos || nogos);
      if (retryRes.ok) {
        const retryData = await retryRes.json();
        return parseBRouterGeoJson(retryData, modeMeta, engineLabel, customCrossings, preparedLines, crowdedZones, parseOpts);
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') throw err;
  }

  try {
    const params = new URLSearchParams({
      lonlats,
      profile: modeMeta.fallbackProfile,
      alternativeidx: '0',
      format: 'geojson'
    });
    if (softNogos) params.set('nogos', softNogos);
    const res = await fetch(`${BROUTER_BASE}?${params}`, {
      headers: { Accept: 'application/json' },
      signal
    });
    if (res.ok) {
      const data = await res.json();
      return parseBRouterGeoJson(
        data,
        modeMeta,
        `BRouter(${modeMeta.fallbackProfile})`,
        customCrossings,
        preparedLines,
        crowdedZones,
        parseOpts
      );
    }
  } catch (err) {
    if (err.name === 'AbortError') throw err;
  }

  return fetchValhallaFallback(waypoints, modeMeta, signal);
}

async function fetchOfficialCrossingsInBbox(waypoints, signal) {
  try {
    const lats = waypoints.map((w) => w.lat);
    const lngs = waypoints.map((w) => w.lng);
    const pad = 0.012;
    const minLat = Math.min(...lats) - pad;
    const maxLat = Math.max(...lats) + pad;
    const minLng = Math.min(...lngs) - pad;
    const maxLng = Math.max(...lngs) + pad;
    if (maxLat - minLat > 0.45 || maxLng - minLng > 0.45) return [];

    const url = `${OFFICIAL_CROSSINGS_API}?minLat=${minLat.toFixed(5)}&maxLat=${maxLat.toFixed(5)}&minLng=${minLng.toFixed(5)}&maxLng=${maxLng.toFixed(5)}`;
    const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.crossings || []).map((c) => {
      const enriched = {
        lat: c.lat,
        lng: c.lng,
        hasSignal: Boolean(c.hasSignal),
        lanes: Number(c.lanes) || 0,
        redSec: Number(c.redSec) || 0,
        greenSec: Number(c.greenSec) || 0,
        sigType: Number(c.sigType) || (c.hasSignal ? 1 : 0),
        official: true
      };
      enriched.label = formatOfficialCrossingLabel(enriched);
      return enriched;
    });
  } catch {
    return [];
  }
}

async function fetchOfficialCrowdedZonesInBbox(waypoints, signal) {
  try {
    if (!Array.isArray(waypoints) || !waypoints.length) return [];
    const lats = waypoints.map((w) => w.lat);
    const lngs = waypoints.map((w) => w.lng);
    const straightDist =
      waypoints.length >= 2
        ? haversineMeters(waypoints[0].lat, waypoints[0].lng, waypoints[waypoints.length - 1].lat, waypoints[waypoints.length - 1].lng)
        : 1500;
    const padDeg = Math.min(0.018, Math.max(0.01, (straightDist / 111000) * 0.45));
    const minLat = Math.min(...lats) - padDeg;
    const maxLat = Math.max(...lats) + padDeg;
    const minLng = Math.min(...lngs) - padDeg;
    const maxLng = Math.max(...lngs) + padDeg;
    if (![minLat, maxLat, minLng, maxLng].every(Number.isFinite) || maxLat - minLat > 0.44 || maxLng - minLng > 0.44) {
      return [];
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3800);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const url = `${OFFICIAL_CROWDED_ZONES_API}?minLat=${minLat.toFixed(5)}&maxLat=${maxLat.toFixed(5)}&minLng=${minLng.toFixed(5)}&maxLng=${maxLng.toFixed(5)}`;
      const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data.zones) ? data.zones : [];
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  } catch {
    return [];
  }
}

export async function fetchOfficialBikewayLinesInBbox(input, signal) {
  try {
    let minLat, maxLat, minLng, maxLng;
    if (Array.isArray(input)) {
      if (!input.length) return [];
      const lats = input.map((w) => w.lat);
      const lngs = input.map((w) => w.lng);
      const straightDist =
        input.length >= 2
          ? haversineMeters(input[0].lat, input[0].lng, input[input.length - 1].lat, input[input.length - 1].lng)
          : 1500;
      const padDeg = Math.min(0.018, Math.max(0.008, (straightDist / 111000) * 0.5));
      minLat = Math.min(...lats) - padDeg;
      maxLat = Math.max(...lats) + padDeg;
      minLng = Math.min(...lngs) - padDeg;
      maxLng = Math.max(...lngs) + padDeg;
    } else if (input && typeof input === 'object') {
      minLat = Number(input.minLat);
      maxLat = Number(input.maxLat);
      minLng = Number(input.minLng);
      maxLng = Number(input.maxLng);
    } else {
      return [];
    }

    if (![minLat, maxLat, minLng, maxLng].every(Number.isFinite) || maxLat - minLat > 0.44 || maxLng - minLng > 0.44) {
      return [];
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3800);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const url = `${OFFICIAL_BIKEWAY_LINES_API}?minLat=${minLat.toFixed(5)}&maxLat=${maxLat.toFixed(5)}&minLng=${minLng.toFixed(5)}&maxLng=${maxLng.toFixed(5)}`;
      const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data.lines) ? data.lines : [];
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  } catch {
    return [];
  }
}

class MinHeap {
  constructor() {
    this.a = [];
  }
  push(item) {
    this.a.push(item);
    let i = this.a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.a[p].d <= this.a[i].d) break;
      const tmp = this.a[p];
      this.a[p] = this.a[i];
      this.a[i] = tmp;
      i = p;
    }
  }
  pop() {
    const top = this.a[0];
    const last = this.a.pop();
    if (this.a.length && last) {
      this.a[0] = last;
      let i = 0;
      const n = this.a.length;
      while (true) {
        let best = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && this.a[l].d < this.a[best].d) best = l;
        if (r < n && this.a[r].d < this.a[best].d) best = r;
        if (best === i) break;
        const tmp = this.a[best];
        this.a[best] = this.a[i];
        this.a[i] = tmp;
        i = best;
      }
    }
    return top;
  }
  get size() {
    return this.a.length;
  }
}

function buildOfficialBikewaySpine(start, end, preparedLines, kindFilter = null, crowdedZones = [], avoidCrowded = true) {
  if (!Array.isArray(preparedLines) || !preparedLines.length) return null;
  const targetLines = kindFilter ? preparedLines.filter((l) => l.kind === kindFilter) : preparedLines;
  if (!targetLines.length) return null;

  const straightDist = haversineMeters(start.lat, start.lng, end.lat, end.lng);
  if (straightDist < 120) return null;

  const nodes = [];
  const adj = [];
  const snapGrid = new Map();
  const MAX_NODES = 2500;

  const getOrCreateNode = (lat, lng) => {
    const gx = Math.round(lat * 4400); // ~25m
    const gy = Math.round(lng * 3500);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = snapGrid.get(`${gx + dx}_${gy + dy}`);
        if (!bucket) continue;
        for (const id of bucket) {
          if (haversineMeters(lat, lng, nodes[id].lat, nodes[id].lng) <= 25) {
            return id;
          }
        }
      }
    }
    if (nodes.length >= MAX_NODES) return -1;
    const id = nodes.length;
    nodes.push({ lat, lng });
    adj.push([]);
    const k = `${gx}_${gy}`;
    let arr = snapGrid.get(k);
    if (!arr) { arr = []; snapGrid.set(k, arr); }
    arr.push(id);
    return id;
  };

  for (const line of targetLines) {
    if (nodes.length >= MAX_NODES) break;
    const densePts = [line.pts[0]];
    for (let i = 1; i < line.pts.length; i++) {
      const prev = line.pts[i - 1];
      const cur = line.pts[i];
      const seg = haversineMeters(prev[0], prev[1], cur[0], cur[1]);
      if (seg > 110) {
        const parts = Math.ceil(seg / 90);
        for (let k = 1; k < parts; k++) {
          const r = k / parts;
          densePts.push([prev[0] + (cur[0] - prev[0]) * r, prev[1] + (cur[1] - prev[1]) * r]);
        }
      }
      densePts.push(cur);
    }

    const sampled = [densePts[0]];
    let accum = 0;
    for (let i = 1; i < densePts.length; i++) {
      accum += haversineMeters(densePts[i - 1][0], densePts[i - 1][1], densePts[i][0], densePts[i][1]);
      if (accum >= 40 || i === densePts.length - 1) {
        sampled.push(densePts[i]);
        accum = 0;
      }
    }

    const weightFactor = line.kind === 1 ? 0.72 : 0.95;
    let prevNode = getOrCreateNode(sampled[0][0], sampled[0][1]);
    for (let i = 1; i < sampled.length; i++) {
      const curNode = getOrCreateNode(sampled[i][0], sampled[i][1]);
      if (prevNode >= 0 && curNode >= 0 && curNode !== prevNode) {
        const d = haversineMeters(nodes[prevNode].lat, nodes[prevNode].lng, nodes[curNode].lat, nodes[curNode].lng);
        const w = d * weightFactor;
        adj[prevNode].push({ to: curNode, w, realDist: d, official: true, name: line.name });
        adj[curNode].push({ to: prevNode, w, realDist: d, official: true, name: line.name });
      }
      if (curNode >= 0) prevNode = curNode;
    }
  }

  if (nodes.length < 2) return null;

  // 서로 다른 공식 도로 정점 간 55m 이내 교차 연결
  const crossStep = 0.00055;
  const crossGrid = new Map();
  for (let i = 0; i < nodes.length; i++) {
    const key = `${Math.floor(nodes[i].lat / crossStep)}_${Math.floor(nodes[i].lng / crossStep)}`;
    let arr = crossGrid.get(key);
    if (!arr) { arr = []; crossGrid.set(key, arr); }
    arr.push(i);
  }
  for (let i = 0; i < nodes.length; i++) {
    const gx = Math.floor(nodes[i].lat / crossStep);
    const gy = Math.floor(nodes[i].lng / crossStep);
    const linked = new Set(adj[i].map((e) => e.to));
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = crossGrid.get(`${gx + dx}_${gy + dy}`);
        if (!bucket) continue;
        for (const j of bucket) {
          if (j <= i || linked.has(j)) continue;
          const d = haversineMeters(nodes[i].lat, nodes[i].lng, nodes[j].lat, nodes[j].lng);
          if (d <= 55) {
            const w = d * 1.1;
            adj[i].push({ to: j, w, realDist: d, official: false, name: '' });
            adj[j].push({ to: i, w, realDist: d, official: false, name: '' });
          }
        }
      }
    }
  }

  const START_ID = nodes.length;
  const END_ID = nodes.length + 1;
  nodes.push({ lat: start.lat, lng: start.lng });
  nodes.push({ lat: end.lat, lng: end.lng });
  adj.push([]);
  adj.push([]);

  const nearStart = [];
  const nearEnd = [];
  for (let i = 0; i < START_ID; i++) {
    const ds = haversineMeters(start.lat, start.lng, nodes[i].lat, nodes[i].lng);
    if (ds <= 750) nearStart.push({ id: i, d: ds });
    const de = haversineMeters(end.lat, end.lng, nodes[i].lat, nodes[i].lng);
    if (de <= 750) nearEnd.push({ id: i, d: de });
  }
  if (!nearStart.length || !nearEnd.length) return null;

  nearStart.sort((a, b) => a.d - b.d);
  nearEnd.sort((a, b) => a.d - b.d);

  for (const s of nearStart.slice(0, 8)) {
    adj[START_ID].push({ to: s.id, w: s.d * 2.35, realDist: s.d, official: false, name: '' });
  }
  for (const e of nearEnd.slice(0, 8)) {
    adj[e.id].push({ to: END_ID, w: e.d * 2.35, realDist: e.d, official: false, name: '' });
  }
  adj[START_ID].push({ to: END_ID, w: straightDist * 2.35, realDist: straightDist, official: false, name: '' });

  const dist = new Float64Array(nodes.length).fill(Infinity);
  const prev = new Int32Array(nodes.length).fill(-1);
  const prevEdge = new Array(nodes.length).fill(null);
  dist[START_ID] = 0;

  const heap = new MinHeap();
  heap.push({ id: START_ID, d: 0 });
  while (heap.size) {
    const cur = heap.pop();
    if (cur.d > dist[cur.id]) continue;
    if (cur.id === END_ID) break;
    for (const edge of adj[cur.id]) {
      const nd = cur.d + edge.w;
      if (nd < dist[edge.to]) {
        dist[edge.to] = nd;
        prev[edge.to] = cur.id;
        prevEdge[edge.to] = edge;
        heap.push({ id: edge.to, d: nd });
      }
    }
  }

  if (!Number.isFinite(dist[END_ID])) return null;

  const pathNodes = [];
  const pathEdges = [];
  let cur = END_ID;
  while (cur !== -1) {
    pathNodes.push(cur);
    if (prevEdge[cur]) pathEdges.push(prevEdge[cur]);
    cur = prev[cur];
  }
  pathNodes.reverse();
  pathEdges.reverse();

  let officialDistM = 0;
  let totalSpineDistM = 0;
  const nameTotals = new Map();
  for (const e of pathEdges) {
    totalSpineDistM += e.realDist;
    if (e.official) {
      officialDistM += e.realDist;
      if (e.name) {
        nameTotals.set(e.name, (nameTotals.get(e.name) || 0) + e.realDist);
      }
    }
  }

  if (officialDistM < 250 || totalSpineDistM > Math.max(straightDist * 2.2, straightDist + 1600)) {
    return null;
  }

  const corridorNames = [...nameTotals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([nm]) => nm);

  const isInsideCrowdedZone = (pt) =>
    avoidCrowded &&
    Array.isArray(crowdedZones) &&
    crowdedZones.some((z) => haversineMeters(pt.lat, pt.lng, z.lat, z.lng) < (Number(z.radius) || 40) + 15);

  const interiorIds = pathNodes.filter((id) => {
    if (id === START_ID || id === END_ID) return false;
    const pt = nodes[id];
    if (isInsideCrowdedZone(pt)) return false;
    return (
      haversineMeters(start.lat, start.lng, pt.lat, pt.lng) >= 120 &&
      haversineMeters(end.lat, end.lng, pt.lat, pt.lng) >= 120
    );
  });

  if (!interiorIds.length) return null;

  const minStepM = Math.max(420, Math.round(totalSpineDistM / 6.2));
  const spineWaypoints = [];
  let lastAccepted = start;
  for (const id of interiorIds) {
    const pt = nodes[id];
    if (haversineMeters(lastAccepted.lat, lastAccepted.lng, pt.lat, pt.lng) >= minStepM) {
      spineWaypoints.push({ lat: pt.lat, lng: pt.lng });
      lastAccepted = pt;
      if (spineWaypoints.length >= 6) break;
    }
  }
  if (!spineWaypoints.length) {
    const midPt = nodes[interiorIds[Math.floor(interiorIds.length / 2)]];
    spineWaypoints.push({ lat: midPt.lat, lng: midPt.lng });
  }

  return { waypoints: spineWaypoints, corridorNames, officialDistM, totalSpineDistM };
}

async function enhanceBikeRouteWithOfficialNetwork(waypoints, directRoute, prefs, signal, combinedCrossings, preparedLines, crowdedZones = []) {
  if (!directRoute || directRoute.modeId !== 'bike' || !Array.isArray(waypoints) || waypoints.length !== 2) {
    return directRoute;
  }

  const [start, end] = waypoints;
  const straightDist = haversineMeters(start.lat, start.lng, end.lat, end.lng);
  if ((directRoute.officialBikePct ?? 0) >= 55 || straightDist < 300 || straightDist > 25000) {
    if ((directRoute.officialBikePct ?? 0) < 5) {
      return {
        ...directRoute,
        desc: '근처에 공식 자전거도로가 없어 보도블록 인도를 피하고 아스팔트 도로·골목으로 안내합니다.'
      };
    }
    return directRoute;
  }

  const avoidCrowded = prefs?.avoidCrowded !== false;
  const bikeModeMeta = ROUTE_MODES[0];
  const fullSpine = buildOfficialBikewaySpine(start, end, preparedLines, null, crowdedZones, avoidCrowded);
  const dedicatedOnlyCount = preparedLines.filter((l) => l.kind === 1).length;
  const dedicatedSpine =
    dedicatedOnlyCount >= 2 ? buildOfficialBikewaySpine(start, end, preparedLines, 1, crowdedZones, avoidCrowded) : null;

  const spinesToTest = [];
  if (fullSpine?.waypoints?.length) spinesToTest.push({ spine: fullSpine, isDedicated: false });
  if (
    dedicatedSpine?.waypoints?.length &&
    dedicatedSpine.totalSpineDistM <= Math.max((directRoute.distanceM || straightDist) * 1.55, (directRoute.distanceM || straightDist) + 1200)
  ) {
    const sameFirst =
      spinesToTest[0] &&
      haversineMeters(
        spinesToTest[0].spine.waypoints[0].lat,
        spinesToTest[0].spine.waypoints[0].lng,
        dedicatedSpine.waypoints[0].lat,
        dedicatedSpine.waypoints[0].lng
      ) < 80;
    if (!sameFirst) spinesToTest.push({ spine: dedicatedSpine, isDedicated: true });
  }

  if (spinesToTest.length) {
    const settled = await Promise.allSettled(
      spinesToTest.map(({ spine }) =>
        fetchSingleRoute(
          [start, ...spine.waypoints, end],
          bikeModeMeta,
          prefs,
          signal,
          combinedCrossings,
          { profileModeId: 'bike_corridor', preparedLines, crowdedZones }
        ).then((route) => ({ spine, route }))
      )
    );

    const directDist = directRoute.distanceM || straightDist;
    const maxDist = Math.max(directDist * 1.65, directDist + 1300);
    const qualified = [];

    for (const item of settled) {
      if (item.status !== 'fulfilled' || !item.value?.route) continue;
      const { spine, route: cand } = item.value;
      const candOfficialPct = cand.officialBikePct ?? 0;
      const directOfficialPct = directRoute.officialBikePct ?? 0;
      if (
        candOfficialPct >= Math.max(35, directOfficialPct + 15) &&
        cand.distanceM <= maxDist &&
        (cand.sidewalkPct ?? 0) <= 8
      ) {
        const score =
          (cand.cyclewayPct || 0) * 1.35 +
          (cand.sharedBikePct || 0) * 1.0 -
          (cand.distanceM / Math.max(300, directDist)) * 28;
        qualified.push({ spine, cand, score });
      }
    }

    if (qualified.length) {
      qualified.sort((a, b) => b.score - a.score);
      const best = qualified[0];
      const roadList = best.spine.corridorNames?.length
        ? `(${best.spine.corridorNames.join(' · ')})`
        : '';
      return {
        ...best.cand,
        corridorNames: best.spine.corridorNames,
        desc: `공식 자전거도로${roadList}를 따라 안내하는 경로입니다.`
      };
    }
  }

  if ((directRoute.officialBikePct ?? 0) < 5) {
    return {
      ...directRoute,
      desc: '근처에 공식 자전거도로가 없어 보도블록 인도를 피하고 아스팔트 도로·골목으로 안내합니다.'
    };
  }
  return directRoute;
}

export async function computeAllRoutes(waypoints, prefs = {}, customCrossings = [], options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 32000);

  try {
    // 1) 대한민국 행정안전부 공식 횡단보도 DB + 공식 자전거도로 벡터 DB + 전통시장·혼잡구역 DB 병렬 조회
    const [officialList, rawBikewayLines, crowdedZones] = await Promise.all([
      fetchOfficialCrossingsInBbox(waypoints, controller.signal),
      fetchOfficialBikewayLinesInBbox(waypoints, controller.signal),
      prefs?.avoidCrowded === false ? Promise.resolve([]) : fetchOfficialCrowdedZonesInBbox(waypoints, controller.signal)
    ]);
    const combinedCrossings = [...(Array.isArray(customCrossings) ? customCrossings : []), ...officialList];
    const preparedLines = prepareBikewayLines(rawBikewayLines);

    const primaryModeId = canonicalModeId(options.primaryModeId || 'bike');
    const primaryMeta = ROUTE_MODES.find((m) => m.id === primaryModeId) || ROUTE_MODES[0];
    const otherMetas = ROUTE_MODES.filter((m) => m.id !== primaryMeta.id);

    const orderRoutes = (mapByMode) => ROUTE_MODES.map((m) => mapByMode.get(m.id)).filter(Boolean);
    const routeByMode = new Map();
    let lastError = null;

    // 2) 사용자가 선택한 기본 모드 1개를 최우선으로 먼저 계산해 지도에 즉시 표시
    try {
      let primaryRoute = await fetchSingleRoute(waypoints, primaryMeta, prefs, controller.signal, combinedCrossings, {
        preparedLines,
        crowdedZones
      });
      if (primaryRoute && primaryMeta.id === 'bike' && waypoints.length === 2 && preparedLines.length) {
        try {
          primaryRoute = await enhanceBikeRouteWithOfficialNetwork(
            waypoints,
            primaryRoute,
            prefs,
            controller.signal,
            combinedCrossings,
            preparedLines,
            crowdedZones
          );
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
        }
      }
      if (primaryRoute) {
        routeByMode.set(primaryRoute.modeId, primaryRoute);
        options.onPrimaryRoute?.(orderRoutes(routeByMode));
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastError = err;
    }

    // 3) 나머지 4가지 모드는 뒤에서 개별 요청해 순차 보강 (BRouter 429 동시 폭주 방지)
    await Promise.allSettled(
      otherMetas.map(async (modeMeta, idx) => {
        if (idx > 0) {
          await new Promise((r) => setTimeout(r, idx * 90));
        }
        if (controller.signal.aborted) return;
        let route = await fetchSingleRoute(waypoints, modeMeta, prefs, controller.signal, combinedCrossings, {
          preparedLines,
          crowdedZones
        });
        if (route && modeMeta.id === 'bike' && waypoints.length === 2 && preparedLines.length) {
          try {
            route = await enhanceBikeRouteWithOfficialNetwork(
              waypoints,
              route,
              prefs,
              controller.signal,
              combinedCrossings,
              preparedLines,
              crowdedZones
            );
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
          }
        }
        if (route) {
          routeByMode.set(route.modeId, route);
          options.onRoutesUpdated?.(orderRoutes(routeByMode));
        }
      })
    );

    const routes = orderRoutes(routeByMode);
    if (!routes.length) {
      throw lastError || new Error('NO_ROUTE');
    }
    return routes;
  } finally {
    clearTimeout(timer);
  }
}
