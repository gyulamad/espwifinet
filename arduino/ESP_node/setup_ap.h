// setup_ap.h — the Arduino half of the cable-free first install (task
// #135): the node's own WiFi access point, a captive-portal DNS and a small
// HTTP server that hands every request to the pure form handler
// (SetupForm::handle in setup_logic.h). What is DECIDED (when the setup WiFi
// opens, what the form accepts, when to restart) lives in setup_logic.h /
// wifi_store.h and is desktop-tested; this file only joins it to the radio
// and to sockets. It is hardware glue: the desktop tests never compile it,
// exactly like the radio paths of wifi.h.
//
// Everything here is deliberately small and bounded: one reader per
// connection, a fixed slot count, a request timeout, and a DNS that answers
// every name so a phone's captive-portal check opens the form by itself.
//
// Design points worth knowing before changing anything:
//  * The HTTP side is a small bounded reader on WiFiServer, not the
//    WebServer library: WebServer reads a POST body of any announced size
//    into the heap before the handler runs and does not hand over the raw
//    urlencoded body, but the form handler needs both a hard size cap and
//    the exact bytes (strict decoding, duplicate-field detection).
//  * The AP is never open: a password outside 8..63 characters is refused
//    BEFORE the radio is touched, because softAP() with an empty password
//    silently starts an unprotected network.
//  * WiFi.persistent(false) while the AP is up: otherwise the setup network
//    itself is written to flash on every session. stop() puts it back to
//    the core's default (true).
//  * The reply's headers (security headers, Location, Allow) are the form's
//    decision and are sent as they are; this file only adds the framing
//    (status line, Content-Type, Content-Length, Connection: close) and
//    drops any handler header that could break it (CR/LF, a second
//    Content-Length, ...).
//  * The WiFi password is never printed. Logs carry the SSID and the URL
//    only. Since task #152 the glue narrates every connection (accept,
//    request line, body size, reply status and bytes written, timeouts,
//    drops) and prints an "alive" heartbeat: a hung install can be read off
//    the serial monitor. Request BODIES are never printed (they carry the
//    passwords and the relay key) - only their length.
//  * poll() never blocks for long and never calls delay(); loop() keeps
//    feeding the watchdog, like the rest of the sketch.
//
// Knobs (define before including to change):
//   ESPNET_SETUP_HTTP_PORT      80     captive-portal probes assume 80
//   ESPNET_SETUP_DNS_PORT       53     the phones' DNS queries
//   ESPNET_SETUP_MAX_CLIENTS    4      open HTTP connections; more are dropped
//   ESPNET_SETUP_HEAD_MAX       2048   bytes of request line + headers
//   ESPNET_SETUP_RQ_TMO_MS      10000  a request incomplete by then is dropped
//   ESPNET_SETUP_AP_CHANNEL     1      the access point's WiFi channel
//   ESPNET_SETUP_AP_STATIONS    4      phones that may be joined at once
//   ESPNET_SETUP_RX_CHUNK       512    bytes read from a socket per pass
//   ESPNET_SETUP_BEAT_MS        5000   serial heartbeat while the portal serves

#pragma once

#include <Arduino.h>

// (Same min/max macro push-aside as wifi_store.h/setup_logic.h: the ESP8266
// core defines the macros in Arduino.h, and these standard headers must be
// parsed before they exist — first-including them after Arduino.h fails on
// the real core, not only in the desktop stub.)
#pragma push_macro("min")
#pragma push_macro("max")
#ifdef min
#undef min
#endif
#ifdef max
#undef max
#endif
#include <functional>
#include <memory>
#include <string>
#pragma pop_macro("min")
#pragma pop_macro("max")

#include "board.h"
#include "setup_logic.h"
#include "wifi_store.h"

#if defined(ESP32)
#include <DNSServer.h>
#include <esp_system.h> // esp_random()
#elif defined(ESP8266)
#include <DNSServer.h>
#include <esp8266_peri.h> // RANDOM_REG32: the hardware RNG register
#else
#error "setup_ap.h targets the supported ESP Arduino cores."
#endif

#ifndef ESPNET_SETUP_HTTP_PORT
#define ESPNET_SETUP_HTTP_PORT 80
#endif
#ifndef ESPNET_SETUP_DNS_PORT
#define ESPNET_SETUP_DNS_PORT 53
#endif
#ifndef ESPNET_SETUP_MAX_CLIENTS
#define ESPNET_SETUP_MAX_CLIENTS 4
#endif
#ifndef ESPNET_SETUP_HEAD_MAX
#define ESPNET_SETUP_HEAD_MAX 2048
#endif
#ifndef ESPNET_SETUP_RQ_TMO_MS
#define ESPNET_SETUP_RQ_TMO_MS 10000
#endif
#ifndef ESPNET_SETUP_AP_CHANNEL
#define ESPNET_SETUP_AP_CHANNEL 1
#endif
#ifndef ESPNET_SETUP_AP_STATIONS
#define ESPNET_SETUP_AP_STATIONS 4
#endif
// How long answer() keeps trying to push a reply into a socket whose send
// buffer is momentarily full (task #152): the radio can sit silent for a
// while right after the save's flash writes, and a phone ACKing slowly must
// never lose the "saved, restarting" page. yield() between attempts keeps
// the watchdog fed; the deadline bounds how long one slot may hold the loop.
#ifndef ESPNET_SETUP_REPLY_TMO_MS
#define ESPNET_SETUP_REPLY_TMO_MS 2000
#endif

// The read chunk is a MEMBER of the (heap-allocated) net object, not a local:
// the loop task's stack is only about 4 KB on the ESP8266 and the request
// handler runs below this function (task #152).
#ifndef ESPNET_SETUP_RX_CHUNK
#define ESPNET_SETUP_RX_CHUNK 512
#endif
// How often poll() prints one "alive" line (stations, open slots, heap, the
// lowest free stack so far). Silence on the serial monitor while the portal
// serves would mean the loop itself is stuck or the node reset (#152).
#ifndef ESPNET_SETUP_BEAT_MS
#define ESPNET_SETUP_BEAT_MS 5000
#endif

#ifndef SETUP_INFO
#define SETUP_INFO(...) Serial.printf("[setup] " __VA_ARGS__), Serial.println()
#endif
#ifndef SETUP_WARN
#define SETUP_WARN(...) Serial.printf("[setup] WARN " __VA_ARGS__), Serial.println()
#endif

namespace espnet {

// The hardware RNG, per board: the CSRF token must be unguessable. Glue
// only (the desktop tests inject fixed words into csrfTokenFromRandom).
inline uint32_t espRandom() {
#if defined(ESP32)
  return esp_random();
#else
  return RANDOM_REG32;
#endif
}

// The session's log lines go to the serial port (the node is being installed
// by someone standing next to it; the relay is not reachable in this state).
class SetupSerialLog : public ISetupLog {
 public:
  void line(const std::string& text) override { Serial.printf("%s\n", text.c_str()); }
};

inline const char* setupReasonPhrase(int status) {
  switch (status) {
    case 200: return "OK";
    case 302: return "Found";
    case 400: return "Bad Request";
    case 403: return "Forbidden";
    case 404: return "Not Found";
    case 405: return "Method Not Allowed";
    case 408: return "Request Timeout";
    case 409: return "Conflict";
    case 411: return "Length Required";
    case 413: return "Payload Too Large";
    case 422: return "Unprocessable Entity";
    case 431: return "Request Header Fields Too Large";
    case 500: return "Internal Server Error";
    case 501: return "Not Implemented";
    default: return NULL;
  }
}

// A header the handler asked for is sent only when it cannot break the
// message: a real name, no control character anywhere (CR/LF would end the
// header block and let a value inject headers or a body), and not one of the
// four the framing is built from here.
inline bool setupSafeHeaderValue(const std::string& v) {
  if (v.empty()) return false;
  for (size_t i = 0; i < v.size(); ++i) {
    if (static_cast<unsigned char>(v[i]) < 0x20 || static_cast<unsigned char>(v[i]) == 0x7f) return false;
  }
  return true;
}

inline bool setupIsFramingHeader(const std::string& name) {
  std::string n;
  for (size_t i = 0; i < name.size(); ++i) {
    n += (name[i] >= 'A' && name[i] <= 'Z') ? static_cast<char>(name[i] - 'A' + 'a') : name[i];
  }
  return n == "content-type" || n == "content-length" || n == "connection" || n == "transfer-encoding";
}

inline bool setupSendableHeader(const std::string& name, const std::string& value) {
  if (name.empty() || name.size() > 64 || value.size() > 512 || setupIsFramingHeader(name)) return false;
  for (size_t i = 0; i < name.size(); ++i) {
    unsigned char c = static_cast<unsigned char>(name[i]);
    if (c <= 0x20 || c >= 0x7f || c == ':') return false;
  }
  return setupSafeHeaderValue(value);
}

// The reply's header block, ending with the empty line. The glue sends this
// first and streams the body/parts after it (#253), so a reply never exists
// as one combined heap block. Content-Length counts everything that will be
// streamed: body plus all parts (the old setupFormatReply built
// headers+body into a single string - for the form page that was a second
// ~4.5 KB copy of the page right after the page itself had just been built,
// the allocation the freshly flashed node's fragmented heap refused, which
// is the crash behind task #253).
inline std::string setupHeaderBlock(const HttpReply& reply) {
  const int status = setupReasonPhrase(reply.status) != NULL ? reply.status : 500;
  const std::string type = setupSafeHeaderValue(reply.contentType) ? reply.contentType : "text/plain";
  std::string out = "HTTP/1.1 " + std::to_string(status) + " " + setupReasonPhrase(status) + "\r\n";
  out += "Content-Type: " + type + "\r\n";
  out += "Content-Length: " + std::to_string(replyBodyBytes(reply)) + "\r\n";
  out += "Connection: close\r\n";
  for (size_t i = 0; i < reply.headers.size(); ++i) {
    if (setupSendableHeader(reply.headers[i].first, reply.headers[i].second)) {
      out += reply.headers[i].first + ": " + reply.headers[i].second + "\r\n";
    }
  }
  out += "\r\n";
  return out;
}

// The one reply the glue can still send when the request failed BECAUSE the
// heap is exhausted (#253): static bytes only, not one allocation. The
// body's length is pinned to the header with a static_assert so the two can
// never drift apart.
const char kSetupOomBody[] = "Out of memory - try again.";
const char kSetupOomReply[] =
    "HTTP/1.1 500 Internal Server Error\r\n"
    "Content-Type: text/plain; charset=utf-8\r\n"
    "Content-Length: 26\r\n"
    "Connection: close\r\n"
    "Cache-Control: no-store\r\n"
    "X-Content-Type-Options: nosniff\r\n"
    "\r\n"
    "Out of memory - try again.";
static_assert(sizeof(kSetupOomBody) - 1 == 26, "Content-Length must match kSetupOomBody");

// #253: the heap headroom the portal demands before it even tries to build
// a reply. The sketch compiles with -fno-exceptions, and the core's
// operator new answers a failed allocation by panicking ("Unhandled C++
// exception: OOM") - there is nothing to catch, so the ONLY safe move is to
// not attempt allocations that cannot fit. The parts design caps every
// reply allocation at SETUP_REPLY_PART_MAX bytes; these thresholds sit
// comfortably above that (one part, its reserve transient, the reply
// header, the request reader's strings - all together), so a node whose
// heap is squeezed below them gets the static 500 and STAYS UP instead of
// boot-looping, and serves again as soon as the heap recovers.
inline size_t setupMaxFreeBlock() {
#if defined(ESP32)
  return ESP.getMaxAllocHeap();
#else
  return ESP.getMaxFreeBlockSize();
#endif
}
#ifndef ESPNET_SETUP_MIN_HEAP_BLOCK
#define ESPNET_SETUP_MIN_HEAP_BLOCK 2048  // one part + its reserve transient + the header block
#endif
#ifndef ESPNET_SETUP_MIN_FREE_HEAP
#define ESPNET_SETUP_MIN_FREE_HEAP 8192   // the parts' total (~4.5 KB) + the reader's strings + slack
#endif
inline bool setupHeapTooTight() {
  return setupMaxFreeBlock() < ESPNET_SETUP_MIN_HEAP_BLOCK ||
         ESP.getFreeHeap() < ESPNET_SETUP_MIN_FREE_HEAP;
}

// What the glue itself answers when it refuses a request before the form
// sees it.
inline HttpReply setupRejection(int status) {
  HttpReply r;
  r.status = status;
  r.contentType = "text/plain";
  r.body = std::string(setupReasonPhrase(status) != NULL ? setupReasonPhrase(status) : "Error") + "\n";
  r.headers.push_back(std::make_pair("Cache-Control", "no-store"));
  r.headers.push_back(std::make_pair("X-Content-Type-Options", "nosniff"));
  return r;
}

// ── the real network ────────────────────────────────────────────────────
class ArduinoSetupNet : public ISetupNet {
 public:
  explicit ArduinoSetupNet(SetupForm& form)
      : form_(form), server_(ESPNET_SETUP_HTTP_PORT), touched_(false), running_(false),
        dnsStarted_(false), serverStarted_(false) {}
  ~ArduinoSetupNet() { stop(); }

  bool startAccessPoint(const std::string& ssid, const std::string& password) override {
    // Refuse BEFORE touching the radio: softAP() with an empty password
    // opens an unprotected network.
    if (ssid.empty() || ssid.size() > WIFI_STORE_SSID_MAX || password.size() < 8 ||
        password.size() > WIFI_STORE_PASS_MAX) {
      SETUP_WARN("access point refused: the SSID or password has an invalid length");
      return false;
    }
    stop();  // a second start begins from a clean radio
    touched_ = true;
    WiFi.persistent(false);  // do not write the setup network to flash
    if (!WiFi.mode(WIFI_AP)) return failStart("WiFi.mode(WIFI_AP) failed");
    if (!WiFi.softAP(ssid.c_str(), password.c_str(), ESPNET_SETUP_AP_CHANNEL, 0,
                     ESPNET_SETUP_AP_STATIONS)) {
      return failStart("softAP() failed");
    }
    const IPAddress ip = WiFi.softAPIP();
    dns_.setErrorReplyCode(DNSReplyCode::NoError);  // answer every name: phones then open the form by themselves
    dnsStarted_ = dns_.start(ESPNET_SETUP_DNS_PORT, "*", ip);
    if (!dnsStarted_) return failStart("the DNS server did not start");
    server_.begin();
    serverStarted_ = true;
    running_ = true;
    const std::string where = ip.toString().c_str();
    // The form redirects captive-portal probes to SETUP_AP_IP; the cores'
    // default AP address is that one.
    if (where != SETUP_AP_IP) {
      SETUP_WARN("the access point has address %s, the form redirects to %s", where.c_str(), SETUP_AP_IP);
    }
    SETUP_INFO("setup WiFi up: join it and open http://%s/", where.c_str());
    return true;
  }

  void poll() override {
    if (!running_) return;
    heartbeat();
    dns_.processNextRequest();
    acceptNew();
    for (int i = 0; i < ESPNET_SETUP_MAX_CLIENTS; ++i) {
      if (slots_[i].used) serve(slots_[i]);
    }
  }

  // Safe to call at any time and more than once; a session that never
  // started an AP is not touched. Leaves the radio as the normal flow
  // expects it (wifiMulti.begin() sets WIFI_STA from there).
  void stop() override {
    if (!touched_) return;
    for (int i = 0; i < ESPNET_SETUP_MAX_CLIENTS; ++i) release(slots_[i]);
    if (dnsStarted_) dns_.stop();
    if (serverStarted_) server_.stop();
    dnsStarted_ = serverStarted_ = running_ = touched_ = false;
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_OFF);
    WiFi.persistent(true);  // the core's default, which the sketch has been running with
    SETUP_INFO("setup WiFi down");
  }

  bool running() const { return running_; }

  // The idle-aware window's busy signal (#160): how many phones/laptops are
  // joined to the setup WiFi right now. Zero stations = nobody at the
  // portal, the window's countdown runs; any station = somebody mid-setup,
  // the countdown resets (setup_logic.h).
  int stationsConnected() const override { return running_ ? static_cast<int>(WiFi.softAPgetStationNum()) : 0; }

 private:
  struct Slot {
    bool used = false;
    uint32_t startMs = 0;
    size_t bytesIn = 0;   // request bytes received so far (diagnostics, #152)
    WiFiClient client;
    HttpRequestReader reader;
  };

  int slotIndex(const Slot& s) const { return static_cast<int>(&s - slots_); }

  int slotsInUse() const {
    int n = 0;
    for (int i = 0; i < ESPNET_SETUP_MAX_CLIENTS; ++i) n += slots_[i].used ? 1 : 0;
    return n;
  }

  // One line every ESPNET_SETUP_BEAT_MS while the portal serves (#152).
  void heartbeat() {
    const uint32_t now = millis();
    if (static_cast<uint32_t>(now - lastBeatMs_) < ESPNET_SETUP_BEAT_MS) return;
    lastBeatMs_ = now;
    SETUP_INFO("alive: stations=%d slots=%d/%d heap=%u min-free-stack=%u", WiFi.softAPgetStationNum(),
               slotsInUse(), ESPNET_SETUP_MAX_CLIENTS, static_cast<unsigned>(ESP.getFreeHeap()),
               static_cast<unsigned>(freeStackBytes()));
  }

  bool failStart(const char* why) {
    SETUP_WARN("%s", why);
    stop();
    return false;
  }

  void acceptNew() {
    // at most one accept per slot per poll, so a flood cannot keep this
    // loop busy
    for (int n = 0; n < ESPNET_SETUP_MAX_CLIENTS; ++n) {
      WiFiClient c = server_.available();
      if (!c) return;
      Slot* free = NULL;
      for (int i = 0; i < ESPNET_SETUP_MAX_CLIENTS && !free; ++i) {
        if (!slots_[i].used) free = &slots_[i];
      }
      if (!free) {
        SETUP_WARN("connection dropped: all %d slots are busy", ESPNET_SETUP_MAX_CLIENTS);
        c.stop();  // all slots busy: drop it, the phone retries
        continue;
      }
      free->used = true;
      free->startMs = millis();
      free->bytesIn = 0;
      free->client = c;
      free->reader.reset();
      SETUP_INFO("slot %d: connection accepted (%d/%d in use)", slotIndex(*free), slotsInUse(),
                 ESPNET_SETUP_MAX_CLIENTS);
    }
  }

  void serve(Slot& s) {
    if (static_cast<uint32_t>(millis() - s.startMs) > ESPNET_SETUP_RQ_TMO_MS) {
      SETUP_WARN("slot %d: request timeout after %u ms with %u byte(s) received - answering 408", slotIndex(s),
                 static_cast<unsigned>(millis() - s.startMs), static_cast<unsigned>(s.bytesIn));
      answer(s, setupRejection(408));
      return;
    }
    const int avail = s.client.available();
    if (avail <= 0) {
      if (!s.client.connected()) {  // the phone left before the request was complete
        SETUP_INFO("slot %d: peer closed after %u byte(s), request incomplete", slotIndex(s),
                   static_cast<unsigned>(s.bytesIn));
        release(s);
      }
      return;
    }
    const int want = avail < static_cast<int>(sizeof(rx_)) ? avail : static_cast<int>(sizeof(rx_));
    const int n = s.client.read(rx_, static_cast<size_t>(want));
    if (n <= 0) return;
    s.bytesIn += static_cast<size_t>(n);
    HttpRequestReader::Status st = s.reader.feed(reinterpret_cast<const char*>(rx_), static_cast<size_t>(n));
    if (st == HttpRequestReader::NeedMore) return;
    if (st == HttpRequestReader::Rejected) {
      SETUP_WARN("slot %d: request refused: %d (%u byte(s) received)", slotIndex(s), s.reader.rejectStatus(),
                 static_cast<unsigned>(s.bytesIn));
      answer(s, setupRejection(s.reader.rejectStatus()));
      return;
    }
    // DNS rebinding guard: a page left open in the phone's browser could
    // otherwise POST a save with a crafted Host header. Allow the board's
    // own IP (with or without the default port); redirect everything else
    // to the board. HTTP/1.0 clients may omit Host; let them through.
    const std::string& h = s.reader.host();
    SETUP_INFO("slot %d: %s %s (host '%s', body %u byte(s))", slotIndex(s), s.reader.method().c_str(),
               s.reader.target().c_str(), h.c_str(), static_cast<unsigned>(s.reader.body().size()));
    if (!h.empty() && h != SETUP_AP_IP && h != std::string(SETUP_AP_IP) + ":80") {
      HttpReply redir;
      redir.status = 302;
      redir.body = "Redirecting";
      redir.headers.push_back(std::make_pair("Location", std::string("http://") + SETUP_AP_IP + "/"));
      answer(s, redir);
      return;
    }
    // #253: the heap headroom gate, right before the reply is built. The
    // sketch compiles with -fno-exceptions and the core's operator new
    // PANICS on a failed allocation ("Unhandled C++ exception: OOM"), so a
    // squeezed heap must never see the page's allocations at all: the parts
    // design caps every reply allocation at SETUP_REPLY_PART_MAX, and the
    // thresholds above it guarantee even that fits. Below them the request
    // gets the static 500 (no allocation, no panic) and the node stays up -
    // the phone retries, and when the heap recovers the page serves.
    if (setupHeapTooTight()) {
      SETUP_WARN("slot %d: heap too squeezed for a reply (largest block %u, free %u) - answering 500, the portal stays up",
                 slotIndex(s), static_cast<unsigned>(setupMaxFreeBlock()),
                 static_cast<unsigned>(ESP.getFreeHeap()));
      unsigned stalls = 0;
      writeRun(s, kSetupOomReply, sizeof(kSetupOomReply) - 1, millis() + ESPNET_SETUP_REPLY_TMO_MS, stalls);
      release(s);
      return;
    }
    answer(s, form_.handle(s.reader.method(), s.reader.target(), s.reader.body()));
  }

  // One run of reply bytes into the socket, with the #152 retry discipline:
  // a full send buffer answers write() 0, so keep trying with a yield
  // between attempts until the shared deadline; a dead client or an expired
  // deadline stops the run. Returns the bytes this run delivered.
  size_t writeRun(Slot& s, const char* data, size_t len, uint32_t deadline, unsigned& stalls) {
    size_t sent = 0;
    while (sent < len) {
      if (!s.client.connected() || static_cast<int32_t>(millis() - deadline) >= 0) break;
      const size_t k = s.client.write(reinterpret_cast<const uint8_t*>(data) + sent, len - sent);
      if (k == 0) {
        ++stalls;
        yield();  // feeds the watchdog and gives the radio its send slot back
      } else {
        sent += k;
      }
    }
    return sent;
  }

  void answer(Slot& s, const HttpReply& reply) {
    // #253: the header block goes first, then the body and every part
    // streams from where it lives - the reply is never copied into one
    // combined buffer, so sending costs no allocation beyond the (small)
    // header block, and no single allocation on this path exceeds a part.
    // The runs share one deadline, exactly like the old single-buffer write
    // did (#152).
    const std::string head = setupHeaderBlock(reply);
    const uint32_t deadline = millis() + ESPNET_SETUP_REPLY_TMO_MS;
    unsigned stalls = 0;  // write() answered 0: the send buffer was full
    size_t sent = writeRun(s, head.data(), head.size(), deadline, stalls);
    if (!reply.body.empty()) sent += writeRun(s, reply.body.data(), reply.body.size(), deadline, stalls);
    for (size_t i = 0; i < reply.parts.size(); ++i) {
      sent += writeRun(s, reply.parts[i].data(), reply.parts[i].size(), deadline, stalls);
    }
    const unsigned tookMs = static_cast<unsigned>(millis() - (deadline - ESPNET_SETUP_REPLY_TMO_MS));
    if (sent == head.size() + replyBodyBytes(reply)) {
      SETUP_INFO("slot %d: reply %d sent, %u/%u byte(s) in %u ms (%u full-buffer stall(s)), free stack %u", slotIndex(s),
                 reply.status, static_cast<unsigned>(sent),
                 static_cast<unsigned>(head.size() + replyBodyBytes(reply)), tookMs, stalls,
                 static_cast<unsigned>(freeStackBytes()));
    } else {
      SETUP_WARN("slot %d: reply %d NOT delivered, %u/%u byte(s) in %u ms (%s)", slotIndex(s), reply.status,
                 static_cast<unsigned>(sent), static_cast<unsigned>(head.size() + replyBodyBytes(reply)), tookMs,
                 s.client.connected() ? "send deadline" : "peer gone");
    }
    release(s);
  }

  void release(Slot& s) {
    if (!s.used) return;
    s.client.stop();
    s.client = WiFiClient();
    s.reader.reset();
    s.used = false;
  }

  SetupForm& form_;
  WiFiServer server_;
  DNSServer dns_;
  Slot slots_[ESPNET_SETUP_MAX_CLIENTS];
  uint8_t rx_[ESPNET_SETUP_RX_CHUNK];  // shared read chunk (poll() serves one slot at a time)
  uint32_t lastBeatMs_ = 0;
  bool touched_, running_, dnsStarted_, serverStarted_;
};

// ── the composition the sketch drives ───────────────────────────────────
// Owns the setup pieces and nothing else: begin() decides nothing (it only
// loads the stored rows the form shows), start() opens the session and
// tick() runs it. The WHEN (factory state, fallback window) is the sketch's
// decision, made from the credential lists.
class SetupPortal {
 public:
  // The relay store (#140): the form prefills and rewrites the relay
  // configuration together with the WiFi list.
  void begin(WifiStore& store, RelayConfigStore& relayStore) {
    store_ = &store;
    relayStore_ = &relayStore;
    storedCount_ = store.load(stored_, WIFI_STORE_MAX_NETS);
    relayStore.load(relayCur_);  // false = factory: the form asks for everything
    setupSsid(chipId(), ssid_);
    stop();
  }

  // #160: the relay search behind the form's autofill (SetupPortalFind,
  // built by the sketch from the current relay configuration). Optional:
  // without it the form's /find-relay answers that no search is available.
  void setFinder(espnet::ISetupFinder* finder) { finder_ = finder; }

  // serveCapMs: 0 = serve forever (factory state), else the fallback
  // window's length in ms (the sketch's SETUP_SERVE_MAX_MS).
  void start(uint32_t serveCapMs) {
    stop();
    const std::string token = csrfTokenFromRandom(espRandom(), espRandom(), espRandom(), espRandom());
    form_.reset(new SetupForm(ssid_, *store_, stored_, storedCount_, *relayStore_, relayCur_, token));
    form_->setLog(&serialLog_);  // the save's stages on the serial monitor (#152)
    if (finder_ != nullptr) form_->setFinder(finder_);  // #160: the form's relay-discovery autofill
    net_.reset(new ArduinoSetupNet(*form_));
    SetupSessionConfig cfg;
    cfg.ssid = ssid_;
    cfg.password = ESPNET_SETUP_AP_PASSWORD;
    cfg.serveCapMs = serveCapMs;
    session_.reset(new SetupSession(cfg, *net_, *form_, &serialLog_));
    active_ = true;
    SETUP_INFO("setup session: ssid '%s' (%s)", ssid_.c_str(),
               serveCapMs == 0 ? "serves until saved" : "bounded window");
  }

  SetupStep tick(uint32_t nowMs) {
    if (!active_ || !session_) return SetupStep::Handback;
    return session_->step(nowMs);
  }

  // Leaves the WiFi clean; safe to call at any time.
  void stop() {
    if (session_) session_->stop();
    session_.reset();
    net_.reset();
    form_.reset();
    active_ = false;
  }

  bool active() const { return active_; }
  const std::string& ssid() const { return ssid_; }
  int storedCount() const { return storedCount_; }

 private:
  WifiStore* store_ = nullptr;
  RelayConfigStore* relayStore_ = nullptr;
  RelayConfig relayCur_;
  espnet::ISetupFinder* finder_ = nullptr;   // #160: the form's relay search, wired by the sketch
  WifiStoreNet stored_[WIFI_STORE_MAX_NETS];
  int storedCount_ = 0;
  std::string ssid_;
  SetupSerialLog serialLog_;
  std::unique_ptr<SetupForm> form_;
  std::unique_ptr<ArduinoSetupNet> net_;
  std::unique_ptr<SetupSession> session_;
  bool active_ = false;
};

} // namespace espnet
