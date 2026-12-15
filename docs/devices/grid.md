---
title: Enphase Grid
parent: Devices
nav_order: 2
---

# 🔌 Enphase Grid
{: .no_toc }

What you take from and give back to the grid, what your house uses, and whether the grid is up at all.
{: .fs-6 .fw-300 }

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## Overview

**Enphase Grid** reads the **consumption CT clamps** connected to your IQ Gateway (Envoy). It shows grid import and export, home consumption and, on 3-phase systems, values per phase. With an IQ System Controller or IQ Meter Collar it also tells you when the house is [off-grid](../guides/off-grid.md).

In Homey Energy, this device is a **main meter**: it reports imported and exported energy.

{: .hardware }
This device needs **consumption CT clamps** on your gateway. Without them, the gateway has no grid values to report.

## Grid

| Capability | Unit | Description |
|:--|:--|:--|
| **Grid power** | W | Power exchanged with the grid now. **Positive = importing**, **negative = exporting**. |
| **Grid energy imported** | kWh | Total energy taken from the grid. |
| **Grid energy imported today** | kWh | Energy taken from the grid since midnight. |
| **Grid energy exported** | kWh | Total energy sent to the grid. |
| **Grid energy exported today** | kWh | Energy sent to the grid since midnight. |
| **Last Envoy update** | time | When the newest grid or home reading was taken. |

## Home consumption

{: .hardware }
The home values only appear when your gateway **reports home consumption** (consumption CT clamps that measure total consumption). They are added or removed automatically.

| Capability | Unit | Description |
|:--|:--|:--|
| **Home consumption power** | W | What your house uses right now, wherever it comes from (solar, battery or grid). |
| **Home consumption energy** | kWh | Total energy used by the house. |
| **Home consumption energy today** | kWh | Energy used by the house since midnight. |
| **Home energy exported** / **today** | kWh | The opposite direction of the home consumption meter, as the gateway reports it. On most systems this stays at or near 0. |

## Per-phase values

{: .hardware }
Only on **3-phase systems**, after turning on the **Per-phase values** setting.

| Capability | Unit | When |
|:--|:--|:--|
| **Grid power L1 / L2 / L3** | W | Grid meter reports phases |
| **Grid voltage L1 / L2 / L3** | V | Grid meter reports phases |
| **Home consumption power L1 / L2 / L3** | W | When it can be determined: with a home consumption meter, or on systems without a battery |

Turning the setting off removes these values **and their Insights history**. If the gateway stops reporting phases for a moment, the values are kept and only removed when it keeps happening.

## Off-grid status

{: .hardware }
Only with an **IQ System Controller** or **IQ Meter Collar**. These capabilities and their Flow cards appear automatically once the app sees one of these devices.

| Capability | Values | Description |
|:--|:--|:--|
| **Grid status** | On-grid, Off-grid, Synchronizing with grid, Unknown | Whether the house runs on the grid or on backup power. |
| **Off-grid** | alarm on / off | On while the house runs on backup power, including while synchronizing with the grid. |

What each status means, how fast an outage is detected and which Flow card fires when is explained in [Off-grid detection](../guides/off-grid.md).

With an **IQ System Controller** the device also gets an **on/off** switch (**Grid connection**): *off* switches the house off-grid, *on* reconnects it. [Always on](#always-on) prevents this and is enabled by default. See [Going off-grid on purpose](../guides/off-grid.md#going-off-grid-on-purpose).

## Settings

| Setting | Default | Group |
|:--|:--|:--|
| [Email address / Password](#email-address-and-password) | from pairing | Enphase account |
| [Serial number / Local IP address](#serial-number-and-local-ip-address) | from pairing | IQ Gateway (Envoy) |
| [Always on](#always-on) | On | Advanced |
| [Update interval](#update-interval) | 15 s | Advanced |
| [Per-phase values](#per-phase-values-setting) | Off | Advanced |

### Email address and password

The Enphase account the app uses to log in to the gateway. **Leave the password empty** to keep the saved one. Only enter it after you changed your password at Enphase, or to switch to another account. The new login is tested first; if it fails, the old one keeps working.

An owner account is enough. An owner account is also expected to work for switching off-grid, but that hasn't been confirmed yet.

### Serial number and local IP address

Which gateway this device belongs to. Both are filled in during pairing. The app **finds the gateway again by itself** when it gets a new IP address. Enter an IP address, not a hostname.

### Always on

{: .hardware }
Only has an effect with an **IQ System Controller**.

**How it works:** the house can't be switched off-grid. *Off* is refused, including from *Turn all devices off* Flows, and you get the message *This device is set to 'Always on'*. Turning it on while the house is switched off-grid reconnects it right away. **On by default.**

**Why use it?** Homey's *Turn all devices off* (for example in an "away" or "night" Flow) would otherwise also disconnect your house from the grid.

### Update interval

**How it works:** how often live grid and home power are read from the gateway: 5 to 120 seconds, default 15. All devices of one gateway share a single connection, and the **fastest interval of those devices is used for all of them**.

**Why change it?**
- **Shorter** (5–10 s) for Flows that react to export or import, like switching on a boiler or car charger when you export. It also makes [off-grid detection](../guides/off-grid.md#how-fast-is-an-outage-detected) faster (about 20 s at 5 s).
- **Longer** when your gateway is slow or unresponsive. See [Why not shorter by default?](../faq.md#why-isnt-the-default-update-interval-shorter)

Energy totals (imported, exported, today) update every 2 minutes, whatever the interval.

### Per-phase values {#per-phase-values-setting}

**How it works:** adds **grid power** and **grid voltage** for each phase (L1, L2, L3), plus **home power** per phase when it can be determined (with a home consumption meter, or on systems without a battery). No effect on single-phase systems. Turning it off removes these values **and their Insights history**.

**Why use it?**
- **Grid voltage:** microinverters switch off when the grid voltage gets too high (common on sunny days in streets with a lot of solar). With per-phase voltage in Insights you can see this happen and show it to your grid operator.
- **Balancing phases:** see which phase is heavily loaded, to spread large appliances or to protect your main fuse.
- **Per-phase Flows:** for example limit a car charger when one phase gets close to its maximum.

## Flow cards

### When…

| Card | Tokens | Notes |
|:--|:--|:--|
| *The home consumption power changed* | Power (W) | Needs home consumption. |
| *The home consumption energy changed* | Energy (kWh) | Needs home consumption. |
| *The home consumption energy today changed* | Energy (kWh) | Needs home consumption. |
| *The house went off-grid* | – | Fires **once** per outage. [More](../guides/off-grid.md#flow-cards) |
| *The house is back on the grid* | – | Fires **once** when the outage ends. |
| *The grid status changed* | Grid status, Off-grid (yes/no) | Fires on **every** change, including *Unknown*. |

Plus Homey's standard cards, such as *Grid power changed*.

### And…

| Card | Notes |
|:--|:--|
| *The house is / is not off-grid* | *Synchronizing* counts as off-grid; *Unknown* does not. |

With an IQ System Controller, Homey's standard on/off cards (*Turn on*, *Turn off*, *Turned on/off*, *Is on*) switch or check the grid connection. The grid status follows what the gateway reports, not the switch. [More](../guides/off-grid.md#going-off-grid-on-purpose)

## Good to know

- **Don't count your grid twice.** If you also use the *Enphase Home (Legacy)* device, or another main meter such as a P1 meter, Homey Energy can count grid energy twice. Keep one main meter.
- **Readings are never faked.** When a reading is missing or too old, the last good value stays. It is never replaced by 0. See [Data freshness](../guides/data-freshness.md).
