# Signature of Instagram and WhatsApp webhooks

Code: `custom/lib/comvor/meta_signature.rb`, used by `custom/app/controllers/custom/webhooks/` (hooks in `custom/UPSTREAM_EDITS.md`, section 2).

Meta signs each event: `X-Hub-Signature-256` is `sha256=` and the HMAC-SHA256 of the raw body, with the secret of the subscribed app. The check runs on the raw bytes, before anything is queued.

## Settings

Environment variables of the web role, each `off` (default), `report` or `on`. Any other value counts as `off` and is logged.

| Setting | Channel | Signed with | Also accepted |
|---|---|---|---|
| `COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN` | Instagram, direct login | `INSTAGRAM_APP_SECRET` | `FB_APP_SECRET` |
| `COMVOR_META_SIGNATURE_INSTAGRAM_PAGE` | Instagram through a Facebook page | `FB_APP_SECRET` | `INSTAGRAM_APP_SECRET` |
| `COMVOR_META_SIGNATURE_WHATSAPP_EMBEDDED` | WhatsApp, embedded signup | `WHATSAPP_APP_SECRET` | |
| `COMVOR_META_SIGNATURE_WHATSAPP_MANUAL` | WhatsApp with a typed key | not known here, so never refused | `WHATSAPP_APP_SECRET` |

The secrets are the ones in Super Admin, App Config. A row there wins over the environment variable of the same name.

- `report`: every event goes through. One line per event and channel says what would happen.
- `on`: a wrong or missing signature gets 401. If the check itself fails, the answer is 500. Meta sends again after both.
- No known secret: let through and logged, in every position.

## Switching on

1. Set `report` and deploy.
2. Read the lines that start with `[META_SIGNATURE]`: `kind`, `channel` (id of the channel row), `result` (`ok`, `wrong`, `missing`, `no_secret`), `signer`, `outcome` (`let_through`, `would_refuse`, `refused`) and `ip`. They carry no content.
3. Go on only when every channel in use has events with `result=ok`, and each `would_refuse` is explained. A channel without any line has not been proven. An `ip` of Meta's on a `would_refuse` line means a real event would have been lost.
4. Set `on`, one kind at a time, and watch for `outcome=refused` in the first hour. By Meta's Messenger documentation, an hour of failed deliveries unsubscribes the app from that page or Instagram account, and it has to be subscribed again.

Before an app secret is reset in Meta's dashboard, go back to `report`.
