//! Can this Mac reach a resident's model? (WP-73)
//!
//! Claude's adapter drops its runtime's retry notices, so a turn whose model
//! is out of reach looks, from the desktop, exactly like a long think. While a
//! turn is silent the conversation asks this command instead: resolve the
//! model's host and open one TCP connection to its port, each step limited to
//! three seconds, then close it. No TLS, no request, nothing written to the
//! socket, nothing kept between calls.
//!
//! It answers only for an address it knows without guessing. A Claude-family
//! resident talks to the base address its launcher is given, else
//! `api.anthropic.com:443`. Any other runtime, a resident whose launcher routes
//! through a proxy, or one pointed at a cloud provider's endpoint is `unknown`:
//! a direct test there would say something untrue, and `unknown` never changes
//! what the owner sees.
//!
//! The provider is named only for Anthropic's own address. Behind any other
//! base address sits something the desktop cannot name, so the words say "the
//! model".
//!
//! Claude Code's settings files add nothing here: a managed Claude resident's
//! sessions are opened with no setting sources (buzz-acp's
//! `managed_claude_session_metadata`), so its user, project and local
//! settings are never loaded. Only an administrator's managed tier still
//! applies, and its origins are not all files this command could read; that
//! tier is not consulted here.

use std::time::Duration;

use serde::Serialize;
use tauri::AppHandle;

use crate::managed_agents::{
    anthropic_auth, known_acp_runtime, load_global_agent_config, load_managed_agents,
    load_personas, record_agent_command, resolve_effective_agent_env,
};

/// Each step — resolving the host, then connecting — gets this long.
const STEP_LIMIT: Duration = Duration::from_secs(3);
const ANTHROPIC_HOST: &str = "api.anthropic.com";
const HTTPS_PORT: u16 = 443;
/// The provider's plain name, said only for Anthropic's own address.
const CLAUDE_PROVIDER: &str = "Claude";
/// A launcher with any of these routes its traffic elsewhere first. The plain
/// HTTP keys count too: the runtime falls back to them for secure traffic.
const PROXY_KEYS: [&str; 6] = [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
];
/// Claude Code sends its requests to a cloud provider's endpoint instead.
const CLOUD_PROVIDER_KEYS: [&str; 3] = [
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

/// What one check found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelReachabilityStatus {
    /// The host resolved and a connection to its port opened.
    Reachable,
    /// The host did not resolve, or nothing answered on its port in time.
    Unreachable,
    /// No honest test was possible; the conversation shows nothing.
    Unknown,
}

/// The answer the conversation reads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelReachability {
    /// What the check found.
    pub status: ModelReachabilityStatus,
    /// The provider's plain name, only when the address is the provider's own.
    pub provider: Option<String>,
}

/// A host and port the desktop knows a resident's model lives at.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ModelAddress {
    host: String,
    port: u16,
}

/// Test whether this Mac can reach the resident's model. Stateless: every call
/// reads the resident's launch settings afresh and keeps nothing.
#[tauri::command]
pub async fn probe_model_reachability(
    resident_pubkey: String,
    app: AppHandle,
) -> Result<ModelReachability, String> {
    let lookup_app = app.clone();
    let address =
        tokio::task::spawn_blocking(move || resident_model_address(&lookup_app, &resident_pubkey))
            .await
            .map_err(|_| "Model reachability check was interrupted".to_string())?;
    Ok(reachability_for(address, STEP_LIMIT).await)
}

/// Where this resident's launcher sends its model traffic, when that is known.
fn resident_model_address(app: &AppHandle, resident_pubkey: &str) -> Option<ModelAddress> {
    let records = load_managed_agents(app).ok()?;
    let record = records
        .iter()
        .find(|record| record.pubkey.eq_ignore_ascii_case(resident_pubkey))?;
    let personas = load_personas(app).unwrap_or_default();
    let global = load_global_agent_config(app).unwrap_or_default();
    let command = record_agent_command(record, &personas);
    let runtime = known_acp_runtime(&command);
    let effective = resolve_effective_agent_env(record, &personas, runtime, &global);
    // The launch's own settings win over what it inherits from the desktop,
    // the order the spawn writes them in.
    let env = |key: &str| {
        effective
            .env
            .get(key)
            .cloned()
            .or_else(|| std::env::var(key).ok())
    };
    // Reads only the connection's marker file, never the Keychain.
    let api_billing = anthropic_auth::owner(app)
        .ok()
        .and_then(|owner| anthropic_auth::connection(app, &owner).ok().flatten())
        .is_some();
    model_address(
        runtime.map(|runtime| runtime.id),
        record.native_runtime_binding.is_some(),
        api_billing,
        env,
    )
}

/// Decide the address from the resident's launch settings. Pure, so every
/// rule is tested without an app.
///
/// Codex is `None` on purpose: its address comes from its own login and
/// configuration, which the desktop would have to guess at.
fn model_address(
    runtime_id: Option<&str>,
    native_runtime: bool,
    api_billing: bool,
    env: impl Fn(&str) -> Option<String>,
) -> Option<ModelAddress> {
    if native_runtime || runtime_id != Some("claude") {
        return None;
    }
    let set = |key: &str| env(key).is_some_and(|value| !value.trim().is_empty());
    if PROXY_KEYS.iter().any(|key| set(key)) {
        return None;
    }
    let claude = |host: &str, port: u16| ModelAddress {
        host: host.to_string(),
        port,
    };
    // API billing pins the launch to Anthropic's own address.
    if api_billing {
        return Some(claude(ANTHROPIC_HOST, HTTPS_PORT));
    }
    let enabled = |key: &str| {
        env(key).is_some_and(|value| {
            let value = value.trim();
            !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false")
        })
    };
    if CLOUD_PROVIDER_KEYS.iter().any(|key| enabled(key)) {
        return None;
    }
    match env("ANTHROPIC_BASE_URL").filter(|value| !value.trim().is_empty()) {
        None => Some(claude(ANTHROPIC_HOST, HTTPS_PORT)),
        Some(base) => {
            let url = url::Url::parse(base.trim()).ok()?;
            let host = url.host_str()?.trim_matches(|c| c == '[' || c == ']');
            Some(claude(host, url.port_or_known_default()?))
        }
    }
}

/// Run the check for a known address, or answer `unknown` without one.
async fn reachability_for(address: Option<ModelAddress>, limit: Duration) -> ModelReachability {
    let Some(address) = address else {
        return ModelReachability {
            status: ModelReachabilityStatus::Unknown,
            provider: None,
        };
    };
    ModelReachability {
        status: probe_address(&address.host, address.port, limit).await,
        provider: provider_name(&address.host),
    }
}

/// "Claude" for Anthropic's own address; no name behind any other.
fn provider_name(host: &str) -> Option<String> {
    host.eq_ignore_ascii_case(ANTHROPIC_HOST)
        .then(|| CLAUDE_PROVIDER.to_string())
}

/// Resolve `host`, then open a TCP connection to `port`, each within `limit`,
/// and close it at once. Nothing is written to the socket.
async fn probe_address(host: &str, port: u16, limit: Duration) -> ModelReachabilityStatus {
    let resolved = match tokio::time::timeout(limit, tokio::net::lookup_host((host, port))).await {
        Ok(Ok(addresses)) => addresses.collect::<Vec<_>>(),
        _ => return ModelReachabilityStatus::Unreachable,
    };
    if resolved.is_empty() {
        return ModelReachabilityStatus::Unreachable;
    }
    connect_any(&resolved, limit, |address| async move {
        tokio::net::TcpStream::connect(address).await.map(drop)
    })
    .await
}

/// Open a connection to one of `addresses` within `limit`, trying them all at
/// once: the first that connects answers `reachable`, so an address that
/// silently drops cannot use up the limit while another would answer.
/// `unreachable` only when none connects in time.
async fn connect_any<C, F>(
    addresses: &[std::net::SocketAddr],
    limit: Duration,
    connect: C,
) -> ModelReachabilityStatus
where
    C: Fn(std::net::SocketAddr) -> F,
    F: std::future::Future<Output = std::io::Result<()>>,
{
    let attempt = async {
        let mut attempts = addresses
            .iter()
            .map(|address| connect(*address))
            .collect::<futures_util::stream::FuturesUnordered<_>>();
        while let Some(result) = futures_util::StreamExt::next(&mut attempts).await {
            if result.is_ok() {
                return true;
            }
        }
        false
    };
    match tokio::time::timeout(limit, attempt).await {
        Ok(true) => ModelReachabilityStatus::Reachable,
        _ => ModelReachabilityStatus::Unreachable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tokio::io::AsyncReadExt;

    fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect();
        move |key| map.get(key).cloned()
    }

    fn claude_at(host: &str, port: u16) -> Option<ModelAddress> {
        Some(ModelAddress {
            host: host.to_string(),
            port,
        })
    }

    #[tokio::test]
    async fn an_invalid_name_is_unreachable() {
        let answer = reachability_for(claude_at("model.wp73.invalid", 443), STEP_LIMIT).await;
        assert_eq!(answer.status, ModelReachabilityStatus::Unreachable);
        assert_eq!(answer.provider, None, "not Anthropic's own address");
    }

    #[tokio::test]
    async fn a_local_listener_is_reachable_and_hears_nothing() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let heard = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut received = Vec::new();
            // The check closes its end at once, so this ends at EOF.
            tokio::time::timeout(Duration::from_secs(5), socket.read_to_end(&mut received))
                .await
                .unwrap()
                .unwrap();
            received
        });
        let answer = reachability_for(claude_at("127.0.0.1", port), STEP_LIMIT).await;
        assert_eq!(answer.status, ModelReachabilityStatus::Reachable);
        assert_eq!(answer.provider, None, "not Anthropic's own address");
        assert!(
            heard.await.unwrap().is_empty(),
            "nothing is sent on the socket"
        );
    }

    #[tokio::test]
    async fn a_closed_port_is_unreachable() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let answer = reachability_for(claude_at("127.0.0.1", port), STEP_LIMIT).await;
        assert_eq!(answer.status, ModelReachabilityStatus::Unreachable);
    }

    #[tokio::test]
    async fn no_known_address_is_unknown() {
        let answer = reachability_for(None, STEP_LIMIT).await;
        assert_eq!(
            answer,
            ModelReachability {
                status: ModelReachabilityStatus::Unknown,
                provider: None,
            }
        );
    }

    #[test]
    fn claude_defaults_to_anthropic() {
        assert_eq!(
            model_address(Some("claude"), false, false, env_of(&[])),
            claude_at("api.anthropic.com", 443)
        );
    }

    #[test]
    fn claude_uses_the_base_address_its_launcher_is_given() {
        assert_eq!(
            model_address(
                Some("claude"),
                false,
                false,
                env_of(&[("ANTHROPIC_BASE_URL", "https://gateway.example.test:8443/v1")])
            ),
            claude_at("gateway.example.test", 8443)
        );
        assert_eq!(
            model_address(
                Some("claude"),
                false,
                false,
                env_of(&[("ANTHROPIC_BASE_URL", "http://127.0.0.1")])
            ),
            claude_at("127.0.0.1", 80)
        );
        assert_eq!(
            model_address(
                Some("claude"),
                false,
                false,
                env_of(&[("ANTHROPIC_BASE_URL", "not a url")])
            ),
            None
        );
    }

    #[test]
    fn api_billing_pins_anthropic_whatever_the_base_address() {
        assert_eq!(
            model_address(
                Some("claude"),
                false,
                true,
                env_of(&[("ANTHROPIC_BASE_URL", "https://gateway.example.test")])
            ),
            claude_at("api.anthropic.com", 443)
        );
    }

    #[test]
    fn a_proxy_in_either_case_makes_it_unknown() {
        for key in PROXY_KEYS {
            assert_eq!(
                model_address(
                    Some("claude"),
                    false,
                    true,
                    env_of(&[(key, "http://proxy.example.test:3128")])
                ),
                None,
                "{key}"
            );
        }
        assert_eq!(
            model_address(
                Some("claude"),
                false,
                false,
                env_of(&[("HTTPS_PROXY", " ")])
            ),
            claude_at("api.anthropic.com", 443),
            "an empty proxy setting is no proxy"
        );
    }

    #[test]
    fn a_cloud_provider_endpoint_makes_it_unknown() {
        for key in CLOUD_PROVIDER_KEYS {
            assert_eq!(
                model_address(Some("claude"), false, false, env_of(&[(key, "1")])),
                None,
                "{key}"
            );
        }
        assert_eq!(
            model_address(
                Some("claude"),
                false,
                false,
                env_of(&[("CLAUDE_CODE_USE_BEDROCK", "0")])
            ),
            claude_at("api.anthropic.com", 443)
        );
    }

    #[test]
    fn other_runtimes_and_native_residents_are_unknown() {
        assert_eq!(
            model_address(Some("codex"), false, false, env_of(&[])),
            None
        );
        assert_eq!(
            model_address(Some("goose"), false, false, env_of(&[])),
            None
        );
        assert_eq!(model_address(None, false, false, env_of(&[])), None);
        assert_eq!(
            model_address(Some("claude"), true, false, env_of(&[])),
            None
        );
    }

    /// A connector for addresses that never touch the network: port 1 never
    /// answers (a silently dropping address), port 2 answers after 50 ms, and
    /// port 3 refuses at once.
    fn fake_connect(
        address: std::net::SocketAddr,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = std::io::Result<()>> + Send>> {
        Box::pin(async move {
            match address.port() {
                1 => std::future::pending().await,
                2 => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    Ok(())
                }
                _ => Err(std::io::ErrorKind::ConnectionRefused.into()),
            }
        })
    }

    fn at(port: u16) -> std::net::SocketAddr {
        std::net::SocketAddr::from(([192, 0, 2, 1], port))
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_address_beside_an_answering_one_is_reachable_well_inside_the_limit() {
        let started = tokio::time::Instant::now();
        let status = connect_any(&[at(1), at(2)], STEP_LIMIT, fake_connect).await;
        assert_eq!(status, ModelReachabilityStatus::Reachable);
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "answered after {:?}, not at the answering address's pace",
            started.elapsed()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn all_silent_addresses_are_unreachable_at_the_limit() {
        let started = tokio::time::Instant::now();
        let status = connect_any(&[at(1), at(1)], STEP_LIMIT, fake_connect).await;
        assert_eq!(status, ModelReachabilityStatus::Unreachable);
        assert_eq!(started.elapsed(), STEP_LIMIT);
    }

    #[tokio::test(start_paused = true)]
    async fn refusing_addresses_answer_unreachable_without_waiting() {
        let started = tokio::time::Instant::now();
        let status = connect_any(&[at(3), at(3)], STEP_LIMIT, fake_connect).await;
        assert_eq!(status, ModelReachabilityStatus::Unreachable);
        assert!(started.elapsed() < STEP_LIMIT);
        let status = connect_any(&[at(3), at(2)], STEP_LIMIT, fake_connect).await;
        assert_eq!(status, ModelReachabilityStatus::Reachable);
    }

    #[test]
    fn a_plain_http_proxy_makes_it_unknown_too() {
        for key in ["HTTP_PROXY", "http_proxy"] {
            assert_eq!(
                model_address(
                    Some("claude"),
                    false,
                    false,
                    env_of(&[(key, "http://proxy.example.test:3128")])
                ),
                None,
                "{key}"
            );
        }
    }

    #[test]
    fn claude_is_named_only_for_anthropics_own_address() {
        assert_eq!(
            provider_name("api.anthropic.com").as_deref(),
            Some("Claude")
        );
        assert_eq!(
            provider_name("API.Anthropic.com").as_deref(),
            Some("Claude")
        );
        assert_eq!(provider_name("gateway.example.test"), None);
        assert_eq!(provider_name("127.0.0.1"), None);
        assert_eq!(provider_name("api.anthropic.com.example.test"), None);
        // A base address that is Anthropic's own still says "Claude".
        let base = model_address(
            Some("claude"),
            false,
            false,
            env_of(&[("ANTHROPIC_BASE_URL", "https://api.anthropic.com")]),
        );
        assert_eq!(base, claude_at("api.anthropic.com", 443));
    }

    #[tokio::test]
    async fn a_base_address_answers_without_a_name() {
        let address = model_address(
            Some("claude"),
            false,
            false,
            env_of(&[("ANTHROPIC_BASE_URL", "https://model.wp73.invalid")]),
        );
        let answer = reachability_for(address, STEP_LIMIT).await;
        assert_eq!(
            answer,
            ModelReachability {
                status: ModelReachabilityStatus::Unreachable,
                provider: None,
            }
        );
    }

    #[test]
    fn the_answer_reads_as_the_conversation_expects() {
        let json = serde_json::to_value(ModelReachability {
            status: ModelReachabilityStatus::Unreachable,
            provider: Some("Claude".into()),
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "status": "unreachable", "provider": "Claude" })
        );
    }
}
