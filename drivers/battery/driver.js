'use strict';

const Homey = require('homey');

const PairingHelper = require('../../lib/PairingHelper');
const RepairHelper = require('../../lib/RepairHelper');

class BatteryDriver extends Homey.Driver {

  async onInit() {
    this.log('Enphase Battery Driver has been initialized');
  }

  // Read-only: pairing never writes settings; missing/undetectable battery only warns (never blocks).
  async onPair(session) {
    PairingHelper.setupPairingSession(this, session, {
      deviceNameKey: 'driver.battery.name',
      deviceIdSuffix: 'battery',
      errorPrefix: 'driver.battery',
      allowProductionLimitProbe: false,
      blockLegacySolar: false,
      probeBattery: true,
      reuseKey: 'battery',
    });
  }

  async onRepair(session, device) {
    RepairHelper.setupRepairSession(this, session, device, {
      errorPrefix: 'driver.battery',
    });
  }

}

module.exports = BatteryDriver;
