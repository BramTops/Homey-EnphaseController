'use strict';

const net = require('net');
const EnvoyApi = require('./EnvoyApi');
const PairingHelper = require('./PairingHelper');
const Credentials = require('./accountCredentials');

const SERIAL_REGEX = /^\d{12}$/;

function sameEmail(a, b) {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

// Match this device's serial when known so multi-gateway networks never overwrite the IP with another gateway's.
function selectDiscoveredGateway(discoveryResults, targetSerial) {
  const results = Array.isArray(discoveryResults)
    ? discoveryResults
    : Object.values(discoveryResults || {});

  for (const result of results) {
    if (!result) continue;
    const { ip, serial } = EnvoyApi.parseDiscoveryResult(result);
    if (targetSerial) {
      if (serial === targetSerial && ip) {
        return { ip, serial };
      }
    } else if (ip || serial) {
      return { ip: ip || '', serial: serial || '' };
    }
  }
  return { ip: '', serial: '' };
}

function resolveRepairCredentials(homey, deviceSettings = {}, input = {}) {
  const email = Credentials.clean(input.user_email) || Credentials.clean(deviceSettings.user_email);
  const enteredPassword = Credentials.clean(input.password);

  if (enteredPassword) {
    return { userEmail: email, password: enteredPassword, passwordEntered: true };
  }

  const resolved = Credentials.resolveCredentials(homey, {
    user_email: email,
    password: '',
  });
  if (resolved.password) {
    return { userEmail: resolved.userEmail, password: resolved.password, passwordEntered: false };
  }

  // Fallback for older devices whose password was still stored in device settings instead of app settings.
  const devEmail = Credentials.clean(deviceSettings.user_email);
  const devPassword = Credentials.clean(deviceSettings.password);
  if (devPassword && (!email || sameEmail(email, devEmail))) {
    return { userEmail: email || devEmail, password: devPassword, passwordEntered: false };
  }

  return { userEmail: resolved.userEmail || email, password: '', passwordEntered: false };
}

// Fails closed: if a legacy driver cannot be enumerated, block rather than assuming no conflict.
async function hasLegacySolarConflict(driver, serial, errorPrefix) {
  try {
    return !!(await PairingHelper.findLegacySolarConflict(driver.homey, serial, { throwOnError: true }));
  } catch (err) {
    driver.error('Legacy solar conflict check failed, blocking repair:', err.message);
    throw new Error(driver.homey.__(`${errorPrefix}.error.auth_failed`, { message: err.message }));
  }
}

/**
 * Shared repair session for gateway-backed drivers (solar, grid, battery).
 * Auto-detects the gateway IP matched to this device's serial, reuses the saved Enphase password unless changed,
 * validates once, and propagates the repaired IP/token to sibling devices on the same gateway.
 */
function setupRepairSession(driver, session, device, options = {}) {
  const {
    errorPrefix = 'driver.solar',
    checkLegacySolarConflict = false,
    createApi = (cfg) => new EnvoyApi(cfg),
    scanMdns = (log, error, homey, opts) => PairingHelper.scanMdnsDirect(log, error, homey, opts),
  } = options;

  driver.log(`Repair session started for: ${device.getName()}`);

  const currentSerial = Credentials.clean((device.getSettings() || {}).envoy_serial);
  const discoveryStrategy = typeof driver.getDiscoveryStrategy === 'function'
    ? driver.getDiscoveryStrategy()
    : null;
  let discoveryResultListener = null;
  let verified = null;

  if (discoveryStrategy) {
    discoveryResultListener = (result) => {
      if (!result) return;
      const { ip, serial } = EnvoyApi.parseDiscoveryResult(result);
      const matches = currentSerial ? (serial === currentSerial && !!ip) : !!(ip || serial);
      if (matches) {
        session.emit('discovery_update', { ip, serial }).catch((err) => {
          driver.error('Failed to emit discovery update to repair screen:', err.message);
        });
      }
    };
    discoveryStrategy.on('result', discoveryResultListener);
  }

  session.setHandler('disconnect', async () => {
    driver.log('Repair session disconnected.');
    if (discoveryStrategy && discoveryResultListener) {
      discoveryStrategy.removeListener('result', discoveryResultListener);
    }
  });

  PairingHelper.registerGetSerialHandler(driver, session);

  session.setHandler('get_current_settings', async () => {
    const settings = device.getSettings() || {};
    const creds = resolveRepairCredentials(driver.homey, settings);
    return {
      user_email: creds.userEmail,
      has_saved_password: !!creds.password,
      envoy_serial: Credentials.clean(settings.envoy_serial),
      envoy_ip: Credentials.clean(settings.envoy_ip),
    };
  });

  session.setHandler('get_discovered_ip', async () => {
    driver.log('Performing auto-detection for Envoy IP during repair...');
    let discoveryResults = {};

    try {
      if (discoveryStrategy) {
        discoveryResults = discoveryStrategy.getDiscoveryResults();
      }
    } catch (err) {
      driver.error('Failed to retrieve discovery results:', err.message);
    }

    let { ip: discoveredIp, serial: discoveredSerial } = selectDiscoveredGateway(discoveryResults, currentSerial);

    if (!discoveredIp) {
      const directResult = await scanMdns(
        driver.log.bind(driver),
        driver.error.bind(driver),
        driver.homey,
        { targetSerial: currentSerial || null },
      );
      if (directResult && directResult.ip) {
        discoveredIp = directResult.ip;
        discoveredSerial = directResult.serial || discoveredSerial;
      }
    }

    return {
      ip: discoveredIp || '',
      serial: discoveredSerial || '',
    };
  });

  session.setHandler('login_repair', async (data) => {
    verified = null;

    const userEmail = Credentials.clean(data && data.user_email);
    const enteredPassword = Credentials.clean(data && data.password);
    const envoySerial = Credentials.clean(data && data.envoy_serial);
    const envoyIp = Credentials.clean(data && data.envoy_ip);

    if (!userEmail || !envoySerial || !envoyIp) {
      throw new Error(driver.homey.__(`${errorPrefix}.error.fields_required`));
    }

    const creds = resolveRepairCredentials(driver.homey, device.getSettings() || {}, {
      user_email: userEmail,
      password: enteredPassword,
    });
    if (!creds.password) {
      throw new Error(driver.homey.__(`${errorPrefix}.error.password_required`));
    }

    if (!SERIAL_REGEX.test(envoySerial)) {
      throw new Error(driver.homey.__(`${errorPrefix}.error.invalid_serial`));
    }

    // IP literals only: runtime connections never use hostnames.
    if (net.isIP(envoyIp) === 0) {
      throw new Error(driver.homey.__(`${errorPrefix}.error.invalid_ip`));
    }

    if (checkLegacySolarConflict && await hasLegacySolarConflict(driver, envoySerial, errorPrefix)) {
      throw new Error(driver.homey.__('pair.error.legacy_solar_conflict'));
    }

    driver.log(`Repair login attempt for email: ${userEmail}, Serial: ${envoySerial}, IP: ${envoyIp}`);

    const api = createApi({
      log: (msg, ...args) => driver.log(`[API Repair] ${msg}`, ...args),
      userEmail,
      password: creds.password,
      envoySerial,
      envoyIp,
    });

    try {
      await api.verifyGateway();
      const token = await api.fetchNewToken();
      driver.log('Token fetched successfully during repair.');

      await api.getSessionCookie(token, true);
      driver.log('Local connection and Envoy authentication verified successfully.');

      const { isMaintainer } = api.evaluateTokenRole(token);
      driver.log(`Token evaluation completed. Is Maintainer: ${isMaintainer}`);

      verified = {
        userEmail,
        password: creds.password,
        passwordEntered: creds.passwordEntered,
        envoySerial,
        envoyIp,
        token,
        isMaintainer,
      };

      return {
        success: true,
        isMaintainer,
      };
    } catch (err) {
      driver.error('Authentication test failed during repair:', err.message);
      if (err.localeKey) throw new Error(driver.homey.__(err.localeKey, err.localeTokens));
      const key = err.code === EnvoyApi.CREDENTIALS_REJECTED ? 'credentials_rejected' : 'auth_failed';
      throw new Error(driver.homey.__(`${errorPrefix}.error.${key}`, { message: err.message }));
    }
  });

  session.setHandler('save_repair_settings', async (data) => {
    if (!verified) {
      throw new Error(driver.homey.__(`${errorPrefix}.error.auth_failed`, { message: 'Not authenticated' }));
    }

    const submittedEmail = Credentials.clean(data && data.user_email);
    const submittedSerial = Credentials.clean(data && data.envoy_serial);
    const submittedIp = Credentials.clean(data && data.envoy_ip);
    if (
      (submittedEmail && !sameEmail(submittedEmail, verified.userEmail))
      || (submittedSerial && submittedSerial !== verified.envoySerial)
      || (submittedIp && submittedIp !== verified.envoyIp)
    ) {
      throw new Error(driver.homey.__(`${errorPrefix}.error.auth_failed`, { message: 'Settings changed after verification' }));
    }

    if (checkLegacySolarConflict && await hasLegacySolarConflict(driver, verified.envoySerial, errorPrefix)) {
      throw new Error(driver.homey.__('pair.error.legacy_solar_conflict'));
    }

    driver.log(`Saving repaired settings for ${device.getName()} (SN ${verified.envoySerial}, IP ${verified.envoyIp})`);

    const savedEmail = Credentials.clean(driver.homey.settings.get('user_email'));
    const savedPassword = Credentials.clean(driver.homey.settings.get('password'));
    if (verified.passwordEntered || !savedPassword || !sameEmail(savedEmail, verified.userEmail)) {
      await Credentials.saveAccount(driver.homey, verified.userEmail, verified.password);
    }

    const previous = device.getSettings() || {};
    const patch = {
      user_email: verified.userEmail,
      password: '',
      envoy_serial: verified.envoySerial,
      envoy_ip: verified.envoyIp,
    };
    await device.setSettings(patch);

    const updatedSettings = { ...previous, ...patch };
    await device.applyRepairedConnection(updatedSettings, {
      token: verified.token,
      isMaintainer: verified.isMaintainer,
    });

    if (driver.homey.app && typeof driver.homey.app.propagateGatewayConnection === 'function') {
      await driver.homey.app.propagateGatewayConnection(verified.envoySerial, {
        ip: verified.envoyIp,
        userEmail: verified.userEmail,
        token: verified.token,
        isMaintainer: verified.isMaintainer,
        excludeDevice: device,
      });
    }

    return { success: true };
  });
}

module.exports = {
  selectDiscoveredGateway,
  resolveRepairCredentials,
  setupRepairSession,
};
