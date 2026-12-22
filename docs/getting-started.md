---
title: Getting started
nav_order: 2
---

# Getting started
{: .no_toc }

Add your Enphase system to Homey in a few minutes.
{: .fs-6 .fw-300 }

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## What you need

- A **Homey Pro** (the app runs locally and is not available for Homey Cloud).
- An **Enphase IQ Gateway (Envoy)** on the same network as Homey.
- The **email address and password of your Enphase account**. The gateway only accepts local connections with a token from Enphase, so the app logs in once with your account to get one. After that, all data comes from the gateway on your network.

## Which Enphase account?

Both **owner** and **installer / DIY** accounts let you monitor all devices and use Insights, Homey Energy, widgets and alerts. Which controls you can use depends on your account type and the hardware in your system.

| What you can do | Owner (homeowner) | Installer / DIY (maintainer) |
|:--|:--:|:--:|
| [Solar](devices/solar.md) – monitor production | ✅ | ✅ |
| Solar – [turn production on or off](devices/solar.md#controls) | ❌ | ✅ |
| Solar – limit production | ❌ | ✅ On supported metered gateways |
| [Grid](devices/grid.md) – monitor import, export and home consumption | ✅ | ✅ |
| Grid – [disconnect from or reconnect to the grid](guides/off-grid.md#going-off-grid-on-purpose) | ❓ | ✅ |
| [Battery](devices/battery.md) – monitor battery level and power | ✅ | ✅ |
| Battery – charge, discharge or change mode | ❌ | ❌ |
| [Inverters](devices/inverters.md) – monitor each microinverter’s power and status | ✅ | ✅ |
| Inverters – control individual microinverters | ❌ | ❌ |

The **Grid** switch requires an **IQ System Controller**. To go off-grid, first disable [Always on](devices/grid.md#always-on) in the Grid device settings. It’s enabled by default.

{: .note }
The app checks your account type on every login. If you switch accounts in the device settings or with **Repair**, the app automatically adds or removes the solar controls. Check **Control access** on [Enphase Solar](devices/solar.md#status-values) to see whether you can control production.

### Getting control (maintainer) access

With only an owner account, you can give yourself control access by registering a company and making it the maintainer of your system.

1. [Register a company with Enphase](https://enlighten.enphaseenergy.com/manager/registration). Under *User Type*, pick **Installer → Company Admin**. Choose any company name, and use a **different email address** than the one of your owner account.
2. Log in to Enlighten with your **owner** account.
3. Go to **Menu → Account → My access control**.
4. Under *Provide another company access by entering the email address of an Enlighten user from that company*, enter the email address of your new company and choose **Grant access**. Right above it you'll see the name of your actual installer. Remember it.
5. Below that, in the **PV system maintainer** drop-down, select your new company.
6. The page now lists your installer as **PV Installer** and your own company as **PV System Maintainer**.
7. Use the **login of your new company** in the Enphase Controller app.

{: .note }
You can also register as a **Do-It-Yourself (DIY) Installer**, and the app works with DIY accounts too. This may not be possible to undo, though. The company route above can always be reverted.

{: .tip }
You can undo this at any time with the delete buttons on the same page. Before contacting your installer for help or warranty, remove your own company as maintainer and make your installer the maintainer again, so they have remote access to your system again.

## Adding your first device

1. In Homey, go to **Devices → +** and choose **Enphase Controller**.
2. Pick **Enphase Solar**. Start with this one: the [Solar inverters](devices/inverters.md) device needs it.
3. The app looks for your gateway on the network. When it finds it, the **serial number and IP address are filled in for you**. If it doesn't, enter them yourself: the serial is on the gateway's label, the IP address is in your router's device list.
4. Enter your **Enphase email and password** and choose **Authenticate**.
5. The app connects to the gateway and tells you whether you can **control solar production** (installer/DIY) or **monitor it only** (owner).
6. Add the device.

During pairing the app also checks:

- **The right gateway**: whether the IP address belongs to the gateway with that serial number. See [Gateway check](#gateway-check).
- **Production limiting**: on a metered gateway with an installer/DIY account, it tests whether the gateway accepts production limits. The test briefly writes a setting and puts your original setting back straight away. See [Production control](guides/production-control.md).
- **Unwired production meter**: some gateways say they have a production meter while no CT clamps are installed. Solar power would then stay around 0 W. The app detects this and turns on [Ignore production meter](devices/solar.md#settings) for you.

## Adding more devices

Add [Enphase Grid](devices/grid.md), [Enphase Battery](devices/battery.md) and [Enphase Solar inverters](devices/inverters.md) the same way. **Your validated account is remembered**, so you don't need to type your email and password again.

{: .tip }
All devices of one gateway share a single connection. Adding more devices does not put more load on the gateway than needed.

**More than one gateway?** That works too. Add a separate set of devices for each gateway.

## Settings shared by all devices

Each gateway device (Solar, Grid, Battery) has these settings:

| Setting | What it does |
|:--|:--|
| **Email address / Password** | The Enphase account used for this gateway. Leave the password empty to keep the saved one. Only enter it after changing your password at Enphase, or to switch accounts. |
| **Serial number / Local IP address** | The gateway this device belongs to. Use an IP address (for example `10.0.0.123`), not a hostname. |
| **Update interval** | How often live values are read, from 5 to 120 seconds (default **15**). Shorter intervals give faster updates but put more load on the gateway. When devices of the same gateway have different intervals, the fastest one is used. |

## Changing the connection: Repair

If your password changed or the gateway moved, open the device and choose **Repair** (available for Solar, Grid, Battery and Solar inverters). For gateway devices, Repair looks for a new IP address on your network automatically, lets you leave the password empty to keep the saved one, and updates all devices on the same gateway while keeping your Flows and Insights. The other way is to change the settings directly.

{: .note }
**New IP address?** Since version 2.2 the app finds the gateway again by itself when your router gives it a new IP address. Repair is only needed when automatic discovery doesn't work on your network. Giving the gateway a fixed IP address in your router is still the most reliable option.

### Gateway check

When you add a device, use Repair, or change the login, serial number or IP address in the settings, the app first reads the serial number from the gateway. It only signs in when that number matches yours. This prevents your access from being sent to another device by mistake, for example after a typing error or when the IP address now belongs to something else.

- **"The gateway at this IP address has serial number …"**: the address belongs to a different gateway. Correct the IP address or the serial number.
- **"The gateway could not be verified at this IP address"**: nothing answered, or it isn't an IQ Gateway (Envoy). Check the IP address and that the gateway is powered and on the network, then try again.

In both cases nothing is changed, so existing devices keep their current connection.

## Next steps

- Look at what each device can do: [Solar](devices/solar.md), [Grid](devices/grid.md), [Battery](devices/battery.md), [Solar inverters](devices/inverters.md).
- Put the [dashboard widgets](widgets.md) on your Homey dashboard.
- Coming from an older version? Replace the [legacy devices](devices/legacy.md).
