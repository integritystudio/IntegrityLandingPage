-- Seed rows for the usage-buckets single-writer migration test (CR43). The schema, the
-- original upsert_daily_usage_bucket trigger (20260320020001) included, comes from the
-- migrations before it (pg-harness.sh), so the migration is tested replacing it.
-- Rows are seeded through that old trigger and then drifted the way the Worker rollup
-- drifted them, so the backfill is exercised on real damage. Each event carries the route,
-- request id and source usage_events requires.

set timezone = 'UTC';

insert into public.organizations (id, slug, name) values ('00000000-0000-0000-0000-00000000000a', 'org-a', 'Org A');

-- 'drifted': three events, 15 units, latencies 100/200/300. The old trigger gets
-- this right; the UPDATE below is the rollup's capped recount overwriting it.
insert into public.usage_events (organization_id, route, request_id, source, metric_key, quantity, latency_ms, created_at) values
  ('00000000-0000-0000-0000-00000000000a', '/v1/ingest', gen_random_uuid()::text, 'api', 'api_requests', 5, 100, '2026-09-20 10:00Z'),
  ('00000000-0000-0000-0000-00000000000a', '/v1/ingest', gen_random_uuid()::text, 'api', 'api_requests', 5, 200, '2026-09-20 11:00Z'),
  ('00000000-0000-0000-0000-00000000000a', '/v1/ingest', gen_random_uuid()::text, 'api', 'api_requests', 5, 300, '2026-09-20 12:00Z');
update public.usage_buckets_daily set total_quantity = 10, request_count = 2
 where metric_key = 'api_requests' and bucket_date = '2026-09-20';

-- 'poisoned': a NULL latency first (as /v1/ingest/otel always sends), then 50.
-- The old average goes NULL on the first row and stays NULL.
insert into public.usage_events (organization_id, route, request_id, source, metric_key, quantity, latency_ms, created_at) values
  ('00000000-0000-0000-0000-00000000000a', '/v1/ingest/otel', gen_random_uuid()::text, 'api', 'otel_spans', 4, null, '2026-09-21 10:00Z'),
  ('00000000-0000-0000-0000-00000000000a', '/v1/ingest/otel', gen_random_uuid()::text, 'api', 'otel_spans', 1, 50,   '2026-09-21 11:00Z');

-- 'orphan': a bucket with no ledger events behind it.
insert into public.usage_buckets_daily (organization_id, bucket_date, metric_key, total_quantity, request_count, avg_latency_ms)
values ('00000000-0000-0000-0000-00000000000a', '2026-09-01', 'legacy', 7, 7, 12);
