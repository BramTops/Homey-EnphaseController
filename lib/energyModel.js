/* eslint-disable max-classes-per-file, no-nested-ternary */

'use strict';

/**
 * Energy model: the one place for sign conventions, unit conversions, derivations, freshness rules and battery
 * energy counters of the per-gateway state snapshot. No network, no Homey objects: callers feed raw gateway
 * responses in and get a frozen snapshot out.
 *
 * Portions adapted from nklerk/nl.nielsdeklerk.enphase @728201bf, MIT License, Copyright (c) 2026 Niels de Klerk
 * (grid-tie status detection, the `devices:` key quirk, the milliwatt battery power key and the sign flip).
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation
 * the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
 * to permit persons to whom the Software is furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions
 * of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
 * TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
 * THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
 * CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
 * DEALINGS IN THE SOFTWARE.
 *
 * Conventions (snapshot, Homey side):
 *  - power in W, energy in kWh, SoC in %; timestamps are epoch milliseconds.
 *  - gridW: + import, - export. Source: net-consumption CT `activePower`, + = import. This matches the legacy
 *    homeload behaviour; upstream marks the sign as not verified against a clear import/export event.
 *  - batteryW: + charging, - discharging. The gateway reports the opposite (raw + = discharging, - = charging,
 *    confirmed once against the Enlighten live view by upstream, consistent with the Enphase brief's livedata
 *    sample). The flip happens exactly once, in parseBatteryPower().
 *  - solarW is clamped >= 0 BEFORE any derivation (production CT can read slightly negative at night).
 *  - homeW is clamped >= 0. Measured: total-consumption CT. Derived: solarW + gridW - batteryW. A negative raw
 *    result means the inputs were sampled at slightly different moments (timing skew), not negative consumption.
 *  - null = unknown/unreadable. Zero is a valid measured idle value and the value of a known-absent battery.
 *  - Per-phase values (snapshot.phases) come from the `channels[]` of the same meter readings and follow the
 *    aggregate rules (same signs, solar and home clamped >= 0). `count` is the number of phases seen (null =
 *    unknown yet, 0 = definitively not available). Home per phase is the total CT when configured, otherwise
 *    solar + grid per phase, and only on a system known to have no battery: how a battery splits over the phases is
 *    not known, so there is no per-phase value to subtract.
 */

const SLOW_INTERVAL_SECONDS = 120;
const MAX_PHASES = 3;
const GRID_SIGN = 1; // net-consumption activePower: + = import
const BATTERY_SIGN = -1; // raw gateway battery power -> Homey (+ charging)

// Freshness: stale begins after at most three expected update intervals of the source. The expected
// interval is the fast tier interval, or the source's measured cadence when the gateway updates slower than we
// poll. Gateway reading timestamps are used where present (an old report stays stale even if HTTP succeeded).
const MIN_STALE_MS = 15000;
const MAX_STALE_MS = 900000; // Enphase brief: several gateway aggregates update only every 5 minutes
const PRODUCTION_MIN_STALE_MS = 360000; // 3 x the 120 s slow tier
const INVENTORY_GRID_REFRESH_MS = 20000; // must match app.js
const INVENTORY_STALE_MS = 180000; // 3 x the 60 s inventory refresh while a battery is present
const INVENTORY_ABSENT_STALE_MS = 1800000; // 3 x the 10 min re-detection cadence when no battery or controller was found
const MAX_FUTURE_SKEW_MS = 600000; // reading timestamps further ahead than this are treated as gateway clock errors
// A gateway clock that runs behind ours (or a CT that reports a fixed delay) makes every reading look old. A meter
// timestamp that advances while lagging at most this much counts from when we received it; one that stops advancing ages.
const MAX_CLOCK_LAG_MS = 120000;

// Battery counters
const PERSIST_INTERVAL_MS = 60000;
const MAX_METER_KW = 25; // plausibility bound for a storage-meter counter jump
const VOTES_REQUIRED = 3; // consistent direction observations before storage-meter counters are trusted

const monoMs = () => Number(process.hrtime.bigint() / 1000000n);
const finite = (v) => (typeof v === 'number' && Number.isFinite(v));
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, digits) => {
  if (!finite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};

/**
 * Gateway reading timestamp (epoch seconds, or milliseconds) -> epoch ms. A timestamp unreasonably far in the future
 * is a clock error and falls back to the collection time; an old timestamp is kept so the reading goes stale.
 */
function readingTimeMs(value, receivedAt) {
  const n = num(value);
  if (n === null || n <= 0) return receivedAt;
  const ms = n > 1e11 ? n : n * 1000;
  if (ms - receivedAt > MAX_FUTURE_SKEW_MS) return receivedAt;
  return Math.min(ms, receivedAt);
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    Object.keys(obj).forEach((k) => deepFreeze(obj[k]));
  }
  return obj;
}

// Readings carry only an eid; role lives in /ivp/meters. A generic `consumption` CT (older firmware) is ambiguous
// between grid and home, so without a typed meter gridMeter/homeMeter stay null. `ignoreProduction` handles a
// production CT reported enabled with no clamps installed.
function classifyMeters(list, { ignoreProduction = false } = {}) {
  const out = {
    known: false, production: null, net: null, total: null, generic: null, storage: null, readable: false,
  };
  if (Array.isArray(list)) {
    out.known = true;
    const roleOf = {
      production: 'production', 'net-consumption': 'net', 'total-consumption': 'total', consumption: 'generic', storage: 'storage',
    };
    for (const m of list) {
      if (!m || m.eid === undefined || m.eid === null) continue;
      const role = roleOf[m.measurementType];
      if (role && !out[role]) out[role] = { eid: m.eid, enabled: m.state === 'enabled' };
    }
    if (ignoreProduction && out.production) out.production.enabled = false;
    out.readable = [out.production, out.net, out.total, out.storage].some((r) => r && r.enabled);
  }
  const on = (r) => !!(r && r.enabled);
  const ambiguous = on(out.generic);
  out.has = {
    productionMeter: out.known ? on(out.production) : null,
    gridMeter: out.known ? (on(out.net) ? true : (ambiguous && !out.net ? null : false)) : null,
    homeMeter: out.known ? (on(out.total) ? true : (ambiguous && !out.total ? null : false)) : null,
  };
  return out;
}

function parsePhases(channels) {
  if (!Array.isArray(channels) || channels.length < 2) return null;
  return channels.slice(0, MAX_PHASES).map((c) => ({
    w: c ? num(c.activePower) : null,
    v: c ? num(c.voltage) : null,
  }));
}

function parseMeterReadings(json, cfg, receivedAt) {
  if (!Array.isArray(json)) throw new Error('Meter readings response is not a list');
  const roles = {
    production: null, net: null, total: null, storage: null,
  };
  Object.keys(roles).forEach((role) => {
    const rec = cfg[role];
    if (!rec || !rec.enabled) return;
    const entry = json.find((e) => e && e.eid === rec.eid);
    if (!entry) return;
    const dlvd = num(entry.actEnergyDlvd);
    const rcvd = num(entry.actEnergyRcvd);
    roles[role] = {
      eid: rec.eid,
      w: num(entry.activePower),
      dlvd: dlvd === null ? null : dlvd / 1000,
      rcvd: rcvd === null ? null : rcvd / 1000,
      observedAt: readingTimeMs(entry.timestamp, receivedAt),
      phases: parsePhases(entry.channels),
    };
  });
  return roles;
}

// /ivp/ensemble/power: unit list is under `devices` or, on observed firmware, literal `devices:`.
// Uses `real_power_mw` (milliwatts), else `real_power_w`; upstream `realPower` fallback is unverified and omitted.
// Raw + = discharging (flipped here). One unreadable unit makes totalW null (partial sum would be wrong).
function parseBatteryPower(json) {
  if (!json || typeof json !== 'object') throw new Error('Ensemble power response is not an object');
  const list = json.devices || json['devices:'];
  if (list !== undefined && !Array.isArray(list)) throw new Error('Ensemble power device list is not a list');
  const units = (list || []).filter((d) => d && typeof d === 'object').map((d) => {
    const mw = num(d.real_power_mw);
    const watts = mw !== null ? mw / 1000 : num(d.real_power_w);
    const soc = num(d.soc);
    return {
      serial: d.serial_num !== undefined && d.serial_num !== null ? String(d.serial_num) : null,
      w: watts === null ? null : BATTERY_SIGN * watts,
      soc: soc !== null && soc >= 0 && soc <= 100 ? soc : null,
    };
  });
  const totalW = units.length > 0 && units.every((u) => u.w !== null) ? units.reduce((s, u) => s + u.w, 0) : null;
  return { units, totalW };
}

const devicesOfType = (groups, type) => {
  const g = Array.isArray(groups) ? groups.find((x) => x && x.type === type) : null;
  return g && Array.isArray(g.devices) ? g.devices.filter((d) => d && typeof d === 'object') : [];
};
const str = (v) => (typeof v === 'string' ? v : '');

// Devices that switch the house between grid and backup power and report which side it is on: the IQ System
// Controller (ENPOWER) and the IQ Meter Collar (COLLAR). The C6 Combiner Controller reports no grid fields.
function hasGridController(groups) {
  return devicesOfType(groups, 'ENPOWER').length > 0 || devicesOfType(groups, 'COLLAR').length > 0;
}

// No grid relay write is known for the IQ Meter Collar.
function hasGridRelay(groups) {
  return devicesOfType(groups, 'ENPOWER').length > 0;
}

// The requested relay position. The actual one (`mains_oper_state`) drives the grid status, see deriveGridStatus().
function deriveGridRelayClosed(groups) {
  const enpower = devicesOfType(groups, 'ENPOWER');
  if (enpower.length === 0) return null;
  const admin = str(enpower[0].mains_admin_state).toLowerCase();
  if (admin === 'closed') return true;
  if (admin === 'open') return false;
  return null;
}

// 'connected' | 'disconnected' | 'synchronizing' | 'unknown'. Never claims 'disconnected' without evidence.
// Order: ENPOWER, then COLLAR, then the batteries' own reported grid state (only used when no controller is present;
// an unreadable controller returns 'unknown' rather than falling through to batteries, which stay 'grid-tied' during outages).
//  * ENPOWER: `mains_oper_state` closed/open/open synchronizing (HA core and vincentwolsink use only `closed`),
//    `Enpwr_grid_mode` (seen: multimode-ongrid).
//  * COLLAR (pyenphase fixture 8.3.1598_collar): `admin_state_str` ENCMN_MDE_ON_GRID / ENCMN_MDE_OFF_GRID,
//    `grid_state` on_grid / off_grid / synchronizing, `mid_state` close / open. HA core notes that `grid_state` does
//    not follow real outages but `admin_state_str` does, so admin state and MID decide; `grid_state` only adds
//    'synchronizing' and is a last resort.
// Off-grid values other than ENCMN_MDE_OFF_GRID are unverified on live hardware.
function deriveGridStatus(groups) {
  const enpower = devicesOfType(groups, 'ENPOWER');
  if (enpower.length > 0) {
    const d = enpower[0];
    const oper = str(d.mains_oper_state).toLowerCase();
    const mode = str(d.Enpwr_grid_mode);
    if (/sync/.test(oper) || /sync/i.test(mode)) return 'synchronizing';
    if (oper === 'open' || /off.?grid|island/i.test(mode)) return 'disconnected';
    if (oper === 'closed' || /on.?grid/i.test(mode)) return 'connected';
    return 'unknown';
  }
  const collar = devicesOfType(groups, 'COLLAR');
  if (collar.length > 0) {
    const d = collar[0];
    const admin = str(d.admin_state_str);
    const mid = str(d.mid_state).toLowerCase();
    const grid = str(d.grid_state).toLowerCase();
    if (/off.?grid/i.test(admin) || mid === 'open') return 'disconnected';
    if (/sync/.test(grid)) return 'synchronizing';
    if (/on.?grid/i.test(admin) || mid === 'close' || mid === 'closed') return 'connected';
    if (/off.?grid/.test(grid)) return 'disconnected';
    if (/on.?grid/.test(grid)) return 'connected';
    return 'unknown';
  }
  const states = devicesOfType(groups, 'ENCHARGE').map((e) => str(e.reported_enc_grid_state)).filter(Boolean);
  if (states.length > 0) {
    if (states.every((s) => /off.?grid|island/i.test(s))) return 'disconnected';
    if (states.some((s) => /grid.?tied|on.?grid/i.test(s))) return 'connected';
  }
  return 'unknown';
}

// A response without ENCHARGE devices proves there is no battery. `part_num` and `encharge_capacity` (assumed Wh)
// are from pyenphase and unverified on our hardware, so both stay optional.
function parseInventory(json) {
  if (!Array.isArray(json)) throw new Error('Ensemble inventory response is not a list');
  const group = json.find((g) => g && g.type === 'ENCHARGE');
  const devices = group && Array.isArray(group.devices) ? group.devices : [];
  const units = devices.filter((d) => d && typeof d === 'object').map((d) => {
    const pct = num(d.percentFull);
    const cap = num(d.encharge_capacity);
    return {
      serial: d.serial_num !== undefined && d.serial_num !== null ? String(d.serial_num) : null,
      partNum: typeof d.part_num === 'string' && d.part_num ? d.part_num : null,
      capacity: cap !== null && cap > 0 ? cap : null,
      percentFull: pct !== null && pct >= 0 && pct <= 100 ? pct : null,
    };
  });
  return {
    hasBattery: units.length > 0,
    units,
    gridStatus: deriveGridStatus(json),
    gridController: hasGridController(json),
    gridRelay: hasGridRelay(json),
    gridRelayClosed: deriveGridRelayClosed(json),
  };
}

// Capacity-weighted mean when every unit's capacity is known; plain mean only when all units share one part number
// (different battery models never get an unweighted mean). Inputs must come from one source.
function aggregateSoc(socUnits, invUnits) {
  if (!socUnits || socUnits.length === 0) return null;
  const bySerial = new Map((invUnits || []).filter((u) => u.serial).map((u) => [u.serial, u]));
  let value = null;
  if (socUnits.length === 1) {
    value = socUnits[0].soc;
  } else {
    const info = socUnits.map((u) => bySerial.get(u.serial) || null);
    if (info.every((i) => i && i.capacity)) {
      const total = info.reduce((s, i) => s + i.capacity, 0);
      value = socUnits.reduce((s, u, idx) => s + u.soc * info[idx].capacity, 0) / total;
    } else if (info.every((i) => i && i.partNum) && new Set(info.map((i) => i.partNum)).size === 1) {
      value = socUnits.reduce((s, u) => s + u.soc, 0) / socUnits.length;
    }
  }
  return value === null ? null : round(clamp(value, 0, 100), 1);
}

/**
 * Battery lifetime counters per gateway serial, persisted independently of any device (re-pairing never resets them).
 *
 * Two sources: a verified storage-meter's own lifetime counters (preferred) or integration of fresh battery power.
 * Totals are reported values: they only ever grow. Meters are never trusted until their direction is verified by
 * correlating counter deltas with integrated energy (consistent votes), and switching source / replacing a meter /
 * a meter reset only re-seeds a raw baseline, it never adds or removes energy from the totals.
 *
 * Integration uses the trapezoid of two consecutive fresh samples on a monotonic clock, never across restarts,
 * failed or stale samples, source changes, or gaps over two effective battery intervals. One counter gets each
 * interval (net sign of the averaged power), so a sign change never adds the same interval to both.
 * Abrupt-stop loss is bounded to the unpersisted window (<= 60 s of deltas); power is never extrapolated to
 * recover it. Integrated totals are estimates.
 */
class BatteryEnergyLedger {
  constructor(stored, log) {
    this.log = log || (() => { });
    this.s = BatteryEnergyLedger.sanitize(stored);
    this.started = this.s !== null;
    if (!this.s) {
      this.s = {
        v: 1, charged: 0, discharged: 0, source: null, dir: null, meter: null, votes: null, since: null, changes: 0, updatedAt: null,
      };
    }
    this.dirty = false;
    this.urgent = false;
    this.sessionUpdated = false;
    this.last = null; // last valid power sample { mono, w } of this process run
    this.coverage = false; // integrated energy since the meter baseline is gap-free
    this.acc = { c: 0, d: 0 }; // integrated kWh since the meter baseline (direction verification only)
  }

  static sanitize(stored) {
    let obj = stored;
    if (typeof obj === 'string') {
      try {
        obj = JSON.parse(obj);
      } catch (err) {
        return null;
      }
    }
    if (!obj || typeof obj !== 'object' || !finite(obj.charged) || !finite(obj.discharged) || obj.charged < 0 || obj.discharged < 0) return null;
    const meter = obj.meter && finite(obj.meter.rcvd) && finite(obj.meter.dlvd) && finite(obj.meter.at) && obj.meter.id !== undefined
      ? {
        id: obj.meter.id, rcvd: obj.meter.rcvd, dlvd: obj.meter.dlvd, at: obj.meter.at,
      } : null;
    const dir = obj.dir === 'rcvd' || obj.dir === 'dlvd' ? obj.dir : null;
    const source = obj.source === 'integrated' || (obj.source === 'storage-meter' && dir && meter) ? obj.source : null;
    return {
      v: 1,
      charged: obj.charged,
      discharged: obj.discharged,
      source,
      dir,
      meter,
      votes: null,
      since: finite(obj.since) ? obj.since : null,
      changes: finite(obj.changes) ? obj.changes : 0,
      updatedAt: finite(obj.updatedAt) ? obj.updatedAt : null,
    };
  }

  get source() {
    return this.s.source;
  }

  start() {
    if (!this.started) {
      this.started = true;
      this.dirty = true;
    }
  }

  totals() {
    return this.started ? { charged: this.s.charged, discharged: this.s.discharged } : null;
  }

  serialize() {
    return JSON.stringify(this.s);
  }

  invalidate() {
    this.last = null;
    this.coverage = false;
  }

  _setSource(source) {
    if (this.s.source === source) return;
    this.log(`[Energy] Battery energy source ${this.s.source} -> ${source}`);
    this.s.source = source;
    this.s.since = Date.now();
    this.s.changes += 1;
    this.dirty = true;
    this.urgent = true; // persist right away on source changes
  }

  _touch(now) {
    this.s.updatedAt = now;
    this.sessionUpdated = true;
    this.dirty = true;
  }

  integrate(w, mono, maxGapMs, now) {
    if (this.s.source === 'storage-meter') { // the meter's counters cover this energy, including gaps
      this.invalidate();
      return;
    }
    const prev = this.last;
    this.last = { mono, w };
    if (!prev) return;
    const dt = mono - prev.mono;
    if (!(dt > 0) || dt > maxGapMs) {
      this.coverage = false;
      return;
    }
    this.start();
    this._setSource('integrated');
    const avg = (prev.w + w) / 2;
    const kWh = (Math.abs(avg) * (dt / 3600000)) / 1000;
    if (kWh > 0) {
      if (avg > 0) {
        this.s.charged += kWh; this.acc.c += kWh;
      } else {
        this.s.discharged += kWh; this.acc.d += kWh;
      }
    }
    this._touch(now);
  }

  _seed(reading, now) {
    this.s.meter = {
      id: reading.id, rcvd: reading.rcvd, dlvd: reading.dlvd, at: now,
    };
    this.acc = { c: 0, d: 0 };
    this.coverage = this.last !== null;
    this.dirty = true;
  }

  observeMeter(reading, now) {
    if (!reading) {
      if (this.s.meter || this.s.source === 'storage-meter') {
        if (this.s.source === 'storage-meter') this._setSource('integrated');
        this.s.meter = null;
        this.s.dir = null;
        this.s.votes = null;
        this.dirty = true;
      }
      return;
    }
    const m = this.s.meter;
    if (!m || m.id !== reading.id) { // first sight or replaced meter: new baseline only, never a jump
      if (this.s.source === 'storage-meter') this._setSource('integrated');
      this.s.dir = null;
      this.s.votes = null;
      this._seed(reading, now);
      return;
    }
    const r = reading.rcvd - m.rcvd;
    const d = reading.dlvd - m.dlvd;
    const maxKWh = MAX_METER_KW * (Math.max(0, now - m.at) / 3600000) + 0.05;
    if (r < 0 || d < 0 || r > maxKWh || d > maxKWh) { // meter reset or implausible jump: re-seed, keep totals
      this.log('[Energy] Storage meter counters reset or jumped; re-seeding baseline.');
      this._seed(reading, now);
      return;
    }
    if (this.s.source === 'storage-meter') {
      const chargeDelta = this.s.dir === 'rcvd' ? r : d;
      const dischargeDelta = this.s.dir === 'rcvd' ? d : r;
      this.s.charged += chargeDelta;
      this.s.discharged += dischargeDelta;
      this._seed(reading, now);
      this._touch(now);
      return;
    }
    // Still integrating: verify the counter direction before trusting the meter.
    if (!this.coverage) {
      this._seed(reading, now); return;
    }
    const ic = this.acc.c;
    const id = this.acc.d;
    if (ic + id < 0.02) return; // too little energy to judge; keep accumulating against the same baseline
    const big = (x, y) => x > 3 * y;
    const within = (x, ref) => x >= 0.5 * ref && x <= 2 * ref;
    let vote = null;
    if (big(ic, id)) { // net charging: the bigger counter is the charge counter
      if (big(r, d) && within(r, ic)) vote = 'rcvd';
      else if (big(d, r) && within(d, ic)) vote = 'dlvd';
      else vote = 'bad';
    } else if (big(id, ic)) { // net discharging
      if (big(d, r) && within(d, id)) vote = 'rcvd';
      else if (big(r, d) && within(r, id)) vote = 'dlvd';
      else vote = 'bad';
    }
    this._seed(reading, now);
    if (vote === 'bad') {
      this.s.votes = null;
    } else if (vote) {
      const v = this.s.votes;
      this.s.votes = v && v.dir === vote ? { dir: vote, n: v.n + 1 } : { dir: vote, n: 1 };
      if (this.s.votes.n >= VOTES_REQUIRED) {
        this.s.dir = vote;
        this._setSource('storage-meter');
      }
    }
  }
}

class GatewayEnergyModel {
  constructor({ serial, log, storage }) {
    this.serial = serial;
    this.log = log || (() => { });
    this.storage = storage || null;
    this.storageKey = `battery_energy_${serial}`;

    let stored = null;
    try {
      stored = this.storage ? this.storage.get(this.storageKey) : null;
    } catch (err) {
      this.log('[Energy] Failed to read persisted battery energy:', err.message);
    }
    this.ledger = new BatteryEnergyLedger(stored, this.log);
    this.lastPersistAt = 0;
    this.persistFailures = 0;

    this.cfg = classifyMeters(null);
    this.cfgAt = null;
    this.cfgAbsent = false; // /ivp/meters answered 404: this gateway has no meter support
    this.meters = null;
    this.production = null;
    this.battery = null;
    this.inventory = null;
    this.invHas = null; // tri-state from inventory: true | false | null
    this.fails = {
      meters: null, production: null, batteryPower: null, inventory: null,
    };
    this.fastMs = null;
    this.cadence = { meters: 0, production: 0 };
    this._prevObs = { meters: null, production: null };
    // Per meter role (production, net, total, storage): CTs do not necessarily refresh in step, so each role learns
    // its own cadence and goes stale on its own clock.
    this.roleCadence = {};
    this._prevRoleObs = {};
  }

  setFastIntervalMs(ms) {
    this.fastMs = ms || null;
  }

  setMetersConfig(list, absent, fetchedAt, opts) {
    if (absent) {
      this.cfg = classifyMeters([]);
      this.cfgAbsent = true;
    } else if (Array.isArray(list)) {
      this.cfg = classifyMeters(list, opts);
      this.cfgAbsent = false;
    }
    if (this.cfg.known) this.cfgAt = fetchedAt || this.cfgAt;
    if (this.cfg.known && this.hasBattery() !== false && !(this.cfg.storage && this.cfg.storage.enabled)) this.ledger.observeMeter(null, Date.now());
  }

  shouldReadMeters() {
    return this.cfg.known && this.cfg.readable;
  }

  needsMetersConfig() {
    return !this.cfg.known;
  }

  shouldReadBattery() {
    return this.hasBattery() !== false;
  }

  hasBattery() {
    if (this.battery && this.battery.units.length > 0) return true;
    return this.invHas;
  }

  // Tri-state: true | false (inventory answered without one, or 404) | null (no inventory answer yet).
  hasGridController() {
    return this.inventory ? this.inventory.parsed.gridController === true : null;
  }

  hasGridRelay() {
    return this.inventory ? this.inventory.parsed.gridRelay === true : null;
  }

  // Cadence uses the gateway clock; staleness uses ours (the poll time where the timestamp last advanced).
  _trackRole(role, observedAt, receivedAt) {
    const prev = this._prevRoleObs[role];
    if (prev && observedAt <= prev.raw) return prev.at; // timestamp did not advance: the reading ages
    if (prev) {
      const delta = Math.min(observedAt - prev.raw, 600000);
      this.roleCadence[role] = this.roleCadence[role] ? (0.7 * this.roleCadence[role]) + (0.3 * delta) : delta;
    }
    const at = receivedAt - observedAt <= MAX_CLOCK_LAG_MS ? receivedAt : observedAt;
    this._prevRoleObs[role] = { raw: observedAt, at };
    return at;
  }

  _track(kind, observedAt) {
    const prev = this._prevObs[kind];
    if (prev !== null && observedAt > prev) {
      const delta = Math.min(observedAt - prev, 600000);
      this.cadence[kind] = this.cadence[kind] ? (0.7 * this.cadence[kind]) + (0.3 * delta) : delta;
    }
    if (prev === null || observedAt > prev) this._prevObs[kind] = observedAt;
  }

  recordMeters(json, receivedAt) {
    const roles = parseMeterReadings(json, this.cfg, receivedAt);
    const times = Object.values(roles).filter(Boolean).map((r) => r.observedAt);
    const rawObservedAt = times.length > 0 ? Math.max(...times) : receivedAt;
    // Ordering and cadence use the gateway's own clock; freshness uses ours (_trackRole).
    if (this.meters && rawObservedAt < this.meters.rawObservedAt) return false;
    this._track('meters', rawObservedAt);
    Object.entries(roles).forEach(([role, r]) => {
      if (r) r.observedAt = this._trackRole(role, r.observedAt, receivedAt);
    });
    const observedAt = times.length > 0 ? Math.max(...Object.values(roles).filter(Boolean).map((r) => r.observedAt)) : receivedAt;
    this.meters = {
      observedAt, rawObservedAt, receivedAt, roles,
    };
    this.fails.meters = null;
    const st = roles.storage;
    if (st && finite(st.rcvd) && finite(st.dlvd) && this.hasBattery() !== false) {
      this.ledger.observeMeter({ id: st.eid, rcvd: st.rcvd, dlvd: st.dlvd }, receivedAt);
    }
    return true;
  }

  // /ivp/ensemble/power carries no timestamp, so receivedAt is used as observedAt.
  recordBatteryPower(json, receivedAt, mono) {
    const parsed = parseBatteryPower(json);
    if (this.battery && receivedAt < this.battery.receivedAt) return { accepted: false, units: parsed.units.length };
    this.battery = {
      observedAt: receivedAt, receivedAt, units: parsed.units, totalW: parsed.totalW,
    };
    this.fails.batteryPower = null;
    if (parsed.units.length > 0) {
      this.ledger.start();
      if (parsed.totalW !== null) {
        const gap = 2 * (this.fastMs || 15000);
        this.ledger.integrate(parsed.totalW, mono, gap, receivedAt);
      } else {
        this.ledger.invalidate();
      }
    } else {
      this.ledger.invalidate();
    }
    return { accepted: true, units: parsed.units.length };
  }

  // A successful response without ENCHARGE devices proves there is no battery.
  recordInventory(json, receivedAt) {
    const parsed = parseInventory(json);
    if (this.inventory && receivedAt < this.inventory.receivedAt) return;
    this.inventory = {
      observedAt: receivedAt, receivedAt, parsed, absent: false,
    };
    this.invHas = parsed.hasBattery;
    this.fails.inventory = null;
    if (parsed.hasBattery) {
      this.ledger.start();
    } else {
      this.battery = null;
      this.ledger.invalidate();
    }
  }

  // Definitive HTTP 404 from /ivp/ensemble/inventory on a gateway that otherwise answers.
  recordInventoryAbsent(receivedAt) {
    this.inventory = {
      observedAt: receivedAt,
      receivedAt,
      parsed: {
        hasBattery: false, units: [], gridStatus: 'unknown', gridController: false, gridRelay: false, gridRelayClosed: null,
      },
      absent: true,
    };
    this.invHas = false;
    this.battery = null;
    this.fails.inventory = null;
    this.ledger.invalidate();
  }

  recordProduction(detail, receivedAt) {
    if (!detail) return;
    const times = [detail.solar, detail.grid, detail.home].filter(Boolean).map((x) => x.observedAt).filter(finite);
    const observedAt = times.length > 0 ? Math.min(receivedAt, Math.max(...times)) : receivedAt;
    if (this.production && observedAt < this.production.observedAt) return;
    this._track('production', observedAt);
    this.production = { observedAt, receivedAt, detail };
    this.fails.production = null;
  }

  // Keeps the last good observation; staleness follows from its age.
  recordFailure(source, err, now) {
    this.fails[source] = { at: now, message: err && err.message ? err.message : String(err) };
    if (source === 'batteryPower') this.ledger.invalidate();
  }

  // Persists at most every 60 s, immediately on source changes or forced shutdown. Failures are logged and retried;
  // restart continuity is never claimed after a failure.
  persist(now, force = false) {
    const l = this.ledger;
    if (!this.storage || !l.dirty) return;
    if (!force && !l.urgent && now - this.lastPersistAt < PERSIST_INTERVAL_MS) return;
    this.lastPersistAt = now;
    try {
      this.storage.set(this.storageKey, l.serialize());
      l.dirty = false;
      l.urgent = false;
    } catch (err) {
      this.persistFailures += 1;
      this.log(`[Energy] Failed to persist battery energy (failure #${this.persistFailures}):`, err.message);
    }
  }

  _thresholds() {
    const base = this.fastMs || (SLOW_INTERVAL_SECONDS * 1000);
    let inventory;
    if (this.hasGridController() === true) {
      // Background inventory runs on the fast tick at most once per INVENTORY_GRID_REFRESH_MS.
      const cadence = Math.ceil(INVENTORY_GRID_REFRESH_MS / base) * base;
      inventory = clamp(3 * cadence, 3 * INVENTORY_GRID_REFRESH_MS, MAX_STALE_MS);
    } else if (this.invHas === false) {
      inventory = INVENTORY_ABSENT_STALE_MS;
    } else {
      inventory = clamp(3 * Math.max(60000, base), INVENTORY_STALE_MS, MAX_STALE_MS);
    }
    return {
      meters: clamp(3 * Math.max(this.cadence.meters, base), MIN_STALE_MS, MAX_STALE_MS),
      // A role with a measured cadence of its own uses it; before that it follows the aggregate meters cadence.
      metersRole: (role) => clamp(3 * Math.max(this.roleCadence[role] || this.cadence.meters, base), MIN_STALE_MS, MAX_STALE_MS),
      batteryPower: clamp(3 * base, MIN_STALE_MS, MAX_STALE_MS),
      production: clamp(3 * Math.max(this.cadence.production, SLOW_INTERVAL_SECONDS * 1000), PRODUCTION_MIN_STALE_MS, MAX_STALE_MS),
      inventory,
    };
  }

  snapshot(now, ctx) {
    const thr = this._thresholds();
    const fastMs = ctx.fastIntervalSeconds ? ctx.fastIntervalSeconds * 1000 : null;
    const age = (observedAt, t) => {
      if (!finite(observedAt)) return 'unknown';
      return now - observedAt <= t ? 'fresh' : 'stale';
    };
    const cand = (value, observedAt, t, source) => ({
      value: finite(value) ? value : null,
      observedAt: finite(observedAt) ? observedAt : null,
      status: age(observedAt, t),
      source,
      staleMs: t,
    });
    const none = {
      value: null, observedAt: null, status: 'unknown', source: null,
    };
    const pick = (cands) => {
      const good = cands.find((c) => c.status === 'fresh' && c.value !== null);
      if (good) return good;
      const c = cands[0];
      if (!c) return none;
      return {
        value: null, observedAt: c.observedAt, status: c.status === 'fresh' ? 'unknown' : c.status, source: c.source, staleMs: c.staleMs,
      };
    };

    const hb = this.hasBattery();
    const has = {
      productionMeter: this.cfg.has.productionMeter,
      gridMeter: this.cfg.has.gridMeter,
      homeMeter: this.cfg.has.homeMeter,
      battery: hb,
      gridController: this.hasGridController(),
      gridRelay: this.hasGridRelay(),
    };
    const roles = this.meters ? this.meters.roles : {};
    const detail = this.production ? this.production.detail : {};
    const metersCand = (role, pickValue, source = 'meters') => {
      const r = roles[role];
      return cand(r ? pickValue(r) : null, r ? r.observedAt : null, thr.metersRole(role), source);
    };
    const prodCand = (section, pickValue) => {
      const d = detail[section];
      return cand(d ? pickValue(d) : null, d ? d.observedAt : null, thr.production, 'production');
    };
    const nz = (v) => (finite(v) ? Math.max(0, v) : null);

    // Battery power (Homey sign). A known-absent battery is a valid 0.
    let batt;
    if (hb === false) {
      batt = {
        value: 0, observedAt: this.inventory ? this.inventory.observedAt : null, status: 'absent', source: 'inventory',
      };
    } else {
      const b = this.battery;
      batt = pick(b && b.units.length > 0 ? [cand(b.totalW, b.observedAt, thr.batteryPower, 'batteryPower')] : []);
      if (!b || b.units.length === 0) {
        batt = {
          value: null, observedAt: b ? b.observedAt : null, status: 'unknown', source: 'batteryPower',
        };
      }
    }

    // Compatible observation times: derive only from fresh inputs sampled within a short window.
    const skew = clamp(2 * Math.max(fastMs || 0, this.cadence.meters), 30000, 120000);
    const derive = (inputs, fn) => {
      if (inputs.some((i) => !i || i.value === null || i.status !== 'fresh')) return null;
      const obs = inputs.map((i) => i.observedAt).filter(finite);
      if (obs.length > 0 && Math.max(...obs) - Math.min(...obs) > skew) return null;
      return { value: fn(inputs.map((i) => i.value)), observedAt: obs.length > 0 ? Math.min(...obs) : null };
    };
    const battInput = hb === false ? { value: 0, status: 'fresh', observedAt: null } : (hb === true ? batt : null);

    // Solar: production CT when enabled and fresh, else the slow tier (also the inverter totals on CT-free systems), so a
    // stale or missing CT reading never freezes solar while production.json is still arriving. Never zero by default.
    const solar = pick(has.productionMeter === true
      ? [metersCand('production', (r) => nz(r.w)), prodCand('solar', (d) => nz(d.w))]
      : [prodCand('solar', (d) => nz(d.w))]);
    const solarKWh = pick(has.productionMeter === true
      ? [metersCand('production', (r) => r.dlvd)]
      : [prodCand('solar', (d) => d.kWh)]);

    // Grid: net CT; with only a total CT it follows from home - solar + battery; slow tier as the last resort.
    const gridCands = [];
    if (has.gridMeter === true) {
      gridCands.push(metersCand('net', (r) => (finite(r.w) ? GRID_SIGN * r.w : null)));
      // Same net CT, slower report: a stale or missing fast reading never freezes grid while production.json arrives.
      gridCands.push(prodCand('grid', (g) => g.w));
    } else {
      if (has.homeMeter === true) {
        const homeIn = metersCand('total', (r) => nz(r.w));
        const d = derive([homeIn, solar, battInput], ([h, s, bt]) => h - s + bt);
        if (d) {
          gridCands.push({
            value: d.value, observedAt: d.observedAt, status: 'fresh', source: 'derived',
          });
        }
      }
      gridCands.push(prodCand('grid', (g) => g.w));
    }
    const grid = pick(gridCands);
    const gridImport = pick(has.gridMeter === true ? [metersCand('net', (r) => r.dlvd)] : [prodCand('grid', (g) => g.importKWh)]);
    const gridExport = pick(has.gridMeter === true ? [metersCand('net', (r) => r.rcvd)] : [prodCand('grid', (g) => g.exportKWh)]);

    // Home: total CT when configured (measured); otherwise derived from solar + grid - battery.
    const homeCands = [];
    if (has.homeMeter === true) {
      homeCands.push(metersCand('total', (r) => nz(r.w)));
    } else {
      const d = derive([solar, grid, battInput], ([s, g, bt]) => Math.max(0, s + g - bt));
      if (d) {
        homeCands.push({
          value: d.value, observedAt: d.observedAt, status: 'fresh', source: 'derived',
        });
      }
      homeCands.push(prodCand('home', (h) => nz(h.w)));
    }
    const home = pick(homeCands);
    const homeKWh = pick(has.homeMeter === true ? [metersCand('total', (r) => r.dlvd)] : [prodCand('home', (h) => h.importKWh)]);

    // SoC: per-unit values from ONE source (power preferred, inventory fallback), never mixed within an aggregate.
    let soc = {
      value: null, observedAt: null, status: hb === false ? 'absent' : 'unknown', source: null,
    };
    if (hb !== false) {
      const invUnits = this.inventory ? this.inventory.parsed.units : [];
      const b = this.battery;
      const powerStatus = b ? age(b.observedAt, thr.batteryPower) : 'unknown';
      const invStatus = this.inventory ? age(this.inventory.observedAt, thr.inventory) : 'unknown';
      if (b && b.units.length > 0 && powerStatus === 'fresh' && b.units.every((u) => u.soc !== null)) {
        soc = {
          value: aggregateSoc(b.units.map((u) => ({ serial: u.serial, soc: u.soc })), invUnits),
          observedAt: b.observedAt,
          status: 'fresh',
          source: 'batteryPower',
        };
      }
      if (soc.value === null && invUnits.length > 0 && invStatus === 'fresh' && invUnits.every((u) => u.percentFull !== null)) {
        soc = {
          value: aggregateSoc(invUnits.map((u) => ({ serial: u.serial, soc: u.percentFull })), invUnits),
          observedAt: this.inventory.observedAt,
          status: 'fresh',
          source: 'inventory',
        };
      }
      if (soc.value === null) {
        soc = {
          value: null, observedAt: b ? b.observedAt : null, status: b ? (powerStatus === 'fresh' ? 'unknown' : powerStatus) : 'unknown', source: 'batteryPower',
        };
      }
    }

    // Grid-tie status from the inventory (fresh only; otherwise 'unknown').
    const invStatus = this.inventory ? age(this.inventory.observedAt, thr.inventory) : 'unknown';
    const gridStatus = {
      value: this.inventory && invStatus === 'fresh' ? this.inventory.parsed.gridStatus : 'unknown',
      observedAt: this.inventory ? this.inventory.observedAt : null,
      status: invStatus,
      source: 'inventory',
    };
    const gridRelayClosed = {
      value: this.inventory && invStatus === 'fresh' ? this.inventory.parsed.gridRelayClosed : null,
      observedAt: this.inventory ? this.inventory.observedAt : null,
      status: invStatus,
      source: 'inventory',
    };

    // Battery counters: persisted monotonic totals. They are state, not an observation, so a stale one keeps its
    // number and says so in the metadata.
    const totals = hb === true || this.ledger.started ? this.ledger.totals() : null;
    const ledgerSource = this.ledger.source;
    const counterMeta = {
      observedAt: this.ledger.s.updatedAt,
      status: totals ? age(this.ledger.s.updatedAt, ledgerSource === 'storage-meter' ? thr.metersRole('storage') : thr.batteryPower) : 'unknown',
      source: totals && this.ledger.sessionUpdated ? (ledgerSource === 'storage-meter' ? 'meters' : 'batteryPower') : 'persisted',
    };
    if (totals && counterMeta.status === 'unknown') counterMeta.status = 'stale';
    const counter = (v) => ({ value: totals ? round(v, 4) : null, ...counterMeta });

    const srcOut = (rec, status) => ({
      observedAt: rec ? rec.observedAt : null,
      receivedAt: rec ? rec.receivedAt : null,
      status,
    });
    const sources = {
      meters: srcOut(this.meters, this.cfg.known && !this.cfg.readable ? 'absent' : (this.meters ? age(this.meters.observedAt, thr.meters) : 'unknown')),
      production: srcOut(this.production, this.production ? age(this.production.observedAt, thr.production) : 'unknown'),
      batteryPower: srcOut(this.battery, hb === false ? 'absent' : (this.battery ? age(this.battery.observedAt, thr.batteryPower) : 'unknown')),
      inventory: srcOut(this.inventory, invStatus),
    };

    // Per-phase values. Same freshness rule as the aggregates; a stale or unreadable set keeps its phase count but
    // has no values (never zero).
    const phaseOut = (count, values, observedAt, status, source) => ({
      count, values, observedAt, status, source,
    });
    const phasesOf = (meterOn, role, pickValue) => {
      if (meterOn === false) return phaseOut(0, null, null, 'absent', null);
      const r = roles[role];
      if (!r) return phaseOut(null, null, null, 'unknown', 'meters');
      if (!r.phases) return phaseOut(0, null, r.observedAt, 'absent', 'meters');
      const status = age(r.observedAt, thr.metersRole(role));
      return phaseOut(r.phases.length, status === 'fresh' ? r.phases.map(pickValue) : null, r.observedAt, status, 'meters');
    };
    const watts = (p) => (p && finite(p.w) ? p.w : null);

    let homePhases;
    if (has.homeMeter === true) {
      homePhases = phasesOf(true, 'total', (p) => round(nz(watts(p)), 1));
    } else if (has.homeMeter === null) {
      homePhases = phaseOut(null, null, null, 'unknown', null);
    } else if (hb === true || has.productionMeter === false || has.gridMeter === false) {
      homePhases = phaseOut(0, null, null, 'absent', null); // a battery's phase split is unknown: no honest value
    } else {
      const s = roles.production;
      const g = roles.net;
      if (hb === null || !s || !g) {
        homePhases = phaseOut(null, null, null, 'unknown', 'derived');
      } else if (!s.phases || !g.phases || s.phases.length !== g.phases.length) {
        homePhases = phaseOut(0, null, null, 'absent', 'derived');
      } else {
        const observedAt = Math.min(s.observedAt, g.observedAt);
        const status = age(observedAt, Math.max(thr.metersRole('production'), thr.metersRole('net')));
        const compatible = status === 'fresh' && Math.abs(s.observedAt - g.observedAt) <= skew;
        const values = !compatible ? null : s.phases.map((sp, idx) => {
          const solarW = nz(watts(sp));
          const gridW = watts(g.phases[idx]);
          return solarW === null || gridW === null ? null : round(Math.max(0, solarW + (GRID_SIGN * gridW)), 1);
        });
        homePhases = phaseOut(s.phases.length, values, observedAt, status, 'derived');
      }
    }
    const phases = {
      solarW: phasesOf(has.productionMeter, 'production', (p) => round(nz(watts(p)), 1)),
      gridW: phasesOf(has.gridMeter, 'net', (p) => (watts(p) === null ? null : round(GRID_SIGN * p.w, 1))),
      gridV: phasesOf(has.gridMeter, 'net', (p) => round(p.v, 1)),
      homeW: homePhases,
    };

    const pw = (f) => ({ ...f, value: round(f.value, 1) });
    const kwh = (f) => ({ ...f, value: round(f.value, 3) });
    const f = {
      solarW: pw(solar),
      gridW: pw(grid),
      homeW: pw(home),
      batteryW: pw(batt),
      soc,
      gridStatus,
      gridRelayClosed,
      solarKWh: kwh(solarKWh),
      gridImportKWh: kwh(gridImport),
      gridExportKWh: kwh(gridExport),
      homeKWh: kwh(homeKWh),
      battChargedKWh: counter(totals ? totals.charged : null),
      battDischargedKWh: counter(totals ? totals.discharged : null),
    };
    const fields = {};
    const values = {};
    Object.keys(f).forEach((k) => {
      values[k] = f[k].value;
      // staleAfterMs: the age at which this field's reading stops counting as fresh (null when it has no such clock)
      fields[k] = {
        observedAt: f[k].observedAt, status: f[k].status, source: f[k].source, staleAfterMs: finite(f[k].staleMs) ? f[k].staleMs : null,
      };
    });

    return deepFreeze({
      serial: this.serial,
      ts: now,
      fastIntervalSeconds: ctx.fastIntervalSeconds || null,
      slowIntervalSeconds: SLOW_INTERVAL_SECONDS,
      ...values,
      batteryEnergySource: totals ? ledgerSource : null,
      batteryEnergyEstimated: totals ? ledgerSource === 'integrated' : false,
      phases,
      has,
      sources,
      fields,
    });
  }
}

module.exports = {
  SLOW_INTERVAL_SECONDS,
  GRID_SIGN,
  BATTERY_SIGN,
  monoMs,
  classifyMeters,
  parseMeterReadings,
  parseBatteryPower,
  parseInventory,
  deriveGridStatus,
  hasGridController,
  hasGridRelay,
  deriveGridRelayClosed,
  aggregateSoc,
  BatteryEnergyLedger,
  GatewayEnergyModel,
};
