//! The native libraries of an APK. Android maps them from inside it, and the engine looks for them next to it, in a directory
//! that its installer leaves empty.

use crate::call::Call;
use std::fs::File;
use std::io::{Error, ErrorKind, Read, Result, Seek, SeekFrom, Take};
use std::path::Path;

/// The directories of Android's installer, and what an APK calls the same thing.
const ARCHITECTURES: [(&str, &str); 2] = [("arm64", "arm64-v8a"), ("x86_64", "x86_64")];

const END: [u8; 4] = *b"PK\x05\x06";
const ENTRY: [u8; 4] = *b"PK\x01\x02";
const LOCAL: [u8; 4] = *b"PK\x03\x04";
const END_SIZE: u64 = 22;
const MOST_COMMENT: u64 = 0xffff;
const MOST_DIRECTORY: u64 = 64 << 20;

/// A file of a ZIP that is stored as it is.
#[derive(Debug, PartialEq, Eq)]
struct Stored {
    name: String,
    header: u64,
    size: u64,
}

fn broken() -> Error {
    Error::new(ErrorKind::InvalidData, "the APK is no ZIP file this driver reads")
}

fn short(bytes: &[u8], at: usize) -> Result<usize> {
    bytes.get(at..at + 2).map(|bytes| usize::from(u16::from_le_bytes([bytes[0], bytes[1]]))).ok_or_else(broken)
}

fn long(bytes: &[u8], at: usize) -> Result<u64> {
    bytes.get(at..at + 4).map(|bytes| u64::from(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))).ok_or_else(broken)
}

fn read_at(file: &mut File, at: u64, size: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.seek(SeekFrom::Start(at))?;
    if file.take(size).read_to_end(&mut bytes)? as u64 == size { Ok(bytes) } else { Err(broken()) }
}

/// The libraries for one architecture, or `None` when some are compressed, which the engine's installer unpacks itself.
fn libraries(file: &mut File, abi: &str) -> Result<Option<Vec<Stored>>> {
    let size = file.metadata()?.len();
    let tail = size.min(END_SIZE + MOST_COMMENT);
    let end = read_at(file, size - tail, tail)?;
    let at = end.windows(END.len()).rposition(|bytes| bytes == END).ok_or_else(broken)?;
    let (length, start) = (long(&end, at + 12)?, long(&end, at + 16)?);
    if length > MOST_DIRECTORY {
        return Err(broken());
    }
    let directory = read_at(file, start, length)?;
    let prefix = format!("lib/{abi}/");
    let (mut at, mut found) = (0, Vec::new());
    while directory.get(at..at + 4) == Some(&ENTRY) {
        let method = short(&directory, at + 10)?;
        let (packed, size, header) = (long(&directory, at + 20)?, long(&directory, at + 24)?, long(&directory, at + 42)?);
        let (name, extra, comment) = (short(&directory, at + 28)?, short(&directory, at + 30)?, short(&directory, at + 32)?);
        let path = directory.get(at + 46..at + 46 + name).ok_or_else(broken)?;
        at += 46 + name + extra + comment;
        // A name with a directory in it could lead out of the one it is written to.
        let library =
            std::str::from_utf8(path).ok().and_then(|path| path.strip_prefix(&prefix)).filter(|name| name.ends_with(".so") && !name.contains(['/', '\\']));
        let Some(library) = library else { continue };
        if method != 0 || packed != size {
            return Ok(None);
        }
        found.push(Stored { name: library.to_owned(), header, size });
    }
    Ok(Some(found))
}

fn content<'a>(file: &'a mut File, library: &Stored) -> Result<Take<&'a mut File>> {
    let header = read_at(file, library.header, 30)?;
    if !header.starts_with(&LOCAL) {
        return Err(broken());
    }
    let skipped = short(&header, 26)? + short(&header, 28)?;
    file.seek(SeekFrom::Start(library.header + 30 + skipped as u64))?;
    Ok(file.take(library.size))
}

/// A file that is read for as long as the call wants it. The error is the call's own `DriverFailure`.
struct Wanted<'a, R>(R, &'a Call);

impl<R: Read> Read for Wanted<'_, R> {
    fn read(&mut self, bytes: &mut [u8]) -> Result<usize> {
        self.1.check().map_err(Error::other)?;
        self.0.read(bytes)
    }
}

/// Puts the libraries of the app in `directory` where the engine looks for them, unless some are there. They come in with one
/// rename, so an engine that starts meanwhile sees all of them or none.
pub fn unpack(directory: &Path, call: &Call) -> Result<()> {
    let lib = directory.join("lib");
    for (architecture, abi) in ARCHITECTURES {
        let place = lib.join(architecture);
        let is_empty = place.symlink_metadata().is_ok_and(|seen| seen.is_dir()) && std::fs::read_dir(&place)?.next().is_none();
        if !is_empty {
            continue;
        }
        let mut apk = File::open(directory.join("base.apk"))?;
        let Some(libraries) = libraries(&mut apk, abi)?.filter(|libraries| !libraries.is_empty()) else { continue };
        let staging = lib.join(format!(".e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&staging);
        let copied = std::fs::create_dir(&staging).and_then(|()| {
            for library in &libraries {
                let mut target = File::options().write(true).create_new(true).open(staging.join(&library.name))?;
                if std::io::copy(&mut Wanted(content(&mut apk, library)?, call), &mut target)? != library.size {
                    return Err(broken());
                }
            }
            std::fs::rename(&staging, &place)
        });
        if copied.is_err() {
            let _ = std::fs::remove_dir_all(&staging);
        }
        copied?;
    }
    Ok(())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::android::adb::tests::call;
    use crate::types::{DriverErrorCode, DriverFailure};

    /// A ZIP of stored files, or of files that say they are compressed.
    pub fn zip(files: &[(&str, &[u8], u16)]) -> Vec<u8> {
        let (mut bytes, mut directory) = (Vec::new(), Vec::new());
        for (name, content, method) in files {
            let (header, size, length) = (bytes.len() as u32, content.len() as u32, name.len() as u16);
            // Tools align a library by padding its local header alone.
            bytes.extend(
                [&LOCAL[..], &[0; 14], &size.to_le_bytes(), &size.to_le_bytes(), &length.to_le_bytes(), &3u16.to_le_bytes(), name.as_bytes(), &[0; 3], content]
                    .concat(),
            );
            directory.extend(
                [
                    &ENTRY[..],
                    &[0; 6],
                    &method.to_le_bytes(),
                    &[0; 8],
                    &size.to_le_bytes(),
                    &size.to_le_bytes(),
                    &length.to_le_bytes(),
                    &[0; 12],
                    &header.to_le_bytes(),
                    name.as_bytes(),
                ]
                .concat(),
            );
        }
        let (length, start) = (directory.len() as u32, bytes.len() as u32);
        [bytes, directory, END.to_vec(), vec![0; 8], length.to_le_bytes().to_vec(), start.to_le_bytes().to_vec(), vec![0; 2]].concat()
    }

    fn app(name: &str, apk: &[u8]) -> std::path::PathBuf {
        let directory = std::env::temp_dir().join(format!("e2e-apksim-libs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(directory.join("lib").join("arm64")).unwrap();
        std::fs::write(directory.join("base.apk"), apk).unwrap();
        directory
    }

    #[test]
    fn only_libraries_of_the_architecture_are_unpacked_and_none_outside_its_directory() {
        let files: [(&str, &[u8], u16); 6] = [
            ("lib/arm64-v8a/liba.so", b"one", 0),
            ("lib/arm64-v8a/../../../evil.so", b"two", 0),
            ("lib/arm64-v8a/deeper/libb.so", b"three", 0),
            ("lib/x86_64/libc.so", b"four", 0),
            ("classes.dex", b"five", 8),
            ("lib/arm64-v8a/libd.so", b"six", 0),
        ];
        let directory = app("names", &zip(&files));
        unpack(&directory, &call(30_000)).unwrap();
        let place = directory.join("lib").join("arm64");
        let mut names: Vec<_> = std::fs::read_dir(&place).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, ["liba.so", "libd.so"]);
        assert_eq!(std::fs::read(place.join("libd.so")).unwrap(), b"six");
        assert_eq!(std::fs::read_dir(directory.join("lib")).unwrap().count(), 1, "no staging directory is left");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn compressed_libraries_are_left_to_the_engine_and_a_broken_apk_is_an_error() {
        let directory = app("compressed", &zip(&[("lib/arm64-v8a/liba.so", b"one", 8)]));
        unpack(&directory, &call(30_000)).unwrap();
        assert_eq!(std::fs::read_dir(directory.join("lib").join("arm64")).unwrap().count(), 0);
        std::fs::write(directory.join("base.apk"), b"PK no zip").unwrap();
        assert!(unpack(&directory, &call(30_000)).is_err());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_call_that_is_over_unpacks_nothing() {
        let directory = app("over", &zip(&[("lib/arm64-v8a/liba.so", b"one", 0)]));
        let failure = unpack(&directory, &call(0)).unwrap_err().downcast::<DriverFailure>().unwrap();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
        assert_eq!(std::fs::read_dir(directory.join("lib").join("arm64")).unwrap().count(), 0);
        assert_eq!(std::fs::read_dir(directory.join("lib")).unwrap().count(), 1, "no staging directory is left");
        std::fs::remove_dir_all(directory).unwrap();
    }
}
