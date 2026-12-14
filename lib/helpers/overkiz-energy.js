'use strict';

const { STATES, ADJUSTABLE_SETPOINT_STATES, getStateValue } = require('../constants/overkiz-mappings');
const { isElectricEnergySensor, findStackSibling } = require('./overkiz-device');

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Consumption of an Overkiz electric radiator: the cumulated energy counter that
 * sits on a sibling endpoint of its stack, and an estimate of the instantaneous
 * power from the rated power and the share of time the element is on.
 *
 * Shared by the Ipala handler and the plain heater handler (Serenis Premium).
 * The tiles are added the first time the data behind them is reported, so a unit
 * that reports none of it never gets an empty one.
 */
class OverkizEnergy {

  /**
   * @param {object} ctx
   * @param {Function} [matchSensor] - which sibling endpoint is the counter, for
   *   a stack with several (a heat pump has one for hot water, one for heating
   *   and a total); the generic counter by default.
   */
  constructor(ctx, matchSensor = isElectricEnergySensor) {
    this.ctx = ctx;
    this._matchSensor = matchSensor;
    this._logged = false;
    // undefined: not looked up yet · null: this stack has no energy counter
    this._sensorUrl = undefined;
  }

  /**
   * The counter is an endpoint of its own. Looked up by name in the account's
   * device list; a failed lookup is not remembered, so the next poll tries
   * again, while "there is none" is.
   */
  async _findSensorUrl() {
    if (this._sensorUrl !== undefined) return this._sensorUrl;

    try {
      const devices = await this.ctx.api.getDevices();
      const sensor = findStackSibling(devices, this.ctx.deviceURL, this._matchSensor);
      this._sensorUrl = sensor ? sensor.deviceURL : null;
    } catch (err) {
      this.ctx.log(`Energy counter lookup failed: ${err.message}`);
      return null;
    }
    return this._sensorUrl;
  }

  /** Cumulated consumption in Wh, or null when there is no counter. */
  async readWh() {
    const sensorUrl = await this._findSensorUrl();
    if (!sensorUrl) return null;

    try {
      const sensorStates = await this.ctx.api.getDeviceState(sensorUrl);
      return toNumber(getStateValue(sensorStates, STATES.ELECTRIC_ENERGY));
    } catch (err) {
      this.ctx.log(`Energy counter unavailable: ${err.message}`);
      return null;
    }
  }

  /** Counter tile only, for a device that has no rated power to estimate from. */
  async updateCounter() {
    const wh = await this.readWh();
    if (wh !== null && await this.ctx.ensureCapability('meter_power')) {
      this.ctx.setCapability('meter_power', wh / 1000);
    }
    if (!this._logged) {
      this._logged = true;
      this.ctx.log(`Energy counter: ${wh}Wh`);
    }
  }

  /**
   * @param {Array} states - the radiator's own states
   * @param {boolean|null} heatingOff - whether it is switched off; its working
   *   rate is not trusted then (a dump of a radiator in standby still read 100 %).
   */
  async update(states, heatingOff) {
    const rated = toNumber(getStateValue(states, ADJUSTABLE_SETPOINT_STATES.RATED_POWER));
    const rate = toNumber(getStateValue(states, ADJUSTABLE_SETPOINT_STATES.WORKING_RATE));
    if (rated !== null && rate !== null && await this.ctx.ensureCapability('measure_power')) {
      // The radiator measures no power; this is its rating over its duty cycle,
      // so Homey is told it is an approximation (the flag name is the one in
      // Homey's own measure_power definition).
      this.ctx.setCapabilityOptions('measure_power', { isApproximated: true });
      const share = Math.min(Math.max(rate, 0), 100) / 100;
      this.ctx.setCapability('measure_power', heatingOff ? 0 : Math.round(rated * share));
    }

    const wh = await this.readWh();
    if (wh !== null && await this.ctx.ensureCapability('meter_power')) {
      this.ctx.setCapability('meter_power', wh / 1000);
    }

    if (!this._logged) {
      this._logged = true;
      this.ctx.log(`Energy readings: rated ${rated}W, working rate ${rate}%, counter ${wh}Wh`);
    }
  }

}

module.exports = OverkizEnergy;
