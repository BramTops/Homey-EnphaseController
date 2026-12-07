---
title: Widgets
nav_order: 4
---

# 📊 Dashboard widgets
{: .no_toc }

Two animated widgets that show your energy at a glance, also with devices from other brands.
{: .fs-6 .fw-300 }

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## The two widgets

### Energy flow

**What it shows:** where your power is going **right now**. Four nodes (**Solar**, **Grid**, **Home** and **Battery**) are connected by tracks, with particles flowing from source to destination. The more power, the more and faster the particles.

Each node shows its power and state:

| Node | States |
|:--|:--|
| Solar | Power |
| Grid | *Importing*, *Exporting*, *Idle*, *Disconnected* during a [power outage](guides/off-grid.md), plus the [tariff](#tariffs) when set |
| Home | *Consuming* |
| Battery | *Charging*, *Discharging*, *Idle*, plus the charge level |

**Best for:** a quick answer to "am I using my own solar right now?".

<p align="center">
  <img src="assets/images/widget-energy-flow-light.png" alt="Energy flow widget, light theme" width="45%">
  <img src="assets/images/widget-energy-flow-dark.png" alt="Energy flow widget, dark theme" width="45%">
</p>

### Energy distribution

**What it shows:** the same power, laid out as **sources on the left** (solar, battery, grid) and **destinations on the right** (home, battery, grid), joined by ribbons. The width of each ribbon is how much power flows that way, so you can see the **split** at once: for example 60% of your solar goes to the house, 30% to the battery and 10% to the grid.

**Best for:** seeing the proportions, for example how much of your home use is covered by solar.

<p align="center">
  <img src="assets/images/widget-energy-distribution-light.png" alt="Energy distribution widget, light theme" width="45%">
  <img src="assets/images/widget-energy-distribution-dark.png" alt="Energy distribution widget, dark theme" width="45%">
</p>

## Adding a widget

1. Edit your Homey dashboard and add a widget from **Enphase Controller**.
2. Choose the **IQ Gateway (Envoy)** the widget should show. With one gateway, it is picked automatically.

The widget needs at least one current device on that gateway: [Solar](devices/solar.md), [Grid](devices/grid.md) or [Battery](devices/battery.md). Gateways with only [legacy devices](devices/legacy.md) are not supported.

### What is drawn

- **Grid** and **Home** are always shown.
- **Solar** and **Battery** are shown once the gateway reports them, or once a [Flow](#using-other-brands) gives them a value.
- **Home** comes from the home consumption meter when you have one. Without it, it is calculated: solar + grid − battery.
- Values that are too old are shown as ***Outdated***, never as current numbers. When the app can't be reached, the widget retries by itself. See [Data freshness](guides/data-freshness.md).

## Settings

Open the widget's settings on the dashboard to tune how it looks. Both widgets share most settings.

| Setting | Default | Range | Energy flow | Energy distribution |
|:--|:--|:--|:--:|:--:|
| [Scale](#scale) | Relative | Relative / Absolute | | ✅ |
| [Labels](#labels) | Outside | Outside / Inside | | ✅ |
| [Full-scale power](#full-scale-power) | 5000 W | 500–20000 | ✅ | ✅ |
| [Deadzone](#deadzone) | 25 W | 0–500 | ✅ | ✅ |
| [Particle speed](#particle-speed) | 100% | 10–400 | ✅ | ✅ |
| [Trail length](#trail-length) | 10 | 2–40 | ✅ | ✅ |
| [Particle opacity](#particle-opacity) | 90% | 0–100 | ✅ | ✅ |
| [Track / Ribbon opacity](#track-and-ribbon-opacity) | 20% | 0–100 | ✅ | ✅ |

### Full-scale power

**How it works:** the power at which a flow looks "full": maximum density and speed of particles in both widgets, maximum width of a track in *Energy flow*. Lower power is drawn proportionally smaller and slower.

**Why change it?** Set it to about the **highest power you normally see**, such as your solar peak or main fuse capacity. Too high, and everyday flows look thin and slow; too low, and everything looks the same above that power.

### Deadzone

**How it works:** flows at or below this power are **not drawn**.

**Why change it?** Meters always measure a few watts of noise, for example a grid connection showing 10 W in and out while you are self-sufficient. The deadzone hides those small flows so the widget only shows what matters. Raise it if you still see restless little flows; set it to 0 to see everything.

### Scale

*Energy distribution only.*

**How it works:**
- **Relative**: the diagram always uses the full height. 300 W and 6000 W look the same size; only the split matters.
- **Absolute**: the diagram grows with the total power, up to the full-scale power, which fills the whole height.

**Why change it?** Choose *Absolute* when you also want to see **how much** is flowing, not only how it is divided. At night the diagram is then small; at noon it is full.

### Labels

*Energy distribution only.*

**How it works:**
- **Outside**: labels next to the bars, on the left and right.
- **Inside**: labels on top of the flows.

**Why change it?** On a narrow widget, *Inside* leaves more room for the ribbons.

### Particle speed

**How it works:** the overall speed of the particles. 100% is the default; 200% is twice as fast.

**Why change it?** Purely taste. Slower is calmer on a wall tablet; faster makes changes stand out more.

### Trail length

**How it works:** the length of the fading tail behind each particle, from 2 (short dots) to 40 (long streaks).

### Particle opacity

**How it works:** how bright the moving particles are. 100% is fully opaque.

**Why change it?** Lower it when the animation draws too much attention on your dashboard.

### Track and ribbon opacity

**How it works:** the brightness of the faint band behind the particles: the **track** in *Energy flow*, the **ribbon** in *Energy distribution*.

**Why change it?** Raise it to see the routes even when little power flows; set it to 0 to show only the particles.

## Using other brands

Have a P1 meter, a battery from another brand, or no Enphase consumption CT clamps? Feed the widget from **any Homey device** with these Flow cards. They **only change the widget**: no device, Insights or Homey Energy values are changed.

| Card | Value | Sign |
|:--|:--|:--|
| *Set solar power in widget* | W | Positive = producing; negative shows as 0 |
| *Set grid power in widget* | W | Positive = importing, negative = exporting |
| *Set home power in widget* | W | Positive = consuming; negative shows as 0 |
| *Set battery power in widget* | W | Positive = charging, negative = discharging |
| *Set battery SoC in widget* | % | 0–100 |

How it works:

- Use the device's **"power changed" trigger** with the value token: *When P1 meter power changed → Then set grid power of [your gateway] in widget to [power]*.
- A Flow value stays current for **10 minutes** (charge level: 25 hours), then shows as *Outdated*. Values that don't change still need a trigger now and then.
- If the gateway **also** measures the same value, the **newest** one wins, so they keep overwriting each other. Only feed values the gateway doesn't have.
- When you feed grid **or** home, the other one is calculated from solar, grid and battery.

{: .tip }
A sign the wrong way around? Many meters report export as positive. Multiply the token by −1 in the Flow (for example with a logic card) before passing it on.

## Tariffs

*Set tariffs in widget* sets the **import** and **export** price per kWh, in euros (for example `0.24`). The widget shows the import price at the grid while you import, and the export price while you export.

The tariffs stay for **25 hours**, so a Flow that runs every hour (or when the price changes) keeps them current. Combine it with a dynamic tariff app to always see the current price.
