// pins.h — the node's per-pin switch table (task #189). The relay can now
// register several GPIO legs per device and toggle each one separately: every
// registered leg arrives as its own set_gpio message (pin + state), so the
// sketch must HOLD more than one leg at once — the old single-pin model
// flipped the one leg back and forth as the messages arrived.
//
// Pure bookkeeping lives here (unit tested in tests/cpp/test_net_logic.cpp);
// the sketch drives the legs (applyGpio) and acknowledges each command. The
// legacy single-pin view (gpioPin / its state) is kept by the sketch so the
// status message and the settings-defined leg behave exactly as before.

#pragma once

#include <Arduino.h>
#include "board.h"

namespace espnet {

// How many distinct legs a node tracks at once. The ESP8266 tops out around
// 9 usable output legs, the ESP32 at more, and the registered legs are chosen
// by a human on the Settings page — 8 is comfortably above any sane wiring
// and bounds the table (a static, RAM-tight structure) against whatever a
// misconfigured registry might push.
const int PIN_LEGS_MAX = 8;

// One leg's level, applying the board's active level (the settings page's
// active-HIGH switch): the single place that knows HIGH/LOW for on/off.
inline void writePinLevel(long pin, bool on, bool activeHigh) {
  pinMode((uint8_t)pin, OUTPUT);
  digitalWrite((uint8_t)pin, on ? (activeHigh ? HIGH : LOW)
                                : (activeHigh ? LOW : HIGH));
}

// The bounded pin -> state table. No driving, no IO — the sketch reads it
// and applies; the desktop tests assert every rule (append, update, cap).
class PinLegs {
 public:
  // Index of `pin` in the table, or -1 when the leg is unknown.
  int indexOf(long pin) const {
    for (int i = 0; i < count_; ++i) {
      if (pins_[i] == pin) return i;
    }
    return -1;
  }

  // Sets one leg's state, appending it when new. Returns false when the
  // table is FULL and the pin is unknown — a node can never grow this table
  // past its bound, whatever arrives on the wire; the caller logs the drop.
  bool set(long pin, bool on) {
    const int i = indexOf(pin);
    if (i >= 0) {
      ons_[i] = on;
      return true;
    }
    if (count_ >= PIN_LEGS_MAX) return false;
    pins_[count_] = pin;
    ons_[count_] = on;
    ++count_;
    return true;
  }

  // The state of a known leg; an unknown leg reads as off (the boot default
  // — a leg nobody commanded yet must never read as powered).
  bool on(long pin) const {
    const int i = indexOf(pin);
    return i >= 0 && ons_[i];
  }

  int count() const { return count_; }
  long pinAt(int i) const { return pins_[i]; }
  bool onAt(int i) const { return ons_[i]; }

 private:
  long pins_[PIN_LEGS_MAX] = {0};
  bool ons_[PIN_LEGS_MAX] = {false};
  int count_ = 0;
};

} // namespace espnet
