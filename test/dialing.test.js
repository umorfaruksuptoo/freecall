import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDestination, assertDialable, toE164, COUNTRIES } from '../src/dialing.js';
import { createTrunk } from '../src/trunks.js';

const EMERGENCY = [
  '999', '112', '911', '100', '101', '102', '108', '15', '1122', '115', '119', '110', '1990', '1098', '109',
  '+880999', '+91112', '+91100', '+9199', '+92 15', '+921122', '+94119', '+94 110', '+977100',
  '+977 102', '+975112', '+960119', '+93119', '+880 0999', '+8800999', '00880999', '00 91 112', '0999', '(999)',
];
for (const n of EMERGENCY) {
  test(`blocks emergency/short code ${n}`, () => assert.equal(parseDestination(n).error, 'emergency-service'));
}

test('blocks post-dial tricks and junk', () => {
  for (const n of ['+8801712345678,999', '+8801712345678#', '*999', '+88017abc45678', '', null, '+' + '9'.repeat(30)])
    assert.equal(parseDestination(n).error, 'invalid', String(n));
});

test('accepts valid numbers in every South Asian country and normalises them', () => {
  const good = {
    '+880 1712-345678': '+8801712345678',
    '+880 01712345678': '+8801712345678',
    '+91 98765 43210': '+919876543210',
    '0091 98765 43210': '+919876543210',
    '+92 300 1234567': '+923001234567',
    '+94 71 234 5678': '+94712345678',
    '+977 984-1234567': '+9779841234567',
    '+975 17 123 456': '+97517123456',
    '+960 777 1234': '+9607771234',
    '+93 70 123 4567': '+93701234567',
  };
  for (const [raw, want] of Object.entries(good)) assert.equal(parseDestination(raw).number, want, raw);
});

test('refuses other countries unless allowed', () => {
  assert.equal(parseDestination('+14155550123').error, 'country');
  assert.equal(parseDestination('+442071234567').error, 'country');
  assert.equal(parseDestination('+919876543210', ['880']).error, 'country');
});

test('every country: no national number shorter than 7 digits ever passes', () => {
  for (const cc of Object.keys(COUNTRIES))
    for (let len = 1; len < 7; len++)
      for (const d of ['9', '1', '0']) {
        const r = parseDestination(`+${cc}${d.repeat(len)}`);
        assert.ok(r.error, `+${cc}${d.repeat(len)} must be refused`);
      }
});

test('assertDialable throws for anything not normalised or emergency', () => {
  assert.throws(() => assertDialable('+880999'));
  assert.throws(() => assertDialable('+88001712345678'));
  assert.doesNotThrow(() => assertDialable('+8801712345678'));
});

test('toE164 reads local caller IDs', () => {
  assert.equal(toE164('01712345678', '880'), '+8801712345678');
  assert.equal(toE164('+919876543210'), '+919876543210');
  assert.equal(toE164('999', '880'), null);
  assert.equal(toE164('', '880'), null);
});

test('trunks format numbers and refuse emergency numbers at the last step', () => {
  const sip = createTrunk({ TRUNK_TYPE: 'sip', TRUNK_NUMBER_FORMAT: 'idd00', TRUNK_PJSIP_ENDPOINT: 'carrier' });
  assert.equal(sip.endpoint('+8801712345678'), 'PJSIP/008801712345678@carrier');
  assert.throws(() => sip.endpoint('+880999'));
  assert.equal(createTrunk({ TRUNK_TYPE: 'quectel' }).endpoint('+8801712345678', { endpoint: 'quectel0' }), 'Quectel/quectel0/+8801712345678');
  assert.equal(createTrunk({ TRUNK_TYPE: 'mock' }).endpoint('+8801712345678'), 'Local/8801712345678@mock-callee');
  assert.throws(() => createTrunk({ TRUNK_TYPE: 'nope' }));
});
