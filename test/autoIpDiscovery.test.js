'use strict';

require('./helpers/homeyStub');

const { EventEmitter } = require('events');
const test = require('node:test');
const assert = require('node:assert/strict');

const { Response } = require('node-fetch');

const EnvoyApi = require('../lib/EnvoyApi');
const EnphaseController = require('../app');

const SERIAL = '122301002135';
const OTHER_SERIAL = '122301009999';

function makeDiscoveryResult({ id = SERIAL, address = '192.168.1.31', addresses } = {}) {
  const result = new EventEmitter();
  result.id = id;
  result.address = address;
  if (addresses) result.addresses = addresses;
  return result;
}

function makeStrategy(initialResults = {}) {
  const strategy = new EventEmitter();
  strategy._results = { ...initialResults };
  strategy.getDiscoveryResults = () => strategy._results;
  return strategy;
}

function makeHomey(strategy) {
  return {
    discovery: {
      getStrategy: (name) => (name === 'enphase-envoy' ? strategy : null),
    },
    settings: {
      get: () => null,
      set: async () => {},
    },
    drivers: {
      getDrivers: () => ({}),
    },
  };
}

function makeClient({
  strategy, ip = '192.168.1.31', serial = SERIAL, enableDiscovery = true, onIpUpdated,
} = {}) {
  const updates = [];
  const api = new EnvoyApi({
    homey: makeHomey(strategy),
    enableDiscovery,
    log: () => {},
    userEmail: 'user@example.com',
    password: 'secret',
    envoySerial: serial,
    envoyIp: ip,
    initialToken: 'token',
    onIpUpdated: async (newIp) => {
      updates.push(newIp);
      if (onIpUpdated) await onIpUpdated(newIp);
    },
  });
  api.sessionCookie = 'session=old';
  return { api, updates };
}

test.describe('EnvoyApi Auto-IP discovery listeners', () => {
  test('attaches addressChanged to pre-existing DiscoveryResults without overwriting initial IP', () => {
    const existing = makeDiscoveryResult({ id: SERIAL, address: '192.168.1.99' });
    const strategy = makeStrategy({ [SERIAL]: existing });
    const { api, updates } = makeClient({ strategy, ip: '192.168.1.31' });

    // Do not blindly clobber configured IP from static cache on init
    assert.equal(api.envoyIp, '192.168.1.31');
    assert.deepEqual(updates, []);
    assert.equal(existing.listenerCount('addressChanged'), 1);

    // Later DHCP change on the already-discovered result fires addressChanged
    existing.address = '192.168.1.42';
    existing.emit('addressChanged', existing);

    assert.equal(api.envoyIp, '192.168.1.31');
    assert.equal(api.sessionCookie, 'session=old');
    assert.equal(api._supersededIp, null);
    assert.deepEqual(updates, []);

    api.destroy();
    assert.equal(existing.listenerCount('addressChanged'), 0);
    assert.equal(strategy.listenerCount('result'), 0);
  });

  test('attaches addressChanged to newly discovered results and ignores other serials', () => {
    const strategy = makeStrategy();
    const { api, updates } = makeClient({ strategy, ip: '192.168.1.31' });

    const other = makeDiscoveryResult({ id: OTHER_SERIAL, address: '192.168.1.77' });
    strategy.emit('result', other);
    assert.equal(api.envoyIp, '192.168.1.31');
    assert.equal(other.listenerCount('addressChanged'), 0);

    const mine = makeDiscoveryResult({ id: SERIAL, address: '192.168.1.42' });
    strategy.emit('result', mine);
    assert.equal(api.envoyIp, '192.168.1.31');
    assert.equal(mine.listenerCount('addressChanged'), 1);

    mine.address = '192.168.1.55';
    mine.emit('addressChanged', mine);
    assert.equal(api.envoyIp, '192.168.1.31');
    assert.equal(api.sessionCookie, 'session=old');
    assert.deepEqual(updates, []);

    api.destroy();
    assert.equal(mine.listenerCount('addressChanged'), 0);
  });
});

async function withGatewaySerial(impl, fn) {
  const original = EnvoyApi.getGatewaySerial;
  EnvoyApi.getGatewaySerial = impl;
  try {
    return await fn();
  } finally {
    EnvoyApi.getGatewaySerial = original;
  }
}

test.describe('EnvoyApi runtime rediscovery on unreachable errors', () => {
  test('alternating Ethernet and Wi-Fi announcements only cause a switch after a timeout and serial check', async () => {
    const result = makeDiscoveryResult();
    const { api, updates } = makeClient({ strategy: makeStrategy({ [SERIAL]: result }) });
    const probes = [];
    await withGatewaySerial(async (ip) => {
      probes.push(ip);
      return { serial: SERIAL };
    }, async () => {
      for (const address of ['192.168.1.33', '192.168.1.31']) {
        result.address = address;
        result.emit('addressChanged', result);
      }
      assert.deepEqual(probes, []);
      assert.deepEqual(updates, []);
      assert.equal(api.sessionCookie, 'session=old');

      api.getToken = async () => 'jwt';
      api.getSessionCookie = async () => 'cookie';
      api._scanMdnsDirect = async () => null;
      api._fetch = async (url) => {
        if (url.includes('192.168.1.31')) throw Object.assign(new Error('unreachable'), { code: 'EHOSTUNREACH' });
        return new Response('', { status: 200 });
      };
      await api._request('/production.json');
      assert.deepEqual(probes, ['192.168.1.33']);
      assert.deepEqual(updates, ['192.168.1.33']);
      assert.equal(api.envoyIp, '192.168.1.33');
      assert.equal(api.sessionCookie, null);
    });
    api.destroy();
  });

  test('rejects an announced alternate when its live serial differs', async () => {
    const strategy = makeStrategy();
    const { api, updates } = makeClient({ strategy });
    strategy.emit('result', makeDiscoveryResult({ address: '192.168.1.33' }));
    api._scanMdnsDirect = async () => null;
    const probes = [];
    await withGatewaySerial(async (ip) => {
      probes.push(ip);
      return { serial: OTHER_SERIAL };
    }, async () => {
      assert.equal(await api.rediscoverIp('EHOSTUNREACH'), null);
    });
    assert.deepEqual(probes, ['192.168.1.33']);
    assert.equal(api.envoyIp, '192.168.1.31');
    assert.equal(api.sessionCookie, 'session=old');
    assert.deepEqual(updates, []);
    api.destroy();
  });

  test('recovers via Homey discovery cache + /info.xml verification and retries once', async () => {
    const cached = makeDiscoveryResult({ id: SERIAL, address: '192.168.1.42' });
    const strategy = makeStrategy({ [SERIAL]: cached });
    const { api, updates } = makeClient({ strategy, ip: '192.168.1.31' });

    await withGatewaySerial(
      async (ip) => (ip === '192.168.1.42' ? { serial: SERIAL, reason: null } : { serial: null, reason: 'unreadable' }),
      async () => {
        api.getToken = async () => 'jwt';
        api.getSessionCookie = async () => `cookie-${api.envoyIp}`;
        const calls = [];
        api._fetch = async (url) => {
          calls.push(url);
          if (url.includes('192.168.1.31')) {
            const err = new Error('connect EHOSTUNREACH 192.168.1.31:443');
            err.code = 'EHOSTUNREACH';
            throw err;
          }
          return new Response('', { status: 200 });
        };

        const res = await api._request('/production.json');
        assert.equal(res.ok, true);
        assert.equal(api.envoyIp, '192.168.1.42');
        assert.deepEqual(updates, ['192.168.1.42']);
        assert.deepEqual(calls, [
          'https://192.168.1.31/production.json',
          'https://192.168.1.42/production.json',
        ]);
      },
    );
    api.destroy();
  });

  test('ignores stale cached IP that fails /info.xml check and falls back to direct mDNS scan', async () => {
    const stale = makeDiscoveryResult({ id: SERIAL, address: '192.168.1.99' });
    const strategy = makeStrategy({ [SERIAL]: stale });
    const { api, updates } = makeClient({ strategy, ip: '192.168.1.31' });

    await withGatewaySerial(
      async (ip) => (ip === '192.168.1.60' ? { serial: SERIAL, reason: null } : { serial: null, reason: 'unreadable' }),
      async () => {
        api._scanMdnsDirect = async () => ({ ip: '192.168.1.60', serial: SERIAL });

        api.getToken = async () => 'jwt';
        api.getSessionCookie = async () => 'cookie';
        api._fetch = async (url) => {
          if (url.includes('192.168.1.31')) {
            const err = new Error('connect ECONNREFUSED 192.168.1.31:443');
            err.code = 'ECONNREFUSED';
            throw err;
          }
          return new Response('', { status: 200 });
        };

        const res = await api._request('/production.json');
        assert.equal(res.ok, true);
        assert.equal(api.envoyIp, '192.168.1.60');
        assert.deepEqual(updates, ['192.168.1.60']);
      },
    );
    api.destroy();
  });

  test('coalesces concurrent rediscoveries and enforces cooldown when gateway stays offline', async () => {
    const strategy = makeStrategy();
    const { api } = makeClient({ strategy, ip: '192.168.1.31' });

    let scanCount = 0;
    let releaseScan;
    api._scanMdnsDirect = () => {
      scanCount += 1;
      return new Promise((resolve) => {
        releaseScan = () => resolve(null);
      });
    };

    await withGatewaySerial(
      async () => ({ serial: null, reason: 'unreadable' }),
      async () => {
        const p1 = api.rediscoverIp();
        const p2 = api.rediscoverIp();
        releaseScan();
        const [a, b] = await Promise.all([p1, p2]);
        assert.equal(a, null);
        assert.equal(b, null);
        assert.equal(scanCount, 1);

        // Immediate next attempt is suppressed by the 60s cooldown
        const c = await api.rediscoverIp();
        assert.equal(c, null);
        assert.equal(scanCount, 1);
      },
    );
    api.destroy();
  });

  test('does not trigger rediscovery when enableDiscovery is false or on non-unreachable errors', async () => {
    const strategy = makeStrategy();
    const { api: disabledApi } = makeClient({ strategy, enableDiscovery: false });
    let called = false;
    disabledApi.rediscoverIp = async () => {
      called = true;
      return '192.168.1.42';
    };
    disabledApi.getToken = async () => 'jwt';
    disabledApi.getSessionCookie = async () => 'cookie';
    disabledApi._fetch = async () => {
      const err = new Error('connect EHOSTUNREACH');
      err.code = 'EHOSTUNREACH';
      throw err;
    };
    await assert.rejects(() => disabledApi._request('/production.json'), /EHOSTUNREACH/);
    assert.equal(called, false);

    const { api: enabledApi } = makeClient({ strategy, enableDiscovery: true });
    enabledApi.rediscoverIp = async () => {
      called = true;
      return '192.168.1.42';
    };
    enabledApi.getToken = async () => 'jwt';
    enabledApi.getSessionCookie = async () => 'cookie';
    enabledApi._fetch = async () => {
      throw new Error('Unexpected TLS parse error');
    };
    await assert.rejects(() => enabledApi._request('/production.json'), /Unexpected TLS/);
    assert.equal(called, false);

    // A timeout only proves the gateway is slow, not that it moved
    enabledApi._fetch = async () => {
      throw Object.assign(new Error('network timeout'), { type: 'request-timeout' });
    };
    await assert.rejects(() => enabledApi._request('/production.json'), /network timeout/);
    assert.equal(called, false);
    enabledApi.destroy();
  });
});

test.describe('EnphaseController IP propagation and error throttling', () => {
  test('_resolveApi does not revert an auto-discovered IP back to stale device settings', () => {
    const strategy = makeStrategy();
    const app = Object.create(EnphaseController.prototype);
    app.apiInstances = new Map();
    app.log = () => {};
    app.error = () => {};
    app.homey = makeHomey(strategy);

    const api = app.getApiInstance({
      serial: SERIAL,
      ip: '192.168.1.31',
      userEmail: 'user@example.com',
      password: 'secret',
    });

    // Simulate Auto-IP moving from .31 to .42 while device settings still say .31
    api._applyDiscoveredIp('192.168.1.42', 'test');
    assert.equal(api.envoyIp, '192.168.1.42');

    // Poll lookup with stale device IP .31 must not clobber .42
    app.getApiInstance({ serial: SERIAL, ip: '192.168.1.31', fromPoll: true });
    assert.equal(api.envoyIp, '192.168.1.42');

    // Once device settings catch up to .42, superseded marker clears
    app.getApiInstance({ serial: SERIAL, ip: '192.168.1.42', fromPoll: true });
    assert.equal(api._supersededIp, null);

    // Explicit user setting change (not fromPoll) always overrides and clears sessionCookie
    api._applyDiscoveredIp('192.168.1.50', 'test');
    api.sessionCookie = 'session=active';
    app.getApiInstance({ serial: SERIAL, ip: '192.168.1.42', fromPoll: false });
    assert.equal(api.envoyIp, '192.168.1.42');
    assert.equal(api.sessionCookie, null);
    assert.equal(api._supersededIp, null);

    api.destroy();
  });

  test('_runSlow throttles repeating power-mode and DPEL failures via _logFailure', async () => {
    const errors = [];
    const app = Object.create(EnphaseController.prototype);
    app.log = () => {};
    app.error = (...args) => errors.push(args.join(' '));
    app.gateways = new Map();

    const err = new Error('connect EHOSTUNREACH 192.168.1.31:443');
    const fail = async () => {
      throw err;
    };
    const fakeApi = {
      getPowerForcedOffstate: fail,
      getDpelSettings: fail,
      getProductionData: fail,
    };
    app._resolveApi = () => fakeApi;
    app._maybeClearTokens = async () => {};
    app._ignoresProductionMeter = () => false;

    const dev = {
      isMaintainer: true,
      isMetered: true,
      getName: () => 'Enphase Solar',
      setUnavailable: async () => {},
    };
    const rt = {
      serial: SERIAL,
      devices: new Map([[dev, { decl: { telemetry: 'production', fast: false, sources: null }, snapshot: false }]]),
      health: new Map([[dev, { avail: undefined, firstFailAt: null }]]),
      model: { recordFailure: () => {} },
      networkMode: 'done',
      consecutiveMaintainerFailures: 0,
      errLog: new Map(),
    };
    app.gateways.set(SERIAL, rt);

    await app._runSlow(rt);
    await app._runSlow(rt);

    const powerErrors = errors.filter((e) => e.includes('Power mode poll'));
    const dpelErrors = errors.filter((e) => e.includes('DPEL settings poll'));
    assert.equal(powerErrors.length, 1);
    assert.equal(dpelErrors.length, 1);
  });

  test('logs outage start once, recovery once, and routes EnvoyApi discovery errors to error logger', async () => {
    const logs = [];
    const errors = [];
    const strategy = makeStrategy();
    const api = new EnvoyApi({
      homey: makeHomey(strategy),
      enableDiscovery: true,
      log: (...args) => logs.push(args.join(' ')),
      error: (...args) => errors.push(args.join(' ')),
      userEmail: 'user@example.com',
      password: 'secret',
      envoySerial: SERIAL,
      envoyIp: '192.168.1.31',
      initialToken: 'token',
    });

    api._scanMdnsDirect = async () => {
      throw new Error('UDP bind failed');
    };
    await api.rediscoverIp('EHOSTUNREACH');

    assert.ok(logs.some((l) => l.includes('Starting IP rediscovery')));
    assert.ok(logs.some((l) => l.includes('Rediscovery found no new IP')));
    assert.ok(errors.some((e) => e.includes('Direct mDNS probe failed') && e.includes('UDP bind failed')));
    api.destroy();

    const appLogs = [];
    const app = Object.create(EnphaseController.prototype);
    app.log = (...args) => appLogs.push(args.join(' '));
    app.error = () => {};
    const dev = { getName: () => 'Enphase Solar', setAvailable: async () => {}, setUnavailable: async () => {} };
    const rt = { health: new Map([[dev, { avail: true, firstFailAt: null }]]) };

    app._markFailure(rt, dev, new Error('connect EHOSTUNREACH 192.168.1.31:443'));
    app._markFailure(rt, dev, new Error('connect EHOSTUNREACH 192.168.1.31:443'));
    app._markSuccess(rt, dev, false);

    assert.equal(appLogs.filter((l) => l.includes('Polling failure started')).length, 1);
    assert.equal(appLogs.filter((l) => l.includes('Polling recovered')).length, 1);
  });
});
