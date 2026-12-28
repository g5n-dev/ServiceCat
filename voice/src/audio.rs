//! Streaming PCM16 input. The resampler and endpoint detector keep their state
//! across WebSocket packets. No buffering or allocation per input sample.
use servicecat_voice::pipeline::{Frame, Stage, accepts_preview, advance};
use std::collections::VecDeque;
use std::f64::consts::PI;
use std::sync::OnceLock;

const HZ: usize = 16000;
const FRAME: usize = HZ / 50;
const MAX_END_MS: u16 = 2000;
const MAX_PAUSE_FRAMES: usize = MAX_END_MS as usize / 20;
const TAPS: usize = 32;
const PHASES: usize = 128;

fn table(rate: usize) -> Vec<[f32; TAPS]> {
    let cutoff = 0.455 * (HZ as f64 / rate as f64).min(1.);
    (0..PHASES)
        .map(|phase| {
            let mut coefficients = [0.0; TAPS];
            let mut sum = 0.;
            for (i, c) in coefficients.iter_mut().enumerate() {
                let x = i as f64 - (TAPS / 2) as f64 + phase as f64 / PHASES as f64;
                let win = 0.5 + 0.5 * (2. * PI * x / TAPS as f64).cos();
                let sinc = if x == 0. {
                    2. * cutoff
                } else {
                    (2. * PI * cutoff * x).sin() / (PI * x)
                };
                *c = (sinc * win) as f32;
                sum += *c;
            }
            for c in &mut coefficients {
                *c /= sum;
            }
            coefficients
        })
        .collect()
}

pub enum Event {
    Start,
    Preview(Vec<u8>),
    End(Vec<u8>),
    TooLong,
}

#[derive(serde::Deserialize, Clone, Copy)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Gate {
    pub threshold: f32,
    pub attack_ms: u16,
    pub end_ms: u16,
    pub adaptive: bool,
    pub noise_multiplier: f32,
    pub noise_ceiling: f32,
    pub sustain_ratio: f32,
}
impl Default for Gate {
    fn default() -> Self {
        Self {
            threshold: 0.012,
            attack_ms: 60,
            end_ms: 480,
            adaptive: true,
            noise_multiplier: 2.8,
            noise_ceiling: 0.09,
            sustain_ratio: 1.0,
        }
    }
}
impl Gate {
    fn onset(self, noise: f32) -> f32 {
        if self.adaptive {
            // The ceiling limits only the noise estimate. A higher explicit
            // threshold still wins, just as it does with adaptation off.
            (noise * self.noise_multiplier)
                .min(self.noise_ceiling)
                .max(self.threshold)
        } else {
            self.threshold
        }
    }
}
fn filter(values: &[f32], coefficients: &[f32; TAPS], first: usize) -> i16 {
    let mut sum = [0f32; 4];
    for i in first..TAPS {
        sum[i % 4] += values[i] * coefficients[i];
    }
    sum.iter().sum::<f32>() as i16
}
fn power(s: i16) -> i64 {
    i64::from(i32::from(s).pow(2))
}
fn frame_rms(frame: &[i16], correction: i64) -> f32 {
    debug_assert_eq!(frame.len(), FRAME);
    // PCM16 squares fit i32, but a whole window needs a wider sum.
    // Exact accumulation keeps equal-energy frames on the same side of
    // both strict thresholds regardless of sample order.
    let energy = frame.iter().copied().map(power).sum::<i64>() + correction;
    ((energy as f64 / FRAME as f64).sqrt() / 32768.) as f32
}
// Each candidate is timed in complete 20 ms analysis windows, independently
// of transport chunks. Only established speech can use the sustain threshold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Activity {
    Quiet,
    Starting(u16),
    Speaking,
    Stopping(u16),
}
pub struct Voice {
    gate: Gate,
    rate: usize,
    history: [f32; TAPS * 2],
    // At the WAV limit, old input still contributes to the first few
    // output samples. Keep continuous PCM but exclude it from new activity.
    after_split: bool,
    gate_correction: i64,
    position: usize,
    phase: usize,
    kernel: &'static [[f32; TAPS]],
    frame: [i16; FRAME],
    index: usize,
    prefix: VecDeque<i16>,
    speech: Vec<i16>,
    noise: f32,
    activity: Activity,
    // Only the first n levels are live in Stopping(n). The candidate
    // pause can outlast its WAV, so retain RMS values, not previous PCM.
    pause_rms: [f32; MAX_PAUSE_FRAMES],
    // A hard WAV split does not end acoustic activity. Wait for actual
    // continuation before announcing another segment to the recognizer.
    stage: Stage,
    endpoints_only: bool,
    previews: bool,
    next: usize,
}
impl Voice {
    pub fn new(rate: usize, previews: bool) -> Option<Self> {
        // The finite rate set bounds coefficient memory across all streams.
        static TABLES: [OnceLock<Vec<[f32; TAPS]>>; 7] = [const { OnceLock::new() }; 7];
        let slot = [8000, 16000, 24000, 32000, 44100, 48000, 96000]
            .iter()
            .position(|r| *r == rate)?;
        let kernel = TABLES[slot].get_or_init(|| table(rate));
        Some(Self {
            gate: Gate::default(),
            rate,
            kernel,
            position: 0,
            phase: 0,
            index: 0,
            history: [0.; TAPS * 2],
            after_split: false,
            gate_correction: 0,
            frame: [0; FRAME],
            prefix: VecDeque::with_capacity(FRAME * 14),
            speech: Vec::with_capacity(4 * HZ),
            noise: 0.003,
            activity: Activity::Quiet,
            pause_rms: [0.; MAX_PAUSE_FRAMES],
            stage: Stage::Idle,
            endpoints_only: false,
            previews,
            next: HZ,
        })
    }
    // Opt in only when the caller can receive a 60 s WAV and understands
    // overflow. Older clients expect an independent WAV every 20 seconds.
    pub fn require_endpoint(&mut self) {
        self.endpoints_only = true;
    }
    pub fn configure(&mut self, gate: Gate) -> bool {
        if !(0.003..=0.2).contains(&gate.threshold)
            || !(1.0..=8.0).contains(&gate.noise_multiplier)
            || !(0.003..=0.2).contains(&gate.noise_ceiling)
            || !(0.5..=1.0).contains(&gate.sustain_ratio)
            || !(20..=500).contains(&gate.attack_ms)
            || !(200..=MAX_END_MS).contains(&gate.end_ms)
            || !gate.attack_ms.is_multiple_of(20)
            || !gate.end_ms.is_multiple_of(20)
        {
            return false;
        }
        // Counts from the previous threshold cannot establish a new onset.
        // Keep only the normal 200 ms pre-roll. Do not truncate speech that
        // has already started. Noise is fixed throughout a candidate, so
        // edits to inactive or capped controls need not reset its count.
        if matches!(self.activity, Activity::Quiet | Activity::Starting(_))
            && (self.gate.threshold != gate.threshold
                || self.gate.adaptive != gate.adaptive
                || self.gate.onset(self.noise) != gate.onset(self.noise)
                || self.gate.attack_ms != gate.attack_ms)
        {
            self.activity = Activity::Quiet;
            let excess = self.prefix.len().saturating_sub(FRAME * 10);
            self.prefix.drain(..excess);
        }
        // A lower sustain threshold can turn a pending pause back into
        // speech. Count only the trailing quiet frames, never replay audio
        // or reconsider completed turns. At most 99 frames are pending.
        if let Activity::Stopping(n) = self.activity {
            let sustain = gate.onset(self.noise) * gate.sustain_ratio;
            let levels = &mut self.pause_rms[..usize::from(n)];
            if sustain < self.gate.onset(self.noise) * self.gate.sustain_ratio
                && let Some(last) = levels.iter().rposition(|&level| level > sustain)
            {
                let quiet = levels.len() - last - 1;
                levels.copy_within(last + 1.., 0);
                self.activity = if quiet == 0 {
                    Activity::Speaking
                } else {
                    Activity::Stopping(quiet as u16)
                };
            }
        }
        self.gate = gate;
        true
    }
    pub fn ingest(&mut self, bytes: &[u8], mut emit: impl FnMut(Event)) {
        // A live edit may have shortened the endpoint below the current
        // pause. Close it before a new voiced frame could erase that pause.
        if let Activity::Stopping(n) = self.activity
            && n * 20 >= self.gate.end_ms
        {
            self.segment(n, &mut emit);
        }
        let mut samples = bytes.as_chunks::<2>().0;
        if self.rate == HZ {
            // No resampling or split correction at native rate. Fill contiguous
            // frame fragments in one pass even when packets straddle frames.
            while !samples.is_empty() {
                let n = (FRAME - self.index).min(samples.len());
                let (head, tail) = samples.split_at(n);
                let dest = &mut self.frame[self.index..self.index + n];
                for (sample, pair) in dest.iter_mut().zip(head) {
                    *sample = i16::from_le_bytes(*pair);
                }
                samples = tail;
                self.index += n;
                if self.index == FRAME {
                    self.complete_frame(&mut emit);
                }
            }
            return;
        }
        for pair in samples {
            let sample = i16::from_le_bytes(*pair);
            let pos = self.position;
            self.history[pos] = sample as f32;
            self.history[pos + TAPS] = sample as f32;
            self.position = (pos + 1) % TAPS;
            self.phase += HZ;
            while self.phase >= self.rate {
                self.phase -= self.rate;
                let coefficients = &self.kernel[self.phase * PHASES / HZ];
                let values = &self.history[self.position..self.position + TAPS];
                let pcm = filter(values, coefficients, 0);
                self.push(pcm, &mut emit)
            }
        }
    }
    #[cold]
    fn measure_fresh_input(&mut self, pcm: i16) {
        // Supported rates all have an integral number of samples per 20 ms.
        let fresh = ((self.index + 1) * self.rate).div_ceil(HZ);
        if fresh >= TAPS {
            self.after_split = false;
            return;
        }
        let coefficients = &self.kernel[self.phase * PHASES / HZ];
        let values = &self.history[self.position..self.position + TAPS];
        self.gate_correction += power(filter(values, coefficients, TAPS - fresh)) - power(pcm);
    }
    fn push(&mut self, sample: i16, emit: &mut impl FnMut(Event)) {
        if self.after_split {
            self.measure_fresh_input(sample);
        }
        self.frame[self.index] = sample;
        self.index += 1;
        if self.index == FRAME {
            self.complete_frame(emit);
        }
    }
    fn complete_frame(&mut self, emit: &mut impl FnMut(Event)) {
        self.index = 0;
        let rms = frame_rms(&self.frame, std::mem::take(&mut self.gate_correction));
        let threshold = self.gate.onset(self.noise);
        if let Activity::Quiet | Activity::Starting(_) = self.activity {
            if self.prefix.len() >= FRAME * (10 + (self.gate.attack_ms as usize / 20)) {
                self.prefix.drain(..FRAME);
            }
            self.prefix.extend(self.frame);
            if rms <= threshold {
                self.activity = Activity::Quiet;
                self.noise = self.noise * 0.96 + rms * 0.04;
                return;
            }
            let frames = match self.activity {
                Activity::Starting(n) => n + 1,
                _ => 1,
            };
            if frames * 20 < self.gate.attack_ms {
                self.activity = Activity::Starting(frames);
                return;
            }
            self.speech.extend(self.prefix.drain(..));
            self.activity = Activity::Speaking;
            self.segment(0, emit);
            return;
        }
        self.speech.extend_from_slice(&self.frame);
        let silence = if rms > threshold * self.gate.sustain_ratio {
            self.activity = Activity::Speaking;
            0
        } else {
            let frames = match self.activity {
                Activity::Stopping(n) => n + 1,
                _ => 1,
            };
            self.pause_rms[usize::from(frames) - 1] = rms;
            self.activity = Activity::Stopping(frames);
            frames
        };
        self.segment(silence, emit);
    }
    fn segment(&mut self, silence: u16, emit: &mut impl FnMut(Event)) {
        // Include a soft tail rescued by a live sustain edit, even when
        // the next frame itself is quiet. Never submit a silence-only WAV.
        if self.stage == Stage::Idle && self.speech.len() > usize::from(silence) * FRAME {
            self.stage = advance(self.stage, Frame::Cascade);
            self.next = HZ + FRAME * 10;
            emit(Event::Start);
        }
        let ended = silence * 20 >= self.gate.end_ms;
        if self.endpoints_only && !ended && self.speech.len() >= 60 * HZ {
            self.speech.clear();
            self.stage = Stage::Idle;
            self.activity = Activity::Quiet;
            emit(Event::TooLong);
        } else if ended || (!self.endpoints_only && self.speech.len() >= 20 * HZ) {
            if advance(self.stage, Frame::Final) == Stage::Workspace {
                emit(Event::End(wav(&self.speech)));
                self.stage = Stage::Idle;
            }
            self.speech.clear();
            if ended {
                self.activity = Activity::Quiet;
            } else if self.rate != HZ {
                self.after_split = true;
            }
        } else if self.previews
            && self.speech.len() < 20 * HZ
            && self.speech.len() >= self.next
            && silence < 8
            && accepts_preview(self.stage)
        {
            self.stage = advance(self.stage, Frame::Preview);
            self.next = self.speech.len() + HZ;
            emit(Event::Preview(wav(&self.speech)));
        }
    }
}

#[cfg(test)]
mod stream_tests;
fn wav(samples: &[i16]) -> Vec<u8> {
    // Previews include all speech so far. Write PCM directly into the outgoing
    // frame instead of allocating and flushing a second sample-sized buffer.
    static HEADER: OnceLock<Vec<u8>> = OnceLock::new();
    let header = HEADER.get_or_init(|| {
        hound::WavSpec {
            channels: 1,
            sample_rate: HZ as u32,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        }
        .into_header_for_infinite_file()
    });
    let size = std::mem::size_of_val(samples);
    let mut data = vec![0; header.len() + size];
    data[..header.len()].copy_from_slice(header);
    data[4..8].copy_from_slice(&((36 + size) as u32).to_le_bytes());
    data[40..44].copy_from_slice(&(size as u32).to_le_bytes());
    for (pair, sample) in data[44..].as_chunks_mut::<2>().0.iter_mut().zip(samples) {
        *pair = sample.to_le_bytes();
    }
    data
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    fn pcm(n: usize, amp: f32) -> Vec<u8> {
        (0..n)
            .flat_map(|i| ((i as f32 * 0.091).sin().mul_add(amp, 0.) as i16).to_le_bytes())
            .collect()
    }
    #[test]
    fn segments_at_all_supported_rates() {
        for hz in [8000, 16000, 24000, 32000, 44100, 48000, 96000] {
            let mut v = Voice::new(hz, true).unwrap();
            let mut events = vec![];
            for piece in [pcm(hz / 2, 64.), pcm(2 * hz, 8000.), pcm(hz, 0.)] {
                for chunk in piece.chunks(514) {
                    v.ingest(chunk, |e| events.push(e));
                }
            }
            assert!(matches!(
                events.as_slice(),
                [
                    Event::Start,
                    Event::Preview(_),
                    Event::Preview(_),
                    Event::End(_)
                ]
            ));
            if let Event::End(wav) = events.last().unwrap() {
                let reader = hound::WavReader::new(Cursor::new(wav)).unwrap();
                assert_eq!(reader.spec().sample_rate, 16000);
                assert!((42000..44400).contains(&reader.duration()));
            }
        }
    }
    #[test]
    fn reject_noise_and_short_clicks() {
        let mut v = Voice::new(48000, false).unwrap();
        for piece in [pcm(48000, 80.), pcm(1440, 5000.), pcm(96000, 80.)] {
            v.ingest(&piece, |_| panic!("background noise triggered speech"))
        }
        assert!(Voice::new(0, false).is_none())
    }
    #[test]
    fn gate_changes_at_frame_boundary() {
        let mut v = Voice::new(16000, false).unwrap();
        assert!(v.configure(Gate {
            threshold: 0.1,
            attack_ms: 160,
            end_ms: 300,
            adaptive: false,
            ..Gate::default()
        }));
        v.ingest(&pcm(16000, 1000.), |_| panic!("below configured threshold"));
        v.ingest(&pcm(320 * 7, 9000.), |_| panic!("too early"));
        let mut started = false;
        v.ingest(&pcm(320, 9000.), |e| started = matches!(e, Event::Start));
        assert!(started);
        v.ingest(&pcm(320 * 14, 0.), |_| panic!("early endpoint"));
        let mut ended = false;
        v.ingest(&pcm(320, 0.), |e| ended = matches!(e, Event::End(_)));
        assert!(ended);
    }
    #[test]
    fn live_gate_counts_only_frames_matching_the_new_onset() {
        let mut voice = Voice::new(16000, false).unwrap();
        let mut gate = Gate {
            threshold: 0.01,
            adaptive: false,
            attack_ms: 500,
            end_ms: 200,
            ..Gate::default()
        };
        assert!(voice.configure(gate));
        voice.ingest(&pcm(FRAME * 20, 1200.), |_| panic!("too early"));
        gate.threshold = 0.1;
        gate.attack_ms = 60;
        assert!(voice.configure(gate));
        voice.ingest(&pcm(FRAME * 2, 9000.), |_| panic!("stale onset"));
        let mut started = false;
        voice.ingest(&pcm(FRAME, 9000.), |e| started = matches!(e, Event::Start));
        assert!(started);
    }
    #[test]
    fn shorter_live_attack_trims_old_audio_but_preserves_an_active_turn() {
        let mut voice = Voice::new(16000, false).unwrap();
        let mut gate = Gate {
            attack_ms: 500,
            end_ms: 200,
            ..Gate::default()
        };
        assert!(voice.configure(gate));
        voice.ingest(&pcm(FRAME * 40, 0.), |_| panic!("silence"));
        gate.attack_ms = 40;
        assert!(voice.configure(gate));
        voice.ingest(&pcm(FRAME * 2, 9000.), |e| {
            assert!(matches!(e, Event::Start))
        });
        assert_eq!(voice.speech.len(), FRAME * 12);
        gate.attack_ms = 100;
        assert!(voice.configure(gate));
        let mut ended = false;
        voice.ingest(&pcm(FRAME * 10, 0.), |e| {
            if let Event::End(bytes) = e {
                assert_eq!(bytes.len(), 44 + FRAME * 22 * 2);
                ended = true;
            }
        });
        assert!(ended);
    }
    #[test]
    fn bounded_utterances() {
        let mut v = Voice::new(16000, false).unwrap();
        let mut ended = 0;
        v.ingest(&pcm(22 * 16000, 3000.), |e| {
            if let Event::End(data) = e {
                ended += 1;
                assert_eq!(data.len(), 44 + 20 * HZ * 2);
            }
        });
        assert_eq!(ended, 1)
    }
    #[test]
    #[ignore]
    fn perf() {
        let mut v = Voice::new(48000, true).unwrap();
        let block = pcm(960, 3000.);
        let mut timings = Vec::with_capacity(20000);
        let mut events = 0;
        for _ in 0..20000 {
            let start = std::time::Instant::now();
            v.ingest(std::hint::black_box(&block), |e| {
                std::hint::black_box(e);
                events += 1;
            });
            timings.push(start.elapsed().as_nanos())
        }
        timings.sort_unstable();
        eprintln!(
            "20ms mono PCM per packet, 48 kHz -> 16 kHz, n=20000, CPU time/packet (ns): median={} p95={} p99={} events={events}",
            timings[9999], timings[18999], timings[19799]
        );
        assert!(events > 300)
    }

    #[test]
    fn soft_tail_can_recover_without_opening_a_new_utterance() {
        let mut v = Voice::new(HZ, false).unwrap();
        let gate = Gate {
            threshold: 0.1,
            adaptive: false,
            attack_ms: 40,
            end_ms: 200,
            sustain_ratio: 0.6,
            ..Gate::default()
        };
        assert!(v.configure(gate));
        v.ingest(&pcm(FRAME * 14, 3600.), |_| {
            panic!("weak sound opened a turn")
        });
        assert_eq!(v.activity, Activity::Quiet);
        v.ingest(&pcm(FRAME, 8000.), |_| panic!("onset too early"));
        assert_eq!(v.activity, Activity::Starting(1));
        v.ingest(&pcm(FRAME, 8000.), |e| assert!(matches!(e, Event::Start)));
        v.ingest(&pcm(FRAME * 9, 0.), |_| panic!("short pause"));
        assert_eq!(v.activity, Activity::Stopping(9));
        v.ingest(&pcm(FRAME * 20, 3600.), |_| panic!("tail was clipped"));
        assert_eq!(v.activity, Activity::Speaking);
        assert!(v.configure(Gate {
            sustain_ratio: 1.,
            ..gate
        }));
        let mut ends = 0;
        v.ingest(&pcm(FRAME * 14, 3600.), |e| {
            assert!(matches!(e, Event::End(_)));
            ends += 1
        });
        assert_eq!(ends, 1);
        assert_eq!(v.activity, Activity::Quiet);
    }

    #[test]
    fn invalid_sustain_cannot_partially_mutate_the_gate() {
        let mut v = Voice::new(HZ, false).unwrap();
        for ratio in [0., 0.499, 1.01, f32::NAN, f32::INFINITY] {
            assert!(!v.configure(Gate {
                threshold: 0.18,
                sustain_ratio: ratio,
                ..Gate::default()
            }));
            assert_eq!(v.gate.threshold, Gate::default().threshold);
        }
    }
}
