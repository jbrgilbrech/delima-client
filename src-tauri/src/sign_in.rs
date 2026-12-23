use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{State, Url, WebviewWindow};
use tauri_plugin_opener::OpenerExt;
use tiny_http::{Header, Method, Response, Server, StatusCode};

const CALLBACK_PATH: &str = "/matrix-auth";
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Default)]
pub struct DesktopSignIn(Mutex<Option<Arc<Attempt>>>);

struct Attempt {
    port: u16,
    server: Server,
    cancelled: AtomicBool,
    running: AtomicBool,
}

impl DesktopSignIn {
    fn cancel(&self, port: u16) {
        if let Ok(mut current) = self.0.lock()
            && current.as_ref().is_some_and(|attempt| attempt.port == port)
            && let Some(attempt) = current.take()
        {
            attempt.cancelled.store(true, Ordering::Relaxed);
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Redirect {
    port: u16,
    redirect_uri: String,
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Flow {
    Oauth,
    Sso,
}

#[tauri::command]
pub fn prepare_desktop_sign_in(state: State<'_, DesktopSignIn>) -> Result<Redirect, String> {
    let server = Server::http(("127.0.0.1", 0))
        .map_err(|_| "Delima couldn’t open a local sign-in callback.")?;
    let port = server
        .server_addr()
        .to_ip()
        .ok_or("Local sign-in unavailable.")?
        .port();
    let new = Attempt {
        port,
        server,
        cancelled: false.into(),
        running: false.into(),
    };
    let mut current = state.0.lock().map_err(|_| "Local sign-in unavailable.")?;
    if let Some(old) = current.replace(Arc::new(new)) {
        old.cancelled.store(true, Ordering::Relaxed);
    }
    Ok(Redirect {
        port,
        redirect_uri: format!("http://127.0.0.1:{port}{CALLBACK_PATH}"),
    })
}

#[tauri::command]
pub fn cancel_desktop_sign_in(port: u16, state: State<'_, DesktopSignIn>) {
    state.cancel(port);
}

#[tauri::command]
pub async fn receive_desktop_sign_in(
    port: u16,
    authorization_url: String,
    expected_state: String,
    flow: Flow,
    window: WebviewWindow,
    state: State<'_, DesktopSignIn>,
) -> Result<String, String> {
    let attempt = state
        .0
        .lock()
        .map_err(|_| "Local sign-in unavailable.")?
        .as_ref()
        .filter(|candidate| candidate.port == port)
        .cloned()
        .ok_or("Start sign-in again from Delima.")?;
    let url = Url::parse(&authorization_url).map_err(|_| "Invalid sign-in address.")?;
    let is_loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && is_loopback))
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || expected_state.is_empty()
        || expected_state.len() > 512
    {
        return Err("Invalid sign-in address.".into());
    }
    if attempt.running.swap(true, Ordering::Relaxed) {
        return Err("This sign-in is already in progress.".into());
    }
    if window
        .opener()
        .open_url(url.as_str(), None::<&str>)
        .is_err()
    {
        state.cancel(port);
        return Err("Delima couldn’t open your browser.".into());
    }
    let result =
        tauri::async_runtime::spawn_blocking(move || listen(&attempt, flow, &expected_state))
            .await
            .map_err(|_| "The desktop sign-in callback stopped.".to_owned());
    state.cancel(port);
    let returned = result??;
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    Ok(returned)
}

fn listen(attempt: &Attempt, flow: Flow, expected_state: &str) -> Result<String, String> {
    let deadline = Instant::now() + ATTEMPT_TIMEOUT;
    let host = format!("127.0.0.1:{}", attempt.port);
    while Instant::now() < deadline && !attempt.cancelled.load(Ordering::Relaxed) {
        let Some(request) = attempt
            .server
            .recv_timeout(Duration::from_millis(200))
            .map_err(|_| "Delima couldn’t read the sign-in response.")?
        else {
            continue;
        };
        let right_host = request
            .headers()
            .iter()
            .any(|header| header.field.equiv("Host") && header.value.as_str() == host);
        let callback = if *request.method() == Method::Get && right_host {
            callback_url(request.url(), &host, flow, expected_state)
        } else {
            None
        };
        let Some(callback) = callback else {
            let _ = request.respond(Response::empty(StatusCode(400)));
            continue;
        };
        let page = "<!doctype html><meta charset=utf-8><title>Delima</title><body><p>Return to Delima to finish signing in. You can close this tab.</p><script>history.replaceState(null,'','/')</script>";
        let response = Response::from_string(page)
            .with_header(Header::from_bytes("Content-Type", "text/html; charset=utf-8").unwrap())
            .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
            .with_header(Header::from_bytes("Referrer-Policy", "no-referrer").unwrap());
        let _ = request.respond(response);
        return Ok(callback);
    }
    Err("Browser sign-in expired or was cancelled. Start again from Delima.".into())
}

fn callback_url(raw: &str, host: &str, flow: Flow, expected_state: &str) -> Option<String> {
    if raw.len() > 16_384 || !raw.starts_with("/matrix-auth?") {
        return None;
    }
    let url = Url::parse(&format!("http://{host}{raw}")).ok()?;
    if url.path() != CALLBACK_PATH || url.fragment().is_some() {
        return None;
    }
    let (state, response) = match flow {
        Flow::Oauth => ("state", "code"),
        Flow::Sso => ("delima_sso_state", "loginToken"),
    };
    let states: Vec<_> = url
        .query_pairs()
        .filter(|(name, _)| name == state)
        .map(|(_, value)| value)
        .collect();
    if states.len() != 1 || states[0] != expected_state {
        return None;
    }
    let has_response = url.query_pairs().any(|(name, value)| {
        (name == response || (matches!(flow, Flow::Oauth) && name == "error")) && !value.is_empty()
    });
    has_response.then(|| url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpStream,
        thread,
    };

    #[test]
    fn loopback_listener_rejects_wrong_state_and_accepts_the_pending_response() {
        let server = Server::http(("127.0.0.1", 0)).unwrap();
        let address = server.server_addr().to_ip().unwrap();
        let attempt = Attempt {
            port: address.port(),
            server,
            cancelled: false.into(),
            running: true.into(),
        };
        let listener = thread::spawn(move || listen(&attempt, Flow::Oauth, "expected"));
        let request = |state: &str| {
            let mut socket = TcpStream::connect(address).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            write!(socket, "GET /matrix-auth?state={state}&code=fixture HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n").unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).unwrap();
            response
        };
        assert!(request("wrong").starts_with("HTTP/1.1 400"));
        assert!(request("expected").starts_with("HTTP/1.1 200"));
        assert!(
            listener
                .join()
                .unwrap()
                .unwrap()
                .ends_with("state=expected&code=fixture")
        );
    }

    #[test]
    fn requires_the_matching_callback_path_flow_and_state() {
        let host = "127.0.0.1:12345";
        assert!(
            callback_url(
                "/matrix-auth?state=match&code=example",
                host,
                Flow::Oauth,
                "match"
            )
            .is_some()
        );
        assert!(
            callback_url(
                "/matrix-auth?delima_sso_state=match&loginToken=example",
                host,
                Flow::Sso,
                "match"
            )
            .is_some()
        );
        assert!(
            callback_url(
                "/elsewhere?state=match&code=example",
                host,
                Flow::Oauth,
                "match"
            )
            .is_none()
        );
        assert!(
            callback_url(
                "/matrix-auth?state=wrong&code=example",
                host,
                Flow::Oauth,
                "match"
            )
            .is_none()
        );
        assert!(
            callback_url(
                "/matrix-auth?state=match&state=wrong&code=example",
                host,
                Flow::Oauth,
                "match"
            )
            .is_none()
        );
        assert!(
            callback_url(
                "/matrix-auth?state=match&loginToken=example",
                host,
                Flow::Oauth,
                "match"
            )
            .is_none()
        );
    }
}
