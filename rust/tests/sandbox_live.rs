//! Uses the real Sandbox: `cargo test -- --ignored`.

use std::time::{Duration, UNIX_EPOCH};
use strave::{Strave, types, webhook};

#[tokio::test]
#[ignore = "needs the network"]
async fn the_real_sandbox_answers() {
    let strave = Strave::builder().sandbox(true).build();
    let ids = strave.sandbox().overview().await.unwrap().data.ids;

    let playday = strave
        .playdays()
        .get(&ids.event_id, &ids.playday_id)
        .await
        .unwrap();
    let score = types::PlaydayOverlayScore {
        score_a: 1,
        ..Default::default()
    };
    let updated = strave
        .playdays()
        .update_overlay_score(
            &ids.event_id,
            &ids.playday_id,
            &score,
            playday.data.revision,
        )
        .await
        .unwrap();
    assert!(updated.data.updated);

    let mut matches = strave
        .events()
        .list_matches(&ids.event_id, Default::default())
        .all();
    assert!(matches.next().await.unwrap().is_some());

    let snapshot = strave
        .events()
        .stream(&ids.event_id)
        .next()
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snapshot.r#type, "snapshot");

    let sample = types::CreateSandboxWebhookSample {
        secret: Some("whsec_c2FtcGxl".into()),
        ..Default::default()
    };
    let sample = strave.sandbox().sample_webhook(&sample).await.unwrap().data;
    let header = |name: &str| match name {
        "webhook-id" => Some(sample.headers.webhook_id.as_str()),
        "webhook-timestamp" => Some(sample.headers.webhook_timestamp.as_str()),
        _ => Some(sample.headers.webhook_signature.as_str()),
    };
    // The sample is always the same, so it is as old as its timestamp.
    let sent: u64 = sample.headers.webhook_timestamp.parse().unwrap();
    let now = UNIX_EPOCH + Duration::from_secs(sent);
    let body = sample.raw_body.as_bytes();
    webhook::verify_at("whsec_c2FtcGxl", header, body, now, Duration::ZERO).unwrap();
}
