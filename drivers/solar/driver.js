'use strict';

const Homey = require('homey');

const PairingHelper = require('../../lib/PairingHelper');
const RepairHelper = require('../../lib/RepairHelper');

class SolarDriver extends Homey.Driver {

  async onInit() {
    this.log('Enphase Solar Driver has been initialized');
  }

  async onPair(session) {
    PairingHelper.setupPairingSession(this, session, {
      deviceNameKey: 'driver.solar.name',
      errorPrefix: 'driver.solar',
      allowProductionLimitProbe: true,
      detectUnwiredProductionMeter: true,
      blockLegacySolar: true,
      reuseKey: 'solar',
    });
  }

  async onRepair(session, device) {
    RepairHelper.setupRepairSession(this, session, device, {
      errorPrefix: 'driver.solar',
      checkLegacySolarConflict: true,
    });
  }

}

module.exports = SolarDriver;
