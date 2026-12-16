//! End-to-end loopback against the shipped executable. The default suite
//! needs neither speech weights nor audio devices. The OS reserves each test's port before readiness is sent.
mod support;
use futures_util::{SinkExt, StreamExt};
use std::{net::SocketAddr, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::TcpStream,
    process::{Child, Command},
    time::timeout,
};
use tokio_tungstenite::{
    WebSocketStream, client_async,
    tungstenite::{Error, Message},
};

type Client = WebSocketStream<TcpStream>;

struct Server {
    child: Child,
    addr: SocketAddr,
}
// Prefer normal process termination so test children finish cleanly and
// flush instrumented builds. kill_on_drop is the fallback on test failure.
#[cfg(unix)]
impl Drop for Server {
    fn drop(&mut self) {
        let Some(pid) = self.child.id() else {
            return;
        };
        let sent = std::process::Command::new("/bin/kill")
            .arg("-TERM")
            .arg(pid.to_string())
            .status()
            .is_ok_and(|s| s.success());
        if !sent {
            return;
        }
        for _ in 0..150 {
            if let Ok(Some(status)) = self.child.try_wait() {
                if !std::thread::panicking() {
                    assert!(status.success(), "voice exited with {status}");
                }
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if !std::thread::panicking() {
            panic!("voice did not shut down within the deadline");
        }
    }
}
impl Server {
    async fn launch() -> Self {
        Self::with_model("-").await
    }

    async fn with_model(model: &str) -> Self {
        Self::spawn(model, Command::new(env!("CARGO_BIN_EXE_servicecat-voice"))).await
    }

    async fn spawn(model: &str, mut command: Command) -> Self {
        let mut child = command
            .args([model, "0"])
            .env("TOKIO_WORKER_THREADS", "2")
            .kill_on_drop(true)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        timeout(
            Duration::from_secs(if model == "-" { 10 } else { 45 }),
            BufReader::new(child.stdout.take().unwrap()).read_line(&mut line),
        )
        .await
        .unwrap()
        .unwrap();
        let addr: SocketAddr = line
            .trim()
            .split_once("http://")
            .unwrap()
            .1
            .parse()
            .unwrap();
        assert!(addr.ip().is_loopback() && addr.port() != 0);
        Self { child, addr }
    }

    async fn open(&self, query: &str) -> Result<Client, Error> {
        let stream = TcpStream::connect(self.addr).await.unwrap();
        stream.set_nodelay(true).unwrap();
        timeout(
            Duration::from_secs(3),
            client_async(format!("ws://{}/stream?{query}", self.addr), stream),
        )
        .await
        .unwrap()
        .map(|(socket, _)| socket)
    }
}

async fn send(ws: &mut Client, frame: Message) {
    timeout(Duration::from_secs(3), ws.send(frame))
        .await
        .unwrap()
        .unwrap();
}
async fn read(ws: &mut Client) -> Message {
    timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}
async fn configure(ws: &mut Client, attack: usize, end: usize) {
    let json =
        format!(r#"{{"threshold":0.01,"adaptive":false,"attackMs":{attack},"endMs":{end}}}"#);
    send(ws, Message::text(json)).await;
    assert_eq!(read(ws).await, Message::text("configured"));
}
async fn samples(ws: &mut Client, n: usize, amp: i16) {
    for block in amp.to_le_bytes().repeat(n).chunks(16384) {
        send(ws, Message::binary(block.to_vec())).await;
    }
}
async fn recording(ws: &mut Client) -> Vec<i16> {
    let Message::Binary(data) = read(ws).await else {
        panic!("expected a WAV")
    };
    let reader = hound::WavReader::new(&data[..]).unwrap();
    assert_eq!(reader.spec().sample_rate, 16000);
    assert_eq!(reader.spec().channels, 1);
    reader.into_samples::<i16>().map(Result::unwrap).collect()
}

#[tokio::test]
async fn live_gate_ping_and_preview_preserve_binary_order() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=16000&preview=true").await.unwrap();
    configure(&mut ws, 60, 480).await;
    samples(&mut ws, 640, 1100).await;
    // A ping fences the input already received and must not reset onset.
    send(&mut ws, Message::Ping(vec![4, 2].into())).await;
    assert_eq!(read(&mut ws).await, Message::Pong(vec![4, 2].into()));
    samples(&mut ws, 320, 1100).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    configure(&mut ws, 100, 200).await;
    samples(&mut ws, 57 * 320, -1500).await;
    assert_eq!(read(&mut ws).await, Message::text("preview"));
    let preview = recording(&mut ws).await;
    assert_eq!(preview.len(), 60 * 320);
    samples(&mut ws, 10 * 320, 0).await;
    let pcm = recording(&mut ws).await;
    assert!(pcm.starts_with(&preview));
    assert_eq!(pcm.len(), 70 * 320);
    assert!(pcm[60 * 320..].iter().all(|s| *s == 0));
    // A new onset after an endpoint must contain no preceding turn.
    samples(&mut ws, 5 * 320, 3000).await;
    samples(&mut ws, 10 * 320, 0).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    let next = recording(&mut ws).await;
    assert_eq!(next.len(), 15 * 320);
    assert!(next[..5 * 320].iter().all(|s| *s == 3000));
}

#[tokio::test]
async fn invalid_streams_close_individually_and_next_connection_recovers() {
    let server = Server::launch().await;
    for query in [
        "rate=0",
        "rate=22050",
        "rate=abc",
        "preview=true",
        "rate=16000&preview=bad",
    ] {
        assert!(
            matches!(server.open(query).await, Err(Error::Http(r)) if r.status().as_u16()==400)
        );
    }
    let mut healthy = server.open("rate=16000").await.unwrap();
    configure(&mut healthy, 20, 200).await;
    for frame in [
        Message::binary(vec![0; 641]),
        Message::binary(vec![0; 16386]),
        Message::text("{"),
        Message::text(r#"{"threshold":1}"#),
        Message::text(r#"{"attackMs":41}"#),
        Message::text(r#"{"endMs":2020}"#),
        Message::text(r#"{"attackMS":60}"#),
    ] {
        let mut ws = server.open("rate=16000").await.unwrap();
        send(&mut ws, frame).await;
        let reply = timeout(Duration::from_secs(2), ws.next()).await.unwrap();
        assert!(matches!(
            reply,
            None | Some(Err(_)) | Some(Ok(Message::Close(_)))
        ));
    }
    let mut fresh = server.open("rate=16000").await.unwrap();
    configure(&mut fresh, 20, 200).await;
    for ws in [&mut fresh, &mut healthy] {
        samples(ws, 320, 5000).await;
        assert_eq!(read(ws).await, Message::text("start"));
        samples(ws, 3200, 0).await;
        assert_eq!(recording(ws).await.len(), 3520);
    }
}

#[tokio::test]
async fn parallel_streams_keep_private_gate_history_and_audio() {
    let server = std::sync::Arc::new(Server::launch().await);
    let mut clients = tokio::task::JoinSet::new();
    for i in 0..24 {
        let server = server.clone();
        clients.spawn(async move {
            let mut ws = server.open("rate=16000").await.unwrap();
            let attack = 1 + i % 4;
            let end = 10 + i % 7;
            let amp = 1000 + i as i16 * 200;
            configure(&mut ws, attack * 20, end * 20).await;
            samples(&mut ws, attack * 320 - 1, amp).await;
            tokio::task::yield_now().await;
            samples(&mut ws, 1, amp).await;
            assert_eq!(read(&mut ws).await, Message::text("start"));
            if i % 3 == 0 {
                return;
            } // callers hanging up mid-utterance
            samples(&mut ws, end * 320, 0).await;
            let pcm = recording(&mut ws).await;
            assert_eq!(pcm.len(), 320 * (attack + end));
            assert!(pcm[..320 * attack].iter().all(|s| *s == amp));
            assert!(pcm[320 * attack..].iter().all(|s| *s == 0));
        });
    }
    while let Some(done) = clients.join_next().await {
        done.unwrap();
    }
}

#[tokio::test]
async fn sustain_is_live_and_omitting_the_option_restores_legacy_behavior() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=16000").await.unwrap();
    let with_sustain =
        r#"{"threshold":0.125,"sustainRatio":0.5,"adaptive":false,"attackMs":20,"endMs":200}"#;
    let legacy = r#"{"threshold":0.125,"adaptive":false,"attackMs":20,"endMs":200}"#;
    send(&mut ws, Message::text(with_sustain)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    // The softer level cannot open a turn, but keeps an existing one alive.
    samples(&mut ws, 320, 2500).await;
    send(&mut ws, Message::Ping(vec![7].into())).await;
    assert_eq!(read(&mut ws).await, Message::Pong(vec![7].into()));
    samples(&mut ws, 320, 6000).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    samples(&mut ws, 3200, 2500).await;
    send(&mut ws, Message::text(legacy)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    samples(&mut ws, 3200, 2500).await;
    let audio = recording(&mut ws).await;
    assert_eq!(audio.len(), 22 * 320);
    assert!(audio[320..640].iter().all(|s| *s == 6000));
    assert!(audio[640..].iter().all(|s| *s == 2500));
}

#[path = "stream/recordings.rs"]
mod recordings;
#[path = "stream/transport.rs"]
mod transport;

#[tokio::test]
async fn lowering_sustain_during_a_soft_tail_keeps_one_complete_turn() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=16000").await.unwrap();
    let initial = r#"{"threshold":0.125,"adaptive":false,"attackMs":20,"endMs":200}"#;
    let relaxed =
        r#"{"threshold":0.125,"sustainRatio":0.5,"adaptive":false,"attackMs":20,"endMs":200}"#;
    send(&mut ws, Message::text(initial)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    samples(&mut ws, 320, 6000).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    // A 180 ms soft tail is still pending at the old 200 ms endpoint.
    samples(&mut ws, 9 * 320, 2500).await;
    send(&mut ws, Message::text(relaxed)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    samples(&mut ws, 320, 0).await;
    samples(&mut ws, 4 * 320, 2500).await;
    samples(&mut ws, 10 * 320, 0).await;
    let audio = recording(&mut ws).await;
    assert_eq!(audio.len(), 25 * 320);
    assert!(audio[..320].iter().all(|s| *s == 6000));
    assert!(audio[320..3200].iter().all(|s| *s == 2500));
    assert!(audio[3200..3520].iter().all(|s| *s == 0));
    assert!(audio[3520..4800].iter().all(|s| *s == 2500));
    assert!(audio[4800..].iter().all(|s| *s == 0));
}

#[tokio::test]
async fn hard_split_keeps_soft_continuation_and_never_opens_a_silence_only_segment() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=16000&preview=false").await.unwrap();
    let gate =
        r#"{"threshold":0.125,"sustainRatio":0.5,"adaptive":false,"attackMs":60,"endMs":200}"#;
    send(&mut ws, Message::text(gate)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    samples(&mut ws, 320_000, 6000).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    assert_eq!(recording(&mut ws).await, vec![6000; 320_000]);
    samples(&mut ws, 4800, 2500).await;
    samples(&mut ws, 3200, 0).await;
    send(&mut ws, Message::Ping(vec![1].into())).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    let tail = recording(&mut ws).await;
    assert_eq!(tail, [vec![2500; 4800], vec![0; 3200]].concat());
    assert_eq!(read(&mut ws).await, Message::Pong(vec![1].into()));

    samples(&mut ws, 320_000, 7000).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    assert_eq!(recording(&mut ws).await, vec![7000; 320_000]);
    samples(&mut ws, 3200, 0).await;
    send(&mut ws, Message::Ping(vec![2].into())).await;
    assert_eq!(read(&mut ws).await, Message::Pong(vec![2].into()));
}

#[tokio::test]
async fn shorter_live_endpoint_delivers_pending_wav_before_next_start_on_one_packet() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=16000&preview=false").await.unwrap();
    configure(&mut ws, 20, 480).await;
    samples(&mut ws, 640, 1700).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    samples(&mut ws, 3840, 0).await;
    configure(&mut ws, 20, 200).await;
    let next = [vec![-1900_i16; 960], vec![0; 3200]].concat();
    let packet: Vec<u8> = next.iter().flat_map(|s| s.to_le_bytes()).collect();
    send(&mut ws, Message::binary(packet)).await;
    let first = recording(&mut ws).await;
    assert_eq!(first, [vec![1700; 640], vec![0; 3840]].concat());
    assert_eq!(read(&mut ws).await, Message::text("start"));
    assert_eq!(recording(&mut ws).await, next);
}

#[tokio::test]
async fn live_gate_edit_after_a_resampled_split_cannot_reopen_the_previous_wav() {
    let server = Server::launch().await;
    let mut ws = server.open("rate=48000&preview=false").await.unwrap();
    let strict = r#"{"threshold":0.125,"adaptive":false,"attackMs":60,"endMs":200}"#;
    send(&mut ws, Message::text(strict)).await;
    assert_eq!(read(&mut ws).await, Message::text("configured"));
    samples(&mut ws, 20 * 48000, 12000).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    assert_eq!(recording(&mut ws).await.len(), 320_000);
    // New input is only a low noise floor. Relaxing the gate during the
    // pause must not turn the previous segment's filter tail into speech.
    samples(&mut ws, 960 * 2, 20).await;
    configure(&mut ws, 60, 200).await;
    samples(&mut ws, 960 * 8, 20).await;
    send(&mut ws, Message::Ping(vec![4].into())).await;
    assert_eq!(read(&mut ws).await, Message::Pong(vec![4].into()));
    // The next independent turn still requires the full attack.
    samples(&mut ws, 960 * 2, 3000).await;
    send(&mut ws, Message::Ping(vec![5].into())).await;
    assert_eq!(read(&mut ws).await, Message::Pong(vec![5].into()));
    samples(&mut ws, 960, 3000).await;
    assert_eq!(read(&mut ws).await, Message::text("start"));
    samples(&mut ws, 960 * 12, 0).await;
    assert!(!recording(&mut ws).await.is_empty());
}
