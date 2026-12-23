import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Capacitor } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import {
  computeAllRoutes,
  decodePolyline6,
  fetchOfficialBikewayLinesInBbox,
  haversineMeters,
  ROAD_TYPE_META,
  ROUTE_MODES
} from './src/routing.js';
import { searchKoreanPlaces } from './src/search.js';
import { bearingDeg, createHeadingTracker, projectPointOnRoute } from './src/navigation.js';
import { createVoiceNavigator } from './src/voice.js';
import {
  loadLocalFavorites,
  loadLocalCrossings,
  saveLocalCrossings,
  loadLocalPlaces,
  saveLocalPlaces,
  upsertSavedPlace,
  removeSavedPlace,
  loadGoogleUser,
  saveGoogleUser,
  getSavedGoogleClientId,
  setSavedGoogleClientId,
  findMatchingFavorite,
  loginAndSyncGoogle,
  pullCloudFavorites,
  pushCloudFavorites
} from './src/favorites.js';

(() => {
  const SEOUL = [37.5665, 126.978];
  const map = L.map('map', { zoomControl: false }).setView(SEOUL, 13);

  const baseMaps = {
    'Google 지도 (한국어)': L.tileLayer('https://mt{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}&hl=ko', {
      maxZoom: 20,
      subdomains: ['0', '1', '2', '3'],
      attribution: '&copy; Google Maps'
    }),
    'Google 위성 지도 (횡단보도 확인)': L.tileLayer('https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}&hl=ko', {
      maxZoom: 20,
      subdomains: ['0', '1', '2', '3'],
      attribution: '&copy; Google Satellite'
    }),
    '자전거길 지도 (CyclOSM)': L.tileLayer('https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', {
      maxZoom: 20,
      attribution: '&copy; CyclOSM · OpenStreetMap'
    }),
    '일반 도로 지도 (OSM)': L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors'
    }),
    '골목·보행 강조 (HOT)': L.tileLayer('https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; Humanitarian OpenStreetMap Team'
    })
  };
  baseMaps['Google 지도 (한국어)'].addTo(map);
  L.control.layers(baseMaps, null, { position: 'topright', collapsed: true }).addTo(map);
  L.control.zoom({ position: 'bottomright' }).addTo(map);

  const $ = (id) => document.getElementById(id);
  const shellEl = document.querySelector('.shell');
  const fields = { start: $('startInput'), via: $('viaInput'), end: $('endInput') };
  const locations = { start: null, via: null, end: null };
  const markers = { start: null, via: null, end: null };

  let viaEnabled = false;
  let activeField = null;
  let searchTimer = null;
  let searchController = null;

  let currentRoutes = [];
  let selectedModeId = 'bike';
  let showSignals = true;

  function normalizeModeId(modeId) {
    if (modeId === 'smart') return 'alley';
    if (modeId === 'balanced') return 'nosignal';
    return ROUTE_MODES.some((m) => m.id === modeId) ? modeId : 'bike';
  }

  function syncSearchModePicker(modeId = selectedModeId) {
    const picker = $('searchModePicker');
    if (!picker) return;
    const norm = normalizeModeId(modeId);
    for (const btn of picker.querySelectorAll('.search-mode-btn')) {
      const isActive = btn.dataset.mode === norm;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    }
  }

  $('searchModePicker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.search-mode-btn');
    if (!btn?.dataset?.mode) return;
    selectedModeId = normalizeModeId(btn.dataset.mode);
    syncSearchModePicker(selectedModeId);
    if (currentRoutes.length) {
      renderTabs();
      renderRouteDetails();
      renderSelectedRouteOnMap(false);
      updateSaveFavButtonState();
    }
  });
  syncSearchModePicker(selectedModeId);

  const bikeOverlayPane = map.createPane('bikeOverlayPane');
  bikeOverlayPane.style.zIndex = '380';
  const bikeLayerGroup = L.layerGroup().addTo(map);
  const routeLayerGroup = L.layerGroup().addTo(map);
  const crowdedLayerGroup = L.layerGroup().addTo(map);
  const customCrossingLayerGroup = L.layerGroup().addTo(map);
  const signalLayerGroup = L.layerGroup().addTo(map);
  const routeCache = new Map();
  const ROUTE_PERSIST_CACHE_KEY = 'dubaqui_route_cache_v4_2';
  const ROUTE_PERSIST_MAX = 15;
  const ROUTE_PERSIST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  let routeSearchSeq = 0;

  function loadPersistentRouteEntries() {
    try {
      const raw = localStorage.getItem(ROUTE_PERSIST_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const now = Date.now();
      return parsed.filter(
        (item) =>
          item &&
          typeof item.key === 'string' &&
          Array.isArray(item.routes) &&
          item.routes.length > 0 &&
          now - Number(item.savedAt || 0) <= ROUTE_PERSIST_TTL_MS
      );
    } catch {
      return [];
    }
  }

  function savePersistentRouteEntries(entries) {
    let list = entries.slice(0, ROUTE_PERSIST_MAX);
    while (list.length > 0) {
      try {
        localStorage.setItem(ROUTE_PERSIST_CACHE_KEY, JSON.stringify(list));
        return;
      } catch {
        list = list.slice(0, Math.max(0, list.length - 2));
      }
    }
  }

  function getPersistentRoutes(cacheKey, coordKey = null) {
    const entries = loadPersistentRouteEntries();
    const exact = entries.find((item) => item.key === cacheKey);
    if (exact) return { routes: exact.routes, exact: true, savedAt: exact.savedAt };
    if (coordKey) {
      const approx = entries.find((item) => item.coordKey === coordKey);
      if (approx) return { routes: approx.routes, exact: false, savedAt: approx.savedAt };
    }
    return null;
  }

  function setPersistentRoutes(cacheKey, coordKey, routes) {
    if (!Array.isArray(routes) || routes.length === 0) return;
    const entries = loadPersistentRouteEntries().filter((item) => item.key !== cacheKey);
    entries.unshift({
      key: cacheKey,
      coordKey,
      savedAt: Date.now(),
      routes,
    });
    savePersistentRouteEntries(entries);
  }
  const CROSSINGS_API_URL = 'https://kirik-apps.pages.dev/api/dubaqui/crossings';

  let showBikeLayer = true;
  let bikeOverlayTimer = null;
  let bikeOverlayAbort = null;

  async function refreshBikewayOverlay() {
    if (!showBikeLayer || map.getZoom() < 12) {
      bikeLayerGroup.clearLayers();
      return;
    }
    if (bikeOverlayAbort) bikeOverlayAbort.abort();
    bikeOverlayAbort = new AbortController();

    const b = map.getBounds();
    const c = b.getCenter();
    const minLat = Math.max(b.getSouth(), c.lat - 0.19);
    const maxLat = Math.min(b.getNorth(), c.lat + 0.19);
    const minLng = Math.max(b.getWest(), c.lng - 0.19);
    const maxLng = Math.min(b.getEast(), c.lng + 0.19);

    try {
      const lines = await fetchOfficialBikewayLinesInBbox(
        { minLat, maxLat, minLng, maxLng },
        bikeOverlayAbort.signal
      );
      if (!showBikeLayer) return;
      bikeLayerGroup.clearLayers();
      for (const l of lines) {
        if (!l?.poly6) continue;
        const pts = decodePolyline6(l.poly6);
        if (pts.length < 2) continue;
        const isDedicated = Number(l.kind) === 1;
        const lineName = String(l.name || '자전거도로').replace(/국교천/g, '곡교천');
        const pl = L.polyline(pts, {
          pane: 'bikeOverlayPane',
          color: isDedicated ? '#e11d48' : '#ec4899',
          weight: isDedicated ? 4 : 3,
          opacity: isDedicated ? 0.85 : 0.78,
          dashArray: isDedicated ? null : '5 6',
          lineCap: 'round'
        }).addTo(bikeLayerGroup);
        pl.bindTooltip(`${isDedicated ? '[전용도로]' : '[겸용도로]'} ${lineName}`, {
          sticky: true,
          direction: 'top',
          offset: [0, -6]
        });
      }
    } catch {
      // 중단 또는 일시적 네트워크 오류 무시
    }
  }

  function scheduleBikewayOverlay() {
    clearTimeout(bikeOverlayTimer);
    bikeOverlayTimer = setTimeout(refreshBikewayOverlay, 350);
  }

  map.on('moveend zoomend', scheduleBikewayOverlay);

  $('toggleBikeLayerBtn')?.addEventListener('click', () => {
    showBikeLayer = !showBikeLayer;
    const btn = $('toggleBikeLayerBtn');
    btn?.classList.toggle('is-active', showBikeLayer);
    btn?.setAttribute('aria-pressed', String(showBikeLayer));
    if ($('bikeLayerLegend')) $('bikeLayerLegend').hidden = !showBikeLayer;
    refreshBikewayOverlay();
  });

  refreshBikewayOverlay();

  // 즐겨찾기 & 직접 등록·수정한 횡단보도 & 내 장소 & 구글 계정 상태
  let favorites = loadLocalFavorites();
  let customCrossings = loadLocalCrossings();
  let savedPlaces = loadLocalPlaces();
  let googleUser = loadGoogleUser();
  let editingFavId = null;
  let editingPlaceId = null;
  let selectedPlaceSlot = 'home';
  let selectedPlaceIcon = '🏠';
  let draftPlaceCoords = null;
  let isPickingPlaceOnMap = false;
  let placeSearchTimer = null;
  let placeSearchController = null;
  let isCrossingEditMode = false;
  let pinMode = 'signal'; // 'signal' | 'unsignal' | 'remove'

  // 실시간 주행 모드 & 지도 회전 상태
  const mapEl = $('map');
  const mapViewportEl = $('mapViewport');
  let navWatchId = null;
  let navWatchdogTimer = null;
  let navMarker = null;
  let navAccuracyCircle = null;
  let wakeLockSentinel = null;
  let isNavigating = false;
  let lastGpsPos = null;
  let lastGoodGpsFix = null;
  let lastGpsFixAt = 0;
  let navLastRouteIdx = -1;
  let offRouteSince = 0;
  let isRerouting = false;
  let lastAutoRerouteAt = 0;
  let viaPassed = false;
  let navHeadingUp = true;
  let navAutoFollow = true;
  let navZoom = 18;
  let compassEventName = null;
  let resultSheetCollapsed = false;
  let lastSuggestions = [];
  let lastSuggestionsField = null;
  const headingTracker = createHeadingTracker();
  const voiceNav = createVoiceNavigator();

  function syncVoiceButton() {
    const btn = $('navVoiceBtn');
    if (!btn) return;
    const on = voiceNav.isEnabled();
    btn.textContent = on ? '🔊 음성' : '🔇 음소거';
    btn.classList.toggle('is-muted', !on);
    btn.setAttribute('aria-pressed', String(on));
  }
  syncVoiceButton();

  function syncHeadingModeButton() {
    const btn = $('navHeadingModeBtn');
    if (!btn) return;
    btn.classList.toggle('is-heading-up', navHeadingUp);
    btn.setAttribute('aria-pressed', String(navHeadingUp));
    const lbl = $('navHeadingModeLabel');
    if (lbl) lbl.textContent = navHeadingUp ? '진행방향' : '북쪽고정';
  }
  syncHeadingModeButton();

  function syncSearchMiniBar() {
    const sEl = $('miniStartText');
    const eEl = $('miniEndText');
    const runBtn = $('miniRunSearchBtn');
    if (sEl) sEl.textContent = locations.start?.label || fields.start.value.trim() || '출발지 입력';
    if (eEl) eEl.textContent = locations.end?.label || fields.end.value.trim() || '도착지 입력';
    if (runBtn) runBtn.hidden = !(locations.start && locations.end);
  }

  function setSearchCardOpen(open, focusWhich = null) {
    const card = $('routeCard');
    const mini = $('searchMiniBar');
    syncSearchMiniBar();
    if (open) {
      card.classList.remove('is-hidden');
      mini.hidden = true;
      shellEl.classList.remove('has-mini-bar');
      if (focusWhich && fields[focusWhich]) {
        requestAnimationFrame(() => fields[focusWhich].focus());
      }
    } else {
      card.classList.add('is-hidden');
      closeSuggestions();
      if (document.activeElement && card.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      const showMini = !isNavigating && $('resultCard').hidden && $('routeLoadingPill').hidden;
      mini.hidden = !showMini;
      shellEl.classList.toggle('has-mini-bar', showMini);
    }
  }

  function setResultSheetCollapsed(collapsed) {
    resultSheetCollapsed = Boolean(collapsed);
    const card = $('resultCard');
    card.classList.toggle('is-collapsed', resultSheetCollapsed);
    shellEl.classList.toggle('result-collapsed', resultSheetCollapsed && !card.hidden);
    const btn = $('toggleResultSheetBtn');
    const lbl = $('resultSheetToggleLabel');
    if (btn) btn.setAttribute('aria-expanded', String(!resultSheetCollapsed));
    if (lbl) lbl.textContent = resultSheetCollapsed ? '▴ 경로 상세 보기' : '▾ 지도 크게 보기';
    requestAnimationFrame(() => map.invalidateSize({ pan: false }));
  }

  function applyMapRotation(headingDeg, continuousDeg) {
    if (isNavigating && navHeadingUp) {
      mapEl.style.transform = `rotate(${(-continuousDeg).toFixed(2)}deg)`;
      mapViewportEl.style.setProperty('--map-counter-rot', `${continuousDeg.toFixed(2)}deg`);
    } else {
      mapEl.style.transform = '';
      mapViewportEl.style.setProperty('--map-counter-rot', '0deg');
    }
    const compassEl = $('navCompassNeedle');
    if (compassEl) {
      compassEl.style.transform = `rotate(${(-continuousDeg).toFixed(1)}deg)`;
    }
    const rotorEl = navMarker?.getElement()?.querySelector('.nav-puck-rotor');
    if (rotorEl) {
      const rotorDeg = isNavigating && navHeadingUp ? continuousDeg : headingDeg;
      rotorEl.style.transform = `rotate(${rotorDeg.toFixed(1)}deg)`;
    }
  }

  function applyNavMapLayout() {
    if (isNavigating && navHeadingUp) {
      const w = mapViewportEl.clientWidth || window.innerWidth;
      const h = mapViewportEl.clientHeight || window.innerHeight;
      const pivotY = Math.round(h * 0.66);
      const maxRadius = Math.hypot(w / 2, Math.max(pivotY, h - pivotY));
      const size = Math.min(2200, Math.ceil(maxRadius * 2 + 80));
      mapViewportEl.classList.add('is-heading-up');
      mapEl.style.width = `${size}px`;
      mapEl.style.height = `${size}px`;
      mapEl.style.left = `${Math.round(w / 2 - size / 2)}px`;
      mapEl.style.top = `${Math.round(pivotY - size / 2)}px`;
      map.dragging.disable();
      map.invalidateSize({ animate: false, pan: false });
      const st = headingTracker.getState();
      applyMapRotation(st.headingDeg, st.continuousDeg);
    } else {
      mapViewportEl.classList.remove('is-heading-up');
      mapEl.style.width = '';
      mapEl.style.height = '';
      mapEl.style.left = '';
      mapEl.style.top = '';
      mapEl.style.transform = '';
      mapViewportEl.style.setProperty('--map-counter-rot', '0deg');
      map.dragging.enable();
      map.invalidateSize({ animate: false, pan: false });
      const st = headingTracker.getState();
      applyMapRotation(st.headingDeg, st.continuousDeg);
    }
  }

  window.addEventListener('resize', () => {
    if (isNavigating) applyNavMapLayout();
  });

  map.on('dragstart', () => {
    if (isNavigating && !navHeadingUp) {
      navAutoFollow = false;
    }
  });

  const setNotice = (message, error = false) => {
    $('notice').textContent = message;
    $('notice').classList.toggle('error', error);
  };

  const setSyncMsg = (message, error = false) => {
    const el = $('syncStatusMsg');
    if (!message) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.textContent = message;
    el.classList.toggle('error', error);
  };

  function formatDistance(m) {
    if (!Number.isFinite(+m)) return '—';
    return +m >= 1000 ? `${(+m / 1000).toFixed(2)} km` : `${Math.round(+m)} m`;
  }

  function formatShortDistance(m) {
    if (!Number.isFinite(+m)) return '—';
    return +m >= 1000 ? `${(+m / 1000).toFixed(1)}km` : `${Math.round(+m)}m`;
  }

  function formatDuration(s) {
    if (!Number.isFinite(+s)) return '—';
    const min = Math.max(1, Math.round(+s / 60));
    return min < 60 ? `${min}분` : `${Math.floor(min / 60)}시간 ${min % 60}분`;
  }

  function getModeShortLabel(modeId) {
    const norm = normalizeModeId(modeId);
    return ROUTE_MODES.find((m) => m.id === norm)?.shortLabel || '안전 자전거도로';
  }

  function setPoint(which, point, label, pan = false) {
    locations[which] = { lat: +point.lat, lng: +point.lng, label };
    fields[which].value = label;
    if (markers[which]) markers[which].remove();

    const specMap = {
      start: { html: '<div class="pin-badge pin-start">★</div>', size: [30, 30], anchor: [15, 15], title: '★ 출발' },
      via: { html: '<div class="pin-badge pin-via">경</div>', size: [24, 24], anchor: [12, 12], title: '경유' },
      end: { html: '<div class="pin-badge pin-end">🏁</div>', size: [30, 30], anchor: [15, 15], title: '🏁 도착' }
    };
    const spec = specMap[which] || specMap.end;
    markers[which] = L.marker([point.lat, point.lng], {
      icon: L.divIcon({
        className: 'custom-pin-icon',
        html: spec.html,
        iconSize: spec.size,
        iconAnchor: spec.anchor
      }),
      zIndexOffset: which === 'via' ? 750 : 900
    })
      .addTo(map)
      .bindTooltip(spec.title, { direction: 'top', offset: [0, -14] });

    if (pan) map.setView([point.lat, point.lng], Math.max(map.getZoom(), 15));
    if (!isNavigating) syncSearchMiniBar();
    updateSaveFavButtonState();
  }

  function clearPoint(which) {
    locations[which] = null;
    fields[which].value = '';
    if (markers[which]) {
      markers[which].remove();
      markers[which] = null;
    }
    syncSearchMiniBar();
    updateSaveFavButtonState();
  }

  function closeSuggestions() {
    $('suggestions').hidden = true;
    $('suggestions').replaceChildren();
    lastSuggestions = [];
    lastSuggestionsField = null;
  }

  function selectPlaceSuggestion(which, result) {
    setPoint(which, result, result.name, true);
    closeSuggestions();
    setSearchCardOpen(false);
    if (locations.start && locations.end) {
      const gap = haversineMeters(locations.start.lat, locations.start.lng, locations.end.lat, locations.end.lng);
      if (gap >= 30) {
        runRouteSearch(false);
        return;
      }
      map.fitBounds(
        L.latLngBounds([
          [locations.start.lat, locations.start.lng],
          [locations.end.lat, locations.end.lng]
        ]),
        { paddingTopLeft: [28, 128], paddingBottomRight: [28, 80], maxZoom: 16 }
      );
    }
  }

  function renderSuggestions(which, results) {
    const box = $('suggestions');
    box.replaceChildren();
    activeField = which;
    lastSuggestionsField = which;
    lastSuggestions = Array.isArray(results) ? results : [];
    if (!results.length) {
      box.hidden = false;
      box.innerHTML =
        '<div class="suggestion"><b>검색 결과가 없어요</b><small>도로명·역 이름·건물명으로 다시 입력하거나 지도를 직접 눌러 지정해 보세요.</small></div>';
      return;
    }
    for (const result of results) {
      const btn = document.createElement('button');
      btn.className = 'suggestion';
      btn.type = 'button';
      const title = document.createElement('b');
      const sub = document.createElement('small');
      title.textContent = result.name;
      sub.textContent = result.sub;
      btn.append(title, sub);
      btn.addEventListener('click', () => selectPlaceSuggestion(which, result));
      box.append(btn);
    }
    box.hidden = false;
  }

  for (const which of ['start', 'via', 'end']) {
    fields[which].addEventListener('focus', () => {
      activeField = which;
    });
    fields[which].addEventListener('keydown', async (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (!$('suggestions').hidden && lastSuggestionsField === which && lastSuggestions.length > 0) {
        selectPlaceSuggestion(which, lastSuggestions[0]);
        return;
      }
      const q = fields[which].value.trim();
      if (q.length < 2) {
        setNotice('검색어를 2글자 이상 입력하거나 지도를 직접 눌러 지정해 주세요.', true);
        return;
      }
      clearTimeout(searchTimer);
      searchController?.abort();
      searchController = new AbortController();
      try {
        const results = await searchKoreanPlaces(q, searchController.signal, map.getCenter());
        if (results.length > 0) {
          selectPlaceSuggestion(which, results[0]);
        } else {
          renderSuggestions(which, []);
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          setNotice('장소 검색 서버 응답이 지연되고 있어요. 지도를 직접 눌러 지정할 수도 있어요.', true);
        }
      }
    });
    fields[which].addEventListener('input', () => {
      locations[which] = null;
      syncSearchMiniBar();
      clearTimeout(searchTimer);
      searchController?.abort();
      const q = fields[which].value.trim();
      if (q.length < 2) {
        closeSuggestions();
        return;
      }
      searchTimer = setTimeout(async () => {
        searchController = new AbortController();
        try {
          const results = await searchKoreanPlaces(q, searchController.signal, map.getCenter());
          renderSuggestions(which, results);
        } catch (err) {
          if (err.name !== 'AbortError') {
            closeSuggestions();
            setNotice('장소 검색 서버 응답이 지연되고 있어요. 지도를 직접 눌러 지정할 수도 있어요.', true);
          }
        }
      }, 280);
    });
  }

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.route-fields') && !e.target.closest('.suggestions')) {
      closeSuggestions();
    }
  });

  function setViaVisible(show) {
    viaEnabled = show;
    $('viaRow').hidden = !show;
    $('viaDivider').hidden = !show;
    $('viaDot').hidden = !show;
    $('viaDash').hidden = !show;
    $('addViaBtn').hidden = show;
    if (!show) clearPoint('via');
  }

  $('addViaBtn').addEventListener('click', () => {
    setViaVisible(true);
    fields.via.focus();
  });

  $('removeViaBtn').addEventListener('click', () => {
    setViaVisible(false);
  });

  $('swapBtn').addEventListener('click', () => {
    const a = locations.start;
    const b = locations.end;
    if (a && b) {
      setPoint('start', b, b.label);
      setPoint('end', a, a.label);
    } else {
      const tmpVal = fields.start.value;
      fields.start.value = fields.end.value;
      fields.end.value = tmpVal;
      locations.start = null;
      locations.end = null;
    }
  });

  async function getBestCurrentCoords() {
    if (Capacitor.isNativePlatform()) {
      const perm = await Geolocation.checkPermissions();
      if (perm.location !== 'granted' && perm.coarseLocation !== 'granted') {
        const req = await Geolocation.requestPermissions();
        if (req.location !== 'granted' && req.coarseLocation !== 'granted') {
          throw Object.assign(new Error('DENIED'), { code: 1 });
        }
      }
      try {
        const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 8000, maximumAge: 5000 });
        return {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          speed: pos.coords.speed,
          accuracy: pos.coords.accuracy,
          heading: pos.coords.heading
        };
      } catch (err) {
        if (err?.code === 1) throw err;
        const fallback = await Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 8000, maximumAge: 30000 });
        return {
          lat: fallback.coords.latitude,
          lng: fallback.coords.longitude,
          speed: fallback.coords.speed,
          accuracy: fallback.coords.accuracy,
          heading: fallback.coords.heading
        };
      }
    }
    if (!navigator.geolocation) throw new Error('UNAVAILABLE');
    const getWebPos = (highAcc, timeout, maxAge) =>
      new Promise((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: highAcc,
          timeout,
          maximumAge
        })
      );
    let pos;
    try {
      pos = await getWebPos(true, 8000, 5000);
    } catch (err) {
      if (err?.code === 1) throw err;
      pos = await getWebPos(false, 8000, 30000);
    }
    return {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      speed: pos.coords.speed,
      accuracy: pos.coords.accuracy,
      heading: pos.coords.heading
    };
  }

  $('locateBtn').addEventListener('click', async () => {
    setNotice('현재 GPS 위치를 확인하고 있어요…');
    try {
      const p = await getBestCurrentCoords();
      lastGpsPos = { ...p, updatedAt: Date.now() };
      setPoint('start', p, '현재 위치', true);
      setSearchCardOpen(false);
      setNotice('현재 위치를 출발지로 설정했어요.');
      if (locations.end && haversineMeters(p.lat, p.lng, locations.end.lat, locations.end.lng) >= 30) {
        runRouteSearch(false);
      }
    } catch (err) {
      setNotice(
        err.code === 1 || err.message === 'DENIED'
          ? '위치 권한이 거부됐어요. 설정에서 허용하거나 주소를 입력해 주세요.'
          : '현재 위치를 가져오지 못했어요. GPS 상태를 확인해 주세요.',
        true
      );
    }
  });

  $('settingsBtn').addEventListener('click', () => $('settingsDialog').showModal());

  // ===== 직접 등록·수정·삭제한 횡단보도 핀 렌더링 & 카카오/네이버 연동 =====
  function syncPinModeButtons() {
    $('pinTypeSignalBtn').classList.toggle('active', pinMode === 'signal');
    $('pinTypeUnsignalBtn').classList.toggle('active', pinMode === 'unsignal');
    $('pinTypeRemoveBtn').classList.toggle('active', pinMode === 'remove');
  }

  async function applyCrossingOverride(lat, lng, mode, { recalc = true } = {}) {
    customCrossings = customCrossings.filter((c) => haversineMeters(c.lat, c.lng, lat, lng) > 35);
    const entry = {
      id: (crypto.randomUUID && crypto.randomUUID()) || `cross_${Date.now()}`,
      lat,
      lng,
      hasSignal: mode === 'signal',
      removed: mode === 'remove',
      label:
        mode === 'remove'
          ? '🗑️ 제거된 잘못된 신호등'
          : mode === 'signal'
            ? '🔴 내가 등록한 신호 횡단보도'
            : '🟡 내가 무신호로 변경한 횡단보도',
      createdAt: Date.now()
    };
    customCrossings.push(entry);
    saveLocalCrossings(customCrossings);
    routeCache.clear();
    renderCustomCrossings();

    const msg =
      mode === 'remove'
        ? '🗑️ 잘못된 신호등을 영구 제외·저장했어요. 다음 검색부터 나타나지 않습니다.'
        : mode === 'unsignal'
          ? '🟡 신호등을 없애고 무신호 횡단보도로 변경·저장했어요.'
          : '🔴 신호 있는 횡단보도로 등록·저장했어요.';
    setNotice(msg);
    $('crossingEditSub').textContent = msg;

    // 1) 구글 클라우드 계정 동기화
    pushCloudFavorites(favorites, customCrossings).catch(() => {});

    // 2) 서버 D1 공식 DB 보정 요청 (무신호 변경 / 잘못된 신호 제거)
    if (mode === 'unsignal' || mode === 'remove') {
      fetch(CROSSINGS_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: mode === 'remove' ? 'remove' : 'set_unsignal',
          lat,
          lng
        })
      }).catch(() => {});
    }

    if (recalc && locations.start && locations.end) {
      map.closePopup();
      runRouteSearch(false);
    }
  }

  function renderCustomCrossings() {
    customCrossingLayerGroup.clearLayers();
    $('crossingEditTitle').textContent = `🚦 횡단보도·신호등 직접 수정 모드 (저장 ${customCrossings.length}곳)`;
    for (const c of customCrossings) {
      // 완전 제거한 잘못된 신호는 편집 모드일 때만 반투명 회색으로 보여 복원 가능하게 함
      if (c.removed && !isCrossingEditMode) continue;
      const isRemoved = Boolean(c.removed);
      const isSig = !isRemoved && c.hasSignal !== false;
      const m = L.circleMarker([c.lat, c.lng], {
        radius: isRemoved ? 5 : isSig ? 7 : 5.5,
        color: isRemoved ? '#ffffff' : isSig ? '#7c3aed' : '#854d0e',
        weight: 2.2,
        fillColor: isRemoved ? '#6b7280' : isSig ? '#ef4444' : '#facc15',
        fillOpacity: isRemoved ? 0.78 : 0.92
      })
        .bindTooltip(
          isRemoved
            ? '🗑️ 제거된 잘못된 신호등 (터치 시 복원)'
            : `${c.label || (isSig ? '🔴 내가 등록한 신호 횡단보도' : '🟡 내가 무신호로 변경한 횡단보도')} (터치 시 삭제)`,
          { direction: 'top', offset: [0, -6] }
        )
        .addTo(customCrossingLayerGroup);

      m.on('click', async (ev) => {
        L.DomEvent.stopPropagation(ev);
        if (isCrossingEditMode && !isRemoved && !c.hasSignal && pinMode === 'remove') {
          await applyCrossingOverride(c.lat, c.lng, 'remove', { recalc: Boolean(locations.start && locations.end) });
          return;
        }
        customCrossings = customCrossings.filter((item) => item.id !== c.id);
        saveLocalCrossings(customCrossings);
        routeCache.clear();
        renderCustomCrossings();
        const noticeText = isRemoved ? '제외했던 신호등을 원래대로 복원했어요.' : `수정·등록된 횡단보도를 삭제했어요. (남은 저장 ${customCrossings.length}곳)`;
        setNotice(noticeText);
        $('crossingEditSub').textContent = noticeText;
        pushCloudFavorites(favorites, customCrossings).catch(() => {});
        if (locations.start && locations.end) runRouteSearch(false);
      });
    }
  }

  function setCrossingEditMode(enable) {
    isCrossingEditMode = enable;
    $('editCrossingsBtn').classList.toggle('active', enable);
    $('crossingEditBar').hidden = !enable;
    renderCustomCrossings();
    if (enable) {
      // 위성 지도로 자동 전환하여 도로 바닥 횡단보도 흰 줄을 바로 보고 찍을 수 있게 지원
      for (const layer of Object.values(baseMaps)) {
        if (map.hasLayer(layer)) map.removeLayer(layer);
      }
      baseMaps['Google 위성 지도 (횡단보도 확인)'].addTo(map);
      if (map.getZoom() < 17) map.setZoom(18);
      $('crossingEditSub').textContent = '경로 위 🔴 신호를 누르면 🟡 무신호 변경(한 번 더 누르면 삭제)! 빈 지도를 눌러 새로 찍을 수도 있어요.';
    }
  }

  $('editCrossingsBtn').addEventListener('click', () => setCrossingEditMode(!isCrossingEditMode));
  $('doneCrossingsBtn').addEventListener('click', () => setCrossingEditMode(false));
  $('pinTypeSignalBtn').addEventListener('click', () => {
    pinMode = 'signal';
    syncPinModeButtons();
  });
  $('pinTypeUnsignalBtn').addEventListener('click', () => {
    pinMode = 'unsignal';
    syncPinModeButtons();
  });
  $('pinTypeRemoveBtn').addEventListener('click', () => {
    pinMode = 'remove';
    syncPinModeButtons();
  });
  $('recalcCrossingBtn').addEventListener('click', () => {
    routeCache.clear();
    setCrossingEditMode(false);
    if (locations.start && locations.end) runRouteSearch(false);
  });

  $('toggleExtMapsBtn').addEventListener('click', () => {
    const row = $('externalMapsRow');
    const isHidden = row.hidden;
    row.hidden = !isHidden;
    $('toggleExtMapsBtn').setAttribute('aria-expanded', String(isHidden));
    $('toggleExtMapsBtn').textContent = isHidden ? '다른 지도로 열기 ▴' : '다른 지도로 열기 ▾';
  });

  $('routeNote').addEventListener('click', () => {
    $('routeNote').classList.toggle('is-expanded');
  });

  $('openKakaoBtn').addEventListener('click', () => {
    if (!locations.start || !locations.end) return;
    const s = locations.start;
    const e = locations.end;
    const url = `https://map.kakao.com/link/by/bicycle/${encodeURIComponent(s.label || '출발')},${s.lat},${s.lng}/${encodeURIComponent(e.label || '도착')},${e.lat},${e.lng}`;
    window.open(url, '_blank', 'noopener');
  });

  $('openNaverBtn').addEventListener('click', () => {
    if (!locations.start || !locations.end) return;
    const s = locations.start;
    const e = locations.end;
    // 네이버지도 도보 길찾기(/-/walk)는 횡단보도 안내가 표시되어 비교 확인에 유용함
    const url = `https://map.naver.com/p/directions/${s.lng},${s.lat},${encodeURIComponent(s.label || '출발')}/${e.lng},${e.lat},${encodeURIComponent(e.label || '도착')}/-/walk`;
    window.open(url, '_blank', 'noopener');
  });

  renderCustomCrossings();

  function readPreferences() {
    return {
      avoidSignals: $('optAvoidSignals').checked,
      preferNarrow: $('optPreferNarrow').checked,
      preferCycleways: $('optPreferCycleways').checked,
      avoidCrowded: $('optAvoidCrowded') ? $('optAvoidCrowded').checked : true,
      avoidHills: $('optAvoidHills').checked
    };
  }

  function applyPreferences(prefs) {
    if (!prefs) return;
    $('optAvoidSignals').checked = prefs.avoidSignals !== false;
    $('optPreferNarrow').checked = prefs.preferNarrow !== false;
    $('optPreferCycleways').checked = prefs.preferCycleways !== false;
    if ($('optAvoidCrowded')) $('optAvoidCrowded').checked = prefs.avoidCrowded !== false;
    $('optAvoidHills').checked = Boolean(prefs.avoidHills);
  }

  function getSelectedRoute() {
    return currentRoutes.find((r) => r.modeId === selectedModeId) || currentRoutes[0] || null;
  }

  // ===== 즐겨찾기 & 구글 클라우드 동기화 UI =====
  function updateSaveFavButtonState() {
    const btn = $('saveFavBtn');
    if (!btn) return;
    const viaPt = viaEnabled && locations.via ? locations.via : null;
    const match = findMatchingFavorite(favorites, locations.start, viaPt, locations.end, selectedModeId);
    if (match) {
      btn.classList.add('saved');
      btn.textContent = '★ 저장됨';
      btn.title = '즐겨찾기 목록 열기';
    } else {
      btn.classList.remove('saved');
      btn.textContent = '☆ 저장';
      btn.title = '이 경로를 즐겨찾기에 추가';
    }
  }

  function renderFavoritesUI() {
    // 1) 상단 배지 (항상 1줄 컴팩트 숫자 표시)
    $('favCountBadge').textContent = String(favorites.length);

    // 2) 구글 로그인 상태 아이콘 버튼 (작은 G 원형 아이콘만 유지)
    const gBtn = $('googleAuthBtn');
    if (googleUser?.email) {
      gBtn.classList.add('connected');
      gBtn.title = `구글 연결됨: ${googleUser.email}`;
      $('googleLoggedOutView').hidden = true;
      $('googleLoggedInView').hidden = false;
      $('googleUserEmail').textContent = googleUser.email;
      $('googleAvatar').textContent = (googleUser.email[0] || 'G').toUpperCase();
      $('googleSyncTime').textContent = googleUser.lastSyncAt
        ? `클라우드 동기화됨 (${new Date(googleUser.lastSyncAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })})`
        : '클라우드 실시간 동기화 켜짐';
    } else {
      gBtn.classList.remove('connected');
      gBtn.title = '구글 계정 로그인';
      $('googleLoggedOutView').hidden = false;
      $('googleLoggedInView').hidden = true;
    }

    // 3) 검색창 내 빠른 즐겨찾기 칩 바
    const quickBar = $('quickFavBar');
    const quickChips = $('quickFavChips');
    quickChips.replaceChildren();
    if (favorites.length > 0) {
      quickBar.hidden = false;
      for (const fav of favorites.slice(0, 8)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'quick-fav-chip';
        chip.textContent = `★ ${fav.title}`;
        chip.title = `${fav.start.label} → ${fav.end.label}`;
        chip.addEventListener('click', () => runFavoriteRoute(fav));
        quickChips.append(chip);
      }
    } else {
      quickBar.hidden = true;
    }

    // 4) 다이얼로그 내 목록
    $('favListCount').textContent = String(favorites.length);
    const listEl = $('favListContainer');
    listEl.replaceChildren();

    if (!favorites.length) {
      const empty = document.createElement('div');
      empty.className = 'fav-empty';
      empty.innerHTML =
        '저장된 즐겨찾기 경로가 없어요.<br>경로를 검색한 뒤 <b>☆ 즐겨찾기</b> 버튼을 누르거나 구글 계정으로 로그인해 저장된 목록을 불러오세요.';
      listEl.append(empty);
    } else {
      for (const fav of favorites) {
        const card = document.createElement('div');
        card.className = 'fav-item';

        const top = document.createElement('div');
        top.className = 'fav-item-top';

        const titleEl = document.createElement('span');
        titleEl.className = 'fav-item-title';
        titleEl.textContent = `★ ${fav.title}`;

        const modeTag = document.createElement('span');
        modeTag.className = 'fav-mode-tag';
        modeTag.textContent = getModeShortLabel(fav.modeId);
        top.append(titleEl, modeTag);

        const places = document.createElement('div');
        places.className = 'fav-item-places';
        places.textContent = fav.via
          ? `${fav.start.label} → ${fav.via.label} → ${fav.end.label}`
          : `${fav.start.label} → ${fav.end.label}`;

        const metaParts = [];
        if (Number.isFinite(fav.distanceKm)) metaParts.push(`${fav.distanceKm.toFixed(2)} km`);
        if (Number.isFinite(fav.durationMin)) metaParts.push(`약 ${fav.durationMin}분`);
        if (Number.isFinite(fav.signalCount)) metaParts.push(`횡단보도 ${fav.signalCount}곳`);
        const meta = document.createElement('div');
        meta.className = 'fav-item-meta';
        meta.textContent = metaParts.join(' · ') || '저장된 자전거 경로';

        card.append(top, places, meta);

        if (editingFavId === fav.id) {
          const editRow = document.createElement('div');
          editRow.className = 'add-current-bar';
          editRow.style.marginTop = '4px';
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.maxLength = 60;
          inp.value = fav.title;
          const saveBtn = document.createElement('button');
          saveBtn.type = 'button';
          saveBtn.className = 'add-fav-confirm-btn';
          saveBtn.textContent = '이름 저장';
          saveBtn.addEventListener('click', async () => {
            const nextTitle = inp.value.trim();
            if (nextTitle) {
              fav.title = nextTitle;
              editingFavId = null;
              renderFavoritesUI();
              try {
                await pushCloudFavorites(favorites);
              } catch {
                // 로컬에는 이미 반영됨
              }
            }
          });
          editRow.append(inp, saveBtn);
          card.append(editRow);
        } else {
          const actions = document.createElement('div');
          actions.className = 'fav-item-actions';

          const runBtn = document.createElement('button');
          runBtn.type = 'button';
          runBtn.className = 'fav-run-btn';
          runBtn.textContent = '▶ 길찾기';
          runBtn.addEventListener('click', () => {
            $('favoritesDialog').close();
            runFavoriteRoute(fav);
          });

          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'fav-edit-btn';
          editBtn.textContent = '이름 수정';
          editBtn.addEventListener('click', () => {
            editingFavId = fav.id;
            renderFavoritesUI();
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'fav-del-btn';
          delBtn.textContent = '삭제';
          delBtn.addEventListener('click', async () => {
            favorites = favorites.filter((x) => x.id !== fav.id);
            renderFavoritesUI();
            try {
              const res = await pushCloudFavorites(favorites);
              if (res.synced) setSyncMsg('즐겨찾기를 삭제하고 구글 클라우드에 반영했어요.');
            } catch {
              setSyncMsg('기기에서 삭제했어요. (클라우드 연결 대기)', true);
            }
          });

          actions.append(runBtn, editBtn, delBtn);
          card.append(actions);
        }

        listEl.append(card);
      }
    }

    updateSaveFavButtonState();
  }

  async function addCurrentRouteToFavorites(customTitle = '') {
    if (!locations.start || !locations.end) {
      setNotice('먼저 출발지와 도착지를 지정해 주세요.', true);
      return null;
    }

    const viaPt = viaEnabled && locations.via ? locations.via : null;
    const existing = findMatchingFavorite(favorites, locations.start, viaPt, locations.end, selectedModeId);
    if (existing) {
      if (customTitle && customTitle !== existing.title) {
        existing.title = customTitle;
      }
      renderFavoritesUI();
      try {
        await pushCloudFavorites(favorites);
      } catch {
        // 무시
      }
      return existing;
    }

    const selRoute = getSelectedRoute();
    const defaultTitle = `${locations.start.label} → ${locations.end.label}`;
    const newFav = {
      id: (crypto.randomUUID && crypto.randomUUID()) || `fav_${Date.now()}`,
      title: (customTitle || defaultTitle).slice(0, 60),
      start: { ...locations.start },
      via: viaPt ? { ...viaPt } : null,
      end: { ...locations.end },
      modeId: normalizeModeId(selectedModeId),
      prefs: readPreferences(),
      distanceKm: selRoute ? Number(selRoute.distanceKm.toFixed(2)) : null,
      durationMin: selRoute ? Math.max(1, Math.round(selRoute.seconds / 60)) : null,
      signalCount: selRoute ? selRoute.signalCount : null,
      createdAt: Date.now()
    };

    favorites.unshift(newFav);
    renderFavoritesUI();

    try {
      const res = await pushCloudFavorites(favorites);
      if (res.synced) {
        setNotice(`★ '${newFav.title}' 경로를 즐겨찾기에 저장하고 구글 클라우드에 동기화했어요!`);
        setSyncMsg(`★ '${newFav.title}' 클라우드 저장 완료`);
      } else {
        setNotice(`★ '${newFav.title}' 경로를 즐겨찾기에 추가했어요! (구글 로그인 시 클라우드 동기화)`);
      }
    } catch {
      setNotice(`★ '${newFav.title}' 경로를 기기 즐겨찾기에 저장했어요.`);
    }
    return newFav;
  }

  function runFavoriteRoute(fav) {
    if (!fav?.start || !fav?.end) return;
    setPoint('start', fav.start, fav.start.label);
    if (fav.via && Number.isFinite(fav.via.lat)) {
      setViaVisible(true);
      setPoint('via', fav.via, fav.via.label);
    } else {
      setViaVisible(false);
    }
    setPoint('end', fav.end, fav.end.label);
    if (fav.prefs) applyPreferences(fav.prefs);
    if (fav.modeId) {
      selectedModeId = normalizeModeId(fav.modeId);
      syncSearchModePicker(selectedModeId);
    }
    runRouteSearch(false);
  }

  function openFavoritesDialog() {
    editingFavId = null;
    setSyncMsg('');
    if (locations.start && locations.end) {
      $('addCurrentRouteBar').hidden = false;
      $('newFavTitleInput').value = `${locations.start.label} → ${locations.end.label}`;
    } else {
      $('addCurrentRouteBar').hidden = true;
    }
    renderFavoritesUI();
    initGoogleGisIfConfigured();
    $('favoritesDialog').showModal();
  }

  $('openFavsBtn').addEventListener('click', openFavoritesDialog);
  $('googleAuthBtn').addEventListener('click', openFavoritesDialog);
  $('manageFavsLink').addEventListener('click', openFavoritesDialog);
  $('closeFavDialogBtn').addEventListener('click', () => $('favoritesDialog').close());

  $('saveFavBtn').addEventListener('click', async () => {
    const viaPt = viaEnabled && locations.via ? locations.via : null;
    const match = findMatchingFavorite(favorites, locations.start, viaPt, locations.end, selectedModeId);
    if (match) {
      openFavoritesDialog();
    } else {
      await addCurrentRouteToFavorites();
    }
  });

  $('confirmAddFavBtn').addEventListener('click', async () => {
    const title = $('newFavTitleInput').value.trim();
    await addCurrentRouteToFavorites(title);
    $('addCurrentRouteBar').hidden = true;
  });

  async function handleGoogleEmailLogin(emailValue, pinValue) {
    const email = (emailValue || '').trim();
    if (!email) {
      setSyncMsg('구글 이메일 주소를 입력해 주세요.', true);
      return;
    }
    const btn = $('googleLoginSubmitBtn');
    btn.disabled = true;
    setSyncMsg('구글 계정 즐겨찾기 목록을 클라우드에서 불러오는 중…');
    try {
      const {
        user,
        favorites: syncedFavs,
        customCrossings: syncedCrossings,
        savedPlaces: syncedPlaces
      } = await loginAndSyncGoogle({
        email,
        pin: (pinValue || '').trim() || 'kirik'
      });
      googleUser = user;
      favorites = syncedFavs;
      if (Array.isArray(syncedCrossings)) {
        customCrossings = syncedCrossings;
        renderCustomCrossings();
      }
      if (Array.isArray(syncedPlaces)) {
        savedPlaces = syncedPlaces;
        renderSavedPlacesUI();
      }
      renderFavoritesUI();
      setSyncMsg(`✅ ${user.email} 계정의 즐겨찾기 ${favorites.length}개·내 장소 ${savedPlaces.length}곳·횡단보도 ${customCrossings.length}곳을 동기화했어요!`);
      setNotice(`구글 계정(${user.email}) 즐겨찾기·내 장소·횡단보도 동기화가 완료되었어요.`);
    } catch (err) {
      setSyncMsg(err.message || '클라우드 동기화에 실패했어요. 인터넷 연결을 확인해 주세요.', true);
    } finally {
      btn.disabled = false;
    }
  }

  $('quickKirikEmailBtn').addEventListener('click', () => {
    $('googleEmailInput').value = 'kimkirik00@gmail.com';
    handleGoogleEmailLogin('kimkirik00@gmail.com', $('googlePinInput').value);
  });

  $('googleLoginSubmitBtn').addEventListener('click', () => {
    handleGoogleEmailLogin($('googleEmailInput').value, $('googlePinInput').value);
  });

  $('pullCloudFavsBtn').addEventListener('click', async () => {
    setSyncMsg('클라우드에서 최신 즐겨찾기 목록을 가져오는 중…');
    try {
      const pulled = await pullCloudFavorites();
      favorites = pulled.favorites;
      if (Array.isArray(pulled.customCrossings)) {
        customCrossings = pulled.customCrossings;
        renderCustomCrossings();
      }
      if (Array.isArray(pulled.savedPlaces)) {
        savedPlaces = pulled.savedPlaces;
        renderSavedPlacesUI();
      }
      googleUser = loadGoogleUser();
      renderFavoritesUI();
      setSyncMsg(`✅ 클라우드에서 즐겨찾기 ${favorites.length}개·내 장소 ${savedPlaces.length}곳·횡단보도 ${customCrossings.length}곳을 불러왔어요!`);
    } catch {
      setSyncMsg('클라우드 불러오기에 실패했어요. 잠시 뒤 다시 시도해 주세요.', true);
    }
  });

  $('googleLogoutBtn').addEventListener('click', () => {
    googleUser = null;
    saveGoogleUser(null);
    renderFavoritesUI();
    setSyncMsg('구글 계정 연결을 해제했어요. (기기에 저장된 즐겨찾기는 유지됩니다)');
  });

  // 공식 Google Identity Services (Web Client ID 설정 시) 연동
  function initGoogleGisIfConfigured() {
    const clientId = getSavedGoogleClientId();
    $('gisClientIdInput').value = clientId;
    const container = $('gisButtonContainer');
    if (!clientId || !window.google?.accounts?.id) {
      container.hidden = true;
      return;
    }
    try {
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: async (response) => {
          if (!response?.credential) return;
          setSyncMsg('Google 공식 인증 토큰으로 즐겨찾기를 동기화하는 중…');
          try {
            const {
              user,
              favorites: syncedFavs,
              customCrossings: syncedCrossings,
              savedPlaces: syncedPlaces
            } = await loginAndSyncGoogle({
              email: '',
              idToken: response.credential
            });
            googleUser = user;
            favorites = syncedFavs;
            if (Array.isArray(syncedCrossings)) {
              customCrossings = syncedCrossings;
              renderCustomCrossings();
            }
            if (Array.isArray(syncedPlaces)) {
              savedPlaces = syncedPlaces;
              renderSavedPlacesUI();
            }
            renderFavoritesUI();
            setSyncMsg(`✅ Google 공식 인증 완료 (${user.email}) · 즐겨찾기 ${favorites.length}개 동기화!`);
          } catch (err) {
            setSyncMsg(err.message || 'Google 토큰 검증에 실패했어요.', true);
          }
        }
      });
      container.hidden = false;
      container.replaceChildren();
      window.google.accounts.id.renderButton(container, {
        theme: 'outline',
        size: 'large',
        text: 'signin_with',
        shape: 'rectangular',
        locale: 'ko'
      });
    } catch {
      container.hidden = true;
    }
  }

  $('saveGisClientBtn').addEventListener('click', () => {
    const val = $('gisClientIdInput').value.trim();
    setSavedGoogleClientId(val);
    initGoogleGisIfConfigured();
    setSyncMsg(val ? 'Google Web Client ID를 적용했어요.' : 'Google Web Client ID를 초기화했어요.');
  });

  // ===== 집·회사·자주 가는 내 장소 등록 및 원탭 길찾기 =====
  function syncPlaceSlotButtons() {
    const picker = $('placeSlotPicker');
    if (!picker) return;
    for (const btn of picker.querySelectorAll('.place-slot-btn')) {
      const match =
        btn.dataset.slot === selectedPlaceSlot &&
        (selectedPlaceSlot !== 'custom' || btn.dataset.icon === selectedPlaceIcon);
      btn.classList.toggle('is-active', match);
    }
  }

  function updatePlacePreview() {
    const previewEl = $('placeSelectedPreview');
    const resetBtn = $('resetPlaceFormBtn');
    const saveBtn = $('savePlaceBtn');
    if (previewEl) {
      previewEl.textContent = draftPlaceCoords
        ? `선택 위치: ${draftPlaceCoords.address || '지정 좌표'} (${draftPlaceCoords.lat.toFixed(5)}, ${draftPlaceCoords.lng.toFixed(5)})`
        : '주소를 검색하거나 현재 위치·지도 찍기로 좌표를 지정하세요.';
    }
    if (resetBtn) resetBtn.hidden = !editingPlaceId;
    if (saveBtn) saveBtn.textContent = editingPlaceId ? '💾 수정 내용 저장' : '💾 내 장소 저장';
  }

  function closePlaceSuggestions() {
    const box = $('placeSuggestions');
    if (!box) return;
    box.hidden = true;
    box.replaceChildren();
  }

  function resetPlaceForm(slot = 'home', icon = '🏠', defaultName = '집') {
    editingPlaceId = null;
    selectedPlaceSlot = slot;
    selectedPlaceIcon = icon;
    draftPlaceCoords = null;
    if ($('placeNameInput')) $('placeNameInput').value = defaultName;
    if ($('placeAddressInput')) $('placeAddressInput').value = '';
    closePlaceSuggestions();
    syncPlaceSlotButtons();
    updatePlacePreview();
  }

  function loadPlaceIntoForm(place) {
    editingPlaceId = place.id;
    selectedPlaceSlot = place.slot || 'custom';
    selectedPlaceIcon = place.icon || (selectedPlaceSlot === 'home' ? '🏠' : selectedPlaceSlot === 'work' ? '🏢' : '📍');
    draftPlaceCoords = { lat: place.lat, lng: place.lng, address: place.address || place.name };
    if ($('placeNameInput')) $('placeNameInput').value = place.name || '';
    if ($('placeAddressInput')) $('placeAddressInput').value = place.address || '';
    closePlaceSuggestions();
    syncPlaceSlotButtons();
    updatePlacePreview();
  }

  function formatSavedPlaceLabel(place) {
    if (!place) return '';
    return place.name === place.address ? place.name : `${place.icon || '📍'} ${place.name}`;
  }

  async function applySavedPlaceQuick(place) {
    if (!place) return;
    const pt = { lat: place.lat, lng: place.lng };
    const label = formatSavedPlaceLabel(place);

    if (activeField === 'start' || activeField === 'via') {
      const target = activeField;
      setPoint(target, pt, label, true);
      activeField = null;
      setSearchCardOpen(false);
      if (locations.start && locations.end && haversineMeters(locations.start.lat, locations.start.lng, locations.end.lat, locations.end.lng) >= 30) {
        runRouteSearch(false);
      }
      return;
    }

    if (activeField === 'end' || locations.start) {
      setPoint('end', pt, label, true);
      activeField = null;
      setSearchCardOpen(false);
      if (locations.start && haversineMeters(locations.start.lat, locations.start.lng, pt.lat, pt.lng) >= 30) {
        runRouteSearch(false);
      }
      return;
    }

    if (!locations.start && locations.end) {
      setPoint('start', pt, label, true);
      setSearchCardOpen(false);
      if (haversineMeters(pt.lat, pt.lng, locations.end.lat, locations.end.lng) >= 30) {
        runRouteSearch(false);
      }
      return;
    }

    // 출발·도착이 모두 비어 있으면 도착지로 먼저 설정하고 현재 GPS에서 바로 길찾기
    setPoint('end', pt, label, true);
    setSearchCardOpen(false);
    setNotice(`${place.icon || '📍'} ${place.name}까지 가는 길을 찾기 위해 현재 GPS 위치를 확인하고 있어요…`);

    try {
      const cur = await getBestCurrentCoords();
      lastGpsPos = { ...cur, updatedAt: Date.now() };
      if (haversineMeters(cur.lat, cur.lng, pt.lat, pt.lng) < 30) {
        clearPoint('end');
        setPoint('start', pt, label, true);
        activeField = 'end';
        setNotice(`이미 ${place.name} 부근에 계셔서 출발지로 설정했어요. 도착지를 선택해 주세요.`);
      } else {
        setPoint('start', cur, '현재 위치', false);
        runRouteSearch(false);
      }
    } catch {
      activeField = 'start';
      setNotice(`${place.icon || '📍'} ${place.name}을(를) 도착지로 설정했어요. 출발지를 입력하거나 지도를 터치해 주세요.`);
    }
  }

  function renderSavedPlacesUI() {
    const chipsEl = $('savedPlacesChips');
    if (chipsEl) {
      chipsEl.replaceChildren();
      const homePlace = savedPlaces.find((p) => p.slot === 'home');
      const workPlace = savedPlaces.find((p) => p.slot === 'work');
      const customPlaces = savedPlaces.filter((p) => p.slot !== 'home' && p.slot !== 'work');

      const addChip = (label, { emptySlot = null, place = null, title = '' } = {}) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `place-chip${place ? '' : ' is-empty'}`;
        chip.textContent = label;
        chip.title = title || label;
        chip.addEventListener('click', () => {
          if (place) applySavedPlaceQuick(place);
          else openPlacesDialog({ slot: emptySlot });
        });
        chipsEl.append(chip);
      };

      addChip(homePlace ? `${homePlace.icon || '🏠'} ${homePlace.name}` : '🏠 + 집 등록', {
        emptySlot: 'home',
        place: homePlace || null,
        title: homePlace ? `${homePlace.name} (${homePlace.address}) 바로 선택` : '집 주소 등록하기'
      });
      addChip(workPlace ? `${workPlace.icon || '🏢'} ${workPlace.name}` : '🏢 + 회사 등록', {
        emptySlot: 'work',
        place: workPlace || null,
        title: workPlace ? `${workPlace.name} (${workPlace.address}) 바로 선택` : '회사 주소 등록하기'
      });
      for (const p of customPlaces) {
        addChip(`${p.icon || '📍'} ${p.name}`, {
          place: p,
          title: `${p.name} (${p.address}) 바로 선택`
        });
      }
    }

    if ($('savedPlacesCount')) $('savedPlacesCount').textContent = String(savedPlaces.length);
    const listEl = $('savedPlacesList');
    if (!listEl) return;
    listEl.replaceChildren();

    if (!savedPlaces.length) {
      const empty = document.createElement('div');
      empty.className = 'fav-empty';
      empty.innerHTML = '등록된 장소가 없어요.<br>위에서 <b>🏠 집</b>, <b>🏢 회사</b> 등을 선택해 주소를 등록해 보세요!';
      listEl.append(empty);
      return;
    }

    for (const p of savedPlaces) {
      const card = document.createElement('div');
      card.className = 'place-card';

      const top = document.createElement('div');
      top.className = 'place-card-top';
      const titleEl = document.createElement('span');
      titleEl.className = 'place-card-title';
      titleEl.textContent = `${p.icon || '📍'} ${p.name}`;
      const badgeEl = document.createElement('span');
      badgeEl.className = 'place-card-badge';
      badgeEl.textContent = p.slot === 'home' ? '집' : p.slot === 'work' ? '회사' : '자주 가는 곳';
      top.append(titleEl, badgeEl);

      const addrEl = document.createElement('div');
      addrEl.className = 'place-card-addr';
      addrEl.textContent = `${p.address || p.name} (${p.lat.toFixed(5)}, ${p.lng.toFixed(5)})`;

      const actions = document.createElement('div');
      actions.className = 'place-card-actions';

      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'place-act-start';
      startBtn.textContent = '★ 출발지로';
      startBtn.addEventListener('click', () => {
        $('placesDialog').close();
        setPoint('start', p, formatSavedPlaceLabel(p), true);
        setSearchCardOpen(false);
        if (locations.end && haversineMeters(p.lat, p.lng, locations.end.lat, locations.end.lng) >= 30) {
          runRouteSearch(false);
        }
      });

      const endBtn = document.createElement('button');
      endBtn.type = 'button';
      endBtn.className = 'place-act-end';
      endBtn.textContent = '🏁 도착지로';
      endBtn.addEventListener('click', () => {
        $('placesDialog').close();
        setPoint('end', p, formatSavedPlaceLabel(p), true);
        setSearchCardOpen(false);
        if (locations.start && haversineMeters(locations.start.lat, locations.start.lng, p.lat, p.lng) >= 30) {
          runRouteSearch(false);
        }
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'place-act-edit';
      editBtn.textContent = '수정';
      editBtn.addEventListener('click', () => loadPlaceIntoForm(p));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'place-act-del';
      delBtn.textContent = '삭제';
      delBtn.addEventListener('click', async () => {
        savedPlaces = removeSavedPlace(savedPlaces, p.id);
        saveLocalPlaces(savedPlaces);
        if (editingPlaceId === p.id) resetPlaceForm(selectedPlaceSlot, selectedPlaceIcon, '');
        renderSavedPlacesUI();
        try {
          await pushCloudFavorites(favorites, customCrossings, savedPlaces);
        } catch {
          // 로컬 저장 완료
        }
      });

      actions.append(startBtn, endBtn, editBtn, delBtn);
      card.append(top, addrEl, actions);
      listEl.append(card);
    }
  }

  function openPlacesDialog({ slot = null, preserveDraft = false } = {}) {
    if (!preserveDraft) {
      const targetSlot =
        slot ||
        (!savedPlaces.some((p) => p.slot === 'home')
          ? 'home'
          : !savedPlaces.some((p) => p.slot === 'work')
            ? 'work'
            : 'custom');
      const existing = targetSlot === 'home' || targetSlot === 'work'
        ? savedPlaces.find((p) => p.slot === targetSlot)
        : null;
      if (existing) {
        loadPlaceIntoForm(existing);
      } else if (targetSlot === 'home') {
        resetPlaceForm('home', '🏠', '집');
      } else if (targetSlot === 'work') {
        resetPlaceForm('work', '🏢', '회사');
      } else {
        resetPlaceForm('custom', '📍', '');
      }
    } else {
      syncPlaceSlotButtons();
      updatePlacePreview();
    }
    renderSavedPlacesUI();
    $('placesDialog')?.showModal();
  }

  $('openPlacesBtn')?.addEventListener('click', () => openPlacesDialog());
  $('closePlacesDialogBtn')?.addEventListener('click', () => $('placesDialog')?.close());
  $('resetPlaceFormBtn')?.addEventListener('click', () => resetPlaceForm('custom', '📍', ''));

  $('placeSlotPicker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.place-slot-btn');
    if (!btn) return;
    const slot = btn.dataset.slot || 'custom';
    const icon = btn.dataset.icon || '📍';
    const defName = btn.dataset.defaultName ?? '';
    if (slot === 'home' || slot === 'work') {
      const existing = savedPlaces.find((p) => p.slot === slot);
      if (existing) {
        loadPlaceIntoForm(existing);
        return;
      }
    }
    resetPlaceForm(slot, icon, defName);
  });

  function renderPlaceSuggestions(results) {
    const box = $('placeSuggestions');
    if (!box) return;
    box.replaceChildren();
    if (!results.length) {
      box.hidden = false;
      box.innerHTML = '<div class="suggestion"><b>검색 결과가 없어요</b><small>도로명·건물명으로 다시 검색하거나 지도 찍기를 이용하세요.</small></div>';
      return;
    }
    for (const r of results) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'suggestion';
      const title = document.createElement('b');
      const sub = document.createElement('small');
      title.textContent = r.name;
      sub.textContent = r.sub;
      btn.append(title, sub);
      btn.addEventListener('click', () => {
        draftPlaceCoords = { lat: r.lat, lng: r.lng, address: r.name };
        $('placeAddressInput').value = r.name;
        if (!$('placeNameInput').value.trim()) {
          $('placeNameInput').value = selectedPlaceSlot === 'home' ? '집' : selectedPlaceSlot === 'work' ? '회사' : r.name.slice(0, 20);
        }
        closePlaceSuggestions();
        updatePlacePreview();
      });
      box.append(btn);
    }
    box.hidden = false;
  }

  $('placeAddressInput')?.addEventListener('input', () => {
    draftPlaceCoords = null;
    updatePlacePreview();
    clearTimeout(placeSearchTimer);
    placeSearchController?.abort();
    const q = $('placeAddressInput').value.trim();
    if (q.length < 2) {
      closePlaceSuggestions();
      return;
    }
    placeSearchTimer = setTimeout(async () => {
      placeSearchController = new AbortController();
      try {
        const results = await searchKoreanPlaces(q, placeSearchController.signal, map.getCenter());
        renderPlaceSuggestions(results);
      } catch (err) {
        if (err.name !== 'AbortError') closePlaceSuggestions();
      }
    }, 280);
  });

  $('placeAddressInput')?.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const q = $('placeAddressInput').value.trim();
    if (q.length < 2) return;
    clearTimeout(placeSearchTimer);
    placeSearchController?.abort();
    placeSearchController = new AbortController();
    try {
      const results = await searchKoreanPlaces(q, placeSearchController.signal, map.getCenter());
      if (results.length) {
        const r = results[0];
        draftPlaceCoords = { lat: r.lat, lng: r.lng, address: r.name };
        $('placeAddressInput').value = r.name;
        if (!$('placeNameInput').value.trim()) {
          $('placeNameInput').value = selectedPlaceSlot === 'home' ? '집' : selectedPlaceSlot === 'work' ? '회사' : r.name.slice(0, 20);
        }
        closePlaceSuggestions();
        updatePlacePreview();
      } else {
        renderPlaceSuggestions([]);
      }
    } catch {
      // 무시
    }
  });

  $('placeUseGpsBtn')?.addEventListener('click', async () => {
    $('placeSelectedPreview').textContent = '현재 GPS 위치를 확인하고 있어요…';
    try {
      const p = await getBestCurrentCoords();
      lastGpsPos = { ...p, updatedAt: Date.now() };
      const addrText = `현재 GPS 위치 (${p.lat.toFixed(5)}, ${p.lng.toFixed(5)})`;
      draftPlaceCoords = { lat: p.lat, lng: p.lng, address: addrText };
      $('placeAddressInput').value = addrText;
      if (!$('placeNameInput').value.trim()) {
        $('placeNameInput').value = selectedPlaceSlot === 'home' ? '집' : selectedPlaceSlot === 'work' ? '회사' : '현재 위치';
      }
      closePlaceSuggestions();
      updatePlacePreview();
    } catch {
      $('placeSelectedPreview').textContent = '현재 GPS 위치를 가져오지 못했어요. 주소 검색 또는 지도에서 찍기를 이용해 주세요.';
    }
  });

  $('placePickOnMapBtn')?.addEventListener('click', () => {
    isPickingPlaceOnMap = true;
    const targetName = $('placeNameInput').value.trim() || `${selectedPlaceIcon} 내 장소`;
    $('placePickText').textContent = `📍 지도를 터치해 "${targetName}" 위치를 선택하세요`;
    $('placePickBar').hidden = false;
    $('placesDialog')?.close();
    setSearchCardOpen(false);
    $('searchMiniBar').hidden = true;
    shellEl.classList.remove('has-mini-bar');
  });

  $('cancelPlacePickBtn')?.addEventListener('click', () => {
    isPickingPlaceOnMap = false;
    $('placePickBar').hidden = true;
    openPlacesDialog({ preserveDraft: true });
  });

  $('savePlaceBtn')?.addEventListener('click', async () => {
    if (!draftPlaceCoords) {
      const q = $('placeAddressInput')?.value.trim() || '';
      if (q.length >= 2) {
        try {
          const results = await searchKoreanPlaces(q);
          if (results.length) {
            draftPlaceCoords = { lat: results[0].lat, lng: results[0].lng, address: results[0].name };
            $('placeAddressInput').value = results[0].name;
          }
        } catch {
          // 무시
        }
      }
    }
    if (!draftPlaceCoords) {
      $('placeSelectedPreview').textContent = '먼저 주소를 검색해 선택하거나 현재 위치·지도에서 찍기를 눌러 주세요.';
      return;
    }

    const name =
      $('placeNameInput')?.value.trim() ||
      (selectedPlaceSlot === 'home' ? '집' : selectedPlaceSlot === 'work' ? '회사' : draftPlaceCoords.address.slice(0, 20));
    const address = $('placeAddressInput')?.value.trim() || draftPlaceCoords.address || name;
    const savedIcon = selectedPlaceIcon;
    savedPlaces = upsertSavedPlace(savedPlaces, {
      id: editingPlaceId,
      slot: selectedPlaceSlot,
      icon: savedIcon,
      name,
      address,
      lat: draftPlaceCoords.lat,
      lng: draftPlaceCoords.lng
    });
    saveLocalPlaces(savedPlaces);
    renderSavedPlacesUI();
    resetPlaceForm('custom', '📍', '');
    if ($('placeSelectedPreview')) {
      $('placeSelectedPreview').textContent = `✅ ${savedIcon} '${name}' 장소가 저장되었습니다!`;
    }
    setNotice(`${savedIcon} '${name}' 장소를 저장했어요!`);

    try {
      await pushCloudFavorites(favorites, customCrossings, savedPlaces);
    } catch {
      // 로컬 저장 완료
    }
  });

  // 초기 렌더링 및 로그인 상태면 백그라운드 클라우드 자동 동기화
  renderSavedPlacesUI();
  renderFavoritesUI();
  if (googleUser?.email) {
    loginAndSyncGoogle({
      email: googleUser.email,
      pin: googleUser.pin || 'kirik',
      idToken: googleUser.idToken || null
    })
      .then(({ user, favorites: syncedFavs, customCrossings: syncedCrossings, savedPlaces: syncedPlaces }) => {
        googleUser = user;
        favorites = syncedFavs;
        if (Array.isArray(syncedCrossings)) {
          customCrossings = syncedCrossings;
          renderCustomCrossings();
        }
        if (Array.isArray(syncedPlaces)) {
          savedPlaces = syncedPlaces;
          renderSavedPlacesUI();
        }
        renderFavoritesUI();
      })
      .catch(() => {});
  }

  // ===== 경로 결과 탭 & 지도 렌더링 =====
  function renderTabs() {
    const container = $('routeTabs');
    container.replaceChildren();

    for (const route of currentRoutes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.className = `route-tab${route.modeId === selectedModeId ? ' active' : ''}`;
      btn.setAttribute('aria-selected', String(route.modeId === selectedModeId));

      btn.innerHTML = `<span class="tab-title"><span class="tab-dot" style="background:${route.color}"></span>${route.shortLabel}</span>`;
      btn.addEventListener('click', () => {
        selectedModeId = route.modeId;
        syncSearchModePicker(selectedModeId);
        renderTabs();
        renderRouteDetails();
        renderSelectedRouteOnMap(false);
        updateSaveFavButtonState();
      });
      container.append(btn);
    }
  }

  function renderRouteDetails() {
    const route = getSelectedRoute();
    if (!route) return;

    $('distance').textContent = formatDistance(route.distanceM);
    $('duration').textContent = formatDuration(route.seconds);
    $('durationSub').textContent =
      route.signalCount !== null && route.signalCount > 0
        ? `대기 약 ${Math.max(1, Math.round(route.signalWaitSeconds / 60))}분`
        : '대기 없음';

    const sigEl = $('signalStat');
    sigEl.className = '';
    if (route.signalCount === null) {
      sigEl.textContent = '—';
    } else {
      sigEl.textContent = `${route.signalCount}곳`;
      if (route.signalCount <= 2) sigEl.classList.add('signal-good');
      else if (route.signalCount <= 6) sigEl.classList.add('signal-warn');
      else sigEl.classList.add('signal-bad');
    }

    const unsigEl = $('unsignalStat');
    if (unsigEl) {
      unsigEl.textContent = route.unsignalCount === null || route.unsignalCount === undefined ? '—' : `${route.unsignalCount}곳`;
    }

    if (route.cyclewayPct !== null && route.cyclewayPct !== undefined) {
      $('roadBarWrap').hidden = false;
      const bikePct = route.cyclewayPct ?? 0;
      const sharedPct = route.sharedBikePct ?? 0;
      const alleyPct = route.alleyPct ?? 0;
      const sidewalkPct = route.sidewalkPct ?? 0;
      const footpathPct = route.footpathPct ?? 0;
      const roadPct = route.roadPct ?? 0;
      $('barBike').style.width = `${bikePct}%`;
      if ($('barSharedBike')) $('barSharedBike').style.width = `${sharedPct}%`;
      $('barAlley').style.width = `${alleyPct}%`;
      $('barSidewalk').style.width = `${sidewalkPct}%`;
      $('barFootpath').style.width = `${footpathPct}%`;
      $('barRoad').style.width = `${roadPct}%`;
      const legendEl = $('roadLegend');
      if (legendEl) {
        const legendItems = [
          ['cycleway', bikePct],
          ['shared_bike', sharedPct],
          ['alley', alleyPct],
          ['sidewalk', sidewalkPct],
          ['footpath', footpathPct],
          ['road', roadPct]
        ];
        legendEl.replaceChildren();
        for (const [key, pct] of legendItems) {
          const meta = ROAD_TYPE_META[key];
          if (!meta || pct < 1) continue;
          const item = document.createElement('span');
          item.className = 'road-legend-item';
          item.innerHTML = `<span class="road-legend-swatch" style="background:${meta.color}"></span>${meta.label} ${pct}%`;
          legendEl.append(item);
        }
      }
    } else {
      $('roadBarWrap').hidden = true;
    }

    const avoided = Array.isArray(route.avoidedCrowdedZones) ? route.avoidedCrowdedZones : [];
    const avoidedPrefix = avoided.length
      ? `🚫 ${avoided.slice(0, 2).map((z) => z.name).join('·')}${avoided.length > 2 ? ` 등 ${avoided.length}곳` : ''} 우회 · `
      : '';
    $('routeNote').classList.remove('is-expanded');
    $('routeNote').textContent = `${avoidedPrefix}${route.desc}`;
    updateSaveFavButtonState();
  }

  function renderSelectedRouteOnMap(fit = true) {
    routeLayerGroup.clearLayers();
    crowdedLayerGroup.clearLayers();
    signalLayerGroup.clearLayers();
    if (!currentRoutes.length) return;

    const selected = getSelectedRoute();

    if (Array.isArray(selected.avoidedCrowdedZones) && selected.avoidedCrowdedZones.length) {
      for (const z of selected.avoidedCrowdedZones) {
        if (!Number.isFinite(z?.lat) || !Number.isFinite(z?.lng)) continue;
        L.circle([z.lat, z.lng], {
          radius: Math.max(20, Math.min(90, Number(z.radius) || 40)),
          color: '#f97316',
          weight: 1.5,
          dashArray: '4 4',
          fillColor: '#fb923c',
          fillOpacity: 0.16
        })
          .bindTooltip(`🚫 ${z.name || '시장·혼잡길'} (자동 우회)`, { direction: 'top', offset: [0, -4] })
          .addTo(crowdedLayerGroup);
      }
    }

    for (const r of currentRoutes) {
      if (r.modeId === selected.modeId) continue;
      const altLine = L.polyline(r.line, {
        color: '#94a3b8',
        weight: 4,
        opacity: 0.42,
        dashArray: '6 8',
        lineCap: 'round'
      }).addTo(routeLayerGroup);
      altLine.on('click', () => {
        selectedModeId = r.modeId;
        syncSearchModePicker(selectedModeId);
        renderTabs();
        renderRouteDetails();
        renderSelectedRouteOnMap(false);
      });
    }

    L.polyline(selected.line, {
      color: '#ffffff',
      weight: 10,
      opacity: 0.9,
      lineCap: 'round',
      lineJoin: 'round'
    }).addTo(routeLayerGroup);

    const segs = Array.isArray(selected.segments) && selected.segments.length
      ? selected.segments
      : [{ type: 'road', color: selected.color, label: selected.shortLabel, points: selected.line }];
    for (const seg of segs) {
      if (!seg.points || seg.points.length < 2) continue;
      const segLine = L.polyline(seg.points, {
        color: seg.color || selected.color,
        weight: 6.5,
        opacity: 0.96,
        lineCap: 'round',
        lineJoin: 'round'
      }).addTo(routeLayerGroup);
      if (seg.label) {
        segLine.bindTooltip(seg.label, { sticky: true, direction: 'top', offset: [0, -6] });
      }
    }

    if (showSignals && Array.isArray(selected.signals)) {
      for (const sig of selected.signals) {
        const isFlash = sig.sigType === 2;
        const isSig = sig.hasSignal !== false && !isFlash;
        const fillColor = isFlash ? '#f97316' : isSig ? '#dc2626' : '#facc15';
        const strokeColor = isFlash || isSig ? '#ffffff' : '#a16207';

        const popupEl = document.createElement('div');
        popupEl.className = 'marker-popup';
        const titleEl = document.createElement('div');
        titleEl.className = 'marker-popup-title';
        titleEl.textContent = sig.label || (isFlash ? '🟠 점멸신호등' : isSig ? '🔴 신호등' : '🟡 무신호 횡단보도');
        const coordsEl = document.createElement('div');
        coordsEl.className = 'marker-popup-coords';
        coordsEl.textContent = `${sig.lat.toFixed(5)}, ${sig.lng.toFixed(5)} · 터치하여 영구 수정`;
        popupEl.append(titleEl, coordsEl);

        if (sig.hasSignal !== false) {
          const btnUnsig = document.createElement('button');
          btnUnsig.type = 'button';
          btnUnsig.className = 'popup-action-btn unsignal';
          btnUnsig.textContent = '🟡 신호등 없음 (무신호 횡단보도로 변경·저장)';
          btnUnsig.addEventListener('click', () => applyCrossingOverride(sig.lat, sig.lng, 'unsignal', { recalc: true }));
          popupEl.append(btnUnsig);
        } else {
          const btnSig = document.createElement('button');
          btnSig.type = 'button';
          btnSig.className = 'popup-action-btn signal';
          btnSig.textContent = '🔴 신호등 있음으로 변경·저장';
          btnSig.addEventListener('click', () => applyCrossingOverride(sig.lat, sig.lng, 'signal', { recalc: true }));
          popupEl.append(btnSig);
        }

        const btnRemove = document.createElement('button');
        btnRemove.type = 'button';
        btnRemove.className = 'popup-action-btn remove';
        btnRemove.textContent = sig.hasSignal !== false ? '🗑️ 잘못된 신호등 완전 제거 (영구 제외)' : '🗑️ 횡단보도 완전 제거 (영구 제외)';
        btnRemove.addEventListener('click', () => applyCrossingOverride(sig.lat, sig.lng, 'remove', { recalc: true }));
        popupEl.append(btnRemove);

        const m = L.circleMarker([sig.lat, sig.lng], {
          radius: isSig ? 7.5 : isFlash ? 6.5 : 5.5,
          color: strokeColor,
          weight: isSig || isFlash ? 2.2 : 1.8,
          fillColor,
          fillOpacity: 0.96
        })
          .bindTooltip(`${sig.label || (isFlash ? '🟠 점멸신호등' : isSig ? '🔴 신호등' : '🟡 무신호 횡단보도')} (터치 시 수정·삭제)`, {
            direction: 'top',
            offset: [0, -5]
          })
          .bindPopup(popupEl)
          .addTo(signalLayerGroup);

        m.on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          if (isCrossingEditMode) {
            m.closePopup();
            if (pinMode === 'remove') {
              applyCrossingOverride(sig.lat, sig.lng, 'remove', { recalc: true });
            } else if (sig.hasSignal !== false) {
              applyCrossingOverride(sig.lat, sig.lng, 'unsignal', { recalc: true });
            } else if (pinMode === 'signal') {
              applyCrossingOverride(sig.lat, sig.lng, 'signal', { recalc: true });
            } else {
              applyCrossingOverride(sig.lat, sig.lng, 'remove', { recalc: true });
            }
          }
        });
      }
    }

    if (fit && selected.line?.length) {
      requestAnimationFrame(() => {
        map.invalidateSize({ pan: false });
        map.fitBounds(L.latLngBounds(selected.line), {
          paddingTopLeft: [28, 86],
          paddingBottomRight: [28, 250],
          maxZoom: 16
        });
      });
    }
  }

  async function runRouteSearch(fromNavReroute = false) {
    if (!locations.start || !locations.end) {
      setNotice('출발지와 도착지를 검색 결과에서 선택하거나 지도를 터치해 주세요.', true);
      return;
    }
    if (haversineMeters(locations.start.lat, locations.start.lng, locations.end.lat, locations.end.lng) < 30) {
      setNotice('출발지와 도착지가 너무 가까워요. 서로 다른 위치를 선택해 주세요.', true);
      return;
    }

    const waypoints = [locations.start];
    if (viaEnabled && locations.via && !(fromNavReroute && viaPassed)) waypoints.push(locations.via);
    waypoints.push(locations.end);

    const prefs = readPreferences();
    const crossingHash = customCrossings
      .map((c) => `${c.lat.toFixed(4)},${c.lng.toFixed(4)}:${c.hasSignal !== false ? 1 : 0}:${c.removed ? 1 : 0}`)
      .join(';');
    const cacheKey =
      waypoints.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join('|') +
      '::' +
      JSON.stringify(prefs) +
      '::' +
      crossingHash;

    const coordKey = waypoints.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join('|');
    const searchSeq = ++routeSearchSeq;

    const btn = $('searchBtn');
    btn.disabled = true;
    btn.firstElementChild.textContent = '기본 경로 우선 계산 중…';
    setNotice('선택한 기본 모드를 먼저 띄우고, 나머지 4가지 경로를 이어서 불러오고 있어요…');

    if (!fromNavReroute && !isNavigating) {
      $('routeLoadingPill').hidden = false;
      $('routeLoadingText').textContent = '기본 경로를 먼저 계산하고 있어요…';
      setSearchCardOpen(false);
      $('searchMiniBar').hidden = true;
      shellEl.classList.remove('has-mini-bar');
      requestAnimationFrame(() => {
        map.invalidateSize({ pan: false });
        map.fitBounds(
          L.latLngBounds(waypoints.map((w) => [w.lat, w.lng])),
          { paddingTopLeft: [28, 118], paddingBottomRight: [28, 86], maxZoom: 16 }
        );
      });
    }

    const applyRoutesToUi = (routes, { fitMap = false, rerouteNotify = false } = {}) => {
      currentRoutes = routes;
      if (!routes.some((r) => r.modeId === selectedModeId)) {
        selectedModeId = routes[0].modeId;
        syncSearchModePicker(selectedModeId);
      }
      $('routeLoadingPill').hidden = true;
      $('searchMiniBar').hidden = true;
      shellEl.classList.remove('has-mini-bar');
      $('routeCard').classList.add('is-hidden');
      $('resultCard').hidden = isNavigating;
      if (!isNavigating) setResultSheetCollapsed(false);
      shellEl.classList.toggle('has-result', !isNavigating);

      renderTabs();
      renderRouteDetails();
      renderSelectedRouteOnMap(fitMap);

      if (rerouteNotify) {
        $('navRerouteBtn').hidden = true;
        navLastRouteIdx = -1;
        if (isNavigating && getSelectedRoute()) {
          voiceNav.onReroute(getSelectedRoute());
        }
      }
    };

    try {
      let routes = routeCache.get(cacheKey);
      if (!routes) {
        const persisted = getPersistentRoutes(cacheKey);
        if (persisted?.exact) {
          routes = persisted.routes;
          routeCache.set(cacheKey, routes);
        }
      }

      if (routes) {
        applyRoutesToUi(routes, { fitMap: !fromNavReroute, rerouteNotify: fromNavReroute });
        setNotice('저장된 최근 경로를 즉시 불러왔어요. ☆ 즐겨찾기 버튼으로 저장할 수 있어요.');
      } else {
        let primaryRendered = false;
        routes = await computeAllRoutes(waypoints, prefs, customCrossings, {
          primaryModeId: selectedModeId,
          onPrimaryRoute: (partialRoutes) => {
            if (searchSeq !== routeSearchSeq) return;
            primaryRendered = true;
            applyRoutesToUi(partialRoutes, { fitMap: !fromNavReroute, rerouteNotify: fromNavReroute });
            setNotice('기본 경로를 먼저 표시했어요. 나머지 4가지 경로를 뒤에서 불러오는 중…');
          },
          onRoutesUpdated: (updatedRoutes) => {
            if (searchSeq !== routeSearchSeq) return;
            currentRoutes = updatedRoutes;
            if (!primaryRendered) {
              primaryRendered = true;
              applyRoutesToUi(updatedRoutes, { fitMap: !fromNavReroute, rerouteNotify: false });
              return;
            }
            renderTabs();
            renderRouteDetails();
          },
        });
        if (searchSeq !== routeSearchSeq) return;
        routeCache.set(cacheKey, routes);
        if (routeCache.size > 20) routeCache.delete(routeCache.keys().next().value);
        setPersistentRoutes(cacheKey, coordKey, routes);
        applyRoutesToUi(routes, { fitMap: !primaryRendered && !fromNavReroute, rerouteNotify: !primaryRendered && fromNavReroute });
        setNotice(
          routes.length >= 5
            ? '5가지 경로를 모두 불러왔어요. ☆ 즐겨찾기 버튼으로 저장할 수 있어요.'
            : `${routes.length}가지 경로를 불러왔어요. ☆ 즐겨찾기 버튼으로 저장할 수 있어요.`
        );
      }
    } catch (err) {
      if (searchSeq !== routeSearchSeq) return;
      const fallback = getPersistentRoutes(cacheKey, coordKey);
      if (fallback?.routes?.length) {
        applyRoutesToUi(fallback.routes, { fitMap: !fromNavReroute, rerouteNotify: fromNavReroute });
        setNotice('경로 서버 응답이 지연되어 최근 캐시 경로를 대신 표시했어요.');
      } else {
        $('routeLoadingPill').hidden = true;
        if (fromNavReroute || isNavigating) {
          $('navTurnIcon').textContent = '!';
          $('navTurnText').textContent = '경로 재설정에 실패했어요';
          $('navSubText').textContent = '잠시 후 다시 시도하거나 재탐색을 눌러주세요.';
          $('navRerouteBtn').hidden = false;
        } else {
          $('resultCard').hidden = true;
          shellEl.classList.remove('has-result', 'result-collapsed');
          setSearchCardOpen(true);
          setNotice(
            err.name === 'AbortError'
              ? '경로 계산 시간이 길어 중단했어요. 잠시 뒤 다시 시도해 주세요.'
              : '자전거 경로를 찾지 못했어요. 출발지·도착지 위치를 조금 옮겨 다시 시도해 주세요.',
            true
          );
        }
      }
    } finally {
      if (searchSeq === routeSearchSeq) {
        btn.disabled = false;
        btn.firstElementChild.textContent = '5가지 경로 비교 찾기';
      }
    }
  }

  $('searchBtn').addEventListener('click', () => runRouteSearch(false));
  $('hideSearchBtn')?.addEventListener('click', () => setSearchCardOpen(false));
  $('miniStartBtn')?.addEventListener('click', () => setSearchCardOpen(true, 'start'));
  $('miniEndBtn')?.addEventListener('click', () => setSearchCardOpen(true, 'end'));
  $('expandSearchBtn')?.addEventListener('click', () => setSearchCardOpen(true));
  $('miniRunSearchBtn')?.addEventListener('click', () => runRouteSearch(false));
  $('toggleResultSheetBtn')?.addEventListener('click', () => setResultSheetCollapsed(!resultSheetCollapsed));

  $('editRouteBtn').addEventListener('click', () => {
    setResultSheetCollapsed(false);
    $('resultCard').hidden = true;
    shellEl.classList.remove('has-result', 'result-collapsed');
    setSearchCardOpen(true, 'end');
    requestAnimationFrame(() => map.invalidateSize({ pan: false }));
  });

  $('clearBtn').addEventListener('click', () => {
    stopNavigation();
    routeLayerGroup.clearLayers();
    crowdedLayerGroup.clearLayers();
    signalLayerGroup.clearLayers();
    currentRoutes = [];
    setResultSheetCollapsed(false);
    $('resultCard').hidden = true;
    shellEl.classList.remove('has-result', 'result-collapsed');
    setSearchCardOpen(true);
    setNotice('출발지·도착지를 검색하거나 즐겨찾기에서 바로 선택하세요.');
  });

  $('recenterBtn').addEventListener('click', () => {
    if (isNavigating && lastGpsPos) {
      map.setView([lastGpsPos.lat, lastGpsPos.lng], navZoom);
      return;
    }
    const sel = getSelectedRoute();
    if (sel?.line?.length) {
      map.fitBounds(L.latLngBounds(sel.line), {
        paddingTopLeft: [28, 86],
        paddingBottomRight: [28, resultSheetCollapsed ? 140 : 250],
        maxZoom: 16
      });
    } else if (locations.start) {
      map.setView([locations.start.lat, locations.start.lng], 15);
    } else {
      map.setView(SEOUL, 13);
    }
  });

  map.on('click', async (e) => {
    if (isNavigating) return;

    if (isPickingPlaceOnMap) {
      isPickingPlaceOnMap = false;
      $('placePickBar').hidden = true;
      const coordLabel = `지도 선택 (${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)})`;
      draftPlaceCoords = { lat: e.latlng.lat, lng: e.latlng.lng, address: coordLabel };
      if ($('placeAddressInput')) $('placeAddressInput').value = coordLabel;
      if ($('placeNameInput') && !$('placeNameInput').value.trim()) {
        $('placeNameInput').value = selectedPlaceSlot === 'home' ? '집' : selectedPlaceSlot === 'work' ? '회사' : '내 장소';
      }
      openPlacesDialog({ preserveDraft: true });
      return;
    }

    // 횡단보도 직접 편집 모드일 때는 터치한 지점을 선택한 모드로 즉시 저장!
    if (isCrossingEditMode) {
      await applyCrossingOverride(e.latlng.lat, e.latlng.lng, pinMode, {
        recalc: Boolean(locations.start && locations.end)
      });
      return;
    }

    if (!$('resultCard').hidden) {
      if (!resultSheetCollapsed) {
        setResultSheetCollapsed(true);
      }
      return;
    }

    let which = activeField;
    if (!which) {
      if (!locations.start) which = 'start';
      else if (viaEnabled && !locations.via) which = 'via';
      else which = 'end';
    }

    setPoint(which, e.latlng, `지도 지정 (${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)})`);
    closeSuggestions();

    if (which === 'start') {
      activeField = viaEnabled && !locations.via ? 'via' : 'end';
      setNotice('지도에서 출발지를 지정했어요. 도착지도 입력하거나 지도를 터치해 주세요.');
    } else if (which === 'via') {
      activeField = 'end';
      setNotice('지도에서 경유지를 지정했어요. 도착지를 지정해 주세요.');
    } else {
      activeField = null;
      setNotice('도착지를 지정했어요. 아래 버튼을 눌러 5가지 경로를 비교해 보세요.');
    }
  });

  // ===== 실시간 자전거 주행 모드 (진행방향 위 회전 + GPS 정밀 추적) =====
  function ensureNavPuck(lat, lng, accuracy) {
    if (!navMarker) {
      navMarker = L.marker([lat, lng], {
        zIndexOffset: 1200,
        interactive: false,
        icon: L.divIcon({
          className: 'nav-puck-icon',
          iconSize: [44, 44],
          iconAnchor: [22, 22],
          html: `<div class="nav-puck">
            <span class="nav-puck-pulse"></span>
            <span class="nav-puck-rotor">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 2.5L4.5 20.5L12 16.5L19.5 20.5L12 2.5Z"/>
              </svg>
            </span>
          </div>`
        })
      }).addTo(map);
    } else {
      navMarker.setLatLng([lat, lng]);
    }

    if (Number.isFinite(accuracy) && accuracy < 120) {
      if (!navAccuracyCircle) {
        navAccuracyCircle = L.circle([lat, lng], {
          radius: accuracy,
          color: '#3b82f6',
          weight: 1,
          fillColor: '#3b82f6',
          fillOpacity: 0.14
        }).addTo(map);
      } else {
        navAccuracyCircle.setLatLng([lat, lng]).setRadius(accuracy);
      }
    }
  }

  function handleDeviceOrientation(e) {
    if (!isNavigating) return;
    let compassDeg = null;
    if (Number.isFinite(e.webkitCompassHeading)) {
      compassDeg = e.webkitCompassHeading;
    } else if ((e.type === 'deviceorientationabsolute' || e.absolute === true) && Number.isFinite(e.alpha)) {
      const screenAngle = Number(window.screen?.orientation?.angle ?? window.orientation ?? 0) || 0;
      compassDeg = (360 - e.alpha + screenAngle + 360) % 360;
    }
    if (!Number.isFinite(compassDeg)) return;
    const res = headingTracker.updateCompass(compassDeg);
    if (res.updated && navHeadingUp) {
      applyMapRotation(res.headingDeg, res.continuousDeg);
    }
  }

  function attachCompassListener() {
    if (compassEventName || typeof window === 'undefined') return;
    if ('ondeviceorientationabsolute' in window) {
      compassEventName = 'deviceorientationabsolute';
      window.addEventListener('deviceorientationabsolute', handleDeviceOrientation, { passive: true });
    } else if ('DeviceOrientationEvent' in window) {
      compassEventName = 'deviceorientation';
      window.addEventListener('deviceorientation', handleDeviceOrientation, { passive: true });
    }
  }

  function detachCompassListener() {
    if (!compassEventName || typeof window === 'undefined') return;
    window.removeEventListener(compassEventName, handleDeviceOrientation);
    compassEventName = null;
  }

  function updateNavigationProgress(lat, lng, speedMs, accuracy, gpsHeading) {
    const now = Date.now();
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

    // 최근 10초 내 양호한 GPS 픽스(<=40m)가 있는데 오차 >150m 저정밀 스파이크가 오면 무시
    if (
      Number.isFinite(accuracy) &&
      accuracy > 150 &&
      lastGoodGpsFix &&
      now - lastGoodGpsFix.at < 10000
    ) {
      return;
    }
    if (!Number.isFinite(accuracy) || accuracy <= 40) {
      lastGoodGpsFix = { lat, lng, accuracy, at: now };
    }

    lastGpsFixAt = now;
    lastGpsPos = { lat, lng, speed: speedMs, accuracy, heading: gpsHeading, updatedAt: now };

    const kmh = Number.isFinite(speedMs) && speedMs >= 0 ? Math.round(speedMs * 3.6) : 0;
    $('navSpeed').textContent = String(kmh);

    const route = getSelectedRoute();
    if (!route?.line?.length) {
      ensureNavPuck(lat, lng, accuracy);
      const hState = headingTracker.updateGps({ lat, lng, speedMs, gpsHeading, accuracy, now });
      applyMapRotation(hState.headingDeg, hState.continuousDeg);
      if (navAutoFollow) {
        map.setView([lat, lng], navZoom, { animate: true, duration: 0.45 });
      }
      return;
    }

    const proj = projectPointOnRoute(lat, lng, route.line, navLastRouteIdx);
    const bestIdx = proj.bestIdx;
    const bestDist = proj.bestDist;
    const remainM = proj.remainM;
    navLastRouteIdx = proj.segIdx;

    const onRouteSnap = bestDist <= 22;
    const displayLat = onRouteSnap ? proj.snappedLat : lat;
    const displayLng = onRouteSnap ? proj.snappedLng : lng;

    ensureNavPuck(displayLat, displayLng, accuracy);

    const hState = headingTracker.updateGps({
      lat,
      lng,
      speedMs,
      gpsHeading,
      accuracy,
      routeBearing: proj.routeBearing,
      bestDist,
      now
    });
    applyMapRotation(hState.headingDeg, hState.continuousDeg);

    if (navAutoFollow) {
      map.setView([displayLat, displayLng], navZoom, { animate: true, duration: 0.45 });
    }

    if (viaEnabled && locations.via && !viaPassed) {
      if (haversineMeters(lat, lng, locations.via.lat, locations.via.lng) <= 55) {
        viaPassed = true;
      }
    }

    if (isRerouting) {
      return;
    }

    $('navRemain').textContent = formatShortDistance(remainM);

    if (remainM < 30) {
      offRouteSince = 0;
      $('navTurnIcon').textContent = '🏁';
      $('navTurnText').textContent = '목적지 부근에 도착했어요!';
      $('navSubText').textContent = '안전하게 주행을 마무리하세요.';
      $('navRerouteBtn').hidden = true;
      voiceNav.onProgress({ bestIdx, bestDist, remainM, nextStep: null, distToTurn: 0, route });
      return;
    }

    const offRouteThreshold = Math.max(45, Number.isFinite(accuracy) ? accuracy + 15 : 45);
    if (bestDist > offRouteThreshold) {
      if (!offRouteSince) offRouteSince = now;
      const offMs = now - offRouteSince;
      $('navTurnIcon').textContent = '!';
      $('navTurnText').textContent = '경로를 벗어났어요';
      if (offMs >= 3500 && now - lastAutoRerouteAt >= 12000) {
        triggerNavReroute(false);
        return;
      }
      $('navSubText').textContent = `경로에서 약 ${Math.round(bestDist)}m 이탈 · 곧 자동 재탐색합니다`;
      $('navRerouteBtn').hidden = false;
      voiceNav.onProgress({ bestIdx, bestDist, remainM, nextStep: null, distToTurn: 0, route, isOffRoute: true, isRerouting });
      return;
    }

    offRouteSince = 0;
    $('navRerouteBtn').hidden = true;

    const nextStep = (route.steps || []).find((s) => s.index > bestIdx);
    let distToTurn = 0;
    const voiceBadge = voiceNav.isEnabled() ? '🔊 음성' : '🔇 음소거';
    if (nextStep) {
      distToTurn = haversineMeters(displayLat, displayLng, route.line[Math.min(bestIdx + 1, nextStep.index)][0], route.line[Math.min(bestIdx + 1, nextStep.index)][1]);
      for (let i = Math.min(bestIdx + 1, nextStep.index); i < nextStep.index && i < route.line.length - 1; i++) {
        distToTurn += haversineMeters(route.line[i][0], route.line[i][1], route.line[i + 1][0], route.line[i + 1][1]);
      }
      $('navTurnIcon').textContent = nextStep.icon;
      $('navTurnText').textContent = `${formatShortDistance(distToTurn)} 앞 ${nextStep.direction}`;
      $('navSubText').textContent = `${route.shortLabel} 경로 안내 중 · ${voiceBadge}`;
    } else {
      $('navTurnIcon').textContent = '↑';
      $('navTurnText').textContent = `목적지까지 직진 (${formatShortDistance(remainM)})`;
      $('navSubText').textContent = `${route.shortLabel} 경로 안내 중 · ${voiceBadge}`;
    }

    voiceNav.onProgress({
      bestIdx,
      bestDist,
      remainM,
      nextStep: nextStep || null,
      distToTurn,
      route
    });
  }

  async function startGpsWatchStream() {
    if (!isNavigating) return;
    if (navWatchId !== null) {
      if (Capacitor.isNativePlatform()) {
        Geolocation.clearWatch({ id: navWatchId }).catch(() => {});
      } else if (navigator.geolocation) {
        navigator.geolocation.clearWatch(navWatchId);
      }
      navWatchId = null;
    }

    const streamStartedAt = Date.now();
    const onPos = (coords) => {
      if (!isNavigating) return;
      updateNavigationProgress(
        coords.latitude,
        coords.longitude,
        coords.speed,
        coords.accuracy,
        coords.heading
      );
    };
    const onErr = () => {
      if (!isNavigating) return;
      $('navSubText').textContent = 'GPS 신호를 기다리는 중입니다…';
    };

    try {
      if (Capacitor.isNativePlatform()) {
        const perm = await Geolocation.checkPermissions();
        if (perm.location !== 'granted' && perm.coarseLocation !== 'granted') {
          await Geolocation.requestPermissions();
        }
        // 빠른 초기 위치 1회 획득 (고정밀 픽스가 아직 안 왔을 때만 반영)
        Geolocation.getCurrentPosition({ enableHighAccuracy: false, maximumAge: 15000, timeout: 4000 })
          .then((pos) => {
            if (isNavigating && lastGpsFixAt < streamStartedAt && pos?.coords) onPos(pos.coords);
          })
          .catch(() => {});
        navWatchId = await Geolocation.watchPosition(
          { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 },
          (position, err) => {
            if (err || !position) onErr();
            else onPos(position.coords);
          }
        );
      } else if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            if (isNavigating && lastGpsFixAt < streamStartedAt && pos?.coords) onPos(pos.coords);
          },
          () => {},
          { enableHighAccuracy: false, maximumAge: 15000, timeout: 4000 }
        );
        navWatchId = navigator.geolocation.watchPosition(
          (pos) => onPos(pos.coords),
          onErr,
          { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
        );
      } else {
        $('navSubText').textContent = '이 기기에서는 실시간 GPS를 지원하지 않아요.';
      }
    } catch {
      onErr();
    }
  }

  async function triggerNavReroute(manual = false) {
    if (!isNavigating || !lastGpsPos || isRerouting) return;
    isRerouting = true;
    lastAutoRerouteAt = Date.now();
    offRouteSince = 0;

    $('navTurnIcon').textContent = '↻';
    $('navTurnText').textContent = '새 경로를 찾고 있어요…';
    $('navSubText').textContent = '현재 위치 기준으로 경로를 재설정하는 중';
    $('navRerouteBtn').hidden = true;
    if (!manual) voiceNav.onReroutingStart();

    try {
      setPoint('start', lastGpsPos, '현재 위치');
      await runRouteSearch(true);
    } finally {
      isRerouting = false;
    }
  }

  async function startNavigation() {
    const route = getSelectedRoute();
    if (!route) return;
    isNavigating = true;
    navHeadingUp = true;
    navAutoFollow = true;
    navZoom = 18;
    navLastRouteIdx = -1;
    offRouteSince = 0;
    isRerouting = false;
    lastAutoRerouteAt = 0;
    viaPassed = false;
    lastGoodGpsFix = null;
    lastGpsFixAt = 0;

    $('topbar').hidden = true;
    $('resultCard').hidden = true;
    $('routeCard').classList.add('is-hidden');
    $('searchMiniBar').hidden = true;
    $('routeLoadingPill').hidden = true;
    $('navBanner').hidden = false;
    $('navControls').hidden = false;
    shellEl.classList.add('is-navigating');
    shellEl.classList.remove('has-result', 'result-collapsed', 'has-mini-bar');

    $('navRerouteBtn').hidden = true;
    $('navSpeed').textContent = '0';
    $('navRemain').textContent = formatShortDistance(route.distanceM);
    const firstStep = route.steps?.[0];
    if (firstStep) {
      $('navTurnIcon').textContent = firstStep.icon;
      $('navTurnText').textContent = `${formatShortDistance(firstStep.distanceFromStart)} 앞 ${firstStep.direction}`;
    } else {
      $('navTurnIcon').textContent = '↑';
      $('navTurnText').textContent = `목적지까지 직진 (${formatShortDistance(route.distanceM)})`;
    }
    $('navSubText').textContent = `${route.shortLabel} 경로 · ${voiceNav.isEnabled() ? '🔊 음성 안내 중' : '🔇 음소거'}`;
    syncVoiceButton();
    syncHeadingModeButton();

    // 경로 출발 전방 방위각으로 지도 회전 초기 정렬
    const startProj = route.line?.length
      ? projectPointOnRoute(route.line[0][0], route.line[0][1], route.line, 0)
      : null;
    const initialBearing = startProj
      ? startProj.routeBearing
      : (route.line?.length >= 2 ? bearingDeg(route.line[0][0], route.line[0][1], route.line[1][0], route.line[1][1]) : 0);
    headingTracker.reset(initialBearing);

    // 모바일 브라우저·WebView 제스처 컨텍스트 안에서 즉시 시작 안내 발화 & 나침반 권한 요청
    const destLabel = locations.end?.label || fields.end?.value || '';
    voiceNav.start(route, destLabel);
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      DeviceOrientationEvent.requestPermission()
        .then((res) => {
          if (res === 'granted' && isNavigating) attachCompassListener();
        })
        .catch(() => {});
    } else {
      attachCompassListener();
    }

    applyNavMapLayout();
    const hasRecentFix = lastGpsPos && Date.now() - (lastGpsPos.updatedAt || 0) < 120000;
    if (hasRecentFix) {
      ensureNavPuck(lastGpsPos.lat, lastGpsPos.lng, lastGpsPos.accuracy);
      map.setView([lastGpsPos.lat, lastGpsPos.lng], navZoom, { animate: false });
      applyMapRotation(initialBearing, initialBearing);
    } else if (route.line?.length) {
      ensureNavPuck(route.line[0][0], route.line[0][1], null);
      map.setView([route.line[0][0], route.line[0][1]], navZoom, { animate: false });
      applyMapRotation(initialBearing, initialBearing);
    }

    if (navWatchdogTimer) clearInterval(navWatchdogTimer);
    navWatchdogTimer = setInterval(() => {
      if (!isNavigating) return;
      if (Date.now() - lastGpsFixAt >= 14000) {
        $('navSubText').textContent = 'GPS 신호 재연결 중…';
        startGpsWatchStream();
      }
    }, 10000);

    try {
      if ('wakeLock' in navigator) {
        wakeLockSentinel = await navigator.wakeLock.request('screen');
      }
    } catch {
      // 무시
    }

    await startGpsWatchStream();
  }

  function stopNavigation() {
    if (!isNavigating) return;
    isNavigating = false;
    offRouteSince = 0;
    isRerouting = false;
    viaPassed = false;
    navHeadingUp = false;
    navAutoFollow = false;
    voiceNav.stop();
    detachCompassListener();

    if (navWatchdogTimer) {
      clearInterval(navWatchdogTimer);
      navWatchdogTimer = null;
    }

    if (navWatchId !== null) {
      if (Capacitor.isNativePlatform()) {
        Geolocation.clearWatch({ id: navWatchId }).catch(() => {});
      } else if (navigator.geolocation) {
        navigator.geolocation.clearWatch(navWatchId);
      }
      navWatchId = null;
    }

    if (wakeLockSentinel) {
      wakeLockSentinel.release().catch(() => {});
      wakeLockSentinel = null;
    }

    if (navMarker) {
      navMarker.remove();
      navMarker = null;
    }
    if (navAccuracyCircle) {
      navAccuracyCircle.remove();
      navAccuracyCircle = null;
    }

    $('navBanner').hidden = true;
    $('navControls').hidden = true;
    $('topbar').hidden = false;
    shellEl.classList.remove('is-navigating');
    applyNavMapLayout();

    if (currentRoutes.length) {
      setResultSheetCollapsed(false);
      $('resultCard').hidden = false;
      shellEl.classList.add('has-result');
    } else {
      syncSearchMiniBar();
      const cardHidden = $('routeCard').classList.contains('is-hidden');
      $('searchMiniBar').hidden = !cardHidden;
      shellEl.classList.toggle('has-mini-bar', cardHidden);
    }
  }

  $('startNavBtn').addEventListener('click', startNavigation);
  $('stopNavBtn').addEventListener('click', stopNavigation);
  $('navHeadingModeBtn')?.addEventListener('click', () => {
    if (!isNavigating) return;
    navHeadingUp = !navHeadingUp;
    if (navHeadingUp) navAutoFollow = true;
    syncHeadingModeButton();
    applyNavMapLayout();
    const st = headingTracker.getState();
    applyMapRotation(st.headingDeg, st.continuousDeg);
    if (navAutoFollow && lastGpsPos) {
      map.setView([lastGpsPos.lat, lastGpsPos.lng], navZoom, { animate: true });
    }
  });
  $('navZoomInBtn')?.addEventListener('click', () => {
    if (!isNavigating) return;
    navZoom = Math.min(19, navZoom + 1);
    map.setZoom(navZoom);
  });
  $('navZoomOutBtn')?.addEventListener('click', () => {
    if (!isNavigating) return;
    navZoom = Math.max(15, navZoom - 1);
    map.setZoom(navZoom);
  });
  $('navCenterBtn')?.addEventListener('click', async () => {
    if (!isNavigating) return;
    navAutoFollow = true;
    if (!navHeadingUp) {
      navHeadingUp = true;
      syncHeadingModeButton();
      applyNavMapLayout();
    }
    const route = getSelectedRoute();
    const pt = lastGpsPos || (route?.line?.[0] ? { lat: route.line[0][0], lng: route.line[0][1] } : null);
    if (pt) {
      map.setView([pt.lat, pt.lng], navZoom, { animate: true });
    }
    if (!lastGpsPos || Date.now() - (lastGpsPos.updatedAt || 0) > 6000) {
      try {
        const fresh = await getBestCurrentCoords();
        if (isNavigating) {
          updateNavigationProgress(fresh.lat, fresh.lng, fresh.speed, fresh.accuracy, fresh.heading);
        }
      } catch {
        // 무시
      }
    }
  });
  $('navVoiceBtn')?.addEventListener('click', () => {
    voiceNav.setEnabled(!voiceNav.isEnabled());
    syncVoiceButton();
    if (isNavigating) {
      const sub = $('navSubText');
      if (sub && sub.textContent.includes('·')) {
        const base = sub.textContent.split('·')[0].trim();
        sub.textContent = `${base} · ${voiceNav.isEnabled() ? '🔊 음성' : '🔇 음소거'}`;
      }
    }
  });
  $('navTurnArea')?.addEventListener('click', () => {
    voiceNav.repeatCurrent($('navTurnText')?.textContent);
  });
  $('navTurnArea')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      voiceNav.repeatCurrent($('navTurnText')?.textContent);
    }
  });
  $('navRerouteBtn').addEventListener('click', () => {
    triggerNavReroute(true);
  });
})();
