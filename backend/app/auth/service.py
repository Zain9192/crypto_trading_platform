from __future__ import annotations

import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

import pyotp

from app.auth.google import GoogleTokenError, verify_google_id_token
from app.auth.repository import DuplicateUserError, UserRepositoryProtocol
from app.core.config import Settings
from app.core.security import (
    TokenError,
    create_access_token,
    create_refresh_token,
    decode_token,
    decrypt_auth_secret,
    encrypt_auth_secret,
    hash_one_time_token,
    hash_password,
    verify_password,
)


class AuthenticationError(ValueError):
    pass


class AccountLockedError(AuthenticationError):
    pass


class EmailNotVerifiedError(AuthenticationError):
    pass


class TwoFactorRequiredError(AuthenticationError):
    pass


class TwoFactorInvalidError(AuthenticationError):
    pass


class AuthService:
    def __init__(self, repository: UserRepositoryProtocol, settings: Settings):
        self.repository = repository
        self.settings = settings

    def register(self, username: str, email: str, password: str) -> tuple[dict[str, Any], str]:
        if self.settings.app_env == 'production' and (
            not self.settings.notification_email_from or
            self.settings.notification_email_provider == 'disabled' or
            self.settings.notification_email_provider == 'smtp' and not self.settings.notification_smtp_host or
            self.settings.notification_email_provider == 'sendgrid' and
            not self.settings.notification_sendgrid_key.get_secret_value()
        ):
            raise RuntimeError('Email verification delivery is unavailable')
        existing = self.repository.get_user_by_email(email)
        if existing:
            raise DuplicateUserError("Email or username is already registered")

        password_hash = hash_password(password)
        user = self.repository.create_user(username=username, email=email, password_hash=password_hash)
        raw_token = secrets.token_urlsafe(32)
        expires_at = datetime.now(timezone.utc) + timedelta(
            minutes=self.settings.email_verification_token_minutes
        )
        token_args = dict(user_id=int(user['user_id']), token_hash=hash_one_time_token(raw_token), expires_at=expires_at)
        if self.settings.app_env == 'production':
            token_args['email_ciphertext'] = encrypt_auth_secret(raw_token, self.settings)
        self.repository.create_email_verification_token(**token_args)
        return user, raw_token

    def verify_email(self, raw_token: str) -> dict[str, Any]:
        user_id = self.repository.consume_email_verification_token(hash_one_time_token(raw_token))
        if not user_id:
            raise AuthenticationError("Verification token is invalid, expired, or already used")
        user = self.repository.get_user_by_id(user_id)
        if not user:
            raise AuthenticationError("User account no longer exists")
        return user

    def login(self, email: str, password: str, totp_code: str | None = None) -> dict[str, Any]:
        user = self.repository.get_user_by_email(email)
        if not user:
            raise AuthenticationError("Invalid email or password")

        self._assert_account_available(user)

        if not verify_password(password, str(user["password_hash"])):
            self.repository.record_failed_login(
                int(user["user_id"]),
                self.settings.login_max_failed_attempts,
                self.settings.login_lockout_minutes,
            )
            raise AuthenticationError("Invalid email or password")

        if not bool(user["is_email_verified"]):
            raise EmailNotVerifiedError("Email verification is required before login")

        if bool(user["totp_enabled"]):
            if not totp_code:
                raise TwoFactorRequiredError("Two-factor authentication code is required")
            if not self._verify_totp(user, totp_code):
                self.repository.record_failed_login(
                    int(user["user_id"]),
                    self.settings.login_max_failed_attempts,
                    self.settings.login_lockout_minutes,
                )
                raise TwoFactorInvalidError("Invalid two-factor authentication code")

        self.repository.reset_failed_login(int(user["user_id"]))
        return self._issue_token_pair(user)

    def google_login(self, credential: str, totp_code: str | None = None) -> dict[str, Any]:
        """Signs in with a Google ID token: the linked user, else the user with that email (linked now),
        else a new trader. 2FA, lockout and deactivation apply exactly as for password sign-in."""
        try:
            claims = verify_google_id_token(credential, self.settings.google_client_id)
        except GoogleTokenError as exc:
            raise AuthenticationError(str(exc)) from exc
        google_sub, email = str(claims["sub"]), str(claims["email"]).lower()

        user = self.repository.get_user_by_google_sub(google_sub)
        if not user:
            user = self.repository.get_user_by_email(email)
            if user:
                user = self._link_google(user, google_sub)
            else:
                user = self._create_google_user(email, google_sub)

        self._assert_account_available(user)
        if bool(user["totp_enabled"]):
            if not totp_code:
                raise TwoFactorRequiredError("Two-factor authentication code is required")
            if not self._verify_totp(user, totp_code):
                self.repository.record_failed_login(
                    int(user["user_id"]),
                    self.settings.login_max_failed_attempts,
                    self.settings.login_lockout_minutes,
                )
                raise TwoFactorInvalidError("Invalid two-factor authentication code")
        self.repository.reset_failed_login(int(user["user_id"]))
        return self._issue_token_pair(user)

    def _link_google(self, user: dict[str, Any], google_sub: str) -> dict[str, Any]:
        linked = self.repository.get_google_sub(int(user["user_id"]))
        if linked and linked != google_sub:
            raise AuthenticationError("This email is linked to a different Google account")
        if not bool(user["is_active"]):
            raise AuthenticationError("User account is unavailable")
        # An unverified email may have been registered by someone else: Google proves who owns it,
        # so that person's password and 2FA must not survive the link.
        return self.repository.link_google_account(int(user["user_id"]), google_sub,
                                                   reset_credentials=not bool(user["is_email_verified"]))

    def _create_google_user(self, email: str, google_sub: str) -> dict[str, Any]:
        base = re.sub(r"[^A-Za-z0-9_.-]", "", email.split("@")[0])[:40] or "trader"
        base = base.ljust(3, "0")
        for attempt in range(6):
            username = base if attempt == 0 else f"{base}-{secrets.token_hex(3)}"
            try:
                return self.repository.create_google_user(username, email, google_sub)
            except DuplicateUserError:
                # A concurrent sign-in may have created this email; otherwise the username is taken.
                existing = self.repository.get_user_by_email(email)
                if existing:
                    return self._link_google(existing, google_sub)
        raise AuthenticationError("Could not create an account; please try again")

    def refresh(self, refresh_token: str) -> dict[str, Any]:
        payload = decode_token(refresh_token, "refresh", self.settings)
        jti = str(payload.get("jti", ""))
        if not jti:
            raise TokenError("Refresh token identifier is missing")

        token_record = self.repository.get_refresh_token(jti)
        if not token_record:
            raise TokenError("Refresh token is not recognized")
        if token_record.get("revoked_at") is not None:
            raise TokenError("Refresh token has been revoked")
        if token_record["expires_at"] <= datetime.now(timezone.utc):
            raise TokenError("Refresh token has expired")

        user = self.repository.get_user_by_id(int(payload["sub"]))
        if not user or not bool(user["is_active"]):
            raise AuthenticationError("User account is unavailable")

        if not self.repository.consume_refresh_token(jti, int(user['user_id'])):
            raise TokenError('Refresh token has already been used')
        return self._issue_token_pair(user)

    def logout(self, refresh_token: str) -> None:
        payload = decode_token(refresh_token, "refresh", self.settings)
        jti = str(payload.get("jti", ""))
        if jti:
            self.repository.revoke_refresh_token(jti)

    def current_user(self, access_token: str) -> dict[str, Any]:
        payload = decode_token(access_token, "access", self.settings)
        user = self.repository.get_user_by_id(int(payload["sub"]))
        if not user or not bool(user["is_active"]):
            raise AuthenticationError("User account is unavailable")
        sid = payload.get('sid')
        session = self.repository.get_refresh_token(str(sid)) if sid else None
        if not session or session['user_id'] != int(user['user_id']) or session['revoked_at'] is not None or session['expires_at'] <= datetime.now(timezone.utc):
            raise TokenError('Session expired or revoked; sign in again')
        return user

    def setup_totp(self, user_id: int) -> tuple[str, str]:
        user = self.repository.get_user_by_id(user_id)
        if not user:
            raise AuthenticationError("User account is unavailable")
        if bool(user['totp_enabled']):
            raise AuthenticationError('Disable existing two-factor authentication before replacing it')
        secret = pyotp.random_base32()
        encrypted_secret = encrypt_auth_secret(secret, self.settings)
        try:
            self.repository.save_totp_secret(user_id, encrypted_secret)
        except ValueError as exc:
            raise AuthenticationError(str(exc)) from None
        uri = pyotp.TOTP(secret).provisioning_uri(
            name=str(user["email"]),
            issuer_name=self.settings.totp_issuer,
        )
        return secret, uri

    def enable_totp(self, user_id: int, code: str) -> None:
        user = self.repository.get_user_by_id(user_id)
        if not user or not user.get("totp_secret"):
            raise AuthenticationError("Two-factor authentication setup has not been started")
        if not self._verify_totp(user, code):
            raise TwoFactorInvalidError("Invalid two-factor authentication code")
        self.repository.enable_totp(user_id)

    def disable_totp(self, user_id: int, password: str, code: str) -> None:
        user = self.repository.get_user_by_id(user_id)
        if not user or not bool(user["totp_enabled"]):
            raise AuthenticationError("Two-factor authentication is not enabled")
        if not verify_password(password, str(user["password_hash"])):
            raise AuthenticationError("Invalid password")
        if not self._verify_totp(user, code):
            raise TwoFactorInvalidError("Invalid two-factor authentication code")
        self.repository.disable_totp(user_id)

    def _issue_token_pair(self, user: dict[str, Any]) -> dict[str, Any]:
        refresh_token, jti, refresh_expires_at = create_refresh_token(int(user['user_id']), self.settings)
        access_token, access_expires_at = create_access_token(
            user_id=int(user["user_id"]),
            role=str(user["role"]),
            settings=self.settings,
            session_id=jti,
        )
        self.repository.save_refresh_token(jti, int(user["user_id"]), refresh_expires_at)
        expires_in = max(
            0,
            int((access_expires_at - datetime.now(timezone.utc)).total_seconds()),
        )
        return {
            "access_token": access_token,
            "refresh_token": refresh_token,
            "token_type": "bearer",
            "expires_in": expires_in,
        }

    def _assert_account_available(self, user: dict[str, Any]) -> None:
        if not bool(user["is_active"]):
            raise AuthenticationError("User account is unavailable")
        locked_until = user.get("locked_until")
        if locked_until and locked_until > datetime.now(timezone.utc):
            raise AccountLockedError("Account is temporarily locked after repeated failed logins")

    def _verify_totp(self, user: dict[str, Any], code: str) -> bool:
        encrypted_secret = user.get("totp_secret")
        if not encrypted_secret:
            return False
        secret = decrypt_auth_secret(str(encrypted_secret), self.settings)
        return bool(pyotp.TOTP(secret).verify(code, valid_window=1))
