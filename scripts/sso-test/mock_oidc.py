"""Minimal OpenID Connect provider for testing ITSM single sign-on. NOT for production.

Signs RS256 ID tokens with a key generated at start-up, enforces PKCE (S256), the client
secret, the redirect URI and single-use codes. /authorize signs in the user named by
`login_hint` (one of USERS) without a login page, so a test can drive it with plain HTTP.

    ISSUER=http://mock-oidc.itsm.svc.cluster.local:8080 CLIENT_ID=itsm CLIENT_SECRET=s3cret \
      uvicorn mock_oidc:app --port 8080
"""
import base64
import hashlib
import os
import secrets
import time
from urllib.parse import parse_qs, urlencode

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import RedirectResponse
from jwt.algorithms import RSAAlgorithm

ISSUER = os.environ["ISSUER"].rstrip("/")
CLIENT_ID = os.environ.get("CLIENT_ID", "itsm")
CLIENT_SECRET = os.environ.get("CLIENT_SECRET", "s3cret")
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
KID = "mock-1"
USERS = {  # login_hint -> claims; "groups" mimics Entra group object IDs
    "fatima": {"sub": "sub-fatima", "oid": "oid-fatima", "email": "fatima@example.org", "name": "Fatima SSO",
               "groups": ["11111111-sec-group"]},
    "omar": {"sub": "sub-omar", "oid": "oid-omar", "email": "omar@example.org", "name": "Omar SSO", "groups": []},
    "eve": {"sub": "sub-eve", "oid": "oid-eve", "email": "eve@evil.test", "name": "Eve Outsider", "groups": []},
}
codes: dict[str, dict] = {}

app = FastAPI(title="mock OIDC")


@app.get("/.well-known/openid-configuration")
def discovery():
    return {"issuer": ISSUER, "authorization_endpoint": f"{ISSUER}/authorize", "token_endpoint": f"{ISSUER}/token",
            "jwks_uri": f"{ISSUER}/jwks", "response_types_supported": ["code"], "subject_types_supported": ["public"],
            "id_token_signing_alg_values_supported": ["RS256"], "scopes_supported": ["openid", "profile", "email"],
            "code_challenge_methods_supported": ["S256"]}


@app.get("/jwks")
def jwks():
    jwk = RSAAlgorithm.to_jwk(KEY.public_key(), as_dict=True)
    return {"keys": [{**jwk, "kid": KID, "use": "sig", "alg": "RS256"}]}


@app.get("/authorize")
def authorize(client_id: str, redirect_uri: str, state: str, nonce: str, code_challenge: str,
              code_challenge_method: str, scope: str = "", response_type: str = "code", login_hint: str = "fatima"):
    if client_id != CLIENT_ID or response_type != "code" or code_challenge_method != "S256" or "openid" not in scope:
        raise HTTPException(400, "bad authorization request")
    if login_hint not in USERS:
        return RedirectResponse(f"{redirect_uri}?{urlencode({'error': 'access_denied', 'state': state})}")
    code = secrets.token_urlsafe(16)
    codes[code] = {"user": login_hint, "redirect_uri": redirect_uri, "nonce": nonce, "challenge": code_challenge,
                   "exp": time.time() + 60}
    return RedirectResponse(f"{redirect_uri}?{urlencode({'code': code, 'state': state})}")


@app.post("/token")
async def token(request: Request):
    form = {k: v[0] for k, v in parse_qs((await request.body()).decode()).items()}  # no python-multipart needed
    grant_type, code, redirect_uri = form.get("grant_type", ""), form.get("code", ""), form.get("redirect_uri", "")
    client_id, client_secret, code_verifier = form.get("client_id", ""), form.get("client_secret", ""), form.get("code_verifier", "")
    entry = codes.pop(code, None)  # single use
    if not entry or entry["exp"] < time.time():
        raise HTTPException(400, "invalid_grant")
    if client_id != CLIENT_ID or client_secret != CLIENT_SECRET:
        raise HTTPException(401, "invalid_client")
    if redirect_uri != entry["redirect_uri"] or grant_type != "authorization_code":
        raise HTTPException(400, "invalid_grant")
    expected = base64.urlsafe_b64encode(hashlib.sha256(code_verifier.encode()).digest()).rstrip(b"=").decode()
    if expected != entry["challenge"]:
        raise HTTPException(400, "invalid_grant: PKCE")
    now = int(time.time())
    claims = {**USERS[entry["user"]], "iss": ISSUER, "aud": CLIENT_ID, "iat": now, "exp": now + 300,
              "nonce": entry["nonce"]}
    id_token = jwt.encode(claims, KEY, algorithm="RS256", headers={"kid": KID})
    return {"access_token": secrets.token_urlsafe(16), "token_type": "Bearer", "expires_in": 300, "id_token": id_token}
