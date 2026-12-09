#!/usr/bin/env node
// scripts/selftest.js
// Runs every metric through the demo engine and asserts the invariants that
// must hold whichever backend produced the numbers. Run it after changing
// _engine.js, _sql.js or the schema mapping:  npm run check

// Force a small chunk size so the snapshot round trip actually exercises the
// multi-chunk path rather than always fitting in one.
process.env.MA_SNAPSHOT_CHUNK_CHARS = '50000';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const engine = require('../api/_engine.js');
const demo = require('../api/_demo.js');
const store = require('../api/_store.js');
const S = require('../api/_schema.js');

const filters = { from: '2026-06-01', to: '2026-09-17', outcome: 'all' };
let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log(`  ok  ${name}`);
}
async function checkAsync(name, fn) {
  await fn();
  checks++;
  console.log(`  ok  ${name}`);
}

console.log('\nschema');
check('config/schema.json parses and every identifier is safe', () => {
  const s = S.getSchema();
  assert.ok(s.demand.table && s.inventory.table);
});
check('core dimensions resolve for both entities', () => {
  for (const entity of ['demand', 'inventory']) {
    const dims = S.availableDimensions(entity);
    assert.ok(dims.lane, `${entity} is missing a lane dimension`);
    assert.ok(dims.psa, `${entity} is missing a PSA dimension`);
  }
  const demandDims = S.availableDimensions('demand');
  assert.ok(demandDims.superClusterLane, 'demand is missing a superClusterLane dimension');
  assert.ok(demandDims.region, 'demand is missing a zone (region) dimension');
});
check('excludeStatuses drops EXTERNAL from the fulfilment lists', () => {
  const s = S.getSchema();
  assert.ok((s.demand.excludeStatuses || []).includes('VEHICLE_PLACED_BY_EXTERNAL'));
  assert.ok(!(s.demand.fulfilledStatuses || []).includes('VEHICLE_PLACED_BY_EXTERNAL'));
  assert.ok(!(s.demand.unfulfilledStatuses || []).includes('VEHICLE_PLACED_BY_EXTERNAL'));
  const excl = S.excludeStatusesExpr('demand');
  assert.ok(excl && excl.includes('VEHICLE_PLACED_BY_EXTERNAL'));
});
check('liquid-lane cities map to North/South/East/West/Central', () => {
  const zone = require('../api/_zone.js');
  const map = zone.loadMap();
  for (const z of map.zones) assert.ok(zone.CANONICAL.has(z), z);
  // Cities that appear as phase2poc_liquid_lanes.origin
  assert.strictEqual(zone.zoneForSuperCluster('Bombay'), 'West');
  assert.strictEqual(zone.zoneForSuperCluster('Delhi NCR'), 'North');
  assert.strictEqual(zone.zoneForSuperCluster('Bangalore'), 'South');
  assert.strictEqual(zone.zoneForSuperCluster('Kolkata'), 'East');
  assert.strictEqual(zone.zoneForSuperCluster('Indore'), 'Central');
  assert.strictEqual(zone.resolveZone({ originSuperCluster: 'Pune' }), 'West');
});

console.log('\nsummary');
const summary = engine.runSpec({ entity: 'demand', kind: 'summary', filters });
check('fulfilled + unfulfilled equals total', () => {
  assert.strictEqual(summary.current.success + summary.current.failed, summary.current.total);
});
check('fill rate matches the counts it is derived from', () => {
  const expected = Math.round((summary.current.success / summary.current.total) * 1000) / 10;
  assert.strictEqual(summary.current.rate, expected);
});
check('the comparison window is the same length and does not overlap', () => {
  const prev = engine.shiftWindow(filters);
  assert.ok(prev.to < filters.from, 'previous window overlaps the current one');
  const days = s => Math.round((new Date(s.to) - new Date(s.from)) / 86400000);
  assert.strictEqual(days(prev), days(filters));
});

console.log('\ngroup + filters');
check('group totals never exceed the unfiltered total', () => {
  const g = engine.runSpec({ entity: 'demand', kind: 'group', groupBy: 'superClusterLane', limit: 0, filters });
  const sum = g.rows.reduce((s, r) => s + r.total, 0);
  assert.strictEqual(sum, summary.current.total);
});
check('office-hours buckets partition every demand', () => {
  const o = engine.runSpec({ entity: 'demand', kind: 'officeHours', filters });
  assert.deepStrictEqual(o.rows.map(r => r.key), ['9–11am', '11am–1pm', '1–3pm', '3–5pm', '5–7pm', '>7pm']);
  const sum = o.rows.reduce((s, r) => s + r.total, 0);
  assert.strictEqual(sum, summary.current.total);
  assert.ok(Math.abs(o.rows.reduce((s, r) => s + r.share, 0) - 100) < 0.2);
});
check('office-hours slots put each boundary hour in the later slot', () => {
  const at = h => engine.officeHoursBucket(`2026-05-01T${String(h).padStart(2, '0')}:30:00`);
  assert.deepStrictEqual([9, 10, 11, 12, 13, 14, 15, 16, 17, 18].map(at),
    ['9–11am', '9–11am', '11am–1pm', '11am–1pm', '1–3pm', '1–3pm', '3–5pm', '3–5pm', '5–7pm', '5–7pm']);
  assert.deepStrictEqual([19, 23, 0, 8].map(at), ['>7pm', '>7pm', '>7pm', '>7pm']);
});
check('bid time-to-act uses the 30-minute / 1h / 2h ladder, inventory keeps its own', () => {
  const bids = [0.1, 0.49, 0.5, 0.99, 1, 1.5, 2, 30, null].map((touchHours, i) => ({
    createdAt: '2026-05-01T10:00:00', createdDate: '2026-05-01', touchHours, isConverted: i % 2 === 0
  }));
  const rows = engine.runSpec({ entity: 'bids', kind: 'aging', filters: {} }, { demand: [], inventory: [], bids }).rows;
  assert.deepStrictEqual(rows.map(r => [r.bucket, r.total]),
    [['0–30 min', 2], ['30 min–1 hr', 2], ['1–2 hr', 2], ['>2 hr', 2], ['Never touched', 1]]);
});
check('call detail splits answers and notes over called matches and counts those that reached available', () => {
  const mk = (isCalled, callAnswer, callNotes, isVehicleAvailable) => ({
    createdAt: '2026-05-01T10:00:00', createdDate: '2026-05-01',
    isCalled, callAnswer, callNotes, isVehicleAvailable
  });
  const inventory = [
    mk(true, 'Available', 'Truck free', true), mk(true, 'available ', 'truck free', true),
    mk(true, 'Not available', null, false), mk(true, null, '  ', false),
    mk(false, 'Available', 'never called', true)
  ];
  const d = engine.runSpec({ entity: 'inventory', kind: 'invCallDetail', filters: {} }, { demand: [], inventory, bids: [] });
  assert.strictEqual(d.called, 4);
  assert.strictEqual(d.vehicleAvailable, 2);
  assert.deepStrictEqual(d.answers.map(r => [r.key, r.total, r.vehicleAvailable]),
    [['Available', 2, 2], ['No answer', 1, 0], ['Not available', 1, 0]]);
  assert.deepStrictEqual(d.notes.map(r => [r.key, r.total, r.vehicleAvailable]),
    [['No note', 2, 0], ['Truck free', 2, 2]]);
});
check('inventory placed counts every row with an inventory id and the placement flag, any matched_by', () => {
  const mk = (inventoryId, over) => ({
    createdAt: '2026-05-01T10:00:00', createdDate: '2026-05-01', matchType: 'Exact', demandId: 'D' + Math.random(),
    matchedBy: 'INVENTORY', inventoryId, isPlacementAvailable: true, demandStatus: 'LAPSED', ...over
  });
  const inventory = [
    mk('10'), mk('10'),                                   // same inventory on two demands: 2 rows, 1 id
    mk('11', { matchedBy: 'MANUAL', matchType: 'Unknown' }),
    mk('12', { matchedBy: 'CRM', matchType: 'Unknown' }),
    mk(null),                                             // no inventory id
    mk('13', { isPlacementAvailable: false })             // no placement flag
  ];
  const c = engine.runSpec({ entity: 'inventory', kind: 'invMatch', filters: {} }, { demand: [], inventory, bids: [] }).current;
  assert.strictEqual(c.inventoryPlaced, 4, 'the demand status is not part of the rule');
  assert.strictEqual(c.inventoryPlacedUnique, 3);
  assert.deepStrictEqual(c.inventoryPlacedByMatchedBy, { INVENTORY: 2, MANUAL: 1, CRM: 1 });
});
check('manual placed is Inventory placed minus Placed (Exact) minus Placed (Origin), as the cards show them', () => {
  const mk = (demandId, inventoryId, matchType, over) => ({
    createdAt: '2026-05-01T10:00:00', createdDate: '2026-05-01', demandId, matchedBy: 'INVENTORY',
    inventoryId, matchType, isPlacementAvailable: true, demandStatus: 'VEHICLE_PLACED_BY_FT', ...over
  });
  const inventory = [
    mk('D1', '1', 'Exact'), mk('D1', '2', 'Exact'),              // one placed demand, two rows
    mk('D2', '3', 'Origin'),
    mk('D3', '4', 'Unknown', { matchedBy: 'MANUAL' }),
    mk('D4', '5', 'Unknown', { matchedBy: 'CRM' }),
    mk('D5', '6', 'Exact', { isPlacementAvailable: false })      // not placed
  ];
  const c = engine.runSpec({ entity: 'inventory', kind: 'invMatch', filters: {} }, { demand: [], inventory, bids: [] }).current;
  assert.strictEqual(c.inventoryPlaced, 5);
  assert.strictEqual(c.demandPlacedExact, 1);
  assert.strictEqual(c.demandPlacedOrigin, 1);
  assert.strictEqual(c.inventoryPlacedManual, 5 - 1 - 1);
  assert.strictEqual(c.inventoryPlacedManual, c.inventoryPlaced - c.demandPlacedExact - c.demandPlacedOrigin);
});
check('rows from other matched_by values never change the existing inventory numbers', () => {
  const mk = (over) => ({
    createdAt: '2026-05-01T10:00:00', createdDate: '2026-05-01', matchType: 'Exact', demandId: 'D' + Math.random(),
    matchedBy: 'INVENTORY', inventoryId: '1', isCalled: true, isVehicleAvailable: true, ...over
  });
  const matcher = [mk(), mk(), mk({ matchType: 'Origin' })];
  const extra = [mk({ matchedBy: 'MANUAL', matchType: 'Unknown' }), mk({ matchedBy: 'CRM', matchType: 'Unknown' })];
  const run = (inventory, spec) => engine.runSpec({ entity: 'inventory', filters: {}, ...spec }, { demand: [], inventory, bids: [] });
  assert.deepStrictEqual(
    run([...matcher, ...extra], { kind: 'invMatch' }).current.inventoryMatches,
    run(matcher, { kind: 'invMatch' }).current.inventoryMatches);
  assert.strictEqual(run([...matcher, ...extra], { kind: 'summary' }).current.total, 3);
  assert.deepStrictEqual(
    run([...matcher, ...extra], { kind: 'funnel' }).rows, run(matcher, { kind: 'funnel' }).rows);
  // rows from a snapshot synced before matchedBy existed are all matcher rows
  const old = matcher.map(({ matchedBy, ...r }) => r);
  assert.strictEqual(run(old, { kind: 'summary' }).current.total, 3);
});
check('the inventory sync reads any matched_by that carries an inventory id and tags it', () => {
  const sql = require('../api/_sync').inventoryQuery('2026-11-01', '2026-11-12', 5).replace(/\s+/g, ' ');
  assert.ok(sql.includes("(upper(trim(coalesce(ds.matched_by, ''))) = 'INVENTORY' OR ds.inventory_id IS NOT NULL)"));
  assert.ok(sql.includes("AS matchedBy"));
});
check('FO App bid rows carry the demand the bid was placed against', () => {
  const bids = [
    { id: 'b1', createdAt: '2026-05-01T10:00:00', createdDate: '2026-05-01', matchedDemandId: 887907, demandId: '887907', isConverted: false },
    { id: 'b2', createdAt: '2026-05-01T11:00:00', createdDate: '2026-05-01', matchedDemandId: 555, isConverted: false },
    { id: 'b3', createdAt: '2026-05-01T12:00:00', createdDate: '2026-05-01', isConverted: false }
  ];
  const rows = engine.runSpec({ entity: 'bids', kind: 'rows', filters: {} }, { demand: [], inventory: [], bids }).rows;
  assert.deepStrictEqual(rows.map(r => r.demandId).sort(), ['555', '887907', null].sort());
});
check('call detail splits Exact from Origin and the match-type filter narrows it', () => {
  const mk = (matchType, callNotes) => ({
    createdAt: '2026-05-01T10:00:00', createdDate: '2026-05-01', isCalled: true, isVehicleAvailable: false, matchType, callNotes
  });
  const inventory = [mk('Exact', 'Truck free'), mk('Exact', 'truck free'), mk('Origin', 'Truck free'), mk('Origin', 'No truck')];
  const run = filters => engine.runSpec({ entity: 'inventory', kind: 'invCallDetail', filters }, { demand: [], inventory, bids: [] });
  const all = run({});
  assert.deepStrictEqual(all.notes.map(r => [r.key, r.total, r.exact, r.origin]), [['Truck free', 3, 2, 1], ['No truck', 1, 0, 1]]);
  assert.strictEqual(all.calledExact, 2);
  assert.strictEqual(all.calledOrigin, 2);
  const exact = run({ matchType: ['Exact'] });
  assert.deepStrictEqual(exact.notes.map(r => [r.key, r.total, r.exact, r.origin]), [['Truck free', 2, 2, 0]]);
  const origin = run({ matchType: ['Origin'] });
  assert.strictEqual(origin.called, 2);
  assert.strictEqual(origin.calledExact, 0);
});
check('call detail folds the long tail of notes into Other and flags snapshots without call answers', () => {
  const inventory = Array.from({ length: 5 }, (_, i) => ({
    createdAt: '2026-05-01T10:00:00', createdDate: '2026-05-01', isCalled: true, callNotes: 'note ' + i, isVehicleAvailable: i === 4
  }));
  const d = engine.runSpec({ entity: 'inventory', kind: 'invCallDetail', limit: 2, filters: {} }, { demand: [], inventory, bids: [] });
  assert.strictEqual(d.notes.length, 3);
  assert.deepStrictEqual([d.notes[2].key, d.notes[2].total, d.notes[2].vehicleAvailable], ['Other (3 more)', 3, 1]);
  assert.deepStrictEqual(d.answers, []);
  assert.ok(d.answersUnavailable);
});
check('exact-match demand rows carry FO, LSP, origin and destination, and no city', () => {
  const mk = (inventoryId, foName, lsp) => ({
    createdAt: '2026-05-01T10:00:00', createdDate: '2026-05-01', demandId: 'D1', matchType: 'Exact',
    psa: 'Asha', originCity: 'Pune', destinationCity: 'Delhi', inventoryId, foName,
    lsp: foName, demandLsp: 'Demand LSP'
  });
  const inventory = [mk('1', 'Ramesh'), mk('2', 'Ramesh'), mk('3', null)];
  const out = engine.runSpec({ entity: 'inventory', kind: 'invMatchDemandRows', matchType: 'Exact', filters: {} },
    { demand: [], inventory, bids: [] }).rows[0];
  assert.strictEqual(out.foName, 'Ramesh');
  assert.strictEqual(out.lsp, 'Demand LSP', "LSP is the demand's own LSP, not the matched supplier (which is the FO)");
  assert.strictEqual(out.origin, 'Pune');
  assert.strictEqual(out.destination, 'Delhi');
  assert.ok(!('city' in out));
});
check('inventory FO name is read from TLMS by inventory_id, not by reference_id', () => {
  const sql = require('../api/_sync').inventoryQuery('2026-10-01', '2026-10-31', 5);
  assert.ok(/fo\.fo_name AS foName/.test(sql));
  assert.ok(/ON fo\.id = ds\.inventory_id/.test(sql));
  assert.ok(!/it\.fo_name/.test(sql), 'FO name must not come from the reference_id lookup');
});
check('an outcome filter actually narrows the rows', () => {
  const only = engine.runSpec({ entity: 'demand', kind: 'summary', filters: { ...filters, outcome: 'fail' } });
  assert.strictEqual(only.current.success, 0);
  assert.strictEqual(only.current.total, summary.current.failed);
});
check('a dimension filter narrows to that dimension only', () => {
  const lanes = engine.runSpec({ entity: 'demand', kind: 'group', groupBy: 'superClusterLane', limit: 1, filters });
  const lane = lanes.rows[0].key;
  const scoped = engine.runSpec({ entity: 'demand', kind: 'group', groupBy: 'superClusterLane', limit: 5, filters: { ...filters, superClusterLane: [lane] } });
  assert.strictEqual(scoped.rows.length, 1);
  assert.strictEqual(scoped.rows[0].key, lane);
});
check('zone group covers the demand total', () => {
  const g = engine.runSpec({ entity: 'demand', kind: 'group', groupBy: 'region', limit: 0, filters });
  const sum = g.rows.reduce((s, r) => s + r.total, 0);
  assert.strictEqual(sum, summary.current.total);
  assert.ok(g.rows.length >= 2, 'expected multiple zones in demo data');
});

console.log('\nreasons');
const reasons = engine.runSpec({ entity: 'demand', kind: 'reasons', limit: 50, filters });
check('reason counts add up to the unfulfilled total', () => {
  assert.strictEqual(reasons.totalFailures, summary.current.failed);
});
check('cumulative share is monotonic and ends at 100%', () => {
  let last = 0;
  for (const r of reasons.rows) {
    assert.ok(r.cumulative >= last, 'cumulative share went backwards');
    last = r.cumulative;
  }
  assert.ok(Math.abs(last - 100) < 0.5, `cumulative share ended at ${last}%`);
});

console.log('\nfunnel');
const funnel = engine.runSpec({ entity: 'inventory', kind: 'funnel', filters }).rows;
check('funnel stages never increase down the list', () => {
  for (let i = 1; i < funnel.length; i++) {
    assert.ok(funnel[i].count <= funnel[i - 1].count,
      `${funnel[i].stage} (${funnel[i].count}) exceeds ${funnel[i - 1].stage} (${funnel[i - 1].count})`);
  }
});
check('the final funnel stage equals the converted count', () => {
  const inv = engine.runSpec({ entity: 'inventory', kind: 'summary', filters });
  assert.strictEqual(funnel[funnel.length - 1].count, inv.current.success);
});

console.log('\nageing');
const aging = engine.runSpec({ entity: 'inventory', kind: 'aging', filters }).rows;
check('every posting lands in exactly one ageing bucket', () => {
  const inv = engine.runSpec({ entity: 'inventory', kind: 'summary', filters });
  assert.strictEqual(aging.reduce((s, b) => s + b.total, 0), inv.current.total);
});
check('faster response converts better than never touching it', () => {
  const fast = aging.find(b => b.bucket === '0-6h');
  const never = aging.find(b => b.bucket === 'Never touched');
  assert.ok(fast.rate > never.rate,
    `0-6h (${fast.rate}%) should beat never-touched (${never.rate}%)`);
});

console.log('\nsupercluster leaderboard');
{
  const mk = (i, sc, over) => ({
    originSuperCluster: sc, createdAt: '2026-05-01T10:00:00', ...over(i)
  });
  const ds = {
    demand: [
      ...Array.from({ length: 20 }, (_, i) => mk(i, 'Delhi NCR', () => ({ demandSource: 'Bot', psa: i < 15 ? 'Asha' : 'Demand_Bot_PSA' }))),
      ...Array.from({ length: 20 }, (_, i) => mk(i, 'Bombay', () => ({ demandSource: 'Bot', psa: i < 5 ? 'Ravi' : 'Demand_Bot_PSA' }))),
      ...Array.from({ length: 4 }, (_, i) => mk(i, 'Tiny', () => ({ demandSource: 'Bot', psa: 'Asha' })))
    ],
    inventory: Array.from({ length: 20 }, (_, i) => mk(i, 'Bombay', () => ({ demandId: i % 15, isCalled: i < 10 }))),
    bids: Array.from({ length: 20 }, (_, i) => mk(i, 'Bombay', () => ({
      isCalled: true, callAt: i < 10 ? '2026-05-01T10:30:00' : '2026-05-01T22:30:00', isConverted: i < 8 || i === 10
    })))
  };
  const out = engine.runSpec({ kind: 'supercluster', filters: {} }, ds);
  check('bot actioned ranks best first and drops clusters under the floor', () => {
    assert.deepStrictEqual(out.botActioned.rows.map(r => [r.key, r.rate]), [['Delhi NCR', 75], ['Bombay', 25]]);
    assert.strictEqual(out.botActioned.belowFloor, 1);
  });
  check('matched demands are counted once each', () => {
    const b = out.matchedCalled.rows[0];
    assert.strictEqual(b.total, 15);
  });
  check('best and worst call bands are found per supercluster', () => {
    const r = out.callTime.find(x => x.key === 'Bombay');
    assert.strictEqual(r.best.band, '09:00–12:00');
    assert.strictEqual(r.worst.band, '21:00–24:00');
  });
  check('supercluster kind is a valid spec', () => {
    assert.ok(require('../api/_specs').KINDS.has('supercluster'));
  });
}

console.log('\nmatching');
const leak = engine.runSpec({ kind: 'leakage', limit: 50, filters }).rows;
check('matchable never exceeds either side of the pair', () => {
  for (const r of leak) {
    assert.ok(r.matchable <= r.unfulfilled && r.matchable <= r.unconverted, `bad matchable on ${r.lane}`);
    assert.equal(r.fulfilled + r.unfulfilled, r.demand, `fulfilled+unfulfilled != demand on ${r.lane}`);
  }
});

const imb = engine.runSpec({ kind: 'imbalance', limit: 50, filters });
check('imbalance sides never overlap on the same lane', () => {
  const d = new Set((imb.demandHeavy || []).map(r => r.lane));
  const s = new Set((imb.supplyHeavy || []).map(r => r.lane));
  for (const lane of d) assert.ok(!s.has(lane), `${lane} appears on both imbalance sides`);
});
check('demand-heavy gaps are demand minus supply', () => {
  for (const r of imb.demandHeavy || []) {
    assert.strictEqual(r.gap, r.demand - r.supply, `bad demand gap on ${r.lane}`);
    assert.ok(r.demand > r.supply, `${r.lane} is not demand-heavy`);
  }
});
check('supply-heavy gaps are supply minus demand', () => {
  for (const r of imb.supplyHeavy || []) {
    assert.strictEqual(r.gap, r.supply - r.demand, `bad supply gap on ${r.lane}`);
    assert.ok(r.supply > r.demand, `${r.lane} is not supply-heavy`);
  }
});

console.log('\ntimeseries');
check('period totals reconcile with the summary total', () => {
  for (const grain of ['day', 'week', 'month']) {
    const ts = engine.runSpec({ entity: 'demand', kind: 'timeseries', grain, filters }).rows;
    const sum = ts.reduce((s, r) => s + r.total, 0);
    assert.strictEqual(sum, summary.current.total, `${grain} grain does not reconcile`);
  }
});

console.log('\nmovers');
check('movers only report periods with comparable volume on both sides', () => {
  const m = engine.runSpec({ entity: 'demand', kind: 'movers', groupBy: 'superClusterLane', limit: 50, filters });
  for (const r of [...m.declining, ...m.improving]) {
    assert.ok(r.total >= 12 && r.prevTotal >= 12, `${r.key} reported on thin volume`);
  }
});

// Bot vs manual. The classification itself is one CASE in _schema.js, but the
// dimension only reaches a user if six files agree it exists: the SQL filter
// target, the spec allowlist, the engine's field map and filter, the snapshot
// projection, and the two front-end key lists. Miss one and the filter is
// silently dropped -- the panel still renders, on the wrong rows.
console.log('\ndemand source (bot vs manual)');
const sourceSplit = engine.runSpec({ entity: 'demand', kind: 'group', groupBy: 'demandSource', limit: 10, filters });

check('every demand is either bot-raised or manual', () => {
  assert.deepStrictEqual(sourceSplit.rows.map(r => r.key).sort(), ['Bot', 'Manual']);
  const sum = sourceSplit.rows.reduce((s, r) => s + r.total, 0);
  assert.strictEqual(sum, summary.current.total, 'the split drops or double-counts demands');
});

check('filtering to one channel returns exactly that channel', () => {
  const bot = sourceSplit.rows.find(r => r.key === 'Bot');
  const only = engine.runSpec({
    entity: 'demand', kind: 'summary', filters: { ...filters, demandSource: ['Bot'] }
  });
  assert.strictEqual(only.current.total, bot.total);
});

check('generic_api is the bot source and an unknown source falls to Manual', () => {
  const sql = S.demandSourceExpr();
  assert.ok(sql, 'demand.source is not mapped in config/schema.json');
  assert.ok(/'generic_api'/.test(sql), 'generic_api is no longer classified as bot-raised');
  assert.ok(/ELSE 'Manual'/.test(sql), 'a source nobody has seen yet must read Manual, never vanish');
});

check('every list that has to know about demandSource does', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const f of ['api/_sql.js', 'api/_specs.js', 'api/_engine.js', 'api/_sync.js',
                   'public/app.js', 'public/chat.js', 'public/index.html']) {
    assert.ok(read(f).includes('demandSource'),
      `${f} does not mention demandSource -- the filter will be dropped without an error`);
  }
});

// Manual vs AI-called inventory. The column is optional, so the interesting
// cases are the two ends: the classifier itself, and what happens while nobody
// has mapped it.
console.log('\ninventory calling funnel');
{
  const dataset = demo.build();
  const f = { from: '2026-06-01', to: '2026-12-31', outcome: 'all' };
  const run = (kind, extra = {}, flt = f, data = dataset) => engine.runSpec({ kind, entity: 'inventory', filters: flt, ...extra }, data);

  check('the funnel runs Called -> Inventory created -> Placed', () => {
    const t = run('invFunnel');
    assert.deepStrictEqual(t.stages.map(s => s.stage), ['Called', 'Inventory created', 'Placed']);
    assert.ok(t.total.called > 0 && t.total.created > 0);
    assert.ok(t.total.placed <= t.total.created);
  });

  check('only AI calls are recorded: Manual has no Called stage and starts at Created', () => {
    const t = run('invFunnel');
    assert.deepStrictEqual(t.channelStages.Manual.map(s => s.stage), ['Inventory created', 'Placed']);
    assert.strictEqual(t.total.channels.Manual.called, null);
    assert.deepStrictEqual(t.channelStages['AI called'].map(s => s.stage), ['Called', 'Inventory created', 'Placed']);
  });

  check('AI + Manual add up to the total for created and placed; Called is the AI calls', () => {
    const { total } = run('invFunnel');
    const ai = total.channels['AI called'], man = total.channels.Manual;
    for (const k of ['created', 'placed']) assert.strictEqual(ai[k] + man[k], total[k], `${k}: AI + Manual != total`);
    assert.strictEqual(total.called, ai.called);
    assert.ok(ai.meaningful <= ai.picked && ai.picked <= ai.called);
  });

  check('AI created is the distinct inventory ids on the calls, however many calls name one', () => {
    const rows = [
      { id: '1', createdDate: '2026-11-01', createdAt: '2026-11-01T10:00', callSource: 'AI called', isPlaced: true },
      { id: '2', createdDate: '2026-11-01', createdAt: '2026-11-01T11:00', callSource: 'AI called', isPlaced: false }
    ];
    const calls = [
      { id: 'a', createdDate: '2026-11-01', inventoryId: '1', isConnected: true, isPicked: true, isMeaningful: true },
      { id: 'b', createdDate: '2026-11-01', inventoryId: '1', isConnected: true, isPicked: true, isMeaningful: false },
      { id: 'c', createdDate: '2026-11-01', inventoryId: '2', isConnected: true, isPicked: true, isMeaningful: true },
      { id: 'd', createdDate: '2026-11-01', inventoryId: null, isConnected: true, isPicked: false, isMeaningful: false }
    ];
    const t = run('invFunnel', {}, f, { invFunnel: rows, outreach: calls });
    assert.strictEqual(t.total.called, 4);
    assert.strictEqual(t.total.created, 2, 'two calls on inventory 1 are one inventory');
    assert.strictEqual(t.total.placed, 1);
    assert.strictEqual(t.total.callToInventoryRate, 50);
    assert.strictEqual(t.total.picked, 3);
    // Metabase card: pick_rate_pct counts any recorded duration (4 of 4), not calls_picked (3).
    assert.strictEqual(t.total.pickRate, 100);
    assert.strictEqual(t.total.meaningfulRate, 50, 'meaningful_answer_rate_pct = meaningful / connected');
    assert.strictEqual(t.total.meaningfulToInventoryRate, 100, 'meaningful_call_to_inventory_pct = inventory created / meaningful');
  });

  check('the All row reads all inventory created per call; AI reads only what the calls created', () => {
    const t = run('invFunnel');
    assert.strictEqual(t.total.createdPerCallRate, Math.round((t.total.created / t.total.called) * 1000) / 10);
    assert.strictEqual(t.total.channels['AI called'].callToInventoryRate, Math.round((t.total.channels['AI called'].created / t.total.called) * 1000) / 10);
    assert.ok(t.total.createdPerCallRate > t.total.channels['AI called'].callToInventoryRate, 'PSA-entered inventory is in the All numerator');
  });

  check('power / non power / untagged lanes add up to the total at every stage', () => {
    const t = run('invFunnel');
    const sum = k => Object.values(t.lanes).reduce((n, l) => n + l[k], 0);
    for (const k of ['called', 'created', 'placed']) assert.strictEqual(sum(k), t.total[k], `${k} across lanes`);
    assert.ok(t.lanes['Power lane'].created > 0 && t.lanes['Non power lane'].created > 0);
  });

  check('a breakdown carries the funnel and sums back to the total', () => {
    const g = run('invFunnelGroup', { groupBy: 'origin', limit: 0 });
    const t = run('invFunnel');
    for (const k of ['called', 'created', 'placed']) {
      assert.strictEqual(g.rows.reduce((n, r) => n + r[k], 0), t.total[k], k);
    }
    assert.throws(() => run('invFunnelGroup', { groupBy: 'matchType' }), /Cannot break the calling funnel down/);
  });

  check('the trend totals to created and called', () => {
    const tr = run('invFunnelTrend', { grain: 'week' });
    const t = run('invFunnel');
    assert.strictEqual(tr.rows.reduce((n, r) => n + r.total, 0), t.total.created);
    assert.strictEqual(tr.rows.reduce((n, r) => n + r.called, 0), t.total.called);
    for (const r of tr.rows) assert.strictEqual(r.total, r.success + r.failed);
  });

  check('filters narrow the funnel; demand-only chips are reported, linked-only chips are flagged', () => {
    const all = run('invFunnel').total.created;
    const power = run('invFunnel', {}, { ...f, laneType: ['Power lane'] });
    assert.ok(power.total.created > 0 && power.total.created < all);
    assert.deepStrictEqual(power.linkedOnlyFilters, ['laneType']);
    const bot = run('invFunnel', {}, { ...f, demandSource: ['Bot'] });
    assert.strictEqual(bot.total.created, all, 'a demand-source chip must not empty an inventory tab');
    assert.deepStrictEqual(bot.ignoredFilters, ['demandSource']);
    const man = run('invFunnel', {}, { ...f, callSource: ['Manual'] });
    assert.strictEqual(man.total.called, 0, 'only AI makes calls');
  });

  check('a snapshot from before the funnel existed says Sync, not zero', () => {
    const r = run('invFunnel', {}, f, { ...dataset, invFunnel: undefined, outreach: undefined });
    assert.ok(r.unavailable && /Sync/.test(r.unavailable));
    const noCalls = run('invFunnel', {}, f, { ...dataset, outreach: undefined });
    assert.strictEqual(noCalls.callsMissing, true, 'missing call data must be flagged, not shown as zero calls');
  });

  check('a failed call query is reported with its error, never shown as zero calls', () => {
    const t = run('invFunnel', {}, f, { ...dataset, outreach: null, outreachError: 'PERMISSION_DENIED: no SELECT on table' });
    assert.strictEqual(t.callsMissing, true);
    assert.match(t.callsError, /PERMISSION_DENIED/);
    assert.ok(t.total.created > 0, 'inventory must still render when only the calls failed');
  });

  check('the response says where the call data ends', () => {
    const t = run('invFunnel', {}, f, { ...dataset, outreachLatest: '2026-10-29' });
    assert.strictEqual(t.callsThrough, '2026-10-29');
  });

  check('the filter chips can reach inventory that never matched a demand', () => {
    const extra = { ...dataset, invFunnel: [...dataset.invFunnel, {
      id: 'X', createdDate: '2026-11-01', createdAt: '2026-11-01T10:00:00Z', psa: 'only.here@example.com',
      callSource: 'Manual', isCalled: false, isPlaced: false, matchedCount: 0, calledCount: 0 }] };
    const opts = engine.filterOptions(f, extra);
    assert.ok(opts.psa.some(o => o.value === 'only.here@example.com'));
  });

  check('the inventory sync query is one row per inventory, driven by TLMS, dated by creation', () => {
    const sql = require('../api/_sync').invFunnelQuery('2026-11-01', '2026-11-12', 5).replace(/\s+/g, ' ');
    assert.ok(/upper\(trim\(coalesce\(entry_type, ''\)\)\) = 'INVENTORY'/.test(sql), 'must read inventory entries, not bids');
    assert.ok(/PARTITION BY id/.test(sql), 'CDC history must collapse to one row per id');
    assert.ok(/to_date\(t\.created_at\) >= to_date\(:p0\)/.test(sql), 'must window on inventory creation');
    assert.ok(/GROUP BY ds\.inventory_id/.test(sql), 'matches must be rolled up before the join, or counts fan out');
    assert.ok(/= 'PLACED' AS isPlaced/.test(sql), 'placed is the TLMS status');
    assert.ok(/IN \('live'\)\s+THEN 'AI called' ELSE 'Manual'/.test(sql), 'AI vs manual comes from the configured inventory types');
  });

  check('the calls sync query reads marketplace calls once each and reads the inventory id off the call', () => {
    const sql = require('../api/_sync').outreachQuery('2026-11-01', '2026-11-12', 5).replace(/\s+/g, ' ');
    assert.ok(/inventory_sourcing_outreach_attempts/.test(sql));
    assert.ok(/get_json_object\(oa\.meta_data, '\$\.source_origin'\) = 'marketplace'/.test(sql), 'training and untagged calls are not marketplace calls');
    assert.ok(/PARTITION BY id/.test(sql) && /NOT IN \('D', 'DELETE'\)/.test(sql), 'CDC history and deletes');
    for (const path of ['inventory_api_response.value', 'inventory_api_response_primary.value', 'inventory_api_response_secondary.value']) {
      assert.ok(sql.includes(path), `missing ${path}`);
    }
    assert.ok(/call_duration > 1/.test(sql) && /call_duration >= 10/.test(sql) && /call_duration >= 0/.test(sql), 'picked, meaningful and connected thresholds');
    assert.ok(/to_date\(oa\.created_at\) >= to_date\(:p0\)/.test(sql), 'dated by the call');
  });

  check('the funnel kinds are allowed by the API gate', () => {
    const specs = require('../api/_specs.js');
    for (const k of ['invFunnel', 'invFunnelGroup', 'invFunnelTrend', 'invFunnelRows']) assert.ok(specs.KINDS.has(k), k);
  });
}

console.log('\ninventory call source (AI vs manual)');
const sumOf = rows => rows.reduce((s, r) => s + r.total, 0);
const callSplit = engine.runSpec({ entity: 'inventory', kind: 'group', groupBy: 'callSource', limit: 0, filters });

check('every inventory match is either agent-created or manual', () => {
  // The source column says whether the AI agent's calling created the
  // inventory; blank means it did not. So there is no third state to carve out.
  assert.deepStrictEqual(callSplit.rows.map(r => r.key).sort(), ['AI called', 'Manual']);
});

check('the two buckets partition every inventory match', () => {
  const byLsp = engine.runSpec({ entity: 'inventory', kind: 'group', groupBy: 'lsp', limit: 0, filters });
  assert.strictEqual(sumOf(callSplit.rows), sumOf(byLsp.rows));
});

check('filtering to AI-called returns exactly those matches', () => {
  const ai = callSplit.rows.find(r => r.key === 'AI called');
  const only = engine.runSpec({
    entity: 'inventory', kind: 'group', groupBy: 'lsp', limit: 0,
    filters: { ...filters, callSource: ['AI called'] }
  });
  assert.strictEqual(sumOf(only.rows), ai.total);
});

check('mapping the column and listing the AI values is the whole switch-on', () => {
  const file = path.join(__dirname, '..', 'config', 'schema.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const prev = process.env.MA_SCHEMA_JSON;
  const reload = () => {
    delete require.cache[require.resolve('../api/_schema.js')];
    return require('../api/_schema.js');
  };
  try {
    cfg.inventory.columns.source = 'source';
    cfg.inventory.aiCallSources = ['robot'];
    process.env.MA_SCHEMA_JSON = JSON.stringify(cfg);
    const sql = reload().callSourceCase('it.source');
    assert.ok(sql, 'mapping the column and listing the AI values did not bring the classifier up');
    assert.ok(/'robot'/.test(sql), 'the configured agent value is not in the classifier');
    assert.ok(/ELSE 'Manual'/.test(sql), 'anything that is not the agent must read Manual');
    assert.ok(!/'Not called'/.test(sql), 'blank means not-agent, not a third bucket');
    // Blank and NULL must both test false rather than blowing up the CASE.
    assert.ok(/coalesce\(cast\(it\.source AS string\), ''\)/.test(sql),
      'a NULL source must fall to Manual, not to NULL');

    // The dangerous state: with no agent values every row would read Manual and
    // look like a finding, so the classifier must refuse to produce SQL at all.
    cfg.inventory.aiCallSources = [];
    process.env.MA_SCHEMA_JSON = JSON.stringify(cfg);
    assert.strictEqual(reload().callSourceCase('it.source'), null,
      'no agent values must stay unavailable, not report 100% manual');

    // The other half, and the one that broke production: the column itself.
    cfg.inventory.columns.source = null;
    cfg.inventory.aiCallSources = ['robot'];
    process.env.MA_SCHEMA_JSON = JSON.stringify(cfg);
    assert.strictEqual(reload().callSourceCase('it.source'), null,
      'no mapped column must stay unavailable, not report 100% manual');
  } finally {
    if (prev === undefined) delete process.env.MA_SCHEMA_JSON;
    else process.env.MA_SCHEMA_JSON = prev;
    reload();
  }
});

check('the TLMS lookup cannot fan an inventory match into several', () => {
  // TLMS is a different grain: one FO-name session can hold several rows per
  // reference_id. Joined raw it would multiply inventory matches and inflate
  // every count on the tab, so the join must reduce to one row per key first.
  const join = S.inventoryLookupJoin('it');
  assert.ok(/GROUP BY reference_id/.test(join), 'the lookup no longer collapses to one row per reference_id');
  assert.ok(/phase2poc_trip_location_mapping_static/.test(join));
  assert.ok(/LEFT JOIN/.test(join), 'an inner join would drop matches TLMS never saw');
});

check('one agent row in a session is enough to call the inventory agent-created', () => {
  // The aggregate matters: min() over the raw source string would let a single
  // blank row in the session hide the agent and undercount the AI side.
  const join = S.inventoryLookupJoin('it');
  assert.ok(/max\(CASE WHEN .*THEN 1 ELSE 0 END\) = 1 AS agent_created/.test(join),
    'agent_created is no longer a max() over the agent test');
  assert.ok(!/min\(lower\(trim\(coalesce\(source/.test(join),
    'source must not fold with min() -- a blank row would mask the agent');
});

check('an unmapped source column names no column and claims no split', () => {
  // This is the regression that took Inventory and FO App bids to zero: the
  // lookup fell back to a hardcoded `source`, TLMS had no such column, both
  // queries failed, and runSync's try/catch stored the failures as empty rows.
  const join = S.inventoryLookupJoin('it');
  assert.ok(!/`source`/.test(join),
    'the lookup names a source column that config says is not mapped');
  assert.ok(/max\(CASE WHEN false THEN 1 ELSE 0 END\) = 1 AS agent_created/.test(join),
    'with no column mapped the agent flag must be a literal false, not a column test');
  assert.strictEqual(S.callSourceFromFlag('it.agent_created'), null,
    'an always-false flag must yield no classification at all, not 100% Manual');
});

check('the unsynced fallback does not pretend to offer the split', () => {
  // The classification needs the TLMS join; live SQL queries demand_supply on
  // its own. Offering the dimension there would fail at query time instead.
  assert.strictEqual(S.callSourceExpr(), null);
  assert.ok(!S.availableDimensions('inventory').callSource);
});

check('the call-source filter leaves the demand side alone', () => {
  // A demand row has no call to attribute, and _sql.js resolves this filter to
  // nothing for demand. If the in-memory engine applied it anyway, every demand
  // panel would read zero the moment the chip was used.
  const before = engine.runSpec({ entity: 'demand', kind: 'summary', filters });
  const after = engine.runSpec({
    entity: 'demand', kind: 'summary', filters: { ...filters, callSource: ['AI called'] }
  });
  assert.strictEqual(after.current.total, before.current.total);
});

check('a failed inventory or bids sync is reported, not shown as zero', () => {
  // runSync catches these two so demand survives, and stores [] for the entity.
  // Without a warning the tab reads zero and looks like a finding. Assert the
  // captured error actually reaches the Setup tab.
  const sync = fs.readFileSync(path.join(__dirname, '..', 'api', '_sync.js'), 'utf8');
  const meta = fs.readFileSync(path.join(__dirname, '..', 'api', 'meta.js'), 'utf8');
  for (const key of ['inventoryError', 'bidsError']) {
    assert.ok(sync.includes(key), `_sync.js no longer captures ${key}`);
    assert.ok(meta.includes(`snapshotMeta?.${key}`),
      `meta.js does not surface ${key} — a failed query would read as zero rows`);
  }
});

check('every list that has to know about callSource does', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const f of ['api/_sql.js', 'api/_specs.js', 'api/_engine.js', 'api/_sync.js',
                   'public/app.js', 'public/chat.js', 'public/index.html']) {
    assert.ok(read(f).includes('callSource'),
      `${f} does not mention callSource -- the filter will be dropped without an error`);
  }
});

// The allowlist in api/_specs.js is a third copy of the metric list, beside the
// engines that implement them and the frontend that asks for them. A kind that
// falls out of step is rejected at the gate and the panel reads "Unsupported
// metric" even though the implementation is right there -- which is exactly how
// officeHours shipped broken. Compare the three by reading the source.
function metricKinds() {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const kindsBlock = /const KINDS = new Set\(\[([\s\S]*?)\]\)/.exec(read('api/_specs.js'));
  assert.ok(kindsBlock, 'api/_specs.js no longer declares KINDS — the allowlist guard is blind');
  const allowed = new Set(
    (kindsBlock[1].match(/'([a-zA-Z]+)'/g) || []).map(s => s.replace(/'/g, '')));
  const implemented = new Set(
    (read('api/_engine.js').match(/^    case '([a-zA-Z]+)':/gm) || [])
      .map(s => s.replace(/.*'([a-zA-Z]+)'.*/, '$1')));
  const requested = new Set(
    (read('public/app.js').match(/kind: '([a-zA-Z]+)'/g) || [])
      .map(s => s.replace(/.*'([a-zA-Z]+)'.*/, '$1')));
  return { allowed, implemented, requested };
}

console.log('\nmetric allowlist');
const kinds = metricKinds();
check('every metric the frontend requests is allowed by the API', () => {
  const missing = [...kinds.requested].filter(k => !kinds.allowed.has(k));
  assert.deepStrictEqual(missing, [],
    `the frontend asks for ${missing.join(", ")} but api/_specs.js rejects it`);
});
check('every allowed metric is implemented by the engine', () => {
  const orphaned = [...kinds.allowed].filter(k => !kinds.implemented.has(k));
  assert.deepStrictEqual(orphaned, [],
    `api/_specs.js allows ${orphaned.join(", ")} but _engine.js does not implement it`);
});

// The snapshot cache is only safe if a restored dataset produces byte-identical
// metrics to the one it was written from. gzip, chunking and JSON round trips
// all sit between the two.
async function snapshotChecks() {
  console.log('\nsnapshot cache');
  const original = demo.build();

  const meta = await store.writeSnapshot(original, { window: filters, rows: {
    demand: original.demand.length, inventory: original.inventory.length
  } });
  check('snapshot is written in more than one chunk at this chunk size', () => {
    assert.ok(meta.chunks > 1, `expected multiple chunks, got ${meta.chunks}`);
    assert.ok(meta.storedBytes < meta.rawBytes, 'compression did not reduce the payload');
  });

  const restored = await store.readSnapshot();
  check('snapshot reads back with every row intact', () => {
    assert.ok(restored, 'nothing came back from the store');
    assert.strictEqual(restored.dataset.demand.length, original.demand.length);
    assert.strictEqual(restored.dataset.inventory.length, original.inventory.length);
    assert.deepStrictEqual(restored.dataset.demand[0], original.demand[0]);
  });

  check('every metric is identical when computed from the restored snapshot', () => {
    const specs = [
      { entity: 'demand', kind: 'summary' },
      { entity: 'demand', kind: 'group', groupBy: 'lane', limit: 20 },
      { entity: 'demand', kind: 'timeseries', grain: 'week' },
      { entity: 'demand', kind: 'reasons', limit: 20 },
      { entity: 'inventory', kind: 'funnel' },
      { entity: 'inventory', kind: 'aging' },
      { entity: 'inventory', kind: 'group', groupBy: 'psa', limit: 20 },
      { entity: 'demand', kind: 'movers', groupBy: 'lane', limit: 10 },
      { kind: 'leakage', limit: 20 },
      { entity: 'demand', kind: 'heatmap', grain: 'week', limit: 8 }
    ];
    for (const spec of specs) {
      const a = engine.runSpec({ ...spec, filters }, original);
      const b = engine.runSpec({ ...spec, filters }, restored.dataset);
      assert.deepStrictEqual(b, a, `${spec.kind}${spec.groupBy ? '/' + spec.groupBy : ''} differs after a cache round trip`);
    }
  });

  check('filter options survive the round trip', () => {
    assert.deepStrictEqual(
      engine.filterOptions(filters, restored.dataset),
      engine.filterOptions(filters, original));
  });

  await store.clearSnapshot();
  const afterClear = await store.readSnapshot();
  check('clearing the cache leaves nothing behind', () => {
    assert.strictEqual(afterClear, null);
  });

  bidsParityChecks();
  exportChecks();
}

function bidsParityChecks() {
  console.log('\nFO App bids query');
  const { bidsQuery } = require('../api/_sync.js');
  const sql = bidsQuery('2026-04-01', '2026-10-09', 1000);
  const flat = sql.replace(/\s+/g, ' ');
  check('bids are driven from demand_supply, as the Metabase question is', () => {
    assert.ok(/FROM `[^`]*`\.`[^`]*`\.`phase2poc_demand_supply` ds LEFT JOIN/.test(flat), 'FROM must be demand_supply');
    assert.ok(!/FROM `[^`]*`\.`[^`]*`\.`phase2poc_trip_location_mapping_static` mb/.test(flat),
      'TLMS must not drive the row set');
  });
  check('the row set is FO_APP bids windowed on ds.created_at', () => {
    assert.ok(flat.includes("upper(trim(coalesce(ds.original_source_bidding, ''))) = 'FO_APP'"));
    assert.ok(flat.includes('to_date(ds.created_at) >= to_date(:p0)'));
    assert.ok(flat.includes('to_date(ds.created_at) <= to_date(:p1)'));
  });
  check('placed needs placement available, placed-by-FT status and a non-call lsp', () => {
    const placed = /is_placement_available AS string\)\)\) IN \([^)]*\) AND upper\(trim\(coalesce\(d\.status, ''\)\)\) = 'VEHICLE_PLACED_BY_FT' AND lower\(coalesce\(d\.lsp, ''\)\) NOT LIKE '%call%'/;
    assert.ok(placed.test(flat), 'the three-part placed rule is missing');
    // The rule is inlined wherever a placed bid is tested; a bare status test
    // anywhere would let a non-call/placement-less bid count as converted.
    const tests = flat.split("= 'VEHICLE_PLACED_BY_FT'").slice(1);
    assert.ok(tests.length >= 5, 'expected the placed rule at every conversion site');
    assert.ok(tests.every(t => t.startsWith(" AND lower(coalesce(d.lsp, '')) NOT LIKE '%call%'")),
      'status is tested outside the shared placed rule');
  });
  check('TLMS is deduplicated per reference so it cannot multiply bids', () => {
    assert.ok(/QUALIFY row_number\(\) OVER \(PARTITION BY reference_id/.test(flat));
    assert.ok(/LEFT JOIN \(SELECT \* FROM/.test(flat));
  });
}

function exportChecks() {
  console.log('\nexport');
  const exporter = require('../api/_export.js');
  const data = demo.build();
  const f = { ...filters, outcome: 'all' };
  const join = it => [...it].join('');
  const parseCsv = text => {
    // Minimal RFC 4180 reader, enough to prove quoting survives a round trip.
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"') q = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
    return rows;
  };

  check('export returns exactly the rows the dashboard filters select', () => {
    const rows = exporter.selectRows(data, 'demand', f);
    assert.strictEqual(rows.length, summary.current.total);
    const only = exporter.selectRows(data, 'demand', { ...f, outcome: 'fail' });
    assert.strictEqual(only.length, summary.current.failed);
  });
  check('CSV has one line per row plus a header, and every column survives', () => {
    const rows = exporter.selectRows(data, 'inventory', f);
    const csv = join(exporter.chunks(rows, 'csv'));
    assert.ok(csv.startsWith('\uFEFF'), 'missing the Excel UTF-8 marker');
    const parsed = parseCsv(csv.slice(1));
    assert.strictEqual(parsed.length, rows.length + 1);
    assert.deepStrictEqual(parsed[0], exporter.columnsOf(rows));
    assert.ok(parsed.every(r => r.length === parsed[0].length), 'a row has the wrong number of cells');
  });
  check('JSON is a valid array of the same rows with one shape throughout', () => {
    const rows = exporter.selectRows(data, 'demand', f);
    const out = JSON.parse(join(exporter.chunks(rows, 'json')));
    assert.strictEqual(out.length, rows.length);
    assert.strictEqual(out[0].id, rows[0].id);
    assert.deepStrictEqual(Object.keys(out[0]), Object.keys(out[out.length - 1]));
  });
  check('an empty selection is still a valid file', () => {
    assert.deepStrictEqual(JSON.parse(join(exporter.chunks([], 'json'))), []);
    assert.strictEqual(join(exporter.chunks([], 'csv')), '\uFEFF\r\n');
  });
  check('CSV quotes commas, quotes and newlines, and defuses spreadsheet formulas', () => {
    assert.strictEqual(exporter.csvCell('a,b'), '"a,b"');
    assert.strictEqual(exporter.csvCell('say "hi"'), '"say ""hi"""');
    assert.strictEqual(exporter.csvCell('line1\nline2'), '"line1\nline2"');
    assert.strictEqual(exporter.csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
    assert.strictEqual(exporter.csvCell('@cmd'), "'@cmd");
    assert.strictEqual(exporter.csvCell(-12.5), '-12.5');
    assert.strictEqual(exporter.csvCell('-12.5'), '-12.5');
    assert.strictEqual(exporter.csvCell(null), '');
    assert.strictEqual(exporter.csvCell(false), 'false');
  });
  check('columns missing from some rows are kept, not dropped', () => {
    const cols = exporter.columnsOf([{ a: 1 }, { a: 2, b: 3 }]);
    assert.deepStrictEqual(cols, ['a', 'b']);
    assert.deepStrictEqual(JSON.parse(join(exporter.chunks([{ a: 1 }, { a: 2, b: 3 }], 'json'))),
      [{ a: 1, b: null }, { a: 2, b: 3 }]);
  });
  check('the filename carries the entity and date range', () => {
    assert.strictEqual(exporter.filename('inventory', 'csv', { from: '2026-09-01', to: '2026-09-30' }),
      'marketplace-inventory-2026-09-01_to_2026-09-30.csv');
  });
}

// ---------------------------------------------------------------------------
// Access control
//
// Every privileged route must agree with /api/auth/me about who is admin. The
// UI enables Sync and the SQL console from what /api/auth/me reports, so a
// route that gates differently gives you either a button you can press and a
// 401 behind it, or a greyed-out button over an endpoint that would have
// allowed you through.
// ---------------------------------------------------------------------------
async function accessControlChecks() {
  console.log('\naccess control');
  const auth = require('../api/_auth.js');
  const AUTH_ENV = [
    'SESSION_SECRET', 'GOOGLE_OAUTH_CLIENT_ID', 'BASIC_AUTH_USER',
    'BASIC_AUTH_PASSWORD', 'ADMIN_EMAILS', 'MA_DEV_ALLOW_ANONYMOUS', 'VERCEL'
  ];
  const saved = Object.fromEntries(AUTH_ENV.map(k => [k, process.env[k]]));
  const restore = () => {
    for (const k of AUTH_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  const only = env => {
    for (const k of AUTH_ENV) delete process.env[k];
    Object.assign(process.env, env);
  };
  const basicReq = (user, pass) => ({
    headers: { authorization: 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64') }
  });
  const fakeRes = () => {
    const r = { code: null, body: null };
    r.status = c => { r.code = c; return r; };
    r.json = b => { r.body = b; return r; };
    r.setHeader = () => {};
    return r;
  };

  const SHARED = { BASIC_AUTH_USER: 'ft', BASIC_AUTH_PASSWORD: 'pw', SESSION_SECRET: 's'.repeat(32) };

  try {
    await checkAsync('with only a shared password, holding it is admin', async () => {
      only(SHARED);
      const id = await auth.resolveIdentity(basicReq('ft', 'pw'));
      assert.strictEqual(id.authenticated, true);
      assert.strictEqual(id.role, 'admin', 'the shared password must grant admin when there is no OAuth');
      assert.ok(auth.requireAdmin(basicReq('ft', 'pw'), fakeRes()), 'requireAdmin must accept the shared password');
    });

    await checkAsync('a wrong shared password is nobody', async () => {
      only(SHARED);
      assert.strictEqual((await auth.resolveIdentity(basicReq('ft', 'nope'))).role, 'anonymous');
      const res = fakeRes();
      assert.strictEqual(auth.requireAdmin(basicReq('ft', 'nope'), res), null);
      assert.strictEqual(res.code, 401);
    });

    await checkAsync('once OAuth is configured the shared password drops to viewer', async () => {
      only({ ...SHARED, GOOGLE_OAUTH_CLIENT_ID: 'client', ADMIN_EMAILS: 'someone@freighttiger.com' });
      assert.strictEqual((await auth.resolveIdentity(basicReq('ft', 'pw'))).role, 'viewer');
      assert.strictEqual(auth.requireAdmin(basicReq('ft', 'pw'), fakeRes()), null);
    });
  } finally {
    restore();
  }

  check('privileged routes gate through requireAdmin rather than their own check', () => {
    for (const file of ['sync.js', 'sql.js', 'catalog.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'api', file), 'utf8');
      assert.ok(/requireAdmin\(req, res\)/.test(src), `api/${file} does not call requireAdmin`);
      assert.ok(!/isAdmin\(session\.email\)/.test(src),
        `api/${file} hand-rolls a session admin check, so it will refuse the shared password`);
    }
  });

  check('/api/auth/me reports the role from the same resolver', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'auth', 'me.js'), 'utf8');
    assert.ok(/resolveIdentity\(req\)/.test(src), 'me.js must use resolveIdentity');
    assert.ok(!/getRole\(session\?\.email\)/.test(src),
      'me.js reads the session directly, so basic-auth users report as anonymous and the UI greys out Sync');
  });
}

// ---------------------------------------------------------------------------
// Assistant
//
// The chat lets a language model choose what to query. These assert the two
// things that keeps safe: the model can only name what the schema maps, and
// whatever it returns goes through the same validator the dashboard uses. The
// end-to-end check runs a whole turn against a stubbed gateway -- no network,
// no key -- so the planner/executor/phraser contract is covered on every run.
// ---------------------------------------------------------------------------
async function assistantChecks() {
  console.log('\nassistant');
  const specs = require('../api/_specs.js');
  const askMod = require('../api/_ask.js');
  const llmMod = require('../api/_llm.js');

  check('metrics.js uses the shared validator rather than its own copy', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'metrics.js'), 'utf8');
    assert.ok(/require\('\.\/_specs\.js'\)/.test(src), 'metrics.js must require _specs.js');
    assert.ok(!/function sanitiseSpec/.test(src),
      'metrics.js defines its own sanitiseSpec again — the chat and the dashboard would drift apart');
  });

  // The fixture must be the shape /api/filters really returns -- rows of
  // { value, count } -- or this suite passes while the live card is empty.
  const realOptions = engine.filterOptions({ from: '2026-06-01', to: '2026-09-17' }, demo.build());
  const card = askMod.capabilityCard({
    today: '2026-09-26',
    window: { from: '2026-06-01', to: '2026-09-17' },
    options: realOptions,
    mode: 'demo'
  });

  check('the capability card describes every metric the API allows', () => {
    for (const kind of specs.KINDS) {
      assert.ok(card.includes(`  ${kind} —`), `the card never mentions "${kind}", so the planner cannot pick it`);
    }
  });

  check('the card offers only dimensions the schema actually maps', () => {
    const demandLine = /demand: (.+)/.exec(card);
    assert.ok(demandLine, 'no demand dimension line in the card');
    const offered = demandLine[1].split(', ').map(s => s.split(' ')[0]);
    const mapped = S.availableDimensions('demand');
    for (const key of offered) {
      assert.ok(mapped[key], `the card offers "${key}" but config/schema.json does not map it`);
    }
  });

  check('the card lists real filter values, not an empty placeholder', () => {
    assert.ok(!card.includes('(no filter values loaded)'),
      'the card has no filter values — the option row shape changed and the planner is flying blind');
    const lspRow = /^ {2}lsp: (.+)$/m.exec(card);
    assert.ok(lspRow, 'no lsp filter line in the card');
    const offered = lspRow[1].split(' | ')[0];
    const real = realOptions.lsp.map(o => o.value);
    assert.ok(real.includes(offered), `the card offers lsp "${offered}", which is not a value in the data`);
  });

  check('unfulfilment reasons reach the card despite their per-entity option key', () => {
    assert.ok(/^ {2}reason: .+/m.test(card),
      'filterOptions returns reasons under demandReason; the card must still offer them as "reason"');
  });

  check('a plausible plan survives validation', () => {
    const out = askMod.validatePlan({
      intent: 'worst lanes by unfulfilled volume',
      specs: [{ entity: 'demand', kind: 'group', groupBy: 'lsp', limit: 5, filters: { from: '2026-08-01', to: '2026-08-31', outcome: 'fail' } }]
    }, {});
    assert.strictEqual(out.specs.length, 1);
    assert.strictEqual(out.specs[0].kind, 'group');
    assert.strictEqual(out.specs[0].filters.from, '2026-08-01');
    assert.strictEqual(out.specs[0].filters.outcome, 'fail');
  });

  check('an invented metric is rejected', () => {
    assert.throws(
      () => askMod.validatePlan({ specs: [{ entity: 'demand', kind: 'profitByQuarter' }] }, {}),
      /Unsupported metric/);
  });

  check('an unmapped dimension is rejected rather than silently dropped', () => {
    assert.throws(
      () => askMod.validatePlan({ specs: [{ entity: 'demand', kind: 'group', groupBy: 'driverMoodScore' }] }, {}),
      /not a demand dimension/);
  });

  check('an unknown filter key is rejected, not silently dropped', () => {
    // The dangerous case: the spec still runs, but unfiltered, while the
    // phraser is told the question was about one carrier.
    assert.throws(
      () => askMod.validatePlan({
        intent: 'demand for carrier Foo',
        specs: [{ entity: 'demand', kind: 'summary', filters: { from: '2026-06-01', to: '2026-09-17', carrier: ['Foo Logistics'] } }]
      }, {}),
      /Unknown filter: carrier/);
  });

  check('the real filter keys are still accepted', () => {
    const out = askMod.validatePlan({
      specs: [{ entity: 'demand', kind: 'summary', filters: { from: '2026-06-01', to: '2026-09-17', lsp: ['Shree Roadlines'], outcome: 'fail' } }]
    }, {});
    assert.deepStrictEqual(out.specs[0].filters.lsp, ['Shree Roadlines']);
  });

  check('a truncated snapshot reports the coverage it really has', () => {
    const src = {
      mode: 'cached',
      snapshot: {
        window: { from: '2026-01-01', to: '2026-09-17' },
        truncated: { demand: true },
        covers: { demandFrom: '2026-05-04', inventoryFrom: '2026-04-02', bidsFrom: '2026-04-30' }
      }
    };
    const w = askMod.coveredWindow(src, {});
    assert.strictEqual(w.from, '2026-05-04', 'must use the latest entity start, not the requested one');
    assert.strictEqual(w.to, '2026-09-17');
    assert.strictEqual(w.truncated, true);

    const whole = askMod.coveredWindow(
      { mode: 'cached', snapshot: { window: { from: '2026-01-01', to: '2026-09-17' } } }, {});
    assert.strictEqual(whole.from, '2026-01-01', 'an untruncated sync keeps its requested window');
    assert.ok(!whole.truncated);
  });

  check('the card warns the planner off dates a truncated sync never pulled', () => {
    const warned = askMod.capabilityCard({
      today: '2026-09-26',
      window: { from: '2026-05-04', to: '2026-09-17', truncated: true },
      options: realOptions,
      mode: 'cached'
    });
    assert.ok(/hit its row limit/.test(warned), 'a truncated window must say so in the card');
  });

  check('a clarification passes through instead of becoming a query', () => {
    const out = askMod.validatePlan({ clarify: 'Which month did you mean?' }, {});
    assert.strictEqual(out.clarify, 'Which month did you mean?');
    assert.ok(!out.specs);
  });

  check('the planner cannot widen a scan past the spec limits', () => {
    const out = askMod.validatePlan({
      specs: [{ entity: 'demand', kind: 'rows', limit: 999999, filters: { from: '2026-01-01', to: '2026-09-01' } }]
    }, {});
    assert.strictEqual(out.specs[0].limit, 2000);
  });

  check('only the first few specs of an over-long plan are run', () => {
    const many = Array.from({ length: 10 }, () => ({ entity: 'demand', kind: 'summary' }));
    const out = askMod.validatePlan({ specs: many }, {});
    assert.strictEqual(out.specs.length, askMod.MAX_PLAN_SPECS);
  });

  check('the phraser payload is trimmed but keeps its numbers', () => {
    const big = { rows: Array.from({ length: 50 }, (_, i) => ({ key: `lane-${i}`, total: i, rate: 12.345 })) };
    const small = askMod.shrinkPayload(big);
    assert.strictEqual(small.rows.length, 8);
    assert.strictEqual(small.rows[0].key, 'lane-0');
    assert.strictEqual(small.rows[3].rate, 12.3, 'rates should round to one decimal, not be dropped');
    assert.ok(small.rows_truncated.includes('50 rows total'));
  });

  // A whole turn with the gateway stubbed. The planner returns a spec, the
  // engine computes it for real, and the phraser is handed the result -- so
  // this fails if the spec shape, the executor or the payload contract breaks.
  const realChat = llmMod.chat;
  try {
    let phrasePrompt = null;
    llmMod.chat = async ({ messages }) => {
      const isPlan = messages[0].content.startsWith('You turn questions');
      if (isPlan) {
        return { text: '```json\n{"intent":"fill rate","specs":[{"id":"a","entity":"demand","kind":"summary","filters":{"from":"2026-06-01","to":"2026-09-17"}}]}\n```' };
      }
      phrasePrompt = messages[1].content;
      return { text: 'Fill rate was 68.9% over the window.' };
    };

    const turn = await askMod.ask({ question: 'what is the fill rate?', filters: {} });

    check('a full turn plans, executes and phrases', () => {
      assert.strictEqual(turn.specs.length, 1);
      assert.strictEqual(turn.specs[0].kind, 'summary');
      assert.ok(turn.answer.includes('68.9'));
    });

    check('the phraser is given engine numbers, never the raw dataset', () => {
      assert.ok(phrasePrompt, 'the phraser was never called');
      assert.ok(/"total":\d+/.test(phrasePrompt), 'computed totals should reach the phraser');
      assert.ok(phrasePrompt.length < 6000, `the phraser prompt is ${phrasePrompt.length} chars — the dataset is leaking into it`);
      assert.ok(!/createdDate/.test(phrasePrompt), 'raw row fields reached the phraser');
    });

    check('row-level answers deep-link to the tab that shows rows', () => {
    // chat.js is a browser IIFE, so assert on its routing table. Only the
    // explorer renders kind:'rows' -- app.js requests it from renderExplore.
    const chatSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'chat.js'), 'utf8');
    assert.ok(/spec\.kind === 'rows'\) return 'explore'/.test(chatSrc),
      "kind 'rows' must route to the explorer; the Demand tab has no row panel");
    const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const exploreStart = appSrc.indexOf('async function renderExplore');
    assert.ok(exploreStart > 0 && appSrc.slice(exploreStart, exploreStart + 2500).includes("kind: 'rows'"),
      'renderExplore no longer requests rows — the chat routing assumption is stale');
  });

  check('fenced JSON from a chatty model still parses', () => {
      const parsed = llmMod.parseJsonObject('Sure!\n```json\n{"a":1}\n```');
      assert.strictEqual(parsed.a, 1);
    });

    check('a gateway URL is accepted with or without its /v1 suffix', () => {
      assert.strictEqual(llmMod.completionsUrl('https://gw/v1'), 'https://gw/v1/chat/completions');
      assert.strictEqual(llmMod.completionsUrl('https://gw'), 'https://gw/v1/chat/completions');
      assert.strictEqual(llmMod.completionsUrl('https://gw/v1/chat/completions'), 'https://gw/v1/chat/completions');
    });
  } finally {
    llmMod.chat = realChat;
  }
}

// ---------------------------------------------------------------------------
// CM dashboard embed (Clerk)
//
// The dashboard can be framed by the CM dashboard and signed in with a Clerk
// session token. Everything here is off unless CLERK_ISSUER is set, so the first
// group asserts the existing behaviour is untouched; the rest drive the token
// checks in api/_clerk.js and their Web Crypto twin in middleware.js with the
// same tokens, signed by a throw-away RSA key behind a stubbed JWKS endpoint.
// ---------------------------------------------------------------------------
async function embedChecks() {
  console.log('\nCM dashboard embed (Clerk)');
  const nodeCrypto = require('crypto');
  const auth = require('../api/_auth.js');
  const clerk = require('../api/_clerk.js');

  const ENV = ['CLERK_ISSUER', 'ALLOWED_EMAIL_DOMAIN', 'SESSION_SECRET', 'BASIC_AUTH_USER', 'BASIC_AUTH_PASSWORD',
    'GOOGLE_OAUTH_CLIENT_ID', 'ADMIN_EMAILS', 'MA_DEV_ALLOW_ANONYMOUS', 'VERCEL', 'CRON_SECRET'];
  const savedEnv = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
  const realFetch = global.fetch;
  const only = env => {
    for (const k of ENV) delete process.env[k];
    Object.assign(process.env, env);
    clerk.resetCache();
  };

  const ISS = 'https://clerk.example.test';
  const KID = 'ins_test_key';
  const SECRET = 's'.repeat(40);
  const pair = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const stranger = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: KID, use: 'sig', alg: 'RS256' };

  let jwksFetches = 0;
  let jwksDown = false;
  global.fetch = async url => {
    if (String(url) !== `${ISS}/.well-known/jwks.json`) throw new Error('unexpected fetch ' + url);
    jwksFetches++;
    if (jwksDown) throw new Error('issuer unreachable');
    return { ok: true, json: async () => ({ keys: [jwk] }) };
  };

  const b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
  const now = () => Math.floor(Date.now() / 1000);
  const claims = (over = {}) => ({ iss: ISS, sub: 'user_1', email: 'Asha@FreightTiger.com', exp: now() + 60, ...over });
  const mint = (payload, { kid = KID, alg = 'RS256', key = pair.privateKey } = {}) => {
    const head = b64({ alg, typ: 'JWT', kid });
    const body = b64(payload);
    const sig = alg === 'RS256'
      ? nodeCrypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')
      : 'c2lnbmF0dXJl';
    return `${head}.${body}.${sig}`;
  };
  const GOOD = () => mint(claims());

  const fakeRes = () => {
    const r = { code: null, body: null, headers: {} };
    r.status = c => { r.code = c; return r; };
    r.json = b => { r.body = b; return r; };
    r.setHeader = (k, v) => { r.headers[k] = v; };
    return r;
  };
  const bearerReq = token => ({ headers: { authorization: `Bearer ${token}` } });
  const cookieOf = setCookie => /^ma_session=[^;]+/.exec(setCookie)[0];

  // The Edge middleware is an ES module that only Vercel can load, so evaluate
  // its source as a function here.
  const loadMiddleware = () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'middleware.js'), 'utf8')
      .replace('export const config', 'const config')
      .replace('export default async function middleware', 'async function middleware');
    return new Function('process', 'crypto', 'fetch', 'Response', 'AbortSignal', 'TextEncoder', 'TextDecoder', 'atob', 'URL',
      `${src}\nreturn { middleware, config };`)(
      process, nodeCrypto.webcrypto, (...a) => global.fetch(...a), Response, AbortSignal, TextEncoder, TextDecoder, atob, URL);
  };
  const mw = (url, { method = 'GET', headers = {} } = {}) => new Request(url, { method, headers });
  const SITE = 'https://analytics.example.test';
  const BASIC = { BASIC_AUTH_USER: 'ft', BASIC_AUTH_PASSWORD: 'pw', SESSION_SECRET: SECRET };
  const EMBED_ON = { ...BASIC, CLERK_ISSUER: ISS };

  try {
    // ---- nothing changes while CLERK_ISSUER is unset -----------------------
    await checkAsync('off by default: a Clerk token is ignored and nothing is fetched', async () => {
      only(BASIC);
      const before = jwksFetches;
      assert.strictEqual(clerk.isConfigured(), false);
      assert.strictEqual(await clerk.verifyClerkToken(GOOD()), null);
      const res = fakeRes();
      assert.strictEqual(await auth.requireAccess(bearerReq(GOOD()), res), null, 'a Bearer token must not open the API');
      assert.strictEqual(res.code, 401);
      assert.strictEqual((await auth.resolveIdentity(bearerReq(GOOD()))).authenticated, false);
      assert.strictEqual(jwksFetches, before, 'the issuer must not be contacted while the feature is off');
    });

    await checkAsync('off by default: the middleware gate is the same Basic Auth prompt', async () => {
      only(BASIC);
      const { middleware } = loadMiddleware();
      const denied = await middleware(mw(`${SITE}/?embed=1&clerkToken=${GOOD()}`));
      assert.strictEqual(denied.status, 401);
      assert.match(denied.headers.get('WWW-Authenticate'), /^Basic realm=/);
      const basic = 'Basic ' + Buffer.from('ft:pw').toString('base64');
      assert.strictEqual(await middleware(mw(`${SITE}/`, { headers: { authorization: basic } })), undefined);
      assert.strictEqual(await middleware(mw(`${SITE}/api/health`)), undefined);
      only({ ...BASIC, CRON_SECRET: 'cron' });
      assert.strictEqual(await middleware(mw(`${SITE}/api/sync`, { method: 'POST', headers: { authorization: 'Bearer cron' } })), undefined);
      only({});
      assert.strictEqual(await loadMiddleware().middleware(mw(`${SITE}/`)), undefined, 'no Basic Auth configured: still open');
    });

    // ---- token verification (api/_clerk.js) --------------------------------
    await checkAsync('a valid token yields the lower-cased email', async () => {
      only(EMBED_ON);
      const id = await clerk.verifyClerkToken(GOOD());
      assert.strictEqual(id.email, 'asha@freighttiger.com');
      assert.strictEqual(id.sub, 'user_1');
    });

    await checkAsync('the signing key is fetched once and cached', async () => {
      only(EMBED_ON);
      const before = jwksFetches;
      await clerk.verifyClerkToken(GOOD());
      await clerk.verifyClerkToken(GOOD());
      assert.strictEqual(jwksFetches - before, 1);
    });

    await checkAsync('every way a token can be wrong is refused', async () => {
      only(EMBED_ON);
      const refuse = async (label, token) =>
        assert.strictEqual(await clerk.verifyClerkToken(token), null, label);
      await refuse('expired', mint(claims({ exp: now() - 60 })));
      await refuse('not yet valid', mint(claims({ nbf: now() + 600 })));
      await refuse('wrong issuer', mint(claims({ iss: 'https://clerk.evil.test' })));
      await refuse('no email', mint(claims({ email: undefined })));
      await refuse('wrong domain', mint(claims({ email: 'x@example.com' })));
      await refuse('domain suffix trick', mint(claims({ email: 'x@evilfreighttiger.com' })));
      await refuse('two @ signs', mint(claims({ email: 'a@b@freighttiger.com' })));
      await refuse('no exp', mint(claims({ exp: undefined })));
      await refuse('signed by another key', mint(claims(), { key: stranger.privateKey }));
      await refuse('alg none', mint(claims(), { alg: 'none' }));
      await refuse('alg HS256', mint(claims(), { alg: 'HS256' }));
      await refuse('no kid match', mint(claims(), { kid: 'someone_else' }));
      await refuse('payload tampered', (() => { const [h, , s] = GOOD().split('.'); return `${h}.${b64(claims({ email: 'boss@freighttiger.com', exp: now() + 9999 }))}.${s}`; })());
      await refuse('not a jwt', 'abc.def');
      await refuse('empty', '');
      await refuse('oversized', 'a'.repeat(9000));
      await refuse('undefined', undefined);
    });

    await checkAsync('the allowed domain follows ALLOWED_EMAIL_DOMAIN', async () => {
      only({ ...EMBED_ON, ALLOWED_EMAIL_DOMAIN: 'example.com' });
      assert.strictEqual(await clerk.verifyClerkToken(GOOD()), null);
      assert.strictEqual((await clerk.verifyClerkToken(mint(claims({ email: 'x@example.com' })))).email, 'x@example.com');
    });

    await checkAsync('junk key ids cannot make the server hammer the issuer', async () => {
      only(EMBED_ON);
      await clerk.verifyClerkToken(GOOD());
      const before = jwksFetches;
      for (let i = 0; i < 6; i++) await clerk.verifyClerkToken(mint(claims(), { kid: 'junk' + i }));
      assert.ok(jwksFetches - before <= 1, `${jwksFetches - before} refetches for six junk tokens`);
    });

    await checkAsync('an unreachable issuer refuses the token instead of throwing', async () => {
      only(EMBED_ON);
      jwksDown = true;
      try { assert.strictEqual(await clerk.verifyClerkToken(GOOD()), null); } finally { jwksDown = false; }
    });

    await checkAsync('the issuer must be https (or a local stub)', async () => {
      for (const [value, ok] of [['http://clerk.example.test', false], ['ftp://x', false], ['clerk.example.test', false],
        ['http://localhost:3000', true], [ISS + '/', true]]) {
        only({ CLERK_ISSUER: value });
        assert.strictEqual(clerk.isConfigured(), ok, value);
      }
    });

    // ---- the API ------------------------------------------------------------
    await checkAsync('a valid Bearer token opens the API as a viewer; a bad one does not', async () => {
      only(EMBED_ON);
      const principal = await auth.requireAccess(bearerReq(GOOD()), fakeRes());
      assert.strictEqual(principal.email, 'asha@freighttiger.com');
      assert.strictEqual(principal.clerk, true);
      const id = await auth.resolveIdentity(bearerReq(GOOD()));
      assert.deepStrictEqual([id.authenticated, id.role, id.clerk], [true, 'viewer', true]);
      const res = fakeRes();
      assert.strictEqual(await auth.requireAccess(bearerReq(mint(claims({ exp: now() - 60 }))), res), null);
      assert.strictEqual(res.code, 401);
      assert.strictEqual(await auth.requireAdmin(bearerReq(GOOD()), fakeRes()), null, 'a Bearer token is never admin');
    });

    await checkAsync('the shared Basic password still works beside the embed, as before', async () => {
      only(EMBED_ON);
      const basic = { headers: { authorization: 'Basic ' + Buffer.from('ft:pw').toString('base64') } };
      assert.strictEqual((await auth.requireAccess(basic, fakeRes())).basic, true);
      assert.strictEqual((await auth.resolveIdentity(basic)).role, 'admin');
      assert.ok(auth.requireAdmin(basic, fakeRes()));
    });

    await checkAsync('an embed session is read-only; a Google session is admin exactly as before', async () => {
      only({ ...EMBED_ON, ADMIN_EMAILS: 'asha@freighttiger.com' });
      const embed = { headers: { cookie: cookieOf(auth.makeEmbedSessionCookie('asha@freighttiger.com', SECRET)) } };
      assert.strictEqual((await auth.resolveIdentity(embed)).role, 'viewer', 'even when listed in ADMIN_EMAILS');
      assert.ok(await auth.requireAccess(embed, fakeRes()), 'the embed session can read');
      const res = fakeRes();
      assert.strictEqual(auth.requireAdmin(embed, res), null);
      assert.strictEqual(res.code, 403);
      const google = { headers: { cookie: cookieOf(auth.makeSessionCookie('asha@freighttiger.com', SECRET)) } };
      assert.strictEqual((await auth.resolveIdentity(google)).role, 'admin');
      assert.ok(auth.requireAdmin(google, fakeRes()));
    });

    check('the embed cookie is cross-site and short-lived; the Google one is untouched', () => {
      const embed = auth.makeEmbedSessionCookie('a@freighttiger.com', SECRET);
      assert.match(embed, /HttpOnly; Secure; SameSite=None; Path=\/; Max-Age=3600$/);
      assert.match(auth.makeEmbedSessionCookie('a@freighttiger.com', SECRET, { crossSite: false }), /SameSite=Lax/);
      assert.match(auth.makeSessionCookie('a@freighttiger.com', SECRET), /SameSite=Lax; Path=\/; Max-Age=2592000$/);
      const payload = JSON.parse(Buffer.from(cookieOf(embed).split('=')[1].split('.')[0], 'base64url').toString());
      assert.strictEqual(payload.clerk, true);
      assert.ok(!('clerk' in JSON.parse(Buffer.from(cookieOf(auth.makeSessionCookie('a@freighttiger.com', SECRET)).split('=')[1].split('.')[0], 'base64url').toString())));
    });

    await checkAsync('the exchange endpoint turns a token into a session, and only a good one', async () => {
      const handler = require('../api/auth/clerk-embed.js');
      only(EMBED_ON);
      let res = fakeRes();
      await handler({ method: 'POST', query: { embed: '1' }, body: { token: GOOD(), embed: true } }, res);
      assert.strictEqual(res.code, 200);
      assert.strictEqual(res.body.email, 'asha@freighttiger.com');
      assert.match(res.headers['Set-Cookie'], /SameSite=None/);
      assert.strictEqual(auth.getSession({ headers: { cookie: cookieOf(res.headers['Set-Cookie']) } }).clerk, true);

      res = fakeRes();
      await handler({ method: 'POST', body: JSON.stringify({ token: GOOD() }) }, res);
      assert.strictEqual(res.code, 200);
      assert.match(res.headers['Set-Cookie'], /SameSite=Lax/, 'no embed flag, no cross-site cookie');

      res = fakeRes();
      await handler({ method: 'POST', body: { token: mint(claims({ email: 'x@example.com' })) } }, res);
      assert.strictEqual(res.code, 401);
      assert.strictEqual(res.headers['Set-Cookie'], undefined);

      res = fakeRes();
      await handler({ method: 'GET' }, res);
      assert.strictEqual(res.code, 405);

      // The token may come from the body, the Bearer header or the query string,
      // tried in that order.
      for (const [label, req] of [
        ['Bearer header only', { method: 'POST', headers: { authorization: `Bearer ${GOOD()}` }, body: {} }],
        ['query string only', { method: 'POST', query: { embed: '1', clerkToken: GOOD() }, body: {} }],
        ['query string, no body at all', { method: 'POST', query: { clerkToken: GOOD() } }],
        ['body only', { method: 'POST', body: { token: GOOD() } }]
      ]) {
        res = fakeRes();
        await handler(req, res);
        assert.strictEqual(res.code, 200, label);
        assert.strictEqual(res.body.email, 'asha@freighttiger.com', label);
      }
      res = fakeRes();
      await handler({ method: 'POST', query: { clerkToken: mint(claims({ exp: now() - 60 })) }, body: {} }, res);
      assert.strictEqual(res.code, 401, 'a bad token in the query is refused');
      res = fakeRes();
      await handler({ method: 'POST', body: { token: 'junk' }, headers: { authorization: `Bearer ${GOOD()}` }, query: { clerkToken: GOOD() } }, res);
      assert.strictEqual(res.code, 401, 'the body token is tried first, so a bad one is not rescued by the others');
      res = fakeRes();
      await handler({ method: 'POST', body: {} }, res);
      assert.strictEqual(res.code, 401, 'no token anywhere');

      only(BASIC);
      res = fakeRes();
      await handler({ method: 'POST', body: { token: GOOD() } }, res);
      assert.strictEqual(res.code, 501, 'not configured');

      only({ CLERK_ISSUER: ISS });
      res = fakeRes();
      await handler({ method: 'POST', body: { token: GOOD() } }, res);
      assert.strictEqual(res.code, 503, 'no SESSION_SECRET to sign with');
    });

    // ---- middleware (Edge, Web Crypto) ---------------------------------------
    await checkAsync('middleware: a valid token skips the Basic prompt for a page load', async () => {
      only(EMBED_ON);
      const { middleware } = loadMiddleware();
      assert.strictEqual(await middleware(mw(`${SITE}/?embed=1&clerkToken=${GOOD()}`)), undefined);
      assert.strictEqual(await middleware(mw(`${SITE}/?embed=1&clerkToken=${mint(claims({ exp: now() - 60 }))}`)).then(r => r.status), 401);
      assert.strictEqual((await middleware(mw(`${SITE}/?embed=1&clerkToken=${mint(claims({ email: 'x@example.com' }))}`))).status, 401);
      assert.strictEqual((await middleware(mw(`${SITE}/?clerkToken=${mint(claims(), { key: stranger.privateKey })}`))).status, 401);
      assert.strictEqual((await middleware(mw(`${SITE}/?clerkToken=garbage`))).status, 401);
    });

    await checkAsync('middleware: its scripts and styles pass on the page\'s Referer, other origins do not', async () => {
      only(EMBED_ON);
      const { middleware } = loadMiddleware();
      const ref = `${SITE}/?embed=1&clerkToken=${GOOD()}`;
      assert.strictEqual(await middleware(mw(`${SITE}/app.js`, { headers: { referer: ref } })), undefined);
      const foreign = `https://evil.example.test/?clerkToken=${GOOD()}`;
      assert.strictEqual((await middleware(mw(`${SITE}/app.js`, { headers: { referer: foreign } }))).status, 401);
      assert.strictEqual((await middleware(mw(`${SITE}/app.js`, { headers: { referer: 'not a url' } }))).status, 401);
    });

    await checkAsync('middleware: API calls pass on a Bearer token; a URL token alone never opens a POST', async () => {
      only(EMBED_ON);
      const { middleware } = loadMiddleware();
      const post = (headers, query = '') => mw(`${SITE}/api/metrics${query}`, { method: 'POST', headers });
      assert.strictEqual(await middleware(post({ authorization: `Bearer ${GOOD()}` })), undefined);
      assert.strictEqual((await middleware(post({ authorization: `Bearer ${mint(claims({ exp: now() - 60 }))}` }))).status, 401);
      assert.strictEqual((await middleware(post({}, `?clerkToken=${GOOD()}`))).status, 401);
      assert.strictEqual((await middleware(post({ referer: `${SITE}/?clerkToken=${GOOD()}` }))).status, 401);
    });

    await checkAsync('middleware: the session exchange may carry the token in its query string, and nothing else may', async () => {
      only(EMBED_ON);
      const { middleware } = loadMiddleware();
      const exchange = (query, headers = {}, method = 'POST', path = '/api/auth/clerk-embed') =>
        mw(`${SITE}${path}${query}`, { method, headers });
      assert.strictEqual(await middleware(exchange(`?embed=1&clerkToken=${GOOD()}`)), undefined, 'valid token in the query');
      assert.strictEqual((await middleware(exchange(`?embed=1&clerkToken=${mint(claims({ exp: now() - 60 }))}`))).status, 401, 'expired');
      assert.strictEqual((await middleware(exchange(`?embed=1&clerkToken=${mint(claims({ email: 'x@example.com' }))}`))).status, 401, 'wrong domain');
      assert.strictEqual((await middleware(exchange(`?embed=1&clerkToken=${mint(claims(), { key: stranger.privateKey })}`))).status, 401, 'wrong key');
      assert.strictEqual((await middleware(exchange('?embed=1'))).status, 401, 'no token at all');
      assert.strictEqual((await middleware(exchange('?embed=1', { referer: `${SITE}/?clerkToken=${GOOD()}` }))).status, 401, 'Referer does not count for a POST');
      // the allowance is that one path and that one method
      assert.strictEqual((await middleware(exchange(`?clerkToken=${GOOD()}`, {}, 'POST', '/api/metrics'))).status, 401, 'other POST paths stay closed');
      assert.strictEqual((await middleware(exchange(`?clerkToken=${GOOD()}`, {}, 'POST', '/api/auth/clerk-embed/x'))).status, 401, 'no path prefix match');
      assert.strictEqual((await middleware(exchange(`?clerkToken=${GOOD()}`, {}, 'PUT'))).status, 401, 'PUT is not POST');
      assert.strictEqual((await middleware(exchange(`?clerkToken=${GOOD()}`, {}, 'DELETE', '/api/sync'))).status, 401, 'DELETE /api/sync stays closed');
    });

    await checkAsync('middleware: the signing key loads from kty, n and e alone', async () => {
      only(EMBED_ON);
      const src = fs.readFileSync(path.join(__dirname, '..', 'middleware.js'), 'utf8');
      const importCall = /importKey\(\s*'jwk',\s*(\{[^}]*\})/.exec(src);
      assert.ok(importCall, 'the JWK import moved: update this check');
      assert.strictEqual(importCall[1].replace(/\s+/g, ' '), "{ kty: 'RSA', n: jwk.n, e: jwk.e }",
        'neither ext nor alg belongs in the key data: some Edge runtimes reject the key and the token is then refused');
      // and a JWKS that also publishes alg and ext still verifies
      const noisy = { ...jwk, ext: true, alg: 'RS256', key_ops: ['verify'] };
      const saved = global.fetch;
      global.fetch = async () => ({ ok: true, json: async () => ({ keys: [noisy] }) });
      try {
        const { middleware } = loadMiddleware();
        assert.strictEqual(await middleware(mw(`${SITE}/?clerkToken=${GOOD()}`)), undefined);
      } finally { global.fetch = saved; }
    });

    // ---- the refusal reason ------------------------------------------------------
    const reasonOf = res => res.headers.get('x-embed-auth-reason');
    const withJwks = async (serve, run) => {            // a JWKS endpoint that misbehaves in a chosen way
      const saved = global.fetch;
      global.fetch = serve;
      try { return await run(); } finally { global.fetch = saved; }
    };

    await checkAsync('every refusal on the embed route names its reason, in the middleware', async () => {
      only(EMBED_ON);
      const expectReason = async (label, req, reason) => {
        const res = await loadMiddleware().middleware(req);
        assert.strictEqual(res.status, 401, label);
        assert.match(res.headers.get('www-authenticate'), /^Basic realm=/, label + ': still the Basic challenge');
        assert.strictEqual(reasonOf(res), reason, label);
        assert.match(reasonOf(res), /^[a-z0-9-]+$/, label + ': a code, not a value');
      };
      const page = t => mw(`${SITE}/?embed=1&clerkToken=${t}`);
      await expectReason('no token', mw(`${SITE}/?embed=1`), 'no-token');
      await expectReason('junk', page('not.a.jwt'), 'malformed-token');
      await expectReason('hs256', page(mint(claims(), { alg: 'HS256' })), 'unsupported-algorithm');
      await expectReason('no kid', page((() => { const h = b64({ alg: 'RS256' }), p = b64(claims());
        return `${h}.${p}.${nodeCrypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), pair.privateKey).toString('base64url')}`; })()), 'missing-key-id');
      await expectReason('unknown kid', page(mint(claims(), { kid: 'someone_else' })), 'unknown-key-id');
      await expectReason('wrong key', page(mint(claims(), { key: stranger.privateKey })), 'bad-signature');
      await expectReason('wrong issuer', page(mint(claims({ iss: 'https://clerk.evil.test' }))), 'wrong-issuer');
      await expectReason('no exp', page(mint(claims({ exp: undefined }))), 'missing-expiry');
      await expectReason('expired', page(mint(claims({ exp: now() - 60 }))), 'expired');
      await expectReason('nbf in the future', page(mint(claims({ nbf: now() + 600 }))), 'not-yet-valid');
      await expectReason('no email', page(mint(claims({ email: undefined }))), 'no-email-claim');
      await expectReason('wrong domain', page(mint(claims({ email: 'x@example.com' }))), 'email-domain-not-allowed');
      await expectReason('a Bearer token is named too', mw(`${SITE}/api/metrics`, { method: 'POST', headers: { authorization: `Bearer ${mint(claims({ exp: now() - 60 }))}` } }), 'expired');
      await expectReason('a Referer token is named too', mw(`${SITE}/app.js`, { headers: { referer: `${SITE}/?clerkToken=${mint(claims({ exp: now() - 60 }))}` } }), 'expired');
      await expectReason('token sent where only a page load may carry it', mw(`${SITE}/api/metrics?clerkToken=${GOOD()}`, { method: 'POST' }), 'token-not-accepted-here');
    });

    await checkAsync('the reason also says when the signing keys could not be loaded', async () => {
      only(EMBED_ON);
      const attempt = async serve => withJwks(serve, async () =>
        reasonOf(await loadMiddleware().middleware(mw(`${SITE}/?embed=1&clerkToken=${GOOD()}`))));
      assert.strictEqual(await attempt(async () => { throw new Error('down'); }), 'jwks-fetch-failed');
      assert.strictEqual(await attempt(async () => ({ ok: false, status: 503 })), 'jwks-http-503');
      assert.strictEqual(await attempt(async () => ({ ok: true, json: async () => ({ keys: [] }) })), 'jwks-no-usable-keys');
      assert.strictEqual(await attempt(async () => ({ ok: true, json: async () => ({ keys: [{ kty: 'EC', kid: KID }] }) })), 'jwks-no-usable-keys');
      assert.strictEqual(await attempt(async () => ({ ok: true, json: async () => ({ keys: [{ kty: 'RSA', kid: KID, e: 'AQAB' }] }) })),
        'jwks-key-import-failed', 'the silent failure of a key the runtime rejects is now named');
      assert.strictEqual(await attempt(async () => ({ ok: true, json: async () => { throw new Error('not json'); } })), 'jwks-fetch-failed');
    });

    await checkAsync('the reason says when the embed is not configured, and only for embed requests', async () => {
      const mwFor = env => { only(env); return loadMiddleware().middleware; };
      let middleware = mwFor(BASIC);                                    // CLERK_ISSUER unset
      assert.strictEqual(reasonOf(await middleware(mw(`${SITE}/?embed=1&clerkToken=${GOOD()}`))), 'issuer-not-configured');
      assert.strictEqual(reasonOf(await middleware(mw(`${SITE}/?embed=1`))), 'issuer-not-configured');
      assert.strictEqual(reasonOf(await middleware(mw(`${SITE}/api/metrics`, { method: 'POST', headers: { authorization: `Bearer ${GOOD()}` } }))), 'issuer-not-configured');
      middleware = mwFor({ ...BASIC, CLERK_ISSUER: 'http://clerk.example.test' });
      assert.strictEqual(reasonOf(await middleware(mw(`${SITE}/?embed=1&clerkToken=${GOOD()}`))), 'issuer-invalid');
      // a request that is not an embed attempt is exactly the old bare 401, whatever the config
      for (const env of [BASIC, EMBED_ON]) {
        middleware = mwFor(env);
        for (const req of [mw(`${SITE}/`), mw(`${SITE}/api/meta`), mw(`${SITE}/app.js`),
          mw(`${SITE}/api/sync`, { method: 'POST', headers: { authorization: 'Bearer wrong-cron-secret' } })]) {
          const res = await middleware(req);
          assert.strictEqual(res.status, 401);
          assert.strictEqual(reasonOf(res), null, `${req.url} must not carry a reason`);
        }
      }
    });

    await checkAsync('a request that is let through carries no reason, and a good Basic login still wins', async () => {
      only(EMBED_ON);
      const { middleware } = loadMiddleware();
      assert.strictEqual(await middleware(mw(`${SITE}/?embed=1&clerkToken=${GOOD()}`)), undefined);
      const basic = 'Basic ' + Buffer.from('ft:pw').toString('base64');
      assert.strictEqual(await middleware(mw(`${SITE}/?embed=1&clerkToken=junk`, { headers: { authorization: basic } })), undefined,
        'valid Basic credentials are honoured even when a token on the same request is bad');
    });

    await checkAsync('the exchange endpoint answers with the same reasons', async () => {
      const handler = require('../api/auth/clerk-embed.js');
      only(EMBED_ON);
      const attempt = async req => { const res = fakeRes(); await handler(req, res); return res; };
      let res = await attempt({ method: 'POST', body: {} });
      assert.deepStrictEqual([res.code, res.body.reason, res.headers['X-Embed-Auth-Reason']], [401, 'no-token', 'no-token']);
      res = await attempt({ method: 'POST', body: { token: mint(claims({ exp: now() - 60 })) } });
      assert.deepStrictEqual([res.code, res.body.reason], [401, 'expired']);
      res = await attempt({ method: 'POST', body: { token: mint(claims({ email: 'x@example.com' })) } });
      assert.strictEqual(res.body.reason, 'email-domain-not-allowed');
      res = await attempt({ method: 'POST', body: { token: mint(claims(), { key: stranger.privateKey }) } });
      assert.strictEqual(res.body.reason, 'bad-signature');
      res = await attempt({ method: 'POST', body: { token: GOOD() } });
      assert.strictEqual(res.code, 200);
      assert.ok(!('reason' in res.body) && !('X-Embed-Auth-Reason' in res.headers), 'a good token carries no reason');
      // the verifier used by the API names its keys problems as well
      clerk.resetCache();
      const noKeys = await withJwks(async () => ({ ok: false, status: 500 }), () => clerk.diagnoseClerkToken(GOOD()));
      assert.strictEqual(noKeys.reason, 'jwks-http-500');
      clerk.resetCache();
      const badKey = await withJwks(async () => ({ ok: true, json: async () => ({ keys: [{ kty: 'RSA', kid: KID, e: 'AQAB' }] }) }), () => clerk.diagnoseClerkToken(GOOD()));
      assert.strictEqual(badKey.reason, 'jwks-key-import-failed');
      only({ BASIC_AUTH_USER: 'ft', BASIC_AUTH_PASSWORD: 'pw', SESSION_SECRET: SECRET });
      assert.strictEqual((await clerk.diagnoseClerkToken(GOOD())).reason, 'issuer-not-configured');
      only({ CLERK_ISSUER: 'http://clerk.example.test' });
      assert.strictEqual((await clerk.diagnoseClerkToken(GOOD())).reason, 'issuer-invalid');
      only(EMBED_ON);
    });

    await checkAsync('middleware: only a Clerk-issued session cookie skips the prompt', async () => {
      only(EMBED_ON);
      const { middleware } = loadMiddleware();
      const withCookie = c => mw(`${SITE}/`, { headers: { cookie: `other=1; ${c}` } });
      const embedCookie = cookieOf(auth.makeEmbedSessionCookie('asha@freighttiger.com', SECRET));
      assert.strictEqual(await middleware(withCookie(embedCookie)), undefined);
      const googleCookie = cookieOf(auth.makeSessionCookie('asha@freighttiger.com', SECRET));
      assert.strictEqual((await middleware(withCookie(googleCookie))).status, 401, 'a Google session still sees the Basic prompt');
      const [body, sig] = embedCookie.split('=')[1].split('.');
      const forged = `ma_session=${b64({ email: 'boss@freighttiger.com', exp: now() + 9999, clerk: true })}.${sig}`;
      assert.strictEqual((await middleware(withCookie(forged))).status, 401, 'forged payload');
      const wrongSecret = cookieOf(auth.makeEmbedSessionCookie('asha@freighttiger.com', 'x'.repeat(40)));
      assert.strictEqual((await middleware(withCookie(wrongSecret))).status, 401, 'signed with another secret');
      const expired = (() => {
        const payload = b64({ email: 'a@freighttiger.com', exp: now() - 10, clerk: true });
        const mac = nodeCrypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
        return `ma_session=${payload}.${mac}`;
      })();
      assert.strictEqual((await middleware(withCookie(expired))).status, 401, 'expired');
      only({ ...BASIC });
      assert.strictEqual((await loadMiddleware().middleware(withCookie(embedCookie))).status, 401, 'feature off: cookie ignored');
    });

    await checkAsync('the dev server applies the same rule as the middleware', async () => {
      only(EMBED_ON);
      const nodeReq = (headers, host = 'localhost:3000') => ({ headers: { host, ...headers } });
      const url = q => new URL(`http://localhost:3000/${q}`);
      assert.strictEqual(await auth.embedCredentialsValid(nodeReq({}), url(`?clerkToken=${GOOD()}`)), true);
      assert.strictEqual(await auth.embedCredentialsValid(nodeReq({ authorization: `Bearer ${GOOD()}` }), url('')), true);
      assert.strictEqual(await auth.embedCredentialsValid(nodeReq({ referer: `http://localhost:3000/?clerkToken=${GOOD()}` }), url('app.js')), true);
      assert.strictEqual(await auth.embedCredentialsValid(nodeReq({ referer: `http://evil.test/?clerkToken=${GOOD()}` }), url('app.js')), false);
      assert.strictEqual(await auth.embedCredentialsValid(nodeReq({ cookie: cookieOf(auth.makeEmbedSessionCookie('a@freighttiger.com', SECRET)) }), url('')), true);
      assert.strictEqual(await auth.embedCredentialsValid(nodeReq({ cookie: cookieOf(auth.makeSessionCookie('a@freighttiger.com', SECRET)) }), url('')), false);
      assert.strictEqual(await auth.embedCredentialsValid(nodeReq({}), url('?clerkToken=junk')), false);
      only(BASIC);
      assert.strictEqual(await auth.embedCredentialsValid(nodeReq({}), url(`?clerkToken=${GOOD()}`)), false);
    });
  } finally {
    global.fetch = realFetch;
    for (const k of ENV) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    clerk.resetCache();
  }

  // ---- static config and browser code ---------------------------------------
  check('vercel.json lets the CM dashboard frame the app and keeps every other header', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
    const all = Object.fromEntries(cfg.headers[0].headers.map(h => [h.key, h.value]));
    assert.ok(!('X-Frame-Options' in all), 'X-Frame-Options would block the embed');
    assert.match(all['Content-Security-Policy'], /^frame-ancestors 'self' https:\/\/\*\.freighttiger\.com /);
    assert.ok(!/frame-ancestors[^;]*(\*\s|\*$| https:\/\/\*(\s|$))/.test(all['Content-Security-Policy']), 'no wildcard host');
    assert.strictEqual(all['X-Content-Type-Options'], 'nosniff');
    assert.strictEqual(all['Referrer-Policy'], 'strict-origin-when-cross-origin');
    assert.deepStrictEqual(cfg.headers[1], { source: '/api/(.*)', headers: [{ key: 'Cache-Control', value: 'no-store' }] });
  });

  check('the page drops the token from its URL, sends it as a Bearer header, and keeps embed=1', () => {
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const chat = fs.readFileSync(path.join(__dirname, '..', 'public', 'chat.js'), 'utf8');
    assert.ok(/bootParams\.delete\('clerkToken'\)/.test(app) && /history\.replaceState/.test(app), 'token must leave the URL');
    assert.ok(/if \(EMBED\) p\.set\('embed', '1'\)/.test(app), 'writeUrl must keep embed=1 so a reload still frames');
    assert.ok(/Bearer ' \+ clerkToken/.test(app));
    assert.ok(/e\.source !== window\.parent/.test(app), 'only the parent frame may hand over a token');
    assert.ok(/new URLSearchParams\(\{ embed: '1', clerkToken \}\)/.test(app) && /clerk-embed\?' \+ q\.toString\(\)/.test(app),
      'the exchange call must also carry the token in its query string');
    assert.ok(/CM_CLERK_TOKEN/.test(app));
    assert.ok(/if \(EMBED\) \{[^}]*throw new Error\('Your session has expired/.test(app), 'a 401 must not navigate the iframe to the sign-in page');
    assert.ok(!/\bfetch\('\/api\/(metrics|meta|filters|sync|sql|export|auth\/me)/.test(app), 'every API call must go through apiFetch');
    assert.ok(/authInit\(/.test(chat) && !/fetch\('\/api\/ask'\)/.test(chat), 'chat calls must carry the token');
  });
}

accessControlChecks()
  .then(assistantChecks)
  .then(snapshotChecks)
  .then(embedChecks)
  .then(() => console.log(`\n${checks} checks passed\n`))
  .catch(e => { console.error('\n' + e.stack); process.exit(1); });
