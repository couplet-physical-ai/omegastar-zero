"""A software WebAuthn authenticator and a scripted browser for Keycloak's passkey pages.

The authenticator makes ES256 discoverable credentials with "none" attestation, the way a platform
passkey answers `navigator.credentials.create()` and `navigator.credentials.get()`. The browser is a
`requests` session that reads the forms and script arguments Keycloak's login theme renders and posts
what the theme's JavaScript would post.
"""

import base64
import hashlib
import html
import json
import os
import re
import struct
from dataclasses import dataclass, field
from urllib.parse import urljoin

import requests
import urllib3
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

FLAG_UP = 0x01
FLAG_UV = 0x04
FLAG_AT = 0x40


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def cbor(value) -> bytes:
    """Canonical-enough CBOR for attestation objects and COSE keys: ints, bytes, text and maps."""

    def head(major: int, n: int) -> bytes:
        if n < 24:
            return bytes([major << 5 | n])
        for info, fmt in ((24, ">B"), (25, ">H"), (26, ">I"), (27, ">Q")):
            if n < 1 << (8 * struct.calcsize(fmt)):
                return bytes([major << 5 | info]) + struct.pack(fmt, n)
        raise ValueError(n)

    if isinstance(value, bool):
        raise TypeError("booleans are not needed here")
    if isinstance(value, int):
        return head(0, value) if value >= 0 else head(1, -1 - value)
    if isinstance(value, bytes):
        return head(2, len(value)) + value
    if isinstance(value, str):
        raw = value.encode()
        return head(3, len(raw)) + raw
    if isinstance(value, dict):
        return head(5, len(value)) + b"".join(cbor(k) + cbor(v) for k, v in value.items())
    raise TypeError(type(value))


@dataclass
class Credential:
    id: bytes
    key: ec.EllipticCurvePrivateKey
    user_handle: bytes
    count: int = 0


@dataclass
class Authenticator:
    """Keeps passkeys per relying party, like a password manager or a phone does."""

    origin: str
    credentials: list = field(default_factory=list)

    def _client_data(self, kind: str, challenge: str) -> bytes:
        data = {"type": kind, "challenge": b64url(unb64url(challenge)), "origin": self.origin, "crossOrigin": False}
        return json.dumps(data, separators=(",", ":")).encode()

    def create(self, args: dict) -> dict:
        """The fields `webauthnRegister.js` posts after `navigator.credentials.create()`."""
        key = ec.generate_private_key(ec.SECP256R1())
        numbers = key.public_key().public_numbers()
        cose = cbor({1: 2, 3: -7, -1: 1, -2: numbers.x.to_bytes(32, "big"), -3: numbers.y.to_bytes(32, "big")})
        credential = Credential(id=os.urandom(32), key=key, user_handle=unb64url(args["userid"]))
        auth_data = (
            hashlib.sha256(args["rpId"].encode()).digest()
            + bytes([FLAG_UP | FLAG_UV | FLAG_AT])
            + struct.pack(">I", 0)
            + bytes(16)
            + struct.pack(">H", len(credential.id))
            + credential.id
            + cose
        )
        attestation = cbor({"fmt": "none", "attStmt": {}, "authData": auth_data})
        self.credentials.append(credential)
        return {
            "clientDataJSON": b64url(self._client_data("webauthn.create", args["challenge"])),
            "attestationObject": b64url(attestation),
            "publicKeyCredentialId": b64url(credential.id),
            "transports": "internal",
            "authenticatorAttachment": "platform",
            "error": "",
        }

    def get(self, args: dict, credential: Credential) -> dict:
        """The fields `webauthnAuthenticate.js` posts after `navigator.credentials.get()`."""
        credential.count += 1
        auth_data = hashlib.sha256(args["rpId"].encode()).digest() + bytes([FLAG_UP | FLAG_UV])
        auth_data += struct.pack(">I", credential.count)
        client_data = self._client_data("webauthn.get", args["challenge"])
        signature = credential.key.sign(auth_data + hashlib.sha256(client_data).digest(), ec.ECDSA(hashes.SHA256()))
        return {
            "clientDataJSON": b64url(client_data),
            "authenticatorData": b64url(auth_data),
            "signature": b64url(signature),
            "credentialId": b64url(credential.id),
            "userHandle": b64url(credential.user_handle),
            "error": "",
        }


class PageError(AssertionError):
    pass


class Browser:
    """One browser profile: its own cookies, so its own Keycloak session."""

    def __init__(self):
        self.http = requests.Session()
        self.http.verify = False
        self.page = None

    def open(self, url: str) -> requests.Response:
        self.page = self.http.get(url, allow_redirects=True, timeout=30)
        return self.page

    def submit(self, form_id: str, fields: dict) -> requests.Response:
        action = self.form_action(form_id)
        self.page = self.http.post(action, data=fields, allow_redirects=True, timeout=30)
        return self.page

    def form_action(self, form_id: str) -> str:
        found = re.search(rf'<form[^>]*\bid="{re.escape(form_id)}"[^>]*>', self.text())
        if not found:
            raise PageError(f"no form {form_id} on {self.page.url}: {self.title()}")
        action = re.search(r'\baction="([^"]*)"', found.group(0))
        if not action:
            raise PageError(f"form {form_id} has no action on {self.page.url}")
        return urljoin(self.page.url, html.unescape(action.group(1)))

    def has_form(self, form_id: str) -> bool:
        return re.search(rf'<form[^>]*\bid="{re.escape(form_id)}"', self.text()) is not None

    def script_args(self, *names: str) -> dict:
        """String arguments the theme passes to its WebAuthn script, such as `challenge : "…"`."""
        args = {}
        for name in names:
            found = re.search(rf"\b{re.escape(name)}\s*:\s*\"((?:[^\"\\]|\\.)*)\"", self.text())
            if not found:
                raise PageError(f"no {name} on {self.page.url}: {self.title()}")
            args[name] = json.loads(f'"{found.group(1)}"')
        return args

    def text(self) -> str:
        return self.page.text if self.page is not None else ""

    def title(self) -> str:
        found = re.search(r"<title>(.*?)</title>", self.text(), re.DOTALL)
        return html.unescape(found.group(1).strip()) if found else self.text()[:200]

    def sign_in_with_password(self, email: str, password: str) -> requests.Response:
        return self.submit("kc-form-login", {"username": email, "password": password, "credentialId": ""})

    def sign_in_with_passkey(self, authenticator: Authenticator, credential: Credential) -> requests.Response:
        args = self.script_args("challenge", "rpId")
        return self.submit("webauth", authenticator.get(args, credential))

    def register_passkey(self, authenticator: Authenticator, label: str) -> requests.Response:
        args = self.script_args("challenge", "userid", "rpId")
        fields = authenticator.create(args)
        fields["authenticatorLabel"] = label
        return self.submit("register", fields)
