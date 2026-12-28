use super::*;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    protocol::frame::{
        Frame,
        coding::{CloseCode, Data, OpCode},
    },
};

async fn fence(ws: &mut Client) {
    let payload = vec![9, 17, 0, 255];
    send(ws, Message::Ping(payload.clone().into())).await;
    assert_eq!(read(ws).await, Message::Pong(payload.into()));
}

#[tokio::test]
async fn handshake_checks_source_and_rejects_ambiguous_formats() {
    let server = Server::launch().await;
    for (key, value) in [
        ("Origin", "null"),
        ("Origin", "http://localhost:4318"),
        ("Host", "localhost"),
        ("Host", "127.0.0.1:0"),
    ] {
        let mut request = format!("ws://{}/stream?rate=16000", server.addr)
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(key, value.parse().unwrap());
        let stream = TcpStream::connect(server.addr).await.unwrap();
        let reply = timeout(Duration::from_secs(3), client_async(request, stream))
            .await
            .unwrap();
        assert!(matches!(reply,Err(Error::Http(r)) if r.status().as_u16()==403));
    }
    for query in [
        "rate=16000&rate=8000",
        "rate=16000&preview=true&preview=false",
        "rate=-16000",
        "rate=16000&preveiw=true",
    ] {
        assert!(
            matches!(server.open(query).await,Err(Error::Http(r)) if r.status().as_u16()==400),
            "{query}"
        );
    }
    let mut ws = server.open("rate=16000").await.unwrap();
    fence(&mut ws).await;
}

#[tokio::test]
async fn invalid_payloads_end_with_an_explicit_code_and_no_partial_audio() {
    let server = Server::launch().await;
    for (frame, code) in [
        (Message::binary(Vec::<u8>::new()), CloseCode::Invalid),
        (Message::binary(vec![1, 2, 3]), CloseCode::Invalid),
        (
            Message::text(r#"{"threshold":0.03,"threshold":0.01}"#),
            CloseCode::Invalid,
        ),
        (Message::text(r#"{"sustainRatio":0.3}"#), CloseCode::Policy),
        (
            Message::text(r#"{"noiseMultiplier":8.1}"#),
            CloseCode::Policy,
        ),
        (
            Message::text(r#"{"noiseCeiling":0.002}"#),
            CloseCode::Policy,
        ),
        (
            Message::text(r#"{"noiseMultiplier":null}"#),
            CloseCode::Invalid,
        ),
        (
            Message::text(r#"{"noiseCeiling":0.1,"noiseCeiling":0.2}"#),
            CloseCode::Invalid,
        ),
        (Message::text(r#"{"attackMs":0}"#), CloseCode::Policy),
    ] {
        let mut ws = server.open("rate=16000").await.unwrap();
        samples(&mut ws, 960, 5400).await;
        assert_eq!(read(&mut ws).await, Message::text("start"));
        send(&mut ws, frame).await;
        assert!(matches!(read(&mut ws).await,Message::Close(Some(msg)) if msg.code==code));
    }
}

#[tokio::test]
async fn live_noise_controls_rescue_a_soft_tail_and_reset_for_legacy_senders() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=16000").await.unwrap();
    let strict = r#"{"threshold":0.003,"attackMs":20,"endMs":200,"noiseMultiplier":8}"#;
    let capped =
        r#"{"threshold":0.003,"attackMs":20,"endMs":200,"noiseMultiplier":8,"noiseCeiling":0.01}"#;
    let relaxed =
        r#"{"threshold":0.003,"attackMs":20,"endMs":200,"noiseMultiplier":1,"noiseCeiling":0.01}"#;
    let legacy = r#"{"threshold":0.003,"attackMs":20,"endMs":200}"#;
    send(&mut ws, Message::text(strict)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    // A quiet lead raises the noise estimate from 0.003 to about 0.0058.
    samples(&mut ws, 9 * 320, 400).await;
    fence(&mut ws).await;
    send(&mut ws, Message::text(capped)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    samples(&mut ws, 320, -400).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    // 180 ms below the cap becomes speech when only the multiplier changes.
    samples(&mut ws, 9 * 320, 250).await;
    send(&mut ws, Message::text(relaxed)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    samples(&mut ws, 10 * 320, 0).await;
    assert_eq!(
        recording(&mut ws).await,
        [
            vec![400; 9 * 320],
            vec![-400; 320],
            vec![250; 9 * 320],
            vec![0; 10 * 320]
        ]
        .concat()
    );
    // Either sticky override would let 400 through. Retain the learned
    // estimate while resetting both omitted options to protocol defaults.
    send(&mut ws, Message::text(legacy)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    samples(&mut ws, 320, 400).await;
    fence(&mut ws).await;
    samples(&mut ws, 320, 640).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    samples(&mut ws, 10 * 320, 0).await;
    assert_eq!(recording(&mut ws).await.len(), 12 * 320);
}

#[tokio::test]
async fn full_stream_pool_returns_busy_then_recovers_after_a_dropped_caller() {
    let server = Server::launch().await;
    let mut users = Vec::new();
    for _ in 0..64 {
        users.push(server.open("rate=16000").await.unwrap())
    }
    let query = "rate=16000&preview=true";
    assert!(matches!(server.open(query).await,Err(Error::Http(r)) if r.status().as_u16()==429));
    let mut hung_up = users.pop().unwrap();
    samples(&mut hung_up, 960, 4400).await;
    assert_eq!(read(&mut hung_up).await, Message::text("start"));
    drop(hung_up);
    let mut fresh = timeout(Duration::from_secs(4), async {
        loop {
            match server.open(query).await {
                Ok(ws) => break ws,
                Err(Error::Http(r)) if r.status().as_u16() == 429 => {
                    tokio::time::sleep(Duration::from_millis(10)).await
                }
                other => panic!("unexpected re-admission: {other:?}"),
            }
        }
    })
    .await
    .unwrap();
    configure(&mut fresh, 20, 200).await;
    samples(&mut fresh, 320, -2500).await;
    samples(&mut fresh, 3200, 0).await;
    assert_eq!(read(&mut fresh).await, Message::text("start"));
    let pcm = recording(&mut fresh).await;
    assert_eq!(pcm.len(), 3520);
    assert!(pcm[..320].iter().all(|s| *s == -2500));
    fence(&mut users[0]).await;
}

#[tokio::test]
async fn fragmented_pcm_reassembles_before_validation_and_limits_apply_per_message() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=16000").await.unwrap();
    configure(&mut ws, 20, 200).await;
    let data = 7777i16.to_le_bytes().repeat(8192);
    // Both frames have an odd length. Only a complete PCM message must end at a sample boundary.
    let fragment =
        |v: &[u8], code, fin| Message::Frame(Frame::message(v.to_vec(), OpCode::Data(code), fin));
    send(&mut ws, fragment(&data[..513], Data::Binary, false)).await;
    fence(&mut ws).await;
    send(&mut ws, fragment(&data[513..], Data::Continue, true)).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    samples(&mut ws, 128 + 3200, 0).await;
    let pcm = recording(&mut ws).await;
    assert_eq!(pcm.len(), 26 * 320 + 3200);
    assert!(pcm[..8192].iter().all(|v| *v == 7777));
    assert!(pcm[8192..].iter().all(|v| *v == 0));
    send(&mut ws, fragment(&data, Data::Binary, false)).await;
    send(&mut ws, fragment(&[0, 0], Data::Continue, true)).await;
    let end = timeout(Duration::from_secs(3), ws.next()).await.unwrap();
    assert!(matches!(
        end,
        None | Some(Err(_)) | Some(Ok(Message::Close(_)))
    ));
    let mut other = server.open("rate=8000").await.unwrap();
    fence(&mut other).await;
}

#[tokio::test]
async fn every_input_clock_produces_one_normalized_turn_under_uneven_chunking() {
    let server = Server::launch().await;
    for rate in [8000usize, 16000, 24000, 32000, 44100, 48000, 96000] {
        let mut ws = server
            .open(&format!("rate={rate}&preview=false"))
            .await
            .unwrap();
        configure(&mut ws, 40, 200).await;
        // One 440 Hz tone for 1.4 seconds with 0.3 seconds of tail. This would
        // generate a preview if a previous connection's option leaked.
        let bytes: Vec<_> = (0..rate * 17 / 10)
            .flat_map(|i| {
                let sample = if i < rate * 14 / 10 {
                    (8000.0 * (std::f64::consts::TAU * 440.0 * i as f64 / rate as f64).sin()) as i16
                } else {
                    0
                };
                sample.to_le_bytes()
            })
            .collect();
        for block in bytes.chunks(1622) {
            send(&mut ws, Message::binary(block.to_vec())).await
        }
        assert_eq!(read(&mut ws).await, Message::text("start"));
        let pcm = recording(&mut ws).await;
        assert!(
            (25600..=25920).contains(&pcm.len()),
            "{rate}, {}",
            pcm.len()
        );
        let cycles = pcm[3200..19200]
            .windows(2)
            .filter(|s| s[0] <= 0 && s[1] > 0)
            .count();
        assert!(
            cycles.abs_diff(440) <= 1,
            "{rate} Hz produced {cycles} cycles"
        );
        assert!(pcm[pcm.len() - 3000..].iter().all(|s| *s == 0));
        fence(&mut ws).await;
    }
}

#[tokio::test]
async fn hard_limit_preserves_pcm_and_preview_sequence_across_turns() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=16000&preview=true").await.unwrap();
    configure(&mut ws, 20, 200).await;
    // Interleave writes and reads, as cumulative previews can exceed socket buffers.
    for second in 0..20 {
        samples(&mut ws, 16000, 2100 + second).await;
        if second == 0 {
            assert_eq!(read(&mut ws).await, Message::text("start"));
        } else {
            assert_eq!(read(&mut ws).await, Message::text("preview"));
            let part = recording(&mut ws).await;
            assert_eq!(part.len(), second as usize * 16000 + 3200);
            assert_eq!(part.last(), Some(&(2100 + second)));
        }
    }
    let full = recording(&mut ws).await;
    assert_eq!(full.len(), 320000);
    for (i, second) in full.as_chunks::<16000>().0.iter().enumerate() {
        assert!(second.iter().all(|s| *s == 2100 + i as i16));
    }
    samples(&mut ws, 19200, -7300).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    assert_eq!(read(&mut ws).await, Message::text("preview"));
    assert_eq!(recording(&mut ws).await, vec![-7300; 19200]);
    samples(&mut ws, 3200, 0).await;
    assert_eq!(recording(&mut ws).await.len(), 22400);
    fence(&mut ws).await;
}

async fn endpoint_stream(server: &Server) -> Client {
    let mut request = format!("ws://{}/stream?rate=16000", server.addr)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("x-servicecat-endpoints", "1".parse().unwrap());
    let tcp = TcpStream::connect(server.addr).await.unwrap();
    let (mut ws, response) = client_async(request, tcp).await.unwrap();
    assert_eq!(response.headers()["x-servicecat-endpoints"], "1");
    configure(&mut ws, 20, 200).await;
    ws
}

#[tokio::test]
async fn negotiated_turns_wait_for_quiet_and_preserve_the_legacy_split() {
    let server = Server::launch().await;
    let mut ws = endpoint_stream(&server).await;
    let mut old = server.open("rate=16000").await.unwrap();
    configure(&mut old, 20, 200).await;
    for client in [&mut ws, &mut old] {
        samples(client, 20 * 16000, 2000).await;
        assert_eq!(read(client).await, Message::text("start"));
    }
    assert_eq!(recording(&mut old).await.len(), 20 * 16000);
    fence(&mut ws).await;
    samples(&mut ws, 16000, 3500).await;
    samples(&mut ws, 3200, 0).await;
    let wave = recording(&mut ws).await;
    assert_eq!(wave.len(), 21 * 16000 + 3200);
    assert!(wave[..20 * 16000].iter().all(|&x| x == 2000));
    assert!(wave[20 * 16000..21 * 16000].iter().all(|&x| x == 3500));
    fence(&mut ws).await;
    // A true endpoint on the last allowed frame is still a complete turn.
    samples(&mut ws, 60 * 16000 - 3200, 2100).await;
    samples(&mut ws, 3200, 0).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    assert_eq!(recording(&mut ws).await.len(), 60 * 16000);
}

#[tokio::test]
async fn overlong_or_abandoned_turn_never_sends_a_final() {
    let server = Server::launch().await;
    let mut ws = endpoint_stream(&server).await;
    samples(&mut ws, 60 * 16000, 2200).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    assert!(
        matches!(read(&mut ws).await, Message::Close(Some(msg)) if msg.code == CloseCode::Size && msg.reason == "utterance too long")
    );
    let mut second = endpoint_stream(&server).await;
    samples(&mut second, 22 * 16000, 2300).await;
    assert_eq!(read(&mut second).await, Message::text("start"));
    fence(&mut second).await;
    drop(second);
    let mut last = endpoint_stream(&server).await;
    samples(&mut last, 320, 2400).await;
    samples(&mut last, 3200, 0).await;
    assert_eq!(read(&mut last).await, Message::text("start"));
    assert_eq!(recording(&mut last).await.len(), 3520);
}
