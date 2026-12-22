---
title: Updates and data freshness
parent: Good to know
nav_order: 5
---

# Updates and data freshness
{: .no_toc }

How often values update, and what happens when the IQ Gateway (Envoy) doesn't answer.
{: .fs-6 .fw-300 }

---

## How often values update

| What | How often |
|:--|:--|
| Solar power (metered gateway), grid power, home power, battery power and level | Every **update interval** (default 15 s, range 5–120 s) |
| Energy totals, energy today, micro-inverter count, production status | Every **2 minutes** |
| Solar power (gateway without production CT clamps) | About every **5 minutes** |
| Per-inverter values ([Solar inverters](../devices/inverters.md)) | About every **5 minutes** |
| [Grid status](off-grid.md) (with System Controller / Meter Collar) | At most every 20 s, about **30 s** at the default interval |
| Wi-Fi signal | Every 2 minutes |

The update interval is a device setting. When devices of one gateway have different intervals, the fastest one is used for all of them.

{: .note }
Shorter intervals give faster updates but put more load on the gateway. The default of 15 seconds works well for most systems. Some gateway values only refresh every few minutes, whatever interval you choose.

## When the gateway doesn't answer

The app is built so that **a short hiccup never causes wrong values or false alarms**:

- **Last good value stays.** A missing or outdated reading is never replaced by 0. The capability keeps its last good value.
- **Last Envoy update** shows when the newest reading was taken. If it stops moving, the values are getting old.
- **Widgets show *Outdated*** for readings that are too old, instead of showing them as current.
- **30 minutes of grace.** A device only becomes **unavailable** after **30 minutes** of continuous errors. A gateway reboot or a Wi-Fi drop doesn't make your devices flip, so it doesn't fire Flows either.
- **[Grid status](off-grid.md)** becomes *Unknown* after about 90 seconds without fresh data, but the off-grid Flows ignore this.
- **New IP address?** A gateway connected by both Ethernet and Wi-Fi can have two IP addresses. The app keeps using the current address while it works. If it can't reach the gateway, it looks for another address and checks the gateway's serial number before switching. A gateway that is only slow to answer is not a reason to switch.

## Energy counters

- **"Today" values** start again at midnight in your Homey's time zone.
- **Lifetime totals never run backwards.** Right after a gateway restart, its counters can briefly read too low. The app skips those readings, so Homey Energy doesn't see a jump.
- **Battery totals** are kept per gateway, also when you remove and re-add the [Battery](../devices/battery.md) device.
