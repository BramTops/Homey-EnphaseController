'use strict';

function calculateMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  if (sorted.length % 2 !== 0) {
    return sorted[half];
  }
  return (sorted[half - 1] + sorted[half]) / 2.0;
}

function calculateTrapezoidalEnergy(watts, lastReportWatts, dtHours) {
  if (dtHours <= 0 || dtHours >= 24) return 0;
  const avgPower = (watts + lastReportWatts) / 2;
  const energyWh = avgPower * dtHours;
  return energyWh / 1000;
}

// Unwired production meter check (pairing only). A production CT with clamps follows the inverters closely; one
// without clamps only reads its own electronics: a few watts at most, regardless of what the inverters deliver.
const UNWIRED_METER_MAX_W = 10; // absolute: a reversed clamp reads a large negative value
const UNWIRED_METER_MAX_RATIO = 0.1;
const UNWIRED_METER_MIN_INVERTER_W = 100; // inverters must be clearly producing; at night nothing can be concluded

// Evaluated once at pairing to preset "Ignore production meter"; inconclusive samples return false.
function isProductionMeterUnwired(meterWatts, inverterWatts) {
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  if (!finite(meterWatts) || !finite(inverterWatts)) return false;
  if (inverterWatts < UNWIRED_METER_MIN_INVERTER_W) return false;
  const meter = Math.abs(meterWatts);
  return meter < UNWIRED_METER_MAX_W && meter < inverterWatts * UNWIRED_METER_MAX_RATIO;
}

function shouldLogAgain(seen, key, signature, now, intervalMs) {
  const prev = seen.get(key);
  if (prev && prev.signature === signature && now - prev.at < intervalMs) return false;
  seen.set(key, { signature, at: now });
  return true;
}

// Derive uplink from /home.json (`signal_strength` / `signal_strength_max` are in bars, e.g. 2 of 5).
// Returns null when the payload holds no interface list (unknown, not "wired").
function parseWifiStatus(home) {
  const network = home && home.network;
  const interfaces = network && Array.isArray(network.interfaces) ? network.interfaces.filter((i) => i && typeof i === 'object') : null;
  if (!interfaces || interfaces.length === 0) return null;

  const isWifi = (i) => String(i.type || '').toLowerCase() === 'wifi';
  let uplink = null;
  if (network.primary_interface) uplink = interfaces.find((i) => i.interface === network.primary_interface) || null;
  if (!uplink) {
    const wiredUp = interfaces.some((i) => !isWifi(i) && i.carrier === true);
    if (!wiredUp) uplink = interfaces.find((i) => isWifi(i) && i.carrier === true) || null;
  }
  if (!uplink || !isWifi(uplink)) return { wifi: false, signalPercent: null };

  const strength = Number(uplink.signal_strength);
  const max = Number(uplink.signal_strength_max);
  const signalPercent = Number.isFinite(strength) && Number.isFinite(max) && max > 0
    ? Math.max(0, Math.min(100, Math.round((strength / max) * 100)))
    : null;
  return { wifi: true, signalPercent };
}

// Renames a capability on an existing device, carrying its current value. Flows and Insights tied to the old ID do not carry over.
async function migrateCapability(device, from, to) {
  if (!device.hasCapability(from)) return;
  try {
    const value = device.getCapabilityValue(from);
    if (!device.hasCapability(to)) await device.addCapability(to);
    if (value !== null) await device.setCapabilityValue(to, value);
    await device.removeCapability(from);
    device.log(`Migrated capability ${from} -> ${to}`);
  } catch (err) {
    device.error(`Failed to migrate capability ${from} -> ${to}:`, err.message);
  }
}

module.exports = {
  migrateCapability,
  parseWifiStatus,
  shouldLogAgain,
  calculateMedian,
  calculateTrapezoidalEnergy,
  isProductionMeterUnwired,
};
