"""Single sign-on with OpenID Connect: Microsoft Entra ID, Google, Okta or any OIDC provider.

Authorization-code flow with PKCE, state and nonce. The ID token is verified against the
provider's published keys (signature, issuer, audience, expiry, nonce). Users are matched
by (provider, subject); new users are created when the provider allows auto-provisioning,
optionally limited to email domains. A claim (Entra: "groups" or "roles") can map to ITSM
roles; when a mapping matches, the role is updated at every sign-in.
"""
import asyncio
import base64
import hashlib
import re
import secrets
import time
from urllib.parse import quote, urlencode

import httpx
import jwt
from fastapi import APIRouter, Request
from fastapi.responses import RedirectResponse

from itsm.common.service import log

from . import core

router = APIRouter()
STATE_COOKIE = "itsm_oidc"
ID_TOKEN_ALGS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"]

_discovery: dict[str, tuple[float, dict]] = {}
_jwks: dict[str, jwt.PyJWKClient] = {}


async def discover(url: str) -> dict:
    hit = _discovery.get(url)
    if hit and hit[0] > time.monotonic():
        return hit[1]
    async with httpx.AsyncClient(timeout=10) as client:
        resp = await client.get(url)
    resp.raise_for_status()
    doc = resp.json()
    for key in ("issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"):
        if key not in doc:
            raise ValueError(f"discovery document has no {key}")
    _discovery[url] = (time.monotonic() + 3600, doc)
    return doc


def redirect_uri(request: Request, idp_id: str) -> str:
    return f"{core.public_base(request)}/auth/oidc/{idp_id}/callback"


def _fail(message: str) -> RedirectResponse:
    resp = RedirectResponse(f"/login?error={quote(message)}", status_code=303)
    resp.delete_cookie(STATE_COOKIE, path="/auth/oidc")
    return resp


async def _idp(idp_id: str) -> dict | None:
    async with core.pool.connection() as conn:
        return await (await conn.execute(
            "SELECT * FROM portal.identity_providers WHERE id = %s AND enabled", (idp_id,))).fetchone()


@router.get("/auth/providers")
async def providers():
    """Enabled sign-in providers for the login page (public)."""
    async with core.pool.connection() as conn:
        rows = await (await conn.execute(
            "SELECT id, name, kind FROM portal.identity_providers WHERE enabled ORDER BY name")).fetchall()
    return rows


@router.get("/auth/oidc/{idp_id}/login", include_in_schema=False)
async def login(idp_id: str, request: Request):
    idp = await _idp(idp_id)
    if not idp:
        return _fail("That sign-in option is not available")
    try:
        meta = await discover(idp["discovery_url"])
    except Exception as e:
        log.error("OIDC discovery for %s failed: %s", idp_id, e)
        return _fail(f"{idp['name']} is unreachable right now")
    state, nonce, verifier = secrets.token_urlsafe(24), secrets.token_urlsafe(24), secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    params = {
        "response_type": "code", "client_id": idp["client_id"], "redirect_uri": redirect_uri(request, idp_id),
        "scope": idp["scopes"], "state": state, "nonce": nonce,
        "code_challenge": challenge, "code_challenge_method": "S256",
    }
    if idp["kind"] == "entra":
        params["prompt"] = "select_account"
    resp = RedirectResponse(f"{meta['authorization_endpoint']}?{urlencode(params)}", status_code=302)
    resp.set_cookie(STATE_COOKIE, core.sign({"idp": idp_id, "state": state, "nonce": nonce, "verifier": verifier}, 10),
                    max_age=600, httponly=True, samesite="lax", secure=core.COOKIE_SECURE, path="/auth/oidc")
    return resp


def _claim_values(claims: dict, name: str) -> list[str]:
    value = claims.get(name)
    if value is None:
        return []
    return [str(v) for v in value] if isinstance(value, list) else [str(value)]


async def _unique_username(conn, base: str) -> str:
    base = re.sub(r"[^a-z0-9._@-]", "-", base.lower())[:60] or "user"
    candidate, n = base, 1
    while await (await conn.execute("SELECT 1 FROM portal.users WHERE username = %s", (candidate,))).fetchone():
        n += 1
        candidate = f"{base}-{n}"
    return candidate


@router.get("/auth/oidc/{idp_id}/callback", include_in_schema=False)
async def callback(idp_id: str, request: Request):
    q = request.query_params
    if q.get("error"):
        return _fail(f"Sign-in was cancelled or refused: {q.get('error_description') or q['error']}")
    saved = core.unsign(request.cookies.get(STATE_COOKIE))
    if not saved or saved.get("idp") != idp_id or not secrets.compare_digest(saved.get("state", ""), q.get("state", "")):
        return _fail("Your sign-in session expired. Please try again")
    idp = await _idp(idp_id)
    if not idp:
        return _fail("That sign-in option is not available")

    # Exchange the code for tokens and verify the ID token.
    try:
        meta = await discover(idp["discovery_url"])
        async with httpx.AsyncClient(timeout=15) as client:
            token_resp = await client.post(meta["token_endpoint"], data={
                "grant_type": "authorization_code", "code": q.get("code", ""),
                "redirect_uri": redirect_uri(request, idp_id), "client_id": idp["client_id"],
                "client_secret": core.decrypt(idp["client_secret_enc"]), "code_verifier": saved["verifier"],
            }, headers={"Accept": "application/json"})
        if token_resp.status_code >= 400:
            log.error("OIDC token exchange with %s failed: %s %s", idp_id, token_resp.status_code, token_resp.text[:300])
            return _fail(f"{idp['name']} did not accept the sign-in (check the client secret and redirect URI)")
        id_token = token_resp.json()["id_token"]
        jwks = _jwks.setdefault(meta["jwks_uri"], jwt.PyJWKClient(meta["jwks_uri"], cache_keys=True))
        key = await asyncio.to_thread(jwks.get_signing_key_from_jwt, id_token)
        claims = jwt.decode(id_token, key.key, algorithms=ID_TOKEN_ALGS, audience=idp["client_id"],
                            issuer=meta["issuer"], leeway=60)
        if not secrets.compare_digest(claims.get("nonce", ""), saved["nonce"]):
            raise jwt.InvalidTokenError("nonce mismatch")
    except (httpx.HTTPError, jwt.PyJWTError, KeyError, ValueError) as e:
        log.error("OIDC sign-in via %s failed: %s", idp_id, e)
        return _fail(f"Sign-in with {idp['name']} could not be verified")

    subject = str(claims.get("oid") or claims["sub"]) if idp["kind"] == "entra" else str(claims["sub"])
    email = (claims.get("email") or claims.get("preferred_username") or claims.get("upn") or "").lower()
    display = claims.get("name") or email or subject
    mapped = None
    values = set(_claim_values(claims, idp["role_claim"]))
    for m in idp["role_mappings"]:
        if m.get("value") in values:
            mapped = m.get("role")
            break

    async with core.pool.connection() as conn, conn.transaction():
        user = await (await conn.execute(
            "SELECT * FROM portal.users WHERE auth_source = %s AND external_subject = %s FOR UPDATE",
            (idp_id, subject))).fetchone()
        if not user:
            if not idp["auto_provision"]:
                return _fail("Your account has not been set up in ITSM yet. Ask an administrator")
            domains = [d.lower().lstrip("@") for d in idp["allowed_domains"]]
            if domains and email.rsplit("@", 1)[-1] not in domains:
                return _fail("Your organisation is not allowed to sign in here")
            username = await _unique_username(conn, email or f"{idp_id}-{subject[:12]}")
            role = mapped or idp["default_role"]
            await conn.execute(
                """INSERT INTO portal.users (username, name, email, role, auth_source, external_subject)
                   VALUES (%s, %s, %s, %s, %s, %s)""", (username, display, email or None, role, idp_id, subject))
            await core.audit(conn, username, "user.provisioned", username, {"idp": idp_id, "role": role})
        else:
            username = user["username"]
            if user["disabled"]:
                return _fail("Your ITSM account is disabled")
            role = mapped or user["role"]
            await conn.execute("UPDATE portal.users SET name = %s, email = COALESCE(%s, email), role = %s "
                               "WHERE username = %s", (display, email or None, role, username))
            if role != user["role"]:
                await core.audit(conn, "system", "user.role_from_idp", username,
                                 {"idp": idp_id, "from": user["role"], "to": role})
        await conn.execute("UPDATE portal.users SET last_login = now() WHERE username = %s", (username,))
    core.invalidate(username)

    caller = await core.load_caller(username)
    if not caller:
        return _fail("Your account's role no longer exists. Ask an administrator")
    log.info("SSO sign-in: %s via %s (%s)", username, idp_id, caller.team)
    resp = RedirectResponse(f"/portal/{caller.team}", status_code=303)
    resp.delete_cookie(STATE_COOKIE, path="/auth/oidc")
    core.start_session(resp, username)
    return resp
