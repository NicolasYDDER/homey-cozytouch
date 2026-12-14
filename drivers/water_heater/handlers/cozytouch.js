'use strict';

const {
  waterHeaterCapIds,
  WATER_HEATER_OPTIONAL_CAP_IDS,
  HEATER_MODE_TO_API,
  API_TO_HEATER_MODE,
} = require('../../../lib/constants/cozytouch-mappings');
const { isCapabilityUnsupportedError } = require('../../../lib/helpers/magellan-capabilities');

// Bounds a domestic hot water setpoint stays within. The limit capabilities of
// an unknown product may hold something else than degrees, and a nonsense range
// would lock the slider: keep the declared range only when it is plausible.
const SETPOINT_FLOOR = 20;
const SETPOINT_CEILING = 90;

/**
 * Cozytouch (Magellan) handler for domestic hot water tanks — e.g. Calypso
 * connecté, whose gateway only answers on Magellan, never on Overkiz.
 *
 * Modes come from the mode capability (0=manual, 3=eco+, 4=prog); there is no
 * auto value, so the driver never offers Auto on this protocol.
 *
 * Which capability IDs carry those values depends on the *product*, not on the
 * model family: see WATER_HEATER_CAP_IDS_BY_PRODUCT. A product without an
 * on/off capability is always on and driven by its mode alone.
 */
class WaterHeaterCozytouchHandler {

  constructor(ctx) {
    this.ctx = ctx;
    const store = (ctx && ctx.store) || {};
    this.caps = waterHeaterCapIds(store.productId);
  }

  async setTargetTemperature(value) {
    const { TARGET_TEMP, TARGET_TEMP_ALT } = this.caps;
    try {
      await this.ctx.setCapValue(TARGET_TEMP, value);
    } catch (err) {
      // The AQUEO family reports the setpoint twice (231 and 22, same value).
      // If the product refuses the first one, write the mirror instead of
      // failing — only a "no such capability" refusal is retried.
      if (!TARGET_TEMP_ALT || !isCapabilityUnsupportedError(err)) throw err;
      this.ctx.log(`Setpoint capability ${TARGET_TEMP} refused; retrying on ${TARGET_TEMP_ALT}`);
      await this.ctx.setCapValue(TARGET_TEMP_ALT, value);
    }
  }

  async setMode(mode) {
    const { ON_OFF, HEATING_MODE } = this.caps;

    if (mode === 'off') {
      // Backstop: the driver leaves Off out of the picker for such a product.
      if (!ON_OFF) {
        throw new Error('This Cozytouch water heater has no off command: it is always on, driven by its mode');
      }
      await this.ctx.setCapValue(ON_OFF, '0');
    } else {
      const apiValue = HEATER_MODE_TO_API[mode];
      // Fail loudly instead of only switching the tank on and leaving it in
      // whatever mode it was: the caller shows the error to the user.
      if (apiValue === null || apiValue === undefined) {
        throw new Error(`Unsupported heating mode for a Cozytouch water heater: ${mode}`);
      }
      if (ON_OFF) await this._switchOn(ON_OFF);
      await this.ctx.setCapValue(HEATING_MODE, apiValue);
    }
    this.ctx.setCapability('cozytouch_heating_mode', mode);
  }

  // Even a product whose on/off capability is mapped may answer "no
  // implementation" for it (that is how the AQUEO was first seen). On such a
  // tank the mode is what runs it, so failing here would only leave the mode
  // unsent: only a real failure is propagated.
  async _switchOn(onOffCapId) {
    try {
      await this.ctx.setCapValue(onOffCapId, '1');
    } catch (err) {
      if (!isCapabilityUnsupportedError(err)) throw err;
      this.ctx.log(`No on/off capability (${onOffCapId}) on this tank; setting the mode alone`);
    }
  }

  async setBoost(value) {
    if (!this.caps.BOOST) {
      throw new Error('This Cozytouch water heater has no boost capability');
    }
    // A tank that asks for a duration ignores a boost started without one.
    // Only a real failure stops the boost: a tank that refuses the duration
    // still gets the switch, as before.
    if (value && this.caps.BOOST_DURATION) {
      const days = this._boostDays();
      try {
        await this.ctx.setCapValue(this.caps.BOOST_DURATION, String(days));
      } catch (err) {
        if (!isCapabilityUnsupportedError(err)) throw err;
        this.ctx.log(`No boost duration capability (${this.caps.BOOST_DURATION}) on this tank; starting the boost alone`);
      }
    }
    await this.ctx.setCapValue(this.caps.BOOST, value ? '1' : '0');
  }

  // Boost length in days, from the device settings; 7 when unset or invalid.
  _boostDays() {
    const raw = this.ctx.getSetting ? Number(this.ctx.getSetting('boost_duration_days')) : NaN;
    return Number.isInteger(raw) && raw >= 1 && raw <= 7 ? raw : 7;
  }

  async setAwayMode(value) {
    if (!this.caps.AWAY_MODE) {
      throw new Error('This Cozytouch water heater has no away capability');
    }
    await this.ctx.setCapValue(this.caps.AWAY_MODE, value ? '1' : '0');
  }

  async updateState() {
    const caps = await this.ctx.getCapabilities();
    // A capability the product does not have is not read at all, so it does not
    // count as a value this app failed to find.
    const read = (capId) => (capId ? this.ctx.getCapValue(caps, capId) : null);

    const currentTemp = read(this.caps.CURRENT_TEMP);
    if (currentTemp !== null) this.ctx.setCapability('measure_temperature', parseFloat(currentTemp));

    const targetTemp = read(this.caps.TARGET_TEMP);
    if (targetTemp !== null) this.ctx.setCapability('target_temperature', parseFloat(targetTemp));

    // A tank that reports no on/off capability is never off — reading its
    // absence as "off" is what made such tanks show Off while running in Manual.
    const onOff = read(this.caps.ON_OFF);
    const isOn = onOff === null || onOff === '1' || onOff === 1 || onOff === true;

    const mode = read(this.caps.HEATING_MODE);
    if (!isOn) {
      // Off is decided by the on/off capability alone. A tank switched off in the
      // Cozytouch app can still report a mode this app has no name for (an Extensa
      // tank reads 86=0, 87=2), and waiting for a nameable mode left the tile on
      // whatever it showed before.
      this.ctx.setCapability('cozytouch_heating_mode', 'off');
    } else if (mode !== null) {
      const modeStr = API_TO_HEATER_MODE[parseInt(mode, 10)];
      if (modeStr) {
        this.ctx.setCapability('cozytouch_heating_mode', modeStr);
      } else {
        this._reportUnmappedMode(mode);
      }
    }

    const boost = read(this.caps.BOOST);
    if (boost !== null) {
      this.ctx.setCapability('cozytouch_boost', boost === '1' || boost === 1 || boost === true);
    }

    const away = read(this.caps.AWAY_MODE);
    if (away !== null) {
      // The AQUEO family reports 2 for an away period that is booked but has
      // not started yet; the user did ask for it, so show the toggle as on.
      const isAway = away === '1' || away === 1 || away === true || away === '2' || away === 2;
      this.ctx.setCapability('cozytouch_away_mode', isAway);
    }

    this._applySetpointRange(read(this.caps.MIN_TEMP), read(this.caps.MAX_TEMP));

    await this._updateHotWater(read(WATER_HEATER_OPTIONAL_CAP_IDS.HOT_WATER_AVAILABLE));
    await this._updateEnergy(read);
  }

  async _updateHotWater(value) {
    const percentage = parseInt(value, 10);
    if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) return;
    if (await this.ctx.ensureCapability('cozytouch_hot_water')) {
      this.ctx.setCapability('cozytouch_hot_water', percentage);
    }
  }

  // The API counts in Wh, Homey's meter_power in kWh.
  async _updateEnergy(read) {
    for (const capId of WATER_HEATER_OPTIONAL_CAP_IDS.ENERGY) {
      const wh = parseFloat(read(capId));
      if (!Number.isFinite(wh) || wh < 0) continue;
      if (await this.ctx.ensureCapability('meter_power')) {
        this.ctx.setCapability('meter_power', wh / 1000);
      }
      return;
    }
  }

  /**
   * A mode value this app has no name for. It used to be dropped without a word,
   * which left the picker showing whatever it last held: an Alféa Extensa tank
   * reports 2 on capability 87 and went three days displaying a mode it was not
   * in, with nothing in the log to say so.
   *
   * Not guessed into a name. The mode values of capability 87 are per model, and
   * the reference table (mathieuletyrant/cozytouch-hacs) names 0, 3 and 4 for
   * this one too; 2 is unnamed there as well. What the tank does answer is which
   * modes it has — capability 105011 `supported_dhw_modes`, a bitmask — and
   * reading that is the fix. Until then, say the value out loud so one log is
   * enough to add it.
   */
  _reportUnmappedMode(value) {
    if (this._unmappedModeLogged === value) return;
    this._unmappedModeLogged = value;
    const known = Object.keys(API_TO_HEATER_MODE).join(', ');
    this.ctx.log(`Heating mode ${value} on capability ${this.caps.HEATING_MODE} has no name in this app (known: ${known}); leaving the mode tile as it was`);
  }

  _applySetpointRange(minTemp, maxTemp) {
    const min = parseFloat(minTemp);
    const max = parseFloat(maxTemp);
    const plausible = Number.isFinite(min) && Number.isFinite(max) && min < max
      && min >= SETPOINT_FLOOR && max <= SETPOINT_CEILING;
    if (plausible) {
      this.ctx.setCapabilityOptions('target_temperature', { min, max });
    }
  }

}

module.exports = WaterHeaterCozytouchHandler;
