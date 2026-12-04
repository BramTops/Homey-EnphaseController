'use strict';

const Homey = require('homey');

const PairingHelper = require('../../lib/PairingHelper');

class GatewayDriver extends Homey.Driver {

  /**
   * onInit is called when the driver is initialized.
   */
  async onInit() {
    this.log('Enphase Solar Driver has been initialized');
  }

  /**
   * onPair is called when a user pairs a new Envoy device.
   * @param {Homey.PairSession} session - The pairing session
   */
  async onPair(session) {
    PairingHelper.setupPairingSession(this, session, {
      deviceNameKey: 'driver.gateway.name',
      errorPrefix: 'driver.gateway',
      allowProductionLimitProbe: true,
    });
  }

  // Legacy driver: repair/repair.html shows a static deprecation notice only.
  async onRepair(session, device) {
    this.log(`Deprecated repair notice shown for: ${device.getName()}`);
  }

}

module.exports = GatewayDriver;
