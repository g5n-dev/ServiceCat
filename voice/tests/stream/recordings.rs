// Exercise the same listener as realtime callers. A request extractor unit
// test cannot detect a missing middleware, bad route or misapplied body limit.
use super::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn request(server: &Server, line: &str, extra: &str, body: &[u8]) -> (u16, String) {
    timeout(Duration::from_secs(5), async {
        let mut client = TcpStream::connect(server.addr).await.unwrap();
        let headers = format!(
            "{line} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n{extra}Content-Length: {}\r\n\r\n",
            server.addr,
            body.len()
        );
        client.write_all(headers.as_bytes()).await.unwrap();
        client.write_all(body).await.unwrap();
        let mut response = String::new();
        client
            .take(64 * 1024)
            .read_to_string(&mut response)
            .await
            .unwrap();
        let (head, content) = response.split_once("\r\n\r\n").unwrap();
        let code = head.split_whitespace().nth(1).unwrap().parse().unwrap();
        (code, content.to_owned())
    })
    .await
    .expect("HTTP request stalled")
}
async fn analyze(server: &Server, role: &str, bytes: &[u8]) -> Value {
    let path = format!("POST /v1/audio/analyze?channels={role}");
    let (status, body) = request(server, &path, "Content-Type: audio/wav\r\n", bytes).await;
    assert_eq!(status, 200, "{body}");
    serde_json::from_str(&body).unwrap()
}

#[tokio::test]
async fn recording_only_listener_keeps_health_and_analysis_private_and_has_no_model_routes() {
    let server = Server::launch().await;
    for route in ["GET /health", "POST /v1/audio/analyze", "GET /v1/models"] {
        for header in [
            "Origin: null\r\n",
            "Origin: http://127.0.0.1\r\n",
            "Host: localhost\r\n",
        ] {
            let (code, body) = request(&server, route, header, b"").await;
            // Hyper may reject duplicate hosts before reaching the router.
            assert!(
                code == 403 || (header.starts_with("Host:") && code == 400),
                "{route} {code}"
            );
            assert!(!body.contains("ok"));
        }
    }
    for route in [
        "GET /v1/models",
        "POST /v1/audio/transcriptions",
        "POST /v1/audio/speech",
    ] {
        assert_eq!(request(&server, route, "", &[]).await.0, 404);
    }
    assert_eq!(
        request(&server, "GET /v1/audio/analyze", "", &[]).await.0,
        405
    );
    assert_eq!(
        request(&server, "GET /health", "", &[]).await,
        (200, "ok".to_string())
    );
}

#[tokio::test]
async fn live_wav_is_directly_accepted_by_offline_analysis_without_fabricated_tracks() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=16000").await.unwrap();
    configure(&mut ws, 20, 200).await;
    // The second message alone yields End, Start, End, within the 16 KiB packet limit.
    samples(&mut ws, 1600, 16384).await;
    let bytes = [(0i16, 10), (-8192, 5), (0, 10)]
        .into_iter()
        .flat_map(|(amp, n)| amp.to_le_bytes().repeat(n * 320))
        .collect::<Vec<_>>();
    send(&mut ws, Message::binary(bytes)).await;
    for peak in [-6.0206, -12.0412] {
        assert_eq!(read(&mut ws).await, Message::text("start"));
        let Message::Binary(data) = read(&mut ws).await else {
            panic!("missing recording")
        };
        let report = analyze(&server, "mixed", &data).await;
        assert_eq!(report["durationMs"], 300);
        assert_eq!(report["segments"], 1);
        assert!((report["silencePct"].as_f64().unwrap() - 200. / 3.).abs() < 0.001);
        assert!((report["peakDbfs"].as_f64().unwrap() - peak).abs() < 0.001);
        assert!(report.get("gapsMs").is_none() && report.get("overlapMs").is_none());
        let (status, error) = request(
            &server,
            "POST /v1/audio/analyze?channels=user-right",
            "",
            &data,
        )
        .await;
        assert_eq!(status, 400);
        assert!(serde_json::from_str::<Value>(&error).unwrap()["error"]["message"].is_string());
    }
    send(&mut ws, Message::Close(None)).await;
    assert_eq!(read(&mut ws).await, Message::Close(None));
}

fn alternation() -> Vec<u8> {
    let mut bytes = Vec::new();
    let spec = hound::WavSpec {
        channels: 2,
        sample_rate: 16000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut wav = hound::WavWriter::new(std::io::Cursor::new(&mut bytes), spec).unwrap();
    for i in 0..(440 * 16) {
        let ms = i / 16;
        let left: i16 = if ms < 100 || (280..380).contains(&ms) {
            6000
        } else {
            0
        };
        let right: i16 = if (160..240).contains(&ms) || ms >= 340 {
            -6000
        } else {
            0
        };
        wav.write_sample(left).unwrap();
        wav.write_sample(right).unwrap();
    }
    wav.finalize().unwrap();
    bytes
}

#[tokio::test]
async fn track_assignment_changes_direction_not_levels_and_rejects_invalid_roles() {
    let server = Server::launch().await;
    let bytes = alternation();
    for role in [
        "auto",
        "user",
        "user-left&channels=user-right",
        "mixed&extra=1",
    ] {
        let path = format!("POST /v1/audio/analyze?channels={role}");
        assert_eq!(request(&server, &path, "", &bytes).await.0, 400);
    }
    let left = analyze(&server, "user-left", &bytes).await;
    let right = analyze(&server, "user-right", &bytes).await;
    assert_eq!(left["gapsMs"], json!([60, -40]));
    assert_eq!(right["gapsMs"], json!([40]));
    assert_eq!(left["overlapMs"], 40);
    assert_eq!(left["durationMs"], 440);
    for key in [
        "peakDbfs",
        "rmsDbfs",
        "clippingPct",
        "silencePct",
        "overlapMs",
        "durationMs",
    ] {
        assert!(left[key].is_number());
        assert_eq!(left[key], right[key]);
    }
}

async fn hold_upload(server: &Server, endpoint: &str, mime: &str) -> TcpStream {
    let mut client = TcpStream::connect(server.addr).await.unwrap();
    // A 100 response proves the server is polling this body and has taken a
    // decoding permit. This avoids arbitrary scheduling sleeps under load.
    let head = format!(
        "POST /v1/audio/{endpoint} HTTP/1.1\r\n{mime}Host: {}\r\nExpect: 100-continue\r\nContent-Length: 30000\r\n\r\n",
        server.addr
    );
    client.write_all(head.as_bytes()).await.unwrap();
    let mut ack = [0; 25];
    timeout(Duration::from_secs(3), client.read_exact(&mut ack))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&ack, b"HTTP/1.1 100 Continue\r\n\r\n");
    client.write_all(b"RIFF").await.unwrap();
    client
}

#[tokio::test]
async fn stalled_recordings_do_not_block_streaming_and_cancelled_uploads_return_capacity() {
    let server = Server::launch().await;
    let one = hold_upload(&server, "analyze", "").await;
    let two = hold_upload(&server, "analyze", "").await;
    let body = alternation();
    let path = "POST /v1/audio/analyze";
    assert_eq!(request(&server, path, "", &body).await.0, 429);
    let mut ws = server.open("rate=16000").await.unwrap();
    configure(&mut ws, 20, 200).await;
    samples(&mut ws, 320, 5500).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    drop(one);
    timeout(Duration::from_secs(3), async {
        loop {
            match request(&server, path, "", &body).await.0 {
                200 => break,
                429 => tokio::time::sleep(Duration::from_millis(10)).await,
                status => panic!("unexpected status after disconnect: {status}"),
            }
        }
    })
    .await
    .unwrap();
    samples(&mut ws, 3200, 0).await;
    assert_eq!(recording(&mut ws).await.len(), 3520);
    drop(two);
}

#[tokio::test]
#[ignore = "requires local Whisper base weights"]
async fn saturated_transcription_leaves_realtime_and_analysis_available() {
    const MIME: &str = "Content-Type: multipart/form-data; boundary=upload\r\n";
    const ASR: &str = "POST /v1/audio/transcriptions";
    let server = Server::with_model(&support::whisper_model()).await;
    let (code, models) = request(&server, "GET /v1/models", "", &[]).await;
    assert_eq!(code, 200);
    let list: Value = serde_json::from_str(&models).unwrap();
    assert_eq!(list["data"][0]["id"], "whisper-base");
    assert_eq!(list["data"][1]["id"], "macos-say");
    let mut uploads = Vec::new();
    for _ in 0..4 {
        uploads.push(hold_upload(&server, "transcriptions", MIME).await);
    }
    assert_eq!(request(&server, ASR, MIME, &[]).await.0, 429);
    let mut ws = server.open("rate=16000").await.unwrap();
    configure(&mut ws, 20, 200).await;
    samples(&mut ws, 320, 4100).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    let report = analyze(&server, "user-left", &alternation()).await;
    assert_eq!(report["gapsMs"], json!([60, -40]));
    samples(&mut ws, 3200, 0).await;
    assert_eq!(recording(&mut ws).await.len(), 3520);
    drop(uploads);
    // A valid silent clip exercises recovery without depending on speech content.
    let mut wav = Vec::new();
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::new(std::io::Cursor::new(&mut wav), spec).unwrap();
    for _ in 0..8000 {
        writer.write_sample(0i16).unwrap()
    }
    writer.finalize().unwrap();
    let mut form=b"--upload\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-base\r\n--upload\r\nContent-Disposition: form-data; name=\"file\"; filename=\"silent.wav\"\r\nContent-Type: audio/wav\r\n\r\n".to_vec();
    form.extend(wav);
    form.extend(b"\r\n--upload--\r\n");
    // Fence cancellation by polling with an empty request before the full body.
    timeout(Duration::from_secs(4), async {
        loop {
            match request(&server, ASR, MIME, &[]).await.0 {
                400 | 404 => break,
                429 => tokio::time::sleep(Duration::from_millis(10)).await,
                status => panic!("unexpected multipart status: {status}"),
            }
        }
    })
    .await
    .unwrap();
    let (code, reply) = request(&server, ASR, MIME, &form).await;
    assert_eq!(code, 200);
    let value: Value = serde_json::from_str(&reply).unwrap();
    assert_eq!(value["text"], "");
    assert!(value["durationMs"].is_number());
}

#[tokio::test]
async fn missing_converter_reports_unavailable_but_native_pcm_and_streams_still_work() {
    let empty = tempfile::tempdir().unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_servicecat-voice"));
    command.env("PATH", empty.path());
    let service = Server::spawn("-", command).await;
    for _ in 0..3 {
        let (code, body) = request(&service, "POST /v1/audio/analyze", "", b"fLaC").await;
        assert_eq!(code, 503);
        let error: Value = serde_json::from_str(&body).unwrap();
        assert!(error["error"]["message"].is_string());
        assert!(!body.contains(empty.path().to_string_lossy().as_ref()));
    }
    let result = analyze(&service, "user-left", &alternation()).await;
    assert_eq!(result["gapsMs"], json!([60, -40]));
    let mut ws = service.open("rate=16000").await.unwrap();
    configure(&mut ws, 20, 200).await;
    samples(&mut ws, 320, 5000).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
}
