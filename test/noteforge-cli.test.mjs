import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { noteforgeArgs } = require('../desktop/noteforge-cli.cjs');

const base = {
  audio: '/tmp/a.wav',
  root: '/opt/noteforge-infer',
  density: 6.5,
  consensus: 8,
  device: 'auto',
  featuresDir: '/tmp/features',
  outDir: '/tmp/out',
};

test('桌面 NoteForge 纯密度不带占比时仍走 --density，auto 不传非法 device', () => {
  const args = noteforgeArgs(base);
  assert.ok(args.includes('--density'));
  assert.ok(!args.includes('--density-curve'));
  assert.ok(!args.includes('--device'));
});

test('桌面 NoteForge 带 Hold/Flick/Drag 占比时走密度曲线和风格带，Tap 不发送', () => {
  const args = noteforgeArgs({ ...base, style: { hold: .2, flick: .1, drag: .2 }, curvePath: '/tmp/curve.json', timingPath: '/tmp/timing.json' });
  assert.ok(!args.includes('--density'), 'style 路径不应再传 --density');
  assert.equal(args[args.indexOf('--density-curve') + 1], '/tmp/curve.json');
  assert.ok(args.includes('--kind-as-band'));
  assert.equal(args[args.indexOf('--hold-ratio') + 1], '0.2');
  assert.equal(args[args.indexOf('--flick-ratio') + 1], '0.1');
  assert.equal(args[args.indexOf('--drag-ratio') + 1], '0.2');
  assert.equal(args[args.indexOf('--timing-segments') + 1], '/tmp/timing.json');
  assert.ok(!args.includes('--tap-ratio'));
});
