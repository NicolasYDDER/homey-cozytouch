'use strict';

const Homey = require('homey');
const CozyTouchAPI = require('./lib/CozyTouchAPI');
const OverkizAPI = require('./lib/OverkizAPI');
const { withFreshSession } = require('./lib/helpers/session-retry');
const { RefreshGate, isQuotaError } = require('./lib/helpers/refresh-gate');

// One app setting: delay between each sync cycle for every device.
// Cycle = Overkiz refreshStates (if any) → poll all devices.
const SYNC_INTERVAL_KEY = 'sync_interval';
const SYNC_INTERVAL_DEFAULT = 60;
const SYNC_INTERVAL_MIN = 30;
const SYNC_INTERVAL_MAX = 300;

class CozyTouchApp extends Homey.App {

  async onInit() {
    // The version belongs in the first log line: a submitted diagnostic report
    // is otherwise impossible to tie to a release, and every capability mapping
    // question starts with "which version produced this?".
    const version = (this.manifest && this.manifest.version)
      || (this.homey.manifest && this.homey.manifest.version)
      || '?';
    this.log(`Atlantic Cozytouch ${version} is starting...`);

    // Store API instances per account (keyed by username + protocol)
    this._cozyInstances = {};
    this._overkizInstances = {};
    this._syncedDevices = new Set();
    this._syncInFlight = false;
    this._syncIntervalHandle = null;
    this._refreshGate = new RefreshGate();

    // Restore saved credentials and pre-authenticate
    await this._restoreCredentials();

    // Register Flow action cards
    this._registerFlowCards();

    // Global sync: Overkiz refresh → poll all devices (Overkiz + Magellan)
    this._startSyncTimer();
    this.homey.setTimeout(() => {
      this._runSyncCycle().catch((err) => this.error('Sync cycle failed:', err.message));
    }, 5000);

    this.log('Atlantic Cozytouch has been initialized');
  }

  // ── Global sync (one interval for every device) ────────────────

  registerSyncedDevice(device) {
    this._syncedDevices.add(device);
  }

  unregisterSyncedDevice(device) {
    this._syncedDevices.delete(device);
  }

  getSyncIntervalSeconds() {
    const raw = this.homey.settings.get(SYNC_INTERVAL_KEY);
    const n = parseInt(raw, 10);
    if (Number.isNaN(n)) return SYNC_INTERVAL_DEFAULT;
    return Math.min(SYNC_INTERVAL_MAX, Math.max(SYNC_INTERVAL_MIN, n));
  }

  setSyncIntervalSeconds(seconds) {
    const n = parseInt(seconds, 10);
    if (Number.isNaN(n)) {
      throw new Error(`Invalid sync interval: ${seconds}`);
    }
    const clamped = Math.min(SYNC_INTERVAL_MAX, Math.max(SYNC_INTERVAL_MIN, n));
    this.homey.settings.set(SYNC_INTERVAL_KEY, clamped);
    this._startSyncTimer();
    return clamped;
  }

  _startSyncTimer() {
    if (this._syncIntervalHandle) {
      this.homey.clearInterval(this._syncIntervalHandle);
      this._syncIntervalHandle = null;
    }

    const seconds = this.getSyncIntervalSeconds();
    this.log(`Sync interval: ${seconds}s (refresh + poll)`);
    this._syncIntervalHandle = this.homey.setInterval(
      () => this._runSyncCycle().catch((err) => this.error('Sync cycle failed:', err.message)),
      seconds * 1000,
    );
  }

  async _runSyncCycle() {
    if (this._syncInFlight) {
      this.log('Sync skipped (previous cycle still running)');
      return;
    }

    const devices = [...this._syncedDevices];
    if (devices.length === 0) return;

    this._syncInFlight = true;
    try {
      const overkizApis = new Set();
      for (const device of devices) {
        const api = device.getOverkizApi && device.getOverkizApi();
        if (api) overkizApis.add(api);
      }

      for (const api of overkizApis) {
        try {
          if (!api.isAuthenticated()) {
            await api.authenticate();
          }
          await this._refreshStates(api);
        } catch (err) {
          this.error(`Overkiz refreshStates failed: ${err.message}`);
        }
      }

      for (const device of devices) {
        try {
          await device.pollFromApp();
        } catch (err) {
          this.error(`Poll failed for ${device.getName()}: ${err.message}`);
        }
      }
    } finally {
      this._syncInFlight = false;
    }
  }

  /**
   * Ask Overkiz to have the devices report again. When it refuses for quota the
   * request is held back for a while instead of repeated every cycle (see
   * RefreshGate); the devices are read either way, they just report on their own
   * schedule meanwhile.
   */
  async _refreshStates(api) {
    if (!this._refreshGate.allows(api)) return;

    try {
      await api.refreshStates();
    } catch (err) {
      if (!isQuotaError(err)) throw err;
      const waitMs = this._refreshGate.refused(api);
      this.log(`Overkiz refreshStates refused (quota exceeded); not asked again for ${Math.round(waitMs / 60000)} min, devices are still read every cycle`);
      return;
    }

    if (this._refreshGate.accepted(api)) {
      this.log('Overkiz refreshStates accepted again');
    }
  }

  /**
   * Saved Cozytouch account from app settings — the single place the app keeps
   * the credentials. Devices and drivers read them from here rather than
   * storing their own copy.
   * @returns {{ username: string, password: string } | null}
   */
  getCredentials() {
    const credentials = this.homey.settings.get('credentials');
    if (!credentials || !credentials.username || !credentials.password) {
      return null;
    }
    return {
      username: credentials.username,
      password: credentials.password,
    };
  }

  /**
   * Persist credentials and reset cached API clients (pairing + settings UI).
   */
  saveCredentials(username, password) {
    if (!username || !password) {
      throw new Error('Username and password are required');
    }
    this.homey.settings.set('credentials', { username, password });
    this._cozyInstances = {};
    this._overkizInstances = {};
  }

  /**
   * Remove saved credentials and reset cached API clients. Paired devices stop
   * updating until an account is saved again — they hold no copy of their own.
   */
  clearCredentials() {
    this.homey.settings.unset('credentials');
    this._cozyInstances = {};
    this._overkizInstances = {};
  }

  /**
   * Restore credentials from settings and attempt to authenticate.
   */
  async _restoreCredentials() {
    const credentials = this.getCredentials();
    if (!credentials) {
      this.log('No saved credentials found');
      return;
    }

    this.log(`Restoring session for ${credentials.username}`);

    try {
      const cozyApi = this.getCozyTouchApi({
        username: credentials.username,
        password: credentials.password,
        deviceId: '',
      });
      await cozyApi.authenticate();
      this.log('CozyTouch session restored');
    } catch (err) {
      this.log(`CozyTouch restore failed: ${err.message}`);
    }

    try {
      const overkizApi = this.getOverkizApi({
        username: credentials.username,
        password: credentials.password,
      });
      await overkizApi.authenticate();
      this.log('Overkiz session restored');
    } catch (err) {
      this.log(`Overkiz restore failed: ${err.message}`);
    }
  }

  /**
   * Get or create a CozyTouchAPI (Magellan) instance.
   */
  getCozyTouchApi({ username, password, deviceId }) {
    const key = username;
    const cached = this._cozyInstances[key];
    // Credentials are compared as well as the flag: a cached instance survives a
    // password change with the old one still in it, and re-authenticating it
    // would then fail with a password the user has already fixed.
    if (cached && cached.isAuthenticated() && cached.usesCredentials(username, password)) {
      return cached;
    }
    const api = new CozyTouchAPI({ username, password, deviceId, log: this.log.bind(this) });
    this._cozyInstances[key] = api;
    return api;
  }

  /**
   * Get or create an OverkizAPI instance.
   */
  getOverkizApi({ username, password }) {
    const key = username;
    const cached = this._overkizInstances[key];
    if (cached && cached.isAuthenticated() && cached.usesCredentials(username, password)) {
      return cached;
    }
    const api = new OverkizAPI({ username, password, log: this.log.bind(this) });
    this._overkizInstances[key] = api;
    return api;
  }

  /**
   * Discover devices from BOTH protocols (Cozytouch Magellan + Overkiz).
   * Returns a unified list with a `_protocol` tag on each device.
   */
  async discoverDevices({ username, password }) {
    const allDevices = [];
    // Which protocols could not be read at all. Failing on one of the two is
    // ordinary — many accounts exist on Cozytouch and not on Overkiz — so only
    // both failing means nothing is known about the account.
    const failures = [];

    // ── Protocol 1: Cozytouch / Magellan ────────────────────────
    try {
      const cozyApi = this.getCozyTouchApi({ username, password, deviceId: '' });
      const cozyDevices = await withFreshSession(cozyApi, async () => {
        await cozyApi.getSetup();
        return cozyApi.getDevices();
      }, (msg) => this.log(`[Cozytouch] ${msg}`));

      this.log(`[Cozytouch] Found ${cozyDevices.length} device(s):`);
      cozyDevices.forEach((dev) => {
        dev._protocol = 'cozytouch';
        // productId, not just modelId: capability IDs are per product, so it is
        // the key a per-product override block is written against (see
        // CLIMATE_CAP_IDS_BY_PRODUCT). A log without it cannot be acted on.
        this.log(`  - "${dev.name}" | deviceId=${dev.deviceId} | modelId=${dev.modelId} | productId=${dev.productId} | type=${cozyApi.getDeviceType(dev.modelId)}`);
        allDevices.push(dev);
      });
    } catch (err) {
      this.log(`[Cozytouch] Discovery failed: ${err.message}`);
      failures.push(`Cozytouch: ${err.message}`);
    }

    // ── Protocol 2: Overkiz ─────────────────────────────────────
    try {
      const overkizApi = this.getOverkizApi({ username, password });
      const overkizDevices = await withFreshSession(overkizApi, async () => {
        await overkizApi.getSetup();
        return overkizApi.getDevices();
      }, (msg) => this.log(`[Overkiz] ${msg}`));

      this.log(`[Overkiz] Found ${overkizDevices.length} device(s):`);
      overkizDevices.forEach((dev) => {
        dev._protocol = 'overkiz';
        const type = overkizApi.getDeviceType(dev);
        // controllableName is the identifier support is keyed on: uiClass alone
        // cannot tell an Alféa Pass APC circuit from a plain electric heater.
        this.log(`  - "${dev.label}" | deviceURL=${dev.deviceURL} | uiClass=${dev.uiClass} | controllableName=${dev.controllableName || '?'} | widget=${dev.widget || '?'} | type=${type}`);
        allDevices.push(dev);
      });
    } catch (err) {
      this.log(`[Overkiz] Discovery failed: ${err.message}`);
      failures.push(`Overkiz: ${err.message}`);
    }

    if (allDevices.length === 0) {
      throw this._noDiscoveryError(failures);
    }

    this.log(`Total: ${allDevices.length} device(s) across both protocols`);
    return allDevices;
  }

  /**
   * Nothing was discovered, and which of the two reasons it is matters. An
   * account that answered and holds nothing this app can use is a support
   * question; two protocols that both refused to answer say nothing about the
   * account at all. Reported as the same thing — one hardcoded, unlocalized
   * "No devices found on either Cozytouch or Overkiz protocols" — it sent a user
   * hunting for an unsupported device while the real fault was a dead session on
   * an account with thirteen devices on it.
   */
  _noDiscoveryError(failures) {
    if (failures.length < 2) {
      return new Error(this.homey.__('errors.no_protocol'));
    }
    this.error(`Neither protocol could be read: ${failures.join(' | ')}`);
    return new Error(this.homey.__('errors.discovery_failed'));
  }

  _registerFlowCards() {
    this.homey.flow.getActionCard('set_heating_mode')
      .registerRunListener(async (args) => {
        await args.device.setHeatingMode(args.mode);
      });

    this.homey.flow.getActionCard('set_hvac_mode')
      .registerRunListener(async (args) => {
        await args.device.setHvacMode(args.mode);
      });

    this.homey.flow.getActionCard('set_zone_control_hvac_mode')
      .registerRunListener(async (args) => {
        await args.device.setHvacMode(args.mode);
      });

    this.homey.flow.getActionCard('set_zone_control_zone_mode')
      .registerRunListener(async (args) => {
        await args.device.setHeatingMode(args.mode);
      });

    this.homey.flow.getActionCard('set_pass_cozytouch_level')
      .registerRunListener(async (args) => {
        await args.device.setPassLevel(args.level);
      });

    this.homey.flow.getActionCard('set_comfort_periods')
      .registerRunListener(async (args) => {
        await args.device.setComfortPeriods(args.day, args.periods);
      });

    this.homey.flow.getActionCard('set_boost')
      .registerRunListener(async (args) => {
        await args.device.setBoostMode(args.state === 'on');
      });

    this.homey.flow.getActionCard('set_away_mode')
      .registerRunListener(async (args) => {
        await args.device.setAwayMode(args.state === 'on');
      });

    this.homey.flow.getActionCard('set_away_for_days')
      .registerRunListener(async (args) => {
        await args.device.setAwayUntil({ days: args.days });
      });

    this.homey.flow.getActionCard('set_away_until')
      .registerRunListener(async (args) => {
        await args.device.setAwayUntil({ date: args.date, time: args.time });
      });

    // Fires once, when the level crosses below the threshold (not on every poll under it)
    this.homey.flow.getDeviceTriggerCard('hot_water_below')
      .registerRunListener(async (args, state) => state.previous >= args.percentage
        && state.current < args.percentage);

    this.homey.flow.getDeviceTriggerCard('showers_below')
      .registerRunListener(async (args, state) => state.previous >= args.showers
        && state.current < args.showers);

    this.homey.flow.getConditionCard('is_heating')
      .registerRunListener(async (args) => {
        return args.device.getCapabilityValue('cozytouch_heating') === true;
      });

    this.homey.flow.getConditionCard('is_boost')
      .registerRunListener(async (args) => {
        return args.device.getCapabilityValue('cozytouch_boost') === true;
      });

    this.homey.flow.getConditionCard('is_away_mode')
      .registerRunListener(async (args) => {
        return args.device.getCapabilityValue('cozytouch_away_mode') === true;
      });

    this.homey.flow.getConditionCard('is_heating_mode')
      .registerRunListener(async (args) => {
        return args.device.getCapabilityValue('cozytouch_heating_mode') === args.mode;
      });

    this.homey.flow.getConditionCard('is_heating_level')
      .registerRunListener(async (args) => {
        return args.device.getCapabilityValue('cozytouch_heating_level') === args.level;
      });

    this.homey.flow.getConditionCard('is_pass_cozytouch_level')
      .registerRunListener(async (args) => {
        return args.device.getCapabilityValue('cozytouch_pass_level') === args.level;
      });

    this.homey.flow.getConditionCard('is_zone_control_hvac_mode')
      .registerRunListener(async (args) => {
        return args.device.getCapabilityValue('cozytouch_hvac_mode') === args.mode;
      });

    this.homey.flow.getConditionCard('is_zone_control_zone_mode')
      .registerRunListener(async (args) => {
        return args.device.getCapabilityValue('cozytouch_heating_mode') === args.mode;
      });
  }

}

module.exports = CozyTouchApp;
