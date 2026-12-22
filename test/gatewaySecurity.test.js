'use strict';

require('./helpers/homeyStub');

const test = require('node:test');
const assert = require('node:assert/strict');

const { withGateway } = require('./helpers/fakeGateway');
const EnvoyApi = require('../lib/EnvoyApi');
const { setupPairingSession } = require('../lib/PairingHelper');
const { setupRepairSession } = require('../lib/RepairHelper');

const SERIAL = '122301002135';
const OTHER_SERIAL = '122301009999';
const CLOUD_TOKEN = 'cloud-token';
// Unexpired JWT shape, otherwise the app would rightly replace it with a new cloud login.
const SAVED_TOKEN = `header.${Buffer.from('{"exp":4102444800}').toString('base64')}.signature`;
const CERTIFICATE_KEY = `gateway_certificate_${SERIAL}`;
const noop = () => {};

const text = (body, status = 200) => (req, res) => {
  res.statusCode = status;
  res.end(body);
};

// Every way in which the address can fail verification, with the error the user must see.
const REJECTED = [
  { name: 'different serial', serial: OTHER_SERIAL, error: /^pair\.error\.gateway_serial_mismatch/ },
  { name: 'no /info.xml', info: text('', 404), error: /^pair\.error\.gateway_unverified/ },
  { name: '/info.xml without a serial', info: text('<html>router login</html>'), error: /^pair\.error\.gateway_unverified/ },
  { name: 'malformed serial', info: text('<sn>1234</sn>'), error: /^pair\.error\.gateway_unverified/ },
  { name: 'dropped connection', info: (req) => req.socket.destroy(), error: /^pair\.error\.gateway_unverified/ },
  {
    name: 'redirect to a page with the right serial',
    info: (req, res) => {
      res.writeHead(302, { Location: '/real-gateway' });
      res.end();
    },
    error: /^pair\.error\.gateway_unverified/,
  },
];

const INVALID_ADDRESSES = [
  'envoy.local', 'example.com', '127.0.0.1/path', '127.0.0.1:8443', 'user@127.0.0.1', '127.0.0.1#', '999.1.1.1', '127.1',
];

async function withRejectingGateway({ serial = SERIAL, info }, fn) {
  await withGateway({ serial }, async (gateway) => {
    gateway.routes['/real-gateway'] = text(`<sn>${SERIAL}</sn>`);
    if (info) gateway.routes['/info.xml'] = info;
    await fn(gateway);
  });
}

function makeHomey(settings = {}, devices = []) {
  return {
    __: (key, tokens) => (tokens ? `${key}:${JSON.stringify(tokens)}` : key),
    settings: {
      get: (key) => settings[key],
      set: (key, value) => {
        settings[key] = value;
      },
    },
    drivers: {
      getDrivers: () => ({ solar: { getDevices: () => devices } }),
      getDriver: () => ({ getDevices: () => [] }),
    },
    app: { triggerImmediatePoll: noop, propagateGatewayConnection: async () => {} },
  };
}

function makeSession() {
  const handlers = {};
  return {
    handlers,
    setHandler: (name, fn) => {
      handlers[name] = fn;
    },
    emit: async () => {},
  };
}

// Replaces the Enphase cloud login; counts how often it is used.
const cloud = { logins: 0 };
const originalFetchNewToken = EnvoyApi.prototype.fetchNewToken;
test.beforeEach(() => {
  cloud.logins = 0;
  EnvoyApi.prototype.fetchNewToken = async () => {
    cloud.logins += 1;
    return CLOUD_TOKEN;
  };
});
test.after(() => {
  EnvoyApi.prototype.fetchNewToken = originalFetchNewToken;
});

function assertNoTokenSent(gateway) {
  assert.deepEqual(gateway.requests.filter((r) => r.authorization), []);
  assert.equal(cloud.logins, 0);
}

function assertVerifiedBeforeToken(gateway, token) {
  assert.deepEqual(gateway.requests.slice(0, 2), [
    { path: '/info.xml', authorization: null },
    { path: '/auth/check_jwt', authorization: `Bearer ${token}` },
  ]);
}

test.describe('EnvoyApi.verifyGateway', () => {
  const makeApi = (envoyIp) => new EnvoyApi({ log: noop, envoySerial: SERIAL, envoyIp });

  test('accepts the gateway with the expected serial', async () => {
    await withGateway({ serial: SERIAL }, async (gateway) => {
      await makeApi(gateway.ip).verifyGateway();
      assert.deepEqual(gateway.requests, [{ path: '/info.xml', authorization: null }]);
    });
  });

  test('reports both serials on a mismatch', async () => {
    await withGateway({ serial: OTHER_SERIAL }, async (gateway) => {
      await assert.rejects(() => makeApi(gateway.ip).verifyGateway(), {
        localeKey: 'pair.error.gateway_serial_mismatch',
        localeTokens: { found: OTHER_SERIAL, expected: SERIAL },
      });
    });
  });

  for (const address of [...INVALID_ADDRESSES, '', undefined]) {
    test(`rejects ${JSON.stringify(address)} without connecting`, async () => {
      await withGateway({ serial: SERIAL }, async (gateway) => {
        await assert.rejects(() => makeApi(address).verifyGateway(), { localeKey: 'pair.error.invalid_ip' });
        assert.deepEqual(gateway.requests, []);
      });
    });
  }
});

test.describe('pairing login', () => {
  function startPairing({ settings, devices } = {}) {
    const session = makeSession();
    const homey = makeHomey(settings, devices);
    setupPairingSession({
      homey, log: noop, error: noop, getDiscoveryStrategy: () => null,
    }, session, { errorPrefix: 'driver.solar' });
    return session.handlers;
  }
  const login = (handlers, ip, extra) => handlers.login({
    user_email: 'owner@example.com', password: 'secret', envoy_serial: SERIAL, envoy_ip: ip, ...extra,
  });
  const pairedDevice = {
    getSettings: () => ({ envoy_serial: SERIAL, user_email: 'owner@example.com', password: 'secret' }),
    getStoreValue: (key) => (key === 'enphase_token' ? SAVED_TOKEN : null),
  };
  const reuse = { password: '', reuse_saved: true };

  test('sends the new token only after the serial matched', async () => {
    await withGateway({ serial: SERIAL }, async (gateway) => {
      const handlers = startPairing();
      assert.equal((await login(handlers, gateway.ip)).success, true);
      assertVerifiedBeforeToken(gateway, CLOUD_TOKEN);
      const [device] = await handlers.list_devices();
      assert.equal(device.settings.envoy_ip, gateway.ip);
      assert.equal(device.store.enphase_token, CLOUD_TOKEN);
    });
  });

  test('sends a reused token only after the serial matched', async () => {
    await withGateway({ serial: SERIAL }, async (gateway) => {
      const handlers = startPairing({ devices: [pairedDevice] });
      assert.equal((await login(handlers, gateway.ip, reuse)).success, true);
      assertVerifiedBeforeToken(gateway, SAVED_TOKEN);
      assert.equal(cloud.logins, 0);
    });
  });

  for (const scenario of REJECTED) {
    for (const reused of [false, true]) {
      test(`${scenario.name}: sends no ${reused ? 'reused' : 'new'} token and adds no device`, async () => {
        await withRejectingGateway(scenario, async (gateway) => {
          const handlers = startPairing({ devices: reused ? [pairedDevice] : [] });
          await assert.rejects(() => login(handlers, gateway.ip, reused ? reuse : {}), { message: scenario.error });
          assertNoTokenSent(gateway);
          await assert.rejects(() => handlers.list_devices());
        });
      });
    }
  }

  for (const address of INVALID_ADDRESSES) {
    test(`rejects address "${address}" without connecting`, async () => {
      await withGateway({ serial: SERIAL }, async (gateway) => {
        await assert.rejects(() => login(startPairing(), address), { message: 'pair.error.invalid_ip' });
        assert.deepEqual(gateway.requests, []);
        assert.equal(cloud.logins, 0);
      });
    });
  }
});

test.describe('repair login', () => {
  function startRepair() {
    const session = makeSession();
    const settings = { user_email: 'owner@example.com', password: 'secret' };
    const device = {
      getName: () => 'Solar',
      getSettings: () => ({ envoy_serial: SERIAL, envoy_ip: '192.0.2.1', user_email: 'owner@example.com' }),
    };
    setupRepairSession({ homey: makeHomey(settings), log: noop, error: noop }, session, device);
    return session.handlers;
  }
  const login = (handlers, ip) => handlers.login_repair({
    user_email: 'owner@example.com', password: '', envoy_serial: SERIAL, envoy_ip: ip,
  });

  test('sends the token only after the serial matched', async () => {
    await withGateway({ serial: SERIAL }, async (gateway) => {
      assert.equal((await login(startRepair(), gateway.ip)).success, true);
      assertVerifiedBeforeToken(gateway, CLOUD_TOKEN);
    });
  });

  for (const scenario of REJECTED) {
    test(`${scenario.name}: sends no token and cannot be saved`, async () => {
      await withRejectingGateway(scenario, async (gateway) => {
        const handlers = startRepair();
        await assert.rejects(() => login(handlers, gateway.ip), { message: scenario.error });
        assertNoTokenSent(gateway);
        await assert.rejects(() => handlers.save_repair_settings({}), /auth_failed/);
      });
    });
  }

  for (const address of INVALID_ADDRESSES) {
    test(`rejects address "${address}" without connecting`, async () => {
      await withGateway({ serial: SERIAL }, async (gateway) => {
        await assert.rejects(() => login(startRepair(), address), { message: 'driver.solar.error.invalid_ip' });
        assert.deepEqual(gateway.requests, []);
        assert.equal(cloud.logins, 0);
      });
    });
  }
});

for (const driverId of ['solar', 'grid', 'battery']) {
  test.describe(`${driverId} device settings`, () => {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const DeviceClass = require(`../drivers/${driverId}/device`);
    const oldSettings = { envoy_serial: SERIAL, envoy_ip: '192.0.2.1', user_email: 'owner@example.com' };

    function makeDevice() {
      const device = Object.create(DeviceClass.prototype);
      const store = { enphase_token: SAVED_TOKEN };
      const activated = [];
      Object.assign(device, {
        homey: makeHomey({ user_email: 'owner@example.com', password: 'secret' }),
        log: noop,
        error: noop,
        getSettings: () => oldSettings,
        setStoreValue: async (key, value) => {
          store[key] = value;
        },
        initApi: (settings, token) => activated.push({ ip: settings.envoy_ip, token }),
        testProductionLimitingSupport: async () => {},
        ensurePelCapabilities: async () => {},
      });
      return { device, store, activated };
    }
    const changeIp = (device, ip) => device.applySettingsChange({ ...oldSettings, envoy_ip: ip }, ['envoy_ip'], oldSettings);

    test('activates a changed address only after the serial matched', async () => {
      await withGateway({ serial: SERIAL }, async (gateway) => {
        const { device, store, activated } = makeDevice();
        await changeIp(device, gateway.ip);
        assertVerifiedBeforeToken(gateway, CLOUD_TOKEN);
        assert.equal(store.enphase_token, CLOUD_TOKEN);
        assert.deepEqual(activated, [{ ip: gateway.ip, token: CLOUD_TOKEN }]);
      });
    });

    for (const scenario of REJECTED) {
      test(`${scenario.name}: sends no token and keeps the working connection`, async () => {
        await withRejectingGateway(scenario, async (gateway) => {
          const { device, store, activated } = makeDevice();
          await assert.rejects(() => changeIp(device, gateway.ip), { message: scenario.error });
          assertNoTokenSent(gateway);
          assert.equal(store.enphase_token, SAVED_TOKEN);
          assert.deepEqual(activated, []);
        });
      });
    }

    for (const address of INVALID_ADDRESSES) {
      test(`rejects address "${address}" without connecting`, async () => {
        await withGateway({ serial: SERIAL }, async (gateway) => {
          await assert.rejects(() => changeIp(makeDevice().device, address), { message: `driver.${driverId}.error.invalid_ip` });
          assert.deepEqual(gateway.requests, []);
          assert.equal(cloud.logins, 0);
        });
      });
    }
  });
}

test.describe('certificate fingerprint tracking', () => {
  function makeClient(ip, settings = {}) {
    const logs = [];
    const errors = [];
    const api = new EnvoyApi({
      homey: makeHomey(settings),
      log: (...args) => logs.push(args.join(' ')),
      error: (...args) => errors.push(args.join(' ')),
      envoySerial: SERIAL,
      envoyIp: ip,
    });
    api.getToken = async () => CLOUD_TOKEN;
    const certificateLogs = () => logs.filter((line) => line.startsWith('[Certificate]'));
    return {
      api, settings, errors, certificateLogs,
    };
  }

  test('records the first fingerprint once and stays quiet while it is unchanged', async () => {
    await withGateway({ serial: SERIAL }, async (gateway) => {
      gateway.routes['/data'] = text('{}');
      const client = makeClient(gateway.ip);
      await client.api._request('/data');
      const recorded = client.settings[CERTIFICATE_KEY];
      assert.match(recorded.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
      assert.equal(recorded.changes, 0);

      await client.api._request('/data');
      assert.equal(client.settings[CERTIFICATE_KEY], recorded);
      assert.equal(client.certificateLogs().length, 1);
      assert.deepEqual(client.errors, []);
    });
  });

  test('logs a change once, updates the record and does not block the request', async () => {
    await withGateway({ serial: SERIAL }, async (gateway) => {
      gateway.routes['/data'] = text('{}');
      const client = makeClient(gateway.ip);
      await client.api._request('/data');
      const { fingerprint: before } = client.settings[CERTIFICATE_KEY];

      gateway.useCertificate(1);
      assert.equal((await client.api._request('/data')).ok, true);
      await client.api._request('/data');

      const after = client.settings[CERTIFICATE_KEY];
      assert.notEqual(after.fingerprint, before);
      assert.equal(after.changes, 1);
      assert.equal(client.errors.length, 1);
      assert.ok(client.errors[0].includes(before) && client.errors[0].includes(after.fingerprint));
    });
  });

  test('detects a change that happened while the app was not running', async () => {
    const settings = {};
    await withGateway({ serial: SERIAL }, async (gateway) => {
      gateway.routes['/data'] = text('{}');
      await makeClient(gateway.ip, settings).api._request('/data');
    });
    await withGateway({ serial: SERIAL, certificate: 1 }, async (gateway) => {
      gateway.routes['/data'] = text('{}');
      const client = makeClient(gateway.ip, settings);
      await client.api._request('/data');
      assert.equal(client.errors.length, 1);
      assert.equal(settings[CERTIFICATE_KEY].changes, 1);
    });
  });

  test('does not take the first fingerprint from a host that refuses the request', async () => {
    await withGateway({ serial: SERIAL }, async (gateway) => {
      const client = makeClient(gateway.ip);
      await client.api._request('/data');
      assert.equal(client.settings[CERTIFICATE_KEY], undefined);
    });
  });

  test('reports a different certificate even when that host refuses the request', async () => {
    await withGateway({ serial: SERIAL }, async (gateway) => {
      gateway.routes['/data'] = text('{}');
      const client = makeClient(gateway.ip);
      await client.api._request('/data');
      delete gateway.routes['/data'];
      gateway.useCertificate(1);
      await client.api._request('/data');
      assert.equal(client.errors.length, 1);
    });
  });

  test('a storage failure never breaks polling', async () => {
    await withGateway({ serial: SERIAL }, async (gateway) => {
      gateway.routes['/data'] = text('{}');
      const client = makeClient(gateway.ip);
      client.api.homey.settings.set = () => {
        throw new Error('storage full');
      };
      assert.equal((await client.api._request('/data')).ok, true);
      assert.match(client.errors[0], /storage full/);
    });
  });
});
