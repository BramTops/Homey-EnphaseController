'use strict';

const Homey = require('homey');
const EnvoyApi = require('./lib/EnvoyApi');
const PairingHelper = require('./lib/PairingHelper');
const Credentials = require('./lib/accountCredentials');
const { GatewayEnergyModel, monoMs } = require('./lib/energyModel');
const { WidgetFeed } = require('./lib/widgetFeed');
const { buildWidgetView } = require('./lib/widgetView');
const { shouldLogAgain, parseWifiStatus } = require('./lib/helpers');

// Central polling loop and device registration manager.
// Current drivers: solar, grid, battery, inverters. The envoy, gateway and homeload drivers are deprecated but stay
// operational during the 2.0 migration window.
//
// Polling model (one scheduler per gateway serial; devices never talk to the gateway themselves: they register
// with the app and consume EnvoyApi through it):
//
//  * Slow tier, every 120 s on its own timer (independent of the fast interval): the legacy cycle. /production.json is heavy (1.6-9.3 s to compile on the gateway,
//    observed), so it is polled sparingly. Legacy devices get exactly the same data shapes as in 1.5.x:
//    updateTelemetry(prodData, powerForcedOff, pelSettings) or updateTelemetry(invertersData).
//  * Fast tier (only while a registered device declares `fast`): light endpoints only, /ivp/meters/readings and
//    /ivp/ensemble/power, in parallel. Default 15 s, floor 5 s, ceiling 120 s, set per device with the
//    `poll_interval` setting (fastest request wins). 15 s / 5 s are provisional: short intervals
//    burden the gateway, and endpoint freshness and cost vary by firmware (the Enphase brief says several
//    aggregates only refresh every 5 minutes; nklerk treats meter readings as live at 2 s). Staleness is judged
//    from the reading timestamps and the measured cadence (see lib/energyModel.js), not from arrival time.
//  * Network uplink: /home.json is read once per gateway runtime, in the first slow poll. Only when the gateway is
//    on Wi-Fi is it re-read every slow poll (signal strength); wired or unknown uplinks are never asked again (a
//    failed read is retried next slow poll, a 404 counts as unknown). Delivered to devices exposing onNetworkStatus.
//  * Background (never awaited by a tick): /ivp/ensemble/inventory (battery presence, grid-tie state, SoC
//    fallback) at most every 20 s with a grid controller (IQ System Controller / IQ Meter Collar: off-grid
//    detection; effectively 30 s at the default 15 s fast interval), 60 s with a battery, 10 min without, retried
//    with backoff (30 s .. 5 min) when unknown. Runs on the tick, so cadence rounds up to a multiple of the fast
//    interval; /ivp/meters configuration every 10 min.
//  * Coalescing: each tier has a busy flag, so a slow response never builds a backlog of ticks; a tick that finds
//    its tier busy is skipped. At most 2 requests per gateway are in flight (FIFO, see EnvoyApi), shared by fast,
//    slow and background work and control writes, so the slow tier keeps progressing while fast reads are due.
//  * Firmware assumptions: ensemble endpoints exist only with Ensemble storage (404 = definitive "none");
//    battery power key/unit/sign quirks are handled in lib/energyModel.js.
const SLOW_INTERVAL_MS = 120000;
const FAST_DEFAULT_SECONDS = 15;
const FAST_MIN_SECONDS = 5;
const FAST_MAX_SECONDS = 120;
const INVENTORY_REFRESH_MS = 60000;
const INVENTORY_GRID_REFRESH_MS = 20000;
const INVENTORY_REDETECT_MS = 10 * 60 * 1000;
const INVENTORY_RETRY_MIN_MS = 30000;
const INVENTORY_RETRY_MAX_MS = 5 * 60 * 1000;
const METERS_CONFIG_REFRESH_MS = 10 * 60 * 1000;
const METERS_CONFIG_RETRY_MS = 30000;
// Grace period: a device only becomes unavailable after 30 minutes of continuous polling errors, because transient
// gateway/network errors must not flip devices unavailable (and fire Flows)
const UNAVAILABLE_GRACE_MS = 30 * 60 * 1000;
const KNOWN_SOURCES = ['meters', 'production', 'batteryPower', 'inventory'];
const POWER_FIELDS = ['solarW', 'gridW', 'homeW'];
const STALE_LOG_REPEAT_MS = 5 * 60 * 1000;
const EVENT_FLOW = 'enphase:flow';
const EVENT_GATEWAYS = 'enphase:gateways';
const WIDGET_FLOW_CARDS = {
  set_widget_solar_power: 'solarW',
  set_widget_grid_power: 'gridW',
  set_widget_home_power: 'homeW',
  set_widget_battery_power: 'batteryW',
  set_widget_battery_soc: 'soc',
};

const settle = (promise) => promise.then(
  (value) => ({
    ok: true, value, at: Date.now(), mono: monoMs(),
  }),
  (error) => ({
    ok: false, error, at: Date.now(), mono: monoMs(),
  }),
);

class EnphaseController extends Homey.App {

  async onInit() {
    this.apiInstances = new Map();
    this.gateways = new Map();
    this._noticePromises = new Map();
    this._gatewaysJson = null;
    this._timezone = 'UTC';
    // Widget-only values pushed by Flow cards; never fed to devices or the energy model.
    this.widgetFeed = new WidgetFeed();
    this._registerWidgetFlowCards();
    this.log('Enphase Controller has been initialized');

    // Before 2.2.0 the legacy-driver notice was posted only once ever, tracked in these keys.
    try {
      for (const key of this.homey.settings.getKeys()) {
        if (/^migration_2_0_.+_notice_sent$/.test(key)) this.homey.settings.unset(key);
      }
    } catch (err) {
      this.error('Failed to remove old notice keys:', err.message);
    }

    try {
      if (typeof PairingHelper.pruneMigrationSnapshots === 'function') PairingHelper.pruneMigrationSnapshots(this.homey);
    } catch (err) {
      this.error('Failed to prune migration snapshots:', err.message);
    }
  }

  async onUninit() {
    for (const rt of this.gateways.values()) {
      this._stopTimer(rt);
      try {
        rt.model.persist(Date.now(), true);
      } catch (err) {
        this.error(`[Manager] Failed to persist battery energy for serial ${rt.serial}:`, err.message);
      }
    }
    this.gateways.clear();
    for (const api of this.apiInstances.values()) {
      try {
        api.destroy();
      } catch (err) {
        // ignore
      }
    }
    this.apiInstances.clear();
  }

  // Posted once per driver per app start (app update, Homey reboot, app restart): a repeating reminder without daily
  // spam. Tracked in memory only, so no settings keys are left behind.
  async notifyDeprecatedDriver(driverId) {
    if (typeof driverId !== 'string' || !/^[a-z0-9_-]+$/i.test(driverId)) {
      this.error('notifyDeprecatedDriver called with an invalid driver id.');
      return;
    }
    if (!this._noticePromises.has(driverId)) {
      const promise = (async () => {
        if (!this.homey.notifications || typeof this.homey.notifications.createNotification !== 'function') {
          this.error(`Timeline notification manager is unavailable; 2.0 migration (${driverId}) notice was not sent.`);
          return;
        }
        await this.homey.notifications.createNotification({ excerpt: this.homey.__(`timeline.migration_2_0_${driverId}`) });
        this.log(`Posted 2.0 migration (${driverId}) notice to the user timeline.`);
      })().catch((err) => {
        this._noticePromises.delete(driverId); // let the next device of this driver retry
        throw err;
      });
      this._noticePromises.set(driverId, promise);
    }
    await this._noticePromises.get(driverId);
  }

  // Refreshed each call to handle DST transitions.
  async getTimezone() {
    try {
      if (this.homey && this.homey.clock && typeof this.homey.clock.getTimezone === 'function') {
        this._timezone = await this.homey.clock.getTimezone();
      }
    } catch (err) {
      this.error('Failed to resolve Homey timezone:', err.message);
    }
    return this._timezone;
  }

  async formatTimeLocal(timestampSeconds) {
    if (!timestampSeconds) return '-';
    const timezone = await this.getTimezone();
    try {
      const date = new Date(timestampSeconds * 1000);
      const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      return formatter.format(date);
    } catch (err) {
      this.error('Failed to format timestamp with timezone:', err.message);
      const date = new Date(timestampSeconds * 1000);
      const hh = String(date.getHours()).padStart(2, '0');
      const mm = String(date.getMinutes()).padStart(2, '0');
      return `${hh}:${mm}`;
    }
  }

  async getLocalDayOfMonth() {
    const timezone = await this.getTimezone();
    try {
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        day: 'numeric',
      });
      return Number(formatter.format(new Date()));
    } catch (err) {
      this.error('Failed to calculate local day of month:', err.message);
      return new Date().getDate();
    }
  }

  _pairedDevices(serial) {
    const out = [];
    let drivers;
    try {
      drivers = Object.values(this.homey.drivers.getDrivers() || {});
    } catch (err) {
      return out;
    }
    for (const driver of drivers) {
      let devices;
      try {
        devices = driver.getDevices();
      } catch (err) {
        continue;
      }
      for (const dev of devices) {
        try {
          if (dev.getSettings().envoy_serial === serial) out.push(dev);
        } catch (err) {
          // device not ready
        }
      }
    }
    return out;
  }

  // Propagate a repaired IP/account/token/role to sibling devices sharing the same gateway serial.
  async propagateGatewayConnection(serial, {
    ip, userEmail, token, isMaintainer, excludeDevice = null,
  } = {}) {
    if (!serial) return;
    const paired = this._pairedDevices(serial);
    for (const dev of paired) {
      if (dev === excludeDevice) continue;
      try {
        const devSettings = dev.getSettings() || {};
        const settingsPatch = {};
        if (ip && typeof devSettings.envoy_ip === 'string' && devSettings.envoy_ip !== ip) {
          settingsPatch.envoy_ip = ip;
        }
        if (userEmail && typeof devSettings.user_email === 'string' && devSettings.user_email.toLowerCase() !== userEmail.toLowerCase()) {
          settingsPatch.user_email = userEmail;
          if (typeof devSettings.password === 'string' && devSettings.password) {
            settingsPatch.password = '';
          }
        }
        if (Object.keys(settingsPatch).length > 0) {
          this.log(`Propagating repaired settings (${Object.keys(settingsPatch).join(', ')}) to sibling device: ${dev.getName()}`);
          await dev.setSettings(settingsPatch);
        }
      } catch (err) {
        this.error(`Failed to propagate settings to device ${dev.getName()}:`, err.message);
      }
      if (token) {
        await dev.setStoreValue('enphase_token', token).catch((err) => {
          this.error(`Failed to propagate token to device ${dev.getName()}:`, err.message);
        });
      }
      if (typeof isMaintainer === 'boolean' && typeof dev.updateRole === 'function') {
        await Promise.resolve(dev.updateRole(isMaintainer)).catch((err) => {
          this.error(`Failed to propagate role to device ${dev.getName()}:`, err.message);
        });
      }
    }
  }

  // One client (one JWT, one cached session cookie) serves every device on a serial: the gateway has few
  // concurrent session/connection slots, and separate clients would log in over each other.
  getApiInstance({
    serial,
    ip,
    userEmail: rawEmail,
    password: rawPassword,
    initialToken,
    fromPoll = false,
  }) {
    // Trimmed like the pairing views do: a stray space typed in a settings field must never reach the cloud login.
    const userEmail = Credentials.clean(rawEmail);
    const password = Credentials.clean(rawPassword);

    if (!this.apiInstances) {
      this.apiInstances = new Map();
    }

    let api = this.apiInstances.get(serial);
    if (!api) {
      this.log(`Creating new shared EnvoyApi client instance for SN ${serial}...`);

      const email = userEmail || this.homey.settings.get('user_email');
      const pass = password || this.homey.settings.get('password');

      api = new EnvoyApi({
        homey: this.homey,
        enableDiscovery: true,
        log: (msg, ...args) => this.log(`[API ${serial}] ${msg}`, ...args),
        error: (msg, ...args) => this.error(`[API ${serial}] ${msg}`, ...args),
        userEmail: email,
        password: pass,
        envoySerial: serial,
        envoyIp: ip,
        initialToken: initialToken || null,
        onTokenUpdated: async (newToken) => {
          this.log(`Token updated for gateway serial: ${serial}. Saving to devices...`);

          const isNewTokenMaintainer = api.evaluateTokenRole(newToken).isMaintainer;
          this.log(`New token evaluated. Is Maintainer: ${isNewTokenMaintainer}`);

          // The token goes to every paired device on the serial; the role only to devices that implement
          // updateRole (read-only drivers never acquire production-control behaviour).
          for (const dev of this._pairedDevices(serial)) {
            await dev.setStoreValue('enphase_token', newToken).catch((err) => {
              this.error(`Failed to save token to device ${dev.getName()}:`, err.message);
            });
            if (typeof dev.updateRole === 'function') {
              await Promise.resolve(dev.updateRole(isNewTokenMaintainer)).catch((err) => {
                this.error(`Failed to update role for device ${dev.getName()}:`, err.message);
              });
            }
          }
        },
        onIpUpdated: async (newIp) => {
          this.log(`IP updated for gateway serial: ${serial} to ${newIp}. Propagating to devices...`);
          const paired = this._pairedDevices(serial);
          if (paired.length === 0) {
            this.log(`No paired devices found for gateway serial ${serial} during IP update.`);
            return;
          }

          let updatedCount = 0;
          for (const dev of paired) {
            try {
              if (dev.getSettings().envoy_ip !== newIp) {
                this.log(`Updating IP setting for device: ${dev.getName()}`);
                await dev.setSettings({ envoy_ip: newIp });
                updatedCount += 1;
              }
            } catch (err) {
              this.error(`Failed to update IP setting for device ${dev.getName()}:`, err.message);
            }
          }
          this.log(`Propagated IP ${newIp} to ${updatedCount}/${paired.length} device(s) for serial ${serial}.`);
        },
      });

      this.apiInstances.set(serial, api);
    } else {
      if (ip && api.envoyIp !== ip) {
        // Do not let a poll read of stale device settings revert an IP Auto-IP just updated while setSettings settles.
        if (fromPoll && api._supersededIp === ip) {
          if (!api._supersededIpLogged) {
            api._supersededIpLogged = true;
            this.log(`[Manager] Keeping Auto-IP ${api.envoyIp} for serial ${serial} (device settings still report ${ip}).`);
          }
        } else {
          this.log(`Updating IP for shared EnvoyApi client SN ${serial} from ${api.envoyIp} to ${ip}`);
          api.envoyIp = ip;
          api.sessionCookie = null;
          api._supersededIp = null;
          api._supersededIpLogged = false;
        }
      } else if (ip && api.envoyIp === ip && api._supersededIp) {
        api._supersededIp = null;
        api._supersededIpLogged = false;
      }
      if (userEmail && api.userEmail !== userEmail) {
        this.log(`Updating userEmail for shared EnvoyApi client SN ${serial}`);
        api.userEmail = userEmail;
        api.resetLoginBackoff();
      }
      if (password && api.password !== password) {
        this.log(`Updating password for shared EnvoyApi client SN ${serial}`);
        api.password = password;
        api.resetLoginBackoff();
      }
      if (initialToken && api.token !== initialToken) {
        // A device may still hold an older, expired copy of the token (e.g. a failed store write): never replace a
        // working client token with it, that would force a cloud login on every poll.
        const { exp } = api.evaluateTokenRole(initialToken);
        const expired = exp > 0 && exp < Math.floor(Date.now() / 1000);
        if (!api.token || !expired) {
          this.log(`Updating token for shared EnvoyApi client SN ${serial}`);
          api.token = initialToken;
          api.sessionCookie = null; // Clear cached cookie when token changes
        }
      }
    }

    return api;
  }

  // Prefer a maintainer token (unlocks power-mode/DPEL reads), then any control-capable device, then any with a token.
  _pickRepresentative(devices) {
    const hasToken = (d) => {
      try {
        return !!d.getStoreValue('enphase_token');
      } catch (err) {
        return false;
      }
    };
    return devices.find((d) => d.isMaintainer && hasToken(d))
      || devices.find((d) => d.isMaintainer)
      || devices.find((d) => d.isMaintainer !== undefined && hasToken(d))
      || devices.find((d) => d.isMaintainer !== undefined)
      || devices.find(hasToken)
      || devices[0];
  }

  _resolveApi(rt) {
    const rep = this._pickRepresentative([...rt.devices.keys()]);
    if (!rep) return null;
    try {
      const settings = rep.getSettings();
      const token = rep.getStoreValue('enphase_token');
      const { userEmail, password } = Credentials.resolveCredentials(this.homey, settings);
      rt.api = this.getApiInstance({
        serial: rt.serial,
        ip: settings.envoy_ip,
        userEmail,
        password,
        initialToken: token || null,
        fromPoll: true,
      });
      return rt.api;
    } catch (err) {
      this.error(`[Manager] Failed to resolve API client for serial ${rt.serial}:`, err.message);
      return null;
    }
  }

  // Two-argument callers (legacy envoy/gateway/homeload) default to `{ telemetry: 'production', fast: false }`.
  _normalizeDeclaration(declaration) {
    if (!declaration || typeof declaration !== 'object') {
      return {
        telemetry: 'production', fast: false, sources: null, declared: false,
      };
    }
    let telemetry = null;
    if (declaration.telemetry === 'production' || declaration.telemetry === 'inverters') telemetry = declaration.telemetry;
    const sources = Array.isArray(declaration.sources) ? declaration.sources.filter((s) => KNOWN_SOURCES.includes(s)) : [];
    return {
      telemetry, fast: !!declaration.fast, sources: sources.length > 0 ? sources : null, declared: true,
    };
  }

  // Declaration: `{ telemetry: 'production'|'inverters'|null, fast: boolean, sources?: Array<'meters'|'production'|'batteryPower'|'inventory'> }`.
  // Availability is core-owned while a device is registered.
  registerDevice(serial, device, declaration) {
    if (!serial || !device) return;
    this.log(`[Manager] Registering device: ${device.getName()} for serial: ${serial}`);

    let rt = this.gateways.get(serial);
    const isFirst = !rt;
    if (!rt) {
      rt = this._createRuntime(serial);
      this.gateways.set(serial, rt);
    }

    const decl = this._normalizeDeclaration(declaration);
    const snapshot = decl.declared && typeof device.onEnphaseState === 'function';
    rt.devices.set(device, { decl, snapshot });
    rt.health.set(device, { avail: undefined, firstFailAt: null });
    rt.wantsSnapshots = this._wantsSnapshots(rt);
    this.log(`[Manager] Serial ${serial} now has ${rt.devices.size} registered device(s)`);

    const fastChanged = this._applySchedule(rt);

    // Snapshot devices get the latest state immediately, then every publication.
    if (snapshot && rt.latest) this._deliver(device, rt.latest);
    if (rt.network) this._deliverNetwork(device, rt.network);

    if (isFirst) {
      this.log(`[Manager] Starting polling for serial: ${serial}`);
    }
    if (decl.telemetry) {
      // First device: start the loop; later devices: populate their telemetry right away.
      this.pollGateway(serial).catch((err) => {
        this.error(`[Manager] Initial poll failed for serial ${serial}:`, err.message);
      });
    }
    if (rt.fastMs && (fastChanged || decl.fast)) {
      this._runFast(rt).catch((err) => this.error(`[Manager] Initial fast poll failed for serial ${serial}:`, err.message));
    }
    this._runBackground(rt);
    this._emitGateways();
  }

  unregisterDevice(serial, device) {
    if (!serial || !device) return;
    this.log(`[Manager] Unregistering device: ${device.getName()} for serial: ${serial}`);

    const rt = this.gateways.get(serial);
    if (!rt) return;
    rt.devices.delete(device);
    rt.health.delete(device);
    this.log(`[Manager] Serial ${serial} has ${rt.devices.size} registered device(s) remaining`);

    if (rt.devices.size === 0) {
      this.log(`[Manager] Stopping polling for serial: ${serial} (no devices remaining)`);
      this._stopTimer(rt);
      try {
        rt.model.persist(Date.now(), true);
      } catch (err) {
        this.error(`[Manager] Failed to persist battery energy for serial ${serial}:`, err.message);
      }
      this.gateways.delete(serial);
      this.widgetFeed.clear(serial);
    } else {
      rt.wantsSnapshots = this._wantsSnapshots(rt);
      if (![...rt.devices.values()].some((e) => e.snapshot)) rt.latest = null;
      this._applySchedule(rt);
    }
    this._emitGateways();
  }

  async reconfigureDevice(serial, device) {
    const rt = this.gateways.get(serial);
    if (!rt || !rt.devices.has(device)) return;
    const apply = () => {
      if (this.gateways.get(serial) !== rt) return;
      const changed = this._applySchedule(rt);
      if (changed && rt.fastMs) {
        this._runFast(rt).catch((err) => this.error(`[Manager] Fast poll after reconfigure failed for serial ${serial}:`, err.message));
      }
    };
    apply();
    // Inside onSettings the device still reports its old setting value: re-check once it has been applied.
    if (rt.reconfigureTimer) this.homey.clearTimeout(rt.reconfigureTimer);
    rt.reconfigureTimer = this.homey.setTimeout(() => {
      rt.reconfigureTimer = null;
      apply();
    }, 1000);
  }

  async triggerImmediatePoll(serial) {
    if (!serial) return;
    this.log(`[Manager] Triggering immediate poll for serial: ${serial}`);
    this.pollGateway(serial).catch((err) => {
      this.error(`[Manager] Immediate poll failed for serial: ${serial}:`, err.message);
    });
  }

  // Re-read the inventory now (or on the next tick if a background refresh is running), e.g. after a grid relay write.
  refreshInventory(serial) {
    const rt = this.gateways.get(serial);
    if (!rt) return;
    rt.invDueAt = 0;
    this._runBackground(rt);
  }

  _createRuntime(serial) {
    const storage = {
      get: (key) => this.homey.settings.get(key),
      set: (key, value) => this.homey.settings.set(key, value),
    };
    return {
      serial,
      devices: new Map(),
      health: new Map(),
      model: new GatewayEnergyModel({ serial, log: (msg, ...args) => this.log(`[Energy ${serial}] ${msg}`, ...args), storage }),
      api: null,
      timer: null,
      slowTimer: null,
      reconfigureTimer: null,
      tickMs: null,
      fastMs: null,
      fastBusy: false,
      slowBusy: false,
      slowPending: false,
      bgBusy: false,
      invDueAt: 0,
      invFailures: 0,
      cfgDueAt: 0,
      cfgTriedAt: 0,
      wantsSnapshots: false,
      latest: null,
      network: null,
      networkMode: 'unknown', // 'unknown' | 'wifi' (keep polling) | 'done' (wired/unsupported: stop)
      consecutiveMaintainerFailures: 0,
      errLog: new Map(),
      skipLog: new Map(),
    };
  }

  _wantsSnapshots(rt) {
    return [...rt.devices.values()].some((e) => e.snapshot || e.decl.fast);
  }

  _stopTimer(rt) {
    if (rt.timer) {
      this.homey.clearInterval(rt.timer);
      rt.timer = null;
    }
    if (rt.slowTimer) {
      this.homey.clearInterval(rt.slowTimer);
      rt.slowTimer = null;
    }
    if (rt.reconfigureTimer) {
      this.homey.clearTimeout(rt.reconfigureTimer);
      rt.reconfigureTimer = null;
    }
  }

  _requestedSeconds(device) {
    let value = null;
    try {
      value = Number(device.getSetting('poll_interval'));
    } catch (err) {
      value = null;
    }
    if (!Number.isFinite(value) || value <= 0) return FAST_DEFAULT_SECONDS;
    return Math.min(FAST_MAX_SECONDS, Math.max(FAST_MIN_SECONDS, Math.round(value)));
  }

  // Widgets never request an interval or keep polling alive.
  _applySchedule(rt) {
    const fastDevices = [...rt.devices.entries()].filter(([, e]) => e.decl.fast).map(([d]) => d);
    const fastMs = fastDevices.length > 0 ? Math.min(...fastDevices.map((d) => this._requestedSeconds(d))) * 1000 : null;
    const tickMs = fastMs || SLOW_INTERVAL_MS;
    const changed = fastMs !== rt.fastMs;

    if (!fastMs && !rt.wantsSnapshots) {
      if (rt.timer) this.homey.clearInterval(rt.timer);
      rt.timer = null;
      rt.tickMs = null;
    } else if (!rt.timer || tickMs !== rt.tickMs) {
      if (rt.timer) this.homey.clearInterval(rt.timer);
      rt.tickMs = tickMs;
      rt.timer = this.homey.setInterval(() => this._tick(rt), tickMs);
    }

    const hasTelemetry = [...rt.devices.values()].some((e) => e.decl.telemetry);
    if (hasTelemetry && !rt.slowTimer) {
      rt.slowTimer = this.homey.setInterval(() => {
        if (this.gateways.get(rt.serial) !== rt) return;
        this.pollGateway(rt.serial).catch((err) => this.error(`[Manager] Interval poll failed for serial ${rt.serial}:`, err.message));
      }, SLOW_INTERVAL_MS);
    } else if (!hasTelemetry && rt.slowTimer) {
      this.homey.clearInterval(rt.slowTimer);
      rt.slowTimer = null;
    }
    rt.fastMs = fastMs;
    rt.model.setFastIntervalMs(fastMs);
    if (changed) this.log(`[Manager] Serial ${rt.serial}: fast interval ${fastMs ? `${fastMs / 1000}s` : 'off'}`);
    return changed;
  }

  _tick(rt) {
    if (this.gateways.get(rt.serial) !== rt) return;
    if (rt.fastMs) {
      this._runFast(rt).catch((err) => this.error(`[Manager] Fast poll failed for serial ${rt.serial}:`, err.message));
    }
    this._runBackground(rt);
  }

  // Legacy devices (without `sources`) keep the 1.5.x behaviour of asserting availability on every slow poll;
  // declared devices only transition.
  _markSuccess(rt, device, always) {
    const health = rt.health.get(device);
    if (!health) return;
    if (health.firstFailAt) {
      const durationSec = Math.round((Date.now() - health.firstFailAt) / 1000);
      this.log(`[Manager] Polling recovered for device ${device.getName()} after ${durationSec} s.`);
      health.firstFailAt = null;
    }
    if (always || health.avail !== true) {
      health.avail = true;
      Promise.resolve(device.setAvailable()).catch((err) => {
        this.error(`[Manager] Failed to set device ${device.getName()} available:`, err.message);
      });
    }
  }

  // The 30-minute unavailability clock is per device and starts at the first failure after its last success.
  _markFailure(rt, device, err) {
    const health = rt.health.get(device);
    if (!health) return;
    const now = Date.now();
    if (!health.firstFailAt) {
      health.firstFailAt = now;
      this.log(`[Manager] Polling failure started for device ${device.getName()}: ${(err && err.message) || 'Unknown error'}`);
    }
    const elapsedMs = now - health.firstFailAt;

    if (elapsedMs >= UNAVAILABLE_GRACE_MS) {
      if (health.avail !== false) {
        health.avail = false;
        this.log(`[Manager] Polling failure persisted for device ${device.getName()}. Setting it unavailable.`);
        Promise.resolve(device.setUnavailable((err && err.message) || 'Offline')).catch((e) => {
          this.error(`[Manager] Failed to set device ${device.getName()} unavailable:`, e.message);
        });
      }
    }
  }

  // An `absent` source (e.g. meters without an enabled CT) counts as neither success nor failure.
  _sourceOutcome(rt, source, outcome, err) {
    if (outcome === 'absent') return;
    for (const [device, entry] of rt.devices) {
      if (!entry.decl.sources || !entry.decl.sources.includes(source)) continue;
      if (outcome === 'ok') this._markSuccess(rt, device, false);
      else this._markFailure(rt, device, err);
    }
  }

  // Throttle repeating failures to 5 min so the fast tier cannot flood the log.
  _logFailure(rt, key, err) {
    const now = Date.now();
    const prev = rt.errLog.get(key);
    if (prev && prev.message === err.message && now - prev.at < 5 * 60 * 1000) return;
    rt.errLog.set(key, { message: err.message, at: now });
    this.error(`[Manager] ${key} failed for serial ${rt.serial}:`, err.message);
  }

  // Local failures (401, 503, timeouts) never clear the JWT. Note: fetchNewToken() currently rethrows a generic
  // message, so this branch is effectively unreachable today (auth semantics deliberately unchanged).
  async _maybeClearTokens(rt, api, err) {
    if (!(err && err.message && (err.message.includes('login failed') || err.message.includes('verify email and password')))) return;
    this.log(`[Manager] Invalid credentials detected for serial ${rt.serial}. Clearing tokens.`);
    if (api) api.token = null;
    for (const dev of rt.devices.keys()) {
      await dev.setStoreValue('enphase_token', null).catch((e) => {
        this.error(`[Manager] Failed to clear token in store for device ${dev.getName()}:`, e.message);
      });
    }
  }

  async pollGateway(serial) {
    const rt = this.gateways.get(serial);
    if (!rt || rt.devices.size === 0) {
      this.log(`[Manager] No registered devices for serial: ${serial}. Skipping poll.`);
      return;
    }

    if (rt.slowBusy) {
      this.log(`[Manager] Poll already in progress for serial: ${serial}. Scheduling a pending poll on completion.`);
      rt.slowPending = true;
      return;
    }

    rt.slowBusy = true;
    try {
      await this._runSlow(rt);
    } catch (err) {
      this.error(`[Manager] Polling error for serial ${serial}:`, err.message);
    } finally {
      rt.slowBusy = false;
      if (rt.slowPending) {
        rt.slowPending = false;
        this.log(`[Manager] Executing scheduled pending poll for serial: ${serial}`);
        this.pollGateway(serial).catch((err) => {
          this.error(`[Manager] Pending poll failed for serial ${serial}:`, err.message);
        });
      }
    }
  }

  async _runSlow(rt) {
    const entries = [...rt.devices.entries()];
    const productionDevices = entries.filter(([, e]) => e.decl.telemetry === 'production').map(([d]) => d);
    const invertersDevices = entries.filter(([, e]) => e.decl.telemetry === 'inverters').map(([d]) => d);
    if (productionDevices.length === 0 && invertersDevices.length === 0) return;

    const api = this._resolveApi(rt);
    if (!api) return;

    // Duck-typed role/metering flags (read-only devices simply do not expose them)
    const devices = entries.map(([d]) => d);
    let isMaintainer = devices.some((d) => d.isMaintainer);
    // metered = has solar production clamps; only control-capable devices (those exposing isMaintainer) are asked
    const isMetered = devices.some((d) => d.isMaintainer !== undefined && d.isMetered);

    let prodData = null;
    let prodError = null;
    let powerForcedOff = false;
    let pelSettings = null;
    let invertersData = null;
    let invertersError = null;

    if (productionDevices.length > 0) {
      try {
        if (isMaintainer) {
          try {
            powerForcedOff = await api.getPowerForcedOffstate();
            rt.consecutiveMaintainerFailures = 0;
          } catch (err) {
            this._logFailure(rt, 'Power mode poll', err);

            if (err.message && err.message.includes('401')) {
              rt.consecutiveMaintainerFailures += 1;
              this.log(`[Manager] Consecutive power mode 401 failures for serial ${rt.serial}: ${rt.consecutiveMaintainerFailures}/3`);

              if (rt.consecutiveMaintainerFailures >= 3) {
                this.log(`[Manager] Threshold reached. Automatically downgrading serial ${rt.serial} to System Owner.`);
                for (const dev of devices) {
                  if (typeof dev.updateRole === 'function') {
                    await Promise.resolve(dev.updateRole(false)).catch((e) => this.error(`[Manager] Failed to demote ${dev.getName()}:`, e.message));
                  }
                }
                isMaintainer = false;
              }
            }
          }

          // DPEL only works on metered gateways; skipped on unmetered ones
          if (isMetered) {
            try {
              pelSettings = await api.getDpelSettings();
            } catch (err) {
              this._logFailure(rt, 'DPEL settings poll', err);
            }
          }
        }
        prodData = await api.getProductionData({ ignoreProductionMeter: this._ignoresProductionMeter(rt) });
        try {
          rt.model.recordProduction(api.lastProduction, Date.now());
        } catch (err) {
          // The energy model must never break the legacy path
          this._logFailure(rt, 'Energy model production update', err);
        }
      } catch (err) {
        prodData = null;
        prodError = err;
        this._logFailure(rt, 'Production poll', err);
        rt.model.recordFailure('production', err, Date.now());
        await this._maybeClearTokens(rt, api, err);
      }
    }

    if (invertersDevices.length > 0) {
      try {
        invertersData = await api.getInvertersData();
      } catch (err) {
        invertersError = err;
        this._logFailure(rt, 'Inverters poll', err);
        await this._maybeClearTokens(rt, api, err);
      }
    }

    if (rt.networkMode !== 'done') await this._refreshNetwork(rt, api);

    for (const dev of productionDevices) {
      if (prodData) {
        // homeload-style handlers ignore the extra arguments
        await this._callTelemetry(dev, [prodData, powerForcedOff, pelSettings]);
      }
    }
    for (const dev of invertersDevices) {
      if (invertersData) await this._callTelemetry(dev, [invertersData]);
    }

    const settleDevices = (list, error, source) => {
      for (const dev of list) {
        const entry = rt.devices.get(dev);
        if (!entry || entry.decl.sources) continue;
        if (error) this._markFailure(rt, dev, error);
        else this._markSuccess(rt, dev, true);
      }
      if (source) this._sourceOutcome(rt, source, error ? 'fail' : 'ok', error);
    };
    if (productionDevices.length > 0) settleDevices(productionDevices, prodError, 'production');
    if (invertersDevices.length > 0) settleDevices(invertersDevices, invertersError, null);

    if (prodData) this._publish(rt);
  }

  // Failures never affect availability or the rest of the slow cycle; 404 counts as unknown (stop polling).
  async _refreshNetwork(rt, api) {
    let network;
    try {
      network = parseWifiStatus(await api.getHomeStatus());
    } catch (err) {
      if (err.status !== 404) {
        this._logFailure(rt, 'Home status poll', err);
        return; // retried next slow poll
      }
      network = null;
    }
    if (this.gateways.get(rt.serial) !== rt) return;
    if (rt.networkMode === 'unknown') {
      let label = 'unknown (no interface data)';
      if (network) label = network.wifi ? `Wi-Fi (${network.signalPercent ?? '?'}%)` : 'wired';
      this.log(`[Manager] Serial ${rt.serial}: network uplink ${label}`);
    }
    rt.networkMode = network && network.wifi ? 'wifi' : 'done';
    rt.network = network || { wifi: false, signalPercent: null };
    for (const device of rt.devices.keys()) this._deliverNetwork(device, rt.network);
  }

  _deliverNetwork(device, network) {
    if (typeof device.onNetworkStatus !== 'function') return;
    Promise.resolve()
      .then(() => device.onNetworkStatus(network))
      .catch((err) => this.error(`[Manager] Device ${device.getName()} onNetworkStatus failed:`, err.message));
  }

  async _callTelemetry(device, args) {
    try {
      await device.updateTelemetry(...args);
    } catch (err) {
      this.error(`[Manager] Device ${device.getName()} updateTelemetry failed:`, err.message);
    }
  }

  _ignoresProductionMeter(rt) {
    return [...rt.devices.keys()].some((d) => d.ignoreProductionMeter === true);
  }

  _syncMetersConfig(rt, api) {
    rt.model.setMetersConfig(api.cachedMeters, api.metersConfigAbsent, api.cachedMetersAt, {
      ignoreProduction: this._ignoresProductionMeter(rt),
    });
  }

  async _runFast(rt) {
    if (!rt.fastMs || rt.fastBusy || rt.devices.size === 0) return;
    rt.fastBusy = true;
    try {
      const api = this._resolveApi(rt);
      if (!api) return;
      const { model } = rt;

      // Only fetch CT config inline when unknown (rate-limited to 30 s); normally refreshed in background.
      this._syncMetersConfig(rt, api);
      let configError = null;
      if (model.needsMetersConfig() && Date.now() - rt.cfgTriedAt >= METERS_CONFIG_RETRY_MS) {
        rt.cfgTriedAt = Date.now();
        try {
          await api.refreshMetersConfig();
          this._syncMetersConfig(rt, api);
        } catch (err) {
          configError = err;
        }
      }

      const readMeters = model.shouldReadMeters();
      const readBattery = model.shouldReadBattery();
      const [metersResult, batteryResult] = await Promise.all([
        readMeters ? settle(api.getMeterReadings()) : null,
        readBattery ? settle(api.getEnsemblePower()) : null,
      ]);
      if (this.gateways.get(rt.serial) !== rt) return;

      if (metersResult) {
        let error = metersResult.ok ? null : metersResult.error;
        if (metersResult.ok) {
          try {
            model.recordMeters(metersResult.value, metersResult.at);
          } catch (err) {
            error = err;
          }
        }
        if (error) {
          model.recordFailure('meters', error, metersResult.at);
          this._logFailure(rt, 'Meter readings', error);
          this._sourceOutcome(rt, 'meters', 'fail', error);
          await this._maybeClearTokens(rt, api, error);
        } else {
          this._sourceOutcome(rt, 'meters', 'ok');
        }
      } else if (model.cfg.known && !model.cfg.readable) {
        this._sourceOutcome(rt, 'meters', 'absent');
      } else if (configError) {
        model.recordFailure('meters', configError, Date.now());
        this._logFailure(rt, 'Meters configuration', configError);
        this._sourceOutcome(rt, 'meters', 'fail', configError);
        await this._maybeClearTokens(rt, api, configError);
      }

      if (batteryResult) {
        let error = batteryResult.ok ? null : batteryResult.error;
        if (batteryResult.ok) {
          try {
            const { units } = model.recordBatteryPower(batteryResult.value, batteryResult.at, batteryResult.mono);
            if (units === 0 && model.hasBattery() === null && rt.invFailures === 0) rt.invDueAt = 0; // let inventory decide soon
          } catch (err) {
            error = err;
          }
        }
        if (error) {
          model.recordFailure('batteryPower', error, batteryResult.at);
          this._logFailure(rt, 'Battery power', error);
          this._sourceOutcome(rt, 'batteryPower', 'fail', error);
          if (error.status === 404 && model.hasBattery() === null && rt.invFailures === 0) rt.invDueAt = 0;
          await this._maybeClearTokens(rt, api, error);
        } else {
          this._sourceOutcome(rt, 'batteryPower', 'ok');
        }
      } else {
        this._sourceOutcome(rt, 'batteryPower', 'absent');
      }

      this._publish(rt);
      model.persist(Date.now());
    } finally {
      rt.fastBusy = false;
    }
  }

  _runBackground(rt) {
    if (!rt.wantsSnapshots || rt.bgBusy) return;
    const now = Date.now();
    const inventoryDue = now >= rt.invDueAt;
    const configDue = now >= rt.cfgDueAt;
    if (!inventoryDue && !configDue) return;

    rt.bgBusy = true;
    (async () => {
      const api = this._resolveApi(rt);
      if (!api) return;
      const { model } = rt;
      let publish = false;

      if (inventoryDue) {
        const started = Date.now();
        try {
          const json = await api.getEnsembleInventory();
          model.recordInventory(json, Date.now());
          rt.invFailures = 0;
          if (model.hasGridController()) rt.invDueAt = started + INVENTORY_GRID_REFRESH_MS;
          else rt.invDueAt = started + (model.invHas ? INVENTORY_REFRESH_MS : INVENTORY_REDETECT_MS);
          this._sourceOutcome(rt, 'inventory', 'ok');
          publish = true;
        } catch (err) {
          if (err.status === 404) {
            // Definitive "no storage" on a gateway that otherwise answers
            model.recordInventoryAbsent(Date.now());
            rt.invFailures = 0;
            rt.invDueAt = started + INVENTORY_REDETECT_MS;
            this._sourceOutcome(rt, 'inventory', 'absent');
            publish = true;
          } else {
            // Unknown (timeout, 401/5xx, unparseable): proves nothing, retry with backoff
            model.recordFailure('inventory', err, Date.now());
            rt.invFailures += 1;
            rt.invDueAt = started + Math.min(INVENTORY_RETRY_MAX_MS, INVENTORY_RETRY_MIN_MS * (2 ** (rt.invFailures - 1)));
            this._logFailure(rt, 'Ensemble inventory', err);
            this._sourceOutcome(rt, 'inventory', 'fail', err);
            await this._maybeClearTokens(rt, api, err);
          }
        }
      }

      if (configDue) {
        const started = Date.now();
        try {
          await api.refreshMetersConfig();
          this._syncMetersConfig(rt, api);
          rt.cfgDueAt = started + METERS_CONFIG_REFRESH_MS;
        } catch (err) {
          rt.cfgDueAt = started + METERS_CONFIG_RETRY_MS * 2;
          this._logFailure(rt, 'Meters configuration refresh', err);
        }
      }

      if (publish && this.gateways.get(rt.serial) === rt) this._publish(rt);
    })().catch((err) => {
      this.error(`[Manager] Background refresh failed for serial ${rt.serial}:`, err.message);
    }).finally(() => {
      rt.bgBusy = false;
    });
  }

  _publish(rt) {
    if (!rt.wantsSnapshots || this.gateways.get(rt.serial) !== rt) return;
    let state;
    try {
      state = rt.model.snapshot(Date.now(), { fastIntervalSeconds: rt.fastMs ? rt.fastMs / 1000 : null });
    } catch (err) {
      this.error(`[Manager] Failed to build state snapshot for serial ${rt.serial}:`, err.message);
      return;
    }
    rt.latest = state;
    this._logSkippedReadings(rt, state);

    for (const [device, entry] of rt.devices) {
      if (entry.snapshot) this._deliver(device, state);
    }
    this._emitWidgetState(rt);
  }

  _logSkippedReadings(rt, state) {
    try {
      if (!rt.skipLog) rt.skipLog = new Map();
      for (const name of POWER_FIELDS) {
        const f = state.fields && state.fields[name];
        if (!f) continue;
        if (f.status === 'fresh') {
          if (rt.skipLog.delete(name)) this.log(`[Manager] Serial ${rt.serial}: ${name} reading is fresh again (source ${f.source}).`);
          continue;
        }
        if (f.status !== 'stale' && f.status !== 'unknown') {
          rt.skipLog.delete(name);
          continue;
        }
        const signature = `${f.status}/${f.source}`;
        if (!shouldLogAgain(rt.skipLog, name, signature, state.ts, f.status === 'stale' ? STALE_LOG_REPEAT_MS : Infinity)) continue;
        const age = typeof f.observedAt === 'number' ? `${Math.round((state.ts - f.observedAt) / 1000)} s old` : 'no reading yet';
        const limit = typeof f.staleAfterMs === 'number' ? `, fresh only up to ${Math.round(f.staleAfterMs / 1000)} s` : '';
        this.log(`[Manager] Serial ${rt.serial}: ${name} reading skipped (${f.status}, source ${f.source || 'none'}, ${age}${limit}); keeping the last value.`);
      }
    } catch (err) {
      // Diagnostics must never break publication
      this.error(`[Manager] Failed to log skipped readings for serial ${rt.serial}:`, err.message);
    }
  }

  _emitWidgetState(rt) {
    const view = this.getWidgetView(rt.serial);
    if (view) this._realtime(EVENT_FLOW, view);
  }

  _registerWidgetFlowCards() {
    Object.entries(WIDGET_FLOW_CARDS).forEach(([cardId, field]) => {
      try {
        const card = this.homey.flow.getActionCard(cardId);
        card.registerArgumentAutocompleteListener('gateway', async (query) => this._widgetGatewayOptions(query));
        card.registerRunListener(async (args) => {
          const serial = args && args.gateway ? args.gateway.id : null;
          const key = field === 'soc' ? 'soc' : 'power';
          const value = args ? args[key] : null;
          this.setWidgetValue(serial, field, value);
          return true;
        });
      } catch (err) {
        this.error(`Failed to register ${cardId} flow card:`, err.message);
      }
    });
    try {
      const card = this.homey.flow.getActionCard('set_widget_tariff');
      card.registerArgumentAutocompleteListener('gateway', async (query) => this._widgetGatewayOptions(query));
      card.registerRunListener(async (args) => {
        const serial = args && args.gateway ? args.gateway.id : null;
        this.setWidgetTariff(serial, args ? args.import_price : null, args ? args.export_price : null);
        return true;
      });
    } catch (err) {
      this.error('Failed to register set_widget_tariff flow card:', err.message);
    }
  }

  _widgetGatewayOptions(query) {
    const needle = String(query || '').trim().toLowerCase();
    return this.getKnownGateways()
      .filter((g) => g.widgetEligible)
      .filter((g) => !needle || g.serial.includes(needle) || g.name.toLowerCase().includes(needle))
      .map((g) => ({ id: g.serial, name: g.name, description: g.serial }));
  }

  setWidgetValue(serial, field, value) {
    const rt = this.gateways ? this.gateways.get(serial) : null;
    if (!rt) return false;
    if (!this.widgetFeed.set(serial, field, value, Date.now())) return false;
    this._emitWidgetState(rt);
    return true;
  }

  setWidgetTariff(serial, importPrice, exportPrice) {
    const rt = this.gateways ? this.gateways.get(serial) : null;
    if (!rt) return false;
    if (!this.widgetFeed.setTariff(serial, importPrice, exportPrice)) return false;
    this._emitWidgetState(rt);
    return true;
  }

  _deliver(device, state) {
    Promise.resolve().then(() => device.onEnphaseState(state)).catch((err) => {
      this.error(`[Manager] Device ${device.getName()} onEnphaseState failed:`, err.message);
    });
  }

  _realtime(event, data) {
    try {
      if (this.homey.api && typeof this.homey.api.realtime === 'function') {
        Promise.resolve(this.homey.api.realtime(event, data)).catch((err) => {
          this.error(`[Manager] Realtime emit ${event} failed:`, err.message);
        });
      }
    } catch (err) {
      this.error(`[Manager] Realtime emit ${event} failed:`, err.message);
    }
  }

  // Merged with widget-only Flow values; devices keep receiving the raw snapshot.
  getLatestState(serial) {
    const rt = this.gateways ? this.gateways.get(serial) : null;
    if (!rt || !rt.latest) return null;
    return this.widgetFeed.merge(serial, rt.latest, Date.now());
  }

  getWidgetView(serial) {
    const now = Date.now();
    const rt = this.gateways ? this.gateways.get(serial) : null;
    if (!rt || !rt.latest) return null;
    return buildWidgetView(this.widgetFeed.merge(serial, rt.latest, now), now);
  }

  // Credential-free list across all drivers (including legacy-only); widgetEligible requires a snapshot device.
  getKnownGateways() {
    if (!this.gateways || !this.homey || !this.homey.drivers) return [];
    const found = new Map();
    try {
      for (const driver of Object.values(this.homey.drivers.getDrivers() || {})) {
        let devices = [];
        try {
          devices = driver.getDevices();
        } catch (err) {
          continue;
        }
        for (const dev of devices) {
          let serial;
          let name;
          try {
            serial = dev.getSettings().envoy_serial;
            name = dev.getName();
          } catch (err) {
            continue;
          }
          if (!serial || typeof serial !== 'string') continue;
          const rt = this.gateways ? this.gateways.get(serial) : null;
          const entry = rt ? rt.devices.get(dev) : null;
          const isSnapshot = !!(entry && entry.snapshot);
          const current = found.get(serial);
          if (!current) {
            found.set(serial, {
              serial, name: name || serial, widgetEligible: false, named: isSnapshot,
            });
          } else if (isSnapshot && !current.named) {
            current.name = name || serial;
            current.named = true;
          }
        }
      }
    } catch (err) {
      return [];
    }
    return [...found.values()]
      .map((g) => ({
        serial: g.serial,
        name: g.name,
        widgetEligible: !!(this.gateways.get(g.serial) && [...this.gateways.get(g.serial).devices.values()].some((e) => e.snapshot)),
      }))
      .sort((a, b) => a.serial.localeCompare(b.serial));
  }

  _emitGateways() {
    const list = this.getKnownGateways();
    const json = JSON.stringify(list);
    if (json === this._gatewaysJson) return;
    this._gatewaysJson = json;
    this._realtime(EVENT_GATEWAYS, list);
  }

}

module.exports = EnphaseController;
