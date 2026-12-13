use serde::Deserialize;
use std::time::{Duration, UNIX_EPOCH};
use strave::{types::WebhookEventType, webhook};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vector {
    secret: String,
    id: String,
    timestamp: u64,
    raw_body: String,
    signature: String,
}

#[test]
fn verifies_the_signature_and_the_age() {
    let fixture = include_str!("../../fixtures/webhook.json");
    let Vector {
        secret,
        id,
        timestamp,
        raw_body,
        signature,
    } = serde_json::from_str(fixture).unwrap();
    assert_eq!(
        webhook::sign(&secret, &id, timestamp, raw_body.as_bytes()).unwrap(),
        signature
    );

    // The header has two signatures during a secret rotation.
    let signatures = format!("v1,{}= {signature}", "A".repeat(43));
    let verify = |secret: &str, body: &str, sent: &str, age: u64| {
        let header = |name: &str| match name {
            "webhook-id" => Some(id.as_str()),
            "webhook-timestamp" => Some(sent).filter(|sent| !sent.is_empty()),
            _ => Some(signatures.as_str()),
        };
        let now = UNIX_EPOCH + Duration::from_secs(timestamp + age);
        webhook::verify_at(
            secret,
            header,
            body.as_bytes(),
            now,
            webhook::DEFAULT_TOLERANCE,
        )
    };
    let sent = timestamp.to_string();
    let delivery = verify(&secret, &raw_body, &sent, 300).unwrap();
    assert_eq!(delivery.delivery_id, id);
    assert_eq!(delivery.event.r#type, WebhookEventType::MatchResultAccepted);

    use webhook::WebhookError::{Expired, Headers, Secret, Signature};
    let changed = format!("{raw_body} ");
    assert!(matches!(
        verify(&secret, &changed, &sent, 0),
        Err(Signature)
    ));
    assert!(matches!(
        verify("whsec_b3RoZXI=", &raw_body, &sent, 0),
        Err(Signature)
    ));
    assert!(matches!(
        verify("whsec_not base64", &raw_body, &sent, 0),
        Err(Secret)
    ));
    assert!(matches!(
        verify(&secret, &raw_body, &sent, 301),
        Err(Expired)
    ));
    assert!(matches!(
        verify(&secret, &raw_body, "soon", 0),
        Err(Expired)
    ));
    assert!(matches!(verify(&secret, &raw_body, "", 0), Err(Headers)));
}
