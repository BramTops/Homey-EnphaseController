---
title: Devices
nav_order: 3
has_children: true
has_toc: false
---

# Devices

Enphase Controller splits your system into separate devices, so each one fits naturally in Homey, Homey Energy and your Flows.

| Device | Homey type | Homey Energy | Details |
|:--|:--|:--|:--|
| ☀️ **Enphase Solar** | Solar panel | Solar production | [Read more](solar.md) |
| 🔌 **Enphase Grid** | Sensor | Main meter (import and export) | [Read more](grid.md) |
| 🔋 **Enphase Battery** | Battery | Home battery (charged and discharged) | [Read more](battery.md) |
| 🩺 **Enphase Solar inverters** | Solar panel | – | [Read more](inverters.md) |
| 🗄️ Legacy devices | – | – | [Being retired](legacy.md) |

## Capabilities that depend on your hardware

Not every system has every value. A capability **only appears when your system supports it**, and it is added or removed automatically when that changes, for example after an installer adds CT clamps. These are marked in the device pages:

{: .hardware }
This marker means the capability needs specific hardware, a specific account type or a setting.

The complete overview is in [Hardware and features](../guides/hardware.md).

## Units and signs

- **Power** is in watts (W) and **energy** in kilowatt-hours (kWh).
- **Grid power**: positive = importing from the grid, negative = exporting.
- **Battery power**: positive = charging, negative = discharging.
- **"Today" values** reset at midnight in your Homey's time zone.
