// Operations telemetry for the publisher: after every job, its metrics and a
// structured log line (fixed message, fields apart, a trace id) are sent to
// site-analytics (POST /v1/ops), which stores them in ClickHouse for Grafana.
//
//   OPS_URL=http://127.0.0.1:4320  OPS_TOKEN=…  npm run admin
//
// Without OPS_URL nothing is sent. Sending never blocks or fails a job: a
// failed send is retried with the next job (a small in-memory backlog).

import { randomBytes } from "node:crypto";

const SERVICE = "static-motors-publisher";
const url = process.env.OPS_URL?.replace(/\/$/, "");
const token = process.env.OPS_TOKEN;
let backlog = { metrics: [], logs: [] };

export const newTraceId = () => randomBytes(16).toString("hex");

/** What one job did, as metrics and a log line. */
export function jobTelemetry(job, { summary, error, ms, traceId }) {
  const ts = Date.now();
  const labels = { kind: job.kind };
  const metrics = [{ name: "publish_job_ms", labels, value: ms, ts }];
  const s = summary ?? {};
  const files = Array.isArray(s.written) ? s.written.length : (s.written ?? s.files ?? 0);
  if (typeof files === "number") metrics.push({ name: "publish_files_written", labels, value: files, ts });
  if (s.delta?.cars !== undefined) metrics.push({ name: "publish_delta_cars", labels, value: s.delta.cars, ts });
  if (s.unchanged !== undefined) metrics.push({ name: "publish_pages_unchanged", labels, value: s.unchanged, ts });
  if (job.events) metrics.push({ name: "publish_events", labels, value: job.events, ts });
  metrics.push({ name: "publish_jobs", labels: { ...labels, result: error ? "failed" : "ok" }, value: 1, ts });
  const fields = { job_id: String(job.id), kind: job.kind, ms: String(Math.round(ms)) };
  if (error) fields.error = String(error.message ?? error).slice(0, 500);
  else if (typeof files === "number") fields.files_written = String(files);
  const log = { level: error ? "ERROR" : "INFO", message: error ? "job failed" : "job finished", target: "publisher", fields, trace_id: traceId, ts };
  return { metrics, logs: [log] };
}

export async function send({ metrics, logs }) {
  if (!url || !token) return;
  backlog.metrics.push(...metrics);
  backlog.logs.push(...logs);
  const batch = { service: SERVICE, metrics: backlog.metrics.slice(-1000), logs: backlog.logs.slice(-500) };
  try {
    const res = await fetch(`${url}/v1/ops`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    backlog = { metrics: [], logs: [] };
  } catch (err) {
    // keep for the next job, bounded
    backlog = { metrics: batch.metrics, logs: batch.logs };
    console.warn(`ops telemetry not sent (${err.message}); ${batch.metrics.length} metrics waiting`);
  }
}
