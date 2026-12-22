'use strict';

const net = require('net');
const Homey = require('homey');
const EnvoyApi = require('../../lib/EnvoyApi');
const PairingHelper = require('../../lib/PairingHelper');
const Credentials = require('../../lib/accountCredentials');
const { PhaseCapabilities, SOLAR_PHASE_GROUPS } = require('../../lib/phaseCapabilities');
const { shouldLogAgain, migrateCapability } = require('../../lib/helpers');

const REGISTRATION = { telemetry: 'production', fast: true, sources: ['meters', 'production'] };

// While blocked by a legacy solar device, re-check periodically so removing the old device frees this one without a restart.
const CONFLICT_RECHECK_MS = 5 * 60 * 1000;

// After a transient failure enumerating legacy drivers (e.g. during app start), retry once soon before CONFLICT_RECHECK_MS.
const CONFLICT_QUICK_RETRY_MS = 15 * 1000;

class SolarDevice extends Homey.Device {

  async onInit() {
    this.log('Solar Device has been initialized');

    const settings = this.getSettings();

    const initialToken = this.getStoreValue('enphase_token');
    this.isMaintainer = !!this.getStoreValue('is_maintainer');
    // "Ignore production meter" (preset at pairing for gateways with a production meter but no CT clamps):
    // gateway counts as unmetered even before the first poll updates the stored value.
    this.ignoreProductionMeter = !!settings.ignore_production_meter;
    this.isMetered = !!this.getStoreValue('is_metered') && !this.ignoreProductionMeter;
    this.productionLimiting = !!this.getStoreValue('production_limiting') && !this.ignoreProductionMeter;

    this.log(`Initializing device: SN ${settings.envoy_serial}, IP ${settings.envoy_ip}`);
    this.log(`Initial role: ${this.isMaintainer ? 'Maintainer / Installer' : 'System Owner'}`);
    this.log(`Initial metered status: ${this.isMetered ? 'Metered' : 'Standard/Unmetered'}`);

    if (!this.hasCapability('measure_power')) {
      this.log('Adding missing capability: measure_power');
      await this.addCapability('measure_power').catch((err) => {
        this.error('Failed to add capability measure_power:', err.message);
      });
    }
    if (!this.hasCapability('meter_power')) {
      this.log('Adding missing capability: meter_power');
      await this.addCapability('meter_power').catch((err) => {
        this.error('Failed to add capability meter_power:', err.message);
      });
    }
    if (this.hasCapability('active_panels')) {
      this.log('Removing old capability: active_panels');
      await this.removeCapability('active_panels').catch((err) => {
        this.error('Failed to remove capability active_panels:', err.message);
      });
    }
    if (this.hasCapability('active_inverters')) {
      this.log('Removing old capability: active_inverters');
      await this.removeCapability('active_inverters').catch((err) => {
        this.error('Failed to remove capability active_inverters:', err.message);
      });
    }
    if (!this.hasCapability('connected_inverters')) {
      this.log('Adding missing capability: connected_inverters');
      await this.addCapability('connected_inverters').catch((err) => {
        this.error('Failed to add capability connected_inverters:', err.message);
      });
    }
    if (!this.hasCapability('last_update')) {
      this.log('Adding missing capability: last_update');
      await this.addCapability('last_update').catch((err) => {
        this.error('Failed to add capability last_update:', err.message);
      });
    }
    if (!this.hasCapability('power_production')) {
      this.log('Adding missing capability: power_production');
      await this.addCapability('power_production').catch((err) => {
        this.error('Failed to add capability power_production:', err.message);
      });
    }
    if (!this.hasCapability('control_state')) {
      this.log('Adding missing capability: control_state');
      await this.addCapability('control_state').catch((err) => {
        this.error('Failed to add capability control_state:', err.message);
      });
    }
    if (!this.hasCapability('metered_gateway')) {
      this.log('Adding missing capability: metered_gateway');
      await this.addCapability('metered_gateway').catch((err) => {
        this.error('Failed to add capability metered_gateway:', err.message);
      });
    }
    // 2.2.0: custom meter_power_today became a meter_power sub-capability, so Homey styles it like the other energy values.
    await migrateCapability(this, 'meter_power_today', 'meter_power.today');
    if (!this.hasCapability('meter_power.today')) {
      this.log('Adding missing capability: meter_power.today');
      await this.addCapability('meter_power.today').catch((err) => {
        this.error('Failed to add capability meter_power.today:', err.message);
      });
    }

    this.initApi(settings, initialToken);
    await Credentials.fillAccountEmail(this);

    this.registeredSerial = null;
    this.conflicted = false;
    this.unverified = false; // legacy conflict check failed transiently before any check succeeded: treated as blocked
    this.conflictVerified = false;
    this.conflictQuickRetried = false;
    this.conflictTimer = null;
    this.conflictQuickTimer = null;
    this.reconfigureTimer = null;
    this.pollChangePending = false;
    this.lastSolarObservedAt = 0;
    this.pendingState = null;
    this.stateApplying = false;
    this.destroyed = false;
    this.lastState = null;
    this.phases = new PhaseCapabilities(this, SOLAR_PHASE_GROUPS, settings.phase_capabilities);

    // Check same-serial legacy solar conflict before exposing any control capability/listener.
    await this.syncRegistration(settings.envoy_serial, { register: false });

    // In-memory cache for target_power to avoid UI race conditions when switching mode right after changing power.
    this.tempTargetPower = this.getCapabilityValue('target_power') || null;
    await this.ensurePelCapabilities();
    this.firstFailedPollTime = null;
    await this.syncRegistration(settings.envoy_serial);
  }

  async onAdded() {
    await PairingHelper.discardGatewayMigration(this.homey, this.getSetting('envoy_serial'));
  }

  async onUninit() {
    this.log('Solar Device is being uninitialized');
    this.destroyed = true;
    this.clearTimers();
    this.unregisterFromApp();
  }

  async onDeleted() {
    this.destroyed = true;
    this.clearTimers();
    this.unregisterFromApp();
  }

  clearTimers() {
    if (this.conflictTimer) {
      this.homey.clearInterval(this.conflictTimer);
      this.conflictTimer = null;
    }
    if (this.conflictQuickTimer) {
      this.homey.clearTimeout(this.conflictQuickTimer);
      this.conflictQuickTimer = null;
    }
    if (this.reconfigureTimer) {
      this.homey.clearTimeout(this.reconfigureTimer);
      this.reconfigureTimer = null;
    }
  }

  unregisterFromApp() {
    if (this.registeredSerial) {
      this.homey.app.unregisterDevice(this.registeredSerial, this);
      this.registeredSerial = null;
    }
  }

  /**
   * Conflict rule: a legacy `envoy`/`gateway` device on the same serial wins — this device stays unregistered and
   * marks itself unavailable (never touching the old device). Recovery: remove the old device, then wait for the
   * periodic re-check, restart the app, change any setting of this device, or run Repair.
   * Availability is core-owned while registered, so setAvailable/setUnavailable are only called while unregistered.
   * Transient enumeration errors keep the previous state and retry once after CONFLICT_QUICK_RETRY_MS; before the
   * first successful check the device stays unregistered and blocked (`unverified`).
   */
  async syncRegistration(serial, { register = true } = {}) {
    if (this.destroyed) return false;

    let conflict;
    try {
      conflict = await PairingHelper.findLegacySolarConflict(this.homey, serial, { throwOnError: true });
    } catch (err) {
      this.error('Legacy solar conflict check failed, keeping the previous state:', err.message);
      this.conflictCheckError = err.message;
      // Until a check succeeded the conflict is unknown: keep controls blocked (a verified device keeps its state).
      if (!this.conflictVerified) this.unverified = true;
      if (!this.destroyed) {
        if (!this.conflictTimer) {
          this.conflictTimer = this.homey.setInterval(() => {
            this.syncRegistration(this.getSetting('envoy_serial')).catch(this.error);
          }, CONFLICT_RECHECK_MS);
        }
        // Retry soon once (the legacy drivers are often not ready yet during app start), then every CONFLICT_RECHECK_MS.
        if (!this.conflictQuickRetried && !this.conflictQuickTimer) {
          this.conflictQuickRetried = true;
          this.conflictQuickTimer = this.homey.setTimeout(() => {
            this.conflictQuickTimer = null;
            this.syncRegistration(this.getSetting('envoy_serial')).catch(this.error);
          }, CONFLICT_QUICK_RETRY_MS);
        }
      }
      return false;
    }
    if (this.destroyed) return false;

    const wasUnverified = this.unverified;
    this.unverified = false;
    this.conflictVerified = true;
    this.conflictQuickRetried = false;

    if (conflict) {
      this.log(`Legacy ${conflict.driverId} device exists on this gateway; staying unregistered and unavailable.`);
      this.unregisterFromApp();
      this.conflicted = true;
      await this.setUnavailable(this.homey.__('driver.solar.error.legacy_conflict')).catch(this.error);
      if (this.destroyed) return false;
      if (!this.conflictTimer) {
        this.conflictTimer = this.homey.setInterval(() => {
          this.syncRegistration(this.getSetting('envoy_serial')).catch(this.error);
        }, CONFLICT_RECHECK_MS);
      }
      return true;
    }

    if (this.conflictTimer) {
      this.homey.clearInterval(this.conflictTimer);
      this.conflictTimer = null;
    }
    if (this.conflicted) {
      this.log('Legacy solar conflict resolved.');
      this.conflicted = false;
      // Not registered right now, so this is the only writer of availability; the core takes over on register.
      await this.setAvailable().catch(this.error);
      // Control was held back while blocked: run the control-capability test now, then expose the controls.
      await this.testProductionLimitingSupport();
      await this.ensurePelCapabilities();
    } else if (wasUnverified) {
      // Controls were held back only while the conflict was unverified: expose them now (no probe write needed).
      await this.ensurePelCapabilities();
    }

    if (this.destroyed) return false;
    if (register && this.registeredSerial !== serial) {
      this.unregisterFromApp();
      this.homey.app.registerDevice(serial, this, REGISTRATION);
      this.registeredSerial = serial;
    }
    return true;
  }

  assertNotConflicted() {
    if (this.conflicted || this.unverified) {
      throw new Error(this.homey.__('driver.solar.error.legacy_conflict'));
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
          await this.applySolarState(next);
        } catch (err) {
          this.error('Failed to apply solar state:', err.message);
        }
        this.lastState = next;
        await this.phases.update(next);
      }
    } finally {
      this.stateApplying = false;
    }
  }

  async applySolarState(state) {
    if (!state || !state.fields || !state.fields.solarW) return;

    const field = state.fields.solarW;
    const watts = state.solarW;
    // Null/stale fields keep the last good capability value; they are never written as zero.
    if (field.status !== 'fresh' || typeof watts !== 'number' || !Number.isFinite(watts)) return;
    if (typeof field.observedAt !== 'number' || !Number.isFinite(field.observedAt)) return;
    if (field.observedAt < this.lastSolarObservedAt) {
      // An older sample than the last accepted one (e.g. the source switched): keep the value, but say so.
      if (!this.skipLogged) this.skipLogged = new Map();
      if (shouldLogAgain(this.skipLogged, 'solarW', field.source || '', Date.now(), 5 * 60 * 1000)) {
        const behind = Math.round((this.lastSolarObservedAt - field.observedAt) / 1000);
        this.log(`Solar power reading skipped: source ${field.source} is ${behind} s older than the last accepted reading.`);
      }
      return;
    }
    this.lastSolarObservedAt = field.observedAt;

    if (this.getCapabilityValue('measure_power') !== watts) {
      await this.setCapabilityValue('measure_power', watts);
    }
    // last_update reflects the newest successful observation, never the time a request was attempted.
    const lastUpdateStr = await this.homey.app.formatTimeLocal(Math.round(field.observedAt / 1000));
    if (this.getCapabilityValue('last_update') !== lastUpdateStr) {
      await this.setCapabilityValue('last_update', lastUpdateStr);
    }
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

  // Remaps ON/OFF on metered gateways to DPEL commands. Earlier maintainer finding (not Enphase-documented):
  // powerForcedOff opens the production contactor and cuts battery/contactor comms; a 0 W DPEL limit curtails
  // microinverters without that side effect.
  registerOnoffListener() {
    if (this.onoffListenerRegistered) {
      return;
    }

    if (!this.hasCapability('onoff')) {
      return;
    }

    this.log('Registering capability listener for: onoff');
    this.registerCapabilityListener('onoff', async (value) => {
      this.log(`Switch toggled to: ${value ? 'ON (Enable Production)' : 'OFF (Disable Production)'}`);

      this.assertNotConflicted();

      if (!value && this.getSetting('always_on')) {
        this.log('Cannot turn off device: "Always on" setting is enabled.');
        throw new Error(this.homey.__('driver.solar.error.always_on'));
      }

      if (!this.isMaintainer) {
        this.error('Permission denied: Account role is not Maintainer / Installer.');
        throw new Error(this.homey.__('driver.solar.error.no_maintainer'));
      }

      try {
        const usePel = this.isMetered && this.isMaintainer && this.productionLimiting;
        if (usePel) {
          if (value) {
            await this.api.setDpelSettings({
              enable: false,
              export_limit: true,
              limit_value_W: 0,
            });
            await this.setCapabilityValue('target_power_mode', 'device').catch(this.error);
            this.log('Successfully remapped ON command to disable PEL (Normal solar production)');
          } else {
            await this.api.setDpelSettings({
              enable: true,
              export_limit: false,
              limit_value_W: 0,
            });
            await this.setCapabilityValue('target_power_mode', 'no_production').catch(this.error);
            this.log('Successfully remapped OFF command to set PEL to No production (0 W)');
          }
        } else {
          const forceOff = !value;
          await this.api.setPowerForcedOff(forceOff);
          this.log(`Successfully sent power production control command: powerForcedOff = ${forceOff}`);
        }
      } catch (err) {
        this.error('Failed to change power production state:', err.message);
        throw new Error(this.homey.__('driver.solar.error.command_failed', { message: err.message }));
      }
    });

    this.onoffListenerRegistered = true;
  }

  registerPelListeners() {
    if (this.pelListenersRegistered) {
      return;
    }

    if (this.hasCapability('target_power')) {
      this.log('Registering capability listener for: target_power');
      this.registerCapabilityListener('target_power', async (value) => {
        this.log(`Target power (production limit) changed in UI to: ${value} W`);
        this.assertNotConflicted();

        if (!this.isMaintainer) {
          throw new Error(this.homey.__('driver.solar.error.no_maintainer'));
        }
        if (!this.isMetered) {
          throw new Error(this.homey.__('driver.solar.error.not_metered'));
        }

        this.tempTargetPower = value;

        const mode = this.getCapabilityValue('target_power_mode') || 'device';
        if (mode === 'homey') {
          try {
            await this.api.setDpelSettings({
              enable: true,
              export_limit: false,
              limit_value_W: value,
            });
            this.log(`Successfully updated Envoy dynamic production limit to: ${value} W`);
          } catch (err) {
            this.error('Failed to set Envoy production limit:', err.message);
            throw new Error(this.homey.__('driver.solar.error.command_failed', { message: err.message }));
          }
        } else {
          this.log(`Currently in mode: ${mode}. Discarding target_power update (only active in Custom solar production mode).`);
        }
      });
    }

    if (this.hasCapability('target_power_mode')) {
      this.log('Registering capability listener for: target_power_mode');
      this.registerCapabilityListener('target_power_mode', async (value) => {
        this.log(`Target power mode changed in UI to: ${value}`);
        this.assertNotConflicted();

        if (value === 'no_production' && this.getSetting('always_on')) {
          this.log('Cannot set mode to "no_production": "Always on" setting is enabled.');
          throw new Error(this.homey.__('driver.solar.error.always_on'));
        }

        if (!this.isMaintainer) {
          throw new Error(this.homey.__('driver.solar.error.no_maintainer'));
        }
        if (!this.isMetered) {
          throw new Error(this.homey.__('driver.solar.error.not_metered'));
        }

        try {
          if (value === 'homey') {
            const targetPower = typeof this.tempTargetPower === 'number'
              ? this.tempTargetPower
              : (this.getCapabilityValue('target_power') || 0);
            await this.api.setDpelSettings({
              enable: true,
              export_limit: false,
              limit_value_W: targetPower,
            });
            await this.setCapabilityValue('onoff', true).catch(this.error);
            this.log(`Successfully enabled dynamic production limit with target: ${targetPower} W`);
          } else if (value === 'self_use') {
            const settings = this.getSettings();
            const offset = typeof settings.pel_offset === 'number' ? settings.pel_offset : 0;
            await this.api.setDpelSettings({
              enable: true,
              export_limit: true,
              limit_value_W: offset,
            });
            await this.setCapabilityValue('onoff', true).catch(this.error);
            this.log(`Successfully enabled self-use mode (zero export) with offset: ${offset} W`);
          } else if (value === 'no_production') {
            await this.api.setDpelSettings({
              enable: true,
              export_limit: false,
              limit_value_W: 0,
            });
            await this.setCapabilityValue('onoff', false).catch(this.error);
            this.log('Successfully enabled dynamic limit (No production: 0 W).');
          } else {
            await this.api.setDpelSettings({
              enable: false,
              export_limit: true,
              limit_value_W: 0,
            });
            await this.setCapabilityValue('onoff', true).catch(this.error);
            this.log('Successfully disabled dynamic limit override (Normal production).');
          }
        } catch (err) {
          this.error('Failed to update Envoy PEL mode:', err.message);
          throw new Error(this.homey.__('driver.solar.error.command_failed', { message: err.message }));
        }
      });
    }

    this.pelListenersRegistered = true;
  }

  async ensurePelCapabilities() {
    // Control capabilities stay unexposed while a legacy solar device owns this gateway (syncRegistration calls this
    // again once the conflict is resolved or verified absent).
    if (this.conflicted || this.unverified) {
      return;
    }

    this.log(`ensurePelCapabilities check: isMaintainer = ${this.isMaintainer}, isMetered = ${this.isMetered}, productionLimiting = ${this.productionLimiting}`);

    const currentProdLimiting = this.isMetered && this.isMaintainer && this.productionLimiting;

    if (this.isMaintainer) {
      if (!this.hasCapability('onoff')) {
        this.log('Adding capability: onoff');
        await this.addCapability('onoff').catch((err) => {
          this.error('Failed to add capability onoff:', err.message);
        });
      }
      this.registerOnoffListener();

      if (this.isMetered) {
        if (!this.hasCapability('production_limiting')) {
          this.log('Adding capability: production_limiting');
          await this.addCapability('production_limiting').catch((err) => {
            this.error('Failed to add capability production_limiting:', err.message);
          });
        }
        await this.setCapabilityValue('production_limiting', currentProdLimiting).catch(this.error);
      } else if (this.hasCapability('production_limiting')) {
        this.log('Removing capability: production_limiting');
        await this.removeCapability('production_limiting').catch((err) => {
          this.error('Failed to remove capability production_limiting:', err.message);
        });
      }

      if (currentProdLimiting) {
        let addedAny = false;
        if (!this.hasCapability('target_power')) {
          this.log('Adding capability: target_power');
          await this.addCapability('target_power').catch((err) => {
            this.error('Failed to add capability target_power:', err.message);
          });
          addedAny = true;
        }
        if (!this.hasCapability('target_power_mode')) {
          this.log('Adding capability: target_power_mode');
          await this.addCapability('target_power_mode').catch((err) => {
            this.error('Failed to add capability target_power_mode:', err.message);
          });
          addedAny = true;
        }
        if (addedAny || !this.pelListenersRegistered) {
          this.registerPelListeners();
        }
      } else {
        if (this.hasCapability('target_power')) {
          this.log('Removing capability: target_power');
          await this.removeCapability('target_power').catch((err) => {
            this.error('Failed to remove capability target_power:', err.message);
          });
        }
        if (this.hasCapability('target_power_mode')) {
          this.log('Removing capability: target_power_mode');
          await this.removeCapability('target_power_mode').catch((err) => {
            this.error('Failed to remove capability target_power_mode:', err.message);
          });
        }
        this.pelListenersRegistered = false;
      }
    } else {
      if (this.hasCapability('onoff')) {
        this.log('Removing capability: onoff (unauthorized role)');
        await this.removeCapability('onoff').catch((err) => {
          this.error('Failed to remove capability onoff:', err.message);
        });
        this.onoffListenerRegistered = false;
      }
      if (this.hasCapability('production_limiting')) {
        this.log('Removing capability: production_limiting (unauthorized role)');
        await this.removeCapability('production_limiting').catch((err) => {
          this.error('Failed to remove capability production_limiting:', err.message);
        });
      }
      if (this.hasCapability('target_power')) {
        this.log('Removing capability: target_power (unauthorized role)');
        await this.removeCapability('target_power').catch((err) => {
          this.error('Failed to remove capability target_power:', err.message);
        });
      }
      if (this.hasCapability('target_power_mode')) {
        this.log('Removing capability: target_power_mode (unauthorized role)');
        await this.removeCapability('target_power_mode').catch((err) => {
          this.error('Failed to remove capability target_power_mode:', err.message);
        });
      }
      this.pelListenersRegistered = false;
    }
  }

  // Re-apply Homey PEL targets if Envoy reset them via its hourly cloud sync.
  async checkForPelCloudOverride(pelSettings) {
    const currentProdLimiting = this.isMetered && this.isMaintainer && this.productionLimiting;
    if (!currentProdLimiting || !pelSettings) {
      return;
    }

    const targetMode = this.hasCapability('target_power_mode') ? this.getCapabilityValue('target_power_mode') : null;
    const targetPower = this.hasCapability('target_power') ? this.getCapabilityValue('target_power') : null;

    if (!targetMode) {
      return;
    }

    let expectedEnable = false;
    let expectedExportLimit = true;
    let expectedLimit = 0;

    if (targetMode === 'homey') {
      expectedEnable = true;
      expectedExportLimit = false;
      expectedLimit = typeof targetPower === 'number' ? targetPower : 0;
    } else if (targetMode === 'self_use') {
      expectedEnable = true;
      expectedExportLimit = true;
      const settings = this.getSettings();
      expectedLimit = typeof settings.pel_offset === 'number' ? settings.pel_offset : 0;
    } else if (targetMode === 'no_production') {
      expectedEnable = true;
      expectedExportLimit = false;
      expectedLimit = 0;
    } else {
      expectedEnable = false;
    }

    const currentEnable = !!(pelSettings.dynamic_pel_settings && pelSettings.dynamic_pel_settings.enable);
    const currentExportLimit = !!(pelSettings.dynamic_pel_settings && pelSettings.dynamic_pel_settings.export_limit);
    const currentLimit = pelSettings.dynamic_pel_settings && typeof pelSettings.dynamic_pel_settings.limit_value_W === 'number'
      ? pelSettings.dynamic_pel_settings.limit_value_W
      : 0;

    if (
      expectedEnable !== currentEnable
      || (expectedEnable && (expectedExportLimit !== currentExportLimit || expectedLimit !== currentLimit))
    ) {
      this.log(
        `PEL discrepancy detected: Homey expected (enable: ${expectedEnable}, exportLimit: ${expectedExportLimit}, limit: ${expectedLimit}W), `
        + `Envoy reported (enable: ${currentEnable}, exportLimit: ${currentExportLimit}, limit: ${currentLimit}W). `
        + 'Envoy might have reset via cloud sync. Re-applying Homey configuration...',
      );

      try {
        await this.api.setDpelSettings({
          enable: expectedEnable,
          export_limit: expectedExportLimit,
          limit_value_W: expectedLimit,
        });
        this.log('Successfully re-applied PEL configuration to Envoy.');
      } catch (err) {
        this.error('Failed to re-apply PEL configuration:', err.message);
      }
    }
  }

  // Serialized so overlapping /home.json reports cannot race adding/removing wifi_strength.
  async onNetworkStatus(network) {
    this.networkChain = (this.networkChain || Promise.resolve()).then(async () => {
      if (this.destroyed || !network) return;
      if (!network.wifi) {
        if (this.hasCapability('wifi_strength')) {
          this.log('Gateway is not on Wi-Fi: removing capability wifi_strength');
          await this.removeCapability('wifi_strength').catch((err) => {
            this.error('Failed to remove capability wifi_strength:', err.message);
          });
        }
        return;
      }
      if (!this.hasCapability('wifi_strength')) {
        this.log('Gateway is on Wi-Fi: adding capability wifi_strength');
        await this.addCapability('wifi_strength').catch((err) => {
          this.error('Failed to add capability wifi_strength:', err.message);
        });
      }
      if (this.hasCapability('wifi_strength')) {
        await this.setCapabilityValue('wifi_strength', network.signalPercent).catch((err) => {
          this.error('Failed to set wifi_strength:', err.message);
        });
      }
    });
    return this.networkChain;
  }

  async updateTelemetry(prodData, powerForcedOff, pelSettings = null) {
    this.log('Updating telemetry with data received from central poll...');

    const currentProdLimiting = this.isMetered && this.isMaintainer && this.productionLimiting;
    if (!currentProdLimiting) {
      let productionEnabled = !powerForcedOff;
      const overridden = await this.checkForCloudOverride(productionEnabled);
      if (overridden) {
        productionEnabled = false;
      }
      if (this.hasCapability('onoff')) {
        await this.setCapabilityValue('onoff', productionEnabled).catch(this.error);
      }
    }

    const currentDay = await this.homey.app.getLocalDayOfMonth();
    const energyToday = await this.calculateDailyEnergy(prodData, currentDay);
    await this.updateMeteredStatus(prodData);
    await this.ensurePelCapabilities();
    await this.updateDeviceCapabilities(prodData, powerForcedOff, energyToday, pelSettings);

    if (this.isMetered && pelSettings) {
      await this.checkForPelCloudOverride(pelSettings);
    }
  }

  // The gateway syncs with Enphase Cloud at the top of every hour (observed) and the cloud default
  // (production enabled) overwrites local forced-off, so the state is re-checked on every poll.
  // Production can therefore resume for up to one poll interval after each hour change.
  async checkForCloudOverride(productionEnabled) {
    const currentOnoffValue = this.hasCapability('onoff') ? this.getCapabilityValue('onoff') : null;

    if (this.isMaintainer && currentOnoffValue === false && productionEnabled === true) {
      this.log(
        'Discrepancy detected: Homey is OFF, but Envoy is ON (production enabled). '
        + 'The Envoy likely reset itself during its hourly cloud sync. '
        + "Re-applying the OFF command to enforce the user's setting.",
      );

      try {
        await this.api.setPowerForcedOff(true);
        this.log('Successfully re-applied power production control command: powerForcedOff = true');
        return true;
      } catch (err) {
        this.error('Failed to re-apply power production control command:', err.message);
      }
    }
    return false;
  }

  async calculateDailyEnergy(prodData, currentDay) {
    let todayDay = this.getStoreValue('today_day');
    let todayStartKwh = this.getStoreValue('today_start_kwh');

    // The baseline belongs to one lifetime counter (production meter or inverter totals; they differ by orders of
    // magnitude). A switch between them (setting "Ignore production meter") re-baselines like a new day. A baseline
    // saved before the source was recorded is adopted as is.
    const source = prodData.solarSource || null;
    const todaySource = this.getStoreValue('today_source');
    const sourceChanged = !!source && !!todaySource && todaySource !== source;
    if (source && todaySource !== source) {
      await this.setStoreValue('today_source', source).catch(this.error);
    }

    if (todayDay !== currentDay || typeof todayStartKwh !== 'number' || sourceChanged) {
      this.lastLifetimeKwh = null;
      this.log(`New day or counter source detected. Resetting today's start energy meter to: ${prodData.kwhLifetime} kWh `
        + `(previous day: ${todayDay}, current day: ${currentDay}, source: ${todaySource} -> ${source})`);
      todayDay = currentDay;
      todayStartKwh = prodData.kwhLifetime;
      await this.setStoreValue('today_day', todayDay).catch(this.error);
      await this.setStoreValue('today_start_kwh', todayStartKwh).catch(this.error);
    }

    // A lifetime counter never runs backwards. A lower reading is a glitch, e.g. a gateway that has just restarted
    // and has not heard from all inverters yet (observed: ~1,200 kWh too low for some minutes). Taking it as the new
    // start of the day would count the whole drop as today's energy once the counter recovers, so the reading is
    // skipped and the capabilities keep their last values. A real counter reset is picked up at the next new day.
    const floorKwh = Math.max(todayStartKwh, typeof this.lastLifetimeKwh === 'number' ? this.lastLifetimeKwh : todayStartKwh);
    if (prodData.kwhLifetime < floorKwh) {
      this.log(`Lifetime counter reading skipped: ${prodData.kwhLifetime} kWh is below the last accepted ${floorKwh} kWh `
        + '(a lifetime counter cannot decrease); keeping the start of day and the last values.');
      return null;
    }
    this.lastLifetimeKwh = prodData.kwhLifetime;

    let energyToday = prodData.kwhLifetime - todayStartKwh;
    energyToday = Math.round(energyToday * 100) / 100;
    this.log(`Energy today calculation: current lifetime = ${prodData.kwhLifetime} kWh, start of day = ${todayStartKwh} kWh, energy today = ${energyToday} kWh`);
    return energyToday;
  }

  async updateDeviceCapabilities(prodData, powerForcedOff, energyToday, pelSettings = null) {
    let productionEnabled = !powerForcedOff;

    const currentProdLimiting = this.isMetered && this.isMaintainer && this.productionLimiting;

    if (currentProdLimiting && pelSettings && pelSettings.dynamic_pel_settings) {
      const isEnabled = !!pelSettings.dynamic_pel_settings.enable;
      const isExport = !!pelSettings.dynamic_pel_settings.export_limit;
      const limit = pelSettings.dynamic_pel_settings.limit_value_W || 0;

      let mode = 'device';
      if (isEnabled) {
        if (isExport) {
          mode = 'self_use';
        } else {
          mode = limit === 0 ? 'no_production' : 'homey';
        }
      }

      productionEnabled = (mode !== 'no_production');

      if (this.hasCapability('target_power_mode')) {
        await this.setCapabilityValue('target_power_mode', mode).catch(this.error);
      }

      if (this.hasCapability('target_power') && mode === 'homey') {
        await this.setCapabilityValue('target_power', limit).catch(this.error);
      }
    }

    if (this.hasCapability('production_limiting')) {
      await this.setCapabilityValue('production_limiting', currentProdLimiting).catch(this.error);
    }

    this.log(
      `Telemetry updated: powerForcedOff = ${!productionEnabled}, `
      + `wattsNow = ${prodData.wattsNow} W, `
      + `kwhLifetime = ${prodData.kwhLifetime} kWh, `
      + `connectedInverters = ${prodData.connectedInverters}, `
      + `readingTime = ${prodData.readingTime}`,
    );

    if (this.hasCapability('onoff')) {
      this.log(`Setting capability 'onoff' to: ${productionEnabled}`);
      await this.setCapabilityValue('onoff', productionEnabled).catch(this.error);
    }
    // measure_power and last_update are written by onEnphaseState (snapshot), not here.
    // A skipped lifetime reading (see calculateDailyEnergy) must not reach meter_power either: Homey Energy would count
    // the recovery from the drop as production.
    if (energyToday !== null) {
      await this.setCapabilityValue('meter_power', prodData.kwhLifetime);
      await this.setCapabilityValue('meter_power.today', energyToday);
    }
    await this.setCapabilityValue('connected_inverters', prodData.connectedInverters);

    const powerProductionStr = productionEnabled
      ? this.homey.__('driver.solar.status.on')
      : this.homey.__('driver.solar.status.off');

    await this.setCapabilityValue('power_production', powerProductionStr);
    await this.setCapabilityValue('control_state', this.isMaintainer);
    await this.setCapabilityValue('metered_gateway', this.isMetered);
  }

  async updateMeteredStatus(prodData) {
    if (this.isMetered !== prodData.isMetered) {
      this.isMetered = prodData.isMetered;
      await this.setStoreValue('is_metered', this.isMetered).catch(this.error);

      if (this.isMetered) {
        await this.testProductionLimitingSupport();
      } else {
        this.productionLimiting = false;
        await this.setStoreValue('production_limiting', false).catch(this.error);
      }
    }
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    await this.applySettingsChange(newSettings, changedKeys, oldSettings);
  }

  // Called by RepairHelper after login_repair already validated the gateway connection (avoids a second login).
  async applyRepairedConnection(newSettings, { token, isMaintainer }) {
    this.isMaintainer = !!isMaintainer;
    await this.setStoreValue('is_maintainer', this.isMaintainer);
    await this.setStoreValue('enphase_token', token);
    this.initApi(newSettings, token);
    await this.syncRegistration(newSettings.envoy_serial);
    await this.testProductionLimitingSupport();
    await this.ensurePelCapabilities();
    if (this.hasCapability('control_state')) {
      await this.setCapabilityValue('control_state', this.isMaintainer).catch(this.error);
    }
    if (!this.conflicted && !this.unverified) {
      this.homey.app.triggerImmediatePoll(newSettings.envoy_serial);
    }
  }

  // Shared by onSettings (device.setSettings() does not trigger onSettings).
  async applySettingsChange(newSettings, changedKeys, oldSettings = this.getSettings()) {
    this.log('Device settings were modified:', JSON.stringify(changedKeys));

    // IP literals only: runtime connections never use hostnames.
    if (changedKeys.includes('envoy_ip') && net.isIP(newSettings.envoy_ip) === 0) {
      throw new Error(this.homey.__('driver.solar.error.invalid_ip'));
    }

    // Conflict rule for the serial that is about to become active: a legacy solar device wins, and nothing below
    // may write to the gateway. Fails closed if the legacy drivers cannot be checked.
    let restoreSerial = null;
    if (changedKeys.includes('envoy_serial') && !this.conflicted) {
      // Serial active before this change (settings may already be persisted by the repair flow).
      restoreSerial = this.registeredSerial || this.getSetting('envoy_serial');
      const checked = await this.syncRegistration(newSettings.envoy_serial, { register: false });
      if (!checked) {
        throw new Error(this.homey.__('driver.solar.error.save_settings_failed', { message: this.conflictCheckError || 'unknown' }));
      }
    }

    try {
      await this.applyValidatedSettings(newSettings, changedKeys, oldSettings);
    } catch (err) {
      // Change rejected (Homey reverts settings): undo the pre-check's conflict state for the new serial.
      if (restoreSerial && this.conflicted && !this.destroyed) {
        await this.syncRegistration(restoreSerial).catch(this.error);
      }
      throw err;
    }
  }

  async applyValidatedSettings(newSettings, changedKeys, oldSettings) {
    if (changedKeys.includes('always_on') && !this.conflicted) {
      this.log(`"Always on" setting changed to: ${newSettings.always_on}`);
      if (newSettings.always_on && this.isMaintainer) {
        const currentOnoff = this.hasCapability('onoff') ? this.getCapabilityValue('onoff') : null;
        if (currentOnoff === false) {
          this.log('"Always on" was enabled while device was OFF. Automatically turning device ON...');
          const usePel = this.isMetered && this.productionLimiting;
          try {
            if (usePel) {
              await this.api.setDpelSettings({
                enable: false,
                export_limit: true,
                limit_value_W: 0,
              });
              if (this.hasCapability('target_power_mode')) {
                await this.setCapabilityValue('target_power_mode', 'device');
              }
            } else {
              await this.api.setPowerForcedOff(false);
            }
            await this.setCapabilityValue('onoff', true);
          } catch (err) {
            this.error('Failed to enable production for Always on:', err.message);
            throw new Error(this.homey.__('driver.solar.error.command_failed', { message: err.message }));
          }
        }
      }
    }

    const plan = Credentials.planCredentialChange(this.homey, oldSettings, newSettings, changedKeys);
    if (plan.missingPassword) {
      throw new Error(this.homey.__('driver.solar.error.password_required'));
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

        const tokenRoleResult = tempApi.evaluateTokenRole(token);
        const { isMaintainer } = tokenRoleResult;
        this.log('Settings role verification completed. Is Maintainer:', isMaintainer);

        this.isMaintainer = isMaintainer;
        await this.setStoreValue('is_maintainer', isMaintainer);
        await this.setStoreValue('enphase_token', token);
        if (plan.entered) await Credentials.saveAccount(this.homey, plan.userEmail, plan.password);

        this.initApi(newSettings, token);
        await this.testProductionLimitingSupport();
        await this.ensurePelCapabilities();

        this.log('Settings validated successfully. Token and roles updated.');

        this.homey.app.triggerImmediatePoll(newSettings.envoy_serial);

      } catch (err) {
        this.error('Failed to validate new settings:', err.message);
        if (err.localeKey) throw new Error(this.homey.__(err.localeKey, err.localeTokens));
        const key = err.code === EnvoyApi.CREDENTIALS_REJECTED ? 'credentials_rejected' : 'save_settings_failed';
        throw new Error(this.homey.__(`driver.solar.error.${key}`, { message: err.message }));
      }
    }

    // The app scheduler reads this flag from the device, so the next poll switches source/metered/controls/baseline.
    if (changedKeys.includes('ignore_production_meter')) {
      this.ignoreProductionMeter = !!newSettings.ignore_production_meter;
      this.log(`"Ignore production meter" setting changed to: ${this.ignoreProductionMeter}`);
      if (!this.conflicted && this.registeredSerial) {
        this.homey.app.triggerImmediatePoll(this.registeredSerial);
      }
    }

    if (changedKeys.includes('phase_capabilities')) {
      this.phases.setEnabled(newSettings.phase_capabilities);
      this.phases.update(this.lastState).catch(this.error);
    }

    // Homey persists new settings only after onSettings resolves, so poll until getSetting() reflects them.
    // Any setting change also re-checks a standing legacy solar conflict.
    if (changedKeys.includes('poll_interval')) {
      this.pollChangePending = true;
    }
    if (this.pollChangePending || this.conflicted || changedKeys.includes('envoy_serial')) {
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
    await this.syncRegistration(serial);
    // A fresh registration already picked up poll_interval; an existing one must be told about the change.
    if (this.pollChangePending && wasRegistered && this.registeredSerial === serial) {
      await this.homey.app.reconfigureDevice(serial, this);
    }
    this.pollChangePending = false;
  }

  async updateRole(isMaintainer) {
    if (this.isMaintainer === isMaintainer) return;

    this.log(`Updating role dynamically. Active Maintainer/Installer status: ${isMaintainer}`);
    this.isMaintainer = isMaintainer;
    await this.setStoreValue('is_maintainer', isMaintainer).catch(this.error);

    if (isMaintainer) {
      await this.testProductionLimitingSupport();
    } else {
      this.productionLimiting = false;
      await this.setStoreValue('production_limiting', false).catch(this.error);
    }

    await this.ensurePelCapabilities();

    await this.setCapabilityValue('control_state', isMaintainer).catch(this.error);
  }

  async testProductionLimitingSupport() {
    // The test is a control write: never while a legacy solar device owns this gateway.
    if (this.conflicted || this.unverified) {
      return false;
    }

    if (!this.isMetered || !this.isMaintainer) {
      this.productionLimiting = false;
      await this.setStoreValue('production_limiting', false).catch(this.error);
      return false;
    }

    this.log('Testing local dynamic production limiting (DPEL) support on Gateway...');
    try {
      const originalSettings = await this.api.getDpelSettings();

      await this.api.setDpelSettings({
        enable: true,
        export_limit: true,
        limit_value_W: 10000,
      });

      this.productionLimiting = true;
      this.log('Dynamic production limiting (DPEL) support verified successfully.');

      const originalEnable = !!(originalSettings && originalSettings.dynamic_pel_settings && originalSettings.dynamic_pel_settings.enable);
      const originalExportLimit = !(originalSettings && originalSettings.dynamic_pel_settings && originalSettings.dynamic_pel_settings.export_limit === false);
      const originalLimit = originalSettings && originalSettings.dynamic_pel_settings && typeof originalSettings.dynamic_pel_settings.limit_value_W === 'number'
        ? originalSettings.dynamic_pel_settings.limit_value_W
        : 0;

      await this.api.setDpelSettings({
        enable: originalEnable,
        export_limit: originalExportLimit,
        limit_value_W: originalLimit,
      });

    } catch (err) {
      this.error('DPEL test write failed. Dynamic production limiting is not supported:', err.message);
      this.productionLimiting = false;

      try {
        const originalSettings = await this.api.getDpelSettings();
        if (originalSettings && originalSettings.dynamic_pel_settings) {
          const originalEnable = !!originalSettings.dynamic_pel_settings.enable;
          const originalExportLimit = originalSettings.dynamic_pel_settings.export_limit !== false;
          const originalLimit = originalSettings.dynamic_pel_settings.limit_value_W || 0;
          await this.api.setDpelSettings({
            enable: originalEnable,
            export_limit: originalExportLimit,
            limit_value_W: originalLimit,
          });
        }
      } catch (restoreErr) {
        // ignore restore errors
      }
    }

    await this.setStoreValue('production_limiting', this.productionLimiting).catch(this.error);
    return this.productionLimiting;
  }

}

module.exports = SolarDevice;
