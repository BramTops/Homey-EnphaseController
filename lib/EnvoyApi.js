'use strict';

const net = require('net');
const fetch = require('node-fetch');
const EnvoyAuth = require('./EnvoyAuth');
const { classifyMeters, parseInventory } = require('./energyModel');
const { scanMdnsDirect } = require('./mdns');

const { httpsAgent, certificateFingerprints } = EnvoyAuth;

const PRODUCTION_METER_TYPES = ['production'];
const GRIDPOWER_METER_TYPES = ['net-consumption', 'consumption'];
const HOMEPOWER_METER_TYPES = ['total-consumption', 'consumption'];

const GRIDPOWER_KEYS = ['net-consumption'];
const HOMEPOWER_KEYS = ['total-consumption'];

// The gateway has few concurrent connection slots (4-8 per earlier notes, unverified) and shares them with the
// Enphase app and other local clients. At most this many requests per gateway run at once (fast reads, slow tier,
// background refreshes and control writes all share the bound). The queue is FIFO, so a slow request is never
// starved by continuously due fast reads.
const MAX_CONCURRENT_REQUESTS = 2;
// Diagnostic: log requests that queue at least this long, to see whether polls delay each other.
const QUEUE_WAIT_LOG_MS = 2000;

// /ivp/meters (CT configuration) is cached but not for the process lifetime: an installer may enable/disable a CT.
const METERS_CONFIG_TTL_MS = 10 * 60 * 1000;
// Minimum wait before getMetersConfig() retries a failed refresh (explicit refreshMetersConfig() calls bypass it).
const METERS_CONFIG_RETRY_MS = 60000;
const REDISCOVERY_COOLDOWN_MS = 60000;
const UNREACHABLE_ERROR_CODES = new Set(['EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ECONNREFUSED', 'ETIMEDOUT']);
const LINK_LOCAL_IPV6_RE = /^fe80:/i;
const CERTIFICATE_KEY_PREFIX = 'gateway_certificate_';

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

class EnvoyApi extends EnvoyAuth {

  constructor(opts) {
    super(opts);
    this.homey = opts.homey;
    this.error = opts.error || this.log;
    this.enableDiscovery = !!opts.enableDiscovery;
    this.onIpUpdated = opts.onIpUpdated || (() => { });
    this.cachedMeters = null;
    this.cachedMetersAt = 0;
    this._metersFailedAt = 0;
    this.metersConfigAbsent = false; // /ivp/meters answered 404 (definitive: no meter support)
    this.lastProduction = null;
    this._metersPromise = null;
    this._activeRequests = 0;
    this._requestQueue = [];
    this._activeLabels = [];
    this._resultListeners = new Map();
    this._alternateIp = null;
    this._rediscoveryPromise = null;
    this._lastRediscoveryAt = 0;
    this._supersededIp = null; // Previous IP replaced by Auto-IP; prevents poll settings lookup from reverting it
    this._supersededIpLogged = false;
    this._destroyed = false;
    this._certificate = null; // { fingerprint, since, changes }, loaded from the app settings on first use

    if (this.enableDiscovery && this.homey && this.envoySerial) {
      try {
        const strategy = this.homey.discovery.getStrategy('enphase-envoy');
        if (strategy) {
          // Attach addressChanged listeners to results already discovered before this client existed
          // (without overwriting the configured IP while it may still be valid).
          if (typeof strategy.getDiscoveryResults === 'function') {
            const existing = strategy.getDiscoveryResults() || {};
            for (const result of Object.values(existing)) {
              this._attachDiscoveryResult(result);
              this._handleDiscoveryResult(result, 'mDNS cache');
            }
          }

          this.discoveryListener = (result) => {
            this.log('[Auto-IP] Received background discovery result:', JSON.stringify(result));
            this._attachDiscoveryResult(result);
            this._handleDiscoveryResult(result, 'mDNS result');
          };
          strategy.on('result', this.discoveryListener);
          this.log(`[Auto-IP] Background discovery active (watching ${this._resultListeners.size} cached result(s)).`);
        } else {
          this.error('[Auto-IP] Discovery strategy "enphase-envoy" is unavailable; background IP updates disabled.');
        }
      } catch (err) {
        this.error('[Auto-IP] Failed to register discovery listener:', err.message);
      }
    }
  }

  destroy() {
    this._destroyed = true;
    if (this.discoveryListener && this.homey) {
      try {
        const strategy = this.homey.discovery.getStrategy('enphase-envoy');
        if (strategy) {
          strategy.removeListener('result', this.discoveryListener);
        }
      } catch (err) {
        this.error('[Auto-IP] Failed to remove discovery listener:', err.message);
      }
      this.discoveryListener = null;
    }
    if (this._resultListeners) {
      for (const [result, listener] of this._resultListeners.entries()) {
        try {
          if (typeof result.removeListener === 'function') {
            result.removeListener('addressChanged', listener);
          }
        } catch (err) {
          this.error('[Auto-IP] Failed to remove discovery addressChanged listener:', err.message);
        }
      }
      this._resultListeners.clear();
    }
  }

  // Homey emits `strategy.on('result')` only when an id is first seen; later DHCP IP changes fire
  // `addressChanged` on the DiscoveryResult instance itself.
  _attachDiscoveryResult(result) {
    if (!result || typeof result.on !== 'function' || this._resultListeners.has(result)) return;
    const { ip, serial } = EnvoyApi.parseDiscoveryResult(result);
    if (serial && serial !== this.envoySerial) return;

    const listener = (updated) => {
      const target = updated || result;
      this.log('[Auto-IP] Received discovery addressChanged:', JSON.stringify(target));
      this._handleDiscoveryResult(target, 'mDNS addressChanged');
    };
    result.on('addressChanged', listener);
    this._resultListeners.set(result, listener);
    this.log(`[Auto-IP] Watching addressChanged on discovery result id="${result.id || ''}" (ip="${ip || ''}", serial="${serial || ''}").`);
  }

  _handleDiscoveryResult(result, source) {
    const { ip, serial } = EnvoyApi.parseDiscoveryResult(result);
    if (serial !== this.envoySerial) return;
    if (!ip) {
      this.log(`[Auto-IP] Discovery update (${source}) for SN ${this.envoySerial} contained no usable IP.`);
      return;
    }
    // Ethernet and Wi-Fi can alternate in the same discovery result even while both work.
    if (ip !== this.envoyIp) this._alternateIp = ip;
  }

  _applyDiscoveredIp(ip, source) {
    const trimmed = typeof ip === 'string' ? ip.trim().replace(/^\[|\]$/g, '') : '';
    if (!trimmed || net.isIP(trimmed) === 0 || LINK_LOCAL_IPV6_RE.test(trimmed)) {
      this.log(`[Auto-IP] Ignoring unusable discovered IP "${ip}" (${source}).`);
      return false;
    }
    if (trimmed === this.envoyIp) return false;

    const previousIp = this.envoyIp;
    this.log(`[Auto-IP] Envoy with SN ${this.envoySerial} moved from ${previousIp} to ${trimmed} (${source}). Auto-updating...`);
    this._supersededIp = previousIp;
    this._supersededIpLogged = false;
    this.envoyIp = trimmed;
    this._alternateIp = null;
    this.sessionCookie = null;
    Promise.resolve(this.onIpUpdated(trimmed)).catch((err) => {
      this.error('[Auto-IP] Error triggering IP updated callback:', err.message);
    });
    return true;
  }

  // Request timeouts are deliberately excluded: they also fire when a reachable gateway is merely slow (busy, grid
  // transition), and switching IP then only forces a re-login. A host that left its IP on the LAN fails ARP and
  // surfaces as EHOSTUNREACH within a few seconds instead.
  static isUnreachableError(err) {
    if (!err) return false;
    return UNREACHABLE_ERROR_CODES.has(err.code);
  }

  _scanMdnsDirect() {
    return scanMdnsDirect(
      this.log.bind(this),
      this.error.bind(this),
      this.homey,
      { targetSerial: this.envoySerial },
    );
  }

  // Every candidate IP is verified against /info.xml before switching, so a stale mDNS cache entry
  // can never redirect traffic to a dead or wrong host. Coalesced and rate-limited by REDISCOVERY_COOLDOWN_MS.
  async rediscoverIp(reason = 'unreachable') {
    if (!this.enableDiscovery || !this.envoySerial || this._destroyed) return null;
    if (this._rediscoveryPromise) return this._rediscoveryPromise;
    if (this._lastRediscoveryAt && Date.now() - this._lastRediscoveryAt < REDISCOVERY_COOLDOWN_MS) return null;

    this._lastRediscoveryAt = Date.now();
    this.log(`[Auto-IP] Gateway unreachable at ${this.envoyIp} (${reason}). Starting IP rediscovery...`);
    const promise = (async () => {
      const tried = new Set();
      const tryCandidate = async (candidateIp, source) => {
        const ip = typeof candidateIp === 'string' ? candidateIp.trim().replace(/^\[|\]$/g, '') : '';
        if (!ip || tried.has(ip)) return null;
        if (ip === this.envoyIp) {
          this.log(`[Auto-IP] ${source} still reports current IP ${ip} for SN ${this.envoySerial}.`);
          return null;
        }
        if (net.isIP(ip) === 0 || LINK_LOCAL_IPV6_RE.test(ip)) {
          this.log(`[Auto-IP] Skipping unusable candidate IP "${candidateIp}" (${source}).`);
          return null;
        }
        tried.add(ip);
        this.log(`[Auto-IP] Verifying candidate IP ${ip} (${source}) via /info.xml...`);
        const verified = await EnvoyApi.getGatewaySerial(ip);
        if (this._destroyed) return null;
        if (verified && verified.serial === this.envoySerial) {
          this._applyDiscoveredIp(ip, source);
          return ip;
        }
        this.log(`[Auto-IP] Candidate IP ${ip} (${source}) rejected: /info.xml serial=${(verified && verified.serial) || 'none'} (reason=${(verified && verified.reason) || 'mismatch'}).`);
        return null;
      };

      // 1. Re-check Homey's discovery cache (and attach addressChanged listeners to any unseen results)
      if (this.homey && this.homey.discovery) {
        try {
          const strategy = this.homey.discovery.getStrategy('enphase-envoy');
          if (strategy && typeof strategy.getDiscoveryResults === 'function') {
            const entries = Object.values(strategy.getDiscoveryResults() || {});
            this.log(`[Auto-IP] Checking Homey discovery cache (${entries.length} result(s))...`);
            for (const result of entries) {
              this._attachDiscoveryResult(result);
              const { ip, serial } = EnvoyApi.parseDiscoveryResult(result);
              if (serial === this.envoySerial) {
                const found = await tryCandidate(ip, 'mDNS cache probe');
                if (found) return found;
              }
            }
          } else {
            this.log('[Auto-IP] Homey discovery strategy unavailable during rediscovery.');
          }
        } catch (err) {
          this.error('[Auto-IP] Discovery cache lookup failed:', err.message);
        }
      }

      // The cache may already have flipped back to the failing address.
      if (this._alternateIp && !tried.has(this._alternateIp)) {
        const found = await tryCandidate(this._alternateIp, 'previous mDNS announcement');
        if (found) return found;
      }

      // 2. Fallback: direct dual-stack mDNS query (helps on UniFi/mesh/VLAN setups where Homey's strategy lags)
      try {
        const direct = await this._scanMdnsDirect();
        if (direct && direct.serial === this.envoySerial) {
          const found = await tryCandidate(direct.ip, 'direct mDNS probe');
          if (found) return found;
        } else {
          this.log(`[Auto-IP] Direct mDNS probe found no gateway for SN ${this.envoySerial}.`);
        }
      } catch (err) {
        this.error('[Auto-IP] Direct mDNS probe failed:', err.message);
      }

      this.log(`[Auto-IP] Rediscovery found no new IP for SN ${this.envoySerial} (still ${this.envoyIp}); next probe in ${Math.round(REDISCOVERY_COOLDOWN_MS / 1000)} s.`);
      return null;
    })();

    this._rediscoveryPromise = promise;
    try {
      return await promise;
    } finally {
      if (this._rediscoveryPromise === promise) this._rediscoveryPromise = null;
    }
  }

  static parseDiscoveryResult(result) {
    if (!result) return { ip: '', serial: '' };

    let serial = result.id || '';
    if (!/^\d{12}$/.test(serial)) {
      const txtValues = result.txt ? Object.values(result.txt).join(' ') : '';
      const searchPool = [result.id, result.name, result.host, result.fullname, txtValues].join(' ');
      const serialMatch = searchPool.match(/\b\d{12}\b/);
      if (serialMatch) {
        serial = serialMatch[0];
      }
    }

    let ip = '';
    if (Array.isArray(result.addresses)) {
      const ipv4 = result.addresses.find((addr) => addr && !addr.includes(':') && addr.includes('.'));
      if (ipv4) {
        ip = ipv4;
      }
    }
    if (!ip && result.address && !result.address.includes(':')) {
      ip = result.address;
    }
    // Fallback to routeable IPv6 if no IPv4 is available. Link-local (fe80::) is skipped: it needs an
    // interface scope id (%eth0) that Node cannot use, so connections to it time out.
    if (!ip && Array.isArray(result.addresses)) {
      const routeableIpv6 = result.addresses.find((addr) => addr && addr.includes(':') && !addr.toLowerCase().startsWith('fe80'));
      if (routeableIpv6) {
        ip = routeableIpv6;
      }
    }

    return {
      ip: ip || '',
      serial: serial || '',
    };
  }

  static async getGatewaySerial(ip) {
    const addr = typeof ip === 'string' ? ip.trim().replace(/^\[|\]$/g, '') : '';
    if (!net.isIP(addr)) return { serial: null, reason: 'unreadable' };
    const host = addr.includes(':') ? `[${addr}]` : addr;

    try {
      const response = await fetch(`https://${host}/info.xml`, {
        method: 'GET',
        agent: httpsAgent,
        timeout: 10000,
        size: 65536,
        redirect: 'error', // A redirect could let another host pass with the real gateway's serial
      });
      const body = await response.text();
      if (!response.ok) return { serial: null, reason: 'unsupported' };
      const match = body.match(/<sn>\s*([^<]*?)\s*<\/sn>/i);
      if (!match) return { serial: null, reason: 'unsupported' };
      return /^\d{12}$/.test(match[1]) ? { serial: match[1], reason: null } : { serial: null, reason: 'unreadable' };
    } catch (err) {
      return { serial: null, reason: 'unreadable' };
    }
  }

  /**
   * Must pass before a token is sent to an address that a user entered. Prevents sending it to a wrong host by
   * mistake; it does not authenticate the gateway, because /info.xml can be spoofed.
   * Errors carry `localeKey` / `localeTokens` for a translated message.
   */
  async verifyGateway() {
    const fail = (name, message, localeTokens) => Object.assign(new Error(message), {
      localeKey: `pair.error.${name}`, localeTokens,
    });
    // IP literals only: runtime connections never use hostnames.
    if (net.isIP(this.envoyIp) === 0) throw fail('invalid_ip', 'Invalid gateway IP address.');

    const { serial, reason } = await EnvoyApi.getGatewaySerial(this.envoyIp);
    if (!serial) throw fail('gateway_unverified', `Gateway serial could not be read (${reason}).`);
    if (serial !== this.envoySerial) {
      throw fail('gateway_serial_mismatch', `Gateway has serial ${serial}, expected ${this.envoySerial}.`, {
        found: serial, expected: this.envoySerial,
      });
    }
  }

  // Diagnostic only, never blocks: shows from user reports whether gateway certificates are stable enough to pin.
  _trackCertificate(responseOk) {
    try {
      if (!this.homey) return;
      const fingerprint = certificateFingerprints.get(this.envoyIp);
      if (!fingerprint) return;

      const key = `${CERTIFICATE_KEY_PREFIX}${this.envoySerial}`;
      if (!this._certificate) {
        this._certificate = this.homey.settings.get(key) || null;
        if (this._certificate) {
          const { fingerprint: known, since, changes } = this._certificate;
          this.log(`[Certificate] Known fingerprint ${known} since ${since} (${changes} change(s) recorded).`);
        }
      }
      const previous = this._certificate;
      if (previous && previous.fingerprint === fingerprint) return;
      // The first fingerprint must come from a gateway that accepted our session, not from a wrong host.
      if (!previous && !responseOk) return;

      this._certificate = {
        fingerprint,
        since: new Date().toISOString(),
        changes: previous ? previous.changes + 1 : 0,
      };
      if (previous) {
        this.error(`[Certificate] Fingerprint of SN ${this.envoySerial} at ${this.envoyIp} changed from ${previous.fingerprint} (since ${previous.since}) to ${fingerprint}.`);
      } else {
        this.log(`[Certificate] Recorded fingerprint ${fingerprint} for SN ${this.envoySerial}.`);
      }
      this.homey.settings.set(key, this._certificate);
    } catch (err) {
      this.error('[Certificate] Tracking failed:', err.message);
    }
  }

  async _limited(fn, label = 'request') {
    if (this._activeRequests >= MAX_CONCURRENT_REQUESTS) {
      const busy = this._activeLabels.join(', ');
      const queuedAt = Date.now();
      await new Promise((resolve) => {
        this._requestQueue.push(resolve);
      });
      const waitedMs = Date.now() - queuedAt;
      if (waitedMs >= QUEUE_WAIT_LOG_MS) {
        this.log(`${label} waited ${(waitedMs / 1000).toFixed(1)} s for a request slot (busy: ${busy}).`);
      }
    } else {
      this._activeRequests += 1;
    }
    this._activeLabels.push(label);
    try {
      return await fn();
    } finally {
      this._activeLabels.splice(this._activeLabels.indexOf(label), 1);
      const next = this._requestQueue.shift();
      if (next) {
        next();
      } else {
        this._activeRequests -= 1;
      }
    }
  }

  _fetch(url, init) {
    return fetch(url, init);
  }

  // Token and session setup (cloud login, check_jwt) run outside _limited(): only the actual fetch holds a slot,
  // so requests waiting on a shared login cannot starve callbacks/probes that login triggers. Retries once on 401
  // (shared session refresh) and once on unreachable network error (after runtime IP rediscovery). Never discards JWT.
  async _request(path, {
    method = 'GET', body, contentType, timeout = 15000,
  } = {}) {
    const token = await this.getToken();
    const execute = async () => {
      let cookie = await this.getSessionCookie(token);
      const url = `https://${this.getFormattedHost()}${path}`;
      const send = (c) => this._limited(async () => {
        const headers = { Accept: 'application/json', Authorization: `Bearer ${token}`, Cookie: c };
        if (contentType) headers['Content-Type'] = contentType;
        const res = await this._fetch(url, {
          method, headers, body, agent: httpsAgent, timeout,
        });
        this._trackCertificate(res.ok);
        // Read the whole body while holding the slot: the gateway stays busy until it has sent all of it.
        const buf = await res.buffer();
        return new fetch.Response(buf, {
          status: res.status, statusText: res.statusText, headers: res.headers, url: res.url,
        });
      }, `${method} ${path}`);

      let response = await send(cookie);
      // A 401 usually means the gateway dropped our session (eviction, restart), not bad credentials.
      if (response.status === 401) {
        this.log('Local Envoy returned 401. Retrying with a fresh session cookie...');
        try {
          await response.text();
        } catch (err) {
          // ignore
        }
        cookie = await this.refreshSessionCookie(token, cookie);
        response = await send(cookie);
      }
      return response;
    };

    try {
      return await execute();
    } catch (err) {
      if (!this.enableDiscovery || !EnvoyApi.isUnreachableError(err)) throw err;
      const previousIp = this.envoyIp;
      const reason = err.code || err.type || err.message;
      const newIp = await this.rediscoverIp(reason);
      if (!newIp && this.envoyIp === previousIp) throw err;
      this.log(`[Auto-IP] Retrying ${method} ${path} on new IP ${this.envoyIp} (was ${previousIp}).`);
      try {
        return await execute();
      } catch (retryErr) {
        this.error(`[Auto-IP] Retry of ${method} ${path} on new IP ${this.envoyIp} failed:`, retryErr.message);
        throw retryErr;
      }
    }
  }

  // Throws `<prefix>. Status: <code>` (callers and 401 demotion rely on this format) with `.status` set.
  // Failed bodies are drained so the keep-alive socket can be reused.
  async _json(response, prefix) {
    if (!response.ok) {
      try {
        await response.text();
      } catch (err) {
        // ignore
      }
      const error = new Error(`${prefix}. Status: ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  async getPowerForcedOffstate() {
    const response = await this._request('/ivp/mod/603980032/mode/power');
    const result = await this._json(response, 'Power mode data fetch failed');
    this.log('Power mode data retrieved from Envoy.');

    if (result && typeof result.powerForcedOff !== 'undefined') {
      return result.powerForcedOff;
    }
    throw new Error('Envoy response did not contain powerForcedOff state.');
  }

  async getMetersConfig() {
    if (this.cachedMeters && Date.now() - this.cachedMetersAt < METERS_CONFIG_TTL_MS) return this.cachedMeters;
    // After a failed refresh implicit callers keep what they have for a while instead of retrying on every call
    if (this._metersFailedAt && Date.now() - this._metersFailedAt < METERS_CONFIG_RETRY_MS) return this.cachedMeters;
    return this.refreshMetersConfig();
  }

  // A 404 is definitive (no meter support: cached as [] with metersConfigAbsent=true); other failures keep cache.
  async refreshMetersConfig() {
    if (this._metersPromise) return this._metersPromise;

    const promise = (async () => {
      let response;
      try {
        this.log('Fetching meters configuration...');
        response = await this._request('/ivp/meters', { timeout: 10000 });
      } catch (err) {
        this._metersFailedAt = Date.now();
        if (this.cachedMeters) {
          this.log(`Meters configuration refresh failed, keeping cached configuration: ${err.message}`);
          return this.cachedMeters;
        }
        throw err;
      }

      if (response.ok) {
        let meters = null;
        try {
          meters = await response.json();
        } catch (err) {
          this.log(`Meters configuration response was not valid JSON: ${err.message}`);
        }
        if (Array.isArray(meters)) {
          this.cachedMeters = meters;
          this.cachedMetersAt = Date.now();
          this.metersConfigAbsent = false;
          this._metersFailedAt = 0;
        } else {
          this._metersFailedAt = Date.now();
        }
      } else {
        try {
          await response.text();
        } catch (err) {
          // ignore
        }
        if (response.status === 404) {
          this.cachedMeters = [];
          this.cachedMetersAt = Date.now();
          this.metersConfigAbsent = true;
          this._metersFailedAt = 0;
        } else {
          this._metersFailedAt = Date.now();
        }
        this.log(`Failed to fetch meters config. Status: ${response.status}`);
      }
      return this.cachedMeters;
    })();
    this._metersPromise = promise;

    try {
      return await promise;
    } finally {
      if (this._metersPromise === promise) this._metersPromise = null;
    }
  }

  async getMeterReadings(timeout = 8000) {
    const response = await this._request('/ivp/meters/readings', { timeout });
    return this._json(response, 'Meter readings fetch failed');
  }

  async getEnsemblePower() {
    const response = await this._request('/ivp/ensemble/power', { timeout: 8000 });
    return this._json(response, 'Ensemble power fetch failed');
  }

  // Errors carry `.status`: 404 is a definitive "no storage" answer, other failures prove nothing.
  async getEnsembleInventory() {
    const response = await this._request('/ivp/ensemble/inventory', { timeout: 10000 });
    return this._json(response, 'Ensemble inventory fetch failed');
  }

  // Heavy endpoint: the gateway needs 1.6-9.3 s to compile /production.json (observed), hence the 30 s timeout.
  // Also records per-section detail in `this.lastProduction` for the energy model while keeping the legacy return shape.
  async getProductionData({ ignoreProductionMeter = false } = {}) {
    const response = await this._request('/production.json', { timeout: 30000 });
    const result = await this._json(response, 'Production data fetch failed');
    const receivedAt = Date.now();
    this.log('Production data retrieved from Envoy.');

    let solarpowerWatts = 0;
    let solarpowerKwhLifetime = 0;
    let connectedInverters = 0;
    let readingTime = 0;
    let isMetered = false;
    let solarDetail = null;
    let meterWatts = null; // raw production meter reading (input for one-off unwired-meter check at pairing)
    let inverterWatts = null;

    const observedMs = (entry) => (entry && finite(entry.readingTime) && entry.readingTime > 0
      ? Math.min(entry.readingTime * 1000, receivedAt) : receivedAt);

    let metersConfig = null;
    try {
      metersConfig = await this.getMetersConfig();
    } catch (err) {
      this.log('Failed to fetch meters config in getProductionData:', err.message);
    }

    if (result && Array.isArray(result.production)) {
      const eimProd = result.production.find((p) => p.type === 'eim');
      const invProd = result.production.find((p) => p.type === 'inverters');

      if (invProd && typeof invProd.activeCount !== 'undefined') {
        connectedInverters = invProd.activeCount;
      }
      if (eimProd && finite(eimProd.wNow)) meterWatts = eimProd.wNow;
      if (invProd && finite(invProd.wNow)) inverterWatts = invProd.wNow;

      const hasEimProduction = !!(eimProd && typeof eimProd.wNow !== 'undefined' && eimProd.whLifetime > 0);
      if (metersConfig && Array.isArray(metersConfig)) {
        const prodMeter = metersConfig.find((m) => PRODUCTION_METER_TYPES.includes(m.measurementType));
        if (prodMeter) {
          isMetered = prodMeter.state === 'enabled';
        } else {
          isMetered = hasEimProduction;
        }
      } else {
        isMetered = hasEimProduction;
      }

      // Opt-in override (device setting): the gateway claims a production meter that has no CT clamps behind it,
      // so its idle noise must not replace the inverter totals.
      if (ignoreProductionMeter) isMetered = false;

      readingTime = (eimProd && eimProd.readingTime) || (invProd && invProd.readingTime) || Math.floor(Date.now() / 1000);

      // Use eim only if it is present, has active power, and valid non-zero lifetime reading
      // (an enabled production CT without an eim entry falls through to the inverters instead of throwing)
      if (isMetered && eimProd) {
        solarpowerWatts = Math.max(0, eimProd.wNow);
        solarpowerKwhLifetime = eimProd.whLifetime / 1000.0;
        solarDetail = {
          w: solarpowerWatts, kWh: solarpowerKwhLifetime, observedAt: observedMs(eimProd), source: 'eim',
        };
      } else if (invProd && typeof invProd.wNow !== 'undefined') {
        // Fallback to inverters if eim is missing, disabled, or reporting zero lifetime (e.g. no CT clamps)
        solarpowerWatts = Math.max(0, invProd.wNow);
        if (typeof invProd.whLifetime !== 'undefined') {
          solarpowerKwhLifetime = invProd.whLifetime / 1000.0;
        }
        solarDetail = {
          w: solarpowerWatts,
          kWh: typeof invProd.whLifetime !== 'undefined' ? solarpowerKwhLifetime : null,
          observedAt: observedMs(invProd),
          source: 'inverters',
        };
      }
    } else {
      throw new Error('Envoy response did not contain production array.');
    }

    let gridpowerWatts = 0;
    let gridpowerKwhImported = 0;
    let gridpowerKwhExported = 0;
    let hasGridpower = false;

    let homepowerWatts = 0;
    let homepowerKwhImported = 0;
    let homepowerKwhExported = 0;
    let hasHomepower = false;

    // Detail for the energy model: only typed (net-/total-consumption) production.json entries count as evidence.
    let gridDetail = null;
    let homeDetail = null;

    let totalConsElement = null;
    let netConsElement = null;

    if (result && Array.isArray(result.consumption)) {
      totalConsElement = result.consumption.find((c) => HOMEPOWER_KEYS.includes(c.measurementType) || HOMEPOWER_KEYS.includes(c.type));
      netConsElement = result.consumption.find((c) => GRIDPOWER_KEYS.includes(c.measurementType) || GRIDPOWER_KEYS.includes(c.type));

      const hasGridpowerProd = !!(netConsElement && typeof netConsElement.wNow !== 'undefined' && typeof netConsElement.whLifetime !== 'undefined' && netConsElement.whLifetime > 0);
      const hasHomepowerProd = !!(totalConsElement && typeof totalConsElement.wNow !== 'undefined' && typeof totalConsElement.whLifetime !== 'undefined' && totalConsElement.whLifetime > 0);

      if (metersConfig && Array.isArray(metersConfig)) {
        const gridMeter = metersConfig.find((m) => m.measurementType === 'net-consumption');
        const homeMeter = metersConfig.find((m) => m.measurementType === 'total-consumption');
        const genericConsMeter = metersConfig.find((m) => m.measurementType === 'consumption');

        if (gridMeter) {
          hasGridpower = gridMeter.state === 'enabled';
        } else if (genericConsMeter) {
          hasGridpower = genericConsMeter.state === 'enabled';
        } else {
          hasGridpower = hasGridpowerProd;
        }

        if (homeMeter) {
          hasHomepower = homeMeter.state === 'enabled';
        } else if (genericConsMeter) {
          hasHomepower = genericConsMeter.state === 'enabled';
        } else {
          hasHomepower = hasHomepowerProd;
        }
      } else {
        hasGridpower = hasGridpowerProd;
        hasHomepower = hasHomepowerProd;
      }

      if (hasGridpower && netConsElement) {
        gridpowerWatts = netConsElement.wNow;
        gridpowerKwhImported = netConsElement.whLifetime / 1000.0;
        if (finite(netConsElement.wNow)) {
          gridDetail = {
            w: netConsElement.wNow,
            importKWh: finite(netConsElement.whLifetime) ? netConsElement.whLifetime / 1000.0 : null,
            exportKWh: null, // production.json has no export counter
            observedAt: observedMs(netConsElement),
          };
        }
      }

      if (hasHomepower && totalConsElement) {
        homepowerWatts = Math.max(0, totalConsElement.wNow);
        homepowerKwhImported = totalConsElement.whLifetime / 1000.0;
        if (finite(totalConsElement.wNow)) {
          homeDetail = {
            w: homepowerWatts,
            importKWh: finite(totalConsElement.whLifetime) ? totalConsElement.whLifetime / 1000.0 : null,
            observedAt: observedMs(totalConsElement),
          };
        }
      }
    }

    // Enrich with import/export Wh counters from /ivp/meters/readings (production.json lacks export).
    try {
      const enrichConfig = await this.getMetersConfig();
      if (enrichConfig && enrichConfig.length > 0) {
        const readings = await this.getMeterReadings(15000);
        if (Array.isArray(readings)) {
          const gridMeters = enrichConfig.filter((m) => GRIDPOWER_METER_TYPES.includes(m.measurementType) && m.state === 'enabled');
          const homeMeters = enrichConfig.filter((m) => HOMEPOWER_METER_TYPES.includes(m.measurementType) && m.state === 'enabled');

          const gridReading = readings.find((r) => gridMeters.some((m) => m.eid === r.eid));
          const homeReading = readings.find((r) => homeMeters.some((m) => m.eid === r.eid));

          if (gridReading) {
            if (typeof gridReading.actEnergyDlvd === 'number') {
              gridpowerKwhImported = gridReading.actEnergyDlvd / 1000.0;
            }
            if (typeof gridReading.actEnergyRcvd === 'number') {
              gridpowerKwhExported = gridReading.actEnergyRcvd / 1000.0;
            }
            if (typeof gridReading.activePower === 'number') {
              gridpowerWatts = gridReading.activePower;
            }
            hasGridpower = true;
          }

          if (homeReading) {
            if (typeof homeReading.actEnergyDlvd === 'number') {
              homepowerKwhImported = homeReading.actEnergyDlvd / 1000.0;
            }
            if (typeof homeReading.actEnergyRcvd === 'number') {
              homepowerKwhExported = homeReading.actEnergyRcvd / 1000.0;
            }
            if (typeof homeReading.activePower === 'number') {
              homepowerWatts = Math.max(0, homeReading.activePower);
            }
            hasHomepower = true;
          }
        }
      }
    } catch (err) {
      this.log(`Failed to enrich with /ivp/meters/readings (falling back to production.json): ${err.message}`);
    }

    this.lastProduction = {
      receivedAt, solar: solarDetail, grid: gridDetail, home: homeDetail,
    };

    return {
      solarpowerWatts,
      solarpowerKwhLifetime,
      wattsNow: solarpowerWatts, // legacy alias
      kwhLifetime: solarpowerKwhLifetime, // legacy alias

      connectedInverters,
      readingTime,
      isMetered,
      solarSource: solarDetail ? solarDetail.source : null, // 'eim' | 'inverters': counter kwhLifetime follows
      meterWatts,
      inverterWatts,

      gridpowerWatts,
      gridpowerKwhImported,
      gridpowerKwhExported,
      hasGridpower,

      homepowerWatts,
      homepowerKwhImported,
      homepowerKwhExported,
      hasHomepower,
    };
  }

  async setPowerForcedOff(state) {
    const stateValue = state ? 1 : 0;

    this.log(`Sending PUT request to set PowerForcedOff state to ${stateValue}...`);

    const response = await this._request('/ivp/mod/603980032/mode/power', {
      method: 'PUT',
      contentType: 'application/x-www-form-urlencoded',
      body: JSON.stringify({ length: 1, arr: [stateValue] }),
    });

    if (!response.ok) {
      try {
        await response.text();
      } catch (err) {
        // ignore
      }
      throw new Error(`PowerForcedOff command failed. Status: ${response.status}`);
    }

    const result = await response.text();
    this.log(`PowerForcedOff state ${stateValue} command sent successfully:`, result);
    return result;
  }

  // Unverified on live hardware (docs/protocols.md 5.5). 'open' = off-grid.
  async setGridRelay(closed) {
    const state = closed ? 'closed' : 'open';
    this.log(`Sending POST request to set the grid relay to ${state}...`);

    const response = await this._request('/ivp/ensemble/relay', {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ mains_admin_state: state }),
    });

    const result = await response.text().catch(() => '');
    if (!response.ok) {
      throw new Error(`Grid relay command failed. Status: ${response.status} ${result}`.trim());
    }
    this.log(`Grid relay ${state} command sent successfully:`, result);
    return result;
  }

  /**
   * Undocumented local endpoint (/ivp/ss/dpel); requires installer/maintainer token and is non-functional on unmetered
   * systems. `dynamic_pel_settings` fields:
   * - `enable`: dynamic limiting active
   * - `export_limit`: true = limit net grid export, false = limit absolute solar production
   * - `limit_value_W`: threshold in Watts
   * - `slew_rate`: ramp speed in W/s
   * - `enable_dynamic_limiting`: false so Envoy respects fixed `limit_value_W` directly
   */
  async getDpelSettings() {
    const response = await this._request('/ivp/ss/dpel');
    const result = await this._json(response, 'DPEL settings fetch failed');
    this.log('DPEL settings retrieved from Envoy:', JSON.stringify(result));
    return result;
  }

  /* eslint-disable camelcase */
  async setDpelSettings({
    enable,
    export_limit = true,
    limit_value_W,
    slew_rate = 900.0,
  }) {
    const limitVal = Number(limit_value_W).toFixed(1);
    const slewVal = Number(slew_rate).toFixed(1);

    // Envoy expects floats with decimal places (e.g. 900.0) and enable_dynamic_limiting: false for fixed limit_value_W.
    const payload = {
      dynamic_pel_settings: {
        enable: !!enable,
        export_limit: !!export_limit,
        limit_value_W: '__LIMIT_VALUE_W_PLACEHOLDER__',
        slew_rate: '__SLEW_RATE_PLACEHOLDER__',
        enable_dynamic_limiting: false,
      },
      filename: 'site_settings',
      version: '00.00.01',
    };

    const jsonString = JSON.stringify(payload)
      .replace('"__LIMIT_VALUE_W_PLACEHOLDER__"', limitVal)
      .replace('"__SLEW_RATE_PLACEHOLDER__"', slewVal);

    this.log(
      `Sending POST request to set DPEL settings to: {"enable":${!!enable},`
      + `"export_limit":${!!export_limit},"limit_value_W":${limitVal},`
      + `"slew_rate":${slewVal},"enable_dynamic_limiting":false}...`,
    );

    const response = await this._request('/ivp/ss/dpel', {
      method: 'POST',
      contentType: 'application/json',
      body: jsonString,
    });
    /* eslint-enable camelcase */

    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch (err) {
        bodyText = `<failed to read body: ${err.message}>`;
      }
      const headers = {};
      response.headers.forEach((val, key) => {
        headers[key] = val;
      });
      const responseDetails = {
        status: response.status,
        statusText: response.statusText,
        headers,
        body: bodyText,
      };
      throw new Error(`DPEL settings command failed. Response: ${JSON.stringify(responseDetails, null, 2)}`);
    }

    const result = await response.text();
    this.log('DPEL settings updated successfully:', result);
    return result;
  }

  async getInvertersData() {
    const response = await this._request('/api/v1/production/inverters');
    const result = await this._json(response, 'Microinverters data fetch failed');
    this.log(`Microinverters data retrieved from Envoy (${Array.isArray(result) ? result.length : 0} items).`);
    return result;
  }

  async getHomeStatus() {
    const response = await this._request('/home.json', { timeout: 30000 }); // 3-10 s observed (D8.3.5289)
    return this._json(response, 'Home status fetch failed');
  }

  // Read-only hardware detection for pairing: failures report null/'unknown' (only definitive answers prove absence).
  // `batteryCapacityWh` assumes `encharge_capacity` is in Wh (unverified on our hardware).
  async probeGateway() {
    const gateway = await EnvoyApi.getGatewaySerial(this.envoyIp);
    const out = {
      serial: gateway.serial,
      has: {
        productionMeter: null, gridMeter: null, homeMeter: null, battery: null,
      },
      batteryModels: [],
      batteryCapacityWh: null,
      sources: { meters: 'unknown', inventory: 'unknown' },
    };
    let metersError = null;
    let inventoryError = null;

    try {
      const list = await this.refreshMetersConfig();
      const cfg = classifyMeters(list);
      if (cfg.known) {
        out.has.productionMeter = cfg.has.productionMeter;
        out.has.gridMeter = cfg.has.gridMeter;
        out.has.homeMeter = cfg.has.homeMeter;
        out.sources.meters = cfg.readable ? 'fresh' : 'absent';
      } else {
        metersError = new Error('Meters configuration unreadable');
      }
    } catch (err) {
      metersError = err;
    }

    try {
      const inventory = parseInventory(await this.getEnsembleInventory());
      out.sources.inventory = 'fresh';
      out.has.battery = inventory.hasBattery;
      out.batteryModels = [...new Set(inventory.units.map((u) => u.partNum).filter(Boolean))];
      if (inventory.units.length > 0 && inventory.units.every((u) => u.capacity)) {
        out.batteryCapacityWh = inventory.units.reduce((sum, u) => sum + u.capacity, 0);
      }
    } catch (err) {
      if (err.status === 404) {
        out.sources.inventory = 'absent';
        out.has.battery = false;
      } else {
        inventoryError = err;
      }
    }

    if (metersError && inventoryError) throw inventoryError;
    return out;
  }

  // Also exposes raw meterWatts/inverterWatts from production.json for the one-off unwired-meter check at pairing.
  async checkMeterStatus() {
    let isMetered = false;
    let hasGridpower = false;
    let hasHomepower = false;
    let meterWatts = null;
    let inverterWatts = null;

    try {
      const prodData = await this.getProductionData();
      isMetered = !!prodData.isMetered;
      hasGridpower = !!prodData.hasGridpower;
      hasHomepower = !!prodData.hasHomepower;
      meterWatts = prodData.meterWatts;
      inverterWatts = prodData.inverterWatts;
      this.log(`checkMeterStatus (production.json): isMetered = ${isMetered}, hasGridpower = ${hasGridpower}, hasHomepower = ${hasHomepower}`);
    } catch (err) {
      this.log('Failed to check meter status via production.json:', err.message);
    }

    try {
      const meters = await this.getMetersConfig();
      if (Array.isArray(meters)) {
        this.log('Meters configuration retrieved:', JSON.stringify(meters));
        const prodMeter = meters.find((m) => PRODUCTION_METER_TYPES.includes(m.measurementType));
        const gridMeter = meters.find((m) => m.measurementType === 'net-consumption');
        const homeMeter = meters.find((m) => m.measurementType === 'total-consumption');
        const genericConsMeter = meters.find((m) => m.measurementType === 'consumption');

        if (prodMeter) {
          isMetered = prodMeter.state === 'enabled';
        }
        if (gridMeter) {
          hasGridpower = gridMeter.state === 'enabled';
        }
        if (homeMeter) {
          hasHomepower = homeMeter.state === 'enabled';
        }
        if (genericConsMeter) {
          if (genericConsMeter.state === 'enabled') {
            hasGridpower = true;
            hasHomepower = true;
          } else {
            hasGridpower = false;
            hasHomepower = false;
          }
        }
      }
    } catch (err) {
      this.log('Failed to check meter status via /ivp/meters (endpoint may not exist):', err.message);
    }

    this.log(`checkMeterStatus final: isMetered = ${isMetered}, hasGridpower = ${hasGridpower}, hasHomepower = ${hasHomepower}`);
    return {
      isMetered, hasGridpower, hasHomepower, meterWatts, inverterWatts,
    };
  }
}

module.exports = EnvoyApi;
