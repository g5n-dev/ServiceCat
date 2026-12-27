#[path = "../../tests/support/mod.rs"]
mod support;

#[path = "cancellation_tests.rs"]
mod cancellation_tests;

use super::*;
use axum::{
    body::Body,
    extract::{FromRequest, Request},
};
use std::io::Cursor;

// Exercise the two-worker transitions even if a deployment opts for a single decoder.
const TEST_WORKERS: usize = 2;

#[test]
fn configured_asr_workers_accepts_only_one_or_two() {
    use std::ffi::OsStr;
    assert_eq!(asr_workers(None), Ok(DEFAULT_ASR_WORKERS));
    assert_eq!(asr_workers(Some(OsStr::new("1"))), Ok(1));
    assert_eq!(asr_workers(Some(OsStr::new("2"))), Ok(2));
    for value in ["", "0", "-1", "3", "01", "+2", " 1", "2 ", "2.0", "auto"] {
        assert_eq!(
            asr_workers(Some(OsStr::new(value))),
            Err("SERVICECAT_ASR_WORKERS 仅允许 1 或 2")
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        assert!(asr_workers(Some(OsStr::from_bytes(&[0xff]))).is_err());
    }
}

fn recording(rate: u32, channels: u16, values: impl IntoIterator<Item = i16>) -> Vec<u8> {
    let mut data = Vec::new();
    let spec = hound::WavSpec {
        sample_rate: rate,
        channels,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::new(Cursor::new(&mut data), spec).unwrap();
    for sample in values {
        writer.write_sample(sample).unwrap();
    }
    writer.finalize().unwrap();
    data
}

#[tokio::test]
async fn native_pcm_decodes_every_sample_from_data_and_ignores_extended_fact_payload() {
    let mut clean = recording(16_000, 1, i16::MIN..=i16::MAX);
    // Metadata following the frame count must not be treated as actual audio.
    let mut fact = b"fact\x0e\0\0\0".to_vec();
    fact.extend(65_536u32.to_le_bytes());
    fact.extend(b"data\x02\0\0\0\0\0");
    clean.splice(36..36, fact);
    let size = (clean.len() - 8) as u32;
    clean[4..8].copy_from_slice(&size.to_le_bytes());
    for offset in [None, Some(12)] {
        if let Some(at) = offset {
            clean.splice(at..at, *b"JUNK\x01\0\0\0X\0");
            clean[4..8].copy_from_slice(&(size + 10).to_le_bytes());
        }
        let wave = crate::wave::validate(&clean).unwrap();
        let native = pcm16(&wave).unwrap().unwrap();
        assert_eq!(native.len(), 65_536);
        for (input, actual) in (i16::MIN..=i16::MAX).zip(&native) {
            assert_eq!(f32::from(input) / 32768., *actual);
        }
        assert_eq!(
            decode(Bytes::copy_from_slice(&clean)).await.unwrap(),
            native
        );
    }
}

#[tokio::test]
async fn damaged_pcm_never_falls_back_to_partial_recognition() {
    let wav = recording(16000, 1, [500; 16000]);
    let truncated = &wav[..wav.len() - 500];
    assert!(crate::wave::validate(truncated).is_err());
    for bytes in [truncated, &recording(16000, 1, []), b"invalid stream"] {
        assert!(matches!(
            decode(Bytes::copy_from_slice(bytes)).await,
            Err((StatusCode::BAD_REQUEST, _))
        ));
    }
    assert_eq!(decode(wav.into()).await.unwrap().len(), 16000);
}

#[tokio::test]
async fn reject_nonfinite_samples_before_inference() {
    for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let mut data = Vec::new();
        let spec = hound::WavSpec {
            sample_rate: 16000,
            channels: 1,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let mut writer = hound::WavWriter::new(Cursor::new(&mut data), spec).unwrap();
        for sample in [0.2, value, 0.3] {
            writer.write_sample(sample).unwrap();
        }
        writer.finalize().unwrap();
        assert!(matches!(
            decode(data.into()).await,
            Err((StatusCode::BAD_REQUEST, _))
        ));
    }
}

#[tokio::test]
async fn g711_telephone_wave_uses_converter_after_invalid_upload_and_preserves_polarity() {
    // 8 kHz G.711 mu-law is a valid WAV payload that Hound cannot decode.
    // Each 100 ms section has a known linear value: +32124, silence, -32124.
    let mut bytes = b"RIFF\0\0\0\0WAVEfmt ".to_vec();
    bytes.extend(18u32.to_le_bytes());
    bytes.extend(7u16.to_le_bytes()); // WAVE_FORMAT_MULAW
    bytes.extend(1u16.to_le_bytes());
    bytes.extend(8000u32.to_le_bytes());
    bytes.extend(8000u32.to_le_bytes());
    bytes.extend(1u16.to_le_bytes());
    bytes.extend(8u16.to_le_bytes());
    bytes.extend(0u16.to_le_bytes());
    bytes.extend(b"fact\x04\0\0\0");
    bytes.extend(2400u32.to_le_bytes());
    bytes.extend(b"data");
    bytes.extend(2400u32.to_le_bytes());
    for value in [0x80, 0xff, 0x00] {
        bytes.extend([value; 800]);
    }
    let size = (bytes.len() - 8) as u32;
    bytes[4..8].copy_from_slice(&size.to_le_bytes());
    let wave = crate::wave::validate(&bytes).unwrap();
    assert!(matches!(wave.reader(), Err(hound::Error::Unsupported)));
    assert!(pcm16(&wave).unwrap().is_none());

    let truncated = Bytes::copy_from_slice(&bytes[..bytes.len() - 1]);
    assert_eq!(
        decode(truncated).await.unwrap_err().0,
        StatusCode::BAD_REQUEST
    );
    let decoded = decode(bytes.into()).await.unwrap();
    assert_eq!(decoded.len(), 4800);
    for (section, expected) in decoded
        .as_chunks::<1600>()
        .0
        .iter()
        .zip([32124., 0., -32124.])
    {
        // Exclude the resampler's transition bands on both edges.
        assert!(
            section[100..1500]
                .iter()
                .all(|v| (*v - expected / 32768.).abs() < 0.0001)
        );
    }
}

#[tokio::test]
async fn ffmpeg_downmixes_and_resamples_stereo_at_correct_duration() {
    let wav = recording(48000, 2, (0..48000).flat_map(|_| [16384, 0]));
    assert!(
        pcm16(&crate::wave::validate(&wav).unwrap())
            .unwrap()
            .is_none()
    );
    let audio = decode(wav.into()).await.unwrap();
    assert_eq!(audio.len(), 16000);
    // FFmpeg uses an equal-power (−3 dB per channel) matrix for float output.
    let expected = 0.5 * std::f32::consts::FRAC_1_SQRT_2;
    assert!(audio.iter().all(|s| (*s - expected).abs() < 0.0001));
}

#[tokio::test]
async fn asr_sixty_second_limit_rejects_one_extra_sample() {
    let wav = |n| recording(16000, 1, std::iter::repeat_n(1, n));
    assert_eq!(
        decode(wav(MAX_SAMPLES).into()).await.unwrap().len(),
        MAX_SAMPLES
    );
    assert!(matches!(
        decode(wav(MAX_SAMPLES + 1).into()).await,
        Err((StatusCode::BAD_REQUEST, _))
    ));
}

fn multipart_data(parts: &[(&str, &[u8])]) -> Vec<u8> {
    let mut body = Vec::new();
    for (name, data) in parts {
        body.extend(
            format!("--frame\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n")
                .as_bytes(),
        );
        body.extend(*data);
        body.extend(b"\r\n");
    }
    body.extend(b"--frame--\r\n");
    body
}

async fn multipart(parts: &[(&str, &[u8])]) -> Multipart {
    let body = multipart_data(parts);
    let req = Request::builder()
        .header(header::CONTENT_TYPE, "multipart/form-data; boundary=frame")
        .body(Body::from(body))
        .unwrap();
    Multipart::from_request(req, &()).await.unwrap()
}

#[tokio::test]
async fn bad_requests_do_not_lock_out_a_subsequent_recording() {
    let model = ("model", ASR.as_bytes());
    let file = ("file", &b"valid"[..]);
    let slots = Arc::new(Semaphore::new(1));
    for (parts, expected) in [
        (vec![model], StatusCode::BAD_REQUEST),
        (vec![file], StatusCode::NOT_FOUND),
        (vec![file, ("model", b"other")], StatusCode::NOT_FOUND),
        (vec![model, ("file", b"")], StatusCode::BAD_REQUEST),
        (vec![model, model, file], StatusCode::BAD_REQUEST),
        (vec![model, file, file], StatusCode::BAD_REQUEST),
    ] {
        let response = admit_recording(
            multipart(&parts).await,
            slots.clone(),
            Duration::from_secs(2),
        )
        .await;
        assert_eq!(response.unwrap_err().0, expected);
        assert_eq!(slots.available_permits(), 1);
    }
    let (bytes, permit) = admit_recording(
        multipart(&[file, ("language", b"zh"), model]).await,
        slots.clone(),
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    assert_eq!(bytes, "valid");
    assert_eq!(slots.available_permits(), 0);
    drop(permit);
    assert_eq!(slots.available_permits(), 1);
}

fn speech_input() -> SpeechInput {
    SpeechInput {
        model: TTS.to_owned(),
        voice: "Tingting".to_owned(),
        input: "您好。".to_owned(),
        response_format: None,
    }
}

#[tokio::test]
async fn tts_validates_parameters_and_rejects_saturation_without_spawning() {
    let slots = Arc::new(Semaphore::new(0));
    let invalid_inputs = [
        SpeechInput {
            input: "您好。[[slnc 1200]]".into(),
            ..speech_input()
        },
        SpeechInput {
            input: "[[ Rate 1 ]]".into(),
            ..speech_input()
        },
        SpeechInput {
            input: "hello\0world".into(),
            ..speech_input()
        },
        SpeechInput {
            voice: "   ?list".into(),
            ..speech_input()
        },
        SpeechInput {
            input: "  ".into(),
            ..speech_input()
        },
        SpeechInput {
            input: "你".repeat(4097),
            ..speech_input()
        },
        SpeechInput {
            voice: "".into(),
            ..speech_input()
        },
        SpeechInput {
            voice: "?list".into(),
            ..speech_input()
        },
        SpeechInput {
            voice: "-q".into(),
            ..speech_input()
        },
        SpeechInput {
            voice: "a\nb".into(),
            ..speech_input()
        },
        SpeechInput {
            voice: "a".repeat(129),
            ..speech_input()
        },
        SpeechInput {
            response_format: Some("ogg".into()),
            ..speech_input()
        },
    ];
    for req in invalid_inputs {
        assert_eq!(
            synthesize(slots.clone(), req).await.unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        synthesize(
            slots.clone(),
            SpeechInput {
                model: "unknown".into(),
                ..speech_input()
            }
        )
        .await
        .unwrap_err()
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        synthesize(
            slots,
            SpeechInput {
                input: "你".repeat(4096),
                ..speech_input()
            }
        )
        .await
        .unwrap_err()
        .0,
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "requires macOS Tingting voice and FFmpeg"]
async fn macos_local_speech_returns_real_wav_and_mp3_and_releases_slots() {
    let slots = Arc::new(Semaphore::new(1));
    for format in ["wav", "mp3"] {
        let req = SpeechInput {
            response_format: Some(format.to_owned()),
            ..speech_input()
        };
        let res = synthesize(slots.clone(), req).await.unwrap();
        assert_eq!(slots.available_permits(), 1);
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            res.headers()[header::CONTENT_TYPE],
            if format == "wav" {
                "audio/wav"
            } else {
                "audio/mpeg"
            }
        );
        let bytes = axum::body::to_bytes(res.into_body(), 1024 * 1024)
            .await
            .unwrap();
        if format == "wav" {
            assert_eq!(
                hound::WavReader::new(&bytes[..])
                    .unwrap()
                    .spec()
                    .sample_rate,
                24000
            );
        }
        let signal = decode(bytes).await.unwrap();
        assert!(signal.len() > 3200 && signal.iter().any(|x| x.abs() > 0.003));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn duplex_pipe_drains_large_output_and_survives_failed_children() {
    let data = (0..2_000_000).map(|i| i as u8).collect::<Vec<_>>();
    assert!(
        pipe(&mut Command::new("false"), Source::Buffer(&[]), 2, 64)
            .await
            .is_err()
    );
    let echo = pipe(
        &mut Command::new("cat"),
        Source::Buffer(&data),
        4,
        data.len(),
    )
    .await
    .unwrap();
    assert!(echo == data);
}

#[cfg(unix)]
#[tokio::test(start_paused = true)]
async fn subprocess_timeout_abandons_blocked_writer() {
    let mut command = Command::new("sleep");
    command.arg("10");
    let error = pipe(&mut command, Source::Buffer(&vec![0; 2_000_000]), 1, 64)
        .await
        .unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
}

#[tokio::test]
async fn multipart_file_limit_does_not_consume_framing_budget() {
    use tokio::{
        io::AsyncReadExt,
        net::{TcpListener, TcpStream},
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let slots = Arc::new(Semaphore::new(1));
    let permits = slots.clone();
    let app = Router::new()
        .route(
            "/",
            post(move |form: Multipart| {
                let slots = permits.clone();
                async move {
                    let (file, _slot) =
                        admit_recording(form, slots, Duration::from_secs(5)).await?;
                    Ok::<_, Failure>(file.len().to_string())
                }
            }),
        )
        .layer(DefaultBodyLimit::max(MAX_FORM_BYTES));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let prefix = "--sc\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-base\r\n--sc\r\nContent-Disposition: form-data; name=\"file\"; filename=\"in.wav\"\r\n\r\n";
    let metadata = "\r\n--sc\r\nContent-Disposition: form-data; name=\"metadata\"\r\n\r\n";
    let suffix = "\r\n--sc--\r\n";
    let framing = prefix.len() + metadata.len() + suffix.len();
    let remaining = MAX_FORM_BYTES - MAX_RECORDING_BYTES - framing;
    for (size, extra, expected, message) in [
        (MAX_RECORDING_BYTES, remaining, 200, ""),
        (MAX_RECORDING_BYTES + 1, 0, 413, "录音文件不能超过 10 MiB"),
        // Even a permitted file must be rejected when *other* fields push
        // the combined request over the transport limit by just one byte.
        (
            MAX_RECORDING_BYTES,
            remaining + 1,
            413,
            "录音请求不能超过 11 MiB",
        ),
        (4, 0, 200, ""),
    ] {
        let length = framing + size + extra;
        let request = format!(
            "POST / HTTP/1.1\r\nHost: {addr}\r\nContent-Type: multipart/form-data; boundary=sc\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{prefix}"
        );
        let response = timeout(Duration::from_secs(5), async {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            stream.write_all(request.as_bytes()).await.unwrap();
            stream.write_all(&vec![0; size]).await.unwrap();
            stream.write_all(metadata.as_bytes()).await.unwrap();
            stream.write_all(&vec![0; extra]).await.unwrap();
            stream.write_all(suffix.as_bytes()).await.unwrap();
            let mut answer = String::new();
            stream.read_to_string(&mut answer).await.unwrap();
            answer
        })
        .await
        .unwrap();
        assert!(
            response.starts_with(&format!("HTTP/1.1 {expected}")),
            "{response}"
        );
        if expected == 200 {
            assert!(response.ends_with(&size.to_string()));
        } else {
            let (_, body) = response.split_once("\r\n\r\n").unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(body).unwrap(),
                json!({"error":{"message":message}})
            );
        }
        assert_eq!(slots.available_permits(), 1);
    }
    server.abort();
}

#[tokio::test]
async fn m4a_with_trailing_index_decodes_complete_audio_and_recovers_after_damage() {
    // Large enough that FFmpeg cannot seek back inside its pipe buffer.
    let input = recording(
        44_100,
        1,
        (0..44_100 * 7)
            .map(|i| ((i as f32 * std::f32::consts::TAU * 800.0 / 44_100.0).sin() * 8000.0) as i16),
    );
    let dir = tempfile::tempdir().unwrap();
    let output = dir.path().join("message.m4a");
    pipe(
        Command::new("ffmpeg")
            .env_remove("FFREPORT")
            .args([
                "-nostdin", "-v", "error", "-i", "pipe:0", "-c:a", "aac", "-b:a", "112k",
            ])
            .arg(&output),
        Source::Buffer(&input),
        10,
        0,
    )
    .await
    .unwrap();
    let bytes = Bytes::from(std::fs::read(output).unwrap());
    let index = bytes.windows(4).position(|chunk| chunk == b"moov").unwrap();
    let data = bytes.windows(4).position(|chunk| chunk == b"mdat").unwrap();
    assert!(index > data + 32_768);
    assert_eq!(
        decode(bytes.slice(..index - 4)).await.unwrap_err().0,
        StatusCode::BAD_REQUEST
    );
    let decoded = decode(bytes).await.unwrap();
    assert!(
        decoded.len().abs_diff(7 * 16_000) < 512,
        "{}",
        decoded.len()
    );
    for second in decoded.as_chunks::<16_000>().0 {
        let rms = (second.iter().map(|x| x * x).sum::<f32>() / 16_000.0).sqrt();
        assert!((0.12..0.23).contains(&rms), "{rms}");
    }
}

async fn encode_flac(pcm: &[u8]) -> Vec<u8> {
    pipe(
        Command::new("ffmpeg").env_remove("FFREPORT").args([
            "-nostdin", "-v", "error", "-i", "pipe:0", "-c:a", "flac", "-f", "flac", "pipe:1",
        ]),
        Source::Buffer(pcm),
        8,
        MAX_RECORDING_BYTES,
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn damaged_final_flac_frame_cannot_return_a_partial_utterance() {
    let pcm = recording(16000, 1, (0..16_000).map(|i| ((i % 40) - 20) * 300));
    let mut flac = encode_flac(&pcm).await;
    // Flip just one bit of the final checksum. No truncation, bad container
    // header or removed sample could account for the expected rejection.
    *flac.last_mut().unwrap() ^= 1;
    assert_eq!(
        decode(flac.clone().into()).await.unwrap_err().0,
        StatusCode::BAD_REQUEST
    );
    *flac.last_mut().unwrap() ^= 1;
    let samples = decode(flac.into()).await.unwrap();
    assert_eq!(
        samples,
        pcm16(&crate::wave::validate(&pcm).unwrap())
            .unwrap()
            .unwrap()
    );
}

#[tokio::test]
async fn compressed_audio_duration_limit_applies_after_decoding() {
    for (len, accepted) in [(MAX_SAMPLES + 1, false), (MAX_SAMPLES, true)] {
        let pcm = recording(16000, 1, std::iter::repeat_n(4096, len));
        let flac = encode_flac(&pcm).await;
        assert!(flac.len() < pcm.len() / 4);
        let result = decode(flac.into()).await;
        if accepted {
            let samples = result.unwrap();
            assert_eq!(samples.len(), MAX_SAMPLES);
            assert!(samples.iter().all(|x| (*x - 0.125).abs() < 1e-5));
        } else {
            assert_eq!(result.unwrap_err().0, StatusCode::BAD_REQUEST);
        }
    }
}

#[tokio::test]
async fn quiet_or_short_recordings_bypass_busy_decoder_and_cancelled_waiters_never_run() {
    let slots = Arc::new(Semaphore::new(1));
    let decoders = Pool::new([0]);
    let held = decoders.acquire().await;
    let submit = |audio| {
        recognize(
            decoders.clone(),
            slots.clone().try_acquire_owned().unwrap(),
            audio,
            |counter, _, _| {
                *counter += 1;
                if *counter == 1 {
                    Err(unavailable())
                } else {
                    Ok("ok".into())
                }
            },
        )
    };
    for samples in [vec![0.003; 3200], vec![0.9; 3199]] {
        let text = timeout(Duration::from_secs(1), submit(samples))
            .await
            .unwrap()
            .unwrap();
        assert!(text.is_empty());
        assert_eq!(slots.available_permits(), 1);
    }
    let queued = tokio::spawn(submit(vec![0.5; 3200]));
    tokio::task::yield_now().await;
    assert!(!queued.is_finished());
    assert_eq!(slots.available_permits(), 0);
    queued.abort();
    assert!(queued.await.unwrap_err().is_cancelled());
    assert_eq!(slots.available_permits(), 1);
    assert_eq!(held.item, Some(0));
    drop(held);
    let mut threshold = vec![0.0; 3200];
    threshold[3199] = 0.0031;
    assert_eq!(
        submit(threshold).await.unwrap_err().0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(slots.available_permits(), 1);
    assert_eq!(submit(vec![0.5; 3200]).await.unwrap(), "ok");
    assert_eq!(decoders.acquire().await.item, Some(2));
}

#[test]
fn extra_decoder_initialization_failure_keeps_the_first_working_state() {
    let mut init = [Ok(1), Err("no more memory")].into_iter();
    let states = warm_states(TEST_WORKERS, || init.next().unwrap()).unwrap();
    assert_eq!(states, [1]);
    assert!(init.next().is_none());
    let first_fails = warm_states(TEST_WORKERS, || Err::<(), _>("unavailable"));
    assert_eq!(first_fails, Err("unavailable"));
}

#[tokio::test]
async fn pooled_decoders_execute_concurrent_inferences_in_parallel() {
    let slots = Arc::new(Semaphore::new(ASR_SLOTS));
    let (start, mut entered) = tokio::sync::mpsc::unbounded_channel();
    let (release, waits): (Vec<_>, Vec<_>) = (0..TEST_WORKERS)
        .map(|_| std::sync::mpsc::channel::<()>())
        .unzip();
    let decoders = Pool::new(
        waits
            .into_iter()
            .enumerate()
            .map(|(id, wait)| (id, start.clone(), Some(wait))),
    );
    let run = || {
        recognize(
            decoders.clone(),
            slots.clone().try_acquire_owned().unwrap(),
            vec![0.25; 3200],
            |(id, started, gate), _, _| {
                if let Some(wait) = gate.take() {
                    started.send(*id).unwrap();
                    // A blocking barrier here would hang runtime shutdown on a regression.
                    wait.recv_timeout(Duration::from_secs(5)).unwrap();
                }
                Ok(format!("worker-{id}"))
            },
        )
    };
    let requests: Vec<_> = (0..ASR_SLOTS).map(|_| tokio::spawn(run())).collect();
    let mut labels = Vec::new();
    for _ in 0..TEST_WORKERS {
        labels.push(
            timeout(Duration::from_secs(3), entered.recv())
                .await
                .unwrap()
                .unwrap(),
        );
    }
    labels.sort();
    assert_eq!(labels, [0, 1]);
    assert_eq!(decoders.ready.available_permits(), 0);
    let form = multipart(&[("file", b"file"), ("model", ASR.as_bytes())]).await;
    let error = admit_recording(form, slots.clone(), Duration::from_secs(1))
        .await
        .unwrap_err();
    assert_eq!(error.0, StatusCode::TOO_MANY_REQUESTS);
    for gate in release {
        gate.send(()).unwrap();
    }
    for request in requests {
        timeout(Duration::from_secs(3), request)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
    assert_eq!(slots.available_permits(), ASR_SLOTS);
    assert_eq!(decoders.ready.available_permits(), TEST_WORKERS);
}

#[tokio::test]
async fn disconnect_after_dispatch_keeps_capacity_reserved_until_native_work_exits() {
    let slots = Arc::new(Semaphore::new(1));
    let (entered, start) = tokio::sync::oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel();
    let decoders = Pool::new([(Some(entered), wait)]);
    let submit = || {
        recognize(
            decoders.clone(),
            slots.clone().try_acquire_owned().unwrap(),
            vec![0.2; 3200],
            |state, _, _| {
                if let Some(tx) = state.0.take() {
                    tx.send(()).unwrap();
                    state.1.recv_timeout(Duration::from_secs(5)).unwrap();
                }
                Ok("done".into())
            },
        )
    };
    let request = tokio::spawn(submit());
    timeout(Duration::from_secs(3), start)
        .await
        .unwrap()
        .unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    assert_eq!(slots.available_permits(), 0);
    assert_eq!(decoders.ready.available_permits(), 0);
    release.send(()).unwrap();
    let permit = timeout(Duration::from_secs(3), slots.acquire())
        .await
        .unwrap()
        .unwrap();
    drop(permit);
    assert_eq!(submit().await.unwrap(), "done");
    assert_eq!(slots.available_permits(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn output_cap_stops_a_live_producer_and_next_command_can_complete() {
    let err = pipe(&mut Command::new("yes"), Source::Buffer(&[]), 3, 16384)
        .await
        .unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    let data = vec![5; 16384];
    let bytes = pipe(
        &mut Command::new("cat"),
        Source::Buffer(&data),
        3,
        data.len(),
    )
    .await
    .unwrap();
    assert_eq!(bytes, data);
}

#[cfg(unix)]
#[tokio::test]
async fn cancelled_pipeline_terminates_the_child_while_input_is_backpressured() {
    let dir = tempfile::tempdir().unwrap();
    let pid = dir.path().join("child.pid");
    let marker = pid.clone();
    let pending = tokio::spawn(async move {
        let mut command = Command::new("sh");
        command
            .args(["-c", r#"echo $$ > "$1"; exec sleep 30"#, "probe"])
            .arg(marker);
        pipe(&mut command, Source::Buffer(&vec![1; 2_000_000]), 35, 128).await
    });
    let child = timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(s) = std::fs::read_to_string(&pid)
                && let Ok(id) = s.trim().parse::<u32>()
            {
                break id.to_string();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(!pending.is_finished());
    pending.abort();
    assert!(pending.await.unwrap_err().is_cancelled());
    // Signal 0 only probes whether this specific child still exists.
    timeout(Duration::from_secs(3), async {
        while Command::new("kill")
            .args(["-0", &child])
            .stderr(Stdio::null())
            .status()
            .await
            .unwrap()
            .success()
        {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("the dropped audio pipeline must not leave a running child");
}

#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "requires local Whisper base, macOS Tingting and FFmpeg"]
async fn whisper_transcribes_synthesized_order_and_does_not_repeat_it_on_silence() {
    let engine = Providers {
        decoders: Decoder::load_pool(&support::whisper_model(), 1),
        asr_slots: Arc::new(Semaphore::new(1)),
        tts_slots: Arc::new(Semaphore::new(1)),
    };
    use tokio::net::{TcpListener, TcpStream};

    async fn request(
        addr: std::net::SocketAddr,
        path: &str,
        mime: &str,
        body: &[u8],
        expected: u16,
    ) -> Vec<u8> {
        timeout(Duration::from_secs(45), async {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            let headers = format!(
                "POST /v1/audio/{path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: {mime}\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(headers.as_bytes()).await.unwrap();
            stream.write_all(body).await.unwrap();
            let mut response = Vec::new();
            stream.read_to_end(&mut response).await.unwrap();
            let i = response.windows(4).position(|s| s == b"\r\n\r\n").unwrap() + 4;
            let head = String::from_utf8_lossy(&response[..i]);
            assert!(head.starts_with(&format!("HTTP/1.1 {expected} ")), "{head}");
            response.split_off(i)
        })
        .await
        .unwrap()
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = provider_routes(engine.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let speech = json!({
        "model":TTS,
        "input":"您好，请帮我查询一下昨天的订单，看看有没有发货。",
        "voice":"Tingting",
        "response_format":"wav"
    });
    let body = serde_json::to_vec(&speech).unwrap();
    let mut oversized = speech;
    oversized["extra"] = Value::String("x".repeat(65_536));
    request(
        addr,
        "speech",
        "application/json",
        &serde_json::to_vec(&oversized).unwrap(),
        413,
    )
    .await;
    let held = engine.tts_slots.try_acquire().unwrap();
    request(addr, "speech", "application/json", &body, 429).await;
    drop(held);
    let wav = request(addr, "speech", "application/json", &body, 200).await;
    assert!(wav.starts_with(b"RIFF"));
    let model = ("model", ASR.as_bytes());
    for (signal, expected) in [
        (&b"broken"[..], None),
        (&wav[..], Some(true)),
        (&recording(16000, 1, [0; 16000])[..], Some(false)),
    ] {
        let form = multipart_data(&[model, ("file", signal)]);
        let status = if expected.is_some() { 200 } else { 400 };
        let response = request(
            addr,
            "transcriptions",
            "multipart/form-data; boundary=frame",
            &form,
            status,
        )
        .await;
        let body: Value = serde_json::from_slice(&response).unwrap();
        assert_eq!(engine.asr_slots.available_permits(), 1);
        assert_eq!(engine.tts_slots.available_permits(), 1);
        if let Some(speech) = expected {
            let text = body["text"].as_str().unwrap();
            assert!(body["durationMs"].is_number());
            if speech {
                assert!(
                    ["订单", "訂單", "发货", "發貨"]
                        .iter()
                        .any(|word| text.contains(word)),
                    "{text}"
                );
            } else {
                assert!(text.is_empty(), "{text}");
            }
        } else {
            assert!(body["error"]["message"].is_string());
        }
    }
    server.abort();
}

#[test]
fn incomplete_or_oversized_speech_cannot_escape_as_a_successful_wav_or_reach_the_encoder() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("speech.wav");
    let good = recording(24_000, 1, [123; 256]);
    for broken in [
        Vec::new(),
        b"broken".to_vec(),
        recording(24_000, 1, []),
        recording(16_000, 1, [42; 256]),
        good[..good.len() - 2].to_vec(),
    ] {
        std::fs::write(&path, broken).unwrap();
        for wav in [true, false] {
            assert!(read_synthesis(&path, wav).is_err());
        }
    }
    std::fs::write(&path, &good).unwrap();
    let file = File::options().write(true).open(&path).unwrap();
    file.set_len(MAX_WAV_BYTES as u64 + 1).unwrap();
    for wav in [true, false] {
        assert!(read_synthesis(&path, wav).is_err());
    }
    file.set_len(good.len() as u64).unwrap();
    assert_eq!(read_synthesis(&path, true).unwrap(), Some(good));
    assert_eq!(read_synthesis(&path, false).unwrap(), None);
}

#[tokio::test]
async fn contradictory_wave_metadata_is_never_transcribed_as_a_valid_prefix() {
    let original = recording(16000, 1, [1200; 8000]);
    let mut short = original.clone();
    short[40..44].copy_from_slice(&8000u32.to_le_bytes());
    let mut duplicate = original.clone();
    duplicate.extend_from_slice(&original[12..36]);
    let mut two_tracks = original.clone();
    two_tracks.extend_from_slice(&original[36..]);
    let mut no_audio = original[..36].to_vec();
    for invalid in [&mut duplicate, &mut two_tracks, &mut no_audio] {
        let riff_size = (invalid.len() - 8) as u32;
        invalid[4..8].copy_from_slice(&riff_size.to_le_bytes());
    }
    for (case, bytes) in [
        ("short data", short),
        ("duplicate format", duplicate),
        ("extra data", two_tracks),
        ("missing data", no_audio),
    ] {
        assert!(
            matches!(
                decode(bytes.into()).await,
                Err((StatusCode::BAD_REQUEST, _))
            ),
            "{case}"
        );
    }
    assert_eq!(decode(original.into()).await.unwrap().len(), 8000);
}

#[tokio::test]
async fn unavailable_converter_is_a_retryable_service_error_not_a_corrupt_recording() {
    let dir = tempfile::tempdir().unwrap();
    let mut missing = Command::new(dir.path().join("missing-converter"));
    let wav = Bytes::from(recording(48_000, 1, [8192; 4800]));
    let (status, Json(body)) = convert_recording(wav.clone(), &mut missing)
        .await
        .unwrap_err();
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body, json!({"error":{"message":"本机语音服务不可用"}}));
    // Neither the failed executable's path nor a partial result reaches the caller.
    let samples = decode(wav).await.unwrap();
    assert_eq!(samples.len(), 1600);
    assert!(samples.iter().all(|v| (v - 0.25).abs() < 0.0001));
}

#[cfg(unix)]
#[tokio::test]
async fn decoder_error_log_rejects_a_complete_prefix_even_on_successful_exit() {
    let input = Bytes::from(recording(24_000, 1, [500; 240]));
    for script in [
        "cat >/dev/null; printf abcd; printf 'CRC failure' >&2; exit 0",
        "cat >/dev/null; printf abcd; while :; do printf 'failure' >&2; done",
    ] {
        let mut converter = Command::new("sh");
        converter.args(["-c", script]);
        let (status, Json(body)) = timeout(
            Duration::from_secs(3),
            convert_recording(input.clone(), &mut converter),
        )
        .await
        .expect("a full stderr pipe must not block cancellation")
        .unwrap_err();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body, json!({"error":{"message":"音频或请求参数无效"}}));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn successful_converter_must_supply_complete_little_endian_samples() {
    // A subprocess may exit successfully after writing only a prefix. Exercise
    // the real process, pipe and result validation with deterministic output.
    let input = Bytes::from(recording(24_000, 1, [500; 240]));
    let convert = |output: &'static str| {
        let source = input.clone();
        async move {
            let mut process = Command::new("sh");
            process.args([
                "-c",
                r#"cat >/dev/null; printf '%s' "$1""#,
                "audio-test",
                output,
            ]);
            convert_recording(source, &mut process).await
        }
    };
    for partial in ["", "a", "ab", "abc", "abcde", "abcdef", "abcdefg"] {
        let (status, Json(body)) = convert(partial).await.unwrap_err();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body, json!({"error":{"message":"音频或请求参数无效"}}));
    }
    assert_eq!(
        convert("abcdefgh").await.unwrap(),
        [f32::from_le_bytes(*b"abcd"), f32::from_le_bytes(*b"efgh")]
    );
}

#[tokio::test]
async fn neither_empty_nor_overlong_samples_can_bypass_the_inference_boundary_as_silence() {
    let slots = Arc::new(Semaphore::new(1));
    let calls = Pool::new([Vec::new()]);
    let submit = |samples| {
        recognize(
            calls.clone(),
            slots.clone().try_acquire_owned().unwrap(),
            samples,
            |calls, buffer, _| {
                calls.push(buffer.len());
                Ok("accepted".into())
            },
        )
    };
    for invalid in [
        Vec::new(),
        vec![0.0; MAX_SAMPLES + 1],
        vec![0.7; MAX_SAMPLES + 1],
    ] {
        assert_eq!(
            submit(invalid).await.unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
        assert!(calls.acquire().await.item.as_ref().unwrap().is_empty());
        assert_eq!(slots.available_permits(), 1);
    }
    let mut boundary = vec![0.0; MAX_SAMPLES];
    boundary[MAX_SAMPLES - 1] = 0.7;
    assert_eq!(submit(boundary).await.unwrap(), "accepted");
    assert_eq!(
        calls.acquire().await.item.as_deref(),
        Some(&[MAX_SAMPLES][..])
    );
    assert_eq!(slots.available_permits(), 1);
}

#[test]
fn output_size_changes_between_stat_and_read_cannot_return_a_partial_or_appended_wav() {
    // An extra RIFF chunk allows deterministic shortening after metadata() while
    // leaving the audio samples and their declared length completely intact.
    let mut complete = recording(24000, 1, [7; 200]);
    complete.extend_from_slice(b"JUNK\x04\x00\x00\x00abcd");
    let extent = (complete.len() - 8) as u32;
    complete[4..8].copy_from_slice(&extent.to_le_bytes());
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("speech.wav");
    for delta in [-1, 1] {
        std::fs::write(&path, &complete).unwrap();
        let source = File::open(&path).unwrap();
        let advertised = source.metadata().unwrap().len();
        let writer = File::options().write(true).open(&path).unwrap();
        writer
            .set_len(advertised.checked_add_signed(delta).unwrap())
            .unwrap();
        let error = checked_waveform(source, advertised, true).unwrap_err();
        assert_eq!(error.to_string(), "inconsistent synthesis length");
    }
    std::fs::write(&path, &complete).unwrap();
    assert_eq!(read_synthesis(&path, true).unwrap(), Some(complete));
}

#[cfg(unix)]
#[tokio::test]
async fn encoder_success_with_empty_stdout_returns_503_and_releases_the_synthesis_slot() {
    let dir = tempfile::tempdir().unwrap();
    let output = dir.path().join("speech.wav");
    let source = recording(24_000, 1, (0..12_000).map(|n| ((n % 60) - 30) * 200));
    std::fs::write(&output, &source).unwrap();
    let slots = Arc::new(Semaphore::new(1));
    let permit = || slots.clone().try_acquire_owned().unwrap();
    let (status, Json(error)) =
        render_speech(output.clone(), false, &mut Command::new("true"), permit())
            .await
            .unwrap_err();
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(error, json!({"error":{"message":"本机语音服务不可用"}}));
    assert_eq!(slots.available_permits(), 1);

    // Retry the very same waveform through the real encoder and decoder.
    let reply = render_speech(output, false, &mut Command::new("ffmpeg"), permit())
        .await
        .unwrap();
    assert_eq!(reply.headers()[header::CONTENT_TYPE], "audio/mpeg");
    assert_eq!(reply.headers()[header::CACHE_CONTROL], "no-store");
    let audio = axum::body::to_bytes(reply.into_body(), MAX_MP3_BYTES)
        .await
        .unwrap();
    let decoded = decode(audio).await.unwrap();
    assert!((8000..10_000).contains(&decoded.len()));
    assert!(decoded.iter().any(|x| x.abs() > 0.1));
    assert_eq!(slots.available_permits(), 1);
}
