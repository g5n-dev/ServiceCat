//! WAV framing shared by transcription and acoustic analysis.

use std::io::Read;

#[derive(Debug)]
pub(crate) struct InvalidWave;

pub(crate) struct Wave<'a> {
    riff: &'a [u8],
    format: &'a [u8],
    audio: &'a [u8],
}

impl Wave<'_> {
    // The generic reader does not skip the RIFF pad after odd-length chunks
    // and consumes just four bytes of a fact chunk. Give it only the verified
    // format and data chunks, without copying or rescanning metadata.
    pub(crate) fn reader(&self) -> hound::Result<hound::WavReader<impl Read + '_>> {
        hound::WavReader::new(self.riff.chain(self.format).chain(self.audio))
    }

    pub(crate) fn samples(&self) -> &[u8] {
        &self.audio[8..]
    }

    // Count container bytes as well as valid bits: a 24-bit extensible
    // container with 16 valid bits is not a sequence of packed i16s.
    pub(crate) fn packed_pcm16(
        &self,
        reader: &hound::WavReader<impl Read>,
    ) -> Option<impl ExactSizeIterator<Item = i16> + '_> {
        let spec = reader.spec();
        if spec.bits_per_sample != 16
            || spec.sample_format != hound::SampleFormat::Int
            || self.samples().len() != reader.len() as usize * 2
        {
            return None;
        }
        Some(
            self.samples()
                .as_chunks::<2>()
                .0
                .iter()
                .copied()
                .map(i16::from_le_bytes),
        )
    }
}

// Hound stops at the first data header, does not check the RIFF extent,
// and rounds block alignment down to whole bytes per channel. Check the
// container before trusting its frame count or attributing samples to roles.
pub(crate) fn validate(bytes: &[u8]) -> Result<Wave<'_>, InvalidWave> {
    let mut rest = bytes;
    if hound::read_wave_header(&mut rest).map_err(|_| InvalidWave)? != bytes.len() as u64 {
        return Err(InvalidWave);
    }
    let mut format = None;
    let mut frame_bytes = None;
    let mut audio = None;
    while !rest.is_empty() {
        let (header, body) = rest.split_at_checked(8).ok_or(InvalidWave)?;
        let length = u32::from_le_bytes(header[4..].try_into().map_err(|_| InvalidWave)?) as usize;
        let (chunk, tail) = body.split_at_checked(length).ok_or(InvalidWave)?;
        match &header[..4] {
            b"fmt " => {
                if format.is_some() || chunk.len() < 16 {
                    return Err(InvalidWave);
                }
                let channels = u16::from_le_bytes([chunk[2], chunk[3]]);
                let width = u16::from_le_bytes([chunk[12], chunk[13]]);
                if channels == 0 || width == 0 || !width.is_multiple_of(channels) {
                    return Err(InvalidWave);
                }
                // For integer PCM, float and WAVE extensible, each frame is a
                // whole set of channel samples. Other codecs use their own framing.
                let codec = u16::from_le_bytes([chunk[0], chunk[1]]);
                if matches!(codec, 1 | 3 | 0xfffe) {
                    frame_bytes = Some(usize::from(width));
                }
                // Hound consumes exactly 40 bytes for WAVEFORMATEXTENSIBLE.
                // Extension padding must never be interpreted as more chunks.
                let size = if codec == 0xfffe {
                    length.min(40)
                } else {
                    length
                };
                format = Some(&rest[..8 + size]);
            }
            b"data" if format.is_some() && audio.is_none() => {
                if frame_bytes.is_some_and(|n| !length.is_multiple_of(n)) {
                    return Err(InvalidWave);
                }
                audio = Some(&rest[..8 + length]);
            }
            b"fact" if length < 4 => return Err(InvalidWave),
            b"data" | b"\0\0\0\0" => return Err(InvalidWave),
            _ => {}
        }
        // A single alignment byte may be omitted at the end of an 8-bit WAV.
        rest = if length % 2 == 1 && !tail.is_empty() {
            &tail[1..]
        } else {
            tail
        };
    }
    Ok(Wave {
        riff: &bytes[..12],
        format: format.ok_or(InvalidWave)?,
        audio: audio.ok_or(InvalidWave)?,
    })
}

#[cfg(test)]
mod tests {
    use super::validate;

    fn chunk(id: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut bytes = id.to_vec();
        bytes.extend((payload.len() as u32).to_le_bytes());
        bytes.extend(payload);
        if !payload.len().is_multiple_of(2) {
            bytes.push(0);
        }
        bytes
    }

    fn wave(chunks: &[&[u8]]) -> Vec<u8> {
        let mut body = b"WAVE".to_vec();
        for bytes in chunks {
            body.extend(*bytes);
        }
        chunk(b"RIFF", &body)
    }

    fn stereo_format(codec: u16, bits: u16) -> Vec<u8> {
        let align = 2 * bits / 8;
        let mut fmt = codec.to_le_bytes().to_vec();
        fmt.extend(2u16.to_le_bytes());
        fmt.extend(16000u32.to_le_bytes());
        fmt.extend((16000 * u32::from(align)).to_le_bytes());
        fmt.extend(align.to_le_bytes());
        fmt.extend(bits.to_le_bytes());
        if codec == 0xfffe {
            fmt.extend(22u16.to_le_bytes());
            fmt.extend(bits.to_le_bytes());
            fmt.extend(3u32.to_le_bytes()); // left/right speaker mask
            fmt.extend([1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113]); // PCM subtype
        }
        chunk(b"fmt ", &fmt)
    }

    #[test]
    fn tail_padding_or_metadata_cannot_complete_a_partial_stereo_frame() {
        for (codec, bits) in [(1, 8), (1, 16), (3, 32), (0xfffe, 24)] {
            let fmt = stereo_format(codec, bits);
            let width = usize::from(bits / 8);
            let frames = vec![0; 4 * width];
            let metadata = chunk(b"JUNK", b"abc");
            let complete = wave(&[&fmt, &chunk(b"data", &frames), &metadata]);
            validate(&complete).unwrap();
            let reader = hound::WavReader::new(&complete[..]).unwrap();
            assert_eq!(reader.duration(), 2);
            assert_eq!(reader.spec().bits_per_sample, bits);
            for missing in 1..2 * width {
                let short = chunk(b"data", &frames[..frames.len() - missing]);
                // Both RIFF and chunk lengths are internally consistent.
                // Neither a pad byte nor the next chunk belongs to the samples.
                let incomplete = wave(&[&fmt, &short, &metadata]);
                assert!(
                    validate(&incomplete).is_err(),
                    "{codec:#x} {bits}-bit missing {missing}"
                );
            }
        }
    }

    #[test]
    fn valid_bits_alone_cannot_select_the_packed_pcm_decoder() {
        let mut fmt = stereo_format(0xfffe, 24);
        fmt[26..28].copy_from_slice(&16u16.to_le_bytes());
        let bytes = wave(&[&fmt, &chunk(b"data", &[1; 12])]);
        let verified = validate(&bytes).unwrap();
        let reader = verified.reader().unwrap();
        assert_eq!(reader.spec().bits_per_sample, 16);
        assert_eq!(reader.duration(), 2);
        assert!(verified.packed_pcm16(&reader).is_none());
    }

    #[test]
    fn extended_format_padding_cannot_be_reinterpreted_as_an_audio_chunk() {
        let mut fmt = stereo_format(0xfffe, 16);
        fmt.extend(chunk(b"data", &[0; 4]));
        let size = (fmt.len() - 8) as u32;
        fmt[4..8].copy_from_slice(&size.to_le_bytes());
        let pcm = [1, 2, 3, 4, 5, 6, 7, 8];
        let bytes = wave(&[&fmt, &chunk(b"data", &pcm)]);
        let verified = validate(&bytes).unwrap();
        assert_eq!(verified.samples(), pcm);
        let reader = verified.reader().unwrap();
        assert_eq!(reader.duration(), 2);
        let samples = reader
            .into_samples::<i16>()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(samples, [513, 1027, 1541, 2055]);
    }

    #[test]
    fn ambiguous_audio_order_or_trailing_chunk_corruption_rejects_the_whole_recording() {
        let fmt = stereo_format(1, 16);
        let data = chunk(b"data", &[0; 8]);
        let info = chunk(b"LIST", b"INFO");
        validate(&wave(&[&info, &fmt, &data, &info])).unwrap();
        for bad in [
            wave(&[&data, &fmt]),
            wave(&[&fmt, &fmt, &data]),
            wave(&[&fmt, &data, &data]),
            wave(&[&fmt, &data, &fmt]),
            wave(&[&fmt, &chunk(b"fact", &[0; 3]), &data]),
            wave(&[&fmt, &info]),
            wave(&[&fmt, &data, b"LIST"]),
            wave(&[&fmt, &data, &info[..info.len() - 2]]),
        ] {
            assert!(validate(&bad).is_err());
        }
    }
}
