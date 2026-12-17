"""Server-side authentication & role-based session service."""

from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

SALT = b"shopassist-g11-auth-salt"


def _hash_password(password: str) -> str:
    return hashlib.scrypt(password.encode("utf-8"), salt=SALT, n=16384, r=8, p=1).hex()


def _verify_password(password: str, expected_hex: str) -> bool:
    actual = bytes.fromhex(_hash_password(password))
    expected = bytes.fromhex(expected_hex)
    return hmac.compare_digest(actual, expected)


ACCOUNTS = [
    {
        "userId": "usr_101",
        "email": "c1@example.com",
        "passwordHash": _hash_password("demo123"),
        "demoPasswordHint": "demo123",
        "name": "c1",
        "role": "customer",
        "customerId": "cust_101",
        "tier": "Gold",
    },
    {
        "userId": "usr_102",
        "email": "c2@example.com",
        "passwordHash": _hash_password("demo123"),
        "demoPasswordHint": "demo123",
        "name": "c2",
        "role": "customer",
        "customerId": "cust_102",
        "tier": "Standard",
    },
    {
        "userId": "usr_103",
        "email": "c3@example.com",
        "passwordHash": _hash_password("demo123"),
        "demoPasswordHint": "demo123",
        "name": "c3",
        "role": "customer",
        "customerId": "cust_103",
        "tier": "Platinum",
    },
    {
        "userId": "usr_sup",
        "email": "supervisor@shopassist.local",
        "passwordHash": _hash_password("admin123"),
        "demoPasswordHint": "admin123",
        "name": "Support Supervisor",
        "role": "supervisor",
        "customerId": None,
        "tier": "Staff",
    },
]


def _sanitize_account(acc: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "userId": acc["userId"],
        "email": acc["email"],
        "name": acc["name"],
        "role": acc["role"],
        "customerId": acc["customerId"],
        "tier": acc["tier"],
    }


class AuthService:
    def __init__(self) -> None:
        self.sessions: Dict[str, Dict[str, Any]] = {}

    def list_demo_accounts(self) -> List[Dict[str, Any]]:
        return [{**_sanitize_account(a), "demoPassword": a["demoPasswordHint"]} for a in ACCOUNTS]

    def login(self, email: str, password: str) -> Optional[Dict[str, Any]]:
        norm_email = str(email or "").strip().lower()
        account = next((a for a in ACCOUNTS if a["email"].lower() == norm_email), None)
        if not account or not _verify_password(str(password or ""), account["passwordHash"]):
            return None

        token = secrets.token_hex(32)
        session = {
            "token": token,
            **_sanitize_account(account),
            "createdAt": datetime.now(timezone.utc).isoformat(),
        }
        self.sessions[token] = session
        return session

    def get_session_by_token(self, token: Optional[str]) -> Optional[Dict[str, Any]]:
        if not token:
            return None
        return self.sessions.get(token)

    def get_session_from_headers(self, headers: Any) -> Optional[Dict[str, Any]]:
        auth_header = headers.get("Authorization") or headers.get("authorization") or ""
        if not str(auth_header).lower().startswith("bearer "):
            return None
        token = str(auth_header)[7:].strip()
        return self.get_session_by_token(token)

    def logout(self, token: Optional[str]) -> None:
        if token:
            self.sessions.pop(token, None)

    def clear_all_sessions(self) -> None:
        self.sessions.clear()


auth_service = AuthService()
