# Pairing code

While the server is in setup mode it shows a pairing code in the install TUI and on the `/install` page, and `sudo omzero pair` prints it. The app and the CLI take that code to reach the server and trust its certificate.

## Format

A pairing code is the prefix `OMZ1-` followed by the unpadded base64url encoding of a JSON object:

```json
{"v":1,"h":["203.0.113.7","10.0.0.5","127.0.0.1"],"p":7443,"t":"<setup token>","f":"<certificate fingerprint>"}
```

| Field | Type | Meaning |
|-------|------|---------|
| `v` | number | Format version. Always `1` for codes that start with `OMZ1-`. |
| `h` | array of strings | Addresses of the server, public ones first and `127.0.0.1` last, for a client on the same machine. Clients try them in order. The certificate covers every one. |
| `p` | number | HTTPS port, `7443` by default. |
| `t` | string | The setup token: 32 random bytes, base64url without padding. |
| `f` | string | SHA-256 of the DER bytes of the server's leaf certificate, as lowercase hex. |

## Client behaviour

1. Strip `OMZ1-`, decode the rest as base64url without padding and parse the JSON. Reject any other prefix or a `v` other than `1`.
2. Connect to `https://<h[i]>:<p>` for each address in turn. Accept the TLS certificate only when the SHA-256 of its leaf DER equals `f`. Host names are not checked, since the certificate is self-signed.
3. Send `Authorization: Setup <t>` on every setup request until setup completes.
4. Store the working address, the fingerprint and the token in the [profile file](profile.md).

The token stops working once setup completes. After that, clients authenticate with a session or an API key.

## Where to find it

- The server writes the code to `pairing.txt` in its data directory (mode 0600) at every start while setup runs. Its log says where setup waits (`https://<h[0]>:<p>`) and that `sudo omzero pair` prints the code, never the code itself, because the code holds the setup token.
- `sudo omzero pair` on the server prints it, and `sudo omzero install` prints it with the progress.
- The install page link puts the token in the URL fragment, which browsers never send: `https://<h[0]>:<p>/install#t=<t>`.
