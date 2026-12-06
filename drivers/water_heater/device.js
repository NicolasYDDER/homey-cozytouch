'use strict';

const CozyTouchDevice = require('../../lib/CozyTouchDevice');
const WaterHeaterCozytouchHandler = require('./handlers/cozytouch');
const WaterHeaterOverkizHandler = require('./handlers/overkiz');
const WaterHeaterOverkizMblHandler = require('./handlers/overkiz-mbl');
const WaterHeaterOverkizPassApcHandler = require('./handlers/overkiz-pass-apc');
const {
  supportedWaterHeaterModes,
  resolveWaterHeaterMode,
} = require('../../lib/helpers/water-heater-modes');
const { waterHeaterCapIds } = require('../../lib/constants/cozytouch-mappings');
const { isPassApcDhw } = require('../../lib/helpers/overkiz-device');
const { pickCommand } = require('../../lib/helpers/overkiz-commands');
const { passApcDhwHasAway } = require('../../lib/helpers/pass-apc-dhw');
const { AwayDateError } = require('../../lib/helpers/away-dates');

const POST_COMMAND_REFRESH_DELAY_MS = 3000;

const MODE_TITLES = {
  off: { en: 'Off', fr: 'Arrêt' },
  manual: { en: 'Manual', fr: 'Manuel' },
  eco_plus: { en: 'Eco', fr: 'Éco' },
  prog: { en: 'Program', fr: 'Programme' },
  auto: { en: 'Auto', fr: 'Auto' },
};

function isMblWidget(store) {
  const url = store.deviceURL || '';
  const widget = store.widget || '';
  const controllable = store.controllableName || '';
  return url.startsWith('modbuslink://')
    || widget === 'AtlanticDomesticHotWaterProductionMBLComponent'
    || controllable.includes('AtlanticDomesticHotWaterProductionMBLComponent');
}

class WaterHeaterDevice extends CozyTouchDevice {

  async onInit() {
    // Add capabilities that were added after initial pairing
    if (!this.hasCapability('cozytouch_boost')) {
      await this.addCapability('cozytouch_boost');
    }
    if (this.hasCapability('cozytouch_shower_count')) {
      await this.removeCapability('cozytouch_shower_count');
    }
    // A water heater is always-on by design; the onoff toggle was confusing
    // users into putting it in complete standby. Mode picker is the only control now.
    if (this.hasCapability('onoff')) {
      await this.removeCapability('onoff');
    }
    // Away is per product on Magellan, and the Alféa Extensa tank has no away
    // switch at all: a tank paired before 1.4.11 carries a toggle that can only
    // return an error. The same goes for the tank of a Pass APC heat pump on
    // Overkiz, which advertises no absence command — switching it off is what
    // away means there. Other Overkiz tanks have one, through their own handler.
    if (!this._hasAwayCommand() && this.hasCapability('cozytouch_away_mode')) {
      this.log('Removing cozytouch_away_mode: this product has no away capability');
      await this.removeCapability('cozytouch_away_mode');
    }

    // Water heater mode picker, which differs per protocol: Magellan tanks
    // (Calypso connecté) do prog but not auto, MBL devices (Atlantic Égéo) have
    // no auto mode on the device side — autoMode is how their "eco" is
    // represented. Read from the store: this runs before super.onInit().
    const modeValues = this._supportedModes().map((id) => ({ id, title: MODE_TITLES[id] }));
    await this.setCapabilityOptions('cozytouch_heating_mode', { values: modeValues });

    await super.onInit();
  }

  _createHandler(store, data) {
    const ctx = this._buildHandlerContext(store, data);
    if (this._protocol !== 'overkiz') {
      return new WaterHeaterCozytouchHandler(ctx);
    }
    if (isMblWidget(store)) {
      return new WaterHeaterOverkizMblHandler(ctx);
    }
    // Tank of a Pass APC heat pump (Alféa Duo): an on/off switch, a boost and an
    // eco/comfort setpoint rather than a mode picker.
    if (isPassApcDhw(store)) {
      return new WaterHeaterOverkizPassApcHandler(ctx);
    }
    return new WaterHeaterOverkizHandler(ctx);
  }

  _registerCapabilityListeners() {
    const withRefresh = (fn) => async (value) => {
      await fn(value);
      this._schedulePostCommandRefresh();
    };

    this._registerCapability('target_temperature', withRefresh((value) =>
      this._handler.setTargetTemperature(value)));

    this._registerCapability('cozytouch_heating_mode', withRefresh((value) =>
      this._handler.setMode(value)));

    if (this.hasCapability('cozytouch_away_mode')) {
      this._registerCapability('cozytouch_away_mode', withRefresh((value) =>
        this._handler.setAwayMode(value)));
    }

    if (this.hasCapability('cozytouch_boost')) {
      this._registerCapability('cozytouch_boost', withRefresh((value) =>
        this._handler.setBoost(value)));
    }
  }

  /**
   * Flow action: away mode until a return date, after which the tank resumes
   * by itself. Only tanks whose driver takes absence dates (MBL) support it.
   * @param {{days?: number, date?: string, time?: string}} until
   */
  async setAwayUntil(until) {
    if (typeof this._handler.setAwayUntil !== 'function') {
      throw new Error(this.homey.__('errors.away_until_not_supported'));
    }
    try {
      await this._handler.setAwayUntil(until);
    } catch (err) {
      if (err instanceof AwayDateError) {
        throw new Error(`${this.homey.__('errors.away_until_failed')} ${err.message}`);
      }
      throw err;
    }
    this._schedulePostCommandRefresh();
  }

  // After a user command, the Cozytouch API needs a moment to reflect the new
  // state. Re-poll shortly after so the UI doesn't wait for the next interval tick.
  _schedulePostCommandRefresh() {
    if (this._postCommandTimeout) {
      this.homey.clearTimeout(this._postCommandTimeout);
    }
    this._postCommandTimeout = this.homey.setTimeout(() => {
      this._postCommandTimeout = null;
      this._poll().catch(this.error);
    }, POST_COMMAND_REFRESH_DELAY_MS);
  }

  async onDeleted() {
    if (this._postCommandTimeout) {
      this.homey.clearTimeout(this._postCommandTimeout);
    }
    await super.onDeleted();
  }

  // Protocol comes from the store, not this._protocol: the mode picker is built
  // before super.onInit() has resolved it.
  _modeContext() {
    const store = this.getStore();
    const protocol = store.protocol || 'cozytouch';
    return {
      protocol,
      isMbl: isMblWidget(store),
      isPassApc: protocol === 'overkiz' && isPassApcDhw(store),
      hasOnOff: this._hasOnOffCommand(store, protocol),
    };
  }

  /**
   * Whether the tank can be switched off at all. Magellan products without an
   * on/off capability (AQUEO ACI HYB) cannot, and a Pass APC tank only can when
   * it advertises setDHWOnOffState — leave Off out of the picker rather than
   * offering a command the device refuses.
   */
  _hasOnOffCommand(store, protocol) {
    if (protocol === 'cozytouch') {
      return Boolean(waterHeaterCapIds(store.productId).ON_OFF);
    }
    if (isPassApcDhw(store)) {
      return Boolean(pickCommand(
        store.overkizCommands,
        WaterHeaterOverkizPassApcHandler.DHW_COMMANDS.SET_ON_OFF,
      ));
    }
    return true;
  }

  /**
   * Whether the tank has an away control this app can drive. Magellan answers
   * per product: the Alféa Extensa tank (productId 47) reports away as a
   * start/stop timestamp pair on capability 226 rather than a switch, so its
   * block leaves AWAY_MODE unmapped. Overkiz tanks have one through a handler of
   * their own — except the tank of a Pass APC heat pump, which advertises no
   * absence command. A tank that advertised no commands at all (paired before
   * they were stored) keeps the tile it has: not knowing is not the same as not
   * having.
   */
  _hasAwayCommand() {
    const store = this.getStore() || {};
    if ((store.protocol || 'cozytouch') !== 'cozytouch') {
      return !isPassApcDhw(store) || passApcDhwHasAway(store.overkizCommands) !== false;
    }
    return Boolean(waterHeaterCapIds(store.productId).AWAY_MODE);
  }

  _supportedModes() {
    return supportedWaterHeaterModes(this._modeContext());
  }

  // Called by the shared "Set heating mode" Flow card, whose dropdown lists
  // every mode across the heating drivers — including modes a tank has no
  // command for. Modes the tank cannot do are rejected with a readable error
  // instead of silently doing nothing (Program on Overkiz tanks, Auto on
  // Magellan ones), and Auto on MBL falls back to Eco (the same autoMode).
  async setHeatingMode(mode) {
    const { isMbl } = this._modeContext();
    const target = resolveWaterHeaterMode(mode, this._supportedModes(), isMbl);
    if (target === null) {
      throw new Error(`${this.homey.__('errors.mode_not_supported')} (${mode})`);
    }
    await this._handler.setMode(target);
    this._schedulePostCommandRefresh();
  }

  // Called by the "Turn boost on or off" Flow card. Handlers only send the
  // command, so reflect the new value on the tile right away — the follow-up
  // poll confirms it.
  async setBoostMode(value) {
    if (!this.hasCapability('cozytouch_boost')) {
      throw new Error(this.homey.__('errors.boost_not_supported'));
    }
    await this._handler.setBoost(value);
    this._safeSetCapability('cozytouch_boost', value);
    this._schedulePostCommandRefresh();
  }

  // Called by the "Turn away mode on or off" Flow card.
  async setAwayMode(value) {
    await this._handler.setAwayMode(value);
    this._safeSetCapability('cozytouch_away_mode', value);
    this._schedulePostCommandRefresh();
  }

}

module.exports = WaterHeaterDevice;
