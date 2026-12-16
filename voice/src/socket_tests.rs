use super::*;
use std::{
    collections::VecDeque,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::{
    net::{TcpListener, TcpStream},
    time::{Sleep, advance, pause, resume, sleep},
};
use tokio_tungstenite::{
    client_async,
    tungstenite::{Message as Wire, protocol::frame::coding::CloseCode},
};

// Time advances only between acknowledged exchanges. Keep the TCP handshake
// and response waits on the normal clock, with a real watchdog on the test.
async fn jump(seconds: u64) {
    pause();
    advance(Duration::from_secs(seconds)).await;
    resume();
}

#[tokio::test]
async fn audio_extends_the_lease_but_heartbeats_and_config_edits_do_not() {
    // Allow for 36 seconds of explicitly advanced clock and 5 seconds of I/O.
    timeout(Duration::from_secs(41), check_lease())
        .await
        .expect("heartbeat kept idle stream alive");
}
async fn check_lease() {
    let slots = Arc::new(Semaphore::new(1));
    let router = Router::new()
        .route("/stream", get(connect))
        .with_state(slots.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let raw = TcpStream::connect(addr).await.unwrap();
    let (mut ws, _) = client_async(format!("ws://{addr}/stream?rate=16000"), raw)
        .await
        .unwrap();
    let ping = Wire::Ping(vec![7].into());
    let pong = Wire::Pong(vec![7].into());
    ws.send(ping.clone()).await.unwrap();
    assert_eq!(ws.next().await.unwrap().unwrap(), pong);
    assert_eq!(slots.available_permits(), 0);
    jump(14).await;
    ws.send(Wire::binary(2100i16.to_le_bytes().repeat(960)))
        .await
        .unwrap();
    assert_eq!(ws.next().await.unwrap().unwrap(), Wire::text("start"));
    jump(12).await;
    ws.send(Wire::text("{}")).await.unwrap();
    assert_eq!(ws.next().await.unwrap().unwrap(), Wire::text("configured"));
    ws.send(ping).await.unwrap();
    assert_eq!(ws.next().await.unwrap().unwrap(), pong);
    jump(10).await;
    let reply = ws.next().await.unwrap().unwrap();
    assert!(
        matches!(reply,Wire::Close(Some(c)) if c.code==CloseCode::Away && c.reason=="audio timeout")
    );
    let _slot = slots.acquire().await.unwrap();
    server.abort();
}

// Keep the real receive loop and PCM detector. Only the peer's read and write
// readiness is controlled here. OS TCP buffering cannot reliably distinguish
// a failed "preview" marker from a failure on the WAV immediately after it.
#[derive(Default)]
struct Peer {
    incoming: VecDeque<Message>,
    attempts: Vec<Message>,
    fail_at: Option<usize>,
    stall_at: Option<usize>,
    write_delay: Duration,
    flush: Option<Pin<Box<Sleep>>>,
    read_delay: Option<Pin<Box<Sleep>>>,
}

impl Stream for Peer {
    type Item = Result<Message, axum::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if let Some(timer) = &mut self.read_delay {
            std::task::ready!(timer.as_mut().poll(cx));
            self.read_delay = None;
        }
        Poll::Ready(self.incoming.pop_front().map(Ok))
    }
}

impl Sink<Message> for Peer {
    type Error = std::io::ErrorKind;

    fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn start_send(mut self: Pin<&mut Self>, frame: Message) -> Result<(), Self::Error> {
        self.attempts.push(frame);
        if self.fail_at == Some(self.attempts.len()) {
            return Err(std::io::ErrorKind::BrokenPipe);
        }
        if self.stall_at == Some(self.attempts.len()) {
            self.flush = Some(Box::pin(sleep(Duration::from_secs(30))));
        } else if !self.write_delay.is_zero() {
            self.flush = Some(Box::pin(sleep(self.write_delay)));
        }
        Ok(())
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        if let Some(timer) = &mut self.flush {
            std::task::ready!(timer.as_mut().poll(cx));
            self.flush = None;
        }
        Poll::Ready(Ok(()))
    }

    fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.poll_flush(cx)
    }
}

fn speech(samples: usize) -> Message {
    Message::Binary(2200i16.to_le_bytes().repeat(samples).into())
}

#[tokio::test(start_paused = true)]
async fn broken_config_ack_stops_before_the_next_turn() {
    let mut peer = Peer {
        incoming: [Message::Text("{}".into()), speech(960)].into(),
        fail_at: Some(1),
        ..Peer::default()
    };
    receive(&mut peer, Voice::new(16000, false).unwrap()).await;
    assert_eq!(peer.attempts, [Message::Text("configured".into())]);
    assert_eq!(peer.incoming.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn broken_preview_marker_never_sends_unlabelled_audio() {
    let mut peer = Peer {
        incoming: [speech(6400), speech(6400), speech(6400), speech(960)].into(),
        fail_at: Some(2),
        ..Peer::default()
    };
    receive(&mut peer, Voice::new(16000, true).unwrap()).await;
    assert_eq!(
        peer.attempts,
        [
            Message::Text("start".into()),
            Message::Text("preview".into())
        ]
    );
    assert_eq!(peer.incoming.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn stalled_preview_wav_releases_stream_at_write_deadline() {
    let mut peer = Peer {
        incoming: [speech(6400), speech(6400), speech(6400), speech(960)].into(),
        stall_at: Some(3),
        ..Peer::default()
    };
    let start = Instant::now();
    receive(&mut peer, Voice::new(16000, true).unwrap()).await;
    assert_eq!(start.elapsed(), Duration::from_secs(3));
    let [
        Message::Text(first),
        Message::Text(marker),
        Message::Binary(data),
    ] = &peer.attempts[..]
    else {
        panic!("expected start, preview and the WAV");
    };
    assert_eq!(first.as_str(), "start");
    assert_eq!(marker.as_str(), "preview");
    let wav = hound::WavReader::new(&data[..]).unwrap();
    assert_eq!(wav.duration(), 19_200);
    assert_eq!(peer.incoming.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn backlogged_config_acks_cannot_keep_an_idle_stream_alive() {
    // Each acknowledgement takes two seconds, within its individual budget.
    // At the tenth ack the audio deadline wins over the already queued PCM.
    let mut peer = Peer {
        write_delay: Duration::from_secs(2),
        ..Peer::default()
    };
    peer.incoming
        .extend((0..10).map(|_| Message::Text("{}".into())));
    peer.incoming.push_back(speech(960));
    receive(&mut peer, Voice::new(16000, false).unwrap()).await;
    assert_eq!(peer.incoming.len(), 1);
    assert_eq!(peer.attempts.len(), 11);
    assert!(
        peer.attempts[..10]
            .iter()
            .all(|p| *p == Message::Text("configured".into()))
    );
    assert!(
        matches!(&peer.attempts[10], Message::Close(Some(c)) if c.code==close_code::AWAY && c.reason=="audio timeout")
    );
}

#[tokio::test(start_paused = true)]
async fn late_audio_does_not_revive_an_expired_reader_on_the_same_poll() {
    // Simulate a busy executor: the timer and overdue audio both become
    // ready while the receive task is waiting for its next scheduling turn.
    let mut peer = Peer {
        incoming: [speech(960)].into(),
        read_delay: Some(Box::pin(sleep(AUDIO_IDLE + Duration::from_millis(1)))),
        ..Peer::default()
    };
    let mut work = Box::pin(receive(&mut peer, Voice::new(16000, false).unwrap()));
    std::future::poll_fn(|cx| {
        assert!(work.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    advance(AUDIO_IDLE + Duration::from_millis(2)).await;
    work.await;
    assert!(matches!(&peer.attempts[..], [Message::Close(Some(c))] if c.code == close_code::AWAY));
}
