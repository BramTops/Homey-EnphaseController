'use strict';

// Model values come from deriveGridStatus() in lib/energyModel.js; capability values are the enum ids of
// .homeycompose/capabilities/grid_status.json.

const MODEL_TO_CAPABILITY = {
  connected: 'on_grid',
  disconnected: 'off_grid',
  synchronizing: 'synchronizing',
};

function gridStatusValue(modelValue) {
  return Object.prototype.hasOwnProperty.call(MODEL_TO_CAPABILITY, modelValue) ? MODEL_TO_CAPABILITY[modelValue] : 'unknown';
}

// The capability value to write for a snapshot, or null to keep the current one. A gridStatus field that was
// never observed this session (status 'unknown', e.g. right after an app restart) keeps the last value; one that
// went stale is written as 'unknown', because it no longer says anything about the grid.
function gridStatusFromSnapshot(state) {
  const field = state && state.fields ? state.fields.gridStatus : null;
  if (!field) return null;
  if (field.status === 'fresh') return gridStatusValue(state.gridStatus);
  if (field.status === 'stale') return 'unknown';
  return null;
}

// While synchronizing the house is still islanded on backup power, so it counts as off-grid; unknown does not.
function isOffGrid(value) {
  return value === 'off_grid' || value === 'synchronizing';
}

// Some gateways report only synchronizing during an outage. Keep the last alarm when status is unknown.
function offGridAlarm(next) {
  if (isOffGrid(next)) return true;
  if (next === 'on_grid') return false;
  return null;
}

module.exports = {
  gridStatusValue,
  gridStatusFromSnapshot,
  isOffGrid,
  offGridAlarm,
};
