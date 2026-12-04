'use strict';

const Homey = require('homey');

const PairingHelper = require('../../lib/PairingHelper');
const RepairHelper = require('../../lib/RepairHelper');
const { isOffGrid } = require('../../lib/gridStatus');

class GridDriver extends Homey.Driver {

  async onInit() {
    this.log('Enphase Grid Driver has been initialized');

    this.homey.flow.getConditionCard('grid_is_off_grid')
      .registerRunListener(async ({ device }) => isOffGrid(device.getCapabilityValue('grid_status')));
  }

  async onPair(session) {
    PairingHelper.setupPairingSession(this, session, {
      deviceNameKey: 'driver.grid.name',
      deviceIdSuffix: 'grid',
      errorPrefix: 'driver.grid',
      // Read-only driver: no production-control probe (allowProductionLimitProbe defaults to false).
      reuseKey: 'grid',
    });
  }

  async onRepair(session, device) {
    RepairHelper.setupRepairSession(this, session, device, {
      errorPrefix: 'driver.grid',
    });
  }

}

module.exports = GridDriver;
