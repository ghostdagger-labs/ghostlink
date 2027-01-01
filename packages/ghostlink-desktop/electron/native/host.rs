//! Bounded JSON lines on private pipes, one operation at a time. Only login
//! accepts concurrent messages (cancel and copy). Never log either pipe.
use ghostlink_desktop::{
    DesktopCapabilities, DesktopClient, Error, GuestPaymentStart, PaymentStart,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{self, BufRead, Read, Write},
};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

pub trait Actions {
    fn open(&mut self, url: &str) -> bool;
    fn copy(&mut self, url: &str) -> bool;
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Setup {
    guest_token: Option<String>,
}

#[derive(Deserialize, PartialEq, Eq, Copy, Clone)]
#[serde(rename_all = "camelCase")]
enum Method {
    Configuration,
    Capabilities,
    Session,
    CheckApi,
    Logout,
    Login,
    Cancel,
    CopyLink,
    StartPayment,
    PaymentStatus,
    CopyPaymentLink,
    StartGuestPayment,
    GuestPaymentStatus,
    CopyGuestPaymentLink,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    id: u32,
    op: Method,
    order_id: Option<String>,
}

// The reader drops the only sender on EOF. A pending network operation must
// settle, but its result must not initiate a browser or clipboard action after
// the main process has closed the pipe.
fn while_connected<T>(
    inbox: &mpsc::Receiver<Request>,
    action: impl FnOnce() -> T,
) -> Result<T, &'static str> {
    if inbox.is_closed() {
        return Err(Error::Cancelled.code());
    }
    Ok(action())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Account {
    account_id: String,
}

enum Link {
    SignedIn(PaymentStart),
    Guest(GuestPaymentStart),
}

impl Link {
    fn url(&self) -> Option<&str> {
        match self {
            Self::SignedIn(link) => link.authorization_url(),
            Self::Guest(link) => link.authorization_url(),
        }
    }
    fn payment(&self) -> Value {
        match self {
            Self::SignedIn(link) => json!(link.payment),
            Self::Guest(link) => json!(link.payment),
        }
    }
}

// Only fixed codes may cross the process boundary. The renderer supplies display text.
type Reply = Result<Value, &'static str>;

fn send(value: Value) -> io::Result<()> {
    let mut stream = io::stdout().lock();
    serde_json::to_writer(&mut stream, &value)?;
    stream.write_all(b"\n")?;
    stream.flush()
}

fn respond(id: u32, response: Reply) -> io::Result<()> {
    send(match response {
        Ok(value) => json!({ "id": id, "value": value }),
        Err(error) => json!({ "id": id, "error": error }),
    })
}

fn read<T: serde::de::DeserializeOwned>(stream: &mut impl BufRead) -> Option<T> {
    let mut line = Zeroizing::new(Vec::new());
    stream.take(512).read_until(b'\n', &mut line).ok()?;
    if line.last() != Some(&b'\n') {
        return None;
    }
    serde_json::from_slice(&line).ok()
}

struct Host<'a, A> {
    origin: &'a str,
    network: &'a str,
    account_check: Option<&'static str>,
    client: DesktopClient,
    actions: A,
    guest: Option<Zeroizing<String>>,
    links: HashMap<(bool, String), Link>,
}

impl<A: Actions> Host<'_, A> {
    fn copy(&mut self, url: &str) -> Reply {
        if self.actions.copy(url) {
            Ok(Value::Null)
        } else {
            Err("CLIPBOARD_UNAVAILABLE")
        }
    }

    async fn login(&mut self, id: u32, inbox: &mut mpsc::Receiver<Request>) -> Reply {
        let pending = self.client.start().await.map_err(|e| e.code())?;
        self.links
            .retain(|(guest, _), link| *guest && link.url().is_some());
        let cancel = pending.cancellation();
        let link = pending.copy_link();
        if inbox.is_closed() {
            cancel.cancel();
        } else {
            let opened = self.actions.open(pending.authorization_url());
            if send(json!({ "id": id, "waiting": { "opened": opened, "expiresAt": pending.expires_at() }})).is_err() {
                cancel.cancel();
            }
        }
        let finish = pending.finish();
        tokio::pin!(finish);
        let outcome = loop {
            tokio::select! {
                biased;
                result = &mut finish => break result,
                next = inbox.recv() => {
                    let Some(request) = next.filter(|_| !inbox.is_closed()) else {
                        cancel.cancel();
                        break finish.await;
                    };
                    let result = match request.op {
                        Method::Cancel => { cancel.cancel(); Ok(Value::Null) }
                        Method::CopyLink => match link.authorization_url() {
                            Some(url) => self.copy(url),
                            None => Err("LOGIN_LINK_UNAVAILABLE"),
                        },
                        _ => Err(Error::Busy.code()),
                    };
                    if respond(request.id, result).is_err() {
                        cancel.cancel();
                        break finish.await;
                    }
                }
            }
        };
        outcome.map(|session| json!(session)).map_err(|e| e.code())
    }

    async fn dispatch(&mut self, request: Request, inbox: &mpsc::Receiver<Request>) -> Reply {
        use Method::*;
        match request.op {
            Configuration => Ok(json!({
                "origin": self.origin, "network": self.network, "guestCheckout": self.guest.is_some(),
            })),
            Capabilities => Ok(json!(DesktopCapabilities::new(true, self.guest.is_some()))),
            Session => {
                let session = self.client.session().await.map_err(|e| e.code())?;
                if session.is_none() {
                    self.links.retain(|(guest, _), _| *guest);
                }
                Ok(json!(session))
            }
            CheckApi => {
                let path = self.account_check.ok_or_else(|| Error::Forbidden.code())?;
                let identity = self
                    .client
                    .session()
                    .await
                    .map_err(|e| e.code())?
                    .ok_or_else(|| Error::Unauthorized.code())?;
                let account: Account = self
                    .client
                    .get_authenticated(path)
                    .await
                    .map_err(|e| e.code())?;
                if identity.account_id != account.account_id {
                    return Err(Error::InvalidResponse.code());
                }
                Ok(json!(identity.account_id))
            }
            Logout => {
                self.links
                    .retain(|(guest, _), link| *guest && link.url().is_some());
                self.client.logout().await.map_err(|e| e.code())?;
                Ok(Value::Null)
            }
            Cancel => Ok(Value::Null),
            CopyLink | Login => Err("LOGIN_LINK_UNAVAILABLE"),
            op => {
                let order = request.order_id.ok_or_else(|| Error::InvalidOrder.code())?;
                let guest = matches!(
                    op,
                    StartGuestPayment | GuestPaymentStatus | CopyGuestPaymentLink
                );
                let token = if guest {
                    Some(self.guest.as_deref().ok_or("GUEST_UNAVAILABLE")?)
                } else {
                    None
                };
                self.links.retain(|_, link| link.url().is_some());
                let key = (guest, order.clone());
                if matches!(op, StartPayment | StartGuestPayment) {
                    let start = match token {
                        Some(token) => self
                            .client
                            .start_guest_payment(&order, token)
                            .await
                            .map(Link::Guest),
                        None => self.client.start_payment(&order).await.map(Link::SignedIn),
                    }
                    .map_err(|e| e.code())?;
                    let payment = start.payment();
                    let mut opened = false;
                    if self
                        .links
                        .get(&key)
                        .is_some_and(|old| old.payment() != payment)
                    {
                        self.links.remove(&key);
                    }
                    if let Some(url) = start.url()
                        && !self.links.contains_key(&key)
                    {
                        opened = while_connected(inbox, || self.actions.open(url))?;
                        self.links.insert(key, start);
                    }
                    return Ok(json!({ "opened": opened, "payment": payment }));
                }

                // Revalidate the order under the current credential before any copy.
                let payment = match token {
                    Some(token) => json!(
                        self.client
                            .guest_payment_status(&order, token)
                            .await
                            .map_err(|e| e.code())?
                    ),
                    None => json!(
                        self.client
                            .payment_status(&order)
                            .await
                            .map_err(|e| e.code())?
                    ),
                };
                if self
                    .links
                    .get(&key)
                    .is_some_and(|old| old.payment() != payment)
                {
                    self.links.remove(&key);
                }
                if matches!(op, CopyPaymentLink | CopyGuestPaymentLink) {
                    let url = self
                        .links
                        .get(&key)
                        .and_then(Link::url)
                        .ok_or("PAYMENT_LINK_UNAVAILABLE")?;
                    if !while_connected(inbox, || self.actions.copy(url))? {
                        return Err("CLIPBOARD_UNAVAILABLE");
                    }
                    return Ok(Value::Null);
                }
                Ok(json!({ "payment": payment }))
            }
        }
    }
}

/// The application selects its account endpoint at compile time. Pass None to disable it.
pub async fn serve(
    client: DesktopClient,
    origin: &str,
    network: &str,
    actions: impl Actions,
    account_check: Option<&'static str>,
) {
    let Some(setup) = read::<Setup>(&mut io::stdin().lock()) else {
        return;
    };
    let guest = setup.guest_token.map(Zeroizing::new);
    if guest.as_ref().is_some_and(|s| {
        s.len() != 64 || !s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }) {
        return;
    }
    let (sender, mut inbox) = mpsc::channel::<Request>(4);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        while let Some(request) = read(&mut input) {
            if sender.blocking_send(request).is_err() {
                break;
            }
        }
    });
    let mut host = Host {
        origin,
        network,
        account_check,
        client,
        actions,
        guest,
        links: HashMap::new(),
    };
    while let Some(request) = inbox.recv().await {
        // Honor explicit revocation even if the trusted host closed just after
        // writing it. Drop queued UI actions after disconnect.
        if inbox.is_closed() && request.op != Method::Logout {
            continue;
        }
        let id = request.id;
        let result = if request.op == Method::Login {
            host.login(id, &mut inbox).await
        } else {
            host.dispatch(request, &inbox).await
        };
        if respond(id, result).is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_late_order_response_cannot_open_or_copy_after_eof_even_with_queued_input() {
        let (sender, inbox) = mpsc::channel(1);
        let mut calls = 0;
        while_connected(&inbox, || calls += 1).unwrap();
        sender
            .try_send(Request {
                id: 2,
                op: Method::CopyLink,
                order_id: None,
            })
            .unwrap();
        drop(sender);
        assert_eq!(while_connected(&inbox, || calls += 1), Err("CANCELLED"));
        assert_eq!(calls, 1);
    }
}
