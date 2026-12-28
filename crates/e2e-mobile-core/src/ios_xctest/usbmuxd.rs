//! Reaches a phone on a cable, through the daemon that every Mac runs for it.
//!
//! macOS's `usbmuxd` has a socket that any user may open. It speaks property lists: one request lists the devices, and
//! another turns its own socket into a TCP stream to a port on one of them, with no helper, no tunnel, and no root.

use plist::{Dictionary, Value};
use std::io::{Cursor, Error, ErrorKind, Read, Result, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// `usbmuxd` answers at once, or not at all when it hangs.
const ANSWER: Duration = Duration::from_secs(3);
const HEAD: usize = 16;
const LARGEST: usize = 4 << 20;

pub struct Usbmuxd {
    socket: PathBuf,
}

struct Attached {
    id: u64,
    udid: String,
    /// `USB`, or `Network` for a phone that only syncs over Wi-Fi, which takes no connection to the runner.
    connection: String,
}

impl Usbmuxd {
    pub fn system() -> Self {
        Self::at("/var/run/usbmuxd")
    }

    fn at(socket: impl AsRef<Path>) -> Self {
        Self { socket: socket.as_ref().into() }
    }

    fn open(&self, limit: Duration) -> Result<UnixStream> {
        let stream = UnixStream::connect(&self.socket)?;
        let limit = Some(limit.clamp(Duration::from_millis(1), ANSWER));
        stream.set_read_timeout(limit)?;
        stream.set_write_timeout(limit)?;
        Ok(stream)
    }

    fn list(&self, limit: Duration) -> Result<Vec<Attached>> {
        let answer = exchange(&mut self.open(limit)?, "ListDevices", Dictionary::new())?;
        let read = |device: &Value| {
            let device = device.as_dictionary()?;
            let properties = device.get("Properties")?.as_dictionary()?;
            Some(Attached {
                id: device.get("DeviceID")?.as_unsigned_integer()?,
                udid: properties.get("SerialNumber")?.as_string()?.into(),
                connection: properties.get("ConnectionType").and_then(Value::as_string).unwrap_or_default().into(),
            })
        };
        Ok(answer.get("DeviceList").and_then(Value::as_array).into_iter().flatten().filter_map(read).collect())
    }

    fn cabled(&self, udid: &str, limit: Duration) -> Result<Option<Attached>> {
        // Older phones have an id with no hyphen, and newer ones lose theirs here.
        let plain = |udid: &str| udid.replace('-', "").to_uppercase();
        Ok(self.list(limit)?.into_iter().find(|device| device.connection == "USB" && plain(&device.udid) == plain(udid)))
    }

    pub fn has(&self, udid: &str) -> bool {
        matches!(self.cabled(udid, ANSWER), Ok(Some(_)))
    }

    /// A stream to a port of the phone, which sees it come from its own loopback. No answer may take longer than `limit`.
    pub fn connect(&self, udid: &str, port: u16, limit: Duration) -> Result<UnixStream> {
        let device = self.cabled(udid, limit)?.ok_or_else(|| Error::new(ErrorKind::NotConnected, "the device is not on a cable"))?;
        let mut stream = self.open(limit)?;
        let mut request = Dictionary::new();
        request.insert("DeviceID".into(), device.id.into());
        // The two bytes of the port are in network order, inside a number that is not.
        request.insert("PortNumber".into(), u64::from(port.to_be()).into());
        let (kind, why) = match exchange(&mut stream, "Connect", request)?.get("Number").and_then(Value::as_unsigned_integer) {
            Some(0) => return Ok(stream),
            Some(2) => (ErrorKind::NotConnected, "the device was unplugged"),
            Some(3) => (ErrorKind::ConnectionRefused, "nothing listens on that port of the device"),
            _ => (ErrorKind::Other, "usbmuxd refused the connection"),
        };
        Err(Error::new(kind, why))
    }
}

/// A message is its whole length, the protocol's version, its kind (8 is a property list), and a tag, in little-endian
/// words, then the property list.
fn message(body: &Dictionary) -> Result<Vec<u8>> {
    let mut xml = Vec::new();
    plist::to_writer_xml(&mut xml, body).map_err(Error::other)?;
    let mut message = Vec::with_capacity(HEAD + xml.len());
    for word in [(HEAD + xml.len()) as u32, 1, 8, 1] {
        message.extend_from_slice(&word.to_le_bytes());
    }
    message.extend_from_slice(&xml);
    Ok(message)
}

fn receive(stream: &mut UnixStream) -> Result<Dictionary> {
    let mut head = [0; HEAD];
    stream.read_exact(&mut head)?;
    let length = u32::from_le_bytes([head[0], head[1], head[2], head[3]]) as usize;
    if !(HEAD..=LARGEST).contains(&length) {
        return Err(Error::new(ErrorKind::InvalidData, format!("usbmuxd sent a message of {length} bytes")));
    }
    let mut body = vec![0; length - HEAD];
    stream.read_exact(&mut body)?;
    let value = Value::from_reader(Cursor::new(body)).map_err(Error::other)?;
    value.into_dictionary().ok_or_else(|| Error::new(ErrorKind::InvalidData, "usbmuxd sent no dictionary"))
}

fn exchange(stream: &mut UnixStream, kind: &str, mut request: Dictionary) -> Result<Dictionary> {
    for (key, value) in [("MessageType", kind), ("ProgName", "e2e"), ("ClientVersionString", "e2e")] {
        request.insert(key.into(), value.into());
    }
    request.insert("kLibUSBMuxVersion".into(), 3u64.into());
    stream.write_all(&message(&request)?)?;
    receive(stream)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};
    use std::os::unix::net::UnixListener;

    /// A path that is short enough for a socket, which one in `TMPDIR` may not be.
    fn socket_path(name: &str) -> PathBuf {
        let path = PathBuf::from(format!("/tmp/e2e-mux-{name}-{}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        path
    }

    /// A `usbmuxd` with one phone, whose ports are this machine's.
    fn stand_in(name: &str, connection: &'static str) -> Usbmuxd {
        let socket = socket_path(name);
        let listener = UnixListener::bind(&socket).unwrap();
        std::thread::spawn(move || {
            for client in listener.incoming().flatten() {
                std::thread::spawn(move || serve(client, connection));
            }
        });
        Usbmuxd::at(socket)
    }

    fn serve(mut client: UnixStream, connection: &str) -> Result<()> {
        let request = receive(&mut client)?;
        let mut answer = Dictionary::new();
        if request["MessageType"].as_string() == Some("ListDevices") {
            let mut properties = Dictionary::new();
            properties.insert("SerialNumber".into(), "0000815000AB12CD".into());
            properties.insert("ConnectionType".into(), connection.into());
            let mut device = Dictionary::new();
            device.insert("DeviceID".into(), 7u64.into());
            device.insert("Properties".into(), properties.into());
            answer.insert("DeviceList".into(), vec![Value::from(device)].into());
            return client.write_all(&message(&answer)?);
        }
        assert_eq!(request["DeviceID"].as_unsigned_integer(), Some(7));
        let port = u16::from_be(request["PortNumber"].as_unsigned_integer().unwrap() as u16);
        let opened = TcpStream::connect(("127.0.0.1", port));
        answer.insert("Number".into(), if opened.is_ok() { 0u64 } else { 3 }.into());
        client.write_all(&message(&answer)?)?;
        let device = opened?;
        let (mut from, mut to) = (client.try_clone()?, device.try_clone()?);
        std::thread::spawn(move || std::io::copy(&mut from, &mut to));
        std::io::copy(&mut &device, &mut client).map(drop)
    }

    #[test]
    fn a_connection_carries_bytes_both_ways_to_the_port_on_the_phone() {
        let echo = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = echo.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (stream, _) = echo.accept().unwrap();
            std::io::copy(&mut &stream, &mut &stream)
        });
        let mut stream = stand_in("echo", "USB").connect("00008150-00AB12CD", port, ANSWER).unwrap();
        stream.write_all(b"hello").unwrap();
        let mut heard = [0; 5];
        stream.read_exact(&mut heard).unwrap();
        assert_eq!(&heard, b"hello");
    }

    #[test]
    fn a_port_nobody_listens_on_and_a_phone_on_wifi_are_told_apart() {
        let free = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let refused = stand_in("closed", "USB").connect("00008150-00AB12CD", free, ANSWER).unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::ConnectionRefused);
        let wifi = stand_in("wifi", "Network");
        assert!(!wifi.has("00008150-00AB12CD"));
        assert_eq!(wifi.connect("00008150-00AB12CD", free, ANSWER).unwrap_err().kind(), ErrorKind::NotConnected);
    }

    #[test]
    fn a_daemon_that_never_answers_takes_no_longer_than_the_call_has() {
        let socket = socket_path("silent");
        let _listener = UnixListener::bind(&socket).unwrap();
        let failure = Usbmuxd::at(&socket).connect("00008150-00AB12CD", 1, Duration::from_millis(20)).unwrap_err();
        assert!(matches!(failure.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut), "{failure}");
    }

    #[test]
    fn a_message_starts_with_its_length_and_its_kind_in_little_endian_words() {
        let sent = message(&Dictionary::new()).unwrap();
        assert_eq!(sent[..4], (sent.len() as u32).to_le_bytes());
        assert_eq!(sent[4..16], [1, 0, 0, 0, 8, 0, 0, 0, 1, 0, 0, 0]);
        assert!(sent[16..].starts_with(b"<?xml"));
    }
}
