//! Single-use, in-process redirect receiver. The wallet page never runs on loopback.
use crate::{Error, Result, is_hex_token};
use std::{net::SocketAddr, time::Duration};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

pub(crate) struct Callback {
    listener: TcpListener,
    authority: String,
}

impl Callback {
    pub(crate) async fn bind() -> Result<Self> {
        // Bind before sending /start. Never probe a port, release it, and bind again.
        let listener = TcpListener::bind(
            &[
                SocketAddr::from(([127, 0, 0, 1], 0)),
                SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], 0)),
            ][..],
        )
        .await
        .map_err(|_| Error::Loopback)?;
        let authority = listener
            .local_addr()
            .map_err(|_| Error::Loopback)?
            .to_string();
        Ok(Self {
            listener,
            authority,
        })
    }

    pub(crate) fn redirect_uri(&self) -> String {
        format!("http://{}/callback", self.authority)
    }

    pub(crate) async fn receive(self, state: &str) -> Result<String> {
        loop {
            let (mut socket, peer) = self.listener.accept().await.map_err(|_| Error::Loopback)?;
            if !peer.ip().is_loopback() {
                continue;
            }
            // Ignore malformed probes and favicon requests. They cannot consume the flow.
            let response = timeout(
                Duration::from_secs(2),
                read_request(&mut socket, &self.authority, state),
            )
            .await;
            let accepted = matches!(response, Ok(Some(_)));
            let _ = timeout(Duration::from_millis(250), reply(&mut socket, accepted)).await;
            if let Ok(Some(result)) = response {
                return result;
            }
        }
    }
}

async fn read_request(
    stream: &mut TcpStream,
    authority: &str,
    state: &str,
) -> Option<Result<String>> {
    let mut buffer = [0u8; 8192];
    let mut len = 0;
    while len < buffer.len() {
        let n = stream.read(&mut buffer[len..]).await.ok()?;
        if n == 0 {
            break;
        }
        len += n;
        if buffer[..len].windows(4).any(|s| s == b"\r\n\r\n") {
            return parse_request(&buffer[..len], authority, state);
        }
    }
    None
}

fn parse_request(bytes: &[u8], authority: &str, state: &str) -> Option<Result<String>> {
    let mut headers = [httparse::EMPTY_HEADER; 48];
    let mut request = httparse::Request::new(&mut headers);
    if request.parse(bytes).ok()? != httparse::Status::Complete(bytes.len())
        || request.method != Some("GET")
        || request.version != Some(1)
    {
        return None;
    }
    let mut host = false;
    for header in request.headers {
        if header.name.eq_ignore_ascii_case("host") {
            if host || header.value != authority.as_bytes() {
                return None;
            }
            host = true;
        } else if header.name.eq_ignore_ascii_case("transfer-encoding")
            || (header.name.eq_ignore_ascii_case("content-length") && header.value != b"0")
        {
            return None;
        }
    }
    if !host {
        return None;
    }

    // Only two literal query parameters. Reject duplicates, alternate encodings, and
    // mixed code/error responses. All expected values use URL-safe ASCII already.
    let query = request.path?.strip_prefix("/callback?")?;
    let mut matched = false;
    let mut result = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=')?;
        match key {
            "state" if !matched && bool::from(value.as_bytes().ct_eq(state.as_bytes())) => {
                matched = true
            }
            "code" if result.is_none() && is_hex_token(value) => {
                result = Some(Ok(value.to_owned()))
            }
            "error" if result.is_none() && value == "access_denied" => {
                result = Some(Err(Error::Denied))
            }
            _ => return None,
        }
    }
    if matched { result } else { None }
}

async fn reply(stream: &mut TcpStream, accepted: bool) -> std::io::Result<()> {
    // No request data is ever interpolated. Remove the spent code and state
    // from the address bar, without making another request to the listener.
    let nonce = crate::protocol::random_hex().map_err(std::io::Error::other)?;
    let (status, message) = if accepted {
        (
            "200 OK",
            include_str!("return.html").replace("NONCE", &nonce),
        )
    } else {
        (
            "400 Bad Request",
            "Invalid desktop sign-in response.".to_owned(),
        )
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Length: {}\r\n\
         Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'\r\n\
         Referrer-Policy: no-referrer\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\
         Connection: close\r\n\r\n{message}",
        message.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_the_exact_callback() {
        let host = "[::1]:55344";
        let state = "b".repeat(64);
        let code = "a".repeat(64);
        let parse = |req: &str| parse_request(req.as_bytes(), host, &state);
        let valid =
            format!("GET /callback?code={code}&state={state} HTTP/1.1\r\nHost: {host}\r\n\r\n");
        assert_eq!(parse(&valid).unwrap().unwrap(), code);
        let denied = valid.replace(&format!("code={code}"), "error=access_denied");
        assert!(matches!(parse(&denied), Some(Err(Error::Denied))));
        for bad in [
            valid.replace("GET", "POST"),
            valid.replace("/callback", "/other"),
            valid.replace(host, "localhost:55344"),
            valid.replace(host, "[::1]:55345"),
            valid.replace(host, &format!("{host}\r\nHost: {host}")),
            valid.replace(&code, "broken"),
            valid.replace(&state, &code),
            valid.replace(&state, &format!("{state}&state={state}")),
            valid.replace(&state, &format!("{state}&code={code}")),
            valid.replace(&state, &format!("{state}&error=access_denied")),
            valid.replace(&format!("&state={state}"), ""),
            valid.replace("code=", "%63ode="),
            valid.replace(host, &format!("{host}\r\nTransfer-Encoding: chunked")),
            valid + "body",
        ] {
            assert!(parse(&bad).is_none(), "{bad:?}");
        }
    }
}
