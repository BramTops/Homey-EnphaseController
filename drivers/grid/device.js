'use strict';

const net = require('net');
const Homey = require('homey');
const EnvoyApi = require('../../lib/EnvoyApi');
const Credentials = require('../../lib/accountCredentials');
const { PhaseCapabilities, GRID_PHASE_GROUPS } = require('../../lib/phaseCapabilities');
const { shouldLogAgain, migrateCapability } = require('../../lib/helpers');
const { gridStatusFromSnapshot, isOffGrid, offGridAlarm } = require('../../lib/gridStatus');

const REGISTRATION = { telemetry: 'production', fast: true, sources: ['meters', 'production'] };
const GRID_STATUS_CAPABILITIES = ['grid_status', 'alarm_off_grid'];

class GridDevice extends Homey.Device {

  async onInit() {
    this.log('Enphase Grid Device has been initialized');

    const settings = this.getSettings();

    const initialToken = this.getStoreValue('enphase_token');
    this.isMetered = !!this.getStoreValue('is_metered');
    this.hasGridpower = !!this.getStoreValue('has_gridpower');
    this.hasHomepower = !!this.getStoreValue('has_homepower');

    // 2.2.0: custom meter_power_today(.*) became meter_power sub-capabilities, so Homey styles them like the other energy values.
    const renamedCapabilities = {
      meter_power_today: 'meter_power.today',
      'meter_power_today.produced': 'meter_power.today_produced',
      'meter_power_today.home': 'meter_power.today_home',
      'meter_power_today.home_produced': 'meter_power.today_home_produced',
    };
    for (const [from, to] of Object.entries(renamedCapabilities)) {
      await migrateCapability(this, from, to);
    }

    const staticCapabilities = [
      'measure_power',
      'meter_power',
      'meter_power.today',
      'meter_power.produced',
      'meter_power.today_produced',
      'last_update',
    ];

    for (const cap of staticCapabilities) {
      if (!this.hasCapability(cap)) {
        this.log(`Adding missing static capability: ${cap}`);
        await this.addCapability(cap).catch((err) => {
          this.error(`Failed to add static capability ${cap}:`, err.message);
        });
      }
    }

    const homeCapabilities = [
      'measure_power.home',
      'meter_power.home',
      'meter_power.today_home',
      'meter_power.home_produced',
      'meter_power.today_home_produced',
    ];

    if (this.hasHomepower) {
      for (const cap of homeCapabilities) {
        if (!this.hasCapability(cap)) {
          this.log(`Adding missing dynamic homepower capability: ${cap}`);
          await this.addCapability(cap).catch((err) => {
            this.error(`Failed to add homepower capability ${cap}:`, err.message);
          });
        }
      }
    } else {
      for (const cap of homeCapabilities) {
        if (this.hasCapability(cap)) {
          this.log(`Removing dynamic homepower capability (not active on gateway): ${cap}`);
          await this.removeCapability(cap).catch((err) => {
            this.error(`Failed to remove homepower capability ${cap}:`, err.message);
          });
        }
      }
    }

    const legacyCapabilities = [
      'measure_power.consumed',
      'meter_power.consumed',
      'meter_power_today.consumed',
    ];

    for (const cap of legacyCapabilities) {
      if (this.hasCapability(cap)) {
        this.log(`Removing legacy capability: ${cap}`);
        await this.removeCapability(cap).catch((err) => {
          this.error(`Failed to remove legacy capability ${cap}:`, err.message);
        });
      }
    }

    this.initApi(settings, initialToken);
    await Credentials.fillAccountEmail(this);

    this.registeredSerial = null;
    this.reconfigureTimer = null;
    this.pollChangePending = false;
    this.lastObservedAt = 0;
    this.lastGridObservedAt = 0;
    this.lastHomeObservedAt = 0;
    this.pendingState = null;
    this.stateApplying = false;
    this.destroyed = false;
    this.lastState = null;
    this.phases = new PhaseCapabilities(this, GRID_PHASE_GROUPS, settings.phase_capabilities);
    this.registerGridRelayListener();

    this.registerWithApp(settings.envoy_serial);
  }

  async onUninit() {
    this.log('Enphase Grid Device is being uninitialized');
    this.shutdown();
  }

  async onDeleted() {
    this.shutdown();
  }

  shutdown() {
    this.destroyed = true;
    if (this.reconfigureTimer) {
      this.homey.clearTimeout(this.reconfigureTimer);
      this.reconfigureTimer = null;
    }
    this.unregisterFromApp();
  }

  registerWithApp(serial) {
    if (this.registeredSerial === serial) return;
    this.unregisterFromApp();
    this.homey.app.registerDevice(serial, this, REGISTRATION);
    this.registeredSerial = serial;
  }

  unregisterFromApp() {
    if (this.registeredSerial) {
      this.homey.app.unregisterDevice(this.registeredSerial, this);
      this.registeredSerial = null;
    }
  }

  // Calls may overlap (the core does not await devices serially): coalesce so newest wins and intermediates drop.
  async onEnphaseState(state) {
    this.pendingState = state;
    if (this.stateApplying) return;
    this.stateApplying = true;
    try {
      while (this.pendingState && !this.destroyed) {
        const next = this.pendingState;
        this.pendingState = null;
        try {
          await this.applyGridState(next);
        } catch (err) {
          this.error('Failed to apply grid state:', err.message);
        }
        this.lastState = next;
        await this.phases.update(next);
      }
    } finally {
      this.stateApplying = false;
    }
  }

  // Null/stale fields keep the last good capability value (never written as zero).
  acceptField(state, name, lastKey) {
    const field = state.fields && state.fields[name];
    const value = state[name];
    if (!field || field.status !== 'fresh') return null;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (typeof field.observedAt !== 'number' || !Number.isFinite(field.observedAt)) return null;
    if (field.observedAt < this[lastKey]) {
      // An older sample than the last accepted one (e.g. the source switched): keep the value, but say so.
      if (!this.skipLogged) this.skipLogged = new Map();
      if (shouldLogAgain(this.skipLogged, name, field.source || '', Date.now(), 5 * 60 * 1000)) {
        const behind = Math.round((this[lastKey] - field.observedAt) / 1000);
        this.log(`${name} reading skipped: source ${field.source} is ${behind} s older than the last accepted reading.`);
      }
      return null;
    }
    this[lastKey] = field.observedAt;
    return field.observedAt;
  }

  async applyGridState(state) {
    if (!state) return;

    let newest = 0;

    try {
      await this.applyGridStatus(state);
    } catch (err) {
      this.error('Failed to apply grid status:', err.message);
    }

    const gridObserved = this.acceptField(state, 'gridW', 'lastGridObservedAt');
    if (gridObserved !== null) {
      newest = Math.max(newest, gridObserved);
      if (this.getCapabilityValue('measure_power') !== state.gridW) {
        await this.setCapabilityValue('measure_power', state.gridW);
      }
    }

    const homeObserved = this.acceptField(state, 'homeW', 'lastHomeObservedAt');
    if (homeObserved !== null) {
      newest = Math.max(newest, homeObserved);
      // The capability exists only for gateways with a home consumption CT (kept as in the homeload driver).
      if (this.hasCapability('measure_power.home')) {
        const oldPower = this.getCapabilityValue('measure_power.home');
        if (oldPower !== state.homeW) {
          await this.setCapabilityValue('measure_power.home', state.homeW);
          // Once per accepted value change.
          const trigger = this.homey.flow.getDeviceTriggerCard('grid_home_power_changed');
          if (trigger) {
            trigger.trigger(this, { value: state.homeW }, {}).catch(this.error);
          }
        }
      }
    }

    // last_update reflects the newest successful relevant observation, never the time a request was attempted.
    if (newest > this.lastObservedAt) {
      this.lastObservedAt = newest;
      const lastUpdateStr = await this.homey.app.formatTimeLocal(Math.round(newest / 1000));
      if (this.getCapabilityValue('last_update') !== lastUpdateStr) {
        await this.setCapabilityValue('last_update', lastUpdateStr);
      }
    }
  }

  // grid_status and alarm_off_grid are added once the inventory shows a grid controller and are never removed
  // automatically (a later inventory without one is more likely a firmware glitch than removed hardware). Homey
  // auto-fires alarm_off_grid_true / alarm_off_grid_false when alarm_off_grid changes, and its persisted value
  // holds the last known side across app restarts.
  async applyGridStatus(state) {
    const has = state.has || {};
    if (has.gridController === true) {
      for (const cap of GRID_STATUS_CAPABILITIES) {
        if (!this.hasCapability(cap)) {
          this.log(`Grid controller detected (IQ System Controller or IQ Meter Collar): adding ${cap}.`);
          await this.addCapability(cap).catch((err) => {
            this.error(`Failed to add capability ${cap}:`, err.message);
          });
        }
      }
    }
    if (has.gridRelay === true && !this.hasCapability('onoff')) {
      this.log('IQ System Controller detected: adding onoff (grid relay).');
      await this.addCapability('onoff').catch((err) => {
        this.error('Failed to add capability onoff:', err.message);
      });
      this.registerGridRelayListener();
    }
    const relay = state.fields && state.fields.gridRelayClosed;
    if (this.hasCapability('onoff') && relay && relay.status === 'fresh' && typeof state.gridRelayClosed === 'boolean'
      && this.getCapabilityValue('onoff') !== state.gridRelayClosed) {
      await this.setCapabilityValue('onoff', state.gridRelayClosed);
    }
    if (!this.hasCapability('grid_status')) return;

    const next = gridStatusFromSnapshot(state);
    if (next === null) return;

    const alarm = offGridAlarm(next);
    if (alarm !== null && this.hasCapability('alarm_off_grid')
      && this.getCapabilityValue('alarm_off_grid') !== alarm) {
      await this.setCapabilityValue('alarm_off_grid', alarm);
    }

    const previous = this.getCapabilityValue('grid_status');
    if (previous === next) return;
    await this.setCapabilityValue('grid_status', next);
    this.log(`Grid status: ${previous === null ? 'none' : previous} -> ${next}`);

    // The first value after pairing or adding the capability is a starting point, not a change.
    if (previous === null) return;
    const status = this.homey.__(`driver.grid.grid_status.${next}`);
    this.homey.flow.getDeviceTriggerCard('grid_connection_status_changed')
      .trigger(this, { status, off_grid: isOffGrid(next) }, {})
      .catch(this.error);
  }

  registerGridRelayListener() {
    if (this.gridRelayListenerRegistered || !this.hasCapability('onoff')) return;
    this.registerCapabilityListener('onoff', async (value) => this.setGridRelay(value));
    this.gridRelayListenerRegistered = true;
  }

  // Never writes grid_status or alarm_off_grid: those only come from detection.
  async setGridRelay(onGrid) {
    if (!onGrid && this.getSetting('always_on')) {
      this.log('Cannot switch off-grid: "Always on" setting is enabled.');
      throw new Error(this.homey.__('driver.grid.error.always_on'));
    }
    try {
      await this.api.setGridRelay(onGrid);
    } catch (err) {
      this.error('Grid relay command failed:', err.message);
      throw new Error(this.homey.__('driver.grid.error.grid_relay_failed', { message: err.message }));
    }
    this.homey.app.refreshInventory(this.registeredSerial);
  }

  initApi(settings, token) {
    const { userEmail, password } = Credentials.resolveCredentials(this.homey, settings);
    this.api = this.homey.app.getApiInstance({
      serial: settings.envoy_serial,
      ip: settings.envoy_ip,
      userEmail,
      password,
      initialToken: token || null,
    });
  }

  async updateTelemetry(prodData) {
    this.log('Updating grid/home telemetry with data received from central poll...');

    const currentDay = await this.homey.app.getLocalDayOfMonth();
    const gridpowerEnergyTodayImported = await this.calculateDailyEnergy(prodData.gridpowerKwhImported, currentDay, '_gridpower_import');
    const gridpowerEnergyTodayExported = await this.calculateDailyEnergy(prodData.gridpowerKwhExported, currentDay, '_gridpower_export');

    this.log(
      'Grid telemetry updated: '
      + `gridpowerWatts = ${prodData.gridpowerWatts} W, `
      + `gridpowerKwhImported = ${prodData.gridpowerKwhImported} kWh, `
      + `gridpowerEnergyTodayImported = ${gridpowerEnergyTodayImported} kWh, `
      + `gridpowerKwhExported = ${prodData.gridpowerKwhExported} kWh, `
      + `gridpowerEnergyTodayExported = ${gridpowerEnergyTodayExported} kWh, `
      + `readingTime = ${prodData.readingTime}`,
    );

    // measure_power, measure_power.home, last_update and the home power Flow trigger belong to onEnphaseState.
    await this.setCapabilityValue('meter_power', prodData.gridpowerKwhImported);
    await this.setCapabilityValue('meter_power.today', gridpowerEnergyTodayImported);

    if (this.hasCapability('meter_power.produced')) {
      await this.setCapabilityValue('meter_power.produced', prodData.gridpowerKwhExported);
    }
    if (this.hasCapability('meter_power.today_produced')) {
      await this.setCapabilityValue('meter_power.today_produced', gridpowerEnergyTodayExported);
    }

    if (this.hasHomepower !== prodData.hasHomepower) {
      this.hasHomepower = prodData.hasHomepower;
      await this.setStoreValue('has_homepower', this.hasHomepower).catch(this.error);

      const homeCapabilities = [
        'measure_power.home',
        'meter_power.home',
        'meter_power.today_home',
        'meter_power.home_produced',
        'meter_power.today_home_produced',
      ];
      if (this.hasHomepower) {
        for (const cap of homeCapabilities) {
          if (!this.hasCapability(cap)) {
            this.log(`Adding homepower capability at runtime: ${cap}`);
            await this.addCapability(cap).catch(this.error);
          }
        }
      } else {
        for (const cap of homeCapabilities) {
          if (this.hasCapability(cap)) {
            this.log(`Removing homepower capability at runtime: ${cap}`);
            await this.removeCapability(cap).catch(this.error);
          }
        }
      }
    }

    if (this.hasHomepower) {
      const homepowerEnergyTodayImported = await this.calculateDailyEnergy(prodData.homepowerKwhImported, currentDay, '_homepower_import');
      const homepowerEnergyTodayExported = await this.calculateDailyEnergy(prodData.homepowerKwhExported, currentDay, '_homepower_export');

      this.log(
        'Home consumption telemetry updated: '
        + `homepowerWatts = ${prodData.homepowerWatts} W, `
        + `homepowerKwhImported = ${prodData.homepowerKwhImported} kWh, `
        + `homepowerEnergyTodayImported = ${homepowerEnergyTodayImported} kWh, `
        + `homepowerKwhExported = ${prodData.homepowerKwhExported} kWh, `
        + `homepowerEnergyTodayExported = ${homepowerEnergyTodayExported} kWh`,
      );

      const oldEnergy = this.getCapabilityValue('meter_power.home');
      const oldEnergyToday = this.getCapabilityValue('meter_power.today_home');

      if (this.hasCapability('meter_power.home')) {
        await this.setCapabilityValue('meter_power.home', prodData.homepowerKwhImported);
      }
      if (this.hasCapability('meter_power.today_home')) {
        await this.setCapabilityValue('meter_power.today_home', homepowerEnergyTodayImported);
      }
      if (this.hasCapability('meter_power.home_produced')) {
        await this.setCapabilityValue('meter_power.home_produced', prodData.homepowerKwhExported);
      }
      if (this.hasCapability('meter_power.today_home_produced')) {
        await this.setCapabilityValue('meter_power.today_home_produced', homepowerEnergyTodayExported);
      }

      if (oldEnergy !== prodData.homepowerKwhImported) {
        const trigger = this.homey.flow.getDeviceTriggerCard('grid_home_energy_changed');
        if (trigger) {
          trigger.trigger(this, { value: prodData.homepowerKwhImported }, {}).catch(this.error);
        }
      }

      if (oldEnergyToday !== homepowerEnergyTodayImported) {
        const trigger = this.homey.flow.getDeviceTriggerCard('grid_home_energy_today_changed');
        if (trigger) {
          trigger.trigger(this, { value: homepowerEnergyTodayImported }, {}).catch(this.error);
        }
      }
    }

    if (this.isMetered !== prodData.isMetered) {
      this.isMetered = prodData.isMetered;
      await this.setStoreValue('is_metered', this.isMetered).catch(this.error);
    }
    if (this.hasGridpower !== prodData.hasGridpower) {
      this.hasGridpower = prodData.hasGridpower;
      await this.setStoreValue('has_gridpower', this.hasGridpower).catch(this.error);
    }
  }

  async calculateDailyEnergy(kwhLifetime, currentDay, storeKeySuffix = '') {
    const dayKey = `today_day${storeKeySuffix}`;
    const startKey = `today_start_kwh${storeKeySuffix}`;

    let todayDay = this.getStoreValue(dayKey);
    let todayStartKwh = this.getStoreValue(startKey);

    if (todayDay !== currentDay || typeof todayStartKwh !== 'number') {
      this.log(`New day detected. Resetting today's start energy meter for ${storeKeySuffix || 'primary'} to: ${kwhLifetime} kWh (previous day: ${todayDay}, current day: ${currentDay})`);
      todayDay = currentDay;
      todayStartKwh = kwhLifetime;
      await this.setStoreValue(dayKey, todayDay).catch(this.error);
      await this.setStoreValue(startKey, todayStartKwh).catch(this.error);
    }

    let energyToday = kwhLifetime - todayStartKwh;
    if (energyToday < 0) {
      this.log(`Warning: Energy today for ${storeKeySuffix || 'primary'} calculated as negative (${energyToday} kWh). Resetting start value.`);
      todayStartKwh = kwhLifetime;
      await this.setStoreValue(startKey, todayStartKwh).catch(this.error);
      energyToday = 0;
    }

    energyToday = Math.round(energyToday * 100) / 100;
    this.log(`Energy today calculation for ${storeKeySuffix || 'primary'}: current lifetime = ${kwhLifetime} kWh, start of day = ${todayStartKwh} kWh, energy today = ${energyToday} kWh`);
    return energyToday;
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    await this.applySettingsChange(newSettings, changedKeys, oldSettings);
  }

  // Called by RepairHelper after login_repair already validated the gateway connection (avoids a second login).
  async applyRepairedConnection(newSettings, { token }) {
    await this.setStoreValue('enphase_token', token);
    this.initApi(newSettings, token);
    this.registerWithApp(newSettings.envoy_serial);
    this.homey.app.triggerImmediatePoll(newSettings.envoy_serial);
  }

  async applySettingsChange(newSettings, changedKeys, oldSettings = this.getSettings()) {
    this.log('Device settings were modified:', JSON.stringify(changedKeys));

    // IP literals only: runtime connections never use hostnames.
    if (changedKeys.includes('envoy_ip') && net.isIP(newSettings.envoy_ip) === 0) {
      throw new Error(this.homey.__('driver.grid.error.invalid_ip'));
    }

    const plan = Credentials.planCredentialChange(this.homey, oldSettings, newSettings, changedKeys);
    if (plan.missingPassword) {
      throw new Error(this.homey.__('driver.grid.error.password_required'));
    }
    if (plan.login) {
      this.log('Re-initializing API client with updated settings...');

      // The stored token is only replaced after this test login succeeds, so a rejected change keeps the working token.
      const tempApi = new EnvoyApi({
        log: (msg, ...args) => this.log(`[API Test] ${msg}`, ...args),
        userEmail: plan.userEmail,
        password: plan.password,
        envoySerial: newSettings.envoy_serial,
        envoyIp: newSettings.envoy_ip,
      });

      try {
        await tempApi.verifyGateway();
        const token = await tempApi.fetchNewToken();

        this.log('Testing local connection and authentication with Envoy gateway...');
        await tempApi.getSessionCookie(token, true);
        this.log('Local connection and Envoy authentication verified successfully.');

        await this.setStoreValue('enphase_token', token);
        if (plan.entered) await Credentials.saveAccount(this.homey, plan.userEmail, plan.password);

        this.initApi(newSettings, token);

        this.log('Settings validated successfully. Token updated.');

        this.homey.app.triggerImmediatePoll(newSettings.envoy_serial);

      } catch (err) {
        this.error('Failed to validate new settings:', err.message);
        if (err.localeKey) throw new Error(this.homey.__(err.localeKey, err.localeTokens));
        const key = err.code === EnvoyApi.CREDENTIALS_REJECTED ? 'credentials_rejected' : 'save_settings_failed';
        throw new Error(this.homey.__(`driver.grid.error.${key}`, { message: err.message }));
      }
    }

    // Same as Enphase Solar: enabling 'Always on' reconnects the house.
    if (changedKeys.includes('always_on') && newSettings.always_on
      && this.hasCapability('onoff') && this.getCapabilityValue('onoff') === false) {
      this.log('"Always on" enabled while off-grid: reconnecting to the grid.');
      this.setGridRelay(true).catch(this.error);
    }

    if (changedKeys.includes('phase_capabilities')) {
      this.phases.setEnabled(newSettings.phase_capabilities);
      this.phases.update(this.lastState).catch(this.error);
    }

    // Homey persists new settings only after onSettings resolves, so poll until getSetting() reflects them.
    if (changedKeys.includes('poll_interval')) {
      this.pollChangePending = true;
    }
    if (this.pollChangePending || changedKeys.includes('envoy_serial')) {
      this.scheduleFollowUp({
        envoy_serial: newSettings.envoy_serial,
        poll_interval: newSettings.poll_interval,
      });
    }
  }

  scheduleFollowUp(expected, attempt = 0) {
    if (this.destroyed) return;
    if (this.reconfigureTimer) {
      this.homey.clearTimeout(this.reconfigureTimer);
    }
    this.reconfigureTimer = this.homey.setTimeout(() => {
      this.reconfigureTimer = null;
      this.runFollowUp(expected, attempt).catch(this.error);
    }, 500);
  }

  async runFollowUp(expected, attempt) {
    if (this.destroyed) return;

    const applied = this.getSetting('envoy_serial') === expected.envoy_serial
      && this.getSetting('poll_interval') === expected.poll_interval;
    if (!applied && attempt < 10) {
      this.scheduleFollowUp(expected, attempt + 1);
      return;
    }

    const serial = this.getSetting('envoy_serial');
    const wasRegistered = this.registeredSerial === serial;
    this.registerWithApp(serial);
    // A fresh registration already picked up poll_interval; an existing one must be told about the change.
    if (this.pollChangePending && wasRegistered) {
      await this.homey.app.reconfigureDevice(serial, this);
    }
    this.pollChangePending = false;
  }

}

module.exports = GridDevice;
