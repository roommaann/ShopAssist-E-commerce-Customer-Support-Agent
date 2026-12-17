"""Least-privilege scoped tool context bound strictly to the authenticated customer."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Tuple


class PermissionDeniedError(PermissionError):
    code = "PERMISSION_DENIED"


@dataclass(frozen=True)
class ScopedToolContext:
    authenticated_customer_id: str
    role: str = "customer"
    permissions: Tuple[str, ...] = (
        "orders:read_own",
        "products:read",
        "policy:read",
        "refunds:request_own",
        # Explicitly withheld: 'orders:read_all', 'customers:read_all', 'refunds:approve_execute'
    )


def create_scoped_context(authenticated_customer_id: str) -> ScopedToolContext:
    if not authenticated_customer_id or not isinstance(authenticated_customer_id, str):
        raise ValueError("Authenticated customer session is required")
    return ScopedToolContext(authenticated_customer_id=authenticated_customer_id)


def assert_permission(ctx: ScopedToolContext, permission: str) -> None:
    if not ctx or permission not in ctx.permissions:
        raise PermissionDeniedError(f'Least-privilege violation: missing permission "{permission}"')
