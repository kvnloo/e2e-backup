//! Screen recordings, made by the device's own `screenrecord`.

use super::adb::{Device, Shell, said};
use crate::call::Call;
use crate::types::{DriverFailure, Outcome, VideoStartParams, VideoStopResult};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

const PID: &str = "e2e-pid=";
const POLL: Duration = Duration::from_millis(20);
/// The encoder starts in well under a second, and a busy emulator takes a few.
const FIRST_FRAME: Duration = Duration::from_secs(10);
/// The largest index an hour of video has, and far more than any test records.
const MOST_INDEX: u64 = 64 << 20;

/// A recording in progress. Ending it is done in steps that can each be asked for again, so a call that runs out of time
/// loses nothing.
pub struct Recording {
    device: Device,
    recorder: Shell,
    pid: u32,
    remote: String,
    path: PathBuf,
    /// The setting `show_touches` had, when the recording changed it.
    touches: Option<String>,
    signalled: bool,
}

impl Recording {
    pub fn start(device: &Device, params: &VideoStartParams, call: &Call) -> Outcome<Self> {
        let path = PathBuf::from(&params.path);
        if !path.is_absolute() || !path.parent().is_some_and(Path::is_dir) {
            return Err(DriverFailure::invalid_argument(format!("{}: {} is not an absolute path in a directory that exists", call.label(), params.path)));
        }
        let touches = if params.show_touches {
            let before = device.ask(&["settings", "get", "system", "show_touches"], call)?;
            device.cmd(&["settings", "put", "system", "show_touches", "1"], call)?;
            Some(before)
        } else {
            None
        };
        let remote = format!("/data/local/tmp/e2e-video-{}.mp4", std::process::id());
        // An older recorder stops after three minutes, whatever it is told.
        let command = format!(
            "limit=180; screenrecord --help 2>&1 | grep -q 'remove the time limit' && limit=0; rm -f {remote}; echo {PID}$$; exec screenrecord --time-limit $limit {remote} 2>&1"
        );
        let started = device.start(&command, call).and_then(|mut recorder| {
            let pid = recorder.line_after(PID, call)?;
            let pid = pid.parse().map_err(|_| DriverFailure::engine(format!("{}: the recorder has no process id: {pid}", call.label())))?;
            Ok(Self { device: device.clone(), recorder, pid, remote, path, touches: touches.clone(), signalled: false })
        });
        let mut recording = started.inspect_err(|_| restore_touches(device, touches.as_deref(), &cleaning(call)))?;
        match recording.wait_for_frames(call) {
            Ok(()) => Ok(recording),
            Err(failure) => {
                recording.discard(call);
                Err(failure)
            }
        }
    }

    fn wait_for_frames(&mut self, call: &Call) -> Outcome<()> {
        let started = std::time::Instant::now();
        let mut files = self.device.sync(call)?;
        // The file has a header once the encoder has a frame.
        while files.size(&self.remote, call)?.is_none_or(|size| size == 0) {
            if self.recorder.has_ended() {
                let output = self.recorder.wait_end(call)?.text();
                return Err(said(call, "the recorder ended", output.trim_start_matches(PID).trim_start_matches(|char: char| char.is_ascii_digit()).trim()));
            }
            if started.elapsed() >= FIRST_FRAME {
                return Err(DriverFailure::engine(format!("{}: the recorder wrote no frame", call.label())));
            }
            call.wait(POLL)?;
        }
        Ok(())
    }

    /// Lets the recorder finish its file, which it does on an interrupt alone, and brings the file here.
    pub fn stop(&mut self, call: &Call) -> Outcome<VideoStopResult> {
        if !self.signalled {
            // It may have ended by itself.
            self.device.shell(&format!("kill -INT {} 2>/dev/null", self.pid), call)?;
            self.signalled = true;
        }
        self.recorder.wait_end(call)?;
        self.device.sync(call)?.pull(&self.remote, &self.path, call)?;
        let duration = File::open(&self.path).and_then(|mut file| duration_ms(&mut file));
        let duration_ms = match duration {
            Ok(Some(duration)) => duration,
            Ok(None) => return Err(DriverFailure::engine(format!("{}: the recording has no index, so it does not play", call.label()))),
            Err(error) => return Err(DriverFailure::engine(format!("{}: could not read {}: {error}", call.label(), self.path.display()))),
        };
        self.clean(call);
        Ok(VideoStopResult { path: self.path.to_string_lossy().into_owned(), duration_ms })
    }

    /// Ends the recording and drops what it recorded.
    pub fn discard(&mut self, call: &Call) {
        let cleaning = cleaning(call);
        let _ = self.device.shell(&format!("kill -INT {} 2>/dev/null", self.pid), &cleaning);
        let _ = self.recorder.wait_end(&cleaning);
        self.clean(&cleaning);
    }

    fn clean(&mut self, call: &Call) {
        let _ = self.device.shell(&format!("rm -f {}", self.remote), call);
        restore_touches(&self.device, self.touches.take().as_deref(), call);
    }
}

fn restore_touches(device: &Device, before: Option<&str>, call: &Call) {
    let _ = match before {
        None => return,
        Some("null") => device.cmd(&["settings", "delete", "system", "show_touches"], call),
        Some(before) => device.cmd(&["settings", "put", "system", "show_touches", before], call),
    };
}

/// A budget for cleaning up after a call that has none left.
pub fn cleaning(call: &Call) -> Call {
    Call::new(call.label(), Duration::from_secs(5), crate::CancelToken::default())
}

/// How long an MP4 plays, from the index at its end. `None` when it has none, as a recording that was cut off.
fn duration_ms(file: &mut (impl Read + Seek)) -> std::io::Result<Option<f64>> {
    let end = file.seek(SeekFrom::End(0))?;
    let mut at = 0;
    while at + 8 <= end {
        file.seek(SeekFrom::Start(at))?;
        let mut header = [0; 16];
        file.read_exact(&mut header[..8])?;
        let mut size = u64::from(u32::from_be_bytes([header[0], header[1], header[2], header[3]]));
        let mut head = 8;
        if size == 1 && at + 16 <= end {
            file.read_exact(&mut header[8..])?;
            size = u64::from_be_bytes([header[8], header[9], header[10], header[11], header[12], header[13], header[14], header[15]]);
            head = 16;
        } else if size == 0 {
            size = end - at;
        }
        if size < head || size > end - at {
            return Ok(None);
        }
        if &header[4..8] == b"moov" {
            let mut index = vec![0; (size - head).min(MOST_INDEX) as usize];
            file.read_exact(&mut index)?;
            return Ok(movie_duration(&index));
        }
        at += size;
    }
    Ok(None)
}

/// Reads the `mvhd` box, whose times are twice as wide in its version 1.
fn movie_duration(index: &[u8]) -> Option<f64> {
    let start = index.windows(4).position(|name| name == b"mvhd")? + 4;
    let header = &index[start..];
    let word = |at: usize| header.get(at..at + 4).map(|bytes| u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]));
    let (scale, duration) = match header.first()? {
        0 => (word(12)?, u64::from(word(16)?)),
        _ => (word(20)?, u64::from(word(24)?) << 32 | u64::from(word(28)?)),
    };
    (scale > 0).then(|| duration as f64 * 1000.0 / f64::from(scale))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn atom(name: &[u8; 4], body: &[u8]) -> Vec<u8> {
        [&(body.len() as u32 + 8).to_be_bytes()[..], name, body].concat()
    }

    #[test]
    fn a_recording_plays_only_with_its_index() {
        // Version 0: flags, created, modified, 1000 units per second, 2500 of them.
        let mvhd = atom(b"mvhd", &[[0; 4], [0; 4], [0; 4], 1000u32.to_be_bytes(), 2500u32.to_be_bytes()].concat());
        let cut_off = [atom(b"ftyp", b"isom"), atom(b"mdat", &[7; 100])].concat();
        let whole = [cut_off.clone(), atom(b"moov", &mvhd)].concat();
        assert_eq!(duration_ms(&mut Cursor::new(&whole)).unwrap(), Some(2500.0));
        assert_eq!(duration_ms(&mut Cursor::new(&cut_off)).unwrap(), None);
        // The recorder reserves the size of its data and fills it in at the end.
        let growing = [atom(b"ftyp", b"isom"), [&900u32.to_be_bytes()[..], b"mdat", &[7; 20]].concat()].concat();
        assert_eq!(duration_ms(&mut Cursor::new(&growing)).unwrap(), None);
    }
}
