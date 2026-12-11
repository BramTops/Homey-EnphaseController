'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyMeters,
  parseMeterReadings,
  parseBatteryPower,
  parseInventory,
  deriveGridStatus,
  hasGridController,
  hasGridRelay,
  deriveGridRelayClosed,
  aggregateSoc,
  BatteryEnergyLedger,
  GatewayEnergyModel,
} = require('../lib/energyModel');

// Shapes follow /ivp/meters, /ivp/meters/readings, /ivp/ensemble/power and /ivp/ensemble/inventory as documented in
// docs/protocols.md and observed on real gateways; values are small synthetic examples.
const meter = (eid, measurementType, state = 'enabled') => ({ eid, measurementType, state });
const CT_FULL = [
  meter(704643328, 'production'),
  meter(704643584, 'net-consumption'),
  meter(704643840, 'total-consumption'),
];
const reading = (eid, over = {}) => ({
  eid,
  timestamp: 1700000000,
  activePower: 100,
  actEnergyDlvd: 5000,
  actEnergyRcvd: 2000,
  ...over,
});

const NOW = 1700000010000; // 10 s after the reading timestamps above

function modelWith(cfg = CT_FULL) {
  const m = new GatewayEnergyModel({ serial: '123456789012' });
  m.setMetersConfig(cfg, false, NOW);
  return m;
}

test.describe('classifyMeters', () => {
  test('unknown configuration is tri-state null', () => {
    const cfg = classifyMeters(null);
    assert.equal(cfg.known, false);
    assert.deepEqual(cfg.has, { productionMeter: null, gridMeter: null, homeMeter: null });
  });

  test('full CT set maps every role', () => {
    const cfg = classifyMeters(CT_FULL);
    assert.equal(cfg.known, true);
    assert.equal(cfg.readable, true);
    assert.deepEqual(cfg.has, { productionMeter: true, gridMeter: true, homeMeter: true });
  });

  test('disabled and missing meters are false, not null', () => {
    const cfg = classifyMeters([meter(1, 'production', 'disabled')]);
    assert.deepEqual(cfg.has, { productionMeter: false, gridMeter: false, homeMeter: false });
    assert.equal(cfg.readable, false);
  });

  test('an enabled generic consumption CT is ambiguous: grid and home stay null', () => {
    const cfg = classifyMeters([meter(1, 'production'), meter(2, 'consumption')]);
    assert.equal(cfg.has.productionMeter, true);
    assert.equal(cfg.has.gridMeter, null);
    assert.equal(cfg.has.homeMeter, null);
  });

  test('a typed meter wins over the ambiguity for its own role only', () => {
    const cfg = classifyMeters([meter(1, 'net-consumption'), meter(2, 'consumption')]);
    assert.equal(cfg.has.gridMeter, true);
    assert.equal(cfg.has.homeMeter, null);
  });

  test('a disabled generic consumption CT does not make roles ambiguous', () => {
    const cfg = classifyMeters([meter(1, 'consumption', 'disabled')]);
    assert.equal(cfg.has.gridMeter, false);
    assert.equal(cfg.has.homeMeter, false);
  });

  test('an empty list is known but not readable', () => {
    const cfg = classifyMeters([]);
    assert.equal(cfg.known, true);
    assert.equal(cfg.readable, false);
  });
});

test.describe('parseMeterReadings', () => {
  const cfg = classifyMeters(CT_FULL);
  const received = 1700000010000;

  test('maps readings to roles and converts Wh to kWh', () => {
    const roles = parseMeterReadings([reading(704643584, { activePower: -250, actEnergyDlvd: 12345, actEnergyRcvd: 6789 })], cfg, received);
    assert.equal(roles.net.w, -250);
    assert.equal(roles.net.dlvd, 12.345);
    assert.equal(roles.net.rcvd, 6.789);
    assert.equal(roles.production, null);
  });

  test('timestamps in seconds and milliseconds both resolve to epoch ms', () => {
    const seconds = parseMeterReadings([reading(704643328, { timestamp: 1700000000 })], cfg, received);
    const millis = parseMeterReadings([reading(704643328, { timestamp: 1700000000000 })], cfg, received);
    assert.equal(seconds.production.observedAt, 1700000000000);
    assert.equal(millis.production.observedAt, 1700000000000);
  });

  test('a far-future timestamp is a gateway clock error and falls back to the collection time', () => {
    const roles = parseMeterReadings([reading(704643328, { timestamp: 1700009999 })], cfg, received);
    assert.equal(roles.production.observedAt, received);
  });

  test('a missing timestamp falls back to the collection time, an old one is kept', () => {
    const missing = parseMeterReadings([reading(704643328, { timestamp: undefined })], cfg, received);
    const old = parseMeterReadings([reading(704643328, { timestamp: 1699990000 })], cfg, received);
    assert.equal(missing.production.observedAt, received);
    assert.equal(old.production.observedAt, 1699990000000);
  });

  test('absent or non-numeric fields stay null instead of becoming zero', () => {
    const roles = parseMeterReadings([reading(704643328, { activePower: 'n/a', actEnergyDlvd: undefined, actEnergyRcvd: null })], cfg, received);
    assert.equal(roles.production.w, null);
    assert.equal(roles.production.dlvd, null);
    assert.equal(roles.production.rcvd, null);
  });

  test('disabled meters are not read and a non-list response throws', () => {
    const disabled = classifyMeters([meter(7, 'production', 'disabled')]);
    assert.equal(parseMeterReadings([reading(7)], disabled, received).production, null);
    assert.throws(() => parseMeterReadings({}, cfg, received), /not a list/);
  });
});

test.describe('parseBatteryPower', () => {
  test('flips the gateway sign: raw + is discharging, Homey + is charging', () => {
    const { units, totalW } = parseBatteryPower({ devices: [{ serial_num: 'A', real_power_mw: 1500000, soc: 80 }] });
    assert.equal(units[0].w, -1500);
    assert.equal(totalW, -1500);
    assert.equal(units[0].soc, 80);
  });

  test('accepts the "devices:" key quirk and real_power_w', () => {
    const { units } = parseBatteryPower({ 'devices:': [{ serial_num: 7, real_power_w: -400, soc: 50 }] });
    assert.equal(units[0].serial, '7');
    assert.equal(units[0].w, 400);
  });

  test('real_power_mw wins over real_power_w', () => {
    const { units } = parseBatteryPower({ devices: [{ real_power_mw: 1000000, real_power_w: 5 }] });
    assert.equal(units[0].w, -1000);
  });

  test('a unit without readable power makes the total null (no partial sum, no zero)', () => {
    const { units, totalW } = parseBatteryPower({ devices: [{ real_power_mw: 1000 }, { soc: 40 }] });
    assert.equal(units.length, 2);
    assert.equal(totalW, null);
  });

  test('out-of-range SoC is dropped and an empty list has no total', () => {
    assert.equal(parseBatteryPower({ devices: [{ real_power_mw: 0, soc: 140 }] }).units[0].soc, null);
    assert.equal(parseBatteryPower({ devices: [] }).totalW, null);
    assert.equal(parseBatteryPower({}).units.length, 0);
  });

  test('rejects malformed responses', () => {
    assert.throws(() => parseBatteryPower(null), /not an object/);
    assert.throws(() => parseBatteryPower({ devices: 'x' }), /not a list/);
  });
});

test.describe('parseInventory and deriveGridStatus', () => {
  test('a response without ENCHARGE devices proves there is no battery', () => {
    const parsed = parseInventory([{ type: 'PCU', devices: [{ serial_num: '1' }] }]);
    assert.equal(parsed.hasBattery, false);
    assert.equal(parsed.units.length, 0);
  });

  test('parses units, validates percentFull and capacity', () => {
    const parsed = parseInventory([{
      type: 'ENCHARGE',
      devices: [
        {
          serial_num: 'B1', part_num: '830-01760-r37', encharge_capacity: 3360, percentFull: 55, reported_enc_grid_state: 'grid-tied',
        },
        { serial_num: 'B2', percentFull: 120, encharge_capacity: 0 },
      ],
    }]);
    assert.equal(parsed.hasBattery, true);
    assert.equal(parsed.units[0].capacity, 3360);
    assert.equal(parsed.units[0].percentFull, 55);
    assert.equal(parsed.units[1].percentFull, null);
    assert.equal(parsed.units[1].capacity, null);
    assert.equal(parsed.gridStatus, 'connected');
  });

  test('grid status: ENPOWER first, then batteries, otherwise unknown', () => {
    assert.equal(deriveGridStatus([{ type: 'ENPOWER', devices: [{ mains_oper_state: 'open' }] }]), 'disconnected');
    assert.equal(deriveGridStatus([{ type: 'ENPOWER', devices: [{ mains_oper_state: 'closed' }] }]), 'connected');
    assert.equal(deriveGridStatus([{ type: 'ENCHARGE', devices: [{ reported_enc_grid_state: 'off-grid' }, { reported_enc_grid_state: 'off-grid' }] }]), 'disconnected');
    assert.equal(deriveGridStatus([{ type: 'ENCHARGE', devices: [{}] }]), 'unknown');
    assert.equal(deriveGridStatus([]), 'unknown');
  });

  test('rejects a non-list response', () => {
    assert.throws(() => parseInventory({}), /not a list/);
  });
});

// COLLAR and C6 shapes follow pyenphase fixture 8.3.1598_collar (ivp_ensemble_inventory); ENPOWER fields follow
// pyenphase models/enpower.py and the values in docs/protocols.md.
const ENPOWER_ON = {
  type: 'ENPOWER',
  devices: [{
    serial_num: 'E1', mains_admin_state: 'closed', mains_oper_state: 'closed', Enpwr_grid_mode: 'multimode-ongrid',
  }],
};
const collar = (over = {}) => ({
  type: 'COLLAR',
  devices: [{
    serial_num: '482520020939', admin_state: 88, admin_state_str: 'ENCMN_MDE_ON_GRID', mid_state: 'close', grid_state: 'on_grid', collar_state: 'Installed', ...over,
  }],
});
const C6CC = {
  type: 'C6 COMBINER CONTROLLER',
  devices: [{
    serial_num: '482523040549', admin_state: 82, admin_state_str: 'ENCMN_C6_CC_READY', communicating: true,
  }],
};
const ENCHARGE_TIED = { type: 'ENCHARGE', devices: [{ serial_num: 'B1', percentFull: 50, reported_enc_grid_state: 'grid-tied' }] };

test.describe('off-grid detection', () => {
  test('a grid controller is an IQ System Controller or IQ Meter Collar, not a C6 combiner or a battery', () => {
    assert.equal(hasGridController([ENPOWER_ON]), true);
    assert.equal(hasGridController([collar()]), true);
    assert.equal(hasGridController([C6CC, ENCHARGE_TIED]), false);
    assert.equal(hasGridController([{ type: 'COLLAR', devices: [] }]), false);
    assert.equal(hasGridController(null), false);
  });

  test('ENPOWER: mains relay and grid mode', () => {
    assert.equal(deriveGridStatus([ENPOWER_ON]), 'connected');
    assert.equal(deriveGridStatus([{ type: 'ENPOWER', devices: [{ mains_oper_state: 'OPEN' }] }]), 'disconnected');
    assert.equal(deriveGridStatus([{ type: 'ENPOWER', devices: [{ Enpwr_grid_mode: 'multimode-offgrid' }] }]), 'disconnected');
    assert.equal(deriveGridStatus([{ type: 'ENPOWER', devices: [{ mains_oper_state: 'closed', Enpwr_grid_mode: 'multimode-sync' }] }]), 'synchronizing');
    assert.equal(deriveGridStatus([{ type: 'ENPOWER', devices: [{ mains_oper_state: 'open synchronizing' }] }]), 'synchronizing');
    assert.equal(deriveGridStatus([{ type: 'ENPOWER', devices: [{ mains_oper_state: 'open', Enpwr_grid_mode: 'multimode-ongrid' }] }]), 'disconnected');
  });

  test('ENPOWER outranks the batteries, which keep reporting grid-tied', () => {
    assert.equal(deriveGridStatus([ENCHARGE_TIED, { type: 'ENPOWER', devices: [{ mains_oper_state: 'open' }] }]), 'disconnected');
  });

  test('an unreadable ENPOWER or COLLAR returns unknown instead of falling through to batteries', () => {
    assert.equal(deriveGridStatus([{ type: 'ENPOWER', devices: [{ mains_oper_state: 42 }] }, ENCHARGE_TIED]), 'unknown');
    assert.equal(deriveGridStatus([collar({ admin_state_str: undefined, mid_state: undefined, grid_state: undefined }), ENCHARGE_TIED]), 'unknown');
  });

  test('COLLAR: the fixture reads as on-grid', () => {
    assert.equal(deriveGridStatus([ENCHARGE_TIED, collar(), C6CC]), 'connected');
  });

  test('COLLAR: admin state reports the outage even when grid_state does not change (HA core observation)', () => {
    assert.equal(deriveGridStatus([collar({ admin_state_str: 'ENCMN_MDE_OFF_GRID' })]), 'disconnected');
  });

  test('COLLAR: an open MID relay means off-grid', () => {
    assert.equal(deriveGridStatus([collar({ admin_state_str: '', mid_state: 'open' })]), 'disconnected');
  });

  test('COLLAR: synchronizing is reported while the house is not yet off-grid by admin state', () => {
    assert.equal(deriveGridStatus([collar({ grid_state: 'synchronizing' })]), 'synchronizing');
    assert.equal(deriveGridStatus([collar({ admin_state_str: 'ENCMN_MDE_OFF_GRID', grid_state: 'synchronizing' })]), 'disconnected');
  });

  test('COLLAR: grid_state is only a last resort', () => {
    assert.equal(deriveGridStatus([collar({ admin_state_str: undefined, mid_state: undefined, grid_state: 'off_grid' })]), 'disconnected');
    assert.equal(deriveGridStatus([collar({ admin_state_str: undefined, mid_state: undefined, grid_state: 'on_grid' })]), 'connected');
    assert.equal(deriveGridStatus([collar({ admin_state_str: undefined, mid_state: undefined, grid_state: undefined })]), 'unknown');
  });

  test('parseInventory reports the grid controller', () => {
    assert.equal(parseInventory([ENCHARGE_TIED, collar()]).gridController, true);
    assert.equal(parseInventory([ENCHARGE_TIED]).gridController, false);
  });

  test('snapshot: has.gridController is tri-state and grid status follows inventory freshness', () => {
    const m = modelWith();
    let snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.has.gridController, null);
    assert.equal(snap.gridStatus, 'unknown');
    assert.equal(snap.fields.gridStatus.status, 'unknown');

    m.recordInventory([ENCHARGE_TIED, { type: 'ENPOWER', devices: [{ mains_oper_state: 'open' }] }], NOW);
    snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.has.gridController, true);
    assert.equal(snap.gridStatus, 'disconnected');
    assert.equal(snap.fields.gridStatus.status, 'fresh');

    snap = m.snapshot(NOW + 10 * 60 * 1000, { fastIntervalSeconds: 15 });
    assert.equal(snap.gridStatus, 'unknown');
    assert.equal(snap.fields.gridStatus.status, 'stale');
  });

  test('snapshot: no grid controller without one in the inventory, or when the inventory is absent', () => {
    const m = modelWith();
    m.recordInventory([ENCHARGE_TIED], NOW);
    assert.equal(m.snapshot(NOW, { fastIntervalSeconds: 15 }).has.gridController, false);
    m.recordInventoryAbsent(NOW + 1);
    assert.equal(m.snapshot(NOW + 1, { fastIntervalSeconds: 15 }).has.gridController, false);
  });

  test('a grid relay (go off-grid action) is only known for the IQ System Controller', () => {
    assert.equal(hasGridRelay([ENPOWER_ON]), true);
    assert.equal(hasGridRelay([collar()]), false);
    assert.equal(hasGridRelay([C6CC, ENCHARGE_TIED]), false);
    assert.equal(hasGridRelay([{ type: 'ENPOWER', devices: [] }]), false);
    assert.equal(hasGridRelay(null), false);
    assert.equal(parseInventory([ENCHARGE_TIED, ENPOWER_ON]).gridRelay, true);
    assert.equal(parseInventory([ENCHARGE_TIED, collar()]).gridRelay, false);
  });

  test('grid relay position comes from ENPOWER mains_admin_state only', () => {
    assert.equal(deriveGridRelayClosed([{ type: 'ENPOWER', devices: [{ mains_admin_state: 'closed', mains_oper_state: 'open' }] }]), true);
    assert.equal(deriveGridRelayClosed([{ type: 'ENPOWER', devices: [{ mains_admin_state: 'open', mains_oper_state: 'closed' }] }]), false);
    assert.equal(deriveGridRelayClosed([{ type: 'ENPOWER', devices: [{ mains_oper_state: 'closed' }] }]), null);
    assert.equal(deriveGridRelayClosed([collar()]), null);
  });

  test('snapshot: gridRelayClosed is only reported from a fresh inventory', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    m.recordInventory([{ type: 'ENPOWER', devices: [{ mains_admin_state: 'open', mains_oper_state: 'open' }] }], NOW);
    let snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.gridRelayClosed, false);
    assert.equal(snap.fields.gridRelayClosed.status, 'fresh');
    snap = m.snapshot(NOW + 10 * 60 * 1000, { fastIntervalSeconds: 15 });
    assert.equal(snap.gridRelayClosed, null);
    assert.equal(snap.fields.gridRelayClosed.status, 'stale');
  });

  test('snapshot: has.gridRelay is tri-state and false when the inventory is absent', () => {
    const m = modelWith();
    assert.equal(m.snapshot(NOW, { fastIntervalSeconds: 15 }).has.gridRelay, null);
    m.recordInventory([ENCHARGE_TIED, ENPOWER_ON], NOW);
    assert.equal(m.snapshot(NOW, { fastIntervalSeconds: 15 }).has.gridRelay, true);
    m.recordInventory([ENCHARGE_TIED, collar()], NOW + 1);
    const snap = m.snapshot(NOW + 1, { fastIntervalSeconds: 15 });
    assert.equal(snap.has.gridRelay, false);
    assert.equal(snap.has.gridController, true);
    m.recordInventoryAbsent(NOW + 2);
    assert.equal(m.snapshot(NOW + 2, { fastIntervalSeconds: 15 }).has.gridRelay, false);
  });

  test('snapshot: grid controller without a battery uses controller staleness, not the 30 min absent window', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    // Sunlight Backup: controller present, no ENCHARGE battery
    m.recordInventory([ENPOWER_ON], NOW);
    assert.equal(m.snapshot(NOW + 89000, { fastIntervalSeconds: 15 }).fields.gridStatus.status, 'fresh');
    // At 15 s fast interval, effective controller refresh is 30 s, so 3x = 90 s
    const stale = m.snapshot(NOW + 91000, { fastIntervalSeconds: 15 });
    assert.equal(stale.fields.gridStatus.status, 'stale');
    assert.equal(stale.gridStatus, 'unknown');
  });

  test('snapshot: grid controller staleness scales up with a slow fast-poll interval', () => {
    const m = modelWith();
    m.setFastIntervalMs(120000);
    m.recordInventory([ENPOWER_ON], NOW);
    assert.equal(m.snapshot(NOW + 300000, { fastIntervalSeconds: 120 }).fields.gridStatus.status, 'fresh');
    assert.equal(m.snapshot(NOW + 361000, { fastIntervalSeconds: 120 }).fields.gridStatus.status, 'stale');
  });
});

test.describe('aggregateSoc', () => {
  test('a single unit passes through', () => {
    assert.equal(aggregateSoc([{ serial: 'A', soc: 42.34 }], []), 42.3);
  });

  test('capacity-weighted mean when every capacity is known', () => {
    const inv = [{ serial: 'A', capacity: 1000 }, { serial: 'B', capacity: 3000 }];
    assert.equal(aggregateSoc([{ serial: 'A', soc: 100 }, { serial: 'B', soc: 0 }], inv), 25);
  });

  test('plain mean only when all units share one part number', () => {
    const same = [{ serial: 'A', partNum: 'X' }, { serial: 'B', partNum: 'X' }];
    const mixed = [{ serial: 'A', partNum: 'X' }, { serial: 'B', partNum: 'Y' }];
    const socs = [{ serial: 'A', soc: 20 }, { serial: 'B', soc: 60 }];
    assert.equal(aggregateSoc(socs, same), 40);
    assert.equal(aggregateSoc(socs, mixed), null);
  });

  test('no units, or unknown unit metadata, gives null', () => {
    assert.equal(aggregateSoc([], []), null);
    assert.equal(aggregateSoc([{ serial: 'A', soc: 1 }, { serial: 'B', soc: 2 }], []), null);
  });
});

test.describe('GatewayEnergyModel snapshot', () => {
  test('before any observation every field is unknown with a null value, never zero', () => {
    const snap = modelWith().snapshot(NOW, { fastIntervalSeconds: 15 });
    for (const name of ['solarW', 'gridW', 'homeW', 'solarKWh', 'gridImportKWh']) {
      assert.equal(snap[name], null, name);
      assert.equal(snap.fields[name].status, 'unknown', name);
    }
    assert.equal(snap.has.battery, null);
    assert.ok(Object.isFrozen(snap));
    assert.ok(Object.isFrozen(snap.fields.solarW));
  });

  test('a fresh meter reading gives measured values with the right sign and unit', () => {
    const m = modelWith();
    m.recordMeters([
      reading(704643328, { activePower: 3000, actEnergyDlvd: 9000000 }),
      reading(704643584, { activePower: -1200, actEnergyDlvd: 1000, actEnergyRcvd: 2000 }),
      reading(704643840, { activePower: 1800 }),
    ], NOW);
    const snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.solarW, 3000);
    assert.equal(snap.gridW, -1200);
    assert.equal(snap.homeW, 1800);
    assert.equal(snap.solarKWh, 9000);
    assert.equal(snap.gridImportKWh, 1);
    assert.equal(snap.gridExportKWh, 2);
    assert.equal(snap.fields.gridW.status, 'fresh');
    assert.equal(snap.fields.gridW.source, 'meters');
  });

  test('negative production is clamped to 0 before derivation, grid keeps its sign', () => {
    const m = modelWith();
    m.recordMeters([reading(704643328, { activePower: -3 }), reading(704643584, { activePower: -10 })], NOW);
    const snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.solarW, 0);
    assert.equal(snap.gridW, -10);
  });

  test('freshness: fresh up to three intervals, stale after, and stale keeps the last value as null-valued metadata', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    m.recordMeters([reading(704643328, { timestamp: NOW / 1000 })], NOW);
    const fresh = m.snapshot(NOW + 45000, { fastIntervalSeconds: 15 });
    assert.equal(fresh.fields.solarW.status, 'fresh');
    const stale = m.snapshot(NOW + 45001, { fastIntervalSeconds: 15 });
    assert.equal(stale.fields.solarW.status, 'stale');
    assert.equal(stale.solarW, null);
    assert.equal(stale.fields.solarW.observedAt, NOW);
  });

  test('an old gateway timestamp stays stale even though the HTTP request just succeeded', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    m.recordMeters([reading(704643328, { timestamp: NOW / 1000 - 600 })], NOW);
    const snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.fields.solarW.status, 'stale');
  });

  test('a gateway clock running 30 s behind does not make advancing readings stale, a frozen one still goes stale', () => {
    const m = modelWith();
    m.setFastIntervalMs(5000);
    const LAG = 30000;
    const record = (t, power) => m.recordMeters([reading(704643584, { activePower: power, timestamp: (t - LAG) / 1000 })], t);
    const at = (t) => m.snapshot(t, { fastIntervalSeconds: 5 });
    for (let i = 0; i < 12; i += 1) record(NOW + i * 5000, 100 + i);
    const last = NOW + 55000;
    assert.equal(at(last).fields.gridW.status, 'fresh');
    assert.equal(at(last).gridW, 111);
    assert.equal(at(last + 15000).fields.gridW.status, 'fresh');
    // The gateway keeps answering with the same reading time: it ages from the last advance.
    const frozen = (t) => m.recordMeters([reading(704643584, { activePower: 999, timestamp: (last - LAG) / 1000 })], t);
    frozen(last + 5000);
    frozen(last + 10000);
    assert.equal(at(last + 15000).fields.gridW.status, 'fresh');
    assert.equal(at(last + 16000).fields.gridW.status, 'stale');
  });

  test('a lag beyond the tolerated clock offset still counts as stale', () => {
    const m = modelWith();
    m.setFastIntervalMs(5000);
    for (let i = 0; i < 5; i += 1) {
      const t = NOW + i * 5000;
      m.recordMeters([reading(704643584, { timestamp: (t - 300000) / 1000 })], t);
    }
    assert.equal(m.snapshot(NOW + 20000, { fastIntervalSeconds: 5 }).fields.gridW.status, 'stale');
  });

  test('the meters staleness threshold follows a smoothed measured cadence slower than the poll', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    const t0 = NOW;
    const record = (t) => m.recordMeters([reading(704643328, { timestamp: t / 1000 })], t);
    record(t0);
    record(t0 + 60000); // cadence 60 s
    record(t0 + 180000); // 120 s step: 0.7 x 60 + 0.3 x 120 = 78 s, threshold 3 x 78 s = 234 s
    const last = t0 + 180000;
    const at = (t) => m.snapshot(t, { fastIntervalSeconds: 15 });
    assert.equal(at(last + 234000).fields.solarW.status, 'fresh');
    assert.equal(at(last + 234001).fields.solarW.status, 'stale');
  });

  test('a late-arriving older meter response is ignored', () => {
    const m = modelWith();
    assert.equal(m.recordMeters([reading(704643328, { timestamp: NOW / 1000 })], NOW), true);
    assert.equal(m.recordMeters([reading(704643328, { timestamp: NOW / 1000 - 30, activePower: 1 })], NOW + 5000), false);
    assert.equal(m.snapshot(NOW + 5000, { fastIntervalSeconds: 15 }).solarW, 100);
  });

  test('home is derived from fresh solar + grid - battery when there is no total CT', () => {
    const m = modelWith([meter(1, 'production'), meter(2, 'net-consumption')]);
    m.recordInventory([{ type: 'PCU', devices: [] }], NOW);
    m.recordMeters([reading(1, { activePower: 2000, timestamp: NOW / 1000 }), reading(2, { activePower: 500, timestamp: NOW / 1000 })], NOW);
    const snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.homeW, 2500);
    assert.equal(snap.fields.homeW.source, 'derived');
  });

  test('derived home is not produced from inputs observed too far apart', () => {
    const m = modelWith([meter(1, 'production'), meter(2, 'net-consumption')]);
    m.recordInventory([{ type: 'PCU', devices: [] }], NOW);
    m.recordMeters([
      reading(1, { activePower: 2000, timestamp: NOW / 1000 }),
      reading(2, { activePower: 500, timestamp: NOW / 1000 - 200 }),
    ], NOW);
    const snap = m.snapshot(NOW, { fastIntervalSeconds: 60 });
    assert.equal(snap.homeW, null);
  });

  test('grid falls back to the slow tier while the net CT reading is stale, and the CT wins when fresh', () => {
    const m = modelWith();
    m.setFastIntervalMs(5000);
    m.recordMeters([reading(704643584, { activePower: 250, timestamp: NOW / 1000 })], NOW);
    m.recordProduction({ grid: { w: -190, observedAt: NOW + 55000 } }, NOW + 60000);
    const at = (t) => m.snapshot(t, { fastIntervalSeconds: 5 });
    assert.equal(at(NOW + 10000).gridW, 250);
    assert.equal(at(NOW + 10000).fields.gridW.source, 'meters');
    const later = at(NOW + 60000);
    assert.equal(later.gridW, -190);
    assert.equal(later.fields.gridW.source, 'production');
    assert.equal(later.fields.gridW.status, 'fresh');
  });

  test('a generic consumption CT never yields a grid or home reading', () => {
    const m = modelWith([meter(1, 'production'), meter(2, 'consumption')]);
    m.recordMeters([reading(1, { activePower: 2000 }), reading(2, { activePower: 700 })], NOW);
    const snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.has.gridMeter, null);
    assert.notEqual(snap.fields.gridW.source, 'meters');
    assert.equal(snap.gridW, null);
  });

  test('without a production CT the slow tier supplies solar, and it goes stale after three slow intervals (6 minutes)', () => {
    const m = modelWith([]);
    m.recordProduction({
      solar: {
        w: 800, kWh: 1234.5, observedAt: NOW, source: 'inverters',
      },
    }, NOW);
    const at = (t) => m.snapshot(t, { fastIntervalSeconds: null });
    assert.equal(at(NOW + 360000).fields.solarW.status, 'fresh');
    assert.equal(at(NOW + 360001).fields.solarW.status, 'stale');
    assert.equal(at(NOW).solarW, 800);
    assert.equal(at(NOW).solarKWh, 1234.5);
    assert.equal(at(NOW).fields.solarW.source, 'production');
  });

  // PRODUCTION_MIN_STALE_MS (6 min) equals 3 x the slow interval, so the floor itself never binds; what moves the
  // threshold is a measured gateway cadence slower than the poll.
  test('a measured production cadence slower than the poll raises the threshold, capped at 15 minutes', () => {
    const m = modelWith([]);
    const sample = (t) => ({
      solar: {
        w: 800, kWh: 1, observedAt: t, source: 'inverters',
      },
    });
    m.recordProduction(sample(NOW), NOW);
    m.recordProduction(sample(NOW + 300000), NOW + 300000); // gateway only refreshes every 5 minutes
    const last = NOW + 300000;
    const at = (t) => m.snapshot(t, { fastIntervalSeconds: null });
    assert.equal(at(last + 900000).fields.solarW.status, 'fresh'); // 3 x 300 s = 15 min (also the cap)
    assert.equal(at(last + 900001).fields.solarW.status, 'stale');
  });

  test('solar falls back to the slow tier when the production CT reading is stale or missing', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    const slow = (t, w) => ({
      solar: {
        w, kWh: 1, observedAt: t, source: 'eim',
      },
    });
    m.recordProduction(slow(NOW, 40), NOW);
    let snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.solarW, 40);
    assert.equal(snap.fields.solarW.source, 'production');
    m.recordMeters([reading(704643328, { activePower: 55, timestamp: NOW / 1000 })], NOW);
    snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.solarW, 55);
    assert.equal(snap.fields.solarW.source, 'meters');
    m.recordProduction(slow(NOW + 100000, 30), NOW + 100000);
    snap = m.snapshot(NOW + 100000, { fastIntervalSeconds: 15 });
    assert.equal(snap.solarW, 30);
    assert.equal(snap.fields.solarW.source, 'production');
  });

  test('solar stays null with status stale when neither the CT nor the slow tier is fresh', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    m.recordMeters([reading(704643328, { timestamp: NOW / 1000 })], NOW);
    const snap = m.snapshot(NOW + 1000000, { fastIntervalSeconds: 15 });
    assert.equal(snap.solarW, null);
    assert.equal(snap.fields.solarW.status, 'stale');
  });

  test('each meter role goes stale on its own measured cadence', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    const both = (t, prodT) => m.recordMeters([
      reading(704643328, { timestamp: prodT / 1000 }),
      reading(704643584, { timestamp: t / 1000 }),
    ], t);
    // Net refreshes every 60 s, production only every 300 s.
    both(NOW, NOW);
    for (let i = 1; i <= 5; i++) both(NOW + (i * 60000), i === 5 ? NOW + 300000 : NOW);
    const last = NOW + 300000;
    const snap = m.snapshot(last + 100000, { fastIntervalSeconds: 15 });
    // Net (60 s cadence, limit 180 s) is 100 s old: fresh. Production (300 s cadence, limit 900 s) is 100 s old: fresh.
    assert.equal(snap.fields.gridW.status, 'fresh');
    assert.equal(snap.fields.solarW.status, 'fresh');
    assert.ok(snap.fields.solarW.staleAfterMs > snap.fields.gridW.staleAfterMs);
    assert.equal(m.snapshot(last + 190000, { fastIntervalSeconds: 15 }).fields.gridW.status, 'stale');
    assert.equal(m.snapshot(last + 190000, { fastIntervalSeconds: 15 }).fields.solarW.status, 'fresh');
  });

  test('fields report the age limit of their reading, null when derived', () => {
    const m = modelWith([meter(1, 'production'), meter(2, 'net-consumption')]);
    m.setFastIntervalMs(15000);
    m.recordInventory([{ type: 'PCU', devices: [] }], NOW);
    m.recordMeters([reading(1, { timestamp: NOW / 1000 }), reading(2, { timestamp: NOW / 1000 })], NOW);
    const snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.fields.solarW.staleAfterMs, 45000);
    assert.equal(snap.fields.gridW.staleAfterMs, 45000);
    assert.equal(snap.fields.homeW.source, 'derived');
    assert.equal(snap.fields.homeW.staleAfterMs, null);
  });

  test('battery: absent when the inventory proves none (valid zero), unknown otherwise', () => {
    const m = modelWith();
    assert.equal(m.snapshot(NOW, { fastIntervalSeconds: 15 }).fields.batteryW.status, 'unknown');
    m.recordInventory([{ type: 'PCU', devices: [] }], NOW);
    const snap = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(snap.fields.batteryW.status, 'absent');
    assert.equal(snap.batteryW, 0);
    assert.equal(snap.fields.soc.status, 'absent');
    assert.equal(snap.sources.batteryPower.status, 'absent');
    assert.equal(snap.has.battery, false);
  });

  test('battery power and SoC come from the power endpoint while fresh, inventory is the SoC fallback', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    m.recordInventory([{ type: 'ENCHARGE', devices: [{ serial_num: 'B1', percentFull: 61 }] }], NOW);
    m.recordBatteryPower({ devices: [{ serial_num: 'B1', real_power_mw: 2000000, soc: 62 }] }, NOW, 1000);
    const fresh = m.snapshot(NOW, { fastIntervalSeconds: 15 });
    assert.equal(fresh.batteryW, -2000);
    assert.equal(fresh.soc, 62);
    assert.equal(fresh.fields.soc.source, 'batteryPower');
    const later = m.snapshot(NOW + 100000, { fastIntervalSeconds: 15 });
    assert.equal(later.fields.batteryW.status, 'stale');
    assert.equal(later.batteryW, null);
    // The power reading is stale, so SoC falls back to the (still fresh) inventory instead of mixing sources.
    assert.equal(later.fields.soc.status, 'fresh');
    assert.equal(later.fields.soc.source, 'inventory');
    assert.equal(later.soc, 61);
  });

  test('a failed attempt keeps the last good observation; staleness follows from its age', () => {
    const m = modelWith();
    m.setFastIntervalMs(15000);
    m.recordMeters([reading(704643328, { timestamp: NOW / 1000 })], NOW);
    m.recordFailure('meters', new Error('timeout'), NOW + 20000);
    assert.equal(m.snapshot(NOW + 20000, { fastIntervalSeconds: 15 }).solarW, 100);
    assert.equal(m.snapshot(NOW + 60000, { fastIntervalSeconds: 15 }).fields.solarW.status, 'stale');
  });

  test('meters source is absent when the configuration is known but nothing is enabled', () => {
    const m = modelWith([meter(1, 'production', 'disabled')]);
    assert.equal(m.snapshot(NOW, { fastIntervalSeconds: 15 }).sources.meters.status, 'absent');
    assert.equal(m.shouldReadMeters(), false);
  });
});

test.describe('BatteryEnergyLedger', () => {
  test('integrates fresh consecutive samples with the trapezoid rule and splits charge from discharge', () => {
    const ledger = new BatteryEnergyLedger(null);
    ledger.integrate(1000, 0, 60000, 1);
    ledger.integrate(1000, 3600000, 4000000, 2); // 1 kW for 1 h
    ledger.integrate(-2000, 7200000, 4000000, 3); // average -500 W for 1 h
    const totals = ledger.totals();
    assert.ok(Math.abs(totals.charged - 1) < 1e-9);
    assert.ok(Math.abs(totals.discharged - 0.5) < 1e-9);
  });

  test('never integrates across a gap longer than the allowed maximum', () => {
    const ledger = new BatteryEnergyLedger(null);
    ledger.integrate(1000, 0, 30000, 1);
    ledger.integrate(1000, 120000, 30000, 2);
    assert.equal(ledger.totals(), null);
  });

  test('totals survive a serialize / restore round trip and sanitize rejects corrupt state', () => {
    const ledger = new BatteryEnergyLedger(null);
    ledger.start();
    ledger.integrate(500, 0, 60000, 1);
    ledger.integrate(500, 60000, 60000, 2);
    const restored = new BatteryEnergyLedger(ledger.serialize());
    assert.deepEqual(restored.totals(), ledger.totals());
    assert.equal(BatteryEnergyLedger.sanitize('not json'), null);
    assert.equal(BatteryEnergyLedger.sanitize({ charged: -1, discharged: 0 }), null);
  });

  test('storage meter counters are not trusted before the direction is verified', () => {
    const ledger = new BatteryEnergyLedger(null);
    ledger.start();
    ledger.observeMeter({ id: 1, rcvd: 10, dlvd: 10 }, 0);
    assert.notEqual(ledger.source, 'storage-meter');
    ledger.observeMeter({ id: 1, rcvd: 0, dlvd: 0 }, 60000); // counters went backwards before any verification
    assert.deepEqual(ledger.totals(), { charged: 0, discharged: 0 });
  });

  // Drives the ledger into storage-meter mode: 1 kW charging for 1 h per round, with the 'rcvd' counter rising by
  // 1 kWh per round. Three consistent votes are required.
  const HOUR = 3600000;
  const verifiedMeterLedger = () => {
    const ledger = new BatteryEnergyLedger(null);
    ledger.start();
    ledger.integrate(1000, 0, 2 * HOUR, 0);
    ledger.observeMeter({ id: 1, rcvd: 10, dlvd: 5 }, 0);
    for (let i = 1; i <= 3; i += 1) {
      ledger.integrate(1000, i * HOUR, 2 * HOUR, i * HOUR);
      ledger.observeMeter({ id: 1, rcvd: 10 + i, dlvd: 5 }, i * HOUR);
    }
    return ledger;
  };

  test('three consistent votes switch the totals to the storage meter counters', () => {
    const ledger = verifiedMeterLedger();
    assert.equal(ledger.source, 'storage-meter');
    assert.deepEqual(ledger.totals(), { charged: 3, discharged: 0 });
    ledger.observeMeter({ id: 1, rcvd: 14.5, dlvd: 5 }, 4 * HOUR);
    assert.deepEqual(ledger.totals(), { charged: 4.5, discharged: 0 });
  });

  test('a storage meter counter reset only re-seeds: totals never drop and keep growing from the new baseline', () => {
    const ledger = verifiedMeterLedger();
    ledger.observeMeter({ id: 1, rcvd: 0, dlvd: 0 }, 4 * HOUR); // counters went backwards
    assert.equal(ledger.source, 'storage-meter');
    assert.deepEqual(ledger.totals(), { charged: 3, discharged: 0 });
    ledger.observeMeter({ id: 1, rcvd: 0.5, dlvd: 0 }, 5 * HOUR);
    assert.deepEqual(ledger.totals(), { charged: 3.5, discharged: 0 });
  });

  test('a replaced storage meter (new id) falls back to integration and never adds a jump', () => {
    const ledger = verifiedMeterLedger();
    ledger.observeMeter({ id: 2, rcvd: 900, dlvd: 800 }, 4 * HOUR);
    assert.equal(ledger.source, 'integrated');
    assert.deepEqual(ledger.totals(), { charged: 3, discharged: 0 });
  });
});
