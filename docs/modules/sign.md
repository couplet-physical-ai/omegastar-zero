# Sign

Sign puts documents out for electronic signature. Upload a PDF, add the people who sign, approve, view or get a copy, place the fields each fills in, and send it. Recipients sign in the browser at their own link, without an account. Once everyone has signed, the server keeps the signed PDF, which carries a digital signature, and its signing certificate. Templates set a document up once for many uses, and a template's public link lets anyone with it fill in a form and sign.

The bundled signing engine is [Documenso](https://github.com/documenso/documenso) Community Edition, run unmodified from its official image. People use the app's Sign pages, and agents MCP and `omzero sign`.

## How it works

The server runs the engine as one service, `omz-sign`. On K3s, that is a Deployment with one replica, a `Recreate` strategy, a ClusterIP Service on port 8780 and a Secret with its settings. It has no volume.

The engine keeps everything, PDFs included, in a database of its own on the server's PostgreSQL, `<server database>_sign`. A role of its own owns that database, as with the Tasks and ERP engines. Its connection uses the server's TLS settings, in the engine's own words. The image is pinned in `server/src/lib/runtime/images.ts`: `docker.io/documenso/documenso:v2.23.1`. A release that moves the pin rolls the engine out on upgrade. `deploy/k3s/sign/sign.yaml` shows what the server applies.

Every person gets an account in the engine and an API token on their first Sign call (or when an admin installs Sign). The server keeps the token encrypted and never shows it, and calls the engine as that person, so the engine's audit trail and signing certificate name the real sender. The engine has no API for accounts, so the server makes them as the engine does. It goes through the engine's own sign-up, then adds rows in the engine's database for the verified email, the token and the webhook. When someone leaves or is deactivated, their token and webhook go within a minute.

Nobody signs in to the engine. Its sign-in, sign-up, settings, admin and API pages answer 404 on the Sign host.

Only Community Edition features are used. Sign never enables or calls anything under Documenso's `packages/ee` (its enterprise licence): no SSO portal, re-authentication, email domains, embedded editor, cloud signing or billing. The field editor in the app is OMZ's own. Documenso stays unmodified. Everything that connects it to OMZ lives in OMZ (`server/src/modules/sign`), so the engine's AGPL-3.0 terms are met by its unmodified source.

## Links

Sign has three kinds of link. The app shows each with a **Copy** button, and the CLI and MCP answer the URLs.

- Signing links: each recipient has their own link once the document is sent, `https://sign.<domain>/sign/<token>`. With the default distribution, **Share links myself** (`link`), nobody is emailed: copy each link into a chat, a text message or an email. Whoever holds a link signs as that recipient, so send each only to its person. `omzero sign documents-links 7` lists them.
- Public links: a template's public link, `https://sign.<domain>/d/<token>`, lets anyone who opens it type their name and email, sign, and get a completed document of their own. Use it for one-off forms such as a waiver or a consent. Turn it off and on again, or delete it.
- Share links: a link to a completed document's signed PDF, `https://<server>/api/v1/sign/shared/<token>`, that anyone can open to view and download the PDF without signing in. It expires after 1 to 90 days (7 by default) and can be revoked at once. Opening it counts a view.

Signing and public links open on the **Sign host**. With a domain it is `sign.<domain>`, with a certificate the server gets like the others. Without a domain it is the server's address on Sign's dedicated port (one of 7446-7499, shown by `omzero sign admin status` as `public_url`). Browsers warn about its certificate there, since no trusted authority signed it; recipients outside your network need the port open. The daemon serves that host itself and passes only the recipients' pages to the engine.

Recipients' browsers load the document from the Sign host's address itself, so it has to be one they reach. When they reach the server another way, such as through a router that forwards another port or a proxy in front of it, give that address:

```sh
omzero sign admin reconfigure --data '{"public_url": "https://sign.example.com:8446"}'
omzero sign admin reconfigure --data '{"public_url": ""}'      # back to the Sign host's own address
```

Links already sent keep the old address; send them again with `documents-links`.

## NDA and MNDA in one click

The NDAs tab holds two agreements: the NDA (one-way, only the other party signs) and the MNDA (mutual, both parties sign). Anyone who may send documents clicks Send NDA, enters the other party's name, email and company, picks NDA or MNDA and clicks Send. The server fills in the agreement and makes the PDF. It places a signature, name, title, email and date field for each signer on the signature block, and sends it. It then shows in the Documents list like any other document, with the same links, reminders, voiding and deleting.

Admins edit the wording on the NDAs tab, as rich text. The Field button inserts a fill-in field: counterparty name, company and email, effective date, our signer and our company. The Block button adds the signature block (once) and page breaks. The preview shows the PDF as it will go out, filled with sample values or the ones you type. Reset to starter brings back the shipped wording, Delete removes an agreement until someone creates it again, from the starter or blank.

Our side comes from Our side on the same tab:

- Our company: printed on the agreement and in the signature block. When empty, the workspace name (`platform.workspace.name`) is used; with neither, sending is refused until an admin sets one.
- Our signer: signs the MNDA for us. When empty, the person who sends signs. The one-way NDA is signed by the other party only, as its signature block has a single Recipient column.

Every document sent this way keeps a copy of the wording and the values exactly as sent, shown on the document as Sent as NDA or Sent as MNDA. Editing the wording later changes only what is sent next. Deleting the document deletes its copy.

### Starters and their licence

Both agreements start as standard forms from [Common Paper](https://commonpaper.com/), under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), which allows using, changing and sharing them with attribution:

- MNDA: [Common Paper Mutual Non-Disclosure Agreement, Version 1.0](https://commonpaper.com/standards/mutual-nda/), cover page and standard terms.
- NDA: [Common Paper One-Way Non-Disclosure Agreement](https://commonpaper.com/documents/one-way-nda/).

The publisher's files ship unmodified in `server/src/modules/sign/nda/starters`, each with a manifest of its source, licence and SHA-256. The editable wording comes from the publisher's DOCX through [mammoth](https://github.com/mwilliamson/mammoth.js), words unchanged. The cover page's effective date became a fill-in field, as did the one-way NDA's discloser; the other blanks, such as governing law, stay as text to complete. Every PDF made from a starter carries the publisher's attribution line on each page, with the CC BY 4.0 link, and adds "This document was changed from the original." once the wording differs from the starter. Common Paper does not endorse OMZ or any agreement made with it. Wording of your own carries no attribution.

PDFs are made with [pdfmake](https://pdfmake.github.io/) in US Letter with the Roboto font.

```sh
omzero sign nda-send mnda --data '{"counterparty_name": "Jordan Example", "counterparty_email": "jordan@example.com", "counterparty_company": "Example Corp"}'
omzero sign nda-get nda                          # the wording as HTML, with <span data-field="..."></span>
omzero sign nda-update nda --data '{"html": "<h1>NDA</h1><p>Between <span data-field=\"our_company\"></span> and ...</p>"}'
omzero sign nda-preview mnda --data '{}' > mnda-preview.pdf
omzero sign nda-reset mnda
omzero sign nda-settings-set --data '{"company": "Example Corp", "signer_name": "Sam Example", "signer_email": "sam@example.com"}'
omzero sign nda-sent-get 7                       # the copy kept of document 7, as sent
```

## Install

The module is on by default, but nothing runs until an admin installs it. Until then `sign.info` answers `404 sign_not_installed` and the app shows how to install.

```sh
omzero sign admin install
omzero sign admin status        # phase, step, health, public_url, hook_url, people, certificate
```

Installing runs in the background. It makes the engine's database and role, a self-signed signing certificate, the engine on K3s and the Sign host, then an account for everyone. The other admin commands:

| Command | What it does |
|---------|--------------|
| `omzero sign admin disable` / `enable` | Stop the engine and start it again. Links stop working while it is off. Everything stays. |
| `omzero sign admin remove` | Remove the engine and its host. Its database, certificate and accounts stay for a later install. |
| `omzero sign admin reconfigure [--data '{"hook_url": …, "smtp": …}']` | Apply the domain, certificate and settings to the engine again. |
| `omzero sign admin sync` | Make the account of everyone who has none yet. |
| `omzero sign admin certificate-get` / `-set` / `-reset` | The signing certificate (below). |

### Email

Signing works without email, by link.

To have the engine email recipients their links, reminders and the signed copy, give it an SMTP server; `sign.info` then says `email: true` and the send dialog offers **Email recipients**.

```sh
omzero sign admin reconfigure --data '{"smtp": {"host": "smtp.example.com", "port": 587, "username": "sign@example.com", "password": "…", "secure": false, "from_address": "sign@example.com", "from_name": "Sign"}}'
omzero sign admin reconfigure --data '{"smtp": {}}'      # forget it
```

The password is kept as a secret and never answered. `secure: true` is implicit TLS (port 465); otherwise the engine uses STARTTLS when the server offers it. Reminders (`sign.documents_remind`, and `remind_every_days` on a draft) need email.

### The signing certificate

Every completed document gets a digital signature from the engine's certificate. Installing makes a self-signed one (ECDSA P-256, ten years) for this server. PDF readers show such a signature as intact but from an unknown signer. For signatures that readers trust, bring a document-signing certificate from a certificate authority as a PKCS#12 file (`.p12` or `.pfx`) holding the key and the certificate chain:

```sh
omzero sign admin certificate-set --data "{\"p12_base64\": \"$(base64 -w0 signing.p12)\", \"passphrase\": \"…\"}"
omzero sign admin certificate-get        # source custom, subject, issuer, not_after, sha256
omzero sign admin certificate-reset      # back to a new self-signed certificate
```

The server checks that the file opens with the passphrase and holds a key, keeps both encrypted, and restarts the engine with them. Documents signed before keep the signature they have.

### Webhooks

The engine sends its webhooks to the daemon's internal listener: the daemon's address (`[runtime] daemon_address`) at `[services] internal_port`, path `/api/v1/sign/hooks`, with a secret only the two know. `hook_url` overrides the default for an engine that reaches the server another way; an empty `hook_url` goes back to it. Without a webhook address there are no notifications, and `sign.admin_status` says so under `problem`.

## Notifications

The sender gets a notice in [Notifications](notifications.md) when a recipient opens the document, signs (or approves), or declines with their reason, and when everyone has signed. Each opens the document in Sign. Open Sign screens update by themselves at the same moments.

## Backups

The engine's data is its database, so `services.backup` with id `sign` dumps it, and `services.restore` stops the engine, puts the dump back and starts it again. The signed PDFs and certificates OMZ keeps, and the share links, are in the server's own database and go with the server's backup.

```sh
omzero services backup --id sign
omzero services restore --id sign --data '{"file": "<file from the backup>"}'
omzero services logs --id sign --lines 200
```

## Permissions

| Permission | Allows |
|------------|--------|
| `sign:read` | Your own documents and templates: lists, details, PDFs, audit trails, links and share links. |
| `sign:write` | Upload, edit, send, remind, void and delete documents; send an NDA or MNDA; templates and their public links; share links. |
| `sign:admin` | The `sign.admin_*` operations, and backups and restores of Sign. Editing, resetting, deleting and creating the NDA and MNDA, and Our side. |

The built-in `member` role holds `sign:read` and `sign:write`, and `admin` everything. Each person sees only the documents and templates they made: the engine keeps each person's work in their own team.

## What the engine does not do here

Found running Documenso Community Edition v2.23.1:

- No API for accounts, tokens or webhooks: the server writes those rows in the engine's database (see How it works).
- Reminders and the engine's own emails need SMTP. With link distribution, share the link again instead.
- A sent document's recipients and fields cannot change: void it and send a new one.
- PDF only. OMZ Docs pages export as HTML (print to PDF), so a page goes in as a PDF upload.
- The public link fills one signer slot. Other slots of that template need real recipients.

## For agents

Every Sign operation is an MCP tool and a command; see [MCP](../agents/mcp.md#sign) and the [CLI](../agents/cli.md#sign). The wire shapes are in [contract/sign.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/sign.md).
