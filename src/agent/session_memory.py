"""Customer-scoped short-term session memory isolated by (customerId, sessionId)."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, Optional

MAX_TURNS_PER_SESSION = 10


class SessionMemoryStore:
    def __init__(self) -> None:
        self.sessions: Dict[str, Dict[str, Any]] = {}

    @staticmethod
    def _key(customer_id: str, session_id: str = "default") -> str:
        return f"{customer_id}::{session_id or 'default'}"

    def get_session(self, customer_id: str, session_id: str = "default") -> Dict[str, Any]:
        key = self._key(customer_id, session_id)
        if key not in self.sessions:
            self.sessions[key] = {
                "customerId": customer_id,
                "sessionId": session_id or "default",
                "turns": [],
                "lastOrderId": None,
                "lastSku": None,
                "lastIntent": None,
                "updatedAt": datetime.now(timezone.utc).isoformat(),
            }
        return self.sessions[key]

    def record_turn(
        self,
        customer_id: str,
        session_id: str,
        user_message: str,
        assistant_reply: str,
        order_id: Optional[str] = None,
        sku: Optional[str] = None,
        intent: Optional[str] = None,
    ) -> Dict[str, Any]:
        sess = self.get_session(customer_id, session_id)
        sess["turns"].append(
            {
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "userMessage": user_message,
                "assistantReply": str(assistant_reply or "")[:350],
            }
        )
        if len(sess["turns"]) > MAX_TURNS_PER_SESSION:
            sess["turns"].pop(0)
        if order_id:
            sess["lastOrderId"] = order_id
        if sku:
            sess["lastSku"] = sku
        if intent:
            sess["lastIntent"] = intent
        sess["updatedAt"] = datetime.now(timezone.utc).isoformat()
        return sess

    def clear_customer_sessions(self, customer_id: str) -> None:
        keys = [k for k in self.sessions if k.startswith(f"{customer_id}::")]
        for k in keys:
            del self.sessions[k]

    def reset_all(self) -> None:
        self.sessions.clear()


session_memory = SessionMemoryStore()
