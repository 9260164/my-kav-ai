# Email Secretary (Yemot line)

A phone secretary for Gmail on the Yemot HaMashiach line (extension 5).
You call, press **\*** and speak, press **#** when you've finished, and Gemini answers in its own voice:
it reads, searches and summarises emails and attachments, drafts replies, forwards, and sends (only after you say yes).

The previous Kav AI code is kept on the branch **`kav-ai-backup`**.
To go back to it: on GitHub, merge or copy that branch into `main`, and Render redeploys automatically.

## How a call works

| You do | What happens |
|---|---|
| Call extension 5 | The secretary greets you |
| **\*** | Beep, then speak. Also stops the secretary in the middle of an answer |
| **#** | You've finished speaking; the secretary answers |
| Nothing for ~35 seconds | Short goodbye and the call ends |

While it looks something up it says "one moment" and a soft blip plays until the answer is ready.
Only the owner's phone number can use the line (stored as a hash, not in plain text).

## Settings (Render, Environment)

Uses the settings Kav AI already had:

| Variable | Use |
|---|---|
| `GEMINI_API_KEYS` | Gemini key(s). One of them also unlocks the encrypted Gmail link in `server.js` |
| `YEMOT_TOKEN` | `<system number>:<password>`, for uploading and downloading sound files |
| `EXT_PATH` | Yemot folder for temporary sound files (default `1`) |

Optional: `GMAIL_SCRIPT_URL` and `GMAIL_SCRIPT_SECRET` (override the encrypted Gmail link),
`LIVE_MODEL` (default `gemini-3.8-live`), `SECRETARY_VOICE` (default `Charon`),
`ALLOWED_CALLER_HASHES` (replace the allowed caller list).

## Yemot

Extension 5 `ext.ini` (unchanged from Kav AI):

```
type=api
api_link=https://<your service>.onrender.com/yemot
```

Gmail access goes through the user's own Google Apps Script bridge (`secretary-apps-script.gs`, deployed separately).
