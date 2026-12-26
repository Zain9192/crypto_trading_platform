"""'Continue with Google': ID token checks and account find / link / create rules."""
from __future__ import annotations

import time

import jwt
import pyotp
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

import app.auth.google as google
from app.core.config import get_settings
from test_auth_api import client, register_user, repo, reset_repo

CLIENT_ID = "client-123.apps.googleusercontent.com"
GOOGLE_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture(autouse=True)
def google_configured(monkeypatch):
    reset_repo()
    monkeypatch.setattr(get_settings(), "google_client_id", CLIENT_ID)
    # Google's public keys are fetched over the network in production; tests use a local key pair.
    monkeypatch.setattr(google, "signing_key", lambda token: GOOGLE_KEY.public_key())
    yield
    reset_repo()


def id_token(sub="google-sub-1", email="ali@gmail.com", key=GOOGLE_KEY, **overrides):
    now = int(time.time())
    claims = {"iss": "https://accounts.google.com", "aud": CLIENT_ID, "sub": sub, "email": email,
              "email_verified": True, "iat": now, "exp": now + 3600, "name": "Ali"}
    claims.update(overrides)
    return jwt.encode({k: v for k, v in claims.items() if v is not None}, key, algorithm="RS256")


def google_login(token, totp_code=None):
    return client.post("/api/v1/auth/google", json={"credential": token, "totp_code": totp_code})


def me(response):
    return client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {response.json()['access_token']}"}).json()


def test_config_reports_the_public_client_id(monkeypatch):
    assert client.get("/api/v1/auth/google/config").json() == {"enabled": True, "client_id": CLIENT_ID}
    monkeypatch.setattr(get_settings(), "google_client_id", "")
    assert client.get("/api/v1/auth/google/config").json() == {"enabled": False, "client_id": None}
    assert google_login(id_token()).status_code == 404


def test_new_google_user_gets_a_verified_trader_account_without_password():
    response = google_login(id_token(email="Ali.Khan+demo@Gmail.com"))
    assert response.status_code == 200
    user = me(response)
    assert (user["email"], user["role"], user["is_email_verified"]) == ("ali.khan+demo@gmail.com", "trader", True)
    assert user["username"] == "ali.khandemo"
    # No password works for a Google-only account.
    assert client.post("/api/v1/auth/login", json={"email": "ali.khan+demo@gmail.com", "password": "anything"}).status_code == 401
    # Signing in again uses the same account.
    assert me(google_login(id_token(email="Ali.Khan+demo@Gmail.com")))["user_id"] == user["user_id"]
    assert len(repo.users) == 1


def test_taken_username_gets_a_suffix():
    register_user(email="someone@example.com", username="ali")
    user = me(google_login(id_token(email="ali@gmail.com")))
    assert user["username"].startswith("ali-") and len(user["username"]) == 10


def test_existing_verified_user_is_linked_and_keeps_their_password():
    register_user(email="ali@gmail.com", username="ali1")
    repo.users[1]["is_email_verified"] = True
    response = google_login(id_token(email="ALI@gmail.com"))
    assert me(response)["user_id"] == 1
    assert repo.users[1]["google_sub"] == "google-sub-1"
    assert client.post("/api/v1/auth/login", json={"email": "ali@gmail.com", "password": "StrongPass123!"}).status_code == 200


def test_unverified_registration_is_taken_over_by_the_real_email_owner():
    # Someone registered this email but never verified it; Google proves who owns it.
    register_user(email="ali@gmail.com", username="squatter")
    squatter = client.post("/api/v1/auth/login", json={"email": "ali@gmail.com", "password": "StrongPass123!"})
    assert squatter.status_code == 403
    assert me(google_login(id_token()))["user_id"] == 1
    assert repo.users[1]["password_hash"] == "!google-sign-in-only"
    assert client.post("/api/v1/auth/login", json={"email": "ali@gmail.com", "password": "StrongPass123!"}).status_code == 401


def test_email_linked_to_another_google_account_is_refused():
    google_login(id_token(sub="google-sub-1"))
    response = google_login(id_token(sub="google-sub-2"))
    assert response.status_code == 401
    assert response.json()["detail"] == "This email is linked to a different Google account"


def test_two_factor_is_required_for_google_sign_in_too():
    first = google_login(id_token())
    headers = {"Authorization": f"Bearer {first.json()['access_token']}"}
    secret = client.post("/api/v1/auth/2fa/setup", headers=headers).json()["secret"]
    assert client.post("/api/v1/auth/2fa/enable", headers=headers, json={"code": pyotp.TOTP(secret).now()}).status_code == 200
    assert google_login(id_token()).json()["detail"] == "Two-factor authentication code is required"
    assert google_login(id_token(), "000000").json()["detail"] == "Invalid two-factor authentication code"
    assert google_login(id_token(), pyotp.TOTP(secret).now()).status_code == 200


def test_deactivated_and_locked_accounts_stay_out():
    google_login(id_token())
    repo.users[1]["is_active"] = False
    assert google_login(id_token()).json()["detail"] == "User account is unavailable"
    repo.users[1]["is_active"] = True
    repo.users[1]["locked_until"] = repo.users[1]["created_at"].replace(year=2999)
    assert google_login(id_token()).status_code == 423


@pytest.mark.parametrize("token, detail", [
    (lambda: id_token(aud="someone-elses-client"), "invalid or expired"),
    (lambda: id_token(exp=int(time.time()) - 3600), "invalid or expired"),
    (lambda: id_token(key=OTHER_KEY), "invalid or expired"),
    (lambda: id_token(iss="https://evil.example"), "unexpected issuer"),
    (lambda: id_token(email_verified=False), "email is not verified"),
    (lambda: id_token(email=None), "invalid or expired"),
    (lambda: "not-a-jwt-but-long-enough-to-pass-validation", "invalid or expired"),
])
def test_bad_google_tokens_are_rejected(token, detail, monkeypatch):
    def key(t):
        if t.count(".") != 2:  # PyJWKClient rejects a malformed token before any network call
            raise jwt.DecodeError("Not enough segments")
        return GOOGLE_KEY.public_key()
    monkeypatch.setattr(google, "signing_key", key)
    response = google_login(token())
    assert response.status_code == 401
    assert detail in response.json()["detail"]
    assert not repo.users


def test_key_download_failure_is_reported(monkeypatch):
    def unavailable(token):
        raise jwt.PyJWKClientConnectionError("network down")
    monkeypatch.setattr(google, "signing_key", unavailable)
    assert google_login(id_token()).json()["detail"] == "Google sign-in keys are unavailable; try again"
