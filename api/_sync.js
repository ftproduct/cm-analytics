// /api/_sync.js
// Pulls row-level demand and inventory from Databricks into a snapshot.
//
// Why rows and not aggregates: caching aggregate results would have to be keyed
// by filter combination, so every new lane/PSA/date selection would miss the
// cache and hit the warehouse again. A row snapshot answers every filter
// combination the dashboard can produce from two queries, and _engine.js
// already knows how to compute every metric from rows.
//
// The columns selected here are exactly the row shape _engine.js expects, so
// what comes back can be handed straight to it.

const db = require('./_databricks.js');
const S = require('./_schema.js');
const store = require('./_store.js');
const zone = require('./_zone.js');

const DEFAULT_DAYS = Number(process.env.MA_SYNC_DAYS) || 180;
const MAX_ROWS = Number(process.env.MA_SYNC_MAX_ROWS) || 200_000;

function hoursBetween(a, b) {
  return `((unix_timestamp(${b}) - unix_timestamp(${a})) / 3600.0)`;
}

function col(entity, logical, alias) {
  const c = S.col(entity, logical);
  return `${c || 'NULL'} AS ${alias || logical}`;
}

// Bot vs manual, projected into all three snapshots. The demand query reads the
// column bare; the two joined queries reach it through the demand alias. Both
// go through _schema's one CASE so a snapshot and a live-SQL answer can never
// disagree about which demands a bot raised.
// Manual vs AI-called, from the inventory `source` column on TLMS. The
// inventory snapshot reads it through the pre-aggregated lookup (a resolved
// boolean); the bids snapshot is driven by TLMS itself, so it tests the column
// directly. TLMS `inventory_type` rides along as inventoryType -- a separate
// cut, and useful for reading the real values off /api/filters. With no AI
// values configured both collapse to NULL and drop out of the facets rather
// than inventing a split.
function callSourceSql(expr, { resolved = false } = {}) {
  const sql = resolved ? S.callSourceFromFlag(expr) : S.callSourceCase(expr);
  return sql || `cast(NULL AS string)`;
}

// The bids query reads the column straight off TLMS, so it must not name it
// when it is not mapped -- see the note on inventoryLookupJoin.
function bidsCallSourceSql(alias) {
  const physical = S.getSchema().inventory.columns.source;
  if (!physical) return `cast(NULL AS string)`;
  return callSourceSql(`${alias}.${S.quote(physical)}`);
}

function demandSourceSql(alias) {
  const physical = S.getSchema().demand.columns.source;
  if (!physical) return `cast(NULL AS string)`;
  return S.demandSourceCase(alias ? `${alias}.${S.quote(physical)}` : S.col('demand', 'source'));
}

function demandQuery(from, to, limit) {
  const created = S.reqCol('demand', 'createdAt');
  const fulfilled = S.col('demand', 'fulfilledAt');
  const lane = S.laneExpr('demand');
  const scLane = S.superClusterLaneExpr('demand');
  const ok = S.isFulfilledExpr();
  const exclude = S.excludeStatusesExpr('demand');
  const s = S.getSchema();
  const q = (...parts) => parts.filter(Boolean).map(p => '`' + p + '`').join('.');
  const clusters = q(s.catalog, s.schema, 'phase2poc_ftn_clusters');
  // Zone = North/South/East/West/Central at liquid-lane / supercluster grain:
  // phase2poc_ftn_clusters.super_cluster matches phase2poc_liquid_lanes.origin.
  const osc = S.col('demand', 'originSuperCluster') || 'origin_super_cluster_name';
  const zoneExpr = zone.zoneSqlFromSuperCluster(clusters, osc);

  return `SELECT
  ${col('demand', 'id')},
  cast(${created} AS STRING) AS createdAt,
  date_format(${created}, 'yyyy-MM-dd') AS createdDate,
  cast(${S.col('demand', 'pickupAt') || 'NULL'} AS STRING) AS pickupAt,
  cast(${fulfilled || 'NULL'} AS STRING) AS fulfilledAt,
  ${fulfilled ? `CASE WHEN ${ok} THEN ${hoursBetween(created, fulfilled)} END` : 'NULL'} AS ttfHours,
  ${col('demand', 'originCity')},
  ${col('demand', 'originState')},
  ${col('demand', 'destinationCity')},
  ${col('demand', 'destinationState')},
  ${lane || 'NULL'} AS lane,
  ${scLane || 'NULL'} AS superClusterLane,
  ${zoneExpr} AS region,
  ${col('demand', 'branch')},
  ${col('demand', 'shipper')},
  ${col('demand', 'lsp')},
  ${col('demand', 'psa')},
  ${col('demand', 'vehicleType')},
  ${col('demand', 'materialType')},
  ${col('demand', 'quantity')},
  ${col('demand', 'weightTons')},
  ${col('demand', 'expectedPrice')},
  ${col('demand', 'bookedPrice')},
  ${col('demand', 'status')},
  ${ok} AS isFulfilled,
  CASE
    WHEN ${ok} THEN NULL
    ELSE ${S.unfulfilmentReasonExpr() || `'Not captured'`}
  END AS unfulfilmentReason,
  CASE
    WHEN ${S.col('demand', 'laneType')} IS NULL THEN NULL
    WHEN lower(trim(cast(${S.col('demand', 'laneType')} AS string))) IN ('true', '1', 't', 'yes', 'y')
      THEN 'Power lane'
    ELSE 'Non power lane'
  END AS laneType,
  ${demandSourceSql()} AS demandSource,
  ${col('demand', 'originSuperCluster')},
  ${col('demand', 'destinationSuperCluster')}
FROM ${S.fromRef('demand')}
WHERE to_date(${created}) >= to_date(:p0) AND to_date(${created}) <= to_date(:p1)
  ${exclude ? `AND ${exclude}` : ''}
ORDER BY ${created} DESC
LIMIT ${limit}`;
}

// Inventory = demand↔supply matches with matched_by = INVENTORY, plus any other
// matched_by (MANUAL, CRM, ...) that carries an inventory id. Those extra rows
// are tagged with matchedBy and only feed the Inventory placed card -- the engine
// keeps every other metric on the INVENTORY rows (see scopeInventory).
// Metabase dashboard 1190 cards 7584 / 7578 / 7579 / 7580 parity.
// Grain: one row per demand_supply inventory match. Date filter = demand.created_at.
function inventoryQuery(from, to, limit) {
  const s = S.getSchema();
  const q = (...parts) => parts.filter(Boolean).map(p => '`' + p + '`').join('.');
  const demand = q(s.catalog, s.schema, 'phase2poc_demand');
  const ds = q(s.catalog, s.schema, 'phase2poc_demand_supply');
  const clusters = q(s.catalog, s.schema, 'phase2poc_ftn_clusters');
  const boolTrue = (expr) =>
    `lower(trim(cast(${expr} AS string))) IN ('true', '1', 't', 'yes', 'y')`;
  const called = `(${boolTrue('ds.is_called')} OR ds.call_source_ds_id IS NOT NULL)`;
  const placed = `(${boolTrue('ds.is_placement_available')} AND upper(trim(coalesce(d.status, ''))) = 'VEHICLE_PLACED_BY_FT')`;

  return `SELECT
  cast(ds.id AS string) AS id,
  cast(d.created_at AS string) AS createdAt,
  date_format(d.created_at, 'yyyy-MM-dd') AS createdDate,
  cast(NULL AS string) AS availableFrom,
  cast(NULL AS string) AS availableTill,
  CASE WHEN ${placed} THEN cast(coalesce(d.vehicle_placed_ft_timestamp, d.created_at) AS string) ELSE NULL END AS convertedAt,
  CASE
    WHEN ${called} THEN cast(coalesce(ds.updated_at, d.created_at) AS string)
    ELSE NULL
  END AS firstActionAt,
  CASE
    WHEN ${called} AND ds.updated_at IS NOT NULL AND ds.updated_at >= d.created_at
      THEN ${hoursBetween('d.created_at', 'ds.updated_at')}
    WHEN ${called} THEN 0
    ELSE NULL
  END AS touchHours,
  CASE
    WHEN ${placed} THEN ${hoursBetween('d.created_at', 'coalesce(d.vehicle_placed_ft_timestamp, d.created_at)')}
    ELSE NULL
  END AS ttcHours,
  d.origin AS originCity,
  cast(NULL AS string) AS originState,
  d.destination AS destinationCity,
  cast(NULL AS string) AS destinationState,
  concat(
    coalesce(d.origin, 'Unknown'),
    ' → ',
    coalesce(d.destination, 'Unknown')
  ) AS lane,
  concat(
    coalesce(d.origin_super_cluster_name, 'Unknown'),
    ' → ',
    coalesce(d.destination_super_cluster_name, 'Unknown')
  ) AS superClusterLane,
  ${zone.zoneSqlFromSuperCluster(clusters, 'd.origin_super_cluster_name')} AS region,
  cast(NULL AS string) AS branch,
  coalesce(ds.supplier_company_name, d.lsp) AS lsp,
  d.lsp AS demandLsp,
  d.psa AS psa,
  d.truck_type AS vehicleType,
  cast(NULL AS double) AS capacityTons,
  1 AS quantity,
  cast(ds.rate_received AS double) AS askingPrice,
  CASE
    WHEN ${placed} THEN 'PLACED'
    WHEN ${boolTrue('ds.is_vehicle_available')} THEN 'VEHICLE_AVAILABLE'
    WHEN ${called} THEN 'CALLED'
    ELSE 'MATCHED'
  END AS stage,
  ds.demand_id AS matchedDemandId,
  cast(ds.demand_id AS string) AS demandId,
  upper(trim(coalesce(d.status, ''))) AS demandStatus,
  upper(trim(coalesce(d.status, ''))) AS status,
  CASE WHEN ${placed} THEN true ELSE false END AS isConverted,
  CASE
    WHEN ${placed} THEN NULL
    ELSE coalesce(
      nullif(trim(ds.call_notes), ''),
      nullif(trim(ds.call_answer), ''),
      nullif(trim(d.status), ''),
      'Not captured'
    )
  END AS nonConversionReason,
  CASE
    WHEN upper(trim(coalesce(ds.inventory_lane_origin_match_type, ''))) = 'LANE' THEN 'Exact'
    WHEN upper(trim(coalesce(ds.inventory_lane_origin_match_type, ''))) = 'ORIGIN' THEN 'Origin'
    ELSE coalesce(nullif(trim(ds.inventory_lane_origin_match_type), ''), 'Unknown')
  END AS matchType,
  ${boolTrue('ds.is_called')} OR ds.call_source_ds_id IS NOT NULL AS isCalled,
  CASE
    WHEN ${boolTrue('ds.is_called')} AND ds.call_source_ds_id IS NULL THEN 'Direct'
    WHEN ds.call_source_ds_id IS NOT NULL THEN 'Indirect'
    ELSE 'Not Called'
  END AS callType,
  ${boolTrue('ds.is_vehicle_available')} AS isVehicleAvailable,
  ${boolTrue('ds.is_placement_available')} AS isPlacementAvailable,
  cast(ds.inventory_id AS string) AS inventoryId,
  coalesce(nullif(upper(trim(ds.matched_by)), ''), 'UNKNOWN') AS matchedBy,
  ds.call_notes AS callNotes,
  ds.call_answer AS callAnswer,
  CASE
    WHEN d.is_liquid_lane IS NULL THEN NULL
    WHEN lower(trim(cast(d.is_liquid_lane AS string))) IN ('true', '1', 't', 'yes', 'y')
      THEN 'Power lane'
    ELSE 'Non power lane'
  END AS laneType,
  ${demandSourceSql('d')} AS demandSource,
  it.inventory_type AS inventoryType,
  fo.fo_name AS foName,
  ${callSourceSql('it.agent_created', { resolved: true })} AS callSource,
  d.origin_super_cluster_name AS originSuperCluster,
  d.destination_super_cluster_name AS destinationSuperCluster
FROM ${ds} ds
INNER JOIN ${demand} d
  ON d.id = ds.demand_id
${S.inventoryLookupJoin('it')}
  ON it.reference_id = ds.id
${S.inventoryFoNameJoin('fo')}
  ON fo.id = ds.inventory_id
WHERE (upper(trim(coalesce(ds.matched_by, ''))) = 'INVENTORY' OR ds.inventory_id IS NOT NULL)
  AND d.origin_super_cluster_name IS NOT NULL
  AND d.created_at IS NOT NULL
  AND to_date(d.created_at) >= to_date(:p0)
  AND to_date(d.created_at) <= to_date(:p1)
ORDER BY d.created_at DESC, ds.id DESC
LIMIT ${limit}`;
}

// Inventory calling funnel: one row per inventory created (TLMS entry_type
// INVENTORY), dated by when the inventory was created -- not by the demand it
// later matched, which is the grain of the Inventory tab. Mirrors Metabase
// dashboard 1106 ("Inventory funnel call to inv created").
//
//   Created  = the TLMS row.
//   Called   = at least one demand match on this inventory was called, directly
//              or through another demand's call (same test as the Inventory tab).
//   Placed   = TLMS status PLACED -- the dashboard's inventory_status.
//
// AI vs manual is TLMS inventory_type: the types listed in
// inventory.aiInventoryTypes (default "live") are AI Calling, everything else is
// a PSA entering it by hand. In the 43-inventory Metabase export that split
// agreed with the dashboard's inventory_created_by_type on every row.
//
// TLMS is a CDC table, so each id is reduced to its latest version first.
// Power lane is the inventory's own flag, falling back to its matched demands
// when TLMS leaves it blank. Origin / destination supercluster come from the
// matched demands (the only place the supercluster is stored), falling back to
// the first cluster named on the inventory so unmatched inventory still lands
// somewhere instead of dropping out of the cluster filters.
function invFunnelQuery(from, to, limit) {
  const s = S.getSchema();
  const q = (...parts) => parts.filter(Boolean).map(p => '`' + p + '`').join('.');
  const mb = q(s.catalog, s.schema, 'phase2poc_trip_location_mapping_static');
  const ds = q(s.catalog, s.schema, 'phase2poc_demand_supply');
  const demand = q(s.catalog, s.schema, 'phase2poc_demand');
  const boolTrue = (expr) =>
    `lower(trim(cast(${expr} AS string))) IN ('true', '1', 't', 'yes', 'y')`;
  const aiTypes = (s.inventory.aiInventoryTypes || ['live'])
    .map(v => `'${String(v).trim().toLowerCase().replace(/'/g, "''")}'`);
  const firstCluster = (c) =>
    `nullif(trim(split(regexp_replace(cast(${c} AS string), '[{}"]', ''), ',')[0]), '')`;

  return `SELECT
  cast(t.id AS string) AS id,
  cast(t.created_at AS string) AS createdAt,
  date_format(t.created_at, 'yyyy-MM-dd') AS createdDate,
  nullif(trim(t.fo_name), '') AS lsp,
  nullif(trim(t.updated_by), '') AS psa,
  nullif(trim(t.truck_type), '') AS vehicleType,
  nullif(trim(t.grade), '') AS grade,
  nullif(trim(t.origin), '') AS originCity,
  nullif(trim(t.destination), '') AS destinationCity,
  concat(coalesce(nullif(trim(t.origin), ''), 'Unknown'), ' → ', coalesce(nullif(trim(t.destination), ''), 'Unknown')) AS lane,
  coalesce(a.origin_sc, ${firstCluster('t.origin_clusters')}) AS originSuperCluster,
  coalesce(a.destination_sc, ${firstCluster('t.destination_clusters')}) AS destinationSuperCluster,
  CASE
    WHEN t.is_liquid_lane IS NOT NULL AND trim(cast(t.is_liquid_lane AS string)) <> ''
      THEN CASE WHEN ${boolTrue('t.is_liquid_lane')} THEN 'Power lane' ELSE 'Non power lane' END
    WHEN a.any_power IS NOT NULL
      THEN CASE WHEN a.any_power = 1 THEN 'Power lane' ELSE 'Non power lane' END
    ELSE NULL
  END AS laneType,
  CASE WHEN lower(trim(coalesce(t.inventory_type, ''))) IN (${aiTypes.join(', ')})
    THEN 'AI called' ELSE 'Manual' END AS callSource,
  lower(trim(coalesce(t.inventory_type, ''))) AS inventoryType,
  upper(trim(coalesce(t.status, ''))) AS inventoryStatus,
  coalesce(a.matched, 0) AS matchedCount,
  coalesce(a.exact_matched, 0) AS exactMatchedCount,
  coalesce(a.called, 0) AS calledCount,
  coalesce(a.called, 0) > 0 AS isCalled,
  upper(trim(coalesce(t.status, ''))) = 'PLACED' AS isPlaced
FROM (
  SELECT * FROM ${mb}
  WHERE id IS NOT NULL
    AND created_at IS NOT NULL
    AND upper(trim(coalesce(entry_type, ''))) = 'INVENTORY'
  QUALIFY row_number() OVER (
    PARTITION BY id
    ORDER BY coalesce(transact_change_timestamp, updated_at, created_at) DESC
  ) = 1
) t
LEFT JOIN (
  SELECT
    ds.inventory_id AS inventory_id,
    count(*) AS matched,
    sum(CASE WHEN upper(trim(coalesce(ds.inventory_lane_origin_match_type, ''))) = 'LANE' THEN 1 ELSE 0 END) AS exact_matched,
    sum(CASE WHEN ${boolTrue('ds.is_called')} OR ds.call_source_ds_id IS NOT NULL THEN 1 ELSE 0 END) AS called,
    max(d.origin_super_cluster_name) AS origin_sc,
    max(d.destination_super_cluster_name) AS destination_sc,
    max(CASE WHEN d.is_liquid_lane IS NULL THEN NULL WHEN ${boolTrue('d.is_liquid_lane')} THEN 1 ELSE 0 END) AS any_power
  FROM ${ds} ds
  LEFT JOIN ${demand} d ON d.id = ds.demand_id
  WHERE ds.inventory_id IS NOT NULL
  GROUP BY ds.inventory_id
) a
  ON a.inventory_id = t.id
WHERE to_date(t.created_at) >= to_date(:p0)
  AND to_date(t.created_at) <= to_date(:p1)
ORDER BY t.created_at DESC, t.id DESC
LIMIT ${limit}`;
}

// AI calling attempts: one row per call (inventory_sourcing_outreach_attempts,
// the Databricks copy of the Postgres outreach_attempts table behind Metabase
// dashboard 1106). This is the top of the calling funnel. Dated by the call's
// own created_at, as the dashboard is.
//
//   Called          = a call attempt (marketplace source only).
//   Connected       = call_duration >= 0 (any recorded duration): the dashboard's
//                     pick_rate_pct and meaningful_answer_rate_pct denominator.
//   Picked          = call_duration > 1 second (calls_picked).
//   Meaningful      = call_duration >= 10s and the FO actually responded.
//   inventoryId     = the inventory the call created, when it created one; the
//                     engine joins it to the inventory rows by id.
//
// meta_data is a JSON string; get_json_object reads the same paths the
// dashboard reads with #>>. Like TLMS this is a CDC table, so each id is
// reduced to its latest version and deleted rows are dropped.
// The newest marketplace call in the table, whatever the window. The Databricks
// copy is loaded by a pipeline, not live, so the tab must be able to say where
// the call data ends instead of reading as "no calls" after that.
function outreachLatestQuery() {
  const s = S.getSchema();
  const q = (...parts) => parts.filter(Boolean).map(p => '`' + p + '`').join('.');
  return `SELECT date_format(max(created_at), 'yyyy-MM-dd') AS latest
FROM ${q(s.catalog, s.schema, 'inventory_sourcing_outreach_attempts')}
WHERE get_json_object(meta_data, '$.source_origin') = 'marketplace'`;
}

function outreachQuery(from, to, limit) {
  const s = S.getSchema();
  const q = (...parts) => parts.filter(Boolean).map(p => '`' + p + '`').join('.');
  const oa = q(s.catalog, s.schema, 'inventory_sourcing_outreach_attempts');
  const meta = (path) => `nullif(trim(get_json_object(oa.meta_data, '${path}')), '')`;
  const noResponse = `('user_no_response', 'bot_only_user_no_response')`;

  return `SELECT
  cast(oa.id AS string) AS id,
  cast(oa.created_at AS string) AS createdAt,
  date_format(oa.created_at, 'yyyy-MM-dd') AS createdDate,
  ${meta('$.candidate_attributes.origin')} AS originCity,
  ${meta('$.candidate_attributes.destination')} AS destinationCity,
  ${meta('$.candidate_attributes.vehicle_type')} AS vehicleType,
  coalesce(
    ${meta('$.inventory_api_response.value')},
    ${meta('$.inventory_api_response_primary.value')},
    ${meta('$.inventory_api_response_secondary.value')}
  ) AS inventoryId,
  coalesce(oa.call_duration >= 0, false) AS isConnected,
  coalesce(oa.call_duration > 1, false) AS isPicked,
  coalesce(oa.call_duration >= 10 AND oa.classification NOT IN ${noResponse}, false) AS isMeaningful
FROM (
  SELECT * FROM ${oa}
  WHERE id IS NOT NULL
    AND created_at IS NOT NULL
    AND upper(trim(coalesce(_op, ''))) NOT IN ('D', 'DELETE')
  QUALIFY row_number() OVER (
    PARTITION BY id
    ORDER BY coalesce(updated_at, created_at) DESC, ingested_at DESC
  ) = 1
) oa
WHERE get_json_object(oa.meta_data, '$.source_origin') = 'marketplace'
  AND to_date(oa.created_at) >= to_date(:p0)
  AND to_date(oa.created_at) <= to_date(:p1)
ORDER BY oa.created_at DESC, oa.id DESC
LIMIT ${limit}`;
}

// FO App bids: demand_supply rows bid through the FO app, joined to demand.
// Shape matches inventory rows so engine aging / reasons / summary reuse.
//
// Parity with the Metabase "FO App bids" question: it starts from demand_supply
// (not TLMS), windows on ds.created_at, keeps original_source_bidding = FO_APP,
// and counts a bid as placed only when is_placement_available is true AND the
// demand is VEHICLE_PLACED_BY_FT AND the demand's lsp does not contain "call".
// Every row is kept, so the funnel still has its denominator; only isConverted
// follows the placed rule. TLMS is a LEFT JOIN used for fo_name / call source,
// deduplicated so it can never multiply the demand_supply rows.
function bidsQuery(from, to, limit) {
  const s = S.getSchema();
  const q = (...parts) => parts.filter(Boolean).map(p => '`' + p + '`').join('.');
  const mb = q(s.catalog, s.schema, 'phase2poc_trip_location_mapping_static');
  const ds = q(s.catalog, s.schema, 'phase2poc_demand_supply');
  const demand = q(s.catalog, s.schema, 'phase2poc_demand');
  const clusters = q(s.catalog, s.schema, 'phase2poc_ftn_clusters');
  const bidTs = 'coalesce(ds.bid_placed_at, ds.created_at)';
  const boolTrue = (expr) =>
    `lower(trim(cast(${expr} AS string))) IN ('true', '1', 't', 'yes', 'y')`;
  const placed = `(${boolTrue('ds.is_placement_available')}
    AND upper(trim(coalesce(d.status, ''))) = 'VEHICLE_PLACED_BY_FT'
    AND lower(coalesce(d.lsp, '')) NOT LIKE '%call%')`;
  const tlmsBid = `(SELECT * FROM ${mb}
    WHERE upper(trim(coalesce(entry_type, ''))) = 'BID'
      AND upper(trim(coalesce(inventory_type, ''))) = 'FO_APP'
      AND reference_id IS NOT NULL
    QUALIFY row_number() OVER (PARTITION BY reference_id ORDER BY created_at DESC, id DESC) = 1)`;

  return `SELECT
  cast(ds.id AS string) AS id,
  cast(ds.created_at AS string) AS createdAt,
  date_format(ds.created_at, 'yyyy-MM-dd') AS createdDate,
  cast(NULL AS string) AS availableFrom,
  cast(NULL AS string) AS availableTill,
  CASE
    WHEN ${placed}
      THEN cast(coalesce(d.vehicle_placed_ft_timestamp, ${bidTs}) AS string)
    ELSE NULL
  END AS convertedAt,
  CASE
    WHEN ds.accepted_at IS NOT NULL AND ds.accepted_at >= ${bidTs}
      THEN cast(ds.accepted_at AS string)
    WHEN lower(trim(coalesce(ds.is_called, ''))) IN ('true', '1', 'yes', 'y')
     AND ds.updated_at IS NOT NULL AND ds.updated_at >= ${bidTs}
      THEN cast(ds.updated_at AS string)
    ELSE NULL
  END AS firstActionAt,
  CASE
    WHEN ds.accepted_at IS NOT NULL AND ds.accepted_at >= ${bidTs}
      THEN ${hoursBetween(bidTs, 'ds.accepted_at')}
    WHEN lower(trim(coalesce(ds.is_called, ''))) IN ('true', '1', 'yes', 'y')
     AND ds.updated_at IS NOT NULL AND ds.updated_at >= ${bidTs}
      THEN ${hoursBetween(bidTs, 'ds.updated_at')}
    ELSE NULL
  END AS touchHours,
  CASE
    WHEN ${placed}
      THEN ${hoursBetween(bidTs, 'coalesce(d.vehicle_placed_ft_timestamp, ' + bidTs + ')')}
    ELSE NULL
  END AS ttcHours,
  coalesce(d.origin, mb.origin) AS originCity,
  cast(NULL AS string) AS originState,
  coalesce(d.destination, mb.destination) AS destinationCity,
  cast(NULL AS string) AS destinationState,
  concat(
    coalesce(d.origin, mb.origin, 'Unknown'),
    ' → ',
    coalesce(d.destination, mb.destination, 'Unknown')
  ) AS lane,
  concat(
    coalesce(d.origin_super_cluster_name, 'Unknown'),
    ' → ',
    coalesce(d.destination_super_cluster_name, 'Unknown')
  ) AS superClusterLane,
  ${zone.zoneSqlFromSuperCluster(clusters, 'd.origin_super_cluster_name')} AS region,
  cast(NULL AS string) AS branch,
  lower(trim(coalesce(ds.is_called, ''))) IN ('true', '1', 'yes', 'y') AS isCalled,
  CASE
    WHEN lower(trim(coalesce(ds.is_called, ''))) IN ('true', '1', 'yes', 'y')
      THEN cast(ds.updated_at AS string)
    ELSE NULL
  END AS callAt,
  coalesce(mb.fo_name, ds.supplier_company_name) AS lsp,
  d.psa AS psa,
  coalesce(d.truck_type, mb.truck_type) AS vehicleType,
  cast(NULL AS double) AS capacityTons,
  1 AS quantity,
  cast(ds.rate_received AS double) AS askingPrice,
  CASE
    WHEN ${placed} THEN 'CONVERTED'
    WHEN ds.accepted_at IS NOT NULL THEN 'QUOTED'
    WHEN lower(trim(coalesce(ds.is_called, ''))) IN ('true', '1', 'yes', 'y') THEN 'CALLED'
    ELSE 'POSTED'
  END AS stage,
  ds.demand_id AS matchedDemandId,
  CASE
    WHEN ${placed} THEN 'CONVERTED'
    WHEN ds.accepted_at IS NOT NULL THEN 'QUOTED'
    WHEN lower(trim(coalesce(ds.is_called, ''))) IN ('true', '1', 'yes', 'y') THEN 'CALLED'
    ELSE 'POSTED'
  END AS status,
  CASE WHEN ${placed} THEN true ELSE false END AS isConverted,
  CASE
    WHEN ${placed} THEN NULL
    ELSE coalesce(
      nullif(trim(ds.acceptance_comment), ''),
      nullif(trim(ds.comment), ''),
      nullif(trim(d.cancellation_reason), ''),
      nullif(trim(ds.call_answer), ''),
      nullif(trim(d.status), ''),
      'Not captured'
    )
  END AS nonConversionReason,
  CASE
    WHEN d.is_liquid_lane IS NULL THEN NULL
    WHEN lower(trim(cast(d.is_liquid_lane AS string))) IN ('true', '1', 't', 'yes', 'y')
      THEN 'Power lane'
    ELSE 'Non power lane'
  END AS laneType,
  ${demandSourceSql('d')} AS demandSource,
  coalesce(lower(trim(mb.inventory_type)), 'fo_app') AS inventoryType,
  ${bidsCallSourceSql('mb')} AS callSource,
  d.origin_super_cluster_name AS originSuperCluster,
  d.destination_super_cluster_name AS destinationSuperCluster
FROM ${ds} ds
LEFT JOIN ${demand} d
  ON d.id = ds.demand_id
LEFT JOIN ${tlmsBid} mb
  ON mb.reference_id = ds.id
WHERE ds.created_at IS NOT NULL
  AND to_date(ds.created_at) >= to_date(:p0)
  AND to_date(ds.created_at) <= to_date(:p1)
  AND upper(trim(coalesce(ds.original_source_bidding, ''))) = 'FO_APP'
ORDER BY ds.created_at DESC, ds.id DESC
LIMIT ${limit}`;
}

// Databricks returns booleans as strings over the JSON_ARRAY wire format, and
// the engine compares them with `if (r.isFulfilled)`. Normalise once, here,
// rather than making every metric defensive.
function asBool(v) {
  return v === true || v === 'true' || v === 1 || v === '1';
}

function normalise(rows, okField) {
  for (const r of rows) {
    r[okField] = asBool(r[okField]);
    if (r.isCalled != null) r.isCalled = asBool(r.isCalled);
    if (r.isVehicleAvailable != null) r.isVehicleAvailable = asBool(r.isVehicleAvailable);
    if (r.isPlacementAvailable != null) r.isPlacementAvailable = asBool(r.isPlacementAvailable);
    if (!r.lane) r.lane = 'Unknown';
    if (!r.superClusterLane) {
      r.superClusterLane = `${r.originSuperCluster || 'Unknown'} → ${r.destinationSuperCluster || 'Unknown'}`;
    }
    // Canonical zone (North/South/East/West/Central) via liquid-lane / SC map.
    r.region = zone.resolveZone(r);
    if (!r.createdDate && typeof r.createdAt === 'string') r.createdDate = r.createdAt.slice(0, 10);
    if (r.demandId == null && r.matchedDemandId != null) r.demandId = String(r.matchedDemandId);
    // Clamp impossible negative latencies (joined demand activity before post).
    if (r.touchHours != null && Number(r.touchHours) < 0) {
      r.touchHours = null;
      r.firstActionAt = null;
    }
    if (r.ttcHours != null && Number(r.ttcHours) < 0) r.ttcHours = 0;
    if (r.ttfHours != null && Number(r.ttfHours) < 0) r.ttfHours = 0;
  }
  return rows;
}

// Funnel rows carry their own booleans and counts. Counts come back as strings
// over the JSON_ARRAY wire format, and the engine adds them up.
function normaliseFunnel(rows) {
  for (const r of rows) {
    r.isCalled = asBool(r.isCalled);
    r.isPlaced = asBool(r.isPlaced);
    for (const k of ['matchedCount', 'exactMatchedCount', 'calledCount']) r[k] = Number(r[k]) || 0;
    if (!r.superClusterLane) {
      r.superClusterLane = `${r.originSuperCluster || 'Unknown'} → ${r.destinationSuperCluster || 'Unknown'}`;
    }
    r.region = zone.resolveZone(r);
    if (!r.createdDate && typeof r.createdAt === 'string') r.createdDate = r.createdAt.slice(0, 10);
  }
  return rows;
}

function normaliseOutreach(rows) {
  for (const r of rows) {
    r.isConnected = asBool(r.isConnected);
    r.isPicked = asBool(r.isPicked);
    r.isMeaningful = asBool(r.isMeaningful);
    if (r.inventoryId != null) r.inventoryId = String(r.inventoryId).trim() || null;
    if (!r.createdDate && typeof r.createdAt === 'string') r.createdDate = r.createdAt.slice(0, 10);
  }
  return rows;
}

function windowFor(days) {
  const to = new Date();
  to.setUTCHours(0, 0, 0, 0);
  const from = new Date(to.getTime() - (Math.max(1, days) - 1) * 86400000);
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

// Runs both pulls, stores the snapshot, returns the metadata.
async function runSync(opts = {}) {
  if (!db.isConfigured()) {
    throw new Error('DATABRICKS_TOKEN is not configured — there is nothing to sync from.');
  }

  const days = Math.min(Math.max(Number(opts.days) || DEFAULT_DAYS, 1), 1095);
  const limit = Math.min(Math.max(Number(opts.maxRows) || MAX_ROWS, 1000), 1_000_000);
  const window = windowFor(days);
  const startedAt = Date.now();

  const params = [
    { name: 'p0', value: window.from, type: 'STRING' },
    { name: 'p1', value: window.to, type: 'STRING' }
  ];

  // Demand + inventory-match (Metabase 1190) + FO App bids. Inventory is demand_supply
  // matched_by=INVENTORY — keep demand if that join fails.
  const demand = await db.query(demandQuery(window.from, window.to, limit), params, { rowLimit: limit });
  let inventory = { rows: [] };
  let inventoryError = null;
  try {
    inventory = await db.query(inventoryQuery(window.from, window.to, limit), params, { rowLimit: limit });
  } catch (e) {
    inventoryError = e.message || String(e);
  }
  let bids = { rows: [] };
  let bidsError = null;
  try {
    bids = await db.query(bidsQuery(window.from, window.to, limit), params, { rowLimit: limit });
  } catch (e) {
    bidsError = e.message || String(e);
  }

  let invFunnel = { rows: [] };
  let invFunnelError = null;
  try {
    invFunnel = await db.query(invFunnelQuery(window.from, window.to, limit), params, { rowLimit: limit });
  } catch (e) {
    invFunnelError = e.message || String(e);
  }

  let outreach = { rows: [] };
  let outreachError = null;
  let outreachLatest = null;
  try {
    outreach = await db.query(outreachQuery(window.from, window.to, limit), params, { rowLimit: limit });
    const latest = await db.query(outreachLatestQuery(), [], { rowLimit: 1 });
    outreachLatest = latest.rows?.[0]?.latest || null;
  } catch (e) {
    outreachError = e.message || String(e);
  }

  const dataset = {
    demand: normalise(demand.rows, 'isFulfilled'),
    inventory: normalise(inventory.rows, 'isConverted'),
    bids: normalise(bids.rows, 'isConverted'),
    // A failed query is null, not an empty list: the engine reads an empty list
    // as "no calls", which is a finding, and null as "this did not load".
    invFunnel: invFunnelError ? null : normaliseFunnel(invFunnel.rows),
    invFunnelError: invFunnelError || undefined,
    outreach: outreachError ? null : normaliseOutreach(outreach.rows),
    outreachError: outreachError || undefined,
    outreachLatest,
    // Metabase 1190 inventory-match funnel (Exact / Origin share these stages).
    funnelStages: S.getSchema().inventory.funnelStages || [
      'MATCHED', 'CALLED', 'VEHICLE_AVAILABLE', 'PLACED'
    ]
  };

  // ORDER BY created DESC means a truncated pull keeps the most recent rows, so
  // the window it actually covers is shorter than the one requested. Say so
  // rather than letting the dashboard imply full coverage.
  const earliest = arr => arr.reduce((m, r) => (!m || r.createdDate < m ? r.createdDate : m), null);
  const truncated = {
    demand: dataset.demand.length >= limit,
    inventory: dataset.inventory.length >= limit,
    bids: dataset.bids.length >= limit,
    invFunnel: (dataset.invFunnel || []).length >= limit,
    outreach: (dataset.outreach || []).length >= limit
  };

  const meta = await store.writeSnapshot(dataset, {
    window,
    requestedDays: days,
    rowLimit: limit,
    rows: {
      demand: dataset.demand.length,
      inventory: dataset.inventory.length,
      bids: dataset.bids.length,
      invFunnel: (dataset.invFunnel || []).length,
      outreach: (dataset.outreach || []).length
    },
    covers: {
      demandFrom: earliest(dataset.demand),
      inventoryFrom: earliest(dataset.inventory),
      bidsFrom: earliest(dataset.bids),
      invFunnelFrom: earliest(dataset.invFunnel || []),
      outreachFrom: earliest(dataset.outreach || [])
    },
    truncated: truncated.demand || truncated.inventory || truncated.bids || truncated.invFunnel || truncated.outreach ? truncated : null,
    inventoryError: inventoryError || undefined,
    bidsError: bidsError || undefined,
    invFunnelError: invFunnelError || undefined,
    outreachError: outreachError || undefined,
    outreachLatest: outreachLatest || undefined,
    queryMs: Date.now() - startedAt,
    statements: 1 + (inventoryError ? 0 : 1) + (bidsError ? 0 : 1) + (invFunnelError ? 0 : 1) + (outreachError ? 0 : 2)
  });

  return meta;
}

module.exports = { runSync, windowFor, bidsQuery, inventoryQuery, invFunnelQuery, outreachQuery, DEFAULT_DAYS, MAX_ROWS };
