# Signature of Instagram and WhatsApp webhooks

Code: `custom/lib/comvor/meta_signature.rb`, used by `custom/app/controllers/custom/webhooks/` (hooks in `custom/UPSTREAM_EDITS.md`, section 2).

Meta signs each event: `X-Hub-Signature-256` is `sha256=` and the HMAC-SHA256 of the raw body, with the secret of the subscribed app. The check runs on the raw bytes.

## Settings

Environment variables of the web role, each `off` (default), `report` or `on`. Any other value counts as `off` and is logged.

| Setting | Channel | Signed with | Also accepted |
|---|---|---|---|
| `COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN` | Instagram, direct login | `INSTAGRAM_APP_SECRET` | `FB_APP_SECRET` |
| `COMVOR_META_SIGNATURE_INSTAGRAM_PAGE` | Instagram through a Facebook page | `FB_APP_SECRET` | `INSTAGRAM_APP_SECRET` |
| `COMVOR_META_SIGNATURE_WHATSAPP_EMBEDDED` | WhatsApp, embedded signup | `WHATSAPP_APP_SECRET` | |
| `COMVOR_META_SIGNATURE_WHATSAPP_MANUAL` | WhatsApp with a typed key | not known here, so never refused | `WHATSAPP_APP_SECRET` |

The secrets are the ones in Super Admin, App Config. A row there wins over the environment variable of the same name.

- `report`: every event goes through. One line per request and channel says what would happen.
- `on`: a wrong or missing signature gets 401. If the check itself fails, the answer is 500. Meta sends again after both.
- No known secret: let through and logged, in every position.
- An event signed by one of our apps is never refused, whatever else happens.

### Order, also with mixed positions

The two Instagram kinds share one address, and so do the two WhatsApp kinds. Which kind an event is for is known only after a look into the database. So the stricter position decides the order for both:

| Behind the address | Signed by our app | Not signed by our app |
|---|---|---|
| nothing `on` | queue, answer 200, then check and log | the same |
| at least one `on` | queue, answer 200, then look up the channels and log | look up the channels, then refuse, or log and queue |

Only the last field can cost an event anything. A kind that is `off` or `report` is not refused there, but it waits for the lookup, and it gets the 500 too if the lookup fails. For an event nobody can read, both kinds count.

One line `let through, but not checked` means that the check failed after the answer. The event itself is in.

One request may carry up to 1,000 events by Meta's documentation. The Instagram check looks up all their channels in two queries, however many there are. If any of them is for a kind that is `on` and the signature is wrong, the whole request is refused.

### Limits

- An unsigned event for an id without a channel is queued, and the job drops it. If that channel is created while the event still waits in the queue, the event reaches it.
- While the database hangs, each check after the answer keeps its web thread until the query times out. Events are not lost, but answers get slow.

## Switching on

1. Set `report` and deploy.
2. Read the lines that start with `[META_SIGNATURE]`: `kind`, `channel` (id of the channel row), `result` (`ok`, `wrong`, `missing`, `no_secret`), `signer`, `outcome` (`let_through`, `would_refuse`, `refused`) and `ip`. They carry no content.
3. Go on only when every channel in use has events with `result=ok`, and each `would_refuse` is explained. A channel without any line has not been proven. An `ip` of Meta's on a `would_refuse` line means a real event would have been lost.
4. Set `on`, one kind at a time, and watch for `outcome=refused` in the first hour. By Meta's Messenger documentation, an hour of failed deliveries unsubscribes the app from that page or Instagram account, and it has to be subscribed again.

Before an app secret is reset in Meta's dashboard, go back to `report`.
