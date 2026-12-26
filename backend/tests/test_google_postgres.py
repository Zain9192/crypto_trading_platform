"""PostgreSQL behaviour of the Google sign-in repository methods (migration 014)."""
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from psycopg.conninfo import make_conninfo
from psycopg.rows import dict_row

from app.auth.repository import UNUSABLE_PASSWORD, DuplicateUserError, PostgresUserRepository

DSN = os.getenv('PREDICTION_TEST_DSN')
pytestmark = pytest.mark.skipif(not DSN, reason='Disposable PostgreSQL required')


@pytest.fixture
def repo():
    schema = 'qa_' + uuid4().hex
    with psycopg.connect(DSN, autocommit=True) as c:
        c.execute(psycopg.sql.SQL('CREATE SCHEMA {}').format(psycopg.sql.Identifier(schema)))
    dsn = make_conninfo(DSN, options=f'-c search_path={schema}')
    with psycopg.connect(dsn) as c:
        for path in sorted((Path(__file__).resolve().parents[2] / 'database/postgres').glob('*.sql')):
            c.execute(path.read_text())
    with psycopg.connect(dsn, row_factory=dict_row) as connection:
        yield PostgresUserRepository(connection)
    with psycopg.connect(DSN, autocommit=True) as c:
        c.execute(psycopg.sql.SQL('DROP SCHEMA {} CASCADE').format(psycopg.sql.Identifier(schema)))


def test_create_find_and_unique_google_accounts(repo):
    user = repo.create_google_user('ali', 'Ali@Gmail.com', 'sub-1')
    assert (user['email'], user['is_email_verified'], user['password_hash']) == ('ali@gmail.com', True, UNUSABLE_PASSWORD)
    assert repo.get_user_by_google_sub('sub-1')['user_id'] == user['user_id']
    assert repo.get_google_sub(user['user_id']) == 'sub-1'
    with pytest.raises(DuplicateUserError):
        repo.create_google_user('ali', 'other@gmail.com', 'sub-2')  # username taken
    with pytest.raises(DuplicateUserError):
        repo.create_google_user('ali2', 'x@gmail.com', 'sub-1')  # Google account taken
    # The connection is still usable after the rejected inserts.
    assert repo.create_google_user('ali3', 'y@gmail.com', 'sub-3')['username'] == 'ali3'


def test_linking_keeps_or_resets_credentials(repo):
    verified = repo.create_user('owner', 'owner@gmail.com', 'bcrypt-hash')
    repo.save_totp_secret(verified['user_id'], 'secret'); repo.enable_totp(verified['user_id'])
    kept = repo.link_google_account(verified['user_id'], 'sub-owner', reset_credentials=False)
    assert (kept['password_hash'], kept['totp_enabled'], kept['is_email_verified']) == ('bcrypt-hash', True, True)

    squatter = repo.create_user('squatter', 'victim@gmail.com', 'attacker-hash')
    repo.save_totp_secret(squatter['user_id'], 'attacker-secret'); repo.enable_totp(squatter['user_id'])
    repo.save_refresh_token(str(uuid4()), squatter['user_id'], datetime.now(timezone.utc) + timedelta(days=1))
    reset = repo.link_google_account(squatter['user_id'], 'sub-victim', reset_credentials=True)
    assert (reset['password_hash'], reset['totp_enabled'], reset['totp_secret'], reset['is_email_verified']) == \
        (UNUSABLE_PASSWORD, False, None, True)
    open_sessions = repo.connection.execute('SELECT count(*) AS n FROM refresh_tokens WHERE user_id=%s AND revoked_at IS NULL',
                                            (squatter['user_id'],)).fetchone()['n']
    assert open_sessions == 0
    with pytest.raises(DuplicateUserError):
        repo.link_google_account(squatter['user_id'], 'sub-owner', reset_credentials=False)
