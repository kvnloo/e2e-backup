import CryptoKit
import Foundation

/// An answer: JSON, and the raw bytes of a screenshot, which are never base64.
struct Response {
  var json: String
  var blob = Data()
  var ok = true
  /// How long the request held the main thread.
  var micros: UInt64 = 0

  init(json: String, blob: Data = Data()) {
    self.json = json
    self.blob = blob
  }

  init(_ failure: Failure) {
    var out = JSON()
    out.text = "{\"code\":"
    out.string(failure.code)
    out.text += ",\"message\":"
    out.string(failure.message)
    out.text += ",\"delivered\":\(failure.delivered)}"
    json = out.text
    ok = false
  }

  /// `u32 json length, u32 blob length, u8 ok, u32 micros`, the JSON, then the blob. Integers are big-endian.
  var frame: Data {
    let body = Data(json.utf8)
    var frame = Data(capacity: 13 + body.count + blob.count)
    func word(_ value: UInt32) { withUnsafeBytes(of: value.bigEndian) { frame.append(contentsOf: $0) } }
    word(UInt32(body.count))
    word(UInt32(blob.count))
    frame.append(ok ? 1 : 0)
    word(UInt32(clamping: micros))
    frame.append(body)
    frame.append(blob)
    return frame
  }
}

/// Serves one client at a time and refuses a second one as busy. A connection carries request frames (`u32 length`, then
/// that much JSON with an `op` and the session's `token`), or one `POST /rpc` whose body is a single request frame and
/// whose answer's body is a single reply frame, for a proxy that forwards HTTP alone. `hello` alone carries a nonce and no
/// token: its answer proves that this is the runner, before the client gives the token away.
final class Server {
  private static let largestRequest = 1 << 20
  private static let largestHead = 16 << 10

  private let listener: Int32
  private let token: [UInt8]
  private let idle: TimeInterval
  private let lock = NSLock()
  private var owner: Int32?
  private var lastUse = Date()
  private var stopping = false
  private var answer: ([String: Any]) -> Response = { _ in Response(json: "null") }

  /// Binds loopback unless `anyInterface`: a simulator shares its Mac's loopback, and usbmuxd connects to a phone's.
  init(port: UInt16, anyInterface: Bool, token: String, idle: TimeInterval) throws {
    self.token = Array(token.utf8)
    self.idle = idle
    listener = socket(AF_INET6, SOCK_STREAM, 0)
    set(listener, SOL_SOCKET, SO_REUSEADDR, 1)
    set(listener, IPPROTO_IPV6, IPV6_V6ONLY, 0)
    var address = sockaddr_in6()
    address.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
    address.sin6_family = sa_family_t(AF_INET6)
    address.sin6_port = port.bigEndian
    // ::ffff:127.0.0.1 is IPv4 loopback on a socket that takes both families.
    _ = inet_pton(AF_INET6, anyInterface ? "::" : "::ffff:127.0.0.1", &address.sin6_addr)
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_in6>.size)) }
    }
    guard bound == 0, listen(listener, 16) == 0 else { throw Failure("cannot listen on port \(port): \(String(cString: strerror(errno)))") }
  }

  /// Serves until `shutdown`, or until no client has been connected for `idle` seconds.
  func serve(_ answer: @escaping ([String: Any]) -> Response) {
    self.answer = answer
    var waiting = pollfd(fd: listener, events: Int16(POLLIN), revents: 0)
    while !lock.withLock({ stopping || (owner == nil && -lastUse.timeIntervalSinceNow > idle) }) {
      guard poll(&waiting, 1, 250) > 0 else { continue }
      let client = accept(listener, nil, nil)
      guard client >= 0 else { continue }
      Thread.detachNewThread { self.converse(client) }
    }
    close(listener)
  }

  private func converse(_ client: Int32) {
    set(client, IPPROTO_TCP, TCP_NODELAY, 1)
    set(client, SOL_SOCKET, SO_NOSIGPIPE, 1)
    // A client that vanished without a goodbye, as over Wi-Fi, is dropped after about 20 seconds.
    set(client, SOL_SOCKET, SO_KEEPALIVE, 1)
    set(client, IPPROTO_TCP, TCP_KEEPALIVE, 10)
    set(client, IPPROTO_TCP, TCP_KEEPINTVL, 3)
    set(client, IPPROTO_TCP, TCP_KEEPCNT, 3)
    deadline(client, seconds: 10)
    defer {
      release(client)
      close(client)
    }
    guard var head = Self.read(client, 4) else { return }
    if head.elementsEqual("POST".utf8) { return serveHTTP(client) }
    while let body = Self.read(client, Self.length(head)), let answer = respond(client, body, bearer: nil) {
      guard Self.send(client, answer.response.frame), !answer.last else { return }
      if answer.trusted { deadline(client, seconds: 0) }
      guard let next = Self.read(client, 4) else { return }
      head = next
    }
  }

  private struct Answer {
    let response: Response
    /// The connection ends with it.
    var last = false
    var refused = false
    /// The client showed the token, so it may stay as long as it likes.
    var trusted = false
  }

  /// Answers one request; `nil` drops a client that sent none. A proxy may keep the header's credential for itself, so
  /// the frame's own token does as well as `bearer`.
  private func respond(_ client: Int32, _ body: Data, bearer: String?) -> Answer? {
    guard let request = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else { return nil }
    if request["op"] as? String == "hello", let nonce = request["nonce"] as? String {
      return Answer(response: Response(json: "{\"proof\":\"\(proof(nonce))\"}"))
    }
    guard matches(bearer) || matches(request["token"] as? String) else {
      return Answer(response: Response(Failure("the runner refused the session's token", code: "INVALID_CONFIG")), last: true, refused: true)
    }
    guard claim(client) else { return Answer(response: Response(Failure("another client drives the runner", code: "BUSY")), last: true) }
    guard request["op"] as? String != "shutdown" else {
      lock.withLock { stopping = true }
      return Answer(response: Response(json: "null"), last: true)
    }
    return Answer(response: answer(request), trusted: true)
  }

  private func proof(_ nonce: String) -> String {
    let code = HMAC<SHA256>.authenticationCode(for: Data("e2e runner \(nonce)".utf8), using: SymmetricKey(data: token))
    return code.map { String(format: "%02x", $0) }.joined()
  }

  private func serveHTTP(_ client: Int32) {
    var received = Data()
    var end: Range<Data.Index>?
    while end == nil {
      guard received.count < Self.largestHead, let more = Self.some(client) else { return }
      received.append(more)
      end = received.range(of: Data("\r\n\r\n".utf8))
    }
    guard let end, let head = String(data: received[..<end.lowerBound], encoding: .utf8) else { return }
    let lines = head.components(separatedBy: "\r\n")
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      let parts = line.split(separator: ":", maxSplits: 1)
      if parts.count == 2 { headers[parts[0].lowercased()] = parts[1].trimmingCharacters(in: .whitespaces) }
    }
    // The first line has lost its `POST`.
    guard lines[0].split(separator: " ").first == "/rpc" else { return http(client, "404 Not Found") }
    guard let length = Int(headers["content-length"] ?? "") else { return http(client, "411 Length Required") }
    guard (4...Self.largestRequest + 4).contains(length) else { return http(client, "413 Content Too Large") }
    if headers["expect"]?.lowercased() == "100-continue" { _ = Self.send(client, Data("HTTP/1.1 100 Continue\r\n\r\n".utf8)) }
    var body = Data(received[end.upperBound...])
    guard body.count <= length, let rest = Self.read(client, length - body.count) else { return http(client, "400 Bad Request") }
    body.append(rest)
    guard Self.length(body.prefix(4)) == length - 4 else { return http(client, "400 Bad Request") }
    let bearer = headers["authorization"].flatMap { $0.lowercased().hasPrefix("bearer ") ? String($0.dropFirst(7)) : nil }
    guard let answer = respond(client, Data(body.dropFirst(4)), bearer: bearer) else { return http(client, "400 Bad Request") }
    http(client, answer.refused ? "401 Unauthorized" : "200 OK", answer.response.frame)
  }

  private func http(_ client: Int32, _ status: String, _ body: Data = Data()) {
    let head = "HTTP/1.1 \(status)\r\nContent-Type: application/octet-stream\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    _ = Self.send(client, Data(head.utf8) + body)
  }

  private func claim(_ client: Int32) -> Bool {
    lock.withLock {
      guard owner == nil || owner == client else { return false }
      owner = client
      return true
    }
  }

  private func release(_ client: Int32) {
    lock.withLock {
      guard owner == client else { return }
      owner = nil
      lastUse = Date()
    }
  }

  /// Takes as long for a near miss as for a wrong guess.
  private func matches(_ given: String?) -> Bool {
    guard let given = given.map({ Array($0.utf8) }), given.count == token.count else { return false }
    return zip(given, token).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0
  }

  /// The length a frame starts with; one too large to be a request is -1.
  private static func length(_ head: Data) -> Int {
    let value = head.reduce(0) { $0 << 8 | Int($1) }
    return value <= largestRequest ? value : -1
  }

  private static func read(_ client: Int32, _ count: Int) -> Data? {
    guard count >= 0 else { return nil }
    var data = Data(count: count)
    let complete = data.withUnsafeMutableBytes { buffer -> Bool in
      var got = 0
      while got < count {
        let n = recv(client, buffer.baseAddress! + got, count - got, 0)
        if n <= 0 { return false }
        got += n
      }
      return true
    }
    return complete ? data : nil
  }

  private static func some(_ client: Int32) -> Data? {
    var buffer = [UInt8](repeating: 0, count: 4096)
    let n = recv(client, &buffer, buffer.count, 0)
    return n > 0 ? Data(buffer[..<n]) : nil
  }

  private static func send(_ client: Int32, _ data: Data) -> Bool {
    data.withUnsafeBytes { buffer in
      var sent = 0
      while sent < buffer.count {
        let n = Darwin.send(client, buffer.baseAddress! + sent, buffer.count - sent, 0)
        if n <= 0 { return false }
        sent += n
      }
      return true
    }
  }
}

private func set(_ socket: Int32, _ level: Int32, _ option: Int32, _ value: Int32) {
  var value = value
  setsockopt(socket, level, option, &value, socklen_t(MemoryLayout<Int32>.size))
}

/// How long a read may wait for the client; 0 is forever.
private func deadline(_ socket: Int32, seconds: Int) {
  var limit = timeval(tv_sec: seconds, tv_usec: 0)
  setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
}

/// Appends JSON to a string; a snapshot is too hot a path for JSONSerialization.
struct JSON {
  var text = ""

  mutating func string(_ value: String) {
    text += "\""
    for scalar in value.unicodeScalars {
      switch scalar {
      case "\"": text += "\\\""
      case "\\": text += "\\\\"
      case "\n": text += "\\n"
      case let s where s.value < 0x20: text += String(format: "\\u%04x", s.value)
      default: text.unicodeScalars.append(scalar)
      }
    }
    text += "\""
  }

  /// A number to two decimals, `null` when it is not finite.
  mutating func number(_ value: Double) {
    let rounded = (value * 100).rounded() / 100
    guard rounded.isFinite, abs(rounded) < 1e15 else { return text += "null" }
    text += rounded == rounded.rounded() ? String(Int(rounded)) : String(rounded)
  }
}
