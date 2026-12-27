//! FFmpeg 6.1 can report a final FLAC checksum failure on stderr and
//! still exit successfully with only a prefix on stdout, even with -xerror.
//! Callers set -v error, poll this alongside stdout and kill on drop.
use std::io;
use tokio::{io::AsyncReadExt, process::ChildStderr};

pub async fn check_decode(mut errors: ChildStderr) -> io::Result<()> {
    // One byte suffices. Never buffer, parse or publish untrusted diagnostics.
    if errors.read(&mut [0]).await? != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "audio decoder reported an error",
        ));
    }
    Ok(())
}
