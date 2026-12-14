'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// device.js pulls in the Homey SDK through CozyTouchDevice; stub it.
const origLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { Device: class {}, Driver: class {} };
  return origLoad.call(this, request, ...rest);
};
const { isTowelDryerEndpoint } = require('../drivers/towel_rack/device');
Module._load = origLoad;

describe('towel rack endpoint detection', () => {
  it('treats an IC3 towel dryer filed as HeatingSystem as a towel dryer', () => {
    assert.equal(isTowelDryerEndpoint({
      uiClass: 'HeatingSystem',
      controllableName: 'io:AtlanticElectricalTowelDryer_IC3_IOComponent',
    }), true);
  });

  it('recognises a towel dryer from its commands', () => {
    assert.equal(isTowelDryerEndpoint({
      uiClass: 'HeatingSystem',
      overkizCommands: ['setTowelDryerOperatingMode'],
    }), true);
  });

  it('keeps a Serenis-style heating system on the heater commands', () => {
    assert.equal(isTowelDryerEndpoint({
      uiClass: 'HeatingSystem',
      controllableName: 'io:AtlanticElectricalHeaterWithAdjustableTemperatureSetpointIOComponent',
      overkizCommands: ['setHeatingOnOffState'],
    }), false);
  });
});

describe('Serenis-style heater energy', () => {
  const HeaterOverkizHandler = require('../drivers/heater/handlers/overkiz');
  const STACK = 'io://1234-1234-9591/22222222';
  const DEVICES = [
    { deviceURL: `${STACK}#1`, controllableName: 'io:AtlanticElectricalHeaterIOComponent' },
    {
      deviceURL: `${STACK}#5`,
      controllableName: 'io:CumulatedElectricalEnergyConsumptionIOSystemDeviceSensor',
      widget: 'CumulativeElectricPowerConsumptionSensor',
    },
  ];

  function setup({ devices = DEVICES } = {}) {
    const capabilities = new Map();
    const added = [];
    const ctx = {
      deviceURL: `${STACK}#1`,
      log: () => {},
      setCapability: (name, value) => capabilities.set(name, value),
      setCapabilityOptions: () => {},
      ensureCapability: async (name) => { added.push(name); return true; },
      getDeviceState: async () => [{ name: 'core:OnOffState', value: 'on' }],
      api: {
        getDevices: async () => devices,
        getDeviceState: async () => [{ name: 'core:ElectricEnergyConsumptionState', value: 12500 }],
      },
    };
    return { handler: new HeaterOverkizHandler(ctx), capabilities, added };
  }

  it('reports the counter in kWh', async () => {
    const { handler, capabilities } = setup();
    await handler.updateState();
    assert.equal(capabilities.get('meter_power'), 12.5);
  });

  it('adds no energy tile when the stack has no counter', async () => {
    const { handler, capabilities, added } = setup({ devices: DEVICES.slice(0, 1) });
    await handler.updateState();
    assert.equal(capabilities.has('meter_power'), false);
    assert.deepEqual(added, []);
  });
});
