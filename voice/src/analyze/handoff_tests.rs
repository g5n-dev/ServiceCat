use super::{tests::wav, *};

#[test]
fn partial_last_window_cannot_start_a_turn() {
    for rate in [8000, 11025, 16000, 44100, 48000] {
        for ms in [40, 41, 59, 60, 61, 79, 80] {
            let pcm = wav(rate, 1, ms, |_, _| 12000);
            let m = measure(&pcm, Channels::Mixed).unwrap();
            assert_eq!(m.duration_ms, ms);
            assert_eq!(m.silence_pct, 0.);
            assert_eq!(m.segments, usize::from(ms >= 60), "{rate} Hz, {ms} ms");
        }
    }
}

#[test]
fn short_reply_at_eof_is_overlap_but_not_a_handoff() {
    let pcm = wav(16000, 2, 159, |ms, track| {
        if track == 0 || ms >= 100 { 13000 } else { 0 }
    });
    let m = measure(&pcm, Channels::UserLeft).unwrap();
    assert_eq!(m.overlap_ms, Some(59));
    assert_eq!(m.gaps_ms, Some(vec![]));
}

#[test]
fn negative_gap_ends_at_the_last_sample_not_the_next_window() {
    for duration in [160, 161, 179, 180, 181, 199] {
        let pcm = wav(16000, 2, duration, |ms, track| {
            if track == 0 || ms >= 100 { 13000 } else { 0 }
        });
        let m = measure(&pcm, Channels::UserLeft).unwrap();
        assert_eq!(m.overlap_ms, Some(duration - 100));
        assert_eq!(m.gaps_ms, Some(vec![100 - duration as i32]));
    }
}

#[test]
fn short_back_and_forth_keeps_each_response_with_its_own_user_turn() {
    for width in [60, 80, 100, 120, 140] {
        for left in [true, false] {
            let pcm = wav(16000, 2, 4 * width, |ms, track| {
                if (ms / width % 2 == track) == left {
                    16000
                } else {
                    0
                }
            });
            let (user, reverse) = if left {
                (Channels::UserLeft, Channels::UserRight)
            } else {
                (Channels::UserRight, Channels::UserLeft)
            };
            let m = measure(&pcm, user).unwrap();
            assert_eq!(m.overlap_ms, Some(0));
            assert_eq!(m.silence_pct, 0.);
            assert_eq!(m.segments, 1);
            assert_eq!(m.gaps_ms, Some(vec![0, 0]), "{width} ms per turn");
            assert_eq!(measure(&pcm, reverse).unwrap().gaps_ms, Some(vec![0]));
        }
    }
}

#[test]
fn reply_in_a_pause_is_a_handoff_even_if_user_immediately_interrupts() {
    let pcm = wav(16000, 2, 200, |ms, track| match (track, ms) {
        (0, 0..80 | 100..200) | (1, 80..180) => 14000,
        _ => 0,
    });
    let m = measure(&pcm, Channels::UserLeft).unwrap();
    assert_eq!(m.overlap_ms, Some(80));
    assert_eq!(m.gaps_ms, Some(vec![0]));
    assert_eq!(
        measure(&pcm, Channels::UserRight).unwrap().gaps_ms,
        Some(vec![-80])
    );
}

#[test]
fn isolated_click_does_not_split_a_playing_reply_or_create_a_second_pair() {
    // One customer utterance followed by a reply with a 40 ms click on the customer track.
    let pcm = wav(8000, 2, 360, |ms, track| match (track, ms) {
        (0, 0..80 | 200..240) | (1, 120..200 | 240..360) => 9000,
        _ => 0,
    });
    let m = measure(&pcm, Channels::UserLeft).unwrap();
    assert_eq!(m.gaps_ms, Some(vec![40]));
    assert_eq!(m.overlap_ms, Some(0));
    assert_eq!(
        measure(&pcm, Channels::UserRight).unwrap().gaps_ms,
        Some(vec![])
    );
}

#[test]
fn opposite_polarity_tracks_do_not_cancel_or_double_clipping() {
    let pcm = wav(
        48000,
        2,
        375,
        |_, track| if track == 0 { i16::MIN } else { 16384 },
    );
    let m = measure(&pcm, Channels::UserRight).unwrap();
    assert_eq!(m.silence_pct, 0.);
    assert_eq!(m.overlap_ms, Some(375));
    assert_eq!(m.clipping_pct, 50.);
    assert_eq!(m.gaps_ms, Some(vec![]));
    assert!((m.rms_dbfs - 10. * 0.625_f64.log10()).abs() < 1e-10);
}
