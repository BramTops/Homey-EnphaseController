'use strict';

require('./helpers/homeyStub');

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  selectDiscoveredGateway,
  resolveRepairCredentials,
  setupRepairSession,
} = require('../lib/RepairHelper');
const EnphaseController = require('../app');

function makeSession() {
  const handlers = {};
  const emitted = [];
  return {
    handlers,
    emitted,
    setHandler(name, fn) {
      handlers[name] = fn;
    },
    async emit(event, payload) {
      emitted.push({ event, payload });
    },
  };
}

function makeDevice(initialSettings = {}, name = 'Enphase Solar') {
  let settings = { ...initialSettings };
  const store = {};
  const applied = [];
  const roleUpdates = [];
  return {
    store,
    applied,
    roleUpdates,
    getName: () => name,
    getSettings: () => ({ ...settings }),
    async setSettings(patch) {
      settings = { ...settings, ...patch };
    },
    async setStoreValue(key, val) {
      store[key] = val;
    },
    async applyRepairedConnection(newSettings, conn) {
      applied.push({ newSettings, conn });
    },
    async updateRole(isMaintainer) {
      roleUpdates.push(isMaintainer);
    },
  };
}

function makeDriver({
  appSettings = { user_email: 'owner@example.com', password: 'saved-secret' },
  discoveryResults = {},
  propagateSpy = null,
} = {}) {
  const store = { ...appSettings };
  const listeners = new Map();
  const discoveryStrategy = {
    getDiscoveryResults: () => discoveryResults,
    on(event, fn) {
      listeners.set(event, fn);
    },
    removeListener(event, fn) {
      if (listeners.get(event) === fn) listeners.delete(event);
    },
    fire(event, payload) {
      const fn = listeners.get(event);
      if (fn) fn(payload);
    },
  };

  return {
    store,
    discoveryStrategy,
    listeners,
    log: () => {},
    error: () => {},
    getDiscoveryStrategy: () => discoveryStrategy,
    homey: {
      __: (key, tokens) => (tokens ? `${key}:${JSON.stringify(tokens)}` : key),
      settings: {
        get: (key) => store[key],
        set: async (key, val) => {
          store[key] = val;
        },
      },
      app: {
        propagateGatewayConnection: propagateSpy || (async () => {}),
      },
      drivers: {
        getDriver: () => ({ getDevices: () => [] }),
      },
    },
  };
}

test.describe('selectDiscoveredGateway', () => {
  test('matches the target serial and ignores other gateways on multi-gateway networks', () => {
    const results = {
      other: { address: '192.168.1.10', txt: { serialnum: '122200000001' } },
      mine: { address: '192.168.1.25', txt: { serialnum: '122219006201' } },
    };
    assert.deepEqual(
      selectDiscoveredGateway(results, '122219006201'),
      { ip: '192.168.1.25', serial: '122219006201' },
    );
    assert.deepEqual(
      selectDiscoveredGateway({ other: results.other }, '122219006201'),
      { ip: '', serial: '' },
    );
  });
});

test.describe('resolveRepairCredentials', () => {
  test('reuses saved app password when password field is blank and email matches', () => {
    const driver = makeDriver();
    const res = resolveRepairCredentials(driver.homey, { user_email: 'owner@example.com', password: '' }, {
      user_email: 'OWNER@example.com',
      password: '',
    });
    assert.deepEqual(res, { userEmail: 'OWNER@example.com', password: 'saved-secret', passwordEntered: false });
  });

  test('does not reuse saved password when switching to a different account', () => {
    const driver = makeDriver();
    const res = resolveRepairCredentials(driver.homey, { user_email: 'owner@example.com', password: '' }, {
      user_email: 'installer@example.com',
      password: '',
    });
    assert.equal(res.password, '');
  });

  test('falls back to legacy device-stored password if app settings are empty', () => {
    const driver = makeDriver({ appSettings: {} });
    const res = resolveRepairCredentials(driver.homey, { user_email: 'old@example.com', password: 'legacy-pw' }, {
      user_email: 'old@example.com',
      password: '',
    });
    assert.deepEqual(res, { userEmail: 'old@example.com', password: 'legacy-pw', passwordEntered: false });
  });
});

test.describe('setupRepairSession', () => {
  test('get_current_settings omits plaintext password and exposes has_saved_password', async () => {
    const driver = makeDriver();
    const session = makeSession();
    const device = makeDevice({
      envoy_serial: '122219006201',
      envoy_ip: '192.168.1.148',
      user_email: 'owner@example.com',
      password: '',
    });

    setupRepairSession(driver, session, device);
    const current = await session.handlers.get_current_settings();
    assert.deepEqual(current, {
      user_email: 'owner@example.com',
      has_saved_password: true,
      envoy_serial: '122219006201',
      envoy_ip: '192.168.1.148',
    });
    assert.equal('password' in current, false);
  });

  test('discovery_update and get_discovered_ip filter by this device serial and pass targetSerial to mDNS fallback', async () => {
    const scanCalls = [];
    const driver = makeDriver({
      discoveryResults: {
        other: { address: '192.168.1.99', txt: { serialnum: '122200000001' } },
      },
    });
    const session = makeSession();
    const device = makeDevice({ envoy_serial: '122219006201', envoy_ip: '192.168.1.148' });

    setupRepairSession(driver, session, device, {
      scanMdns: async (_log, _err, _homey, opts) => {
        scanCalls.push(opts);
        return { ip: '192.168.1.200', serial: '122219006201' };
      },
    });

    driver.discoveryStrategy.fire('result', { address: '192.168.1.99', txt: { serialnum: '122200000001' } });
    assert.equal(session.emitted.length, 0);

    driver.discoveryStrategy.fire('result', { address: '192.168.1.201', txt: { serialnum: '122219006201' } });
    assert.deepEqual(session.emitted, [{ event: 'discovery_update', payload: { ip: '192.168.1.201', serial: '122219006201' } }]);

    const discovered = await session.handlers.get_discovered_ip();
    assert.deepEqual(discovered, { ip: '192.168.1.200', serial: '122219006201' });
    assert.deepEqual(scanCalls, [{ targetSerial: '122219006201' }]);

    await session.handlers.disconnect();
    assert.equal(driver.listeners.size, 0);
  });

  test('login_repair reuses saved password, validates once, never returns token, and save propagates to siblings', async () => {
    const propagated = [];
    const apiConfigs = [];
    const driver = makeDriver({
      propagateSpy: async (serial, payload) => {
        propagated.push({ serial, payload });
      },
    });
    const session = makeSession();
    const device = makeDevice({
      envoy_serial: '122219006201',
      envoy_ip: '192.168.1.148',
      user_email: 'owner@example.com',
      password: 'old-device-password',
    });

    setupRepairSession(driver, session, device, {
      errorPrefix: 'driver.solar',
      checkLegacySolarConflict: true,
      createApi: (cfg) => {
        apiConfigs.push(cfg);
        return {
          verifyGateway: async () => {},
          fetchNewToken: async () => 'jwt-token-123',
          getSessionCookie: async () => 'cookie',
          evaluateTokenRole: () => ({ isMaintainer: true }),
        };
      },
    });

    const loginRes = await session.handlers.login_repair({
      user_email: 'owner@example.com',
      password: '',
      envoy_serial: '122219006201',
      envoy_ip: '192.168.1.200',
    });
    assert.deepEqual(loginRes, { success: true, isMaintainer: true });
    assert.equal(apiConfigs.length, 1);
    assert.equal(apiConfigs[0].password, 'saved-secret');

    const saveRes = await session.handlers.save_repair_settings({
      user_email: 'owner@example.com',
      envoy_serial: '122219006201',
      envoy_ip: '192.168.1.200',
    });
    assert.deepEqual(saveRes, { success: true });
    // Single login only: save does not construct a second EnvoyApi.
    assert.equal(apiConfigs.length, 1);
    // Plaintext password is never written to device settings.
    assert.equal(device.getSettings().password, '');
    assert.equal(device.getSettings().envoy_ip, '192.168.1.200');
    assert.equal(device.applied.length, 1);
    assert.deepEqual(device.applied[0].conn, { token: 'jwt-token-123', isMaintainer: true });
    assert.equal(propagated.length, 1);
    assert.equal(propagated[0].serial, '122219006201');
    assert.equal(propagated[0].payload.ip, '192.168.1.200');
    assert.equal(propagated[0].payload.token, 'jwt-token-123');
    assert.equal(propagated[0].payload.excludeDevice, device);
  });

  test('login_repair rejects missing password when switching to a different email', async () => {
    const driver = makeDriver();
    const session = makeSession();
    const device = makeDevice({
      envoy_serial: '122219006201',
      envoy_ip: '192.168.1.148',
      user_email: 'owner@example.com',
    });

    setupRepairSession(driver, session, device, { errorPrefix: 'driver.grid' });
    await assert.rejects(
      () => session.handlers.login_repair({
        user_email: 'other@example.com',
        password: '',
        envoy_serial: '122219006201',
        envoy_ip: '192.168.1.200',
      }),
      /driver\.grid\.error\.password_required/,
    );
  });

  test('failed login_repair never mutates saved app credentials', async () => {
    const driver = makeDriver();
    const session = makeSession();
    const device = makeDevice({
      envoy_serial: '122219006201',
      envoy_ip: '192.168.1.148',
      user_email: 'owner@example.com',
    });

    setupRepairSession(driver, session, device, {
      errorPrefix: 'driver.battery',
      createApi: () => ({
        verifyGateway: async () => {},
        fetchNewToken: async () => {
          throw new Error('EHOSTUNREACH');
        },
      }),
    });

    await assert.rejects(
      () => session.handlers.login_repair({
        user_email: 'new@example.com',
        password: 'wrong',
        envoy_serial: '122219006201',
        envoy_ip: '192.168.1.200',
      }),
      /driver\.battery\.error\.auth_failed/,
    );
    assert.equal(driver.store.user_email, 'owner@example.com');
    assert.equal(driver.store.password, 'saved-secret');
  });
});

test.describe('EnphaseController.propagateGatewayConnection', () => {
  test('syncs IP, email, token and role to sibling gateway devices without touching inverters settings', async () => {
    const solar = makeDevice({
      envoy_serial: '122219006201', envoy_ip: '192.168.1.200', user_email: 'new@example.com', password: '',
    }, 'Enphase Solar');
    const grid = makeDevice({
      envoy_serial: '122219006201', envoy_ip: '192.168.1.148', user_email: 'old@example.com', password: 'old',
    }, 'Enphase Grid');
    const inverters = makeDevice({
      envoy_serial: '122219006201', underperformance_threshold: 15,
    }, 'Enphase Solar inverters');
    delete inverters.updateRole;

    const app = Object.create(EnphaseController.prototype);
    app.log = () => {};
    app.error = () => {};
    app._pairedDevices = () => [solar, grid, inverters];

    await app.propagateGatewayConnection('122219006201', {
      ip: '192.168.1.200',
      userEmail: 'new@example.com',
      token: 'fresh-jwt',
      isMaintainer: true,
      excludeDevice: solar,
    });

    assert.equal(solar.store.enphase_token, undefined);
    assert.deepEqual(grid.getSettings(), {
      envoy_serial: '122219006201',
      envoy_ip: '192.168.1.200',
      user_email: 'new@example.com',
      password: '',
    });
    assert.equal(grid.store.enphase_token, 'fresh-jwt');
    assert.deepEqual(grid.roleUpdates, [true]);
    assert.deepEqual(inverters.getSettings(), {
      envoy_serial: '122219006201',
      underperformance_threshold: 15,
    });
    assert.equal(inverters.store.enphase_token, 'fresh-jwt');
  });
});
