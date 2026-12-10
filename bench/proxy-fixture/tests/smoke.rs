use axum::{
    Json, Router,
    response::{IntoResponse, Response},
    routing::post,
};
use reqwest::StatusCode;
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::TcpListener,
    process::Command,
    time::timeout,
};

async fn upstream(headers: axum::http::HeaderMap, Json(body): Json<Value>) -> Response {
    assert_eq!(
        headers.get("authorization").unwrap(),
        "Bearer benchmark-mock-not-a-credential"
    );
    assert_eq!(body["model"], "fixture/model");

    if body["stream"] == true {
        let sse = json!({
            "model": "fixture/model",
            "object": "chat.completion.chunk",
            "choices": [{
                "index": 0,
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "fixture-call",
                        "type": "function",
                        "function": {"name": "finish", "arguments": "{\"message\":\"done\"}"}
                    }]
                },
                "finish_reason": "tool_calls"
            }]
        });
        return (
            [("content-type", "text/event-stream")],
            format!("data: {sse}\n\ndata: [DONE]\n\n"),
        )
            .into_response();
    }
    Json(json!({
        "id": "fixture",
        "object": "chat.completion",
        "model": "fixture/model",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": "test"}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10}
    }))
    .into_response()
}

#[tokio::test]
async fn provisioned_proxy_authenticates_and_routes_to_mock() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mock = tokio::spawn(async {
        axum::serve(
            listener,
            Router::new().route("/v1/chat/completions", post(upstream)),
        )
        .await
        .unwrap();
    });

    let mut child = Command::new(env!("CARGO_BIN_EXE_freehand-benchmark-proxy"))
        .arg(format!("http://{addr}/v1"))
        .args(["fixture/model", "fixture-spare"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
    let line = timeout(Duration::from_secs(20), stdout.next_line())
        .await
        .expect("fixture did not start in time")
        .unwrap()
        .expect("fixture exited without a readiness line");
    let ready: Value = serde_json::from_str(&line).unwrap();
    let api_key = ready["apiKey"].as_str().unwrap();
    let base_url = ready["baseUrl"].as_str().unwrap();
    let url = format!("{base_url}/chat/completions");
    let route = ready["routes"]["fixture/model"].as_str().unwrap();
    assert_eq!(
        route,
        format!("{}/fixture/model", ready["provider"].as_str().unwrap())
    );

    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let request = |stream| {
        client.post(&url).json(&json!({
            "model": "fixture/model",
            "messages": [{"role": "user", "content": "fixture"}],
            "stream": stream,
            "tools": [{"type": "function", "function": {"name": "finish", "parameters": {"type": "object"}}}],
            "stream_options": {"include_usage": true}
        }))
    };
    let unauthorized = request(false).send().await.unwrap();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

    let plain = request(false)
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(plain.headers().get("x-routed-via").unwrap(), route);
    assert!(!plain.headers().contains_key("x-fallback-attempts"));
    assert_eq!(
        plain.json::<Value>().await.unwrap()["usage"]["total_tokens"],
        10
    );

    let stream = request(true)
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(stream.headers().get("x-routed-via").unwrap(), route);
    let sse = stream.text().await.unwrap();
    assert!(sse.contains("fixture-call"));
    assert!(sse.contains("data: [DONE]"));

    drop(child.stdin.take().unwrap());
    assert!(
        timeout(Duration::from_secs(10), child.wait())
            .await
            .expect("fixture did not stop on stdin EOF")
            .unwrap()
            .success()
    );
    assert!(stdout.next_line().await.unwrap().is_none());
    assert!(
        client
            .get(format!("{base_url}/models"))
            .send()
            .await
            .is_err()
    );
    mock.abort();
}
