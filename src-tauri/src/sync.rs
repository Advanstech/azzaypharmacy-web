//! Native background sync daemon.
//!
//! Runs on Tauri's async runtime, independent of webview JS state:
//!   - probes the API every ~15s (real HTTP, not navigator.onLine)
//!   - drains the SQLite outbox oldest-first when the API is reachable
//!   - emits `nexus://connectivity` and `nexus://sync-status` events so the
//!     frontend renders live status
//!
//! The queued payload is a fully-formed GraphQL `variables` object built by
//! the webview — the daemon stays generic and never maps sale fields.

use serde::Serialize;
use serde_json::json;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

use crate::outbox;

const PROBE_INTERVAL: Duration = Duration::from_secs(15);
const OFFLINE_PROBE_INTERVAL: Duration = Duration::from_secs(8);
const HEALTHY_PROBE_INTERVAL: Duration = Duration::from_secs(45);
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_ATTEMPTS: i64 = 8;

const SYNC_MUTATION: &str = r#"mutation SyncSale(
  $userId: String!, $branchId: String!, $items: [SaleItemInput!]!,
  $paymentMethod: PaymentMethod!, $amountPaid: Float!,
  $customerId: String, $customerName: String, $customerPhone: String,
  $customerEmail: String, $cashAmount: Float, $momoAmount: Float,
  $clientRef: String, $soldAt: String
) {
  createSale(
    userId: $userId, branchId: $branchId, items: $items,
    paymentMethod: $paymentMethod, amountPaid: $amountPaid,
    customerId: $customerId, customerName: $customerName,
    customerPhone: $customerPhone, customerEmail: $customerEmail,
    cashAmount: $cashAmount, momoAmount: $momoAmount, clientRef: $clientRef,
    soldAt: $soldAt
  ) { id receiptNo totalAmount }
}"#;

#[derive(Clone, Default)]
pub struct SyncConfig {
    pub api_url: Option<String>,
    pub token: Option<String>,
    pub user_id: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
struct SyncStatus {
    state: String, // "online" | "offline" | "syncing"
    pending: i64,
    dead: i64,
    synced: i64,
    failed: i64,
    last_error: Option<String>,
    last_sync: Option<i64>,
}

fn api_root(api_url: &str) -> String {
    match api_url.find("/graphql") {
        Some(i) => api_url[..i].to_string(),
        None => api_url.trim_end_matches('/').to_string(),
    }
}

fn emit_status(app: &AppHandle, s: &SyncStatus) {
    let _ = app.emit("nexus://sync-status", s.clone());
}

async fn probe(client: &reqwest::Client, api_url: &str) -> bool {
    let root = api_root(api_url);
    match client
        .get(format!("{root}/"))
        .timeout(PROBE_TIMEOUT)
        .send()
        .await
    {
        Ok(res) => res.status().as_u16() < 600,
        Err(_) => false,
    }
}

fn is_retryable_status(status: u16) -> bool {
    matches!(status, 408 | 429 | 500 | 502 | 503 | 504)
}

fn is_retryable_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("timeout")
        || m.contains("timed out")
        || m.contains("network")
        || m.contains("connection reset")
        || m.contains("connection refused")
        || m.contains("temporarily unavailable")
        || m.contains("too many requests")
        || m.contains("rate limit")
        || m.contains("bad gateway")
        || m.contains("service unavailable")
        || m.contains("gateway timeout")
}

fn is_permanent_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("not found")
        || m.contains("invalid")
        || m.contains("validation")
        || m.contains("unauthorized")
        || m.contains("forbidden")
        || m.contains("graphql")
}

fn validate_graphql_response(body: &str, expected_sale: bool) -> Result<(), String> {
    let response: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("invalid GraphQL response: {e}"))?;

    if let Some(errors) = response.get("errors") {
        let has_errors = !errors.is_null()
            && errors
                .as_array()
                .map(|items| !items.is_empty())
                .unwrap_or(true);
        if has_errors {
            return Err(format!("GraphQL errors: {errors}"));
        }
    }

    let data = response
        .get("data")
        .filter(|value| value.is_object())
        .ok_or_else(|| "GraphQL response is missing data".to_string())?;

    if expected_sale
        && !data
            .get("createSale")
            .and_then(serde_json::Value::as_object)
            .and_then(|sale| sale.get("id"))
            .and_then(serde_json::Value::as_str)
            .is_some_and(|id| !id.is_empty())
    {
        return Err("GraphQL response is missing the created sale".into());
    }

    Ok(())
}

fn next_probe_delay(online: bool, pending: i64) -> Duration {
    if !online {
        return OFFLINE_PROBE_INTERVAL;
    }
    if pending > 0 {
        return PROBE_INTERVAL;
    }
    HEALTHY_PROBE_INTERVAL
}

async fn drain_queue(app: &AppHandle, client: &reqwest::Client, cfg: &SyncConfig) {
    let api_url = match &cfg.api_url {
        Some(u) => u.clone(),
        None => return,
    };
    let token = cfg.token.clone();
    let user_id = cfg.user_id.clone();
    if token.is_none() || user_id.is_none() {
        return;
    }

    let conn = match outbox::open_for_app(app) {
        Ok(c) => c,
        Err(e) => {
            log::error!("[sync] outbox open failed: {e}");
            return;
        }
    };

    // Dead rows are never permanent evidence of bad data — most are victims of
    // transient server outages. Revive them so every drain cycle is a fresh
    // chance to sync; rows that genuinely cannot sync re-die cheaply.
    match outbox::revive_dead(&conn) {
        Ok(n) if n > 0 => log::info!("[sync] revived {n} dead queued operations for retry"),
        Err(e) => log::warn!("[sync] dead-row revival failed: {e}"),
        _ => {}
    }

    let rows = match outbox::list(&conn, "pending") {
        Ok(r) => r,
        Err(e) => {
            log::error!("[sync] outbox list failed: {e}");
            return;
        }
    };
    if rows.is_empty() {
        return;
    }

    let mut synced = 0i64;
    let mut failed = 0i64;

    for row in rows {
        let mut variables: serde_json::Value = match serde_json::from_str(&row.variables) {
            Ok(v) => v,
            Err(e) => {
                let _ = outbox::mark_failed(&conn, &row.id, &format!("bad payload: {e}"), 1);
                failed += 1;
                continue;
            }
        };

        let offline_lease = variables
            .get("_offlineLease")
            .cloned()
            .or_else(|| local_lease_metadata(&conn, &variables));
        if variables.get("_offlineAttachments").is_some() {
            log::debug!("[sync] leaving expense attachments {} for the webview uploader", row.id);
            continue;
        }
        if let Some(values) = variables.as_object_mut() {
            values.remove("_syncOwnerId");
            values.remove("_offlineLease");
        }

        let is_sale_op = row
            .mutation
            .as_deref()
            .map(|m| m.contains("createSale"))
            .unwrap_or(true);
        let mutation = if is_sale_op {
            // Frozen mutation copies in old rows predate soldAt support — always
            // sync sales through the canonical current mutation instead.
            SYNC_MUTATION
        } else {
            row.mutation.as_deref().unwrap_or(SYNC_MUTATION)
        };
        if is_sale_op {
            if let Some(values) = variables.as_object_mut() {
                if !values.contains_key("soldAt") {
                    // Preserve the original sale date: the row's creation time is
                    // when the cashier actually made the sale, so end-of-day and
                    // accounting land on the correct day even after days queued.
                    if let Some(iso) = chrono::DateTime::from_timestamp(row.created_at, 0)
                        .map(|dt| dt.to_rfc3339())
                    {
                        values.insert("soldAt".to_string(), serde_json::Value::String(iso));
                    }
                }
            }
        }
        let mut req = client
            .post(&api_url)
            .timeout(REQUEST_TIMEOUT)
            .json(&json!({ "query": mutation, "variables": variables }));
        if let Some(t) = &token {
            req = req.bearer_auth(t);
        }
        if let Some(lease) = offline_lease {
            if let Some(device_id) = lease.get("deviceId").and_then(serde_json::Value::as_str) {
                req = req.header("X-Offline-Device-ID", device_id);
            }
            if let Some(tokens) = lease.get("tokens") {
                if let Ok(value) = serde_json::to_string(tokens) {
                    req = req.header("X-Offline-Branch-Leases", value);
                }
            }
        }

        match req.send().await {
            Ok(res) => {
                let status = res.status();
                let body = match res.text().await {
                    Ok(body) => body,
                    Err(e) => {
                        let msg = format!("response read error: {e}");
                        log::warn!("[sync] failed to read response for {}: {}", row.id, msg);
                        let _ = outbox::mark_failed(&conn, &row.id, &msg, MAX_ATTEMPTS);
                        failed += 1;
                        break;
                    }
                };
                let response_error = if status.is_success() {
                    validate_graphql_response(&body, is_sale_op).err()
                } else {
                    Some(body.clone())
                };

                if let Some(response_error) = response_error {
                    let response_summary: String = response_error.chars().take(300).collect();
                    let msg = format!("HTTP {status}: {response_summary}");
                    let lower = msg.to_lowercase();
                    let token_rejected = status.as_u16() == 401
                        || lower.contains("invalid token")
                        || lower.contains("token expired")
                        || lower.contains("unauthorized");
                    let role_forbidden = status.as_u16() == 403 || lower.contains("forbidden");
                    if token_rejected || role_forbidden {
                        // Leave the row pending — never mark failed. A session with
                        // a valid token / sufficient role can still sync it later.
                        log::warn!("[sync] authorization required for queued operation {}; leaving pending", row.id);
                        failed += 1;
                        if token_rejected {
                            // The session token itself is rejected — every later op fails too.
                            break;
                        }
                        // Role-forbidden only: skip this op but keep draining the rest,
                        // otherwise one manager-only op would block the whole queue.
                        continue;
                    }
                    let is_retryable = is_retryable_status(status.as_u16())
                        || is_retryable_error(&msg)
                        || (status.as_u16() >= 500 && status.as_u16() < 600);
                    // No failure is instant-death: even "validation" errors are
                    // frequently server-side bugs (e.g. a missing table or a
                    // crashed deploy) that heal once the server recovers.
                    let dead_after = MAX_ATTEMPTS;
                    let dead = outbox::mark_failed(&conn, &row.id, &msg, dead_after).unwrap_or(false);
                    if is_permanent_error(&msg) && dead {
                        log::warn!("[sync] sale {} retired as dead: {}", row.id, msg);
                    } else if is_retryable {
                        log::warn!("[sync] retryable failure for sale {}: {}", row.id, msg);
                    }
                    failed += 1;
                    if !is_retryable {
                        continue;
                    }
                } else {
                    let _ = outbox::remove(&conn, &row.id);
                    synced += 1;
                    log::info!("[sync] synced sale {}", row.id);
                }
            }
            Err(e) => {
                let msg = format!("request error: {e}");
                log::warn!("[sync] network issue while draining, will retry later: {}", msg);
                let _ = outbox::mark_failed(&conn, &row.id, &msg, MAX_ATTEMPTS);
                failed += 1;
                break;
            }
        }

        let stats = outbox::stats(&conn).unwrap_or(outbox::QueueStats {
            pending: 0,
            dead: 0,
            oldest_pending: None,
        });
        emit_status(
            app,
            &SyncStatus {
                state: "syncing".into(),
                pending: stats.pending,
                dead: stats.dead,
                synced,
                failed,
                last_error: None,
                last_sync: Some(chrono::Utc::now().timestamp()),
            },
        );
    }

    if synced > 0 || failed > 0 {
        let stats = outbox::stats(&conn).unwrap_or(outbox::QueueStats {
            pending: 0,
            dead: 0,
            oldest_pending: None,
        });
        emit_status(
            app,
            &SyncStatus {
                state: "online".into(),
                pending: stats.pending,
                dead: stats.dead,
                synced,
                failed,
                last_error: None,
                last_sync: Some(chrono::Utc::now().timestamp()),
            },
        );
    }
}

fn local_lease_metadata(
    conn: &rusqlite::Connection,
    variables: &serde_json::Value,
) -> Option<serde_json::Value> {
    let branch_ids = ["branchId", "sourceBranchId", "destBranchId"]
        .iter()
        .filter_map(|key| variables.get(*key).and_then(serde_json::Value::as_str))
        .collect::<Vec<_>>();
    if branch_ids.is_empty() {
        return None;
    }

    let mut device_id: Option<String> = None;
    let mut tokens = serde_json::Map::new();
    for branch_id in branch_ids {
        let cache_key = format!("kv:branch_offline_lease:{branch_id}");
        let raw = match outbox::get_local_cache(conn, &cache_key) {
            Ok(Some(raw)) => raw,
            Ok(None) => {
                log::warn!("[sync] no cached offline lease for branch {branch_id}");
                return None;
            }
            Err(error) => {
                log::error!("[sync] could not read cached offline lease for branch {branch_id}: {error}");
                return None;
            }
        };
        let lease: serde_json::Value = match serde_json::from_str(&raw) {
            Ok(lease) => lease,
            Err(error) => {
                log::error!("[sync] cached offline lease for branch {branch_id} is invalid: {error}");
                return None;
            }
        };
        let lease_device = match lease.get("deviceId").and_then(serde_json::Value::as_str) {
            Some(device_id) => device_id,
            None => {
                log::error!("[sync] cached offline lease for branch {branch_id} has no device ID");
                return None;
            }
        };
        let token = match lease.get("token").and_then(serde_json::Value::as_str) {
            Some(token) => token,
            None => {
                log::error!("[sync] cached offline lease for branch {branch_id} has no token");
                return None;
            }
        };
        if device_id.as_deref().is_some_and(|existing| existing != lease_device) {
            return None;
        }
        device_id = Some(lease_device.to_owned());
        tokens.insert(branch_id.to_owned(), serde_json::Value::String(token.to_owned()));
    }
    Some(serde_json::json!({ "deviceId": device_id?, "tokens": tokens }))
}

/// Run one drain cycle on demand (manual "sync now" from the UI).
pub async fn drain_once(app: &AppHandle, cfg: &SyncConfig) {
    if cfg.api_url.is_none() {
        return;
    }
    let client = reqwest::Client::new();
    drain_queue(app, &client, cfg).await;
}

pub fn spawn_daemon(app: AppHandle, cfg: std::sync::Arc<Mutex<SyncConfig>>) {
    tauri::async_runtime::spawn(async move {
        let client = reqwest::Client::new();
        let mut was_online = false;

        loop {
            let api_url = cfg.lock().ok().and_then(|c| c.api_url.clone());

            let online = match &api_url {
                Some(url) => probe(&client, url).await,
                None => false,
            };

            if online != was_online {
                let _ = app.emit(
                    "nexus://connectivity",
                    json!({ "online": online, "ts": chrono::Utc::now().timestamp() }),
                );
                was_online = online;
            }

            if online {
                let snapshot = cfg.lock().ok().map(|c| SyncConfig {
                    api_url: c.api_url.clone(),
                    token: c.token.clone(),
                    user_id: c.user_id.clone(),
                });
                if let Some(c) = snapshot {
                    drain_queue(&app, &client, &c).await;
                }

                // Emit resting status (pending count may have changed)
                if let Ok(conn) = outbox::open_for_app(&app) {
                    if let Ok(stats) = outbox::stats(&conn) {
                        emit_status(
                            &app,
                            &SyncStatus {
                                state: "online".into(),
                                pending: stats.pending,
                                dead: stats.dead,
                                synced: 0,
                                failed: 0,
                                last_error: None,
                                last_sync: None,
                            },
                        );
                    }
                }
            } else {
                emit_status(
                    &app,
                    &SyncStatus {
                        state: "offline".into(),
                        pending: -1,
                        dead: 0,
                        synced: 0,
                        failed: 0,
                        last_error: None,
                        last_sync: None,
                    },
                );
            }

            let pending = outbox::open_for_app(&app)
                .ok()
                .and_then(|conn| outbox::stats(&conn).ok())
                .map(|stats| stats.pending)
                .unwrap_or(0);

            tokio::time::sleep(next_probe_delay(online, pending)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        is_retryable_status, local_lease_metadata, next_probe_delay, validate_graphql_response,
    };
    use crate::outbox;
    use std::time::Duration;

    #[test]
    fn retryable_http_codes_are_retried() {
        assert!(is_retryable_status(429));
        assert!(is_retryable_status(503));
        assert!(!is_retryable_status(400));
        assert!(!is_retryable_status(401));
    }

    #[test]
    fn offline_and_pending_use_faster_probe_backoff() {
        assert_eq!(next_probe_delay(false, 0), Duration::from_secs(8));
        assert_eq!(next_probe_delay(true, 3), Duration::from_secs(15));
        assert_eq!(next_probe_delay(true, 0), Duration::from_secs(45));
    }

    #[test]
    fn only_valid_graphql_data_responses_are_accepted() {
        assert!(validate_graphql_response(r#"{"data":{"createSale":{"id":"sale-1"}}}"#, true).is_ok());
        assert!(validate_graphql_response(r#"{"data":{"createSale":null},"errors":[{"message":"rejected"}]}"#, true).is_err());
        assert!(validate_graphql_response(r#"{"data":{},"errors":[]}"#, true).is_err());
        assert!(validate_graphql_response(r#"{"data":{},"errors":[]}"#, false).is_ok());
        assert!(validate_graphql_response(r#"{"errors":[{"message":"rejected"}]}"#, false).is_err());
        assert!(validate_graphql_response("not json", false).is_err());
    }

    #[test]
    fn legacy_queue_rows_reuse_cached_branch_lease() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE local_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
            [],
        )
        .unwrap();
        outbox::set_local_cache(
            &conn,
            "kv:branch_offline_lease:branch-a",
            r#"{"deviceId":"device-a","token":"lease-a","expiresAt":"2099-01-01T00:00:00.000Z"}"#,
        )
        .unwrap();

        let metadata =
            local_lease_metadata(&conn, &serde_json::json!({ "branchId": "branch-a" })).unwrap();
        assert_eq!(metadata["deviceId"], "device-a");
        assert_eq!(metadata["tokens"]["branch-a"], "lease-a");
    }

    #[test]
    fn legacy_transfer_requires_leases_for_both_branches() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE local_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
            [],
        )
        .unwrap();
        outbox::set_local_cache(
            &conn,
            "kv:branch_offline_lease:source",
            r#"{"deviceId":"device-a","token":"source-token"}"#,
        )
        .unwrap();

        assert!(local_lease_metadata(
            &conn,
            &serde_json::json!({ "sourceBranchId": "source", "destBranchId": "destination" })
        )
        .is_none());
    }
}
