'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CozyTouchAPI = require('../lib/CozyTouchAPI');
const OverkizAPI = require('../lib/OverkizAPI');
const { supportedWaterHeaterModes } = require('../lib/helpers/water-heater-modes');
const { waterHeaterCapIds } = require('../lib/constants/cozytouch-mappings');
const { describeDiscoveredDevices, describeOverkizAccount } = require('../lib/helpers/discovery-report');

const CozytouchHandler = require('../drivers/water_heater/handlers/cozytouch');
const OverkizHandler = require('../drivers/water_heater/handlers/overkiz');
const OverkizMblHandler = require('../drivers/water_heater/handlers/overkiz-mbl');
const OverkizPassApcHandler = require('../drivers/water_heater/handlers/overkiz-pass-apc');

const ROOT = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));

const api = new CozyTouchAPI({});

describe('Magellan model classification', () => {
  // issue #5: seen by discovery as type UNKNOWN, so it never reached pairing.
  it('classifies the Calypso connecté (1658) as a water heater', () => {
    assert.equal(api.getDeviceType(1658), 'WATER_HEATER');
  });

  it('keeps the known water heater family classified', () => {
    for (const modelId of [236, 389, 390, 1369, 1371, 1372, 1376, 1642, 1644, 1645, 1656, 1657, 1658, 1966]) {
      assert.equal(api.getDeviceType(modelId), 'WATER_HEATER', `modelId ${modelId}`);
    }
  });

  it('never puts one model in two families', () => {
    const seen = new Map();
    for (const [type, ids] of Object.entries(CozyTouchAPI.MODEL_TYPES)) {
      for (const id of ids) {
        assert.equal(seen.has(id), false, `modelId ${id} is both ${seen.get(id)} and ${type}`);
        seen.set(id, type);
      }
    }
  });

  it('reports anything else as UNKNOWN', () => {
    assert.equal(api.getDeviceType(999999), 'UNKNOWN');
  });
});

// A water heater device calls these on whatever handler its protocol resolves
// to; a missing one is a TypeError the moment the user touches the tile. The
// Magellan handler had no setBoost at all until the Calypso made it reachable.
describe('water heater handler surface', () => {
  const REQUIRED = ['setTargetTemperature', 'setMode', 'setBoost', 'setAwayMode', 'updateState'];

  for (const [name, Handler] of Object.entries({
    cozytouch: CozytouchHandler,
    overkiz: OverkizHandler,
    'overkiz-mbl': OverkizMblHandler,
    'overkiz-pass-apc': OverkizPassApcHandler,
  })) {
    it(`${name} implements every method the driver calls`, () => {
      const handler = new Handler({});
      for (const method of REQUIRED) {
        assert.equal(typeof handler[method], 'function', `${name} handler is missing ${method}()`);
      }
    });
  }
});

// issue #9: the AQUEO ACI HYB VM 150L 2200M (modelId 390) answers on none of
// the capability IDs the app used to read — its own block was read from the
// device and mapped against gduteil/cozytouch, which names this model.
describe('AQUEO ACI HYB capability profile (productId 7)', () => {
  // What the device reports, from the diagnostic dump of a real tank.
  const AQUEO_CAPS = [
    { capabilityId: 22, value: '50.00000000000000000000' },
    { capabilityId: 87, value: '4' },
    { capabilityId: 165, value: '0' },
    { capabilityId: 227, value: '0' },
    { capabilityId: 231, value: '50.00000000000000000000' },
    { capabilityId: 258, value: '150' },
    { capabilityId: 265, value: '42.71000000000000000000' },
    { capabilityId: 266, value: '49.29000000000000000000' },
    { capabilityId: 267, value: '49.6800000000000000000' },
    { capabilityId: 105301, value: '40' },
    { capabilityId: 105304, value: '65' },
  ];

  const fakeCtx = (extra = {}) => {
    const ctx = {
      writes: [],
      values: {},
      options: {},
      reads: [],
      store: { productId: 7, modelId: 390 },
      getCapabilities: async () => AQUEO_CAPS,
      getCapValue: (list, capId) => {
        ctx.reads.push(capId);
        return api.getCapabilityValue(list, capId);
      },
      setCapValue: async (capId, value) => {
        ctx.writes.push([capId, value]);
        if (extra.failWrites && extra.failWrites[capId]) throw extra.failWrites[capId];
      },
      setCapability: (name, value) => { ctx.values[name] = value; },
      setCapabilityOptions: (name, opts) => { ctx.options[name] = opts; },
      hasCapability: () => true,
      log: () => {},
    };
    return ctx;
  };

  it('resolves the product block instead of the default IDs', () => {
    const caps = waterHeaterCapIds(7);
    assert.equal(caps.HEATING_MODE, 87);
    assert.equal(caps.TARGET_TEMP, 231);
    assert.equal(caps.CURRENT_TEMP, 266);
    assert.equal(caps.AWAY_MODE, 227);
    assert.equal(caps.BOOST, 165);
    assert.equal(caps.ON_OFF, null);
  });

  it('keeps the default IDs for every other product', () => {
    const caps = waterHeaterCapIds(undefined);
    assert.equal(caps.HEATING_MODE, 1);
    assert.equal(caps.TARGET_TEMP, 2);
    assert.equal(caps.ON_OFF, 3);
    assert.deepEqual(waterHeaterCapIds(99), caps);
  });

  it('reads temperature, setpoint, mode, boost and away from the product block', async () => {
    const ctx = fakeCtx();
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.values.measure_temperature, 49.29);
    assert.equal(ctx.values.target_temperature, 50);
    assert.equal(ctx.values.cozytouch_heating_mode, 'prog');
    assert.equal(ctx.values.cozytouch_boost, false);
    assert.equal(ctx.values.cozytouch_away_mode, false);
    assert.deepEqual(ctx.options.target_temperature, { min: 40, max: 65 });
  });

  it('never looks for a capability the product does not have', async () => {
    const ctx = fakeCtx();
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.reads.includes(3), false, 'read the on/off capability');
    assert.equal(ctx.reads.includes(null), false, 'read a null capability');
  });

  it('shows away as on while an away period is only booked (2)', async () => {
    const ctx = fakeCtx();
    ctx.getCapabilities = async () => [{ capabilityId: 227, value: '2' }];
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.values.cozytouch_away_mode, true);
  });

  it('ignores a setpoint range that cannot be degrees', async () => {
    const ctx = fakeCtx();
    ctx.getCapabilities = async () => [
      { capabilityId: 105301, value: '0' },
      { capabilityId: 105304, value: '100' },
    ];
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.options.target_temperature, undefined);
  });

  it('sets the mode without touching on/off, and refuses Off', async () => {
    const ctx = fakeCtx();
    const handler = new CozytouchHandler(ctx);
    await handler.setMode('eco_plus');
    assert.deepEqual(ctx.writes, [[87, '3']]);
    await assert.rejects(() => handler.setMode('off'), /no off command/);
  });

  it('writes away mode on 227, not on the capability the API does not know', async () => {
    const ctx = fakeCtx();
    await new CozytouchHandler(ctx).setAwayMode(true);
    assert.deepEqual(ctx.writes, [[227, '1']]);
  });

  it('falls back to the mirrored setpoint when the first one is refused', async () => {
    const refused = Object.assign(new Error('API request failed: 404'), {
      statusCode: 404,
      body: '{"type":"NoCapabilityImplementationFound"}',
    });
    const ctx = fakeCtx({ failWrites: { 231: refused } });
    await new CozytouchHandler(ctx).setTargetTemperature(52);
    assert.deepEqual(ctx.writes, [[231, 52], [22, 52]]);
  });

  it('offers Manual, Eco and Program but not Off', () => {
    const modes = supportedWaterHeaterModes({ protocol: 'cozytouch', hasOnOff: false });
    assert.deepEqual(modes, ['manual', 'eco_plus', 'prog']);
  });
});

// The DHW tank of an Alfea Extensa Duo (modelId 1376, productId 47) answers on
// yet another block, distinct from both the defaults and the AQUEO one — a user
// log showed it reporting none of the IDs the app used to look for.
describe('Alfea Extensa Duo tank capability profile (productId 47)', () => {
  // What the device reports, from the diagnostic dump attached to the user log.
  const EXTENSA_CAPS = [
    { capabilityId: 22, value: '55.0000000000000000000' },
    { capabilityId: 86, value: '1' },
    { capabilityId: 87, value: '2' },
    { capabilityId: 111, value: '51.85000000000000000000' },
    { capabilityId: 165, value: '0' },
    { capabilityId: 226, value: '-' },
    { capabilityId: 231, value: '55.0000000000000000000' },
    { capabilityId: 105300, value: '65.0000000000000000000' },
    { capabilityId: 105301, value: '50' },
  ];

  const fakeCtx = (extra = {}) => {
    const ctx = {
      writes: [],
      values: {},
      options: {},
      reads: [],
      store: { productId: 47, modelId: 1376 },
      getCapabilities: async () => EXTENSA_CAPS,
      getCapValue: (list, capId) => {
        ctx.reads.push(capId);
        return api.getCapabilityValue(list, capId);
      },
      setCapValue: async (capId, value) => {
        ctx.writes.push([capId, value]);
        if (extra.failWrites && extra.failWrites[capId]) throw extra.failWrites[capId];
      },
      setCapability: (name, value) => { ctx.values[name] = value; },
      setCapabilityOptions: (name, opts) => { ctx.options[name] = opts; },
      hasCapability: () => true,
      log: () => {},
    };
    return ctx;
  };

  it('resolves the product block instead of the default IDs', () => {
    const caps = waterHeaterCapIds(47);
    assert.equal(caps.HEATING_MODE, 87);
    assert.equal(caps.TARGET_TEMP, 231);
    assert.equal(caps.TARGET_TEMP_ALT, 22);
    assert.equal(caps.ON_OFF, 86);
    assert.equal(caps.BOOST, 165);
    assert.equal(caps.CURRENT_TEMP, 111);
    assert.equal(caps.AWAY_MODE, null);
    assert.equal(caps.MIN_TEMP, 105301);
    assert.equal(caps.MAX_TEMP, 105300);
  });

  it('reads temperature, setpoint and boost from the product block', async () => {
    const ctx = fakeCtx();
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.values.measure_temperature, 51.85);
    assert.equal(ctx.values.target_temperature, 55);
    assert.equal(ctx.values.cozytouch_boost, false);
    assert.deepEqual(ctx.options.target_temperature, { min: 50, max: 65 });
  });

  // This tank reports 2 on capability 87, a value this app has no name for —
  // upstream's reference table names only 0, 3 and 4 for this model too, so it
  // cannot be named without guessing. Dropped in silence, the picker kept
  // whatever it last held and showed a mode the tank was not in for three days.
  it('says an unnamed mode out loud instead of leaving a stale one on the tile', async () => {
    const ctx = fakeCtx();
    const logs = [];
    ctx.log = (line) => logs.push(line);
    const handler = new CozytouchHandler(ctx);
    await handler.updateState();

    assert.equal('cozytouch_heating_mode' in ctx.values, false, 'guessed a name for mode 2');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Heating mode 2 on capability 87 has no name/);

    // Once per value: this runs on every poll, and a line a minute would bury
    // the log it is meant to make readable.
    await handler.updateState();
    assert.equal(logs.length, 1);
  });

  it('still names the modes it does know on this tank', async () => {
    const ctx = fakeCtx();
    ctx.getCapabilities = async () => [{ capabilityId: 86, value: '1' }, { capabilityId: 87, value: '3' }];
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.values.cozytouch_heating_mode, 'eco_plus');
  });

  it('never looks for an away capability this product does not have', async () => {
    const ctx = fakeCtx();
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.reads.includes(226), false, 'read the timestamp-based away capability');
    assert.equal('cozytouch_away_mode' in ctx.values, false);
    await assert.rejects(() => new CozytouchHandler(ctx).setAwayMode(true), /no away capability/);
  });

  it('sets the mode through the on/off and heating-mode capabilities of this product', async () => {
    const ctx = fakeCtx();
    await new CozytouchHandler(ctx).setMode('manual');
    assert.deepEqual(ctx.writes, [[86, '1'], [87, '0']]);
  });

  it('falls back to the mirrored setpoint when the first one is refused', async () => {
    const refused = Object.assign(new Error('API request failed: 404'), {
      statusCode: 404,
      body: '{"type":"NoCapabilityImplementationFound"}',
    });
    const ctx = fakeCtx({ failWrites: { 231: refused } });
    await new CozytouchHandler(ctx).setTargetTemperature(52);
    assert.deepEqual(ctx.writes, [[231, 52], [22, 52]]);
  });
});

// The Calypso connecté (modelId 1658, productId 62): a user log showed it
// reporting none of the IDs the app looked for (7, 2, 3, 1, 5, 10, 160, 161), so
// the tile stayed empty and every command was refused. Its block is the same
// family as the two above, with no top probe and no usable on/off.
describe('Calypso connecté capability profile (productId 62)', () => {
  // What the device reports, from the diagnostic dump attached to the user log.
  const CALYPSO_CAPS = [
    { capabilityId: 22, value: '50.00000000000000000000' },
    { capabilityId: 86, value: '1' },
    { capabilityId: 87, value: '0' },
    { capabilityId: 165, value: '0' },
    { capabilityId: 226, value: '[0,0]' },
    { capabilityId: 227, value: '0' },
    { capabilityId: 231, value: '50.00000000000000000000' },
    { capabilityId: 252, value: '62.0000000000000000000' },
    { capabilityId: 253, value: '50.0000000000000000000' },
    { capabilityId: 265, value: '58.30000000000000000000' },
    { capabilityId: 267, value: '55.7300000000000000000' },
    { capabilityId: 105011, value: '16133' },
    { capabilityId: 105300, value: '62.0000000000000000000' },
    { capabilityId: 105301, value: '50' },
  ];

  const fakeCtx = (extra = {}) => {
    const ctx = {
      writes: [],
      values: {},
      options: {},
      reads: [],
      store: { productId: 62, modelId: 1658 },
      getCapabilities: async () => CALYPSO_CAPS,
      getCapValue: (list, capId) => {
        ctx.reads.push(capId);
        return api.getCapabilityValue(list, capId);
      },
      setCapValue: async (capId, value) => {
        ctx.writes.push([capId, value]);
        if (extra.failWrites && extra.failWrites[capId]) throw extra.failWrites[capId];
      },
      setCapability: (name, value) => { ctx.values[name] = value; },
      setCapabilityOptions: (name, opts) => { ctx.options[name] = opts; },
      hasCapability: () => true,
      log: () => {},
    };
    return ctx;
  };

  it('resolves the product block instead of the default IDs', () => {
    const caps = waterHeaterCapIds(62);
    assert.equal(caps.HEATING_MODE, 87);
    assert.equal(caps.TARGET_TEMP, 231);
    assert.equal(caps.TARGET_TEMP_ALT, 22);
    assert.equal(caps.ON_OFF, null);
    assert.equal(caps.BOOST, 165);
    assert.equal(caps.AWAY_MODE, 227);
    assert.equal(caps.CURRENT_TEMP, 265);
    assert.equal(caps.MIN_TEMP, 253);
    assert.equal(caps.MAX_TEMP, 252);
  });

  it('maps only capabilities the device reports', () => {
    const reported = new Set(CALYPSO_CAPS.map((c) => c.capabilityId));
    for (const [name, id] of Object.entries(waterHeaterCapIds(62))) {
      if (id === null || name === 'ECO') continue;
      assert.ok(reported.has(id), `${name} reads capability ${id}, which this tank does not report`);
    }
  });

  it('reads temperature, setpoint, mode, boost and away from the product block', async () => {
    const ctx = fakeCtx();
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.values.measure_temperature, 58.3);
    assert.equal(ctx.values.target_temperature, 50);
    assert.equal(ctx.values.cozytouch_heating_mode, 'manual');
    assert.equal(ctx.values.cozytouch_boost, false);
    assert.equal(ctx.values.cozytouch_away_mode, false);
    assert.deepEqual(ctx.options.target_temperature, { min: 50, max: 62 });
  });

  it('shows away and boost when the tank reports them on', async () => {
    const ctx = fakeCtx();
    ctx.getCapabilities = async () => [
      { capabilityId: 87, value: '4' },
      { capabilityId: 165, value: '1' },
      { capabilityId: 227, value: '2' },
    ];
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.values.cozytouch_heating_mode, 'prog');
    assert.equal(ctx.values.cozytouch_boost, true);
    assert.equal(ctx.values.cozytouch_away_mode, true);
  });

  it('writes each control to the capability this product implements', async () => {
    const ctx = fakeCtx();
    const handler = new CozytouchHandler(ctx);
    await handler.setMode('eco_plus');
    await handler.setBoost(true);
    await handler.setAwayMode(true);
    await handler.setTargetTemperature(55);
    assert.deepEqual(ctx.writes, [[87, '3'], [165, '1'], [227, '1'], [231, 55]]);
  });

  it('sends the mode alone: cap 86 is never written', async () => {
    const ctx = fakeCtx();
    await new CozytouchHandler(ctx).setMode('manual');
    assert.deepEqual(ctx.writes, [[87, '0']]);
  });

  it('offers Manual, Eco and Program but not Off', () => {
    const hasOnOff = Boolean(waterHeaterCapIds(62).ON_OFF);
    assert.deepEqual(
      supportedWaterHeaterModes({ protocol: 'cozytouch', hasOnOff }),
      ['manual', 'eco_plus', 'prog'],
    );
  });

  it('refuses Off with a readable error rather than writing a capability it lacks', async () => {
    const ctx = fakeCtx();
    await assert.rejects(() => new CozytouchHandler(ctx).setMode('off'), /no off command/);
    assert.deepEqual(ctx.writes, []);
  });
});

// A Magellan tank whose on/off capability is mapped but refused by the product:
// "There is no implementation for capability Id 3 on product Id 7".
describe('Magellan water heater without an on/off capability', () => {
  const unsupported = () => Object.assign(new Error('API request failed: 404'), {
    statusCode: 404,
    body: '{"code":36002008,"message":"There is no implementation for capability Id 3 on product Id 7.","type":"NoCapabilityImplementationFound"}',
  });

  const fakeCtx = ({ caps = [], failWrites = {} } = {}) => {
    const ctx = {
      writes: [],
      values: {},
      getCapabilities: async () => caps,
      getCapValue: (list, capId) => api.getCapabilityValue(list, capId),
      setCapValue: async (capId, value) => {
        ctx.writes.push([capId, value]);
        if (failWrites[capId]) throw failWrites[capId];
      },
      setCapability: (name, value) => { ctx.values[name] = value; },
      setCapabilityOptions: () => {},
      hasCapability: () => true,
      log: () => {},
    };
    return ctx;
  };

  it('keeps the mode the tank reports instead of showing Off', async () => {
    const ctx = fakeCtx({
      caps: [{ capabilityId: 1, value: '0' }, { capabilityId: 7, value: '52.5' }],
    });
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.values.cozytouch_heating_mode, 'manual');
    assert.equal(ctx.values.measure_temperature, 52.5);
  });

  it('still shows Off when the tank does report on/off', async () => {
    const ctx = fakeCtx({
      caps: [{ capabilityId: 1, value: '0' }, { capabilityId: 3, value: '0' }],
    });
    await new CozytouchHandler(ctx).updateState();
    assert.equal(ctx.values.cozytouch_heating_mode, 'off');
  });

  it('sends the mode even when the on/off write is refused', async () => {
    const ctx = fakeCtx({ failWrites: { 3: unsupported() } });
    await new CozytouchHandler(ctx).setMode('manual');
    assert.deepEqual(ctx.writes, [[3, '1'], [1, '0']]);
    assert.equal(ctx.values.cozytouch_heating_mode, 'manual');
  });

  it('propagates a real failure on the on/off write', async () => {
    const failure = Object.assign(new Error('API request failed: 401'), {
      statusCode: 401,
      body: '{"code":"900901","message":"Invalid Credentials"}',
    });
    const ctx = fakeCtx({ failWrites: { 3: failure } });
    await assert.rejects(() => new CozytouchHandler(ctx).setMode('manual'), /401/);
    assert.deepEqual(ctx.writes, [[3, '1']]);
  });
});

describe('water heater mode picker', () => {
  const declared = manifest.capabilities.cozytouch_heating_mode.values.map((v) => v.id);

  it('only offers modes declared in the capability enum', () => {
    const shapes = [
      { protocol: 'overkiz', isMbl: false },
      { protocol: 'overkiz', isMbl: true },
      { protocol: 'cozytouch', isMbl: false },
    ];
    for (const shape of shapes) {
      for (const mode of supportedWaterHeaterModes(shape)) {
        assert.ok(declared.includes(mode), `${mode} is not a cozytouch_heating_mode value`);
      }
    }
  });
});

describe('discovery report', () => {
  it('names Magellan devices with the modelId support is keyed on', () => {
    assert.equal(
      describeDiscoveredDevices([
        { _protocol: 'cozytouch', name: 'Calypso connecté', deviceId: 27705295, modelId: 1658 },
      ]),
      'Calypso connecté (modelId 1658)',
    );
  });

  it('names Overkiz devices with their controllableName', () => {
    assert.equal(
      describeDiscoveredDevices([
        {
          _protocol: 'overkiz',
          label: 'Chauffe-eau',
          controllableName: 'io:AtlanticDomesticHotWaterProductionMBLComponent',
        },
      ]),
      'Chauffe-eau (io:AtlanticDomesticHotWaterProductionMBLComponent)',
    );
  });

  it('truncates long lists and stays empty when there is nothing to report', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      _protocol: 'cozytouch', name: `Device ${i}`, modelId: 100 + i,
    }));
    assert.equal(describeDiscoveredDevices(many, 2), 'Device 0 (modelId 100), Device 1 (modelId 101), +3');
    assert.equal(describeDiscoveredDevices([]), '');
    assert.equal(describeDiscoveredDevices(undefined), '');
  });
});

describe('Overkiz account report', () => {
  const typeOf = (dev) => new OverkizAPI({ log: () => {} }).getDeviceType(dev);

  // An Extensa Duo owner's Test Connection reported twelve Overkiz devices as
  // twelve rows of label + uiClass, which cannot be mapped: uiClass HeatingSystem
  // covers both a Pass APC zone and a plain electrical heater.
  it('names each device with the controllableName support is keyed on', () => {
    const report = describeOverkizAccount([
      {
        label: 'Zone 1',
        deviceURL: 'io://1234-5678-9012/8912345',
        uiClass: 'HeatingSystem',
        controllableName: 'io:AtlanticPassAPCHeatingZoneComponent',
        widget: 'AtlanticPassAPCHeatingZone',
        states: [
          { name: 'core:TargetTemperatureState', value: 20.5 },
          { name: 'core:OnOffState', value: 'on' },
        ],
      },
    ], typeOf, '1.4.11');

    assert.match(report, /^Overkiz — 1 device\(s\) — app 1\.4\.11$/m);
    assert.match(report, /Zone 1 \| io:AtlanticPassAPCHeatingZoneComponent \| uiClass HeatingSystem \| widget AtlanticPassAPCHeatingZone \| type HEATER/);
    assert.match(report, /io:\/\/1234-5678-9012\/8912345/);
    assert.match(report, /core:TargetTemperatureState=20\.5, core:OnOffState=on/);
  });

  it('says so rather than going quiet when a device names nothing', () => {
    const report = describeOverkizAccount([{ uiClass: 'HeatingSystem' }], typeOf);
    assert.match(report, /\(unnamed\) \| \(no controllableName\) \| uiClass HeatingSystem \| widget \?/);
    assert.match(report, /\(no deviceURL\)/);
    assert.match(report, /\(no states\)/);
  });

  it('caps a long state list and flattens the values that are objects', () => {
    const states = Array.from({ length: 45 }, (_, i) => ({ name: `core:State${i}`, value: i }));
    states[0] = { name: 'core:Schedule', value: { monday: ['06:00', '22:00'] } };
    const report = describeOverkizAccount([{ label: 'Busy', states }], typeOf);

    assert.match(report, /core:Schedule=\{"monday":\["06:00","22:00"\]\}/);
    assert.match(report, /\+5$/m);
    assert.equal(report.includes('core:State40='), false, 'printed past the cap');
  });

  it('reports an empty account and survives a missing list', () => {
    assert.equal(describeOverkizAccount([], typeOf), 'Overkiz — 0 device(s)');
    assert.equal(describeOverkizAccount(undefined, typeOf), 'Overkiz — 0 device(s)');
  });
});

describe('Magellan hot water and energy tiles', () => {
  function run(values) {
    const added = [];
    const set = {};
    const handler = new CozytouchHandler({
      store: { productId: 62 },
      log() {},
      getCapabilities: async () => values,
      getCapValue: (caps, id) => (id in caps ? caps[id] : null),
      setCapability: (n, v) => { set[n] = v; },
      setCapabilityOptions() {},
      ensureCapability: async (n) => { added.push(n); return true; },
    });
    return handler.updateState().then(() => ({ added, set }));
  }

  it('adds hot water and energy tiles only when the tank reports them', async () => {
    const { added, set } = await run({ 7: '50', 271: '65', 59: '12500' });
    assert.equal(set.cozytouch_hot_water, 65);
    assert.equal(set.meter_power, 12.5);
    assert.deepEqual(added, ['cozytouch_hot_water', 'meter_power']);
  });

  it('adds nothing for a tank that reports neither', async () => {
    const { added } = await run({});
    assert.deepEqual(added, []);
  });
});

describe('MBL date dict (setDateTime / absence dates)', () => {
  const { nowDateDict, oneYearLater } = OverkizMblHandler;

  it('counts Sunday as 6, not 7 (Lua driver rejects 7)', () => {
    // Sunday 6 December 2026, 14:48:54 UTC = 15:48:54 in Paris
    assert.deepEqual(nowDateDict(new Date('2026-12-06T14:48:54Z'), 'Europe/Paris'), {
      year: 2026, month: 12, day: 6, hour: 15, minute: 48, second: 54, weekday: 6,
    });
  });

  it('counts Monday as 0 and every day stays in 0..6', () => {
    for (let i = 0; i < 7; i++) {
      assert.equal(nowDateDict(new Date(Date.UTC(2026, 11, 7 + i, 12)), 'Europe/Paris').weekday, i);
    }
  });

  it('uses the local date across midnight', () => {
    const d = nowDateDict(new Date('2026-12-06T23:30:00Z'), 'Europe/Paris');
    assert.deepEqual([d.day, d.hour, d.weekday], [7, 0, 0]);
  });

  it('end date one year later stays valid on 29 February', () => {
    const end = oneYearLater({ year: 2028, month: 2, day: 29, hour: 8, minute: 0, second: 0, weekday: 1 });
    assert.deepEqual([end.year, end.day, end.weekday], [2029, 28, 2]);
  });
});

describe('MBL readings', () => {
  const URL = 'modbuslink://1234-5678-9012/1#1';
  const COUNTER = 'modbuslink://1234-5678-9012/1#2';
  // From a real Thermor Malicio in away mode
  const TANK = [
    { name: 'core:NumberOfShowerRemainingState', value: 4 },
    { name: 'core:RemainingHotWaterState', value: 77 },
    { name: 'core:HeatingStatusState', value: 'off' },
    { name: 'modbuslink:DHWAbsenceModeState', value: 'prog' },
  ];

  const read = async (states, devices) => {
    const set = {};
    const handler = new OverkizMblHandler({
      deviceURL: URL,
      log: () => {},
      getDeviceState: async () => states,
      ensureCapability: async () => true,
      setCapability: (name, value) => { set[name] = value; },
      api: {
        getDevices: async () => devices,
        getDeviceState: async (url) => {
          assert.equal(url, COUNTER);
          return [{ name: 'core:ElectricEnergyConsumptionState', value: 1001292 }];
        },
      },
    });
    await handler.updateState();
    return set;
  };

  const SENSOR = {
    deviceURL: COUNTER,
    widget: 'CumulativeElectricPowerConsumptionSensor',
    uiClass: 'ElectricitySensor',
    controllableName: 'modbuslink:DHWCumulatedElectricalEnergyConsumptionMBLSystemDeviceSensor',
  };

  it('shows the readings, also in away mode', async () => {
    const set = await read(TANK, [SENSOR]);
    assert.equal(set.cozytouch_showers_remaining, 4);
    assert.equal(set.cozytouch_hot_water_volume, 77);
    assert.equal(set.cozytouch_heating, false);
    assert.equal(set.meter_power, 1001.292);
    assert.equal(set.cozytouch_away_mode, true);
  });

  it('reads both spellings of a running heating element', async () => {
    for (const value of ['on', 'heating', 'Heating']) {
      const set = await read([{ name: 'core:HeatingStatusState', value }], []);
      assert.equal(set.cozytouch_heating, true, value);
    }
  });

  it('adds nothing a tank does not report', async () => {
    const set = await read([], []);
    for (const name of ['cozytouch_showers_remaining', 'cozytouch_hot_water_volume', 'cozytouch_heating', 'meter_power']) {
      assert.equal(name in set, false, name);
    }
  });
});
