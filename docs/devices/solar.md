---
title: Enphase Solar
parent: Devices
nav_order: 1
---

# ☀️ Enphase Solar
{: .no_toc }

Your solar production, live, plus the controls to switch or limit it.
{: .fs-6 .fw-300 }

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## Overview

**Enphase Solar** is the main device of the app. It shows how much your panels produce now, today and in total. With an installer/DIY account it can also **turn production on and off** and **limit it**. It is a *solar panel* device in Homey, so its energy counts as solar production in Homey Energy.

Add this device first: the [Solar inverters](inverters.md) device needs it.

## Measurements

| Capability | Unit | Description |
|:--|:--|:--|
| **Solar power** | W | What your panels produce right now. |
| **Solar energy** | kWh | Total energy produced over the lifetime of the system, as counted by the IQ Gateway (Envoy). Used by Homey Energy. |
| **Solar energy today** | kWh | Energy produced since midnight. |
| **Micro-inverters** | – | How many microinverters are currently reporting to the gateway. |
| **Last Envoy update** | time | When the newest solar reading was taken. If this stops moving, the readings are getting old. See [Data freshness](../guides/data-freshness.md). |
| **Solar power L1 / L2 / L3** | W | Solar power per phase. |
| **Wi-Fi strength** | % | Wi-Fi signal of the gateway. |

{: .hardware }
> - **Solar power L1/L2/L3** only appear on **3-phase systems with a production meter** after you turn on the **Per-phase values** setting.
> - **Wi-Fi strength** only appears when the gateway is **connected over Wi-Fi**. On a wired connection it is removed automatically.

### Where does solar power come from?

| Your gateway | Source | Update speed |
|:--|:--|:--|
| **Metered** (production CT clamps installed) | Production meter | Live, every [update interval](../getting-started.md#settings-shared-by-all-devices) (default 15 s) |
| **Not metered** | Sum of the microinverters | About every 5 minutes (the microinverters report at that rate) |

{: .tip }
Does your gateway say it has a production meter, while solar power stays near 0 W during the day? Then the meter probably has no CT clamps. Turn on [Ignore production meter](#settings).

## Status values

These show what your gateway supports and what the app is allowed to do.

| Capability | Values | Meaning |
|:--|:--|:--|
| **Power production** | On / Off | Whether the gateway is currently producing (not turned off or limited to 0 W). |
| **Control access** | Yes / No | **Yes** with an installer/DIY account: production can be controlled. **No** with an owner account: read-only. |
| **Metered gateway** | Yes / No | Whether production CT clamps are active. Metered gateways respond much faster to on/off and support export limiting. |
| **Production limiting** | Yes / No | Whether the gateway accepted the production limit test. Only shown on metered gateways with control access. |

## Controls

{: .hardware }
Controls need an **installer/DIY account**. Production limiting also needs a **metered gateway** that **supports production limits**. Without these, the controls are not shown.

| Capability | Description |
|:--|:--|
| **Power production** (on/off) | Turns solar production on or off. Works with Homey's standard on/off Flow cards and with *Turn all devices off*. |
| **Production limit mode** | *Normal solar production*, *Custom solar production*, *Self-use only* or *No production*. |
| **Production limit** | The maximum production in watts, used in *Custom solar production* mode. |

How these work together, what each mode does and what to expect from the gateway is explained in [Production control](../guides/production-control.md).

## Settings

| Setting | Default | Group |
|:--|:--|:--|
| [Email address / Password](#email-address-and-password) | from pairing | Enphase account |
| [Serial number / Local IP address](#serial-number-and-local-ip-address) | from pairing | IQ Gateway (Envoy) |
| [Always on](#always-on) | On (devices added before 2.2.1: Off) | Advanced |
| [Ignore production meter](#ignore-production-meter) | Off (pairing may turn it on) | Advanced |
| [Self-use offset](#self-use-offset) | 0 W | Advanced |
| [Update interval](#update-interval) | 15 s | Advanced |
| [Per-phase values](#per-phase-values) | Off | Advanced |

### Email address and password

The Enphase account the app uses to log in to the gateway. **Leave the password empty** to keep the saved one. Only enter it after you changed your password at Enphase, or to switch to another account.

When you save, the new login is **tested first**. If it fails, nothing changes and the old login keeps working.

**Why change it?** Switch from an owner account to an **installer/DIY account** to get the [controls](#controls). They appear right after saving; with an owner account they are removed again.

### Serial number and local IP address

Which gateway this device belongs to. Both are filled in during pairing.

- The app **finds the gateway again by itself** when it gets a new IP address, so you rarely need to change this.
- Enter an IP address (for example `10.0.0.123`), not a hostname.
- Only change the serial number when the gateway itself was replaced.

### Always on

**How it works:** the device can't be switched off. *Off* and *No production* are refused, including from *Turn all devices off* Flows, and you get the message *This device is set to 'Always on'*. Turning it on while production is off switches production back on right away.

**Why use it?** Homey's *Turn all devices off* (for example in an "away" or "night" Flow) would otherwise also stop your solar production. Use it too if you only want to monitor production and never control it by accident.

### Ignore production meter

**How it works:** the app ignores the gateway's production meter and uses the **microinverters** for solar power and energy instead.

**Why use it?** Some gateways say they have a production meter while **no production CT clamps are installed**. That meter then reads a few watts of noise, so solar power stays near 0 W while the panels produce. Pairing detects this and turns the setting on for you; you only need to change it yourself when the situation changes, for example after CT clamps are installed.

{: .warning }
> This setting has side effects:
> - Power and energy update **about every 5 minutes** instead of live.
> - The gateway counts as **not metered**, so production limiting is not available and on/off responds slower.
> - Values based on solar power, like home consumption without a consumption CT, follow the microinverters too.
> - *Solar energy today* starts again from 0 when you change it.
>
> Do **not** turn it on when production CT clamps are installed.

### Self-use offset

**How it works:** the export limit, in watts, used in the **Self-use only** [mode](../guides/production-control.md#production-limit-modes). At 0 W the gateway lets the panels produce only what the house (and battery) uses. At 200 W, for example, up to 200 W may still go to the grid.

**Why use it?** The gateway regulates with a small delay. With exactly 0 W, a sudden drop in consumption can make it cut production harder than needed, or a sudden rise can make you import briefly. A small offset gives it room. Some grid operators also accept a small export.

The offset is used the next time *Self-use only* is selected.

### Update interval

**How it works:** how often live solar power is read from the gateway: 5 to 120 seconds, default 15. All devices of one gateway share a single connection, and the **fastest interval of those devices is used for all of them**.

**Why change it?**
- **Shorter** (5–10 s) when Flows must react quickly, for example to switch appliances on solar surplus.
- **Longer** when your gateway is slow or unresponsive. Short intervals put more load on it. See [Why not shorter by default?](../faq.md#why-isnt-the-default-update-interval-shorter)

{: .note }
This only speeds up solar power on a **metered** gateway. Without production CT clamps, solar power follows the microinverters (about every 5 minutes), whatever the interval. Energy totals update every 2 minutes.

### Per-phase values

**How it works:** adds **Solar power L1 / L2 / L3** on 3-phase systems with a production meter. No effect on single-phase systems. Turning it off removes these values **and their Insights history**.

**Why use it?** To see how your solar production is divided over the phases, for example to put heavy appliances on the phase with the most solar. Most people don't need it, so it's off by default.

## Flow cards

The Solar device uses Homey's standard cards for its capabilities, for example:

- **When:** *Solar power changed*, *Turned on / off*, *Solar energy today changed*.
- **And:** *Is turned on*, *Solar power is greater than …*.
- **Then:** *Turn on / off*, and setting the production limit and limit mode (with control access).

{: .tip }
Combine *Solar power* with grid power from the [Grid](grid.md) device to switch appliances on when you have surplus solar. Or use a dynamic tariff app to turn production off when the price goes negative: see [Production control](../guides/production-control.md#example-negative-energy-prices).

## Good to know

- **Sharing a gateway with a legacy device.** If an *Envoy Gateway (Legacy)* or *Enphase Solar (Legacy)* device exists for the same gateway, this device stays **unavailable** so two devices can't control production at the same time. Rebuild your Flows, then remove the legacy device. See [Legacy devices](legacy.md).
- **Lifetime counter glitches.** Right after a gateway restart, the lifetime counter can briefly read too low. The app skips such readings, so *Solar energy today* and Homey Energy don't jump.
- **Negative night-time values** from the meter are shown as 0 W.
