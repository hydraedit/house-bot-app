# Apps Script changes for Duet

The House Bot backend lives in the "House Bot" Apps Script project, not in
this repo. These are the changes to paste into it so Claude Duet can use the
same task list as Telegram. Nothing here changes how Telegram works.

## 1. Add `DuetApi.gs`

In the Apps Script editor, add a script file named `DuetApi` and paste in
[`DuetApi.gs`](DuetApi.gs).

## 2. Route `?api=1` in `doPost` (file `Webhook`)

Add the middle block at the top of `doPost`, next to the Mini App check:

```js
function doPost(e) {
  if (e && e.parameter && e.parameter.miniapp === '1') {
    return handleMiniAppRequest(e);
  }
  if (e && e.parameter && e.parameter.api === '1') {
    return handleDuetApiRequest(e);
  }
  // ...rest unchanged
```

## 3. Script properties

Project Settings > Script properties:

| Property | Value |
| --- | --- |
| `DUET_API_KEY` | A long random string (e.g. `openssl rand -hex 32`). Required. |
| `DUET_ACTOR_ID` | Optional. Telegram user id that Duet's changes are credited to. Defaults to `USER_A_ID`. |
| `DUET_MIRROR_TO_TELEGRAM` | Optional. Set to `false` to stop Duet changes from posting or refreshing task cards in the family chat. Default on. |

## 4. Redeploy

Deploy > Manage deployments > edit the existing deployment > Version: New
version > Deploy. Editing the existing deployment keeps the `/exec` URL, so the
Telegram webhook and the Mini App relay keep working untouched.
