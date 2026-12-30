//! `login`: obtains a device key by having the user approve this device in the browser.
//!
//! The server returns the key only to the holder of the PKCE verifier, and only once.

use std::fs::File;
use std::io::Read;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::config::{self, Config};
use crate::time::{now_ms, parse_iso};

const VERSION: &str = env!("CARGO_PKG_VERSION");

enum Error {
    /// Network trouble or a server-side failure; polling may continue.
    Transient(String),
    Permanent(String),
}

impl Error {
    fn message(self) -> String {
        match self {
            Error::Transient(m) | Error::Permanent(m) => m,
        }
    }
}

/// Runs the whole flow and stores the key. `open` shows the approval page to the user.
pub fn run(config: &Config, api_url: Option<String>, open: impl Fn(&str)) -> Result<(), String> {
    let api_url = api_url.unwrap_or_else(|| config.primary().api_url.clone());
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(15)))
        .http_status_as_error(false)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .build()
        .into();
    let post = |path: &str, body: Value| post(&agent, &format!("{api_url}/api/v1/device-auth/{path}"), body);

    let (verifier, challenge) = pkce()?;
    let session = post(
        "sessions",
        // The real host name is not sent; the user names the device on the approval page.
        json!({
            "suggestedName": "my-device",
            "suggestedKind": if cfg!(target_os = "macos") { "mac" } else { "other" },
            "codeChallenge": challenge,
            "clientName": format!("toktaken-rs/{VERSION}"),
        }),
    )
    .map_err(|e| format!("无法生成授权链接（{api_url}）：{}", e.message()))?;
    let field = |k: &str| session[k].as_str().ok_or(format!("unexpected response: no {k}"));
    let (url, poll_token) = (field("authorizeUrl")?, field("pollToken")?);
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("unexpected response: authorizeUrl is not a web address".into());
    }
    let expires = parse_iso(field("expiresAt")?).ok_or("unexpected response: invalid expiresAt")?;
    let interval = Duration::from_millis(session["pollIntervalMs"].as_u64().unwrap_or(2000).clamp(50, 5000));

    println!("请在浏览器确认设备名称并点击「授权并创建设备」，终端将自动完成绑定：\n\n{url}\n");
    open(url);
    println!("正在等待浏览器确认授权…");
    while now_ms() < expires {
        match post("poll", json!({ "pollToken": poll_token, "codeVerifier": verifier })) {
            Ok(r) => match r["status"].as_str() {
                Some("approved") => {
                    let key = r["deviceKey"].as_str().ok_or("unexpected response: no deviceKey")?;
                    let path = config::save_device_key(&config.config_dir, &api_url, key)
                        .map_err(|e| format!("cannot save the device key: {e}"))?;
                    println!("设备授权成功！\n配置文件  {}", path.display());
                    return Ok(());
                }
                Some("pending") => {}
                Some("denied") => return Err("该次授权请求已在浏览器中被拒绝。".into()),
                Some("exchanged") => return Err("该授权会话已被使用，无法重复获取密钥。".into()),
                _ => break,
            },
            Err(Error::Transient(_)) => {}
            Err(Error::Permanent(m)) => return Err(m),
        }
        thread::sleep(interval);
    }
    Err("授权等待超时，链接已过期。".into())
}

fn pkce() -> Result<(String, String), String> {
    let mut secret = [0; 32];
    File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut secret)).map_err(|e| e.to_string())?;
    let verifier = URL_SAFE_NO_PAD.encode(secret);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    Ok((verifier, challenge))
}

fn post(agent: &ureq::Agent, url: &str, body: Value) -> Result<Value, Error> {
    let mut response = agent
        .post(url)
        .header("content-type", "application/json")
        .header("user-agent", concat!("toktaken-rs/", env!("CARGO_PKG_VERSION")))
        .header("x-toktaken-client-version", VERSION)
        .send(body.to_string())
        .map_err(|e| Error::Transient(e.to_string()))?;
    let status = response.status().as_u16();
    let text = response.body_mut().read_to_string().unwrap_or_default();
    let mut json: Value = serde_json::from_str(&text).unwrap_or_default();
    match status {
        200..=299 if json["data"].is_object() => Ok(json["data"].take()),
        500..=599 | 429 => Err(Error::Transient(format!("HTTP {status}"))),
        _ => Err(Error::Permanent(match json["error"]["message"].as_str() {
            Some(message) => format!("HTTP {status}: {message}"),
            None => format!("HTTP {status}"),
        })),
    }
}

/// Best effort; the address is printed as well.
pub fn open_browser(url: &str) {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let _ = Command::new(opener).arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    /// Answers the session request, then each poll with the next of `polls`.
    fn serve(polls: Vec<(u16, Value)>) -> (String, Arc<Mutex<Vec<Value>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let session = json!({"data": {
            "authorizeUrl": "https://web.test/a", "pollToken": "poll", "pollIntervalMs": 1,
            "expiresAt": crate::time::to_iso(now_ms() + 5000),
        }});
        let mut answers = std::iter::once((200, session)).chain(polls);
        thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let (mut len, mut line) = (0, String::new());
                    while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                        if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                            len = v.trim().parse().unwrap();
                        }
                        line.clear();
                    }
                    let mut body = vec![0; len];
                    if len == 0 || reader.read_exact(&mut body).is_err() {
                        break;
                    }
                    log.lock().unwrap().push(serde_json::from_slice(&body).unwrap());
                    let (status, out) = answers.next().unwrap();
                    let out = out.to_string();
                    write!(stream, "HTTP/1.1 {status} X\r\ncontent-length: {}\r\n\r\n{out}", out.len()).unwrap();
                }
            }
        });
        (url, seen)
    }

    fn login(dir: &Path, polls: Vec<(u16, Value)>) -> (Result<(), String>, Arc<Mutex<Vec<Value>>>) {
        let (url, seen) = serve(polls);
        let config = Config { upstreams: Vec::new(), disabled: false, config_dir: dir.into(), state_dir: dir.into() };
        (run(&config, Some(url), |_| {}), seen)
    }

    #[test]
    fn stores_the_key_once_approved() {
        let dir = tempfile::tempdir().unwrap();
        let (result, seen) = login(
            dir.path(),
            vec![
                (200, json!({"data": {"status": "pending"}})),
                (503, Value::Null),
                (200, json!({"data": {"status": "approved", "deviceKey": "tt_dev_new"}})),
            ],
        );
        result.unwrap();
        let seen = seen.lock().unwrap();
        let verifier = seen[1]["codeVerifier"].as_str().unwrap();
        assert_eq!(seen[0]["codeChallenge"], URL_SAFE_NO_PAD.encode(Sha256::digest(verifier)));
        let saved: Value = serde_json::from_slice(&std::fs::read(dir.path().join("config.json")).unwrap()).unwrap();
        assert_eq!(saved["deviceKey"], "tt_dev_new");
    }

    #[test]
    fn refusals_leave_the_config_alone() {
        for answer in [(200, json!({"data": {"status": "denied"}})), (404, json!({"error": {"message": "gone"}}))] {
            let dir = tempfile::tempdir().unwrap();
            assert!(login(dir.path(), vec![answer]).0.is_err());
            assert!(!dir.path().join("config.json").exists());
        }
    }
}
