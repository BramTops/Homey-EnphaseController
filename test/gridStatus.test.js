'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

require('./helpers/homeyStub');

const GridDevice = require('../drivers/grid/device');
const {
  gridStatusValue,
  gridStatusFromSnapshot,
  isOffGrid,
  offGridAlarm,
} = require('../lib/gridStatus');

const snap = (gridStatus, status) => ({ gridStatus, fields: { gridStatus: { status, source: 'inventory' } } });

test.describe('gridStatusValue', () => {
  test('maps model values to capability values', () => {
    assert.equal(gridStatusValue('connected'), 'on_grid');
    assert.equal(gridStatusValue('disconnected'), 'off_grid');
    assert.equal(gridStatusValue('synchronizing'), 'synchronizing');
    assert.equal(gridStatusValue('unknown'), 'unknown');
    assert.equal(gridStatusValue(undefined), 'unknown');
    assert.equal(gridStatusValue('toString'), 'unknown');
  });
});

test.describe('gridStatusFromSnapshot', () => {
  test('a fresh inventory is written as is', () => {
    assert.equal(gridStatusFromSnapshot(snap('disconnected', 'fresh')), 'off_grid');
    assert.equal(gridStatusFromSnapshot(snap('connected', 'fresh')), 'on_grid');
    assert.equal(gridStatusFromSnapshot(snap('unknown', 'fresh')), 'unknown');
  });

  test('a stale inventory becomes unknown', () => {
    assert.equal(gridStatusFromSnapshot(snap('unknown', 'stale')), 'unknown');
  });

  test('no inventory yet this session keeps the current value (no flapping after an app restart)', () => {
    assert.equal(gridStatusFromSnapshot(snap('unknown', 'unknown')), null);
    assert.equal(gridStatusFromSnapshot({ fields: {} }), null);
    assert.equal(gridStatusFromSnapshot(null), null);
  });
});

test.describe('isOffGrid', () => {
  test('off-grid and synchronizing count, unknown does not', () => {
    assert.equal(isOffGrid('off_grid'), true);
    assert.equal(isOffGrid('synchronizing'), true);
    assert.equal(isOffGrid('on_grid'), false);
    assert.equal(isOffGrid('unknown'), false);
    assert.equal(isOffGrid(null), false);
  });
});

test.describe('offGridAlarm', () => {
  // Replays capability values against the alarm the way the Grid device does, and records each alarm change
  // (each one is a firing of Homey's alarm turned on / turned off Flow cards).
  const run = (values, start = null) => {
    let alarm = start;
    const changes = [];
    for (const v of values) {
      const next = offGridAlarm(v);
      if (next !== null && next !== alarm) {
        alarm = next;
        changes.push(next ? 'on' : 'off');
      }
    }
    return { alarm, changes };
  };

  test('known sides set the alarm, unknown and synchronizing keep it', () => {
    assert.equal(offGridAlarm('off_grid'), true);
    assert.equal(offGridAlarm('on_grid'), false);
    assert.equal(offGridAlarm('synchronizing'), null);
    assert.equal(offGridAlarm('unknown'), null);
  });

  test('an outage and its end change the alarm once each', () => {
    assert.deepEqual(run(['on_grid', 'off_grid', 'synchronizing', 'on_grid']).changes, ['off', 'on', 'off']);
  });

  test('a detour through unknown does not repeat the alarm', () => {
    assert.deepEqual(run(['off_grid', 'unknown', 'off_grid', 'unknown', 'on_grid', 'unknown', 'on_grid'], false).changes, ['on', 'off']);
  });

  test('synchronizing without a preceding outage leaves the alarm off', () => {
    assert.deepEqual(run(['synchronizing', 'on_grid'], false).changes, []);
  });

  test('an alarm still on from before an app restart turns off once the grid is back', () => {
    assert.deepEqual(run(['unknown', 'on_grid'], true), { alarm: false, changes: ['off'] });
  });
});

test.describe('GridDevice.applyGridStatus', () => {
  const LABELS = {
    'driver.grid.grid_status.on_grid': 'On-grid',
    'driver.grid.grid_status.off_grid': 'Off-grid',
    'driver.grid.grid_status.synchronizing': 'Synchronizing with grid',
    'driver.grid.grid_status.unknown': 'Unknown',
  };

  function fakeGridDevice(initialCaps = {}) {
    const caps = new Map(Object.entries(initialCaps));
    const writes = [];
    const triggers = [];
    return {
      caps,
      writes,
      triggers,
      log() { },
      error() { },
      hasCapability: (id) => caps.has(id),
      getCapabilityValue: (id) => (caps.has(id) ? caps.get(id) : null),
      async addCapability(id) {
        if (!caps.has(id)) caps.set(id, null);
      },
      async setCapabilityValue(id, value) {
        caps.set(id, value);
        writes.push([id, value]);
      },
      homey: {
        __: (key) => LABELS[key] || key,
        flow: {
          getDeviceTriggerCard: (cardId) => ({
            trigger: async (_device, tokens) => {
              triggers.push({ cardId, tokens });
            },
          }),
        },
      },
    };
  }

  const state = (gridStatus, status, gridController = true) => ({
    has: { gridController },
    gridStatus,
    fields: { gridStatus: { status, source: 'inventory' } },
  });

  test('does not add capabilities when no grid controller is present', async () => {
    const dev = fakeGridDevice();
    await GridDevice.prototype.applyGridStatus.call(dev, state('connected', 'fresh', false));
    assert.equal(dev.hasCapability('grid_status'), false);
    assert.equal(dev.hasCapability('alarm_off_grid'), false);
    assert.deepEqual(dev.triggers, []);
  });

  test('adds grid_status and alarm_off_grid, suppresses initial trigger, and tracks an outage', async () => {
    const dev = fakeGridDevice();
    await GridDevice.prototype.applyGridStatus.call(dev, state('connected', 'fresh'));
    assert.equal(dev.getCapabilityValue('grid_status'), 'on_grid');
    assert.equal(dev.getCapabilityValue('alarm_off_grid'), false);
    assert.deepEqual(dev.triggers, []);

    await GridDevice.prototype.applyGridStatus.call(dev, state('disconnected', 'fresh'));
    await GridDevice.prototype.applyGridStatus.call(dev, state('synchronizing', 'fresh'));
    await GridDevice.prototype.applyGridStatus.call(dev, state('unknown', 'stale'));
    await GridDevice.prototype.applyGridStatus.call(dev, state('connected', 'fresh'));

    const alarmWrites = dev.writes.filter(([id]) => id === 'alarm_off_grid').map(([, v]) => v);
    assert.deepEqual(alarmWrites, [false, true, false]);

    // Status change trigger uses grid_connection_status_changed (not colliding with grid_status_changed)
    assert.deepEqual(dev.triggers, [
      { cardId: 'grid_connection_status_changed', tokens: { status: 'Off-grid', off_grid: true } },
      { cardId: 'grid_connection_status_changed', tokens: { status: 'Synchronizing with grid', off_grid: true } },
      { cardId: 'grid_connection_status_changed', tokens: { status: 'Unknown', off_grid: false } },
      { cardId: 'grid_connection_status_changed', tokens: { status: 'On-grid', off_grid: false } },
    ]);
  });

  test('preserves last state on restart before inventory arrives and clears alarm when grid returns', async () => {
    const dev = fakeGridDevice({ grid_status: 'off_grid', alarm_off_grid: true });
    await GridDevice.prototype.applyGridStatus.call(dev, state('unknown', 'unknown', null));
    assert.deepEqual(dev.writes, []);
    assert.deepEqual(dev.triggers, []);

    await GridDevice.prototype.applyGridStatus.call(dev, state('connected', 'fresh', true));
    assert.equal(dev.getCapabilityValue('alarm_off_grid'), false);
    assert.equal(dev.getCapabilityValue('grid_status'), 'on_grid');
    assert.deepEqual(dev.triggers, [
      { cardId: 'grid_connection_status_changed', tokens: { status: 'On-grid', off_grid: false } },
    ]);
  });
});
