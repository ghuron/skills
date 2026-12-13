---
name: vesync
description: "Read and control a Levoit humidifier through the VeSync app's cloud: room humidity, target, mode, mist level, water tank, display, night light and timer; turn it on or off, set the target humidity, mode (auto, sleep, manual) or mist level, switch the display, night light or auto stop, set an off timer. Use when the user asks about their humidifier, Levoit, OasisMist or VeSync, how humid a room is, whether the water tank is empty, or wants the humidifier on, off, stronger, quieter or set to a humidity."
license: MIT-0
compatibility: "Requires Node.js 22+ and network access to smartapi.vesync.eu (smartapi.vesync.com for US accounts); a VeSync account with a password and no verification code at login. Controls the Levoit OasisMist 1000S (LUH-M101S); tested on the EU model. Env: VESYNC_EMAIL and VESYNC_PASSWORD, and VESYNC_DEVICE (name or id, if several), from the environment or a .env in the skill folder (the environment wins)."
---
# Commands

```bash
node scripts/vesync.mjs devices                 # every device on the account: name, model, id, online, supported
node scripts/vesync.mjs status                  # on, humidity, target, mode, mist, water, display, night light, timer
node scripts/vesync.mjs on | off                # turn the humidifier on or off
node scripts/vesync.mjs humidity <40-80>        # target humidity in %; switches to auto mode
node scripts/vesync.mjs mist <1-9>              # mist level; switches to manual mode
node scripts/vesync.mjs mode <mode>             # auto, sleep or manual
node scripts/vesync.mjs display <on|off>        # the display
node scripts/vesync.mjs autostop <on|off>       # pause once the target humidity is reached
node scripts/vesync.mjs nightlight <off|1-100>  # night light off, or on at that brightness
node scripts/vesync.mjs timer <minutes|off>     # turn off after that many minutes, or cancel the timer
```

Every command prints JSON. All commands except `devices` and `status` change the humidifier at
once, as the app does, so run them only when the user asks.

# Auth

The humidifier listens on no port; everything goes through the VeSync cloud. Each run logs in with
`VESYNC_EMAIL` and `VESYNC_PASSWORD`, the VeSync app's login, and finds the account's region (EU
or US) itself.

# Output notes

`status` comes from a copy the VeSync cloud refreshes about every 3 minutes. The humidifier applies
a change at once, but `status` can show the old values for up to 3 minutes after it. Don't
report that a change failed because `status` doesn't show it yet: a command that printed `ok`
was accepted by the humidifier. Only `timerMinutes` is read live.

`status`: `humidity` is the room's humidity in %, `target` the humidity auto mode aims for.
`mode` is `auto` (mist to reach the target), `sleep` (quiet, display dark) or `manual` (fixed
`mist` level 1 to 9). In auto and sleep mode the humidifier sets `mist` itself. `water` is `ok`,
`empty` or `tank removed`: it doesn't mist without water. `targetReached` is true while auto stop
has paused it at the target. `nightLight` is the brightness, 0 when off. `timerMinutes` is the
time until the off timer turns it off, null without one. `errorCode` is null unless the device
reports a fault.

`humidity` and `mist` print `mode` when they had to switch the mode first: the target can only be
set in auto mode, the mist level only in manual mode. In sleep mode the display can't be changed.
While the humidifier is off it refuses settings such as the display, which then fail with "turn it
on first"; the night light still works.

`devices` lists every VeSync device on the account; `supported` marks the ones this skill controls.
For another humidifier, tell the user that only the OasisMist 1000S is supported so far.
