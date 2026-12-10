use freellmapi::{Config, ServerBuilder};
use rand::{Rng, distr::Alphanumeric};
use reqwest::{Client, Response, StatusCode, Url, header};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    io::{self, Write},
    net::{Ipv4Addr, SocketAddrV4},
    time::Duration,
};

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    base_url: String,
    api_key: String,
    provider: String,
    routes: BTreeMap<String, String>,
}

fn arguments(mut args: impl Iterator<Item = String>) -> Result<(Url, Vec<String>)> {
    let upstream = args
        .next()
        .ok_or("usage: freehand-benchmark-proxy http://127.0.0.1:PORT/v1 MODEL [MODEL...]")?
        .parse::<Url>()?;
    if upstream.scheme() != "http"
        || upstream.host_str() != Some("127.0.0.1")
        || upstream.port().is_none_or(|port| port == 0)
        || !upstream.username().is_empty()
        || upstream.password().is_some()
        || upstream.query().is_some()
        || upstream.fragment().is_some()
        || !matches!(upstream.path(), "/v1" | "/v1/")
    {
        return Err("mock URL must be http://127.0.0.1:PORT/v1 with an explicit port".into());
    }

    let models: Vec<_> = args.collect();
    if models.is_empty()
        || models.iter().any(|model| {
            model.is_empty()
                || model == "auto"
                || model.len() > 160
                || !model
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_./:@".contains(&byte))
        })
        || models.iter().collect::<BTreeSet<_>>().len() != models.len()
    {
        return Err("pass one or more distinct, explicit model IDs (not auto)".into());
    }
    Ok((upstream, models))
}

async fn checked(response: Response, status: StatusCode, step: &str) -> Result<Response> {
    if response.status() != status {
        return Err(format!("{step}: HTTP {} (expected {status})", response.status()).into());
    }
    Ok(response)
}

async fn setup(
    client: &Client,
    origin: &str,
    upstream: &Url,
    models: &[String],
    password: &str,
) -> Result<Fixture> {
    let owner = checked(
        client
            .post(format!("{origin}/api/account/create"))
            .json(&json!({ "username": "benchmark_owner", "password": password }))
            .send()
            .await?,
        StatusCode::OK,
        "create fixture owner",
    )
    .await?;
    let cookie = owner
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(|value| value.split(';').next())
        .find(|value| value.contains("session_token="))
        .ok_or("fixture owner response contained no session cookie")?;
    let admin = |path: &str, body: Value| {
        client
            .post(format!("{origin}{path}"))
            .header(header::COOKIE, cookie)
            .json(&body)
    };

    let provider: Value = checked(
        admin(
            "/api/providers",
            json!({ "name": "benchmark-mock", "baseUrl": upstream.as_str(), "enabled": true }),
        )
        .send()
        .await?,
        StatusCode::CREATED,
        "create mock provider",
    )
    .await?
    .json()
    .await?;
    let provider_id = provider["provider"]["id"]
        .as_i64()
        .ok_or("fixture proxy response contained no provider id")?;
    let platform = format!("custom:{provider_id}");
    checked(
        admin(
            "/api/keys",
            json!({ "platform": platform, "key": "benchmark-mock-not-a-credential" }),
        )
        .send()
        .await?,
        StatusCode::CREATED,
        "create dummy upstream key",
    )
    .await?;

    let base_url = format!("{origin}/v1");
    let mut routes = BTreeMap::new();
    for model in models {
        checked(
            admin(
                &format!("/api/providers/{provider_id}/models"),
                json!({ "modelId": model, "displayName": model, "contextWindow": 100_000, "enabled": true }),
            )
            .send()
            .await?,
            StatusCode::CREATED,
            "register mock model",
        )
        .await?;
        routes.insert(model.clone(), format!("{platform}/{model}"));
    }
    // The pinned proxy's custom-model API does not accept supported_features,
    // but its router rejects tool calls without exact deployment evidence. The
    // caller-supplied test upstream implements tools; seed that fixture fact in
    // our disposable database only. Keep this scoped to the newly created rows.
    {
        let mut conn = freellmapi::server::db::db().lock().await;
        let tx = conn.transaction()?;
        for model in models {
            let updated = tx.execute(
                "UPDATE models SET supported_features = ?1 WHERE platform = ?2 AND model_id = ?3 AND source = 'custom'",
                [r#"["tools"]"#, platform.as_str(), model.as_str()],
            )?;
            if updated != 1 {
                return Err("fixture tool capability seed did not match one mock model".into());
            }
        }
        tx.commit()?;
    }

    let key: Value = checked(
        admin(
            "/api/auth/api-key/create",
            json!({ "name": "benchmark-inference", "scopes": ["inference"] }),
        )
        .send()
        .await?,
        StatusCode::OK,
        "create inference key",
    )
    .await?
    .json()
    .await?;
    let api_key = key["key"]
        .as_str()
        .filter(|key| !key.is_empty())
        .ok_or("fixture did not return an inference key")?
        .to_owned();

    let models_url = format!("{base_url}/models");
    checked(
        client.get(&models_url).send().await?,
        StatusCode::UNAUTHORIZED,
        "reject inference without a key",
    )
    .await?;
    let catalog: Value = checked(
        client.get(&models_url).bearer_auth(&api_key).send().await?,
        StatusCode::OK,
        "list authenticated fixture models",
    )
    .await?
    .json()
    .await?;
    let data = catalog["data"]
        .as_array()
        .ok_or("fixture catalog data must be a list")?;
    for model in models {
        if !data.iter().any(|entry| {
            entry["id"].as_str() == Some(model) && entry["owned_by"].as_str() == Some(&platform)
        }) {
            return Err(format!("fixture model {model} is not listed in /v1/models").into());
        }
    }

    Ok(Fixture {
        base_url,
        api_key,
        provider: platform,
        routes,
    })
}

async fn run(upstream: Url, models: Vec<String>) -> Result<()> {
    let directory = tempfile::Builder::new()
        .prefix("freehand-proxy-fixture-")
        .tempdir()?;
    let owner_password: String = rand::rng()
        .sample_iter(&Alphanumeric)
        .take(48)
        .map(char::from)
        .collect();
    let config = Config {
        server: freellmapi::ServerConfig {
            bind_address: Ipv4Addr::LOCALHOST.to_string(),
            port: 0,
            static_dir: Some(directory.path().join("no-dashboard")),
        },
        database: freellmapi::DatabaseConfig {
            path: Some(directory.path().join("benchmark.sqlite")),
        },
        ..Config::default()
    };
    freellmapi::server::env::set_project_root(directory.path().to_path_buf());
    let client = Client::builder()
        .timeout(Duration::from_secs(10))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let server = ServerBuilder::new(config)
        .with_logging(false)
        .with_process_signals(false)
        .with_background_tasks(false)
        .start()
        .await?;

    let run_result = async {
        let fixture = setup(&client, &server.url(), &upstream, &models, &owner_password).await?;
        {
            let mut stdout = io::stdout().lock();
            serde_json::to_writer(&mut stdout, &fixture)?;
            writeln!(stdout)?;
            stdout.flush()?;
        }
        tokio::task::spawn_blocking(|| io::copy(&mut io::stdin().lock(), &mut io::sink()))
            .await??;
        Ok::<_, Box<dyn Error + Send + Sync>>(())
    }
    .await;

    let shutdown_result = server.shutdown().await;
    run_result?;
    shutdown_result?;
    Ok(())
}

fn main() -> Result<()> {
    let (upstream, models) = arguments(std::env::args().skip(1))?;
    // Check that a caller-owned mock is already listening before starting the proxy.
    let address = SocketAddrV4::new(
        Ipv4Addr::LOCALHOST,
        upstream.port().expect("validated port"),
    );
    std::net::TcpStream::connect_timeout(&address.into(), Duration::from_secs(2))
        .map_err(|error| format!("loopback mock upstream is not listening: {error}"))?;

    // The proxy's reqwest client honors system proxy settings by default. This
    // standalone fixture must not inherit routing proxies or production secrets.
    // SAFETY: the fixture process is still single-threaded, before starting Tokio.
    for name in [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "BETTER_AUTH_SECRET",
        "ENCRYPTION_KEY",
        "FREELLMAPI_SHUTDOWN_TOKEN",
    ] {
        unsafe { std::env::remove_var(name) };
    }

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run(upstream, models))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_allows_explicit_loopback_mock_and_unique_models() {
        let validate = |values: &[&str]| arguments(values.iter().map(|value| value.to_string()));
        assert!(validate(&["http://127.0.0.1:1234/v1", "test/model", "other"]).is_ok());
        for url in [
            "http://localhost:1234/v1",
            "https://127.0.0.1:1234/v1",
            "http://2130706433:1234/v1?query=1",
            "http://user@127.0.0.1:1234/v1",
            "http://127.0.0.1:1234/v1#fragment",
            "http://127.0.0.1/v1",
            "http://127.0.0.1:1234/web",
            "http://10.0.0.1:1234/v1",
        ] {
            assert!(validate(&[url, "model"]).is_err(), "{url}");
        }
        assert!(validate(&["http://127.0.0.1:1234/v1", "auto"]).is_err());
        assert!(validate(&["http://127.0.0.1:1234/v1", "model", "model"]).is_err());
        assert!(validate(&["http://127.0.0.1:1234/v1", "line\nbreak"]).is_err());
    }
}
