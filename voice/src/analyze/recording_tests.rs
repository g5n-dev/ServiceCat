use super::{
    tests::{conversation, wav},
    *,
};

fn invalid_wave(bytes: &[u8]) -> bool {
    matches!(
        measure(bytes, Channels::Mixed),
        Err((StatusCode::BAD_REQUEST, _))
    )
}

#[test]
fn declared_riff_extent_must_match_the_complete_upload() {
    for declared in [0, 16, u32::MAX] {
        let mut bytes = conversation();
        bytes[4..8].copy_from_slice(&declared.to_le_bytes());
        assert!(invalid_wave(&bytes), "RIFF with size {declared}");
    }
}

#[test]
fn stereo_frame_width_cannot_leave_a_stray_byte_between_channels() {
    let mut bytes = conversation();
    // Make the byte rate agree with the header's five-byte frames.
    // Rounding down to two bytes per channel would silently shift the audio.
    bytes[28..32].copy_from_slice(&(16000u32 * 5).to_le_bytes());
    bytes[32..34].copy_from_slice(&5u16.to_le_bytes());
    assert!(invalid_wave(&bytes));
}

#[test]
fn short_data_size_does_not_silently_drop_the_second_half_of_a_recording() {
    let mut bytes = conversation();
    let half = (bytes.len() - 44) as u32 / 2;
    bytes[40..44].copy_from_slice(&half.to_le_bytes());
    assert!(invalid_wave(&bytes));
}

#[test]
fn ancillary_chunks_and_odd_final_sample_are_not_extra_audio() {
    let mut bytes = conversation();
    bytes.extend_from_slice(b"JUNK\x04\0\0\0meta");
    let len = bytes.len() as u32 - 8;
    bytes[4..8].copy_from_slice(&len.to_le_bytes());
    let m = measure(&bytes, Channels::UserLeft).unwrap();
    assert_eq!(m.gaps_ms, Some(vec![200, -100]));
    assert_eq!(m.duration_ms, 2000);
    let mut bytes = wav(8000, 1, 100, |_, _| 0);
    bytes.truncate(44);
    bytes[28..32].copy_from_slice(&8000u32.to_le_bytes());
    bytes[32..34].copy_from_slice(&1u16.to_le_bytes());
    bytes[34..36].copy_from_slice(&8u16.to_le_bytes());
    bytes[40..44].copy_from_slice(&801u32.to_le_bytes());
    bytes.extend([128; 801]);
    for pad in [false, true] {
        if pad {
            bytes.push(0);
        }
        let len = bytes.len() as u32 - 8;
        bytes[4..8].copy_from_slice(&len.to_le_bytes());
        let m = measure(&bytes, Channels::Mixed).unwrap();
        assert_eq!(m.silence_pct, 100.);
        assert_eq!(m.duration_ms, 100);
    }
}

async fn encode_flac(pcm: &[u8]) -> Bytes {
    let mut file = tempfile::tempfile().unwrap();
    file.write_all(pcm).unwrap();
    file.rewind().unwrap();
    let out = Command::new("ffmpeg")
        .env_remove("FFREPORT")
        .args([
            "-nostdin", "-v", "error", "-f", "wav", "-i", "pipe:0", "-f", "flac", "pipe:1",
        ])
        .stdin(Stdio::from(file))
        .kill_on_drop(true)
        .output()
        .await
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    Bytes::from(out.stdout)
}

async fn upload(slots: Arc<Semaphore>, body: Body, channels: Channels) -> Result<Analysis> {
    analyze(State(slots), Query(Params { channels }), Request::new(body))
        .await
        .map(|Json(m)| m)
}

#[tokio::test]
async fn real_lossless_decode_matches_native_timing_levels_and_role_assignment() {
    let pcm = conversation();
    let flac = encode_flac(&pcm).await;
    let slots = Arc::new(Semaphore::new(1));
    for role in [Channels::UserLeft, Channels::UserRight, Channels::Mixed] {
        let native = measure(&pcm, role).unwrap();
        let compressed = upload(slots.clone(), Body::from(flac.clone()), role)
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(compressed).unwrap(),
            serde_json::to_value(native).unwrap()
        );
        assert_eq!(slots.available_permits(), 1);
    }
}

#[tokio::test]
async fn damaged_flac_and_unsupported_track_counts_reject_without_blocking_retry() {
    let slots = Arc::new(Semaphore::new(1));
    let valid = encode_flac(&conversation()).await;
    let mut corrupt = valid.to_vec();
    // Keep the complete metadata and most of the frames, then break the last frame.
    let pos = corrupt.len() - 4;
    corrupt[pos] ^= 0x7f;
    for (bytes, role) in [
        (Bytes::from_static(b"fLaC\0\0"), Channels::Mixed),
        (Bytes::from(corrupt), Channels::UserRight),
        (
            encode_flac(&wav(16000, 1, 500, |_, _| 0)).await,
            Channels::UserLeft,
        ),
        (
            encode_flac(&wav(16000, 4, 500, |_, _| 0)).await,
            Channels::Mixed,
        ),
    ] {
        let result = upload(slots.clone(), Body::from(bytes), role).await;
        assert!(matches!(result, Err((StatusCode::BAD_REQUEST, _))));
        assert_eq!(slots.available_permits(), 1);
    }
    let m = upload(slots.clone(), Body::from(valid), Channels::UserLeft)
        .await
        .unwrap();
    assert_eq!(m.gaps_ms, Some(vec![200, -100]));
    assert_eq!(slots.available_permits(), 1);
}

#[tokio::test]
async fn compressed_duration_limit_rejects_instead_of_returning_a_truncated_analysis() {
    let slots = Arc::new(Semaphore::new(1));
    // Only stereo reaches the decoded byte limit. Mono must also respect
    // the time limit even when the compressed upload is very small.
    for (tracks, ms) in [(2, 300000), (2, 300001), (1, 300001)] {
        let flac = encode_flac(&wav(16000, tracks, ms, |_, _| 0)).await;
        assert!(flac.len() < MAX_INPUT);
        let result = upload(slots.clone(), Body::from(flac), Channels::Mixed).await;
        assert_eq!(slots.available_permits(), 1);
        if ms == 300000 {
            assert_eq!(result.unwrap().duration_ms, ms);
        } else {
            assert!(matches!(result, Err((StatusCode::PAYLOAD_TOO_LARGE, _))));
        }
    }
}

#[tokio::test]
async fn upload_error_after_valid_pcm_does_not_publish_a_partial_analysis() {
    let frames = [
        Ok(Bytes::from(conversation())),
        Err(std::io::Error::other("upstream detail not for clients")),
    ];
    let body = Body::from_stream(futures_util::stream::iter(frames));
    let slots = Arc::new(Semaphore::new(1));
    let result = upload(slots.clone(), body, Channels::UserLeft).await;
    let Err((status, Json(body))) = result else {
        panic!("errored stream was accepted")
    };
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body, invalid().1.0);
    assert_eq!(slots.available_permits(), 1);
}

#[tokio::test]
async fn cancelling_one_of_two_busy_uploads_allows_only_one_replacement() {
    let slots = Arc::new(Semaphore::new(SLOTS));
    let start = || {
        let body = Body::from_stream(futures_util::stream::pending::<std::io::Result<Bytes>>());
        tokio::spawn(upload(slots.clone(), body, Channels::Mixed))
    };
    let submit = || {
        upload(
            slots.clone(),
            Body::from(conversation()),
            Channels::UserRight,
        )
    };
    let first = start();
    let second = start();
    tokio::task::yield_now().await;
    assert_eq!(slots.available_permits(), 0);
    assert!(matches!(
        submit().await,
        Err((StatusCode::TOO_MANY_REQUESTS, _))
    ));
    first.abort();
    assert!(first.await.is_err_and(|e| e.is_cancelled()));
    assert_eq!(slots.available_permits(), 1);
    assert_eq!(submit().await.unwrap().gaps_ms, Some(vec![100]));
    let replacement = start();
    tokio::task::yield_now().await;
    assert!(matches!(
        submit().await,
        Err((StatusCode::TOO_MANY_REQUESTS, _))
    ));
    for task in [replacement, second] {
        task.abort();
        assert!(task.await.is_err_and(|e| e.is_cancelled()));
    }
    assert_eq!(slots.available_permits(), SLOTS);
}

#[tokio::test]
async fn chunked_upload_without_content_length_enforces_the_actual_route_limit() {
    use tokio::{
        io::AsyncWriteExt,
        net::{TcpListener, TcpStream},
    };

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, routes()).await.unwrap() });
    let mut pcm = conversation();
    pcm.resize(MAX_INPUT, 0);
    pcm[4..8].copy_from_slice(&((MAX_INPUT - 8) as u32).to_le_bytes());
    pcm[40..44].copy_from_slice(&((MAX_INPUT - 44) as u32).to_le_bytes());
    for (extra, expected) in [(true, 413), (false, 200)] {
        let mut socket = TcpStream::connect(addr).await.unwrap();
        let mut response = String::new();
        timeout(Duration::from_secs(5), async {
            let request = format!(
                "POST /v1/audio/analyze?channels=user-left HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n"
            );
            socket.write_all(request.as_bytes()).await.unwrap();
            for chunk in pcm.chunks(64 * 1024) {
                socket.write_all(format!("{:x}\r\n", chunk.len()).as_bytes()).await.unwrap();
                socket.write_all(chunk).await.unwrap();
                socket.write_all(b"\r\n").await.unwrap();
            }
            let tail: &[u8] = if extra { b"1\r\nx\r\n0\r\n\r\n" } else { b"0\r\n\r\n" };
            socket.write_all(tail).await.unwrap();
            socket.read_to_string(&mut response).await.unwrap();
        })
        .await.unwrap();
        assert!(
            response.starts_with(&format!("HTTP/1.1 {expected}")),
            "{response}"
        );
        let body: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
        if extra {
            assert!(
                body["error"]["message"]
                    .as_str()
                    .unwrap()
                    .contains("10 MiB")
            );
        } else {
            assert_eq!(body["gapsMs"], json!([200, -100]));
        }
    }
    server.abort();
}

#[tokio::test]
async fn seekable_upload_decodes_m4a_when_the_index_follows_the_audio() {
    let mut file = tempfile::tempfile().unwrap();
    file.write_all(&conversation()).unwrap();
    file.rewind().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sample.m4a");
    let out = Command::new("ffmpeg")
        .env_remove("FFREPORT")
        .args([
            "-nostdin", "-v", "error", "-f", "wav", "-i", "pipe:0", "-c:a", "aac",
        ])
        .arg(&path)
        .stdin(Stdio::from(file))
        .kill_on_drop(true)
        .output()
        .await
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let bytes = std::fs::read(&path).unwrap();
    let atom = |name| bytes.windows(4).position(|id| id == name).unwrap();
    assert!(atom(b"mdat") < atom(b"moov"));
    let slots = Arc::new(Semaphore::new(1));
    let m = upload(slots.clone(), Body::from(bytes), Channels::UserLeft)
        .await
        .unwrap();
    // AAC introduces frame padding. Check the order and signs, not bit equality.
    assert!(m.duration_ms.abs_diff(2000) < 100);
    let gaps = m.gaps_ms.unwrap();
    assert_eq!(gaps.len(), 2);
    assert!(gaps[0] > 0 && gaps[1] < 0);
    assert_eq!(slots.available_permits(), 1);
}
