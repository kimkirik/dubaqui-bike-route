// 두바퀴 2.5 — 경로 즐겨찾기 + 직접 등록한 횡단보도 핀 & 구글 클라우드 동기화 모듈
// 로컬 저장소(localStorage) + Cloudflare D1 클라우드 백엔드(https://kirik-apps.pages.dev/api/dubaqui/favorites)

const CLOUD_API_URL = 'https://kirik-apps.pages.dev/api/dubaqui/favorites';
const LOCAL_FAVS_KEY = 'dubaqui_favorites_v2_3';
const LOCAL_CROSSINGS_KEY = 'dubaqui_custom_crossings_v2_5';
const LOCAL_PLACES_KEY = 'dubaqui_saved_places_v4_0';
const LOCAL_USER_KEY = 'dubaqui_google_user_v2_3';
const LOCAL_GIS_CLIENT_ID_KEY = 'dubaqui_google_client_id';

export function loadLocalFavorites() {
  try {
    const raw = localStorage.getItem(LOCAL_FAVS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveLocalFavorites(list) {
  try {
    localStorage.setItem(LOCAL_FAVS_KEY, JSON.stringify(list));
  } catch {
    // 무시
  }
}

export function loadLocalCrossings() {
  try {
    const raw = localStorage.getItem(LOCAL_CROSSINGS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveLocalCrossings(list) {
  try {
    localStorage.setItem(LOCAL_CROSSINGS_KEY, JSON.stringify(list));
  } catch {
    // 무시
  }
}

function normalizePlaceSlot(slot) {
  return slot === 'home' || slot === 'work' ? slot : 'custom';
}

export function sortSavedPlaces(list) {
  if (!Array.isArray(list)) return [];
  const order = { home: 0, work: 1, custom: 2 };
  return [...list]
    .filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
    .sort((a, b) => {
      const sa = order[normalizePlaceSlot(a.slot)] ?? 2;
      const sb = order[normalizePlaceSlot(b.slot)] ?? 2;
      if (sa !== sb) return sa - sb;
      return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
    });
}

export function loadLocalPlaces() {
  try {
    const raw = localStorage.getItem(LOCAL_PLACES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return sortSavedPlaces(parsed);
  } catch {
    return [];
  }
}

export function saveLocalPlaces(list) {
  const sorted = sortSavedPlaces(list);
  try {
    localStorage.setItem(LOCAL_PLACES_KEY, JSON.stringify(sorted));
  } catch {
    // 무시
  }
  return sorted;
}

export function upsertSavedPlace(list, place) {
  if (!place || !Number.isFinite(Number(place.lat)) || !Number.isFinite(Number(place.lng))) {
    return sortSavedPlaces(list);
  }
  const slot = normalizePlaceSlot(place.slot);
  const icon = String(place.icon || (slot === 'home' ? '🏠' : slot === 'work' ? '🏢' : '📍')).trim() || '📍';
  const name = String(place.name || (slot === 'home' ? '집' : slot === 'work' ? '회사' : '내 장소')).trim().slice(0, 24);
  const address = String(place.address || name).trim().slice(0, 120);
  const id = String(
    place.id ||
      (slot === 'home' || slot === 'work'
        ? `place_${slot}`
        : `place_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)
  );
  const entry = {
    id,
    slot,
    icon,
    name,
    address,
    lat: Number(place.lat),
    lng: Number(place.lng),
    createdAt: Number(place.createdAt) || Date.now()
  };

  const filtered = (Array.isArray(list) ? list : []).filter((p) => {
    if (!p) return false;
    if (slot === 'home' || slot === 'work') return normalizePlaceSlot(p.slot) !== slot && p.id !== id;
    return p.id !== id;
  });
  return sortSavedPlaces([...filtered, entry]);
}

export function removeSavedPlace(list, id) {
  return sortSavedPlaces((Array.isArray(list) ? list : []).filter((p) => p && p.id !== id));
}

export function loadGoogleUser() {
  try {
    const raw = localStorage.getItem(LOCAL_USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveGoogleUser(user) {
  try {
    if (!user) localStorage.removeItem(LOCAL_USER_KEY);
    else localStorage.setItem(LOCAL_USER_KEY, JSON.stringify(user));
  } catch {
    // 무시
  }
}

export function getSavedGoogleClientId() {
  try {
    return localStorage.getItem(LOCAL_GIS_CLIENT_ID_KEY) || '';
  } catch {
    return '';
  }
}

export function setSavedGoogleClientId(clientId) {
  try {
    if (!clientId) localStorage.removeItem(LOCAL_GIS_CLIENT_ID_KEY);
    else localStorage.setItem(LOCAL_GIS_CLIENT_ID_KEY, clientId.trim());
  } catch {
    // 무시
  }
}

export function makeRouteSignature(start, via, end, modeId) {
  if (!start || !end) return '';
  const s = `${Number(start.lat).toFixed(4)},${Number(start.lng).toFixed(4)}`;
  const v = via && Number.isFinite(Number(via.lat)) ? `${Number(via.lat).toFixed(4)},${Number(via.lng).toFixed(4)}` : '';
  const e = `${Number(end.lat).toFixed(4)},${Number(end.lng).toFixed(4)}`;
  return `${s}|${v}|${e}:${modeId || 'smart'}`;
}

export function findMatchingFavorite(favorites, start, via, end, modeId) {
  const sig = makeRouteSignature(start, via, end, modeId);
  if (!sig) return null;
  return favorites.find((item) => makeRouteSignature(item.start, item.via, item.end, item.modeId) === sig) || null;
}

async function callCloudApi(payload) {
  const res = await fetch(CLOUD_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `CLOUD_HTTP_${res.status}`);
  }
  return data;
}

/**
 * 구글 계정으로 로그인 후 클라우드 즐겨찾기 + 직접 등록한 횡단보도 핀 + 저장한 내 장소를 함께 병합
 */
export async function loginAndSyncGoogle({ email, pin = 'kirik', idToken = null }) {
  const localFavs = loadLocalFavorites();
  const localCrossings = loadLocalCrossings();
  const localPlaces = loadLocalPlaces();
  const action =
    localFavs.length > 0 || localCrossings.length > 0 || localPlaces.length > 0 ? 'merge' : 'load';
  const data = await callCloudApi({
    action,
    email,
    pin: pin || 'kirik',
    idToken,
    favorites: localFavs,
    customCrossings: localCrossings,
    savedPlaces: localPlaces
  });

  const user = {
    email: data.email,
    name: data.email.split('@')[0],
    pin: pin || 'kirik',
    idToken: idToken || null,
    lastSyncAt: data.updatedAt || Date.now()
  };
  saveGoogleUser(user);

  const mergedFavs = Array.isArray(data.favorites) ? data.favorites : localFavs;
  const mergedCrossings = Array.isArray(data.customCrossings) ? data.customCrossings : localCrossings;
  const mergedPlaces = Array.isArray(data.savedPlaces) ? sortSavedPlaces(data.savedPlaces) : localPlaces;
  saveLocalFavorites(mergedFavs);
  saveLocalCrossings(mergedCrossings);
  saveLocalPlaces(mergedPlaces);
  return { user, favorites: mergedFavs, customCrossings: mergedCrossings, savedPlaces: mergedPlaces };
}

/**
 * 클라우드에서 최신 즐겨찾기 + 직접 등록한 횡단보도 핀 + 내 장소 불러오기 (Pull)
 */
export async function pullCloudFavorites() {
  const user = loadGoogleUser();
  if (!user?.email) throw new Error('NOT_LOGGED_IN');

  const data = await callCloudApi({
    action: 'load',
    email: user.email,
    pin: user.pin || 'kirik',
    idToken: user.idToken || null
  });

  const favs = Array.isArray(data.favorites) ? data.favorites : [];
  const crossings = Array.isArray(data.customCrossings) ? data.customCrossings : [];
  const places = Array.isArray(data.savedPlaces) ? sortSavedPlaces(data.savedPlaces) : loadLocalPlaces();
  saveLocalFavorites(favs);
  saveLocalCrossings(crossings);
  saveLocalPlaces(places);
  user.lastSyncAt = data.updatedAt || Date.now();
  saveGoogleUser(user);
  return { favorites: favs, customCrossings: crossings, savedPlaces: places };
}

/**
 * 현재 로컬 즐겨찾기 + 직접 등록한 횡단보도 핀 + 저장한 내 장소를 클라우드에 저장 (Push)
 */
export async function pushCloudFavorites(favorites, customCrossings = null, savedPlaces = null) {
  saveLocalFavorites(favorites);
  const crossingsToSave = Array.isArray(customCrossings) ? customCrossings : loadLocalCrossings();
  saveLocalCrossings(crossingsToSave);
  const placesToSave = Array.isArray(savedPlaces) ? sortSavedPlaces(savedPlaces) : loadLocalPlaces();
  saveLocalPlaces(placesToSave);

  const user = loadGoogleUser();
  if (!user?.email) return { synced: false };

  const data = await callCloudApi({
    action: 'save',
    email: user.email,
    pin: user.pin || 'kirik',
    idToken: user.idToken || null,
    favorites,
    customCrossings: crossingsToSave,
    savedPlaces: placesToSave
  });

  user.lastSyncAt = data.updatedAt || Date.now();
  saveGoogleUser(user);
  return {
    synced: true,
    favorites: data.favorites || favorites,
    customCrossings: data.customCrossings || crossingsToSave,
    savedPlaces: Array.isArray(data.savedPlaces) ? sortSavedPlaces(data.savedPlaces) : placesToSave
  };
}
