"""Verification of Google Identity Services ID tokens ("Continue with Google")."""
from __future__ import annotations

from functools import lru_cache
from typing import Any

import jwt

GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs"
GOOGLE_ISSUERS = {"accounts.google.com", "https://accounts.google.com"}


class GoogleTokenError(ValueError):
    pass


@lru_cache
def _jwks_client() -> jwt.PyJWKClient:
    # Google rotates its signing keys; PyJWKClient caches them and refetches unknown key ids.
    return jwt.PyJWKClient(GOOGLE_CERTS_URL, cache_keys=True, lifespan=3600, timeout=10)


def signing_key(token: str) -> Any:
    return _jwks_client().get_signing_key_from_jwt(token).key


def verify_google_id_token(token: str, client_id: str) -> dict[str, Any]:
    """Returns the token's claims when Google signed it for this app and the email is verified."""
    if not client_id:
        raise GoogleTokenError("Google sign-in is not configured")
    try:
        key = signing_key(token)
        claims = jwt.decode(token, key, algorithms=["RS256"], audience=client_id, leeway=30,
                            options={"require": ["exp", "iat", "iss", "aud", "sub", "email"]})
    except jwt.PyJWKClientError as exc:
        raise GoogleTokenError("Google sign-in keys are unavailable; try again") from exc
    except jwt.InvalidTokenError as exc:
        raise GoogleTokenError("Google sign-in token is invalid or expired") from exc
    if claims.get("iss") not in GOOGLE_ISSUERS:
        raise GoogleTokenError("Google sign-in token has an unexpected issuer")
    if claims.get("email_verified") is not True:
        raise GoogleTokenError("Your Google account email is not verified")
    return claims
