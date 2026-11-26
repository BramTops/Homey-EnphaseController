'use strict';

const net = require('net');
const Homey = require('homey');

const PairingHelper = require('../../lib/PairingHelper');
const EnvoyApi = require('../../lib/EnvoyApi');

class SolarDriver extends Homey.Driver {

  async onInit() {
    this.log('Enphase Solar Driver has been initialized');
  }

  async onPair(session) {
    PairingHelper.setupPairingSession(this, session, {
      deviceNameKey: 'driver.solar.name',
      errorPrefix: 'driver.solar',
      allowProductionLimitProbe: true,
      detectUnwiredProductionMeter: true,
      blockLegacySolar: true,
      reuseKey: 'solar',
    });
  }

  // Fails closed: if a legacy driver cannot be enumerated, block rather than assuming no conflict.
  async hasLegacySolarConflict(serial) {
    try {
      return !!(await PairingHelper.findLegacySolarConflict(this.homey, serial, { throwOnError: true }));
    } catch (err) {
      this.error('Legacy solar conflict check failed, blocking repair:', err.message);
      throw new Error(this.homey.__('driver.solar.error.auth_failed', { message: err.message }));
    }
  }

  async onRepair(session, device) {
    this.log(`Repair session started for: ${device.getName()}`);

    const discoveryStrategy = this.getDiscoveryStrategy();
    let discoveryResultListener = null;

    if (discoveryStrategy) {
      discoveryResultListener = (result) => {
        if (!result) return;
        const { ip, serial } = EnvoyApi.parseDiscoveryResult(result);
        if (ip || serial) {
          session.emit('discovery_update', { ip, serial }).catch((err) => {
            this.error('Failed to emit discovery update to repair screen:', err.message);
          });
        }
      };
      discoveryStrategy.on('result', discoveryResultListener);
    }

    session.setHandler('disconnect', async () => {
      this.log('Repair session disconnected.');
      if (discoveryStrategy && discoveryResultListener) {
        discoveryStrategy.removeListener('result', discoveryResultListener);
      }
    });

    PairingHelper.registerGetSerialHandler(this, session);

    session.setHandler('get_current_settings', async () => {
      const settings = device.getSettings();
      return {
        user_email: settings.user_email || '',
        password: settings.password || '',
        envoy_serial: settings.envoy_serial || '',
        envoy_ip: settings.envoy_ip || '',
      };
    });

    session.setHandler('get_discovered_ip', async () => {
      this.log('Performing auto-detection for Envoy IP during repair...');
      let discoveredIp = '';
      let discoveredSerial = '';
      let discoveryResults = {};

      try {
        if (discoveryStrategy) {
          discoveryResults = discoveryStrategy.getDiscoveryResults();
        }
      } catch (err) {
        this.error('Failed to retrieve discovery results:', err.message);
      }

      for (const result of Object.values(discoveryResults)) {
        if (result) {
          const { ip, serial } = EnvoyApi.parseDiscoveryResult(result);
          if (ip || serial) {
            discoveredIp = ip;
            discoveredSerial = serial;
            break;
          }
        }
      }

      if (!discoveredIp && !discoveredSerial) {
        const directResult = await PairingHelper.scanMdnsDirect(this.log.bind(this), this.error.bind(this), this.homey);
        if (directResult) {
          discoveredIp = directResult.ip;
          discoveredSerial = directResult.serial;
        }
      }

      return {
        ip: discoveredIp || '',
        serial: discoveredSerial || '',
      };
    });

    session.setHandler('login_repair', async (data) => {
      const {
        user_email: userEmail,
        password,
        envoy_serial: envoySerial,
        envoy_ip: envoyIp,
      } = data;

      if (!userEmail || !password || !envoySerial || !envoyIp) {
        throw new Error(this.homey.__('driver.solar.error.fields_required'));
      }

      if (!/^\d{12}$/.test(envoySerial)) {
        throw new Error(this.homey.__('driver.solar.error.invalid_serial'));
      }

      // IP literals only: runtime connections never use hostnames.
      if (net.isIP(envoyIp) === 0) {
        throw new Error(this.homey.__('driver.solar.error.invalid_ip'));
      }

      // Same conflict rule as pairing, before any login or production-control probe (the new serial may differ).
      if (await this.hasLegacySolarConflict(envoySerial)) {
        throw new Error(this.homey.__('pair.error.legacy_solar_conflict'));
      }

      this.log(`Repair login attempt for email: ${userEmail}, Serial: ${envoySerial}, IP: ${envoyIp}`);

      const api = new EnvoyApi({
        log: (msg, ...args) => this.log(`[API Repair] ${msg}`, ...args),
        userEmail,
        password,
        envoySerial,
        envoyIp,
      });

      try {
        const token = await api.fetchNewToken();
        this.log('Token fetched successfully during repair.');

        await api.getSessionCookie(token, true);
        this.log('Local connection and Envoy authentication verified successfully.');

        const tokenRoleResult = api.evaluateTokenRole(token);
        const { isMaintainer } = tokenRoleResult;
        this.log(`Token evaluation completed. Is Maintainer: ${isMaintainer}`);

        return {
          success: true,
          isMaintainer,
          token,
        };
      } catch (err) {
        this.error('Authentication test failed during repair:', err.message);
        const key = err.code === EnvoyApi.CREDENTIALS_REJECTED ? 'credentials_rejected' : 'auth_failed';
        throw new Error(this.homey.__(`driver.solar.error.${key}`, { message: err.message }));
      }
    });

    session.setHandler('save_repair_settings', async (data) => {
      const {
        user_email: userEmail,
        password,
        envoy_serial: envoySerial,
        envoy_ip: envoyIp,
      } = data;

      if (await this.hasLegacySolarConflict(envoySerial)) {
        throw new Error(this.homey.__('pair.error.legacy_solar_conflict'));
      }

      this.log(`Saving repaired settings for gateway: ${device.getName()}`);

      await this.homey.settings.set('user_email', userEmail);
      await this.homey.settings.set('password', password);

      // device.setSettings() does not trigger device.onSettings(); roll back if validation fails.
      const previous = device.getSettings();
      await device.setSettings({
        user_email: userEmail,
        password,
        envoy_serial: envoySerial,
        envoy_ip: envoyIp,
      });
      try {
        await device.applySettingsChange(device.getSettings(), ['user_email', 'password', 'envoy_serial', 'envoy_ip']);
      } catch (err) {
        try {
          await device.setSettings(previous);
        } catch (rollbackErr) {
          this.error('Failed to roll back repaired settings:', rollbackErr.message);
        }
        throw err;
      }

      return { success: true };
    });
  }

}

module.exports = SolarDriver;
