'use client';

import { geodesicSqft } from '@flake/core/area';
import type { FeatureCollection, MultiPolygon, Polygon, Position } from 'geojson';
import type { Map as MlMap, Marker } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';

export interface TileLayers { streets: { tiles: string[]; attribution: string; maxzoom?: number }; satellite: { tiles: string[]; attribution: string; maxzoom?: number } }
export interface MapPin {
  id: string; lat: number; lon: number; color?: string; label?: string;
  /** A number on the pin: the stop's place in its truck's order (issue 191). */
  n?: number;
  /** An outline in the truck's color. */
  ring?: string;
}
/** A line through points in order: a planned route. */
export interface MapLine { id: string; color: string; coords: { lat: number; lon: number }[]; dashed?: boolean }
export interface LegendItem { color: string; label: string; ring?: boolean }
export type MapMode = 'view' | 'edit' | 'walk' | 'pin';

interface Props {
  layers: TileLayers;
  base?: 'streets' | 'satellite';
  center: { lat: number; lon: number };
  zoom?: number;
  pins?: MapPin[];
  polygon?: Polygon | MultiPolygon | null;
  mode?: MapMode;
  onPolygon?: (p: Polygon | MultiPolygon | null, sqft: number | null) => void;
  onWalk?: (feet: number) => void;
  onPin?: (lat: number, lon: number) => void;
  /** Done on the drawing bar: the page goes back to viewing. */
  onDone?: () => void;
  className?: string;
  /** The pin to enlarge and fly to. */
  selected?: string | null;
  onPinClick?: (id: string) => void;
  lines?: MapLine[];
  /** Zoom to show every pin and line once they're drawn. */
  fit?: boolean;
  /** What the colors mean, on the map itself (issue 191). */
  legend?: LegendItem[];
}

const outerRings = (g: Polygon | MultiPolygon | null | undefined): Position[][] => {
  if (!g) return [];
  const rings = g.type === 'Polygon' ? [g.coordinates[0]] : g.coordinates.map((p) => p[0]);
  return rings.filter((r): r is Position[] => Boolean(r && r.length >= 4)).map((r) => r.slice(0, -1));
};

const feetBetween = (a: Position, b: Position) => {
  const rad = Math.PI / 180;
  const h = Math.sin(((b[1]! - a[1]!) * rad) / 2) ** 2 + Math.cos(a[1]! * rad) * Math.cos(b[1]! * rad) * Math.sin(((b[0]! - a[0]!) * rad) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h)) * 3.28084;
};
const lineFeet = (l: Position[]) => l.slice(1).reduce((sum, p, i) => sum + feetBetween(l[i]!, p), 0);
const shapeOf = (rings: Position[][]): Polygon | MultiPolygon | null => {
  const done = rings.filter((r) => r.length >= 3).map((r) => [[...r, r[0]!]]);
  if (!done.length) return null;
  return done.length === 1 ? { type: 'Polygon', coordinates: done[0]! } : { type: 'MultiPolygon', coordinates: done };
};

/** A round handle: a corner, or a fainter one halfway along a side that adds a corner when dragged or tapped. */
const handle = (kind: 'corner' | 'mid', color: string) => {
  const el = document.createElement('div');
  const size = kind === 'corner' ? 18 : 14;
  // The visible dot sits in a bigger invisible target, so a finger can grab it.
  el.style.cssText = 'width:36px;height:36px;display:flex;align-items:center;justify-content:center;cursor:grab;touch-action:none;';
  el.innerHTML = `<span style="width:${size}px;height:${size}px;border-radius:9999px;background:${kind === 'corner' ? '#fff' : 'rgba(255,255,255,.6)'};border:3px solid ${color};box-shadow:0 1px 3px rgba(0,0,0,.5);display:block"></span>`;
  el.dataset.handle = kind;
  return el;
};

/**
 * MapLibre with a measuring tool that works like the ones in Google Maps and property-measuring apps: tap each corner,
 * drag a corner to move it, drag a side's middle dot to add one, Undo and Clear, with the total always showing. Several
 * areas (a front and a back lot) and several walks each count toward the total. If WebGL is missing it says so; every
 * map task has a typed fallback.
 */
export function MapView({ layers, base = 'streets', center, zoom = 17, pins = [], polygon, mode = 'view', onPolygon, onWalk, onPin, onDone, className, selected = null, onPinClick, lines = [], fit = false, legend }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const lib = useRef<typeof import('maplibre-gl') | null>(null);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const shapes = useRef<{ rings: Position[][]; walks: Position[][] }>({ rings: outerRings(polygon), walks: [] });
  const history = useRef<string[]>([]);
  const handles = useRef<Marker[]>([]);
  const pinMarkers = useRef<Marker[]>([]);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const cb = useRef({ onPolygon, onWalk, onPin, onPinClick });
  cb.current = { onPolygon, onWalk, onPin, onPinClick };
  const pinsRef = useRef(pins);
  pinsRef.current = pins;
  const fitted = useRef(false);
  // Set on the map's load event. Not isStyleLoaded(): that says no while tiles are still coming in, and the shape was
  // then left undrawn with its total stuck at zero.
  const loaded = useRef(false);
  // What this map last sent up, so the page handing it back doesn't wipe a shape still being drawn.
  const sent = useRef<Polygon | MultiPolygon | null | undefined>(polygon);
  const [totals, setTotals] = useState({ sqft: 0, feet: 0, corners: 0, walkPoints: 0, undo: 0, open: true });
  // Taps add points only to a shape being drawn. A finished one is adjusted by its corners, so a stray tap can't bend it.
  const open = useRef(true);

  const recount = () => {
    const { rings, walks } = shapes.current;
    const shape = shapeOf(rings);
    setTotals({
      sqft: shape ? Math.round(geodesicSqft(shape)) : 0,
      feet: Math.round(walks.reduce((sum, w) => sum + lineFeet(w), 0)),
      corners: rings.at(-1)?.length ?? 0,
      walkPoints: walks.at(-1)?.length ?? 0,
      undo: history.current.length,
      open: open.current,
    });
  };

  const paint = () => {
    recount();
    const m = map.current;
    if (!m || !loaded.current) return;
    const { rings, walks } = shapes.current;
    const shape = shapeOf(rings);
    (m.getSource('poly') as any)?.setData({ type: 'Feature', properties: {}, geometry: shape ?? { type: 'Polygon', coordinates: [] } });
    // A ring still being drawn shows as a line, so the first two taps aren't invisible.
    const open = rings.filter((r) => r.length === 2);
    (m.getSource('walk') as any)?.setData({ type: 'FeatureCollection', features: walks.filter((w) => w.length > 1).map((w) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: w } })) });
    (m.getSource('draft') as any)?.setData({ type: 'FeatureCollection', features: open.map((r) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: r } })) });
  };

  const emit = () => {
    const shape = shapeOf(shapes.current.rings);
    sent.current = shape;
    cb.current.onPolygon?.(shape, shape ? Math.round(geodesicSqft(shape)) : null);
  };
  const emitWalk = () => cb.current.onWalk?.(Math.round(shapes.current.walks.reduce((sum, w) => sum + lineFeet(w), 0)));

  /** Before every change, so Undo can step back through taps and drags alike. */
  const remember = () => {
    history.current = [...history.current.slice(-49), JSON.stringify(shapes.current)];
  };
  const changed = (what: 'area' | 'walk') => {
    paint();
    syncHandles();
    if (what === 'area') emit();
    else emitWalk();
  };

  const syncHandles = () => {
    const m = map.current;
    const L = lib.current;
    handles.current.forEach((x) => x.remove());
    handles.current = [];
    const what = modeRef.current === 'edit' ? 'area' : modeRef.current === 'walk' ? 'walk' : null;
    if (!m || !L || !what) return;
    const color = what === 'area' ? '#0369a1' : '#b45309';
    const groups = what === 'area' ? shapes.current.rings : shapes.current.walks;
    groups.forEach((pts, g) => {
      pts.forEach((pos, i) => {
        const marker = new L.Marker({ element: handle('corner', color), draggable: true }).setLngLat(pos as [number, number]).addTo(m);
        marker.on('dragstart', remember);
        marker.on('drag', () => {
          const ll = marker.getLngLat();
          groups[g]![i] = [ll.lng, ll.lat];
          paint();
        });
        marker.on('dragend', () => changed(what));
        handles.current.push(marker);
      });
      // A dot halfway along each side: drag it, or tap it, to add a corner there.
      const sides = what === 'area' && pts.length >= 3 ? pts.length : pts.length - 1;
      for (let i = 0; i < sides; i++) {
        const a = pts[i]!;
        const b = pts[(i + 1) % pts.length]!;
        const mid: [number, number] = [(a[0]! + b[0]!) / 2, (a[1]! + b[1]!) / 2];
        const el = handle('mid', color);
        const marker = new L.Marker({ element: el, draggable: true }).setLngLat(mid).addTo(m);
        let added = false;
        const add = () => {
          if (added) return;
          added = true;
          remember();
          pts.splice(i + 1, 0, mid);
        };
        marker.on('dragstart', add);
        marker.on('drag', () => {
          const ll = marker.getLngLat();
          pts[i + 1] = [ll.lng, ll.lat];
          paint();
        });
        marker.on('dragend', () => changed(what));
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          if (added) return;
          add();
          changed(what);
        });
        handles.current.push(marker);
      }
    });
  };

  /** Shows the whole area, the estimate included, instead of just what's around the pin. */
  const showShape = () => {
    const m = map.current;
    const ring = shapes.current.rings.flat();
    if (!m || !loaded.current || ring.length < 3) return;
    // Marked spots stay in view with the area. Room for the drawing bar only while it is showing: on a short map
    // (the quote's) that space shrank the area to a dot in the middle of the block (issue 276).
    const pts = [...ring, ...pinsRef.current.map((p) => [p.lon, p.lat])];
    const b = pts.reduce((acc, p) => [Math.min(acc[0], p[0]!), Math.min(acc[1], p[1]!), Math.max(acc[2], p[0]!), Math.max(acc[3], p[1]!)], [Infinity, Infinity, -Infinity, -Infinity]);
    const drawing = modeRef.current === 'edit' || modeRef.current === 'walk';
    m.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: drawing ? { top: 110, bottom: 30, left: 30, right: 30 } : 24, maxZoom: 20, duration: 0 });
  };

  const undo = () => {
    const last = history.current.pop();
    if (!last) return;
    shapes.current = JSON.parse(last);
    paint();
    syncHandles();
    emit();
    emitWalk();
  };
  const clear = () => {
    remember();
    if (modeRef.current === 'walk') shapes.current.walks = [];
    else shapes.current.rings = [];
    open.current = true;
    changed(modeRef.current === 'walk' ? 'walk' : 'area');
  };
  /** Another area or walk: the next taps start a new shape instead of adding to the last one. */
  const another = () => {
    remember();
    if (modeRef.current === 'walk') shapes.current.walks.push([]);
    else shapes.current.rings.push([]);
    open.current = true;
    paint();
  };

  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const L = await import('maplibre-gl');
        L.setWorkerUrl('/maplibre-gl-worker.mjs');
        if (dead || !box.current) return;
        lib.current = L;
        const layer = layers[base];
        const m = new L.Map({
          container: box.current,
          center: [center.lon, center.lat],
          zoom,
          style: {
            version: 8,
            sources: { base: { type: 'raster', tiles: layer.tiles, tileSize: 256, attribution: layer.attribution, ...(layer.maxzoom ? { maxzoom: layer.maxzoom } : {}) } },
            layers: [{ id: 'base', type: 'raster', source: 'base' }],
          },
        });
        map.current = m;
        m.on('error', () => {});
        m.on('load', () => {
          const empty: FeatureCollection = { type: 'FeatureCollection', features: [] };
          m.addSource('poly', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [] } } });
          m.addLayer({ id: 'poly-fill', type: 'fill', source: 'poly', paint: { 'fill-color': '#0284c7', 'fill-opacity': 0.3 } });
          m.addLayer({ id: 'poly-line', type: 'line', source: 'poly', paint: { 'line-color': '#0369a1', 'line-width': 2 } });
          m.addSource('draft', { type: 'geojson', data: empty });
          m.addLayer({ id: 'draft-line', type: 'line', source: 'draft', paint: { 'line-color': '#0369a1', 'line-width': 2, 'line-dasharray': [2, 1] } });
          m.addSource('walk', { type: 'geojson', data: empty });
          m.addLayer({ id: 'walk-line', type: 'line', source: 'walk', paint: { 'line-color': '#f59e0b', 'line-width': 4 } });
          m.addSource('routes', { type: 'geojson', data: empty });
          m.addLayer({ id: 'routes-line', type: 'line', source: 'routes', paint: { 'line-color': ['get', 'color'], 'line-width': 3, 'line-opacity': 0.85 } });
          loaded.current = true;
          setReady(true);
          paint();
          syncHandles();
          showShape();
        });
        m.on('click', (e) => {
          const pos: Position = [e.lngLat.lng, e.lngLat.lat];
          if (modeRef.current === 'edit' || modeRef.current === 'walk') {
            const walk = modeRef.current === 'walk';
            if (!open.current) return;
            remember();
            const groups = walk ? shapes.current.walks : shapes.current.rings;
            if (!groups.length) groups.push([]);
            groups[groups.length - 1]!.push(pos);
            changed(walk ? 'walk' : 'area');
          } else if (modeRef.current === 'pin') {
            cb.current.onPin?.(pos[1]!, pos[0]!);
          }
        });
      } catch {
        setFailed(true);
      }
    })();
    return () => {
      dead = true;
      map.current?.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    map.current?.jumpTo({ center: [center.lon, center.lat] });
  }, [center.lat, center.lon]);

  useEffect(() => {
    // The page passing back what this map just drew changes nothing; a new shape from outside replaces it.
    if (polygon === sent.current && ready) return;
    sent.current = polygon;
    shapes.current.rings = outerRings(polygon);
    history.current = [];
    open.current = !shapes.current.rings.length;
    paint();
    syncHandles();
    showShape();
  }, [polygon, ready]);

  useEffect(() => {
    syncHandles();
    // Opening the tool on a finished shape: drag to adjust it. With nothing there yet, taps draw.
    const groups = mode === 'walk' ? shapes.current.walks : shapes.current.rings;
    open.current = !groups.some((g) => g.length >= (mode === 'walk' ? 2 : 3));
    paint();
  }, [mode]);

  useEffect(() => {
    const m = map.current;
    const L = lib.current;
    if (!m || !L) return;
    pinMarkers.current.forEach((x) => x.remove());
    pinMarkers.current = pins.map((p) => {
      const big = p.id === selected;
      let marker: Marker;
      if (p.n !== undefined || p.ring) {
        // A round pin with its number, ringed in its truck's color.
        const el = document.createElement('button');
        el.type = 'button';
        el.dataset.pin = p.id;
        el.setAttribute('aria-label', p.label ?? `Stop ${p.n ?? ''}`);
        const size = big ? 34 : 24;
        el.style.cssText = `width:${size}px;height:${size}px;border-radius:9999px;background:${p.color ?? '#475569'};color:#fff;font:700 ${big ? 14 : 11}px/1 system-ui,sans-serif;display:flex;align-items:center;justify-content:center;border:3px solid ${p.ring ?? '#fff'};box-shadow:0 1px 4px rgba(0,0,0,.45);cursor:pointer;${big ? 'z-index:5;' : ''}`;
        el.textContent = p.n !== undefined ? String(p.n) : '';
        marker = new L.Marker({ element: el }).setLngLat([p.lon, p.lat]).addTo(m);
      } else {
        marker = new L.Marker({ color: p.color ?? '#475569', scale: big ? 1.3 : 1 }).setLngLat([p.lon, p.lat]).addTo(m);
        marker.getElement().dataset.pin = p.id;
      }
      if (p.label) marker.setPopup(new L.Popup({ offset: 24 }).setText(p.label));
      marker.getElement().addEventListener('click', () => cb.current.onPinClick?.(p.id));
      return marker;
    });
    if (fit && !fitted.current && (pins.length || lines.length)) {
      const pts = [...pins.map((p) => [p.lon, p.lat] as [number, number]), ...lines.flatMap((l) => l.coords.map((c) => [c.lon, c.lat] as [number, number]))];
      if (pts.length > 1) {
        const b = pts.reduce((acc, [x, y]) => [Math.min(acc[0], x), Math.min(acc[1], y), Math.max(acc[2], x), Math.max(acc[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
        m.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 40, maxZoom: 15, duration: 0 });
        fitted.current = true;
      }
    }
  }, [pins, ready, selected]);

  useEffect(() => {
    const m = map.current;
    if (!m || !loaded.current) return;
    (m.getSource('routes') as any)?.setData({ type: 'FeatureCollection', features: lines.map((l) => ({ type: 'Feature', properties: { color: l.color }, geometry: { type: 'LineString', coordinates: l.coords.map((c) => [c.lon, c.lat]) } })) });
  }, [lines, ready]);

  useEffect(() => {
    const p = pins.find((x) => x.id === selected);
    if (p) map.current?.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.current.getZoom(), 14) });
  }, [selected]);

  if (failed) return <div className={`flex items-center justify-center rounded-md border bg-tint-2 p-6 text-sm text-muted ${className ?? 'h-72'}`}>The map could not load on this device. You can still type the area.</div>;
  const drawing = mode === 'edit' || mode === 'walk';
  const walkMode = mode === 'walk';
  const started = walkMode ? totals.walkPoints : totals.corners;
  const total = walkMode
    ? totals.feet ? `${totals.feet.toLocaleString()} ft of walks` : null
    : totals.sqft ? `${totals.sqft.toLocaleString()} sq ft` : null;
  const prompt = !totals.open
    ? walkMode ? 'Drag a point to move it, or tap New walk' : 'Drag a corner to fit, or Clear to redraw'
    : walkMode
      ? started ? 'Tap the next point along the walk' : 'Tap where the walk starts'
      : started === 0 ? 'Tap each corner of the area' : started < 3 ? 'Keep tapping corners' : null;
  const bar = 'min-h-9 rounded-md bg-white px-3 text-sm font-medium text-slate-900 shadow-popup disabled:opacity-40 pointer-coarse:min-h-11';
  return (
    <div className={`relative ${className ?? 'h-72'}`}>
      <div ref={box} data-testid="map" className="h-full rounded-md border" />
      {drawing && ready ? (
        <div className="pointer-events-none absolute inset-x-2 top-2 z-10 flex flex-wrap items-start justify-between gap-2" data-testid="draw-bar">
          <p className="pointer-events-auto rounded-md bg-slate-900/85 px-3 py-2 text-sm font-semibold text-white" data-testid="draw-total" aria-live="polite">{total ?? prompt}{total && prompt ? <span className="block text-xs font-normal">{prompt}</span> : null}</p>
          <div className="pointer-events-auto flex flex-wrap gap-1">
            <button type="button" className={bar} disabled={!totals.undo} onClick={undo} data-testid="draw-undo">Undo</button>
            <button type="button" className={bar} disabled={walkMode ? !totals.feet && !started : !totals.sqft && !started} onClick={clear} data-testid="draw-clear">Clear</button>
            <button type="button" className={bar} disabled={totals.open && started < (walkMode ? 2 : 3)} onClick={another} data-testid="draw-another">{walkMode ? 'New walk' : 'Add area'}</button>
            {onDone ? <button type="button" className="min-h-9 rounded-md bg-slate-900 px-3 text-sm font-semibold text-white shadow-popup pointer-coarse:min-h-11" onClick={onDone} data-testid="draw-done">Done</button> : null}
          </div>
        </div>
      ) : null}
      {legend?.length ? (
        // Open on a desk, one tap away on a phone (issue 191).
        <details className="group absolute left-2 top-2 z-10 max-w-[70%] rounded-md bg-white/95 p-2 text-xs text-slate-900 shadow-popup" open={typeof window !== 'undefined' && window.matchMedia('(min-width: 768px)').matches} data-testid="map-legend">
          <summary className="cursor-pointer font-semibold">Key</summary>
          <ul className="mt-1 space-y-1">
            {legend.map((l) => (
              <li key={l.label} className="flex items-center gap-2">
                <span aria-hidden="true" className="inline-block size-3 shrink-0 rounded-full" style={l.ring ? { border: `3px solid ${l.color}`, background: '#fff' } : { background: l.color }} />
                {l.label}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
