'use strict';

/**
 * Enphase account credentials as seen by a device's settings form.
 * Pairing stores the account in the app settings (`user_email` / `password`), not on the device, so a device's
 * credential settings may be empty: an empty field means "keep using the saved account". Saving any other setting
 * must therefore never need the credentials again (before 2.0.6 the form marked them required, and whatever was
 * typed or autofilled into them was sent to Enphase on every save). Values are trimmed like the pairing views do.
 */

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sameEmail(a, b) {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

function savedAccount(homey) {
  return {
    email: clean(homey.settings.get('user_email')),
    password: clean(homey.settings.get('password')),
  };
}

// Saved password only fills in for the saved account's email, never for a different account.
function resolveCredentials(homey, settings = {}) {
  const saved = savedAccount(homey);
  const email = clean(settings.user_email);
  const password = clean(settings.password);
  if (!email) return { userEmail: saved.email, password: password || saved.password };
  if (password) return { userEmail: email, password };
  return { userEmail: email, password: sameEmail(email, saved.email) ? saved.password : '' };
}

// Clearing a credential field, or re-entering the email already in use, keeps the current login.
// `entered`: credentials came from the form (save as the account on success).
function planCredentialChange(homey, oldSettings, newSettings, changedKeys) {
  const resolved = resolveCredentials(homey, newSettings);
  const current = resolveCredentials(homey, oldSettings);

  const passwordEntered = changedKeys.includes('password') && !!clean(newSettings.password);
  const newEmail = clean(newSettings.user_email);
  const accountSwitched = changedKeys.includes('user_email') && !!newEmail && !sameEmail(newEmail, current.userEmail);
  const gatewayChanged = changedKeys.includes('envoy_serial') || changedKeys.includes('envoy_ip');

  const entered = passwordEntered || accountSwitched;
  const login = entered || gatewayChanged;
  return {
    login,
    entered,
    missingPassword: login && (!resolved.userEmail || !resolved.password),
    userEmail: resolved.userEmail,
    password: resolved.password,
  };
}

// Fill only the email (password stays in app settings; empty field means "keep saved password").
// device.setSettings() does not trigger onSettings, so this never causes a login.
async function fillAccountEmail(device) {
  try {
    if (clean(device.getSetting('user_email'))) return;
    const { email } = savedAccount(device.homey);
    if (!email) return;
    await device.setSettings({ user_email: email });
    device.log('Account email setting filled in from the saved account.');
  } catch (err) {
    device.error('Failed to fill in the account email setting:', err.message);
  }
}

async function saveAccount(homey, userEmail, password) {
  await homey.settings.set('user_email', clean(userEmail));
  await homey.settings.set('password', clean(password));
}

module.exports = {
  clean,
  resolveCredentials,
  planCredentialChange,
  fillAccountEmail,
  saveAccount,
};
