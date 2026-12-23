import { haversineMeters } from './routing.js';

const VOICE_STORAGE_KEY = 'dubaqui_voice_enabled';
const NON_PLACE_RE = /^(?:지도 지정|내 위치|현재 위치)(?:\s*\(.*\))?$/;

/**
 * 기본 TTS 출력 엔진 (Android 네이티브 AndroidTts 브리지 우선, 웹 Web Speech API 폴백).
 */
export function createDefaultSpeechEngine() {
  let cachedKoreanVoice = null;
  let voicesListenerAttached = false;

  const pickKoreanVoice = () => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
    try {
      const voices = window.speechSynthesis.getVoices() || [];
      if (!voices.length) return cachedKoreanVoice;
      const exactKoKr = voices.find((v) => /^ko[-_]kr$/i.test(v.lang));
      const anyKo = voices.find((v) => /^ko/i.test(v.lang));
      cachedKoreanVoice = exactKoKr || anyKo || cachedKoreanVoice;
      return cachedKoreanVoice;
    } catch {
      return cachedKoreanVoice;
    }
  };

  if (typeof window !== 'undefined' && 'speechSynthesis' in window && !voicesListenerAttached) {
    voicesListenerAttached = true;
    pickKoreanVoice();
    try {
      window.speechSynthesis.addEventListener?.('voiceschanged', pickKoreanVoice);
    } catch {
      // 일부 브라우저 미지원 무시
    }
  }

  return {
    speak(text, flush = true) {
      const phrase = String(text || '').trim();
      if (!phrase || typeof window === 'undefined') return false;

      if (window.AndroidTts && typeof window.AndroidTts.speak === 'function') {
        try {
          if (window.AndroidTts.speak(phrase, Boolean(flush))) {
            return true;
          }
        } catch {
          // 브리지 실패 시 Web Speech API로 폴백
        }
      }

      if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
        return false;
      }

      try {
        const synth = window.speechSynthesis;
        if (flush) synth.cancel();
        if (synth.paused) synth.resume();

        const utter = new SpeechSynthesisUtterance(phrase);
        utter.lang = 'ko-KR';
        utter.rate = 1.05;
        utter.pitch = 1.0;
        utter.volume = 1.0;

        const koVoice = pickKoreanVoice();
        if (koVoice) utter.voice = koVoice;

        synth.speak(utter);
        return true;
      } catch {
        return false;
      }
    },

    stop() {
      if (typeof window === 'undefined') return;
      try {
        window.AndroidTts?.stop?.();
      } catch {
        // 무시
      }
      try {
        if ('speechSynthesis' in window) {
          window.speechSynthesis.cancel();
        }
      } catch {
        // 무시
      }
    }
  };
}

/**
 * 음성 안내용 한국어 거리 문자열 포맷.
 */
export function formatVoiceDistance(meters) {
  const m = Number(meters);
  if (!Number.isFinite(m) || m < 0) return '';
  if (m >= 1000) {
    const km = Math.round((m / 1000) * 10) / 10;
    const kmText = Number.isInteger(km) ? String(km) : km.toFixed(1);
    return `${kmText}킬로미터`;
  }
  if (m >= 200) {
    const rounded = Math.round(m / 50) * 50;
    return rounded >= 1000 ? '1킬로미터' : `${rounded}미터`;
  }
  if (m >= 30) {
    return `${Math.round(m / 10) * 10}미터`;
  }
  return `${Math.max(10, Math.round(m / 5) * 5)}미터`;
}

/**
 * 음성 안내용 한국어 예상 소요시간 문자열 포맷.
 */
export function formatVoiceDuration(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return '1분';
  const mins = Math.max(1, Math.round(s / 60));
  if (mins < 60) return `${mins}분`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
}

/**
 * 목적지 명칭을 음성으로 읽기 좋게 정리.
 */
export function cleanPlaceName(label) {
  const raw = String(label || '').trim();
  if (!raw || NON_PLACE_RE.test(raw)) return '';
  const cleaned = raw.split(',')[0].replace(/\s*\([^)]*\)/g, '').trim();
  if (!cleaned || NON_PLACE_RE.test(cleaned)) return '';
  return cleaned.length > 20 ? cleaned.slice(0, 20).trim() : cleaned;
}

/**
 * 회전 방향 문자열 정규화.
 */
export function formatDirectionSpeech(dir) {
  const d = String(dir || '').trim();
  if (d === '크게 우회전' || d === '우회전' || d === '크게 좌회전' || d === '좌회전' || d === '직진') {
    return d;
  }
  return '직진';
}

function buildRouteVoiceIndex(route) {
  const line = Array.isArray(route?.line) ? route.line : [];
  const cumDist = new Array(line.length).fill(0);
  for (let i = 1; i < line.length; i++) {
    cumDist[i] = cumDist[i - 1] + haversineMeters(line[i - 1][0], line[i - 1][1], line[i][0], line[i][1]);
  }

  const indexedSignals = [];
  if (line.length >= 2 && Array.isArray(route?.signals)) {
    for (let sigIdx = 0; sigIdx < route.signals.length; sigIdx++) {
      const sig = route.signals[sigIdx];
      if (!Number.isFinite(sig?.lat) || !Number.isFinite(sig?.lng)) continue;

      let bestLineIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < line.length; i++) {
        const d = haversineMeters(sig.lat, sig.lng, line[i][0], line[i][1]);
        if (d < bestDist) {
          bestDist = d;
          bestLineIdx = i;
        }
      }
      if (bestDist <= 30) {
        indexedSignals.push({
          sigIdx,
          lineIndex: bestLineIdx,
          hasSignal: Boolean(sig.hasSignal),
          sigType: sig.hasSignal ? (Number(sig.sigType) || 1) : 0
        });
      }
    }
    indexedSignals.sort((a, b) => a.lineIndex - b.lineIndex);
  }

  return { cumDist, indexedSignals };
}

function formatSignalSpeech(sig) {
  if (sig.hasSignal && sig.sigType !== 2) {
    return '전방에 신호등 횡단보도가 있습니다.';
  }
  if (sig.sigType === 2) {
    return '전방에 점멸신호등입니다. 서행하세요.';
  }
  return '전방에 무신호 횡단보도입니다. 좌우를 살피며 서행하세요.';
}

/**
 * GPS 진행 상황에 맞춰 한국어 회전·신호·이탈·도착 음성을 제어하는 내비게이터.
 */
export function createVoiceNavigator(options = {}) {
  const defaultEngine = options.speakFn && options.stopFn ? null : createDefaultSpeechEngine();
  const speakFn = options.speakFn || ((text, flush) => defaultEngine.speak(text, flush));
  const stopFn = options.stopFn || (() => defaultEngine.stop());
  const nowFn = options.nowFn || (() => Date.now());
  const storage = options.storage !== undefined
    ? options.storage
    : (typeof globalThis !== 'undefined' && globalThis.localStorage ? globalThis.localStorage : null);

  let enabled = true;
  if (storage) {
    try {
      enabled = storage.getItem(VOICE_STORAGE_KEY) !== '0';
    } catch {
      enabled = true;
    }
  }

  let active = false;
  let currentRoute = null;
  let routeIndex = { cumDist: [], indexedSignals: [] };
  let announcedTurnFar = new Set();
  let announcedTurnNear = new Set();
  let announcedSignals = new Set();
  let announcedStraight = new Set();
  let arrivedAnnounced = false;
  let offRouteLastAt = 0;
  let lastTurnSpokenAt = 0;
  let lastNonUrgentAt = 0;
  let lastGuidanceText = '';

  function reset(route) {
    currentRoute = route || null;
    routeIndex = buildRouteVoiceIndex(currentRoute);
    announcedTurnFar = new Set();
    announcedTurnNear = new Set();
    announcedSignals = new Set();
    announcedStraight = new Set();
    arrivedAnnounced = false;
    offRouteLastAt = 0;
    lastTurnSpokenAt = 0;
    lastNonUrgentAt = 0;
    lastGuidanceText = '';
  }

  function emit(phrase, flush = true) {
    lastGuidanceText = phrase;
    if (!enabled) return phrase;
    speakFn(phrase, flush);
    return phrase;
  }

  function isEnabled() {
    return enabled;
  }

  function setEnabled(flag) {
    enabled = Boolean(flag);
    if (storage) {
      try {
        storage.setItem(VOICE_STORAGE_KEY, enabled ? '1' : '0');
      } catch {
        // 저장 실패 무시
      }
    }
    if (!enabled) {
      stopFn();
    } else if (active) {
      speakFn('음성 안내를 켰습니다.', true);
    }
    return enabled;
  }

  function start(route, destLabel = '') {
    active = true;
    reset(route);
    if (!route) return '';

    const place = cleanPlaceName(destLabel);
    const prefix = place ? `${place}까지 ` : '';
    const distStr = formatVoiceDistance(route.distanceM);
    const timeStr = formatVoiceDuration(route.seconds);
    let intro = `${prefix}${route.shortLabel || '자전거'} 경로로 안내를 시작합니다. 총 거리 ${distStr}, 예상 시간 ${timeStr}입니다.`;

    const firstStep = Array.isArray(route.steps) && route.steps.length ? route.steps[0] : null;
    if (firstStep) {
      const dir = formatDirectionSpeech(firstStep.direction);
      const firstDist = Number(firstStep.distanceFromStart) || 0;
      if (firstDist > 0 && firstDist <= 180) {
        announcedTurnFar.add(firstStep.index);
        intro += ` 약 ${formatVoiceDistance(firstDist)} 앞에서 ${dir}입니다.`;
      } else if (firstDist > 180) {
        intro += ` 약 ${formatVoiceDistance(firstDist)} 직진 후 ${dir}입니다.`;
      }
    } else {
      intro += ' 목적지까지 직진하세요.';
    }

    lastTurnSpokenAt = nowFn();
    return emit(intro, true);
  }

  function onReroutingStart() {
    if (!active || !enabled) return '';
    const now = nowFn();
    if (offRouteLastAt !== 0 && now - offRouteLastAt < 12000) return '';
    offRouteLastAt = now;
    lastTurnSpokenAt = now;
    return emit('경로를 벗어나 새 경로를 찾고 있습니다.', true);
  }

  function onReroute(route) {
    reset(route);
    if (!active) return '';
    lastTurnSpokenAt = nowFn();
    return emit('경로를 재탐색했습니다. 새 경로로 안내를 이어갑니다.', true);
  }

  function onProgress({ bestIdx, bestDist, remainM, nextStep, distToTurn, route, isOffRoute = false, isRerouting = false }) {
    if (!active || !enabled || !route?.line?.length) return null;
    if (route !== currentRoute) {
      reset(route);
    }

    const now = nowFn();

    if (remainM < 30) {
      if (arrivedAnnounced) return null;
      arrivedAnnounced = true;
      return emit('목적지 부근에 도착했습니다. 안전하게 주행을 마무리하세요.', true);
    }

    if (isRerouting) return null;

    if (isOffRoute || bestDist > 45) {
      if (offRouteLastAt === 0 || now - offRouteLastAt >= 20000) {
        offRouteLastAt = now;
        lastTurnSpokenAt = now;
        return emit('경로를 벗어났습니다. 새 경로를 찾는 중입니다.', true);
      }
      return null;
    }

    if (nextStep && Number.isFinite(distToTurn)) {
      const dir = formatDirectionSpeech(nextStep.direction);

      if (distToTurn <= 45) {
        if (!announcedTurnNear.has(nextStep.index)) {
          announcedTurnNear.add(nextStep.index);
          announcedTurnFar.add(nextStep.index);
          lastTurnSpokenAt = now;
          const phrase = distToTurn <= 18 ? `지금 ${dir}하세요.` : `잠시 후 ${dir}입니다.`;
          return emit(phrase, true);
        }
        return null;
      }

      if (distToTurn > 45 && distToTurn <= 170) {
        if (!announcedTurnFar.has(nextStep.index)) {
          announcedTurnFar.add(nextStep.index);
          lastTurnSpokenAt = now;
          return emit(`약 ${formatVoiceDistance(distToTurn)} 앞에서 ${dir}입니다.`, true);
        }
      }
    }

    if (now - lastTurnSpokenAt >= 3500 && now - lastNonUrgentAt >= 4500 && routeIndex.cumDist.length) {
      const curCum = routeIndex.cumDist[Math.min(Math.max(0, bestIdx), routeIndex.cumDist.length - 1)] || 0;
      for (const sig of routeIndex.indexedSignals) {
        if (sig.lineIndex <= bestIdx) continue;
        if (announcedSignals.has(sig.sigIdx)) continue;
        const distAhead = (routeIndex.cumDist[sig.lineIndex] || 0) - curCum;
        if (distAhead >= 15 && distAhead <= 75) {
          announcedSignals.add(sig.sigIdx);
          lastNonUrgentAt = now;
          return emit(formatSignalSpeech(sig), false);
        }
        if (distAhead > 75) break;
      }
    }

    if (announcedTurnNear.size > 0 && now - lastTurnSpokenAt >= 5000 && now - lastNonUrgentAt >= 4500) {
      if (nextStep && distToTurn >= 350) {
        const key = `step:${nextStep.index}`;
        if (!announcedStraight.has(key)) {
          announcedStraight.add(key);
          lastNonUrgentAt = now;
          const dir = formatDirectionSpeech(nextStep.direction);
          return emit(`다음 ${dir}까지 약 ${formatVoiceDistance(distToTurn)} 직진입니다.`, false);
        }
      } else if (!nextStep && remainM >= 250) {
        if (!announcedStraight.has('final')) {
          announcedStraight.add('final');
          lastNonUrgentAt = now;
          return emit(`목적지까지 약 ${formatVoiceDistance(remainM)} 직진입니다.`, false);
        }
      }
    }

    return null;
  }

  function repeatCurrent(fallbackText = '') {
    if (!enabled) return '';
    const normalized = String(fallbackText || '')
      .replace(/(\d+(?:\.\d+)?)\s*km/gi, '$1킬로미터')
      .replace(/(\d+(?:\.\d+)?)\s*m(?=\s|$|[),.!])/gi, '$1미터')
      .trim();
    const phrase = (normalized || String(lastGuidanceText || '')).trim();
    if (!phrase) return '';
    speakFn(phrase, true);
    return phrase;
  }

  function stop() {
    active = false;
    stopFn();
  }

  return {
    reset,
    isEnabled,
    setEnabled,
    start,
    onReroutingStart,
    onReroute,
    onProgress,
    repeatCurrent,
    stop
  };
}
