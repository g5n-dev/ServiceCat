use super::*;

#[test]
fn outgoing_pcm_matches_reference_writer_at_preview_and_endpoint_boundaries() {
    let samples = (i16::MIN..=i16::MAX)
        .cycle()
        .take(20 * HZ)
        .collect::<Vec<_>>();
    for len in [0, 1, FRAME, HZ + 10 * FRAME, 20 * HZ] {
        let samples = &samples[..len];
        let mut reference = Vec::new();
        let mut writer = hound::WavWriter::new(
            std::io::Cursor::new(&mut reference),
            hound::WavSpec {
                channels: 1,
                sample_rate: 16000,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for &value in samples {
            writer.write_sample(value).unwrap();
        }
        writer.finalize().unwrap();
        let encoded = wav(samples);
        assert_eq!(encoded.len(), reference.len());
        assert!(encoded == reference, "changed PCM framing at {len} samples");
        assert_eq!(
            crate::wave::validate(&encoded).unwrap().samples(),
            &reference[44..]
        );
    }
}

fn frames(n: usize, amplitude: i16) -> Vec<u8> {
    amplitude.to_le_bytes().repeat(n * FRAME)
}

fn tone(hz: usize, frequency: usize, length: usize) -> Vec<u8> {
    (0..length)
        .flat_map(|i| {
            let angle = 2. * PI * (i * frequency) as f64 / hz as f64;
            ((angle.sin() * 12_000.) as i16).to_le_bytes()
        })
        .collect()
}

fn unpack(bytes: &[u8]) -> Vec<i16> {
    let reader = hound::WavReader::new(bytes).unwrap();
    let spec = reader.spec();
    assert_eq!(
        (spec.channels, spec.sample_rate, spec.bits_per_sample),
        (1, 16000, 16)
    );
    let samples = reader
        .into_samples::<i16>()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(bytes.len(), 44 + 2 * samples.len());
    samples
}

fn segment(hz: usize, bytes: &[u8], packets: &[usize]) -> Vec<Vec<u8>> {
    let mut v = Voice::new(hz, true).unwrap();
    let mut output = Vec::new();
    let mut rest = bytes;
    for n in packets.iter().cycle() {
        let (block, tail) = rest.split_at(rest.len().min(2 * n));
        v.ingest(block, |event| {
            output.push(match event {
                Event::Start => Vec::new(),
                Event::TooLong => panic!("legacy streams split at the WAV limit"),
                Event::Preview(data) | Event::End(data) => data,
            })
        });
        if tail.is_empty() {
            break;
        }
        rest = tail;
    }
    let input = bytes.len() / 2;
    assert_eq!(v.phase, input * HZ % hz);
    assert_eq!(v.index, input * HZ / hz % FRAME);
    output
}

#[test]
fn packet_boundaries_preserve_every_sample_and_fractional_phase() {
    for hz in [8000, 16000, 24000, 32000, 44100, 48000, 96000] {
        let mut audio = tone(hz, 1000, hz * 2 + 3 * hz / 10);
        audio.resize(audio.len() + hz * 2 + 106, 0);
        let whole = segment(hz, &audio, &[audio.len() / 2]);
        let fragmented = segment(hz, &audio, &[1, 2, 73, 127, 321, 509, 1001]);
        assert_eq!(whole.len(), 4, "start, two previews, end at {hz}");
        assert!(whole.iter().zip(&fragmented).all(|(a, b)| a == b));
        assert_eq!(whole.len(), fragmented.len());
        let pcm = unpack(whole.last().unwrap());
        // One second in the middle avoids filter start/stop transients.
        let mid = &pcm[HZ / 4..HZ / 4 + HZ];
        let crossings = mid.windows(2).filter(|p| p[0] <= 0 && p[1] > 0).count();
        assert!(
            (999..=1000).contains(&crossings),
            "pitch drift at {hz}: {crossings}"
        );
        let power = mid.iter().map(|x| f64::from(*x).powi(2)).sum::<f64>() / HZ as f64;
        assert!(
            (8300.0..8600.0).contains(&power.sqrt()),
            "passband gain at {hz}"
        );
    }
}

#[test]
fn downsampling_rejects_out_of_band_energy_before_vad() {
    for (hz, frequency) in [(44100, 16000), (48000, 16000), (96000, 22000)] {
        let audio = tone(hz, frequency, hz);
        assert!(
            segment(hz, &audio, &[137, 1, 160]).is_empty(),
            "alias at {hz}"
        );
    }
}

#[test]
fn inactive_stream_memory_is_bounded_and_rejects_invalid_formats() {
    for rate in [0, 1, 7999, 11025, 15999, 16001, 192000, usize::MAX] {
        assert!(Voice::new(rate, false).is_none());
    }
    let mut v = Voice::new(HZ, true).unwrap();
    let block = frames(50, 0);
    for _ in 0..120 {
        v.ingest(&block, |_| panic!("silence"));
        assert_eq!(v.prefix.len(), 13 * FRAME);
        assert!(v.speech.is_empty());
    }
}

#[test]
fn invalid_live_config_is_atomic_at_mid_onset() {
    let mut v = Voice::new(HZ, false).unwrap();
    v.ingest(&frames(2, 1800), |_| panic!("onset not met"));
    for (threshold, attack_ms, end_ms) in [
        (f32::NAN, 60, 480),
        (f32::INFINITY, 60, 480),
        (0.002, 60, 480),
        (0.21, 60, 480),
        (0.1, 0, 480),
        (0.1, 21, 480),
        (0.1, 520, 480),
        (0.1, 20, 180),
        (0.1, 20, 221),
        (0.1, 20, 2020),
    ] {
        assert!(!v.configure(Gate {
            threshold,
            attack_ms,
            end_ms,
            adaptive: false,
            ..Gate::default()
        }));
    }
    assert!(v.configure(Gate {
        end_ms: 200,
        ..Gate::default()
    }));
    let mut started = 0;
    v.ingest(&frames(1, 1800), |e| {
        assert!(matches!(e, Event::Start));
        started += 1;
    });
    assert_eq!(started, 1);
}

#[test]
fn interrupted_onset_and_short_pauses_do_not_split_a_turn() {
    let mut v = Voice::new(HZ, false).unwrap();
    assert!(v.configure(Gate {
        threshold: 0.125,
        adaptive: false,
        attack_ms: 60,
        end_ms: 200,
        ..Gate::default()
    }));
    // Strict threshold, with exactly one quiet frame separating two candidates.
    v.ingest(&frames(2, 4097), |_| panic!("too early"));
    v.ingest(&frames(1, 4096), |_| panic!("threshold is exclusive"));
    v.ingest(&frames(2, 4097), |_| panic!("stale onset"));
    let mut events = Vec::new();
    v.ingest(&frames(1, 4097), |e| events.push(e));
    v.ingest(&frames(9, 0), |_| panic!("short pause"));
    v.ingest(&frames(1, -4097), |_| panic!("unexpected new onset"));
    v.ingest(&frames(9, 0), |_| panic!("stale silence"));
    v.ingest(&frames(1, 0), |e| events.push(e));
    let [Event::Start, Event::End(audio)] = events.as_slice() else {
        panic!("expected one turn")
    };
    assert_eq!(unpack(audio).len(), FRAME * 26);
}

#[test]
fn strict_and_adaptive_gates_diverge_only_after_learning_noise() {
    for adaptive in [true, false] {
        let mut v = Voice::new(HZ, false).unwrap();
        assert!(v.configure(Gate {
            adaptive,
            ..Gate::default()
        }));
        v.ingest(&frames(180, 300), |_| panic!("ambient noise"));
        let mut starts = 0;
        v.ingest(&frames(3, 600), |_| starts += 1);
        assert_eq!(starts, usize::from(!adaptive));
        v.ingest(&frames(3, 2000), |_| starts += 1);
        assert_eq!(starts, 1);
    }
}

#[test]
fn noise_options_default_independently_and_obey_the_explicit_floor() {
    let legacy: Gate = serde_json::from_str(r#"{"threshold":0.01}"#).unwrap();
    assert_eq!((legacy.noise_multiplier, legacy.noise_ceiling), (2.8, 0.09));
    let multiplier: Gate = serde_json::from_str(r#"{"noiseMultiplier":4.5}"#).unwrap();
    assert_eq!(multiplier.onset(0.01), 0.01 * 4.5);
    assert_eq!(multiplier.onset(0.1), 0.09);
    let capped: Gate = serde_json::from_str(r#"{"noiseCeiling":0.05}"#).unwrap();
    assert_eq!(capped.onset(0.01), 0.01 * 2.8);
    assert_eq!(capped.onset(0.1), 0.05);
    let mut v = Voice::new(HZ, false).unwrap();
    for (noise_multiplier, noise_ceiling) in [(1., 0.003), (8., 0.2)] {
        assert!(v.configure(Gate {
            noise_multiplier,
            noise_ceiling,
            ..Gate::default()
        }));
        assert_eq!(v.gate.onset(0.), 0.012);
        assert_eq!(v.gate.onset(0.1), noise_ceiling.max(0.012));
    }
}

#[test]
fn rejected_noise_edits_leave_the_onset_candidate_and_gate_intact() {
    let mut v = Voice::new(HZ, false).unwrap();
    v.ingest(&frames(2, 900), |_| panic!("early onset"));
    for (noise_multiplier, noise_ceiling) in [
        (0.999, 0.2),
        (8.001, 0.2),
        (f32::NAN, 0.2),
        (f32::INFINITY, 0.2),
        (1., 0.0029),
        (1., 0.2001),
        (1., f32::NAN),
        (1., f32::INFINITY),
    ] {
        assert!(!v.configure(Gate {
            noise_multiplier,
            noise_ceiling,
            adaptive: false,
            ..Gate::default()
        }));
        assert!(v.gate.adaptive);
        assert_eq!((v.gate.noise_multiplier, v.gate.noise_ceiling), (2.8, 0.09));
        assert_eq!(v.activity, Activity::Starting(2));
    }
    v.ingest(&frames(1, 900), |e| assert!(matches!(e, Event::Start)));
    assert_eq!(v.activity, Activity::Speaking);
}

#[test]
fn live_noise_edits_restart_changed_attacks_without_dropping_partial_pcm() {
    let strict = Gate {
        threshold: 0.003,
        noise_multiplier: 8.,
        noise_ceiling: 0.2,
        end_ms: 200,
        ..Gate::default()
    };
    for initial in [
        Gate {
            noise_multiplier: 1.,
            ..strict
        },
        Gate {
            noise_ceiling: 0.006,
            ..strict
        },
    ] {
        let mut v = Voice::new(HZ, false).unwrap();
        assert!(v.configure(initial));
        // Only two complete frames count toward the old 60 ms attack.
        let pcm = [frames(2, 220), frames(3, -2000), frames(10, 0)].concat();
        let (lead, rest) = pcm.split_at(3 * FRAME * 2 - 2);
        v.ingest(lead, |_| panic!("early onset"));
        assert_eq!(v.activity, Activity::Starting(2));
        assert!(v.configure(strict));
        v.ingest(&rest[..2], |_| panic!("inherited old attack"));
        assert_eq!(v.activity, Activity::Starting(1));
        let mut events = Vec::new();
        v.ingest(&rest[2..], |e| events.push(e));
        let [Event::Start, Event::End(wav)] = events.as_slice() else {
            panic!("expected one complete segment")
        };
        assert_eq!(&wav[44..], pcm);
    }
}

#[test]
fn ineffective_noise_edits_preserve_attack_and_learned_floor() {
    for adaptive in [false, true] {
        let mut v = Voice::new(HZ, false).unwrap();
        let gate = Gate {
            threshold: 0.125,
            adaptive,
            ..Gate::default()
        };
        assert!(v.configure(gate));
        v.ingest(&frames(100, 3000), |_| panic!("quiet lead"));
        let learned = v.noise;
        v.ingest(&frames(2, 5000), |_| panic!("early onset"));
        assert!(v.configure(Gate {
            noise_multiplier: 8.,
            noise_ceiling: if adaptive { 0.05 } else { 0.2 },
            ..gate
        }));
        assert_eq!(v.noise, learned);
        v.ingest(&frames(1, 5000), |e| assert!(matches!(e, Event::Start)));
        assert_eq!(v.activity, Activity::Speaking);
    }
}

#[test]
fn preview_is_cumulative_and_suppressed_until_speech_resumes() {
    let mut v = Voice::new(HZ, true).unwrap();
    let mut events = Vec::new();
    for (count, amp) in [(50, 1000), (15, 0), (2, -2000), (48, 3000), (24, 0)] {
        v.ingest(&frames(count, amp), |e| events.push(e));
    }
    let [
        Event::Start,
        Event::Preview(a),
        Event::Preview(b),
        Event::End(c),
    ] = events.as_slice()
    else {
        panic!("unexpected preview sequence")
    };
    let (a, b, c) = (unpack(a), unpack(b), unpack(c));
    assert_eq!(
        (a.len(), b.len(), c.len()),
        (66 * FRAME, 116 * FRAME, 139 * FRAME)
    );
    assert!(b.starts_with(&a) && c.starts_with(&b));
}

#[test]
fn hard_splits_preserve_full_scale_samples_and_never_duplicate_prefix() {
    let mut voice = Voice::new(HZ, false).unwrap();
    let mut starts = 0;
    let mut actual = Vec::new();
    let mut expected = Vec::new();
    for (n, amplitude) in [(999, i16::MIN), (5, i16::MAX), (1002, -12345), (24, 0)] {
        expected.extend(std::iter::repeat_n(amplitude, n * FRAME));
        voice.ingest(&frames(n, amplitude), |event| match event {
            Event::End(bytes) => {
                let samples = unpack(&bytes);
                assert!(samples.len() <= 20 * HZ);
                actual.extend(samples);
            }
            Event::Start => starts += 1,
            _ => panic!("previews disabled"),
        });
    }
    assert_eq!(starts, 3);
    assert_eq!(actual.len(), expected.len());
    assert!(actual == expected);
}

#[test]
fn extreme_valid_gate_keeps_only_two_hundred_ms_of_preroll() {
    let mut v = Voice::new(HZ, false).unwrap();
    assert!(v.configure(Gate {
        attack_ms: 500,
        end_ms: 2000,
        threshold: 0.2,
        adaptive: false,
        ..Gate::default()
    }));
    v.ingest(&frames(80, 0), |_| panic!("silence"));
    v.ingest(&frames(24, 12000), |_| panic!("onset"));
    let mut events = Vec::new();
    v.ingest(&frames(1, 12000), |e| events.push(e));
    v.ingest(&frames(99, 0), |_| panic!("early end"));
    v.ingest(&frames(1, 0), |e| events.push(e));
    let [Event::Start, Event::End(audio)] = events.as_slice() else {
        panic!("bad boundary")
    };
    let pcm = unpack(audio);
    assert_eq!(pcm.len(), 135 * FRAME);
    assert_eq!(pcm.iter().position(|s| *s != 0), Some(FRAME * 10));
}

#[test]
fn equal_energy_frames_do_not_trigger_or_sustain_speech_in_either_order() {
    // Half of the window at k and half at 7k gives an exact RMS of 5k.
    // These amplitudes expose rounding drift from adding 320 squares as f32.
    for reverse in [false, true] {
        let window = |k: i16| {
            let mut samples = [k; FRAME];
            samples[FRAME / 2..].fill(-7 * k);
            if reverse {
                samples.reverse();
            }
            samples
                .into_iter()
                .flat_map(i16::to_le_bytes)
                .collect::<Vec<_>>()
        };
        let mut v = Voice::new(HZ, false).unwrap();
        assert!(v.configure(Gate {
            threshold: 3900. / 32768.,
            attack_ms: 20,
            end_ms: 200,
            adaptive: false,
            sustain_ratio: 0.5,
            ..Gate::default()
        }));
        v.ingest(&window(780), |_| panic!("onset threshold was not exceeded"));
        let mut events = Vec::new();
        v.ingest(&frames(1, 3901), |e| events.push(e));
        v.ingest(&window(390).repeat(9), |_| panic!("short pause"));
        v.ingest(&frames(1, 1951), |_| panic!("sustained voice"));
        v.ingest(&window(390).repeat(10), |e| events.push(e));
        let [Event::Start, Event::End(audio)] = events.as_slice() else {
            panic!("sustain threshold was not exceeded");
        };
        assert_eq!(unpack(audio).len(), 22 * FRAME);
    }
}

// Reproducible across platforms and independent of the other tests' order.
fn sequence(mut seed: u32) -> impl Iterator<Item = u32> {
    std::iter::repeat_with(move || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed
    })
}

#[test]
fn fragmented_noise_matches_direct_convolution_on_the_output_clock() {
    for hz in [8000, 16000, 24000, 32000, 44100, 48000, 96000] {
        let mut v = Voice::new(hz, true).unwrap();
        let input: Vec<i16> = sequence(0x5eeda11)
            .take(hz * 5 / 4 + 37)
            .map(|x| x as i16)
            .collect();
        let bytes: Vec<_> = input.iter().copied().flat_map(i16::to_le_bytes).collect();
        let mut events = Vec::new();
        let mut consumed = 0;
        for n in sequence(0xa11ce).map(|x| x as usize % 2048 + 1) {
            let end = (consumed + n).min(input.len());
            v.ingest(&bytes[2 * consumed..2 * end], |e| events.push(e));
            consumed = end;
            assert_eq!(v.phase, consumed * HZ % hz);
            assert_eq!(
                v.prefix.len() + v.speech.len() + v.index,
                consumed * HZ / hz
            );
            if consumed == input.len() {
                break;
            }
        }
        v.ingest(&vec![0; 2 * hz], |e| events.push(e));
        let [Event::Start, Event::Preview(preview), Event::End(wav)] = events.as_slice() else {
            panic!("unexpected event sequence at {hz} Hz");
        };
        let pcm = unpack(wav);
        assert!(pcm.starts_with(&unpack(preview)));
        // Derive input time from each output timestamp, with no rolling
        // phase accumulator, circular history or packet boundaries.
        for tick in 1..=consumed * HZ / hz {
            let time = tick * hz;
            let end = time.div_ceil(HZ);
            let actual = pcm[tick - 1];
            if hz == HZ {
                assert_eq!(actual, input[tick - 1]);
                continue;
            }
            let phase = (end * HZ - time) * PHASES / HZ;
            let expected = input[..end]
                .iter()
                .rev()
                .zip(v.kernel[phase].iter().rev())
                .map(|(&sample, &weight)| f64::from(sample) * f64::from(weight))
                .sum::<f64>() as i16;
            // The four-lane f32 filter may round by one PCM unit.
            assert!(
                actual.abs_diff(expected) <= 1,
                "{hz} Hz at sample {tick}: {actual} vs {expected}"
            );
        }
    }
}

#[test]
fn live_edits_keep_the_partial_frame_preroll_and_preview_clock() {
    let mut v = Voice::new(HZ, true).unwrap();
    let mut gate = Gate {
        threshold: 0.125,
        attack_ms: 80,
        end_ms: 200,
        adaptive: false,
        sustain_ratio: 1.,
        ..Gate::default()
    };
    assert!(v.configure(gate));
    let lead: Vec<_> = (1..=18).flat_map(|i| frames(1, i)).collect();
    v.ingest(&lead, |_| panic!("quiet lead"));
    let onset = frames(4, 5000);
    let (before, last) = onset.split_at(onset.len() - 2);
    v.ingest(before, |_| panic!("incomplete onset frame"));
    gate.sustain_ratio = 0.5;
    assert!(v.configure(gate));
    let mut events = Vec::new();
    v.ingest(last, |e| events.push(e));
    assert!(matches!(events.as_slice(), [Event::Start]));
    // A new attack time must not restart or shorten the established turn.
    let quiet_voice = frames(46, -2500);
    let (before, last) = quiet_voice.split_at(quiet_voice.len() - 2);
    v.ingest(before, |_| panic!("early preview"));
    gate.attack_ms = 500;
    assert!(v.configure(gate));
    v.ingest(last, |e| events.push(e));
    v.ingest(&frames(8, 0), |_| panic!("short pause"));
    gate.end_ms = 300;
    assert!(v.configure(gate));
    v.ingest(&frames(6, 0), |_| panic!("used previous endpoint"));
    v.ingest(&frames(1, 0), |e| events.push(e));
    let [Event::Start, Event::Preview(preview), Event::End(audio)] = events.as_slice() else {
        panic!("live edit disrupted turn");
    };
    let mut expected = lead[8 * FRAME * 2..].to_vec();
    expected.extend(onset);
    expected.extend(quiet_voice);
    assert_eq!(&preview[44..], expected);
    expected.extend(frames(15, 0));
    assert_eq!(&audio[44..], expected);
}

#[test]
fn adaptive_floor_has_a_ceiling_and_recovers_after_the_room_goes_quiet() {
    let mut v = Voice::new(HZ, false).unwrap();
    let mut gate = Gate {
        threshold: 0.2,
        attack_ms: 20,
        end_ms: 200,
        ..Gate::default()
    };
    assert!(v.configure(gate));
    // An explicit threshold above the adaptive ceiling still wins.
    v.ingest(&frames(150, 6000), |_| panic!("below configured threshold"));
    gate.threshold = 0.01;
    assert!(v.configure(gate));
    v.ingest(&frames(1, 2949), |_| {
        panic!("learned noise floor was discarded")
    });
    let mut events = Vec::new();
    v.ingest(&frames(1, 2950), |e| events.push(e));
    v.ingest(&frames(10, 0), |e| events.push(e));
    assert!(matches!(events.as_slice(), [Event::Start, Event::End(_)]));
    v.ingest(&frames(1, 800), |_| panic!("floor reset at endpoint"));
    v.ingest(&frames(150, 0), |_| panic!("silence"));
    v.ingest(&frames(1, 327), |_| panic!("configured minimum was lost"));
    v.ingest(&frames(1, 328), |e| events.push(e));
    assert!(matches!(
        events.as_slice(),
        [Event::Start, Event::End(_), Event::Start]
    ));
}

#[test]
fn adjacent_turns_do_not_reuse_audio_or_require_a_packet_gap() {
    let mut v = Voice::new(HZ, true).unwrap();
    assert!(v.configure(Gate {
        threshold: 0.125,
        attack_ms: 60,
        end_ms: 200,
        adaptive: false,
        sustain_ratio: 0.5,
        ..Gate::default()
    }));
    let mut stream = Vec::new();
    let mut expected = Vec::new();
    // Include immediate restarts, partial pre-rolls and a wrapped pre-roll.
    // A tagged quiet lead and tail make a one-frame shift detectable.
    for gap in [0, 0, 1, 9, 10, 11, 100, 0] {
        let turn = expected.len() as i16 + 1;
        let previous_end = stream.len();
        stream.extend(frames(gap, turn));
        let first = previous_end + gap.saturating_sub(10) * FRAME * 2;
        stream.extend(frames(3, 5000 + turn));
        stream.extend(frames(8, 0));
        stream.extend(frames(1, -2100));
        stream.extend(frames(10, -turn));
        expected.push(first..stream.len());
    }
    let mut events = Vec::new();
    // One maximum-size packet contains the end of turn 1 and start of turn 2.
    v.ingest(&stream[..16384], |e| events.push(e));
    assert!(matches!(
        events.as_slice(),
        [Event::Start, Event::End(_), Event::Start]
    ));
    for packet in stream[16384..].chunks(346) {
        v.ingest(packet, |e| events.push(e));
    }
    assert_eq!(events.len(), 2 * expected.len());
    for (pair, range) in events.as_chunks::<2>().0.iter().zip(expected) {
        let [Event::Start, Event::End(wav)] = pair else {
            panic!("missing turn or unexpected preview");
        };
        assert!(wav[44..] == stream[range]);
    }
    assert_eq!(v.activity, Activity::Quiet);
    assert!(v.prefix.is_empty() && v.speech.is_empty());
}

#[test]
fn lowering_sustain_keeps_only_contiguous_quiet_frames_without_losing_partial_pcm() {
    let mut v = Voice::new(HZ, false).unwrap();
    let gate = Gate {
        threshold: 0.125,
        adaptive: false,
        attack_ms: 20,
        end_ms: 200,
        sustain_ratio: 1.,
        ..Gate::default()
    };
    assert!(v.configure(gate));
    let mut events = Vec::new();
    let mut expected = frames(1, 6000);
    expected.extend(frames(6, -2049));
    // Equality to the relaxed threshold is still silence.
    expected.extend(frames(3, 2048));
    expected.extend(frames(7, 0));
    let cut = 11 * FRAME * 2 - 2;
    v.ingest(&expected[..cut], |e| events.push(e));
    assert_eq!(v.activity, Activity::Stopping(9));
    assert!(v.configure(Gate {
        threshold: 0.0625,
        ..gate
    }));
    assert_eq!(v.activity, Activity::Stopping(3));
    v.ingest(&expected[cut..expected.len() - 2], |e| events.push(e));
    assert_eq!(v.activity, Activity::Stopping(9));
    v.ingest(&expected[expected.len() - 2..], |e| events.push(e));
    let [Event::Start, Event::End(audio)] = events.as_slice() else {
        panic!("unexpected turn boundary");
    };
    assert!(audio[44..] == expected);
}

#[test]
fn live_sustain_edits_keep_true_silence_at_the_longest_endpoint() {
    let mut v = Voice::new(HZ, false).unwrap();
    let mut gate = Gate {
        threshold: 0.125,
        adaptive: false,
        attack_ms: 20,
        end_ms: 2000,
        sustain_ratio: 1.,
        ..Gate::default()
    };
    assert!(v.configure(gate));
    let mut events = Vec::new();
    v.ingest(&frames(1, 6000), |e| events.push(e));
    v.ingest(&frames(99, 0), |_| panic!("early endpoint"));
    for ratio in [1., 0.5, 0.75, 0.5] {
        gate.sustain_ratio = ratio;
        assert!(v.configure(gate));
        assert_eq!(v.activity, Activity::Stopping(99));
    }
    v.ingest(&frames(1, 0), |e| events.push(e));
    assert!(matches!(events.as_slice(), [Event::Start, Event::End(_)]));
}

#[test]
fn lowering_sustain_respects_the_adaptive_floor_and_can_revive_a_soft_tail() {
    let mut v = Voice::new(HZ, false).unwrap();
    let gate = Gate {
        threshold: 0.125,
        adaptive: true,
        attack_ms: 20,
        end_ms: 200,
        sustain_ratio: 1.,
        ..Gate::default()
    };
    assert!(v.configure(gate));
    v.ingest(&frames(150, 3000), |_| panic!("background noise"));
    let mut events = Vec::new();
    v.ingest(&frames(1, 6000), |e| events.push(e));
    v.ingest(&frames(9, 2000), |_| panic!("early endpoint"));
    let lower = Gate {
        threshold: 0.01,
        ..gate
    };
    assert!(v.configure(lower));
    assert_eq!(v.activity, Activity::Stopping(9));
    assert!(v.configure(Gate {
        adaptive: false,
        ..lower
    }));
    assert_eq!(v.activity, Activity::Speaking);
    v.ingest(&frames(10, 0), |e| events.push(e));
    assert!(matches!(events.as_slice(), [Event::Start, Event::End(_)]));
}

#[test]
fn hard_split_preserves_short_and_soft_continuations_through_a_pause() {
    // The first tail is shorter than the attack. The second is softer
    // than the onset and follows a 180 ms pause across the WAV boundary.
    for (ratio, pause, count, amplitude) in [(1., 0, 1, -5000), (0.5, 7, 15, 3000)] {
        let mut v = Voice::new(HZ, false).unwrap();
        assert!(v.configure(Gate {
            threshold: 0.125,
            adaptive: false,
            attack_ms: 60,
            end_ms: 200,
            sustain_ratio: ratio,
            ..Gate::default()
        }));
        let mut first = frames(1000 - pause, 6000);
        first.extend(frames(pause, 0));
        let mut second = frames(if pause == 0 { 0 } else { 2 }, 0);
        second.extend(frames(count, amplitude));
        second.extend(frames(10, 0));
        let mut events = vec![];
        for block in [first.as_slice(), second.as_slice()] {
            for packet in block.chunks(514) {
                v.ingest(packet, |e| events.push(e));
            }
        }
        let [Event::Start, Event::End(a), Event::Start, Event::End(b)] = events.as_slice() else {
            panic!("truncated continuation at sustain ratio {ratio}");
        };
        assert!(a[44..] == first);
        assert!(b[44..] == second);
    }
}

#[test]
fn silence_across_a_hard_split_never_triggers_an_empty_turn_or_an_interrupt() {
    let mut v = Voice::new(HZ, true).unwrap();
    let gate = Gate {
        threshold: 0.125,
        adaptive: false,
        attack_ms: 60,
        end_ms: 200,
        sustain_ratio: 1.,
        ..Gate::default()
    };
    assert!(v.configure(gate));
    let mut ended = 0;
    v.ingest(&frames(992, 6000), |e| {
        assert!(matches!(e, Event::Start | Event::Preview(_)));
    });
    v.ingest(&frames(8, 0), |e| {
        assert!(matches!(e, Event::End(_)));
        ended += 1;
    });
    assert_eq!(ended, 1);
    // Lowering the threshold must not forget the 160 ms already submitted.
    assert!(v.configure(Gate {
        sustain_ratio: 0.5,
        ..gate
    }));
    v.ingest(&frames(2, 0), |_| panic!("silence-only turn"));
    v.ingest(&frames(12, 3000), |_| {
        panic!("soft input after true endpoint")
    });
    v.ingest(&frames(2, 5000), |_| panic!("attack not met"));
    let mut events = vec![];
    v.ingest(&frames(1, 5000), |e| events.push(e));
    v.ingest(&frames(10, 0), |e| events.push(e));
    let [Event::Start, Event::End(data)] = events.as_slice() else {
        panic!("missing independent turn");
    };
    assert_eq!(unpack(data).len(), 23 * FRAME);
}

#[test]
fn shorter_live_endpoint_separates_resumed_speech_even_mid_packet() {
    let mut v = Voice::new(HZ, false).unwrap();
    let gate = Gate {
        threshold: 0.125,
        adaptive: false,
        ..Gate::default()
    };
    assert!(v.configure(gate));
    let mut first = frames(6, 6000);
    first.extend(frames(12, 0));
    let mut second = frames(6, -6000);
    second.extend(frames(10, 0));
    let mut events = vec![];
    v.ingest(&first, |e| events.push(e));
    v.ingest(&second[..300], |_| panic!("old endpoint is 480 ms"));
    assert!(v.configure(Gate {
        end_ms: 200,
        ..gate
    }));
    v.ingest(&second[300..], |e| events.push(e));
    let [Event::Start, Event::End(a), Event::Start, Event::End(b)] = events.as_slice() else {
        panic!("merged turns after endpoint edit");
    };
    assert!(a[44..] == first);
    assert!(b[44..] == second);
}

#[test]
fn shorter_endpoint_rechecks_soft_tail_after_limit_before_any_new_speech() {
    let mut v = Voice::new(HZ, false).unwrap();
    let gate = Gate {
        threshold: 0.125,
        adaptive: false,
        ..Gate::default()
    };
    assert!(v.configure(gate));
    let mut events = vec![];
    v.ingest(&frames(1000, 6000), |e| events.push(e));
    let mut tail = frames(12, 3000);
    tail.extend(frames(7, 0));
    v.ingest(&tail, |_| panic!("not yet audible under previous config"));
    assert!(v.configure(Gate {
        sustain_ratio: 0.5,
        end_ms: 200,
        ..gate
    }));
    // Only the final 140 ms is now silence. The next 60 ms complete it.
    v.ingest(&frames(2, 0), |e| events.push(e));
    assert!(matches!(
        events.as_slice(),
        [Event::Start, Event::End(_), Event::Start]
    ));
    v.ingest(&frames(1, 0), |e| events.push(e));
    tail.extend(frames(3, 0));
    let [_, _, _, Event::End(data)] = events.as_slice() else {
        panic!("rescued tail was lost");
    };
    assert!(data[44..] == tail);
}

#[test]
fn lowering_sustain_rechecks_the_pending_pause_across_wav_boundaries() {
    let mut v = Voice::new(HZ, false).unwrap();
    let gate = Gate {
        threshold: 0.125,
        adaptive: false,
        end_ms: 200,
        ..Gate::default()
    };
    assert!(v.configure(gate));
    let mut events = vec![];
    v.ingest(&frames(991, 6000), |e| events.push(e));
    v.ingest(&frames(7, 3000), |e| events.push(e));
    v.ingest(&frames(2, 0), |e| events.push(e));
    assert!(v.configure(Gate {
        sustain_ratio: 0.5,
        ..gate
    }));
    v.ingest(&frames(2, 0), |e| events.push(e));
    v.ingest(&frames(3, 3000), |e| events.push(e));
    v.ingest(&frames(10, 0), |e| events.push(e));
    let [Event::Start, Event::End(_), Event::Start, Event::End(data)] = events.as_slice() else {
        panic!("soft speech after the WAV boundary was lost");
    };
    let mut second = frames(2, 0);
    second.extend(frames(3, 3000));
    second.extend(frames(10, 0));
    assert!(data[44..] == second);
}

#[test]
fn resampler_ring_out_cannot_interrupt_after_a_long_tone_ends() {
    for hz in [8000, 16000, 24000, 32000, 44100, 48000, 96000] {
        let mut v = Voice::new(hz, false).unwrap();
        let second = tone(hz, 440, hz);
        let mut events = Vec::new();
        for _ in 0..20 {
            for packet in second.chunks(1024) {
                v.ingest(packet, |event| events.push(event));
            }
        }
        let [Event::Start, Event::End(data)] = events.as_slice() else {
            panic!("missing 20 s WAV at {hz} Hz");
        };
        assert_eq!(unpack(data).len(), 20 * HZ);
        // Even a later threshold edit must see digital silence here, not
        // a slice of the tone already submitted in the previous segment.
        v.ingest(&vec![0; hz / 25], |_| panic!("false start at {hz} Hz"));
        assert_eq!(v.pause_rms[0], 0., "residual energy at {hz} Hz");
        v.ingest(&vec![0; hz], |_| panic!("unexpected tail at {hz} Hz"));
        assert_eq!(v.activity, Activity::Quiet);
    }
}

#[test]
fn real_soft_continuation_preserves_the_unbroken_filter_waveform() {
    for hz in [8000, 44100, 48000] {
        let input_frame = hz / 50;
        let warmup = 12000_i16.to_le_bytes().repeat(10 * input_frame);
        let mut tail = (-2600_i16).to_le_bytes().repeat(input_frame);
        tail.extend(0_i16.to_le_bytes().repeat(6 * input_frame));
        tail.extend(2500_i16.to_le_bytes().repeat(5 * input_frame));
        tail.extend(0_i16.to_le_bytes().repeat(15 * input_frame));
        let run = |blocks| {
            let mut v = Voice::new(hz, false).unwrap();
            assert!(v.configure(Gate {
                threshold: 0.125,
                adaptive: false,
                sustain_ratio: 0.5,
                end_ms: 200,
                ..Gate::default()
            }));
            let mut events = vec![];
            for _ in 0..blocks {
                v.ingest(&warmup, |event| events.push(event));
            }
            // Split the filter transient and the fractional resampling phase
            // across many transport packets, including single input samples.
            for packet in tail[..128].chunks(2).chain(tail[128..].chunks(514)) {
                v.ingest(packet, |event| events.push(event));
            }
            events
        };
        // The short reference crosses no WAV limit. Its FIR context at
        // 200 ms is identical to the long recording's context at 20 s.
        let reference = run(1);
        let split = run(100);
        let [Event::Start, Event::End(joined)] = reference.as_slice() else {
            panic!("invalid reference at {hz} Hz");
        };
        let [Event::Start, Event::End(_), Event::Start, Event::End(part)] = split.as_slice() else {
            panic!("lost soft continuation at {hz} Hz");
        };
        assert!(
            part[44..] == joined[44 + 10 * FRAME * 2..],
            "discontinuous PCM at {hz} Hz"
        );
    }
}

#[test]
fn first_pause_level_after_a_split_matches_fresh_input_at_every_rate() {
    for hz in [8000, 16000, 24000, 32000, 44100, 48000, 96000] {
        let mut live = Voice::new(hz, false).unwrap();
        let mut fresh = Voice::new(hz, false).unwrap();
        let gate = Gate {
            adaptive: false,
            threshold: 0.125,
            ..Gate::default()
        };
        assert!(live.configure(gate) && fresh.configure(gate));
        let loud = 12000_i16.to_le_bytes().repeat(hz);
        for _ in 0..20 {
            live.ingest(&loud, |_| {});
        }
        // Keep the new signal nonzero and vary individual input samples.
        // The first few filtered values depend on both sides of the cut.
        let input = sequence(0x3d9e)
            .take(hz / 50)
            .flat_map(|x| ((x as i16) / 12).to_le_bytes())
            .collect::<Vec<_>>();
        fresh.ingest(&input, |_| panic!("below onset threshold"));
        for sample in input.chunks(2) {
            live.ingest(sample, |_| panic!("unexpected continuation at {hz} Hz"));
        }
        assert_eq!(live.activity, Activity::Stopping(1));
        assert_eq!(live.pause_rms[0], frame_rms(&fresh.frame, 0), "{hz} Hz");
    }
}

// The former native path fed each sample through the resampler's frame
// accumulator. Keep it as a reference for bit identity and timing.
fn scalar_ingest(voice: &mut Voice, bytes: &[u8], mut emit: impl FnMut(Event)) {
    for pair in bytes.as_chunks::<2>().0 {
        voice.push(i16::from_le_bytes(*pair), &mut emit);
    }
}

#[test]
fn native_packets_match_scalar_samples_at_splits_and_partial_frames() {
    let mut bytes = tone(HZ, 707, 22 * HZ);
    bytes.extend(frames(50, 0));
    let mut voice = Voice::new(HZ, true).unwrap();
    let mut scalar = Vec::new();
    for packet in bytes.chunks(2 * (FRAME + 1)) {
        scalar_ingest(&mut voice, packet, |event| {
            scalar.push(match event {
                Event::TooLong => panic!("legacy streams split at the WAV limit"),
                Event::Start => Vec::new(),
                Event::Preview(data) | Event::End(data) => data,
            });
        });
    }
    assert!(scalar == segment(HZ, &bytes, &[1, FRAME - 2, FRAME + 1, FRAME * 4]));
}

#[test]
#[ignore = "release timing of the 16 kHz PCM path"]
fn native_packet_perf() {
    const N: usize = 20000;
    let packet = tone(HZ, 707, FRAME);
    let mut times = [Vec::new(), Vec::new()];
    for round in 0..10 {
        for mode in [round % 2, 1 - round % 2] {
            let mut voice = Voice::new(HZ, true).unwrap();
            let mut events = 0;
            let mut emit = |event| {
                std::hint::black_box(event);
                events += 1;
            };
            let start = std::time::Instant::now();
            for _ in 0..N {
                let chunk = std::hint::black_box(&packet);
                if mode == 0 {
                    scalar_ingest(&mut voice, chunk, &mut emit);
                } else {
                    voice.ingest(chunk, &mut emit);
                }
            }
            times[mode].push(start.elapsed().as_nanos() / N as u128);
            assert_eq!(events, 420);
        }
    }
    for time in &mut times {
        time.sort_unstable();
    }
    eprintln!(
        "20ms mono PCM, 16 kHz, 10 x {N} packets, wall ns/packet, scalar={:?} batched={:?}",
        times[0], times[1]
    );
}
