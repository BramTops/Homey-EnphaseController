---
title: FAQ and troubleshooting
nav_order: 6
---

# FAQ and troubleshooting
{: .no_toc }

<details open markdown="block">
  <summary>Questions</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## Why don't I see the on/off switch or the production limit?

Controls need an **installer/DIY account**; with an owner account the device is read-only. Production limits also need a **metered gateway** that supports limits. Check **Control access**, **Metered gateway** and **Production limiting** on the [Solar](devices/solar.md#status-values) device, and see [Production control](guides/production-control.md#what-you-need).

## Solar power stays near 0 W while the sun is shining

Your IQ Gateway (Envoy) probably reports a production meter that has no CT clamps. Turn on [Ignore production meter](devices/solar.md#settings) in the Solar device settings. Solar power then comes from the microinverters (about every 5 minutes).

## My new Solar device says "Not active: an Envoy Gateway (Legacy) … device exists"

A legacy device still exists for the same gateway. Rebuild your Flows with the new device, then remove the legacy one. See [Legacy devices](devices/legacy.md#how-to-switch).

## A Flow stopped working after an app update

While the [legacy devices](devices/legacy.md) are being retired, the current devices can still get small changes, such as a renamed energy value. The app moves your devices over by itself, but a Flow card that used the old value can show an error. Open the Flow, select the value again on that card and save. Insights history of that value starts again from the update.

## Why are home consumption values missing on the Grid device?

They need consumption CT clamps that measure total home consumption. Without them the gateway can't report home consumption. The [energy flow widget](widgets.md) can still calculate it, or you can feed it from another device.

## Production turned back on by itself, just after the hour

The gateway syncs with Enphase's cloud every hour and this can reset an "off" command. The app switches it off again within about two minutes. See [Production control](guides/production-control.md#the-gateways-hourly-cloud-sync).

## I get an "Inverter mismatch" alert

The gateway reports a different set of microinverters than when the [Solar inverters](devices/inverters.md#inverter-mismatch-after-changes) device was added, for example after panels were added or replaced. Remove and re-add the Solar inverters device.

## One panel always shows "Underperforming"

Panels facing another direction or in partial shade naturally peak lower. Raise the **Inverter underperformance** threshold in the [Solar inverters](devices/inverters.md#settings) settings.

If that panel has no reason to peak lower, it may really be underperforming. Check it for dirt, damage or new shade (for example a grown tree), or have your installer inspect the panel and its microinverter.

## The values stopped updating

Check **Last Envoy update** on the device. If the gateway is unreachable, devices keep their last values and only become unavailable after 30 minutes. Check that the gateway is powered and on the network. If its IP address changed, the app normally finds it again by itself; otherwise use **Repair**. See [Data freshness](guides/data-freshness.md#when-the-gateway-doesnt-answer).

## Why isn't the default update interval shorter?

The IQ Gateway (Envoy) has limited hardware. Asking it for data too often can slow it down or make it stop answering for a while. That's why the default [update interval](getting-started.md#settings-shared-by-all-devices) is 15 seconds and not as short as possible.

The app is careful with the gateway: all devices of one gateway share a single connection, their requests are combined, and the app keeps an eye on the total number of requests.

You can set a shorter interval. If you then see update errors or values that stop updating, make the interval longer again. Other apps (on Homey or elsewhere) that also read from the same gateway add to its load and make this more likely.

## I changed my Enphase password

Open the device settings and enter the new password, or use **Repair**. The new login is tested first; if it fails, the old one keeps working.

## Can I control my battery?

No. The [Battery](devices/battery.md) device only monitors. This is a limitation set by Enphase: the gateway doesn't allow outside apps to control the battery. The app can only add battery control if Enphase opens up that access.

## Is the Enphase EV Charger supported?

No. Enphase doesn't offer a way to access the EV Charger that the app can use. This will only change if Enphase opens up access to it.

## Does the app work without internet?

Data comes from the gateway on your local network. The app only needs Enphase's cloud to log in and get a token for the gateway. The token is renewed now and then, so a long internet outage can eventually interrupt the connection.

## Where do I report a problem?

Questions and feedback go to the [Homey Community topic](https://community.homey.app/t/app-pro-enphase-controller/155720) ([Dutch community topic](https://community.homey.app/t/app-pro-enphase-controller-nl/163515)). For bugs, follow [Report a problem](report-a-problem.md): create a Diagnostics Report within 15 minutes of the problem, then report it with its report ID on GitHub (preferred) or the Community topic.
