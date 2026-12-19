'use strict';

// Run with: node --test tools/gpt-phase2.test.js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = ['01-data.js', '02-sim.js', '03-bot.js']
  .map(name => fs.readFileSync(path.join(__dirname, '..', 'src', name), 'utf8')).join('\n');
const { Game, Bot, UNIT, SKILL, SPEC, T, TPS, DT } = vm.runInNewContext(
  source + '\n;({ Game, Bot, UNIT, SKILL, SPEC, T, TPS, DT });', {},
  { filename: 'gpt-phase2-simulation.js' }
);
const X = 900, Y = 900;

function stage(factions = ['gpt', 'cla']) {
  const g = new Game({ players: factions.map(f => ({ f, ai: false })), seed: 719, observer: true });
  g.units = [];
  g.res = [];
  g.by = new Map(g.blds.map(b => [b.id, b]));
  g.blocked.fill(0);
  g.fields.clear();
  g.p.forEach(p => { p.supUsed = 0; });
  return g;
}
function unit(g, key, pid = 0, x = X, y = Y) {
  const u = g.spawnUnit(g.p[pid], key, null, x, y);
  g.p[pid].supUsed += u.def.sup;
  return u;
}
function close(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `${label}: ${actual} != ${expected}`);
}
function cast(g, u) { g.rehash(); g.cmdSkill([u]); }
function update(g, u, ticks = 1) {
  for (let i = 0; i < ticks; i++) { g.tick++; g.rehash(); g.updUnit(u); }
}
function finishResearch(g, b) {
  const limit = Math.ceil(b.q[0].dur * TPS) + 2;
  for (let i = 0; b.q.length && i < limit; i++) { g.tick++; g.updBld(b); }
  assert.equal(b.q.length, 0, 'the actual research queue completed');
}
function research(g, key, b) {
  const i = SPEC.gpt.findIndex(r => r.k === key);
  assert.ok(i >= 0, `${key} exists in SPEC.gpt`);
  const r = SPEC.gpt[i];
  b ||= g.makeBld(g.p[0], 'gpt_' + (r.at || 'tech'), 4 + i * 6, 4, true);
  g.p[0].c = g.p[0].d = 10000;
  assert.equal(g.research(b, 's' + i), 'ok');
  assert.equal(g.p[0].c, 10000 - r.c);
  assert.equal(g.p[0].d, 10000 - r.d);
  finishResearch(g, b);
  assert.equal(g.p[0].spec[key], 1);
  return b;
}
function completeTransition(g, tf) {
  assert.ok(tf.gptAnchorEnd > g.tick);
  g.tick = tf.gptAnchorEnd;
  g.rehash();
  g.updUnit(tf);
  assert.equal(tf.gptAnchorEnd, 0);
}
function botSkills(g, army, state = 'attack') {
  const bot = new Bot(g, 0, 'normal');
  bot.state = state;
  bot.ctx = { p: g.p[0], army, us: g.units.filter(u => u.p === 0), bs: g.blds.filter(b => b.p === 0) };
  g.rehash();
  bot.skills();
  return bot;
}

test('caster energy starts finite, regenerates by simulation steps, and caps without touching other units', () => {
  const g = stage(), healer = unit(g, 'gpt_heal'), guard = unit(g, 'gpt_guard');
  const base = UNIT.gpt_heal.energy;
  assert.equal(healer.energy, base.start);
  assert.equal(g.gptEnergyMax(healer), base.max);
  assert.equal(guard.energy, undefined);
  healer.energy = 0;
  update(g, healer, TPS);
  close(healer.energy, base.regen, 'one second of base regeneration');
  healer.energy = base.max - base.regen * DT / 2;
  update(g, healer);
  close(healer.energy, base.max, 'maximum energy cap');
  assert.equal(guard.energy, undefined);
});

test('recharge requires its exact energy cost and spends once only after a valid restoration', () => {
  const g = stage(), healer = unit(g, 'gpt_heal'), target = unit(g, 'gpt_guard');
  const s = SKILL.gpt_recharge;
  target.sh = 0;
  healer.energy = s.energy - 0.01;
  cast(g, healer);
  assert.equal(target.sh, 0);
  assert.equal(healer.skillCd, 0);
  close(healer.energy, s.energy - 0.01, 'failed cast preserves energy');
  healer.energy = s.energy;
  cast(g, healer);
  close(target.sh, Math.min(target.def.sh, s.amt), 'restored shield');
  assert.equal(healer.energy, 0);
  assert.equal(healer.skillCd, s.cd);
  cast(g, healer);
  assert.equal(healer.energy, 0, 'cooldown cannot consume energy twice');
});

test('full shields and recipient lock do not spend caster energy or start cooldown', () => {
  const g = stage(), healer = unit(g, 'gpt_heal'), target = unit(g, 'gpt_guard');
  const before = healer.energy, s = SKILL.gpt_recharge;
  cast(g, healer);
  assert.equal(healer.energy, before);
  assert.equal(healer.skillCd, 0);
  target.sh = 0;
  target.gptRechargeUntil = g.tick + s.lock * TPS;
  cast(g, healer);
  assert.equal(healer.energy, before);
  assert.equal(healer.skillCd, 0);
  assert.equal(target.sh, 0);
});

test('reservoir research completes through the queue and upgrades already living casters', () => {
  const g = stage(), healer = unit(g, 'gpt_heal');
  const base = UNIT.gpt_heal.energy, before = healer.energy;
  const b = research(g, 'gpt_reservoir');
  assert.equal(g.gptEnergyMax(healer), 150);
  assert.equal(healer.energy, before, 'research does not refill existing energy');
  healer.energy = 0;
  update(g, healer, TPS);
  close(healer.energy, 1.2, 'upgraded regeneration applies to the existing caster');
  healer.energy = 150 - DT / 2;
  update(g, healer);
  assert.equal(healer.energy, 150);
  const fresh = unit(g, 'gpt_heal', 0, X + 100);
  assert.equal(fresh.energy, base.start, 'new casters retain finite starting energy');
  assert.equal(g.gptEnergyMax(fresh), 150);
  const i = SPEC.gpt.findIndex(r => r.k === 'gpt_reservoir');
  assert.equal(g.research(b, 's' + i), 'no', 'completed research cannot be bought twice');
});

test('lattice research changes the shield delay and rate only for GPT combat units', () => {
  const g = stage(), upgraded = unit(g, 'gpt_guard'), worker = unit(g, 'gpt_w');
  upgraded.sh = worker.sh = 0;
  research(g, 'gpt_lattice');
  upgraded.lastHit = worker.lastHit = g.tick;
  g.tick += 4 * TPS;
  g.rehash();
  g.updUnit(upgraded);
  g.updUnit(worker);
  assert.equal(upgraded.sh, 0, 'the four-second boundary is not past the delay');
  assert.equal(worker.sh, 0);
  g.tick++;
  g.updUnit(upgraded);
  g.updUnit(worker);
  close(upgraded.sh, 6 * DT, 'upgraded combat shield rate');
  assert.equal(worker.sh, 0, 'workers keep the ordinary six-second delay');
  g.tick = worker.lastHit + 6 * TPS + 1;
  g.updUnit(worker);
  close(worker.sh, 4 * DT, 'worker shield rate stays ordinary');
  upgraded.sh = upgraded.def.sh - 0.01;
  g.updUnit(upgraded);
  assert.equal(upgraded.sh, upgraded.def.sh, 'combat shield cap');

  const plain = stage(), unresearched = unit(plain, 'gpt_guard');
  unresearched.sh = 0;
  unresearched.lastHit = 0;
  plain.tick = 4 * TPS + 1;
  plain.updUnit(unresearched);
  assert.equal(unresearched.sh, 0, 'unresearched combat units retain the original delay');
});

test('caster permanently detects hidden units even with full shields and zero energy', () => {
  const g = stage(['gpt', 'gem']);
  g.blds = [];
  const healer = unit(g, 'gpt_heal'), radius = healer.def.detect * T;
  const edge = unit(g, 'gem_drone', 1, X + radius);
  const outside = unit(g, 'gem_drone', 1, X + radius + 0.01);
  healer.energy = 0;
  edge.hid = outside.hid = true;
  g.updDetect();
  assert.equal(g.detR(healer), healer.def.detect);
  assert.equal(edge.det, 1 << healer.p);
  assert.equal(outside.det, 0);
  assert.equal(healer.gptRechargeUntil || 0, 0, 'this detection needs no recharge cast');
});

test('siege mode stays research locked until the correct building completes its upgrade', () => {
  const g = stage(), tf = unit(g, 'gpt_tf'), s = SKILL.gpt_anchor;
  cast(g, tf);
  assert.equal(tf.gptAnchorEnd || 0, 0);
  assert.equal(tf.skillCd, 0);
  const i = SPEC.gpt.findIndex(r => r.k === s.spec);
  const wrong = g.makeBld(g.p[0], 'gpt_tech', 3, 3, true);
  g.p[0].c = g.p[0].d = 10000;
  assert.equal(g.research(wrong, 's' + i), 'no', 'the tech building cannot unlock advanced siege');
  research(g, s.spec);
  cast(g, tf);
  assert.equal(tf.gptAnchorEnd, g.tick + Math.round(s.transition * TPS));
  assert.equal(tf.gptAnchorTo, true);
  assert.equal(tf.skillCd, s.cd);
});

test('siege transition ends on its exact tick, cannot be toggled midway, and releases to idle', () => {
  const g = stage(), tf = unit(g, 'gpt_tf'), s = SKILL.gpt_anchor;
  g.p[0].spec[s.spec] = 1;
  tf.oq = [{ t: 'move', x: X + 100, y: Y }];
  cast(g, tf);
  assert.equal(tf.oq, null, 'old queued movement is discarded');
  const end = tf.gptAnchorEnd;
  tf.skillCd = 0;
  cast(g, tf);
  assert.equal(tf.gptAnchorEnd, end, 'forced ready cooldown cannot interrupt a transition');
  g.tick = end - 1;
  g.updUnit(tf);
  assert.ok(!tf.gptAnchored);
  assert.equal(tf.gptAnchorEnd, end);
  g.tick = end;
  g.updUnit(tf);
  assert.equal(tf.gptAnchored, true);
  assert.equal(tf.gptAnchorEnd, 0);
  assert.equal(tf.o.t, 'hold');
  tf.skillCd = 0;
  cast(g, tf);
  assert.equal(tf.gptAnchorTo, false);
  completeTransition(g, tf);
  assert.equal(tf.gptAnchored, false);
  assert.equal(tf.o, null, 'unpacking allows the next army movement order');
  assert.equal(g.rngOf(tf), tf.def.rng);
});

test('anchored or transforming units reject movement, patrol, and direct steering without drift', () => {
  for (const mode of ['transition', 'anchored']) {
    const g = stage(), tf = unit(g, 'gpt_tf'), s = SKILL.gpt_anchor;
    g.p[0].spec[s.spec] = 1;
    cast(g, tf);
    if (mode === 'anchored') completeTransition(g, tf);
    const pos = [tf.x, tf.y];
    g.cmdMove([tf], X + 100, Y, false);
    assert.equal(tf.o.t, 'hold', mode + ' move');
    g.cmdMove([tf], X + 100, Y, true, true);
    assert.equal(tf.oq, null, mode + ' queued attack move');
    g.cmdPatrol([tf], X + 100, Y);
    assert.equal(tf.o.t, 'hold', mode + ' patrol');
    g.stepDir(tf, 100, 20);
    assert.deepEqual([tf.x, tf.y], pos, mode + ' direct steering');
    const foe = unit(g, 'cla_beast', 1, X + 20 * T);
    g.engage(tf, foe, true);
    assert.deepEqual([tf.x, tf.y], pos, mode + ' chasing');
  }
});

test('collision resolution keeps siege positions fixed in both entity orders and transition states', () => {
  for (const before of [false, true]) for (const anchored of [false, true]) {
    const g = stage();
    let tf, neighbor;
    if (before) neighbor = unit(g, 'gpt_guard', 0, X + 10);
    tf = unit(g, 'gpt_tf');
    if (!before) neighbor = unit(g, 'gpt_guard', 0, X + 10);
    g.p[0].spec.gpt_anchor = 1;
    cast(g, tf);
    if (anchored) completeTransition(g, tf);
    const fixed = [tf.x, tf.y], start = [neighbor.x, neighbor.y];
    g.rehash();
    g.separate();
    assert.deepEqual([tf.x, tf.y], fixed);
    assert.notDeepEqual([neighbor.x, neighbor.y], start, 'the mobile neighbor absorbs separation');
  }
});

test('transports cannot load anchored or transforming siege units but can load them after unpacking', () => {
  const g = stage(), tf = unit(g, 'gpt_tf'), transport = unit(g, 'gpt_trans');
  g.p[0].spec.gpt_anchor = 1;
  cast(g, tf);
  cast(g, transport);
  assert.equal(transport.cargo.length, 0, 'transitioning units cannot be picked up');
  completeTransition(g, tf);
  transport.skillCd = 0;
  cast(g, transport);
  assert.equal(transport.cargo.length, 0, 'anchored units cannot be picked up');
  tf.skillCd = 0;
  cast(g, tf);
  completeTransition(g, tf);
  transport.skillCd = 0;
  cast(g, transport);
  assert.equal(transport.cargo.length, 1);
  assert.equal(transport.cargo[0], tf);
  assert.equal(tf.stowed, true);
});

test('siege trades stationary range and splash for a longer firing cycle, with projectile values snapshotted', () => {
  const g = stage(), tf = unit(g, 'gpt_tf'), s = SKILL.gpt_anchor;
  const foe = unit(g, 'cla_beast', 1, X + (tf.def.rng + s.range - 0.5) * T);
  g.p[0].spec[s.spec] = 1;
  g.p[0].atk = 1;
  cast(g, tf);
  tf.cd = 0;
  g.engage(tf, foe, true);
  assert.equal(g.proj.length, 0, 'transforming siege does not fire');
  completeTransition(g, tf);
  assert.equal(g.rngOf(tf), tf.def.rng + s.range);
  tf.cd = 0;
  g.engage(tf, foe, false);
  assert.equal(g.proj.length, 1, 'the extended range is actually usable');
  const shot = g.proj[0], damage = tf.def.dmg * 1.15 * s.dmgMul;
  close(shot.dmg, damage, 'siege projectile damage');
  close(tf.cd, tf.def.cd * s.cdMul, 'siege firing cycle');
  assert.equal(shot.splash, s.splash);
  tf.skillCd = 0;
  cast(g, tf);
  completeTransition(g, tf);
  assert.equal(g.rngOf(tf), tf.def.rng);
  close(shot.dmg, damage, 'an in-flight siege shot keeps its damage after unpacking');
  assert.equal(shot.splash, s.splash);
  tf.cd = 0;
  const count = g.proj.length;
  g.engage(tf, foe, false);
  assert.equal(g.proj.length, count, 'unpacked unit loses the extra range');
  foe.x = X + 3 * T;
  g.engage(tf, foe, false);
  close(g.proj.at(-1).dmg, tf.def.dmg * 1.15, 'ordinary firing damage returns');
  assert.equal(g.proj.at(-1).splash, tf.def.splash);
  close(tf.cd, tf.def.cd, 'ordinary firing cycle returns');
});

test('bot obeys the caster energy threshold without requiring a combat target', () => {
  const g = stage(), healer = unit(g, 'gpt_heal'), s = SKILL.gpt_recharge;
  unit(g, 'gpt_guard').sh = 0;
  unit(g, 'gpt_guard', 0, X + 30).sh = 0;
  healer.energy = s.energy - 0.01;
  botSkills(g, [healer]);
  assert.equal(healer.skillCd, 0);
  healer.energy = s.energy;
  assert.equal(healer.tgt, null);
  botSkills(g, [healer]);
  assert.equal(healer.skillCd, s.cd);
  assert.equal(healer.energy, 0);
});

test('bot deploys researched siege in combat and unpacks when retreating or left with only air targets', () => {
  for (const retreat of [false, true]) {
    const g = stage(), tf = unit(g, 'gpt_tf');
    const ground = unit(g, 'cla_beast', 1, X + 8 * T);
    botSkills(g, [tf]);
    assert.equal(tf.gptAnchorEnd || 0, 0, 'no researched unlock');
    g.p[0].spec.gpt_anchor = 1;
    botSkills(g, [tf], 'build');
    assert.equal(tf.gptAnchorEnd || 0, 0, 'building army should remain mobile');
    botSkills(g, [tf]);
    assert.equal(tf.gptAnchorTo, true);
    completeTransition(g, tf);
    tf.skillCd = 0;
    if (!retreat) {
      ground.dead = true;
      unit(g, 'cla_spore', 1, X + 4 * T);
    }
    botSkills(g, [tf], retreat ? 'build' : 'attack');
    assert.equal(tf.gptAnchorTo, false);
    completeTransition(g, tf);
    assert.equal(tf.gptAnchored, false);
    assert.equal(tf.o, null);
  }
});

test('normal bot starts all GPT research rows using the shared research queue', () => {
  const g = stage(), bot = new Bot(g, 0, 'normal');
  g.p[0].c = g.p[0].d = 10000;
  const tech = g.makeBld(g.p[0], 'gpt_tech', 3, 3, true);
  const adv = g.makeBld(g.p[0], 'gpt_adv', 10, 3, true);
  for (let i = 0; i < SPEC.gpt.length; i++) {
    const r = SPEC.gpt[i], b = (r.at || 'tech') === 'adv' ? adv : tech;
    const due = (r.botT || 200) + 2;
    g.tick = Math.ceil(Math.max(g.tick, due * TPS) / 15) * 15;
    bot.step();
    assert.equal(b.q[0] && b.q[0].line, 's' + i, r.k + ' was automatically queued');
    // Let the other buildings finish their unit queues too, as in an actual game.
    const limit = Math.ceil(b.q[0].dur * TPS) + 2;
    for (let n = 0; b.q.length && n < limit; n++) {
      g.tick++;
      for (const building of g.blds) g.updBld(building);
    }
    assert.equal(b.q.length, 0);
    assert.equal(g.p[0].spec[r.k], 1);
  }
});

test('energy, siege transitions, projectiles, and bot decisions repeat deterministically', () => {
  function run() {
    const g = stage(), tf = unit(g, 'gpt_tf', 0, X - 20);
    const healer = unit(g, 'gpt_heal', 0, X - 60);
    for (const r of SPEC.gpt) g.p[0].spec[r.k] = 1;
    const guards = [unit(g, 'gpt_guard', 0, X - 35, Y - 35), unit(g, 'gpt_guard', 0, X - 35, Y + 35)];
    guards.forEach(u => { u.sh = 0; g.cmdHold([u]); });
    for (let i = 0; i < 3; i++) {
      const foe = unit(g, 'cla_beast', 1, X + 8 * T + i * 35, Y + i * 30);
      g.cmdHold([foe]);
    }
    let anchored = false, spentEnergy = false;
    for (let i = 0; i < 40 * TPS; i++) {
      if (i % 15 === 0) botSkills(g, [tf, healer]);
      g.step();
      anchored ||= !!tf.gptAnchored;
      spentEnergy ||= healer.energy < UNIT.gpt_heal.energy.start;
    }
    assert.ok(anchored && spentEnergy, 'both new systems were actually exercised');
    assert.ok(g.p[0].stats.killed > 0, 'siege combat caused casualties');
    return JSON.stringify({
      tick: g.tick,
      units: g.units.map(u => [u.id, u.x, u.y, u.hp, u.sh, u.energy || 0, u.cd, u.skillCd, u.gptAnchored || false, u.gptAnchorEnd || 0, u.gptRechargeUntil || 0, u.o, u.tgt && u.tgt.id]),
      projectiles: g.proj,
      players: g.p.map(p => ({ stats: p.stats, spec: p.spec })),
      rngNext: g.rng()
    });
  }
  assert.equal(run(), run());
});
