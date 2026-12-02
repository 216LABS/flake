'use client';

import { t as translate, type DictKey, type Lang } from '@flake/core/i18n';
import { clock12 } from '@/lib/labels';
import { usDistance } from '@flake/core/units';
import { BigButton, bigButtonClass, cn } from '@flake/ui';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { commit, flush, kvGet, kvSet, pending } from './outbox';
import { heifViewCopy } from '@/lib/shrink-image';

interface Stop {
  id: string;
  seq: number;
  status: string;
  site: { id: string; label: string; address: string; lat: number; lon: number; priority: number; open_by: string | null; not_before?: string | null; notes: string | null };
  pins: { id: string; kind: string | null; note: string | null; has_photo: boolean }[];
  services: string[];
  salt_unit: string | null;
  /** Salt is rationed tonight: these areas only (empty: the lot's priority areas). null when not rationing. */
  ration_areas?: string[] | null;
  /** This driver's unfinished visit here, when the stop is on site (issue 143). */
  open_visit?: { client_uuid: string; arrived_at: string } | null;
}
interface RunData {
  company: string;
  office_phone?: string | null;
  storm: { id: string; name: string; status: string };
  run: { id: string; pass: number };
  crew: { name: string; language: string } | null;
  build?: string;
  has_reported_depth: boolean;
  long_shift_hours?: number | null;
  stops: Stop[];
}
interface LocalVisit { visit: string; arrived_at: string; depth: number | null; services: string[]; salt: number; before: boolean; after: boolean; beforeN?: number; afterN?: number }
interface LocalState {
  visits: Record<string, LocalVisit>;
  statuses: Record<string, string>;
  nextStopId: string | null;
  depthGiven: boolean;
  last: { stopId: string; visit: string; at: number } | null;
  /** Stops the server said another phone has (issue 54). This phone doesn't pick up their visit (issue 143). */
  refused?: string[];
}
const EMPTY: LocalState = { visits: {}, statuses: {}, nextStopId: null, depthGiven: false, last: null };
const DEPTHS = [0.5, 1, 2, 3, 4, 5, 6, 8, 10, 12];
const UNDO_MS = 2 * 60 * 1000;
/** The server's cap on every upload path (MAX_PHOTO_BYTES in lib/driver). */
const MAX_PHOTO_BYTES = 30 * 1024 * 1024;
const POSITION_EVERY_MS = 60 * 1000;
const GEOFENCE_M = 75;
const NEAR_M = 800;
// Issue 184: a position older than this, or vaguer than FIX_MAX_ACC_M, is never stamped on a visit. Coming back from
// the maps app, the phone's last fix can be where the driver got the link; a fresh one is asked for instead.
const FIX_FRESH_MS = 20 * 1000;
const FIX_MAX_ACC_M = 250;
const FIX_WAIT_MS = 6000;
const FIX_PROMPT_MS = 15 * 1000;
type Sync = 'saved' | 'sending' | 'synced';

const uuid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();

function metersBetween(aLat: number, aLon: number, bLat: number, bLon: number) {
  const rad = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * rad) / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLon - aLon) * rad) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

function buzz() {
  if ('vibrate' in navigator) navigator.vibrate(40);
}

function navUrl(lat: number, lon: number) {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
  return ios ? `https://maps.apple.com/?daddr=${lat},${lon}` : `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`;
}

export function DriverApp({ token, build }: { token: string; build?: string }) {
  const [run, setRun] = useState<RunData | null>(null);
  const [local, setLocal] = useState<LocalState>(EMPTY);
  const [lang, setLang] = useState<Lang>('en');
  // Only claim everything has landed once the phone has checked.
  const [sync, setSync] = useState<Sync>('saved');
  // The badge said "Synced" with the phone in airplane mode, which isn't true (customer-and-driver pass, Nov 23).
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  const [dead, setDead] = useState(false);
  const [uploadsRefused, setUploadsRefused] = useState(false);
  const [noCache, setNoCache] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [showProblem, setShowProblem] = useState(false);
  const [here, setHere] = useState(false);
  const [awayM, setAwayM] = useState<number | null>(null);
  // The driver said no to location (issue 77): say once, plainly, what that costs them.
  const [locationOff, setLocationOff] = useState(false);
  const [tick, setTick] = useState(0);
  const localRef = useRef(local);
  const position = useRef<{ lat: number; lon: number; acc: number; got: number } | null>(null);
  // The phone hasn't been asked for location yet: say what to tap before it asks (issue 184).
  const [geoAsk, setGeoAsk] = useState(false);
  const geoState = useRef<string>('unknown');
  // The extra wait for the location question happens once; a driver who ignores it isn't kept waiting on every tap.
  const promptWaited = useRef(false);
  // Taps still being saved: a reload for a new version waits for these.
  const busy = useRef(0);
  const generation = useRef(0);
  const runRef = useRef<RunData | null>(null);
  const langRef = useRef<Lang>('en');
  const runKey = `run:${token}`;
  const localKey = `local:${token}`;

  // First-open tips (STAR, Dec 2): add to the Home Screen, and keep the screen on, since the office only sees a driver
  // while this page is open. Shown until tapped away; not inside the installed app, which is already on the Home Screen.
  const [tips, setTips] = useState(false);
  useEffect(() => {
    try {
      const installed = window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
      setTips(!localStorage.getItem('flake.driver.tips') && !installed ? true : false);
    } catch {
      // Private mode without storage: skip the tips rather than show them on every open.
    }
  }, []);
  const hideTips = () => {
    setTips(false);
    try { localStorage.setItem('flake.driver.tips', '1'); } catch { /* nothing to remember it in */ }
  };
  const t = useCallback((key: DictKey, vars?: Record<string, string | number>) => translate(lang, key, vars), [lang]);

  const saveLocal = useCallback((next: LocalState) => {
    localRef.current = next;
    setLocal(next);
    void kvSet(localKey, next);
  }, [localKey]);

  const flashToast = useCallback((text: string) => {
    setToast(text);
    setTimeout(() => setToast(null), 2500);
  }, []);

  const applyRun = useCallback(async (data: RunData) => {
    const prev = runRef.current;
    if (prev && prev.stops.map((s) => s.id).join() !== data.stops.map((s) => s.id).join()) flashToast(translate(langRef.current, 'moved'));
    runRef.current = data;
    setRun(data);
    // The office picks each driver's language in Settings, Crew. A change there reaches the phone on its next refresh.
    const wanted: Lang = data.crew?.language === 'es' ? 'es' : 'en';
    langRef.current = wanted;
    setLang(wanted);
    document.documentElement.lang = wanted;
    await kvSet(runKey, data);
    // Once nothing is queued, the server's view of each stop wins over the phone's.
    const before = generation.current;
    const p = await pending(token);
    // A tap during that read isn't in the count yet, and clearing now would undo it on screen.
    if (generation.current !== before || p.actions !== 0) return;
    // A visit this driver started on another phone, or before the browser was cleared (issue 143): pick it up, so the
    // stop shows Done instead of "someone else is here".
    const missing = data.stops.filter((s) => s.status === 'onsite' && s.open_visit && !localRef.current.visits[s.id] && !localRef.current.refused?.includes(s.id));
    const visits = { ...localRef.current.visits };
    for (const s of missing) visits[s.id] = { visit: s.open_visit!.client_uuid, arrived_at: s.open_visit!.arrived_at, depth: null, services: s.services, salt: 0, before: false, after: false };
    if (missing.length || Object.keys(localRef.current.statuses).length) saveLocal({ ...localRef.current, visits, statuses: {} });
  }, [runKey, token, saveLocal, flashToast]);

  const refresh = useCallback(async () => {
    const startedAt = generation.current;
    try {
      const res = await fetch(`/api/d/${token}/run`, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (res.status === 410) return setDead(true);
      if (!res.ok) return;
      const data = (await res.json()) as RunData;
      if (generation.current === startedAt) await applyRun(data);
    } catch {
      // No signal: keep working from what is on the phone.
    }
  }, [token, applyRun]);

  /**
   * The server said no to starting work: another phone on this link has the stop (issue 54), or the storm closed
   * (issue 53). The phone lets go of its own visit there, so it shows the server's view, and says why.
   */
  const onRejected = useCallback((a: Record<string, unknown>, reason: string | undefined) => {
    if (reason !== 'stop_taken' && reason !== 'storm_closed') return;
    const stopId = typeof a.run_stop_id === 'string' ? a.run_stop_id : null;
    if (a.kind === 'arrive' && stopId) {
      const { [stopId]: _visit, ...visits } = localRef.current.visits;
      const { [stopId]: _status, ...statuses } = localRef.current.statuses;
      const refused = reason === 'stop_taken' ? [...new Set([...(localRef.current.refused ?? []), stopId])] : localRef.current.refused;
      saveLocal({ ...localRef.current, visits, statuses, refused, last: localRef.current.last?.stopId === stopId ? null : localRef.current.last });
    }
    flashToast(translate(langRef.current, reason === 'stop_taken' ? 'stop_taken' : 'storm_closed_title'));
  }, [saveLocal, flashToast]);

  const syncNow = useCallback(async () => {
    let result = await flush(token, () => setSync('sending'), onRejected);
    // Another send is running. Wait for it rather than leave this tap's report until the next timer.
    for (let i = 0; result === 'idle' && i < 60; i++) {
      await new Promise((done) => setTimeout(done, 500));
      result = await flush(token, () => setSync('sending'), onRejected);
    }
    generation.current++;
    if (result === 'dead') {
      setUploadsRefused(true);
      return setDead(true);
    }
    const p = await pending(token);
    const clear = p.actions === 0 && p.photos === 0;
    setSync(clear ? 'synced' : 'saved');
    if (clear && result === 'synced') await refresh();
  }, [token, refresh, onRejected]);

  // Startup: load from the phone first so it opens instantly and with no signal.
  useEffect(() => {
    (async () => {
      const [cachedRun, cachedLocal] = await Promise.all([kvGet<RunData>(runKey), kvGet<LocalState>(localKey)]);
      if (cachedLocal) {
        localRef.current = cachedLocal;
        setLocal(cachedLocal);
      }
      if (cachedRun) {
        runRef.current = cachedRun;
        setRun(cachedRun);
      }
      if (cachedRun?.crew?.language === 'es') {
        langRef.current = 'es';
        setLang('es');
        // Screen readers pick their voice from this (issue 145).
        document.documentElement.lang = 'es';
      }
      const p = await pending(token);
      if (p.actions || p.photos) setSync('saved');
      await refresh();
      if (!cachedRun && !navigator.onLine) setNoCache(true);
      await syncNow();
      void navigator.storage?.persist?.();
    })();
  }, []);

  // Keep every pin photo on this route ready for when signal drops, not just the current stop's.
  const pinPhotos = (run?.stops ?? []).flatMap((s) => s.pins).filter((p) => p.has_photo).map((p) => p.id).join();
  useEffect(() => {
    if (!pinPhotos) return;
    const fetchAll = () => pinPhotos.split(',').forEach((id) => void fetch(`/api/d/${token}/pins/${id}`).catch(() => {}));
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready.then(() => {
      if (navigator.serviceWorker.controller) fetchAll();
      else navigator.serviceWorker.addEventListener('controllerchange', fetchAll, { once: true });
    }).catch(() => {});
  }, [pinPhotos, token]);

  // Register the service worker and cache what this page already loaded, for reloads with no signal.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/d/' }).catch(() => {});
    navigator.serviceWorker.ready.then(async () => {
      const cache = await caches.open('flake-driver-v1');
      const assets = performance.getEntriesByType('resource').map((e) => e.name).filter((u) => u.includes('/_next/static/'));
      await Promise.all(assets.map((u) => cache.add(u).catch(() => {})));
      await cache.add(location.pathname).catch(() => {});
      document.documentElement.dataset.offlineReady = 'true';
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const onOnline = () => void syncNow();
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      // A page left open since before a fix runs the old code until it reloads (found after issue 184). Coming back
      // from the maps app with no visit open is a safe moment: everything is on the phone, and no photo is mid-pick.
      const served = runRef.current?.build;
      if (build && served && served !== build && busy.current === 0 && Object.keys(localRef.current.visits).length === 0) return location.reload();
      void syncNow();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    const sender = setInterval(() => void syncNow(), 15000);
    const poller = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 8000);
    const clock = setInterval(() => setTick((n) => n + 1), 10000);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(sender);
      clearInterval(poller);
      clearInterval(clock);
    };
  }, [syncNow, refresh, build]);

  const stops = useMemo(() => {
    const list = (run?.stops ?? []).map((s) => ({ ...s, status: local.statuses[s.id] ?? s.status }));
    return list.sort((a, b) => a.seq - b.seq);
  }, [run, local.statuses]);
  const doneCount = stops.filter((s) => s.status === 'done').length;
  const skippedCount = stops.filter((s) => s.status === 'skipped').length;
  const onsite = stops.find((s) => s.status === 'onsite' && local.visits[s.id]);
  // A lot with a problem reported goes to the back, so the app moves on to the next one it can do (issue 46). It stays
  // in the list, marked, for when the car is moved or the gate opens.
  const left = stops.filter((s) => !['done', 'skipped'].includes(s.status) && !(s.status === 'onsite' && local.visits[s.id]));
  // A lot someone else on this link is on right now (issue 54) waits at the back the same way.
  const later = (s: (typeof left)[number]) => s.status === 'problem' || s.status === 'onsite';
  const remaining = [...left.filter((s) => !later(s)), ...left.filter(later)];
  // After the close, a lot the driver started and left unfinished comes back up, so its Done can still be sent within the
  // 24 hours the office was promised (issue 71). Nothing new starts.
  const stormClosed = Boolean(run && run.storm.status !== 'active');
  const unfinished = stops.filter((s) => local.visits[s.id] && !['done', 'skipped'].includes(s.status));
  const next = (stormClosed ? (unfinished.find((s) => s.id === local.nextStopId) ?? unfinished[0]) : null) ?? onsite ?? remaining.find((s) => s.id === local.nextStopId) ?? remaining[0] ?? null;

  // Geofence: a foreground prompt only. It never records anything by itself. High accuracy only near the stop.
  const nextRef = useRef(next);
  nextRef.current = next;
  const nextId = next?.id;
  const onsiteNow = next?.status === 'onsite';
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [nextId, onsiteNow]);
  useEffect(() => {
    const at = position.current;
    const stop = nextRef.current;
    // The first fix often lands before the route has loaded, and a phone sitting still may not report again,
    // so distance is worked out again whenever the next stop changes.
    const distance = at && stop ? metersBetween(at.lat, at.lon, stop.site.lat, stop.site.lon) : null;
    setHere(distance !== null && distance <= GEOFENCE_M);
    setAwayM(distance === null ? null : Math.round(distance / 50) * 50);
  }, [nextId]);
  // Keep the screen on while the route is open, so a phone on the dash keeps showing the stop and keeps sending
  // its position. A web page can't track location with the screen off or another app in front.
  useEffect(() => {
    let lock: { release: () => Promise<void> } | null = null;
    const ask = async () => {
      try {
        if (document.visibilityState === 'visible' && 'wakeLock' in navigator) lock = await (navigator as unknown as { wakeLock: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }).wakeLock.request('screen');
      } catch {
        // Low battery mode or an older phone: the screen just sleeps as usual.
      }
    };
    void ask();
    document.addEventListener('visibilitychange', ask);
    return () => {
      document.removeEventListener('visibilitychange', ask);
      void lock?.release().catch(() => {});
    };
  }, []);
  // Location is asked for on the driver's first tap, not the moment the page opens. A phone that already allowed it
  // starts right away, so the stop distance and arrive check work from the first screen.
  const [geoOn, setGeoOn] = useState(false);
  useEffect(() => {
    void navigator.permissions?.query({ name: 'geolocation' as PermissionName }).then((p) => {
      if (p.state === 'granted') setGeoOn(true);
      // Blocked before this page opened: say so on the first screen, not after the first Arrive.
      if (p.state === 'denied') setLocationOff(true);
      geoState.current = p.state;
      setGeoAsk(p.state === 'prompt');
      p.onchange = () => {
        geoState.current = p.state;
        setGeoAsk(p.state === 'prompt');
        if (p.state === 'granted') setLocationOff(false);
      };
    }).catch(() => {});
  }, []);
  useEffect(() => {
    if (!geoOn || !('geolocation' in navigator)) return;
    let watch: number | null = null;
    let high = false;
    let lastSent = 0;
    const start = (highAccuracy: boolean) => {
      if (watch !== null) navigator.geolocation.clearWatch(watch);
      high = highAccuracy;
      watch = navigator.geolocation.watchPosition(
        (pos) => {
          const { latitude: lat, longitude: lon, accuracy: acc } = pos.coords;
          position.current = { lat, lon, acc, got: Date.now() };
          setLocationOff(false);
          const stop = nextRef.current;
          const distance = stop ? metersBetween(lat, lon, stop.site.lat, stop.site.lon) : Infinity;
          setHere(distance <= GEOFENCE_M);
          // Rounded so the screen only redraws when the number a driver reads actually changes.
          setAwayM(Number.isFinite(distance) ? Math.round(distance / 50) * 50 : null);
          if (distance <= NEAR_M !== high) start(distance <= NEAR_M);
          if (Date.now() - lastSent > POSITION_EVERY_MS && document.visibilityState === 'visible') {
            lastSent = Date.now();
            fetch(`/api/d/${token}/position`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lat, lon, acc, at: nowIso() }) }).catch(() => {});
          }
        },
        (err) => {
          if (err.code === err.PERMISSION_DENIED) setLocationOff(true);
        },
        { enableHighAccuracy: highAccuracy, maximumAge: 15000, timeout: 20000 },
      );
    };
    start(false);
    // Back from the maps app or a locked screen: the browser paused location, so ask again rather than trust the old fix.
    const back = () => {
      if (document.visibilityState === 'visible') start(true);
    };
    document.addEventListener('visibilitychange', back);
    return () => {
      document.removeEventListener('visibilitychange', back);
      if (watch !== null) navigator.geolocation.clearWatch(watch);
    };
  }, [token, geoOn]);

  // Taps run strictly in order. Each one commits to the phone before the screen changes.
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const inOrder = (fn: () => Promise<void>) => {
    busy.current++;
    chain.current = chain.current.then(fn).catch(() => flashToast(translate(langRef.current, 'save_failed'))).finally(() => busy.current--);
  };

  const apply = async (next: LocalState, actions: Record<string, unknown>[] = [], photo?: { blob: Blob; meta: Record<string, string>; view?: Blob | null }) => {
    generation.current++;
    await commit({ token, localKey, local: next, actions, photo });
    generation.current++;
    localRef.current = next;
    setLocal(next);
    if (actions.length || photo) {
      setSync('saved');
      buzz();
      void syncNow();
    }
  };

  const action = (fields: Record<string, unknown>) => ({ client_uuid: uuid(), at: nowIso(), ...fields });
  const usable = (p: { lat: number; lon: number; acc: number; got: number } | null) => (p && Date.now() - p.got <= FIX_FRESH_MS && p.acc <= FIX_MAX_ACC_M ? { lat: p.lat, lon: p.lon, acc: p.acc } : null);
  /**
   * Where the driver is right now, for a visit's record (issue 184). A recent, close-enough fix is used as is; otherwise
   * the phone is asked for a new one, for a few seconds at most. Never an old position: no GPS is better than wrong GPS.
   */
  const freshFix = async (): Promise<{ lat: number; lon: number; acc: number } | null> => {
    const now = usable(position.current);
    if (now || !('geolocation' in navigator)) return now;
    // Location is blocked: no "getting your location" note, there's nothing to wait for.
    if (geoState.current !== 'denied') flashToast(t('location_finding'));
    return new Promise((resolve) => {
      const give = (v: { lat: number; lon: number; acc: number } | null) => { clearTimeout(timer); resolve(v); };
      // The phone's "allow location?" question may still be on screen: give the driver time to answer it.
      const extra = geoState.current !== 'granted' && !promptWaited.current ? FIX_PROMPT_MS : 0;
      if (extra) promptWaited.current = true;
      const timer = setTimeout(() => give(usable(position.current)), FIX_WAIT_MS + 500 + extra);
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          position.current = { lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy, got: Date.now() };
          give(usable(position.current));
        },
        (err) => {
          if (err.code === err.PERMISSION_DENIED) setLocationOff(true);
          give(usable(position.current));
        },
        { enableHighAccuracy: true, maximumAge: 0, timeout: FIX_WAIT_MS },
      );
    });
  };

  const navigate = (stop: Stop) => {
    setGeoOn(true);
    window.open(navUrl(stop.site.lat, stop.site.lon), '_blank', 'noopener');
    if (stop.status !== 'open') return;
    const queued = action({ kind: 'enroute', run_stop_id: stop.id });
    inOrder(() => apply({ ...localRef.current, statuses: { ...localRef.current.statuses, [stop.id]: 'enroute' } }, [queued]));
  };

  const arrive = (stop: Stop) => {
    setGeoOn(true);
    const visit = uuid();
    const at = nowIso();
    inOrder(async () => {
      const open = localRef.current.visits[stop.id];
      // A double tap records one arrival, so it doesn't wait for a second fix.
      if (open && localRef.current.statuses[stop.id] === 'onsite') return;
      const fix = await freshFix();
      const queued = action({ at, kind: 'arrive', run_stop_id: stop.id, visit_client_uuid: visit, gps: fix });
      if (open) {
        // Coming back after reporting a Problem resumes the same visit.
        await apply({ ...localRef.current, statuses: { ...localRef.current.statuses, [stop.id]: 'onsite' }, nextStopId: null }, [action({ at, kind: 'arrive', run_stop_id: stop.id, visit_client_uuid: open.visit, gps: fix })]);
        return;
      }
      await apply({
        ...localRef.current,
        visits: { ...localRef.current.visits, [stop.id]: { visit, arrived_at: at, depth: null, services: stop.services, salt: 0, before: false, after: false } },
        statuses: { ...localRef.current.statuses, [stop.id]: 'onsite' },
        nextStopId: null,
        last: { stopId: stop.id, visit, at: Date.now() },
      }, [queued]);
    });
  };

  const patchVisit = (stopId: string, patch: Partial<LocalVisit>) => {
    inOrder(async () => {
      const v = localRef.current.visits[stopId];
      if (v) await apply({ ...localRef.current, visits: { ...localRef.current.visits, [stopId]: { ...v, ...patch } } });
    });
  };

  const onPhoto = (stop: Stop, phase: 'before' | 'after', e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    // Checked before the photo counts as taken: the server would refuse these, and only after the driver had left (issue 56).
    if (file.type && !file.type.startsWith('image/')) return flashToast(t('photo_not_image'));
    if (file.size > MAX_PHOTO_BYTES) return flashToast(t('photo_too_big'));
    const takenAt = nowIso();
    // HEIC (iPhones, and Androids set to high efficiency) is kept as is, plus a JPEG copy the office and the PDF can show.
    const viewing = heifViewCopy(file);
    inOrder(async () => {
      const view = await viewing;
      const v = localRef.current.visits[stop.id];
      if (!v) return;
      // Stored as the original bytes: no compression, so full resolution and EXIF reach the server.
      const meta = { client_uuid: uuid(), visit_client_uuid: v.visit, phase, taken_at: takenAt };
      // A retake is kept too, as more evidence, and the button says how many there are.
      const n = (phase === 'before' ? v.beforeN ?? (v.before ? 1 : 0) : v.afterN ?? (v.after ? 1 : 0)) + 1;
      await apply({ ...localRef.current, visits: { ...localRef.current.visits, [stop.id]: { ...v, ...(phase === 'before' ? { before: true, beforeN: n } : { after: true, afterN: n }) } } }, [], { blob: file, meta, view });
      flashToast(n > 1 ? t('photo_again', { n }) : t('photo_saved'));
    });
  };

  const chooseDepth = (stop: Stop, depth: number) => {
    const at = nowIso();
    inOrder(async () => {
      const v = localRef.current.visits[stop.id];
      if (!v) return;
      const fix = usable(position.current);
      await apply({ ...localRef.current, depthGiven: true, visits: { ...localRef.current.visits, [stop.id]: { ...v, depth } } }, [action({ at, kind: 'depth', run_stop_id: stop.id, visit_client_uuid: v.visit, depth_in: depth, gps: fix })]);
    });
  };

  const done = (stop: Stop) => {
    const at = nowIso();
    inOrder(async () => {
      const v = localRef.current.visits[stop.id];
      if (!v) return; // A double tap on Done records one departure.
      const fix = await freshFix();
      const salt = v.salt > 0 && stop.salt_unit && v.services.includes('salt') ? [{ unit: stop.salt_unit, qty: v.salt }] : null;
      const { [stop.id]: _finished, ...visits } = localRef.current.visits;
      await apply(
        { ...localRef.current, visits, statuses: { ...localRef.current.statuses, [stop.id]: 'done' }, last: { stopId: stop.id, visit: v.visit, at: Date.now() } },
        [action({ at, kind: 'done', run_stop_id: stop.id, visit_client_uuid: v.visit, services: v.services, depth_in: v.depth, salt, gps: fix, photos_coming: Number(v.before) + Number(v.after) })],
      );
    });
  };

  const undo = () => {
    const at = nowIso();
    inOrder(async () => {
      const last = localRef.current.last;
      if (!last) return;
      const { [last.stopId]: _gone, ...visits } = localRef.current.visits;
      await apply({ ...localRef.current, visits, statuses: { ...localRef.current.statuses, [last.stopId]: 'open' }, last: null }, [action({ at, kind: 'undo_last', run_stop_id: last.stopId, visit_client_uuid: last.visit })]);
      flashToast(t('undone'));
    });
  };

  const sendProblem = (stop: Stop, kind: string, voice: Blob | null, note: string) => {
    const client_uuid = uuid();
    const queued = action({ client_uuid, kind: 'problem', run_stop_id: stop.id, problem: kind, note: note.trim() || null });
    inOrder(async () => {
      await apply(
        // On site, the driver may sort it out and finish, so it stays the current stop. From the road (a locked gate,
        // a car in the drive) the app moves on to the next lot it can do (issue 46).
        { ...localRef.current, statuses: { ...localRef.current.statuses, [stop.id]: kind === 'skip' ? 'skipped' : 'problem' }, nextStopId: localRef.current.visits[stop.id] ? stop.id : localRef.current.nextStopId === stop.id ? null : localRef.current.nextStopId },
        [queued],
        voice ? { blob: voice, meta: { client_uuid: uuid(), phase: 'voice', problem_client_uuid: client_uuid } } : undefined,
      );
      setShowProblem(false);
      flashToast(t('problem_sent'));
    });
  };

  if (dead) {
    return (
      <Shell>
        <div className="flex min-h-[70vh] flex-col items-center justify-center p-6 text-center" data-testid="link-dead">
          <h1 className="text-3xl font-bold">{t('link_dead_title')}</h1>
          <p className="mt-4 text-xl text-slate-200" data-testid="link-dead-body">{sync !== 'synced' && !uploadsRefused ? t('link_dead_sending') : t('link_dead_body')}</p>
        </div>
      </Shell>
    );
  }
  if (!run) {
    return (
      <Shell>
        <div className="flex min-h-[70vh] items-center justify-center p-6 text-center text-xl" data-testid="loading">
          {noCache ? t('offline_loading') : '...'}
        </div>
      </Shell>
    );
  }

  const badge = offline ? t('no_signal') : { saved: t('saved'), sending: t('sending'), synced: t('synced') }[sync];
  const needDepth = !run.has_reported_depth && !local.depthGiven;
  const canUndo = local.last && Date.now() - local.last.at < UNDO_MS;
  void tick;
  const onSiteView = Boolean(next && (next.status === 'onsite' || stormClosed) && local.visits[next.id] && !showProblem);

  return (
    <Shell>
      <header className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-slate-950 px-4 py-3">
        <div className="min-w-0">
          <div className="font-display truncate text-xl font-bold">{run.storm.name}</div>
          <div className="text-base text-slate-200" data-testid="progress">{skippedCount ? t('of_done_skipped', { d: doneCount, s: skippedCount, n: stops.length }) : t('of_done', { d: doneCount, n: stops.length })}</div>
        </div>
        <div className="flex items-center gap-2">
          <span data-testid="sync-badge" aria-live="polite" data-state={sync} data-offline={offline ? 'yes' : undefined} className={cn('shrink-0 whitespace-nowrap rounded-full px-3 py-2 text-sm font-bold', offline ? 'bg-amber-300 text-black' : sync === 'synced' ? 'bg-emerald-400 text-black' : sync === 'sending' ? 'bg-sky-300 text-black' : 'bg-amber-300 text-black')}>{badge}</span>
          {run.office_phone ? <a href={`tel:${run.office_phone}`} className="inline-flex min-h-[60px] items-center rounded-xl bg-slate-700 px-4 text-center text-base font-bold text-white [overflow-wrap:normal]" data-testid="call-office">{t('call_office')}</a> : null}
        </div>
      </header>

      {/* On site the driver is already at the lot, so these banners give way to a small line in the stop card: they can't push salt and Services under the Done panel (issue 211). */}
      {offline ? <div role="status" className="mx-4 mb-2 rounded-lg bg-slate-800 p-3 text-base text-white" data-testid="no-signal">{t('no_signal_note')}</div> : null}
      {geoAsk && !locationOff && !onSiteView ? <div className="mx-4 mb-2 rounded-lg bg-slate-800 p-3 text-base text-white" data-testid="location-ask">{t('location_ask')}</div> : null}
      {locationOff && !onSiteView ? <div role="alert" className="mx-4 mb-2 rounded-lg bg-amber-300 p-3 text-base font-semibold text-black" data-testid="location-off">{t('location_off')}<details className="mt-2 text-base font-normal" data-testid="location-how"><summary className="flex min-h-[48px] cursor-pointer list-none items-center justify-between rounded-lg bg-black/10 px-3 font-bold">{t('location_how')}<span aria-hidden="true">▾</span></summary><p className="mt-2">{t('location_steps')}</p></details></div> : null}
      {/* Always mounted, so a screen reader hears every toast, not only ones it happened to catch appearing (issue 158). */}
      {/* Off the on-site card only, so it never pushes the stop's buttons down (issue 211). */}
      {run.long_shift_hours && !onSiteView ? <div className="mx-4 mb-2 rounded-lg bg-slate-800 p-3 text-base text-amber-300" data-testid="fatigue-note">{t('fatigue_note', { h: Math.floor(run.long_shift_hours) })}</div> : null}
      {/* It floats over the header bar, so it never pushes the buttons a driver is about to tap (issue 211) or hides the lot's name (issue 214). */}
      <div role="status" aria-live="polite" data-testid="toast-region" className="pointer-events-none fixed inset-x-0 top-2 z-20">{toast ? <div className="mx-4 rounded-lg bg-sky-300 p-3 text-center text-lg font-bold text-black shadow-lg">{toast}</div> : null}</div>

      {here && next && next.status !== 'onsite' && run.storm.status === 'active' ? (
        <button type="button" onClick={() => arrive(next)} className={cn(bigButtonClass('go', 'tall'), 'mx-4 mb-3 w-[calc(100%-2rem)]')} data-testid="geofence-banner">{t('here_arrive')}</button>
      ) : null}

      <main className="space-y-4 px-4 pb-8">
        {!next ? (
          <div className="rounded-lg bg-slate-800 p-8 text-center text-2xl font-bold" data-testid="all-done">
            {/* The page's heading once the route is done, for screen readers too (issue 135). */}
            <h1 className="text-2xl font-bold">{t('all_done')}</h1>
            {sync !== 'synced' ? <p className="mt-3 text-lg font-medium text-amber-300" data-testid="keep-open">{t('keep_open')}</p> : null}
          </div>
        ) : (next.status === 'onsite' || stormClosed) && local.visits[next.id] ? (
          showProblem ? (
            <ProblemPanel t={t} onCancel={() => setShowProblem(false)} onSend={(k, v, note) => sendProblem(next, k, v, note)} />
          ) : (
            <OnSite
              t={t}
              stop={next}
              visit={local.visits[next.id]!}
              needDepth={needDepth}
              locationOff={locationOff}
              onPhoto={(p, e) => onPhoto(next, p, e)}
              onDepth={(d) => chooseDepth(next, d)}
              onServices={(services) => patchVisit(next.id, { services })}
              onSalt={(salt) => patchVisit(next.id, { salt })}
              onDone={() => done(next)}
              onProblem={() => setShowProblem(true)}
            />
          )
        ) : run.storm.status !== 'active' ? (
          // Closed: work already started above can still be finished, but nothing new starts (issue 53).
          <div className="rounded-lg bg-slate-800 p-6 text-center" data-testid="storm-closed">
            <h1 className="text-2xl font-bold">{t('storm_closed_title')}</h1>
            <p className="mt-3 text-lg text-slate-200">{t('storm_closed_body')}</p>
            {sync !== 'synced' ? <p className="mt-3 text-lg font-medium text-amber-300">{t('keep_open')}</p> : null}
          </div>
        ) : next.status === 'onsite' ? (
          // Another phone on this link is on site here (issue 54).
          <div className="rounded-lg bg-slate-800 p-6 text-center text-xl font-bold" data-testid="stop-taken">{t('stop_taken')}</div>
        ) : showProblem ? (
          <ProblemPanel t={t} onCancel={() => setShowProblem(false)} onSend={(k, v, note) => sendProblem(next, k, v, note)} />
        ) : (
          <NextStop t={t} token={token} stop={next} awayM={awayM} index={stops.findIndex((x) => x.id === next.id) + 1} total={stops.length} onNavigate={() => navigate(next)} onArrive={() => arrive(next)} onProblem={() => setShowProblem(true)} />
        )}

        {canUndo ? <BigButton className="w-full" onClick={undo} data-testid="undo">{t('undo_last')}</BigButton> : null}

        {/* Under the stop, so Arrive stays on the first screen of a small phone. */}
        {tips && !onSiteView ? <div className="rounded-lg bg-slate-800 p-3 text-base text-white" data-testid="driver-tips"><p>{t('tip_home')}</p><p className="mt-2">{t('tip_screen')}</p><button type="button" className="mt-2 min-h-[60px] min-w-[60px] rounded-lg bg-slate-600 px-5 font-bold" data-testid="driver-tips-ok" onClick={hideTips}>{t('got_it')}</button></div> : null}

        {next && next.status !== 'onsite' && run.storm.status === 'active' && remaining.length > 1 ? (
          <section>
            <h2 className="mb-2 text-lg font-bold">{t('remaining')}</h2>
            <ul className="space-y-2">
              {remaining.filter((s) => s.id !== next.id).map((s) => (
                <li key={s.id}>
                  <button type="button" onClick={() => saveLocal({ ...localRef.current, nextStopId: s.id })} className="min-h-[64px] w-full rounded-xl bg-slate-800 p-3 text-left text-lg" data-testid="other-stop">
                    <div className="font-bold">{s.site.label}</div>
                    <div className="text-base text-slate-200">{s.site.address}</div>
                    {s.status === 'problem' ? <div className="text-base font-semibold text-amber-300" data-testid="other-stop-problem">{t('problem_reported')}</div> : null}
                    {s.status === 'onsite' ? <div className="text-base font-semibold text-sky-300" data-testid="other-stop-taken">{t('stop_taken')}</div> : null}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </main>
    </Shell>
  );
}

const Shell = ({ children }: { children: React.ReactNode }) => <div className="min-h-dvh bg-slate-950 text-white">{children}</div>;

type T = (key: DictKey, vars?: Record<string, string | number>) => string;
/** A pin's kind in the driver's language (issue 145), not the stored word. */
const PIN_KEYS = new Set(['stake', 'pile', 'ada', 'entrance', 'hazard', 'other']);
const pinWord = (t: T, kind: string | null) => (kind && PIN_KEYS.has(kind) ? t(`pin_${kind}` as DictKey) : (kind ?? t('pin_other')));

function NextStop({ t, token, stop, awayM, index, total, onNavigate, onArrive, onProblem }: { t: T; token: string; stop: Stop; awayM: number | null; index: number; total: number; onNavigate: () => void; onArrive: () => void; onProblem: () => void }) {
  // At the lot, "0 ft away" reads like a glitch (issue 221).
  const away = awayM === null ? null : awayM < 30 ? t('you_are_here') : (({ d, unit }) => t(unit === 'ft' ? 'away_ft' : 'away_mi', { d }))(usDistance(awayM));
  return (
    <section className="rounded-lg bg-slate-800 p-4" data-testid="next-stop">
      <div className="flex items-baseline justify-between gap-2">
        <div className="font-display text-base font-bold uppercase tracking-wider text-beacon">{t('next_stop')}</div>
        <div className="text-base text-slate-300" data-testid="stop-n">{t('stop_n', { i: index, n: total })}</div>
      </div>
      <h1 className="mt-1 text-3xl font-bold" data-testid="stop-label">{stop.site.label}</h1>
      <p className="mt-1 text-xl text-slate-100">{stop.site.address}</p>
      {away ? <p className="mt-1 text-lg font-bold text-sky-300" data-testid="away">{away}</p> : null}
      <div className="mt-3 flex flex-wrap gap-2 text-base">
        {/* A driver needs "do this first", not the office's priority number (issue 80). */}
        {stop.site.priority === 1 ? <span className="rounded-lg bg-amber-300 px-3 py-2 font-bold text-black" data-testid="priority">{t('do_first')}</span> : null}
        {stop.site.not_before ? <span className="rounded-lg bg-slate-700 px-3 py-2" data-testid="not-before-tag">{t('not_before')} {clock12(stop.site.not_before)}</span> : null}
        {stop.site.open_by ? <span className="rounded-lg bg-slate-700 px-3 py-2">{t('window')} {clock12(stop.site.open_by)}</span> : null}
        {stop.pins.map((p) => <span key={p.id} className="rounded-lg bg-slate-700 px-3 py-2">{pinWord(t, p.kind)}{p.note ? `: ${p.note}` : ''}</span>)}
      </div>
      {stop.site.notes ? <p className="mt-3 text-lg text-slate-100"><b>{t('notes')}:</b> {stop.site.notes}</p> : null}
      <div className="mt-4 grid gap-3">
        <BigButton onClick={onNavigate} data-testid="navigate">{t('navigate')}</BigButton>
        <BigButton tone="go" height="tall" onClick={onArrive} data-testid="arrive">{t('arrive')}</BigButton>
        <BigButton tone="warn" onClick={onProblem} data-testid="problem">{t('problem')}</BigButton>
      </div>
      {/* Hazard photos sit under the buttons as thumbnails, so Arrive never scrolls off the screen. */}
      {stop.pins.some((p) => p.has_photo) ? (
        <div className="mt-4 grid grid-cols-3 gap-2">
          {stop.pins.filter((p) => p.has_photo).map((p) => (
            <figure key={p.id} className="m-0">
              <img src={`/api/d/${token}/pins/${p.id}`} alt={[pinWord(t, p.kind), p.note].filter(Boolean).join(': ')} className="h-24 w-full rounded-lg object-cover" data-testid={`driver-pin-${p.id}`} />
              <figcaption className="mt-1 truncate text-sm text-slate-300">{pinWord(t, p.kind)}</figcaption>
            </figure>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function PhotoButton({ label, done, count = done ? 1 : 0, testId, className, hint, onChange }: { label: string; done: boolean; count?: number; testId: string; className?: string; hint?: ReactNode; onChange: (e: ChangeEvent<HTMLInputElement>) => void }) {
  return (
    <label className={cn(bigButtonClass(done ? 'on' : 'plain', 'tall'), 'w-full cursor-pointer', hint ? 'flex-col gap-0.5 py-1' : '', className)}>
      <span>{done ? `✓ ${label}${count > 1 ? ` (${count})` : ''}` : label}</span>
      {hint}
      <input type="file" accept="image/*" capture="environment" className="sr-only" data-testid={testId} onChange={onChange} />
    </label>
  );
}

function OnSite(p: { t: T; stop: Stop; visit: LocalVisit; needDepth: boolean; locationOff: boolean; onPhoto: (phase: 'before' | 'after', e: ChangeEvent<HTMLInputElement>) => void; onDepth: (d: number) => void; onServices: (s: string[]) => void; onSalt: (n: number) => void; onDone: () => void; onProblem: () => void }) {
  const { t, stop, visit } = p;
  const blocked = p.needDepth && visit.depth === null;
  // Done with nothing ticked priced the visit at $0 with no reason given (issue 2).
  const noService = stop.services.length > 0 && !visit.services.some((s) => stop.services.includes(s));
  return (
    <section className="space-y-3 rounded-lg bg-slate-800 p-4" data-testid="onsite">
      <h1 className="font-display text-3xl font-bold leading-tight">{stop.site.label}</h1>
      {p.locationOff ? <p role="alert" className="-mt-2 text-base font-semibold text-amber-300" data-testid="location-off">{t('location_off_short')}</p> : null}
      <PhotoButton label={t('before_photo')} done={visit.before} count={visit.beforeN} testId="before-photo" onChange={(e) => p.onPhoto('before', e)} />
      <div>
        <h2 className="mb-2 text-lg font-bold">{p.needDepth ? t('depth_required') : t('depth')}</h2>
        <div className="grid grid-cols-5 gap-2">
          {DEPTHS.map((d) => (
            <BigButton key={d} tone={visit.depth === d ? 'on' : 'plain'} aria-pressed={visit.depth === d} className={cn('px-1', visit.depth === d && 'ring-4 ring-white')} onClick={() => p.onDepth(d)} data-testid={`depth-${d}`}>{d === 12 ? '12+' : d}&quot;</BigButton>
          ))}
        </div>
      </div>
      {/* Salt sits right after depth, one compact row; its scroll margin keeps it above the After photo panel when scrolled to (issue 211). */}
      {stop.ration_areas ? <p className="-mb-1 text-base font-semibold text-amber-300" data-testid="ration-note">{t('ration_note', { areas: stop.ration_areas.length ? stop.ration_areas.map((a) => t(`area_${a}` as DictKey)).join(', ') : t('area_priority') })}</p> : null}
      {stop.salt_unit ? (
        <div className="flex scroll-mb-52 items-center gap-3" data-testid="salt-row">
          <h2 className="min-w-0 flex-1 text-lg font-bold leading-tight">{t('salt')} <span className="block text-base font-medium text-slate-300">{UNIT_KEY[stop.salt_unit] ? t(UNIT_KEY[stop.salt_unit]!) : stop.salt_unit}</span></h2>
          <BigButton className="w-16 text-3xl" aria-label={`${t('salt')} -1`} onClick={() => p.onSalt(Math.max(0, visit.salt - 1))} data-testid="salt-minus">−</BigButton>
          <span className="w-12 text-center text-3xl font-bold" data-testid="salt-qty">{visit.salt}</span>
          <BigButton className="w-16 text-3xl" aria-label={`${t('salt')} +1`} onClick={() => p.onSalt(visit.salt + 1)} data-testid="salt-plus">+</BigButton>
        </div>
      ) : null}
      {/* The label sits beside the chips, so on a salt lot they still clear the After photo panel at 390x664 (issue 241). */}
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-1 text-lg font-bold">{t('services')}</h2>
        <div className="contents">
          {stop.services.map((s) => {
            const on = visit.services.includes(s);
            // Every service starts ticked. The check mark and pressed state show that, so a tap that un-ticks one is seen.
            return <BigButton key={s} tone={on ? 'on' : 'plain'} aria-pressed={on} className={cn('scroll-mb-52', on && 'ring-4 ring-white')} onClick={() => p.onServices(on ? visit.services.filter((x) => x !== s) : [...visit.services, s])} data-testid={`service-${s}`}>{on ? '✓ ' : ''}{({ plow: t('service_plow'), salt: t('service_salt'), walks: t('service_walks'), haul: t('service_haul') } as Record<string, string>)[s] ?? s}</BigButton>;
          })}
        </div>
      </div>
      <div className="sticky bottom-0 -mx-4 space-y-2 bg-slate-800 px-4 pb-3 pt-2 shadow-[0_-10px_16px_rgba(0,0,0,0.4)]">
        {/* Side by side, so the panel takes one row of a phone's screen, not two (issue 215). */}
        <div className="grid grid-cols-2 gap-2">
          {/* The warning rides inside the button instead of its own line under the panel (issue 241). */}
          <PhotoButton label={t('after_photo')} done={visit.after} count={visit.afterN} testId="after-photo" className="px-2 text-2xl leading-tight" hint={!visit.after ? <span className="text-sm font-semibold leading-tight text-amber-300" data-testid="no-photo-hint">{t('no_after_photo_short')}</span> : null} onChange={(e) => p.onPhoto('after', e)} />
          <BigButton tone="done" height="tall" className="w-full px-2 text-2xl" disabled={blocked || noService} onClick={p.onDone} data-testid="done">{t('done')}</BigButton>
        </div>
        {noService ? <p className="text-center text-base font-bold text-amber-300" data-testid="no-service-hint">{t('no_service')}</p> : null}
      </div>
      <BigButton tone="warn" className="w-full" onClick={p.onProblem} data-testid="problem">{t('problem')}</BigButton>
    </section>
  );
}

const UNIT_KEY: Record<string, 'unit_bag50lb' | 'unit_lb' | 'unit_ton' | 'unit_application'> = { bag50lb: 'unit_bag50lb', lb: 'unit_lb', ton: 'unit_ton', application: 'unit_application' };

function ProblemPanel({ t, onCancel, onSend }: { t: T; onCancel: () => void; onSend: (kind: string, voice: Blob | null, note: string) => void }) {
  const [voice, setVoice] = useState<Blob | null>(null);
  // A kind is picked first, then sent with a typed note and the voice note, so one stray tap doesn't report damage.
  const [kind, setKind] = useState<'blocked' | 'breakdown' | 'skip' | 'damage' | null>(null);
  const [note, setNote] = useState('');
  const [recording, setRecording] = useState(false);
  // One report per tap, however fast the second tap comes (issue 55). A ref, because two taps can land before a re-render.
  const sent = useRef(false);
  const [sending, setSending] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const canRecord = typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);

  const toggle = async () => {
    if (recording) {
      recorder.current?.stop();
      setRecording(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks: Blob[] = [];
      const r = new MediaRecorder(stream);
      r.ondataavailable = (e) => chunks.push(e.data);
      r.onstop = () => {
        setVoice(new Blob(chunks, { type: r.mimeType }));
        stream.getTracks().forEach((track) => track.stop());
      };
      r.start();
      recorder.current = r;
      setRecording(true);
    } catch {
      setRecording(false);
    }
  };

  return (
    <section className="space-y-3 rounded-lg bg-slate-800 p-4" data-testid="problem-panel">
      <h1 className="text-2xl font-bold">{t('problem')}</h1>
      {kind ? (
        <>
          <p className="text-xl font-bold" data-testid="problem-kind">{t(kind)}</p>
          <label className="block text-lg">
            {t('problem_note')}
            <textarea className="mt-1 block w-full rounded-lg bg-slate-900 p-3 text-lg text-white" rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} data-testid="problem-note" />
          </label>
          {canRecord ? <BigButton tone={recording ? 'warn' : voice ? 'on' : 'plain'} className="w-full" onClick={() => void toggle()}>{recording ? t('stop_recording') : voice ? `✓ ${t('voice_note')}` : t('voice_note')}</BigButton> : null}
          <BigButton tone="warn" height="tall" className="w-full" disabled={recording || sending} onClick={() => {
            if (sent.current) return;
            sent.current = true;
            setSending(true);
            onSend(kind, voice, note);
          }} data-testid="problem-send">{t('send_problem_kind', { k: t(kind) })}</BigButton>
          <BigButton className="w-full" onClick={() => setKind(null)}>{t('back')}</BigButton>
        </>
      ) : (
        <>
          {(['blocked', 'breakdown', 'skip', 'damage'] as const).map((k) => (
            <BigButton key={k} tone="warn" height="tall" className="w-full" onClick={() => setKind(k)} data-testid={`problem-${k}`}>{t(k)}</BigButton>
          ))}
          <BigButton className="w-full" onClick={onCancel}>{t('back')}</BigButton>
        </>
      )}
    </section>
  );
}

