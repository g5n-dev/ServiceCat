//! Offline acoustic measurements. No transcript, model or realtime decoder
//! lock is required. A channel role is supplied by the caller, never guessed.
use std::{
    fs::File,
    future::poll_fn,
    io::{Seek, Write},
    pin::Pin,
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use axum::{
    Json, Router,
    body::{Body, Bytes, HttpBody},
    extract::{DefaultBodyLimit, FromRequest, Query, Request, State},
    http::{StatusCode, header},
    routing::post,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    io::AsyncReadExt,
    process::Command,
    sync::{OwnedSemaphorePermit, Semaphore},
    task::spawn_blocking,
    time::timeout,
};

const MAX_INPUT: usize = 10 * 1024 * 1024;
const MAX_SECONDS: usize = 300;
const WINDOW_MS: usize = 20;
const WINDOWS_PER_SECOND: usize = 1000 / WINDOW_MS;
const ONSET: usize = 60 / WINDOW_MS;
const JOIN_PAUSE: usize = 120 / WINDOW_MS;
const ACTIVITY_POWER: f64 = 0.0001; // -40 dBFS
const SLOTS: usize = 2;
static DRAINS: Semaphore = Semaphore::const_new(8);
const UPLOAD_DEADLINE: Duration = Duration::from_secs(10);
const DECODE_DEADLINE: Duration = Duration::from_secs(15);

type Failure = (StatusCode, Json<Value>);
type Result<T> = std::result::Result<T, Failure>;
fn failure(status: StatusCode, message: &str) -> Failure {
    (status, Json(json!({"error":{"message":message}})))
}
fn invalid() -> Failure {
    failure(
        StatusCode::BAD_REQUEST,
        "音频格式无效，请上传单声道或双声道录音",
    )
}
fn too_long() -> Failure {
    failure(StatusCode::PAYLOAD_TOO_LARGE, "录音时长不能超过 300 秒")
}
fn unavailable() -> Failure {
    failure(StatusCode::SERVICE_UNAVAILABLE, "本机录音解码服务不可用")
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Channels {
    #[default]
    Mixed,
    UserLeft,
    UserRight,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    #[serde(default)]
    channels: Channels,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Analysis {
    duration_ms: usize,
    rms_dbfs: f64,
    peak_dbfs: f64,
    clipping_pct: f64,
    silence_pct: f64,
    segments: usize,
    channels: Channels,
    #[serde(skip_serializing_if = "Option::is_none")]
    gaps_ms: Option<Vec<i32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    overlap_ms: Option<usize>,
}

pub fn routes() -> Router {
    Router::new()
        .route("/v1/audio/analyze", post(analyze_request))
        .layer(DefaultBodyLimit::max(MAX_INPUT))
        .with_state(Arc::new(Semaphore::new(SLOTS)))
}

// Dropping a body in flight can hide the 400 or 429 with a TCP reset.
// Use the same bounded discard budget for invalid queries and busy workers.
async fn discard_rejected(body: Body, budget: &Semaphore) {
    if let Ok(_permit) = budget.try_acquire() {
        let _ = timeout(Duration::from_secs(1), discard(body)).await;
    }
}
async fn analyze_request(state: State<Arc<Semaphore>>, req: Request) -> Result<Json<Analysis>> {
    let Ok(query) = Query::<Params>::try_from_uri(req.uri()) else {
        discard_rejected(req.into_body(), &DRAINS).await;
        return Err(failure(StatusCode::BAD_REQUEST, "录音声道参数无效"));
    };
    analyze(state, query, req).await
}

async fn discard(mut body: Body) {
    let mut left = MAX_INPUT;
    while let Some(Ok(frame)) = poll_fn(|cx| Pin::new(&mut body).poll_frame(cx)).await {
        if let Some(bytes) = frame.data_ref() {
            if bytes.len() > left {
                break;
            }
            left -= bytes.len();
        }
    }
}

async fn analyze(
    State(slots): State<Arc<Semaphore>>,
    Query(params): Query<Params>,
    req: Request,
) -> Result<Json<Analysis>> {
    let Ok(slot) = slots.try_acquire_owned() else {
        discard_rejected(req.into_body(), &DRAINS).await;
        return Err(failure(
            StatusCode::TOO_MANY_REQUESTS,
            "录音分析繁忙，请稍后重试",
        ));
    };
    if req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|s| s.to_ascii_lowercase().starts_with("multipart/"))
    {
        drop(slot);
        discard_rejected(req.into_body(), &DRAINS).await;
        return Err(invalid());
    }
    let oversized = || failure(StatusCode::PAYLOAD_TOO_LARGE, "录音文件不能超过 10 MiB");
    if req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<usize>().ok())
        .is_some_and(|n| n > MAX_INPUT)
    {
        return Err(oversized());
    }
    let bytes = timeout(UPLOAD_DEADLINE, Bytes::from_request(req, &()))
        .await
        .map_err(|_| failure(StatusCode::REQUEST_TIMEOUT, "接收录音超时"))?
        .map_err(|e| {
            if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
                oversized()
            } else {
                invalid()
            }
        })?;
    if bytes.is_empty() {
        return Err(invalid());
    }
    // Keep native PCM at the original resolution so resampling cannot hide
    // short peaks. Only compressed media needs an external process.
    let (pcm, slot) = if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE") {
        (bytes, slot)
    } else {
        timeout(DECODE_DEADLINE, decode(bytes, slot))
            .await
            .map_err(|_| failure(StatusCode::REQUEST_TIMEOUT, "录音解码超时"))??
    };
    spawn_blocking(move || {
        let _slot = slot;
        measure(&pcm, params.channels).map(Json)
    })
    .await
    .map_err(|_| unavailable())?
}

// A seekable anonymous file handles MP4 files whose index is at the end.
// No user-provided path or URL is passed to FFmpeg. Its input accepts only
// the inherited descriptor and a finite list of media container formats.
async fn decode(bytes: Bytes, slot: OwnedSemaphorePermit) -> Result<(Bytes, OwnedSemaphorePermit)> {
    let (file, slot) = spawn_blocking(move || {
        let mut file = tempfile::tempfile()?;
        file.write_all(&bytes)?;
        file.rewind()?;
        Ok::<(File, _), std::io::Error>((file, slot))
    })
    .await
    .map_err(|_| unavailable())?
    .map_err(|_| unavailable())?;
    let mut child = Command::new("ffmpeg")
        .env_remove("FFREPORT")
        .args([
            "-nostdin",
            "-v",
            "error",
            "-xerror",
            // -xerror alone does not make the FLAC decoder validate CRCs.
            "-err_detect",
            "crccheck+explode",
            "-threads",
            "1",
            "-filter_threads",
            "1",
            "-max_alloc",
            "33554432",
            "-protocol_whitelist",
            "fd",
            "-format_whitelist",
            "aac,mp3,ogg,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,aiff,amr,caf",
            "-i",
            "fd:",
            "-map",
            "0:a:0",
            "-map_metadata",
            "-1",
            "-vn",
            "-sn",
            "-dn",
            "-bitexact",
            "-t",
            "300.02",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            "-f",
            "wav",
            "pipe:1",
        ])
        .stdin(Stdio::from(file))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| unavailable())?;
    // Limit bytes independently of advertised duration or channel count.
    // The extra 20 ms above the duration limit lets us reject, not truncate.
    const MAX_PCM: usize = 44 + MAX_SECONDS * 16000 * 2 * 2;
    let mut pcm = Vec::new();
    let stdout = child.stdout.take().ok_or_else(unavailable)?;
    let errors = child.stderr.take().ok_or_else(unavailable)?;
    tokio::try_join!(
        async {
            stdout
                .take((MAX_PCM + 1) as u64)
                .read_to_end(&mut pcm)
                .await
                .map_err(|_| invalid())?;
            if pcm.len() > MAX_PCM {
                return Err(too_long());
            }
            Ok(())
        },
        async {
            crate::ffmpeg::check_decode(errors)
                .await
                .map_err(|_| invalid())
        },
    )?;
    if !child.wait().await.map_err(|_| unavailable())?.success()
        || pcm.len() <= 44
        || pcm.get(36..40) != Some(b"data")
    {
        return Err(invalid());
    }
    // Non-seekable WAV output uses placeholder RIFF/data lengths. The
    // bitexact PCM16 muxer emits a standard 44-byte header for 1-2 tracks.
    let size = pcm.len() as u32;
    pcm[4..8].copy_from_slice(&(size - 8).to_le_bytes());
    pcm[40..44].copy_from_slice(&(size - 44).to_le_bytes());
    Ok((Bytes::from(pcm), slot))
}

fn measure(bytes: &[u8], channels: Channels) -> Result<Analysis> {
    let wave = crate::wave::validate(bytes).map_err(|_| invalid())?;
    let reader = wave.reader().map_err(|_| invalid())?;
    let spec = reader.spec();
    let rate = usize::try_from(spec.sample_rate).map_err(|_| invalid())?;
    let tracks = usize::from(spec.channels);
    if !(1..=2).contains(&tracks) || !(1000..=384000).contains(&rate) {
        return Err(invalid());
    }
    if channels != Channels::Mixed && tracks != 2 {
        return Err(failure(
            StatusCode::BAD_REQUEST,
            "指定用户声道需要双声道录音",
        ));
    }
    let len = reader.duration() as usize;
    // The wire protocol reports integer milliseconds. A sub-millisecond
    // recording that rounds to zero is not a valid measurement.
    if len * 2000 < rate {
        return Err(invalid());
    }
    if len > rate * MAX_SECONDS {
        return Err(too_long());
    }
    if let Some(pcm) = wave.packed_pcm16(&reader) {
        let samples = pcm.map(|n| Some(f64::from(n) / 32768.0));
        return scan(samples, len, rate, tracks, channels, 0.999);
    }
    match (spec.sample_format, spec.bits_per_sample) {
        (hound::SampleFormat::Int, bits @ (8 | 16 | 24 | 32)) => {
            let scale = (1_u64 << (bits - 1)) as f64;
            let samples = reader
                .into_samples::<i32>()
                .map(|s| s.ok().map(|n| f64::from(n) / scale));
            scan(
                samples,
                len,
                rate,
                tracks,
                channels,
                0.999_f64.min(1.0 - 1.0 / scale),
            )
        }
        (hound::SampleFormat::Float, 32) => {
            let samples = reader
                .into_samples::<f32>()
                .map(|s| s.ok().filter(|n| n.is_finite()).map(f64::from));
            scan(samples, len, rate, tracks, channels, 0.999)
        }
        _ => Err(invalid()),
    }
}

fn scan(
    mut samples: impl Iterator<Item = Option<f64>>,
    len: usize,
    rate: usize,
    tracks: usize,
    channels: Channels,
    clip: f64,
) -> Result<Analysis> {
    let mut activity = Vec::with_capacity((len * WINDOWS_PER_SECOND).div_ceil(rate));
    let mut energy = 0.0;
    let mut peak = 0.0_f64;
    let mut clipped = 0;
    let mut silent = 0;
    let mut overlap = 0;
    let mut start = 0;
    while start < len {
        // Compute absolute boundaries to avoid drift at 11.025 / 22.05 kHz.
        let end = ((activity.len() + 1) * rate / WINDOWS_PER_SECOND).min(len);
        let mut powers = [0.0; 2];
        for _ in start..end {
            for power in &mut powers[..tracks] {
                let v = samples.next().flatten().ok_or_else(invalid)?;
                *power += v * v;
                peak = peak.max(v.abs());
                clipped += usize::from(v.abs() >= clip);
            }
        }
        let count = end - start;
        let threshold = ACTIVITY_POWER * count as f64;
        let mask = u8::from(powers[0] >= threshold) | (u8::from(powers[1] >= threshold) << 1);
        if mask == 0 {
            silent += count;
        }
        if mask == 3 {
            overlap += count;
        }
        activity.push(mask);
        energy += powers[0] + powers[1];
        start = end;
    }
    let count = (len * tracks) as f64;
    let db = |v: f64| (20.0 * v.log10()).max(-100.0);
    let ms = |n: usize| (n * 1000 + rate / 2) / rate;
    let activity = Activity {
        complete: activity.len() - usize::from(len < activity.len() * rate / WINDOWS_PER_SECOND),
        duration_ms: ms(len),
        windows: &activity,
    };
    let gaps_ms = match channels {
        Channels::Mixed => None,
        Channels::UserLeft => Some(activity.gaps(1, 2)),
        Channels::UserRight => Some(activity.gaps(2, 1)),
    };
    Ok(Analysis {
        duration_ms: ms(len),
        rms_dbfs: db((energy / count).sqrt()),
        peak_dbfs: db(peak),
        clipping_pct: 100.0 * clipped as f64 / count,
        silence_pct: 100.0 * silent as f64 / len as f64,
        segments: activity.spans(3).len(),
        channels,
        overlap_ms: gaps_ms.as_ref().map(|_| ms(overlap)),
        gaps_ms,
    })
}

struct Activity<'a> {
    windows: &'a [u8],
    complete: usize,
    duration_ms: usize,
}

impl<'a> Activity<'a> {
    #[cfg(test)]
    fn full(windows: &'a [u8]) -> Self {
        Self {
            windows,
            complete: windows.len(),
            duration_ms: windows.len() * WINDOW_MS,
        }
    }

    // Bridge a brief silence or click, but never bridge an actual response
    // on the other track. A response can straddle either end of the pause.
    fn can_join(&self, mask: u8, end: usize, next: usize) -> bool {
        if next - end > JOIN_PAUSE {
            return false;
        }
        let other = 3 ^ mask;
        let from = end.saturating_sub(ONSET - 1);
        let to = (next + ONSET - 1).min(self.complete);
        other == 0
            || !self.windows[from..to]
                .windows(ONSET)
                .any(|run| run.iter().all(|bits| bits & other != 0))
    }

    fn spans(&self, mask: u8) -> Vec<(usize, usize)> {
        let mut result: Vec<(usize, usize)> = Vec::new();
        let mut i = 0;
        while i < self.windows.len() {
            if self.windows[i] & mask == 0 {
                i += 1;
                continue;
            }
            let start = i;
            while i < self.windows.len() && self.windows[i] & mask != 0 {
                i += 1;
            }
            // A partial tail contributes energy and may extend an established
            // turn, but it cannot qualify as the third full onset window.
            if i.min(self.complete) < start + ONSET {
                continue;
            }
            if let Some(last) = result.last_mut()
                && self.can_join(mask, last.1, start)
            {
                last.1 = i;
            } else {
                result.push((start, i));
            }
        }
        result
    }

    fn gaps(&self, user: u8, agent: u8) -> Vec<i32> {
        let time = |i: usize| (i * WINDOW_MS).min(self.duration_ms) as i32;
        let mut users = self.spans(user).into_iter().peekable();
        let mut gaps = Vec::new();
        for (start, _) in self.spans(agent) {
            let mut end = None;
            while users.peek().is_some_and(|(onset, _)| *onset < start) {
                end = users.next().map(|(_, stop)| stop);
            }
            if let Some(stop) = end {
                gaps.push(time(start) - time(stop));
            }
        }
        gaps
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use tokio::{
        io::AsyncWriteExt,
        net::{TcpListener, TcpStream},
    };

    pub(super) fn wav(
        rate: u32,
        tracks: u16,
        ms: usize,
        sample: impl Fn(usize, usize) -> i16,
    ) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut writer = hound::WavWriter::new(
            Cursor::new(&mut bytes),
            hound::WavSpec {
                sample_rate: rate,
                channels: tracks,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for i in 0..ms * rate as usize / 1000 {
            for t in 0..tracks {
                writer
                    .write_sample(sample(i * 1000 / rate as usize, t as usize))
                    .unwrap();
            }
        }
        writer.finalize().unwrap();
        bytes
    }

    pub(super) fn conversation() -> Vec<u8> {
        wav(16000, 2, 2000, |ms, track| match (track, ms) {
            (0, 100..500 | 1000..1500) => 12000,
            (1, 700..900 | 1400..1800) => -12000,
            _ => 0,
        })
    }

    #[test]
    fn silence_peak_and_clipping_use_the_actual_sample_count() {
        let silent = measure(&wav(11025, 1, 1000, |_, _| 0), Channels::Mixed).unwrap();
        assert_eq!(silent.duration_ms, 1000);
        assert_eq!(silent.rms_dbfs, -100.0);
        assert_eq!(silent.peak_dbfs, -100.0);
        assert_eq!(silent.segments, 0);
        assert_eq!(silent.silence_pct, 100.);
        let burst = measure(
            &wav(8000, 1, 400, |ms, _| match ms {
                0..100 => i16::MIN,
                100..200 => i16::MAX,
                _ => 0,
            }),
            Channels::Mixed,
        )
        .unwrap();
        assert_eq!(burst.silence_pct, 50.);
        assert_eq!(burst.clipping_pct, 50.);
        assert_eq!(burst.peak_dbfs, 0.);
        assert!((burst.rms_dbfs + 3.0104).abs() < 0.001);
        assert_eq!(burst.segments, 1);
        let partial = measure(
            &wav(8000, 1, 205, |ms, _| if ms < 200 { 1000 } else { 0 }),
            Channels::Mixed,
        )
        .unwrap();
        assert!((partial.silence_pct - 500. / 205.).abs() < 0.0001);
    }

    #[test]
    fn assigned_tracks_preserve_negative_gaps_and_never_pair_mixed_audio() {
        let audio = conversation();
        let left = measure(&audio, Channels::UserLeft).unwrap();
        assert_eq!(left.gaps_ms.unwrap(), vec![200, -100]);
        assert_eq!(left.overlap_ms, Some(100));
        assert_eq!(left.silence_pct, 30.);
        let reversed = measure(&audio, Channels::UserRight).unwrap();
        assert_eq!(reversed.gaps_ms.unwrap(), vec![100]);
        assert_eq!(reversed.overlap_ms, Some(100));
        let mixed = serde_json::to_value(measure(&audio, Channels::Mixed).unwrap()).unwrap();
        assert_eq!(mixed["segments"], 2);
        assert_eq!(mixed["channels"], "mixed");
        assert!(mixed.get("gapsMs").is_none() && mixed.get("overlapMs").is_none());
        let mono = wav(16000, 1, 1000, |_, _| 0);
        assert!(measure(&mono, Channels::UserRight).is_err());
        let empty = measure(&wav(16000, 2, 200, |_, _| 0), Channels::UserLeft).unwrap();
        assert_eq!(empty.gaps_ms, Some(vec![]));
        assert_eq!(empty.overlap_ms, Some(0));
    }

    #[test]
    fn clicks_do_not_start_turns_and_short_pauses_are_merged() {
        let activity = [
            2, 0, 0, 1, 1, 1, 0, 0, 1, 1, 1, 0, 2, 2, 2, 0, 0, 0, 0, 0, 0, 0, 2, 2, 2,
        ];
        let activity = Activity::full(&activity);
        assert_eq!(activity.spans(1), vec![(3, 11)]);
        assert_eq!(activity.gaps(1, 2), vec![20]);
    }

    #[test]
    fn reject_corrupt_audio_and_duration_above_limit() {
        assert!(measure(b"invalid", Channels::Mixed).is_err());
        let mut pcm = conversation();
        pcm.truncate(pcm.len() - 2);
        assert!(measure(&pcm, Channels::Mixed).is_err());
        let over = wav(8000, 1, 300001, |_, _| 0);
        assert!(matches!(
            measure(&over, Channels::Mixed),
            Err((StatusCode::PAYLOAD_TOO_LARGE, _))
        ));
    }

    #[tokio::test]
    async fn admission_is_bounded_before_body_read_and_releases_on_error() {
        let slots = Arc::new(Semaphore::new(1));
        let permit = slots.clone().acquire_owned().await.unwrap();
        let oversized = || {
            Request::builder()
                .header(header::CONTENT_LENGTH, MAX_INPUT + 1)
                .body(Body::empty())
                .unwrap()
        };
        let call = |req| {
            analyze(
                State(slots.clone()),
                Query(Params {
                    channels: Channels::Mixed,
                }),
                req,
            )
        };
        assert!(matches!(
            call(oversized()).await,
            Err((StatusCode::TOO_MANY_REQUESTS, _))
        ));
        drop(permit);
        assert!(matches!(
            call(oversized()).await,
            Err((StatusCode::PAYLOAD_TOO_LARGE, _))
        ));
        let req = Request::new(Body::from(conversation()));
        assert_eq!(call(req).await.unwrap().0.duration_ms, 2000);
        assert_eq!(slots.available_permits(), 1);
    }

    #[tokio::test]
    async fn saturated_endpoint_preserves_429_during_large_uploads() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v1/audio/analyze", post(analyze))
            .with_state(Arc::new(Semaphore::new(0)));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut socket = TcpStream::connect(addr).await.unwrap();
        let mut response = String::new();
        timeout(Duration::from_secs(3), async {
            let request = format!(
                "POST /v1/audio/analyze HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: 4194304\r\n\r\n"
            );
            socket.write_all(request.as_bytes()).await.unwrap();
            for _ in 0..256 {
                socket.write_all(&[0; 16384]).await.unwrap();
            }
            socket.read_to_string(&mut response).await.unwrap();
        })
        .await
        .unwrap();
        server.abort();
        assert!(response.starts_with("HTTP/1.1 429"));
        assert!(response.contains("录音分析繁忙"));
    }

    #[tokio::test]
    async fn raw_http_body_works_without_speech_models() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, routes()).await.unwrap() });
        let mut socket = TcpStream::connect(addr).await.unwrap();
        let audio = conversation();
        let request = format!(
            "POST /v1/audio/analyze?channels=user-left HTTP/1.1\r\nHost: {addr}\r\nContent-Type: audio/wav\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
            audio.len()
        );
        socket.write_all(request.as_bytes()).await.unwrap();
        socket.write_all(&audio).await.unwrap();
        let mut response = String::new();
        timeout(Duration::from_secs(2), socket.read_to_string(&mut response))
            .await
            .unwrap()
            .unwrap();
        server.abort();
        assert!(response.starts_with("HTTP/1.1 200"));
        let body: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["channels"], "user-left");
        assert_eq!(body["durationMs"], 2000);
        assert_eq!(body["gapsMs"], json!([200, -100]));
        assert_eq!(body["overlapMs"], 100);
    }

    #[tokio::test]
    async fn compressed_audio_preserves_track_count_and_refuses_playlists() {
        let data = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=16000:cl=stereo",
                "-t",
                "0.52",
                "-f",
                "flac",
                "pipe:1",
            ])
            .output()
            .await
            .unwrap();
        assert!(data.status.success());
        let slots = Arc::new(Semaphore::new(1));
        let permit = slots.clone().acquire_owned().await.unwrap();
        let (pcm, permit) = decode(Bytes::from(data.stdout), permit).await.unwrap();
        let audio = measure(&pcm, Channels::UserRight).unwrap();
        assert_eq!(audio.duration_ms, 520);
        assert_eq!(audio.silence_pct, 100.);
        let playlist = Bytes::from_static(
            b"#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile:///nonexistent/test.aac\n",
        );
        assert!(decode(playlist, permit).await.is_err());
        assert_eq!(slots.available_permits(), 1);
    }
}

#[cfg(test)]
mod boundary_tests;

#[cfg(test)]
mod handoff_tests;

#[cfg(test)]
mod recording_tests;
