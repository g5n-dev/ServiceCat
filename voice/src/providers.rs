//! Local speech providers. One warm whisper.cpp weight context is shared
//! across a pool of decoder states so concurrent utterances transcribe in parallel.
mod cancellation;
use cancellation::CancelOnDrop;
use std::{
    fs::File,
    io::{self, Read, Seek, Write},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Multipart, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::{OwnedSemaphorePermit, Semaphore},
    task::spawn_blocking,
    time::timeout,
};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
};

const ASR: &str = "whisper-base";
const TTS: &str = "macos-say";
const ASR_SLOTS: usize = 4;
const DEFAULT_ASR_WORKERS: usize = 2;
const MAX_SAMPLES: usize = 16_000 * 60;
const MAX_RECORDING_BYTES: usize = 10 * 1024 * 1024;
const MAX_FORM_BYTES: usize = MAX_RECORDING_BYTES + 1024 * 1024;
const MAX_WAV_BYTES: usize = 64 * 1024 * 1024;
const MAX_MP3_BYTES: usize = 16 * 1024 * 1024;
type Failure = (StatusCode, Json<Value>);
type Result<T> = std::result::Result<T, Failure>;

fn failure(status: StatusCode, message: &str) -> Failure {
    (status, Json(json!({"error": {"message":message}})))
}

fn invalid() -> Failure {
    failure(StatusCode::BAD_REQUEST, "音频或请求参数无效")
}

fn busy() -> Failure {
    failure(StatusCode::TOO_MANY_REQUESTS, "本机语音任务队列已满")
}

fn unavailable() -> Failure {
    failure(StatusCode::SERVICE_UNAVAILABLE, "本机语音服务不可用")
}

struct Pool<D> {
    idle: std::sync::Mutex<Vec<D>>,
    ready: Arc<Semaphore>,
}

struct Lease<D> {
    pool: Arc<Pool<D>>,
    item: Option<D>,
    // Drop releases this only after the state has been put back in idle.
    _permit: OwnedSemaphorePermit,
}

impl<D> Pool<D> {
    fn new(items: impl IntoIterator<Item = D>) -> Arc<Self> {
        let idle: Vec<D> = items.into_iter().collect();
        assert!(!idle.is_empty(), "decoder pool cannot be empty");
        let ready = Arc::new(Semaphore::new(idle.len()));
        Arc::new(Self {
            idle: std::sync::Mutex::new(idle),
            ready,
        })
    }

    async fn acquire(self: &Arc<Self>) -> Lease<D> {
        let permit = self.ready.clone().acquire_owned().await.expect("open pool");
        let item = self
            .idle
            .lock()
            .unwrap()
            .pop()
            .expect("one decoder per permit");
        Lease {
            pool: Arc::clone(self),
            item: Some(item),
            _permit: permit,
        }
    }
}

impl<D> Drop for Lease<D> {
    fn drop(&mut self) {
        if let Some(item) = self.item.take() {
            self.pool.idle.lock().unwrap().push(item);
        }
    }
}

struct Decoder {
    state: WhisperState,
    params: FullParams<'static, 'static>,
}

// The first state is required. If the backend lacks memory for another
// scratch buffer, keep serving with the states that initialized successfully.
fn warm_states<T, E: std::fmt::Display>(
    workers: usize,
    mut init: impl FnMut() -> std::result::Result<T, E>,
) -> std::result::Result<Vec<T>, E> {
    let mut states = vec![init()?];
    for _ in 1..workers {
        match init() {
            Ok(state) => states.push(state),
            Err(error) => {
                eprintln!(
                    "Whisper 额外解码器不可用，使用 {} 路解码 ({error})",
                    states.len()
                );
                break;
            }
        }
    }
    Ok(states)
}

impl Decoder {
    fn load_pool(path: &str, workers: usize) -> Arc<Pool<Self>> {
        let mut settings = WhisperContextParameters::default();
        settings.use_gpu(cfg!(feature = "metal"));
        let context = WhisperContext::new_with_params(path, settings)
            .unwrap_or_else(|e| panic!("无法加载 Whisper 权重 {path}，请检查文件路径及格式 ({e})"));
        let states =
            warm_states(workers, || context.create_state()).expect("无法初始化 Whisper 解码器");
        let threads = std::thread::available_parallelism()
            .map_or(2, |n| (n.get() / states.len()).clamp(1, 4)) as i32;
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        params.set_n_threads(threads);
        params.set_language(Some("zh"));
        params.set_initial_prompt("以下是简体中文的客户服务对话。");
        params.set_no_context(true);
        params.set_no_timestamps(true);
        params.set_temperature(0.0);
        params.set_temperature_inc(0.0);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        params.set_print_special(false);
        Pool::new(states.into_iter().map(|state| Self {
            state,
            params: params.clone(),
        }))
    }

    fn transcribe(&mut self, samples: &[f32], cancelled: &AtomicBool) -> Result<String> {
        cancellation::decode(&mut self.state, self.params.clone(), samples, cancelled)?;
        let mut text = String::new();
        for segment in self.state.as_iter() {
            text.push_str(&segment.to_string());
        }
        Ok(text.trim().to_owned())
    }
}

#[derive(Clone)]
struct Providers {
    decoders: Arc<Pool<Decoder>>,
    asr_slots: Arc<Semaphore>,
    tts_slots: Arc<Semaphore>,
}

// Parse once at startup. An invalid value (including non-UTF-8) must not
// expand capacity or silently select a different memory budget.
fn asr_workers(value: Option<&std::ffi::OsStr>) -> std::result::Result<usize, &'static str> {
    match value {
        None => Ok(DEFAULT_ASR_WORKERS),
        Some(value) if value == "1" => Ok(1),
        Some(value) if value == "2" => Ok(2),
        _ => Err("SERVICECAT_ASR_WORKERS 仅允许 1 或 2"),
    }
}

pub fn routes(model: &str) -> Router {
    let workers = asr_workers(std::env::var_os("SERVICECAT_ASR_WORKERS").as_deref())
        .unwrap_or_else(|message| panic!("{message}"));
    let state = Providers {
        decoders: Decoder::load_pool(model, workers),
        asr_slots: Arc::new(Semaphore::new(ASR_SLOTS)),
        tts_slots: Arc::new(Semaphore::new(2)),
    };
    provider_routes(state)
}

fn provider_routes(state: Providers) -> Router {
    Router::new()
        .route(
            "/v1/models",
            get(|| async { Json(json!({ "data": [{ "id": ASR }, { "id": TTS }] })) }),
        )
        .route("/v1/audio/transcriptions", post(transcription))
        .route(
            "/v1/audio/speech",
            post(speech).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .layer(DefaultBodyLimit::max(MAX_FORM_BYTES))
        .with_state(state)
}

// Handle native frames and the common test WAV without launching a converter.
fn pcm16(wave: &crate::wave::Wave<'_>) -> Result<Option<Vec<f32>>> {
    let Ok(reader) = wave.reader() else {
        // Other valid WAV codecs may still be supported by the converter.
        return Ok(None);
    };
    let spec = reader.spec();
    if spec.channels != 1 || spec.sample_rate != 16_000 {
        return Ok(None);
    }
    let Some(pcm) = wave.packed_pcm16(&reader) else {
        return Ok(None);
    };
    if !(1..=MAX_SAMPLES).contains(&pcm.len()) {
        return Err(invalid());
    }
    // The validated data chunk is exact-sized and excludes RIFF padding.
    // Decode directly into the final allocation without per-sample I/O.
    let samples = pcm.map(|n| f32::from(n) / 32768.0).collect();
    Ok(Some(samples))
}

enum Source<'a> {
    Buffer(&'a [u8]),
    Seekable(File),
}

// Drain output in parallel with stdin and reject overflow before waiting for
// the producer. A failed or cancelled stage drops and terminates its child.
async fn pipe(
    command: &mut Command,
    input: Source<'_>,
    max_seconds: u64,
    limit: usize,
) -> io::Result<Vec<u8>> {
    pipe_output(command.stderr(Stdio::null()), input, max_seconds, limit).await
}

async fn pipe_output(
    command: &mut Command,
    input: Source<'_>,
    max_seconds: u64,
    limit: usize,
) -> io::Result<Vec<u8>> {
    timeout(Duration::from_secs(max_seconds), async {
        let (stdin, bytes) = match input {
            Source::Buffer(data) => (Stdio::piped(), Some(data)),
            Source::Seekable(file) => (Stdio::from(file), None),
        };
        let mut child = command
            .kill_on_drop(true)
            .stdin(stdin)
            .stdout(Stdio::piped())
            .spawn()?;
        let stdin = child.stdin.take();
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("missing stdout"))?;
        let errors = child.stderr.take();
        let (_, data, _, status) = tokio::try_join!(
            async move {
                if let Some(input) = bytes {
                    let mut writer = stdin.ok_or_else(|| io::Error::other("missing stdin"))?;
                    writer.write_all(input).await?;
                }
                Ok(())
            },
            async move {
                let mut data = Vec::new();
                stdout.take(limit as u64 + 1).read_to_end(&mut data).await?;
                if data.len() > limit {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "audio output limit exceeded",
                    ));
                }
                Ok(data)
            },
            async move {
                if let Some(errors) = errors {
                    crate::ffmpeg::check_decode(errors).await?;
                }
                Ok(())
            },
            child.wait()
        )?;
        if !status.success() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "audio processing failed",
            ));
        }
        Ok(data)
    })
    .await?
}

async fn decode(bytes: Bytes) -> Result<Vec<f32>> {
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE") {
        // Reject inconsistent headers before either the native fast path or
        // the converter can accept only the prefix of a recording.
        let wave = crate::wave::validate(&bytes).map_err(|_| invalid())?;
        if let Some(samples) = pcm16(&wave)? {
            return Ok(samples);
        }
    }
    convert_recording(bytes, &mut Command::new("ffmpeg")).await
}

async fn convert_recording(bytes: Bytes, converter: &mut Command) -> Result<Vec<f32>> {
    // M4A/MP4 commonly stores the seek table *after* the audio. A pipe cannot
    // seek back to those frames. Use only an anonymous inherited file descriptor.
    let file = if matches!(bytes.get(4..8), Some(b"ftyp" | b"moov" | b"mdat" | b"wide")) {
        let audio = bytes.clone();
        Some(
            spawn_blocking(move || {
                let mut file = tempfile::tempfile()?;
                file.write_all(&audio)?;
                file.rewind()?;
                Ok::<_, io::Error>(file)
            })
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())?,
        )
    } else {
        None
    };
    let (source, protocol, url) = match file {
        Some(file) => (Source::Seekable(file), "fd", "fd:"),
        None => (Source::Buffer(&bytes), "pipe", "pipe:0"),
    };
    let data = pipe_output(
        converter
            .stderr(Stdio::piped())
            .env_remove("FFREPORT")
            .args([
                "-nostdin",
                "-v",
                "error",
                // A truncated WAV can otherwise fall through the native reader
                // and be transcribed as a shorter, apparently valid utterance.
                "-xerror",
                // Some demuxers deliver all preceding frames even when the
                // final frame has a bad checksum. Treat that as decode failure.
                "-err_detect",
                "crccheck+explode",
                "-threads",
                "1",
                "-filter_threads",
                "1",
                "-max_alloc",
                "33554432",
                "-protocol_whitelist",
                protocol,
                "-format_whitelist",
                "wav,aac,mp3,ogg,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,aiff,amr,caf,asf",
                "-i",
                url,
                "-map",
                "0:a:0",
                "-t",
                "60.01",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-f",
                "f32le",
                "pipe:1",
            ]),
        source,
        12,
        MAX_SAMPLES * 4,
    )
    .await
    .map_err(|e| match e.kind() {
        io::ErrorKind::InvalidData | io::ErrorKind::BrokenPipe => invalid(),
        _ => unavailable(),
    })?;
    let (chunks, tail) = data.as_chunks::<4>();
    if !tail.is_empty() || chunks.is_empty() || chunks.len() > MAX_SAMPLES {
        return Err(invalid());
    }
    chunks
        .iter()
        .map(|chunk| {
            let value = f32::from_le_bytes(*chunk);
            if value.is_finite() {
                Ok(value)
            } else {
                Err(invalid())
            }
        })
        .collect()
}

fn recording_error(error: axum::extract::multipart::MultipartError) -> Failure {
    if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
        failure(StatusCode::PAYLOAD_TOO_LARGE, "录音请求不能超过 11 MiB")
    } else {
        invalid()
    }
}

async fn read_recording(mut form: Multipart) -> Result<Bytes> {
    let mut name = None;
    let mut file = None;
    while let Some(field) = form.next_field().await.map_err(recording_error)? {
        match field.name() {
            Some("file") if file.is_none() => {
                let bytes = field.bytes().await.map_err(recording_error)?;
                if bytes.len() > MAX_RECORDING_BYTES {
                    return Err(failure(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "录音文件不能超过 10 MiB",
                    ));
                }
                file = Some(bytes);
            }
            Some("model") if name.is_none() => {
                name = Some(field.text().await.map_err(recording_error)?)
            }
            Some("model" | "file") => return Err(invalid()),
            _ => {}
        }
    }
    if name.as_deref() != Some(ASR) {
        return Err(failure(StatusCode::NOT_FOUND, "未找到识别模型"));
    }
    file.filter(|value| !value.is_empty()).ok_or_else(invalid)
}

// Bound both the number of concurrent uploads and the time they can hold
// decoder permits. This local endpoint receives complete recordings via loopback.
async fn admit_recording(
    form: Multipart,
    slots: Arc<Semaphore>,
    deadline: Duration,
) -> Result<(Bytes, OwnedSemaphorePermit)> {
    let permit = slots.try_acquire_owned().map_err(|_| busy())?;
    let audio = timeout(deadline, read_recording(form))
        .await
        .map_err(|_| failure(StatusCode::REQUEST_TIMEOUT, "接收录音超时"))??;
    Ok((audio, permit))
}

async fn transcription(State(engine): State<Providers>, form: Multipart) -> Result<Json<Value>> {
    let started = Instant::now();
    let (audio, slot) = admit_recording(form, engine.asr_slots, Duration::from_secs(10)).await?;
    let samples = decode(audio).await?;
    let text = recognize(engine.decoders, slot, samples, Decoder::transcribe).await?;
    Ok(Json(
        json!({ "text": text, "durationMs": started.elapsed().as_millis() }),
    ))
}

async fn recognize<D: Send + 'static>(
    decoders: Arc<Pool<D>>,
    slot: OwnedSemaphorePermit,
    samples: Vec<f32>,
    infer: fn(&mut D, &[f32], &AtomicBool) -> Result<String>,
) -> Result<String> {
    if samples.is_empty() || samples.len() > MAX_SAMPLES {
        return Err(invalid());
    }
    // Silence and VAD tails don't need to queue behind long utterances.
    if samples.len() < 3200 || !samples.iter().any(|sample| sample.abs() > 0.003) {
        return Ok(String::new());
    }
    let mut lease = decoders.acquire().await;
    // Dropping the HTTP future signals cancellation to the native worker.
    // Both permits stay there until that worker has actually stopped.
    let guard = CancelOnDrop::default();
    let cancelled = guard.signal();
    spawn_blocking(move || {
        let _slot = slot;
        if cancelled.load(Ordering::Relaxed) {
            return Err(unavailable());
        }
        infer(
            lease.item.as_mut().expect("leased decoder"),
            &samples,
            &cancelled,
        )
    })
    .await
    .map_err(|_| unavailable())?
}

#[derive(Deserialize)]
struct SpeechInput {
    model: String,
    voice: String,
    input: String,
    response_format: Option<String>,
}

async fn speech(State(engine): State<Providers>, Json(req): Json<SpeechInput>) -> Result<Response> {
    synthesize(engine.tts_slots, req).await
}

// Check the actual artifact. A successful exit code alone does not guarantee
// a nonempty and complete WAV, especially when the system voice fails.
fn read_synthesis(path: &std::path::Path, wav: bool) -> io::Result<Option<Vec<u8>>> {
    let source = File::open(path)?;
    let size = source.metadata()?.len();
    checked_waveform(source, size, wav)
}

fn checked_waveform(source: impl Read + Seek, size: u64, wav: bool) -> io::Result<Option<Vec<u8>>> {
    if size == 0 || size > MAX_WAV_BYTES as u64 {
        return Err(io::Error::other("invalid synthesis length"));
    }
    let reader = hound::WavReader::new(source).map_err(io::Error::other)?;
    let spec = reader.spec();
    let length = reader.len();
    let mut file = reader.into_inner();
    if length == 0
        || spec.sample_format != hound::SampleFormat::Int
        || spec.bits_per_sample != 16
        || spec.sample_rate != 24_000
        || file.stream_position()? + 2 * u64::from(length) > size
    {
        return Err(io::Error::other("invalid synthesized waveform"));
    }
    if !wav {
        return Ok(None);
    }
    file.rewind()?;
    let mut data = Vec::with_capacity(size as usize);
    file.take(size + 1).read_to_end(&mut data)?;
    if data.len() as u64 != size {
        return Err(io::Error::other("inconsistent synthesis length"));
    }
    Ok(Some(data))
}

fn has_speech_commands(text: &str) -> bool {
    text.split("[[").skip(1).any(|part| {
        part.trim_start_matches(|c: char| c == '[' || c.is_whitespace())
            .starts_with(|c: char| c.is_ascii_alphabetic())
    })
}

async fn synthesize(slots: Arc<Semaphore>, req: SpeechInput) -> Result<Response> {
    if req.model != TTS {
        return Err(failure(StatusCode::NOT_FOUND, "未找到合成模型"));
    }
    if req.input.trim().is_empty()
        || req.input.chars().count() > 4096
        || req.input.contains('\0')
        // macOS interprets embedded speech commands such as [[slnc ...]]
        // even on stdin. Keep the public API plain text only.
        || has_speech_commands(&req.input)
        || req.voice.trim().is_empty()
        || req.voice.len() > 128
        || req.voice.trim_start().starts_with(['-', '?'])
        || req.voice.contains(char::is_control)
    {
        return Err(invalid());
    }
    let format = req.response_format.as_deref().unwrap_or("mp3");
    if !matches!(format, "mp3" | "wav") {
        return Err(invalid());
    }
    let slot = slots.try_acquire_owned().map_err(|_| busy())?;
    let dir = tempfile::tempdir().map_err(|_| unavailable())?;
    let output = dir.path().join("speech.wav");
    pipe(
        Command::new("/usr/bin/say")
            .args([
                "-v",
                &req.voice,
                "--file-format=WAVE",
                "--data-format=LEI16@24000",
                "-o",
            ])
            .arg(&output),
        Source::Buffer(req.input.as_bytes()),
        35,
        64 * 1024,
    )
    .await
    .map_err(|_| unavailable())?;
    render_speech(output, format == "wav", &mut Command::new("ffmpeg"), slot).await
}

async fn render_speech(
    output: std::path::PathBuf,
    wav: bool,
    encoder: &mut Command,
    slot: OwnedSemaphorePermit,
) -> Result<Response> {
    let path = output.clone();
    let (_slot, raw) = spawn_blocking(move || (slot, read_synthesis(&path, wav)))
        .await
        .map_err(|_| unavailable())?;
    let raw = raw.map_err(|_| unavailable())?;
    let (mime, audio) = if let Some(bytes) = raw {
        ("audio/wav", bytes)
    } else {
        let mp3 = pipe(
            encoder
                .env_remove("FFREPORT")
                .args(["-nostdin", "-v", "error", "-xerror", "-f", "wav", "-i"])
                .arg(&output)
                .args(["-b:a", "96k", "-f", "mp3", "pipe:1"]),
            Source::Buffer(&[]),
            10,
            MAX_MP3_BYTES,
        )
        .await
        .map_err(|_| unavailable())?;
        ("audio/mpeg", mp3)
    };
    if audio.is_empty() {
        return Err(unavailable());
    }
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "no-store"),
        ],
        audio,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use tokio::io::AsyncReadExt;
    use tokio::net::{TcpListener, TcpStream};

    #[tokio::test]
    async fn stalled_uploads_release_every_slot_before_new_audio_arrives() {
        const BODY: &str = "--sc\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-base\r\n--sc\r\nContent-Disposition: form-data; name=\"file\"; filename=\"in.wav\"\r\n\r\naudio\r\n--sc--\r\n";
        let slots = Arc::new(Semaphore::new(4));
        let permits = slots.clone();
        let app = Router::new().route(
            "/",
            post(move |form: Multipart| {
                let slots = permits.clone();
                async move {
                    let (data, _slot) =
                        admit_recording(form, slots, Duration::from_millis(400)).await?;
                    assert_eq!(data, "audio");
                    Ok::<_, Failure>(StatusCode::OK)
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let upload = |complete| async move {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            let head = format!(
                "POST / HTTP/1.1\r\nHost: {addr}\r\nContent-Type: multipart/form-data; boundary=sc\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                BODY.len()
            );
            stream.write_all(head.as_bytes()).await.unwrap();
            stream
                .write_all(if complete {
                    BODY.as_bytes()
                } else {
                    b"--sc\r\n"
                })
                .await
                .unwrap();
            stream
        };
        async fn expect_status(mut stream: TcpStream, status: u16) {
            let mut data = [0; 12];
            timeout(Duration::from_secs(2), stream.read_exact(&mut data))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&data), format!("HTTP/1.1 {status}"));
        }
        let mut pending = Vec::new();
        for _ in 0..4 {
            pending.push(upload(false).await);
        }
        timeout(Duration::from_secs(1), async {
            while slots.available_permits() != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        expect_status(upload(true).await, 429).await;
        for stream in pending {
            expect_status(stream, 408).await;
        }
        assert_eq!(slots.available_permits(), 4);
        expect_status(upload(true).await, 200).await;
        server.abort();
    }

    #[test]
    fn pcm16_scales_without_clipping() {
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 16_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut bytes = Cursor::new(Vec::new());
        let mut writer = hound::WavWriter::new(&mut bytes, spec).unwrap();
        for value in [i16::MIN, 0, 16384] {
            writer.write_sample(value).unwrap();
        }
        writer.finalize().unwrap();
        let wave = crate::wave::validate(bytes.get_ref()).unwrap();
        assert_eq!(pcm16(&wave).unwrap().unwrap(), [-1.0, 0.0, 0.5]);
        assert!(crate::wave::validate(b"invalid").is_err());
    }
}

#[cfg(test)]
mod provider_tests;
