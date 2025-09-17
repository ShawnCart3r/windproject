// main.ts — self-contained. Load Leaflet (CSS+JS) from CDN BEFORE this script.
// No external TS typings required.
declare const L: any;

type HourAgo = number;

interface BalloonPoint {
  lat: number;
  lon: number;
  t: number | string | null;
  hourAgo: HourAgo;
}

type TrackMap = Map<string, BalloonPoint[]>;
type MarkerMap = Map<string, any>;
type PolylineMap = Map<string, any>;
type UnknownJSON = unknown;
type RawRow = any; // can be object OR array

// ---------- DOM ----------
const statusEl = document.getElementById('status') as HTMLSpanElement;
const labelHour = document.getElementById('labelHour') as HTMLSpanElement;
const hourInput = document.getElementById('hour') as HTMLInputElement;
const countEl = document.getElementById('count') as HTMLSpanElement;

// ---------- Map ----------
const mapView = L.map('map', { worldCopyJump: true }).setView([20, 0], 2);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 10,
  attribution: '&copy; OpenStreetMap'
}).addTo(mapView);

// panes so markers sit above lines
const paneLines = mapView.createPane('lines'); paneLines.style.zIndex = '400';
const paneMarkers = mapView.createPane('markers'); paneMarkers.style.zIndex = '450';

// ---------- Storage ----------
const byId: TrackMap = new Map();
const markers: MarkerMap = new Map();
const polylines: PolylineMap = new Map();

// ---------- Helpers ----------
async function safeFetchJSON<T = UnknownJSON>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as T;
    return json;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn('Failed', url, msg);
    return null;
  }
}

function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : (typeof v === 'number' ? v : NaN);
  return Number.isFinite(n) ? n : null;
}
function str(v: unknown): string | null {
  if (typeof v === 'string' && v.trim()) return v;
  return null;
}
function idish(v: unknown): string | null {
  if (typeof v === 'string' && v.trim()) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function normalizeLatLon(lat: number | null, lon: number | null): { lat: number; lon: number } | null {
  if (lat == null || lon == null) return null;
  let L = lat, G = lon;
  // handle microdegrees (e.g., latitudeE7)
  if (Math.abs(L) > 90 && Math.abs(L) <= 90 * 1e7) L = L / 1e7;
  if (Math.abs(G) > 180 && Math.abs(G) <= 180 * 1e7) G = G / 1e7;
  if (Math.abs(L) <= 90 && Math.abs(G) <= 180) return { lat: L, lon: G };
  return null;
}

function tryPair(arrLike: unknown): { lat: number; lon: number } | null {
  // Accept [lat, lon] or [lon, lat]
  if (Array.isArray(arrLike) && arrLike.length >= 2 &&
      typeof arrLike[0] === 'number' && typeof arrLike[1] === 'number') {
    let p = normalizeLatLon(arrLike[0], arrLike[1]);
    if (p) return p;
    p = normalizeLatLon(arrLike[1], arrLike[0]);
    if (p) return p;
  }
  return null;
}

function tryPairFromString(s: unknown): { lat: number; lon: number } | null {
  if (typeof s !== 'string') return null;
  // pull out numbers (allow commas/spaces)
  const cleaned = s.replace(/[^\d\.\-\+\s,]/g, ' ');
  const parts = cleaned.split(/[,\s]+/).filter(Boolean);
  if (parts.length < 2) return null;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;

  let p = normalizeLatLon(a, b);
  if (p) return p;
  p = normalizeLatLon(b, a);
  if (p) return p;
  return null;
}

// Find lat/lon anywhere in an object (or nested), plus handle coords arrays/strings.
function findLatLon(obj: any): { lat: number; lon: number } | null {
  if (!obj || typeof obj !== 'object') return null;

  // direct common fields
  const direct = normalizeLatLon(
    num(obj.lat) ?? num(obj.latitude) ?? num(obj.y) ?? num(obj.Latitude),
    num(obj.lon) ?? num(obj.lng) ?? num(obj.longitude) ?? num(obj.x) ?? num(obj.Longitude)
  );
  if (direct) return direct;

  // nested position-like
  const pos = obj.position ?? obj.pos ?? obj.location ?? obj.loc ?? obj.point ?? null;
  if (pos) {
    const nested = normalizeLatLon(
      num(pos.lat) ?? num(pos.latitude),
      num(pos.lon) ?? num(pos.lng) ?? num(pos.longitude)
    );
    if (nested) return nested;

    const pair2 = tryPair(pos.coordinates ?? pos.coord ?? pos.xy);
    if (pair2) return pair2;

    const pair2s = tryPairFromString(pos.text ?? pos.str ?? pos.value);
    if (pair2s) return pair2s;
  }

  // GeoJSON geometry.coordinates
  const coords = obj?.geometry?.coordinates ?? obj?.geo?.coordinates ?? obj?.coordinates;
  const pair3 = tryPair(coords) ?? tryPairFromString(coords);
  if (pair3) return pair3;

  // deep scan: look for any 2-number array OR any string with two numbers
  for (const v of Object.values(obj)) {
    if (typeof v === 'string') {
      const p = tryPairFromString(v);
      if (p) return p;
    }
    if (typeof v === 'object' && v) {
      const pArr = tryPair((v as any).coordinates ?? (v as any).coord ?? (v as any).xy ?? v);
      if (pArr) return pArr;
      const deeper = findLatLon(v);
      if (deeper) return deeper;
    }
  }
  return null;
}

// --- row collector: arrays, {data:[...]}, GeoJSON, first array field, object-of-objects ---
function parseRows(blob: unknown): RawRow[] {
  if (Array.isArray(blob)) return blob as RawRow[];
  if (blob && typeof blob === 'object') {
    const o = blob as Record<string, unknown>;

    // { data: [...] }
    const data = o['data'];
    if (Array.isArray(data)) return data as RawRow[];

    // GeoJSON FeatureCollection
    if ((o as any).type === 'FeatureCollection' && Array.isArray((o as any).features)) {
      return (o as any).features as RawRow[];
    }

    // first array-valued field of objects
    for (const v of Object.values(o)) {
      if (Array.isArray(v) && v.length && typeof v[0] === 'object') return v as RawRow[];
    }

    // object-of-objects (keys are IDs)
    const vals = Object.values(o).filter(v => v && typeof v === 'object');
    if (vals.length && !Array.isArray(vals[0])) return vals as RawRow[];
  }
  return [];
}

// --- extractor: supports object rows, GeoJSON, AND array rows (e.g. [lon,lat,"id"]) ---
function extractPoint(
  row: RawRow,
  hourAgo: HourAgo
): { id: string; lat: number; lon: number; t: number | string | null; hourAgo: HourAgo } | null {
  // 1) If the row itself is an ARRAY, try to pull id + lat/lon from within
  if (Array.isArray(row)) {
    // find 2-number pair anywhere
    let pair: { lat: number; lon: number } | null = null;
    for (let i = 0; i < row.length - 1 && !pair; i++) {
      if (typeof row[i] === 'number' && typeof row[i + 1] === 'number') {
        pair = tryPair([row[i], row[i + 1]]);
      }
    }
    // also handle string with "lat,lon"
    if (!pair) {
      for (const v of row) {
        if (typeof v === 'string') {
          pair = tryPairFromString(v);
          if (pair) break;
        }
      }
    }
    if (!pair) return null;

    // ID: first string/number that is NOT clearly part of the pair; else use lat/lon as id
    let idCandidate: string | null = null;
    for (const v of row) {
      const s = idish(v);
      if (s != null) { idCandidate = s; break; }
    }
    const id = idCandidate ?? `${pair.lat.toFixed(4)},${pair.lon.toFixed(4)}`;
    return { id, lat: pair.lat, lon: pair.lon, t: null, hourAgo };
  }

  // 2) GeoJSON Feature (Point)
  const r: any = row;
  if (r?.type === 'Feature' && r?.geometry?.type === 'Point' && Array.isArray(r.geometry.coordinates)) {
    const [lo, la] = r.geometry.coordinates;
    const id =
      idish(r.id) ??
      idish(r?.properties?.id) ??
      idish(r?.properties?.name) ??
      'feature';
    const tProp = r?.properties?.time;
    const tVal = (typeof tProp === 'number' || typeof tProp === 'string') ? tProp : null;
    const pair = normalizeLatLon(la, lo);
    if (id && pair) return { id, lat: pair.lat, lon: pair.lon, t: tVal, hourAgo };
  }

  // 3) Flat or nested object
  const id =
    idish(r?.id) ?? idish(r?.name) ?? idish(r?.serial) ?? idish(r?.uuid) ?? idish(r?.uid) ??
    idish(r?.device_id) ?? idish(r?.device) ?? idish(r?.callsign) ?? idish(r?.tag) ??
    idish(r?.balloon?.id) ?? idish(r?.meta?.id);

  const pair = findLatLon(r);
  const tRaw = r?.t ?? r?.timestamp ?? r?.time ?? r?.meta?.time ?? null;
  const tVal = (typeof tRaw === 'number' || typeof tRaw === 'string') ? tRaw : null;

  if (id && pair) return { id, lat: pair.lat, lon: pair.lon, t: tVal, hourAgo };

  // 4) FINAL RESORT: deep primitive scan for id/lat/lon named keys
  const found: { id?: string; lat?: number; lon?: number } = {};
  (function scan(obj: any) {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'object') { scan(v); continue; }
      const key = k.toLowerCase();
      if (!found.id && key === 'id') { const s = idish(v); if (s) found.id = s; }
      if (found.lat == null && key.includes('lat')) { const n = num(v); if (n != null) found.lat = n; }
      if (found.lon == null && (key.includes('lon') || key.includes('lng') || key.includes('long'))) {
        const n = num(v); if (n != null) found.lon = n;
      }
      if (typeof v === 'string' && !found.lon && !found.lat) {
        const p = tryPairFromString(v);
        if (p) { found.lat = p.lat; found.lon = p.lon; }
      }
    }
  })(r);

  const norm = normalizeLatLon(found.lat ?? null, found.lon ?? null);
  if ((found.id || idish((row as any)?.key)) && norm) {
    return { id: (found.id ?? idish((row as any)?.key)!)!, lat: norm.lat, lon: norm.lon, t: tVal, hourAgo };
  }
  return null;
}

function sortAndDedupeTrack(points: BalloonPoint[]): BalloonPoint[] {
  points.sort((a, b) => b.hourAgo - a.hourAgo); // 23 -> 0
  const cleaned: BalloonPoint[] = [];
  let prev: BalloonPoint | null = null;
  for (const p of points) {
    if (!prev || prev.lat !== p.lat || prev.lon !== p.lon || prev.hourAgo !== p.hourAgo) {
      cleaned.push(p);
      prev = p;
    }
  }
  return cleaned;
}
function fallbackPointForHour(pts: BalloonPoint[], h: HourAgo): BalloonPoint {
  const exact = pts.find(x => x.hourAgo === h);
  if (exact) return exact;
  return pts.reduce((a, b) => (a.hourAgo < b.hourAgo ? a : b), pts[0]); // oldest
}

// ---------- Main ----------
(async function main(): Promise<void> {
  statusEl.textContent = 'Loading last 24 hours…';

  // Local proxy to bypass CORS
  const base = 'http://localhost:8787/treasure?file=';

  const hours: number[] = Array.from({ length: 24 }, (_, i) => i);
  const urls: string[] = hours.map(h => `${base}${String(h).padStart(2, '0')}.json`);

  const results = await Promise.all(urls.map(u => safeFetchJSON<unknown>(u)));

  // Peek at a couple blobs
  console.log('Sample 00 blob:', results[0]);
  console.log('Sample 01 blob:', results[1]);

  // Pass 1: normal parsing
  results.forEach((blob: unknown, idx: number) => {
    if (!blob || typeof blob !== 'object') return;
    const hourAgo: HourAgo = idx as HourAgo;
    const rows: RawRow[] = parseRows(blob);
    if (rows.length === 0) return;

    for (const row of rows) {
      const p = extractPoint(row, hourAgo);
      if (!p) continue;
      if (!byId.has(p.id)) byId.set(p.id, []);
      byId.get(p.id)!.push({ lat: p.lat, lon: p.lon, t: p.t, hourAgo: p.hourAgo });
    }
  });

  // Pass 2: object-key-as-id fallback if nothing parsed
  if (byId.size === 0) {
    console.warn('First pass found 0; trying object-key-as-id fallback…');
    results.forEach((blob: unknown, idx: number) => {
      if (!blob || typeof blob !== 'object' || Array.isArray(blob)) return;
      const hourAgo: HourAgo = idx as HourAgo;
      for (const [key, val] of Object.entries(blob as Record<string, unknown>)) {
        if (!val || typeof val !== 'object') continue;
        const p = extractPoint({ id: key, ...(val as object) }, hourAgo);
        if (!p) continue;
        if (!byId.has(p.id)) byId.set(p.id, []);
        byId.get(p.id)!.push({ lat: p.lat, lon: p.lon, t: p.t, hourAgo: p.hourAgo });
      }
    });
  }

  console.log('Total balloons parsed:', byId.size);

  // Clean per-balloon tracks
  for (const [id, pts] of byId) {
    byId.set(id, sortAndDedupeTrack(pts));
  }

  // Draw (RED styling)
  const group = L.featureGroup();
  for (const [id, pts] of byId) {
    if (pts.length < 1) continue;

    const latlngs = pts.map((p: BalloonPoint) => [p.lat, p.lon]) as [number, number][];

    const poly = L.polyline(latlngs, {
      weight: 3,
      opacity: 0.9,
      color: '#ef4444',
      pane: 'lines'
    }).addTo(mapView);
    polylines.set(id, poly);
    group.addLayer(poly);

    const latest = pts.find(p => p.hourAgo === 0) ?? pts[pts.length - 1];

    const marker = L.circleMarker([latest.lat, latest.lon], {
      radius: 6,
      color: '#b91c1c',       // darker red stroke
      weight: 2,
      fillColor: '#ef4444',   // red fill
      fillOpacity: 0.95,
      pane: 'markers'
    }).addTo(mapView);

    marker.bindPopup(
      `<b>Balloon:</b> ${id}<br/><span class="muted">Click “Live weather” below</span><br/><button data-id="${id}" class="wx">Live weather</button>`,
      { closeButton: true }
    );
    marker.on('popupopen', onPopupOpen);
    markers.set(id, marker);
  }

  if ((group as any).getLayers?.().length) {
    mapView.fitBounds(group.getBounds().pad(0.2));
  }

  countEl.textContent = `${byId.size} balloons`;
  if (byId.size === 0) {
    statusEl.textContent = 'No public positions available in the last 24h.';
    const div = document.createElement('div');
    div.textContent = 'No active balloons reported in the past 24 hours.';
    div.style.cssText = 'position:absolute;top:10px;left:50%;transform:translateX(-50%);background:#111;color:#fff;padding:8px 12px;border-radius:8px;opacity:.9;z-index:9999;font:14px system-ui;';
    document.body.appendChild(div);
  } else {
    statusEl.textContent = 'Loaded.';
  }
  labelHour.textContent = 'Now';

  // Hour scrubber
  hourInput.addEventListener('input', () => {
    const h = Number(hourInput.value) as HourAgo;
    labelHour.textContent = h === 0 ? 'Now' : `${h}h ago`;
    for (const [id, pts] of byId) {
      const p = fallbackPointForHour(pts, h);
      const m = markers.get(id);
      if (m && p) m.setLatLng([p.lat, p.lon]);
    }
  });
})().catch(err => {
  console.error(err);
  statusEl.textContent = 'Error loading data.';
});

// ---------- Popup handler (Live weather) ----------
async function onPopupOpen(e: any): Promise<void> {
  const container = e.popup?.getElement?.();
  if (!container) return;
  const btn = container.querySelector('button.wx') as HTMLButtonElement | null;
  if (!btn) return;

  btn.addEventListener('click', async () => {
    const id = btn.getAttribute('data-id');
    if (!id) return;
    const m = markers.get(id);
    if (!m) return;

    const { lat, lng } = m.getLatLng();
    btn.disabled = true;
    btn.textContent = 'Fetching…';
    try {
      const wxUrl = new URL('https://api.open-meteo.com/v1/forecast');
      wxUrl.searchParams.set('latitude', lat.toFixed(4));
      wxUrl.searchParams.set('longitude', lng.toFixed(4));
      wxUrl.searchParams.set('current', 'temperature_2m,wind_speed_10m,wind_direction_10m');

      const wx = await safeFetchJSON<Record<string, any>>(wxUrl.toString());
      const cur = wx?.current;
      const html =
        `<b>Balloon:</b> ${id}<br/>` +
        `<b>Coords:</b> ${lat.toFixed(3)}, ${lng.toFixed(3)}<br/>` +
        (cur
          ? `<b>Temp:</b> ${cur.temperature_2m}&deg;C<br/><b>Wind:</b> ${cur.wind_speed_10m} m/s @ ${cur.wind_direction_10m}&deg;`
          : `<span class="muted">Weather unavailable</span>`);

      m.bindPopup(html).openPopup();
    } catch (err) {
      m.bindPopup(`<b>Balloon:</b> ${id}<br/><span class="muted">Weather fetch failed</span>`).openPopup();
    } finally {
      btn.disabled = false;
      btn.textContent = 'Live weather';
    }
  }, { once: true });
}
