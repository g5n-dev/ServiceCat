mod analyze;
mod audio;
mod ffmpeg;
mod providers;
#[cfg(test)]
mod socket_tests;
mod wave;
use audio::{Event, Voice};
use axum::{
    Router,
    extract::{
        Query, Request, State,
        ws::{CloseFrame, Message, WebSocketUpgrade, close_code},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde::Deserialize;
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::Semaphore,
    time::{Instant, sleep_until, timeout},
};

// Match the workspace WebSocket gateway, including direct loopback clients.
// A permit lives from admission until the upgraded connection is dropped.
const MAX_STREAMS: usize = 64;
const PCM_PACKET_LIMIT: usize = 16384;
const AUDIO_IDLE: Duration = Duration::from_secs(20);
const ENDPOINTS: &str = "x-servicecat-endpoints";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AudioFormat {
    rate: usize,
    #[serde(default)]
    preview: bool,
}
async fn connect(
    State(slots): State<Arc<Semaphore>>,
    ws: WebSocketUpgrade,
    Query(q): Query<AudioFormat>,
    headers: HeaderMap,
) -> Response {
    let Ok(slot) = slots.try_acquire_owned() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let Some(mut stream) = Voice::new(q.rate, q.preview) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let endpoints = headers.get(ENDPOINTS).is_some_and(|value| value == "1");
    if endpoints {
        stream.require_endpoint();
    }
    let mut response = ws
        .max_frame_size(PCM_PACKET_LIMIT)
        .max_message_size(PCM_PACKET_LIMIT)
        .on_upgrade(move |socket| async move {
            let _slot = slot;
            receive(socket, stream).await
        });
    if endpoints {
        response
            .headers_mut()
            .insert(ENDPOINTS, HeaderValue::from_static("1"));
    }
    response
}

// Control messages share the write deadline with PCM replies. Even a tiny
// acknowledgement can block indefinitely once the peer stops reading.
async fn write_frame(socket: &mut (impl Sink<Message> + Unpin), frame: Message) -> bool {
    write_before_deadline(socket.send(frame)).await
}
async fn write_before_deadline<E>(send: impl Future<Output = Result<(), E>>) -> bool {
    matches!(timeout(Duration::from_secs(3), send).await, Ok(Ok(())))
}

async fn close(socket: &mut (impl Sink<Message> + Unpin), code: u16, reason: &'static str) {
    let _ = write_frame(
        socket,
        Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })),
    )
    .await;
}

async fn receive(
    mut socket: impl Stream<Item = Result<Message, axum::Error>> + Sink<Message> + Unpin,
    mut stream: Voice,
) {
    let mut pending = Vec::with_capacity(3);
    // Keep-alive frames and configuration updates are not microphone input.
    let mut deadline = Instant::now() + AUDIO_IDLE;
    loop {
        // Check the audio deadline first, including when a delayed task wakes
        // to both an expired timer and another buffered message.
        let message = tokio::select! {
            biased;
            _ = sleep_until(deadline) => return close(&mut socket, close_code::AWAY, "audio timeout").await,
            message = socket.next() => match message {
                Some(Ok(message)) => message,
                _ => return,
            },
        };
        match message {
            Message::Binary(bytes) => {
                if bytes.is_empty() || !bytes.len().is_multiple_of(2) {
                    return close(&mut socket, close_code::INVALID, "expected PCM16").await;
                }
                deadline = Instant::now() + AUDIO_IDLE;
                stream.ingest(&bytes, |event| pending.push(event))
            }
            Message::Text(data) => {
                let Ok(gate) = serde_json::from_str(&data) else {
                    return close(&mut socket, close_code::INVALID, "invalid gate format").await;
                };
                if !stream.configure(gate) {
                    return close(&mut socket, close_code::POLICY, "gate outside limits").await;
                }
                if !write_frame(&mut socket, Message::Text("configured".into())).await {
                    break;
                }
            }
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Close(_) => {
                // Reading Close queues the echo. Explicitly flush it before
                // releasing the permit, even if the read side is already fused.
                let _ = write_before_deadline(socket.flush()).await;
                return;
            }
        }
        for event in pending.drain(..) {
            let frame = match event {
                Event::Start => Message::Text("start".into()),
                Event::TooLong => {
                    return close(&mut socket, close_code::SIZE, "utterance too long").await;
                }
                Event::End(wav) => Message::Binary(wav.into()),
                Event::Preview(wav) => {
                    if !write_frame(&mut socket, Message::Text("preview".into())).await {
                        return;
                    }
                    Message::Binary(wav.into())
                }
            };
            if !write_frame(&mut socket, frame).await {
                return;
            }
        }
    }
}
#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let model = args
        .next()
        .unwrap_or_else(|| ".data/models/ggml-base.bin".to_string());
    let port = args
        .next()
        .map(|s| s.parse::<u16>().expect("invalid port"))
        .unwrap_or(4321);
    // Port 0 delegates allocation to the OS. Use the actual listener address
    // in both the Host check and the readiness line.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = Router::new()
        .route(
            "/health",
            get(|| async { ([("x-servicecat-gate", "2")], "ok") }),
        )
        .route(
            "/stream",
            get(connect).with_state(Arc::new(Semaphore::new(MAX_STREAMS))),
        )
        .merge(analyze::routes());
    let app = if model == "-" {
        app
    } else {
        app.merge(providers::routes(&model))
    };
    let expected =
        axum::http::HeaderValue::from_str(&listener.local_addr().unwrap().to_string()).unwrap();
    let app = app.layer(middleware::from_fn(move |req: Request, next: Next| {
        let valid = !req.headers().contains_key(header::ORIGIN)
            && req.headers().get_all(header::HOST).iter().eq([&expected]);
        async move {
            if !valid {
                return StatusCode::FORBIDDEN.into_response();
            }
            next.run(req).await
        }
    }));
    #[cfg(unix)]
    let mut term =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
    println!("ServiceCat Voice · http://127.0.0.1:{port}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            #[cfg(unix)]
            tokio::select! {
                _ = term.recv()=>{},
                _ = tokio::signal::ctrl_c()=>{},
            }
            #[cfg(not(unix))]
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{io::AsyncWriteExt, time::Instant};

    #[tokio::test(start_paused = true)]
    async fn write_deadline_bounds_stalled_peers_and_detects_closed_ones() {
        let (mut writer, reader) = tokio::io::duplex(4);
        assert!(write_before_deadline(writer.write_all(b"full")).await);
        let now = Instant::now();
        assert!(!write_before_deadline(writer.write_all(b"blocked")).await);
        assert_eq!(now.elapsed(), Duration::from_secs(3));
        drop(reader);
        let now = Instant::now();
        assert!(!write_before_deadline(writer.write_all(b"closed")).await);
        assert_eq!(now.elapsed(), Duration::ZERO);
    }
}
