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
