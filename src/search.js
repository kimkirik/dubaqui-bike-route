// 한국어 최적화 무료 장소·주소 검색 (Nominatim + Photon + ArcGIS KOR 3중 하이브리드 & 한국어 상호명 정규화)
import { haversineMeters } from './routing.js';

const KOREA_BBOX = '124.5,33.0,131.9,38.7';

function formatPhotonItem(feature) {
  const [lng, lat] = feature?.geometry?.coordinates || [];
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const p = feature.properties || {};
  const main = p.name || p.street || p.locality || p.city || '선택한 위치';
  const parts = [p.city, p.district, p.locality, p.street, p.housenumber].filter(Boolean);
  const sub = [...new Set(parts)].join(' ');
  return {
    name: main,
    sub: sub && sub !== main ? sub : [p.state, p.country].filter(Boolean).join(' · '),
    lat,
    lng,
    source: 'photon'
  };
}

function formatNominatimItem(item) {
  const lat = Number(item?.lat);
  const lng = Number(item?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const display = String(item.display_name || '');
  const tokens = display.split(',').map((s) => s.trim()).filter(Boolean);
  const name = item.name || tokens[0] || '선택한 위치';
  const subParts = tokens
    .filter((t) => t !== name && t !== '대한민국' && t !== 'South Korea' && !/^\d{5}$/.test(t))
    .slice(0, 4);
  return {
    name,
    sub: subParts.reverse().join(' ') || display,
    lat,
    lng,
    source: 'nominatim'
  };
}

function formatArcgisItem(cand) {
  const lat = Number(cand?.location?.y);
  const lng = Number(cand?.location?.x);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const addr = String(cand.address || '').trim();
  if (!addr) return null;
  const attrs = cand.attributes || {};
  const placeName = String(attrs.PlaceName || '').trim();
  const main = placeName || addr;
  const subParts = [attrs.Region, attrs.Subregion, attrs.City, attrs.District, attrs.StAddr]
    .map((s) => String(s || '').trim())
    .filter((s) => s && s !== main);
  const sub = [...new Set(subParts)].join(' ') || addr;
  return {
    name: main,
    sub: sub !== main ? sub : '대한민국 도로명·장소',
    lat,
    lng,
    score: Number(cand.score) || 0,
    source: 'arcgis'
  };
}

async function searchNominatim(query, signal, biasCenter) {
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('countrycodes', 'kr');
  url.searchParams.set('accept-language', 'ko');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('limit', '6');
  if (Number.isFinite(biasCenter?.lat) && Number.isFinite(biasCenter?.lng)) {
    const d = 0.25;
    url.searchParams.set(
      'viewbox',
      `${(biasCenter.lng - d).toFixed(4)},${(biasCenter.lat + d).toFixed(4)},${(biasCenter.lng + d).toFixed(4)},${(biasCenter.lat - d).toFixed(4)}`
    );
  }

  const res = await fetch(url, {
    signal,
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const rows = await res.json();
  return (Array.isArray(rows) ? rows : []).map(formatNominatimItem).filter(Boolean);
}

async function searchPhoton(query, signal, biasCenter) {
  const url = new URL('https://photon.komoot.io/api/');
  url.searchParams.set('q', query);
  url.searchParams.set('limit', '6');
  url.searchParams.set('bbox', KOREA_BBOX);
  if (Number.isFinite(biasCenter?.lat) && Number.isFinite(biasCenter?.lng)) {
    url.searchParams.set('lat', biasCenter.lat.toFixed(5));
    url.searchParams.set('lon', biasCenter.lng.toFixed(5));
  }

  const res = await fetch(url, {
    signal,
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const data = await res.json();
  return (data.features || []).map(formatPhotonItem).filter(Boolean);
}

async function searchArcgisKorea(query, signal, biasCenter) {
  const url = new URL('https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates');
  url.searchParams.set('SingleLine', query);
  url.searchParams.set('countryCode', 'KOR');
  url.searchParams.set('langCode', 'KO');
  url.searchParams.set('outFields', 'PlaceName,Region,Subregion,City,District,StAddr');
  url.searchParams.set('maxLocations', '6');
  url.searchParams.set('f', 'json');
  if (Number.isFinite(biasCenter?.lat) && Number.isFinite(biasCenter?.lng)) {
    url.searchParams.set('location', `${biasCenter.lng.toFixed(5)},${biasCenter.lat.toFixed(5)}`);
  }

  const res = await fetch(url, {
    signal,
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const data = await res.json();
  return (data.candidates || [])
    .filter((c) => (Number(c?.score) || 0) >= 65)
    .map(formatArcgisItem)
    .filter(Boolean);
}

/**
 * 한국어 지점명/상호명('CU 아산시청점' -> 'CU 아산시청' / 'CU 아산') 및 아파트명 정규화.
 */
export function buildKoreanFallbackQueries(query) {
  const variants = [];
  const trimmed = String(query || '').trim();
  if (!trimmed) return variants;

  // 'OOO점', 'OOO본점', 'OOO지점', 'OOO역점' 지점 접미사 제거
  const noBranch = trimmed
    .replace(/\s*([가-힣A-Za-z0-9]+)(?:본점|지점|직영점|역점|점)$/u, (m, stem) =>
      stem.length >= 2 ? ` ${stem}` : ''
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (noBranch && noBranch !== trimmed && noBranch.length >= 2) {
    variants.push(noBranch);
  }

  // 'CU 아산시청'처럼 상호 + 세부지명일 때 'CU 아산'으로 한 단계 축약
  const tokens = (noBranch || trimmed).split(/\s+/).filter(Boolean);
  if (tokens.length >= 2 && tokens[1].length >= 3) {
    const shortLoc = `${tokens[0]} ${tokens[1].slice(0, 2)}`;
    if (!variants.includes(shortLoc) && shortLoc !== trimmed) {
      variants.push(shortLoc);
    }
  }

  // '모종주공'처럼 '아파트'가 생략된 경우 '아파트' 보강
  if (!/아파트$/u.test(trimmed) && /(주공|현대|삼성|래미안|푸르지오|자이|아이파크|힐스테이트|e편한세상|더샵|롯데캐슬)/u.test(trimmed)) {
    variants.push(`${trimmed}아파트`);
  }

  return variants.slice(0, 2);
}

function dedupeAndRankResults(items, biasCenter) {
  const deduped = [];
  for (const item of items) {
    const dup = deduped.some(
      (existing) =>
        existing.name === item.name && haversineMeters(existing.lat, existing.lng, item.lat, item.lng) < 130
    );
    if (!dup) deduped.push(item);
  }

  if (Number.isFinite(biasCenter?.lat) && Number.isFinite(biasCenter?.lng)) {
    deduped.sort((a, b) => {
      const da = haversineMeters(biasCenter.lat, biasCenter.lng, a.lat, a.lng);
      const db = haversineMeters(biasCenter.lat, biasCenter.lng, b.lat, b.lng);
      const nearBonusA = da < 15000 ? 1 : 0;
      const nearBonusB = db < 15000 ? 1 : 0;
      if (nearBonusA !== nearBonusB) return nearBonusB - nearBonusA;
      return 0;
    });
  }

  return deduped.slice(0, 7);
}

export async function searchKoreanPlaces(query, signal, biasCenter = null) {
  const trimmed = String(query || '').trim();
  if (trimmed.length < 2) return [];

  const [nomRes, phoRes, arcRes] = await Promise.allSettled([
    searchNominatim(trimmed, signal, biasCenter),
    searchPhoton(trimmed, signal, biasCenter),
    searchArcgisKorea(trimmed, signal, biasCenter)
  ]);

  const combined = [];
  if (arcRes.status === 'fulfilled') combined.push(...arcRes.value);
  if (nomRes.status === 'fulfilled') combined.push(...nomRes.value);
  if (phoRes.status === 'fulfilled') combined.push(...phoRes.value);

  // 결과가 부족하면 지점명 제거 / 아파트명 보강 등 한국어 폴백 쿼리 추가 조회
  if (combined.length < 2) {
    const fallbacks = buildKoreanFallbackQueries(trimmed);
    for (const fb of fallbacks) {
      if (signal?.aborted) break;
      const [fbPho, fbArc] = await Promise.allSettled([
        searchPhoton(fb, signal, biasCenter),
        searchArcgisKorea(fb, signal, biasCenter)
      ]);
      if (fbArc.status === 'fulfilled') combined.push(...fbArc.value);
      if (fbPho.status === 'fulfilled') combined.push(...fbPho.value);
      if (combined.length >= 4) break;
    }
  }

  if (
    !combined.length &&
    nomRes.status === 'rejected' &&
    phoRes.status === 'rejected' &&
    arcRes.status === 'rejected'
  ) {
    throw nomRes.reason || phoRes.reason || arcRes.reason;
  }

  return dedupeAndRankResults(combined, biasCenter);
}
