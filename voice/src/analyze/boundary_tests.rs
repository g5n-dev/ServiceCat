use super::*;
use std::io::Cursor;

fn wav<T: hound::Sample>(
    rate: u32,
    tracks: u16,
    bits: u16,
    format: hound::SampleFormat,
    samples: impl IntoIterator<Item = T>,
) -> Vec<u8> {
    let mut data = Vec::new();
    let mut writer = hound::WavWriter::new(
        Cursor::new(&mut data),
        hound::WavSpec {
            channels: tracks,
            sample_rate: rate,
            bits_per_sample: bits,
            sample_format: format,
        },
    )
    .unwrap();
    for value in samples {
        writer.write_sample(value).unwrap();
    }
    writer.finalize().unwrap();
    data
}

#[test]
fn padded_metadata_and_extended_fact_never_contribute_samples() {
    let clean = wav(16_000, 1, 16, hound::SampleFormat::Int, [16_384_i16; 1600]);
    // A fact chunk can carry extra metadata beyond its four-byte frame count.
    // The metadata deliberately looks like a separate 10 ms audio clip.
    let mut fact = b"fact".to_vec();
    fact.extend(332_u32.to_le_bytes());
    fact.extend(1600_u32.to_le_bytes());
    fact.extend(b"data");
    fact.extend(320_u32.to_le_bytes());
    fact.extend([0; 320]);
    let odd = b"JUNK\x03\0\0\0abc\0".to_vec();
    for (offset, metadata) in [(36, fact), (12, odd.clone()), (36, odd)] {
        let mut bytes = clean.clone();
        bytes.splice(offset..offset, metadata);
        let len = (bytes.len() - 8) as u32;
        bytes[4..8].copy_from_slice(&len.to_le_bytes());
        let recording = measure(&bytes, Channels::Mixed).unwrap();
        assert_eq!(recording.duration_ms, 100);
        assert_eq!(recording.segments, 1);
        assert_eq!(recording.silence_pct, 0.);
        assert!((recording.rms_dbfs + 6.0206).abs() < 0.0001);
    }
}

#[test]
fn all_pcm_widths_measure_the_same_waveform_and_detect_both_rails() {
    for bits in [8, 16, 24, 32] {
        let high = i32::MAX >> (32 - bits);
        let low = !high;
        let pcm = wav(
            8000,
            1,
            bits,
            hound::SampleFormat::Int,
            (0..800).flat_map(|_| [high, low, low / 2, 0]),
        );
        let m = measure(&pcm, Channels::Mixed).unwrap();
        assert_eq!(m.duration_ms, 400);
        assert_eq!(m.peak_dbfs, 0.);
        assert_eq!(m.silence_pct, 0.);
        assert_eq!(m.clipping_pct, 50.);
        assert_eq!(m.segments, 1);
        let expected = 10. * (((f64::from(high) / f64::from(low)).powi(2) + 1.25) / 4.).log10();
        assert!((m.rms_dbfs - expected).abs() < 1e-8);
    }
}

#[test]
fn float_waveform_preserves_levels_but_rejects_nonfinite_or_truncated_frames() {
    let data = |value| {
        wav(
            8000,
            1,
            32,
            hound::SampleFormat::Float,
            std::iter::repeat_n(value, 800),
        )
    };
    let m = measure(&data(0.5f32), Channels::Mixed).unwrap();
    assert!((m.peak_dbfs + 6.0206).abs() < 0.0001);
    assert_eq!(m.rms_dbfs, m.peak_dbfs);
    for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        assert!(matches!(
            measure(&data(value), Channels::Mixed),
            Err((StatusCode::BAD_REQUEST, _))
        ));
    }
    let mut truncated = data(0.25);
    truncated.pop();
    assert!(measure(&truncated, Channels::Mixed).is_err());
}

#[test]
fn fractional_window_boundaries_do_not_drift_or_pad_tail() {
    // The 50 windows at 11.025kHz alternate between 220 and 221 samples.
    let pcm = wav(
        11025,
        2,
        16,
        hound::SampleFormat::Int,
        (0..11025).flat_map(|i| {
            let window = ((i + 1) * 50 - 1) / 11025;
            let user = if window < 25 { 10000i16 } else { 0 };
            let agent = if window >= 20 { 10000i16 } else { 0 };
            [user, agent]
        }),
    );
    let m = measure(&pcm, Channels::UserLeft).unwrap();
    assert_eq!(m.duration_ms, 1000);
    assert_eq!(m.overlap_ms, Some(100));
    assert_eq!(m.gaps_ms, Some(vec![-100]));
    assert_eq!(m.silence_pct, 0.);
}

#[test]
fn exact_onset_and_join_limits_keep_separate_agent_replies_unpaired() {
    let mut a = vec![1; ONSET];
    a.extend([0; JOIN_PAUSE]);
    a.extend([1; ONSET]);
    a.extend([0; JOIN_PAUSE + 1]);
    a.extend([1; ONSET]);
    assert_eq!(Activity::full(&a).spans(1), vec![(0, 12), (19, 22)]);
    a.extend([2; ONSET]);
    a.extend([0; JOIN_PAUSE + 1]);
    a.extend([2; ONSET]);
    assert_eq!(Activity::full(&a).gaps(1, 2), vec![0]);
    // Simultaneous talk is overlap, not evidence of a response.
    assert!(Activity::full(&[3; ONSET]).gaps(1, 2).is_empty());
}

#[test]
fn only_positive_durations_valid_sample_rates_and_mono_or_stereo_are_measured() {
    let pcm = |rate, tracks, n| {
        wav(
            rate,
            tracks,
            16,
            hound::SampleFormat::Int,
            std::iter::repeat_n(0i16, n),
        )
    };
    for (rate, tracks, n) in [
        (16000, 1, 0),
        (16000, 1, 7),
        (16000, 3, 300),
        (999, 1, 100),
        (384001, 1, 1000),
    ] {
        assert!(matches!(
            measure(&pcm(rate, tracks, n), Channels::Mixed),
            Err((StatusCode::BAD_REQUEST, _))
        ));
    }
    assert_eq!(
        measure(&pcm(16000, 1, 8), Channels::Mixed)
            .unwrap()
            .duration_ms,
        1
    );
    assert_eq!(
        measure(&pcm(1000, 1, 300000), Channels::Mixed)
            .unwrap()
            .duration_ms,
        300000
    );
    assert!(matches!(
        measure(&pcm(1000, 1, 300001), Channels::Mixed),
        Err((StatusCode::PAYLOAD_TOO_LARGE, _))
    ));
}

fn pending_request() -> Request {
    Request::new(Body::from_stream(futures_util::stream::pending::<
        std::io::Result<Bytes>,
    >()))
}

#[tokio::test(start_paused = true)]
async fn stalled_or_cancelled_upload_releases_capacity() {
    let slots = Arc::new(Semaphore::new(1));
    let request = || {
        analyze(
            State(slots.clone()),
            Query(Params {
                channels: Channels::Mixed,
            }),
            pending_request(),
        )
    };
    let start = tokio::time::Instant::now();
    assert!(matches!(
        request().await,
        Err((StatusCode::REQUEST_TIMEOUT, _))
    ));
    assert_eq!(start.elapsed(), UPLOAD_DEADLINE);
    assert_eq!(slots.available_permits(), 1);
    let upload = tokio::spawn(request());
    tokio::task::yield_now().await;
    assert_eq!(slots.available_permits(), 0);
    let start = tokio::time::Instant::now();
    assert!(matches!(
        request().await,
        Err((StatusCode::TOO_MANY_REQUESTS, _))
    ));
    assert_eq!(start.elapsed(), Duration::from_secs(1));
    upload.abort();
    assert!(upload.await.is_err_and(|err| err.is_cancelled()));
    assert_eq!(slots.available_permits(), 1);
}

#[tokio::test]
async fn invalid_raw_request_shapes_never_consume_future_capacity() {
    let slots = Arc::new(Semaphore::new(1));
    for req in [
        Request::new(Body::empty()),
        Request::builder()
            .header(header::CONTENT_TYPE, "Multipart/form-data; boundary=abc")
            .body(Body::from("test"))
            .unwrap(),
        Request::new(Body::from("RIFF0000WAVE")),
    ] {
        let result = analyze(
            State(slots.clone()),
            Query(Params {
                channels: Channels::Mixed,
            }),
            req,
        )
        .await;
        assert!(matches!(result, Err((StatusCode::BAD_REQUEST, _))));
        assert_eq!(slots.available_permits(), 1);
    }
}

#[tokio::test(start_paused = true)]
async fn saturated_drain_does_not_poll_or_queue_and_frees_capacity_on_drop_and_timeout() {
    use futures_util::{FutureExt, stream};

    let budget = Semaphore::new(1);
    let mut first = Box::pin(discard_rejected(pending_request().into_body(), &budget));
    assert!(first.as_mut().now_or_never().is_none());
    assert_eq!(budget.available_permits(), 0);

    // Even polling a rejected sender would let it keep a task alive.
    let never_read =
        stream::poll_fn::<std::io::Result<Bytes>, _>(|_| panic!("over-capacity request was read"));
    assert!(
        discard_rejected(Body::from_stream(never_read), &budget)
            .now_or_never()
            .is_some()
    );
    drop(first);
    assert_eq!(budget.available_permits(), 1);

    let start = tokio::time::Instant::now();
    discard_rejected(pending_request().into_body(), &budget).await;
    assert_eq!(start.elapsed(), Duration::from_secs(1));
    assert_eq!(budget.available_permits(), 1);
}

#[tokio::test(start_paused = true)]
async fn rejected_chunked_upload_stops_at_first_byte_over_its_cumulative_limit() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let budget = Semaphore::new(1);
    let read = Arc::new(AtomicUsize::new(0));
    let track = read.clone();
    let chunk = Bytes::from(vec![0; 64 * 1024]);
    let parts = MAX_INPUT / chunk.len();
    let frames = (0..=parts + 1).map(move |i| {
        track.fetch_add(1, Ordering::Relaxed);
        Ok::<_, std::io::Error>(if i < parts {
            chunk.clone()
        } else {
            Bytes::from_static(b"x")
        })
    });
    let body = Body::from_stream(futures_util::stream::iter(frames));
    discard_rejected(body, &budget).await;
    assert_eq!(read.load(Ordering::Relaxed), parts + 1);
    assert_eq!(budget.available_permits(), 1);
}

#[tokio::test]
async fn invalid_channel_with_chunked_trailer_keeps_next_recording_on_same_connection() {
    use tokio::{
        io::AsyncWriteExt,
        net::{TcpListener, TcpStream},
    };

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, routes()).await.unwrap() });
    let mut socket = TcpStream::connect(addr).await.unwrap();
    let audio = super::tests::conversation();
    let requests = format!(
        "POST /v1/audio/analyze?channels=user-left&channels=user-right HTTP/1.1\r\nHost: {addr}\r\nTransfer-Encoding: chunked\r\nTrailer: X-End\r\n\r\n4\r\nRIFF\r\n0\r\nX-End: 1\r\n\r\n\
         POST /v1/audio/analyze?channels=user-right HTTP/1.1\r\nHost: {addr}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        audio.len()
    );
    let mut responses = String::new();
    let io = timeout(Duration::from_secs(3), async {
        socket.write_all(requests.as_bytes()).await.unwrap();
        socket.write_all(&audio).await.unwrap();
        socket.read_to_string(&mut responses).await.unwrap();
    })
    .await;
    server.abort();
    io.unwrap();
    let (first, next) = responses.split_once("HTTP/1.1 200").unwrap();
    assert!(first.starts_with("HTTP/1.1 400"));
    assert!(first.contains("录音声道参数无效"));
    let body: Value = serde_json::from_str(next.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(body["channels"], "user-right");
    assert_eq!(body["gapsMs"], json!([100]));
}

#[test]
fn extensible_pcm_uses_valid_sample_width_and_rejects_unsupported_precision() {
    let mut pcm = wav(
        16000,
        2,
        24,
        hound::SampleFormat::Int,
        (0..1600).flat_map(|_| [-4_194_304i32, 0]),
    );
    assert_eq!(&pcm[20..22], &0xfffe_u16.to_le_bytes());
    // Some recorders use 20 significant bits in a 24-bit container. It is
    // well-framed audio, but this analyzer must not mis-scale it as 24-bit.
    pcm[38..40].copy_from_slice(&20_u16.to_le_bytes());
    crate::wave::validate(&pcm).unwrap();
    assert_eq!(
        hound::WavReader::new(&pcm[..])
            .unwrap()
            .spec()
            .bits_per_sample,
        20
    );
    assert!(matches!(
        measure(&pcm, Channels::UserLeft),
        Err((StatusCode::BAD_REQUEST, _))
    ));

    // Zero valid bits means use the native container width.
    pcm[38..40].copy_from_slice(&0_u16.to_le_bytes());
    let m = measure(&pcm, Channels::UserLeft).unwrap();
    assert_eq!(m.duration_ms, 100);
    assert_eq!(m.overlap_ms, Some(0));
    assert!((m.peak_dbfs + 6.0206).abs() < 0.0001);
}
