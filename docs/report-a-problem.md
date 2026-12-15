---
title: Report a problem
nav_order: 7
---

# 🐞 Report a problem
{: .no_toc }

Found a bug? Send a Diagnostics Report, then report the problem on GitHub (preferred) or on the Homey Community forum.
{: .fs-6 .fw-300 }

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## Before you start

- Check the [FAQ and troubleshooting](faq.md) page. Your question may already be answered there.
- Use the search box at the top of this page to search all the documentation.
- For questions, ideas and feedback, use the [Homey Community topic](https://community.homey.app/t/app-pro-enphase-controller/155720) ([Dutch community topic](https://community.homey.app/t/app-pro-enphase-controller-nl/163515)).
- Bugs are preferably reported as a [GitHub issue](https://github.com/BramTops/Homey-EnphaseController/issues). Posting on the [Homey Community topic](https://community.homey.app/t/app-pro-enphase-controller/155720) ([Dutch community topic](https://community.homey.app/t/app-pro-enphase-controller-nl/163515)) is also fine. Either way, a Diagnostics Report is required.

## Step 1: Create a Diagnostics Report

A Diagnostics Report sends the app's recent logs to the developer. It shows what the app saw and did at the moment things went wrong, which is usually impossible to work out from a description alone. It doesn't contain your Enphase password.

{: .warning }
> **Create the report within 15 minutes of the problem.**
>
> The report only holds the app's most recent logs. After about 15 minutes, the moment of the error is no longer in it and the report can't be used. If the problem has already passed, wait until it happens again and create the report straight away.

[Open your Homey at my.homey.app](https://my.homey.app/){: .btn .btn-primary .mb-2 }

Then:

1. Go to **Settings** (⚙️) → **Apps**.
2. Open **Enphase Controller**.
3. Choose **Create Diagnostics Report** (at the bottom of the app page).
4. Describe the problem briefly in the message field: what you expected and what actually happened.
5. Confirm to send the report.
6. Homey shows a **report ID**, a code like `a1b2c3d4-e5f6-7890-abcd-ef1234567890` (a UUID). **Copy it or take a screenshot.** You need it in the next step.

{: .tip }
Can't find the report ID anymore? Create a new report: as long as you're still within 15 minutes of the problem, that works just as well.

## Step 2: Report the problem

**Preferred:** go to [GitHub issues](https://github.com/BramTops/Homey-EnphaseController/issues) and choose **New issue**. You need a free GitHub account.

**Alternative:** post on the [Homey Community topic](https://community.homey.app/t/app-pro-enphase-controller/155720) ([Dutch community topic](https://community.homey.app/t/app-pro-enphase-controller-nl/163515)).

Include these three things:

| What | Example |
|:--|:--|
| **Report ID** (from step 1) | `a1b2c3d4-e5f6-7890-abcd-ef1234567890` |
| **What you expected** | "Solar power should show about 3 kW, the same as in the Enphase app." |
| **What actually happened** | "Solar power stayed at 0 W all morning." |

That's all: your devices, app version and hardware are already in the Diagnostics Report.

{: .important }
**Always mention the report ID.** Without it the report can't be matched to your issue or post, and the logs are what make the problem solvable.

## What happens next

The report is matched to your issue or post through the report ID. If more information is needed, you'll get a reply there, so keep an eye on your GitHub or forum notifications. Once it's fixed, the fix is usually available in the [test version](https://homey.app/en-nl/app/nl.creitive.enlighten/test/) first, and later in the [App Store version](https://homey.app/en-nl/app/nl.creitive.enlighten/). Releases are listed in the [changelog](changelog.md).
