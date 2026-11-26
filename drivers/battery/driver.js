'use strict';

const Homey = require('homey');

const PairingHelper = require('../../lib/PairingHelper');

class BatteryDriver extends Homey.Driver {

  async onInit() {
    this.log('Enphase Battery Driver has been initialized');
  }

  // Read-only: pairing never writes settings; missing/undetectable battery only warns (never blocks).
  // No repair flow: uses the same credential/IP settings keys as the other drivers, editable in device settings.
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

}

module.exports = BatteryDriver;
