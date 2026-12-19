'use strict';

// Run with: node --test tools/gpt-skills.test.js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = ['01-data.js', '02-sim.js', '03-bot.js']
  .map(name => fs.readFileSync(path.join(__dirname, '..', 'src', name), 'utf8'))
  .join('\n');
const { Game, Bot, UNIT, SKILL, T, TPS } = vm.runInNewContext(
  source + '\n;({ Game, Bot, UNIT, SKILL, T, TPS });',
  {},
  { filename: 'gpt-test-simulation.js' }
);
const X = 900, Y = 900;

function stage(factions = ['gpt', 'cla']) {
  const g = new Game({ players: factions.map(f => ({ f, ai: false })), seed: 719, observer: true });
  // Keep headquarters so actual Game.step() calls still have valid surviving players.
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

function cast(g, u) { g.rehash(); g.cmdSkill([u]); }
function skills(g, army) {
  const bot = new Bot(g, 0, 'normal');
  bot.ctx = { army };
  g.rehash();
  bot.skills();
}
function total(u) { return u.hp + u.sh; }
function close(actual, expected, label) { assert.ok(Math.abs(actual - expected) < 1e-8, `${label}: ${actual} != ${expected}`); }

test('guard shield blocks ground melee damage, including shield overflow and minimum damage', () => {
  const g = stage(), guard = unit(g, 'gpt_guard'), swarm = unit(g, 'cla_swarm', 1);
  const block = UNIT.gpt_guard.meleeBlock;
  let before = total(guard);
  g.hurt(guard, block + 5, swarm, 1);
  close(total(guard), before - 5, 'shielded melee');

  guard.sh = 1;
  before = total(guard);
  g.hurt(guard, block + 5, swarm, 1);
  close(total(guard), before - 5, 'shield overflow');
  assert.equal(guard.sh, 0);

  before = total(guard);
  g.hurt(guard, block + 5, swarm, 1);
  close(total(guard), before - block - 5, 'unshielded melee');

  guard.sh = guard.def.sh;
  before = total(guard);
  g.hurt(guard, block, swarm, 1);
  close(total(guard), before - 0.5, 'minimum damage');
});

test('guard blocking excludes ranged, air, source-less, and building attacks; armor still stacks', () => {
  const g = stage(), guard = unit(g, 'gpt_guard');
  const ranged = unit(g, 'cla_spine', 1), air = unit(g, 'cla_spore', 1);
  const building = g.makeBld(g.p[1], 'cla_twr', 28, 28, true);
  for (const attacker of [ranged, air, null, building]) {
    const before = total(guard);
    g.hurt(guard, 7, attacker, 1);
    close(total(guard), before - 7, 'non-melee damage');
  }
  g.p[0].arm = 1;
  const melee = unit(g, 'cla_swarm', 1), before = total(guard);
  g.hurt(guard, UNIT.gpt_guard.meleeBlock + 7, melee, 1);
  close(total(guard), before - 6, 'armor and shield block');

  const archer = unit(g, 'gpt_arch'), archerBefore = total(archer);
  g.hurt(archer, 7, melee, 1);
  close(total(archer), archerBefore - 6, 'other GPT units only receive normal armor');
});

test('pulse spends shield once, deals configured damage, and honors cooldown', () => {
  const g = stage(), archer = unit(g, 'gpt_arch'), enemy = unit(g, 'cla_beast', 1, X + 20);
  const s = SKILL.gpt_pulse, before = enemy.hp, shield = archer.sh;
  cast(g, archer);
  close(enemy.hp, before - s.dmg, 'pulse damage');
  close(archer.sh, shield - s.cost, 'pulse cost');
  assert.equal(archer.skillCd, s.cd);
  cast(g, archer);
  close(enemy.hp, before - s.dmg, 'cooldown blocks damage');
  close(archer.sh, shield - s.cost, 'cooldown blocks cost');
});

test('pulse requires enough shield and a live, unstowed caster', () => {
  const s = SKILL.gpt_pulse;
  for (const mode of ['insufficient', 'dead', 'stowed']) {
    const g = stage(), archer = unit(g, 'gpt_arch'), enemy = unit(g, 'cla_beast', 1);
    if (mode === 'insufficient') archer.sh = s.cost - 0.01;
    else archer[mode] = true;
    const before = total(enemy), shield = archer.sh;
    cast(g, archer);
    assert.equal(total(enemy), before, mode);
    assert.equal(archer.sh, shield, mode);
    assert.equal(archer.skillCd, 0, mode);
  }
  const g = stage(), archer = unit(g, 'gpt_arch');
  archer.sh = s.cost;
  cast(g, archer);
  assert.equal(archer.sh, 0, 'exact shield cost is usable');
  assert.equal(archer.skillCd, s.cd);
});

test('pulse hits the enemy edge at its radius and excludes units just beyond it', () => {
  const g = stage(), archer = unit(g, 'gpt_arch'), s = SKILL.gpt_pulse;
  const radius = s.r * T + UNIT.cla_swarm.r;
  const boundary = unit(g, 'cla_swarm', 1, X + radius);
  const outside = unit(g, 'cla_swarm', 1, X + radius + 0.01);
  cast(g, archer);
  close(boundary.hp, boundary.def.hp - s.dmg, 'inclusive pulse edge');
  assert.equal(outside.hp, outside.def.hp, 'outside pulse edge');
});

test('pulse excludes friends, allied players, air, dead or stowed units, and buildings', () => {
  const g = stage(['gpt', 'cla', 'gpt']), archer = unit(g, 'gpt_arch');
  g.setAlly(0, 2, TPS * 100);
  const friends = [unit(g, 'gpt_guard'), unit(g, 'gpt_guard', 2)];
  const air = unit(g, 'cla_spore', 1), dead = unit(g, 'cla_swarm', 1), stowed = unit(g, 'cla_swarm', 1);
  dead.dead = true;
  stowed.stowed = true;
  const building = g.makeBld(g.p[1], 'cla_sup', 28, 28, true);
  const excluded = [...friends, air, dead, stowed, building];
  const before = excluded.map(total);
  cast(g, archer);
  excluded.forEach((u, i) => assert.equal(total(u), before[i]));
});

test('recharge includes self and own air units, caps shields, and excludes other owners and buildings', () => {
  const g = stage(['gpt', 'cla', 'gpt']), healer = unit(g, 'gpt_heal'), s = SKILL.gpt_recharge;
  g.setAlly(0, 2, TPS * 100);
  const ally = unit(g, 'gpt_guard'), ownAir = unit(g, 'gpt_ship');
  const foreign = unit(g, 'gpt_guard', 2), enemy = unit(g, 'gpt_guard', 1);
  const dead = unit(g, 'gpt_guard'), stowed = unit(g, 'gpt_guard');
  const building = g.makeBld(g.p[0], 'gpt_sup', 28, 28, true);
  healer.sh = 0;
  ally.sh = ally.def.sh - s.amt / 2;
  ownAir.sh = 0;
  for (const u of [foreign, enemy, dead, stowed, building]) u.sh = 0;
  dead.dead = true;
  stowed.stowed = true;
  cast(g, healer);
  assert.equal(healer.sh, Math.min(healer.def.sh, s.amt));
  assert.equal(ally.sh, ally.def.sh);
  assert.equal(ownAir.sh, Math.min(ownAir.def.sh, s.amt));
  for (const u of [foreign, enemy, dead, stowed, building]) assert.equal(u.sh, 0);
  assert.equal(healer.skillCd, s.cd);
});

test('recharge uses inclusive center distance, without extending to target radius', () => {
  const g = stage(), healer = unit(g, 'gpt_heal'), s = SKILL.gpt_recharge;
  const boundary = unit(g, 'gpt_guard', 0, X + s.r * T);
  const outside = unit(g, 'gpt_guard', 0, X + s.r * T + 0.01);
  boundary.sh = outside.sh = 0;
  cast(g, healer);
  assert.equal(boundary.sh, Math.min(boundary.def.sh, s.amt));
  assert.equal(outside.sh, 0);
});

test('recharge cannot repeat during caster cooldown', () => {
  const g = stage(), healer = unit(g, 'gpt_heal'), target = unit(g, 'gpt_tf'), s = SKILL.gpt_recharge;
  target.sh = 0;
  cast(g, healer);
  g.tick += s.lock * TPS;
  cast(g, healer);
  assert.equal(target.sh, Math.min(target.def.sh, s.amt));
  assert.equal(healer.skillCd, s.cd);
});

test('multiple healers cannot stack recharge until the exact lock expiry', () => {
  const g = stage(), first = unit(g, 'gpt_heal'), second = unit(g, 'gpt_heal');
  const target = unit(g, 'gpt_tf'), s = SKILL.gpt_recharge;
  target.sh = 0;
  cast(g, first);
  cast(g, second);
  assert.equal(target.sh, Math.min(target.def.sh, s.amt));
  assert.equal(second.skillCd, 0, 'a blocked target does not consume cooldown');
  g.tick = s.lock * TPS - 1;
  cast(g, second);
  assert.equal(second.skillCd, 0, 'still locked one tick before expiry');
  g.tick++;
  cast(g, second);
  assert.equal(target.sh, Math.min(target.def.sh, 2 * s.amt));
  assert.equal(second.skillCd, s.cd);
});

test('recharge with no eligible shield deficit does not consume cooldown', () => {
  const g = stage(), healer = unit(g, 'gpt_heal');
  unit(g, 'cla_swarm', 0);
  cast(g, healer);
  assert.equal(healer.skillCd, 0);
  for (const mode of ['dead', 'stowed']) {
    healer[mode] = true;
    healer.sh = 0;
    cast(g, healer);
    assert.equal(healer.sh, 0);
    assert.equal(healer.skillCd, 0);
    healer[mode] = false;
  }
});

test('recharge locks preserve shared detect definitions and native scout radii', () => {
  const g = stage(['gpt', 'gem', 'cla']), healer = unit(g, 'gpt_heal'), s = SKILL.gpt_recharge;
  const restored = unit(g, 'gpt_guard'), full = unit(g, 'gpt_guard');
  const outside = unit(g, 'gpt_guard', 0, X + s.r * T + 1);
  const scout = unit(g, 'gpt_scout'), foreign = unit(g, 'gpt_guard', 1);
  const otherFactions = [unit(g, 'gem_text', 1), unit(g, 'gem_heal', 1), unit(g, 'cla_swarm', 2)];
  const restoredRadius = g.detR(restored), scoutRadius = g.detR(scout);
  const otherRadii = otherFactions.map(u => g.detR(u));
  g.tick = 3 * TPS;
  restored.sh -= 1;
  scout.sh -= 1;
  outside.sh = foreign.sh = 0;
  cast(g, healer);
  const expiry = g.tick + s.lock * TPS;
  assert.equal(restored.gptRechargeUntil, expiry);
  assert.equal(scout.gptRechargeUntil, expiry);
  for (const u of [healer, full, outside, foreign, ...otherFactions]) {
    assert.equal(u.gptRechargeUntil || 0, 0, 'units without shield restoration receive no recharge lock');
  }
  assert.equal(g.detR(restored), restoredRadius, 'recharge does not create a detector');
  assert.equal(g.detR(scout), scoutRadius);
  assert.ok(g.detR(scout) >= scoutRadius, 'native scout detection never shrinks');
  otherFactions.forEach((u, i) => {
    u.gptRechargeUntil = expiry;
    assert.equal(g.detR(u), otherRadii[i], 'the timestamp does not alter other factions');
  });
  g.tick = expiry - 1;
  assert.equal(g.detR(restored), restoredRadius);
  g.tick = expiry;
  assert.equal(g.detR(restored), restoredRadius, 'recharge expiry does not change detector definitions');
  assert.equal(g.detR(scout), scoutRadius, 'scout returns to its unchanged native radius');
});

test('shared hid, detect and det rules gate acquisition and visibility after recharge', () => {
  const g = stage(['gpt', 'gem', 'cla']), healer = unit(g, 'gpt_heal');
  g.blds = [];
  g.observer = false;
  g.vis.fill(2);
  g.setAlly(0, 2, 100 * TPS);
  const restored = unit(g, 'gpt_arch', 0, X + 20);
  restored.sh -= 1;
  const radius = healer.def.detect * T;
  const boundary = unit(g, 'gem_drone', 1, restored.x + radius);
  const outside = unit(g, 'gem_drone', 1, restored.x + radius + 0.01);
  boundary.hid = outside.hid = true;
  cast(g, healer);
  g.updDetect();
  assert.ok(restored.gptRechargeUntil > g.tick, 'recipient recharge lock is active');
  assert.equal(g.detR(restored), 0, 'a restored archer is not a detector');
  assert.equal(boundary.det, 0);
  assert.equal(g.acquire(restored), null);
  assert.equal(g.seeU(boundary), false);

  healer.x = restored.x;
  g.rehash();
  g.updDetect();
  assert.equal(boundary.det, 1 << healer.p, 'only the detector owner receives the bit');
  assert.equal(outside.det, 0, 'target beyond the definition radius stays hidden');
  assert.equal(g.acquire(restored), boundary, 'the shared acquisition uses the detection bit');
  assert.equal(g.seeU(boundary), true);
  assert.equal(g.seeU(outside), false);

  healer.x = X - radius;
  g.updDetect();
  assert.equal(boundary.det, 0, 'moving the detector away removes detection');
  assert.equal(g.acquire(restored), null);
  assert.equal(g.seeU(boundary), false);
});

test('bot pulse waits for two eligible ground enemies and honors shield availability', () => {
  const g = stage(), archer = unit(g, 'gpt_arch'), s = SKILL.gpt_pulse;
  const first = unit(g, 'cla_swarm', 1, X + 20);
  unit(g, 'cla_spore', 1);
  unit(g, 'cla_swarm', 1, X + s.r * T + UNIT.cla_swarm.r + 1);
  const corpse = unit(g, 'cla_swarm', 1);
  corpse.dead = true;
  skills(g, [archer]);
  assert.equal(archer.skillCd, 0, 'one eligible enemy is insufficient');
  unit(g, 'cla_swarm', 1, X + 25);
  archer.sh = s.cost - 0.01;
  skills(g, [archer]);
  assert.equal(archer.skillCd, 0, 'insufficient shield');
  archer.sh = s.cost;
  assert.equal(archer.tgt, null);
  skills(g, [archer]);
  assert.equal(archer.skillCd, s.cd);
  close(first.hp, first.def.hp - s.dmg, 'bot pulse damage');
});

test('bot pulse counts hidden enemies only when detected by its own player', () => {
  const g = stage(), archer = unit(g, 'gpt_arch'), s = SKILL.gpt_pulse;
  const visible = unit(g, 'cla_swarm', 1, X + 20);
  const hidden = unit(g, 'cla_swarm', 1, X + 25);
  hidden.hid = true;
  hidden.det = 0;
  const shield = archer.sh;
  skills(g, [archer]);
  assert.equal(archer.skillCd, 0, 'undetected enemy does not count toward two targets');
  assert.equal(archer.sh, shield);
  assert.equal(visible.hp, visible.def.hp);
  assert.equal(hidden.hp, hidden.def.hp);
  hidden.det = 1 << archer.p;
  skills(g, [archer]);
  assert.equal(archer.skillCd, s.cd, 'own detection makes the second target count');
  close(archer.sh, shield - s.cost, 'detected pulse cost');
  close(visible.hp, visible.def.hp - s.dmg, 'visible pulse target');
  close(hidden.hp, hidden.def.hp - s.dmg, 'detected hidden pulse target');
});

test('bot recharge uses capped effective recovery and works without a combat target', () => {
  const g = stage(), healer = unit(g, 'gpt_heal'), s = SKILL.gpt_recharge;
  const first = unit(g, 'gpt_tf'), second = unit(g, 'gpt_guard');
  first.sh = 0;
  second.sh = second.def.sh - s.amt / 2 + 0.01;
  skills(g, [healer]);
  assert.equal(healer.skillCd, 0, 'uncapped deficit must not trigger recharge');
  second.sh -= 0.01;
  assert.equal(healer.tgt, null);
  skills(g, [healer]);
  assert.equal(healer.skillCd, s.cd, 'threshold triggers without tgt');
  assert.equal(first.sh, Math.min(first.def.sh, s.amt));
  assert.equal(second.sh, second.def.sh);
});

test('isolated combat repeats deterministically while using both GPT skills', () => {
  function run() {
    const g = stage(), archer = unit(g, 'gpt_arch', 0, X - 15), healer = unit(g, 'gpt_heal', 0, X - 40);
    const guards = [unit(g, 'gpt_guard', 0, X, Y - 20), unit(g, 'gpt_guard', 0, X, Y + 20)];
    guards.forEach(u => { u.sh = 0; });
    for (let i = 0; i < 6; i++) unit(g, 'cla_swarm', 1, X + 35 + i * 5, Y - 30 + i * 12);
    let pulseUsed = false, rechargeUsed = false;
    for (let i = 0; i < TPS * 5; i++) {
      if (i % 15 === 0) {
        skills(g, [archer, healer]);
        pulseUsed ||= archer.skillCd > 0;
        rechargeUsed ||= healer.skillCd > 0;
      }
      g.step();
    }
    assert.ok(pulseUsed && rechargeUsed, 'both skills were actually used');
    assert.ok(g.p[0].stats.killed + g.p[1].stats.killed > 0, 'combat caused casualties');
    return JSON.stringify({
      tick: g.tick,
      units: g.units.map(u => [u.id, u.x, u.y, u.hp, u.sh, u.cd, u.skillCd, u.gptRechargeUntil || 0, u.tgt && u.tgt.id]),
      projectiles: g.proj,
      stats: g.p.map(p => p.stats),
      rngNext: g.rng()
    });
  }
  assert.equal(run(), run());
});
