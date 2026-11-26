'use strict';

const Homey = require('homey');

const PairingHelper = require('../../lib/PairingHelper');

class InvertersDriver extends Homey.Driver {

  async onInit() {
    this.log('Enphase Inverters Driver has been initialized');
    this.registerFlowAutocompleteListeners();
  }

  async onPair(session) {
    PairingHelper.setupPairingSession(this, session, {
      deviceNameKey: 'driver.inverters.name',
      deviceIdSuffix: 'inverters',
      errorPrefix: 'driver.gateway',
    });
  }

  registerFlowAutocompleteListeners() {
    try {
      const powerChangedTrigger = this.homey.flow.getDeviceTriggerCard('inverter_power_changed');
      if (powerChangedTrigger) {
        powerChangedTrigger.registerArgumentAutocompleteListener('inverter_index', async (query, args) => {
          return this.resolveAutocompleteInverters(query, args.device);
        });
      }
    } catch (err) {
      this.error('Failed to register autocomplete for inverter_power_changed:', err.message);
    }

    try {
      const clearAlertAction = this.homey.flow.getActionCard('clear_inverter_alert');
      if (clearAlertAction) {
        clearAlertAction.registerArgumentAutocompleteListener('inverter_index', async (query, args) => {
          return this.resolveAutocompleteInverters(query, args.device);
        });
        clearAlertAction.registerRunListener(async (args, state) => {
          this.log('clear_inverter_alert action triggered');
          if (args.device && args.inverter_index) {
            const inverterId = typeof args.inverter_index === 'object' ? args.inverter_index.id : args.inverter_index;
            if (inverterId === 'any') {
              await args.device.clearAllAlerts();
            } else {
              await args.device.clearInverterAlert(inverterId);
            }
            return true;
          }
          return false;
        });
      }
    } catch (err) {
      this.error('Failed to register clear_inverter_alert flow:', err.message);
    }

    try {
      const clearAllAlertsAction = this.homey.flow.getActionCard('clear_all_alerts');
      if (clearAllAlertsAction) {
        clearAllAlertsAction.registerRunListener(async (args, state) => {
          this.log('clear_all_alerts action triggered');
          if (args.device) {
            await args.device.clearAllAlerts();
            return true;
          }
          return false;
        });
      }
    } catch (err) {
      this.error('Failed to register clear_all_alerts flow:', err.message);
    }
  }

  async resolveAutocompleteInverters(query, device) {
    if (!device) return [];

    const serials = device.getStoreValue('inverters') || [];
    const list = [
      {
        id: 'any',
        name: this.homey.__('driver.inverters.autocomplete.any') || 'Any Inverter',
      },
      ...serials.map((serial, idx) => ({
        id: serial,
        name: `Inverter ${idx + 1} (${serial})`,
      })),
    ];

    return list.filter((item) => item.name.toLowerCase().includes(query.toLowerCase()));
  }

  async onRepair(session, device) {
    this.log(`Repair session started for: ${device.getName()}`);

    session.setHandler('get_repair_data', async () => {
      const settings = device.getSettings();
      const serials = device.getStoreValue('inverters') || [];
      const invertersState = device.getStoreValue('invertersData') || {};
      const activeAlerts = device.activeAlerts || {};

      const list = serials.map((serial, idx) => {
        const data = invertersState[serial] || {};
        const activeAlert = Object.values(activeAlerts).find((a) => a.serial === serial) || null;

        let alertDetails = null;
        if (activeAlert) {
          alertDetails = {
            type: activeAlert.type,
            message: this.homey.__(`inverters.alert.message.${activeAlert.type}`, activeAlert.messageArgs || {}),
          };
        }

        const statusCap = `inverter_status.${serial}`;
        let statusValue = 'OK';
        try {
          statusValue = device.getCapabilityValue(statusCap) || 'OK';
        } catch (err) {
          // ignore
        }

        return {
          index: idx + 1,
          serial,
          lastReportWatts: data.lastReportWatts ?? 0,
          lastReportDate: data.lastReportDate ?? 0,
          meter_power_today: data.meter_power_today ?? 0,
          maxReportWatts: data.maxReportWatts ?? 0,
          status: statusValue,
          alert: alertDetails,
        };
      });

      return {
        inverters: list,
        settings: {
          underperformanceThreshold: settings.underperformance_threshold ?? 15,
          staleTimeout: settings.stale_timeout ?? 24,
        },
      };
    });

    session.setHandler('save_settings', async (data) => {
      const { underperformanceThreshold, staleTimeout } = data;
      this.log(`Saving thresholds: Underperformance=${underperformanceThreshold}%, StaleTimeout=${staleTimeout}s`);

      await device.setSettings({
        underperformance_threshold: Number(underperformanceThreshold),
        stale_timeout: Number(staleTimeout),
      });

      return { success: true };
    });

    session.setHandler('clear_alerts', async () => {
      this.log(`Clearing all active alerts for ${device.getName()} via repair UI...`);
      await device.clearAllAlerts();
      return { success: true };
    });
  }

}

module.exports = InvertersDriver;
