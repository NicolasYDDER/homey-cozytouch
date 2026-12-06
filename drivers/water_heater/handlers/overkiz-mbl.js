'use strict';

const { getStateValue } = require('../../../lib/constants/overkiz-mappings');
const { isElectricEnergySensor, findStackSibling } = require('../../../lib/helpers/overkiz-device');
const { addDays, parseFlowDateTime, checkAwayEnd } = require('../../../lib/helpers/away-dates');

/**
 * Overkiz handler for AtlanticDomesticHotWaterProductionMBLComponent
 * (modbuslink protocol — e.g. Atlantic Égéo).
 *
 * This widget does NOT support `setCurrentOperatingMode` or `setTargetTemperature`.
 * Mode changes go through `setDHWMode`, away mode through a 4-step absence
 * sequence, and boost through `setBoostMode`.
 */

const CMD = {
  SET_TARGET_DHW_TEMP: 'setTargetDHWTemperature',
  SET_DHW_MODE: 'setDHWMode',
  SET_BOOST_MODE: 'setBoostMode',
  SET_ABSENCE_MODE: 'setAbsenceMode',
  SET_ABSENCE_START: 'setAbsenceStartDate',
  SET_ABSENCE_END: 'setAbsenceEndDate',
  SET_DATE_TIME: 'setDateTime',
};

const STATES = {
  DHW_MODE: 'modbuslink:DHWModeState',
  DHW_BOOST: 'modbuslink:DHWBoostModeState',
  DHW_ABSENCE: 'modbuslink:DHWAbsenceModeState',
  MIDDLE_WATER_TEMP: 'modbuslink:MiddleWaterTemperatureState',
  WATER_TARGET_TEMP: 'core:WaterTargetTemperatureState',
  SHOWERS_REMAINING: 'core:NumberOfShowerRemainingState',
  // Litres of warm water once mixed with cold, not a percentage and not the tank
  // content: a 40 L tank at 64 °C reports 77, which matches mixing down to 40 °C.
  REMAINING_HOT_WATER: 'core:RemainingHotWaterState',
  HEATING_STATUS: 'core:HeatingStatusState',
  // On a sibling endpoint (#2), in Wh
  ELECTRIC_ENERGY: 'core:ElectricEnergyConsumptionState',
};

const MODE_TO_DHW = {
  manual: 'manualEcoInactive',
  eco_plus: 'autoMode',
  auto: 'autoMode',
};

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * Date dict expected by the MBL Lua driver (setDateTime, setAbsence*Date).
 * The device clock is local time, so the parts are taken in the Homey
 * timezone (Homey apps run in UTC). weekday counts Monday = 0 to Sunday = 6:
 * the driver rejects 7 ("Invalid or missing field weekday").
 * @param {Date} [date]
 * @param {string} [timeZone] - IANA name, e.g. Europe/Paris
 */
function nowDateDict(date = new Date(), timeZone) {
  const parts = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    weekday: 'short',
  }).formatToParts(date).forEach(({ type, value }) => { parts[type] = value; });
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS.indexOf(parts.weekday),
  };
}

/** Same date one year later; 29 February becomes 28 February. */
function oneYearLater(start) {
  const end = { ...start, year: start.year + 1 };
  if (end.month === 2 && end.day === 29) end.day = 28;
  // Keep the weekday consistent with the new date.
  end.weekday = (new Date(Date.UTC(end.year, end.month - 1, end.day)).getUTCDay() + 6) % 7;
  return end;
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

class WaterHeaterOverkizMblHandler {

  constructor(ctx) { this.ctx = ctx; }

  async setTargetTemperature(value) {
    await this.ctx.executeCommand(CMD.SET_TARGET_DHW_TEMP, [value]);
  }

  async setMode(mode) {
    if (mode === 'off') {
      await this._turnAwayOn();
      this.ctx.setCapability('cozytouch_heating_mode', 'off');
      this.ctx.setCapability('cozytouch_away_mode', true);
      return;
    }

    await this.ctx.executeCommand(CMD.SET_ABSENCE_MODE, ['off']);
    await this.ctx.executeCommand(CMD.SET_BOOST_MODE, ['off']);

    const dhwMode = MODE_TO_DHW[mode];
    if (dhwMode) {
      await this.ctx.executeCommand(CMD.SET_DHW_MODE, [dhwMode]);
    }

    this.ctx.setCapability('cozytouch_boost', false);
    this.ctx.setCapability('cozytouch_away_mode', false);
    this.ctx.setCapability('cozytouch_heating_mode', mode);
  }

  async setBoost(value) {
    await this.ctx.executeCommand(CMD.SET_BOOST_MODE, [value ? 'on' : 'off']);
  }

  async setAwayMode(value) {
    if (value) {
      await this._turnAwayOn();
    } else {
      await this.ctx.executeCommand(CMD.SET_ABSENCE_MODE, ['off']);
    }
  }

  /**
   * Away mode with a return date: the tank stays off until `until` and the
   * device resumes its normal mode by itself.
   * @param {{days?: number, date?: string, time?: string}} until - either a
   *   number of days from now, or a Flow date (dd-mm-yyyy) and optional time (HH:mm)
   */
  async setAwayUntil(until) {
    const start = nowDateDict(new Date(), this.ctx.timezone);
    const end = until.days !== undefined
      ? addDays(start, Math.round(Number(until.days)))
      : parseFlowDateTime(until.date, until.time);
    checkAwayEnd(start, end);
    // Precaution: end any running absence before programming the new dates.
    // Not proven necessary (the phone app does not do it).
    await this.ctx.executeCommand(CMD.SET_ABSENCE_MODE, ['off']);
    await this._turnAwayOn(start, end);
    this.ctx.setCapability('cozytouch_heating_mode', 'off');
    this.ctx.setCapability('cozytouch_away_mode', true);
    return end;
  }

  async _turnAwayOn(start = nowDateDict(new Date(), this.ctx.timezone), end = oneYearLater(start)) {
    await this.ctx.executeCommand(CMD.SET_DATE_TIME, [start]);
    await this.ctx.executeCommand(CMD.SET_ABSENCE_START, [start]);
    await this.ctx.executeCommand(CMD.SET_ABSENCE_END, [end]);
    await this.ctx.executeCommand(CMD.SET_ABSENCE_MODE, ['prog']);
  }

  /** Add the capability the first time the tank reports a value for it. */
  async _showReading(capability, value) {
    if (value !== null && await this.ctx.ensureCapability(capability)) {
      this.ctx.setCapability(capability, value);
    }
  }

  /**
   * Cumulated consumption in Wh, from the counter endpoint of the tank. A failed
   * lookup is retried on the next poll; "there is none" is remembered.
   */
  async _readEnergyWh() {
    try {
      if (this._energySensorUrl === undefined) {
        const devices = await this.ctx.api.getDevices();
        const sensor = findStackSibling(devices, this.ctx.deviceURL, isElectricEnergySensor);
        this._energySensorUrl = sensor ? sensor.deviceURL : null;
      }
      if (!this._energySensorUrl) return null;
      const states = await this.ctx.api.getDeviceState(this._energySensorUrl);
      return toNumber(getStateValue(states, STATES.ELECTRIC_ENERGY));
    } catch (err) {
      this.ctx.log(`Energy counter unavailable: ${err.message}`);
      return null;
    }
  }

  async _updateReadings(states) {
    await this._showReading('cozytouch_showers_remaining',
      toNumber(getStateValue(states, STATES.SHOWERS_REMAINING)));
    await this._showReading('cozytouch_hot_water_volume',
      toNumber(getStateValue(states, STATES.REMAINING_HOT_WATER)));

    const heating = getStateValue(states, STATES.HEATING_STATUS);
    await this._showReading('cozytouch_heating',
      heating === null ? null : ['on', 'heating'].includes(String(heating).toLowerCase()));

    const wh = await this._readEnergyWh();
    await this._showReading('meter_power', wh === null ? null : wh / 1000);
  }

  async updateState() {
    const states = await this.ctx.getDeviceState();

    const currentTemp = getStateValue(states, STATES.MIDDLE_WATER_TEMP);
    if (currentTemp !== null) this.ctx.setCapability('measure_temperature', parseFloat(currentTemp));

    const targetTemp = getStateValue(states, STATES.WATER_TARGET_TEMP);
    if (targetTemp !== null) this.ctx.setCapability('target_temperature', parseFloat(targetTemp));

    const boostState = getStateValue(states, STATES.DHW_BOOST);
    const isBoost = boostState === 'on' || boostState === 'prog';
    this.ctx.setCapability('cozytouch_boost', isBoost);

    await this._updateReadings(states);

    const absenceState = getStateValue(states, STATES.DHW_ABSENCE);
    const isAway = absenceState === 'on' || absenceState === 'prog';

    if (isAway) {
      this.ctx.setCapability('cozytouch_heating_mode', 'off');
      this.ctx.setCapability('cozytouch_away_mode', true);
      return;
    }

    this.ctx.setCapability('cozytouch_away_mode', false);

    const dhwMode = getStateValue(states, STATES.DHW_MODE);
    if (dhwMode === 'autoMode' || dhwMode === 'manualEcoActive') {
      this.ctx.setCapability('cozytouch_heating_mode', 'eco_plus');
    } else if (dhwMode === 'manualEcoInactive') {
      this.ctx.setCapability('cozytouch_heating_mode', 'manual');
    }
  }

}

module.exports = WaterHeaterOverkizMblHandler;
module.exports.nowDateDict = nowDateDict;
module.exports.oneYearLater = oneYearLater;
