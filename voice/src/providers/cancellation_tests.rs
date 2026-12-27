use super::*;
use tokio::net::{TcpListener, TcpStream};

#[tokio::test]
async fn http_disconnect_stops_native_work_without_poisoning_the_next_request() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let decoders = Pool::new([Some(tx)]);
    let slots = Arc::new(Semaphore::new(1));
    let capacity = slots.clone();
    let request = move || {
        recognize(
            decoders.clone(),
            slots.clone().try_acquire_owned().unwrap(),
            vec![0.2; 3200],
            |first, _, cancelled| {
                assert!(!cancelled.load(Ordering::Relaxed));
                if let Some(tx) = first.take() {
                    tx.send(false).unwrap();
                    let until = Instant::now() + Duration::from_secs(5);
                    while !cancelled.load(Ordering::Relaxed) && Instant::now() < until {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                    tx.send(cancelled.load(Ordering::Relaxed)).unwrap();
                }
                Ok("done".into())
            },
        )
    };
    let app = Router::new().route("/", get(request.clone()));
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let server = tokio::spawn(async { axum::serve(socket, app).await.unwrap() });
    let mut client = TcpStream::connect(addr).await.unwrap();
    client
        .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .unwrap();
    let wait = Duration::from_secs(3);
    assert_eq!(timeout(wait, rx.recv()).await.unwrap(), Some(false));
    drop(client);
    assert_eq!(timeout(wait, rx.recv()).await.unwrap(), Some(true));
    drop(timeout(wait, capacity.acquire()).await.unwrap().unwrap());
    assert_eq!(request().await.unwrap(), "done");
    server.abort();
}

#[test]
fn abandoned_job_waiting_for_a_blocking_thread_skips_inference() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let (release, wait) = std::sync::mpsc::channel();
        let blocker = spawn_blocking(move || wait.recv_timeout(Duration::from_secs(5)).unwrap());
        let decoders = Pool::new([0]);
        let slots = Arc::new(Semaphore::new(1));
        let request = tokio::spawn(recognize(
            decoders.clone(),
            slots.clone().try_acquire_owned().unwrap(),
            vec![0.2; 3200],
            |calls, _, _| {
                *calls += 1;
                Ok("done".into())
            },
        ));
        tokio::task::yield_now().await;
        assert_eq!(decoders.ready.available_permits(), 0);
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        release.send(()).unwrap();
        blocker.await.unwrap();
        let decoder = timeout(Duration::from_secs(3), decoders.acquire())
            .await
            .unwrap();
        assert_eq!(decoder.item, Some(0));
        assert_eq!(slots.available_permits(), 1);
    });
}

#[tokio::test]
#[ignore = "requires local Whisper base weights"]
async fn whisper_cancel_and_reuse() {
    // Compare disconnects before and during the encoder on a typical CPU.
    // The actual checkpoint depends on the hardware and current load.
    // This measures time until worker exit, not ASR or playback latency.
    let pool = Decoder::load_pool(&support::whisper_model(), 1);
    let mut seed = 42u32;
    let samples: Arc<[f32]> = (0..16_000 * 20)
        .map(|_| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed as i32 as f32) * (0.15 / i32::MAX as f32)
        })
        .collect();
    let mut warm = pool.acquire().await;
    let decoder = warm.item.as_mut().unwrap();
    let short = &samples[..3200];
    assert!(decoder.transcribe(short, &AtomicBool::new(true)).is_err());
    decoder.transcribe(short, &AtomicBool::new(false)).unwrap();
    drop(warm);
    for delay in [10, 100] {
        let mut elapsed = [Vec::new(), Vec::new()];
        for abort in [false, true, true, false, true, false] {
            let mut lease = pool.acquire().await;
            let signal = CancelOnDrop::default();
            let flag = signal.signal();
            let audio = samples.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            let worker = spawn_blocking(move || {
                tx.send(()).unwrap();
                lease.item.as_mut().unwrap().transcribe(&audio, &flag)
            });
            rx.await.unwrap();
            tokio::time::sleep(Duration::from_millis(delay)).await;
            let started = Instant::now();
            if abort {
                drop(signal);
            }
            let result = worker.await.unwrap();
            if abort && result.is_ok() {
                eprintln!("Whisper completed before the {delay} ms cancellation");
                continue;
            }
            assert_eq!(result.is_err(), abort);
            elapsed[usize::from(abort)].push(started.elapsed());
        }
        eprintln!(
            "Whisper 20 s synthetic input, worker exit after {delay} ms disconnect, unsignalled={:?} signalled={:?}",
            elapsed[0], elapsed[1]
        );
    }
}
