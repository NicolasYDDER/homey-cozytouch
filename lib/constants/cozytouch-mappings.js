'use strict';

// ── CozyTouch (Magellan) Capability IDs per device type ──────────

const HEATER_CAP_IDS = {
  HEATING_MODE: 1,
  TARGET_TEMP: 2,
  ON_OFF: 3,
  CURRENT_TEMP: 7,
  MIN_TEMP: 160,
  MAX_TEMP: 161,
};

const WATER_HEATER_CAP_IDS = {
  HEATING_MODE: 1,
  TARGET_TEMP: 2,
  ON_OFF: 3,
  BOOST: 5,
  ECO: 6,
  CURRENT_TEMP: 7,
  AWAY_MODE: 10,
  MIN_TEMP: 160,
  MAX_TEMP: 161,
};

// Read on every tank, whatever its product: a tile is only added once the tank
// answers one, so a product without them never gets an empty tile.
const WATER_HEATER_OPTIONAL_CAP_IDS = {
  HOT_WATER_AVAILABLE: 271, // percentage of hot water left
  // Cumulative energy in Wh, first one the tank reports wins
  // (59 power_consumption, 46 total, 45 DHW, 44 central heating).
  ENERGY: [59, 46, 45, 44],
};

/**
 * Capability IDs are per *product*, not per model family. The AQUEO ACI HYB
 * (productId 7 — modelId 389 «VS 300L 3000M» and 390 «VM 150L 2200M») answers
 * on a newer block entirely: none of the IDs above exist on it, which is why
 * such a tank showed no value and refused every command (issue #9).
 *
 * `null` means the product has no such capability: this tank has no on/off at
 * all (it is always on, its mode is what drives it), and away mode is a switch
 * on 227 — capability 10 does not exist in the API for any product.
 *
 * Mapped from the capability list the device reports, against the table of the
 * Home Assistant integration this app already credits
 * (gduteil/cozytouch — `capability.py`, `model.py`), which names modelId 390.
 */
const WATER_HEATER_CAP_IDS_BY_PRODUCT = {
  7: {
    HEATING_MODE: 87, // select, same values as cap 1: 0=manual, 3=eco+, 4=prog
    TARGET_TEMP: 231,
    TARGET_TEMP_ALT: 22, // target_temperature_dhw, mirrors 231 on this tank
    ON_OFF: null,
    BOOST: 165,
    ECO: null,
    CURRENT_TEMP: 266, // tank top temperature (264 bottom, 265 middle, 267 average)
    AWAY_MODE: 227, // 0=off, 1=on, 2=booked but not started
    MIN_TEMP: 105301,
    MAX_TEMP: 105304,
  },
  // productId 47 — the DHW tank of an Alfea Extensa Duo (modelId 1376, "Calypso
  // Split" in the reference table), reported over the Cozytouch/Magellan API
  // alongside its Overkiz-driven heat pump. Same idea as the AQUEO block above,
  // different product: none of the generic default IDs exist on it either.
  47: {
    HEATING_MODE: 87,
    TARGET_TEMP: 231,
    TARGET_TEMP_ALT: 22, // target_temperature_dhw, mirrors 231 on this tank
    ON_OFF: 86, // domestic_hot_water switch
    BOOST: 165,
    ECO: null,
    CURRENT_TEMP: 111, // dhw_temperature
    // Away mode here (226) is a start/stop timestamp pair, not a boolean
    // switch — writing '1'/'0' to it would be wrong, so it stays unmapped.
    AWAY_MODE: null,
    MIN_TEMP: 105301,
    MAX_TEMP: 105300,
  },
  // productId 62 — Calypso connecté (modelId 1658), and the other models the
  // vendor catalogue files under that product. Same block as the two above, but
  // a product of its own: the defaults did not exist on it either (reported
  // 2026-09-22, nothing read and every command refused).
  //
  // Setpoint bounds are 253/252 (the Cozytouch app's own min/max user target);
  // 105301/105300 hold the same 50/62 on this tank. Cap 86 is reported but left
  // unmapped: `supported_dhw_modes` (105011 = 16133) has no on_off bit, so Off
  // would only be a command the tank refuses — and, mapped, 86 would be written
  // before every mode change.
  62: {
    HEATING_MODE: 87,
    TARGET_TEMP: 231,
    TARGET_TEMP_ALT: 22, // target_temperature_dhw, mirrors 231 on this tank
    ON_OFF: null,
    BOOST: 165,
    // boost_total_time, the number of days the Cozytouch app asks for when it
    // starts a hot water boost. Written before the boost switch: without it the
    // tank accepts the switch and never boosts (issue #40).
    BOOST_DURATION: 232,
    ECO: null,
    // No top probe (266) on this tank: the middle one is the hottest it has,
    // closest to what comes out of the tap. 267 is the tank average.
    CURRENT_TEMP: 265,
    AWAY_MODE: 227, // 0=off, 1=on, 2=booked but not started; times in 226
    MIN_TEMP: 253,
    MAX_TEMP: 252,
  },
};

/**
 * Capability IDs for a Magellan tank, specialized for its product when known.
 * @param {number|string} [productId] - `productId` from the device store
 */
function waterHeaterCapIds(productId) {
  const override = WATER_HEATER_CAP_IDS_BY_PRODUCT[productId];
  return override ? { ...WATER_HEATER_CAP_IDS, ...override } : { ...WATER_HEATER_CAP_IDS };
}

// Towel racks use HVAC mode (cap 7): 0=off, 4=heat.
// Preset is controlled via PROG_MODE (cap 184): 0=manual, 1=prog.
const TOWEL_RACK_CAP_IDS = {
  HVAC_MODE: 7,
  TARGET_TEMP: 40,
  CURRENT_TEMP: 117,
  MODE_STATUS: 164,
  BOOST: 165,
  ECO_TEMP: 172,
  PROG_MODE: 184,
  MIN_TEMP: 160,
  MAX_TEMP: 161,
};

const CLIMATE_CAP_IDS = {
  HVAC_MODE: 1,
  TARGET_TEMP_HEAT: 2,
  ON_OFF: 3,
  FAN_MODE: 4,
  CURRENT_TEMP: 7,
  TARGET_TEMP_COOL: 8,
  SWING_MODE: 9,
  MIN_TEMP_HEAT: 160,
  MAX_TEMP_HEAT: 161,
  MIN_TEMP_COOL: 162,
  MAX_TEMP_COOL: 163,
};

/**
 * Same per-product story as WATER_HEATER_CAP_IDS_BY_PRODUCT.
 *
 * These are not air conditioners. They are the heating *zones* of an Alféa
 * Excellia / Extensa heat pump — ROOM_0, ROOM_1, … — which land on this driver
 * because modelIds 557/558 sit in the range MODEL_TYPES calls AC. They answer
 * on the same block as a towel rack, not on the AC one: none of 1, 2, 4, 8, 9
 * exist on them, and **capability 7 carries the mode** (0=off, 4=heat) rather
 * than a temperature — read as CURRENT_TEMP it reported the mode enum as °C, so
 * a room at 21.97 °C showed up as 4 °C (ROOM_0), and a zone in heat mode showed
 * a flat 4 °C (ROOM_1).
 *
 * The room temperature is z-indexed per zone: 117 on ROOM_0, 118 on ROOM_1
 * (`thermostat_temperature_z1` / `_z2` upstream). It is reported only when a
 * room probe is actually installed — a weather-compensated installation with no
 * probe sends neither, which reads as an empty tile rather than a wrong value.
 *
 * `null` means the product has no such capability, so no tile is offered for it
 * (see the drivers' `_mapCozyTouchDevice`). A water-borne heating zone has
 * neither a fan nor a louvre: leaving those on the AC defaults gave every zone
 * an inert fan-speed and swing picker, and touching one answered «There is no
 * implementation for capability Id 9 on product Id 27». The devices confirm it
 * themselves — 100022 `supported_system_operating_modes` reads 29, a bitmask
 * with neither the fan (128) nor the dry (256) bit set.
 *
 * ROOM_2…ROOM_4 get the same block minus the temperature. Their productIds come
 * from the vendor's own model catalogue (the `PRODUCT_ID_RUNS` sweep upstream in
 * mathieuletyrant/cozytouch-hacs), so the mode and setpoint no longer have to be
 * guessed; the room probe does, and is left unmapped. 117/118 are
 * `thermostat_temperature_z1`/`_z2` and the series stops there — 119 is the
 * outside probe, not zone 3 — so there is no third ID to map. An unmapped
 * CURRENT_TEMP reads as an empty tile, where the AC default (7) would have
 * reported the mode enum as a temperature: the 1.4.8 bug, on a 3-zone house.
 */
const CLIMATE_CAP_IDS_BY_PRODUCT = {
  // productId 4 — Atlantic Loria 6-8 Duo R32 (modelId 420, issue #51). The main
  // unit answers on the same block as a heating zone: cap 7 is the mode (0=off,
  // 4=heat), 40 the setpoint, 117 the room temperature — not the AC defaults,
  // which would have shown the mode enum as °C. No fan, no louvre.
  4: {
    HVAC_MODE: 7,
    TARGET_TEMP_HEAT: 40,
    TARGET_TEMP_COOL: 177,
    CURRENT_TEMP: 117,
    FAN_MODE: null,
    SWING_MODE: null,
  },
  // ROOM_0, modelId 557
  26: {
    HVAC_MODE: 7,
    TARGET_TEMP_HEAT: 40,
    TARGET_TEMP_COOL: 177,
    CURRENT_TEMP: 117,
    FAN_MODE: null,
    SWING_MODE: null,
  },
  // ROOM_1, modelId 558 — same block, zone 2's temperature. A 2026 Extensa S Duo
  // reports its only room probe as 117 *on ROOM_1* (ROOM_0 sends none), so 117
  // is the fallback when 118 is absent. Each zone's payload is its own, so this
  // never reads a neighbour's probe.
  27: {
    HVAC_MODE: 7,
    TARGET_TEMP_HEAT: 40,
    TARGET_TEMP_COOL: 177,
    CURRENT_TEMP: 118,
    CURRENT_TEMP_FALLBACK: 117,
    FAN_MODE: null,
    SWING_MODE: null,
  },
  // ROOM_2, modelId 559
  28: {
    HVAC_MODE: 7,
    TARGET_TEMP_HEAT: 40,
    TARGET_TEMP_COOL: 177,
    CURRENT_TEMP: null,
    FAN_MODE: null,
    SWING_MODE: null,
  },
  // ROOM_3, modelId 560
  29: {
    HVAC_MODE: 7,
    TARGET_TEMP_HEAT: 40,
    TARGET_TEMP_COOL: 177,
    CURRENT_TEMP: null,
    FAN_MODE: null,
    SWING_MODE: null,
  },
  // ROOM_4, modelId 561
  30: {
    HVAC_MODE: 7,
    TARGET_TEMP_HEAT: 40,
    TARGET_TEMP_COOL: 177,
    CURRENT_TEMP: null,
    FAN_MODE: null,
    SWING_MODE: null,
  },
};

/**
 * Capability IDs for a Magellan climate device, specialized for its product.
 * @param {number|string} [productId] - `productId` from the device store
 */
function climateCapIds(productId) {
  const override = CLIMATE_CAP_IDS_BY_PRODUCT[productId];
  return override ? { ...CLIMATE_CAP_IDS, ...override } : { ...CLIMATE_CAP_IDS };
}

// ── Heating mode maps (heater + water_heater share these) ────────
// off is handled via separate ON_OFF capability, not via HEATING_MODE.

const HEATER_MODE_TO_API = { off: null, manual: '0', eco_plus: '3', prog: '4' };
const API_TO_HEATER_MODE = { 0: 'manual', 3: 'eco_plus', 4: 'prog' };

// ── Towel rack HVAC mode maps ───────────────────────────────────
// Cap 7 (HVAC mode): 0=off, 4=heat. Cap 184 (preset): 0=manual, 1=prog.
// Cap 164 (read-only status): 0=off, 1=manual, 2=prog.

const TOWEL_RACK_HVAC_TO_API = { off: '0', heat: '4' };
const API_TO_TOWEL_RACK_MODE = { 0: 'off', 1: 'manual', 2: 'prog' };

// ── Climate fan/swing maps ───────────────────────────────────────

const FAN_MODE_TO_API = { auto: '0', low: '1', medium: '2', high: '3' };
const API_TO_FAN_MODE = { 0: 'auto', 1: 'low', 2: 'medium', 3: 'high' };

const SWING_MODE_TO_API = { up: '0', middle_up: '1', middle_down: '2', down: '3' };
const API_TO_SWING_MODE = { 0: 'up', 1: 'middle_up', 2: 'middle_down', 3: 'down' };

module.exports = {
  HEATER_CAP_IDS,
  WATER_HEATER_CAP_IDS,
  WATER_HEATER_CAP_IDS_BY_PRODUCT,
  WATER_HEATER_OPTIONAL_CAP_IDS,
  waterHeaterCapIds,
  TOWEL_RACK_CAP_IDS,
  CLIMATE_CAP_IDS,
  CLIMATE_CAP_IDS_BY_PRODUCT,
  climateCapIds,
  HEATER_MODE_TO_API,
  API_TO_HEATER_MODE,
  TOWEL_RACK_HVAC_TO_API,
  API_TO_TOWEL_RACK_MODE,
  FAN_MODE_TO_API,
  API_TO_FAN_MODE,
  SWING_MODE_TO_API,
  API_TO_SWING_MODE,
};
